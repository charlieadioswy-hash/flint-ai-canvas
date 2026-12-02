package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	"yingce/backend/internal/model"
	"yingce/backend/internal/production"
)

func TestDramaStoryboardChecksSpeakerTurnsBeforeSubmitting(t *testing.T) {
	for _, tc := range []struct {
		name, source string
		fixed        int
		wantError    string
	}{
		{"over 240 alternating turns", strings.Repeat("甲：走吧。\n乙：别走。\n", 120) + "甲：走吧。", 0, "至少需要 241 镜"},
		{"fixed below speaker turns", "甲：走吧。\n乙：别走。\n甲：走吧。", 2, "至少需要 3 镜"},
		{"same speaker can continue", "甲：慢慢走。\n甲：我等你。", 1, ""},
		{"unattributed quotation", "甲：慢慢走。\n门外传来声音，“我等你。”", 1, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newDramaGuideRevisionFixture(t, model.DramaGuideStory)
			projectID, episodeID := f.summary.Project.ID, f.shot.EpisodeID
			project, p, err := f.svc.dramaForUser("usr-drama", projectID)
			if err != nil {
				t.Fatal(err)
			}
			episode, err := f.svc.repo.DramaEpisode(projectID, episodeID)
			if err != nil {
				t.Fatal(err)
			}
			if err := f.fake.db.Model(&model.ProjectUnit{}).Where("id IN ?", decodeStringList(episode.ChapterIDsJSON)).Update("source_text", tc.source).Error; err != nil {
				t.Fatal(err)
			}
			settings := parseDramaSettings(p.SettingsJSON)
			if tc.fixed > 0 {
				settings.Storyboard.ShotCountMode, settings.Storyboard.TargetShotCount = production.ShotCountFixed, tc.fixed
			}
			if err := f.svc.repo.UpdateDramaEpisodeUser(episodeID, map[string]any{"source_format": production.SourceScript, "settings_json": encodeDramaSettings(settings), "stage": model.DramaEpisodeScript}); err != nil {
				t.Fatal(err)
			}
			run := &dramaRun{s: f.svc, project: project, production: p, settings: settings}
			_, _, err = run.submitScript(&model.DramaJob{ID: newID(), EpisodeID: episodeID, Kind: model.DramaJobScript})
			if tc.wantError == "" {
				if err != nil || f.fake.byKind["script"] != 1 {
					t.Fatalf("feasible source must be submitted: tasks=%v err=%v", f.fake.byKind, err)
				}
			} else if err == nil || !strings.Contains(err.Error(), tc.wantError) || len(f.fake.requests) != 0 {
				t.Fatalf("an impossible speaker count must be rejected before creating a task: tasks=%v err=%v", f.fake.byKind, err)
			}
		})
	}
}

func TestDramaImportStoryboardKeepsAllShotsOrRejectsSource(t *testing.T) {
	episode := &model.DramaEpisode{SourceFormat: production.SourceStoryboard}
	shots := make([]production.ScriptShot, production.MaxScriptShots)
	for i := range shots {
		shots[i] = production.ScriptShot{Action: "抬头", Dialogue: "走吧。"}
	}
	for _, count := range []int{production.MaxScriptShots, production.MaxScriptShots + 1} {
		if count > len(shots) {
			shots = append(shots, production.ScriptShot{Dialogue: "最后一句。"})
		}
		raw, err := json.Marshal(shots)
		if err != nil {
			t.Fatal(err)
		}
		table := "|画面|台词|\n|---|---|\n" + strings.Repeat("|抬头|走吧。|\n", count)
		for _, source := range []string{string(raw), table} {
			got, err := readDramaStoryboardSource(episode, []production.Chapter{{Text: source}})
			if count == production.MaxScriptShots {
				if err != nil || len(got) != count {
					t.Fatalf("valid %d-shot import: %d shots, %v", count, len(got), err)
				}
			} else if err == nil || !strings.Contains(err.Error(), "241") || got != nil {
				t.Fatalf("over-limit import must produce an error instead of a partial draft: %d shots, %v", len(got), err)
			}
		}
	}
}

func TestDramaStoryboardImportCanCorrectSourceBeforeReplacingShots(t *testing.T) {
	const userID = "usr-drama"
	valid := "|画面|台词|\n|---|---|\n" + strings.Repeat("|车站| |\n", production.MaxScriptShots-1) + "|最后一镜| |\n"
	for _, action := range []string{"start", "replace", "preview", "automatic"} {
		t.Run(action, func(t *testing.T) {
			svc, fake := newDramaTestService(t)
			summary := createGuidedDrama(t, svc, DramaChapterInput{Title: "分镜", Text: valid + "|多出一镜| |"})
			projectID, episodeID := summary.Project.ID, summary.Episodes[0].ID
			if err := svc.repo.UpdateDramaProduction(projectID, map[string]any{"status": model.DramaStatusRunning, "stage": model.DramaStageProduce, "guide_step": model.DramaGuideStory, "plan_done": true}); err != nil {
				t.Fatal(err)
			}
			settings := summary.Production.Settings
			settings.Storyboard.SegmentMode = production.SegmentFixed
			fields := map[string]any{"source_format": production.SourceStoryboard, "settings_json": encodeDramaSettings(settings), "stage": model.DramaEpisodeDraft}
			start := svc.EnsureDramaEpisodeStoryboard
			if action == "automatic" {
				fields["stage"] = model.DramaEpisodeScript
				start = svc.RescriptDramaEpisode
			} else if action != "start" {
				fields["stage"], fields["shot_count"] = model.DramaEpisodeReview, 1
				if err := fake.db.Create(&model.DramaShot{ID: "existing", ProjectID: projectID, EpisodeID: episodeID, Action: "原镜头"}).Error; err != nil {
					t.Fatal(err)
				}
				if err := fake.db.Create(&model.DramaSegment{ID: "existing-segment", ProjectID: projectID, EpisodeID: episodeID, Revision: 1}).Error; err != nil {
					t.Fatal(err)
				}
				start = svc.RescriptDramaEpisode
				if action == "preview" {
					start = svc.PreviewDramaEpisodeStoryboard
				}
			}
			if err := svc.repo.UpdateDramaEpisodeUser(episodeID, fields); err != nil {
				t.Fatal(err)
			}
			before, err := svc.repo.DramaEpisode(projectID, episodeID)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := start(userID, projectID, episodeID); !isAppErrorStatus(err, 400) || !strings.Contains(err.Error(), "241") {
				t.Fatalf("oversized source must be rejected on submission: %v", err)
			}
			after, err := svc.repo.DramaEpisode(projectID, episodeID)
			if err != nil || after.Revision != before.Revision || after.Stage != before.Stage || after.StoryboardDraftJSON != "" {
				t.Fatalf("rejected import changed the episode: %+v, %v", after, err)
			}
			saved, err := svc.repo.DramaShots(episodeID)
			if err != nil || len(saved) != before.ShotCount || len(saved) > 0 && saved[0].ID != "existing" {
				t.Fatalf("rejected import replaced existing shots: %+v, %v", saved, err)
			}
			if action == "automatic" {
				runDramaTicks(t, svc, projectID, 1)
				failed, err := svc.repo.DramaEpisode(projectID, episodeID)
				if err != nil || !strings.Contains(failed.Error, "241") || !strings.Contains(failed.Error, "重新改编本集") {
					t.Fatalf("automatic import must explain how to recover: %+v, %v", failed, err)
				}
				if _, err := svc.EnsureDramaEpisodeStoryboard(userID, projectID, episodeID); err == nil || !strings.Contains(err.Error(), "重新改编本集") {
					t.Fatalf("opening a failed automatic import must point to rescripting: %v", err)
				}
			}
			currentProduction, err := svc.repo.DramaProduction(projectID)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := svc.UpdateDramaChapter(userID, projectID, decodeStringList(before.ChapterIDsJSON)[0], UpdateDramaChapterRequest{Text: &valid, ExpectedRevision: &currentProduction.Revision}); err != nil {
				t.Fatal(err)
			}
			current, err := start(userID, projectID, episodeID)
			if err != nil {
				t.Fatal(err)
			}
			if action == "preview" {
				if current.StoryboardDraft == nil || len(current.StoryboardDraft.Shots) != production.MaxScriptShots || current.StoryboardDraft.Shots[production.MaxScriptShots-1].Action != "最后一镜" || len(current.Shots) != 1 || current.Shots[0].ID != "existing" {
					t.Fatal("corrected preview must include all 240 shots while retaining the current storyboard")
				}
			} else {
				runDramaTicks(t, svc, projectID, 1)
				saved, err = svc.repo.DramaShots(episodeID)
				if err != nil || len(saved) != production.MaxScriptShots || saved[production.MaxScriptShots-1].Action != "最后一镜" {
					t.Fatalf("corrected import returned %d shots: %v", len(saved), err)
				}
			}
			if fake.byKind[model.DramaJobScript] != 0 {
				t.Fatal("importing the corrected table must not submit a script generation task")
			}
		})
	}
}

func TestDramaUnstructuredStoryboardPreviewQueuesTranscription(t *testing.T) {
	f := newDramaGuideRevisionFixture(t, model.DramaGuideStory)
	projectID, episodeID := f.summary.Project.ID, f.shot.EpisodeID
	settings := f.summary.Production.Settings
	settings.Storyboard.SegmentMode = production.SegmentFixed
	if err := f.svc.repo.UpdateDramaProduction(projectID, map[string]any{"stage": model.DramaStageProduce, "status": model.DramaStatusRunning, "plan_done": true}); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.repo.UpdateDramaEpisodeUser(episodeID, map[string]any{"source_format": production.SourceStoryboard, "settings_json": encodeDramaSettings(settings), "stage": model.DramaEpisodeReview, "shot_count": 1}); err != nil {
		t.Fatal(err)
	}
	current, err := f.svc.PreviewDramaEpisodeStoryboard("usr-drama", projectID, episodeID)
	if err != nil || len(current.Shots) != 1 || current.Shots[0].ID != f.shot.ID || current.StoryboardDraft != nil {
		t.Fatalf("unstructured source should queue a preview and preserve existing shots: %v", err)
	}
	runDramaTicks(t, f.svc, projectID, 1)
	if f.fake.byKind[model.DramaJobScript] != 1 {
		t.Fatal("unstructured storyboard did not reach the transcription model")
	}
}

func TestDramaScriptShotCountUsesEpisodeMode(t *testing.T) {
	for _, tc := range []struct {
		name        string
		mode        string
		format      string
		count       int
		imported    bool
		wantFailure bool
	}{
		{name: "smart retains all 29 shots for a 27-shot reference", mode: "smart", count: 29},
		{name: "saved count without mode is only a reference", count: 29},
		{name: "fixed rejects mismatched count", mode: "fixed", count: 29, wantFailure: true},
		{name: "fixed accepts requested count", mode: "fixed", count: 27},
		{name: "import preserves original count despite fixed setting", mode: "fixed", count: 29, imported: true},
		{name: "AI transcription preserves source storyboard count", mode: "fixed", format: production.SourceStoryboard, count: 29},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc, fake := newDramaTestService(t)
			projectID := newDramaMaterialProject(t, svc, "镜头数模式")
			project, p, err := svc.dramaForUser("usr-drama", projectID)
			if err != nil {
				t.Fatal(err)
			}
			settings := parseDramaSettings(p.SettingsJSON)
			settings.Storyboard.ShotCountMode = tc.mode
			settings.Storyboard.TargetShotCount = 27
			raw, err := json.Marshal(settings)
			if err != nil {
				t.Fatal(err)
			}
			if tc.mode == "" && strings.Contains(string(raw), "shotCountMode") {
				t.Fatal("legacy fixture must omit the mode field")
			}
			episode := model.DramaEpisode{ID: newID(), ProjectID: projectID, Number: 1, Stage: model.DramaEpisodeScript, SourceFormat: tc.format, SettingsJSON: string(raw), Revision: 1}
			if err := fake.db.Create(&episode).Error; err != nil {
				t.Fatal(err)
			}
			shots := make([]production.ScriptShot, tc.count)
			for i := range shots {
				shots[i] = production.ScriptShot{Scene: "原场景", Speaker: "旁白", Dialogue: fmt.Sprintf("原文台词%d", i+1), Action: fmt.Sprintf("原镜头%d", i+1), DurationSeconds: 3}
			}
			run := &dramaRun{s: svc, project: project, production: p, settings: parseDramaSettings(p.SettingsJSON)}
			job := &model.DramaJob{EpisodeID: episode.ID, PayloadJSON: encodeDramaRevision(episode.Revision), TaskID: "shot-count-result"}
			if tc.imported {
				err = run.applyScriptShots(&episode, shots, nil, production.ScriptEpisode{}, true, nil)
			} else {
				text, _ := json.Marshal(map[string]any{"shots": shots})
				body, _ := json.Marshal(map[string]string{"text": string(text)})
				err = run.applyScript(job, &model.Task{ID: job.TaskID, ResultJSON: string(body)})
			}
			stored, readErr := svc.repo.DramaShots(episode.ID)
			if readErr != nil {
				t.Fatal(readErr)
			}
			if tc.wantFailure {
				var issue *dramaResultIssue
				if !errors.As(err, &issue) || !job.ResultUnusable() || len(stored) != 0 {
					t.Fatalf("fixed mismatch must reject the result before writing shots and mark it unusable: err=%v, job=%+v, shots=%d", err, job, len(stored))
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			current, err := svc.repo.DramaEpisode(projectID, episode.ID)
			if err != nil || len(stored) != tc.count || current.ShotCount != tc.count || current.Stage != model.DramaEpisodePrompts {
				t.Fatalf("all returned shots must be stored and advance the episode: shots=%d episode=%+v err=%v", len(stored), current, err)
			}
			for i := range shots {
				if stored[i].Action != shots[i].Action || stored[i].Dialogue != shots[i].Dialogue {
					t.Fatalf("shot %d was rewritten or truncated: %+v", i+1, stored[i])
				}
			}
			if len(fake.requests) != 0 {
				t.Fatal("applying an existing result must not call a model")
			}
		})
	}
}

func TestDramaFixedShotCountRetryGeneratesFreshResult(t *testing.T) {
	fixture := newDramaGuideRevisionFixture(t, model.DramaGuideStory)
	episode, task, job := seedDramaScriptRetry(t, fixture, `{"shots":[{"scene":"原场景","action":"镜头一"},{"scene":"原场景","action":"镜头二"},{"scene":"原场景","action":"镜头三"}]}`, "待核对结果")
	p, err := fixture.svc.repo.DramaProduction(episode.ProjectID)
	if err != nil {
		t.Fatal(err)
	}
	settings := parseDramaSettings(p.SettingsJSON)
	settings.Storyboard.ShotCountMode, settings.Storyboard.TargetShotCount = "fixed", 2
	if err := fixture.fake.db.Model(&model.DramaEpisode{}).Where("id = ?", episode.ID).Update("settings_json", encodeDramaSettings(settings)).Error; err != nil {
		t.Fatal(err)
	}
	job.Status = model.DramaJobRunning
	if err := fixture.svc.repo.SaveDramaJob(&job); err != nil {
		t.Fatal(err)
	}
	run := &dramaRun{s: fixture.svc, project: &fixture.summary.Project, production: p, settings: parseDramaSettings(p.SettingsJSON)}
	if err := run.syncRunningJob(&job); err != nil {
		t.Fatal(err)
	}
	if job.Status != model.DramaJobFailed || !job.ResultUnusable() || strings.Contains(job.Error, "重试不重复生成") {
		t.Fatalf("fixed mismatch must remain a result error rather than a replayable persistence error: %+v", job)
	}
	result, err := fixture.svc.RetryFailedDramaEpisode("usr-drama", episode.ProjectID, episode.ID)
	if err != nil || result["jobs"] != 1 {
		t.Fatalf("retry mismatched fixed result: %+v %v", result, err)
	}
	runDramaTicks(t, fixture.svc, episode.ProjectID, 3)
	if err := fixture.fake.db.First(&job, "id = ?", job.ID).Error; err != nil {
		t.Fatal(err)
	}
	if job.Status != model.DramaJobFailed || job.TaskID != task.ID || !job.ResultUnusable() {
		t.Fatalf("the rejected task must remain unchanged as history: %+v", job)
	}
	if fixture.fake.byKind[model.DramaJobScript] != 1 {
		t.Fatalf("retry must submit one fresh script rather than replay the rejected result: %v", fixture.fake.byKind)
	}
	shots, err := fixture.svc.repo.DramaShots(episode.ID)
	if err != nil || len(shots) != 2 || shots[0].ID == fixture.shot.ID {
		t.Fatalf("the fresh correctly sized result must replace the prior shots: %+v %v", shots, err)
	}
	storedTask, err := fixture.svc.repo.Task(task.ID)
	if err != nil || storedTask.ResultJSON != task.ResultJSON {
		t.Fatalf("the original model result must stay available in history: %+v %v", storedTask, err)
	}
}

func TestDramaSmartShotCountRetryReusesOriginalResult(t *testing.T) {
	fixture := newDramaGuideRevisionFixture(t, model.DramaGuideStory)
	shots := make([]production.ScriptShot, 29)
	for i := range shots {
		shots[i] = production.ScriptShot{Scene: "原场景", Action: fmt.Sprintf("原镜头%d", i+1), DurationSeconds: 3}
	}
	text, _ := json.Marshal(map[string]any{"shots": shots})
	episode, task, job := seedDramaScriptRetry(t, fixture, string(text), "结果处理失败（保留原任务，重试不重复生成）：模型返回 29 镜，未满足指定的 27 镜；请调整镜头数或重试")
	p, err := fixture.svc.repo.DramaProduction(episode.ProjectID)
	if err != nil {
		t.Fatal(err)
	}
	settings := parseDramaSettings(p.SettingsJSON)
	settings.Storyboard.ShotCountMode, settings.Storyboard.TargetShotCount = "", 27
	raw, _ := json.Marshal(settings)
	if strings.Contains(string(raw), "shotCountMode") {
		t.Fatal("production regression must use a saved reference without a mode field")
	}
	if err := fixture.fake.db.Model(&model.DramaEpisode{}).Where("id = ?", episode.ID).Update("settings_json", string(raw)).Error; err != nil {
		t.Fatal(err)
	}
	result, err := fixture.svc.RetryFailedDramaEpisode("usr-drama", episode.ProjectID, episode.ID)
	if err != nil || result["jobs"] != 1 {
		t.Fatalf("retry existing count failure: %+v %v", result, err)
	}
	runDramaTicks(t, fixture.svc, episode.ProjectID, 1)
	if err := fixture.fake.db.First(&job, "id = ?", job.ID).Error; err != nil {
		t.Fatal(err)
	}
	if job.Status != model.DramaJobSucceeded || job.TaskID != task.ID || fixture.fake.byKind[model.DramaJobScript] != 0 {
		t.Fatalf("recovery must apply the original task without generating another script: job=%+v calls=%v", job, fixture.fake.byKind)
	}
	stored, err := fixture.svc.repo.DramaShots(episode.ID)
	if err != nil || len(stored) != len(shots) {
		t.Fatalf("all 29 original shots must be recovered: count=%d err=%v", len(stored), err)
	}
	for i := range stored {
		if stored[i].Action != shots[i].Action {
			t.Fatalf("recovery rewrote original shot %d: %+v", i+1, stored[i])
		}
	}
}
