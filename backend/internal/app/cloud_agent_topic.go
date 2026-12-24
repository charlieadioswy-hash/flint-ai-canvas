package app

import (
	"regexp"
	"strings"
)

// 只提前拒绝明确的独立咨询。混合请求和依赖历史的追问由运行策略结合上下文判断。
var unrelatedAgentQuestion = regexp.MustCompile(`(?i)^(?:请问|帮我|请|麻烦|给我|告诉我|查查|查一下|查询|，|,|\s)*(?:` +
	`(?:[\p{Han}]{0,8}天气(?:如何|怎么样|怎样|好吗|好不好|多少度|会下雨吗)|(?:今天|明天|后天|现在|周末|今日|最近)(?:的)?天气(?:预报)?)|` +
	`(?:今天|明天|最近|现在)?(?:买什么股票|股市行情|股票行情|彩票开奖号码|双色球开奖号码|有什么新闻|吃什么|几点了)|` +
	`(?:陪我)?(?:闲聊|聊聊天|随便聊聊|聊点什么)|[0-9.]+(?:[+*/×÷-][0-9.]+)+(?:=|等于多少|是多少)|` +
	`what(?:'s| is) the weather(?: like)?(?: today| tomorrow)?|what time is it|let's chat)$`)

func checkCloudAgentTopic(prompt string) error {
	text := strings.TrimRight(strings.TrimSpace(prompt), "。.!！?？~～ ")
	if strings.ContainsAny(text, "画拍写剧镜稿图") || strings.Contains(text, "生成") || strings.Contains(text, "平台") {
		return nil
	}
	if unrelatedAgentQuestion.MatchString(text) {
		return BadAuthRequest("我只能协助平台使用和内容创作。你可以问我如何使用画布，或让我帮你构思脚本、分镜和提示词。")
	}
	return nil
}
