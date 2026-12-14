package hostupdate

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

func updateTestManager(t *testing.T) *Manager {
	t.Helper()
	m := sourceManager(t)
	m.config.StableWindow = time.Nanosecond
	m.httpClient.Transport = sourceTransport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Scheme == "http" {
			version, err := m.currentVersion()
			return sourceResponse(200, `{"code":0,"data":{"build":{"version":"`+version+`"}}}`), err
		}
		return sourceResponse(200, "services: {}\n"), nil
	})
	m.runner = sourceRunner(func(_ context.Context, _ string, args, _ []string, out, _ io.Writer) error {
		switch {
		case args[0] == "image":
			repository := strings.Split(args[2], ":")[0]
			return json.NewEncoder(out).Encode([]string{repository + "@sha256:" + strings.Repeat("a", 64)})
		case slices.Contains(args, "pg_dump"), slices.Contains(args, "tar"):
			_, err := io.WriteString(out, "backup data")
			return err
		}
		return nil
	})
	return m
}

// Leave the prior state intact while making the atomic rename fail, including as root.
func blockStateReplacement(t *testing.T, m *Manager) func() {
	t.Helper()
	path := m.statePath()
	if err := os.Rename(path, path+".prior"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0o700); err != nil {
		t.Fatal(err)
	}
	return func() {
		t.Helper()
		if err := os.Remove(path); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(path+".prior", path); err != nil {
			t.Fatal(err)
		}
	}
}

func assertRestartBlocksRollback(t *testing.T, m *Manager) {
	t.Helper()
	restarted, err := NewManager(m.config)
	if err != nil {
		t.Fatal(err)
	}
	status := restarted.Snapshot()
	if status.Operation.Phase != PhaseManualIntervention || !status.PublicWritesPossible || status.LastBackup == nil {
		t.Fatalf("unexpected state at restart: %+v", status)
	}
	if _, err := restarted.StartRollback("test"); err == nil {
		t.Fatal("second rollback accepted")
	}
}

func TestSwitchingBeforePublicStartupAllowsRollback(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := sourceManager(t)
		m.state.LastBackup = &Backup{Version: "v1.0.0"}
		m.state.RollbackVersion = "v1.0.0"
		m.state.setPublicWritesPossible(false)
		m.setPhase(PhaseSwitching, "切换 Compose 配置与镜像版本")
		restarted, err := NewManager(m.config)
		if err != nil {
			t.Fatal(err)
		}
		restarted.runner = sourceRunner(func(context.Context, string, []string, []string, io.Writer, io.Writer) error {
			return errors.New("stop fixture")
		})
		if status, err := restarted.StartRollback("test"); err != nil || status.Operation.Phase != PhaseRollingBack {
			t.Fatalf("pre-public rollback rejected: %+v, %v", status, err)
		}
		// Let the rollback finish writing its state before TempDir cleanup.
		synctest.Wait()
	})
}

func TestBackupReplacementBoundaries(t *testing.T) {
	for _, at := range []string{"stop", "pg_dump", "save guard", "replace previous.env"} {
		t.Run(at, func(t *testing.T) {
			m := updateTestManager(t)
			m.state.LastBackup = &Backup{ID: "previous", Version: "v0.9.0"}
			m.state.RollbackVersion = m.state.LastBackup.Version
			m.state.setPublicWritesPossible(false)
			if err := m.saveStateLocked(); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(m.previousComposePath(), []byte("previous compose"), 0o600); err != nil {
				t.Fatal(err)
			}
			if at == "replace previous.env" {
				if err := os.Mkdir(m.previousEnvPath(), 0o700); err != nil {
					t.Fatal(err)
				}
			}
			var unblock func()
			reopened := false
			docker := m.runner
			m.runner = sourceRunner(func(ctx context.Context, name string, args, env []string, out, stderr io.Writer) error {
				switch {
				case slices.Contains(args, at):
					return errors.New("fixture failure: " + at)
				case slices.Contains(args, "tar") && at == "save guard":
					unblock = blockStateReplacement(t, m)
				case slices.Contains(args, "start"):
					reopened = true
					if at == "replace previous.env" {
						assertRestartBlocksRollback(t, m)
					}
				case slices.Contains(args, "migrate"), slices.Contains(args, "dropdb"):
					t.Fatalf("unexpected database operation: %v", args)
				}
				return docker.Run(ctx, name, args, env, out, stderr)
			})
			synctest.Test(t, func(t *testing.T) {
				m.runUpdate("v1.0.0", "v2.0.0", m.state.Sources)
			})
			if unblock != nil {
				unblock()
			}
			restarted, err := NewManager(m.config)
			if err != nil {
				t.Fatal(err)
			}
			wantBlocked := at == "replace previous.env"
			for _, status := range []Status{m.Snapshot(), restarted.Snapshot()} {
				if status.PublicWritesPossible != wantBlocked || status.LastBackup == nil || status.LastBackup.ID != "previous" || status.RollbackVersion != "v0.9.0" {
					t.Fatalf("unexpected rollback eligibility: %+v", status)
				}
			}
			config, err := os.ReadFile(m.previousComposePath())
			if err != nil || (string(config) != "previous compose") != wantBlocked {
				t.Fatalf("unexpected previous compose: %q, %v", config, err)
			}
			if !reopened || m.Snapshot().Operation.Phase != PhaseFailed || m.Snapshot().Operation.Error == "" {
				t.Fatalf("unexpected recovery: reopened=%v operation=%+v", reopened, m.Snapshot().Operation)
			}
		})
	}
}

func TestUpdateSuccessRequiresPersistedState(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := updateTestManager(t)
		health := m.httpClient.Transport
		var unblock func()
		m.httpClient.Transport = sourceTransport(func(r *http.Request) (*http.Response, error) {
			if m.state.Operation.Phase == PhaseVerifying && unblock == nil {
				unblock = blockStateReplacement(t, m)
			}
			return health.RoundTrip(r)
		})
		m.runUpdate("v1.0.0", "v2.0.0", m.state.Sources)
		status := m.Snapshot()
		if unblock == nil || status.Operation.Phase != PhaseManualIntervention || !status.PublicWritesPossible || !strings.Contains(status.Operation.Error, "保存操作完成状态") {
			t.Fatalf("unexpected completion: %+v", status)
		}
		for _, entry := range status.Operation.Logs {
			if entry.Phase == PhaseSucceeded {
				t.Fatal("unpersisted success log")
			}
		}
		unblock()
		assertRestartBlocksRollback(t, m)
	})
}

func TestRollbackCanRetryAfterDatabaseRestoreFailure(t *testing.T) {
	m := updateTestManager(t)
	if err := replaceFile(m.composePath(), m.previousComposePath(), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := replaceFile(m.envPath(), m.previousEnvPath(), 0o600); err != nil {
		t.Fatal(err)
	}
	backup, err := m.createBackup("v1.0.0")
	if err != nil {
		t.Fatal(err)
	}
	m.state.LastBackup = &backup
	m.state.RollbackVersion = backup.Version
	m.state.setPublicWritesPossible(false)
	m.setPhase(PhaseRollingBack, "恢复旧版本")
	docker := m.runner
	var started bool
	m.runner = sourceRunner(func(ctx context.Context, name string, args, env []string, out, stderr io.Writer) error {
		if slices.Contains(args, "createdb") {
			return errors.New("createdb failed")
		}
		if slices.Contains(args, "up") {
			started = true
		}
		return docker.Run(ctx, name, args, env, out, stderr)
	})
	m.runRollback(backup.Version, backup, true)
	if started {
		t.Fatal("started services after database restore failed")
	}
	restarted, err := NewManager(m.config)
	if err != nil {
		t.Fatal(err)
	}
	status := restarted.Snapshot()
	if status.Operation.Phase != PhaseManualIntervention || !strings.Contains(status.Operation.RollbackError, "createdb failed") || status.PublicWritesPossible || status.LastBackup == nil || status.LastBackup.ID != backup.ID || status.RollbackVersion != backup.Version {
		t.Fatalf("restore failure lost retry state: %+v", status)
	}
	useRestoreTestDocker(t, restarted)
	restarted.httpClient = m.httpClient
	synctest.Test(t, func(t *testing.T) {
		if _, err := restarted.StartRollback("重试恢复"); err != nil {
			t.Fatalf("retry rejected: %v", err)
		}
		synctest.Wait()
		time.Sleep(2 * time.Second) // Advance to the second health check.
		synctest.Wait()
	})
	if status := restarted.Snapshot(); status.Operation.Phase != PhaseRolledBack || status.LastBackup != nil {
		t.Fatalf("retry did not finish: %+v", status)
	}
}

// pg_restore takes its input through execRunner, just as it does on the host.
func useRestoreTestDocker(t *testing.T, m *Manager) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("the fixture uses a POSIX docker executable")
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "docker"), []byte("#!/bin/sh\ncase \" $* \" in *' pg_restore '*) cat > restored.dump ;; esac\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	m.runner = execRunner{dir: m.config.InstallDir}
}

func TestRollbackPublicStartupAndCompletionRequirePersistedState(t *testing.T) {
	m := updateTestManager(t)
	if err := replaceFile(m.composePath(), m.previousComposePath(), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := replaceFile(m.envPath(), m.previousEnvPath(), 0o600); err != nil {
		t.Fatal(err)
	}
	backup, err := m.createBackup("v1.0.0")
	if err != nil {
		t.Fatal(err)
	}
	m.state.LastBackup = &backup
	m.state.RollbackVersion = backup.Version
	m.state.setPublicWritesPossible(false)
	m.setPhase(PhaseRollingBack, "恢复旧版本")
	useRestoreTestDocker(t, m)
	health := m.httpClient.Transport
	var unblock func()
	m.httpClient.Transport = sourceTransport(func(r *http.Request) (*http.Response, error) {
		if unblock == nil {
			assertRestartBlocksRollback(t, m)
			unblock = blockStateReplacement(t, m)
		}
		return health.RoundTrip(r)
	})
	m.runRollback(backup.Version, backup, false)
	status := m.Snapshot()
	if unblock == nil || status.Operation.Phase != PhaseManualIntervention || !status.PublicWritesPossible || status.LastBackup == nil || !strings.Contains(status.Operation.RollbackError, "保存操作完成状态") {
		t.Fatalf("unexpected rollback completion: %+v", status)
	}
	if dump, err := os.ReadFile(filepath.Join(m.config.InstallDir, "restored.dump")); err != nil || string(dump) != "backup data" {
		t.Fatalf("unexpected pg_restore input: %q, %v", dump, err)
	}
	unblock()
	assertRestartBlocksRollback(t, m)
}
