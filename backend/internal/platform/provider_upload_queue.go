package platform

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/redis/go-redis/v9"

	"yingce/backend/internal/kernel"
)

const (
	ArkUploadPlatform    = "ark"
	providerUploadWindow = time.Minute
)

type providerUploadQueue struct {
	head       chan struct{}
	starts     []time.Time
	pauseUntil time.Time
}

// Use Redis's clock so workers on different hosts measure the same rolling minute.
// Spacing out starts also avoids sending the whole minute's allowance in a burst.
var admitProviderUploadScript = redis.NewScript(`
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000000 + tonumber(clock[2])
local window = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local spacing = tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - window)
local count = redis.call('ZCARD', KEYS[1])
local delay = math.max(0, redis.call('PTTL', KEYS[2]) * 1000)
if count > 0 then
    local last = redis.call('ZRANGE', KEYS[1], -1, -1, 'WITHSCORES')
    delay = math.max(delay, tonumber(last[2]) + spacing - now)
end
if count >= limit then
    local oldest = redis.call('ZRANGE', KEYS[1], count - limit, count - limit, 'WITHSCORES')
    delay = math.max(delay, tonumber(oldest[2]) + window - now)
end
if delay > 0 then return delay end
redis.call('ZADD', KEYS[1], now, ARGV[4])
redis.call('PEXPIRE', KEYS[1], window / 1000)
return 0
`)

var pauseProviderUploadsScript = redis.NewScript(`
if redis.call('PTTL', KEYS[1]) < tonumber(ARGV[1]) then
    redis.call('SET', KEYS[1], '1', 'PX', ARGV[1])
end
return 1
`)

func (c *Coordinator) providerUploadQueue(name string) *providerUploadQueue {
	c.localMu.Lock()
	defer c.localMu.Unlock()
	if c.uploads == nil {
		c.uploads = make(map[string]*providerUploadQueue)
	}
	queue := c.uploads[name]
	if queue == nil {
		queue = &providerUploadQueue{head: make(chan struct{}, 1)}
		c.uploads[name] = queue
	}
	return queue
}

func (s *Service) WaitForProviderUpload(ctx context.Context, name string, onWait func()) error {
	if s.Coordinator == nil {
		return errors.New("运行时协调器未初始化")
	}
	queue := s.Coordinator.providerUploadQueue(name)
	notifyWait := func() {
		if onWait != nil {
			onWait()
			onWait = nil
		}
	}
	// Only the first waiting upload per process competes for a shared Redis slot.
	select {
	case queue.head <- struct{}{}:
	default:
		notifyWait()
		select {
		case queue.head <- struct{}{}:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	defer func() { <-queue.head }()

	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		delay, err := s.tryProviderUpload(ctx, queue, name)
		if err != nil || delay == 0 {
			return err
		}
		notifyWait()
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}
}

// TryProviderUpload shares the same quota as foreground uploads. A nonzero delay
// lets a background caller persist its next run and release its worker.
func (s *Service) TryProviderUpload(ctx context.Context, name string) (time.Duration, error) {
	if s.Coordinator == nil {
		return 0, errors.New("运行时协调器未初始化")
	}
	return s.tryProviderUpload(ctx, s.Coordinator.providerUploadQueue(name), name)
}

func (s *Service) tryProviderUpload(ctx context.Context, queue *providerUploadQueue, name string) (time.Duration, error) {
	policy, err := s.RuntimePolicy()
	if err != nil {
		return 0, err
	}
	limit := policy.Request.ProviderUploadPerMinute
	if name == ArkUploadPlatform {
		limit = policy.Request.ArkUploadPerMinute
	}
	return s.Coordinator.admitProviderUpload(ctx, queue, name, limit)
}

func (c *Coordinator) admitProviderUpload(ctx context.Context, queue *providerUploadQueue, name string, limit int) (time.Duration, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	interval := (providerUploadWindow.Microseconds() + int64(limit) - 1) / int64(limit)
	if c.redis != nil {
		ctx, cancel := context.WithTimeout(ctx, CoordinationTimeout)
		defer cancel()
		key := "canvas:provider-upload:{" + name + "}"
		delay, err := admitProviderUploadScript.Run(ctx, c.redis, []string{key, key + ":pause"}, providerUploadWindow.Microseconds(), limit, interval, kernel.NewID()).Int64()
		return time.Duration(delay) * time.Microsecond, err
	}
	c.localMu.Lock()
	defer c.localMu.Unlock()
	return queue.admit(time.Now(), limit, time.Duration(interval)*time.Microsecond), nil
}

func (q *providerUploadQueue) admit(now time.Time, limit int, spacing time.Duration) time.Duration {
	cutoff := now.Add(-providerUploadWindow)
	for len(q.starts) != 0 && !q.starts[0].After(cutoff) {
		q.starts = q.starts[1:]
	}
	next := q.pauseUntil
	if count := len(q.starts); count > 0 {
		if spaced := q.starts[count-1].Add(spacing); spaced.After(next) {
			next = spaced
		}
		if count >= limit {
			if available := q.starts[count-limit].Add(providerUploadWindow); available.After(next) {
				next = available
			}
		}
	}
	if next.After(now) {
		return next.Sub(now)
	}
	q.starts = append(q.starts, now)
	return 0
}

func (s *Service) PauseProviderUploads(ctx context.Context, name string, delay time.Duration) error {
	c := s.Coordinator
	if c == nil {
		return errors.New("运行时协调器未初始化")
	}
	if c.redis != nil {
		ctx, cancel := context.WithTimeout(ctx, CoordinationTimeout)
		defer cancel()
		key := "canvas:provider-upload:{" + name + "}:pause"
		if err := pauseProviderUploadsScript.Run(ctx, c.redis, []string{key}, max(1, delay.Milliseconds())).Err(); err != nil {
			return fmt.Errorf("更新平台上传等待时间失败：%w", err)
		}
		return nil
	}
	queue := c.providerUploadQueue(name)
	c.localMu.Lock()
	defer c.localMu.Unlock()
	if until := time.Now().Add(delay); until.After(queue.pauseUntil) {
		queue.pauseUntil = until
	}
	return nil
}
