#!/usr/bin/env bun
// scripts/verify-gui-perf.ts
// 真机 GUI 主线程探针（Windows / WebView2，CDP）。
//
// 目的：把「多 agent 并发是否拖垮主线程」变成可复跑的读数，而不是审计里的推断。
// 两段口径：
//   fanout —— 发一句会扇出的任务，等委派卡出现，量并发生成期间的主线程表现；
//   settle —— 委派卡归零后的收尾期（结算 / 落盘 / 渲染），量那一拍的长任务。
//
// 前置：应用以远程调试端口启动，例如
//   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9333" \
//     src-tauri/target/release/pure-app.exe
//
// 用法：
//   bun run verify:gui-perf -- --prompt "并行派 4 个 code_editor ..." --fanout 4
//   bun run verify:gui-perf -- --idle-only 10          # 只量空闲基线
//   bun run verify:gui-perf -- --assert                 # 超阈值时退出码 1
//
// 阈值（--assert 时才判）：fanout 段定时器漂移 p99 ≤ 20ms、最长长任务 ≤ 200ms；
// settle 段最长长任务 ≤ 250ms。阈值是回归护栏，不是「业界标准」。

import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const arg = (name: string, fallback?: string): string | undefined => {
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : fallback;
};
const has = (name: string): boolean => argv.includes(name);

const PORT = Number(arg('--port', '9333'));
const PROMPT = arg('--prompt') ?? '';
const FANOUT = Number(arg('--fanout', '4'));
const FANOUT_SECONDS = Number(arg('--fanout-seconds', '120'));
const SETTLE_SECONDS = Number(arg('--settle-seconds', '180'));
const IDLE_SECONDS = Number(arg('--idle-only', '0'));
const OUT = arg('--out', 'tmp/gui-perf-report.json');
const ASSERT = has('--assert');
const SID = arg('--sid');
const FIXTURE_MB = Number(arg('--fixture-mb', '0'));
const KEEP_FIXTURE = has('--keep-fixture');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const SESSIONS = join(process.env.HOME ?? process.env.USERPROFILE ?? '', '.pure', 'sessions');
const FIXTURE_ID = 'session_9900000000001_1';

/** 复制最大的现有会话并放大 modelContext.messages，造一个可删的落盘压力样本。 */
function createFixture(targetMB: number): string {
  const dirs = readdirSync(SESSIONS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== FIXTURE_ID)
    .map((entry) => {
      const file = join(SESSIONS, entry.name, 'session.json');
      return existsSync(file) ? { id: entry.name, bytes: statSync(file).size } : null;
    })
    .filter((entry): entry is { id: string; bytes: number } => entry !== null)
    .sort((a, b) => b.bytes - a.bytes);
  const source = dirs[0];
  if (!source) throw new Error(`没有可复制的会话（${SESSIONS}）`);

  const srcDir = join(SESSIONS, source.id);
  const dstDir = join(SESSIONS, FIXTURE_ID);
  rmSync(dstDir, { recursive: true, force: true });
  mkdirSync(dstDir, { recursive: true });
  for (const file of ['meta.json', 'stats.json', 'workspace.txt', 'events.jsonl']) {
    if (existsSync(join(srcDir, file))) copyFileSync(join(srcDir, file), join(dstDir, file));
  }
  const raw = JSON.parse(readFileSync(join(srcDir, 'session.json'), 'utf8'));
  // 只放大 modelContext 而不同步 transcript，会在下一次保存时被应用按两条账
  // 合并重写，文件直接翻倍（10MB 夹具实测涨到 18.7MB）。这里两条账一起造，
  // 体积按「消息 + 转录」合计计，保存后仍停在目标档位。
  const chunk = ('Synthetic passage for persistence profiling. It carries no product meaning. ').repeat(400);
  const messages: Array<Record<string, unknown>> = [];
  const transcript: Array<Record<string, unknown>> = [];
  const halfBytes = (targetMB * 1024 * 1024) / 2;
  let bytes = 0;
  let seq = 0;
  while (bytes < halfBytes) {
    const role = seq === 0 ? 'user' : seq % 2 === 0 ? 'assistant' : 'user';
    const content = seq === 0 ? 'perf-10mb synthetic fixture' : `[perf ${seq}] ${chunk}`;
    const message = { role, content };
    messages.push(message);
    transcript.push({ id: `perf-${seq}`, modelMessageIndex: seq, role, content });
    bytes += Buffer.byteLength(JSON.stringify(message)) + Buffer.byteLength(JSON.stringify(transcript[seq]));
    seq += 1;
  }
  raw.snapshot = {
    version: 3,
    revision: (raw.snapshot?.revision ?? 0) + 1,
    modelContext: { messages },
    // events 留空：显示侧回退到 transcript，避免旧事件锚到不存在的新消息。
    events: [],
    transcript,
    uiState: {},
  };
  raw.updatedAt = Date.now();
  raw.messageCount = messages.length;
  raw.workspace = '';
  writeFileSync(join(dstDir, 'session.json'), JSON.stringify(raw));

  const indexPath = join(SESSIONS, 'index.json');
  const index = existsSync(indexPath) ? JSON.parse(readFileSync(indexPath, 'utf8')) : [];
  const next = index.filter((entry: { id?: string }) => entry.id !== FIXTURE_ID);
  next.unshift({ id: FIXTURE_ID, title: 'perf-10mb (delete me)', createdAt: Date.now(), updatedAt: Date.now(), messageCount: messages.length, workspace: '' });
  writeFileSync(indexPath, JSON.stringify(next));
  return FIXTURE_ID;
}

function removeFixture(): void {
  const indexPath = join(SESSIONS, 'index.json');
  if (existsSync(indexPath)) {
    const index = JSON.parse(readFileSync(indexPath, 'utf8')) as Array<{ id?: string }>;
    writeFileSync(indexPath, JSON.stringify(index.filter((entry) => entry.id !== FIXTURE_ID)));
  }
  rmSync(join(SESSIONS, FIXTURE_ID), { recursive: true, force: true });
}

async function pageTarget(): Promise<string> {
  const list = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>;
  const page = list.find((t) => t.type === 'page');
  if (!page) throw new Error(`no page target on :${PORT} — 应用是否带 --remote-debugging-port 启动？`);
  return page.webSocketDebuggerUrl;
}

class Cdp {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, (v: any) => void>();
  private ready: Promise<void>;
  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => {
      this.ws.onopen = () => resolve();
      this.ws.onerror = (e) => reject(e);
    });
    this.ws.onmessage = (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        this.pending.get(msg.id)!(msg);
        this.pending.delete(msg.id);
      }
    };
  }
  async send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    await this.ready;
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate<T>(expression: string): Promise<T> {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.result?.exceptionDetails) throw new Error(res.result.exceptionDetails.text ?? 'evaluate failed');
    return res.result?.result?.value as T;
  }
}

const INSTALL = `(() => {
  const s = window.__guiPerf = { frames: [], drifts: [], longtasks: [], marks: {} };
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) s.longtasks.push({ start: e.startTime, dur: e.duration });
    }).observe({ type: 'longtask', buffered: true });
  } catch (err) { s.longtaskError = String(err); }
  let last = performance.now();
  const raf = (t) => { s.frames.push(t - last); last = t; requestAnimationFrame(raf); };
  requestAnimationFrame(raf);
  let expected = performance.now() + 16;
  setInterval(() => { const now = performance.now(); s.drifts.push(now - expected); expected = now + 16; }, 16);
  window.__guiPerfMark = (n) => { s.marks[n] = performance.now(); return s.marks[n]; };
  window.__guiPerfReset = () => { s.frames.length = 0; s.drifts.length = 0; s.longtasks.length = 0; return true; };
  window.__guiPerfCollect = () => s;
  return true;
})()`;

function pct(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

function summarize(label: string, telemetry: any): Record<string, unknown> {
  const frames: number[] = telemetry.frames ?? [];
  const drifts: number[] = telemetry.drifts ?? [];
  const tasks: Array<{ start: number; dur: number }> = telemetry.longtasks ?? [];
  return {
    label,
    frames: frames.length,
    fps: frames.length ? Number((1000 / (frames.reduce((a, b) => a + b, 0) / frames.length)).toFixed(1)) : 0,
    frameP95: Number(pct(frames, 95).toFixed(1)),
    frameMax: Number(Math.max(0, ...frames).toFixed(1)),
    driftP95: Number(pct(drifts, 95).toFixed(1)),
    driftP99: Number(pct(drifts, 99).toFixed(1)),
    driftMax: Number(Math.max(0, ...drifts).toFixed(1)),
    driftOver100: drifts.filter((d) => d > 100).length,
    longTasks: tasks.length,
    longTaskMs: Number(tasks.reduce((a, b) => a + b.dur, 0).toFixed(0)),
    longTaskMax: Number(Math.max(0, ...tasks.map((t) => t.dur)).toFixed(0)),
    top: [...tasks].sort((a, b) => b.dur - a.dur).slice(0, 5).map((t) => Math.round(t.dur)),
  };
}

async function state(cdp: Cdp) {
  return cdp.evaluate<{ cards: number; sendDisabled: boolean; textLen: number }>(`(() => {
    const send = document.querySelector('#send-btn');
    const messages = document.querySelectorAll('.message, .assistant, [data-role="assistant"]');
    const last = messages[messages.length - 1];
    return {
      cards: document.querySelectorAll('.agent-worker').length,
      sendDisabled: send ? send.disabled : false,
      textLen: last ? (last.textContent || '').length : 0,
    };
  })()`);
}

async function main(): Promise<void> {
  const cdp = new Cdp(await pageTarget());
  await cdp.send('Runtime.enable');
  await cdp.evaluate(INSTALL);

  const until = Date.now() + 30_000;
  let ready = false;
  while (Date.now() < until) {
    ready = await cdp.evaluate<boolean>(`(() => { const el = document.querySelector('#prompt'); return !!el && !el.disabled; })()`);
    if (ready) break;
    await sleep(500);
  }
  if (!ready) throw new Error('#prompt 一直 disabled——前端未就绪');

  // 可选：现场造一个 10MB 级会话，并打开它（夹具默认在退出时删除）。
  if (FIXTURE_MB > 0) {
    createFixture(FIXTURE_MB);
    process.on('exit', () => {
      if (!KEEP_FIXTURE) {
        try { removeFixture(); } catch { /* 清理失败不影响读数 */ }
      }
    });
  }
  const activeSid = FIXTURE_MB > 0 ? FIXTURE_ID : SID;
  if (activeSid) {
    const click = (): Promise<boolean> => cdp.evaluate<boolean>(`(() => {
      const el = document.querySelector('[data-sid="${activeSid}"]');
      if (!el) return false;
      el.click();
      return true;
    })()`);
    if (!(await click())) {
      // 应用在夹具写入前已启动：刷新一次侧栏数据（整页重载），再装一次仪表。
      await cdp.evaluate('location.reload(); true');
      await sleep(3000);
      await cdp.evaluate(INSTALL);
      const reloadUntil = Date.now() + 30_000;
      while (Date.now() < reloadUntil) {
        if (await cdp.evaluate<boolean>(`(() => { const el = document.querySelector('#prompt'); return !!el && !el.disabled; })()`)) break;
        await sleep(500);
      }
      if (!(await click())) throw new Error(`侧栏找不到会话 ${activeSid}`);
    }
    // 10MB 会话的装载/投影不是瞬时的：等稳定再开始计基线。
    await sleep(2000);
  }

  // ── 空闲基线 ──
  await cdp.evaluate('window.__guiPerfReset(); true');
  await sleep((IDLE_SECONDS || 8) * 1000);
  const idle = summarize('idle', await cdp.evaluate('window.__guiPerfCollect()'));
  if (IDLE_SECONDS && !PROMPT) {
    console.log(JSON.stringify({ port: PORT, idle }, null, 2));
    process.exit(0);
  }
  if (!PROMPT) throw new Error('缺少 --prompt（或用 --idle-only N 只量基线）');

  // ── fanout 段 ──
  await cdp.evaluate('window.__guiPerfReset(); window.__guiPerfMark("fanout-start"); true');
  const sent = await cdp.evaluate<number>(`(() => {
    const ta = document.querySelector('#prompt');
    if (!ta) return -1;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, ${JSON.stringify(PROMPT)});
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    const btn = document.querySelector('#send-btn');
    if (!btn) return -1;
    btn.click();
    return performance.now();
  })()`);
  if (sent < 0) throw new Error('发送失败：#prompt 或 #send-btn 不存在');

  const fanoutStart = Date.now();
  let peakCards = 0;
  let reached = false;
  const fanoutPolls: Array<Record<string, unknown>> = [];
  while (Date.now() - fanoutStart < FANOUT_SECONDS * 1000) {
    await sleep(2000);
    const s = await state(cdp);
    peakCards = Math.max(peakCards, s.cards);
    fanoutPolls.push({ t: Math.round((Date.now() - fanoutStart) / 1000), ...s });
    if (s.cards >= FANOUT) { reached = true; break; }
    // 模型没走委派（卡片始终 0）也允许按时间窗收口，但要在报告里说明
    if (!reached && Date.now() - fanoutStart > 60_000 && peakCards === 0) break;
  }
  const fanoutTelemetry = await cdp.evaluate<any>('window.__guiPerfCollect()');
  const fanout = { reached, peakCards, polls: fanoutPolls, ...summarize('fanout', fanoutTelemetry) };

  // ── settle 段：等卡片归零 ──
  await cdp.evaluate('window.__guiPerfReset(); window.__guiPerfMark("settle-start"); true');
  const settleStart = Date.now();
  let idleSince: number | undefined;
  let stableLen = -1;
  let lastState = await state(cdp);
  const settlePolls: Array<Record<string, unknown>> = [];
  while (Date.now() - settleStart < SETTLE_SECONDS * 1000) {
    await sleep(2000);
    const s = await state(cdp);
    settlePolls.push({ t: Math.round((Date.now() - settleStart) / 1000), ...s });
    if (s.cards === 0 && s.textLen === stableLen) {
      idleSince ??= Date.now();
      if (Date.now() - idleSince > 10_000) break;
    } else {
      idleSince = undefined;
    }
    stableLen = s.textLen;
    lastState = s;
  }
  const settle = { ...summarize('settle', await cdp.evaluate('window.__guiPerfCollect()')), polls: settlePolls, lastState };

  const violations: string[] = [];
  if (ASSERT) {
    if (Number(fanout.driftP99) > 20) violations.push(`fanout driftP99 ${fanout.driftP99}ms > 20ms`);
    if (Number(fanout.longTaskMax) > 100) violations.push(`fanout longTaskMax ${fanout.longTaskMax}ms > 100ms`);
    if (Number(settle.longTaskMax) > 100) violations.push(`settle longTaskMax ${settle.longTaskMax}ms > 100ms`);
  }

  const report = {
    port: PORT,
    threshold: ASSERT ? { fanoutDriftP99: 20, fanoutLongTaskMax: 100, settleLongTaskMax: 100 } : null,
    idle,
    fanout,
    settle,
    violations,
  };
  await Bun.write(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  process.exit(violations.length > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error(JSON.stringify({ ok: false, error: String(error instanceof Error ? error.message : error) }));
  process.exit(2);
});
