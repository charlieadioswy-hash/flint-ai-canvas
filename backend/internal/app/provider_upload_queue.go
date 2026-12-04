package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"yingce/backend/internal/model"
	"yingce/backend/internal/repository"
)

type providerUploadSchedulerKey struct{}
type providerUploadPlatformKey struct{}

type providerUploadRequest struct {
	service    *Service
	platform   string
	onDispatch func()
}

type providerUploadPending struct {
	delay time.Duration
}

func (e providerUploadPending) Error() string { return "等待平台素材上传" }

func providerUploadDelay(err error) time.Duration {
	var pending providerUploadPending
	if errors.As(err, &pending) {
		return pending.delay
	}
	return 0
}

func (s *Service) waitForProviderUpload(ctx context.Context, name string) error {
	if ctx.Value(providerUploadSchedulerKey{}) != nil {
		delay, err := s.platformDomain().TryProviderUpload(ctx, name)
		if err != nil {
			return providerPreparationError{Err: fmt.Errorf("等待平台素材上传失败：%w", err)}
		}
		if delay > 0 {
			return providerUploadPending{delay: delay}
		}
		return nil
	}
	if err := s.platformDomain().WaitForProviderUpload(ctx, name, nil); err != nil {
		return providerPreparationError{Err: fmt.Errorf("等待平台素材上传失败：%w", err)}
	}
	return nil
}

func withProviderUploadPlatform(ctx context.Context, service *Service, name string) context.Context {
	return context.WithValue(ctx, providerUploadPlatformKey{}, providerUploadRequest{service: service, platform: name})
}

// Completed uploads must survive releasing the task lease between references.
// The checkpoint is encrypted because a provider may return signed URLs.
type taskProviderUploads struct {
	service *Service
	task    model.Task
	results map[string]string
}

type taskProviderUploadStateKey struct{}

type taskProviderUploadState struct {
	once       sync.Once
	checkpoint *taskProviderUploads
	err        error
}

func loadTaskProviderUploads(ctx context.Context) (*taskProviderUploads, error) {
	if state, ok := ctx.Value(taskProviderUploadStateKey{}).(*taskProviderUploadState); ok {
		state.once.Do(func() {
			state.checkpoint, state.err = readTaskProviderUploads(ctx)
		})
		return state.checkpoint, state.err
	}
	return readTaskProviderUploads(ctx)
}

func readTaskProviderUploads(ctx context.Context) (*taskProviderUploads, error) {
	task, _ := ctx.Value(mediaExecutionTaskKey{}).(model.Task)
	metadata, _ := ctx.Value(providerAnalyticsKey{}).(providerAnalyticsContext)
	checkpoint := &taskProviderUploads{results: make(map[string]string)}
	if ctx.Value(providerUploadSchedulerKey{}) == nil || task.ID == "" || metadata.Service == nil {
		return checkpoint, nil
	}
	checkpoint.service, checkpoint.task = metadata.Service, task
	if task.ProviderUploadEncrypted != "" {
		raw, err := metadata.Service.decryptSettingSecret(task.ProviderUploadEncrypted)
		if err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(raw), &checkpoint.results); err != nil {
			return nil, err
		}
	}
	return checkpoint, nil
}

func (c *taskProviderUploads) save(key, value string) error {
	c.results[key] = value
	if c.service == nil {
		return nil
	}
	return c.persist(c.service.repo)
}

func (c *taskProviderUploads) persist(repo *repository.Repository) error {
	data, err := json.Marshal(c.results)
	if err != nil {
		return err
	}
	encrypted, err := c.service.encryptSettingSecret(string(data))
	if err != nil {
		return err
	}
	return repo.SaveTaskProviderUploads(c.task, encrypted)
}

func providerUploadResultKey(ctx context.Context, platform, baseURL, account, media string) string {
	attempt, _ := ctx.Value(providerSubmissionKeyContext{}).(string)
	sum := sha256.Sum256([]byte(strings.Join([]string{attempt, platform, baseURL, account, media}, "\x00")))
	return hex.EncodeToString(sum[:])
}

func providerUploadMediaKey(storageKey, value string) string {
	if strings.HasPrefix(storageKey, "resource:") {
		// Signed resource URLs are regenerated on each task claim.
		return storageKey
	}
	return value
}
