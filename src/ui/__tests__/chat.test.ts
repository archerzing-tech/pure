// src/ui/__tests__/chat.test.ts

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { parseToolCallBuffer, shouldCopyAssistantBubbleTarget, copyAssistantBubbleText, bindUserBubbleSelectAll, renderUserImageAttachments, pickHistoryMessages, mergeTranscriptWithTurn, BASE_SYSTEM_PROMPT, shouldCancelForEscape, sanitizeInterruptedReason, isConfirmationReply, isLightShapedTurn, mcpContentText } from '../chat';
import { turnShape } from '../../coding-agent/turnRoute';
import { limitStoredMessages, MAX_PERSISTED_MESSAGES } from '../store';
import type { Message, LLMAdapter, LLMResponse } from '../../shared/types';

function readSource(url: URL): string {
  return readFileSync(url, 'utf8').replace(/\r\n/g, '\n');
}

// 修复轮状态行（2026-12-06 真机判例：11 条「修复工具 …：已完成」刷屏）。
describe('fix round status line', () => {
  it('整个修复阶段只更新一条状态，成功工具折进计数', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    expect(src).toContain('const fixStageBubble = this.addStatusBubble(\'修复阶段：正在根据真实失败输出修复并重新验证…\', true);');
    expect(src).toContain('const fixStageText = (): string =>');
    expect(src).toContain('patchFixStage(runningText, { pending: true });');
    // 成功不再逐条 addStatusBubble：唯一的逐条出口是失败行。
    expect(src).not.toContain('修复工具 ${fixEvent.payload.toolName}：已完成');
    expect(src).toContain("this.addStatusBubble(`修复工具 ${fixEvent.payload.toolName}：${fixEvent.payload.result.error ?? '失败'}`, true, true);");
  });

  it('阶段结束后状态行收成终态', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    expect(src).toContain('修复阶段：已完成（${fixToolTotal} 个工具调用');
    expect(src).toContain('修复阶段：未完成（${fixToolTotal} 个工具调用');
  });
});
// 仓库骨架图接入（2026-11-21）：探索气泡必须只在真正附了图时出现，且摘要
// 与展开正文来自同一份地图——两处各拼一半会让用户看到的和模型拿到的对不上。
describe('repo map exploration bubble', () => {
  it('只在动手回合采集，且气泡摘要来自同一份地图', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    const gate = src.indexOf('const handsOnTurn = !chatTurn && effectiveWorkspace && wantsHandsOnWorkflow(userText, analysis.mode);');
    expect(gate).toBeGreaterThan(-1);
    const after = src.slice(gate, gate + 1200);
    // 骨架图与验证入口共用这一道闸门、同一次并行采集：问答轮两者都不进提示词。
    expect(after).toContain('collectRepoMap(codingAgent.toolRegistry');
    expect(after).toContain('collectVerificationEntry(codingAgent.toolRegistry');
    expect(after).toContain("if (repoMap) this.addStatusBubble(repoMapBubbleText(repoMap), false, false, 'info', repoMap);");
    // 装配点拿到的必须还是这一份 repoMap（不要另采一份）；末位额外参数是
    // 只出现一次的跨回合披露（缓存窗口/失败现状，均读即清）。
    expect(src).toContain('takeBuildParallelNudge(), repoMap, verificationEntry, branchLedger, takeCacheWindowDisclosure(this.sessionId), takeFailureStatusFacts(this.sessionId))');
  });

  it('可展开状态行的正文写在 details 里，摘要仍按纯文本入账', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    const fn = src.indexOf('private addStatusBubble(');
    const body = src.slice(fn, fn + 1600);
    expect(body).toContain("details.className = 'status-details'");
    expect(body).toContain('body.textContent = expandable');
    // 账上只记 text：回放是摘要行，不是整张地图。
    expect(body).toContain('text,');
    const css = readSource(new URL('../styles.css', import.meta.url));
    expect(css).toContain('.bubble.status .status-details-body');
  });
});
// Regression guard (2026-09-25 用户实测「hello 也报 Maximum call stack size
// exceeded」）：把滚动调用统一收口进 scrollUi() 时，批量替换把 scrollUi 自己
// 的函数体也换成了 this.scrollUi(…)——无限自递归，第一次发送就爆栈。守卫：
// scrollUi 体内必须调真正的 scrollChatToBottomIfPinned，且 chat.ts 里对该
// 原始函数的直接调用只允许出现在 import 行和 scrollUi 体内。
describe('scrollUi convergence guard', () => {
  it('scrollUi calls the imported scrollChatToBottomIfPinned, never itself', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    const fn = src.indexOf('private scrollUi(');
    expect(fn).toBeGreaterThan(-1);
    const body = src.slice(fn, fn + 400);
    expect(body).toContain('scrollChatToBottomIfPinned(chatEl)');
    expect(body).not.toContain('this.scrollUi(');
    // 收口完整性：原始函数（带括号的调用形态）只许 scrollUi 体内这一处——
    // 其他 28 个调用点全部走 this.scrollUi(…)（隐藏会话闸）。未来若要新增
    // 原始直调，必须是有意识的决定（同步改这条守卫）。
    const directCalls = src.split('scrollChatToBottomIfPinned(').length - 1;
    expect(directCalls).toBe(1);
  });
});
// Regression guard for the layered prompt (promptLayers.ts): a past splice
// bug doubled the "Output style:" header in the composed GUI base prompt.
// Each section header must appear EXACTLY once in every persona variant.
describe('BASE_SYSTEM_PROMPT structure', () => {
  it('缓存地基刀A：时间与熔断注不进 system 稳定面，走每回合的 envFacts', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // buildEnvironmentContext 只准携带会话稳定事实（语言/城市，config 派生）——
    // 时间行曾与 netNote 一起拼在这里，首回合被 Harness 冻结链冻进 system：
    // 第 10 回合看到的是 10 回合前的日期，且跨会话前缀互不一致打穿缓存。
    const builder = src.slice(
      src.indexOf('function buildEnvironmentContext'),
      src.indexOf('/** LLM 主对话的代理路由'),
    );
    expect(builder).not.toContain('formatTimeContextLine');
    expect(builder).not.toContain('blockedHosts()');
    // 两件回合级事实在 buildEnvFacts（task_context，user-turn 注入件）落地。
    const envFacts = src.slice(
      src.indexOf('function buildEnvFacts'),
      src.indexOf('function formatDigestSize'),
    );
    expect(envFacts).toContain('formatTimeContextLine(currentTimeContext())');
    expect(envFacts).toContain('blockedHosts()');
    expect(envFacts).not.toContain('buildRuntimesContext');
    expect(envFacts).not.toContain('project_conventions');
    expect(src).toContain('projectConventions: formatProjectConventionsBlock(conventions)');
    expect(src).toContain('environmentFacts: buildEnvironmentFacts()');
  });
  // Smart typo tolerance / Logical traps headers left with framework-reform
  // phase 2 (blocks retired; absence locked in promptLayers.test.ts).
  const HEADERS = ['Output style:', 'Tool-calling rules:', '<capabilities>'];

  it('has no duplicated section headers (workspace variant)', () => {
    const prompt = BASE_SYSTEM_PROMPT(true);
    for (const h of HEADERS) {
      const count = prompt.split(h).length - 1;
      expect(count, `${h} should appear exactly once`).toBe(1);
    }
  });

  it('has no duplicated section headers (no-workspace variant)', () => {
    const prompt = BASE_SYSTEM_PROMPT(false);
    for (const h of HEADERS) {
      const count = prompt.split(h).length - 1;
      expect(count, `${h} should appear exactly once`).toBe(1);
    }
  });

  it('has no duplicated section headers (temporary-workspace variant)', () => {
    const prompt = BASE_SYSTEM_PROMPT(true, true);
    for (const h of HEADERS) {
      const count = prompt.split(h).length - 1;
      expect(count, `${h} should appear exactly once`).toBe(1);
    }
  });

  it('wraps tools in <capabilities> and keeps volatile fragments at the tail', () => {
    const prompt = BASE_SYSTEM_PROMPT(true);
    expect(prompt.indexOf('<capabilities>')).toBeGreaterThan(prompt.indexOf('</operating_principles>'));
    // Cache stability: capabilities carries the mid-session-volatile
    // blocked-hosts list, so it sits at the system-prompt TAIL — AFTER the
    // stable L0/L1 blocks (the old order had it right after agent_identity,
    // where any blocked-host change re-buffed the whole prefix).
    expect(prompt.indexOf('<capabilities>')).toBeGreaterThan(prompt.indexOf('Output style:'));
  });
});

describe('interruption reason classification', () => {
  it('does not call a provider token-budget error the engine budget limit', () => {
    const message = sanitizeInterruptedReason('429: token budget exceeded by provider');
    expect(message).not.toContain('本轮预算上限');
    expect(message).toContain('稍后');
  });

  it('keeps the engine budget wording for the exact engine reason', () => {
    expect(sanitizeInterruptedReason('Budget exceeded')).toContain('本轮预算上限');
  });

  it('讲清「时间预算用尽」不是端点故障，并透出引擎给出的细节', () => {
    // 2026-11-21 大屏真机：code_editor 600s 预算到点，最后两轮流窗口 1ms。
    // 落进 generic 会变成「操作中断，请重试」，用户会重发一个必撞同一面墙的请求。
    const message = sanitizeInterruptedReason(
      '本次运行的时间预算已用尽（最后一步只剩 不到 1s，不足以发起模型请求）',
      'time_budget_exhausted',
    );
    expect(message).toContain('时间预算已用尽');
    expect(message).toContain('不是模型或网络故障');
    expect(message).toContain('已完成的文件与工具结果都还在');
    expect(message).toContain('不到 1s');
    expect(message).not.toContain('操作被中断');
  });

  it('explains a context-window overflow in plain words and surfaces the provider line', () => {
    // The field wedge: the provider 400 body said "maximum context length",
    // but the old truncation regex showed only `400 bad request {` — cryptic.
    const reason = `Context window exhausted: the conversation no longer fits the model's input window (2 consecutive provider rejections). Last: "400 bad request {"error":{"message":"This model's maximum context length is 65536 tokens. However, your messages resulted in 81234 tokens.","type":"invalid_request_error"}}". Retrying cannot shrink it.`;
    const message = sanitizeInterruptedReason(reason);
    expect(message).toContain('上下文超出模型窗口');
    expect(message).toContain('maximum context length');
    expect(message).not.toContain('invalid_request_error');
  });

  it('keeps the full provider body in an identical-call stop cause (no early quote/period truncation)', () => {
    // extractFailureCause used to stop at the first quote/period inside the
    // body — the same "400 bad request {" truncation. Lock the anchored
    // extraction with a non-context body (context overflows take the
    // dedicated branch above).
    const raw = `5 consecutive failures of the identical call (tool: web_fetch): "400 bad request {"error":{"message":"field tools.0 is missing; see docs.example.com/help."}}". This exact call kept failing even after a skip-it directive was issued — stopping here rather than retrying again.`;
    const message = sanitizeInterruptedReason(raw);
    expect(message).toContain('失败原因');
    expect(message).toContain('tools.0 is missing');
  });

  it('surfaces the provider body from the deterministic-rejection stop cause', () => {
    // 2026-10-29 楔死修复的引擎直停形态：extractFailureCause 曾只认旧阶梯
    // 两种形态，这张卡片会退化成通用文案、provider 原文不可见。
    const raw = `Repeated request failures (1 consecutive failures): the provider rejected this request and retrying cannot fix it. Last: "400 Bad Request: {"error":{"code":"1214","message":"messages 参数非法"}}". The transcript may exceed the provider's real per-request limit — start a fresh session or reduce the context.`;
    const message = sanitizeInterruptedReason(raw);
    expect(message).toContain('失败原因');
    expect(message).toContain('messages 参数非法');
  });

  it('surfaces the provider body from the schema-rejection stop cause (2026-11-01 rea 判例)', () => {
    // The field error verbatim from the other machine: a strict OpenAI-style
    // validator rejecting the `\0` escape in an MCP tool's pattern. The new
    // engine template's fixed tail differs ("An MCP tool ships") — without
    // its own anchor the card falls back to the generic wording and hides
    // the validator line.
    const raw = `Repeated request failures (1 consecutive failures): the provider rejected a TOOL PARAMETER SCHEMA in the bundled tool list, not the conversation — retrying cannot fix it. Last: "400 Bad Request: {"error":{"message":"Invalid schema for function 'rea__capture_process_scenario': \\"^[^=\\\\0]+$\\" is not a \\"regex\\" (request_id: bba38bbf)","type":"invalid_request_error","param":null,"code":"invalid_request_error"}}". An MCP tool ships a pattern the endpoint's regex dialect rejects; upgrading pure (it sanitizes incompatible patterns before sending) or disabling the offending MCP server clears it.`;
    const message = sanitizeInterruptedReason(raw);
    expect(message).toContain('失败原因');
    expect(message).toContain('Invalid schema for function');
    expect(message).toContain('is not a');
  });

  it('reasonCode 结构化直达：引擎中文散文不再掉进 generic（2026-10-31 主诉）', () => {
    // c828c17 把引擎停时文案写成中文散文后，纯英文锚分类全部失联——用户
    // 看到的是「操作被中断，请重试或切换任务」。code 是契约第一依据，
    // prose 无论写成什么语言都不再影响分类。
    const message = sanitizeInterruptedReason('模型的流式连接连续 2 次在传输中无响应（每次等满超时上限后放弃）——服务端或中转链路在流中卡住了', 'stream_timeout');
    expect(message).toContain('生成超时');
    expect(message).not.toContain('操作被中断');
  });

  it('首块超时与中途停顿分流：各自文案 + 引擎散文细节透传（2026-11-05 真机判例）', () => {
    const firstToken = sanitizeInterruptedReason('模型在 5m 内没有输出第一个内容块（连续 2 次，每次都是新建连接重发完整请求）——大请求（长文档、大上下文）在服务端预处理慢，或端点当时卡住；不是你的网络问题。', 'stream_timeout_first_token');
    expect(firstToken).toContain('一直没有输出第一个内容块');
    expect(firstToken).toContain('连续 2 次');
    expect(firstToken).not.toContain('模型响应过久（输出内容过大');

    const midstream = sanitizeInterruptedReason('模型的输出中途停了 2.0m 没有后续（连续 2 次，每次都是新建连接）——服务端或中转链路在流中卡住了，不是你的网络问题。', 'stream_timeout_midstream');
    expect(midstream).toContain('中途停住没有后续');
    expect(midstream).toContain('连续 2 次');
  });

  it('answers "能访问吗" in plain words when the provider rejects the API key (2026-11-06 nemotron 判例)', () => {
    // 真机形态：openrouter 管理型 key → 401 User not found。旧行为两层不对：
    // ①引擎把 auth 磨满 5 连败阶梯才止损，卡片第一行是「连续多次尝试均失败」，
    //   不回答用户的第一个问题（能不能访问）；
    // ②失败原因段是英文引擎散文 + raw JSON，等于天书。
    // 新行为：引擎 auth 类首轮确定性止损（散文 tail 供第五锚），卡片首行
    // 讲人话——网络通、服务能连上、key 被拒、去设置换 key。
    const raw = `Repeated request failures (1 consecutive failures): the provider rejected the API credentials (HTTP 401/403). Last: "401 Unauthorized: {"error":{"message":"User not found.","code":401}}". This is not a network problem and retrying cannot fix it — the API key for this provider is missing, invalid, or lacks inference permission (e.g. an OpenRouter management/provisioning key manages the account but cannot send chat requests). Check or replace the key in Settings, then resend.`;
    const message = sanitizeInterruptedReason(raw, 'failure_policy_stop');
    expect(message).toContain('拒绝了你的 API key');
    expect(message).toContain('网络是通的');
    expect(message).toContain('User not found.');
    expect(message).toContain('失败原因');
    // 「连续多次尝试均失败」不再当首行——它答不了「能不能访问」。
    expect(message.indexOf('API key')).toBeLessThan(message.indexOf('失败原因'));
  });

  it('legacy ladder stop form (identical-call, no reasonCode) gets the same auth verdict via the prose fallback', () => {
    // 老宿主事件不带 reasonCode：prose 回退分支也要吃到人话结论，不能只有
    // 新引擎散文才讲人话。
    const raw = `5 consecutive failures of the identical call: "401 Unauthorized: {"error":{"message":"User not found.","code":401}}". This exact call kept failing even after a skip-it directive was issued — stopping here rather than retrying again. Please review and provide guidance.`;
    const message = sanitizeInterruptedReason(raw);
    expect(message).toContain('拒绝了你的 API key');
    expect(message).toContain('User not found.');
    expect(message).toContain('失败原因');
  });

  it('does not misread a generic 400 rejection as an auth problem', () => {
    // 400 参数非法（无 401/403 锚）不走凭证人话分支——保持通用文案+原因段。
    const raw = `Repeated request failures (1 consecutive failures): the provider rejected this request and retrying cannot fix it. Last: "400 Bad Request: {"error":{"code":"1214","message":"messages 参数非法"}}". The transcript may exceed the provider's real per-request limit — start a fresh session or reduce the context.`;
    const message = sanitizeInterruptedReason(raw, 'failure_policy_stop');
    expect(message).not.toContain('拒绝了你的 API key');
    expect(message).toContain('失败原因');
    expect(message).toContain('messages 参数非法');
  });

  it('reasonCode=failure_policy_stop 透出失败原因，与 prose 锚同款文案', () => {
    const raw = `Repeated request failures (1 consecutive failures): the provider rejected this request and retrying cannot fix it. Last: "400 Bad Request: {"error":{"code":"1214","message":"messages 参数非法"}}". The transcript may exceed the provider's real per-request limit — start a fresh session or reduce the context.`;
    const message = sanitizeInterruptedReason(raw, 'failure_policy_stop');
    expect(message).toContain('连续多次尝试均失败');
    expect(message).toContain('失败原因');
    expect(message).toContain('messages 参数非法');
  });

  it('内网网关拦截讲真话终点：归因网关策略而非「程序中断」（2026-11-02 NetentSec SWG 判例）', () => {
    // 用户看到「已中断：连续多次尝试均失败」会误读成 pure 出故障——
    // 403+网关页形态必须先于通用模板讲清「被谁拦的、能做什么」。
    const raw = `The request is being blocked by a network gateway (most likely your corporate proxy / secure web gateway enforcing upload-size or content policies) — the model provider was never reached, so this is not a provider outage. Last: "403 Forbidden: <html><body>NetentSec SWG: URL blocked by policy</body></html>". Retrying cannot change the gateway's policy. Stop here and tell the user plainly.`;
    const message = sanitizeInterruptedReason(raw, 'failure_policy_stop');
    expect(message).toContain('网关/代理拦截');
    expect(message).toContain('不是 pure 或模型服务出故障');
    expect(message).toContain('NetentSec'); // 网关页线索透出
    expect(message).not.toContain('连续多次尝试均失败'); // 通用模板不得覆盖归因
  });

  it('验证连败止损透出失败原因原文，不吞真因（HY4 空轮判例）', () => {
    // HY4 真机：每轮只有几十到两百字符思考就空转结束，验证器只回同一句
    // [non-empty-output]。旧阶梯磨到 8 才停，卡片首行是通用句、真因被吞。
    // 新行为：5 连即停，散文尾句供归因锚定（extractFailureCause verify 形态），
    // 失败原因段透出验证原文。
    const raw = `5 consecutive failures of the same verification: "[non-empty-output] Assistant produced empty output (the output token budget was likely consumed by reasoning)". The output keeps failing the same check even after change-of-approach directives — stopping here rather than re-verifying the same dead output. Please review and provide guidance.`;
    const message = sanitizeInterruptedReason(raw, 'failure_policy_stop');
    expect(message).toContain('失败原因');
    expect(message).toContain('[non-empty-output]');
    expect(message.indexOf('失败原因')).toBeLessThan(message.indexOf('[non-empty-output]'));
  });
});

describe('parseToolCallBuffer', () => {
  it('parses the { name, arguments: string } wrapper format', () => {
    const buf = JSON.stringify({ name: 'web_search', arguments: '{"query":"foo"}' });
    const parsed = parseToolCallBuffer(buf);
    expect(parsed.name).toBe('web_search');
    expect(parsed.args).toEqual({ query: 'foo' });
  });

  it('parses the { name, arguments: object } wrapper format', () => {
    const buf = JSON.stringify({ name: 'read_file', arguments: { path: 'a.ts' } });
    const parsed = parseToolCallBuffer(buf);
    expect(parsed.name).toBe('read_file');
    expect(parsed.args).toEqual({ path: 'a.ts' });
  });

  it('falls back to RAW function-arguments JSON (engine forwards tc.function.arguments verbatim)', () => {
    // This is what the Rust backend actually streams (accumulated arguments
    // object, no wrapper keys). Previously the parser returned no args here,
    // so tool rows rendered with an empty query — two parallel web_search
    // calls looked like ONE duplicated search instead of two queries.
    const buf = '{"query":"西安到重庆 机票 航班 价格","maxResults":10}';
    const parsed = parseToolCallBuffer(buf);
    expect(parsed.name).toBeUndefined();
    expect(parsed.args).toEqual({ query: '西安到重庆 机票 航班 价格', maxResults: 10 });
  });

  it('returns {} for empty or whitespace buffers', () => {
    expect(parseToolCallBuffer(undefined)).toEqual({});
    expect(parseToolCallBuffer('')).toEqual({});
    expect(parseToolCallBuffer('   ')).toEqual({});
  });

  it('returns {} for partial / invalid JSON (mid-stream fragments)', () => {
    expect(parseToolCallBuffer('{"qu')).toEqual({});
    expect(parseToolCallBuffer('not json')).toEqual({});
    expect(parseToolCallBuffer('42')).toEqual({});
    expect(parseToolCallBuffer('null')).toEqual({});
  });

  it('does not misread a name-only payload as args', () => {
    const parsed = parseToolCallBuffer('{"name":"web_search"}');
    expect(parsed.name).toBe('web_search');
    expect(parsed.args).toBeUndefined();
  });
});

describe('assistant bubble copy target policy', () => {
  it('allows ordinary assistant text targets', () => {
    expect(shouldCopyAssistantBubbleTarget(null)).toBe(true);
  });

  it('ignores interactive buttons, links, and diagram targets', () => {
    const target = (selector: string) => ({ closest: (value: string) => value.includes(selector) ? {} : null });
    expect(shouldCopyAssistantBubbleTarget(target('button') as unknown as EventTarget)).toBe(false);
    expect(shouldCopyAssistantBubbleTarget(target('a') as unknown as EventTarget)).toBe(false);
    expect(shouldCopyAssistantBubbleTarget(target('.svg-target') as unknown as EventTarget)).toBe(false);
    expect(shouldCopyAssistantBubbleTarget(target('.chart-target') as unknown as EventTarget)).toBe(false);
    expect(shouldCopyAssistantBubbleTarget(target('.md-img-wrap') as unknown as EventTarget)).toBe(false);
  });
});

describe('assistant bubble copy feedback', () => {
  it('copies text and reports success', async () => {
    const messages: string[] = [];
    const copied = await copyAssistantBubbleText('assistant reply', async (text) => {
      expect(text).toBe('assistant reply');
      return true;
    }, (message) => messages.push(message));
    expect(copied).toBe(true);
    expect(messages).toEqual(['已复制回复内容']);
  });

  it('reports failure when clipboard writing fails', async () => {
    const messages: string[] = [];
    const copied = await copyAssistantBubbleText('assistant reply', async () => false, (message) => messages.push(message));
    expect(copied).toBe(false);
    expect(messages).toEqual(['复制回复内容失败']);
  });

  it('does not invoke clipboard or toast for empty output', async () => {
    let calls = 0;
    const copied = await copyAssistantBubbleText('', async () => { calls++; return true; }, () => { calls++; });
    expect(copied).toBe(false);
    expect(calls).toBe(0);
  });
});

describe('Escape cancellation guard', () => {
  it('only cancels a live turn for Escape', () => {
    expect(shouldCancelForEscape('Escape', true)).toBe(true);
    expect(shouldCancelForEscape('Enter', true)).toBe(false);
    expect(shouldCancelForEscape('Escape', false)).toBe(false);
  });

});

describe('plan pre-flight keeps its honest shape', () => {
  it('has no fixed pre-plan clarify card and no clarify interview round-trip', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 用户要求：不再在思考前弹固定的“开工前先确认几个问题”卡——问题由模型在
    // 执行语境中自然提出。
    expect(src.indexOf('requestClarifications(')).toBe(-1);
    expect(src.indexOf('generateClarifyingQuestions(')).toBe(-1);
    expect(src.indexOf('开工前先确认几个问题')).toBe(-1);
  });

  it('the old silent pre-analysis pipeline stays dead; planning is now plan-by-thinking', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 旧实时分析从未稳定成功（10/10 项目全部超时/空输出），只会拖慢启动并把
    // “实时分析未完成，已回退到通用步骤”的噪音留给用户。那条静默链路必须
    // 保持删干净；2026-09-26 换上的是流式、可见、安静的 plan-by-thinking。
    expect(src.indexOf('generateTaskAnalysis')).toBe(-1);
    expect(src.indexOf('TASK_ANALYSIS_PROMPT')).toBe(-1);
    expect(src.indexOf('<intent_assessment>')).toBe(-1);
    expect(src.indexOf('<request_review>')).toBe(-1);
    expect(src.indexOf('mergeIntentAssessments')).toBe(-1);
    expect(src.indexOf('实时分析未完成')).toBe(-1);
    expect(src.indexOf('已回退到通用步骤')).toBe(-1);
    // 模型计划优先；规则计划只活在确认对话的兜底支里，自动路径宁可无卡。
    expect(src).toContain('let planForReview: Plan | null = thought?.plan ?? null;');
  });

  it('planning is model-owned: request_plan bridge wired, mechanical path reduced to explicit modes + safety gate', () => {
    // 决策边界刀 2（2026-11-07）：形态判据不再替模型决定「这轮要规划」——
    // 引擎首回合清单里有 request_plan 工具（PlanControl 缝），宿主只保留
    // 用户显式模式与安全闸的机械路径。
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // wantsPlan 机械式不再含 needsDeliveryGate（交付闸保留，但不再强制规划）。
    const wantsPlanIdx = src.indexOf('const wantsPlan = workflow.requiresPlanReview || riskReview || Boolean(');
    expect(wantsPlanIdx).toBeGreaterThan(-1);
    expect(src.slice(wantsPlanIdx, wantsPlanIdx + 200)).not.toContain('needsDeliveryGate');
    // PlanControl 缝注入 + 桥实现存在：清单面按回合状态判，执行面桥接规划编排。
    expect(src).toContain('planControl: { defs: planControlDefs, execute: runBridgePlanning }');
    expect(src).toContain('const planControlDefs = (): ToolDefinition[] => {');
    expect(src).toContain('REQUEST_PLAN_TOOL_DEF');
    // 桥内思考窗闭环（插话吸收契约与机械路径同款）。
    expect(src).toContain('this.interjectOrchestrator.openPreflightWindow();');
    expect(src).toContain('this.interjectOrchestrator.closePreflightWindow();');
    // 桥直批语义恒为自动（2026-09-17 产品决策），产物随工具结果回填。
    expect(src).toContain('按下面这份已批准的计划立即开工，不要再等待确认');
    // 机械路径的强制规划只剩显式模式与安全闸（workflow 层收窄在 requestWorkflow.test 锁）。
    expect(src).toContain("forcedMode === 'plan' || forcedMode === 'build',\n        );");
  });
});

// shouldEnterPlanReview 随决策边界刀 2 退役（2026-11-07）：它与活的 wantsPlan
// 机械式是两套并存判据，生产代码零消费（只有本测试在锁它的语义）。规划评审
// 的机械路径收窄后，语义真相源只剩 compileRequestWorkflow.requiresPlanReview
// （纯机械事实）+ send() 的 wantsPlan 行内式。

describe('rules-layer risk calibration settles the safety card', () => {
  it('derives the safety gate purely from Planner heuristics', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    const riskReview = src.indexOf('const riskReview = effectiveIntent.requiresConfirmation;');
    const card = src.indexOf('assessmentFlow = createAssessmentFlowCard(effectiveIntent);');
    expect(riskReview).toBeGreaterThan(-1);
    expect(card).toBeGreaterThan(-1);
  });

  it('keeps the heuristic judgment end to end with no post-hoc recompute path', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 预判层退役后：规则层安全判断由 workflow 的词表闸（analysis.intent）一次
    // 落定为 effectiveIntent，riskReview 直接读它——userAssessment 中转层随
    // 路由一起退役，之后不再有任何「合并后重算」的路径。
    expect(src.indexOf('let effectiveIntent: IntentAssessment = analysis.intent;')).toBeGreaterThan(-1);
    expect(src.indexOf('const riskReview = effectiveIntent.requiresConfirmation;')).toBeGreaterThan(-1);
    expect(src.includes('userAssessment')).toBe(false);
    const gate = src.indexOf("const needsInteractiveApproval = forcedMode === 'plan' || forcedMode === 'build';");
    expect(gate).toBeGreaterThan(src.indexOf('const riskReview = effectiveIntent.requiresConfirmation;'));
  });
});

describe('send feedback timing', () => {
  it('paints the user bubble before send-time DOM and workspace work', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 重生成（skipUserPersist）不重画气泡——正常路径仍然在任何 await 之前
    // 同步上屏，锚钉在条件创建表达式本身。
    const bubble = src.indexOf("const userBubble = opts.skipUserPersist || opts.skipUserBubble ? null : this.addBubble('user', userText);");
    const paint = src.indexOf('await yieldToNextPaint(turnController.signal);', bubble);
    const secondFrame = src.indexOf('requestAnimationFrame(() => requestAnimationFrame', src.indexOf('function yieldToNextPaint'));
    const linkify = src.indexOf('if (userBubble) linkifyPaths(userBubble);', bubble);
    const resolveWorkspace = src.indexOf('getApplicationTmpWorkspace(sendSessionId)', bubble);
    expect(bubble).toBeGreaterThan(-1);
    expect(paint).toBeGreaterThan(bubble);
    expect(secondFrame).toBeGreaterThan(-1);
    expect(linkify).toBeGreaterThan(paint);
    expect(resolveWorkspace).toBeGreaterThan(paint);
  });

  it('flushes the latest assistant text before inserting a tool card', () => {
    const chatSrc = readSource(new URL('../chat.ts', import.meta.url));
    const loaderSrc = readSource(new URL('../markdownLoader.ts', import.meta.url));
    const finalize = chatSrc.indexOf('const finalizeStreamingSegments = (): void => {');
    const flush = chatSrc.indexOf('flushStreamingRender(seg.el, text);', finalize);
    const cancel = chatSrc.indexOf('cancelStreamingRender(seg.el);', finalize);

    expect(chatSrc).toContain('flushStreamingRender, cancelStreamingRender');
    expect(loaderSrc).toContain('export function flushStreamingRender(container: HTMLElement, fallbackText = \'\'): void');
    expect(flush).toBeGreaterThan(finalize);
    expect(cancel).toBeGreaterThan(flush);
  });

  it('deduplicates overlapping plan-marker scans by absolute stream position', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    expect(src).toContain('consumedMarkers: new Set<string>()');
    expect(src).toContain('planTrack.consumedMarkers.clear()');
    expect(src).toContain('const markerKey = `${marker.kind}:${marker.number}:${tailStart + marker.index}`;');
    expect(src).toContain('if (planTrack.consumedMarkers.has(markerKey)) continue;');
  });

  it('keeps background pre-compaction cancellable and idle-scheduled', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    const precompact = src.indexOf('private preCompactInBackground');
    const idle = src.indexOf('requestIdleCallback', precompact);
    const cancelInPrecompact = src.indexOf('this.cancelBackgroundPreCompaction();', precompact);
    const yieldBeforeTrim = src.indexOf('setTimeout(resolve, 0)', precompact);
    const trim = src.indexOf('const compaction = await ctx.compact', precompact);
    expect(precompact).toBeGreaterThan(-1);
    expect(idle).toBeGreaterThan(precompact);
    expect(cancelInPrecompact).toBeGreaterThan(precompact);
    expect(yieldBeforeTrim).toBeGreaterThan(precompact);
    expect(trim).toBeGreaterThan(yieldBeforeTrim);
    expect(src.match(/this\.cancelBackgroundPreCompaction\(\);/g)?.length ?? 0).toBeGreaterThanOrEqual(4);
  });

  it('keeps the env probe and load-time compaction off the send critical path', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // ⑤ 探针软等待：send 只等一个有上限的计时器；输掉竞争的一侧（探针慢、
    // 或中止事件后到）不得变成未处理 rejection。批 3 起走 settleWithin——
    // race 输了的定时器必被清掉，不再留孤儿 timer 拖住进程退出。
    expect(src).toContain('const PROBE_SOFT_WAIT_MS');
    expect(src).toContain('await settleWithin(probe, PROBE_SOFT_WAIT_MS);');
    expect(src).toContain('probe.catch(() => {})');
    // ⑥ 载入期预压实：loadFromStorage 触发；占位系统提示词 + 廉价豁免闸 +
    // 引擎/适配器惰性工厂，空闲窗口守卫与写缓存复用同一调度器。
    expect(src).toContain('this.preCompactAfterLoad();');
    const afterLoad = src.indexOf('private preCompactAfterLoad');
    expect(afterLoad).toBeGreaterThan(-1);
    expect(src.indexOf("BASE_SYSTEM_PROMPT(!!(this.effectiveWorkspace || this.workspace))", afterLoad)).toBeGreaterThan(afterLoad);
    // 廉价闸与压缩器共用同一估算出处（ContextEngine.estimateTokens）——
    // 只数正文不数工具参数的旧闸曾在长任务上错误豁免预压缩。
    expect(src.indexOf('estimateTokens(compactionInput)', afterLoad)).toBeGreaterThan(afterLoad);
    const scheduler = src.indexOf('private scheduleBackgroundPreCompaction');
    expect(scheduler).toBeGreaterThan(afterLoad);
    const factory = src.indexOf('() => new ContextEngine({', afterLoad);
    expect(factory).toBeGreaterThan(afterLoad);
    expect(factory).toBeLessThan(scheduler);
    expect(src).toContain('ctxOrFactory: ContextEngine | (() => ContextEngine | null)');
    // overBudget 的 toast 只在回合后入口发（发送期内联 trim 本就不弹，载入期同静默）。
    expect(src).toContain('compaction.overBudget && notifyOverBudget');
  });
});

describe('bounded session message history', () => {
  it('keeps the system prompt and newest messages within the persistence bound', () => {
    const messages = Array.from({ length: MAX_PERSISTED_MESSAGES + 20 }, (_, i) => ({
      role: i === 0 ? 'system' : 'user',
      content: String(i),
    }));
    const bounded = limitStoredMessages(messages);
    expect(bounded).toHaveLength(MAX_PERSISTED_MESSAGES);
    expect(bounded[0]?.role).toBe('system');
    expect(bounded.at(-1)?.content).toBe(String(MAX_PERSISTED_MESSAGES + 19));
  });
});

describe('mergeTranscriptWithTurn (visible transcript stays complete)', () => {
  it('appends only the new turn when model history was compacted', () => {
    const transcript: Message[] = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'old request' },
      { role: 'assistant', content: 'old answer' },
    ];
    const modelMessages: Message[] = [
      { role: 'system', content: 'system prompt' },
      { role: 'system', content: 'Earlier conversation summary: old request' },
      { role: 'assistant', content: 'recent context' },
      { role: 'user', content: '<task_context>\nassessment\n</task_context>\n\nnew request' },
      { role: 'assistant', content: 'new answer' },
    ];

    expect(mergeTranscriptWithTurn(transcript, modelMessages, 'new request')).toEqual([
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'old request' },
      { role: 'assistant', content: 'old answer' },
      { role: 'user', content: '<task_context>\nassessment\n</task_context>\n\nnew request' },
      { role: 'assistant', content: 'new answer' },
    ]);
  });

  it('keeps the first turn system prompt when the transcript is empty', () => {
    const modelMessages: Message[] = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'new request' },
      { role: 'assistant', content: 'new answer' },
    ];
    expect(mergeTranscriptWithTurn([], modelMessages, 'new request')).toEqual(modelMessages);
  });
});

describe('pickHistoryMessages (background pre-compaction reuse)', () => {
  const full: Message[] = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }];
  const window: Message[] = [
    { role: 'system', content: 'Earlier conversation summary: …' },
    { role: 'assistant', content: 'b' },
  ];

  it('reuses the pre-compacted window when session + message count match', () => {
    expect(pickHistoryMessages(window, 's1', 2, 's1', full)).toBe(window);
  });

  it('falls back to the full history when no pre-compaction is cached', () => {
    expect(pickHistoryMessages(null, 's1', 2, 's1', full)).toBe(full);
  });

  it('falls back when the session changed (stale window from another session)', () => {
    expect(pickHistoryMessages(window, 's1', 2, 's2', full)).toBe(full);
  });

  it('falls back when the message count changed (new turn already appended)', () => {
    const grown: Message[] = [...full, { role: 'user', content: 'c' }];
    expect(pickHistoryMessages(window, 's1', 2, 's1', grown)).toBe(grown);
  });

  it('falls back when the same-length transcript reference was replaced', () => {
    const current = [...full];
    const original = [...full];
    expect(pickHistoryMessages(window, 's1', 2, 's1', current, original)).toBe(current);
    expect(pickHistoryMessages(window, 's1', 2, 's1', original, original)).toBe(window);
  });

  // [2026-11-13 崩轮判例] 旧判据 `preCompacted !== null` 放 undefined 穿过：
  // fresh 会话其余条件全可满足（sessionId 相同、length 0===0、source undefined），
  // 坏值直接递进 continueTurn → spread 抛 unhandledrejection → UI 聋死假流式。
  // 消费点契约：任何非数组一律回退全量历史。
  it('falls back when pre-compaction cache is undefined (never feed non-array into continueTurn)', () => {
    const messages: Message[] = [];
    expect(pickHistoryMessages(undefined as unknown as Message[] | null, 's1', 0, 's1', messages)).toBe(messages);
  });

  it('falls back when pre-compaction cache is a non-array object', () => {
    const poison = { 0: { role: 'user', content: 'x' } } as unknown as Message[] | null;
    expect(pickHistoryMessages(poison, 's1', 2, 's1', full)).toBe(full);
  });
});

// Plan-gate timing contract (user-facing): on a detected complex task, a
// thinking card must open SYNCHRONOUSLY right after the humanized intro —
// before the workspace probe — so the user never stares at a frozen
// transcript. The plan comes straight from the local rule-based Planner and
// its card renders as soon as the probe lands; there is no LLM pre-analysis
// round-trip and no generic-scaffold fallback messaging.
describe('plan-gate timing (thinking card before preflight work)', () => {
  it('updates the existing plan list in place instead of replacing the card', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    const show = src.indexOf('const showPlanCard = (plan: Plan, refining = false): void => {');
    const update = src.indexOf('updatePlanCard(planCard, plan, refining, planProgress, () => this.activeTaskScript)', show);
    const oldReplace = src.indexOf('old.classList.add(\'plan-card-leaving\')', show);
    expect(show).toBeGreaterThan(-1);
    expect(update).toBeGreaterThan(show);
    expect(oldReplace).toBe(-1);
  });

  it('schedules the thinking card before any preflight await (runtime probe, workspace probing)', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 2026-10-30 反转：pre 秒开改为 1.2s 延迟排程（快回合不闪卡），但排程
    // 仍必须发生在任何 preflight await 之前——卡的出现时机可以延迟，反馈
    // 的挂账不能晚于探针/工作区扫描。任务分析回合拿到早卡时立即开。
    const scheduled = src.indexOf('schedulePreflightCard();');
    const reuse = src.indexOf('earlyAnalysisCard = thinkingCard ?? (thinkingCard = openThinkingCard());');
    const firstProbe = src.indexOf('await discoverWorkspace(');
    expect(scheduled).toBeGreaterThan(-1);
    expect(reuse).toBeGreaterThan(-1);
    expect(firstProbe).toBeGreaterThan(scheduled);
  });

  it('streams a visible planning round between the probe and the plan card (2026-09-26 反转)', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 计划必须是当着用户想出来的（2026-09-26 用户定调）：探针完成后先让模型
    // 流式把思考讲出来，再从同一条回复解析计划；规则步骤只在确认对话兜底。
    // 曾经的 LLM 预分析死于「静默 complete + 失败噪音」，这里必须是流式且安静。
    const probe = src.indexOf('await discoverWorkspace(');
    const thinking = src.indexOf('await this.planByThinking(chatEl, userText, userImages, needsDeliveryGate, removeThinkingCard, workOrderRegister, planEvidence);');
    const planRender = src.indexOf('showPlanCard(approvedPlan);');
    expect(probe).toBeGreaterThan(-1);
    expect(thinking).toBeGreaterThan(probe);
    expect(planRender).toBeGreaterThan(thinking);
    expect(src).toMatch(/llm\.stream\(request, \[\], ac\.signal\)/);
    expect(src).toMatch(/createPlanCard\(plan, refining, planProgress(, \(\) => this\.activeTaskScript)?\)/);
    expect(src.indexOf('已回退到通用步骤')).toBe(-1);
    // 死空气回归的锁定（2026-09-26）：规划期间思考卡活着顶着（「正在想这个任务
    // 怎么做…」），第一个可见字落屏才收卡（removeThinkingCard 作揭卡回调传入），
    // 规划调用走关暗思考的专用适配器（this.planLlm）。
    expect(src).toMatch(/if \(thinkingCard\) setThinkingLabel\(thinkingCard, '正在想这个任务怎么做…'\)/);
    expect(src).toMatch(/planByThinking\(chatEl, userText, userImages, needsDeliveryGate, removeThinkingCard, workOrderRegister, planEvidence\)/);
    expect(src).toMatch(/const llm = this\.planLlm \?\? this\.turnLlm;/);
    expect(src).toMatch(/this\.planLlm = createLLMAdapter\(config, \{ disableThinking: true \}\);/);
  });

  it('shows the assessment card after the workspace probe, never synchronously at send start', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 评估卡由规则层判断驱动：探针完成后（maybeShowAssessment 首次调用）
    // 才出现，绝不在 send() 一开始就同步弹出。
    const probe = src.indexOf('await discoverWorkspace(');
    const cardCall = src.indexOf('maybeShowAssessment();');
    expect(cardCall).toBeGreaterThan(-1);
    expect(cardCall).toBeGreaterThan(probe);
    // The old instant-heuristic card ("已识别为 … 请求，正在评估影响范围…") must be gone.
    expect(src.indexOf('已识别为 ${analysis.intent.intent} 请求')).toBe(-1);
  });

  it('does not force project builds through a generic approval dialog', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    const gate = src.indexOf('const needsInteractiveApproval = forcedMode === \'plan\' || forcedMode === \'build\';');
    const review = src.indexOf('await requestPlanReview(', gate);
    const autoStart = src.indexOf('approvePlan();', gate);
    expect(gate).toBeGreaterThan(-1);
    expect(review).toBeGreaterThan(gate);
    expect(autoStart).toBeGreaterThan(gate);
    expect(src).not.toContain('needsDeliveryGate && forcedMode !== \'yolo\'');
  });

  it('stops a model-judged high-risk request in the conversation instead of starting at once', () => {
    // 2026-10-14 用户定调：判断归模型（语义路由的 requiresConfirmation），拦的
    // 位置从「发送前」挪到「执行前」。发送前那道本地关键词模态窗已下线
    //（见下面的 main.ts 断言）；高风险回合停在对话里等一句确认，只有用户主动
    // 选择的计划/构建模式仍保留按钮式确认卡（那是模式本身的语义）。
    const src = readSource(new URL('../chat.ts', import.meta.url));
    const buttonGate = src.indexOf("const needsInteractiveApproval = forcedMode === 'plan' || forcedMode === 'build';");
    expect(buttonGate).toBeGreaterThan(-1);
    // The old `riskReview ||` prefix is still gone — risk no longer forces the
    // button card; the text gate below is the general path.
    expect(src.indexOf('needsInteractiveApproval = riskReview')).toBe(-1);
    expect(src.indexOf('pauseAfterPlanning')).toBe(-1);
    const textGate = src.indexOf('} else if (effectiveIntent.requiresConfirmation && !this.abortController?.signal.aborted) {');
    expect(textGate).toBeGreaterThan(buttonGate);
    expect(src.slice(textGate, textGate + 700)).toContain('this.pendingHighRiskConfirmation = true;');
    // 暂停形态与「计划就绪等开工」共用同一段：等你回复的状态、气泡、持久化都在那里。
    expect(src).toContain('if ((planPauseRequested || this.pendingHighRiskConfirmation) && this.activeComplexPlan) {');
    expect(src).toContain('formatConfirmationPauseMessage(this.activeComplexPlan)');
    expect(src).toContain('this.confirmationAwaitingReply = true;');
  });

  it('no longer blocks a high-risk draft behind a pre-send modal', () => {
    // 发送前不再用本地关键词判能不能发出：模型连这句话都没见过就先弹窗，
    // 用户看不到任何判断过程。判断与拦停都挪到了回合内（评估卡 + 上面那条）。
    const main = readSource(new URL('../main.ts', import.meta.url));
    expect(main.indexOf('checkPreflight(')).toBe(-1);
    expect(main.indexOf('confirmHighRiskDraft')).toBe(-1);
  });

  it('reads a plain confirmation as go-ahead only when it was asked for', () => {
    for (const draft of ['确认', '可以', '行', '好的', 'ok', 'yes', '确认执行', '没问题']) {
      expect([draft, isConfirmationReply(draft)]).toEqual([draft, true]);
    }
    // 带后续内容的句子不是批准：它要么是别的问题，要么是改方向 —— 两种情况都
    // 应该交回模型重新理解，而不是被当成放行。
    for (const draft of ['确认一下这个文件在哪', '行，就这样吧', '我想换个更稳的做法', '好的，但是我只要改一点点']) {
      expect([draft, isConfirmationReply(draft)]).toEqual([draft, false]);
    }
  });

  it('keeps explicit plan/build mode as the opt-in approval path', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    expect(src).toContain("forcedMode === 'plan' || forcedMode === 'build'");
    expect(src).not.toContain("needsDeliveryGate && forcedMode !== 'yolo'");
  });

  it('keeps the user message visible when the turn is paused mid-preflight (stop button)', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 停止/取消时用户消息必须留在对话里（这是发送记录，不是幽灵气泡）：所有预检
    // 中止分支走 keepOrDropUserBubble，仅在切换到其他会话时才移除气泡。
    expect(src).toContain('const keepOrDropUserBubble = (pausedText: string): void => {');
    expect(src).toContain("keepOrDropUserBubble('已暂停：你的请求已保留在对话中。')");
    // Every remaining userBubble?.remove() is guarded by a session-switch check.
    expect(src).toMatch(/if \(gen !== this\.generation\) \{\s*userBubble\?\.remove\(\);\s*return;\s*\}/);
  });

  it('commits a preflight-paused request into the live history so 继续 has context', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 回归：预检阶段被停止时，请求此前只落盘、不进 this.messages —— 同一会话里
    // 再发「继续」时模型完全看不到原始任务。所有暂停路径必须经由
    // commitPausedUserTurn 提交进内存历史并置 hasHistory，下次发送走 continueTurn。
    const commit = src.indexOf('const commitPausedUserTurn = (');
    expect(commit).toBeGreaterThan(-1);
    expect(src.slice(commit)).toContain('this.hasHistory = true');
    // keepOrDropUserBubble 委托给 commitPausedUserTurn（不再只 persistSession）。
    const keeper = src.indexOf('const keepOrDropUserBubble = (pausedText: string): void => {', commit);
    expect(keeper).toBeGreaterThan(commit);
    expect(src.slice(keeper, keeper + 600)).toContain('commitPausedUserTurn(toolResults, thinkingPhases)');
    // 工作区解析期间的中断分支同样提交（该分支在 toolResults 声明前返回）。
    expect(src).toContain('commitPausedUserTurn(new Map(), []);');
    // 流中出错且已有部分输出的收尾快照也必须写回内存历史（isAuto 的代劳输入
    // 同步带 internal，见 sessionReplayFidelity 的全链锚）。
    expect(src).toMatch(/const interruptedSnapshot: Message\[\] = limitMessageHistory\(\[\s*\.\.\.this\.messages,\s*\{ role: 'user', content: userText, internal: isAuto \|\| undefined \},/);
  });

  it('wires the abort signal into the plan-review dialog', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 停止按钮在计划确认显示期间必须生效，否则 send() 会永久挂起。
    expect(src).toContain('riskReview,');
    expect(src).toContain('signal: this.abortController?.signal,');
    // 计划卡随当前会话渲染（多会话模式下后台会话不把卡插进正在看的对话）。
    expect(src).toContain('host: this.transcriptTarget(),');
    expect(src).toContain('scope: this.sessionId || sendSessionId,');
  });

  it('honors an explicit custom-provider wire protocol instead of URL-only detection', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 自定义供应商在 Settings → LLM 里把接口协议存进 customProviders 条目
    // （不是 providerOverrides —— 那张表只装内置供应商）。适配器工厂必须把
    // custom.protocol 作为用户显式选择交给解析器，否则 /anthropic 之外的
    // 任意 URL（代理/镜像）会被误判成 openai 协议。
    expect(src).toContain("Boolean(custom?.baseURL) || Boolean(builtinOverride?.baseURL)");
    expect(src).toContain('custom?.protocol ?? builtinOverride?.protocol');
  });

  it('runs the delivery gate only when the turn did real tool work, never on a question-only turn', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 模型提问/确认轮（无 tool 消息）不是交付完成：不触发回合末交付验证，
    // 评估卡保持执行等待而不是跳到验证结果。
    // [2026-11-13 崩轮判例] 判据随契约收紧演进：非 null 非数组形态会炸 .some，
    // 消费点先 Array.isArray 收紧再判 tool 消息。
    expect(src).toContain("const hasToolWork = (Array.isArray(event.payload.messages) ? event.payload.messages : []).some((m) => m.role === 'tool');");
    expect(src).toContain('if (needsDeliveryGate && hasToolWork && !event.payload.interrupted && gen === this.generation) {');
    expect(src).toContain("(!needsDeliveryGate || (hasToolWork && deliveryResult?.passed === true))");
    expect(src).toContain("assessmentFlow.setPhase('execute', '本轮没有产生文件改动（如需确认细节，模型会直接提问），等待你的回复后继续。'");
  });

  it('backstops the agent-driven delivery pipeline with the deterministic mechanical re-run', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 回合末必须真实重跑机械验证（runDeliveryVerification），失败后用真实失败
    // 输出驱动有界修复轮（runDeliveryFixRound），每轮修复后重新验证。
    const backstop = src.indexOf('await runDeliveryVerification(codingAgent.toolRegistry, gateSpecs.specs, turnSignal, onDeliveryStep)');
    const fixRound = src.indexOf('await runDeliveryFixRound(completionMessages, deliveryResult)');
    expect(backstop).toBeGreaterThan(-1);
    expect(fixRound).toBeGreaterThan(backstop);
    expect(src).toContain('const qualityPassed = !needsDeliveryGate || (deliveryResult?.passed === true && gen === this.generation);');
    // 刀 1.2（2026-10-10）：修复轮复查从失败步起重跑其后全部——裁决在
    // planVerificationResume（宿主无关，delivery.test 锁语义），宿主锁
    // 「经判据 + 持跨轮修复账 + 拼接全局视图」的委托形状；作废条件
    // （顺序铁律）的读数在进闸时取定，四个插话入口都要推高纪元。
    const resumeCall = src.indexOf('planVerificationResume(deliveryResult, interjectUnchanged)');
    expect(resumeCall).toBeGreaterThan(fixRound);
    // 作废读数在进闸时取定（先于 round-0 全量跑），复查块在修复轮之后。
    expect(src.indexOf('const interjectEpochAtGate = this.interjectEpoch;')).toBeGreaterThan(-1);
    expect(src.indexOf('const interjectEpochAtGate = this.interjectEpoch;')).toBeLessThan(backstop);
    expect(src.indexOf('deliveryResult = { passed: fresh.passed, steps: [...verifiedPrefix, ...fresh.steps] };')).toBeGreaterThan(resumeCall);
    for (const head of ['private steerRunningTurn(', 'private recordSideAnswer(', 'private foldInScopeAddition(', 'private queueInterjectTask(']) {
      const at = src.indexOf(head);
      expect(at).toBeGreaterThan(-1);
      expect(src.slice(at, at + 400).indexOf('this.interjectEpoch++')).toBeGreaterThan(-1);
    }
    // 旧的 LLM VERDICT 门禁卡不再出现在 GUI 流程里。
    expect(src.indexOf('createQualityGateCard')).toBe(-1);
    expect(src.indexOf('runProjectQualityGate')).toBe(-1);
  });

  it('gate runs the plan-declared verification list through the host whitelist, never raw（刀 1.1）', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 清单裁决在纯函数 resolveGateSpecs（delivery.test 锁语义：白名单逐条
    // 把关、非空否则回退 profile 全量、final 子集为收尾必跑集）；宿主锁
    // 「经裁决 + 清单当参数 + 来源如实入气泡」的消费形状。
    const gate = src.indexOf('const gateSpecs = resolveGateSpecs(gatePlanVerification, workspaceProfile);');
    expect(gate).toBeGreaterThan(-1);
    // 清单从规划块过桥到收尾闸门（两处不同层作用域）。
    const bridge = src.indexOf('gatePlanVerification = planForReview.verification;');
    expect(bridge).toBeGreaterThan(-1);
    expect(bridge).toBeLessThan(gate);
    // 三处执行点全部吃裁决后的清单，没有旁路直接吃 workspaceProfile。
    expect(src.indexOf('runDeliveryVerification(codingAgent.toolRegistry, workspaceProfile')).toBe(-1);
    let at = gate;
    for (let i = 0; i < 3; i++) {
      const call = src.indexOf('runDeliveryVerification(codingAgent.toolRegistry, gateSpecs.specs', at);
      expect(call).toBeGreaterThan(gate);
      at = call + 10;
    }
    // 来源如实交代：plan 来源点名清单内容，profile 来源维持原话。
    expect(src).toContain('按计划声明的清单机械重跑');
    expect(src).toContain("'🧪 交付验证：正在重跑机械检查（typecheck / 测试 / 构建）…'");
    // 执行语境带着定稿计划的清单进引擎（迭代环的最小验证集）。
    expect(src).toContain('verification: approvedPlan.verification');
  });

  it('presents probe findings once, only via reportProbeFindings', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 探针结论（探索/契约气泡）只能在 reportProbeFindings 内出现，由
    // maybeShowAssessment 在预检（工作区扫描）完成后统一呈现。
    const report = src.indexOf('const reportProbeFindings = (): void => {');
    const exploration = src.indexOf('已完成项目探索');
    const contract = src.indexOf('已建立任务契约');
    expect(report).toBeGreaterThan(-1);
    expect(exploration).toBeGreaterThan(report);
    expect(contract).toBeGreaterThan(report);
    expect(src.indexOf('reportProbeFindings();')).toBeGreaterThan(-1);
    expect(src).toContain('workflow.probeRequired && !workflow.probeAvailable');
  });

  it('never shows a fake "I understood" intro bubble before the LLM speaks', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 开场白必须诚实：不得出现“我先确认一下我理解的需求：<echo>”这种未经 LLM
    // 就宣称理解需求的硬编码模板（原实现用 understoodText 插值拼出）——理解与否
    // 由 thinking 卡里真实流式的分析来展示。
    expect(src.indexOf('我先确认一下我理解的需求：${understoodText}')).toBe(-1);
    expect(src.indexOf('我理解的需求：${')).toBe(-1);
  });

  it('keeps recoverable verifier retries out of the transcript as user-facing error cards', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    expect(src).toContain("if (thinkingCard) setThinkingLabel(thinkingCard, '正在调整输出…');");
    expect(src).not.toContain('↻ ${event.payload.code}: ${event.payload.message}');
  });

  it('labels the thinking card with honest phase text instead of rotating fake hints', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    const cardSrc = readSource(new URL('../thinkingCard.ts', import.meta.url));
    // 伪轮播（正在理解你的需求→正在评估影响范围→正在准备好执行计划）已删除：
    // 没有那几件事在发生，就不许循环宣称。
    expect(cardSrc).not.toContain('startThinkingHints');
    expect(cardSrc).not.toContain('正在理解你的需求');
    expect(cardSrc).not.toContain('正在准备好执行计划');
    // 改为在真实阶段边界设置诚实标签：任务分析期的读取工作区标签保留。
    expect(src).toContain("setThinkingLabel(earlyAnalysisCard, '正在读取工作区，并结合你的目标判断…')");
    expect(src.indexOf('正在分析你的请求…')).toBe(-1);
  });

  it('首字前的等待卡延迟出卡：快回合（deepseek hello 1-2s）不再闪卡', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 2026-10-30 真机判例：回合开局立刻开等待卡，快回合就是一闪而过的杂讯。
    // 延迟闸 + 三个首字事件的 cancel + 收尾清 timer，缺一不可。
    expect(src).toContain('const PREFLIGHT_CARD_DELAY_MS = 1_200;');
    expect(src).toContain('const cancelPreflightCard = (): void => {');
    expect(src).toContain('const schedulePreflightCard = (): void => {');
    // 两个排程点（preflight 与引擎请求发出后）都走同一闸门，幂等。
    expect(src.match(/schedulePreflightCard\(\)/g)?.length).toBeGreaterThanOrEqual(2);
    // 三个真实内容事件都取消排程：正文/工具行/思考流。
    expect(src).toContain('cancelPreflightCard();\n            cancelToolGapCard();'); // ReasoningDelta
    // 「等待模型首字返回…」期1 漏网标签退役：等待是常态，常态不念叨。
    expect(src).not.toContain('等待模型首字返回');
  });

  it('passes explicit approval into the plan prompt so execution starts immediately', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 计划就绪即开工（2026-09-17 起所有路径如此，不再有等待“开工”消息的分支）：
    // 模型第一轮必须立即执行——否则模型第一轮不调用工具，引擎空转完成，计划卡
    // 还停在第一步就突然进入交付验证、评估卡跳到“验证结果”。
    expect(src).toContain('formatPlanForPrompt(approvedPlan, needsDeliveryGate, true)');
  });
});

describe('user bubble double-click select-all', () => {
  function installSelectionDom(): () => void {
    const prevDocument = (globalThis as any).document;
    const prevWindow = (globalThis as any).window;
    const selection = {
      ranges: [] as any[],
      removeAllRanges() { this.ranges = []; },
      addRange(range: any) { this.ranges.push(range); },
    };
    (globalThis as any).document = {
      createRange: (): any => ({
        selectNodeContents(node: any) { this.startContainer = node; this.endContainer = node; },
      }),
    };
    (globalThis as any).window = { getSelection: () => selection };
    return () => {
      (globalThis as any).document = prevDocument;
      (globalThis as any).window = prevWindow;
    };
  }

  function fakeBubble(): any {
    const bubble: any = {
      dataset: {},
      _listeners: {} as Record<string, (ev: any) => void>,
      addEventListener: (name: string, listener: (ev: any) => void) => { bubble._listeners[name] = listener; },
    };
    return bubble;
  }

  it('selects the entire bubble contents on double-click', () => {
    const restore = installSelectionDom();
    try {
      const bubble = fakeBubble();
      bindUserBubbleSelectAll(bubble);
      bubble._listeners.dblclick({ target: bubble });
      const ranges = (globalThis as any).window.getSelection().ranges;
      expect(ranges.length).toBe(1);
      expect(ranges[0].startContainer).toBe(bubble);
      expect(ranges[0].endContainer).toBe(bubble);
    } finally {
      restore();
    }
  });

  it('binds only once even when called repeatedly', () => {
    const restore = installSelectionDom();
    try {
      const bubble = fakeBubble();
      bindUserBubbleSelectAll(bubble);
      bindUserBubbleSelectAll(bubble);
      bubble._listeners.dblclick({ target: bubble });
      const ranges = (globalThis as any).window.getSelection().ranges;
      expect(ranges.length).toBe(1);
    } finally {
      restore();
    }
  });

  it('leaves double-clicks on links and buttons alone', () => {
    const restore = installSelectionDom();
    try {
      const bubble = fakeBubble();
      bindUserBubbleSelectAll(bubble);
      bubble._listeners.dblclick({ target: { closest: () => ({}) } });
      const ranges = (globalThis as any).window.getSelection().ranges;
      expect(ranges.length).toBe(0);
    } finally {
      restore();
    }
  });

  it('binds user bubbles in live chat and session replay', () => {
    const chatSrc = readSource(new URL('../chatBubbles.ts', import.meta.url));
    const liveChatSrc = readSource(new URL('../chat.ts', import.meta.url));
    const mainSrc = readSource(new URL('../main.ts', import.meta.url));
    expect(chatSrc).toContain('export function bindUserBubbleSelectAll(bubble: HTMLElement): void {');
    expect(liveChatSrc).toContain('bindUserBubbleSelectAll(bubble);');
    expect(mainSrc).toContain('bindUserBubbleSelectAll(bubble);');
  });
});

describe('user bubble image attachments', () => {
  function fakeEl(tag: string): any {
    const el: any = {
      tagName: tag.toUpperCase(),
      children: [] as any[],
      className: '',
      dataset: {},
      style: {},
      addEventListener: () => {},
      appendChild: (child: any) => { el.children.push(child); return child; },
    };
    return el;
  }

  it('writes the recorded intrinsic size, and nothing for images restored without one', () => {
    const prevDocument = (globalThis as any).document;
    (globalThis as any).document = { createElement: (tag: string) => fakeEl(tag) };
    try {
      const bubble = fakeEl('div');
      renderUserImageAttachments(bubble, [
        { dataUrl: 'data:image/png;base64,SIZED', mimeType: 'image/png', width: 1280, height: 960 },
        { dataUrl: 'data:image/png;base64,LEGACY', mimeType: 'image/png' },
        // A zero size means "not measured"; it must never reserve a 0×0 box.
        { dataUrl: 'data:image/png;base64,EMPTY', mimeType: 'image/png', width: 0, height: 0 },
      ]);
      const gallery = bubble.children[0];
      expect(gallery.className).toBe('user-image-attachments');
      expect(gallery.children.length).toBe(3);
      expect(gallery.children[0].width).toBe(1280);
      expect(gallery.children[0].height).toBe(960);
      expect(gallery.children[1].width).toBeUndefined();
      expect(gallery.children[2].width).toBeUndefined();
    } finally {
      (globalThis as any).document = prevDocument;
    }
  });
});

describe('plan overview completion state', () => {
  it('finalizes the chat plan card on completion without depending on phase markers', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 完成收尾的证据来自本轮真实工具执行 + 正常结束（hasToolWork 与提问轮约定
    // 一致），而不是模型是否恰好发出了 `## 计划 n 已完成` 标记——漏发时卡片
    // 不能永远停在第一步。
    const planFinished = src.indexOf('const planFinished = planCard && hasToolSuccess');
    const complete = src.indexOf("planProgress?.dispatch({ type: 'completed' });", planFinished);
    expect(planFinished).toBeGreaterThan(-1);
    expect(complete).toBeGreaterThan(planFinished);
    // 提问/确认轮（末句以问号结尾）不能误判为完成。
    expect(src).toContain('const turnAsksForInput = finalAnswer.length > 0 && /[?？]\\s*$/.test(finalAnswer);');
    expect(src).toContain('&& !turnAsksForInput && gen === this.generation && !this.pausePlanCard;');
  });

  it('keeps the chat plan card as the only live plan projection', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    expect(src).toContain('let planProgress: PlanProgressModel | null = null;');
    expect(src).toContain('createPlanCard(plan, refining, planProgress, () => this.activeTaskScript)');
    expect(src).toContain('updatePlanCard(planCard, plan, refining, planProgress, () => this.activeTaskScript)');
    expect(src).not.toContain('planOverview().bindProgress(planProgress);');
    expect(src).toContain("planProgress?.dispatch({ type: 'completed' });");
    expect(src).not.toContain('overview.update(plan, done ? \'complete\' : status');
  });

  it('uses conversation stage announcements as the only protocol-driven top-level cursor events', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    expect(src).toContain('phaseStarted: new Set<number>()');
    expect(src).toContain('phaseCompleted: new Set<number>()');
    expect(src).toContain('protocolStarted: false');
    expect(src).toContain('planTrack.phaseStarted.add(marker.number)');
    expect(src).toContain('planTrack.phaseCompleted.add(marker.number)');
    expect(src).toContain('就差「计划');
    expect(src).toContain('!planTrack.phaseCompleted.has(finishedPlan)');
    expect(src).toContain('const legacyPlanFinished = planCard && !planTrack.protocolStarted');
    expect(src).toContain('completionSnapshot.currentPlan >= completionSnapshot.plan.steps.length;');
    expect(src).toContain('shouldAdvancePlanAtTurnEnd(planFinished === true, completionSnapshot, planTrack.completedPlan)');
    expect(src).toContain("'phaseJumped' : 'phaseStarted', planNumber: nextPlan });");
    expect(src).toContain('const protocolPlanFinished = planCard && completionSnapshot && planTrack.phaseCompleted.has(completionSnapshot.plan.steps.length);');
  });

  it('jumps the card straight to a later plan the model reports starting', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 执行期卡片靠 `## 计划 n：` 标记推进。旧逻辑在“当前计划的 Todo 未全部
    // 标记完成”时直接卡在第一步；现在模型明确进入更后面的计划时，把它当作
    // 当前计划隐式完成并直接跳到标记指出的计划（而不是每标记只前进一步）。
    // 协议门禁仍然生效：当前计划未播报完成时只暂缓（deferredReason='protocol'），
    // 验证证据统一由回合末确定性交付验证把关，不再阻塞游标。
    const guard = src.indexOf("if (marker.kind === 'phase') {", src.indexOf('const trackPlanPhase'));
    expect(guard).toBeGreaterThan(-1);
    const forceAdvance = src.indexOf('The model explicitly started a later plan', guard);
    const protocolGate = src.indexOf("planTrack.deferredReason = 'protocol';", forceAdvance);
    // 事件模型先经过协议门禁，再用 phaseJumped 事件一次性落到目标计划。
    const jump = src.indexOf("planProgress?.dispatch({ type: 'phaseJumped', planNumber: Math.max(before + 1", protocolGate);
    expect(forceAdvance).toBeGreaterThan(guard);
    expect(protocolGate).toBeGreaterThan(forceAdvance);
    expect(jump).toBeGreaterThan(protocolGate);
  });

  it('finishes the last plan from its own completion marker only when its Todos are done', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // `## 计划 n 已完成`（最后一个计划）在 Todo 全部真实完成时推进到完成态
    // （total + 1）；Todo 未完成时只更新文案，绝不 force 清空——收尾证据由
    // 回合末判定把关，避免“只做了一半就播报完成”被当成整计划完成。
    const finishPlan = src.indexOf('const finishPlan = (planNumber: number): void => {');
    expect(finishPlan).toBeGreaterThan(-1);
    const lastPlan = src.indexOf('const isLastPlan = planNumber >= finishSnapshot.plan.steps.length;', finishPlan);
    const todosGate = src.indexOf("if (!(planProgress?.canCompleteCurrentTodos() ?? false)) {", finishPlan);
    const lastActivity = src.indexOf('整个计划收尾中…', finishPlan);
    expect(lastPlan).toBeGreaterThan(finishPlan);
    expect(todosGate).toBeGreaterThan(lastPlan);
    expect(lastActivity).toBeGreaterThan(todosGate);
    // 不再对最后计划 force 清空未完成 Todo。
    expect(src.slice(finishPlan, lastActivity)).not.toContain('force: isLastPlan');
  });

  it('requires real completion evidence before marking the plan done', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 收尾判定不再只信模型播报：最后阶段 Todo 真实完成、或构建计划回合末
    // 交付验证通过，才 dispatch completed。
    const branch = src.indexOf('} else if (planCompletionCandidate');
    expect(branch).toBeGreaterThan(-1);
    const seg = src.slice(branch, branch + 1600);
    expect(seg).toContain('const lastTodosDone =');
    expect(seg).toContain('lastTodosDone || (needsDeliveryGate && (qualityPassed === true || this.deliveryGatePassed === true))');
  });

  it('keeps the plan context when the delivery gate fails', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 交付门禁未通过时不 dispatch completed：activeComplexPlan 保留，下一轮
    // “修复/继续”走原计划续跑而不是丢失计划卡后重新分析。
    const branch = src.indexOf('} else if (planCompletionCandidate');
    expect(branch).toBeGreaterThan(-1);
    const seg = src.slice(branch, branch + 1600);
    const blocked = seg.indexOf('const deliveryBlocked = needsDeliveryGate && !qualityPassed && !this.deliveryGatePassed;');
    expect(blocked).toBeGreaterThan(-1);
    const completed = seg.indexOf("planProgress?.dispatch({ type: 'completed' });");
    expect(completed).toBeGreaterThan(blocked);
    expect(seg.slice(blocked, completed)).toContain('不把计划标记为完成');
  });

  it('hands the delivery verdict presentation to the model — no prefab labels', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 2026-11-14 呈现铁律：需要显示什么、用什么显示都是模型的事。门禁结果
    // 不渲染预制判定标签；证据经收尾轮（runDeliveryClosingRound）喂回模型，
    // 模型的收尾输出就是回合呈现。注入文案只允许作为收尾轮失败时的兜底。
    expect(src).not.toContain('✅ 交付验证通过');
    expect(src).not.toContain('⛔ 项目暂不交付');
    const closing = src.indexOf('const runDeliveryClosingRound = async (');
    expect(closing).toBeGreaterThan(-1);
    const fallback = src.indexOf('回合末机械检查重跑');
    expect(fallback).toBeGreaterThan(closing);
    // 兜底注入必须挂在 closingDone 闸之下（收尾轮成功就不再注入）。
    const gate = src.lastIndexOf('!closingDone', fallback);
    expect(gate).toBeGreaterThan(-1);
  });

  it('does not double-advance the plan cursor at turn completion', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // finishPlan 收到 `## 计划 n 已完成` 时已经把游标推进到 n+1，并记录到
    // completedPlan；回合收尾的兜底（shouldAdvancePlanAtTurnEnd）据此不再推进
    // 一次，否则“一轮一阶段”会把下一阶段整段跳过。
    const finishPlan = src.indexOf('const finishPlan = (planNumber: number): void => {');
    expect(finishPlan).toBeGreaterThan(-1);
    const advance = src.indexOf("planProgress?.dispatch({ type: 'phaseStarted', planNumber: planNumber + 1 });", finishPlan);
    const record = src.indexOf('planTrack.completedPlan = planNumber;', advance);
    expect(record).toBeGreaterThan(advance);
    const canAdvance = src.indexOf('shouldAdvancePlanAtTurnEnd(planFinished === true, completionSnapshot, planTrack.completedPlan)');
    expect(canAdvance).toBeGreaterThan(-1);
  });

  it('delivers a build plan from delivery-gate evidence when the cursor is stuck mid-list', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 模型做文档类项目时常漏发 `## 计划 n` 起始/完成标记，游标卡在列表中间；
    // 此时构建计划的交付验证通过（真实 typecheck/测试/构建全绿）就是项目已交付
    // 的证据，必须把计划置为完成——否则顶部进度条永远停在「第 N/6 步」。
    const candidate = src.indexOf('const deliveryCompletedPlan = planCard');
    expect(candidate).toBeGreaterThan(-1);
    // 守卫：只对构建计划、且交付验证真实通过、游标确实未到末步时触发。
    expect(src.slice(candidate, candidate + 550)).toContain('needsDeliveryGate && qualityPassed === true');
    expect(src.slice(candidate, candidate + 550)).toContain('hasToolSuccess');
    expect(src.slice(candidate, candidate + 550)).toContain('completionSnapshot.currentPlan < completionSnapshot.plan.steps.length');
    // 本轮已播报下一计划时不抢跑（标记机制正要推进游标）。
    expect(src.slice(candidate, candidate + 550)).toContain('!planTrack.phaseStarted.has(completionSnapshot.currentPlan + 1)');
    // 兜底并入回合末完成判定，且复用「交付门禁通过」分支 dispatch completed。
    const gate = src.indexOf('|| (deliveryCompletedPlan && planCard)', candidate);
    expect(gate).toBeGreaterThan(candidate);
    expect(src.slice(gate, gate + 1200)).toContain("planProgress?.dispatch({ type: 'completed' });");
  });

  it('finalizes a build plan on a pure closing summary round using session delivery evidence', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 构建计划的收尾回合常不带工具调用（纯总结轮），deliveryResult 不会重算；
    // 只要本会话曾真实通过过交付验证，就应把计划置为完成，否则顶部进度条永远
    // 停在「执行中 第 N 步」。
    const cand = src.indexOf('const deliverySummarizedPlan = planCard');
    expect(cand).toBeGreaterThan(-1);
    const seg = src.slice(cand, cand + 700);
    expect(seg).toContain('needsDeliveryGate && this.deliveryGatePassed === true');
    expect(seg).toContain('!hasToolWork');
    expect(seg).toContain('completionSnapshot.status !== \'complete\'');
    // 与「纯工具轮」的 deliveryCompletedPlan 兜底互补，并入同一回合末完成判定。
    const branch = src.indexOf('|| (deliverySummarizedPlan && planCard)', cand);
    expect(branch).toBeGreaterThan(cand);
    const blocked = src.indexOf('const deliveryBlocked = needsDeliveryGate && !qualityPassed');
    const dispatch = src.indexOf("planProgress?.dispatch({ type: 'completed' });", blocked);
    expect(blocked).toBeGreaterThan(-1);
    expect(dispatch).toBeGreaterThan(blocked);
    expect(src.slice(blocked, dispatch)).toContain('this.deliveryGatePassed === true');
  });

  it('never force-advances a stage whose work is incomplete', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 回合收尾兜底（canAdvancePlan）只在实际证据齐备时推进：当前阶段 Todo 全部
    // 完成、或模型已播报下一阶段、且构建计划已有验证证据。未完成的工作绝不能被
    // force 清空后当成“阶段已完成”跳过。
    const fallback = src.indexOf('if (canAdvancePlan && planProgress && planCard) {');
    expect(fallback).toBeGreaterThan(-1);
    const evidence = src.indexOf('const todosDone = planProgress.canCompleteCurrentTodos();', fallback);
    expect(evidence).toBeGreaterThan(-1);
    const announced = src.indexOf('const nextAnnounced = planTrack.phaseStarted.has(nextPlan);', evidence);
    expect(announced).toBeGreaterThan(-1);
    expect(src.indexOf("'phaseJumped' : 'phaseStarted'", announced)).toBeGreaterThan(announced);
    // 证据不足时只更新活动文案，不再无条件 force 清空未完成 Todo。
    const blockEnd = src.indexOf('} else if (planCompletionCandidate', fallback);
    expect(blockEnd).toBeGreaterThan(fallback);
    expect(src.slice(fallback, blockEnd)).not.toContain('force: true');
  });

  it('injects the agent-driven delivery pipeline prompt for project builds', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 检视/typecheck/单测/e2e 四类完成判据下发给模型（2026-11-18 设计先行退役：
    // 只定完成标准，不再带顺序与设计稿确认闸）。
    const inject = src.indexOf('formatDeliveryPipeline(workspaceProfile)');
    expect(inject).toBeGreaterThan(-1);
    const gate = src.indexOf('deliveryPipeline: needsDeliveryGate');
    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(inject);
    // 旧的“交付前测试与审计”节点必须删干净。
    expect(src.indexOf('交付前测试与审计')).toBe(-1);
    // 设计先行机器（标记解析/预览卡/等待确认）必须退役干净。
    expect(src.indexOf('parseDesignReadyMarker')).toBe(-1);
    expect(src.indexOf('createDesignPreviewCard')).toBe(-1);
    expect(src.indexOf('designPreviewShown')).toBe(-1);
  });

  it('re-arms the queue dispatch on every path where the auto-continue chain dies silently', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 真机判例（2026-10-12，装完 dashi-ppt-skill 队列忘）：dispatch 在
    // autoPending 上给队列放行让路（hold），fire 是那条路上唯一的后续触发
    // 点。fire 的「不续跑」出口若静默 return，pending 已随回调清空，却再没
    // 有任何东西会装上派发定时器——排队的活永久搁浅。每个出口都必须补一次
    // scheduleDispatch（此时 autoPending 已为 false，队列立刻获得派发）。
    const fire = src.indexOf('private fireAutoContinue(): void {');
    expect(fire).toBeGreaterThan(-1);
    const fireBody = src.slice(fire, src.indexOf('void this.send(\'继续\'', fire));
    expect(fireBody).toContain('this.roundClose.scheduleDispatch()');
    const cfgGate = fireBody.indexOf('if (!cfg || cfg.autoContinue !== true) {');
    expect(cfgGate).toBeGreaterThan(-1);
    expect(fireBody.slice(cfgGate, cfgGate + 120)).toContain('this.roundClose.scheduleDispatch()');
    // 2026-12-01：计划闸多了 planless 出口（技能回合的容量续跑没有计划卡），
    // 不续跑的判定依赖链自己登记的 planless 标记。
    const planGate = fireBody.indexOf('if ((!planless && !this.activeComplexPlan) || this.pausePlanCard) {');
    expect(planGate).toBeGreaterThan(-1);
    expect(fireBody.slice(planGate, planGate + 160)).toContain('this.roundClose.scheduleDispatch()');
    // 收尾信号的另一半：activeComplexPlan 已被清走本身就是 terminal——fire
    // 的第一件事就是检查它（!activeComplexPlan 拒发），这种链挂上必然开不了
    // 火。planTerminal 若不接住（旧代码要求快照 complete 标志同时为真），
    // 假链照样挂起，队列白 hold 1.2s 后搁浅。null 即 terminal，Gate1 直接
    // 不放行，队列收尾 +40ms 照常派发。
    const terminal = src.indexOf('planTerminal: planMarkedCompleted');
    expect(terminal).toBeGreaterThan(-1);
    expect(src.slice(terminal, terminal + 400)).toContain('|| this.activeComplexPlan === null');
  });

  it('commits the turn-settled ledger before releasing streaming, so a queue reenter cannot kill it', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 真机判例（2026-10-12，session_1791809107149_1）：落定提交原本住在 finally，
    // 而成功路径的 setStreaming(false) 在 try 尾就拉响收尾派发定时器（40ms）。
    // persistSession 写大会话一旦超过 40ms，队列 reenter 先 bump generation，
    // finally 的 gen 守卫就把同会话的落定一起杀掉——主任务的 SETTLED 与耗时账
    // 消失。世代守卫只该防跨会话污染（写进切过去的会话），同会话被接替时
    // sessionId 未变，落定照记无害且必要。所以成功路径必须赶在 setStreaming(false)
    // 之前同步提交（此刻无 await，世代必然还是本回合的），finally 只补失败/
    // 中断路径的账并防双写。
    const success = src.indexOf('turnSettledCommitted = true;');
    expect(success).toBeGreaterThan(-1);
    const persistIdx = src.indexOf('await this.persistSession(', success);
    expect(persistIdx).toBeGreaterThan(success);
    const release = src.indexOf('this.setStreaming(false);', success);
    expect(release).toBeGreaterThan(persistIdx);
    // 终态快照与落定事件都先落盘，再释放流式态（2026-12-27 复测：UI 已完成时磁盘必须已齐全）。
    expect(src.slice(success, release)).toContain('await this.flushPendingTurnSettled();');
    const finallyGate = src.indexOf('if (!turnSettledCommitted && gen === this.generation) {');
    expect(finallyGate).toBeGreaterThan(-1);
    expect(src.slice(finallyGate, finallyGate + 200)).toContain('this.commitTurnSettled(turnStartMs, turnTiming, turnLogCursor)');
    const method = src.indexOf('private commitTurnSettled(');
    expect(method).toBeGreaterThan(-1);
    const methodBody = src.slice(method, method + 2500);
    expect(methodBody).toContain("kind: 'turn_settled'");
    expect(methodBody).toContain("kind: 'turn_messages'");
    expect(methodBody).toContain('this.persistStats()');
    // P1-b：检查点增量与落定共用游标；两个 kind 同 ts 写入，落定不重写已覆盖段。
    expect(src).toContain("kind: 'transcript_delta'");
    expect(src).toContain('buildTranscriptDelta(checkpointDelta, checkpointDeltaStart)');
    expect(methodBody).toContain('Math.min(logCursor.count, this.messages.length)');
  });

  it('never records a clean end for an interrupted round, so Stop kills the auto-continue chain', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 用户在多步计划执行中途点停止：引擎仍会补发一个 Completed(interrupted=true)，
    // 该回合绝不能带着 cleanEnd=true 进入 send() 的 finally——否则自动续跑会在
    // 1.2s 后重新排下一轮，表现为“点了暂停，计划却继续跑”。cleanEnd 必须把
    // interrupted 一票否决（调度器侧的契约见 autoContinue.test.ts）。
    const record = src.indexOf('this.pendingAutoContinue = {');
    expect(record).toBeGreaterThan(-1);
    const seg = src.slice(record, record + 600);
    expect(seg).toContain('planActive: planCard !== undefined,');
    expect(seg).toContain('!event.payload.interrupted && gen === this.generation');
  });

  it('serializes concurrent interjects instead of silently dropping them', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    const orch = readSource(new URL('../../coding-agent/interjectOrchestrator.ts', import.meta.url));
    // 流式插话第二条在第一条判定期间到达时，旧代码 `if (this.insertInFlight)
    // return` 直接丢弃——而 main.ts 在调用 interject() 的同一瞬间就清空了输入框，
    // 用户的话就此蒸发。现在后到的插话挂到序列化链上排队等
    // 前一个判定完成，永不丢弃；单个判定失败也不许毒化链条（run.catch）。
    // S2 第六刀：链与裁决序住 InterjectOrchestrator，宿主只锁旧路不复辟。
    expect(src.indexOf('if (this.insertInFlight) return')).toBe(-1);
    expect(orch.indexOf('this.chain.then(')).toBeGreaterThan(-1);
    // 判定失败除了不毒化链条，还必须把 pending 的临时回执收场——留着它就是
    // 一条永远在闪的"插话处理中…"。
    expect(orch.indexOf('this.chain = run.catch(() => {')).toBeGreaterThan(-1);
    expect(orch.indexOf("'未能处理这句插话；请重新发送。'")).toBeGreaterThan(-1);
    // 链上的每一环重新检查 isStreaming()：前一条 RELATED 插话可能已中止回合，
    // 轮到本条时它应该走正常 send 而不是对已结束的回合做判定。
    const link = orch.indexOf('private async classifyAndApply(');
    expect(link).toBeGreaterThan(-1);
    const linkBody = orch.slice(link, orch.indexOf('private matchSteerRecipient(', link));
    expect(linkBody.indexOf('if (!this.deps.isStreaming())')).toBeGreaterThan(-1);
    expect(linkBody.indexOf('this.deps.send(text, images, displayText)')).toBeGreaterThan(-1);
  });

  it('re-arms the deferred dispatch when a classification lands after the turn already ended', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    const plane = readSource(new URL('../../coding-agent/roundClosePlane.ts', import.meta.url));
    const orch = readSource(new URL('../../coding-agent/interjectOrchestrator.ts', import.meta.url));
    // 判定 LLM 可能跑好几秒：回合在这期间自然结束的话，send() 的 finally 已经
    // 跑过 deferred dispatch——RELATED 插话 / 排队任务会冻结到用户下一条消息
    // 结束后才突然执行。判定落定时若已不在流式中，必须补一次 scheduleDispatch；
    // dispatch 的 isStreaming 守卫保证重复调度不会开出第二个并发回合。
    expect(src.indexOf('if (!this.isStreaming()) this.roundClose.scheduleDispatch()')).toBeGreaterThan(-1);
    // 刀 B：真暂停押账链退役，编排器不再持有 scheduleDispatch 出口——迟到
    // 判定的兜底收编进 not_streaming 臂：判定落定时回合已结束就走普通
    // send()，send 的 finally（上面的 chat 侧锚）自会补派。编排器里不许再
    // 有第二套补派（反向锁）。
    expect(orch.indexOf('scheduleDispatch')).toBe(-1);
    expect(orch.indexOf("reason: 'not_streaming'")).toBeGreaterThan(-1);
    expect(orch.indexOf('this.deps.send(text, images, displayText);')).toBeGreaterThan(-1);
    const dispatch = plane.indexOf('  dispatch(): void {');
    expect(dispatch).toBeGreaterThan(-1);
    const dispatchBody = plane.slice(dispatch, dispatch + 400);
    expect(dispatchBody.indexOf('if (this.deps.isStreaming()) return;')).toBeGreaterThan(-1);
    // 注入钉（防宿主侧硬编码假读数把闸焊死）：派发序吃的三个宿主读数必须
    // 来自真账——流态、活动水位、「继续」链。常量 stub 会让守卫永真。
    const depsIdx = src.indexOf('private roundClose = new RoundClosePlane({');
    expect(depsIdx).toBeGreaterThan(-1);
    const depsBody = src.slice(depsIdx, depsIdx + 1_600);
    expect(depsBody.indexOf('isStreaming: () => this.isStreaming()')).toBeGreaterThan(-1);
    expect(depsBody.indexOf('activityCount: () => this.agentActivities.length')).toBeGreaterThan(-1);
    expect(depsBody.indexOf('autoContinuePending: () => this.autoContinue.pending')).toBeGreaterThan(-1);
    expect(depsBody.indexOf('reenter: (t) => void this.send(t.text, t.images, t.displayText, false, [], undefined, [], { skipUserBubble: t.echoUser === false })')).toBeGreaterThan(-1);
    expect(depsBody.indexOf('timer: (fn, ms) => window.setTimeout(fn, ms)')).toBeGreaterThan(-1);
  });

  it('bridges the classification gap with an echo-ref ack, never a status line (呈现层契约 2026-10-28)', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    const orch = readSource(new URL('../../coding-agent/interjectOrchestrator.ts', import.meta.url));
    // 插话确认的唯一形态是回显气泡（呈现层契约）：「插话处理中…」状态行整
    // 族退役（反向锁），createAck 只开引用匣（echo/receiptBubble 两槽）——
    // 各臂往匣里登记气泡，收执锚在回显后面。
    expect(src.indexOf("'插话处理中…'")).toBe(-1);
    expect(src.indexOf('type InterjectEchoRef')).toBeGreaterThan(-1);
    expect(src.indexOf('createAck: (): InterjectEchoRef => ({ echo: null, receiptBubble: null })')).toBeGreaterThan(-1);
    const settle = src.indexOf('private settleAck(');
    expect(settle).toBeGreaterThan(-1);
    // 每条插话路径都要收场 ack：上屏（收执气泡）或沉默（引用匣清空），
    // 不许留下一条永远 pending 的孤儿。刀 B 三臂化后臂=三个方法（inlineArm/
    // coveredConflict/stopishArm），sideline/new_task/not_streaming 是
    // classifyAndApply 里的内联段（散行在该测试族其余锚里）——逐臂扫方法
    // 体，臂尾丢收场的 mutant 抓得住（inline 直投路径经 steerRunningTurn
    // 参数收场，不在此扫）。
    for (const marker of ['private async inlineArm(', 'private async coveredConflict(', 'private async stopishArm(']) {
      const at = orch.indexOf(marker);
      expect(at).toBeGreaterThan(-1);
      const body = orch.slice(at, orch.indexOf('\n  private ', at + marker.length));
      // discardAckRow（2026-09-27）：统一退场出口——占位随引用匣摘除。
      expect(body.indexOf('this.deps.settleAck(ack') !== -1 || body.indexOf('this.deps.discardAckRow(ack)') !== -1).toBe(true);
    }
    // 折入 / steer / 队列路径通过方法参数收场 ack（引用匣版签名）。
    expect(src.indexOf('private foldInScopeAddition(text: string, images: MessageImage[], displayText: string, mechanical: boolean, ack: InterjectEchoRef | null, cancels: boolean, receipt?: string)')).toBeGreaterThan(-1);
    expect(src.indexOf('private steerRunningTurn(text: string, images: MessageImage[], ack: InterjectEchoRef | null, target: SteerTarget, cancel: boolean, receipt?: string)')).toBeGreaterThan(-1);
  });

  it('steers direction changes through the inline arm with honest mechanical receipts (REA 判例收编)', () => {
    // 真机判例（2026-10-13 REA）：「换方法」类话过去被判取消回「好——这项不
    // 做了」。刀 B 三臂化后方向改变话 = inline 原话直投：主线模型下一轮自己
    // 消化，宿主零改判零解释腔。旧真暂停链（truePause/holdInsert 押账重入）
    // 整件退役（反向锁）——并线路在飞时由 inlineArm 的掐流重入兜底。
    const orch = readSource(new URL('../../coding-agent/interjectOrchestrator.ts', import.meta.url));
    expect(orch.indexOf('private truePause(')).toBe(-1);
    expect(orch.indexOf('holdInsert(')).toBe(-1);
    const arm = orch.indexOf('private async inlineArm(');
    expect(arm).toBeGreaterThan(-1);
    const body = orch.slice(arm, orch.indexOf('\n  private ', arm));
    // 直投机械：回显 → 原话入转达通道 → 思考流在吐字就掐流重入（原话已在
    // steerBus，新回合 THINK 边界自然注入）。
    expect(body.indexOf('this.deps.steerRunningTurn(text, images, ack, target, false, receipt);')).toBeGreaterThan(-1);
    expect(body.indexOf('if (this.deps.isThinkingStreamActive()) this.deps.abortReenter();')).toBeGreaterThan(-1);
    // 收执随裁决走（2026-10-28 刀 2 沉默化）：receipt 缺席→settleAck null 沉默
    // 退场，宿主不替模型编话；解释性模板（换成/改用/换方法/暂停存档/止损）
    // 零存活。
    expect(body).toContain('receipt ?? null');
    for (const interpretive of ['换成', '改用', '换方法', '暂停存档', '止损']) {
      expect(body.indexOf(interpretive)).toBe(-1);
    }
    // 真暂停路绝不产生取消收执（REA 案的原始事故形状）。
    expect(body.indexOf('cancelBeforeDispatchReceipt')).toBe(-1);
    // 「怎么说」的总规则在协议层（2026-10-13 用户纠偏，2026-10-28 刀 3 收敛
    // 为薄指针）：插话回话必须点名这个会话里的具体对象——贴进任何对话都成立
    // 的模板句按构照就是错的。
    const proto = readSource(new URL('../../shared/promptLayers.ts', import.meta.url));
    expect(proto.indexOf('in THIS conversation')).toBeGreaterThan(-1);
    expect(proto.indexOf('wrong by construction')).toBeGreaterThan(-1);
  });

  it('stops the stream and re-enters when the insertion overturns the running direction (2026-10-21 刀 B 收编)', () => {
    // 对话主导架构刀 B（用户拍板）：改变「当前正在产出」的插话不再有独立
    // change 臂——九类关系字段整体退役，原话直投 + 思考流在吐字就掐流重入
    // （原话开场、现场可见），已完成的不丢。旧九类分发表零回流（反向锁）。
    const orch = readSource(new URL('../../coding-agent/interjectOrchestrator.ts', import.meta.url));
    expect(orch.indexOf('ABSORBABLE_RELATIONS')).toBe(-1);
    expect(orch.indexOf('switch (decision.relation)')).toBe(-1);
    // 专门宿主信号优先于一切臂：点名停支/续支、整树停是机械动作，比语义
    // 分流精确。三值契约（A 刀）后闸面只读这三个信号——cancelsPart 不再
    // 过河；闸在思考窗吸收判据之前。
    const guardAt = orch.indexOf('const hasDedicatedSignal');
    expect(guardAt).toBeGreaterThan(-1);
    const absorbAt = orch.indexOf('this.planPreflightActive && decision.verdict');
    expect(absorbAt).toBeGreaterThan(guardAt);
    const guardBody = orch.slice(guardAt, absorbAt);
    for (const dedicated of ["typeof decision.signals.stopBranchCallId === 'string'", "typeof decision.signals.resumesBranchCallId === 'string'", "decision.action === 'stop'"]) {
      expect(guardBody.indexOf(dedicated)).toBeGreaterThan(-1);
    }
    expect(guardBody.indexOf('cancelsPart')).toBe(-1);
    // 掐流重入机械：直投后只看思考流态（isThinkingStreamActive——只数主流
    // THINK 流式请求，旁答/judge 不计）；收执随裁决走（刀 2），宿主零固定腔。
    const armAt = orch.indexOf('private async inlineArm(');
    const body = orch.slice(armAt, orch.indexOf('\n  private ', armAt));
    expect(body.indexOf('if (this.deps.isThinkingStreamActive()) this.deps.abortReenter();')).toBeGreaterThan(-1);
    expect(body).toContain('receipt ?? null');
    expect(body.indexOf('方向变了')).toBe(-1);
  });

  it('verifies the judge-named covered branch and answers the covered verdict (2026-10-21 刀 F)', () => {
    // 真机判例二连反转刀 E：范围确认话两次都回转达口径。刀 E 的「裁决器抄
    // 对象名+宿主字面匹配」被否决（漏报新字段/「优酷」对不上任务书里的语义
    // 表述）。刀 F 与 stop_branch 同构：裁决器拿花名册（含新增的
    // <finished_branches>）点已覆盖那支的 call_id，宿主只核实 id 真实性
    // ——机械事实零语义，模型判断宿主执行的原样复用。刀 B 后核实住
    // inlineArm 第 2 步，落地在 coveredConflict。
    const orch = readSource(new URL('../../coding-agent/interjectOrchestrator.ts', import.meta.url));
    const armAt = orch.indexOf('private async inlineArm(');
    const coveredAt = orch.indexOf('private async coveredConflict(');
    const armBody = orch.slice(armAt, coveredAt);
    // 闸面：点名（branchCallId——A 刀宿主可读信号）非空且不是整树停才查。
    expect(armBody.indexOf("typeof decision.signals.branchCallId === 'string'")).toBeGreaterThan(-1);
    expect(armBody.indexOf('coveredCallId && decision.action !==')).toBeGreaterThan(-1);
    // 宿主唯一动作是核实（callId 在覆盖面里才回），零文本匹配——刀 E 的
    // findCoveringBranch(coveredCallId) 不许出现在这条臂。
    expect(armBody.indexOf('this.deps.coveringCandidates().find((item) => item.callId === coveredCallId)')).toBeGreaterThan(-1);
    expect(armBody.indexOf('findCoveringBranch(coveredCallId)')).toBe(-1);
    // 核实不过（模型点错/那支刚结算）= 要求照常兑现，落下去走正常路由。
    expect(armBody.indexOf('核实不过')).toBeGreaterThan(-1);
    // 核实通过即终稿（刀 A2）：去重/暂停全部沉默——settleAck(ack, null)，
    // 状态由活动面板呈现（coveredName 仍喂复核提示词的 conflictNote）。
    // 2026-11-04 决策边界改革刀二：复核没结论臂改原话直投（steerRunningTurn
    // 内部结算 ack），coveredConflict 内 settleAck(ack, null) 只剩尾臂一处。
    const coveredBody = orch.slice(coveredAt, orch.indexOf('\n  private ', coveredAt));
    expect(coveredBody.split('this.deps.settleAck(ack, null)').length - 1).toBe(1);
    expect(coveredBody.indexOf('不重复派')).toBe(-1);
    // 判定遥测落盘（真机取证断链修复）：kind/点名/收执进 observations。
    expect(orch.indexOf("type: 'interject_decision'")).toBeGreaterThan(-1);
    // 花名册喂已收工支（裁决器看得见才点得出）。
    const chat = readSource(new URL('../chat.ts', import.meta.url));
    expect(chat.indexOf("parts.push('<finished_branches>')")).toBeGreaterThan(-1);
  });

  it('honors the confidence gate in the interject path: destructive doubt asks, never aborts', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    const orch = readSource(new URL('../../coding-agent/interjectOrchestrator.ts', import.meta.url));
    // 置信门把没把握的破坏性判定降级成 clarify + shouldAbort=false，但分发
    // 此前只看 kind——低置信 goal-change 照样拆任务，"问而不赌"形同虚设。
    // 现在分发在 kind switch 之前先兑现门：gatedFrom 是停/重开就问一句，
    // 手头的活照跑；用户的回答作为新插话重新分类。不破坏的误判自己能愈
    // （排队晚点跑、旁答只答一次），照旧分发，不拿问题烦人。
    // S2 第六刀：门在编排器（分发序的一半）；「问」的 LLM 产出是宿主缝。
    const gate = orch.indexOf('needsClarification(decision)');
    expect(gate).toBeGreaterThan(-1);
    expect(orch.indexOf('isDestructiveAction(gatedFrom as InputAction)', gate)).toBeGreaterThan(-1);
    const gateCheck = orch.slice(gate, orch.indexOf('switch (decision.relation)'));
    expect(gateCheck.indexOf("this.deps.askMidrunClarification(decision, text, images, ack)")).toBeGreaterThan(-1);
    // 问询必须落到用户面前：LLM 失败/不可用时退模板问，绝不静默。
    const ask = src.indexOf('private async askMidrunClarification(');
    expect(ask).toBeGreaterThan(-1);
    const askBody = src.slice(ask, src.indexOf('private steerRunningTurn', ask));
    expect(askBody.indexOf('const fallback =')).toBeGreaterThan(-1);
    // 问句落屏走 shown（question || fallback）——账本接线改写后兜底语义不变。
    expect(askBody.indexOf('const shown = question || fallback;')).toBeGreaterThan(-1);
    expect(askBody.indexOf('bubble.textContent = shown;')).toBeGreaterThan(-1);
  });

  it('the queue retires from the transcript: no card, no handoff narration (呈现层契约 2026-10-28)', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 队列卡与收尾旁白整链退役（反向锁）：对话流不出现机制卡，排队事实由
    // 回显气泡 + 收尾模型自然话表达；账与派发仍在 RoundClosePlane（账半边
    // 锁在 pendingQueueRestore.test.ts 的 hasPendingCloseWork）。
    expect(src.indexOf('renderQueueCard')).toBe(-1);
    expect(src.indexOf('queueCardEl')).toBe(-1);
    expect(src.indexOf('restoreQueueAffordance')).toBe(-1);
    expect(src.indexOf('待办队列（')).toBe(-1);
    expect(src.indexOf('队列：处理下一件，后面还排着')).toBe(-1);
    expect(src.indexOf('队列：现在处理排下的那件。')).toBe(-1);
    // 折入回执不再点名任务类型（"调研"）——追加的活可能是任何一种。
    // 2026-10-28 刀 2 沉默化：折入收执固定句（「收齐后先补这项」）已删——
    // 收执 = 模型现场 receipt 唯一来源，固定句零存活（反向锁）。
    const msg = readSource(new URL('../../shared/insertionMessaging.ts', import.meta.url));
    expect(src.indexOf('正在跑的调研收齐后')).toBe(-1);
    expect(msg.indexOf('收齐后先补这项')).toBe(-1);
    expect(src.indexOf('正在跑的活收齐后先补这项')).toBe(-1);
  });

  it('wires the asked ledger at every question/recovery seam (blueprint knife 2/3)', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    const ledger = readSource(new URL('../../shared/sessionLedger.ts', import.meta.url));
    // 第 4 期账本刀 2/3：四个提问/回收缝都必须落账——旁答两支（答上回填、
    // 没答上只记问题）、澄清问入账 + 句柄、logDecision 回答回收、切会话清
    // 账本和句柄。守卫对源码扫描：记账调用就是接缝本身。
    // 旁答（answerMidrunQuestion）两支：答上即回填 settled=true。
    const sideAnswer = src.indexOf('private async answerMidrunQuestion(');
    expect(sideAnswer).toBeGreaterThan(-1);
    const sideBody = src.slice(sideAnswer, src.indexOf('private async askMidrunClarification(', sideAnswer));
    expect(sideBody.indexOf("recordAsked(this.sessionLedger, { ts: Date.now(), question: text, source: 'sideAnswer' })")).toBeGreaterThan(-1);
    expect(sideBody.indexOf('recordAnswer(asked, asked.asked.at(-1)!.fingerprint, answer, Date.now())')).toBeGreaterThan(-1);
    // 澄清问入账 + 句柄只等一次（同族回收后句柄用完即弃）。
    const ask = src.indexOf('private async askMidrunClarification(');
    const askBody = src.slice(ask, src.indexOf('private steerRunningTurn', ask));
    expect(askBody.indexOf("recordAsked(this.sessionLedger, { ts: Date.now(), question: shown, source: 'clarification' })")).toBeGreaterThan(-1);
    expect(askBody.indexOf('this.pendingClarification = { fingerprint: asked.asked.at(-1)!.fingerprint, gatedFrom, ts: Date.now() }')).toBeGreaterThan(-1);
    const recovery = src.indexOf('澄清回答回收（窄启发式）');
    expect(recovery).toBeGreaterThan(-1);
    const recoveryBody = src.slice(recovery, recovery + 1_200);
    // 正向：同族方向才回填；反向：句柄无条件消费（不存在跨回合滞留）。
    // 三值契约（A 刀）：置信门只对 action:stop 降级，gatedFrom 只会是
    // 'stop'——同族判定收成一行（整停的回应才回填），九类关系集合退役。
    expect(recoveryBody.indexOf('recordAnswer(this.sessionLedger, pending.fingerprint, text, Date.now())')).toBeGreaterThan(-1);
    expect(recoveryBody.indexOf('this.pendingClarification = null;')).toBeGreaterThan(-1);
    expect(recoveryBody.indexOf("pending.gatedFrom === 'stop' && decision.action === 'stop'")).toBeGreaterThan(-1);
    expect(recoveryBody.indexOf('relation ===')).toBe(-1);
    // 切会话：账本与句柄一起作废。
    const reset = src.indexOf('this.sessionLedger = createSessionLedger();');
    expect(reset).toBeGreaterThan(-1);
    expect(src.indexOf('this.pendingClarification = null;', reset)).toBeGreaterThan(-1);
    // 新对话入口（clear）同样作废——漏了它，旧对话的账会随新会话快照落盘，
    // 恢复后模型对着新对话答「按你刚才说的」（跨会话持久污染）。
    const clearEntry = src.indexOf('this.statusLines = [];');
    expect(clearEntry).toBeGreaterThan(-1);
    const clearBody = src.slice(clearEntry, src.indexOf('this.sessionId = `session_', clearEntry));
    expect(clearBody.indexOf('this.sessionLedger = createSessionLedger();')).toBeGreaterThan(-1);
    expect(clearBody.indexOf('this.pendingClarification = null;')).toBeGreaterThan(-1);
    // 委派 done 账与 plans 状态链（先 mark 后 record——反了会误标新条目）。
    expect(src.indexOf('this.sessionLedger = recordDone(this.sessionLedger,')).toBeGreaterThan(-1);
    const replaced = src.indexOf('this.sessionLedger = markPlanReplaced(this.sessionLedger, this.activePlanSeq);');
    expect(replaced).toBeGreaterThan(-1);
    expect(src.indexOf('this.sessionLedger = recordPlan(this.sessionLedger,', replaced)).toBeGreaterThan(-1);
    // 素材导出函数必须真实存在（接线不能指向不存在的缝）。
    expect(ledger.indexOf('export function formatSessionLedgerFacts(')).toBeGreaterThan(-1);
  });

  it('persists the session ledger with the snapshot and restores it with normalization (knife 6)', () => {
    const chat = readSource(new URL('../chat.ts', import.meta.url));
    const store = readSource(new URL('../store.ts', import.meta.url));
    // 跨重启「不重复问/不重复做/不重复规划」的前提是账本活过重启：落盘写
    // 进快照 uiState，恢复读回并 normalize 兜底（损坏档归一为空账，不崩）。
    // SessionUiState 是可选字段不升版本（旧 app 读新档无感，normalize 只认
    // version===3，升号反而让旧 app 掉兜底清空会话）。
    expect(store.indexOf('sessionLedger?: SessionLedger | null;')).toBeGreaterThan(-1);
    // 落盘：空账写 undefined 不留字段（快照不膨胀）。
    const save = chat.indexOf('sessionLedger: this.sessionLedger.asked.length + this.sessionLedger.done.length + this.sessionLedger.plans.length > 0');
    expect(save).toBeGreaterThan(-1);
    expect(chat.indexOf(': undefined,', save)).toBeGreaterThan(save);
    // 恢复：normalizeSessionLedger 兜底读回；澄清句柄不跟着回来（旧进程收
    // 不到那个回答）。
    expect(chat.indexOf('this.sessionLedger = normalizeSessionLedger(snapshot.uiState.sessionLedger);')).toBeGreaterThan(-1);
    expect(chat.indexOf('normalizeSessionLedger,')).toBeGreaterThan(-1);
    expect(store.indexOf("import type { SessionLedger } from '../shared/sessionLedger';")).toBeGreaterThan(-1);
  });

  it('queues mid-flight scope additions and keeps the fold path cancellation-only (刀 B 两臂化)', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 刀 B 两臂化（docs/interjection-inline-sideline.md）：加活不再折入——
    // new_task 一律排队（回合收尾后自动开新轮消化），撞车先过覆盖去重/复核
    // （不重复派、漏报取消精确落地）；折入铺排收编为取消落地臂专用（没停成
    // 守汇报步 / 整理窗折入汇聚轮）。折入不是祈祷模型听话：投递时记录委派
    // 水位，收尾核验没有新委派就转排队兜底，话绝不丢。
    const orch = readSource(new URL('../../coding-agent/interjectOrchestrator.ts', import.meta.url));
    // new_task 臂（内联段）：先撞车去重再排队；收执随裁决（缺席沉默）。
    const taskAt = orch.indexOf("if (decision.verdict === 'new_task') {");
    expect(taskAt).toBeGreaterThan(-1);
    const taskBody = orch.slice(taskAt, orch.indexOf('// inline：宿主唯一保留机械动作之外的', taskAt));
    expect(taskBody.indexOf('this.findCoveringBranch(text)')).toBeGreaterThan(-1);
    expect(taskBody.indexOf('await this.coveredConflict(')).toBeGreaterThan(-1);
    expect(taskBody.indexOf('this.deps.queueInterjectTask(')).toBeGreaterThan(taskBody.indexOf('this.findCoveringBranch(text)'));
    expect(taskBody.indexOf('this.deps.foldInScopeAddition(')).toBe(-1);
    expect(taskBody.indexOf('this.deps.settleAck(ack, receipt ?? null)')).toBeGreaterThan(-1);
    // 取消落地臂：委派在飞真停/暂停那支，没停成折入守汇报步（stopMissed），
    // 整理窗折入汇聚轮，出生前挂起飞闸+转达。
    const steer = orch.indexOf('private async stopishArm(');
    expect(steer).toBeGreaterThan(-1);
    const steerBody = orch.slice(steer, orch.indexOf('\n  private ', steer));
    expect(steerBody.indexOf('this.deps.hasDelegationInFlight()')).toBeGreaterThan(-1);
    expect(steerBody.indexOf('this.deps.foldInScopeAddition(')).toBeGreaterThan(-1);
    expect(steerBody.indexOf('this.deps.atAggregationWindow()')).toBeGreaterThan(-1);
    // 机械追加折入（mechanical=true）整族退役（反向锁）：编排器仅有的两处
    // fold 调用都是取消落地（没停成 / 整理窗）。
    expect(orch.split('this.deps.foldInScopeAddition(').length - 1).toBe(2);
    expect(orch.indexOf(', true, ack,')).toBe(-1);
    expect(src.indexOf('No classifier for this turn')).toBe(-1);
    expect(orch.indexOf('No classifier for this turn')).toBe(-1);
    // 折入三件套：原话上屏（宿主铺排）+ 投递记录水位（账本）+ 收尾核验
    // （账本裁决、残差转排队在宿主）。S2 第四刀后闸/账/核验的语义锁扫
    // foldInLedger 源；宿主锁「经账本」的委托形状。
    const ledger = readSource(new URL('../../coding-agent/foldInLedger.ts', import.meta.url));
    const plane = readSource(new URL('../../coding-agent/roundClosePlane.ts', import.meta.url));
    expect(ledger.indexOf('this.queue.push(')).toBeGreaterThan(-1);
    expect(src.indexOf('this.addBubble(\'user\', displayText, images)', src.indexOf('private foldInScopeAddition('))).toBeGreaterThan(-1);
    expect(src.indexOf('this.folds.beginDelivery(')).toBeGreaterThan(-1);
    expect(ledger.indexOf('fold.activityCountAtDelivery = input.activityCount')).toBeGreaterThan(-1);
    // 2026-09-22 插话重设计（代执行回合）：委派收齐后的第一个 THINK 边界，
    // 宿主把 scope 追加包成普通委派调用交还引擎——引擎跳过本轮模型调用，走
    // 原生 ACT 管线（ToolStarted 出卡片 / SubagentActivity 流明细 / ToolResult
    // 收尾入档）。顺序由结构保证，卡片与正常委派同源，不再手搓任何 UI。
    expect(src.indexOf('takeSyntheticToolCalls: async () =>')).toBeGreaterThan(-1);
    const synth = src.indexOf('takeSyntheticToolCalls: async () =>');
    // v2 起切片放宽到 4000：合成派发头部多了软暂停闸等待缝（写派发出生点
    // 等处置完再发车），原 1500 切不到任务书行。
    const synthBody = src.slice(synth, synth + 4_000);
    expect(synthBody.indexOf('if (this.hasDelegationInFlight()) return [];')).toBeGreaterThan(-1);
    // 领用记账住账本（S2 第四刀）：投递标记/水位/代执行 id 的语义锁扫
    // foldInLedger 源；宿主锁「经 claimForSynthetic」的委托形状与实时注入
    // （水位/末位角色硬编码会让账本记错账而测试全绿）。
    expect(synthBody.indexOf('this.folds.claimForSynthetic(')).toBeGreaterThan(-1);
    expect(synthBody.indexOf('activityCount: this.agentActivities.length')).toBeGreaterThan(-1);
    expect(synthBody.indexOf('lastAgentRole: () => this.agentActivities[this.agentActivities.length - 1]?.agentName')).toBeGreaterThan(-1);
    expect(ledger.indexOf('fold.delivered || !fold.mechanical) continue;')).toBeGreaterThan(-1);
    expect(ledger.indexOf('fold.delivered = true;')).toBeGreaterThan(-1);
    expect(ledger.indexOf('fold.syntheticCallId = callId;')).toBeGreaterThan(-1);
    expect(synthBody.indexOf('追加委派：')).toBe(-1);
    // 任务书必须带主任务上下文（2026-09-22 实测教训：用户原话速记原样当
    // 任务书，子代理把「爱奇艺」跑成了爱奇艺开放平台 API 文档）。
    expect(synthBody.indexOf('JSON.stringify({ prompt: brief })')).toBeGreaterThan(-1);
    expect(synthBody.indexOf('用户的主任务：「${userText}」')).toBeGreaterThan(-1);
    expect(synthBody.indexOf('${fold.text}')).toBeGreaterThan(-1);
    // S2 第一刀后：投递/消费语义住进 SteerBus（宿主无关），闭包只剩委托；
    // 折入铺排住进 prepareFoldDelivery（父边界回调，在飞判断在回调里）。
    // 刀 2.2 早派（2026-10-10）：闭包先等在途早派支落地再铺排，分支拉取
    // 直通 bus（不为别人的追加买单）；「宿主内直接 orchestrator.execute」
    // 的禁令只属于折入铺排钩子——早派是宿主驱动的机械执行
    // （dispatchFoldImmediately：领账、派发、记账，判断全在挂号时已定），
    // 是「判断在模型、动作在宿主」的既定分工，不算手搓 UI 补丁。合成
    // 卡片/事件泵/思考卡接管仍然必须不存在。
    const closure = src.indexOf('takeSteerMessages: async (recipient) =>');
    const closureBody = src.slice(closure, synth);
    expect(closureBody.indexOf('await this.prepareFoldDelivery()')).toBeGreaterThan(-1);
    expect(closureBody.indexOf('this.steerBus.drain(recipient, () => folded)')).toBeGreaterThan(-1);
    expect(closureBody.indexOf('recipient?.branchCallId')).toBeGreaterThan(-1);
    const foldHook = src.indexOf('private async prepareFoldDelivery()');
    const foldBody = src.slice(foldHook, foldHook + 2200);
    // 闸门住账本（在飞读数由宿主注入）——语义锁扫 foldInLedger 源；注入
    // 锚锁宿主喂的是实时读数（硬编码 false 会让闸死掉而测试全绿）。
    expect(ledger.indexOf('if (input.delegationInFlight) return [];')).toBeGreaterThan(-1);
    expect(ledger.indexOf('fold.delivered || fold.mechanical) continue;')).toBeGreaterThan(-1);
    expect(ledger.indexOf('fold.mergeFramed = true;')).toBeGreaterThan(-1);
    expect(foldBody.indexOf('this.folds.beginDelivery(')).toBeGreaterThan(-1);
    expect(foldBody.indexOf('delegationInFlight: this.hasDelegationInFlight()')).toBeGreaterThan(-1);
    expect(foldBody.indexOf('activityCount: this.agentActivities.length')).toBeGreaterThan(-1);
    expect(foldBody.indexOf('lastAgentRole: () => this.agentActivities[this.agentActivities.length - 1]?.agentName')).toBeGreaterThan(-1);
    // 早派 hold 住在铺排最前：产出报告注入先于折入框架（模型在汇合轮看到
    // 的是「追加已完成」，不是「还有一项没跑完」）。
    expect(foldBody.indexOf('await this.awaitEarlyDispatches()')).toBeGreaterThan(-1);
    expect(foldBody.indexOf('subagentOrchestrator.execute(')).toBe(-1);
    // 早派锁（刀 2.2，2026-10-10）：在飞机械追加挂号即派——claimImmediate
    // 领账 → orchestrator.execute 派发（回合中断信号要带上）→
    // markMechanicallyDone 兑现回写与汇合路由同账；任务书带主任务原文。
    const earlyFn = src.indexOf('private dispatchFoldImmediately(');
    expect(earlyFn).toBeGreaterThan(-1);
    const earlyBody = src.slice(earlyFn, earlyFn + 2_600);
    expect(earlyBody.indexOf('this.folds.claimImmediate(')).toBeGreaterThan(-1);
    expect(earlyBody.indexOf('orchestrator.execute(call, this.abortController?.signal)')).toBeGreaterThan(-1);
    expect(earlyBody.indexOf('this.folds.markMechanicallyDone(callId)')).toBeGreaterThan(-1);
    expect(earlyBody.indexOf('用户的主任务：「${this.activeTurnUserText}」')).toBeGreaterThan(-1);
    expect(ledger.indexOf('claimImmediate(input:')).toBeGreaterThan(-1);
    // 早派收执沉默化（2026-10-28 刀 2 → 刀 A2 收口）：早派成功 = 沉默，
    // 模型现场 receipt 优先、缺席一律沉默——cancelFoldUnmatchedReceipt 与
    // stopMissed 参数链已随判例播报族退役，固定句零存活。
    const additionFn = src.indexOf('private foldInScopeAddition(');
    const additionBody = src.slice(additionFn, additionFn + 2_600);
    expect(additionBody.indexOf('stopMissed')).toBe(-1);
    expect(additionBody.indexOf('cancelFoldUnmatchedReceipt()')).toBe(-1);
    expect(additionBody.indexOf('earlyDispatched ? null : (receipt?.trim() || null)')).toBeGreaterThan(-1);
    expect(additionBody.indexOf('foldInEarlyReceipt(')).toBe(-1);
    // 代执行接缝同边界 hold：其余代执行与追加产出的注入同轮发生。
    expect(synthBody.indexOf('await this.awaitEarlyDispatches()')).toBeGreaterThan(-1);
    expect(foldBody.indexOf('appendToolRow(')).toBe(-1);
    expect(foldBody.indexOf('finalizeToolRow(')).toBe(-1);
    expect(foldBody.indexOf('subagentEventFanout.subscribe()')).toBe(-1);
    // 投递/消费语义的单一真相现在在 bus 模块里（点名独占/广播复制父收走）。
    const busSrc = readFileSync('src/coding-agent/steerBus.ts', 'utf8');
    expect(busSrc.indexOf('steerDeliversTo(entry.target, recipient)')).toBeGreaterThan(-1);
    expect(busSrc.indexOf('steerConsumedBy(entry.target, recipient)')).toBeGreaterThan(-1);
    expect(busSrc.indexOf('const isBranch = Boolean(recipient?.branchCallId);')).toBeGreaterThan(-1);
    // 兑现回写：foldin_* 的 ToolResult 成功 ⇒ mechanicallyDone（settle 放行）。
    // 找账住 FoldInLedger（S2 第四刀）——宿主锁委托形状，语义锁扫账本源。
    const toolResultCase = src.indexOf("case 'ToolResult': {");
    expect(toolResultCase).toBeGreaterThan(-1);
    expect(src.slice(toolResultCase, toolResultCase + 900).indexOf('this.folds.markMechanicallyDone(')).toBeGreaterThan(-1);
    expect(ledger.indexOf('f.syntheticCallId === callId')).toBeGreaterThan(-1);
    // 代执行回合的卡片兜底（2026-09-23 用户实测：合成回合没有流式 TokenDelta，
    // 卡片必须由 ToolStarted 补上，否则追加的委派后台在跑、对话流里无卡）。
    const toolStartedCase = src.indexOf("case 'ToolStarted': {");
    expect(toolStartedCase).toBeGreaterThan(-1);
    const startedBody = src.slice(toolStartedCase, toolStartedCase + 1_400);
    expect(startedBody.indexOf('pendingRows.has(callId)')).toBeGreaterThan(-1);
    expect(startedBody.indexOf("appendToolRow(toolName, args, subagentNames.has(toolName) ? 'agent' : 'tool')")).toBeGreaterThan(-1);
    expect(startedBody.indexOf('pendingRows.set(callId,')).toBeGreaterThan(-1);
    // 委派卡出卡时机（2026-11-20 用户判例）：流式阶段不为委派建行——tool call
    // 的 JSON 按调用串行流出，逐张出卡会把「一批同时派出」拆成先后三个时刻；
    // 整批 ToolStarted 是唯一的出卡点。
    expect(src).toContain('if (toolName && !subagentNames.has(toolName)) {');
    // 插话回显次序（2026-09-23 用户实测：回执压在用户原话头上；2026-09-25
    // 复测升级：流式行插进判定窗口时「末尾追加+相邻才搬」失守，改为回显
    // 插队到 ack 行正前；2026-10-28 呈现层契约：ack 行退役，次序保证改由
    // 引用匣承载——折入路径登记 echo，收执锚回显后；echoUser 对先落的占位
    // 收执插队）。
    const foldInFn = src.indexOf('private foldInScopeAddition(');
    expect(src.slice(foldInFn, foldInFn + 600).indexOf('if (ack) ack.echo = bubble;')).toBeGreaterThan(-1);
    // 插话回显住编排器分发（S2 第六刀），宿主 echoUser 投影做插队与登记。
    const echoFn = src.indexOf('echoUser: (ack, displayText, images) =>');
    expect(src.slice(echoFn, echoFn + 700).indexOf('ref.echo = bubble')).toBeGreaterThan(-1);
    // 水位核验的裁决住账本（S2 第四刀）；宿主只把残差转排队。
    expect(ledger.indexOf('activityCount > fold.activityCountAtDelivery')).toBeGreaterThan(-1);
    // 残差转排队住收尾缝（S2 第五刀）：foldSettle 依赖把账本残差按合并口径
    // 包成排队任务，冻结进 RoundClosePlane 的待办账。
    expect(src.indexOf('foldSettle: (activityCount) => this.folds.settle(activityCount).map((fold) =>')).toBeGreaterThan(-1);
    expect(src.indexOf('this.foldInFollowUpText(fold.text)')).toBeGreaterThan(-1);
    // dispatch 一进门先结算折入，同一趟把兜底任务派出去。
    expect(plane.indexOf('for (const task of this.deps.foldSettle(this.deps.activityCount())) this.queueTask(task);')).toBeGreaterThan(-1);
  });

  it('strips a named settled branch output from the request path on aggregation-window cancels (缺口②机械排除)', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    const orch = readSource(new URL('../../coding-agent/interjectOrchestrator.ts', import.meta.url));
    const msg = readSource(new URL('../../shared/insertionMessaging.ts', import.meta.url));
    // 不对称的由来：在飞停支=结算体不带产出（机制强制，SubagentOrchestrator
    // 不带 finalOutput），已收工支被点名取消=只有 cancelFoldInstruction 的
    // 提示词约束——产出还在父上下文里，模型听话与否全凭祈祷。机械排除把
    // 「不进汇总」升格为数据不在场。
    // 宿主执行缝：手术只动引擎上下文（role=tool + toolCallId 定位那路结果，
    // content 换墓碑），转写渲染是另一条通道不受影响；找不到按没剔处理。
    const stripFn = src.indexOf('private stripSettledBranchOutput(callId: string): boolean {');
    expect(stripFn).toBeGreaterThan(-1);
    const stripBody = src.slice(stripFn, stripFn + 1400);
    expect(stripBody.indexOf("m.role === 'tool' && m.toolCallId === callId")).toBeGreaterThan(-1);
    expect(stripBody.indexOf('hit.content = settledBranchCancelNote();')).toBeGreaterThan(-1);
    expect(stripBody.indexOf('return false;')).toBeGreaterThan(-1);
    // 第 6 期四通道：② workspace 预压实窗作废、③ 账本 done 摘账、④ 剧本委派撤账。
    expect(stripBody.indexOf('this.preCompactedMessages = null;')).toBeGreaterThan(-1);
    expect(stripBody.indexOf('this.dropLedgerDelegateEntry(callId);')).toBeGreaterThan(-1);
    expect(stripBody.indexOf("this.recordTaskScript({ kind: 'delegationRetracted', callId });")).toBeGreaterThan(-1);
    // 墓碑住 insertionMessaging（协议文本单一出处）：取消语义 + 宣布职责。
    expect(msg.indexOf('export function settledBranchCancelNote(')).toBeGreaterThan(-1);
    expect(msg.indexOf('【已按用户要求取消】')).toBeGreaterThan(-1);
    // 候选面只认产出已回的支：暂停/停掉的支结算不带产出，无从剔除。
    expect(src.indexOf("settledBranches: () => this.agentActivities\n      .filter((item) => item.status === 'done')")).toBeGreaterThan(-1);
    // 编排器判定缝：取消臂命中已收工支即登记（callId + 点名原文）+ 尝试即时
    // 剔除；匹配纪律复用 1a 区分词匹配器（打平不赌=宁可漏剔不误剔），fold
    // 不因此省。
    const stripTarget = orch.indexOf('private stripSettledTarget(text: string): boolean {');
    expect(stripTarget).toBeGreaterThan(-1);
    const stripTargetBody = orch.slice(stripTarget, stripTarget + 900);
    expect(stripTargetBody.indexOf('matchInFlightBranch(text, this.deps.settledBranches())')).toBeGreaterThan(-1);
    expect(stripTargetBody.indexOf('this.deps.registerStrippedBranch(matched.callId, text)')).toBeGreaterThan(-1);
    expect(stripTargetBody.indexOf('this.deps.stripSettledBranchOutput(matched.callId)')).toBeGreaterThan(-1);
    // 第 6 期扩窗收编进取消落地臂：两处登记/剔除都在 stopishArm（在飞没停
    // 成臂 + 整理窗/出生前臂）。刀 B 后 handleCancelFold/newTaskArm 退役，
    // 机械追加路径没有「产出不在场」的语义，从不登记（反向锁）。
    expect(orch.split('this.stripSettledTarget(text);').length - 1).toBe(2);
    const steerAt = orch.indexOf('private async stopishArm(');
    const steerBody = orch.slice(steerAt, orch.indexOf('\n  private ', steerAt));
    expect(steerBody.split('this.stripSettledTarget(text);').length - 1).toBe(2);
    expect(orch.indexOf('private async handleCancelFold(')).toBe(-1);
    // 同回合窗口兜底：回合收尾/下一轮装配按离场账补剔（applyStrippedBranches
    // 空集短路）。
    expect(src.indexOf('private applyStrippedBranches(messages: Message[]): void {')).toBeGreaterThan(-1);
    expect(src.split('this.applyStrippedBranches(finalMessages);').length - 1).toBe(1);
    expect(src.indexOf('this.applyStrippedBranches(historyMessages);')).toBeGreaterThan(-1);
    // 渲染通道（修推断2）：剔除行的落盘 resultText 不回落墓碑。
    expect(src.indexOf('private toolRowRenderText(callId: string | undefined, content: string)')).toBeGreaterThan(-1);
    // 离场账随快照走：空集写 undefined。
    expect(src.indexOf('strippedBranchIds: this.strippedBranchIds.size > 0 ? [...this.strippedBranchIds] : undefined')).toBeGreaterThan(-1);
  });

  it('uses the judge-written receipt at the transit acks; fixed fallbacks are gone (2026-10-27 全废 + 刀 2 沉默化)', () => {
    // 用户定调「不要固定话术，要结合上下文说明会怎么做」（2026-10-15），
    // 2026-10-27 真机复验废固定口径三族；2026-10-28 刀 2 走完最后一步：现场
    // receipt 唯一来源，缺席 = 沉默退场（settleAck null）——steerFallbackReceipt
    // 兜底随刀 2 整摘，宁可无话不出机械腔。
    const src = readSource(new URL('../chat.ts', import.meta.url));
    const orch = readSource(new URL('../../coding-agent/interjectOrchestrator.ts', import.meta.url));
    // steer 收执：现场优先，缺席沉默；固定句与兜底函数零存活。
    const steerFn = src.indexOf('private steerRunningTurn(text: string, images: MessageImage[], ack: InterjectEchoRef | null, target: SteerTarget, cancel: boolean, receipt?: string): void {');
    expect(steerFn).toBeGreaterThan(-1);
    const steerBody = src.slice(steerFn, steerFn + 1800);
    expect(steerBody.indexOf('this.settleAck(ack, receipt?.trim() || null);')).toBeGreaterThan(-1);
    expect(steerBody).not.toContain('steerFallbackReceipt(');
    expect(steerBody).not.toContain('活不停，下个动作就带上这句');
    expect(steerBody).not.toContain('已直接转给');
    expect(src).not.toContain('在跑的 ${flying} 路都收到了');
    // fold 收执（刀 A2）：签名无 stopMissed；早派沉默 → 现场 receipt 转达
    // ——缺席一律沉默，判例播报不再有专属臂。
    const foldFn = src.indexOf('private foldInScopeAddition(text: string, images: MessageImage[], displayText: string, mechanical: boolean, ack: InterjectEchoRef | null, cancels: boolean, receipt?: string): void {');
    expect(foldFn).toBeGreaterThan(-1);
    const foldBody = src.slice(foldFn, foldFn + 1600);
    const silenceAt = foldBody.indexOf('earlyDispatched ? null : (receipt?.trim() || null)');
    expect(silenceAt).toBeGreaterThan(-1);
    // 编排器取信号、只传给路线与收执语义一致的臂：刀 B 后转达面收成两处
    // ——inline 直投 ×1（带 receipt）；出生前取消转达 ×1（null ack，不传
    // receipt——它的收执走 settleAck 的 receipt ?? null，机制承诺不进收执）。
    expect(orch.indexOf("typeof decision.signals.receipt === 'string'")).toBeGreaterThan(-1);
    expect(orch.split('this.deps.steerRunningTurn(text, images, ack, target, false, receipt)').length - 1).toBe(1);
    expect(orch.split("this.deps.steerRunningTurn(text, images, null, 'parent', true)").length - 1).toBe(1);
    // 折入 ×2 全是取消落地（刀 A2 签名）：没停成的臂与整理窗（带现场
    // receipt）；机械追加折入（mechanical=true）零存活。
    expect(orch.split('foldInScopeAddition(text, images, displayText, false, ack, true)').length - 1).toBe(1);
    expect(orch.split('foldInScopeAddition(text, images, displayText, false, ack, true, receipt)').length - 1).toBe(1);
    expect(orch.indexOf(', true, ack,')).toBe(-1);
    // settleAck(ack, receipt ?? null) 四处：new_task 排队/整树停/在飞停支/
    // 出生前取消——缺席沉默是唯一口径。
    expect(orch.split('this.deps.settleAck(ack, receipt ?? null)').length - 1).toBe(4);
  });

  it('handles a cancelled branch of parallel work as a removal, never an addition (2026-09-24 取消案例)', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    const msg = readSource(new URL('../../shared/insertionMessaging.ts', import.meta.url));
    // 真实事故：三方并行调研中"jev 这个就不调研了"被判成加活折入——回执
    // "先补这项，再合并出一份覆盖全部的汇总"与意图正好相反。取消语义在
    // 宿主侧必须全链路成立：折入框架说排除、收尾兜底不重跑；固定回执句
    // （「这项不做了；其余照常」）已随刀 2 删除——收执 = 现场 receipt 唯一
    // 来源，反向锁保证它零回流。
    expect(msg.indexOf('收到——这项不做了；其余照常。')).toBe(-1);
    const foldInFn = src.indexOf('private foldInScopeAddition(');
    const foldInBody = src.slice(foldInFn, src.indexOf('private cancelFoldInstruction', foldInFn));
    expect(foldInBody.indexOf('this.folds.add(')).toBeGreaterThan(-1);
    expect(foldInBody.indexOf('mechanical, cancels')).toBeGreaterThan(-1);
    // 收执链沉默化（刀 A2）：点名停支没停成与其他取消折入一律沉默——
    // cancelFoldUnmatchedReceipt 判例话术与 stopMissed 参数链已退役
    // （锁调用形态；注释里的历史提及不算回潮）。
    expect(foldInBody.indexOf('stopMissed')).toBe(-1);
    expect(foldInBody.indexOf('cancelFoldUnmatchedReceipt()')).toBe(-1);
    expect(foldInBody.indexOf('foldInReceipt(')).toBe(-1);
    // 汇合轮框架反着说死：不许为取消项派新委派、部分产出不进汇总、幸存分
    // 支照常合并——绝不能沿用追加口径（"派出去做完…覆盖所有对象"）。
    expect(src.indexOf('private cancelFoldInstruction(text: string): string')).toBeGreaterThan(-1);
    const cancelFrame = msg.indexOf('【中途取消，不是追加】');
    expect(cancelFrame).toBeGreaterThan(-1);
    const cancelFrameBody = msg.slice(cancelFrame, cancelFrame + 400);
    expect(cancelFrameBody.indexOf('不要再为它派任何委派')).toBeGreaterThan(-1);
    expect(cancelFrameBody.indexOf('不写入最终汇总')).toBeGreaterThan(-1);
    expect(cancelFrameBody.indexOf('只覆盖剩下的对象')).toBeGreaterThan(-1);
    // 交付分流：取消型折入走取消框架，追加型照旧。
    const deliver = src.indexOf('plan.fold.cancels ? this.cancelFoldInstruction(plan.fold.text) : this.foldInInstruction(plan.fold.text)');
    expect(deliver).toBeGreaterThan(-1);
    // 收尾核验对取消型直接放行：排除一项永远不会产生新委派活动，按追加
    // 的水位核验它恒算"没照办"，转排队只会把"取消"当活重跑（反向伤害）。
    // 裁决住账本（S2 第四刀）——语义锁扫 foldInLedger 源；宿主锁委托形状
    // （收尾结算经 roundClose 的 foldSettle 依赖缝进账本，S2 第五刀）。
    expect(src.indexOf('foldSettle: (activityCount) => this.folds.settle(activityCount).map((fold) =>')).toBeGreaterThan(-1);
    const ledger = readSource(new URL('../../coding-agent/foldInLedger.ts', import.meta.url));
    expect(ledger.indexOf('if (fold.cancels) continue;')).toBeGreaterThan(-1);
    // 取消的落地全在 stopishArm。三值契约（A 刀）后取消话的宿主信号 =
    // verdict inline + 裁决器点名的 stop_branch / action:stop——cancelsPart
    // 不再过河（反向锁）。分类器万一仍把取消判成 new_task 但报了 stop_branch
    // 点名（案例的真实形态：串台），专门信号闸照样先消费——也真停，绝不
    // 排队、绝不机械折入。旧九类落地方法整族退役（反向锁）。
    const orch = readSource(new URL('../../coding-agent/interjectOrchestrator.ts', import.meta.url));
    expect(orch.indexOf('cancelsPart')).toBe(-1);
    const guardAt = orch.indexOf('const hasDedicatedSignal');
    expect(guardAt).toBeGreaterThan(-1);
    expect(orch.slice(guardAt, guardAt + 300).indexOf("decision.action === 'stop'")).toBeGreaterThan(-1);
    expect(orch.indexOf('private async handleCancelFold(')).toBe(-1);
    expect(orch.indexOf('private async newTaskArm(')).toBe(-1);
    // 去重复核裁决（2026-10-20 三连击，替换词表闸）：判成 task 却撞上"已在
    // 跑"= 矛盾信号，宿主把现场事实喂给复核（coveredConflict——独立窄问题
    // 提示词 decider.recheckCovered，同一 system 重问被锚定拉回原判）；宿主
    // 零词表，语义判断归模型。刀 B 后复核按三值分流：判取消落 verdict=
    // inline 进 stopishArm（点名还能精确停支）。
    const taskAt = orch.indexOf("if (decision.verdict === 'new_task') {");
    const taskBody = orch.slice(taskAt, taskAt + 900);
    expect(taskBody.indexOf('this.findCoveringBranch(text)')).toBeGreaterThan(-1);
    expect(taskBody.indexOf('await this.coveredConflict(')).toBeGreaterThan(-1);
    // 排队只发生在取消复核撞车块之后：取消嫌疑未排除前绝不排队（反向执行）。
    expect(taskBody.indexOf('this.deps.queueInterjectTask(')).toBeGreaterThan(taskBody.indexOf('this.findCoveringBranch(text)'));
    const coveredBody = orch.slice(orch.indexOf('private async coveredConflict('), orch.indexOf('\n  private ', orch.indexOf('private async coveredConflict(')));
    expect(coveredBody.indexOf("recheck && recheck.verdict === 'inline'")).toBeGreaterThan(-1);
    expect(coveredBody.indexOf('await this.stopishArm(text, images, displayText, ack, recheckReceipt')).toBeGreaterThan(-1);
    // 复核没结论臂（2026-10-21 真机三连出身；2026-11-04 决策边界改革刀二
    // 反转其兜底）：宿主不再自行暂停在飞支——原话直投父引擎+callId 现场事
    // 实随附，「要不要停」归模型（与超时 passthrough 口径对齐）。
    expect(coveredBody.indexOf("recheck === null && covered.status === 'running'")).toBeGreaterThan(-1);
    expect(coveredBody.indexOf('covered_recheck_unresolved_passthrough')).toBeGreaterThan(-1);
    expect(coveredBody.indexOf('this.deps.steerRunningTurn(')).toBeGreaterThan(-1);
    expect(coveredBody.indexOf('stopBranchByCallId')).toBe(-1);
    // 尾臂沉默保留（刀 A2）：复核明确判加活时 settleAck(ack, null)。
    expect(coveredBody.indexOf('this.deps.settleAck(ack, null)')).toBeGreaterThan(-1);
    // 复核提示词的契约面（Planner 侧）：dedupe_conflict 是 system 点名的顶层
    // 块、举证责任倒置写进指令、输出契约带 stop_branch 点名与现场收执。
    const plannerSrc = readSource(new URL('../../coding-agent/Planner.ts', import.meta.url));
    const recheckPromptAt = plannerSrc.indexOf('RECHECK_COVERED_PROMPT = `');
    expect(recheckPromptAt).toBeGreaterThan(-1);
    const recheckPromptBody = plannerSrc.slice(recheckPromptAt, recheckPromptAt + 2400);
    expect(recheckPromptBody.indexOf('<dedupe_conflict>')).toBeGreaterThan(-1);
    expect(recheckPromptBody.indexOf('WHO asks to ADD work that is ALREADY RUNNING')).toBeGreaterThan(-1);
    expect(recheckPromptBody.indexOf('"cancels_part": true')).toBeGreaterThan(-1);
    expect(recheckPromptBody.indexOf('"stop_branch"')).toBeGreaterThan(-1);
  });

  it('a cancel arriving BEFORE any delegation exists gates the branch at birth (2026-09-26 插话先于委派)', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    const msg = readSource(new URL('../../shared/insertionMessaging.ts', import.meta.url));
    // 用户实测：插话落在委派出生之前——点名路（abortBranch）无支可点，
    // 折入路只守汇报步，三支照派、取消落空。修法=委派起飞闸：话挂
    // pendingCancels，批次起飞时 gateDelegations 按区分词匹配兑现（整批
    // 调用一起做候选集，「调研」这类共用词永远指不出单支）；挂号一次性
    // 消费、随回合清空——用户后来的「继续/再跑」是新指令，挂号无权否决。
    expect(src.indexOf('private delegationControl = new DelegationControlPlane();')).toBeGreaterThan(-1);
    // 两个挂号入口都在取消落地臂 stopishArm（在飞没停成的折入 + 无委派窗/
    // 整理窗臂）。刀 B 后 handleCancelFold/newTaskArm 退役——挂号面收成两
    // 处（反向锁：再加挂号点必须先回答「这刀为什么存在」）。S2 第六刀：
    // 分发住编排器，挂号经 delegation 依赖缝进 plane。
    const orch = readSource(new URL('../../coding-agent/interjectOrchestrator.ts', import.meta.url));
    const steer = orch.indexOf('private async stopishArm(');
    const steerBody = orch.slice(steer, orch.indexOf('\n  private ', steer));
    expect(steerBody.split('this.deps.delegation.registerCancel(text)').length - 1).toBe(2);
    expect(orch.indexOf('private async handleCancelFold(')).toBe(-1);
    // 无委派窗（出生前取消）的收执沉默化（2026-10-28 刀 2）：固定话术
    // （cancelBeforeDispatchReceipt + cancelReceiptTopic 点名）已整族删除——
    // 起飞闸 + 转达是机制事实，裁决器现场写了 receipt 就转达，缺席沉默，
    // 绝不出机械腔（四个停支臂同一形态，见 insertionMessaging 沉默锁）。
    expect(msg.indexOf('这项不做了。')).toBe(-1);
    expect(orch.split('this.deps.settleAck(ack, receipt ?? null)').length - 1).toBe(4);
    // 叙述一致性（2026-09-26 用户反馈）：取消型插话的转达走取消专用框架——
    // 通用框架「手头的活继续」会把取消引导成"计划照旧"，模型照数三支，
    // 收执说"不派了"、计划书里三支全名，自相矛盾。出生前窗的转达带 cancel=true。
    // footgun 反向锁（2026-10-01）：cancel 不再有默认值——曾经 `cancel = false`
    // 让忘传的取消路径静默用通用框架（"计划照旧"，2026-09-26 事故）；现在
    // 忘传是编译错误，签名里绝不能再出现 `cancel = false`。
    expect(src.indexOf('cancel = false')).toBe(-1);
    expect(src.indexOf('private steerRunningTurn(text: string, images: MessageImage[], ack: InterjectEchoRef | null, target: SteerTarget, cancel: boolean, receipt?: string)')).toBeGreaterThan(-1);
    // 取消专用框架的话术归 insertionMessaging.steerFrameText（chat.ts 侧锁
    // cancel 参数流转，那边锁措辞与分流——一致性测试再锁三处同向）。
    expect(msg.indexOf('用户收掉了一个方向/话题')).toBeGreaterThan(-1);
    // 叙述规则按场景给（2026-09-28）：有分路数剩下的分路，没分路就不提
    // 分路——不再教单任务场景「复述原规划几路」（对着一路编排「几路」）。
    // 负向锁切在 steerFrameText 函数体上：文档注释里留的事故原文不算数。
    const frameFn = msg.indexOf('export function steerFrameText');
    const frameBody = msg.slice(frameFn, msg.indexOf('/**', frameFn));
    expect(frameBody.indexOf('没有分路就不要提分路')).toBeGreaterThan(-1);
    expect(frameBody.indexOf('原规划几路')).toBe(-1);
    // 刀 B 后出生前窗的转达只剩一处（stopishArm else 臂）；在飞窗走停支/
    // 折入，不再转达（反向锁：转达面收成两处 = 直投 + 出生前取消）。
    expect(orch.split("this.deps.steerRunningTurn(text, images, null, 'parent', true)").length - 1).toBe(1);
    // 起飞闸接进引擎配置：候选集由宿主备好，匹配与消费在纯函数
    // planTakeoffGate（与测试共用同一套纪律）。
    expect(src.indexOf('gateDelegations: async (calls) =>')).toBeGreaterThan(-1);
    expect(src.indexOf('gateDelegations: async (calls) => this.delegationControl.gate(calls, subagentNames)')).toBeGreaterThan(-1);
    // 匹配与消费住在 plane 里（delegationControl.gate）——宿主侧锁闭包委托形状。
    // 收执点名函数族（cancelReceiptTopic）已随刀 2 删除：宿主零文本匹配，
    // 生产引用零存活（反向锁——回潮即红；锁调用形态，模块头注释里的
    // 历史删单不算）。
    expect(orch.indexOf('cancelReceiptTopic')).toBe(-1);
    expect(orch.indexOf('cancelBeforeDispatchReceipt(')).toBe(-1);
    // 挂号不跨回合：finalize 与 new chat 两条清扫都要在。
    expect(src.split('this.delegationControl.settleRound()').length - 1).toBeGreaterThanOrEqual(2);
  });

  it('host stops branches by the model-named id only — no text matching (2026-10-10 模型判断、宿主执行)', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 层定位：宿主执行缝。宿主只按裁决器指认（或规则路径单支集合事实）的
    // 确切 callId 真停——「停哪支」的匹配/指认一律不在宿主：旧的区分词
    // 匹配器（matchInFlightBranch）不得回流进宿主停支半边。
    const stopFn = src.indexOf('private stopBranchByCallId(callId: string, mode:');
    expect(stopFn).toBeGreaterThan(-1);
    const stopBody = src.slice(stopFn, src.indexOf('private stripSettledBranchOutput(', stopFn));
    expect(stopBody).toContain('orchestrator.branchView()');
    expect(stopBody).toContain('orchestrator.pauseBranch(callId)');
    expect(stopBody).toContain('orchestrator.abortBranch(callId)');
    expect(stopBody).not.toContain('matchInFlightBranch');
    // 花名册（模型判断的地基）：分类上下文里在飞支必须带确切 id——裁决器
    // 照抄 id，宿主照 id 执行。
    expect(src).toContain('<live_branches>');
    expect(src).toContain('id=${item.callId}');
    // 两个停支入口都在编排器——经引擎动作缝（stopBranchByCallId）回宿主执
    // 行；目标统一先过核实。2026-10-28 刀 1：mode 三元（abort 形）已死——
    // BRANCH_STOP_RE 的祈使中止口径随快路径删除，点名停支一律 pause（收掉
    // 一项=暂停，误停可逆）。刀 B 后宿主代裁的 covered 暂停已随决策边界
    // 改革刀二退役（2026-11-04）：复核没结论改原话直投，「要不要停」归模
    // 型——stopBranchByCallId 只剩 stopishArm 按裁决器指认一处。
    const orch = readSource(new URL('../../coding-agent/interjectOrchestrator.ts', import.meta.url));
    expect(orch.split("stopBranchByCallId(target, pause ? 'pause' : 'abort')").length - 1).toBe(0);
    expect(orch.split("this.deps.stopBranchByCallId(target, 'pause')").length - 1).toBe(1);
    expect(orch.split("this.deps.stopBranchByCallId(covered.callId, 'pause')").length - 1).toBe(0);
    expect(orch.indexOf("'abort')")).toBe(-1);
    // 取消挂号簿随回合清空（出生前取消的闸）：回合收尾与 new chat 两条清扫
    // 都要在——控制器跨会话单例，new chat 不摘簿子，旧会话的取消挂号会闯
    // 进新会话把同话题的委派误杀在出生点。
    expect(src.split('this.delegationControl.settleRound()').length - 1).toBeGreaterThanOrEqual(2);
  });

  it('re-delegates a NAMED paused branch with its original args (第 2 期第三刀)', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    const plane = readSource(new URL('../../coding-agent/roundClosePlane.ts', import.meta.url));
    // 「把 X 那支接着跑完」：续跑的唯一凭据是**原始参数**——稳定 sessionId
    // 命中 checkpoint，子引擎 continue。原始参数在委派批次起飞时捕获。
    expect(src.indexOf('private delegationControl = new DelegationControlPlane();')).toBeGreaterThan(-1);
    // 参数捕获与待重派账都住在 plane（gate 先捕获再过闸；queueResume 去重）
    // ——delegationControl.test 锁着。
    const dcSource = readSource(new URL('../../coding-agent/delegationControl.ts', import.meta.url));
    expect(dcSource.indexOf('private resumes: ResumeRecord[] = [];')).toBeGreaterThan(-1);
    // 宿主入口：resumesBranchCallId 信号（刀 1 后点名归裁决器，宿主零文本
    // 匹配）→ 点名（已暂停/已取消的支）→ 排队同参重派；排在停支/取消之前
    // （带点名锚的「接着跑」最具体）。S2 第六刀：点名与排队住编排器；候选
    // 视图（stoppedBranches）是宿主读数缝，凭据进 plane。
    const orch = readSource(new URL('../../coding-agent/interjectOrchestrator.ts', import.meta.url));
    // 刀 B 后点名续支住 inlineArm 第 1 步（精确度递减序之首）：resumesBranch
    // CallId 是 A 刀宿主可读信号，cancelsPart 已随九类退役（反向锁）。
    const armAt = orch.indexOf('private async inlineArm(');
    const armBody = orch.slice(armAt, orch.indexOf('private async coveredConflict(', armAt));
    expect(armBody.indexOf("typeof decision.signals.resumesBranchCallId === 'string'")).toBeGreaterThan(-1);
    expect(armBody.indexOf('this.resumeNamedBranch(resumeCallId, text)')).toBeGreaterThan(-1);
    expect(armBody.indexOf('cancelsPart')).toBe(-1);
    const resumeFn = orch.indexOf('private resumeNamedBranch(callId: string, text: string)');
    expect(resumeFn).toBeGreaterThan(-1);
    // 第 2 期第三刀：返回类型带 checkpoint 预检凭据（诚实二分只对模型走
    // ——兜底指令按同一份预检二分，见 insertionMessaging 的 RESUME_INVARIANTS）。
    expect(orch.slice(resumeFn, resumeFn + 160)).toContain("{ label: string; checkpoint: { hit: boolean; turns: number } } | null");
    const resumeBody = orch.slice(resumeFn, orch.indexOf('private findCoveringBranch(', resumeFn));
    // 宿主读数缝的候选过滤（paused+cancelled 两腿都要）——scoped 到
    // stoppedBranches 绑定块：全文件扫描会被 buildInsertionContext 里逐字
    // 相同的 standby 过滤串糊掉，砍腿的 mutant 照样全绿。
    const stoppedBind = src.indexOf('stoppedBranches: () => this.agentActivities');
    expect(stoppedBind).toBeGreaterThan(-1);
    const stoppedBody = src.slice(stoppedBind, src.indexOf('coveringCandidates:', stoppedBind));
    expect(stoppedBody.indexOf("item.status === 'paused' || item.status === 'cancelled'")).toBeGreaterThan(-1);
    expect(resumeBody.indexOf('this.deps.delegation.delegationArgs.get(matched.callId)')).toBeGreaterThan(-1);
    expect(resumeBody.indexOf('this.deps.delegation.queueResume(')).toBeGreaterThan(-1);
    // 消费端：委派收齐后的 THINK 边界用原始参数包成普通委派调用还引擎。
    const synth = src.indexOf('takeSyntheticToolCalls: async () =>');
    expect(synth).toBeGreaterThan(-1);
    const synthBody = src.slice(synth, synth + 3_500);
    expect(synthBody.indexOf('for (const resume of this.delegationControl.takeResumes())')).toBeGreaterThan(-1);
    expect(synthBody.indexOf('arguments: resume.args')).toBeGreaterThan(-1);
    // 兜底：没赶上 THINK 边界 → 收尾转成排队的新指令，话绝不丢；装配住
    // DelegationControlPlane（S2 第五刀），经 roundClose 的 resumeFallback
    // 依赖缝在折入核验同拍转排队。
    expect(src.indexOf('resumeFallback: () => this.delegationControl.settleResumesFallback()')).toBeGreaterThan(-1);
    expect(plane.indexOf('const fallback = this.deps.resumeFallback();')).toBeGreaterThan(-1);
    expect(plane.indexOf('if (fallback) this.queueTask(fallback);')).toBeGreaterThan(-1);
    // 分类器判据输入：暂停/已停的支作为可续跑候补喂给分类器（否则它看不见）。
    expect(src.indexOf('已暂停/已停的支（用户点名可让它们接着跑）')).toBeGreaterThan(-1);
  });

  it('records branch events into the turn ledger (第 2 期第四刀)', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 一等分支事件落进本回合的分支账（turnTimings.branches），随 turn finally
    // 与 stats 一起入盘——事件、活动面板、账三个消费者同源。
    const activityCase = src.indexOf("case 'SubagentActivity': {");
    expect(activityCase).toBeGreaterThan(-1);
    const body = src.slice(activityCase, activityCase + 2_000);
    expect(body.indexOf("activity.kind === 'branch_aborted'")).toBeGreaterThan(-1);
    expect(body.indexOf("activity.kind === 'branch_resumed'")).toBeGreaterThan(-1);
    expect(body.indexOf("activity.kind === 'branch_retrying'")).toBeGreaterThan(-1);
    expect(body.indexOf('turnTiming.branches ??= [];')).toBeGreaterThan(-1);
    expect(body.indexOf('turnTiming.branches.push(')).toBeGreaterThan(-1);
  });

  it('background sessions never yank the shared scroll container', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 后台会话的自动续跑也走 send()：无守卫的 forceScrollToBottom 会把用户
    // 正在阅读的会话每 1.2 秒拽到底部。两处 fresh-turn 滚动都必须包在
    // viewActive 守卫里。
    const guarded = src.split('if (this.viewActive) {').length - 1;
    expect(guarded).toBeGreaterThanOrEqual(2);
    for (const anchor of ['linkifyPaths(userBubble);', 'synchronous full-transcript layout)']) {
      const site = src.indexOf(anchor);
      expect(site).toBeGreaterThan(-1);
      const seg = src.slice(site, site + 600);
      expect(seg.indexOf('if (this.viewActive) {')).toBeGreaterThan(-1);
      expect(seg.indexOf('forceScrollToBottom(')).toBeGreaterThan(seg.indexOf('if (this.viewActive) {'));
    }
  });

  it('keeps the activity rail above the composer via the ResizeObserver offset', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 2026-09-23 用户实测：右下角漂浮卡片堆到输入框头上。composer 高度是
    // 动态的（多行输入/附件），所以布局偏移必须由 #input-bar 的
    // ResizeObserver 实时写进 --agent-host-bottom，而不是写死的 CSS 长度。
    const fn = src.indexOf('function installAgentActivityHostLayout(');
    expect(fn).toBeGreaterThan(-1);
    const body = src.slice(fn, fn + 2_400);
    // 2026-11-20 P0：观察器与 resize 都走 scheduleLayout 合帧，读一次
    // offsetHeight 写一拍自定义属性；不再每 resize 事件各读一次。
    expect(body.indexOf("new ResizeObserver(scheduleLayout).observe(inputBar)")).toBeGreaterThan(-1);
    expect(body.indexOf("window.addEventListener('resize', scheduleLayout)")).toBeGreaterThan(-1);
    expect(body.indexOf('inputBar.offsetHeight')).toBeGreaterThan(-1);
    expect(body.indexOf("host.style.setProperty('--agent-host-bottom'")).toBeGreaterThan(-1);
    // 挂载点接线：面板一挂上就装观察器（幂等，重复调用是空操作）。
    const mount = src.indexOf('mountAgentActivityPanel(): void');
    expect(src.slice(mount, mount + 300).indexOf('installAgentActivityHostLayout();')).toBeGreaterThan(-1);
  });

  it('no longer stalls the plan cursor on per-phase verification gates', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 逐阶段验证门禁（phaseVerifySeen / schedulePhaseBackstop）已被回合末的
    // 确定性交付验证取代：计划游标不再因缺少阶段内验证证据而卡死，机械检查
    // 统一在回合结束由 runDeliveryVerification 真实重跑。
    expect(src.indexOf('phaseVerifySeen')).toBe(-1);
    expect(src.indexOf('schedulePhaseBackstop')).toBe(-1);
    expect(src.indexOf('await runDeliveryVerification(')).toBeGreaterThan(-1);
  });

  it('finalizes a no-tool final turn at the last plan so the card catches up', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 收尾轮没有工具调用（工作在前一轮已全部完成，本轮只是总结或被用户确认）
    // 时，只要卡片已在最后一个计划上，就按完成收尾——否则卡片永远停在 N-1/N，
    // 和已经完成的任务不同步。
    const planFinished = src.indexOf('const planFinished = planCard && hasToolSuccess');
    expect(planFinished).toBeGreaterThan(-1);
    const summarized = src.indexOf('const planSummarized = planCard && !hasToolWork', planFinished);
    const lastPlan = src.indexOf('completionSnapshot.currentPlan === completionSnapshot.plan.steps.length', summarized);
    const turnText = src.indexOf('turnText.length > 0', summarized);
    const combined = src.indexOf('(planFinished || planSummarized) && planCard', summarized);
    expect(summarized).toBeGreaterThan(planFinished);
    expect(lastPlan).toBeGreaterThan(summarized);
    expect(turnText).toBeGreaterThan(lastPlan);
    expect(combined).toBeGreaterThan(turnText);
    // 完成后由唯一进度模型进入终态，卡片通过订阅刷新。
    const complete = src.indexOf("planProgress?.dispatch({ type: 'completed' });", combined);
    expect(complete).toBeGreaterThan(combined);
  });

  it('keeps the transcript plan card as the only live plan projection', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // The floating outline is no longer part of ChatController's lifecycle;
    // the transcript plan card is the only live plan projection.
    expect(src).not.toContain("from './planOverview'");
    expect(src).not.toContain('planOverview()');
    expect(src).not.toContain('setOverviewPositionSession(');
    expect(src).not.toContain('syncPlanOverview');
  });

  it('persists the completed plan state for chat-card restoration', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 完成态：activeComplexPlan 已被置空，但快照带 complete: true，仍要落盘
    // planState——否则还原时卡片不会以 complete 状态重现。
    const turnPlanState = src.indexOf('const turnPlanState = this.activeComplexPlan');
    expect(turnPlanState).toBeGreaterThan(-1);
    const completeBranch = src.indexOf('this.activePlanCardSnapshot?.complete', turnPlanState);
    const completeFlag = src.indexOf('complete: true', completeBranch);
    expect(completeBranch).toBeGreaterThan(turnPlanState);
    expect(completeFlag).toBeGreaterThan(completeBranch);
    const planState = src.indexOf('const planState = index === messages.length - 1 && turnPlanState', completeFlag);
    expect(planState).toBeGreaterThan(completeFlag);
  });

  it('routes every plan model change through the session persistence adapter', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    expect(src).toContain('createSessionPlanProgressPersistence(sessionId, workspace)');
    expect(src).toContain('model.subscribePersistence');
    expect(src).toContain('await this.activePlanProgressPersistence?.flush();');
    expect(src).not.toContain('syncActivePlanCursor');
  });

  it('restores the chat plan card state from the saved session progress', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    const guard = src.indexOf('const savedPlanState = snapshot.uiState.planState;');
    expect(guard).toBeGreaterThan(-1);
    const progress = src.indexOf('const savedProgress = snapshot.uiState.planProgress', guard);
    expect(progress).toBeGreaterThan(guard);
    expect(src).toContain('this.bindActivePlanProgress(restoredProgress);');
    expect(src).toContain("status: savedPlanState.complete ? 'complete' as const");
    expect(src).not.toContain("from './planOverview'");
    expect(src).not.toContain('planOverview().bindProgress');
  });

  it('restores the transcript plan card directly from the session progress model', () => {
    const src = readSource(new URL('../main.ts', import.meta.url));
    expect(src).toContain('const progress = chat.getPlanProgressModel();');
    expect(src).toContain('const restoredPlanCard = createRestoredPlanCard(progress, () => chat.getTaskScript());');
    expect(src).not.toContain('bindPlanCardProgress(restoredPlanCard, progress);');
    expect(src).not.toContain('createRestoredPlanCard(block.snapshot)');
  });

  it('persists every reasoning phase for the matching assistant message', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    expect(src).toContain('thinkingPhases.filter(candidate => candidate.assistantIndex === currentAssistantIndex && candidate.text)');
    expect(src).toContain('thinkingPhases: phases.length > 0 ? phases : undefined');
  });

  it('keeps ChatController free of planOverview wiring', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    expect(src).not.toContain("from './planOverview'");
    expect(src).not.toContain('planOverview()');
    expect(src).not.toContain('setOverviewPositionSession(');
  });
});

describe('generate_image text-to-image wiring', () => {
  it('registers the image tool and swaps the SVG contract when the provider supports it', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // Capability is computed per send from provider + model + custom settings.
    expect(src).toContain('const imageGen = imageGenEnabled(config.customProviders, config.provider, config.model);');
    // The tool joins the live registry in workspace mode…
    expect(src).toContain("codingAgent.toolRegistry.register({ ...IMAGE_GEN_TOOL_DEF, tags: [Tags.READ], riskLevel: 'low' });");
    // …and the plain toolsDef list otherwise.
    expect(src).toContain('...(imageGen ? [IMAGE_GEN_TOOL_DEF] : [])');
    // Both prompt surfaces (early base + final assembly) get the flag, plus
    // the attachment gate (image input contract rides only with attachments).
    expect(src).toContain('buildSystemPrompt(!!effectiveWorkspace, usingTemporaryWorkspace, config, promptTools, imageGen, conventions, (userMessageAttachments?.length ?? 0) > 0)');
    expect(src).toContain('capabilities: buildGuiCapabilities(!!effectiveWorkspace, usingTemporaryWorkspace, { imageGeneration: imageGen, hasImageAttachment: (userMessageAttachments?.length ?? 0) > 0 })');
    expect(src).toContain('imageGeneration: imageGen,');
    // generate_image is workspace-independent (available in plain-chat mode).
    expect(src).toContain("|| name === 'generate_image'");
  });

  it('keeps base64 images out of the LLM context via the side channel', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // ToolResult.result stays compact (summary object); the data URLs are
    // claimed from the adapter cache and rendered as <img> cards.
    expect(src).toContain("resultImages = takeGeneratedImages(event.payload.toolCallId);");
    expect(src).toContain("resultKind = 'image';");
    expect(src).toContain('resultImages,');
    // The row finalizer receives the images, and replay persists them.
    const adapterSrc = readSource(new URL('../TauriToolAdapter.ts', import.meta.url));
    expect(adapterSrc).toContain('cacheGeneratedImages(toolCall.id, images);');
    expect(adapterSrc).toContain('summary: `Generated ${images.length} image(s)');
    const storeSrc = readSource(new URL('../store.ts', import.meta.url));
    expect(storeSrc).toContain('resultImages?: GeneratedImage[];');
    const toolRowSrc = readSource(new URL('../toolRow.ts', import.meta.url));
    expect(toolRowSrc).toContain("resultKind === 'image' && meta.resultImages?.length");
  });

  it('routes edit/write diffs through the side channel, never the tool result text', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // edit_file / write_file 认领旁路 old/new 并压成紧凑 diff 行;压不动就
    // 落回普通文案 —— 全文任何形态都不进 ToolResult.result(那会被序列化
    // 回 LLM 的 tool message)。
    expect(src).toContain("toolName === 'edit_file' || toolName === 'write_file'");
    expect(src).toContain('const payload = takeToolDiff(event.payload.toolCallId);');
    expect(src).toContain("resultKind = 'diff';");
    expect(src).toContain('resultDiff,');
    // Adapter side: old/new 缓存按 toolCallId,撤销快照顺手供旧内容,零额外 IO。
    const adapterSrc = readSource(new URL('../TauriToolAdapter.ts', import.meta.url));
    expect(adapterSrc).toContain('export function takeToolDiff');
    expect(adapterSrc).toContain("cacheToolDiff(toolCall.id, {\n            path,\n            old: batch.entries[0]?.content ?? '',");
    expect(adapterSrc).toContain("old: String(args.oldString ?? ''),");
    // Replay persists the compact rows and the row finalizer renders them.
    const storeSrc = readSource(new URL('../store.ts', import.meta.url));
    expect(storeSrc).toContain("resultKind?: 'search' | 'fetch' | 'image' | 'diff';");
    expect(storeSrc).toContain('resultDiff?: ToolDiffData;');
    const toolRowSrc = readSource(new URL('../toolRow.ts', import.meta.url));
    expect(toolRowSrc).toContain("meta.resultKind === 'diff' && meta.resultDiff?.rows.length");
  });

  it('shows a waiting card during slow-model gaps between tool results and the next step', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // After a ToolResult finalizes, a debounced watchdog opens a "正在思考下一步…"
    // card so a slow model's silent re-read of the result never reads as stuck.
    const gapCard = src.indexOf('scheduleToolGapCard');
    expect(gapCard).toBeGreaterThan(-1);
    // 2026-10-15 消化笔记：本体保留泛化默认，但开了 digestNote 就点名工具与体量。
    expect(src).toContain("'正在思考下一步…'");
    // The watchdog is debounced (back-to-back tool calls don't flash a card).
    expect(src).toContain('const TOOL_GAP_DEBOUNCE_MS = 600;');
    // ToolResult finalization arms it; the next reasoning/token/tool event
    // cancels it (endThinking / cancelToolGapCard) so it never lingers.
    expect(src).toContain('scheduleToolGapCard();');
    expect(src).toContain('cancelToolGapCard();');
    // A clean turn end cancels any armed watchdog (no ghost card after Completed).
    // （刀 8：签名加了 mode 参数——'answer' 撤轻轮次 ghost，'handoff' 默认。）
    const endThinking = src.indexOf("const endThinking = (mode: 'answer' | 'handoff' = 'handoff') => {");
    expect(src.slice(endThinking, endThinking + 300)).toContain('cancelToolGapCard();');
    // 消化笔记（2026-10-15）：大结果是下一问首字等待变长的真因——间隔卡把
    // 泛化「思考下一步」换成「正在消化 read_file 的结果（…万字符）」，中间
    // 过程上屏。登记面在 ToolResult（≥THINK_DIGEST_CHARS 才记），标签面在
    // 间隔卡开卡处——两处用同一 closure 变量，旱不砖接第二份。
    expect(src).toContain('const THINK_DIGEST_CHARS = 8_000;');
    expect(src).toContain('digestNote = { tool: toolDisplayName(toolName), chars: resultText.length };');
    expect(src).toContain('`正在消化 ${digestNote.tool} 的结果（${formatDigestSize(digestNote.chars)}）…`');
    // 2026-12-06 真机判例：同一个任务里「正在消化 Write 的结果（1.1 万字符）」
    // 反复出现。写入不是“消化”（那是模型自己生成的正文），且一条因只能
    // 开一次卡——两种情况各自用一格记，标签用完即清。
    expect(src).toContain('writeNote = { tool: toolDisplayName(toolName), chars: writtenChars };');
    expect(src).toContain('`刚写入 ${writeNote.tool}（${formatDigestSize(writeNote.chars)}），等模型继续下一步…`');
    expect(src).toContain('digestNote = null;');
    expect(src).toContain('writeNote = null;');
  });

  it('keeps long silences legible: elapsed timer, retry surfacing, label reset', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    const thinkingSrc = readSource(new URL('../thinkingCard.ts', import.meta.url));
    // Every live thinking card starts the elapsed-seconds timer on open, with
    // the slow-response hint budget adapted to the provider's first-token latency.
    expect(src).toContain('const openThinkingCard = ');
    expect(src).toContain('startThinkingTimer(card, {');
    expect(src).toContain('firstTokenHintTimeoutMs(config.provider,');
    // Abort paths stop the timer explicitly.
    expect(src).toContain('stopThinkingTimer(thinkingCard);');
    // Engine LLM retries are surfaced on the card instead of staying silent —
    // a retry re-streams the whole context and used to look exactly like a hang.
    expect(src).toContain("case 'FailurePolicyDecision': {");
    expect(src).toContain('模型请求未成功');
    expect(src).toContain('工具执行未成功');
    expect(src).toContain('验证未通过');
    // The silence-waiter/recovery label resets once real reasoning or answer
    // output arrives, and the
    // slow-response hint lingers 1s after visible output, then fades.
    expect(src).toContain('resetThinkingLabelForOutput(thinkingCard)');
    expect(thinkingSrc).toContain('export function resetThinkingLabelForOutput');
    // ReasoningDelta dismisses OUTSIDE the waiting-branch (plain first-token
    // waits must dismiss too), anchored at the first visible delta.
    expect(src).toContain('dismissThinkingHint(thinkingCard, HINT_LINGER_MS);');
    // Answer-token models schedule the linger BEFORE endThinking so a showing
    // hint survives finalize and completes its own fade.
    const tokenDelta = src.indexOf("case 'TokenDelta': {");
    expect(tokenDelta).toBeGreaterThan(-1);
    const linger = src.indexOf('dismissThinkingHint(thinkingCard, HINT_LINGER_MS);', tokenDelta);
    const endThinkingCall = src.indexOf('endThinking();', tokenDelta);
    expect(linger).toBeGreaterThan(-1);
    expect(linger).toBeLessThan(endThinkingCall);
  });
});

describe('subagent tool body renders the delegated output', () => {
  it('extracts SubagentResult.output instead of stringifying the object (bash_executor body fix)', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    const candidate = src.indexOf("const resultTextRaw = rawResult && typeof rawResult === 'object'");
    expect(candidate).toBeGreaterThan(-1);
    // The object path must pull .output for subagents (bash conclusion, review
    // verdict), not fall through to String(object) === "[object Object]".
    expect(src.slice(candidate, candidate + 700)).toContain("'summary' in rawResult");
    expect(src.slice(candidate, candidate + 700)).toContain("'output' in rawResult");
    // A SubagentResult with output: undefined must become "" (the empty-result
    // note in finalizeToolRow), never the object-stringify fallback.
    expect(src.slice(candidate, candidate + 700)).toContain("(rawResult as { output?: unknown }).output ?? ''");
  });

  it('line-caps subagent bodies like live execute_command output', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    const subagentBranch = src.indexOf('} else if (subagentNames.has(toolName)) {');
    expect(subagentBranch).toBeGreaterThan(-1);
    const slice = src.slice(subagentBranch, subagentBranch + 520);
    expect(slice).toContain('resultPreview = truncateResultLines(resultText);');
    // The generic 800-char slice stays for non-subagent tools only.
    expect(slice).toContain('resultText.slice(0, 800);');
  });
});

// A superseded turn (queued task / auto-continue round / session switch
// bumped this.generation while the old turn was mid-tool) exits the event
// loop via the generation-guard `break`, so its Interrupted branch never
// runs. The `finally` must therefore repeat the Interrupted branch's UI
// teardown — or the background transcript kept a forever-animating thinking
// card, tool rows stuck on "calling…", a blinking streaming caret and an
// assessment card pinned on 执行中 (all idempotent calls; normal paths are
// no-ops here).
describe('superseded-turn finally teardown', () => {
  const readSource = (url: URL): string => readFileSync(url, 'utf8');

  it('cleans turn-scoped UI up in the finally for generation-guard exits', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // chat.ts has an inner finally (pause-path cleanup at ~3553); the turn
    // teardown lives in doSend's LAST outer finally. The inner one (the
    // 2026-09-27 drain sweep wrap) sits INSIDE it — anchor on the teardown
    // body, not on lastIndexOf alone.
    const teardownAnchor = src.indexOf('this.finishLiveTurn(liveTurn);\n        releaseSupersededTurn();');
    expect(teardownAnchor).toBeGreaterThan(-1);
    const finallyIdx = src.lastIndexOf('} finally {', teardownAnchor);
    expect(finallyIdx).toBeGreaterThan(-1);
    // the finally also carries the turn-timing commit (first-token
    // observability) ahead of the teardown calls asserted below, and the
    // auto-continue block + drain-sweep finally after them.
    const finallyBlock = src.slice(finallyIdx, teardownAnchor + 4200);
    // Same teardown set the Interrupted branch runs, inside the finally:
    expect(finallyBlock).toContain('endThinking();');
    expect(finallyBlock).toContain('resolvePendingToolRows(toolCallRefresh, pendingRows, pendingByName);');
    expect(finallyBlock).toContain('cancelStreamingRender(seg.el);');
    expect(finallyBlock).toContain("seg.el.classList.remove('streaming');");
    // Assessment card force-cancel is scoped to the superseded path — a
    // normal turn's flow must not be rewritten by the finally.
    expect(finallyBlock).toContain('if (gen !== this.generation) assessmentFlow?.cancel(');
    // The drain schedule survives any teardown throw (2026-09-27 排队事故)。
    // 2026-09-29: a pause-led final also cancels the「继续」bar when the
    // user's own held insert is about to re-enter via the round-close dispatch —
    // a manual continue click there would be a lie.
    expect(finallyBlock).toContain('if (pausedThisTurn && this.roundClose.hasHeldInsert()) this.autoContinue.cancel();');
    expect(finallyBlock).toContain('this.roundClose.scheduleDispatch();');
  });
});

// First-token latency: every hidden pre-turn wait sits between the user's send
// and the first visible token. These bounds keep that chain from growing back —
// the hidden semantic route keeps its own full budget (it must decide, not be
// truncated), while the first MCP handshake was awaited serially right before
// the model call and now overlaps the preflight.
describe('first-token preflight budgets', () => {
  const src = readSource(new URL('../chat.ts', import.meta.url));

  it('starts the first MCP handshake before the preflight and only awaits the remainder', () => {
    // The warm-up must be wired right after the agent is built (before the
    // plan/probe preflight), and the later await must use the short budget.
    const warmup = src.indexOf('MCP warm-up: kick the transport handshake off HERE');
    const awaitSite = src.indexOf("// ── Deferred init: the MCP handshake was started right after the agent");
    expect(warmup).toBeGreaterThan(-1);
    expect(awaitSite).toBeGreaterThan(warmup);
    const warmupBlock = src.slice(warmup, warmup + 900);
    expect(warmupBlock).toContain('mcpConnectPromise = this.mcpClient.connectAll()');
    const awaitBlock = src.slice(awaitSite, awaitSite + 700);
    expect(awaitBlock).toContain('if (mcpConnectPromise) {');
    expect(awaitBlock).toContain('MCP_FIRST_TURN_BUDGET_MS');
    // The 1.5s serial wait is gone for good.
    expect(src).not.toContain("1_500,\n            'MCP initialization',");
  });

  it('caps the first-turn MCP resource wait and caches AGENTS.md reads', () => {
    expect(src).toContain('const MCP_RESOURCE_FIRST_TURN_BUDGET_MS = 800;');
    expect(src).toContain('collectResourceContext({ waitMs: MCP_RESOURCE_FIRST_TURN_BUDGET_MS })');
    // Three IPC reads for AGENTS.md used to run on every single turn.
    // The cache key gained the turn's mention text (nested AGENTS.md discovery
    // depends on which paths the request names), and the entry now also carries
    // the nested sources it preloaded — a cache hit must restore them, or the
    // engine would re-inject rules the cached prompt already contains.
    expect(src).toContain('let guiConventionsCache: { at: number; workspace: string; mention: string; text: string; nested: string[] } | null = null;');
    expect(src).toContain('guiPreloadedNestedSources = guiConventionsCache.nested;');
    expect(src).toContain('const text = await readGuiConventions(ws, mention);');
  });
});

// 2026-10-31 审计 P1-4:「关闭自动续跑」必须没有任何自动续——回合内引擎
// 守卫(planContinueGuard)与轮次链(autoContinue)同闸。此前只看 guard 一个
// 条件,用户关掉设置开关后引擎仍在回合内续着走,观感就是开关撒谎。锚住
// 接线形状:两个条件任一命中都不注入 continueGuard。
describe('自动续跑开关同闸（审计 P1-4）', () => {
  const src = readFileSync(new URL('../chat.ts', import.meta.url), 'utf8');

  it('continueGuard 注入同时看 planContinueGuard 与 autoContinue', () => {
    expect(src).toContain('continueGuard: (config.planContinueGuard === false || config.autoContinue !== true)');
    expect(src).toContain(': (args) => this.planContinueGuard(args),');
  });

  it('旧的只看 guard 的单条件接线已消失', () => {
    expect(src).not.toContain('config.planContinueGuard === false ? undefined');
  });
});

// 期4 抓取后提炼层:宿主回调经 createToolAdapter 尾参注入 adapter。锚住三
// 个接线点——工厂构造(disableThinking,提炼是机械活不付暗思考首字代价)、
// prompt 同源(shared/webExtract)、注入位(构造尾参)。提炼调用链的行为
// (阈值/raw 旁路/失败回退/缓存)在 tauriToolAdapter.test.ts 钉。
describe('web 抓取后提炼层的宿主接线', () => {
  const src = readFileSync(new URL('../chat.ts', import.meta.url), 'utf8');

  it('extractSummarizerFor 用当前配置的模型且关暗思考', () => {
    expect(src).toContain('createLLMAdapter(config, { disableThinking: true })');
    expect(src).toContain('adapter.complete([{ role: \'user\', content: buildExtractPrompt(url, text) }], [], signal)');
  });

  it('回调经构造尾参注入 TauriToolAdapter', () => {
    expect(src).toContain("config.customGithubMirror ?? '', extractSummarizerFor(config));");
    expect(src).toContain("import { buildExtractPrompt } from '../shared/webExtract';");
  });
});

// 「计划必须是当着用户想出来的」（2026-09-26 用户定调）：规则出卡退出主路径，
// 思考流式可见且不套提纲，失败必须安静（上一代 LLM 预分析就死在噪音上）。
describe('plan-by-thinking flow', () => {
  const src = readFileSync(new URL('../chat.ts', import.meta.url), 'utf8');

  it('plans with a streaming model call before the plan card, not from rule steps', () => {
    // 出卡之前必须先有 planByThinking；思考完全没落地才允许规则兜底。
    // 2026-09-27 思考窗吸收：调用包在 planPreflightActive 的开/关窗里。
    const thinkingIdx = src.indexOf('thought = await this.planByThinking(chatEl, userText, userImages, needsDeliveryGate, removeThinkingCard, workOrderRegister, planEvidence);');
    expect(thinkingIdx).toBeGreaterThan(-1);
    const cardIdx = src.indexOf('showPlanCard(approvedPlan);');
    expect(cardIdx).toBeGreaterThan(thinkingIdx);
    // 模型计划优先；规则计划只活在「确认对话必须有一份具体方案」的兜底支里。
    expect(src).toContain('let planForReview: Plan | null = thought?.plan ?? null;');
    const fallbackIdx = src.indexOf('planForReview = analysis.plan ?? deriveFallbackPlan(userText);');
    expect(fallbackIdx).toBeGreaterThan(thinkingIdx);
    // 需要确认的请求不走「无卡直接开工」：确认闸门需要一个可被确认的对象，
    // 没有结构化步骤时落进上面那条兜底起步安排（否则用户说了「确认」没东西可续）。
    expect(src).toContain('} else if (thought?.narration && !needsInteractiveApproval && !effectiveIntent.requiresConfirmation) {');
  });

  it('thinking lands in the model context; both paths embed it into userPlan', () => {
    // 新会话首回合 hasHistory=false，引擎输入读不到 this.messages——思考必须
    // 原文嵌进 userPlan，「按上面那段思考开工」在首回合是指向空气的。
    // 2026-09-27 时序修正：思考押账（pendingPlanNarration），等本回合用户消息
    // 落账时插到它后面；直接 push 会让回放里思考抢在用户请求前面。
    expect(src).toContain('this.pendingPlanNarration = thought.narration;');
    expect(src).not.toContain("this.messages.push({ role: 'assistant', content: thought.narration })");
    // 计划暂停分支同样消费押账（2026-11-07 判例）：暂停快照缺叙述=当着用户
    // 流过的思考只活在 DOM，恢复会话后「为什么这么规划」无从考据，下一 send
    // 开头还会把押账作废。
    expect(src).toContain('const pendingNarration = this.takePendingPlanNarration();\n        const pauseSnapshot: Message[] = [');
    expect(src).toContain('userPlan = planThinkingContext(thought.narration, { projectBuild: needsDeliveryGate, register: workOrderRegister, unresolvedPaths: thought.plan?.unresolvedPaths });');
    // 刀 1.1：有卡路径带着定稿计划的验证清单进执行语境（迭代环最小集）。
    // 刀 6：两条路径都带分量档位（执行语境的诚实义务与交付标记教学挂在档位上）。
    expect(src).toContain('planThinkingContext(thought.narration, { projectBuild: needsDeliveryGate, hasPlanCard: true, verification: approvedPlan.verification, register: workOrderRegister, unresolvedPaths: approvedPlan.unresolvedPaths })');
    // 无卡路径跳过了 approvePlan：评估卡阶段必须同样落定，不能悬在半空。
    expect(src).toContain("assessmentFlow.setPhase('execute', '边界已确认，准备按小步策略执行…');");
  });

  it('stays quiet on failure: no failure bubble anywhere in the planning call', () => {
    const fnIdx = src.indexOf('private async planByThinking(');
    expect(fnIdx).toBeGreaterThan(-1);
    const endIdx = src.indexOf('private async answerMidrunQuestion', fnIdx);
    expect(endIdx).toBeGreaterThan(fnIdx);
    const fn = src.slice(fnIdx, endIdx);
    // 超时/网络错误静默落到底部判定——绝不复刻旧预分析的失败提示噪音。
    expect(fn).toContain('catch {');
    expect(fn).not.toContain('addStatusBubble');
    expect(fn).not.toContain('showError');
    expect(fn).toContain('PLAN_THINKING_TIMEOUT_MS');
    // 路径核对（2026-11-17）：解析时带上工作区快照的存在性判定。
    expect(fn).toContain('parsePlanJsonWithMeta(');
    expect(fn).toContain('pathExists: evidence.pathExists');
    // 思考与中止路径都要收干净计时器与转发监听。
    expect(fn).toContain('clearTimeout(timer);');
    expect(fn).toContain("removeEventListener('abort', forwardAbort);");
  });

  it('the stall watchdog treats active streaming as alive (2026-09-27 欲言又止修复)', () => {
    // burst 间停顿不是安静：看门狗必须看「流活动保鲜戳」，否则在活跃流式的
    // 停顿里弹「正在思考下一步…」、下一个事件又收掉——卡片反复闪现闪没。
    expect(src).toContain('const GAP_STREAM_QUIET_MS = 4_000;');
    expect(src).toContain('if (Date.now() - this.lastStreamActivityAt < GAP_STREAM_QUIET_MS) return;');
    // 保鲜戳由两处流循环刷新：引擎事件循环 + 规划叙述块循环。
    expect(src).toContain('private lastStreamActivityAt = 0;');
    const refreshes = src.split('this.lastStreamActivityAt = Date.now();').length - 1;
    expect(refreshes).toBe(2);
    // 引擎事件循环的第一件事就是刷新（每个事件都算活着）。
    const loopIdx = src.indexOf('for await (const event of events) {');
    expect(loopIdx).toBeGreaterThan(-1);
    const refreshIdx = src.indexOf('this.lastStreamActivityAt = Date.now();', loopIdx);
    expect(refreshIdx).toBeGreaterThan(loopIdx);
    expect(src.slice(loopIdx, refreshIdx)).not.toContain('\n\n');
  });

  it('an interrupted Completed never merges the same payload twice (2026-09-27 HVC 复测修复)', () => {
    // 引擎的中断路径先 yield Interrupted、break 之后再补一个 interrupted=true
    // 的 Completed（同一份 messages）。GUI 两个分支都会 merge——第二遍在已被
    // 第一遍改过的转录上再并一次，userTC 进两份、回合回复被顶掉（复测存档
    // [system, 叙述, userTC, userTC] 的来源）。Completed 侧必须让位。
    const completedIdx = src.indexOf("case 'Completed': {");
    expect(completedIdx).toBeGreaterThan(-1);
    const mergeIdx = src.indexOf('finalMessages = mergeTranscriptWithTurn(this.messages, completionMessages, userText, this.takePendingPlanNarration());', completedIdx);
    expect(mergeIdx).toBeGreaterThan(completedIdx);
    const guard = src.slice(Math.max(0, mergeIdx - 400), mergeIdx);
    expect(guard).toContain('!interruptedMessages');
  });

  it('the idle transition sweeps the deferred dispatch on its own (2026-09-27 排队事故第三层)', () => {
    // 派发定时器曾只在 send() finally 末尾一处装上：收尾代码任何一步先抛，
    // 排队任务就永远没人派（队列卡挂着、活再没跑）。修后两道保险都在源里：
    // setStreaming(false) 的空闲扫除 + finally 包裹的 ownsTurn 派发。
    const streamingIdx = src.indexOf('private setStreaming(v: boolean) {');
    expect(streamingIdx).toBeGreaterThan(-1);
    const body = src.slice(streamingIdx, src.indexOf('\n  }', streamingIdx));
    expect(body).toContain('if (!v) this.roundClose.scheduleDispatch();');
    // finally 兜底：ownsTurn 派发包在 try/finally 里，收尾路再怎么断都装上。
    const finallyIdx = src.indexOf('this.finishLiveTurn(liveTurn);\n        releaseSupersededTurn();');
    expect(finallyIdx).toBeGreaterThan(-1);
    const guardIdx = src.indexOf('} finally {', finallyIdx);
    expect(guardIdx).toBeGreaterThan(finallyIdx);
    const sweep = src.slice(guardIdx, src.indexOf('\n      }', guardIdx));
    expect(sweep).toContain('if (ownsTurn) {');
    expect(sweep).toContain('if (pausedThisTurn && this.roundClose.hasHeldInsert()) this.autoContinue.cancel();');
    expect(sweep).toContain('this.roundClose.scheduleDispatch();');
  });

  it('preflight absorption: the window flag wraps planByThinking and merges before the abort check (2026-09-27 排队事故)', () => {
    // 思考窗吸收的三件套：开窗在 planByThinking 前、关窗在 finally（抛了也
    // 关）、并账在 aborted 检查前（暂停路径提交的也是合并后的文本）。
    // S2 第六刀：窗开关/暂存/吸收分支住 InterjectOrchestrator——宿主侧锁窄
    // API 的调用序，吸收判据（v2 内联，七类关系封闭面）锁在编排器。
    const orch = readFileSync(new URL('../../coding-agent/interjectOrchestrator.ts', import.meta.url), 'utf8');
    const decider = readFileSync(new URL('../../coding-agent/inputDecision.ts', import.meta.url), 'utf8');
    const flagIdx = src.indexOf('this.interjectOrchestrator.openPreflightWindow();');
    expect(flagIdx).toBeGreaterThan(-1);
    const callIdx = src.indexOf('thought = await this.planByThinking(', flagIdx);
    expect(callIdx).toBeGreaterThan(flagIdx);
    const closeIdx = src.indexOf('this.interjectOrchestrator.closePreflightWindow();', callIdx);
    expect(closeIdx).toBeGreaterThan(callIdx);
    // 并账先于中止检查：keepOrDropUserBubble 提交合并文本。
    const mergeIdx = src.indexOf('userText = this.applyPreflightSupplements(userText, userImages);', closeIdx);
    expect(mergeIdx).toBeGreaterThan(closeIdx);
    const abortIdx = src.indexOf('if (this.abortController?.signal.aborted)', mergeIdx);
    expect(abortIdx).toBeGreaterThan(mergeIdx);
    // 吸收分支不吞取消/停支/续支：三闸齐备（hasDedicatedSignal 在吸收判据
    // 之前 return——点名停支/续支、整树停各有机械臂，不从吸收过）。刀 B 三
    // 值化后吸收面收成一行封闭判据：窗开着 + verdict=inline（并线=改/补当前
    // 构图）就吸收；旁答/新活照走原臂（误路由成新活就排队，绝不静默吞进
    // 思考窗——吸收集合封闭）。九类关系表 ABSORBABLE_RELATIONS 退役（反向锁）。
    const absorbIdx = orch.indexOf('this.pendingPreflightSupplements.push({ text, images });');
    expect(absorbIdx).toBeGreaterThan(-1);
    const absorbBlock = orch.slice(orch.indexOf('if (this.planPreflightActive && decision.verdict'), absorbIdx);
    expect(absorbBlock).toContain("decision.verdict === 'inline'");
    const guardAt = orch.indexOf('const hasDedicatedSignal');
    expect(guardAt).toBeGreaterThan(-1);
    expect(guardAt).toBeLessThan(absorbIdx);
    expect(orch.indexOf('ABSORBABLE_RELATIONS')).toBe(-1);
    // 退役判据不许留尸体：kind 面的旧纯函数从 inputDecision 删净。
    expect(decider.indexOf('shouldAbsorbIntoThinkingWindow')).toBe(-1);
    // 吸收回执统一一句（推倒重想的机制事实）：纠正/补充不再分家——A 刀后
    // 关系细分退役，收执随之归一（旧纠正句零回流）。
    expect(orch).toContain('已并入补充，重新规划…');
    expect(orch.indexOf('已按纠正重构思路')).toBe(-1);
    // 分类上下文带思考窗阶段：分类器得知道手头的活是"正在想"。
    expect(src).toContain('if (this.interjectOrchestrator.preflightWindowActive()) {');
  });

  it('刀 3.1 事件驱动攒批：重想在飞不掐流，收尾见暂存作废重启（2026-10-10）', () => {
    // 附-5 钉死的形状：不是 debounce 时间窗（单句插话白等一窗 = 负优化），
    // 是事件驱动——重想在飞 → 只入暂存；原思考在飞 → 照旧早掐早省。
    // 宿主纯机械：攒不攒由「有没有重想在飞」的流状态定，不判断、不计时。
    const orch = readFileSync(new URL('../../coding-agent/interjectOrchestrator.ts', import.meta.url), 'utf8');
    // ① 吸收分支的分流：攒批寄存器在场 → 不置重启请求、不掐流。
    const absorbIdx = orch.indexOf('if (this.preflightRethinkInFlight) {');
    expect(absorbIdx).toBeGreaterThan(-1);
    const batchBranch = orch.slice(absorbIdx, orch.indexOf('} else {', absorbIdx));
    expect(batchBranch).not.toContain('preflightRestartRequested = true');
    expect(batchBranch).not.toContain('abort()');
    const elseBranch = orch.slice(orch.indexOf('} else {', absorbIdx), orch.indexOf('this.deps.settleAck(ack', absorbIdx));
    expect(elseBranch).toContain('this.preflightRestartRequested = true');
    expect(elseBranch).toContain('this.preflightAbort?.abort()');
    // ② 挂号与复位：宿主并账重开时挂号；复位点齐备（字段声明 + 开窗 + 清场
    // ——新窗第一轮是原思考轮，攒批寄存器必须归零）。
    expect(orch).toContain('markPreflightRethink(): void');
    expect(orch.match(/preflightRethinkInFlight = false/g)?.length).toBe(3);
    // ③ 收尾作废：planByThinking 流完后见暂存非空——本轮请求不带它们，产出
    // 作废（气泡收走）发重启哨兵，宿主并账重开一轮一次带上全部。
    const seamIdx = src.indexOf('循环后兜底：重启请求落在流刚收尾的缝里');
    expect(seamIdx).toBeGreaterThan(-1);
    const tailCheck = src.slice(src.indexOf('if (this.interjectOrchestrator.pendingPreflightCount() > 0)', seamIdx), src.indexOf('let plan: Plan | null', seamIdx));
    expect(tailCheck).toContain('bubble?.remove()');
    expect(tailCheck).toContain("restarted: true");
    // ④ 重启循环挂号：并账重开的那一轮起算重想。
    const foldIdx = src.indexOf('userText = this.applyPreflightSupplements(userText, userImages);\n                // 刀 3.1');
    expect(foldIdx).toBeGreaterThan(-1);
    expect(src.slice(foldIdx, foldIdx + 400)).toContain('this.interjectOrchestrator.markPreflightRethink()');
  });

  it('吸收即推倒重想：重启请求掐流、思考重开、N 句 N 轮（2026-09-27 用户定调）', () => {
    // "诗句里一定要出现明月"必须在构图里，不是旧思考上后贴——吸收分支置
    // 重启请求 + 掐掉在飞的思考流；send() 的重启循环见暂存非空/哨兵就并账
    // 重开；用户主动停的优先级永远高于重启（回合信号断 = 不重启）。
    // S2 第六刀：置位/掐流面住 InterjectOrchestrator；宿主侧的重启循环经窄
    // API（wasPreflightRestarted/clearPreflightRestart/endPreflightThought）。
    const orch = readFileSync(new URL('../../coding-agent/interjectOrchestrator.ts', import.meta.url), 'utf8');
    const absorbIdx = orch.indexOf('this.preflightRestartRequested = true;');
    expect(absorbIdx).toBeGreaterThan(-1);
    const abortCallIdx = orch.indexOf('this.preflightAbort?.abort();', absorbIdx);
    expect(abortCallIdx).toBeGreaterThan(absorbIdx);
    // 吸收回执走系统腔（无 agent 拟人），不再输出固定拟人话术；三值契约后
    // 纠正/补充收执归一句（旧纠正句零回流）。
    expect(orch).toContain('已并入补充，重新规划…');
    expect(orch.indexOf('已按纠正重构思路')).toBe(-1);
    // planByThinking 侧：流句柄挂上寄存器（beginPreflightThought）；每轮开局
    // 清掉上一轮的重启请求（残留会把新控制器的超时误认成重启）。
    const fnIdx = src.indexOf('private async planByThinking(');
    const acIdx = src.indexOf('this.interjectOrchestrator.beginPreflightThought(ac);', fnIdx);
    expect(acIdx).toBeGreaterThan(fnIdx);
    expect(orch.slice(orch.indexOf('beginPreflightThought('))).toContain('this.preflightRestartRequested = false;');
    // 循环内重启检查排在回合中止检查之后：用户的停永远赢过重启。
    const turnAbortIdx = src.indexOf('if (this.abortController?.signal.aborted) break;', acIdx);
    const restartIdx = src.indexOf('if (ac.signal.aborted && this.interjectOrchestrator.wasPreflightRestarted() && !this.abortController?.signal.aborted)', turnAbortIdx);
    expect(restartIdx).toBeGreaterThan(turnAbortIdx);
    // 推倒的思考整体作废：气泡收走、已想内容清空，restart 哨兵交回 send()。
    const discardIdx = src.indexOf('bubble?.remove();', restartIdx);
    expect(discardIdx).toBeGreaterThan(-1);
    expect(src.slice(restartIdx, discardIdx)).toContain('this.interjectOrchestrator.clearPreflightRestart();');
    expect(src).toContain('return { narration: \'\', plan: null, restarted: true };');
    // 句柄用完即摘：不再有悬挂的在飞把手。
    expect(src.slice(acIdx).indexOf('this.interjectOrchestrator.endPreflightThought();')).toBeGreaterThan(-1);
    // 重启循环：暂存非空或哨兵在场就并账重开一轮，窗跨整段循环不关。
    const loopIdx = src.indexOf('if ((this.interjectOrchestrator.pendingPreflightCount() > 0 || thought?.restarted) && thought !== null) {');
    expect(loopIdx).toBeGreaterThan(-1);
    expect(src.slice(loopIdx, src.indexOf('} finally {', loopIdx))).toContain('continue;');
    // 分类调用就是四参一条路：时机×内容的判断全在裁决器，协调器不再收
    // 任何窗口开关（2026-09-28 用户定调——决策不看关键词）。
    const decideIdx = orch.indexOf('this.deps.decider.decide(');
    expect(decideIdx).toBeGreaterThan(-1);
    const decideCall = orch.slice(decideIdx, orch.indexOf(');', decideIdx));
    expect(decideCall).not.toContain('inThoughtWindow');
    // 裁决走关暗推理的适配器（2026-09-28 实测）：bigmodel 上开着思考首字 8–28s、
    // 极端 90s，而生产的裁决预算只有 8s——不关的话判定整批落到字面安全网，
    // 「时机×内容」这一步就没了。与规划路径同款（planLlm）。档位选择是宿主
    // 读数缝（decideLlm）——判据锁在宿主绑定上。
    expect(src).toContain('decideLlm: () => this.judgeLlm ?? this.turnLlm ?? null');
    // 刀 4.2 判例轻档：phaseModels.judge 配了轻模型时裁决缝整体换轻模型
    // （插话分类/聚焦点名同走 decideLlm 缝），没配保持主模型 + 关暗思考。
    expect(src).toMatch(/const judgeModel = judgeModelFor\(config\.phaseModels, config\.model\);/);
    // 第 6 期：disableThinking 只在 GLM 端真关思考，别的 provider 会回落
    // reasoning_effort 的 medium——判例/路由必须再显式压一档到 low，否则这
    // 一跳照样吃掉 8s 路由预算。两条分支共用同一 lightOpts（单一来源）。
    expect(src).toMatch(/const lightOpts = \{ disableThinking: true, reasoningEffort: 'low' \} as const;/);
    expect(src).toMatch(/this\.judgeLlm = judgeModel\s*\?\s*createLLMAdapter\(\{ \.\.\.config, model: judgeModel \}, lightOpts\)\s*:\s*createLLMAdapter\(config, lightOpts\);/);
    // 预判层退役（2026-11-06）：思考档由形态判据落定——寒暄形状（短输入/
    // 无代码/无 URL/历史无工具活动）轻档，其余主档；「不确定就当复杂」。
    expect(src).toMatch(/const lightTurn = chatTurn \|\| isLightShapedTurn\(turnShape\(userText\), forcedMode, historyHadToolUse\);/);
    // 嘴/手分开（刀 B 细化 1）：主流 THINK 流适配器经 wrapThinkStream 包一层
    // （进流 +1 / finally -1）——isThinkingStreamActive 读这个计数，插话直投
    // 后要不要掐流重入就靠它。裸 createLLMAdapter 会让重入判据永远读到假。
    const llmIdx = src.indexOf('const llm = this.wrapThinkStream(createLLMAdapter(config, {');
    expect(llmIdx).toBeGreaterThan(-1);
    const llmBlock = src.slice(llmIdx, src.indexOf('}));', llmIdx) + 4);
    expect(llmBlock).toContain('...(lightTurn ? lightOpts : {})');
    // P1-c：主回合的流必须带当前会话 id，Rust 侧才能写崩溃打捞 journal。
    expect(llmBlock).toContain('journalSessionId: sendSessionId');
    // 2026-10-31「子agent路线被宿主中断」判例：wrapThinkStream 的实例整条
    // 传给 CodingAgent → SubagentOrchestrator，子 agent 的 THINK 流也进同一
    // 计数——3 支在飞时 depth 恒 >0,inline 直投的 abortReenter 会把在飞支
    // 的 parentSignal 全体 abort 成 tree-cancel。委派在飞时「嘴」读数失真，
    // 必须一律不打断（话已入 steerBus，下一 THINK 边界消化）。
    expect(src).toMatch(/isThinkingStreamActive: \(\) => this\.thinkStreamDepth > 0 && !this\.hasDelegationInFlight\(\),/);
    // 预判层退役（2026-11-06）：回合前的路由 LLM 调用整体撤出——曾经的判例
    // （路由绑关思考适配器；2026-10-14 glm 暗思考开首字 10.9–35.1s 撞 12s
    // 超时帽、判定由延迟抽签）随路由一起退役。judgeLlm 只剩插话裁决一个
    // 消费方；回合 workflow 编译是同步机械步骤，零判定调用。
    expect(src).not.toMatch(/decideTurnRoute|startTurnRoute/);
    expect(src).toMatch(/const turnRoute = compileTurnRoute\(routePrefetch, \{/);
    // 裁决器看得见"此刻在思考"与思考最新说到哪：时机证据随上下文过河
    // （v2 三要素投影的 outputGist 节——阶段行 + 思考叙述尾都在那里）。
    expect(src).toContain("gistParts.push('当前状态：模型正在思考这个任务的规划、还未开始执行——此刻纠正事实或补充约束会并进请求重新思考')");
    expect(src).toContain('gistParts.push(`思考最新说到：……${narrationTail}`)');
    expect(src).toContain('思考最新说到：');
  });

  it('every ack discard path settles the ledger — no ghost rows in replays (2026-09-27 排队事故)', () => {
    // ack 行机制退役后，discardAckRow 的职责 = 收走 clarify 占位收执气泡；
    // 摘除本体只在 helper 里——其他任何路径直接 parentElement.remove() 引用
    // 匣里的气泡，都会让占位漏网（回放与实况不一致）。
    const helperIdx = src.indexOf('private discardAckRow(ack: InterjectEchoRef | null): void {');
    expect(helperIdx).toBeGreaterThan(-1);
    // helper 自身那一处 remove 是实现本体；除此之外不允许再出现直接摘除。
    const withoutHelper = src.slice(0, helperIdx) + src.slice(src.indexOf('\n  }', helperIdx));
    expect(withoutHelper.includes('ack?.receiptBubble?.parentElement?.remove()')).toBe(false);
  });
});

// 委派记账的接线守卫（2026-10-07 审计取证）。
// T1 的 `delegations[]` 只在观测层知道「哪些工具名是角色」时才写，而那个判断由
// CodingAgent 构造函数从 `config.observability` 装上去。GUI 一直没传这个键，
// `config.observability?.setDelegationRolePredicate(...)` 于是整体静默 no-op——
// 真机 32 条 agent_run 记录里 delegations 出现 0 次，成本视图（T4）永远读空、
// 13.2 试用制没有结局可裁。丢这个键的代价是**零报错**：没有这条守卫，下次重构
// 配置字面量时它会再丢一次，而下一次同样要等真机数据才发现。
describe('delegation accounting wiring', () => {
  it('the CodingAgent config the GUI builds carries the observability singleton', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    expect(src).toContain("import { promptObservability } from '../shared/promptObservability'");
    // 边界用构造行与构造后紧邻的赋值行夹住：不数括号，也不依赖配置项的顺序。
    const start = src.indexOf('const codingAgent = new CodingAgent({');
    const end = src.indexOf('this.codingAgentRef = codingAgent;');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const wiring = src.slice(start, end);
    expect(wiring).toMatch(/^\s*observability: promptObservability,$/m);
    // 传的必须是那个全局单例（sink 挂在它身上），不是每轮新建的实例——
    // 后者会让记账离开 JSONL，磁盘上照样一条没有。
    expect(src.split('observability: promptObservability').length - 1).toBe(1);
  });
});

// 刀 7（2026-10-12）：反问-答复断点的会话级档位携带。GUI 真机判例：spike 任务
// 模型反问澄清，答复回合无信号重判回落 production，按全量分量跑（headless
// 真浏览器 9 项验证）。裁决逻辑在 register.ts（行为测试在那边）；这里守接线
// 面形状——回合裁决走 resolver、档位进 turnTimings 诊断（气泡已撤后唯一
// 可观察面）、activePlanRegister 生命周期不动。
describe('work-order register resolution wiring (刀 7)', () => {
  it('judgment site goes through resolveWorkOrderRegister with the clarification carry inputs', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    expect(src).toContain('const workOrderResolution = resolveWorkOrderRegister({');
    expect(src).toContain('activeRegister: this.activePlanRegister,');
    // 上一条 assistant 终稿喂给裁决（问句收尾 = 球在用户手里）。
    expect(src).toContain("[...this.messages].reverse().find((m) => m.role === 'assistant')?.content ?? null");
    expect(src).toContain('continuingPlan,');
    expect(src).toContain('planPauseRequested,');
    const judgmentIdx = src.indexOf('const workOrderResolution = resolveWorkOrderRegister({');
    expect(judgmentIdx).toBeGreaterThan(-1);
    // 旧的行内三元判定不许残存（残存 = 两处判定面，继承形同虚设）。
    expect(src).not.toContain('? this.activePlanRegister\n        : detectWorkOrderRegister(userText).register;');
  });

  it('resolved register lands in turnTiming diagnostics and the active-register slot', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    expect(src).toContain('turnTiming.workOrderRegister = workOrderRegister;');
    expect(src).toContain('setActiveWorkOrderRegister(workOrderRegister);');
    expect(src).toContain('if (!continuingPlan && !planPauseRequested) this.activePlanRegister = workOrderRegister;');
  });
});

// 刀 8（2026-10-12 晚）：轻轮次思考 ghost 撤除（发现 #6 割裂感）。真机判例：
// 「1+1 等于几」的显示是 气泡 →「思考完成 · 6s」块 →「2。」——一句话思考撑一个
// 块头，夹在问答中间读作打断。裁定与空思考 ghost 撤除、回执气泡撤除同源
// （内部认定不外显）：短思考直答轮撤卡不留尸，工作轮（工具/计划/评估在场）
// 一律留卡。逻辑在 DOM 组件里，测试守接线形状；行为面 GUI 真机验收。
describe('light-turn thinking ghost suppression wiring (刀 8)', () => {
  it('suppression lives only in the answer mode of endThinking, behind work-turn guards', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // endThinking 分两态：'answer'（首个答案 token，唯一可撤时刻）与
    // 'handoff'（工具行/计划卡接管的时刻，永远 finalize 留卡）。
    expect(src).toContain("const endThinking = (mode: 'answer' | 'handoff' = 'handoff')");
    expect(src).toContain("endThinking('answer')");
    // 护栏四件套：阈值 + 无工具活动 + 无计划卡 + 无评估流。
    expect(src).toContain('const LIGHT_TURN_THINKING_CHARS = 600;');
    expect(src).toContain('mode === \'answer\'');
    // 展示开关联动（2026-10-30 用户指令）：「显示思考过程」开着时护栏停用
    // ——思考已流式展示，答案一到整卡蒸发读作内容丢失。
    expect(src).toContain('&& !showThinkingEnabled');
    expect(src).toContain('!turnToolActivity');
    expect(src).toContain('!planCard');
    expect(src).toContain('!assessmentFlow');
    // 工具行唯一入口置位回合活动标志（委派行同走此路）。
    expect(src).toContain('let turnToolActivity = false;');
    expect(src.match(/const appendToolRow = [\s\S]{0,200}turnToolActivity = true;/)).not.toBeNull();
    // planCard 必须住 try 块外（endThinking 闭包可及）——声明在 try 之前，
    // planProgress 仍在 try 内。
    const declIdx = src.indexOf('let planCard: PlanCardHandle | null = null as PlanCardHandle | null;');
    const tryIdx = src.indexOf('    try {', declIdx);
    expect(declIdx).toBeGreaterThan(-1);
    expect(tryIdx).toBeGreaterThan(declIdx);
    expect(src.indexOf('let planProgress', tryIdx)).toBeGreaterThan(-1);
  });
});

// 思考过程展示开关（2026-10-30 用户指令）：默认开（始终显示）；关=只藏推理
// 文本，持久化与状态通知保留。守接线形状：DOM 缓冲拦截、持久化不拦、
// textEl 恒空形态下的 phase-push 防爆、零内容撤卡天然生效。
describe('showThinking toggle wiring (2026-10-30)', () => {
  const src = readSource(new URL('../chat.ts', import.meta.url));

  it('default on, buffered DOM write gated, persistence untouched', () => {
    expect(src).toContain('const showThinkingEnabled = (loadConfig()?.showThinking ?? true) !== false;');
    // ReasoningDelta 里持久化在拦截点之前完成（关闭时 session.json/重放仍可见）。
    const persist = src.indexOf('thinkingPhases[thinkingPhases.length - 1].text += content;');
    const gate = src.indexOf('if (showThinkingEnabled) {\n              thinkingPending += content;');
    expect(persist).toBeGreaterThan(-1);
    expect(gate).toBeGreaterThan(persist);
  });

  it('phase-push guard excludes the always-empty textEl form when hidden', () => {
    // 展示关闭时 textEl/thinkingPending 恒空，旧判据恒真 = 每个 delta push
    // 一个新 phase（持久化爆炸）。
    expect(src).toContain('(showThinkingEnabled && thinkingCard.textEl.textContent === \'\' && !thinkingPending)');
  });
});

// 刀 9（2026-10-12 深夜）：产物形态信号（刀 6 立项偏差②补课）。真机判例：
// 「我让 pure 做 ppt」无措辞信号 → production → 全量交付闸 + 「已建立任务契约」
// 气泡 + 质量门禁全套伺候一份 PPT（用户原话「做完了还要校验，质量，验收之类的，
// 为什么这么麻烦」）。判定器信号收演示文稿族（register.ts，行为面那里测）；
// 这里守宿主切面：任务契约只随 production 建、轻档发现面不外显。行为面 GUI
// 真机验收。
describe('artifact-shape register wiring (刀 9)', () => {
  it('task contract is built only on the production register', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 探针照跑（grounding），契约按档位条件构建——轻档 taskContract 保持
    // undefined，下游折叠与气泡守卫自然跳过。
    expect(src).toContain("if (workOrderRegister === 'production') {");
    expect(src).toContain('taskContract = buildTaskContract(userText, workspaceProfile);');
  });

  it('probe findings stay silent on light registers', () => {
    const src = readSource(new URL('../chat.ts', import.meta.url));
    // 降级警告（无工具）保留在轻档免显之前——诚实警告不分档。
    const warnIdx = src.indexOf('probeFindingsReported = true;\n          this.addStatusBubble(');
    const lightIdx = src.indexOf("if (workOrderRegister !== 'production') {");
    expect(warnIdx).toBeGreaterThan(-1);
    expect(lightIdx).toBeGreaterThan(warnIdx);
    // 免显块先置位再返回（不重入），契约气泡行仍在免显块之后（production 路径不残缺）。
    expect(src.slice(lightIdx, lightIdx + 200)).toContain('probeFindingsReported = true;');
    expect(src).toContain('已建立任务契约：');
  });
});

// ── 思考档：形态判据（预判层退役 2026-11-06）─────────────────────────────
// 没有路由裁决了——寒暄形状（短输入、无代码块、无 URL、历史无工具活动）
// 轻档，其余一律主档：不确定就当复杂。降多了会把工作活做轻（第一跳质量降），
// 降少了寒暄慢一两秒——判据的保守方向永远是主档。
describe('isLightShapedTurn（形态 → 思考档）', () => {
  it('寒暄形状轻档，工作形状保持主档', () => {
    expect(isLightShapedTurn(turnShape('你好'), undefined, false)).toBe(true);
    expect(isLightShapedTurn(turnShape('今天天气怎么样'), undefined, false)).toBe(true);
    expect(isLightShapedTurn(turnShape('把 src/ui/scrollPin.ts 里的自动滚动改成按块触发，改用 IntersectionObserver。'), undefined, false)).toBe(false);
  });

  it('带代码块或 URL 的短输入也不轻档', () => {
    expect(isLightShapedTurn(turnShape('```ts\nconst a = 1;\n```'), undefined, false)).toBe(false);
    expect(isLightShapedTurn(turnShape('看看 https://example.com'), undefined, false)).toBe(false);
  });

  it('短小的中文工程请求保持主档（没有路径/URL 不是寒暄的理由）', () => {
    // 首轮最需要思考档：这里降成 low，计划与第一跳都会变浅，而且用户看不到
    // 任何提示。工作动词命中即留主档；寒暄仍然轻档。
    expect(isLightShapedTurn(turnShape('修复登录超时并补回归测试'), undefined, false)).toBe(false);
    expect(isLightShapedTurn(turnShape('实现一个撤销栈'), undefined, false)).toBe(false);
    expect(isLightShapedTurn(turnShape('登录一直白屏'), undefined, false)).toBe(false);
    expect(isLightShapedTurn(turnShape('你好'), undefined, false)).toBe(true);
  });

  it('历史里有工具活动的会话永不轻档（干过活的会话=工作会话）', () => {
    expect(isLightShapedTurn(turnShape('继续'), undefined, true)).toBe(false);
    expect(isLightShapedTurn(turnShape('好的'), undefined, true)).toBe(false);
  });

  it('用户明令 plan/build 时永远留主档（形态判定不覆盖用户意图）', () => {
    expect(isLightShapedTurn(turnShape('你好'), 'plan', false)).toBe(false);
    expect(isLightShapedTurn(turnShape('你好'), 'build', false)).toBe(false);
  });
});

// B4 委派结账守卫（2026-10-16 整体审计）：「子代理的 token 没进会话总账」全靠一句
// merge 撑着，删掉它不会有任何报错——下次真机只表现为「扇出越多、总账越偏低」，
// 极难归因。这与 verify-delegation-accounting 记的是同一个教训：丢这种约定零报错，
// 所以用断言钉住，而不是靠代码注释。
describe('委派结账守卫（B4）', () => {
  const src = readSource(new URL('../chat.ts', import.meta.url));

  it('chat.ts 从 usage 引入 readDelegationUsage，且只有一处取用处', () => {
    expect(src).toContain("import { mergeTokenUsage, readDelegationUsage } from '../shared/usage';");
    expect(src.split('readDelegationUsage(').length - 1).toBe(1);
  });

  it('委派工具结果落地时把它的用量并进会话总账（否则每次扇出少算一份）', () => {
    expect(src).toContain('this.sessionStats.usage = mergeTokenUsage(this.sessionStats.usage, delegationUsage)');
    // 旧口径（父引擎那次 Completed 的 payload.usage）仍在——两处都在才叫「总账」。
    expect(src).toContain('this.sessionStats.usage = mergeTokenUsage(this.sessionStats.usage, event.payload.usage)');
  });
});

// 呈现纪律（2026-10-30 用户定调）：传输过程不上屏——retrying/failover 是
// pure 内部动作，静默自愈，用户只看结果；connected 是正向信号保留。旧
// 「长静默歼灭」文案族退役；真话只在所有路试尽后的最终呈现（诊断/Interrupted）
// 里说，遥测（transport_status 影子记账）保留供事后取证。
describe('传输层静默自愈（呈现纪律）', () => {
  const src = readSource(new URL('../chat.ts', import.meta.url));

  it('过程文案退役：retrying/failover 不再上屏，connected 保留', () => {
    expect(src).toContain("case 'TransportStatus':");
    // 负向锚：旧过程文案族不许回归。
    expect(src).not.toContain('连接不太顺，正在重试');
    expect(src).not.toContain('这条路不通，换条线路再试');
    expect(src).not.toContain('线路还是不稳，又换了一条');
    expect(src).not.toContain('FAILOVER_NOTICE_MIN_MS');
    // 正向锚：connected 带重试语境（2026-11-01：不带语境的「已连上」被读作
    // 每轮无来由的等待）与遥测影子记账都在。
    expect(src).toContain('链路抖了一下，重试后已连上');
    expect(src).toContain('首选链路不通，已换备用路连上');
    expect(src).toContain("type: 'transport_status'");
    expect(src).toContain("stage === 'connected'");
  });

  it('首字静默时主动探测网络，探测失败才改写等待卡（真话+继续换路，不踢皮球）', () => {
    // 2026-10-30 判例：真断网时「暂未发现请求失败」是误导——用与真实请求
    // 同构的 test_llm_connection 在 hint 时刻探测，失败把诊断写上等待卡。
    expect(src).toContain('scheduleNetDiagnosis(card, hintAfterMs);');
    expect(src).toContain("core.invoke('test_llm_connection'");
    // 真话纪律：说已试的路与真因，说 pure 会继续尝试；不说「检查网络或代理」。
    expect(src).toContain('连接有困难——');
    expect(src).toContain('pure 会继续尝试换路');
    expect(src).not.toContain('检查网络或代理后重试');
    // 探测通过 = 服务可达，「模型在思考」仍是诚实文案，不改写；404 降级
    //（端点不暴露 /models，如火山 Agent Plan 专属网关）同样不改写——此刻
    // 聊天流量正走同一端点正常返回，报「连接有困难」是撒谎。
    expect(src).toContain('if (probe.ok || probe.degraded) return;');
    // 每轮至多一次；诊断晚到原地改写由 thinkingCard 侧负责。
    expect(src).toContain('let netDiagnosisDone = false;');
  });

  it('failover 事件落学习表：首选路失败只有这里能记到（救场成功不走 catch）', () => {
    expect(src).toContain('onPrimaryFailure: () => {');
    expect(src).toContain("recordNetOutcome(baseURL, llmProxy.proxyUrl ? 'proxy' : 'direct', false, Date.now());");
  });

  it('代理健康探测调度：启动循环 + 真实撞墙及时重探（期2 路由脑）', () => {
    // 启动即开常态探测循环（幂等，多会话共享一份）。
    expect(src).toContain('startProxyProbeLoop();');
    // 真实请求撞 proxy 路 → 及时重探（30s 节流在 proxyProbe 侧），别等 5 分钟。
    expect(src).toContain("if (!outcome.ok && outcome.route === 'proxy') notifyProxyFailure();");
    expect(src).toContain('if (llmProxy.proxyUrl) notifyProxyFailure();');
    // 对话内零打扰：探测模块的结论只进设置页，chat 不消费快照。
    expect(src).not.toContain('proxyHealthSnapshot');
  });

  it('状态开卡遵守与看门狗同款的静默守卫（工具行在场上时不开卡）', () => {
    expect(src).toContain('const { stage, attempt, maxAttempts, waitMs } = event.payload;');
    expect(src).toContain("if (!thinkingCard && pendingRows.size === 0 && pendingByName.size === 0) {");
  });

  it('压缩摘要的起点翻牌（start 才翻，done 不需要话）', () => {
    expect(src).toContain("case 'ContextCompactRetry':");
    // attempt 0（主动软压缩，秒级）与 attempt≥1（被动压缩，真要跑 60s 摘要）
    // 轻重分开：把重话留给真慢的那条路径。
    expect(src).toContain('上下文用得比较多，正在腾挪空间（清旧工具结果、归拢历史），马上继续…');
    expect(src).toContain('上下文快到顶了，正在压缩历史（含一次摘要，可能要一两分钟）');
    expect(src).toContain("if (event.payload.stage === 'start') {");
    // 主动预压缩（attempt 0）可能在没有任何卡的中途发生——start 必须自己在
    // 看门狗同款守卫下开卡，否则 60s 摘要静默又被读成卡死。
    const caseSrc = src.slice(src.indexOf("case 'ContextCompactRetry':"));
    const block = caseSrc.slice(0, caseSrc.indexOf('break;'));
    expect(block).toContain('if (!thinkingCard && pendingRows.size === 0 && pendingByName.size === 0) {');
  });

  it('4k 级窗口把“装不下系统提示词”如实说在前面，而不是静默降级（2026-12-10）', () => {
    // 装配层只能裁掉可选段；用户看到的却是模型“不守规则”。提示接在
    // assembly.budget 之后、每会话一次，并带上窗口与已用预算两个数字。
    expect(src).toContain('SMALL_WINDOW_NOTICE_TOKENS');
    expect(src).toContain('windowTokens <= SMALL_WINDOW_NOTICE_TOKENS');
    expect(src).toContain('assembly.budget.overBudget');
    expect(src).toContain("t('chat.budget.windowTooSmall'");
    expect(src).toContain("this.smallWindowNoticeShown = true;");
  });
});

// 流式偶发中断三修(2026-10-18):事件循环过去没有 per-event 隔离,任何一条
// 事件的处理异常都会炸穿 for-await、把整个回合打进错误 catch——长文本渲染
// 打个嗝,正在流的回复就断在半句。这里钉住隔离结构与「取消是控制流不是意外」
// 的放行语义;删掉它们不会报错,只会退回一条异常杀一轮的死法。
describe('事件循环 per-event 隔离(单事件异常不杀回合)', () => {
  const src = readSource(new URL('../chat.ts', import.meta.url));

  it('for-await 事件体包 try,异常只丢事件、回合继续', () => {
    const loop = src.indexOf('for await (const event of events) {');
    expect(loop).toBeGreaterThan(-1);
    const body = src.slice(loop, loop + 1600);
    expect(body).toContain('try {');
    expect(body).toContain('switch (event.type) {');
  });

  it('catch 放行取消/接管(控制流),只吞意外异常并留痕', () => {
    const handler = src.indexOf('[turn] ${event.type} handler failed');
    expect(handler).toBeGreaterThan(-1);
    const catchHead = src.slice(src.indexOf('} catch (err) {', handler - 2000), handler + 120);
    expect(catchHead).toContain('if (gen !== this.generation || turnController.signal.aborted) throw err;');
    expect(catchHead).toContain('console.error(');
  });
});

// salvage 兜底回归（2026-12-25 审计）：中途事件异常不能改写 this.messages
// 或提前结算（否则迟到的 Completed 会重复 user/partial、双写落定）；只有
// 终态事件被吞掉才在循环结束后用局部快照补写盘，正常收尾分支不重复提交。
describe('事件处理器异常 salvage 兜底（不污染转录、不双写落定）', () => {
  const src = readSource(new URL('../chat.ts', import.meta.url));

  it('per-event catch 只记终态丢失，不写 this.messages / 不提前 commit/persist', () => {
    const handler = src.indexOf('[turn] ${event.type} handler failed');
    const catchStart = src.lastIndexOf('} catch (err) {', handler);
    const catchBody = src.slice(catchStart, catchStart + 1000).replace(/\/\/.*$/gm, '');
    expect(catchBody).toContain("event.type === 'Completed' || event.type === 'Interrupted'");
    expect(catchBody).toContain('droppedTerminalEvent = event.type');
    expect(catchBody).not.toContain('this.messages');
    expect(catchBody).not.toContain('commitTurnSettled');
    expect(catchBody).not.toContain('persistSession');
    expect(catchBody).not.toContain('salvagePersisted');
  });

  it('终态 salvage 在循环结束后只落盘局部快照，不改写 this.messages', () => {
    const gate = src.indexOf('if (droppedTerminalEvent && finalMessages.length === 0 && gen === this.generation)');
    expect(gate).toBeGreaterThan(-1);
    const block = src.slice(gate, gate + 1800);
    expect(block).toContain('const snapshot = limitMessageHistory(salvageSnapshot);');
    expect(block).not.toContain('this.messages =');
    expect(block).toContain('await this.persistSession(\n              snapshot,');
    expect(block).not.toContain('commitTurnSettled');
  });

  it('正常收尾分支检查 turnSettledCommitted，避免 Completed 抛错后重复提交/落盘', () => {
    const persistGate = src.indexOf('if (finalMessages.length > 0 && gen === this.generation) {');
    expect(persistGate).toBeGreaterThan(-1);
    const block = src.slice(persistGate, persistGate + 1600);
    expect(block).toContain('if (!turnSettledCommitted) {');
    expect(block).toContain('this.commitTurnSettled(turnStartMs, turnTiming, turnLogCursor);');
    // 终态事件丢失时正常分支不重复写（finalMessages 为空走 salvage）。
    expect(block).toContain('await this.persistSession(');
  });
});

// 会话切换必须同步模型显示链（2026-11-06 真机判例）：每个会话有自己的模型
// （多窗口隔离），切回旧会话时 composer 下拉/侧栏徽章若不重读当前会话的实
// 际模型，显示的就是上个会话或全局默认的选择——用户拿着 A 会话的 poolside
// 以为在测 B 会话选的 xingchen，「答非所问」的真凶是显示与实跑脱节。
describe('会话切换同步模型显示链(main.ts onSessionIdChanged)', () => {
  const mainSrc = readSource(new URL('../main.ts', import.meta.url));

  it('onSessionIdChanged 回调重填模型下拉与侧栏徽章', () => {
    const head = mainSrc.indexOf('chat.onSessionIdChanged');
    expect(head).toBeGreaterThan(-1);
    const cb = mainSrc.slice(head, head + 700);
    expect(cb).toContain('populateComposerSelects()');
    expect(cb).toContain('updateSidebarModel()');
  });

  it('显示链读数以会话级覆盖优先(effectiveModelConfig)', () => {
    expect(mainSrc).toContain('const override = chat.activeSessionModel();');
    expect(mainSrc).toContain('if (!base || !override) return base;');
  });
});

// 修复轮升档（2026-11-20）：交付验证失败后的修复回合单独用 high 思考档，
// 正常回合仍按模型行设置跑；适配器构造失败要退回主适配器，不能因升档失败
// 断掉修复。
describe('交付修复轮思考升档', () => {
  const src = readSource(new URL('../chat.ts', import.meta.url));

  it('单独构造 high 适配器并作为 llmOverride 传给 continueTurn', () => {
    expect(src).toContain("createLLMAdapter(config, { reasoningEffort: 'high' })");
    expect(src).toContain('true, repairLlm)');
  });

  it('构造失败时退回主适配器', () => {
    const head = src.indexOf("createLLMAdapter(config, { reasoningEffort: 'high' })");
    const body = src.slice(head - 400, head + 600);
    expect(body).toContain('let repairLlm: LLMAdapter | undefined;');
    expect(body).toContain('catch (err)');
    expect(body).toContain('沿用主适配器');
  });
});

describe('mcpContentText：MCP 工具结果的可读正文', () => {
  it('取 content 里的 text part，多段用换行拼接', () => {
    expect(mcpContentText({ content: [{ type: 'text', text: '第一段' }, { type: 'text', text: '第二段' }] })).toBe('第一段\n第二段');
  });

  it('resource part 取它内嵌的 text', () => {
    expect(mcpContentText({ content: [{ type: 'resource', resource: { uri: 'file:///a', text: '资源正文' } }] })).toBe('资源正文');
  });

  it('没有 content 时退回 JSON，而不是 [object Object]', () => {
    const out = mcpContentText({ version: '1.4.0', ok: true });
    expect(out).toBe('{"version":"1.4.0","ok":true}');
    expect(out).not.toBe('[object Object]');
  });

  it('content 里没有可用文本时同样退回 JSON', () => {
    expect(mcpContentText({ content: [{ type: 'image', data: 'AAA' }] })).toBe('{"content":[{"type":"image","data":"AAA"}]}');
  });
});

describe('REFLECT 后台适配器轻档（2026-12-26 真机反思长思考判例）', () => {
  const src = readFileSync(new URL('../chat.ts', import.meta.url), 'utf8');
  it('始终建 REFLECT 轻档适配器：关思考 + 低档推理 + 短输出上限', () => {
    expect(src).toMatch(/phaseAdapters\.set\('REFLECT', createLLMAdapter\(/);
    expect(src).toMatch(/disableThinking: true, reasoningEffort: 'low', maxTokens: REFLECTION_MAX_TOKENS/);
    expect(src).toContain("import { REFLECTION_MAX_TOKENS } from '../harness/LessonReflector';");
  });
});
