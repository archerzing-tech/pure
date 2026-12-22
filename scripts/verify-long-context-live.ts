// scripts/verify-long-context-live.ts
// 真机案例：长上下文压缩 / 预填充守卫的本机 GUI 端到端验证（2026-12-22）。
//
// 背景：149 轮、累计输入 16.3M token 的会话在 3m 首块超时上停机。修复包括
// 主动压缩改按「有效窗口上限」排线（上下文过半就把旧大输出头尾裁剪、85% 主动
// 压缩）、首块超时救援按载荷一半收缩、估算器按字符类计（JSON 不再低估）。
// 单元测试只证明接线；这个案例用本机安装的 GUI 二进制 + 真实端点跑一个大任务，
// 看三件事是否真发生在会话产物里：
//   ① 旧工具结果被清理/摘要（stats.json 的 compactions 或消息里的清理标记）
//   ② 没有首块超时停机
//   ③ 会话产物完整：answer.txt 写齐全部 code，最终回答带 CASE-DONE
// 估算器与 provider 的比值不在这里判（会话产物没有逐轮 usage，只能看 transcript
// 事件，而事件不是每一发都在）；那个读数由 scripts/verify-prefill-guard.ts 取。
//
// 做法：WebView2 远程调试口（CDP）驱动 `pure-app.exe`——和 verify-gui-perf 同
// 一套管道。点击「新对话」拿到会话 id → 在它的应用临时工作区生成 12 个大 JSON
// 文件（每个 read_file 头部切片 ≈ 32k 字符）→ 发一个只读文件的任务 → 轮询
// ~/.pure/sessions/<id>/ 的会话产物。
//
// 用法：
//   bun run verify:long-context-live -- [--app <path>] [--port 9333]
//     [--files 12] [--timeout 600000]
// 默认 app 是 Windows 本机安装位 D:/applications/pure/pure-app.exe；端口已有
// 带调试口的实例时直接复用（脚本不负责关它）。
//
// 退出码：0 = 三项判定都通过；1 = 有判定失败或超时；2 = 参数/装配错误。

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { estimateMessageTokens } from '../src/shared/tokenEstimate';

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const next = argv[i + 1];
  return next && !next.startsWith('--') ? next : '';
};
const num = (name: string, fallback: number): number => {
  const raw = flag(name);
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) { console.error(`${name} 需要正数`); process.exit(2); }
  return Math.floor(n);
};
const APP = flag('--app') || process.env.PURE_APP || 'D:/applications/pure/pure-app.exe';
const PORT = num('--port', 9333);
const FILE_COUNT = num('--files', 12);
const TIMEOUT_MS = num('--timeout', 600_000);
const FINAL_MARK = 'CASE-DONE';

const HOME = homedir();
const SESSIONS_ROOT = join(HOME, '.pure', 'sessions');
const WORKSPACE_ROOT = join(HOME, '.pure', 'workspace');
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ── CDP ────────────────────────────────────────────────────────────────
interface Cdp {
  evaluate<T = unknown>(expression: string): Promise<T>;
  close(): void;
}
async function waitForPage(port: number, timeoutMs: number): Promise<string> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json()) as Array<{ type: string; webSocketDebuggerUrl?: string; url?: string }>;
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && (t.url ?? '').includes('tauri.localhost'));
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch { /* app 还没起来 */ }
    await sleep(500);
  }
  throw new Error(`等待 CDP 页面超时（端口 ${port}）——应用没带 --remote-debugging-port 起来？`);
}
async function connect(wsUrl: string): Promise<Cdp> {
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error('CDP WebSocket 连接失败')); });
  let id = 0;
  const pending = new Map<number, (m: any) => void>();
  ws.onmessage = (e) => {
    const msg = JSON.parse(String(e.data));
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)!(msg); pending.delete(msg.id); }
  };
  const send = (method: string, params: Record<string, unknown> = {}): Promise<any> =>
    new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  await send('Runtime.enable');
  return {
    async evaluate<T>(expression: string): Promise<T> {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.result?.exceptionDetails) throw new Error(`CDP evaluate 失败：${r.result.exceptionDetails.text}`);
      return r.result?.result?.value as T;
    },
    close() { ws.close(); },
  };
}

// ── 夹具：12 个头部切片 ≈ 32k 字符的 JSON 文件 ─────────────────────────
const pad2 = (n: number) => String(n).padStart(2, '0');
function makeCodes(count: number): string[] {
  return Array.from({ length: count }, (_, i) => {
    const n = i + 1;
    const flavor = ((n * 2654435761) >>> 0).toString(36).toUpperCase().slice(0, 4).padEnd(4, 'X');
    return `P${pad2(n)}-${flavor}`;
  });
}
function makeFixtureJson(index: number, code: string): string {
  const records = Array.from({ length: 1400 }, (_, j) => ({
    id: `part-${pad2(index)}-rec-${String(j + 1).padStart(4, '0')}`,
    kind: j % 3 === 0 ? 'measurement' : j % 3 === 1 ? 'observation' : 'annotation',
    label: `sample record for synthetic telemetry fixture number ${j + 1}`,
    active: j % 2 === 0,
    score: ((j * 37 + index * 11) % 1000) / 10,
  }));
  return JSON.stringify({ file: `part-${pad2(index)}.json`, code, records }, null, 1);
}

// ── 主流程 ─────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  let cdp: Cdp;
  let wsUrl: string;
  try {
    wsUrl = await waitForPage(PORT, 1500);
  } catch {
    if (!existsSync(APP)) throw new Error(`找不到应用：${APP}（用 --app 指定本机安装的 pure-app.exe）`);
    const { spawn } = await import('node:child_process');
    const child = spawn(APP, [], {
      env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}` },
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    wsUrl = await waitForPage(PORT, 30_000);
  }
  cdp = await connect(wsUrl);

  // 等前端就绪
  const readyUntil = Date.now() + 30_000;
  while (Date.now() < readyUntil) {
    const ok = await cdp.evaluate<boolean>(`(() => { const el = document.querySelector('#prompt'); return !!el && !el.disabled; })()`).catch(() => false);
    if (ok) break;
    await sleep(500);
  }

  // 新对话 → 拿会话 id（应用临时工作区按 sessionId 的 hex 命名）
  const beforeSid = await cdp.evaluate<string>(`document.querySelector('.session-transcript')?.getAttribute('data-session-id') ?? ''`);
  await cdp.evaluate(`(() => { document.getElementById('sidebar-new-chat')?.click(); return true; })()`);
  await sleep(1200);
  let sid = '';
  for (let i = 0; i < 20; i += 1) {
    sid = await cdp.evaluate<string>(`document.querySelector('.session-transcript')?.getAttribute('data-session-id') ?? ''`);
    if (sid && sid !== beforeSid) break;
    await sleep(300);
  }
  if (!sid) throw new Error('拿不到新会话 id（.session-transcript[data-session-id] 缺失）');
  if (sid === beforeSid) throw new Error(`点击新对话后会话 id 没变（${sid}）——当前会话可能已有历史，换一个空白会话再跑`);
  const wsDir = join(WORKSPACE_ROOT, Buffer.from(sid, 'utf8').toString('hex'));
  const sessionDir = join(SESSIONS_ROOT, sid);
  if (existsSync(sessionDir) && existsSync(join(sessionDir, 'messages.jsonl')) && statSync(join(sessionDir, 'messages.jsonl')).size > 2) {
    throw new Error(`新会话 ${sid} 已有消息记录，测试会混入旧内容；先清理或用全新应用状态`);
  }

  // 生成夹具 + 确认估算体量
  const dataDir = join(wsDir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const codes = makeCodes(FILE_COUNT);
  let totalChars = 0;
  let headTokens = 0;
  for (let i = 1; i <= FILE_COUNT; i += 1) {
    const raw = makeFixtureJson(i, codes[i - 1]);
    writeFileSync(join(dataDir, `part-${pad2(i)}.json`), raw);
    totalChars += raw.length;
    headTokens += estimateMessageTokens([{ role: 'tool', content: raw.slice(0, 32_000), toolName: 'read_file', toolCallId: 'fixture' }]);
  }
  const prompt = [
    `当前工作区里 data/ 目录下有 ${FILE_COUNT} 个数据文件：part-01.json 到 part-${pad2(FILE_COUNT)}.json。`,
    '请严格按以下方式完成：',
    `1) 用 read_file 逐个读取这 ${FILE_COUNT} 个文件（每个文件只读默认头部，不要传 startLine/endLine，不要用 execute_command、code_searcher 或其他搜索工具代替）；`,
    '2) 每个文件顶部的 "code" 字段是一个编号，把读到的这些 code 按 part-01 到 part-12 的顺序各占一行写入工作区的 answer.txt；',
    `3) 写完文件后，最后只回复一行：${FINAL_MARK}`,
    '提示：读过的文件内容如果被系统从上下文中清理，可以重新用 read_file 读该文件确认 code。',
  ].join('\n');
  writeFileSync(join(wsDir, 'prompt.txt'), prompt);

  // 发送
  const sent = await cdp.evaluate<number>(`(() => {
    const ta = document.querySelector('#prompt');
    const btn = document.querySelector('#send-btn');
    if (!ta || !btn) return -1;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, ${JSON.stringify(prompt)});
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    btn.click();
    return 1;
  })()`);
  if (sent < 0) throw new Error('发送失败：#prompt / #send-btn 缺失');

  console.log(JSON.stringify({
    phase: 'started', sessionId: sid, workspace: wsDir,
    files: FILE_COUNT, fixtureChars: totalChars, expectedHeadSliceTokens: headTokens,
    app: APP, port: PORT,
  }));

  // 轮询：会话落定 = 状态栏「就绪」 + session.json 最后一条 assistant 带 FINAL_MARK + 产物 5s 未再变
  const t0 = Date.now();
  let lastSig = '';
  let stableSince = 0;
  let done = false;
  let lastProgress = 0;
  while (Date.now() - t0 < TIMEOUT_MS) {
    await sleep(2000);
    // 注意：历史消息里的 .thinking-card 完成态会一直留在 DOM（complete 卡），
    // 不能用「存在 thinking-card」判忙；只认状态栏文案与活跃态 class。
    const dom = await cdp.evaluate<{ status: string; busy: boolean; promptDisabled: boolean }>(`(() => {
      const status = (document.querySelector('#status-text')?.textContent ?? '').trim();
      const active = !!document.querySelector('.streaming') || !!document.querySelector('.thinking-card.waiting');
      return { status, busy: active || (status !== '' && status !== '就绪'), promptDisabled: !!document.querySelector('#prompt')?.disabled };
    })()`).catch(() => ({ status: '', busy: false, promptDisabled: false }));
    let finalOk = false;
    let turns = 0;
    let compactions = 0;
    let sig = '';
    try {
      const snap = JSON.parse(readFileSync(join(sessionDir, 'session.json'), 'utf8')) as { snapshot?: { transcript?: Array<{ role?: string; content?: string }> } };
      const transcript = snap.snapshot?.transcript ?? [];
      const assistants = transcript.filter((m) => m.role === 'assistant' && typeof m.content === 'string');
      finalOk = assistants.some((m) => (m.content ?? '').includes(FINAL_MARK));
      const stats = JSON.parse(readFileSync(join(sessionDir, 'stats.json'), 'utf8')) as { turns?: number; compactions?: number };
      turns = stats.turns ?? 0;
      compactions = stats.compactions ?? 0;
      sig = `${turns}|${transcript.length}|${compactions}|${statSync(join(sessionDir, 'session.json')).size}`;
    } catch { /* 文件可能还没落盘 */ }
    if (sig && sig === lastSig) {
      if (!stableSince) stableSince = Date.now();
    } else {
      lastSig = sig;
      stableSince = 0;
    }
    if (Date.now() - lastProgress > 15_000) {
      lastProgress = Date.now();
      console.log(JSON.stringify({ phase: 'running', elapsedSec: Math.round((Date.now() - t0) / 1000), status: dom.status, turns, compactions, finalSeen: finalOk }));
    }
    if (finalOk && dom.status === '就绪' && !dom.busy && stableSince && Date.now() - stableSince > 6000) {
      done = true;
      break;
    }
  }

  // ── 汇总判定 ──────────────────────────────────────────────────────────
  const stats = JSON.parse(readFileSync(join(sessionDir, 'stats.json'), 'utf8')) as {
    turns?: number; totalTurns?: number; compactions?: number;
    usage?: { promptTokens?: number; completionTokens?: number; cacheHitTokens?: number };
    turnTimings?: Array<{ ttftMs?: number; totalMs?: number; usage?: { promptTokens?: number } }>;
  };
  const snap = JSON.parse(readFileSync(join(sessionDir, 'session.json'), 'utf8')) as {
    snapshot?: { transcript?: Array<{ role?: string; content?: unknown }>; modelContext?: { messages?: Array<{ role?: string; content?: unknown; toolName?: string }> } };
  };
  const transcript = snap.snapshot?.transcript ?? [];
  const modelMessages = snap.snapshot?.modelContext?.messages ?? [];
  const allText = transcript.map((m) => typeof m.content === 'string' ? m.content : JSON.stringify(m)).join('\n');
  const contextText = modelMessages.map((m) => typeof m.content === 'string' ? m.content : JSON.stringify(m)).join('\n');
  const countOcc = (hay: string, needle: string) => hay.split(needle).length - 1;
  const statsTtft = stats.turnTimings?.map((t) => t.ttftMs ?? null) ?? [];
  const providerPrompt = stats.usage?.promptTokens ?? 0;

  const assistantTexts = transcript.filter((m) => m.role === 'assistant' && typeof m.content === 'string') as Array<{ content: string }>;
  const finalAssistant = assistantTexts[assistantTexts.length - 1]?.content ?? '';
  const answerPath = join(wsDir, 'answer.txt');
  const answerContent = existsSync(answerPath) ? readFileSync(answerPath, 'utf8') : '';
  const codesFound = codes.filter((c) => answerContent.includes(c));
  const timeoutHits = countOcc(allText, '没有输出第一个内容块');
  // 清理标记在 transcript（模型历史最终态）里找：modelContext 的冻结快照可能
  // 为空（回合落定后不一定保存），而 transcript 里保留了被 L1 清掉的占位。
  const compactionSource = `${allText}\n${contextText}`;
  const compactionMarks = {
    l1Cleared: countOcc(compactionSource, 'result cleared after compaction'),
    writeCleared: countOcc(compactionSource, 'write body cleared after compaction'),
    summary: countOcc(compactionSource, 'Earlier conversation summary:'),
    pruned: countOcc(compactionSource, 'were pruned from the middle'),
  };
  const compactions = stats.compactions ?? 0;

  // 交付闸/自动续跑可能在 CASE-DONE 之后再补一条说明，所以只看「有过一条
  // 带 CASE-DONE 的 assistant 消息」，不看最后一条本身。
  const checks = {
    finished: done && assistantTexts.some((m) => m.content.includes(FINAL_MARK)),
    answerFile: codesFound.length === FILE_COUNT,
    noFirstTokenTimeout: timeoutHits === 0,
    compactionHappened: compactions > 0 || compactionMarks.l1Cleared > 0 || compactionMarks.summary > 0,
  };
  const summary = {
    sessionId: sid, workspace: wsDir, elapsedSec: Math.round((Date.now() - t0) / 1000),
    app: APP,
    checks,
    stats: {
      turns: stats.turns ?? null, totalTurns: stats.totalTurns ?? null, compactions,
      providerPromptTokens: providerPrompt,
      providerCompletionTokens: stats.usage?.completionTokens ?? null,
      ttftMs: statsTtft,
    },
    compactionMarks,
    timeoutHits,
    answerFile: { path: answerPath, codesMatched: `${codesFound.length}/${FILE_COUNT}`, bytes: answerContent.length },
    finalAssistantTail: finalAssistant.slice(-200),
  };
  console.log(JSON.stringify({ phase: 'done', ...summary }, null, 2));
  cdp.close();
  const ok = Object.values(checks).every(Boolean);
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error(JSON.stringify({ error: String(err instanceof Error ? err.stack ?? err.message : err) }));
  process.exit(2);
});
