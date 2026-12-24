package app

import (
	"strings"
	"testing"

	"yingce/backend/internal/model"
)

func TestCloudAgentTopicBeforeTaskAndInterjection(t *testing.T) {
	s, db, root := reliableAgentRoot(t)
	count := func() int64 {
		var n int64
		if err := db.Model(&model.Task{}).Count(&n).Error; err != nil {
			t.Fatal(err)
		}
		return n
	}
	before := count()
	req := agentTestRequest()
	req.IdempotencyKey = "agent-topic-rejection"
	req.Prompt = "今天天气怎么样？"
	for _, parent := range []string{"", root.ID} {
		if _, err := s.CreateCloudAgentRun("user", req, parent); err == nil || !strings.Contains(err.Error(), "平台使用") {
			t.Fatalf("expected topic rejection, got %v", err)
		}
	}
	if _, err := s.InterjectCloudAgent("user", root.ID, "msg-weather", req.Prompt); err == nil || !strings.Contains(err.Error(), "平台使用") {
		t.Fatalf("expected interjection rejection, got %v", err)
	}
	_, state := agentInterjectionState(t, s, root.ID)
	if count() != before || len(state.PendingInterjections) != 0 {
		t.Fatal("rejected request created work")
	}
}

func TestCloudAgentTopic(t *testing.T) {
	for _, prompt := range []string{"今天天气怎么样？", "请问上海明天天气如何", "帮我查一下股市行情", "陪我闲聊", "What time is it?", "1+2等于多少"} {
		if checkCloudAgentTopic(prompt) == nil {
			t.Errorf("expected rejection: %s", prompt)
		}
	}
	for _, prompt := range []string{"给我几个创意", "继续", "画布如何使用？", "写一个天气预报脚本", "帮我写股票行情的分镜", "1920×1080", "今天吃什么？把这句话做成海报"} {
		if err := checkCloudAgentTopic(prompt); err != nil {
			t.Errorf("unexpected rejection: %s", prompt)
		}
	}
}
