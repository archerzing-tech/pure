// Interrupted-stop reason text + explicit-continuation / confirmation-reply
// detection — extracted verbatim from chat.ts (2026-12-14 clean-up). chat.ts
// re-exports the two public names, so existing importers keep their paths.
// Deps: only t() from shared/i18n plus two small pure helpers from shared.

import { t } from '../shared/i18n';
import { isGatewayBlockedText } from '../shared/netGuard';

/**
 * Pull the concrete failure cause out of a FailurePolicy stop reason. The raw
 * reason is written for the model (English, with "stop making it" directives),
 * so we keep only the diagnostic prefix — the repeated call, its tool, and the
 * actual error text — and drop the instructional tail. Returns '' when nothing
 * recognizable is present.
 */
export function extractFailureCause(raw: string): string {
  // Identical-call loop stop: `3 consecutive failures of the identical call (tool: X): "msg". This exact call keeps failing…`
  // The message itself may contain quotes/periods (provider error bodies are
  // raw JSON), so anchor on the template's fixed tail instead of stopping at
  // the first quote — that truncation once turned "400 bad request
  // {"error":{... maximum context length ...}}" into the cryptic
  // "400 bad request {" the user could make nothing of.
  const identical = raw.match(/^\s*(\d+\s+consecutive failures of the identical call(?: \(tool: [^)]+\))?: ".*)"\. This exact call/);
  if (identical) return identical[1];
  // Generic ceiling stop: `6 consecutive failures. Last: msg. Salvage mode could not complete…`
  const ceiling = raw.match(/^\s*(\d+\s+consecutive failures\. Last: .*)\. Salvage mode could not complete/);
  if (ceiling) return ceiling[1];
  // Deterministic provider rejection stop: `Repeated request failures (2
  // consecutive failures): the provider rejected this request … Last: "msg".
  // The transcript may exceed…` — same greedy-to-fixed-tail shape as above,
  // since the embedded provider body may itself contain quotes and periods.
  const rejected = raw.match(/^\s*Repeated request failures \(\d+ consecutive failures\): .*Last: (".*)\. The transcript may exceed/);
  if (rejected) return rejected[1];
  // Verify stop (HY4 实测：空轮连败到 verify 止损)：`5 consecutive failures of the same verification: "msg". The output keeps failing the same check even after...`
  // 与 identical 同形，只是 predicate 与尾句不同；缺这个锚时卡片只剩通用句，
  // 真因（空输出/验证失败原文）被吞——新形态一出现就得同步加锚。
  const verify = raw.match(/^\s*(\d+\s+consecutive failures of the same verification: ".*)"\. The output keeps failing the same check/);
  if (verify) return verify[1];
  // Schema rejection stop (2026-11-01 rea 判例): `Repeated request failures (1
  // consecutive failures): the provider rejected a TOOL PARAMETER SCHEMA …
  // Last: "msg". An MCP tool ships…` — same shape, fixed tail differs.
  const schemaRejected = raw.match(/^\s*Repeated request failures \(\d+ consecutive failures\): .*Last: (".*)\. An MCP tool ships/);
  if (schemaRejected) return schemaRejected[1];
  // Auth rejection stop (2026-11-06 nemotron 判例): `Repeated request failures
  // (1 consecutive failures): the provider rejected the API credentials …
  // Last: "msg". This is not a network problem…` — fixed tail differs again.
  const authRejected = raw.match(/^\s*Repeated request failures \(\d+ consecutive failures\): .*Last: (".*)\. This is not a network problem/);
  if (authRejected) return authRejected[1];
  return '';
}

/** Pull the human-readable line out of a provider error body (OpenAI-style
 *  `{"error":{"message":"…"}}` / `{"message":"…"}`), so the interrupt card
 *  shows what the provider actually said instead of truncated JSON. */
export function extractProviderErrorDetail(raw: string): string {
  const msg = raw.match(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (msg) {
    try {
      return JSON.parse(`"${msg[1]}"`) as string;
    } catch {
      return msg[1];
    }
  }
  return '';
}

// 网关页线索（gateway 分支专用，2026-11-02）：extractProviderErrorDetail
// 只认 API 的 JSON "message" 字段，网关自产 HTML/纯文本页抽不出。抓 stop
// reason 的 Last 引文，剥标签留可读文本——拦截页常写明谁拦的、触发了哪
// 条策略，这正是用户需要的归因证据。
export function extractGatewayPageDetail(raw: string): string {
  const m = raw.match(/Last:\s*"([\s\S]*?)"\.(?:\s|$)/);
  const body = m ? m[1] : raw;
  const text = body.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

// 凭证被拒（HTTP 401/403）的人话结论行（2026-11-06 nemotron 判例）。用户
// 的第一个问题是「到底能不能访问」——答案是：网络是通的、服务能连上，但
// key 被拒。结论在上，引擎散文留作失败原因段给想深挖的人（交付物给人看
// 的判例：具体问题、例优先，机器腔原文不上首行）。cause 形态不认（如
// 429/超时）返回 null，走各自分支。
export function authRejectedVerdict(cause: string): string | null {
  if (!(/\b40[13]\b/.test(cause) && /api[\s-]?key|unauthorized|forbidden|凭证/i.test(cause))) return null;
  const detail = extractProviderErrorDetail(cause);
  return t('chat.interrupted.authRejected', '模型服务拒绝了你的 API key（HTTP 401/403{detail}）——网络是通的、服务能连上，但这个 key 不能用于对话。常见原因：key 填错或已过期；或用的是管理型/provisioning key（只能管账号，不能发起对话）。请在设置里检查并更换该服务的 API key 后重发')
    .replace('{detail}', detail ? `：${detail}` : '');
}

export function sanitizeInterruptedReason(raw: string, reasonCode?: string): string {
  // 内网网关/出口拦截（2026-11-02 判例：公司 NetentSec SWG 策略阻断）放最
  // 顶：403 带网关自产页 = 中间网络设备拦下请求，不是 pure 故障也不是模型
  // 故障。用户必须读到「被谁拦的、能做什么」，而不是「连续多次尝试均失
  // 败」读作程序中断。reasonCode 分支的通用模板会把归因抹平，此形态必须
  // 先于它们讲真话。
  if (isGatewayBlockedText(raw)) {
    const detail = extractGatewayPageDetail(raw);
    const base = t('chat.interrupted.gatewayBlocked', '请求被你所在网络的网关/代理拦截（如公司上网行为管理/安全网关对上传大小或内容的策略限制）——不是 pure 或模型服务出故障。可以：把任务拆小、减少附件；换到不受限的网络；或联系管理员放行模型服务域名');
    return detail ? `${base}\n${detail}` : base;
  }
  // 结构化 code 是分类第一依据（2026-10-31 判例：层间契约曾靠 prose 正则，
  // 引擎侧改写文案（c828c17 中文散文）即让分类失联、全部掉进 generic——
  // code 上锁后 prose 只是遗留回退，宿主事件不带 code 才走下方分支）。
  // 首块超时与中途停顿分开讲（2026-11-05）：前者是大请求服务端预处理慢或
  // 端点卡死，后者才是链路在流中卡住。raw（引擎散文）已含等待时长与次数，
  // 透传作细节段；旧 'stream_timeout' 兜底保留给无 label 的历史形态。
  if (reasonCode === 'stream_timeout_first_token' || reasonCode === 'stream_timeout_midstream') {
    const base = reasonCode === 'stream_timeout_first_token'
      ? t('chat.interrupted.streamTimeoutFirstToken', 'Generation timed out: the model never produced its first block — a large request is slow to prefill server-side, or the endpoint stalled (not your network). You can resend directly (retries wait twice as long), or start a fresh session and have Pure summarize/compress the big material first')
      : t('chat.interrupted.streamTimeoutMidstream', 'Generation timed out: the model stopped mid-answer and stayed silent — the server or relay stalled mid-stream (not your network). You can resend directly, or try again later');
    return raw ? `${base}\n${raw}` : base;
  }
  if (reasonCode === 'stream_timeout') {
    return t('chat.interrupted.streamTimeout', 'Generation timed out: the model took too long (output too large or input file too large). Split the task into smaller steps, generate the file in parts, or compress/summarize oversized input first.');
  }
  // 时间预算用尽不是端点故障（2026-11-21 大屏真机）：引擎给的是结构化
  // code，必须在这里讲人话；落到 generic 会把「预算到点」说成「操作中断，
  // 请重试」——用户会重发一个注定再撞同一面墙的请求。
  if (reasonCode === 'time_budget_exhausted') {
    const base = t('chat.interrupted.timeBudget', '本次运行的时间预算已用尽——不是模型或网络故障。已完成的文件与工具结果都还在，继续时从检查点续跑或重新发送即可');
    return raw ? `${base}\n${raw}` : base;
  }
  if (reasonCode === 'verification_guard_stop') {
    const base = t('chat.interrupted.verificationGuard', 'Stopped: the verification guard declined the repeated check or test-script edit — ending this turn so you can review the result or change direction');
    return raw ? `${base}\n${raw}` : base;
  }
  if (reasonCode === 'failure_policy_stop') {
    const cause = extractFailureCause(raw);
    const base = t('chat.interrupted.repeatedFailures', 'Stopped after repeated failed attempts — please check the task or try a different approach');
    if (!cause) return base;
    const verdict = authRejectedVerdict(cause);
    return verdict
      ? `${verdict}\n${t('chat.interrupted.repeatedFailuresCause', '失败原因：{detail}').replace('{detail}', cause)}`
      : `${base}\n${t('chat.interrupted.repeatedFailuresCause', '失败原因：{detail}').replace('{detail}', cause)}`;
  }
  const lower = raw.toLowerCase();
  // ── User stop / frontend-or-network disconnect (signal aborted) ──
  if (raw === 'aborted') {
    return t('chat.interrupted.aborted', 'Cancelled (stopped by user, or network/connection dropped)');
  }
  // ── Engine-issued structural stops (exact / stable codes) ──
  if (raw === 'max_turns' || /^max.?turns?$/i.test(raw)) {
    return t('chat.interrupted.maxTurns', 'Stopped: this turn reached the maximum number of steps — split the task or start a new session');
  }
  // Only the engine's exact budget stop has this meaning. A provider failure
  // may mention a request/token budget in its diagnostic text; classifying any
  // such substring as the engine budget hid the actual GLM/API failure.
  if (raw === 'Budget exceeded' || raw === 'Budget exhausted') {
    return t('chat.interrupted.budget', 'Stopped: this turn hit its step/token/time budget — compact the context or start a new session');
  }
  if (/hook aborted/i.test(raw)) {
    return t('chat.interrupted.policy', 'Stopped by a safety/policy check');
  }
  // ── Provider 明说上下文装不下（400 + maximum context length 等）──
  // 压缩裁剪失真的兜底信号：讲人话 + 透出 provider 原始错误，
  // 不能再吞成「400 bad request {」让用户摸不着头脑。
  if (/context window exhausted|maximum context|context length|context_length_exceeded/i.test(raw)) {
    const detail = extractProviderErrorDetail(raw);
    const base = t('chat.interrupted.contextOverflow', '上下文超出模型窗口：压缩后仍装不下。请开新会话，或减小输入/附件后重试');
    return detail ? `${base}\n${detail}` : base;
  }
  // FailurePolicy stop reasons ("N consecutive failures ..."). These already
  // contain the concrete cause (the repeated tool + its real error text), so
  // surface it instead of replacing it with a vague summary — the user must
  // know WHY the run was halted, not just that it stopped.
  if (/consecutive failures|keeps failing|same error|switch to a fundamentally different approach/i.test(raw)) {
    const cause = extractFailureCause(raw);
    const auth = cause ? authRejectedVerdict(cause) : null;
    const base = t('chat.interrupted.repeatedFailures', 'Stopped after repeated failed attempts — please check the task or try a different approach');
    return cause
      ? `${auth ?? base}\n${t('chat.interrupted.repeatedFailuresCause', '失败原因：{detail}').replace('{detail}', cause)}`
      : base;
  }
  // ── Stream idle / first-token timeout (huge output buffering OR huge input
  //    → slow time-to-first-token). This is the "两次流式输出超时" case: the
  //    engine's LLM_STREAM_IDLE_TIMEOUT_MS fired, not a network drop.
  if (/deadline|exceeded its deadline|stream.*(timeout|timed out)|first.?token|ttft|took too long/i.test(lower)) {
    return t('chat.interrupted.streamTimeout', 'Generation timed out: the model took too long (output too large or input file too large). Split the task into smaller steps, generate the file in parts, or compress/summarize oversized input first.');
  }
  // ── Provider / transport errors ──
  if (/429|rate.?limit|rate.?exceeded|too many request/i.test(lower)) {
    return t('chat.interrupted.rateLimited', 'Rate limited — please try again later');
  }
  if (/5\d{2}|server.?error|internal.?server|overload|unavailable|bad gateway|gateway timeout|service (is )?(temp|current|busy)|model (is )?busy/i.test(lower)) {
    return t('chat.interrupted.serverError', 'Service temporarily unavailable — please try again later');
  }
  if (/ECONNREFUSED|ETIMEDOUT|ECONNRESET|network|fetch.?fail|ENOTFOUND|timeout|timed out|connection/i.test(lower)) {
    return t('chat.interrupted.networkError', 'Network connection failed — please check your connection');
  }
  return t('chat.interrupted.generic', 'Operation interrupted — please retry or try a different approach');
}

// ── Explicit continuation detection ──
// A plan stays in the transcript as context, but a NEW user request mid-plan
// ("页面太丑改一下" / "加个登录按钮") must be handled naturally — NOT forced into
// the "继续处理第 x 阶段第 y 个 Todo" continuation frame. Only an explicit
// "继续 / 接着做 / continue …" instruction should keep that rigid frame; a
// plain new request just lets the model understand and act on the existing
// context. Heuristic, not a parser: matched against the trimmed, lowercased
// message so mixed-case and trailing punctuation are tolerated.

const CONTINUATION_PREFIX = /^(继续|接着|往下|继续往下|继续做|接着做|往下做|继续吧|接着吧|go\s*on|continue|resume|keep\s*going|carry\s*on)/;
export function isExplicitContinuation(text: string): boolean {
  const t = text.trim().toLowerCase();
  if (!t) return false;
  if (CONTINUATION_PREFIX.test(t)) return true;
  // Whole message is just a continuation word (strip surrounding punctuation).
  return ['继续', '接着', '往下', 'continue', 'resume', 'go on', 'keep going'].includes(
    t.replace(/[。.，,！!？?~～\s]/g, ''),
  );
}

/** 停在执行前等确认时，哪些回复算「可以，开始」。整句匹配为主：一句「确认 /
 * 可以 / 行 / ok」是放行；带后续内容的句子（「确认一下这个文件在哪」）不是。
 * 词表以外的说法不当批准——它会被当成普通回复交给模型重新理解，这正是另一个
 * 分支（「还有没有更稳的做法，我只想改一点点」）。 */
const CONFIRMATION_REPLIES = new Set([
  '确认', '确认执行', '确定', '同意', '批准', '可以', '可以了', '行', '好的', '好',
  '没问题', '就这样', '开始吧', '执行吧', '动手吧', '干吧', '继续', 'ok', 'okay', 'fine',
  'yes', 'y', 'approve', 'approved', 'confirm', 'confirmed', 'goahead', 'proceed', 'doit',
]);
export function isConfirmationReply(text: string): boolean {
  const t = text.trim().toLowerCase().replace(/[。.，,！!？?~～、；;：:]/g, '').replace(/\s+/g, '');
  if (!t) return false;
  if (CONFIRMATION_REPLIES.has(t)) return true;
  return /^(确认|同意|批准)(执行|开始|继续|吧|一下)?$/.test(t);
}

