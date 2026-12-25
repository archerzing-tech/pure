// src/shared/sessionEventLog.ts
// 架构评审 v2 A1（2026-10-01）— 会话事件日志的纯核：类型 + 串行化追加 +
// 行容错解析。events.jsonl 是会话的唯一事实源（快照降为压缩视图），本文档
// 见 docs/remote-office-bridge-design.md §2。
// S1-1 第一刀的范围刻意收窄：primitive + 两条最高价值事件（user_input /
// turn_settled）的落盘接缝。收执/插话/委派事件与「日志→messages 投影」归
// S1-2——投影层定形时再决定事件词汇表，不在地基刀里预支。
// 纪律：**事件日志永远不挡正事**——追加失败降级为 console.warn（一次性熔断
// 防刷屏），回合照常进行；「事件即接口」在这里的含义是：写不进日志的事可以
// 不发生，正在发生的事不能因为日志而停。

/** 事件的书写方。多进程并发追加是日志原语支持的正常形态（O_APPEND 行写）。 */
export type SessionEventActor = 'gui' | 'gateway' | 'cli' | 'sleep';

/** 输入来源标注（远程办公互见的根基：手机来的与本地来的都在日志里可分）。 */
export interface SessionEventOrigin {
  /** 输入面：gui | channel 名（qq/feishu/dingtalk/webchat）。 */
  surface: string;
  /** surface 为通道时的对端标识（配对键）。 */
  peer?: string;
}

/** v1 事件词汇表（有界起点，S1-2 随投影层扩展）。 */
export type SessionEventKind =
  | 'user_input'            // 一条用户输入进入会话（含 origin）
  | 'turn_settled'          // 一个回合落定（完成/中断/失败，带耗时）
  | 'receipt'               // 插话/操作收执的终稿（settleAck 单点）
  | 'insertion_classified'  // 插话裁决结果（kind/action/via）
  | 'delegation_settled'    // 一路子代理委派落定（onDone/onError 单点）
  | 'turn_messages'         // 回合转录增量（引擎消息数组，快照 fold 的原料）
  | 'transcript_delta';     // 检查点级转录草稿（P1-b；与同 ts 的 turn_messages 配对）

export interface SessionEvent<K extends string = string> {
  /** 事件时刻（epoch ms）。 */
  ts: number;
  kind: K;
  actor: SessionEventActor;
  origin?: SessionEventOrigin;
  payload: unknown;
  /** 同进程追加序号（sink 写入时补）：迟到 IPC 回写让物理行序颠倒时，读取侧
   *  以 ts 为主序、seq 为同毫秒兜底恢复事件顺序（2026-12-25 审计）。 */
  seq?: number;
}

/** 追加接缝：GUI = Tauri append_session_event，测试 = 内存桩。 */
export interface SessionEventSink {
  append(event: SessionEvent): Promise<void>;
}

/** 单行 append 看门狗：与 save_session 的 60s 看门狗同源——invoke promise
 *  一旦永不 settle，串行链会把后续所有事件无限排队，events.jsonl 停更后
 *  检查点与快照跟着一起冻结（2026-12-25 复测判例：三份落盘文件同时停在
 *  12:00，尾段只留在 turn.journal.jsonl）。一次 O_APPEND 行写不该等 15s。 */
export const SESSION_EVENT_APPEND_TIMEOUT_MS = 15_000;

/**
 * 串行化追加：同一 sink 上的并发 append 按调用序逐个落行——事件顺序是日志
 * 的生命，调用方的 await 只保证「已入队」，顺序由内部 promise 链保证。
 */
let nextAppendSeq = 0;

export function createSerializingSink(
  writeLine: (line: string) => Promise<void>,
  onRecoverableError?: (err: unknown) => void,
  timeoutMs: number = SESSION_EVENT_APPEND_TIMEOUT_MS,
): SessionEventSink {
  let chain: Promise<void> = Promise.resolve();
  let degraded = false;
  const report = (err: unknown): void => {
    // 一次性熔断提示 + 静默续链：日志失败或挂死都不升级为回合失败。
    if (degraded) return;
    degraded = true;
    (onRecoverableError ?? ((e) => console.warn('[session-event-log] append failed:', e)))(err);
  };
  return {
    append(event: SessionEvent): Promise<void> {
      // 单行不变式由 JSON.stringify 保证（控制字符必被转义）——Rust 侧的
      // 多行拒绝是纵深防御，TS 侧无需重复检查。
      // 追加序号随行落盘：sink 自己补，不改调用方的对象。
      const line = JSON.stringify({ ...event, seq: ++nextAppendSeq });
      const run = chain.then(() => {
        // 同步抛错也要包成 rejected promise：否则 watchdog timer 泄漏在
        // Promise.race 之外，且它的迟到 rejection 会变成 unhandled。
        const attempt = (() => {
          try {
            return Promise.resolve(writeLine(line));
          } catch (err) {
            return Promise.reject(err);
          }
        })();
        if (timeoutMs <= 0) return attempt;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const watchdog = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`session event append timed out after ${timeoutMs}ms`)), timeoutMs);
        });
        return Promise.race([attempt, watchdog]).finally(() => {
          if (timer !== undefined) clearTimeout(timer);
        });
      }).catch((err) => {
        report(err);
      });
      // 失败后的链从干净状态续：用本地 run 赋值，绝不回写外部 chain（并发
      // 追加时回写会覆盖后续排队 promise，让新事件插队）。超时/失败的那一笔
      // 底层 invoke 若迟到成功仍可能排在后续行之后，这是无法取消 invoke 的
      // 已知边界；宁可不丢后续事件，也不让一行挂死拖停整份日志。
      chain = run;
      return run;
    },
  };
}

/**
 * 行容错解析：坏行跳过不拖垮整份日志（与 promptObservations 同一纪律）。
 * 读取时按 ts 排序、同毫秒按 sink 补的 seq 兜底：迟到 IPC 回写会让物理行序
 * 与因果序颠倒，fold 依赖事件顺序拼接转录（跨进程旧行无 seq 时保持文件序）。
 */
export function parseSessionEvents(raw: string): SessionEvent[] {
  const out: SessionEvent[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Partial<SessionEvent>;
      if (typeof parsed.ts === 'number' && typeof parsed.kind === 'string' && typeof parsed.actor === 'string') {
        out.push({
          ts: parsed.ts,
          kind: parsed.kind,
          actor: parsed.actor as SessionEvent['actor'],
          ...(parsed.origin ? { origin: parsed.origin } : {}),
          payload: parsed.payload,
          ...(typeof parsed.seq === 'number' ? { seq: parsed.seq } : {}),
        });
      }
    } catch {
      // 坏行：留档不读。
    }
  }
  // 迟到 IPC 回写可能把先发事件落在后写事件后面（物理行序 ≠ 事件时刻序）；
  // 同进程 seq 兜底同毫秒，保证 turn_messages 的 fold 仍按因果序拼接。
  if (out.length > 1) {
    out.sort((a, b) => {
      if (a.ts !== b.ts) return a.ts - b.ts;
      if (a.seq !== undefined && b.seq !== undefined) return a.seq - b.seq;
      return 0;
    });
  }
  return out;
}

/** 事件体里用户原文的截断上限——日志是账本不是转录备份。 */
export const SESSION_EVENT_TEXT_CAP = 2_000;

export function capEventText(text: string): string {
  return text.length > SESSION_EVENT_TEXT_CAP ? `${text.slice(0, SESSION_EVENT_TEXT_CAP)}…` : text;
}

// ── S1-2：日志 → 时间线投影（远程 digest 与「重开即互见」的读取地基）──
// 投影只做归并与措辞，不发明新事实：每条时间线条目都能指回事件本身。未知
// kind 照样通过（前向兼容——旧读新日志，新事件顶多不带摘要）。

export interface TimelineEntry {
  ts: number;
  /** 事件 kind 原样（消费方按需过滤/分组）。 */
  kind: SessionEventKind | (string & {});
  /** 一行摘要（已截断；直接给 digest/通知用）。 */
  summary: string;
  origin?: SessionEventOrigin;
}

interface EventPayloadShape {
  text?: unknown;
  isAuto?: unknown;
  totalMs?: unknown;
  ttftMs?: unknown;
  branchEvents?: unknown;
  branches?: unknown;
  style?: unknown;
  final?: unknown;
  kind?: unknown;
  action?: unknown;
  via?: unknown;
  agentName?: unknown;
  agentId?: unknown;
  success?: unknown;
  outcome?: unknown;
  durationMs?: unknown;
}

function clip(text: unknown, max = 120): string {
  const s = typeof text === 'string' ? text.trim() : '';
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function ms(n: unknown): string {
  return typeof n === 'number' && Number.isFinite(n) ? `${Math.round(n / 100) / 10}s` : '?';
}

/** turn_settled 的分支账明细（第 2 期第四刀）：计数之后给出「哪支被停 /
 *  第几次重试」的一行摘要——远端/回放视角靠它还原分支止损，不用翻账本。
 *  payload 来自盘上/远端，字段全量守卫。 */
function branchDigest(raw: unknown): string {
  if (!Array.isArray(raw) || raw.length === 0) return '';
  const parts: string[] = [];
  for (const item of raw.slice(0, 8)) {
    if (typeof item !== 'object' || item === null) continue;
    const r = item as { agentName?: unknown; kind?: unknown; outcome?: unknown; attempt?: unknown };
    const name = typeof r.agentName === 'string' ? r.agentName : '?';
    if (r.kind === 'branch_aborted') {
      parts.push(`${r.outcome === 'paused' ? '⏸' : '⏹'} ${name}${r.outcome === 'paused' ? ' 暂停' : ' 停'}`);
    } else if (r.kind === 'branch_retrying') {
      parts.push(`🔄 ${name}${typeof r.attempt === 'number' ? ` 重试#${r.attempt}` : ' 重试'}`);
    } else if (r.kind === 'branch_resumed') {
      parts.push(`↻ ${name} 续跑`);
    }
  }
  return parts.length > 0 ? `：${parts.join(' / ')}` : '';
}

/** 把事件日志投影成时间线（每事件一条，保持日志序）。 */
export function projectSessionTimeline(events: readonly SessionEvent[]): TimelineEntry[] {
  const out: TimelineEntry[] = [];
  for (const event of events) {
    // turn_messages 是转录原料（批量数据），不是时间线素材——digest 里一行
    // 「回合落定」已经代表它，重复罗列只会淹没真正的叙事事件。
    if (event.kind === 'turn_messages') continue;
    const p = (event.payload ?? {}) as EventPayloadShape;
    let summary: string;
    switch (event.kind) {
      case 'user_input': {
        const who = event.origin && event.origin.surface !== 'gui' ? `(${event.origin.surface})` : '';
        summary = `${p.isAuto === true ? '[自动]' : '用户'}${who}：${clip(p.text)}`;
        break;
      }
      case 'turn_settled': {
        const count = typeof p.branchEvents === 'number' ? p.branchEvents : 0;
        summary = `回合落定（${ms(p.totalMs)}，分支事件 ${count}${count > 0 ? branchDigest(p.branches) : ''}）`;
        break;
      }
      case 'receipt':
        summary = `回执：${clip(p.text)}`;
        break;
      case 'insertion_classified':
        summary = `插话裁决：${String(p.kind ?? '?')} → ${String(p.action ?? '?')}（${String(p.via ?? '?')}）：${clip(p.text, 60)}`;
        break;
      case 'delegation_settled':
        summary = `${String(p.agentName ?? '?')} ${p.success === true ? '✔' : '✘'}${p.outcome ? ` ${String(p.outcome)}` : ''}（${ms(p.durationMs)}）`;
        break;
      default:
        summary = event.kind;
    }
    out.push({ ts: event.ts, kind: event.kind, summary, ...(event.origin ? { origin: event.origin } : {}) });
  }
  return out;
}

/** digest 视图：最近 limit 条时间线（手机推送/快速回看的形状）。 */
export function recentTimelineDigest(events: readonly SessionEvent[], limit = 12): TimelineEntry[] {
  return projectSessionTimeline(events).slice(-limit);
}

// ── S1-4：fold 合并读取面 ──
// 快照 = 日志的压缩视图（foldedThrough 水位之前的 turn_messages 已在快照
// messages 里）；完整现状 = 快照 messages + 水位之后的 turn_messages 增量。
// 这是「日志为唯一事实源、快照为物化」的读取侧兑现。

/**
 * 合并 fold 与日志尾增量。保守不错记：
 *   - foldedThrough 缺省（标记诞生前的旧会话）⇒ 快照权威、忽略尾增量；
 *   - ts ≤ 水位的 turn_messages 已在快照里，跳过（水位语义即不重复计入）；
 *   - 非 turn_messages 事件不参与转录合并（叙事事件走时间线投影）。
 */
export interface FoldMergeResult<T> {
  messages: T[];
  /** 本次真正并入的最后一条 turn_messages ts；没有增量时为 undefined。 */
  lastMergedTs?: number;
}

export function mergeFoldWithLogDetailed<T>(
  snapshotMessages: readonly T[],
  foldedThrough: number | undefined,
  events: readonly SessionEvent[],
): FoldMergeResult<T> {
  if (foldedThrough === undefined) return { messages: [...snapshotMessages] };
  const tail: T[] = [];
  let lastMergedTs: number | undefined;
  for (const event of events) {
    if (event.kind !== 'turn_messages' || event.ts <= foldedThrough) continue;
    const payload = event.payload as { messages?: unknown } | null | undefined;
    if (!Array.isArray(payload?.messages)) continue;
    const batch = payload.messages as T[];
    if (batch.length === 0) continue;
    tail.push(...batch);
    lastMergedTs = Math.max(lastMergedTs ?? 0, event.ts);
  }
  return {
    messages: [...snapshotMessages, ...tail],
    ...(lastMergedTs !== undefined ? { lastMergedTs } : {}),
  };
}

/** 只读视图（历史调用点）；需要推进 fold 水位时用 detailed。 */
export function mergeFoldWithLog<T>(
  snapshotMessages: readonly T[],
  foldedThrough: number | undefined,
  events: readonly SessionEvent[],
): T[] {
  return mergeFoldWithLogDetailed(snapshotMessages, foldedThrough, events).messages;
}
