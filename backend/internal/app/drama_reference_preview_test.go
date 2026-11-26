package app

import (
	"fmt"
	"strings"
	"testing"

	"yingce/backend/internal/model"
)

func TestDramaSegmentAuthoringPreviewUsesIndependentReferences(t *testing.T) {
	for _, operation := range []string{"reference_to_video", "image_to_video"} {
		t.Run(operation, func(t *testing.T) {
			svc, fake, projectID, existing := dramaStudioFixture(t)
			if len(existing.Segments) < 2 {
				t.Fatal("fixture needs multiple segments")
			}
			video := dramaVideoFixture()
			video.Operations, video.DefaultOperation = []string{operation}, operation
			video.References.MinImages = 1
			if operation == "reference_to_video" {
				video.Resolutions, video.DefaultResolution = []string{"768p竖"}, "768p竖"
				if err := fake.db.Model(&model.ChannelModel{}).Where("id = ?", "drama-video").
					Updates(map[string]any{"protocol": "autodl-comfyui", "provider_model_key": "minimax_h3_z0902"}).Error; err != nil {
					t.Fatal(err)
				}
			}
			setDramaVideoCapability(t, svc, fake, video)
			resourceID := fake.resource("usr-drama", "image", "image/png")
			selected := fmt.Sprintf(`[{"resourceId":%q,"name":"参考图"}]`, resourceID)
			for _, segment := range existing.Segments {
				if err := svc.repo.UpdateDramaSegmentFields(segment.ID, map[string]any{
					"reference_cast_ids_json": "[]", "reference_images_json": selected,
				}); err != nil {
					t.Fatal(err)
				}
			}
			detail, err := svc.DramaEpisodeDetail("usr-drama", projectID, existing.Episode.ID)
			if err != nil {
				t.Fatal(err)
			}
			for _, segment := range detail.Segments {
				request := segment.Request
				if request.Operation != operation || request.Warning != "" || request.FirstFramePending ||
					request.FirstFrameResourceID != "" || request.TailFrameAsReference {
					t.Fatalf("obsolete preview for segment %d: %+v", segment.Index, request)
				}
				if len(request.References) != 1 || request.References[0].ResourceID != resourceID ||
					request.References[0].Sent != (operation == "reference_to_video") {
					t.Fatalf("reference selection lost for segment %d: %+v", segment.Index, request.References)
				}
			}
		})
	}
}

func TestDramaAudioSelectionSurvivesPreviewFailure(t *testing.T) {
	for _, automatic := range []bool{false, true} {
		mode := "manual"
		if automatic {
			mode = "auto"
		}
		t.Run("broken-custom-reference/"+mode, func(t *testing.T) {
			f := newDramaGuideRevisionFixture(t, model.DramaGuideCompleted)
			projectID, episodeID := f.summary.Project.ID, f.shot.EpisodeID
			video := dramaVideoFixture()
			video.References.MaxAudios = 2
			setDramaVideoCapability(t, f.svc, f.fake, video)
			sample := f.fake.resource("usr-drama", "audio", "audio/wav")
			if err := f.fake.db.Model(&model.DramaCast{}).Where("id = ?", f.cast.ID).Update("voice_sample_resource_id", sample).Error; err != nil {
				t.Fatal(err)
			}
			second := model.DramaCast{ID: newID(), ProjectID: projectID, Kind: "character", Name: "另一角色", VoiceSampleResourceID: sample}
			if err := f.fake.db.Create(&second).Error; err != nil {
				t.Fatal(err)
			}
			speaker, dialogue, seconds := f.cast.Name, "保留原本的音色", 8.0
			if _, err := f.svc.UpdateDramaShot("usr-drama", projectID, f.shot.ID, UpdateDramaShotRequest{Speaker: &speaker, Dialogue: &dialogue, DurationSeconds: &seconds}); err != nil {
				t.Fatal(err)
			}
			if !automatic {
				selected := []string{f.cast.ID}
				if err := f.svc.UpdateDramaSegment("usr-drama", projectID, episodeID, 0, UpdateDramaSegmentRequest{AudioCastIDs: &selected}); err != nil {
					t.Fatal(err)
				}
			}
			// Model max duration dropping to 5s no longer triggers segment duration preview failure (segment videos are retired).
			video.Duration.Values = []int{5}
			setDramaVideoCapability(t, f.svc, f.fake, video)
			if okDetail, err := f.svc.DramaEpisodeDetail("usr-drama", projectID, episodeID); err != nil || okDetail.Segments[0].Request.Warning != "" {
				t.Fatalf("segment duration above model max must not fail preview: %+v %v", okDetail.Segments, err)
			}
			brokenRef := model.Resource{ID: newID(), UserID: "usr-drama", Kind: "image", MimeType: "image/png", Status: model.ResourceStatusFailed}
			if err := f.fake.db.Create(&brokenRef).Error; err != nil {
				t.Fatal(err)
			}
			if err := f.fake.db.Model(&model.DramaSegment{}).Where("episode_id = ? AND segment_index = 0", episodeID).Update("reference_images_json", `[{"resourceId":"`+brokenRef.ID+`","name":"失效图"}]`).Error; err != nil {
				t.Fatal(err)
			}
			detail, err := f.svc.DramaEpisodeDetail("usr-drama", projectID, episodeID)
			if err != nil {
				t.Fatal(err)
			}
			segment := detail.Segments[0]
			request := segment.Request
			if request.Warning == "" {
				t.Fatalf("expected failed preview for unavailable model: %+v", request)
			}
			if segment.AudioReferenceMode != map[bool]string{false: "custom", true: "auto"}[automatic] || len(request.AudioReferences) != 1 {
				t.Fatalf("failed preview lost audio selection: %+v", segment)
			}
			voice := request.AudioReferences[0]
			if voice.CastID != f.cast.ID || voice.ResourceID != sample || voice.Sent || voice.Label != "" || !strings.Contains(voice.Note, request.Warning) {
				t.Fatalf("selected voice must remain visible and unsent: %+v", voice)
			}
			// 追加音色和清空选择都不受模型下线影响。
			selected := []string{voice.CastID, second.ID}
			if err := f.svc.UpdateDramaSegment("usr-drama", projectID, episodeID, 0, UpdateDramaSegmentRequest{AudioCastIDs: &selected}); err != nil {
				t.Fatal(err)
			}
			stored, err := f.svc.repo.DramaSegments(episodeID)
			if err != nil || len(stored) != 1 || stored[0].AudioCastIDsJSON != encodeStringList([]string{f.cast.ID, second.ID}) {
				t.Fatalf("adding another voice must retain the original selection: %+v %v", stored, err)
			}
			empty := []string{}
			if err := f.svc.UpdateDramaSegment("usr-drama", projectID, episodeID, 0, UpdateDramaSegmentRequest{AudioCastIDs: &empty}); err != nil {
				t.Fatal(err)
			}
			detail, err = f.svc.DramaEpisodeDetail("usr-drama", projectID, episodeID)
			if err != nil || len(detail.Segments[0].Request.AudioReferences) != 0 || detail.Segments[0].AudioReferenceMode != "custom" {
				t.Fatalf("explicit empty selection must remain empty during preview failure: %+v %v", detail, err)
			}
			if len(f.fake.requests) != 0 {
				t.Fatal("preview and audio edits must not submit generation tasks")
			}
		})
	}
}

func TestDramaAudioSelectionCanBeClearedWhenModelStopsSupportingAudio(t *testing.T) {
	f := newDramaGuideRevisionFixture(t, model.DramaGuideCompleted)
	video := dramaVideoFixture()
	video.References.MaxAudios = 1
	setDramaVideoCapability(t, f.svc, f.fake, video)
	sample := f.fake.resource("usr-drama", "audio", "audio/wav")
	if err := f.fake.db.Model(&model.DramaCast{}).Where("id = ?", f.cast.ID).Update("voice_sample_resource_id", sample).Error; err != nil {
		t.Fatal(err)
	}
	selected := []string{f.cast.ID}
	if err := f.svc.UpdateDramaSegment("usr-drama", f.summary.Project.ID, f.shot.EpisodeID, 0, UpdateDramaSegmentRequest{AudioCastIDs: &selected}); err != nil {
		t.Fatal(err)
	}
	video.References.MaxAudios = 0
	setDramaVideoCapability(t, f.svc, f.fake, video)
	detail, err := f.svc.DramaEpisodeDetail("usr-drama", f.summary.Project.ID, f.shot.EpisodeID)
	if err != nil {
		t.Fatal(err)
	}
	request := detail.Segments[0].Request
	if request.ModelMaxAudios != 0 || len(request.AudioReferences) != 1 || request.AudioReferences[0].Sent || !strings.Contains(request.AudioReferences[0].Note, "不支持参考音频") {
		t.Fatalf("unsupported voices must remain selected and removable: %+v", request)
	}
	empty := []string{}
	if err := f.svc.UpdateDramaSegment("usr-drama", f.summary.Project.ID, f.shot.EpisodeID, 0, UpdateDramaSegmentRequest{AudioCastIDs: &empty}); err != nil {
		t.Fatal(err)
	}
	detail, err = f.svc.DramaEpisodeDetail("usr-drama", f.summary.Project.ID, f.shot.EpisodeID)
	if err != nil || len(detail.Segments[0].Request.AudioReferences) != 0 {
		t.Fatalf("cleared selection must stay empty: %+v %v", detail, err)
	}
}
