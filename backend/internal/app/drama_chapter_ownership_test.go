package app

import (
	"encoding/json"
	"errors"
	"slices"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"

	"gorm.io/gorm"
)

func TestDramaScriptDispatchReusesChapterOwnership(t *testing.T) {
	svc, fake := newDramaTestService(t)
	summary := createGuidedDrama(t, svc, DramaChapterInput{Title: "上", Text: "他说：“我们走吧。”"}, DramaChapterInput{Title: "下", Text: "她说：“明天再来。”"})
	if len(summary.Episodes) != 2 {
		t.Fatalf("expected two script submissions per run, got %d episodes", len(summary.Episodes))
	}
	for _, tc := range []struct {
		step      string
		wantReads int
	}{{model.DramaGuideStory, 0}, {model.DramaGuideConfiguring, 1}} {
		t.Run(tc.step, func(t *testing.T) {
			p, err := svc.repo.DramaProduction(summary.Project.ID)
			if err != nil {
				t.Fatal(err)
			}
			p.Stage, p.GuideStep, p.PlanDone = model.DramaStageProduce, tc.step, true
			run := dramaRun{s: svc, project: &summary.Project, production: p, settings: parseDramaSettings(p.SettingsJSON)}
			if err := run.plan(); err != nil {
				t.Fatal(err)
			}
			reads := 0
			const callback = "test:script_chapter_ownership"
			if err := fake.db.Callback().Query().After("gorm:query").Register(callback, func(tx *gorm.DB) {
				if _, single := tx.Statement.Clauses["LIMIT"]; single || tx.Statement.Table != "drama_episodes" {
					return
				}
				reads++
				if !slices.Equal(tx.Statement.Selects, []string{"id", "chapter_ids_json"}) {
					t.Errorf("dispatch loaded episode fields beyond chapter references: %v", tx.Statement.Selects)
				}
			}); err != nil {
				t.Fatal(err)
			}
			defer fake.db.Callback().Query().Remove(callback)
			for _, episode := range summary.Episodes {
				payload, _ := json.Marshal(dramaRevisionPayload{Preview: true, Revision: episode.Revision})
				job := model.DramaJob{ID: newID(), Kind: model.DramaJobScript, ProjectID: p.ProjectID, EpisodeID: episode.ID, PayloadJSON: string(payload)}
				if _, skipped, err := run.submitScript(&job, nil); skipped || err != nil {
					t.Fatalf("submit episode %d: skipped=%t, err=%v", episode.Number, skipped, err)
				}
			}
			if reads != tc.wantReads {
				t.Fatalf("dispatch read all episode references %d times, want %d", reads, tc.wantReads)
			}
		})
	}
}

func TestDramaDialogueCheckReadsChapterOwnershipInTransaction(t *testing.T) {
	db := newSQLiteTestDB(t)
	if err := db.AutoMigrate(&model.DramaEpisode{}); err != nil {
		t.Fatal(err)
	}
	episode := model.DramaEpisode{ID: "one", ProjectID: "project", Number: 1, ChapterIDsJSON: `["a","b"]`, SourceFormat: production.SourceScript}
	other := model.DramaEpisode{ID: "two", ProjectID: "project", Number: 2, ChapterIDsJSON: `["c"]`}
	if err := db.Create(&[]model.DramaEpisode{episode, other}).Error; err != nil {
		t.Fatal(err)
	}
	chapters := []model.ProjectUnit{{ID: "a", SourceText: "甲：明天出发。"}, {ID: "b", SourceText: "乙望向车站。"}}
	repo := repository.New(db)
	rollback := errors.New("roll back new chapter assignment")
	err := repo.Transaction(func(tx *repository.Repository) error {
		if err := tx.UpdateDramaEpisodeUser(other.ID, map[string]any{"chapter_ids_json": `["b","c"]`}); err != nil {
			return err
		}
		check, err := dramaDialogueCheckWithRepo(tx, episode.ProjectID, &episode, chapters, nil)
		if err != nil {
			return err
		}
		if check != nil {
			t.Errorf("one shared chapter should exclude the episode from checking: %+v", check)
		}
		return rollback
	})
	if !errors.Is(err, rollback) {
		t.Fatal(err)
	}
	check, err := dramaDialogueCheckWithRepo(repo, episode.ProjectID, &episode, chapters, nil)
	if err != nil || check == nil || check.SourceLines != 1 || check.MissingCount != 1 {
		t.Fatalf("rolled-back chapter assignment affected the next check: %+v, err=%v", check, err)
	}
	chapters[0].SourceText = "甲走向车站。"
	check, err = dramaDialogueCheckWithRepo(repo, episode.ProjectID, &episode, chapters, nil)
	if err != nil || check == nil || check.SourceLines != 0 || check.MissingCount != 0 {
		t.Fatalf("exclusive chapters with no dialogue should report zero source lines: %+v, err=%v", check, err)
	}
}
