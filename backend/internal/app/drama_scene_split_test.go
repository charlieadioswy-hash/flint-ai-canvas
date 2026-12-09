package app

import (
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
	"yingce/backend/internal/model"
	"yingce/backend/internal/platform"
	"yingce/backend/internal/production"
	"yingce/backend/internal/repository"
)

func sceneSplitFixture(t *testing.T) (*Service, *gorm.DB, DramaSceneSplitRequest) {
	t.Helper()
	s, db, _ := agentMediaFixture(t)
	s.coordinator = platform.NewCoordinatorWithRedis(nil, t.Name())
	settings := DramaSettings{Models: DramaModels{Text: DramaModelChoice{ChannelID: "channel", ModelKey: "text-test"}, Video: DramaModelChoice{ChannelID: "channel", ModelKey: "seedance-test"}}}
	settings.MediaMode, settings.VideoContinuity = DramaMediaManual, DramaContinuityParallel
	now := time.Now()
	for _, row := range []any{
		&model.Project{ID: "scene-project", UserID: "user", Name: "场景重拆测试", Status: model.ProjectStatusActive},
		&model.DramaProduction{ProjectID: "scene-project", UserID: "user", Revision: 3, GuideStep: model.DramaGuideStory, Status: model.DramaStatusCompleted, Stage: model.DramaStageProduce, SettingsJSON: encodeDramaSettings(settings)},
		&model.DramaEpisode{ID: "scene-episode", ProjectID: "scene-project", Number: 1, Revision: 4, Stage: model.DramaEpisodeDone, ShotCount: 3, DurationMs: 6000},
		&model.DramaCast{ID: "scene-hero", ProjectID: "scene-project", Kind: "character", Name: "秦子文", AliasesJSON: "[]"},
		&model.DramaShot{ID: "scene-shot-1", ProjectID: "scene-project", EpisodeID: "scene-episode", Position: 0, SegmentIndex: 0, Scene: "卧室", Speaker: "秦子文", Dialogue: "走吧。", Action: "起身", DurationMs: 2000, CastIDsJSON: `["scene-hero"]`, CreatedAt: now, UpdatedAt: now},
		&model.DramaShot{ID: "scene-shot-2", ProjectID: "scene-project", EpisodeID: "scene-episode", Position: 1, SegmentIndex: 0, Scene: "卧室", Action: "开门", DurationMs: 2000, CastIDsJSON: `["scene-hero"]`, CreatedAt: now, UpdatedAt: now},
		&model.DramaShot{ID: "scene-outside", ProjectID: "scene-project", EpisodeID: "scene-episode", Position: 2, SegmentIndex: 1, Scene: "院子", Action: "走出院子", Camera: "固定", DurationMs: 2000, CreatedAt: now, UpdatedAt: now},
		&model.DramaSegment{ID: "scene-segment-0", ProjectID: "scene-project", EpisodeID: "scene-episode", SegmentIndex: 0, Revision: 2, PromptStatus: model.DramaMediaReady, VideoStatus: model.DramaMediaReady, VideoResourceID: "old-segment-video", ReferenceCastIDsJSON: `["scene-hero"]`, VideoPrompt: "原段提示词", UpdatedAt: now},
		&model.DramaSegment{ID: "scene-segment-1", ProjectID: "scene-project", EpisodeID: "scene-episode", SegmentIndex: 1, Revision: 7, PromptStatus: model.DramaMediaReady, VideoStatus: model.DramaMediaReady, VideoResourceID: "outside-video", VideoPrompt: "组外提示词", UpdatedAt: now},
		&model.DramaShotMedia{ID: "scene-media", ProjectID: "scene-project", EpisodeID: "scene-episode", ShotID: "scene-shot-2", Kind: "image", Revision: 2, Status: model.DramaMediaReady, ResourceID: "old-image", CurrentTakeID: "scene-image-take", ScriptHash: "old-script", ConfigJSON: `{}`},
		&model.DramaTake{ID: "scene-image-take", ProjectID: "scene-project", OwnerID: "scene-shot-2", Kind: "shot_image", ResourceID: "old-image", Version: 1},
	} {
		if err := db.Create(row).Error; err != nil {
			t.Fatal(err)
		}
	}
	p, e := int64(3), int64(4)
	return s, db, DramaSceneSplitRequest{ExpectedRevision: &p, EpisodeRevision: &e, ShotIDs: []string{"scene-shot-1", "scene-shot-2"}, TargetShotCount: 3, DirectorTemplate: "smart_drama", Model: settings.Models.Text}
}

func sceneSplitSubmit(t *testing.T, s *Service, req DramaSceneSplitRequest) *model.Task {
	t.Helper()
	preflight, err := s.PreflightDramaSceneSplit("user", "scene-project", "scene-episode", req)
	if err != nil || !preflight.Ready || !preflight.Priced || preflight.AmountMicrocredits != 200 {
		t.Fatalf("preflight = %+v %v", preflight, err)
	}
	req.ConfirmationToken, req.ClientOperationID = preflight.ConfirmationToken, "split-once"
	task, err := s.ExecuteDramaSceneSplit("user", "scene-project", "scene-episode", req)
	if err != nil {
		t.Fatal(err)
	}
	replayed, err := s.ExecuteDramaSceneSplit("user", "scene-project", "scene-episode", req)
	if err != nil || replayed.ID != task.ID {
		t.Fatalf("idempotent task = %+v %v", replayed, err)
	}
	if !strings.Contains(task.Prompt, "智能导演·剧集版") {
		t.Fatal("template did not reach task prompt")
	}
	return task
}

func sceneSplitResultJSON(shots []production.ScriptShot) []byte {
	text, _ := json.Marshal(map[string]any{"shots": shots})
	result, _ := json.Marshal(map[string]string{"text": string(text)})
	return result
}

func TestDramaSceneSplitPromptUsesOnlySelectedShotDialogue(t *testing.T) {
	for _, name := range []string{"spoken", "silent"} {
		t.Run(name, func(t *testing.T) {
			s, db, req := sceneSplitFixture(t)
			const lastLine = "最后一镜也要保留。"
			const lastQuote = "末镜的原文引用"
			if name == "silent" {
				if err := db.Model(&model.DramaShot{}).Where("id = ?", req.ShotIDs[0]).Updates(map[string]any{"dialogue": "", "speaker": "", "source_quote": lastLine}).Error; err != nil {
					t.Fatal(err)
				}
			} else {
				// 三个正常大小的镜头合计可超过剧本单章的 12000 字上限。
				if err := db.Model(&model.DramaShot{}).Where("episode_id = ?", "scene-episode").Updates(map[string]any{
					"image_prompt": strings.Repeat("画", 2000), "video_prompt": strings.Repeat("动", 2000), "action": strings.Repeat("看", 1000),
				}).Error; err != nil {
					t.Fatal(err)
				}
				if err := db.Model(&model.DramaShot{}).Where("id = ?", "scene-outside").Updates(map[string]any{
					"segment_index": 0, "speaker": "秦子武", "dialogue": lastLine, "source_quote": lastQuote,
				}).Error; err != nil {
					t.Fatal(err)
				}
				req.ShotIDs = append(req.ShotIDs, "scene-outside")
			}
			task := sceneSplitSubmit(t, s, req)
			rules, source, ok := strings.Cut(task.Prompt, "【对应原文】\n")
			if !ok || !strings.Contains(rules, "必须恰好输出 3 镜") {
				t.Fatal("the split must retain its requested shot count")
			}
			if strings.Contains(rules, "单集参考时长") || strings.Contains(rules, "全集约") {
				t.Error("the split inherited the whole episode duration or dialogue target")
			}
			if name == "silent" {
				if !strings.Contains(rules, "本段没有台词") || strings.Contains(rules, "单镜台词建议") || strings.Contains(rules, lastLine) {
					t.Error("a silent segment must keep dialogue empty even when sourceQuote contains words")
				}
			} else {
				if !strings.Contains(rules, "所选镜头的 2 条台词") || !strings.Contains(source, "走吧。") || !strings.Contains(source, lastLine) {
					t.Error("the split did not plan all selected dialogue")
				}
				if !strings.Contains(source, lastQuote) {
					t.Error("the last selected shot was cut off at the chapter limit")
				}
			}
		})
	}
}

func TestDramaSceneSplitCanStartBeforeAssetApproval(t *testing.T) {
	s, db, req := sceneSplitFixture(t)
	if err := db.Model(&model.DramaProduction{}).Where("project_id = ?", "scene-project").Updates(map[string]any{
		"guide_step": model.DramaGuideAssets, "stage": model.DramaStageBible,
	}).Error; err != nil {
		t.Fatal(err)
	}
	preflight, err := s.PreflightDramaSceneSplit("user", "scene-project", "scene-episode", req)
	if err != nil || preflight.Ready || !strings.Contains(preflight.Reason, "初次资产提取") {
		t.Fatalf("initial asset extraction should block the split: %+v %v", preflight, err)
	}
	if err := db.Model(&model.DramaProduction{}).Where("project_id = ?", "scene-project").Update("stage", model.DramaStageProduce).Error; err != nil {
		t.Fatal(err)
	}
	result := sceneSplitComplete(t, s, db, req, sceneSplitShots(req.TargetShotCount))
	if _, err := s.AdoptDramaSceneSplit("user", "scene-project", "scene-episode", DramaSceneSplitAdoptRequest{
		ExpectedRevision: req.ExpectedRevision, EpisodeRevision: req.EpisodeRevision, TakeID: result.TakeID,
	}); err != nil {
		t.Fatal(err)
	}
	p, err := s.repo.DramaProduction("scene-project")
	if err != nil || p.GuideStep != model.DramaGuideStory || p.Revision != *req.ExpectedRevision+1 {
		t.Fatalf("adoption should advance the guide without invalidating its result: %+v %v", p, err)
	}
}

func TestDramaSceneSplitTargetMustFitSpeakerChanges(t *testing.T) {
	s, db, req := sceneSplitFixture(t)
	req.TargetShotCount = 1
	for _, speaker := range []string{"秦子文", "秦子武"} {
		if err := db.Model(&model.DramaShot{}).Where("id = ?", req.ShotIDs[1]).Updates(map[string]any{
			"speaker": speaker, "dialogue": strings.Repeat("还有一件事。", 20),
		}).Error; err != nil {
			t.Fatal(err)
		}
		preflight, err := s.PreflightDramaSceneSplit("user", "scene-project", "scene-episode", req)
		if speaker == "秦子文" {
			if err != nil || !preflight.Ready {
				t.Fatalf("one speaker may continue across shots and use the duration retry: %+v %v", preflight, err)
			}
		} else if !isAppErrorStatus(err, 400) || !strings.Contains(err.Error(), "至少需要 2 镜") {
			t.Fatalf("one output shot cannot preserve two speakers: %+v %v", preflight, err)
		}
	}
}

func sceneSplitStart(t *testing.T, s *Service, db *gorm.DB, req DramaSceneSplitRequest) *model.Task {
	t.Helper()
	task := sceneSplitSubmit(t, s, req)
	if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Update("status", model.TaskStatusRunning).Error; err != nil {
		t.Fatal(err)
	}
	task, err := s.repo.Task(task.ID)
	if err != nil {
		t.Fatal(err)
	}
	return task
}

func sceneSplitComplete(t *testing.T, s *Service, db *gorm.DB, req DramaSceneSplitRequest, shots []production.ScriptShot) DramaSceneSplitResult {
	t.Helper()
	task := sceneSplitSubmit(t, s, req)
	if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Updates(map[string]any{"status": model.TaskStatusSucceeded, "progress": 100, "result_json": string(sceneSplitResultJSON(shots))}).Error; err != nil {
		t.Fatal(err)
	}
	history, err := s.DramaSceneSplits("user", "scene-project", "scene-episode")
	if err != nil || len(history) != 1 || history[0].Stale || history[0].Text == "" {
		t.Fatalf("history = %+v %v", history, err)
	}
	return history[0]
}

func sceneSplitShots(n int) []production.ScriptShot {
	rows := make([]production.ScriptShot, n)
	for i := range rows {
		rows[i] = production.ScriptShot{Scene: "卧室", Characters: []string{"秦子文"}, Action: "起身走向门口", DurationSeconds: 2, Camera: "推镜头", ImagePrompt: "秦子文走向门口", VideoPrompt: "平稳推近"}
	}
	rows[0].Speaker, rows[0].Dialogue = "秦子文", "走吧。"
	return rows
}

func TestDramaSceneSplitExplicitAdoptionKeepsOutsideAndPaidHistory(t *testing.T) {
	for _, target := range []int{1, 3} {
		t.Run(string(rune('0'+target)), func(t *testing.T) {
			s, db, req := sceneSplitFixture(t)
			req.TargetShotCount = target
			outside, _ := s.repo.DramaShot("scene-project", "scene-outside")
			outsideSegment, _ := s.repo.DramaSegment("scene-project", "scene-segment-1")
			result := sceneSplitComplete(t, s, db, req, sceneSplitShots(target))
			before, _ := s.repo.DramaShots("scene-episode")
			if len(before) != 3 {
				t.Fatal("completed draft modified existing shots")
			}
			_, err := s.AdoptDramaSceneSplit("user", "scene-project", "scene-episode", DramaSceneSplitAdoptRequest{ExpectedRevision: req.ExpectedRevision, EpisodeRevision: req.EpisodeRevision, TakeID: result.TakeID})
			if err != nil {
				t.Fatal(err)
			}
			after, _ := s.repo.DramaShots("scene-episode")
			if len(after) != target+1 || after[0].ID != "scene-shot-1" {
				t.Fatalf("range replacement = %+v", after)
			}
			currentOutside, _ := s.repo.DramaShot("scene-project", "scene-outside")
			outside.Position = currentOutside.Position
			if !reflect.DeepEqual(outside, currentOutside) {
				t.Fatalf("outside shot changed: %+v / %+v", outside, currentOutside)
			}
			currentOutsideSegment, _ := s.repo.DramaSegment("scene-project", "scene-segment-1")
			if !reflect.DeepEqual(outsideSegment, currentOutsideSegment) {
				t.Fatal("outside segment changed")
			}
			var media model.DramaShotMedia
			db.First(&media, "id = ?", "scene-media")
			if media.Status != model.DramaMediaStale || media.Revision != 3 || media.ResourceID != "old-image" || media.CurrentTakeID != "scene-image-take" {
				t.Fatalf("paid media not preserved stale: %+v", media)
			}
			var take model.DramaTake
			if err := db.First(&take, "id = ?", "scene-image-take").Error; err != nil || take.ResourceID != "old-image" {
				t.Fatal("old take lost")
			}
			segment, _ := s.repo.DramaSegment("scene-project", "scene-segment-0")
			if segment.PromptStatus != model.DramaMediaStale || segment.VideoStatus != model.DramaMediaStale || segment.VideoResourceID != "old-segment-video" || segment.ReferenceCastIDsJSON != `["scene-hero"]` {
				t.Fatalf("range segment references lost: %+v", segment)
			}
			p, _ := s.repo.DramaProduction("scene-project")
			if p.GuideStep != model.DramaGuideStory || p.Status != model.DramaStatusCompleted || p.Revision != 4 {
				t.Fatalf("workflow restarted: %+v", p)
			}
			history, err := s.DramaSceneSplits("user", "scene-project", "scene-episode")
			if err != nil || !history[0].Applied || history[0].Snapshot == nil || !strings.Contains(history[0].Snapshot.ShotsJSON, "scene-shot-2") || !strings.Contains(history[0].Snapshot.MediaJSON, "old-image") {
				t.Fatalf("old owner snapshot missing: %+v %v", history, err)
			}
			var tasks int64
			db.Model(&model.Task{}).Where("project_id = ?", "scene-project").Count(&tasks)
			if tasks != 1 {
				t.Fatal("adoption generated more tasks")
			}
		})
	}
}

func TestDramaSceneSplitRejectsBadScopesActiveTasksAndStaleInputs(t *testing.T) {
	s, db, req := sceneSplitFixture(t)
	if _, err := s.PreflightDramaSceneSplit("other", "scene-project", "scene-episode", req); err == nil {
		t.Fatal("foreign project accepted")
	}
	bad := req
	bad.ShotIDs = []string{"scene-shot-2"}
	if _, err := s.PreflightDramaSceneSplit("user", "scene-project", "scene-episode", bad); err == nil {
		t.Fatal("partial group accepted")
	}
	bad = req
	bad.TargetShotCount = 241
	if _, err := s.PreflightDramaSceneSplit("user", "scene-project", "scene-episode", bad); err == nil {
		t.Fatal("excess target accepted")
	}
	if err := db.Create(&model.Task{ID: "scene-active", ProjectID: "scene-project", UserID: "user", Status: model.TaskStatusQueued}).Error; err != nil {
		t.Fatal(err)
	}
	blocked, err := s.PreflightDramaSceneSplit("user", "scene-project", "scene-episode", req)
	if err != nil || blocked.Ready || blocked.Reason == "" {
		t.Fatalf("active task accepted %+v %v", blocked, err)
	}
	db.Delete(&model.Task{}, "id = ?", "scene-active")
	result := sceneSplitComplete(t, s, db, req, sceneSplitShots(3))
	db.Model(&model.DramaShot{}).Where("id = ?", "scene-shot-1").Update("camera", "希区柯克镜头")
	if _, err := s.AdoptDramaSceneSplit("user", "scene-project", "scene-episode", DramaSceneSplitAdoptRequest{ExpectedRevision: req.ExpectedRevision, EpisodeRevision: req.EpisodeRevision, TakeID: result.TakeID}); !isAppErrorStatus(err, 409) {
		t.Fatalf("changed camera accepted: %v", err)
	}
	var snapshots int64
	db.Model(&model.DramaSceneRevision{}).Count(&snapshots)
	if snapshots != 0 {
		t.Fatal("rejected adoption wrote history")
	}
}

func TestDramaSceneSplitRejectsChangedDialogueAssetsAndCount(t *testing.T) {
	for _, mutation := range []string{"dialogue", "asset", "count"} {
		t.Run(mutation, func(t *testing.T) {
			s, db, req := sceneSplitFixture(t)
			shots := sceneSplitShots(3)
			switch mutation {
			case "dialogue":
				shots[0].Dialogue = "新增台词"
			case "asset":
				shots[1].Characters = []string{"猜测人物"}
			case "count":
				shots = shots[:2]
			}
			result := sceneSplitComplete(t, s, db, req, shots)
			if _, err := s.AdoptDramaSceneSplit("user", "scene-project", "scene-episode", DramaSceneSplitAdoptRequest{ExpectedRevision: req.ExpectedRevision, EpisodeRevision: req.EpisodeRevision, TakeID: result.TakeID}); err == nil {
				t.Fatal("invalid generated result accepted")
			}
			current, _ := s.repo.DramaShots("scene-episode")
			if len(current) != 3 || current[0].Dialogue != "走吧。" {
				t.Fatal("rejected result changed source")
			}
		})
	}
}

func TestDramaSceneSplitPreservesReportedDurationInPreviewAndAdoption(t *testing.T) {
	for _, tc := range []struct {
		name       string
		characters int
		want       int64
	}{
		{name: "fit dialogue", characters: 26, want: 6077},
		{name: "retain overlong dialogue", characters: 46, want: 10522},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, db, req := sceneSplitFixture(t)
			line := strings.Repeat("话", tc.characters)
			if err := db.Model(&model.DramaShot{}).Where("id = ?", "scene-shot-1").Update("dialogue", line).Error; err != nil {
				t.Fatal(err)
			}
			shots := sceneSplitShots(3)
			shots[0].Dialogue = line
			shots[0].DurationSeconds = 5
			shots[1].DurationSeconds = 12
			result := sceneSplitComplete(t, s, db, req, shots)
			_, err := s.AdoptDramaSceneSplit("user", "scene-project", "scene-episode", DramaSceneSplitAdoptRequest{ExpectedRevision: req.ExpectedRevision, EpisodeRevision: req.EpisodeRevision, TakeID: result.TakeID})
			current, readErr := s.repo.DramaShots("scene-episode")
			if readErr != nil {
				t.Fatal(readErr)
			}
			if err != nil || len(current) != 4 || current[0].Dialogue != line {
				t.Fatalf("should adopt complete dialogue: %+v %v", current, err)
			}
			preview, err := production.ParseScript(result.Text)
			if err != nil || len(preview) != 3 || result.Error != "" {
				t.Fatalf("preview = %+v, result error = %q, parse error = %v", preview, result.Error, err)
			}
			for i, want := range []int64{tc.want, 12000, 5000} {
				if preview[i].DurationSeconds != float64(want)/1000 || current[i].DurationMs != want {
					t.Fatalf("shot %d preview = %gs, saved = %dms, want %dms", i+1, preview[i].DurationSeconds, current[i].DurationMs, want)
				}
			}
		})
	}
}

func TestDramaSceneSplitRetriesOverlongResultOnce(t *testing.T) {
	for _, succeeded := range []bool{true, false} {
		name := "fallback"
		if succeeded {
			name = "replacement"
		}
		t.Run(name, func(t *testing.T) {
			s, db, req := sceneSplitFixture(t)
			policy := defaultRuntimePolicy()
			policy.Task.ActiveTaskLimit = 1
			encoded, _ := json.Marshal(policy)
			if err := db.Create(&model.SystemSetting{Key: runtimePolicySettingKey, ValueJSON: string(encoded), UpdatedBy: "admin"}).Error; err != nil {
				t.Fatal(err)
			}
			firstLine, secondLine := strings.Repeat("甲", 23)+" ", strings.Repeat("乙", 23)
			dialogue := firstLine + secondLine
			if err := db.Model(&model.DramaShot{}).Where("id = ?", "scene-shot-1").Update("dialogue", dialogue).Error; err != nil {
				t.Fatal(err)
			}
			shots := sceneSplitShots(3)
			shots[0].Dialogue = dialogue
			parent := sceneSplitStart(t, s, db, req)
			initial := *parent
			resultJSON := sceneSplitResultJSON(shots)
			if err := s.saveTaskCompletionWithinStorageQuota(parent, resultJSON, nil, false); err != nil {
				t.Fatal(err)
			}
			if err := s.saveTaskCompletionWithinStorageQuota(&initial, resultJSON, nil, false); !errors.Is(err, repository.ErrTaskStateConflict) {
				t.Fatalf("stale parent completion = %v", err)
			}
			retry, err := s.repo.Task(dramaSceneRetryTaskID(parent.ID))
			if err != nil || !strings.Contains(retry.Prompt, dialogue) || retry.BillingOrderID == "" || retry.BillingOrderID == parent.BillingOrderID {
				t.Fatalf("invalid retry task: %+v %v", retry, err)
			}
			rows, err := s.DramaSceneSplits("user", "scene-project", "scene-episode")
			if err != nil || len(rows) != 1 || rows[0].Status != retry.Status || rows[0].Text != "" {
				t.Fatalf("the first draft must wait for retry completion: %+v %v", rows, err)
			}
			updates := map[string]any{"status": model.TaskStatusFailed}
			wantCount := 3
			if succeeded {
				first, second := shots[0], shots[0]
				first.Dialogue, second.Dialogue = firstLine, secondLine
				first.DurationSeconds, second.DurationSeconds = 6, 6
				raw, _ := json.Marshal(map[string]any{"replacements": []any{map[string]any{
					"shotNumber": 1, "shots": []production.ScriptShot{first, second},
				}}})
				body, _ := json.Marshal(map[string]string{"text": string(raw)})
				updates = map[string]any{"status": model.TaskStatusSucceeded, "result_json": string(body)}
				wantCount = 4
			}
			if err := db.Model(&model.Task{}).Where("id = ?", retry.ID).Updates(updates).Error; err != nil {
				t.Fatal(err)
			}
			rows, err = s.DramaSceneSplits("user", "scene-project", "scene-episode")
			if err != nil || len(rows) != 1 || rows[0].Status != model.TaskStatusSucceeded || rows[0].Error != "" {
				t.Fatalf("the recovered draft should be available: %+v %v", rows, err)
			}
			preview, err := production.ParseScript(rows[0].Text)
			if err != nil || len(preview) != wantCount {
				t.Fatalf("preview = %+v, want %d shots: %v", preview, wantCount, err)
			}
			if _, err := s.AdoptDramaSceneSplit("user", "scene-project", "scene-episode", DramaSceneSplitAdoptRequest{ExpectedRevision: req.ExpectedRevision, EpisodeRevision: req.EpisodeRevision, TakeID: rows[0].TakeID}); err != nil {
				t.Fatal(err)
			}
			current, err := s.repo.DramaShots("scene-episode")
			if err != nil || len(current) != wantCount+1 {
				t.Fatalf("adopted %d shots, want %d: %v", len(current), wantCount+1, err)
			}
			persistedDialogue := current[0].Dialogue
			if succeeded {
				persistedDialogue += current[1].Dialogue
				if current[0].DurationMs > production.GeneratedShotMaxMs || current[1].DurationMs > production.GeneratedShotMaxMs {
					t.Fatal("accepted replacements still exceed the threshold")
				}
			} else if current[0].DurationMs <= production.GeneratedShotMaxMs {
				t.Fatal("fallback truncated the original shot duration")
			}
			if persistedDialogue != dialogue {
				t.Fatalf("adoption altered combining the dialogue: %q", persistedDialogue)
			}
		})
	}
}

func TestDramaSceneSplitKeepsInitialWhenRetryCannotBeQueued(t *testing.T) {
	for _, scenario := range []string{"lost parent lease", "changed dialogue", "unknown scene", "budget consumed", "retry insert failed"} {
		t.Run(scenario, func(t *testing.T) {
			s, db, req := sceneSplitFixture(t)
			parent := sceneSplitStart(t, s, db, req)
			shots := sceneSplitShots(3)
			shots[0].DurationSeconds = 12
			walletBefore, err := s.repo.CreditAccount(parent.UserID)
			if err != nil {
				t.Fatal(err)
			}
			insertFailed := false
			switch scenario {
			case "lost parent lease":
				parent.LeaseOwner = "old-worker"
				if err := db.Model(&model.Task{}).Where("id = ?", parent.ID).Update("lease_owner", "new-worker").Error; err != nil {
					t.Fatal(err)
				}
			case "changed dialogue":
				shots[0].Dialogue = "改写的台词。"
			case "unknown scene":
				shots[0].Scene = "另一处场景"
			case "budget consumed":
				if err := db.Model(&model.DramaProduction{}).Where("project_id = ?", parent.ProjectID).Update("budget_microcredits", 100).Error; err != nil {
					t.Fatal(err)
				}
			case "retry insert failed":
				retryID := dramaSceneRetryTaskID(parent.ID)
				if err := db.Callback().Create().Before("gorm:create").Register("test:fail_scene_retry_insert", func(tx *gorm.DB) {
					if child, ok := tx.Statement.Dest.(*model.Task); ok && child.ID == retryID {
						insertFailed = true
						tx.AddError(errors.New("retry insert failed after credit reservation"))
					}
				}); err != nil {
					t.Fatal(err)
				}
			}
			err = s.saveTaskCompletionWithinStorageQuota(parent, sceneSplitResultJSON(shots), nil, false)
			if scenario == "lost parent lease" {
				if !errors.Is(err, repository.ErrTaskStateConflict) {
					t.Fatalf("stale parent completion = %v", err)
				}
			} else if err != nil || parent.Status != model.TaskStatusSucceeded {
				t.Fatalf("initial provider result should still be persisted: %+v, %v", parent, err)
			}
			retryID := dramaSceneRetryTaskID(parent.ID)
			if _, err := s.repo.Task(retryID); !errors.Is(err, gorm.ErrRecordNotFound) {
				t.Fatalf("unexpected retry task: %v", err)
			}
			var orders int64
			if err := db.Model(&model.BillingOrder{}).Where("task_id = ?", retryID).Count(&orders).Error; err != nil || orders != 0 {
				t.Fatalf("unexpected retry orders: %d, %v", orders, err)
			}
			walletAfter, err := s.repo.CreditAccount(parent.UserID)
			if err != nil || walletAfter.AvailableMicrocredits != walletBefore.AvailableMicrocredits || walletAfter.ReservedMicrocredits != walletBefore.ReservedMicrocredits {
				t.Fatalf("failed retry changed the wallet: before=%+v after=%+v err=%v", walletBefore, walletAfter, err)
			}
			if scenario == "retry insert failed" && !insertFailed {
				t.Fatal("retry did not reach the insert failure after credit reservation")
			}
		})
	}
}

func TestDramaSceneSplitCompletionPublishesRetryAtomically(t *testing.T) {
	s, db, req := sceneSplitFixture(t)
	line := strings.Repeat("甲", 23) + " " + strings.Repeat("乙", 23)
	if err := db.Model(&model.DramaShot{}).Where("id = ?", "scene-shot-1").Update("dialogue", line).Error; err != nil {
		t.Fatal(err)
	}
	parent := sceneSplitStart(t, s, db, req)
	shots := sceneSplitShots(3)
	shots[0].Dialogue = line
	retryID := dramaSceneRetryTaskID(parent.ID)
	var statusBeforeInsert model.TaskStatus
	var textBeforeInsert string
	var observed bool
	if err := db.Callback().Create().Before("gorm:create").Register("test:observe_scene_retry", func(tx *gorm.DB) {
		child, ok := tx.Statement.Dest.(*model.Task)
		if !ok || child.ID != retryID {
			return
		}
		rows, err := s.DramaSceneSplits("user", "scene-project", "scene-episode")
		if err != nil || len(rows) != 1 {
			t.Errorf("read while inserting the retry: %+v, %v", rows, err)
			return
		}
		observed = true
		statusBeforeInsert, textBeforeInsert = rows[0].Status, rows[0].Text
	}); err != nil {
		t.Fatal(err)
	}
	if err := s.saveTaskCompletionWithinStorageQuota(parent, sceneSplitResultJSON(shots), nil, false); err != nil {
		t.Fatal(err)
	}
	if !observed || statusBeforeInsert != model.TaskStatusRunning || textBeforeInsert != "" {
		t.Fatalf("before retry commit: observed=%v status=%q text=%q", observed, statusBeforeInsert, textBeforeInsert)
	}
	rows, err := s.DramaSceneSplits("user", "scene-project", "scene-episode")
	if err != nil || len(rows) != 1 || rows[0].Status != model.TaskStatusQueued || rows[0].Text != "" {
		t.Fatalf("after retry commit: %+v, %v", rows, err)
	}
}

func TestDramaSceneSplitAllowsInitialQuoteWhenBudgetCannotCoverRetry(t *testing.T) {
	s, db, req := sceneSplitFixture(t)
	if err := db.Model(&model.DramaProduction{}).Where("project_id = ?", "scene-project").Update("budget_microcredits", 150).Error; err != nil {
		t.Fatal(err)
	}
	plan, err := s.prepareDramaSceneSplit(s.repo, "user", "scene-project", "scene-episode", req)
	if err != nil || !plan.view.Ready || plan.view.AmountMicrocredits != 100 || plan.metadata.DurationRetry != nil {
		t.Fatalf("the initial call fits the project budget: %+v %v", plan, err)
	}
}

func TestDramaSceneSplitHistoryPreservesAdoptedDurations(t *testing.T) {
	s, db, req := sceneSplitFixture(t)
	shots := sceneSplitShots(3)
	shots[0].DurationSeconds = 12
	result := sceneSplitComplete(t, s, db, req, shots)
	if _, err := s.AdoptDramaSceneSplit("user", "scene-project", "scene-episode", DramaSceneSplitAdoptRequest{ExpectedRevision: req.ExpectedRevision, EpisodeRevision: req.EpisodeRevision, TakeID: result.TakeID}); err != nil {
		t.Fatal(err)
	}
	checkHistory := func(wantSeconds float64, modelOutput bool) *model.DramaSceneRevision {
		t.Helper()
		history, err := s.DramaSceneSplits("user", "scene-project", "scene-episode")
		if err != nil || len(history) != 1 || !history[0].Applied || history[0].Snapshot == nil {
			t.Fatalf("applied history = %+v %v", history, err)
		}
		applied, err := production.ParseScript(history[0].Text)
		if err != nil || len(applied) != 3 || applied[0].DurationSeconds != wantSeconds || history[0].ModelOutput != modelOutput {
			t.Fatalf("history duration should be %gs (unadjusted model output = %t): %+v, got flag %t, err %v", wantSeconds, modelOutput, applied, history[0].ModelOutput, err)
		}
		return history[0].Snapshot
	}
	snapshot := checkHistory(12, false)
	if snapshot.NewShotDurationsJSON != "[12000,5000,5000]" {
		t.Fatalf("saved durations = %s", snapshot.NewShotDurationsJSON)
	}
	setSnapshotDurations := func(value any) {
		t.Helper()
		if err := db.Model(&model.DramaSceneRevision{}).Where("id = ?", snapshot.ID).Update("new_shot_durations_json", value).Error; err != nil {
			t.Fatal(err)
		}
	}
	setSnapshotDurations(nil)
	checkHistory(12, false)
	setSnapshotDurations(snapshot.NewShotDurationsJSON)

	settings := DramaSettings{}
	settings.Storyboard.Pacing = production.PacingFast
	if err := s.repo.UpdateDramaEpisodeUser("scene-episode", map[string]any{"settings_json": encodeDramaSettings(settings)}); err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&model.DramaShot{}).Where("id = ?", "scene-shot-1").Updates(map[string]any{"duration_ms": 7000, "updated_at": snapshot.CreatedAt.Add(time.Second)}).Error; err != nil {
		t.Fatal(err)
	}
	checkHistory(12, false)
	setSnapshotDurations(nil)
	checkHistory(12, true)
}

func TestDramaSceneSplitCameraPresetReachesVideoRequest(t *testing.T) {
	s, _, _ := sceneSplitFixture(t)
	input, err := s.dramaShotMediaInput(s.repo, "user", model.DramaShot{ProjectID: "scene-project", EpisodeID: "scene-episode", ID: "scene-shot-1", Camera: "希区柯克镜头"}, "video", DramaShotMediaConfig{Prompt: "秦子文站在门口", Operation: "text_to_video"})
	if err != nil || !strings.Contains(stringValue(input["prompt"]), "背景透视发生变化") {
		t.Fatalf("camera preset missing from actual request: %+v %v", input, err)
	}
}

func TestDramaSceneSplitLegacySceneScopeIsStaleAndCannotBeAdopted(t *testing.T) {
	s, db, req := sceneSplitFixture(t)
	result := sceneSplitComplete(t, s, db, req, sceneSplitShots(3))
	task, _ := s.repo.Task(result.TaskID)
	var input map[string]any
	if err := json.Unmarshal([]byte(task.InputJSON), &input); err != nil {
		t.Fatal(err)
	}
	input["metadata"].(map[string]any)["shotIds"] = []string{"scene-shot-1", "scene-shot-2", "scene-outside"}
	encoded, _ := json.Marshal(input)
	if err := db.Model(&model.Task{}).Where("id = ?", task.ID).Update("input_json", string(encoded)).Error; err != nil {
		t.Fatal(err)
	}
	history, err := s.DramaSceneSplits("user", "scene-project", "scene-episode")
	if err != nil || len(history) != 1 || !history[0].Stale || history[0].Text == "" {
		t.Fatalf("legacy scene scope lost its historical draft or remained adoptable: %+v %v", history, err)
	}
	before, _ := s.repo.DramaShots("scene-episode")
	if _, err := s.AdoptDramaSceneSplit("user", "scene-project", "scene-episode", DramaSceneSplitAdoptRequest{ExpectedRevision: req.ExpectedRevision, EpisodeRevision: req.EpisodeRevision, TakeID: result.TakeID}); err == nil {
		t.Fatal("legacy cross-segment scope was adopted")
	}
	after, _ := s.repo.DramaShots("scene-episode")
	if !reflect.DeepEqual(before, after) {
		t.Fatal("legacy scope changed saved shots")
	}
}

func TestDramaSceneSplitRequiresCompleteSingleSegment(t *testing.T) {
	s, db, req := sceneSplitFixture(t)
	if err := db.Model(&model.DramaShot{}).Where("id = ?", "scene-outside").Update("scene", "卧室").Error; err != nil {
		t.Fatal(err)
	}
	for name, ids := range map[string][]string{
		"partial_start": {"scene-shot-1"},
		"partial_end":   {"scene-shot-2"},
		"cross_segment": {"scene-shot-1", "scene-shot-2", "scene-outside"},
		"reversed":      {"scene-shot-2", "scene-shot-1"},
		"duplicate":     {"scene-shot-1", "scene-shot-1"},
	} {
		t.Run(name, func(t *testing.T) {
			bad := req
			bad.ShotIDs = ids
			if _, err := s.PreflightDramaSceneSplit("user", "scene-project", "scene-episode", bad); err == nil {
				t.Fatal("invalid segment scope accepted")
			}
		})
	}
	for _, ids := range [][]string{req.ShotIDs, {"scene-outside"}} {
		valid := req
		valid.ShotIDs = ids
		preflight, err := s.PreflightDramaSceneSplit("user", "scene-project", "scene-episode", valid)
		if err != nil || !preflight.Ready {
			t.Fatalf("same scene in a neighboring segment enlarged the required scope: %+v %v", preflight, err)
		}
	}
	if err := db.Delete(&model.DramaSegment{}, "id = ?", "scene-segment-0").Error; err != nil {
		t.Fatal(err)
	}
	if _, err := s.PreflightDramaSceneSplit("user", "scene-project", "scene-episode", req); err == nil {
		t.Fatal("shots without a real segment accepted")
	}
}

func TestDramaSceneSplitAllowsSourceScenesWithinOneSegment(t *testing.T) {
	for _, mutation := range []string{"valid", "outside_scene", "new_scene", "outside_dialogue", "ambiguous_scene"} {
		t.Run(mutation, func(t *testing.T) {
			s, db, req := sceneSplitFixture(t)
			for id, updates := range map[string]map[string]any{
				"scene-shot-1":  {"scene_cast_id": "bedroom", "segment_title": "起身出门"},
				"scene-shot-2":  {"scene": "走廊", "scene_cast_id": "corridor", "segment_title": "起身出门"},
				"scene-outside": {"speaker": "秦子文", "dialogue": "段外独白。"},
			} {
				if err := db.Model(&model.DramaShot{}).Where("id = ?", id).Updates(updates).Error; err != nil {
					t.Fatal(err)
				}
			}
			before, _ := s.repo.DramaShots("scene-episode")
			shots := sceneSplitShots(3)
			shots[1].Scene = "走廊"
			switch mutation {
			case "outside_scene":
				shots[1].Scene = "院子"
			case "new_scene":
				shots[1].Scene = "猜测场景"
			case "outside_dialogue":
				shots[1].Speaker, shots[1].Dialogue = "秦子文", "段外独白。"
			case "ambiguous_scene":
				if err := db.Model(&model.DramaShot{}).Where("id = ?", "scene-shot-2").Update("scene", "卧室").Error; err != nil {
					t.Fatal(err)
				}
				if _, err := s.PreflightDramaSceneSplit("user", "scene-project", "scene-episode", req); err == nil {
					t.Fatal("ambiguous scene references passed preflight")
				}
				var tasks int64
				db.Model(&model.Task{}).Where("project_id = ?", "scene-project").Count(&tasks)
				if tasks != 0 {
					t.Fatal("ambiguous scene references created a task")
				}
				return
			}
			result := sceneSplitComplete(t, s, db, req, shots)
			task, _ := s.repo.Task(result.TaskID)
			if !strings.Contains(task.Prompt, "仅重拆上述原第1段的全部镜头") || !strings.Contains(task.Prompt, "起身出门") || strings.Contains(task.Prompt, "scene-outside") || strings.Contains(task.Prompt, "段外独白。") {
				t.Fatal("actual model request was not bounded to the complete source segment")
			}
			_, err := s.AdoptDramaSceneSplit("user", "scene-project", "scene-episode", DramaSceneSplitAdoptRequest{ExpectedRevision: req.ExpectedRevision, EpisodeRevision: req.EpisodeRevision, TakeID: result.TakeID})
			after, _ := s.repo.DramaShots("scene-episode")
			if mutation != "valid" {
				if err == nil {
					t.Fatal("adoption accepted an invalid source-segment result")
				}
				var snapshots int64
				db.Model(&model.DramaSceneRevision{}).Count(&snapshots)
				if snapshots != 0 || !reflect.DeepEqual(before, after) {
					t.Fatal("rejected adoption changed saved shots or history")
				}
				return
			}
			if err != nil || len(after) != 4 {
				t.Fatalf("cross-scene segment adoption failed: %+v %v", after, err)
			}
			for i, scene := range []string{"卧室", "走廊", "卧室"} {
				if after[i].SegmentIndex != 0 || after[i].SegmentTitle != "起身出门" || after[i].Scene != scene || after[i].SceneCastID != map[string]string{"卧室": "bedroom", "走廊": "corridor"}[scene] {
					t.Fatalf("source scene identity or segment identity changed: %+v", after[i])
				}
			}
			before[2].Position = after[3].Position
			if !reflect.DeepEqual(before[2], after[3]) {
				t.Fatal("a shot outside the source segment changed")
			}
		})
	}
}

func TestDramaSceneSplitReindexKeepsOutsideMediaAndStoryboardsUsable(t *testing.T) {
	s, db, req := sceneSplitFixture(t)
	outside, err := s.repo.DramaShot("scene-project", "scene-outside")
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&model.DramaShotMedia{ID: "outside-shot-media", ProjectID: "scene-project", EpisodeID: "scene-episode", ShotID: outside.ID, Kind: "image", Revision: 1, Status: model.DramaMediaReady, ResourceID: "outside-image", ScriptHash: dramaShotScriptHash(*outside), ConfigJSON: `{}`}).Error; err != nil {
		t.Fatal(err)
	}
	board, err := s.CreateDramaStoryboard("user", "scene-project", DramaStoryboardCreateRequest{ClientOperationID: "outside-board", ShotIDs: []string{outside.ID}, Rows: 2, Columns: 2, Config: DramaShotMediaConfig{Operation: "text_to_image"}})
	if err != nil {
		t.Fatal(err)
	}
	result := sceneSplitComplete(t, s, db, req, sceneSplitShots(3))
	if _, err := s.AdoptDramaSceneSplit("user", "scene-project", "scene-episode", DramaSceneSplitAdoptRequest{ExpectedRevision: req.ExpectedRevision, EpisodeRevision: req.EpisodeRevision, TakeID: result.TakeID}); err != nil {
		t.Fatal(err)
	}
	shifted, _ := s.repo.DramaShot("scene-project", outside.ID)
	if shifted.Position != outside.Position+1 {
		t.Fatal("outside shot was not reindexed")
	}
	media, err := s.DramaShotMedia("user", "scene-project", outside.ID, "image")
	if err != nil || media.Status != model.DramaMediaReady || media.ResourceID != "outside-image" {
		t.Fatalf("outside saved media became stale after reindex: %+v %v", media, err)
	}
	currentBoard, err := s.DramaStoryboard("user", "scene-project", board.ID)
	if err != nil || currentBoard.Status != "draft" {
		t.Fatalf("outside storyboard became stale after reindex: %+v %v", currentBoard, err)
	}
	if err := db.Model(&model.DramaShot{}).Where("id = ?", outside.ID).Update("action", "改为跑出院子").Error; err != nil {
		t.Fatal(err)
	}
	media, _ = s.DramaShotMedia("user", "scene-project", outside.ID, "image")
	currentBoard, _ = s.DramaStoryboard("user", "scene-project", board.ID)
	if media.Status != model.DramaMediaStale || currentBoard.Status != "stale" {
		t.Fatal("actual script changes no longer invalidate saved media and storyboards")
	}
}

func TestDramaSceneSplitGenericRetryRequiresFreshPreflight(t *testing.T) {
	s, db, req := sceneSplitFixture(t)
	result := sceneSplitComplete(t, s, db, req, sceneSplitShots(3))
	if err := db.Model(&model.Task{}).Where("id = ?", result.TaskID).Update("status", model.TaskStatusFailed).Error; err != nil {
		t.Fatal(err)
	}
	var before model.CreditAccount
	db.First(&before, "user_id = ?", "user")
	if _, err := s.RetryTask("user", result.TaskID); !isAppErrorStatus(err, 400) {
		t.Fatalf("generic retry bypassed scene preflight: %v", err)
	}
	var tasks int64
	db.Model(&model.Task{}).Where("project_id = ?", "scene-project").Count(&tasks)
	var after model.CreditAccount
	db.First(&after, "user_id = ?", "user")
	if tasks != 1 || before.AvailableMicrocredits != after.AvailableMicrocredits || before.ReservedMicrocredits != after.ReservedMicrocredits {
		t.Fatal("rejected generic retry created a task or changed the wallet")
	}
}
