// Package modelnotice maps provider failures to public copy without echoing provider data.
package modelnotice

import (
	"regexp"
	"strings"
)

const (
	Balance     = "的平台余额不足，请联系管理员为对应平台充值后再使用。"
	Quota       = "的平台调用额度不足，请联系管理员检查配额或更换模型。"
	Unavailable = "模型服务暂时不可用，请稍后重试或更换模型。"
	Auth        = "模型服务授权异常，请联系管理员检查模型权限或更换模型。"
	Frequency   = "的请求频率已达上限，请稍后重试或更换模型。"
	Concurrent  = "的并发请求数已达上限，请等待正在执行的任务完成后再试。"
	Tokens      = "的每分钟文本处理量已达上限，请缩短输入内容或稍后重试。"
	PerMinute   = "的每分钟请求数已达上限，请稍后重试或更换模型。"
)

var label = regexp.MustCompile(`^[\p{Han}a-zA-Z0-9][\p{Han}a-zA-Z0-9 ._+()-]{0,63}$`)
var opaque = regexp.MustCompile(`(?i)^(?:[a-f0-9-]{24,}|sk-|channel_|lm_|model_[a-f0-9]{8})`)
var balance = regexp.MustCompile(`(?i)(?:余额不足|余额已用尽|账户欠费|账号欠费|平台欠费|insufficient[ _-]?(?:account[ _-]?)?(?:balance|funds|credits?)|(?:balance|credits?)[ _-]?(?:is[ _-]?)?(?:insufficient|too low|not enough|exhausted)|not enough (?:balance|credits?|funds)|payment_required|billing_hard_limit_reached|\bHTTP[ /:]?402\b)`)
var quota = regexp.MustCompile(`(?i)(?:insufficient[ _-]quota|exceeded your current quota|quota[_ ]exhausted|模型服务额度不足|渠道额度不足|平台调用额度不足|账户额度不足|配额已用尽)`)
var local = regexp.MustCompile(`积分余额不足|用户余额不足|钱包余额不足|积分不足|存储空间不足|项目预算不足`)
var serverFailure = regexp.MustCompile(`(?i)HTTP\s*5(?:00|02|03|04)\b`)
var technical = regexp.MustCompile(`(?i)(?:[；;]上游[:：]|(?:request|trace)[ _-]?id\s*[:=]|\bsk-[a-z0-9_-]{6,}|authorization[:=]|bearer\s+|\bapi[_-]?key\s*[:=]|<!doctype|<html|\{\s*"(?:error|message|code|detail|msg)"\s*:|\b(?:upstream_error|invalid_request_error|server_error)\b)`)

func modelName(name string) string {
	if _, key, ok := strings.Cut(name, "::"); ok {
		name = key
	}
	name = strings.TrimSpace(name)
	if !label.MatchString(name) || opaque.MatchString(name) {
		return "当前模型"
	}
	return "「" + name + "」模型"
}

// Billing deliberately excludes rate limits, local credits and ambiguous "insufficient" errors.
func Billing(raw, name string) string {
	if local.MatchString(raw) {
		return ""
	}
	suffix := ""
	switch {
	case balance.MatchString(raw):
		suffix = Balance
	case quota.MatchString(raw):
		suffix = Quota
	default:
		return ""
	}
	return namedNotice(raw, name, suffix)
}

func namedNotice(raw, name, suffix string) string {
	if strings.Contains(raw, "」模型"+suffix) {
		if start := strings.Index(raw, "「"); start >= 0 {
			if end := strings.Index(raw[start:], "」模型"+suffix); end > len("「") {
				name = raw[start+len("「") : start+end]
			}
		}
	}
	return modelName(name) + suffix
}

func Technical(raw string) bool { return technical.MatchString(raw) }

var limited = regexp.MustCompile(`(?i)\b(?:http|status)[ :]*429\b|rate[ _-]?limit|too many requests|模型服务请求过于频繁|模型服务当前繁忙|服务当前繁忙|请求频率已达上限|请求限流|请求频率过高`)
var concurrent = regexp.MustCompile(`(?i)concurren(?:cy|t)[ _-]?(?:requests?[ _-]?)?limit|too many concurrent|并发(?:请求数|数|任务数)?(?:已达上限|超限|过多|达到上限)`)
var tokens = regexp.MustCompile(`(?i)\btpm\b|tokens? per min|每分钟文本处理量已达上限`)
var perMinute = regexp.MustCompile(`(?i)\brpm\b|requests? per min|每分钟请求数已达上限`)

// RateLimit 只在渠道明确返回限制维度时说明每分钟配额或并发上限。
func RateLimit(raw, name string) string {
	switch {
	case concurrent.MatchString(raw):
		return namedNotice(raw, name, Concurrent)
	case tokens.MatchString(raw):
		return namedNotice(raw, name, Tokens)
	case perMinute.MatchString(raw):
		return namedNotice(raw, name, PerMinute)
	case limited.MatchString(raw):
		return namedNotice(raw, name, Frequency)
	}
	return ""
}

// Public is for already identified model failures, never for unrelated account or payment errors.
var mediaDimensions = regexp.MustCompile(`(?i)media dimensions must be between ([0-9]{1,6}) and ([0-9]{1,6}) pixels`)

func Public(raw, name string) string {
	if bounds := mediaDimensions.FindStringSubmatch(raw); bounds != nil {
		return "素材宽高需在 " + bounds[1] + " 到 " + bounds[2] + " 像素之间，请调整尺寸后重试。"
	}
	if msg := Billing(raw, name); msg != "" {
		return msg
	}
	if msg := RateLimit(raw, name); msg != "" {
		return msg
	}
	lower := strings.ToLower(raw)
	switch {
	case strings.Contains(lower, "http 524"):
		return "模型响应超时，任务可能仍在执行，请先查看任务状态，避免重复提交。"
	case strings.Contains(lower, "http 401"), strings.Contains(lower, "http 403"), strings.Contains(lower, "invalid_api_key"), strings.Contains(lower, "invalidapikey"), strings.Contains(lower, "incorrect api key"), strings.Contains(raw, "模型服务鉴权失败"), strings.Contains(raw, "身份验证失败，请检查渠道"), strings.Contains(raw, "模型不存在或当前渠道未获得模型权限"):
		return Auth
	case strings.Contains(lower, "context_length_exceeded"), strings.Contains(lower, "maximum context length"):
		return "输入内容超出模型长度限制，请精简内容或开启新对话。"
	case strings.Contains(lower, "model_not_found"), strings.Contains(lower, "model not found"):
		return "当前模型暂无可用渠道，请更换模型或联系管理员。"
	case strings.Contains(lower, "insufficient tool messages following"), strings.Contains(lower, "tool_call_id"):
		return "模型未能完成本轮工具调用，请重新发送消息或开启新对话。"
	case serverFailure.MatchString(raw):
		return Unavailable
	case strings.Contains(lower, "content_policy_violation"):
		return "内容审核未通过，请调整输入内容后重试。"
	}
	return ""
}
