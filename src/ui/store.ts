// src/ui/store.ts
// v0.6 — Tauri-first session persistence with localStorage fallback.
// Stores sessions to ~/.pure/sessions/ (FSStore-compatible) when running in Tauri,
// falls back to browser localStorage for plain Vite dev.
// Per-session usage stats (token totals, cost, tool activity) are FILE-BACKED
// in Tauri: ~/.pure/sessions/<id>/stats.json via the save_session_stats /
// load_session_stats commands, so they live and die with the session. An
// in-memory cache keeps reads synchronous; localStorage (`pure_stats:<id>`)
// is only the fallback for plain Vite dev.

import type { Message, MessageAttachment, MessageImage, TokenUsage, GeneratedImage, RequestTokenComposition } from '../shared/types';
import type { IntentAssessment, Plan } from '../coding-agent/types';
import type { QueuedTask } from '../coding-agent/roundClosePlane';
import type { PlanProgressSnapshot } from './planProgress';
import type { TaskScript } from '../shared/taskScript';
import type { SessionLedger } from '../shared/sessionLedger';
import type { PathRepair } from './pathIndex';
import type { TurnVariantGroup } from './turnVariants';
import { recordGuiDiagnostic } from './errorLedger';
import type { ToolDiffData } from './toolDiff';
import { relocatePreflightNarration } from '../shared/conversation';
import { stripUserTurnContext } from '../shared/promptLayers';
import { stripTrailingModelNotes } from '../shared/modelVoice';
import { normalizeNoteFollowThrough, type NoteFollowThroughStats } from '../shared/noteFollowThrough';
import { mergeFoldWithLogDetailed, parseSessionEvents } from '../shared/sessionEventLog';
import { chunkMessagesByBytes, createSessionMessageCache, isMessageOffsetMismatch, type MessageWritePlan } from './sessionMessagePersistence';

export const SESSION_SNAPSHOT_VERSION = 3;

export interface TranscriptEntry {
  id: string;
  modelMessageIndex: number;
  role: 'user' | 'assistant' | 'tool';
  content: string | null;
  /** True for engine-injected user messages (failure-policy hints, continuation
   *  nudges): kept in modelContext but NEVER rendered as a user bubble. */
  internal?: boolean;
  /** User-uploaded images shown in the restored conversation bubble. */
  images?: MessageImage[];
  attachments?: MessageAttachment[];
  /** 11.2 — path slips pure corrected before sending this turn: the bubble keeps
   *  the user's original words (content) while modelContext holds the corrected
   *  text, and the note under the bubble rebuilds from these pairs. */
  pathRepairs?: PathRepair[];
  displayOverride?: boolean;
  toolCallId?: string;
  toolName?: string;
  toolCalls?: StoredToolCallInfo[];
  analysis?: string;
  thinking?: string;
  thinkingPhases?: Array<{ text: string; assistantIndex: number }>;
  artifacts?: Array<{ path: string; op?: 'edit' | 'create' }>;
  isPlanPause?: boolean;
  assessment?: IntentAssessment;
  toolExec?: ToolExecMeta;
  planCard?: PlanCardSnapshot;
}

export interface SessionAgentActivity {
  callId: string;
  /** Short quotable run id (ag-xxxxxxxx) shown on the card — quote it when
   *  reporting a problem with a specific agent run; it matches the id in the
   *  transcript's delegation card, the error lines, and the session dump. */
  agentId?: string;
  agentName: string;
  /** 1-based instance number among THIS task's delegations of the same agent
   * name (the 3rd ui_designer of a task is 3). Assigned by the host when the
   * callId is first seen; persisted so a restored roster keeps its numbering. */
  instanceNo?: number;
  agentRole?: string;
  state?: string;
  /** Explicit lifecycle used to answer which agents are active right now.
   * 'paused' (阶段 12): the parent run was paused mid-delegation; the worker's
   * progress is archived and it resumes from its checkpoint on re-delegation.
   * 'steered' (北极星第二步): momentary steer receipt — the run continues.
   * 'waiting': provider silent ≥30s (queue/stall) — alive, not dead. */
  lifecycle?: 'queued' | 'started' | 'tool_running' | 'observing' | 'verifying' | 'done' | 'failed' | 'timed_out' | 'cancelled' | 'paused' | 'steered' | 'waiting' | 'retrying';
  /** Monotonic progress sequence for rejecting late concurrent updates. */
  sequence?: number;
  /** Epoch ms when this activity snapshot was emitted. */
  lastUpdatedAt?: number;
  toolName?: string;
  toolState?: 'running' | 'completed';
  success?: boolean;
  error?: string;
  output?: string;
  status?: 'running' | 'done' | 'failed' | 'timed_out' | 'cancelled' | 'paused';
  durationMs?: number;
  tokensUsed?: number;
  inputSnippet?: string;
  /** 分支级继续（第 2 期第三刀）：本次委派命中 checkpoint = 续跑，卡片带
   *  续跑徽标；随快照落盘，恢复后仍可辨认。 */
  resumed?: boolean;
  /** B-P3a-4：支级写账摘要（只有 overlay 开过的支才有）。`files > 0` = 这些
   *  路径还在支账里、没进会话树；合并成功后宿主会再推一拍，归零 = 已合完。 */
  changeSet?: { files: number; created: number; modified: number };
  /** 第 2 期第四刀：见过的最新自愈重试轮次（lifecycle 回到 started 后仍保留
   *  ——轨道卡据此亮灯，告诉用户"它在自己纠错"而不是卡住）。 */
  attempt?: number;
  startedAt?: number;
  timeoutMs?: number;
  parentCallId?: string;
  /** Ordered trace of the tools this subagent ran (name + arg hint + state). */
  toolTrace?: Array<{ name: string; args?: string; status: 'running' | 'completed' | 'failed' }>;
}

export interface SessionUiState {
  /** Canonical session-level plan cursor used by the transcript plan card. */
  planProgress?: PlanProgressSnapshot | null;
  /** Legacy cursor retained for migration and older exports. */
  planState?: PlanState | null;
  /** Latest multi-agent activity for the current task, retained on restore. */
  agentActivities?: SessionAgentActivity[];
  /** 期 4：TaskScript 结构账（纯 JSON：version + plan + signals）。重启后重建
   * 同一本账，否则恢复出来的卡片丢证据、续跑轮拿不到收尾素材。 */
  taskScript?: TaskScript | null;
  /** 第 4 期：会话账本（asked/done/plans 三账，version 显式）。重启后回读，
   * 「不重复问/不重复做/不重复规划」才跨重启成立。可选字段对 v3 向后兼容
   * （旧 app 读新档无感），不升快照版本号——normalize 只认 version===3，
   * 升号反而让旧 app 读新档掉兜底清空会话。恢复侧经 normalizeSessionLedger
   * 兜底，损坏档不崩。 */
  sessionLedger?: SessionLedger | null;
  /** 第 3 期刀 2（2026-10-09）：回合以 Interrupted(paused) 收场的显式标记。
   *  「继续」条原先只住 DOM，重启即消失——用户回来只能干瞪着半截转写。恢复
   *  侧据此重建 affordance；下一次 send 开头清标记，落盘时字段随之消失。
   *  可选字段对 v3 完全向后兼容（旧 app 读新档无感），故不升快照版本号——
   *  normalize 只认 version===3，升号反而让旧 app 读新档掉兜底清空会话。 */
  paused?: boolean;
  /** 第 3 期最小核心（E6，2026-10-15）：回合收尾待办队列与押账插话随快照
   *  走。此前二者纯内存（"a restored session has none"），重启即丢——插话
   *  「被记得执行而非忘掉」的主轴跨不过重启。恢复侧装回 RoundClosePlane，
   *  队列卡由 restoreQueueAffordance 在回放后重建；派发不抢跑，等下一个
   *  自然收尾点。可选字段对 v3 向后兼容（paused/sessionLedger 同款先例，
   *  不升快照版本号——normalize 只认 version===3）。 */
  pendingQueue?: { queue: QueuedTask[]; heldInsert: QueuedTask | null };
  /** 缺口②机械排除（第 6 期，2026-10-16）：被点名取消并已整体离场的委派支
   *  callId（durable key）+ 点名原文。随快照走——reload 后装配侧据此继续剔除
   *  （否则通道③会话账本/通道④剧本摘要的残留复活）。可选字段对 v3 向后兼容，
   *  不升快照版本号。 */
  strippedBranchIds?: string[];
  strippedBranchTopics?: string[];
  /** 回复版本账（重新生成/版本切换，2026-10-18）：最后一个用户回合的变体组
   *  （各变体 = 该回合完整消息切片）。随快照走——重启后 ‹n/m› 切换条原样
   *  回来。恢复侧 normalizeTurnVariants 兜底，损坏档归 null 不崩；可选字段
   *  对 v3 向后兼容（paused/sessionLedger 同款先例），不升快照版本号。 */
  turnVariants?: TurnVariantGroup | null;
}

export interface PlanState {
  plan: Plan;
  planNumber: number;
  todoNumber: number;
  started: boolean;
  /** True when the plan had finished: the cross-turn cursor is gone but the
   * completed chat plan card must still come back on session restore. */
  complete?: boolean;
}

/**
 * A snapshot of the in-chat plan-progress card, persisted so session restore
 * can rebuild the card in place (the card itself is a live DOM element and
 * never entered the stored transcript before). `complete` records whether the
 * plan had finished so a restored card re-renders its final all-done state.
 */
export interface PlanCardSnapshot {
  plan: Plan;
  currentPlan: number;
  currentTodo: number;
  complete: boolean;
}

export interface TranscriptDraft {
  message: Message;
  modelMessageIndex: number;
  content?: string | null;
  images?: MessageImage[];
  attachments?: MessageAttachment[];
  /** 11.2 — what pure corrected in the draft before sending (see TranscriptEntry). */
  pathRepairs?: PathRepair[];
  displayOverride?: boolean;
  analysis?: string;
  thinking?: string;
  thinkingPhases?: Array<{ text: string; assistantIndex: number }>;
  artifacts?: Array<{ path: string; op?: 'edit' | 'create' }>;
  isPlanPause?: boolean;
  assessment?: IntentAssessment;
  toolExec?: ToolExecMeta;
  planState?: PlanState | null;
  planCard?: PlanCardSnapshot;
}

export interface SessionEvent {
  id: string;
  type: 'user' | 'assistant' | 'thinking' | 'tool_call' | 'tool_result' | 'analysis' | 'assessment' | 'plan' | 'artifact' | 'status';
  content?: string;
  /** Engine-injected internal user message — never rendered as a bubble. */
  internal?: boolean;
  images?: MessageImage[];
  attachments?: MessageAttachment[];
  /** 11.2 — path repairs applied to this user turn (see TranscriptEntry). */
  pathRepairs?: PathRepair[];
  toolCallId?: string;
  toolName?: string;
  toolCalls?: StoredToolCallInfo[];
  toolExec?: ToolExecMeta;
  artifacts?: Array<{ path: string; op?: 'edit' | 'create' }>;
  assessment?: IntentAssessment;
  planCard?: PlanCardSnapshot;
  isPlanPause?: boolean;
  /** status 事件的叙述文本与着色（kind/error），content 复用主字段。 */
  kind?: 'success' | 'warn' | 'info';
  error?: boolean;
}

export interface SessionSnapshotV2Legacy {
  version: 2;
  modelContext: {
    messages: Message[];
  };
  transcript: TranscriptEntry[];
  uiState: SessionUiState;
}

/**
 * 一条实时转写里的状态叙述行（回执、阶段播报、验证轮次……addStatusBubble 的
 * 全部产出）。2026-09-27 用户定调「切回历史会话要和实际对话一模一样」：这些
 * 行过去只进 DOM 不落盘，回放里整段消失。入账按 afterIndex 锚定——出账时
 * modelContext 最后一条消息的下标，回放插在该消息的全部事件之后（多条同锚
 * 保持入账次序），顺序与实况一致。
 */
export interface StatusLineRecord {
  afterIndex: number;
  text: string;
  pending?: boolean;
  error?: boolean;
  kind?: 'success' | 'warn' | 'info';
  /** 瞬态行（如 5 秒后退场的模型切换提醒）：实时可见，但不进快照/回放，
   *  否则重载后已经消失的提示会永远复活在历史对话里（2026-12-26 审计）。 */
  transient?: boolean;
}

export interface SessionSnapshotV3 {
  version: 3;
  /** Monotonically increasing client save revision, optional for legacy sessions. */
  revision?: number;
  modelContext: {
    messages: Message[];
  };
  /** 架构评审 v2 A1（S1-4）— fold 标记：快照里的 messages 已包含事件日志中
   *  ts ≤ 此值的全部 turn_messages 事件。读取侧据此做「快照 + 日志尾增量」
   *  合并（mergeFoldWithLog）。缺省 = 日志标记诞生前的旧会话：快照权威、
   *  忽略尾增量（保守不错记）。注意与 events（GUI 状态行事件）是两个东西。 */
  foldedThrough?: number;
  events: SessionEvent[];
  uiState: SessionUiState;
  transcript: TranscriptEntry[];
  statusLines?: StatusLineRecord[];
}

export type SessionSnapshot = SessionSnapshotV3;

/** Compatibility name used by existing callers; snapshots are now v3 event snapshots. */
export type SessionSnapshotV2 = SessionSnapshotV3;

export interface LoadedSession {
  snapshot: SessionSnapshot;
  workspace: string;
  /** 会话级模型覆盖（2026-11-06）：随存档走，重启后模型跟会话回来。 */
  model?: string;
  provider?: string;
}

export interface ToolExecMeta {
  toolName: string;
  success: boolean;
  duration: number;
  /**
   * 分支中断结算（第 2 期）：'paused' = 这支子 agent 被用户暂停，'stopped' =
   * 被点名取消。重放时委派卡据此渲染灰态 ⏸/⏹，而不是成功 ✓ 或失败红 ✗。
   */
  outcome?: 'paused' | 'stopped';
  /**
   * 进程退出带走的后台委派（2026-11-18 档二续）：恢复会话时那支的产出不会
   * 再回来。回放据此渲灰态「⛔ 已中断」，而不是把「已受理」收执当成完成。
   * 投影期由 transcriptProjection 按 durable 判据标上（不落盘：判定本身幂等）。
   */
  interrupted?: boolean;
  /**
   * The JSON parameters the LLM passed to the tool (e.g. `{ query: "..." }`
   * for `web_search`). Optional because older saved sessions don't carry it;
   * the UI demotes to the compact one-line summary when it's undefined.
   */
  args?: Record<string, unknown>;
  /**
   * Tag for special result renderers. `'search'` triggers the URL/title/snippet
   * parser; `'fetch'` shows a snippet of the de-noised page text; `'image'`
   * renders the generated images as <img> cards; `undefined` (or anything
   * else) renders the raw `resultText` in a `<pre>` body.
   */
  resultKind?: 'search' | 'fetch' | 'image' | 'diff';
  /**
   * Parsed result for `resultKind: 'search'`. Each item is a search hit the
   * web_search backends returned (cn.bing / Sogou / 360 / Baidu / Brave /
   * Bing-via-Jina / SearXNG; see src-tauri/src/lib.rs web_search).
   */
  resultItems?: Array<{ title: string; snippet: string; url: string }>;
  /**
   * 紧凑红绿 diff(`resultKind: 'diff'`,edit_file / write_file)。行数据已压缩
   * (上下文折叠+渲染上限),随会话快照持久化,重放渲染同一张 diff 卡。
   */
  resultDiff?: ToolDiffData;
  /**
   * Verbatim result string. Used by `resultKind === 'fetch'` (truncated) and by
   * the raw fallback when `resultItems` is missing.
   */
  resultText?: string;
  /**
   * 模型侧通知的界面译文（一行，2026-12-09）。折叠态摘要行直接显示它，
   * 重放不用再扫正文；旧快照没有这个字段，卡片就保持安静。
   */
  noteLabel?: string;
  /**
   * Generated images for `resultKind: 'image'` (the generate_image tool).
   * Desktop generations persist only the content-addressed disk `path` — the
   * MB-scale base64 never enters the snapshot; replay renders from disk via
   * asset://. `dataUrl` persists only for legacy snapshots and the rare
   * disk-write fallback, so old sessions keep rendering unchanged.
   */
  resultImages?: GeneratedImage[];
  /**
   * Subagent interior-activity trace for delegation tools (one line per
   * SubagentActivity event the engine streamed). Persisted so session replay
   * restores the same run narrative the live card showed.
   */
  subagentTrace?: string[];
  /**
   * The delegation's toolCallId (subagent tools only; 2026-11-12 workbench).
   * Agent 工作台与委派卡共用 callId 寻址（rail 卡点击进入）。委派卡本身
   * 不再挂「工作台 ↗」入口。Optional: old snapshots lack it and simply
   * render without the entry (graceful degradation).
   */
  callId?: string;
}

export interface StoredMessage {
  role: string;
  content: string | null;
  images?: MessageImage[];
  attachments?: MessageAttachment[];
  tool_calls?: unknown[];
  tool_call_id?: string;
  name?: string;
  /** Reasoning transcript shown in the GUI before this assistant message. */
  thinking?: string;
  /** Text actually rendered in the assistant bubble. Kept separately from
   * the model transcript because some adapters omit streamed final content. */
  displayContent?: string;
  /** Preflight task analysis shown before the first assistant response. */
  analysis?: string;
  /** Files shown as generated-artifact cards after this assistant response. */
  artifacts?: Array<{ path: string; op?: 'edit' | 'create' }>;
  /** Assistant message that is a plan pause point ("已暂停，等待你回复") —
   * re-applies the waiting bubble style on session restore. */
  isPlanPause?: boolean;
  /** The intent assessment snapshot for a plan-pause message, so the
   * assessment card can be rebuilt in its "waiting for reply" state on
   * session restore. */
  assessment?: IntentAssessment;
  /** Reasoning phases mapped to their assistant iteration for ordered replay. */
  thinkingPhases?: Array<{ text: string; assistantIndex: number }>;
  /** Legacy live/replay segments retained for older in-progress sessions. */
  thinkingSegments?: string[];
  toolExec?: ToolExecMeta;
  /** Cross-turn complex-task cursor, stored on the latest message. */
  planState?: PlanState;
}

export function getStoredThinkingSegments(message: Partial<StoredMessage>): string[] {
  if (message.thinkingPhases?.length) return message.thinkingPhases.map(phase => phase.text).filter(Boolean);
  if (message.thinkingSegments?.length) return message.thinkingSegments.filter(Boolean);
  return message.thinking ? [message.thinking] : [];
}

export function getStoredDisplayContent(message: Partial<StoredMessage>): string {
  return message.displayContent ?? message.content ?? '';
}

export function getTranscriptThinkingSegments(message: Partial<TranscriptEntry>): string[] {
  if (message.thinkingPhases?.length) return message.thinkingPhases.map(phase => phase.text).filter(Boolean);
  return message.thinking ? [message.thinking] : [];
}

export function getTranscriptContent(message: Partial<TranscriptEntry>): string {
  return message.content ?? '';
}

export function buildTranscriptToolExec(
  message: Partial<TranscriptEntry>,
): ToolExecMeta {
  const rawResultText = typeof message.content === 'string' ? message.content : '';
  // 落盘的工具消息正文带着引擎写给模型的通知（[reuse]/[write] 那一行）。回放
  // 是人看的历史，这里只去掉尾部通知原文；正文中间同形行保持原样。
  // 已存 toolExec.resultText 优先于 content，但**同样要过一遍去尾**——旧档或
  // 外部写入的结果里藏着方言时，不能因为「已有结果」就绕过这道闸（审计 §三 B3）。
  const resultText = stripTrailingModelNotes(message.toolExec?.resultText ?? rawResultText);
  return {
    toolName: message.toolName || message.toolExec?.toolName || 'tool',
    success: message.toolExec?.success ?? !/^Error:\s/i.test(rawResultText),
    duration: message.toolExec?.duration ?? 0,
    args: message.toolExec?.args ?? message.toolCalls?.[0]?.args,
    resultText: resultText || undefined,
    resultKind: message.toolExec?.resultKind,
    resultItems: message.toolExec?.resultItems,
    resultImages: message.toolExec?.resultImages,
  };
}

function modelMessageFromStored(message: StoredMessage): Message {
  return {
    role: message.role as Message['role'],
    content: typeof message.content === 'string' ? message.content : '',
    images: message.images,
    toolCalls: message.tool_calls as Message['toolCalls'],
    toolCallId: message.tool_call_id,
    toolName: message.name,
  };
}

/** A2（2026-11-13 性能审计）：转写条目的身份指纹——role + 内容长度 + 首尾 64
 *  字符 + toolCallId。图片消息的内容是 MB 级 base64，旧实现逐条
 *  JSON.stringify 两次再做逐字符 FNV（实测单张 3.74MB 截图 ≈9.8ms/次），指纹
 *  把它压成常数级。指纹变粗之后两次「看起来一样」的消息会共用 occurrence
 *  计数，id 依旧互不相同（occurrence 不同），不会合并条目。 */
function transcriptFingerprint(role: string, content: string | null | undefined, toolCallId?: string): string {
  const text = content ?? '';
  return `${role}\u0000${text.length}\u0000${text.slice(0, 64)}\u0000${text.slice(-64)}\u0000${toolCallId ?? ''}`;
}

function stableMessageId(key: string, occurrence: number): string {
  const source = `${key}:${occurrence}`;
  let hash = 2166136261;
  for (let index = 0; index < source.length; index++) {
    hash ^= source.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `message-${(hash >>> 0).toString(16)}`;
}

function messageToolCallInfos(message: Message): StoredToolCallInfo[] {
  return (message.toolCalls ?? []).flatMap(call => {
    try {
      const args = JSON.parse(call.function.arguments);
      return [{ id: call.id, toolName: call.function.name, args: recordArgs(args) }];
    } catch {
      return [{ id: call.id, toolName: call.function.name, args: {} }];
    }
  });
}

function legacyToTranscriptDrafts(messages: StoredMessage[]): TranscriptDraft[] {
  return messages.flatMap((message, index): TranscriptDraft[] => {
    if (message.role !== 'user' && message.role !== 'assistant' && message.role !== 'tool') return [];
    const modelMessage = modelMessageFromStored(message);
    return [{
      message: modelMessage,
      modelMessageIndex: index,
      content: message.role === 'assistant' ? getStoredDisplayContent(message) : message.content,
      displayOverride: message.role === 'assistant' && !!message.displayContent,
      images: message.images,
      attachments: message.attachments,
      analysis: message.analysis,
      thinking: message.thinking,
      thinkingPhases: message.thinkingPhases,
      artifacts: message.artifacts,
      isPlanPause: message.isPlanPause,
      assessment: message.assessment,
      toolExec: message.toolExec,
      planState: message.planState,
    }];
  });
}

/**
 * P0-4（2026-11-13 性能审计）：转写/回放条目只存展示缩略图——MB 级原图
 * dataUrl 只留在 modelContext.messages（vision 请求的真输入，语义不动）。
 * 一张 2.94MB 截图 = 3.92MB base64，旧快照 modelContext + transcript 各存
 * 一份；transcript 侧换 ≤~0.5MP 缩略图后单图省 ~85%，回放气泡（宽几百 px）
 * 视觉无感。原图始终可从 path（~/.pure/attachments/ 稳定目录）取回。
 * events/回放合并链消费的是这里的产物，自动继承缩略图。
 */
function compactTranscriptImages(images?: MessageImage[]): MessageImage[] | undefined {
  if (!images?.length) return images;
  return images.map((image) =>
    image.thumbDataUrl && image.thumbDataUrl !== image.dataUrl
      ? { ...image, dataUrl: image.thumbDataUrl }
      : image,
  );
}

/**
 * 转写条目构造（P1-b 读侧复用）：指纹、id 复用与字段投影都在这里，
 * 免得恢复路径另造一套 id 规则——同一条消息在快照与日志恢复两条路上
 * 必须得到同一个 id，否则回放按 id 的关联（工具行、变体账）会断。
 */
function transcriptEntryFromDraft(
  draft: TranscriptDraft,
  occurrenceKey: string,
  occurrence: number,
  prior?: TranscriptEntry,
): TranscriptEntry {
  const message = draft.message;
  const reuseId = prior
    && prior.role === message.role
    && transcriptFingerprint(prior.role, prior.content, prior.toolCallId) === occurrenceKey
    ? prior.id
    : undefined;
  const calls = messageToolCallInfos(message);
  return {
    id: reuseId ?? stableMessageId(occurrenceKey, occurrence),
    modelMessageIndex: draft.modelMessageIndex,
    role: message.role as TranscriptEntry['role'],
    content: draft.content ?? message.content,
    internal: message.role === 'user' && message.internal ? true : undefined,
    images: compactTranscriptImages(draft.images ?? message.images),
    attachments: draft.attachments ?? message.attachments,
    pathRepairs: draft.pathRepairs,
    displayOverride: draft.displayOverride,
    toolCallId: message.toolCallId,
    toolName: message.toolName,
    toolCalls: calls.length > 0 ? calls : undefined,
    analysis: draft.analysis,
    thinking: draft.thinking,
    thinkingPhases: draft.thinkingPhases,
    artifacts: draft.artifacts,
    isPlanPause: draft.isPlanPause,
    assessment: draft.assessment,
    toolExec: draft.toolExec,
    planCard: draft.planCard,
  };
}

export function createSessionSnapshot(
  modelMessages: Message[],
  source: TranscriptDraft[] | StoredMessage[],
  uiState: Partial<SessionUiState> = {},
  statusLines: StatusLineRecord[] = [],
  /** A2（2026-11-13 性能审计）：上一份快照的 transcript。同位置、同内容的
   *  条目直接沿用旧 id，只有新增条目才计算哈希——既有条目的 id 一个都不变，
   *  事件日志按 id 的关联继续保持。不传 = 旧行为。 */
  priorTranscript: readonly TranscriptEntry[] = [],
): SessionSnapshotV3 {
  const drafts = source.length > 0 && 'message' in source[0]
    ? source as TranscriptDraft[]
    : legacyToTranscriptDrafts(source as StoredMessage[]);
  const priorByIndex = new Map<number, TranscriptEntry>();
  for (const entry of priorTranscript) priorByIndex.set(entry.modelMessageIndex, entry);
  const occurrences = new Map<string, number>();
  const transcript = drafts.map((draft) => {
    const message = draft.message;
    const content = draft.content ?? message.content;
    const occurrenceKey = transcriptFingerprint(message.role, content, message.toolCallId);
    const occurrence = occurrences.get(occurrenceKey) ?? 0;
    occurrences.set(occurrenceKey, occurrence + 1);
    return transcriptEntryFromDraft(draft, occurrenceKey, occurrence, priorByIndex.get(draft.modelMessageIndex));
  });
  const latestPlanState = [...drafts].reverse().find(draft => draft.planState !== undefined)?.planState;
  const legacy = {
    version: 2 as const,
    modelContext: { messages: modelMessages },
    transcript,
    uiState: { planState: latestPlanState ?? null, ...uiState },
  };
  return { ...snapshotV2ToV3(legacy, statusLines), transcript, revision: 0 };
}

export function createSessionSnapshotFromLegacy(messages: StoredMessage[]): SessionSnapshotV3 {
  return createSessionSnapshot(messages.map(modelMessageFromStored), messages);
}

export function mergeSessionSnapshotMetadata(
  previous: SessionSnapshotV2 | null,
  next: SessionSnapshotV2,
): SessionSnapshotV2 {
  if (!previous) return next;

  /* Legacy v2 metadata merge retained below for migration documentation. */
  const previousById = new Map<string, TranscriptEntry>();
  const previousByIndex = new Map<number, TranscriptEntry>();
  for (const entry of previous.transcript) {
    if (!previousByIndex.has(entry.modelMessageIndex)) previousByIndex.set(entry.modelMessageIndex, entry);
  }
  const transcript = (next.transcript ?? []).map(entry => {
    const priorById = previousById.get(entry.id);
    const prior = priorById && priorById.role === entry.role
      ? priorById
      : previousByIndex.get(entry.modelMessageIndex);
    if (!prior || prior.role !== entry.role) return entry;
    return {
      ...entry,
      content: entry.displayOverride ? entry.content : prior.content || entry.content,
      images: entry.images ?? prior.images,
      attachments: entry.attachments ?? prior.attachments,
      pathRepairs: entry.pathRepairs ?? prior.pathRepairs,
      displayOverride: entry.displayOverride || prior.displayOverride,
      analysis: entry.analysis ?? prior.analysis,
      thinking: entry.thinking ?? prior.thinking,
      thinkingPhases: entry.thinkingPhases ?? prior.thinkingPhases,
      artifacts: entry.artifacts ?? prior.artifacts,
      isPlanPause: entry.isPlanPause ?? prior.isPlanPause,
      assessment: entry.assessment ?? prior.assessment,
      toolExec: entry.toolExec ?? prior.toolExec,
      toolCalls: entry.toolCalls ?? prior.toolCalls,
      planCard: entry.planCard ?? prior.planCard,
    };
  });
  return { ...next, transcript, uiState: next.uiState };
}

function eventId(index: number, type: SessionEvent['type']): string {
  return `event-${index}-${type}`;
}

/**
 * 一条转写条目 → 渲染事件（P1-b 读侧复用）。快照派生（旧账迁移）与日志尾
 * 恢复两条路必须用同一套事件形状，否则恢复出来的那一回合卡面会与实时渲染
 * 不一致（工具卡、思考分段、计划卡都会走形）。
 */
function eventsFromTranscriptEntry(entry: TranscriptEntry): SessionEvent[] {
  const out: SessionEvent[] = [];
  if (entry.role === 'user') {
    out.push({ id: entry.id, type: 'user', content: entry.content ?? '', images: entry.images, attachments: entry.attachments, pathRepairs: entry.pathRepairs, internal: entry.internal });
    return out;
  }
  if (entry.analysis) out.push({ id: `${entry.id}-analysis`, type: 'analysis', content: entry.analysis });
  if (entry.planCard) out.push({ id: `${entry.id}-plan`, type: 'plan', planCard: entry.planCard });
  const phases = entry.thinkingPhases ?? (entry.thinking ? [{ text: entry.thinking, assistantIndex: 0 }] : []);
  phases.forEach((phase, index) => {
    out.push({ id: `${entry.id}-thinking-${index}`, type: 'thinking', content: phase.text });
  });
  if (entry.role === 'assistant') {
    if (entry.assessment) out.push({ id: `${entry.id}-assessment`, type: 'assessment', assessment: entry.assessment });
    if (entry.content) out.push({ id: `${entry.id}-assistant`, type: 'assistant', content: entry.content, isPlanPause: entry.isPlanPause });
    for (const call of entry.toolCalls ?? []) out.push({ id: `${entry.id}-call-${call.id}`, type: 'tool_call', toolCallId: call.id, toolName: call.toolName, toolCalls: [call] });
    if (entry.artifacts?.length) out.push({ id: `${entry.id}-artifacts`, type: 'artifact', artifacts: entry.artifacts });
  } else if (entry.role === 'tool') {
    out.push({ id: `${entry.id}-result`, type: 'tool_result', content: entry.content ?? '', toolCallId: entry.toolCallId, toolName: entry.toolName, toolExec: entry.toolExec });
  }
  return out;
}

function snapshotV2ToV3(snapshot: SessionSnapshotV2Legacy, statusLines: StatusLineRecord[] = []): SessionSnapshotV3 {
  const events: SessionEvent[] = [];
  // 瞬态行只活在当前界面：事件流与账本都不带它们，重载/回放不复活。
  const keptStatusLines = statusLines.filter(line => !line.transient);
  // 状态叙述行按 afterIndex 锚定拼接（见 StatusLineRecord）：锚点消息的全部
  // 事件落完后插入，多条同锚保持入账次序；锚 -1（首条消息之前）排最前。
  // 实时转写里这些行就长在消息与工具卡之间——拼接后回放的顺序与实况一致。
  const statusByAnchor = new Map<number, StatusLineRecord[]>();
  let statusSeq = 0;
  for (const line of keptStatusLines) {
    const list = statusByAnchor.get(line.afterIndex);
    if (list) list.push(line);
    else statusByAnchor.set(line.afterIndex, [line]);
  }
  const flushStatuses = (anchor: number): void => {
    const list = statusByAnchor.get(anchor);
    if (!list) return;
    statusByAnchor.delete(anchor);
    for (const line of list) {
      events.push({ id: `status-${statusSeq++}`, type: 'status', content: line.text, kind: line.kind, error: line.error });
    }
  };
  flushStatuses(-1);
  for (const entry of snapshot.transcript) {
    events.push(...eventsFromTranscriptEntry(entry));
    flushStatuses(entry.modelMessageIndex);
  }
  return { version: 3, modelContext: snapshot.modelContext, events, uiState: snapshot.uiState, transcript: snapshot.transcript, statusLines: keptStatusLines.length > 0 ? keptStatusLines : undefined };
}

/**
 * 2a7c950 旧账修复（2026-09-27，用户报「切历史会话 pure 先思考、人的输入在
 * 后面，时间反了」）：规划叙述曾被直接 push 进转录，排在用户请求之前——真
 * 实时序是先请求后思考。载入即治：把首条用户条目之前的 assistant 连段搬回
 * 用户之后，modelMessageIndex 与状态行锚点同步重排，回放、后续模型上下文、
 * 再次持久化都按真实时序走。正常数据原样返回。只治会话开头的倒置（用户报
 * 的正是“第一句就反了”）；后续回合的同类倒置没有形状判据（回合以 assistant
 * 收尾是常态），由源头修复兜住——新回合的叙述改为押账待插
 * （见 mergeTranscriptWithTurn），不再先进 canonical。
 */
const IDENTITY_ANCHOR_REMAP = (index: number): number => index;

function healLeadingNarrationEntries(entries: TranscriptEntry[]): { entries: TranscriptEntry[]; remapAnchor: (index: number) => number } {
  const firstUser = entries.findIndex(entry => entry.role === 'user');
  if (firstUser <= 0) return { entries, remapAnchor: IDENTITY_ANCHOR_REMAP };
  const head = entries.slice(0, firstUser);
  if (head.length === 0 || head.some(entry => entry.role !== 'assistant')) return { entries, remapAnchor: IDENTITY_ANCHOR_REMAP };
  const narratorIndices = head.map(entry => entry.modelMessageIndex);
  if (narratorIndices.some(index => !Number.isFinite(index))) return { entries, remapAnchor: IDENTITY_ANCHOR_REMAP };
  const base = Math.min(...narratorIndices);
  const userIndex = entries[firstUser].modelMessageIndex;
  const healed = [
    { ...entries[firstUser], modelMessageIndex: base },
    ...head.map(entry => ({ ...entry, modelMessageIndex: entry.modelMessageIndex + 1 })),
    ...entries.slice(firstUser + 1),
  ];
  const remapAnchor = (index: number): number => {
    if (index === userIndex) return base;
    if (narratorIndices.includes(index)) return index + 1;
    return index;
  };
  return { entries: healed, remapAnchor };
}

function healLeadingNarrationEvents(events: SessionEvent[]): SessionEvent[] {
  const firstUser = events.findIndex(event => event.type === 'user');
  if (firstUser <= 0) return events;
  const head = events.slice(0, firstUser);
  // 叙述家族三件套：thinking / assistant 正文 / analysis（预检叙述的事件形态，
  // 与条目侧「assistant 条目驮 analysis」同源——条目侧天然覆盖，事件侧得点名）。
  // status 一并算内：插话收执这类状态行锚 -1 时会被 flushStatuses(-1) 拼到
  // 整段最顶上，压在第一条用户输入前面（2026-09-27 画图会话实证、2026-09-29
  // 用户再报「开局插话改前提，收执标签占了历史会话第一行」）——实时序里它
  // 们都在用户开口之后，与叙述同一类倒置。
  if (head.length === 0 || head.some(event => event.type !== 'thinking' && event.type !== 'assistant' && event.type !== 'analysis' && event.type !== 'status')) return events;
  return [events[firstUser], ...head, ...events.slice(firstUser + 1)];
}

export function normalizeSessionSnapshot(raw: unknown): SessionSnapshot {
  if (raw && typeof raw === 'object') {
    const candidate = raw as { version?: unknown; modelContext?: { messages?: unknown }; events?: unknown; transcript?: unknown; messages?: unknown; uiState?: SessionUiState };
    if (candidate.version === 3 && candidate.modelContext && Array.isArray(candidate.events)) {
      // 载入即治叙述倒置（2a7c950 旧账，见 healLeadingNarrationEntries）：
      // 条目、事件、模型上下文三份视图同治，状态行锚点随条目重排。
      const healedTranscript = healLeadingNarrationEntries(
        Array.isArray(candidate.transcript) ? candidate.transcript as TranscriptEntry[] : [],
      );
      const rawStatusLines = Array.isArray((candidate as { statusLines?: unknown }).statusLines)
        ? (candidate as { statusLines: StatusLineRecord[] }).statusLines.filter(line => !line.transient) : undefined;
      return {
        version: 3,
        revision: typeof (candidate as { revision?: unknown }).revision === 'number' ? (candidate as { revision: number }).revision : 0,
        modelContext: { messages: relocatePreflightNarration((candidate.modelContext.messages ?? []) as Message[]) },
        events: healLeadingNarrationEvents(candidate.events as SessionEvent[]),
        uiState: candidate.uiState ?? {},
        transcript: healedTranscript.entries,
        statusLines: rawStatusLines?.map(line => ({ ...line, afterIndex: healedTranscript.remapAnchor(line.afterIndex) })),
      };
    }
    if (candidate.version === 2 && candidate.modelContext && Array.isArray(candidate.transcript)) {
      // v2 同治：条目搬正后事件由 snapshotV2ToV3 派生，顺序自然跟上。
      const healedTranscript = healLeadingNarrationEntries(candidate.transcript as TranscriptEntry[]);
      // 账本要走第二参（snapshotV2ToV3 不读对象上的 statusLines 字段）——
      // 旧账里的活状态行不传就在派生时静默丢掉。
      const legacyLines = Array.isArray((candidate as { statusLines?: unknown }).statusLines)
        ? (candidate as { statusLines: StatusLineRecord[] }).statusLines : undefined;
      const derived = snapshotV2ToV3({
        ...(candidate as unknown as SessionSnapshotV2Legacy),
        transcript: healedTranscript.entries,
        modelContext: { messages: relocatePreflightNarration((candidate.modelContext.messages ?? []) as Message[]) },
      }, legacyLines);
      // 派生事件同样过一遍开头治理：旧账 statusLines 里锚 -1 的行会被
      // flushStatuses(-1) 拼在最前，与 v3 旧账同病，同治。
      return { ...derived, events: healLeadingNarrationEvents(derived.events) };
    }
    if (Array.isArray(candidate.messages)) return createSessionSnapshotFromLegacy(candidate.messages as StoredMessage[]);
  }
  return { version: 3, modelContext: { messages: [] }, events: [], transcript: [], uiState: {} };
}

/**
 * Preserve stored-only transcript metadata across re-persists. persistSession
 * rebuilds the entire stored transcript from the in-memory Message[] on every
 * turn, and in-memory messages never carry these fields (analysis, thinking
 * phases, the rendered display snapshot) — so without this merge a follow-up
 * turn would silently wipe the preflight analysis and reasoning trace of every
 * earlier turn. Messages are matched by position (the transcript is a
 * monotonic sequence, trimmed identically on both sides by limitStoredMessages)
 * and only when the role agrees; the current turn's values always win.
 */
export function mergeStoredMetadata(prev: StoredMessage[], next: StoredMessage[]): StoredMessage[] {
  const prevByIndex = new Map<number, StoredMessage>();
  prev.forEach((message, index) => prevByIndex.set(index, message));
  return next.map((message, index) => {
    const prior = prevByIndex.get(index);
    if (!prior || prior.role !== message.role) return message;
    return {
      ...message,
      analysis: message.analysis ?? prior.analysis,
      thinkingPhases: message.thinkingPhases ?? prior.thinkingPhases,
      thinking: message.thinking ?? prior.thinking,
      thinkingSegments: message.thinkingSegments ?? prior.thinkingSegments,
      displayContent: message.displayContent ?? prior.displayContent,
    };
  });
}

export interface StoredToolCallInfo {
  id: string;
  toolName: string;
  args: Record<string, unknown>;
}

function recordArgs(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function getStoredToolCallInfos(message: Partial<StoredMessage>): StoredToolCallInfo[] {
  if (!Array.isArray(message.tool_calls)) return [];
  return message.tool_calls.flatMap((raw): StoredToolCallInfo[] => {
    if (!raw || typeof raw !== 'object') return [];
    const call = raw as { id?: unknown; name?: unknown; function?: { name?: unknown; arguments?: unknown } };
    const fn = call.function;
    const id = typeof call.id === 'string' ? call.id : '';
    const toolName = typeof fn?.name === 'string'
      ? fn.name
      : typeof call.name === 'string' ? call.name : '';
    if (!toolName) return [];
    let args: Record<string, unknown> = {};
    const rawArgs = fn?.arguments;
    if (typeof rawArgs === 'string') {
      try { args = recordArgs(JSON.parse(rawArgs)); } catch { args = {}; }
    } else {
      args = recordArgs(rawArgs);
    }
    return [{ id, toolName, args }];
  });
}

export function buildStoredToolExec(
  message: Partial<StoredMessage>,
  call?: StoredToolCallInfo,
): ToolExecMeta {
  // 与 buildTranscriptToolExec 同一道闸：落盘正文的尾部可能还留着模型方言通知
  // （旧档，或换墓碑前留底的原文）。造 meta 时就去尾，别指望每个渲染端都记得洗。
  const resultText = stripTrailingModelNotes(typeof message.content === 'string' ? message.content : '');
  const toolName = message.name || call?.toolName || 'tool';
  return {
    toolName,
    success: !/^Error:\s/i.test(resultText),
    duration: 0,
    args: call?.args,
    resultText: resultText || undefined,
  };
}

export interface SessionMeta {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  /** Per-session workspace ('' = no workspace; sessions are fully independent). */
  workspace?: string;
}

/**
 * 对话窗口（直播内存与持久化消息账同限）。2026-11-17 从 400 放宽到 800：
 * 400 是「历史会话还原不全」的源头——直播数组与快照同上限，长会话（约
 * 30-50 个工作回合）的头部回合在直播层就被裁掉，快照无从保存。模型上下文
 * 的真实约束是引擎内的 token 预算修剪（ContextEngine，超阈触发摘要压缩，
 * send 路径的 historyMessages 每回合过闸），条数只是粗护栏；护栏放宽到
 * 800（≈60-100 回合）让渲染史活得久一倍，token 修剪仍是预算权威。
 */
export const MAX_PERSISTED_MESSAGES = 800;

/**
 * 渲染史（snapshot.transcript / snapshot.events）的体量护栏（2026-11-17
 * 解耦刀的闸）：条目数与字节双预算，按回合边界尾留。消息窗口放宽后，大会
 * 话的渲染史不许跟着无界膨胀——快照的体量天花板由它守（2026-11-13 性能
 * 审计的 11MB 判例不许复辟：整份快照的 invoke 解析在主线程）。transcript
 * 与 events 是同一渲染史的两份序列化（投影正源是 events），各自独立裁剪、
 * 各自对齐到回合头。
 */
export const MAX_RENDER_HISTORY_ENTRIES = 2_400;
export const MAX_RENDER_HISTORY_BYTES = 5 * 1024 * 1024;

/** Keep complete user turns so assistant tool calls never detach from their results. */
export function limitConversationMessages<T extends { role: string }>(messages: T[], max = MAX_PERSISTED_MESSAGES): T[] {
  if (messages.length <= max) return messages;
  const system = messages[0]?.role === 'system' ? [messages[0]] : [];
  const body = messages.slice(system.length);
  const turns: T[][] = [];
  let current: T[] = [];
  for (const message of body) {
    if (message.role === 'user' && current.length > 0) {
      turns.push(current);
      current = [];
    }
    current.push(message);
  }
  if (current.length > 0) turns.push(current);

  const budget = Math.max(1, max - system.length);
  const selected: T[][] = [];
  let count = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    if (count + turn.length > budget) {
      if (selected.length === 0) {
        // A single pathological turn may exceed the bound. Keep only its user
        // message rather than splitting an assistant/tool round into the next
        // context window. The persisted plan cursor is also mirrored onto the
        // latest user message by chat.ts, so it remains recoverable here.
        selected.unshift(turn.slice(0, 1));
      }
      break;
    }
    selected.unshift(turn);
    count += turn.length;
  }
  return system.concat(selected.flat()).slice(0, max);
}

export function limitStoredMessages(messages: StoredMessage[], max = MAX_PERSISTED_MESSAGES): StoredMessage[] {
  const bounded = limitConversationMessages(messages, max);
  const latestPlanState = [...messages].reverse().find((message) => message.planState)?.planState;
  if (!latestPlanState || bounded.some((message) => message.planState === latestPlanState)) return bounded;
  if (bounded.length === 0) return bounded;
  const last = bounded.length - 1;
  bounded[last] = { ...bounded[last], planState: latestPlanState };
  return bounded;
}

/** One send() turn's latency breakdown (first-token observability). Written
 * once per turn in chat.ts — the stamps name the pre-request stages so a slow
 * first reply can be attributed (hidden router vs probe vs MCP wait vs model).
 * All durations are integer ms; null means "never reached" / "no output". */
export interface TurnTiming {
  /** Turn start (send() entry), epoch ms. */
  ts: number;
  /** Send → first streamed token (reasoning or answer). Null if the turn ended without streaming anything. */
  ttftMs: number | null;
  /** Time awaiting the one-shot runtime probe (≈0 once cached). */
  probeMs: number | null;
  /** Bounded MCP waits on the critical path (connect budget + resource prefetch). */
  contextMs: number | null;
  /** Send → 引擎首个事件（GUI 前置之后的装配/引擎启动段）。ttft 减它 ≈ 线上
   * 首字——冷连接税/provider 首字就藏在这一段，冷启动归因靠它分账。 */
  engineMs: number | null;
  /** Send → turn end (completed, failed, or aborted). */
  totalMs: number | null;
  /** 第 2 期第四刀：本回合的分支账——一等分支事件落成的流水（叫停/续跑/
   *  自愈重试）。没有分支事件就不写字段（"无话可说"与"零事件"分开）。 */
  branches?: BranchEventRecord[];
  /** 刀 6/7 诊断：本回合生效的分量档位（判定或继承所得，气泡已撤后这是
   *  档位在真机唯一可观察面——验收/排障读这里）。 */
  workOrderRegister?: 'draft' | 'spike' | 'production';
  /** 修 5：本回合 provider 报的计费账（含缓存命中/未命中）。会话统计只有
   *  全期累计，缓存被哪一回合打掉无从归因——逐回合账读这里；provider 没
   *  报 usage 就不写字段（与 branches 同款：没报与零分开）。 */
  usage?: TokenUsage;
  /** 本回合每一发请求的原始 usage（最近 200 发），逐步骤看 prompt 体积与
   *  cache 命中随压缩的变化；只在引擎 Completed 带了 requestUsages 时写。 */
  requests?: TokenUsage[];
  /** 每发请求的 token 构成（最近 200 发）：system / 工具 schema / 历史 /
   *  工具结果 / reasoning，定位常驻成本与裁剪效果。 */
  requestCompositions?: RequestTokenComposition[];
  /** 本回合按触发原因分的压缩次数（与 sessionStats.compactionReasons 同键）。 */
  compactionReasons?: Record<string, number>;
}

/** 一条分支事件记录（第 2 期第四刀）：分支事件一等化后的落账形态。 */
export interface BranchEventRecord {
  /** Epoch ms of the event. */
  at: number;
  /** Delegation toolCallId that spawned the branch. */
  callId: string;
  agentName: string;
  /** 分支事件种类（与 SubagentActivityEvent.kind 对应）。 */
  kind: 'branch_aborted' | 'branch_resumed' | 'branch_retrying';
  /** branch_aborted 的结局；其他种类不带。 */
  outcome?: 'paused' | 'stopped';
  /** branch_retrying 的轮次。 */
  attempt?: number;
  /** branch_retrying 的原因摘要。 */
  cause?: string;
}

export interface SessionStats {
  // 右侧栏是左侧对话的数据化呈现：这些字段一律随会话走，跨关闭应用/隔天
  // 从历史唤起继续累计，不跟「本次程序运行」重置。turnTimings 是唯一的
  // 有界窗口（最近 20 条），其余计数与清单都是会话级全量。
  /** Provider id the session ran on (cost is priced per provider family). */
  provider?: string;
  /** Aggregated billing usage across every turn in this session. */
  usage?: TokenUsage;
  /** Number of internal LLM interaction rounds in the latest agent run.
   *  只取峰值：预算/诊断用，不用于面板的跨天累计。 */
  turns?: number;
  /** 跨会话、跨重启累计的模型交互轮数。每次引擎 run 的 `Completed` 把该
   *  run 的 `turnCount` 加进来；旧档没有这个字段时以 `turns` 峰值播种，
   *  免得历史会话恢复后从 0 重新起算。 */
  totalTurns?: number;
  /** Context compactions actually applied in this session (proactive, reactive,
   *  idle pre-pass). 埋点（2026-12）：压缩是缓存前缀最大的破坏源，按会话计数
   *  才能拿到「多久压一次 / 命中率与压缩次数的关系」，而不是凭体感排期。 */
  compactions?: number;
  /** 按触发原因分的压缩次数（cache-cold / hard-budget / stale-write /
   *  provider-rejected / timeout-salvage…）：校准 60K 冷水位与压缩震荡。 */
  compactionReasons?: Record<string, number>;
  /** 压缩回收的估算 token 净变化（压缩前 − 压缩后，可负）：与 auxUsage
   *  的 compaction 栏同屏回答「压缩省了多少 / 摘要花了多少」（2026-12-28）。 */
  compactionSavedTokens?: number;
  /** 压缩整组驱逐的消息条数累计（与 netSavedTokens 配套，便于判读收益来源）。 */
  compactionEvictedMessages?: number;
  /** 后台辅助调用次数（reflect = 回合末反思，sideAnswer = 插话旁答，
   *  compaction = L2 摘要）。与主回合轮次分开记，才能确认轻档适配器是否在被调用。 */
  auxCalls?: Record<string, number>;
  /** 后台辅助调用按类别累计的 token 用量：单独成账，避免把轻档调用的
   *  消耗混进主回合 usage 掩盖长思考抬头的信号。 */
  auxUsage?: Record<string, TokenUsage>;
  /** Latency breakdown of recent turns (oldest first, capped — the newest 20). */
  turnTimings?: TurnTiming[];
  /** web_search history (query + timestamp). */
  searches: Array<{ query: string; ts: number }>;
  /** One latest entry per normalized file path. */
  fileWrites: Array<{ path: string; ts: number; success: boolean }>;
  /** read_file history. */
  fileReads: Array<{ path: string; ts: number }>;
  /** execute_command history. */
  commands: Array<{ command: string; ts: number; success: boolean }>;
  /** 跨回合命令复用命中次数（2026-12-06 第 4 步）。独立计数、不进 `commands`：
   *  复用的结果没有真执行，混进命令历史会让「跑了几条命令」失去口径。灰度
   *  期间靠它与 commands.length 对比，判断省下的执行与是否误伤。 */
  commandReuseHits?: number;
  /** 子 agent 里的账本命中次数（2026-12-07）。单独一栏：委派路径的复用发生在
   *  分支自己的引擎里，宿主的 ToolResult 观测面看不到它；不分栏就等于把
   *  「子 agent 有没有真的省下执行」这件事藏起来。 */
  subagentCommandReuseHits?: number;
  /** 模型侧通知的跟做率（2026-12-09，审计 §8.5）：write 成本提醒后是否改用
   *  edit_file / append，parallel 拆分提醒后是否真的委派。只记计数不记内容，
   *  面板据此回答「这些通知到底有没有用」而不是靠体感。 */
  noteFollowThrough?: NoteFollowThroughStats;
}

/** Normalize the spelling used as the identity key for a written file. */
export function normalizeFileWritePath(path: string, workspace = ''): string {
  const raw = path.trim().replaceAll('\\', '/').replace(/\/{2,}/g, '/');
  if (!raw) return '';
  const drive = raw.match(/^[A-Za-z]:\//)?.[0] ?? '';
  const absolute = raw.startsWith('/') || !!drive;
  const body = drive ? raw.slice(drive.length) : raw.replace(/^\//, '');
  const parts: string[] = [];
  for (const part of body.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..' && parts.length > 0 && parts[parts.length - 1] !== '..') {
      parts.pop();
    } else if (part !== '..' || !absolute) {
      parts.push(part);
    }
  }
  const normalized = parts.join('/');
  const result = drive ? `${drive}${normalized}` : absolute ? `/${normalized}` : normalized;
  const workspaceKey = workspace ? normalizeFileWritePath(workspace) : '';
  if (workspaceKey && result !== workspaceKey && result.startsWith(`${workspaceKey}/`)) {
    return result.slice(workspaceKey.length + 1);
  }
  return result;
}

/** Collapse legacy/repeated write entries to the latest state for each file. */
export function dedupeFileWrites(
  entries: Array<{ path: string; ts: number; success: boolean }>,
  workspace = '',
): Array<{ path: string; ts: number; success: boolean }> {
  const unique = new Map<string, { path: string; ts: number; success: boolean }>();
  for (const entry of entries) {
    const key = normalizeFileWritePath(entry.path, workspace);
    if (!key) continue;
    const current = unique.get(key);
    if (!current || entry.ts >= current.ts) {
      unique.set(key, { path: key, ts: entry.ts, success: entry.success });
    }
  }
  return [...unique.values()];
}

/** Group file-write activity by normalized path and expose each file's latest status. */
export function groupFileWrites(
  entries: Array<{ path: string; ts: number; success: boolean }>,
  workspace = '',
): Array<{ path: string; ts: number; success: boolean }> {
  const latest = new Map<string, { path: string; ts: number; success: boolean }>();
  for (const entry of entries) {
    const key = normalizeFileWritePath(entry.path, workspace);
    if (!key) continue;
    const current = latest.get(key);
    if (!current || entry.ts >= current.ts) {
      latest.set(key, { path: key, ts: entry.ts, success: entry.success });
    }
  }
  return [...latest.values()].sort((a, b) => b.ts - a.ts);
}

function normalizeTokenUsageMap(raw: unknown): Record<string, TokenUsage> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, TokenUsage> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const src = value as Record<string, unknown>;
    const usage: TokenUsage = {};
    for (const field of ['promptTokens', 'completionTokens', 'cacheHitTokens', 'cacheMissTokens'] as const) {
      const n = src[field];
      if (typeof n === 'number' && Number.isFinite(n) && n >= 0) usage[field] = Math.floor(n);
    }
    if (Object.keys(usage).length > 0) out[key] = usage;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeReasonCounts(raw: unknown): Record<string, number> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || typeof value !== 'number' || !Number.isFinite(value) || value <= 0) continue;
    out[key] = Math.floor(value);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeStats(stats: SessionStats): SessionStats {
  const turns = Number.isFinite(stats.turns) ? Math.max(0, Math.floor(stats.turns as number)) : 0;
  // 旧档只有单次 run 峰值没有累计字段：拿峰值播种，历史会话接着长，不从 0 起。
  const totalTurns = Number.isFinite(stats.totalTurns)
    ? Math.max(0, Math.floor(stats.totalTurns as number))
    : turns;
  const compactions = Number.isFinite(stats.compactions) ? Math.max(0, Math.floor(stats.compactions as number)) : 0;
  const compactionReasons = normalizeReasonCounts(stats.compactionReasons);
  const auxCalls = normalizeReasonCounts(stats.auxCalls);
  const auxUsage = normalizeTokenUsageMap(stats.auxUsage);
  const commandReuseHits = Number.isFinite(stats.commandReuseHits) ? Math.max(0, Math.floor(stats.commandReuseHits as number)) : 0;
  const subagentCommandReuseHits = Number.isFinite(stats.subagentCommandReuseHits) ? Math.max(0, Math.floor(stats.subagentCommandReuseHits as number)) : 0;
  const compactionSavedTokens = Number.isFinite(stats.compactionSavedTokens)
    ? Math.trunc(stats.compactionSavedTokens as number)
    : undefined;
  const compactionEvictedMessages = Number.isFinite(stats.compactionEvictedMessages)
    && (stats.compactionEvictedMessages as number) > 0
    ? Math.floor(stats.compactionEvictedMessages as number)
    : undefined;
  // 先剥掉待规范化的字段再展开：只写「有效才带」，无效/脏值不得随 ...stats 漏回去。
  const {
    compactionReasons: _rawReasonCounts,
    auxCalls: _rawAuxCalls,
    auxUsage: _rawAuxUsage,
    compactionSavedTokens: _rawSavedTokens,
    compactionEvictedMessages: _rawEvictedMessages,
    ...rest
  } = stats;
  void _rawReasonCounts;
  void _rawAuxCalls;
  void _rawAuxUsage;
  void _rawSavedTokens;
  void _rawEvictedMessages;
  return {
    ...rest,
    turns,
    totalTurns,
    compactions,
    ...(compactionReasons ? { compactionReasons } : {}),
    ...(compactionSavedTokens !== undefined ? { compactionSavedTokens } : {}),
    ...(compactionEvictedMessages !== undefined ? { compactionEvictedMessages } : {}),
    ...(auxCalls ? { auxCalls } : {}),
    ...(auxUsage ? { auxUsage } : {}),
    commandReuseHits,
    subagentCommandReuseHits,
    noteFollowThrough: normalizeNoteFollowThrough(stats.noteFollowThrough),
    fileWrites: dedupeFileWrites(stats.fileWrites ?? []),
  };
}

/** 一次引擎 run 收口时把它的内部轮数并进累计字段；返回是否真变了。
 *  `turns` 仍保留峰值语义，预算/诊断按原口径读取。 */
export function addRunTurns(stats: SessionStats, runTurnCount: number): boolean {
  if (!Number.isFinite(runTurnCount)) return false;
  const delta = Math.floor(runTurnCount);
  if (delta <= 0) return false;
  const seed = Number.isFinite(stats.totalTurns)
    ? Math.max(0, Math.floor(stats.totalTurns as number))
    : Math.max(0, Math.floor(stats.turns ?? 0));
  stats.totalTurns = seed + delta;
  return true;
}

/** Update one file's activity without adding a duplicate sidebar row. */
export function upsertFileWrite(
  entries: Array<{ path: string; ts: number; success: boolean }>,
  entry: { path: string; ts: number; success: boolean },
  workspace = '',
): void {
  const key = normalizeFileWritePath(entry.path, workspace);
  if (!key) return;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (normalizeFileWritePath(entries[i].path, workspace) === key) entries.splice(i, 1);
  }
  entries.push({ path: key, ts: entry.ts, success: entry.success });
}

function normalizeLoadedStats(data: Partial<SessionStats>): SessionStats {
  return normalizeStats({
    provider: data.provider,
    usage: data.usage,
    turns: data.turns,
    totalTurns: data.totalTurns,
    compactions: data.compactions,
    compactionReasons: data.compactionReasons,
    compactionSavedTokens: data.compactionSavedTokens,
    compactionEvictedMessages: data.compactionEvictedMessages,
    auxCalls: data.auxCalls,
    auxUsage: data.auxUsage,
    searches: data.searches ?? [],
    fileWrites: data.fileWrites ?? [],
    fileReads: data.fileReads ?? [],
    commands: data.commands ?? [],
    commandReuseHits: data.commandReuseHits,
    subagentCommandReuseHits: data.subagentCommandReuseHits,
    noteFollowThrough: data.noteFollowThrough,
    // Latency records survive the load path like every other stat; entries
    // missing the ttft stamp still aggregate correctly (filtered by type).
    turnTimings: data.turnTimings ?? [],
  });
}

function fileWritesNeedMigration(raw: unknown, normalized: SessionStats['fileWrites']): boolean {
  if (!Array.isArray(raw) || raw.length !== normalized.length) return Array.isArray(raw) || normalized.length > 0;
  return raw.some((entry, index) => {
    const item = entry as Partial<SessionStats['fileWrites'][number]> | null;
    const current = normalized[index];
    return !item || item.path !== current.path || item.ts !== current.ts || item.success !== current.success;
  });
}

// Runtime detection: previously this did `!!(await import('@tauri-apps/api/core')).invoke`,
// which is ALWAYS true — @tauri-apps/api/core exports `invoke` even outside the
// Tauri runtime (plain Vite dev), so deleteSession/deleteAllSessions/saveSessionWorkspace
// would try to call window.__TAURI_INTERNALS__ (undefined) and throw. isTauriRuntime()
// checks for the actual __TAURI_INTERNALS__ global instead.
import { isTauriRuntime, tauriInvoke } from '../shared/tauri';
import { t } from '../shared/i18n';
import { showToast } from '../shared/toast';
const tauriAvailable = isTauriRuntime();
const TAURI_IO_TIMEOUT_MS = 10_000;

function withTauriTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`${label} timed out after ${TAURI_IO_TIMEOUT_MS}ms`));
    }, TAURI_IO_TIMEOUT_MS);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function resolveWithin(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    promise.then(finish, finish);
  });
}

// ── Tauri backend (filesystem via Rust commands) ──

// Raw shapes returned by the Rust commands. These mirror the serde structs in
// src-tauri and are validated/normalized by the normalize* helpers below;
// typing them here catches schema drift at compile time instead of leaking
// `any` through every load path. `snapshot` is `unknown` because the raw
// session payload predates SESSION_SNAPSHOT_VERSION and normalizeSessionSnapshot
// accepts both the bare snapshot and the legacy whole-object form.
interface RawLoadLastPayload {
  sessionId?: string;
  snapshot?: unknown;
  workspace?: string;
  model?: string;
  provider?: string;
}
interface RawLoadSessionPayload {
  snapshot?: unknown;
  workspace?: string;
  model?: string;
  provider?: string;
}
interface RawSessionMeta {
  id?: string;
  title?: string;
  createdAt?: number;
  updatedAt?: number;
  messageCount?: number;
  workspace?: string;
}

// 消息账本按会话缓存「上一份已落盘数组」（P0 续）。只留最近 3 份：切会话是
// 常态，但每个历史会话的 10MB 数组都常驻会把窗口堆爆；未命中退回整段重写。
const sessionMessageCache = createSessionMessageCache(3);

async function writeMessagePlan(sessionId: string, plan: MessageWritePlan): Promise<void> {
  const chunks = chunkMessagesByBytes(plan.items);
  if (chunks.length === 0) {
    // 纯截断（消息变短、前缀全部相同）：只把侧车尾巴切掉。
    await withTauriTimeout(
      tauriInvoke('save_session_messages', { sessionId, offset: plan.offset, items: [], reset: true }),
      'save_session_messages',
    );
    return;
  }
  let offset = plan.offset;
  for (let index = 0; index < chunks.length; index += 1) {
    await withTauriTimeout(
      tauriInvoke('save_session_messages', {
        sessionId,
        offset,
        items: chunks[index],
        // 只有第一块从 offset 起重写，后续块接在它后面追加。
        reset: plan.reset && index === 0,
      }),
      'save_session_messages',
    );
    offset += chunks[index].length;
  }
}

/** 只发消息账的增量：纯追加发新尾巴，compaction 从第一个不同处重写。
 *  重写按 ~512KB 分块，保证单次 invoke 的 stringify/clone 落在一帧预算内。 */
async function persistSessionMessages(sessionId: string, messages: readonly Message[]): Promise<void> {
  const plan = sessionMessageCache.plan(sessionId, messages);
  if (!plan.reset && plan.items.length === 0) return;
  try {
    await writeMessagePlan(sessionId, plan);
  } catch (error) {
    // 双窗同会话 / 计数文件陈旧：本地基线对不上侧车。丢弃基线整段重写一次；
    // 只报错不回落，这个会话之后每一拍都会撞同一个 offset，盘上永远停更。
    if (!isMessageOffsetMismatch(error)) throw error;
    sessionMessageCache.forget(sessionId);
    await writeMessagePlan(sessionId, { offset: 0, items: [...messages], reset: true });
  }
  // 写失败时不记账：下一拍会从旧基线重新算，最多多写一次，绝不漏消息。
  sessionMessageCache.remember(sessionId, messages);
}

async function tauriSave(sessionId: string, snapshot: SessionSnapshotV2, workspace: string, model?: string, provider?: string): Promise<void> {
  // 会话级模型覆盖（2026-11-06）：随 save_session 落 session.json；undefined
  // 时 Rust 侧保留旧档值（read-modify-write 的旁路保存不洗掉用户选择）。
  // P0-2（2026-11-13 性能审计）：Rust 返回落盘字节数，checkpoint 节流闸拿
  // 它当「上一份快照的真实体量」——JS 侧拿不到 IPC 序列化字节。
  //
  // P0 续（2026-11-30）：messages 不再随快照过 IPC。先写侧车增量，再写只含
  // 元数据/transcript/events 的快照——session.json 不再随会话线性膨胀。
  const messages = snapshot.modelContext.messages;
  await persistSessionMessages(sessionId, messages);
  const bytes = await withTauriTimeout(tauriInvoke<number>('save_session', {
    sessionId,
    snapshot: { ...snapshot, modelContext: { messages: [] } },
    workspace,
    model: model || undefined,
    provider: provider || undefined,
    messageCount: messages.length,
    title: extractTitle(messages),
  }), 'save_session');
  if (typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0) {
    sessionSnapshotBytes.set(sessionId, bytes);
  }
}

/** 上一份成功落盘快照的真实字节（P0-2）：无记录（新会话/纯 localStorage
 *  dev 路径）返回 0，闸门自然回退到增量口径，小会话行为不变。 */
export function lastPersistedSnapshotBytes(sessionId: string): number {
  return sessionSnapshotBytes.get(sessionId) ?? 0;
}

const sessionSnapshotBytes = new Map<string, number>();

// A2（2026-11-13 性能审计）：最近一份 transcript，供 createSessionSnapshot 复用
// 已有条目的 id（同位置 + 同指纹 → 不重算哈希）。只缓存最近几个会话，避免切换
// 会话时把每份 transcript 常驻内存；超过上限按插入顺序淘汰最旧的。
const TRANSCRIPT_CACHE_SESSIONS = 4;
const sessionTranscripts = new Map<string, readonly TranscriptEntry[]>();

function rememberTranscript(sessionId: string, transcript: readonly TranscriptEntry[] | undefined): void {
  if (!sessionId || !transcript) return;
  sessionTranscripts.delete(sessionId);
  sessionTranscripts.set(sessionId, transcript);
  while (sessionTranscripts.size > TRANSCRIPT_CACHE_SESSIONS) {
    const oldest = sessionTranscripts.keys().next().value;
    if (oldest === undefined) break;
    sessionTranscripts.delete(oldest);
  }
}

/** 上一份落盘/载入快照的 transcript（A2）：没有记录时返回空数组，调用方自然
 *  回退到「每个条目重算 id」的旧行为。 */
export function lastSavedTranscript(sessionId: string): readonly TranscriptEntry[] {
  return sessionTranscripts.get(sessionId) ?? [];
}

async function tauriSaveWorkspace(sessionId: string, workspace: string): Promise<void> {
  await withTauriTimeout(tauriInvoke('save_session_workspace', { sessionId, workspace }), 'save_session_workspace');
}

async function tauriLoadLast(): Promise<{ sessionId: string; snapshot: SessionSnapshotV2; workspace: string; model?: string; provider?: string } | null> {
  const data = await withTauriTimeout<RawLoadLastPayload | null>(tauriInvoke<RawLoadLastPayload | null>('load_last_session'), 'load_last_session');
  if (!data) return null;
  const snapshot = normalizeSessionSnapshot(data.snapshot ?? data);
  const sessionId = data.sessionId ?? '';
  // 恢复基线：下一次保存从这个数组算增量，而不是整段重写。
  sessionMessageCache.remember(sessionId, snapshot.modelContext.messages);
  return {
    sessionId,
    snapshot,
    workspace: data.workspace ?? '',
    model: data.model || undefined,
    provider: data.provider || undefined,
  };
}

async function tauriLoad(sessionId: string): Promise<LoadedSession | null> {
  const data = await withTauriTimeout<RawLoadSessionPayload | null>(tauriInvoke<RawLoadSessionPayload | null>('load_session', { sessionId }), 'load_session');
  if (!data) return null;
  const snapshot = normalizeSessionSnapshot(data.snapshot ?? data);
  sessionMessageCache.remember(sessionId, snapshot.modelContext.messages);
  return {
    snapshot,
    workspace: data.workspace ?? '',
    model: data.model || undefined,
    provider: data.provider || undefined,
  };
}

async function tauriLoadList(): Promise<SessionMeta[]> {
  const list = await withTauriTimeout<RawSessionMeta[]>(tauriInvoke<RawSessionMeta[]>('load_session_list'), 'load_session_list');
  return list.map((s) => ({
    id: s.id ?? '',
    title: s.title ?? '',
    createdAt: s.createdAt ?? 0,
    updatedAt: s.updatedAt ?? 0,
    messageCount: s.messageCount ?? 0,
    workspace: s.workspace ?? '',
  }));
}

async function tauriDelete(sessionId: string): Promise<void> {
  await tauriInvoke('delete_session', { sessionId });
}

async function tauriDeleteAll(): Promise<void> {
  await tauriInvoke('delete_all_sessions');
}

// ── localStorage fallback ──

const SESSIONS_KEY = 'pure_sessions';
const LAST_SESSION_KEY = 'pure_last_session';

/** 渲染史条目的廉价体量估计：只做字段长度求和，不 stringify（每次保存都
 * 跑，几千条 × stringify 是白付的主线程时间）。图片按缩略图 dataUrl 的
 * 典型量级计（compactTranscriptImages 已把原图换成缩略图）。 */
function renderHistoryCost(entry: {
  content?: string | null;
  analysis?: string;
  thinking?: string;
  thinkingPhases?: Array<{ text: string }>;
  toolExec?: { resultText?: string; resultItems?: unknown[] };
  toolCalls?: unknown[];
  images?: unknown[];
  assessment?: unknown;
  planCard?: unknown;
}): number {
  return (entry.content?.length ?? 0)
    + (entry.analysis?.length ?? 0)
    + (entry.thinking?.length ?? 0)
    + (entry.thinkingPhases ?? []).reduce((sum, phase) => sum + phase.text.length, 0)
    + (entry.toolExec?.resultText?.length ?? 0)
    + (entry.toolExec?.resultItems?.length ?? 0) * 200
    + (entry.toolCalls?.length ?? 0) * 96
    + (entry.images?.length ?? 0) * 24_000
    + (entry.assessment ? 200 : 0)
    + (entry.planCard ? 300 : 0)
    + 96;
}

/**
 * 渲染史尾留裁剪：条目数与字节双预算，超预算从尾部保留、起点对齐到最近的
 * 回合头（isTurnHead）。回合边界的起点前移不受预算惩罚——还原史不以半截
 * 回合开屏，边界完整性优先于精确字节数。预算内原样返回（同一引用：保存是
 * 高频路径，零变化时零拷贝）。导出仅供测试锁行为。
 */
export function limitRenderHistory<T>(
  items: T[],
  costOf: (item: T) => number,
  isTurnHead: (item: T) => boolean,
  entryBudget: number,
  byteBudget: number,
): T[] {
  if (items.length === 0) return items;
  let total = 0;
  for (const item of items) total += costOf(item);
  if (items.length <= entryBudget && total <= byteBudget) return items;
  let cost = 0;
  let count = 0;
  let cut = items.length;
  for (let i = items.length - 1; i >= 0; i--) {
    const c = costOf(items[i]);
    if (count >= entryBudget || (count > 0 && cost + c > byteBudget)) {
      cut = i + 1;
      break;
    }
    cost += c;
    count++;
    cut = i;
  }
  // 回合边界对齐：起点向前挪到最近的回合头（isTurnHead），还原史不以半截
  // 回合开屏——但前移有松弛护栏（预算的 25% ∨ 64KB）：字节预算被巨物回合
  // 触发时，无界前移等于把整个巨物拖回来，预算形同虚设；宁开半截回合。
  const slack = Math.max(byteBudget * 0.25, 64 * 1024);
  let added = 0;
  while (cut > 0 && !isTurnHead(items[cut])) {
    const c = costOf(items[cut]);
    if (added + c > slack) break;
    added += c;
    cut--;
  }
  return items.slice(cut);
}

function limitSessionSnapshot(snapshot: SessionSnapshotV3, maxMessages = MAX_PERSISTED_MESSAGES): SessionSnapshotV3 {
  const messages = limitConversationMessages(snapshot.modelContext.messages, maxMessages);
  // 渲染史预算随消息窗口等比缩（LS 降级副本 40 条消息时预算同缩到 1/20，
  // 不把 ~5MB 的 localStorage 顶爆；下限护栏防止缩成空史）。
  const scale = maxMessages / MAX_PERSISTED_MESSAGES;
  const entryBudget = Math.max(48, Math.round(MAX_RENDER_HISTORY_ENTRIES * scale));
  const byteBudget = Math.max(256 * 1024, Math.round(MAX_RENDER_HISTORY_BYTES * scale));
  const transcript = limitRenderHistory(
    snapshot.transcript,
    renderHistoryCost,
    (entry) => entry.role === 'user' && !entry.internal,
    entryBudget,
    byteBudget,
  );
  const events = limitRenderHistory(
    snapshot.events,
    renderHistoryCost,
    (event) => event.type === 'user' && !event.internal,
    entryBudget,
    byteBudget,
  );
  // 状态行与 transcript 同一命运：锚在渲染史被裁掉的区段（transcript 首条
  // 保留条目的绝对消息下标之前）的行一并裁掉——它们没有可锚的条目了。
  // 空账写 undefined 不留字段（快照卫生，与 uiState 空账同一纪律）。
  const keepFrom = transcript.length > 0 ? transcript[0].modelMessageIndex : Number.POSITIVE_INFINITY;
  const statusLines = (snapshot.statusLines ?? []).filter(line => !line.transient && line.afterIndex >= keepFrom);
  return {
    ...snapshot,
    modelContext: { messages },
    events,
    transcript,
    ...(statusLines.length > 0 ? { statusLines } : {}),
  };
}

/** localStorage is ~5MB in WebKit and the session payload is by far the largest
 * thing this app writes there, so a session that no longer fits must degrade
 * instead of losing every turn it holds: retry once with a much shorter history
 * (the durable Tauri copy is unaffected — this only bounds the fallback). */
const LS_DEGRADED_MESSAGE_MAX = 40;

function isQuotaError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  // Safari/WebKit: 'QuotaExceededError' (also thrown for private-browsing
  // storage). Firefox: 'NS_ERROR_DOM_QUOTA_REACHED'.
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED';
}

function lsSave(sessionId: string, snapshot: SessionSnapshotV2, workspace: string) {
  try {
    lsWriteSession(sessionId, snapshot, workspace);
  } catch (error) {
    if (!isQuotaError(error)) throw error;
    lsWriteSession(sessionId, limitSessionSnapshot(snapshot, LS_DEGRADED_MESSAGE_MAX), workspace);
  }
}

function lsWriteSession(sessionId: string, snapshot: SessionSnapshotV2, workspace: string) {
  // Store the workspace exactly as passed ('' clears a previous override), so
  // the localStorage fallback behaves identically to the Tauri path.
  const boundedSnapshot = limitSessionSnapshot(snapshot);
  const payload = JSON.stringify({ snapshot: boundedSnapshot, updatedAt: Date.now(), messageCount: boundedSnapshot.modelContext.messages.length, workspace });
  const key = `pure_session:${sessionId}`;
  // One write, no staging key: the payload used to be written twice (a
  // `<key>:pending` copy that nothing ever read), which doubled the peak quota
  // usage of the one store most likely to exceed it.
  localStorage.setItem(key, payload);

  const list = lsLoadList();
  const existing = list.findIndex(s => s.id === sessionId);
  const meta: SessionMeta = {
    id: sessionId,
    title: extractTitle(boundedSnapshot.modelContext.messages),
    createdAt: existing >= 0 ? list[existing].createdAt : Date.now(),
    updatedAt: Date.now(),
    messageCount: boundedSnapshot.modelContext.messages.length,
    workspace,
  };
  if (existing >= 0) {
    list[existing] = meta;
  } else {
    list.push(meta);
  }
  localStorage.setItem(SESSIONS_KEY, JSON.stringify(list));
  localStorage.setItem(LAST_SESSION_KEY, sessionId);
}

function lsSaveWorkspace(sessionId: string, workspace: string) {
  const prev = lsLoad(sessionId);
  if (!prev) return;
  const write = (snapshot: SessionSnapshotV3): void => {
    const data = { snapshot, updatedAt: Date.now(), messageCount: snapshot.modelContext.messages.length, workspace };
    localStorage.setItem(`pure_session:${sessionId}`, JSON.stringify(data));
  };
  // Same quota degrade as lsSave(): callers swallow this rejection, so an
  // unguarded throw here loses the workspace override without a trace.
  try {
    write(prev.snapshot);
  } catch (error) {
    if (!isQuotaError(error)) throw error;
    write(limitSessionSnapshot(prev.snapshot, LS_DEGRADED_MESSAGE_MAX));
  }

  const list = lsLoadList();
  const existing = list.findIndex(s => s.id === sessionId);
  if (existing >= 0) {
    list[existing] = { ...list[existing], workspace, updatedAt: Date.now() };
    localStorage.setItem(SESSIONS_KEY, JSON.stringify(list));
  }
}

function lsLoad(sessionId: string): LoadedSession | null {
  const raw = localStorage.getItem(`pure_session:${sessionId}`);
  if (!raw) return null;
  try {
    const data = JSON.parse(raw);
    const snapshot = normalizeSessionSnapshot(data.snapshot ?? data);
    if (snapshot.modelContext.messages.length === 0) return null;
    return { snapshot: limitSessionSnapshot(snapshot), workspace: data.workspace ?? '' };
  } catch {
    return null;
  }
}

function lsLoadLast(): { sessionId: string; snapshot: SessionSnapshotV2; workspace: string } | null {
  const id = localStorage.getItem(LAST_SESSION_KEY);
  if (!id) return null;
  const loaded = lsLoad(id);
  if (!loaded || loaded.snapshot.modelContext.messages.length === 0) return null;
  return { sessionId: id, ...loaded };
}

function lsLoadList(): SessionMeta[] {
  try {
    const raw = localStorage.getItem(SESSIONS_KEY);
    if (raw) return JSON.parse(raw);
  } catch {}
  return [];
}

function lsDelete(sessionId: string) {
  localStorage.removeItem(`pure_session:${sessionId}`);
  const list = lsLoadList().filter(s => s.id !== sessionId);
  localStorage.setItem(SESSIONS_KEY, JSON.stringify(list));
  if (localStorage.getItem(LAST_SESSION_KEY) === sessionId) {
    localStorage.removeItem(LAST_SESSION_KEY);
  }
}

function lsDeleteAll() {
  const list = lsLoadList();
  for (const s of list) {
    localStorage.removeItem(`pure_session:${s.id}`);
  }
  localStorage.removeItem(SESSIONS_KEY);
  localStorage.removeItem(LAST_SESSION_KEY);
}

// ── Unified public API ──

// Throttle the disk-save failure toast: a persistently failing disk must not
// spam the user on every message — at most one warning per 30s window.
let lastDiskSaveWarning = 0;

/** 单节保存看门狗窗口：save_session 的 invoke 超过此时长视为死节（弃笔续链）。
 *  60s 远大于正常整文件写（几 MB 快照实测几十 ms），远小于「46 分钟饿死」。 */
const SESSION_SAVE_LINK_TIMEOUT_MS = 60_000;
const sessionSaveChains = new Map<string, Promise<void>>();
const sessionSaveRevisions = new Map<string, number>();
const sessionLoadedRevisions = new Map<string, number>();
const sessionSaveRetries = 2;

async function saveWithRetry(sessionId: string, snapshot: SessionSnapshotV2, workspace: string, model?: string, provider?: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= sessionSaveRetries; attempt++) {
    try {
      if (tauriAvailable) {
        await tauriSave(sessionId, snapshot, workspace, model, provider);
      } else {
        lsSave(sessionId, snapshot, workspace);
      }
      return;
    } catch (error) {
      lastError = error;
      if (attempt < sessionSaveRetries) {
        await new Promise(resolve => setTimeout(resolve, 150 * (attempt + 1)));
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error('session save failed');
}

export interface SessionPlanProgressPersistence {
  persist(snapshot: PlanProgressSnapshot): void;
  flush(): Promise<void>;
  dispose(): void;
}

/**
 * TaskScript 的落盘句柄。与计划游标分开是有原因的：游标只在阶段切换时变，
 * 而剧本每来一个工具结果就长一条——按微任务节流会把磁盘写放大成“每个工具
 * 一次读+写”。所以这里用尾沿定时器合并写，并保留 flush（切换会话/退出时
 * 必须把最后一笔写下去，否则恢复出来的账比屏幕上少一步）。
 */
export interface SessionTaskScriptPersistence {
  persist(script: TaskScript): void;
  flush(): Promise<void>;
  dispose(): void;
}

const TASK_SCRIPT_PERSIST_DEBOUNCE_MS = 2_000;

export async function persistSessionTaskScript(
  sessionId: string,
  script: TaskScript,
  workspace = '',
): Promise<void> {
  const loaded = await loadSession(sessionId);
  if (!loaded) return;
  await saveSession(sessionId, {
    ...loaded.snapshot,
    uiState: { ...loaded.snapshot.uiState, taskScript: script },
  }, workspace);
}

export function createSessionTaskScriptPersistence(
  sessionId: string,
  workspace = '',
): SessionTaskScriptPersistence {
  let pending: TaskScript | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let chain: Promise<unknown> = Promise.resolve();

  const runPending = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    const next = pending;
    pending = null;
    if (!next || disposed) return;
    chain = chain.then(() => persistSessionTaskScript(sessionId, next, workspace)).catch(() => {});
  };

  return {
    persist(script): void {
      if (disposed) return;
      pending = script;
      if (timer === null) timer = setTimeout(runPending, TASK_SCRIPT_PERSIST_DEBOUNCE_MS);
    },
    flush(): Promise<void> {
      runPending();
      return resolveWithin(chain, 5_000);
    },
    dispose(): void {
      disposed = true;
      pending = null;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

export async function persistSessionPlanProgress(
  sessionId: string,
  progress: PlanProgressSnapshot,
  workspace = '',
): Promise<void> {
  const loaded = await loadSession(sessionId);
  if (!loaded) return;
  const complete = progress.status === 'complete';
  const planState: PlanState = {
    plan: progress.plan,
    planNumber: progress.currentPlan,
    todoNumber: progress.currentTodo,
    started: progress.status !== 'waiting',
    ...(complete ? { complete: true } : {}),
  };
  const snapshot: SessionSnapshotV2 = {
    ...loaded.snapshot,
    uiState: {
      ...loaded.snapshot.uiState,
      planProgress: progress,
      planState,
    },
  };
  await saveSession(sessionId, snapshot, workspace);
}

export function createSessionPlanProgressPersistence(
  sessionId: string,
  workspace = '',
): SessionPlanProgressPersistence {
  let pending: PlanProgressSnapshot | null = null;
  let scheduled = false;
  let disposed = false;
  let chain = Promise.resolve();

  const runPending = (): void => {
    scheduled = false;
    const next = pending;
    pending = null;
    if (!next || disposed) return;
    chain = chain
      .then(() => persistSessionPlanProgress(sessionId, next, workspace))
      .catch(() => {});
  };

  return {
    persist(snapshot): void {
      if (disposed) return;
      pending = snapshot;
      if (!scheduled) {
        scheduled = true;
        queueMicrotask(runPending);
      }
    },
      flush(): Promise<void> {
      if (scheduled) runPending();
      return resolveWithin(chain, 5_000);
    },
    dispose(): void {
      disposed = true;
      pending = null;
      scheduled = false;
    },
  };
}

/**
 * Persist a session. On the desktop the canonical copy lives on disk via the
 * Rust save_session command; a write failure (permissions, disk full, I/O
 * error) falls back to browser localStorage so the conversation survives
 * mid-session — but unlike the old silent catch, the user is told the save
 * was NOT durable, so a restart losing the session is not a surprise.
 */
export async function saveSession(
  sessionId: string,
  snapshot: SessionSnapshotV2,
  workspace = '',
  model?: string,
  provider?: string,
): Promise<void> {
  const boundedSnapshot = limitSessionSnapshot(snapshot);
  // A conversation the user has not talked to is not a session: persisting it
  // would put a "New chat" row in the sidebar that restores to nothing.
  if (boundedSnapshot.modelContext.messages.length === 0) return;
  rememberTranscript(sessionId, boundedSnapshot.transcript);
  const revision = Math.max(
    sessionSaveRevisions.get(sessionId) ?? 0,
    sessionLoadedRevisions.get(sessionId) ?? 0,
    boundedSnapshot.revision ?? 0,
  ) + 1;
  sessionSaveRevisions.set(sessionId, revision);
  sessionLoadedRevisions.set(sessionId, revision);
  const revisionedSnapshot = { ...boundedSnapshot, revision };
  const previous = sessionSaveChains.get(sessionId) ?? Promise.resolve();
  const current = previous
    .catch(() => {})
    .then(async () => {
      // 单节看门狗（2026-11-18 大屏复测判例）：tauriSave 的 invoke promise
      // 可能永不 settle（Rust 侧卡死/响应通道丢失），串行链的后续保存会无限
      // 排队——实测快照停更 46 分钟而 stats 线（另一条命令）全程正常。60s
      // 无结果即弃节：本笔写视为放弃（Rust 若稍后完成，revision 单调+整文
      // 件落盘让迟到者无害），链继续走，后续保存不再排在死节后面。台账记
      // 一笔，超时频发说明 Rust 侧有真卡点要查。
      let timer: ReturnType<typeof setTimeout> | undefined;
      const watchdog = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('session save link timed out (60s)')), SESSION_SAVE_LINK_TIMEOUT_MS);
      });
      try {
        await Promise.race([
          saveWithRetry(sessionId, revisionedSnapshot, workspace, model, provider),
          watchdog,
        ]);
      } catch (err) {
        const timedOut = err instanceof Error && err.message.includes('timed out');
        console.error(`[pure] save_session ${timedOut ? 'link timed out; abandoning this write, chain continues' : 'failed'}:`, err);
        const now = Date.now();
        if (now - lastDiskSaveWarning > 30_000) {
          lastDiskSaveWarning = now;
          showToast(t('toast.saveDiskFailed'), 6000);
          recordGuiDiagnostic(`[store] save_session ${timedOut ? 'LINK TIMEOUT — write abandoned, chain continued' : 'failed'}: ${err instanceof Error ? err.message : String(err)}`);
        }
        // 超时=弃节不上抛：链必须继续。失败仍按原样（下一节的 .catch 兜）。
        if (timedOut) return;
        throw err;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    });
  sessionSaveChains.set(sessionId, current);
  try {
    await current;
  } finally {
    if (sessionSaveChains.get(sessionId) === current) sessionSaveChains.delete(sessionId);
    if (!sessionSaveChains.has(sessionId) && sessionSaveRevisions.get(sessionId) === revision) {
      sessionSaveRevisions.delete(sessionId);
    }
  }
}

/**
 * Persist ONLY the workspace override for an already-saved session (used when
 * the user edits the workspace chip without sending a new message, so the
 * change survives an app restart).
 */
export async function flushSessionSaves(): Promise<void> {
  await Promise.all([...sessionSaveChains.values()].map(chain => chain.catch(() => {})));
}

export async function saveSessionWorkspace(sessionId: string, workspace: string): Promise<void> {
  if (tauriAvailable) {
    await tauriSaveWorkspace(sessionId, workspace);
    return;
  }
  lsSaveWorkspace(sessionId, workspace);
}

/**
 * P1-a（engine-worker-migration 落地计划）— 恢复路径接日志尾。
 *
 * 快照是日志的 fold 视图：`foldedThrough` 之前的 turn_messages 已在
 * `modelContext.messages` 里，之后的是检查点/落定后新增、但可能因进程被杀或
 * 写回执丢失而没进快照的尾部。这里把尾部补回模型上下文——**只补模型上下文**，
 * transcript 不动（尾部没有卡片元数据，硬造 UI 反而会骗人）。
 *
 * 旧会话没有 `foldedThrough`（水位标记诞生前）时原样返回，且不读日志：
 * 快照权威的口径不能被这次改动改变。
 *
 * 尾读上限 1MB 是「够救一拍、又不拖慢会话切换」的折中：检查点快照每 3–12s 一拍，日志尾
 * 通常只有几秒的输出；而每次 `loadSession` 都要在主线程 JSON.parse 这段尾部，
 * 4MB 会白白多付 ~30ms（性能审计的 O(N) 教训）。真出现超大尾时宁可少救一拍，
 * 后续可加按 ts 过滤的读取命令（P1-d）。
 */
export const SESSION_LOG_TAIL_MAX_BYTES = 1 * 1024 * 1024;
let logTailWarningLogged = false;

/** 日志事件（parseSessionEvents 的产物）——与 store 自己的 UI `SessionEvent` 区分。 */
type SessionLogEvent = ReturnType<typeof parseSessionEvents>[number];

/** checkpointLog 写入侧的两处截断标记（见 checkpointLog.ts 的有意降级）。 */
const CHECKPOINT_TEXT_TRUNCATION_MARK = '[checkpoint truncated';
const CHECKPOINT_ARGS_TRUNCATION_MARK = '…[truncated]';

function draftLooksTruncated(draft: TranscriptDraft): boolean {
  const content = draft.content ?? draft.message.content;
  if (typeof content === 'string' && content.includes(CHECKPOINT_TEXT_TRUNCATION_MARK)) return true;
  return (draft.message.toolCalls ?? []).some(call =>
    typeof call.function?.arguments === 'string'
    && call.function.arguments.includes(CHECKPOINT_ARGS_TRUNCATION_MARK));
}

export interface TranscriptDeltaMerge {
  transcript: TranscriptEntry[];
  appended: number;
  /** 尾部带截断标记：内容不完整，提示文案要如实说。 */
  truncated: boolean;
}

/**
 * P1-b 读侧（2026-11-28）——检查点级转录草稿的恢复。
 *
 * 写入侧（chat.ts 的 TurnCheckpoint 臂）与 `turn_messages` 同一 ts 写一条
 * `transcript_delta`，payload.drafts 是 buildTranscriptDelta 的产物（已带
 * modelMessageIndex）。这里按同一个 `foldedThrough` 水位把它们接回 transcript：
 * 水位之前的草稿已在快照里，重复接会多一整套气泡。
 *
 * 以 modelMessageIndex 去重而不是 ts：同一批消息可能在多个检查点重复出现
 * （游标回退、回合未落定），下标才是消息身份。旧会话没有 transcript_delta
 * （该 kind 诞生前）时 transcript 原样返回。
 */
export function mergeTranscriptDeltaWithLog(
  transcript: readonly TranscriptEntry[],
  foldedThrough: number | undefined,
  events: readonly SessionLogEvent[],
): TranscriptDeltaMerge {
  if (foldedThrough === undefined) return { transcript: [...transcript], appended: 0, truncated: false };
  const seen = new Set(transcript.map(entry => entry.modelMessageIndex));
  // 指纹计数从既有条目起算：新条目的 id 是「同指纹第几次出现」的函数，从 0
  // 重算会与快照里已有的条目撞 id。
  const occurrences = new Map<string, number>();
  for (const entry of transcript) {
    const key = transcriptFingerprint(entry.role, entry.content, entry.toolCallId);
    occurrences.set(key, (occurrences.get(key) ?? 0) + 1);
  }
  const drafts: TranscriptDraft[] = [];
  let truncated = false;
  for (const event of events) {
    if (event.kind !== 'transcript_delta' || event.ts <= foldedThrough) continue;
    const payload = event.payload as { drafts?: unknown } | null | undefined;
    if (!Array.isArray(payload?.drafts)) continue;
    for (const raw of payload.drafts) {
      const draft = raw as TranscriptDraft | null | undefined;
      if (!draft || typeof draft !== 'object' || !draft.message) continue;
      if (typeof draft.modelMessageIndex !== 'number' || seen.has(draft.modelMessageIndex)) continue;
      seen.add(draft.modelMessageIndex);
      drafts.push(draft);
      if (!truncated && draftLooksTruncated(draft)) truncated = true;
    }
  }
  if (drafts.length === 0) return { transcript: [...transcript], appended: 0, truncated: false };
  const restored = drafts.map((draft) => {
    const key = transcriptFingerprint(draft.message.role, draft.content ?? draft.message.content, draft.message.toolCallId);
    const occurrence = occurrences.get(key) ?? 0;
    occurrences.set(key, occurrence + 1);
    return transcriptEntryFromDraft(draft, key, occurrence);
  });
  return { transcript: [...transcript, ...restored], appended: restored.length, truncated };
}

export interface SessionLogTailMerge {
  snapshot: SessionSnapshotV2;
  mergedMessages: number;
  mergedTranscript: number;
  transcriptTruncated: boolean;
}

export async function mergeSessionLogTail(
  snapshot: SessionSnapshotV2,
  readTail: (maxBytes: number) => Promise<string>,
): Promise<SessionLogTailMerge> {
  const nothing: SessionLogTailMerge = { snapshot, mergedMessages: 0, mergedTranscript: 0, transcriptTruncated: false };
  if (snapshot.foldedThrough === undefined) return nothing;
  let raw: string;
  try {
    raw = await readTail(SESSION_LOG_TAIL_MAX_BYTES);
  } catch (err) {
    // 一次熔断：老后端没有该命令时每次加载都报会刷屏。恢复必须能退化到快照。
    if (!logTailWarningLogged) {
      logTailWarningLogged = true;
      recordGuiDiagnostic(`[session-log] tail read failed; snapshot stays authoritative: ${err instanceof Error ? err.message : String(err)}`);
    }
    return nothing;
  }
  if (!raw) return nothing;
  const events = parseSessionEvents(raw);
  const merged = mergeFoldWithLogDetailed(
    snapshot.modelContext.messages,
    snapshot.foldedThrough,
    events,
  );
  const mergedMessages = merged.messages.length - snapshot.modelContext.messages.length;
  // P1-b 读侧：与 turn_messages 同一水位接回转录草稿——只补模型上下文会留
  // 下「模型记得、界面上那段消失了」的静默状态（P1-a 落地时记的第一个坑）。
  const transcriptDelta = mergeTranscriptDeltaWithLog(snapshot.transcript, snapshot.foldedThrough, events);
  if (mergedMessages <= 0 && transcriptDelta.appended <= 0) return nothing;
  // 转写条目还要有对应的渲染事件：快照带 events 时投影只读 events
  // （projectCanonicalSession），只补 transcript 就变成「模型记得、界面上没有」。
  const restoredEvents = transcriptDelta.appended > 0
    ? transcriptDelta.transcript.slice(snapshot.transcript.length).flatMap(eventsFromTranscriptEntry)
    : [];
  return {
    snapshot: {
      ...snapshot,
      ...(mergedMessages > 0
        ? { modelContext: { ...snapshot.modelContext, messages: merged.messages } }
        : {}),
      ...(transcriptDelta.appended > 0 ? { transcript: transcriptDelta.transcript } : {}),
      ...(restoredEvents.length > 0 ? { events: [...(snapshot.events ?? []), ...restoredEvents] } : {}),
      // P1-d：水位必须推进到本次真正并入的最后一条 turn_messages。只补消息
      // 不抬水位，下一次 saveSession 仍写旧值，再恢复就会把同一段尾部追加
      // 第二遍——这是「恢复→保存→恢复」重复消息的根因。
      ...(merged.lastMergedTs !== undefined ? { foldedThrough: merged.lastMergedTs } : {}),
    },
    mergedMessages,
    mergedTranscript: transcriptDelta.appended,
    transcriptTruncated: transcriptDelta.truncated,
  };
}

/** Tauri 模式：尾读有界（Rust 侧按行边界回退），并用加载超时兜住卡死的 IPC。 */
async function mergeLogTailFromDisk<T extends { snapshot: SessionSnapshotV2 }>(sessionId: string, loaded: T): Promise<T> {
  const merged = await mergeSessionLogTail(loaded.snapshot, (maxBytes) =>
    withTauriTimeout<string>(
      tauriInvoke<string>('read_session_events', { sessionId, tailBytes: maxBytes }),
      'read_session_events',
    ));
  if (merged.mergedMessages === 0 && merged.mergedTranscript === 0) return loaded;
  recordGuiDiagnostic(
    `[session-log] ${sessionId}: restored ${merged.mergedMessages} message(s) / ${merged.mergedTranscript} transcript entr(ies) past the fold watermark`
    + (merged.transcriptTruncated ? ' (truncated at checkpoint cap)' : '')
    + (merged.mergedTranscript === 0 && merged.mergedMessages > 0 ? ' — transcript tail missing' : ''),
  );
  // 恢复提示（P1-a 的「诚实降级」）：只补了模型上下文时必须说出来，否则界面
  // 看起来就是「那段对话丢了」。toast 只做提示，台账里是完整计数。
  const toastKey = merged.transcriptTruncated
    ? 'toast.sessionRestoredTruncated'
    : merged.mergedTranscript > 0
      ? 'toast.sessionRestored'
      : 'toast.sessionRestoredContextOnly';
  showToast(t(toastKey).replace('{n}', String(merged.mergedMessages)), 8000);
  return { ...loaded, snapshot: merged.snapshot };
}

export async function loadLastSession(): Promise<{ sessionId: string; snapshot: SessionSnapshotV2; workspace: string } | null> {
  let loaded = tauriAvailable
    ? await tauriLoadLast().catch(() => null)
    : lsLoadLast();
  if (loaded && tauriAvailable) {
    loaded = await mergeLogTailFromDisk(loaded.sessionId, loaded);
  }
  if (loaded) rememberTranscript(loaded.sessionId, loaded.snapshot.transcript);
  return loaded;
}

export async function loadSession(sessionId: string): Promise<LoadedSession | null> {
  let loaded: LoadedSession | null;
  if (tauriAvailable) {
    try { loaded = await tauriLoad(sessionId); } catch { loaded = null; }
  } else {
    loaded = lsLoad(sessionId);
  }
  if (loaded && tauriAvailable) {
    loaded = await mergeLogTailFromDisk(sessionId, loaded);
  }
  if (loaded) {
    sessionLoadedRevisions.set(sessionId, loaded.snapshot.revision ?? 0);
    // A2：恢复出来的 transcript 就是下一次保存的 id 复用源。
    rememberTranscript(sessionId, loaded.snapshot.transcript);
  }
  return loaded;
}

export async function loadSessionList(): Promise<SessionMeta[]> {
  if (tauriAvailable) {
    try { return await tauriLoadList(); } catch {}
  }
  return lsLoadList();
}

// Tauri mode: let the error propagate (no silent localStorage fallback) so the
// caller can show a failure instead of claiming success while nothing was
// deleted on disk — the localStorage path cannot touch ~/.pure/sessions data.
export async function deleteSession(sessionId: string): Promise<void> {
  if (tauriAvailable) {
    await tauriDelete(sessionId);
  } else {
    lsDelete(sessionId);
  }
  // Stats live in localStorage on BOTH backends — clear them either way so a
  // deleted conversation never leaves orphaned usage data behind.
  clearSessionStats(sessionId);
  sessionMessageCache.forget(sessionId);
  sessionSnapshotBytes.delete(sessionId);
}

/** 测试用：清空消息增量基线，避免同 id 的用例互相影响。 */
export function resetSessionMessageCacheForTests(): void {
  sessionMessageCache.clear();
}

export async function deleteAllSessions(): Promise<void> {
  if (tauriAvailable) {
    await tauriDeleteAll();
  } else {
    lsDeleteAll();
  }
  // Wipe every per-session stats key (no list survives in Tauri mode, so
  // sweep the prefix defensively) and drop the in-memory mirror.
  statsCache.clear();
  sessionSnapshotBytes.clear();
  sessionMessageCache.clear();
  try {
    const keys = Object.keys(localStorage).filter(k => k.startsWith(STATS_PREFIX));
    for (const k of keys) localStorage.removeItem(k);
  } catch { /* ignore */ }
}

/** Derive a session title from its transcript: first user message truncated to
 * 6 characters (ellipsis when longer), else a placeholder. Exported so
 * live-but-unpersisted sessions (running first turn) can render the SAME title
 * in the sidebar that persistence will give them — and so 提交即落盘 makes that
 * title appear the moment the user hits send (2026-09-26 用户定调：标题取输入
 * 前 5-6 个字，太长省略；TS/Rust 两侧同规则，Rust 侧见 lib.rs extract_title). */
/** TurnCheckpoint 落盘节流档位（2026-11-09 Windows 主线程洪水刀4）：检查点
 *  invoke 的请求体是全量消息账，WebView2 上 invoke 请求的 JSON 解析发生在主
 *  线程。体量累计 <512KB 用 3s 快档（强杀最多丢 3s），≥512KB 用 12s 慢档
 *  （保护仍在，窗口期放宽）。纯函数，chat.ts 的 TurnCheckpoint 案调用。 */
export function turnCheckpointGateMs(
  accumulatedBytes: number,
  baseMs = 3000,
  heavyMs = 12000,
  heavyBytes = 512 * 1024,
): number {
  return accumulatedBytes >= heavyBytes ? heavyMs : baseMs;
}

export function extractTitle(messages: Message[]): string {
  // 标题必须是用户的话。两类「第一句不是用户输入」的脏形状都不配当标题：
  // 引擎注入的 internal 消息（失败重试注、接续指令——2026-09-29 用户报
  // 「Tool call execute_command failed…」当标题）与 <task_context> 协议壳
  // （壳里是给模型看的上下文，用户的话在壳外——报过「<task_…」当标题）。
  // 剥壳后为空就继续向后找，实在没有才落 New chat。
  const firstUser = messages.find(m => {
    if (m.role !== 'user' || m.internal) return false;
    return stripUserTurnContext(m.content ?? '').trim().length > 0;
  });
  const content = firstUser ? stripUserTurnContext(firstUser.content ?? '').trim() : '';
  if (content) {
    const chars = Array.from(content);
    return chars.slice(0, 6).join('') + (chars.length > 6 ? '…' : '');
  }
  return 'New chat';
}

// ── Per-session stats (file-backed in Tauri, localStorage fallback in dev) ──
// Durable backing store is ~/.pure/sessions/<id>/stats.json (Rust commands),
// so stats survive with the session itself and are deleted alongside it. An
// in-memory cache keeps the synchronous API (chat.ts reads stats mid-turn);
// writes go to disk (or localStorage in plain Vite dev) best-effort.

const STATS_PREFIX = 'pure_stats:';

/** In-memory mirror of every session's stats for synchronous reads. */
const statsCache = new Map<string, SessionStats>();

/** 本地写入序号：磁盘读回跨越 await 时若被本地写入抢先，旧结果不得回灌新账。
 *  会话刚唤起就交互时最容易撞上——昨天的累计会被旧读覆盖成空档。 */
const statsWriteSeq = new Map<string, number>();

// Bound the in-memory stats mirror: a long-lived session list must not grow
// the Map without limit. LRU eviction (insertion order) keeps the most recent
// sessions cached; older ones fall back to the disk/localStorage read.
const STATS_CACHE_MAX = 100;

function cacheStats(id: string, stats: SessionStats): void {
  statsCache.set(id, stats);
  while (statsCache.size > STATS_CACHE_MAX) {
    const oldest = statsCache.keys().next().value;
    if (oldest === undefined) break;
    statsCache.delete(oldest);
    statsWriteSeq.delete(oldest);
  }
}

function emptyStats(): SessionStats {
  return { turns: 0, totalTurns: 0, compactions: 0, searches: [], fileWrites: [], fileReads: [], commands: [] };
}

export function loadSessionStats(sessionId: string): SessionStats {
  const cached = statsCache.get(sessionId);
  if (cached) return cached;
  let stats = emptyStats();
  try {
    const raw = localStorage.getItem(`${STATS_PREFIX}${sessionId}`);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SessionStats>;
      stats = normalizeLoadedStats(parsed);
      if (fileWritesNeedMigration(parsed.fileWrites, stats.fileWrites)) {
        try { localStorage.setItem(`${STATS_PREFIX}${sessionId}`, JSON.stringify(stats)); } catch { /* ignore migration write */ }
      }
    }
  } catch {
    // fall through to empty
  }
  cacheStats(sessionId, stats);
  // Kick off an async read of the durable file (Tauri only) so disk data wins
  // over any stale localStorage entry; the sync path above returns instantly.
  void refreshStatsFromDisk(sessionId);
  return stats;
}

async function refreshStatsFromDisk(sessionId: string): Promise<void> {
  if (!tauriAvailable) return;
  const seqBefore = statsWriteSeq.get(sessionId) ?? 0;
  try {
    const data = await tauriInvoke<Partial<SessionStats> | null>('load_session_stats', { sessionId });
    if (!data) return;
    // 读盘期间本会话已经写过新账：这份磁盘快照是旧的，回灌会把刚发生的
    // 交互抹掉（2026-12 跨天累计判例）。让本地账胜出。
    if ((statsWriteSeq.get(sessionId) ?? 0) !== seqBefore) return;
    const stats = normalizeLoadedStats(data);
    cacheStats(sessionId, stats);
    if (fileWritesNeedMigration(data.fileWrites, stats.fileWrites)) {
      void tauriInvoke('save_session_stats', { sessionId, stats }).catch(() => {});
    }
  } catch {
    // Disk read is best-effort; the cache/localStorage already has a value.
  }
}

/**
 * Re-read a session's stats from disk (Tauri only; no-op in browser dev) and
 * update the in-memory cache. chat.ts awaits this after session switches so the
 * stats panel re-renders with the durable numbers, not just the sync cache.
 */
export async function refreshSessionStatsFromDisk(sessionId: string): Promise<void> {
  await refreshStatsFromDisk(sessionId);
}

/**
 * Bulk-load stats for a batch of sessions (one IPC round-trip in Tauri; the
 * in-memory cache + localStorage cover browser dev). Used by the session
 * sidebar to render the per-session token/cost summary line. Missing entries
 * are simply absent from the result map.
 */
export async function loadSessionStatsForList(sessionIds: string[]): Promise<Map<string, SessionStats>> {
  const result = new Map<string, SessionStats>();
  const uncached: string[] = [];
  for (const id of sessionIds) {
    const cached = statsCache.get(id);
    if (cached) {
      result.set(id, cached);
    } else {
      uncached.push(id);
    }
  }
  if (uncached.length === 0) return result;

  if (tauriAvailable) {
    try {
      // Pass only the uncached ids so the Rust side reads just those
      // stats.json files instead of sweeping every session on disk.
      const data = await tauriInvoke<Record<string, Partial<SessionStats>> | null>('load_all_session_stats', { sessionIds: uncached });
      for (const id of uncached) {
        const raw = data?.[id];
        if (!raw) continue;
        const stats = normalizeLoadedStats(raw);
        cacheStats(id, stats);
        result.set(id, stats);
        if (fileWritesNeedMigration(raw.fileWrites, stats.fileWrites)) {
          void tauriInvoke('save_session_stats', { sessionId: id, stats }).catch(() => {});
        }
      }
      return result;
    } catch {
      // Fall through to the localStorage sweep below.
    }
  }

  for (const id of uncached) {
    try {
      const raw = localStorage.getItem(`${STATS_PREFIX}${id}`);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as Partial<SessionStats>;
      const stats = normalizeLoadedStats(parsed);
      cacheStats(id, stats);
      result.set(id, stats);
      if (fileWritesNeedMigration(parsed.fileWrites, stats.fileWrites)) {
        try { localStorage.setItem(`${STATS_PREFIX}${id}`, JSON.stringify(stats)); } catch { /* ignore migration write */ }
      }
    } catch {
      // skip unparseable entries
    }
  }
  return result;
}

export function saveSessionStats(sessionId: string, stats: SessionStats): void {
  const normalized = normalizeStats(stats);
  // 先抬序号再落盘：正在飞的磁盘读回看到序号变了就会弃用旧快照。
  statsWriteSeq.set(sessionId, (statsWriteSeq.get(sessionId) ?? 0) + 1);
  cacheStats(sessionId, normalized);
  if (tauriAvailable) {
    // Durable copy: ~/.pure/sessions/<id>/stats.json. Fire-and-forget — the
    // in-memory cache is authoritative for the current session.
    void tauriInvoke('save_session_stats', { sessionId, stats: normalized }).catch(() => {});
    return;
  }
  try {
    localStorage.setItem(`${STATS_PREFIX}${sessionId}`, JSON.stringify(normalized));
  } catch {
    // Quota / disabled storage — stats are best-effort, never break the chat.
  }
}

function clearSessionStats(sessionId: string): void {
  statsCache.delete(sessionId);
  statsWriteSeq.delete(sessionId);
  try { localStorage.removeItem(`${STATS_PREFIX}${sessionId}`); } catch { /* ignore */ }
}
