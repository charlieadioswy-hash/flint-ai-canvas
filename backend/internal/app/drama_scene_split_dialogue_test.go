package app

import (
	"strings"
	"testing"

	"yingce/backend/internal/model"
)

func TestDramaSceneSplitPreservesVerbatimDialogueAcrossShotBoundaries(t *testing.T) {
	longDialogue := strings.Repeat("话", 501)
	for _, tc := range []struct {
		name                                                   string
		originalFirst, originalSecond, draftFirst, draftSecond string
		wantError                                              bool
	}{
		{name: "rejoin saved fragments", originalFirst: "Open ", originalSecond: "the door.", draftFirst: "Open the door."},
		{name: "persist model fragment boundaries", originalFirst: "Open the door.", draftFirst: "Open ", draftSecond: "the door."},
		{name: "reject removed space", originalFirst: "Open ", originalSecond: "the door.", draftFirst: "Openthe door.", wantError: true},
		{name: "keep complete long dialogue", originalFirst: longDialogue, draftFirst: longDialogue},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, db, req := sceneSplitFixture(t)
			for id, dialogue := range map[string]string{"scene-shot-1": tc.originalFirst, "scene-shot-2": tc.originalSecond} {
				if err := db.Model(&model.DramaShot{}).Where("id = ?", id).Updates(map[string]any{"dialogue": dialogue, "speaker": "秦子文"}).Error; err != nil {
					t.Fatal(err)
				}
			}
			shots := sceneSplitShots(req.TargetShotCount)
			shots[0].Dialogue = tc.draftFirst
			shots[1].Dialogue, shots[1].Speaker = tc.draftSecond, shots[0].Speaker
			result := sceneSplitComplete(t, s, db, req, shots)
			_, err := s.AdoptDramaSceneSplit("user", "scene-project", "scene-episode", DramaSceneSplitAdoptRequest{ExpectedRevision: req.ExpectedRevision, EpisodeRevision: req.EpisodeRevision, TakeID: result.TakeID})
			if tc.wantError {
				if err == nil {
					t.Fatal("expected adoption with changed dialogue to fail")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			current, err := s.repo.DramaShots("scene-episode")
			if err != nil || len(current) != req.TargetShotCount+1 {
				t.Fatalf("expected the adopted shots and the untouched outside shot: %+v %v", current, err)
			}
			if current[0].Dialogue != tc.draftFirst || current[1].Dialogue != tc.draftSecond {
				t.Fatalf("persisted dialogue differs from the draft: %q, %q", current[0].Dialogue, current[1].Dialogue)
			}
		})
	}
}
