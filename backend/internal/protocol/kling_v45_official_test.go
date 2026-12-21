package protocol

import "testing"

func TestKling45VideoContract(t *testing.T) {
	const id = "kling-v45-official"
	a := officialPackageAdapter(t, id+".yingce-plugin", id)
	const name = "kling-4.5-preview"
	img := MediaReference{Kind: "image", Role: "first_frame", URL: "https://cdn.example.org/a.png", MIMEType: "image/png", Metadata: map[string]any{"bytes": 10000, "width": 1280, "height": 720}}
	last := img
	last.Role = "last_frame"
	last.URL = "https://cdn.example.org/b.png"
	for _, tc := range []struct {
		sec  int
		res  string
		pics []MediaReference
		ok   bool
	}{{3, "480p", nil, true}, {45, "1080p", nil, true}, {5, "480p", []MediaReference{img}, true}, {5, "1080p", []MediaReference{last, img}, true}, {5, "1080p", []MediaReference{last}, false}, {5, "1080p", []MediaReference{img, img}, false}, {46, "480p", nil, false}, {2, "480p", nil, false}, {5, "720p", nil, false}} {
		req, err := a.BuildCreate(t.Context(), RequestContext{Request: GenerationRequest{Model: name, Prompt: "海浪", Images: tc.pics, Duration: tc.sec, Resolution: tc.res, AspectRatio: "16:9"}})
		if !tc.ok {
			if err == nil {
				t.Error("accepted invalid request", tc)
			}
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		b := manifestTestBody(t, req)
		s := b["settings"].(map[string]any)
		if req.Method != "POST" || !req.OriginPath || req.Auth.Type != "bearer" || s["resolution"] != tc.res || s["prompt_mode"] != "director" {
			t.Fatal(req)
		}
		if tc.pics == nil {
			if req.Path != "/text-to-video/"+name || b["prompt"] != "海浪" || b["contents"] != nil || s["aspect_ratio"] != "16:9" {
				t.Fatal(req)
			}
		} else {
			if req.Path != "/image-to-video/"+name || b["prompt"] != nil || s["aspect_ratio"] != nil {
				t.Fatal(req)
			}
			parts := b["contents"].([]any)
			if len(parts) != 1+len(tc.pics) || parts[1].(map[string]any)["type"] != "first_frame" {
				t.Fatal(parts)
			}
		}
	}
	created, err := a.ParseCreate(t.Context(), []byte(`{"code":0,"data":{"id":"abc","status":"submitted"}}`))
	if err != nil || created.TaskID != "abc" || created.Status != StatusPending {
		t.Fatal(created, err)
	}
	poll := PollContext{TaskID: "abc", Model: name}
	p, err := a.BuildPoll(t.Context(), poll)
	if err != nil || p.Method != "GET" || p.Path != "/tasks" || len(p.Query["task_ids"]) != 1 || p.Query["task_ids"][0] != "abc" {
		t.Fatal(p, err)
	}
	result, err := a.ParsePoll(t.Context(), poll, []byte(`{"code":0,"data":[{"id":"other","status":"failed"},{"id":"abc","status":"succeeded","outputs":[{"id":"out","type":"video","url":"https://cdn.example.org/out.mp4"}],"usage":{"output_duration":"5"}}]}`))
	if err != nil || result.Status != StatusSucceeded || result.Result == nil || len(result.Result.Videos) != 1 || result.Result.Videos[0].URL != "https://cdn.example.org/out.mp4" {
		t.Fatal(result, err)
	}
}
