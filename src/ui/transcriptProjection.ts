import type { IntentAssessment } from '../coding-agent/types';
import type { MessageAttachment, MessageImage } from '../shared/types';
import { parseDeliveryMarkers } from '../shared/delivery';
import { DETACHED_RESUME_TAG } from '../shared/detachedResume';
import { stripTrailingModelNotes } from '../shared/modelVoice';
import type { PathRepair } from './pathIndex';
import { reconcileTurnArtifacts, type ArtifactItem } from './artifactCards';
import {
  buildTranscriptToolExec,
  getTranscriptContent,
  getTranscriptThinkingSegments,
  type SessionAgentActivity,
  type ToolExecMeta,
  type StoredToolCallInfo,
  type TranscriptEntry,
} from './store';

export type TranscriptReplayBlock =
  | { type: 'user'; content: string; images: MessageImage[]; attachments: MessageAttachment[]; repairs?: PathRepair[] }
  | { type: 'analysis'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'assessment'; assessment: IntentAssessment }
  | { type: 'plan' }
  | { type: 'assistant'; content: string; isPlanPause: boolean }
  | { type: 'tool'; exec: ToolExecMeta; stopped: boolean }
  | { type: 'status'; text: string; kind?: 'success' | 'warn' | 'info'; error?: boolean }
  | { type: 'artifact'; items: Array<{ path: string; op?: 'edit' | 'create' }>; userRequest?: string };

/**
 * 分支中断第四刀（收尾）：孤儿委派卡的中断结算从活动档案重建。
 *
 * 一个被用户暂停/停掉的子 agent 支，其结算 ToolResult 常常没赶上落盘——
 * 整轮暂停/Esc 掐断时转录里只剩 tool_call，此前回放一律走「本轮输出在此
 * 中断，该调用未执行完成」的谜之灰卡，用户主动中断的事实全丢。而
 * uiState.agentActivities 本来就按 callId 记着 lifecycle paused/cancelled
 * （同一份快照），这里把它接进回放：档案在，就按 25e8d1a 的中断口径重建
 * 结算（灰态 ⏸/⏹ + success:true + outcome），并从 toolTrace 还原卡的内部
 * 叙事；档案不在（真被掐死在出生前的普通调用）才退回原兜底。
 */
export function rebuildInterruptedToolExec(activity: SessionAgentActivity, call: StoredToolCallInfo): ToolExecMeta {
  const outcome = activity.lifecycle === 'paused' ? 'paused' as const
    : activity.lifecycle === 'cancelled' ? 'stopped' as const
    : undefined;
  if (!outcome) {
    return { toolName: call.toolName, success: false, duration: 0, args: call.args };
  }
  return {
    toolName: call.toolName,
    success: true,
    outcome,
    duration: 0,
    args: call.args,
    resultText: outcome === 'paused' ? '已暂停，进度已存档（重派同一任务可续）' : '已按你的要求停止，进度已存档（重派同一任务可续）',
    subagentTrace: (activity.toolTrace ?? []).map((step) => step.status === 'failed'
      ? `✗ ${step.name}${step.args ? ` ${step.args}` : ''}`
      : step.status === 'completed' ? `✓ ${step.name} 完成`
        : `→ ${step.name}${step.args ? ` ${step.args}` : ''}`),
  };
}

/** 被进程退出带走的后台委派卡面文字（2026-11-18 档二续）。 */
export const INTERRUPTED_DELEGATION_CARD_TEXT = '主进程退出时这支还在跑，产出没有回来（重派同一任务会从断点续跑）';

/**
 * 进程退出带走的后台支，渲染面必须与模型面同一口径（模型面见
 * shared/detachedResume）：否则恢复后那张卡还是「已受理」的成功卡。两个
 * durable 判据按优先级认：
 *
 *  1. callId 命中恢复时的 `deferred: true` 收执（首次恢复——此时存档里的
 *     events/transcript 还没被改写过）；
 *  2. 结果文本带 `[detached resume]` 通告（此后每次存档转录里都是它）。
 *
 * 不在载入时去改存档条目：回放块是在 loadFromStorage 之前从快照投影的，改
 * 条目赶不上本次渲染；而存档每轮又按消息重建，改动也活不过下一次落盘。
 * 投影期判定既不依赖两者，也让卡面幂等。
 */
function withInterruptedMark(exec: ToolExecMeta, callId: string | undefined, interruptedIds: ReadonlySet<string>): ToolExecMeta {
  const interrupted = (callId !== undefined && interruptedIds.has(callId))
    || (exec.resultText ?? '').includes(DETACHED_RESUME_TAG);
  if (!interrupted) return exec;
  return { ...exec, interrupted: true, success: true, duration: 0, resultText: INTERRUPTED_DELEGATION_CARD_TEXT };
}

/** Interrupted-call fallback enriched from the activity ledger (see
 * rebuildInterruptedToolExec): only subagent delegations the ledger marks
 * paused/cancelled rebuild as a user-interruption settlement; anything else
 * keeps the historic "orphaned call" shape. */
function stoppedTool(call: StoredToolCallInfo, activity?: SessionAgentActivity): TranscriptReplayBlock {
  const exec = activity && (activity.lifecycle === 'paused' || activity.lifecycle === 'cancelled')
    ? rebuildInterruptedToolExec(activity, call)
    : { toolName: call.toolName, success: false, duration: 0, args: call.args };
  return {
    type: 'tool',
    stopped: true,
    exec,
  };
}

/** 写盘/重生成类工具：旧历史修订回合缺 artifacts 元数据时，用来判断这一轮
 *  真的动过产物（只有读/搜索的回合不该凭空补出文档卡）。 */
const ARTIFACT_WORK_TOOLS = new Set([
  'write_file', 'edit_file', 'create_document', 'replace_files', 'execute_command',
]);

interface TurnArtifactTracker {
  notePersisted(items: Array<{ path: string; op?: 'edit' | 'create' }>): void;
  noteMarker(path: string): void;
  noteToolWork(toolName: string, success: boolean): void;
  noteAssistantReply(isPlanPause: boolean): void;
  flush(userRequest: string, blocks: TranscriptReplayBlock[]): void;
}

/**
 * 恢复回放时的产物卡校正（2026-12-26 用户反馈延续）：历史会话重新拉起时
 * 不能直接照搬旧存档里的 artifacts——网页改版留下的 js/html 源码卡要按同一
 * 规则隐藏，文档修订轮丢失的上一版文档地址要找回；且跨回合累积 prior，
 * 这样旧会话里只存了生成脚本、或只有命令重生成（没有 artifacts 元数据）的
 * 修订轮也能补回文档卡。中断/没干活的半截回合不凭空造卡。
 */
function createTurnArtifactTracker(): TurnArtifactTracker {
  const norm = (path: string): string => path.trim().toLowerCase().replaceAll('\\', '/').replace(/^\.\//, '');
  const prior = new Map<string, ArtifactItem>();
  const turnArtifacts = new Map<string, ArtifactItem>();
  const markers = new Set<string>();
  let hasExplicit = false;
  let worked = false;
  let repliedAfterWork = false;

  const remember = (items: ArtifactItem[]): void => {
    for (const item of items) {
      const key = norm(item.path);
      if (key && !prior.has(key)) prior.set(key, item);
    }
  };
  const reset = (): void => {
    turnArtifacts.clear();
    markers.clear();
    hasExplicit = false;
    worked = false;
    repliedAfterWork = false;
  };

  return {
    notePersisted(items) {
      if (!items.length) return;
      hasExplicit = true;
      for (const item of items) {
        if (!turnArtifacts.has(item.path)) turnArtifacts.set(item.path, item);
      }
    },
    noteMarker(path) {
      if (path) markers.add(path);
    },
    noteToolWork(toolName, success) {
      if (success && ARTIFACT_WORK_TOOLS.has(toolName)) worked = true;
    },
    noteAssistantReply(isPlanPause) {
      if (!isPlanPause && worked) repliedAfterWork = true;
    },
    flush(userRequest, blocks) {
      const priorItems = [...prior.values()];
      if (turnArtifacts.size > 0 || hasExplicit) {
        const items: ArtifactItem[] = [...turnArtifacts.values()];
        if (hasExplicit) {
          for (const path of markers) {
            if (!items.some((item) => item.path === path)) items.push({ path });
          }
        }
        const reconciled = reconcileTurnArtifacts(items, { userRequest, priorArtifacts: priorItems });
        if (reconciled.length > 0) {
          blocks.push(userRequest
            ? { type: 'artifact', items: reconciled, userRequest }
            : { type: 'artifact', items: reconciled });
          remember(reconciled);
        }
      } else if (userRequest && worked && repliedAfterWork) {
        const recovered = reconcileTurnArtifacts([], { userRequest, priorArtifacts: priorItems });
        if (recovered.length > 0) {
          blocks.push({ type: 'artifact', items: recovered, userRequest });
          remember(recovered);
        }
      }
      reset();
    },
  };
}


/** 插话框架文（插话重构/1a 定向投递）：模型看到的是带框架的一行，用户看到的
 * 必须是自己的原话——回放剥掉框架前缀和随附协议块，让重载渲染与实时回显
 * 一致（实时回显从来只有原话）。三条前缀对应宿主三种入转录的框架（顺路带上
 * / 中途追加 / 中途取消）。【系统接管执行】是宿主给模型的合并口径，压根不是
 * 用户的声音——剥成空串，调用方整条跳过，不渲染成用户气泡。 */
const USER_FRAME_PREFIXES = [
  /^【用户插话·顺路带上】/,
  /^【中途追加的任务，不是闲聊】用户要求在本次任务里追加：/,
  /^【中途取消，不是追加】用户中途收掉了这项工作：/,
];

function visibleUserContent(content: string): string {
  let text = content
    .replace(/\s*\[(?:粘贴图片\/截图|Pasted screenshot\/image):[^\]]+\](?:\s*\n\s*(?:[~/]|[A-Za-z]:[\\/])[^\n]*)?/gi, '');
  if (USER_FRAME_PREFIXES.some((re) => re.test(text))) {
    for (const re of USER_FRAME_PREFIXES) text = text.replace(re, '');
    // 随附协议块只存在于框架文里，认得框架才碰尾部——普通用户消息里出现
    // 「执行要求：」不会误伤。
    text = text
      .replace(/\n（这是任务进行中的插话[\s\S]*$/, '')
      .replace(/\n执行要求：[\s\S]*$/, '');
  } else if (/^【系统接管执行】/.test(text)) {
    return '';
  }
  return text.trim();
}

export function projectTranscript(
  entries: TranscriptEntry[],
  agentActivities?: SessionAgentActivity[],
  /** 恢复时仍是 `deferred: true` 的后台委派 callId（见 withInterruptedMark）。 */
  interruptedCallIds: Iterable<string> = [],
): TranscriptReplayBlock[] {
  const interruptedIds = new Set(interruptedCallIds);
  const blocks: TranscriptReplayBlock[] = [];
  const pending = new Map<string, StoredToolCallInfo>();
  const activityByCall = new Map((agentActivities ?? []).filter((a) => a.callId).map((a) => [a.callId, a]));
  let lastUserRequest = '';

  // Live rendering shows ONE artifact/project-directory card per turn, after
  // the final answer. The restore projection must match: accumulate the
  // turn's written files (deduped by path) and emit a single artifact block
  // at the turn boundary — never one card per assistant message. tracker 还
  // 负责按历史修订语境校正（网页隐藏源码卡、文档找回上一版地址）。
  const artifactTracker = createTurnArtifactTracker();

  const flushPending = (): void => {
    for (const call of pending.values()) blocks.push(stoppedTool(call, activityByCall.get(call.id)));
    pending.clear();
  };

  for (const entry of entries) {
    if (entry.role === 'tool') {
      const call = entry.toolCallId ? pending.get(entry.toolCallId) : undefined;
      const fallback = buildTranscriptToolExec(entry);
      const exec = entry.toolExec
        ? {
            ...entry.toolExec,
            toolName: entry.toolExec.toolName || entry.toolName || call?.toolName || fallback.toolName,
            args: entry.toolExec.args ?? call?.args ?? fallback.args,
            // fallback 已经按「已存优先、但同样去尾」收口，不再让旧档的
            // toolExec.resultText 直接透传（审计 §三 B3）。
            resultText: fallback.resultText,
          }
        : {
            ...fallback,
            toolName: entry.toolName || call?.toolName || fallback.toolName,
            args: call?.args ?? fallback.args,
          };
      const marked = withInterruptedMark(exec, entry.toolCallId, interruptedIds);
      blocks.push({ type: 'tool', stopped: false, exec: marked });
      artifactTracker.noteToolWork(marked.toolName, marked.success);
      if (entry.toolCallId) pending.delete(entry.toolCallId);
      continue;
    }

    if (entry.role === 'user') {
      // Engine-injected internal nudges (failure-policy hints, continuation
      // directives) live in modelContext but must never render as a user
      // bubble or act as a turn boundary.
      if (entry.internal) continue;
      // Turn boundary: the previous turn's artifact card lands here, before
      // the next request starts — exactly where live streaming put it.
      flushPending();
      artifactTracker.flush(lastUserRequest, blocks);
      // 存在性判断用剥壳后的可见文本：插话框架剥出原话照常上屏；宿主机制
      // 行（【系统接管执行】）剥成空串就整条不渲染——它不是用户说的话。
      const visible = visibleUserContent(entry.content ?? '');
      if (visible) lastUserRequest = visible;
      if (visible || entry.images?.length || entry.attachments?.length) {
        blocks.push({ type: 'user', content: visible, images: entry.images ?? [], attachments: entry.attachments ?? [], repairs: entry.pathRepairs });
      }
      continue;
    }

    if (entry.role === 'assistant') {
      flushPending();
    }
    if (entry.analysis) blocks.push({ type: 'analysis', text: entry.analysis });
    // The plan card sits between the preflight analysis and the engine's
    // reasoning trace in the live transcript, so replay it at the same spot.
    if (entry.planCard) blocks.push({ type: 'plan' });
    for (const text of getTranscriptThinkingSegments(entry)) {
      blocks.push({ type: 'thinking', text });
    }
    if (entry.isPlanPause && entry.assessment) {
      blocks.push({ type: 'assessment', assessment: entry.assessment });
    }
    const content = getTranscriptContent(entry);
    if (content) {
      blocks.push({ type: 'assistant', content, isPlanPause: !!entry.isPlanPause });
      artifactTracker.noteAssistantReply(!!entry.isPlanPause);
      // 6b 交付直达卡：模型自报的「## 产物已就绪：<路径>」先攒到回合级。
      // 是否显示由 artifactTracker 按回合级交付判定
      // （hasExplicit = 实时侧 deliveredThisTurn 的持久化产物）
      // 统一决定：未完成/被暂停的回合 content 是中间态，模型可能已经说了
      // 「已就绪」但项目没结束，按用户语义（2026-11-26）不显示任何产物卡。
      for (const markerPath of parseDeliveryMarkers(content)) {
        artifactTracker.noteMarker(markerPath);
      }
    }
    // 只认显式持久化的 artifacts。旧逻辑在 entry.artifacts 为空时从
    // toolExecs 兜底重建（连「transcript 以 tool result 结尾的中断会话」也
    // 专门重建，注释称卡片不能静默丢）——那是「中断也显示」的旧语义，
    // 与 2026-11-26 用户需求正好相反：项目未完成（暂停/中断）的回合，
    // 历史拉起不得显示产物卡。完成交付的回合由实时侧 deliveredThisTurn
    // 持久化 entry.artifacts，这里照常显示；兜底删除后不丢任何
    // 「已判定交付」的卡片。
    if (entry.artifacts?.length) {
      artifactTracker.notePersisted(entry.artifacts);
    }
    for (const call of entry.toolCalls ?? []) {
      if (call.id) pending.set(call.id, call);
    }
  }
  flushPending();
  artifactTracker.flush(lastUserRequest, blocks);
  return blocks;
}

export function projectSessionEvents(
  events: import('./store').SessionEvent[],
  agentActivities?: SessionAgentActivity[],
  interruptedCallIds: Iterable<string> = [],
): TranscriptReplayBlock[] {
  const interruptedIds = new Set(interruptedCallIds);
  const blocks: TranscriptReplayBlock[] = [];
  const pending = new Map<string, StoredToolCallInfo>();
  const activityByCall = new Map((agentActivities ?? []).filter((a) => a.callId).map((a) => [a.callId, a]));
  let lastUserRequest = '';
  const artifactTracker = createTurnArtifactTracker();
  const registerCalls = (event: import('./store').SessionEvent): void => {
    for (const call of event.toolCalls ?? []) {
      if (call.id) pending.set(call.id, call);
    }
    if (event.toolCallId && event.toolName && !event.toolCalls?.some((call) => call.id === event.toolCallId)) {
      pending.set(event.toolCallId, { id: event.toolCallId, toolName: event.toolName, args: {} });
    }
  };
  const flushPending = (): void => {
    for (const call of pending.values()) blocks.push(stoppedTool(call, activityByCall.get(call.id)));
    pending.clear();
  };

  for (const event of events) {
    switch (event.type) {
      case 'user':
        // Engine-injected internal nudge — never rendered (see entry path).
        if (event.internal) break;
        flushPending();
        artifactTracker.flush(lastUserRequest, blocks);
        {
          const visible = visibleUserContent(event.content ?? '');
          if (visible) lastUserRequest = visible;
          if (visible || event.images?.length || event.attachments?.length) {
            blocks.push({ type: 'user', content: visible, images: event.images ?? [], attachments: event.attachments ?? [], repairs: event.pathRepairs });
          }
        }
        break;
      case 'analysis':
        if (event.content) blocks.push({ type: 'analysis', text: event.content });
        break;
      case 'thinking':
        if (event.content) blocks.push({ type: 'thinking', text: event.content });
        break;
      case 'assessment':
        if (event.assessment) blocks.push({ type: 'assessment', assessment: event.assessment });
        break;
      case 'plan':
        blocks.push({ type: 'plan' });
        break;
      case 'assistant':
        flushPending();
        if (event.content) {
          blocks.push({ type: 'assistant', content: event.content, isPlanPause: !!event.isPlanPause });
          artifactTracker.noteAssistantReply(!!event.isPlanPause);
          for (const markerPath of parseDeliveryMarkers(event.content)) artifactTracker.noteMarker(markerPath);
        }
        if (event.artifacts?.length) artifactTracker.notePersisted(event.artifacts);
        registerCalls(event);
        break;
      case 'tool_result': {
        const call = event.toolCallId ? pending.get(event.toolCallId) : undefined;
        const stored = event.toolExec;
        // 事件日志里的正文是模型上下文原文（尾部带方言通知）：投影给人看之前去掉。
        const resultText = stripTrailingModelNotes(event.content ?? '');
        const exec: ToolExecMeta = stored
          ? {
              ...stored,
              toolName: stored.toolName || event.toolName || call?.toolName || 'tool',
              args: stored.args ?? call?.args,
              // 事件日志里的已存结果也要去尾：不能因为以前存过就信任它。
              resultText: stripTrailingModelNotes(stored.resultText ?? event.content ?? '') || undefined,
            }
          : {
              toolName: event.toolName || call?.toolName || 'tool',
              success: !/^Error:\s/i.test(resultText),
              duration: 0,
              args: call?.args,
              resultText: resultText || undefined,
            };
        const marked = withInterruptedMark(exec, event.toolCallId, interruptedIds);
        blocks.push({ type: 'tool', stopped: false, exec: marked });
        artifactTracker.noteToolWork(marked.toolName, marked.success);
        if (event.toolCallId) pending.delete(event.toolCallId);
        break;
      }
      case 'artifact':
        if (event.artifacts?.length) artifactTracker.notePersisted(event.artifacts);
        break;
      case 'tool_call':
        registerCalls(event);
        break;
      case 'status':
        // 状态叙述行回位：实时转写里它们长在消息与工具卡之间，持久化拼接时
        // 就落在同一位置——这里原样放行，回放顺序与实况一致（2026-09-27）。
        if (event.content) {
          blocks.push({ type: 'status', text: event.content, kind: event.kind, error: event.error });
        }
        break;
    }
  }
  flushPending();
  artifactTracker.flush(lastUserRequest, blocks);
  return blocks;
}
