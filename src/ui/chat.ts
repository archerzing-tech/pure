// src/ui/chat.ts
// v0.6 — Uses CodingAgent/Harness instead of self-built ReAct loop.
// Iterates over EngineEvents stream to update the UI reactively.

import { loadConfig, hasConfiguredKey, providerSecretKeyFor, persistConfig, refreshConfigFromFile, modelListForProvider, type PureConfig } from './config';
import { sanitizeInterruptedReason, isConfirmationReply, isExplicitContinuation } from './chatText';
import { bindAssistantBubbleCopy, bindUserBubbleSelectAll, openUserImageViewer, renderUserImageAttachments, parseToolCallBuffer } from './chatBubbles';
export { assistantBubbleTextForCopy, shouldCopyAssistantBubbleTarget, copyAssistantBubbleText, bindAssistantBubbleCopy, bindUserBubbleSelectAll, openUserImageViewer, renderUserImageAttachments, parseToolCallBuffer } from './chatBubbles';
export { sanitizeInterruptedReason, isConfirmationReply } from './chatText';
import { recordGuiDiagnostic, recordGuiLedgerEntry } from './errorLedger';
import { planProviderSelfHeal, recordProviderHealEvent, takeProviderHealFacts } from '../shared/providerSelfHeal';
import { takeCacheWindowDisclosure } from '../shared/cacheWindow';
import { takeFailureStatusFacts } from '../shared/failureStatus';
import { takeBuildParallelNudge } from '../shared/parallelNudge';
import { takeSchemaQuarantineFacts } from '../shared/schemaQuarantineHeal';
import { abortPaused, upgradeToHardStop, abortReenter } from '../shared/pauseSignal';
import { settleWithin } from '../shared/timing';
import { currentTimeContext, formatTimeContextLine } from '../shared/timeContext';
import { defaultModelFor, baseURLFor, isDeepSeekFamily, customProviderFor, customBaseURL, customDefaultModel, customProviderLabel, isCustomKeyless, providerOverrideFor, providerDef, promptBudgetForProvider, imageGenEnabled, imageGenModelFor, estimatePromptTokens, estimateToolDefinitionTokens, resolveProviderProtocol, firstTokenHintTimeoutMs, resolveReasoningEffort, resolveAnthropicThinkingBudget, planThinkingOffExtraBody, supportsLightAuxCall, type ReasoningEffortSetting } from '../shared/providers';
import { detectModelSwitch, type ModelIdentity, type ModelSwitch } from '../shared/modelSwitchNotice';
import { saveSession, loadLastSession, loadSession, flushSessionSaves, saveSessionStats, loadSessionStats, refreshSessionStatsFromDisk, addRunTurns, dedupeFileWrites, upsertFileWrite, limitConversationMessages, mergeSessionSnapshotMetadata, createSessionSnapshot, createSessionPlanProgressPersistence, createSessionTaskScriptPersistence, MAX_PERSISTED_MESSAGES, extractTitle, turnCheckpointGateMs, lastPersistedSnapshotBytes, lastSavedTranscript, type TranscriptDraft, type ToolExecMeta, type SessionSnapshotV2, type SessionSnapshot, type SessionEvent, type SessionStats, type TurnTiming, type PlanCardSnapshot, type SessionPlanProgressPersistence, type SessionTaskScriptPersistence, type StatusLineRecord } from './store';
import { mergeTokenUsage, readDelegationUsage } from '../shared/usage';
import { recordEndpointCacheOutcome } from '../shared/endpointCacheQuality';
import { applyTaskScriptSignal, createTaskScript, formatTaskScriptFacts, taskScriptHandOver, type TaskScript, type TaskScriptHandOver, type TaskScriptSignal } from '../shared/taskScript';
import { createSessionLedger, formatSessionLedgerFacts, markPlanReplaced, normalizeSessionLedger, recordAsked, recordAnswer, recordDone, recordPlan, actionFingerprint, type SessionLedger } from '../shared/sessionLedger';
import { WorldStateRenderer } from '../shared/worldStateRender';
import { blockedHosts, isGatewayBlockedText } from '../shared/netGuard';
import { hostOf, netRouteProxyPair, netRouteSurfacePair, recordNetOutcome, recordNetSurfaceOutcome } from '../shared/netRoute';
import { notifyProxyFailure, startProxyProbeLoop } from './proxyProbe';
import { startLlmWarmLoop } from './llmWarm';
import { memoryStore } from './memoryStore';
import { distillSkill, matchSkillDistillInstruction, pickDistillSource } from '../shared/skillDistill';
import { harvestUserPreferences } from '../shared/memory';
import { promptAssembler, buildGuiCapabilities, formatPromptBudgetDiagnostic, resolvePromptBudget, type PromptSkill } from '../shared/PromptAssembler';
import { promptObservability } from '../shared/promptObservability';
import {
  collectNestedConventions,
  conventionsForPaths,
  expandImports,
  mentionedPaths,
  mergeLayers,
  parseSeedState,
  stripDefaultMarkers,
  upgradeSeededAgentsMd,
  workspaceRelativePath,
  type ConventionsDiagnostics,
  type ConventionsImport,
  type MergeInput,
} from '../shared/conventions';
import { DEFAULT_AGENTS_MD } from '../shared/defaultAgentsMd';
import { formatProjectConventionsBlock, stripUserTurnContext, wantsHandsOnWorkflow } from '../shared/promptLayers';
import { renderBranchLedger } from '../shared/branchLedger';
import { collectRepoMap } from '../shared/repoMapSource';
import { collectVerificationEntry } from '../shared/verificationEntrySource';
import { groupAnchoredToTurn, lastUserTurnStart, normalizeTurnVariants, TURN_VARIANT_CAP, variantFingerprint, type TurnVariantGroup } from './turnVariants';
import { CodingAgent } from '../coding-agent/CodingAgent';
import { MainThreadEngineHost } from './engineHost';
import { buildTranscriptDelta } from './checkpointLog';
import { REQUEST_PLAN_TOOL_DEF, REQUEST_PLAN_TOOL_NAME } from '../coding-agent/planControlTool';
import { ASK_USER_TOOL_DEF, ASK_USER_TOOL_NAME, PRESENT_OPTIONS_TOOL_DEF, PRESENT_OPTIONS_TOOL_NAME, type UserInteractionPort } from '../coding-agent/interactionTool';
import { formatInteractionOutcome, normalizeInteractionRequest, normalizePresentOptions } from '../shared/interactionRequest';
import { askUserCard } from './interactionCard';
import { failureHistoryFromMemories } from '../engine/FailurePolicy';
import { ContextEngine, estimateTokens, type ContextCompactionResult, type ContextRehydrationConfig } from '../harness/ContextEngine';
import { REFLECTION_MAX_TOKENS } from '../harness/LessonReflector';
import { isGitMutationCommand, Tags, BUILT_IN_TOOLS } from '../coding-agent/ToolRegistry';
import { IMAGE_GEN_TOOL_DEF } from '../shared/toolDefs';
import { DESKTOP_APP_TOOL_DEFS, desktopAppToolkitEnabled } from '../shared/desktopAppToolkit';
import type { BranchRawFilePort } from '../shared/branchOverlayPort';
import type { BranchMergeCommitPort } from '../shared/branchMergeCommit';
import { BranchWorktreeManager } from '../coding-agent/branchWorktree';
import { tauriGitRunner } from './workspace';
import { DYNAMIC_CAPABILITY_TOOL_DEFS, type DynamicCapabilityHooks, type DynamicMcpConnectionResult } from '../shared/dynamicCapabilityTools';
import { extractPathTokens, markParallelPlanSteps, normalizePlanPath, parsePlanJsonWithMeta, renderLiveContext } from '../coding-agent/Planner';
import { resetActiveWorkOrderRegister, resolveWorkOrderRegister, setActiveWorkOrderRegister, type WorkOrderRegister } from '../character';
import { buildPlanThinkingPrompt, formatPlanEvidence, isBarePlanJson, isUsablePlan, liveNarrationPortion, planThinkingContext, splitNarrationAndPlan, type PlanEvidenceSnapshot } from './planNarration';
import { compileTurnRoute, prefetchTurnRoute, turnShape, type TurnShape } from '../coding-agent/turnRoute';
import { createTauriObservationSink } from '../shared/tauriObservationSink';
import { adaptiveControlPlane } from '../shared/adaptiveControl';
import { capabilityTurnFacts } from '../shared/capabilityFacts';
import { DynamicInsertionCoordinator, type DynamicInsertionDecision } from '../coding-agent/DynamicInsertionCoordinator';
import { describeTiming, formatInputDecision, type InputTiming } from '../coding-agent/inputDecision';
import { InterjectOrchestrator } from '../coding-agent/interjectOrchestrator';
import { foldTaskState, type SideEffectEntry, type TaskStateSnapshot } from '../coding-agent/taskState';
import { appendTrace } from '../evolution/trace';
import { sanitizeSkillName } from './skillHub';
import { type SteerTarget, matchInFlightBranch, steerDeliversTo } from '../shared/steerTargeting';
import { SteerBus } from '../coding-agent/steerBus';
import { DelegationControlPlane } from '../coding-agent/delegationControl';
import { FoldInLedger } from '../coding-agent/foldInLedger';
import { RoundClosePlane } from '../coding-agent/roundClosePlane';
import { compileExternalTools, type ExternalToolExec } from '../harness/externalTools';
import { createToolQuarantineHost, type QuarantinedToolEntry } from './toolQuarantineHost';
import { delegableExternalSubagents, loadGeneratedRoles } from './delegableRoles';
import { parseQuarantineMarker, type QuarantineMarker } from '../harness/toolQuarantine';
import type { TaggedTool } from '../coding-agent/types';
import { steerFrameText, cancelFoldInstruction as cancelFoldInstructionShared, foldInInstruction as foldInInstructionShared, foldInFollowUpText as foldInFollowUpTextShared, settledBranchCancelNote, queuedHandoffText } from '../shared/insertionMessaging';
import { PermissionManager } from '../coding-agent/PermissionManager';
import { createDefaultVerifier } from '../coding-agent/Verifier';
import { BUILT_IN_SUBAGENTS, CODING_AGENT_ROLES, SubagentOrchestrator, type SubagentProgress, type SubagentActivity } from '../coding-agent/SubagentOrchestrator';
import { compilePersonaOverlays } from '../harness/personaOverlays';
import { loadOverlayText, overlayGuardPaths, parseOverlayGuardMeta } from '../harness/overlayGuard';
import { requestPermission } from './permission';
import { remoteBridgeTap } from './remoteBridgeClient';
import { TauriCheckpointStore } from '../adapter/storage/TauriCheckpointStore';
import {
  requestPlanReview,
  formatPlanForPrompt,
  formatPlanContinuation,
  formatPlanPauseMessage,
  formatConfirmationPauseMessage,
  createPlanCard,
  updatePlanCard,
  clearPlanCardRefining,
  refreshPlanCardTaskScript,
  matchPlanProgressMarkers,
  dedupePlanAnnouncements,
  evaluatePlanContinuation,
  type PlanProgressMarker,
  type PlanCardHandle,
} from './plan';
import { renderAttachmentCard } from './pasteChip';
import { PlanProgressModel, shouldAdvancePlanAtTurnEnd, type PlanProgressSnapshot } from './planProgress';
import { AutoContinueScheduler, AUTO_CONTINUE_DELAY_MS, DEFAULT_AUTO_CONTINUE_MAX_ROUNDS, isCapacityStopReason, type AutoContinueSignals } from './autoContinue';
import { TauriToolAdapter, getWebToolDefs, getSysInfoToolDefs, registerToolOutputListener, registerDownloadProgressListener, cancelDownload, takeGeneratedImages, takeToolDiff, type ImageGenContext, type SummarizeForExtract } from './TauriToolAdapter';
import { buildExtractPrompt } from '../shared/webExtract';
import { buildDiffRows, type ToolDiffData } from './toolDiff';
import { createAssessmentFlowCard, type AssessmentFlowHandle } from './assessmentFlow';
import { createAgentActivityPanel, mergeAgentActivity, agentRailSpaceGateHit, pruneAgentActivities, type AgentActivityPanelHandle } from './agentActivityPanel';
import { createAgentActivityPersister, type AgentActivityPersister } from './agentActivityPersistence';
import { agentWorkbench } from './agentWorkbench';
import { attachPlanPauseActions } from './planPauseActions';
import { OpenAICompatibleAdapter } from '../adapter/openai/OpenAICompatibleAdapter';
import { DeepSeekAnthropicAdapter } from '../adapter/deepseek/DeepSeekAnthropicAdapter';
import { RustLLMAdapter } from '../adapter/rust/RustLLMAdapter';
import { getApplicationTmpWorkspace, isTauriRuntime, loadTauriCore, tauriInvoke } from '../shared/tauri';
import { capEventText, createSerializingSink, type SessionEvent as SessionLogEvent, type SessionEventSink } from '../shared/sessionEventLog';
import { invoke } from '@tauri-apps/api/core';
import { resourceDir, join, homeDir } from '@tauri-apps/api/path';
import { renderMarkdown, scheduleStreamingRender, flushStreamingRender, cancelStreamingRender, scheduleBlockRender, flushBlockRender, cancelBlockRender, stripToolCallXml } from './markdownLoader';
import { assetUrlFor, rehydrateThemeStaleDiagrams, syncPresentationCardsFromConfig, takeFormValidationFeedback } from './markdown';
import { renderArtifactCards, computeProjectDir, reconcileTurnArtifacts, type ArtifactItem } from './artifactCards';
import { linkifyPaths, setPathLinkWorkspace, openPathLink, revealPath } from './pathLink';
import { downloadHub } from '../shared/downloadHub';
import { wireScrollPin, scrollChatToBottomIfPinned, forceScrollToBottom, setScrollPinObservers } from './scrollPin';
import { isWindowResizing, onWindowResizeSettledOnce } from './windowResizeGate';
import { createToolRow, updateToolRowArgs, finalizeToolRow, markToolRowStopped, appendToolStreamLine, truncateResultLines, failureResultPreview, formatSubagentTraceLine, isWebSearchLike, toolGridClass, toolDisplayName, extractPartialToolArgs, MAX_LIVE_STREAM_LINES, type ToolRowHandle, type ToolCardKind } from './toolRow';
import { describeModelNote } from './modelNoteLabel';
import { stripTrailingModelNotes } from '../shared/modelVoice';
import { createNoteFollowThrough, emptyNoteFollowThrough, type NoteFollowThroughPort } from '../shared/noteFollowThrough';
import { isToolEnabled } from './toolInventory';
import type { AppSkillEntry } from '../shared/skillFiles';
import { createThinkingCard, appendThinkingText, finalizeThinkingCard, reopenThinkingCard, setThinkingLabel, setThinkingNetDiagnosis, setThinkingLinkRecovered, setThinkingPendingIntent, setThinkingBackgroundPending, resetThinkingLabelForOutput, startThinkingTimer, stopThinkingTimer, dismissThinkingHint, HINT_LINGER_MS, type ThinkingCardHandle } from './thinkingCard';
import { deliveryVerificationSummary, discoverWorkspace, formatDeliveryClosingPrompt, formatDeliveryFixPrompt, formatDeliveryPipeline, formatTaskContract, isBareWorkspace, buildTaskContract, isVerificationCommand, parseDeliveryMarkers, planVerificationResume, resolveGateSpecs, runDeliveryVerification, workspaceProfileSummary, type DeliveryStepResult, type DeliveryVerificationResult, type TaskContract, type WorkspaceProfile } from '../shared/delivery';
import { parseResearchResult } from '../shared/research';
import { copyTextToClipboard } from '../shared/clipboard';
import { formatBytes } from '../shared/format';
import { summarizeToolResult } from '../shared/toolDigest';
import { showToast } from '../shared/toast';
import { joinTranscriptWithTurn, mergeTranscriptWithTurn, mergeTurnProgress } from '../shared/conversation';
import { CHAT_HISTORY_BUDGET_TOKENS, ChatTaskEscalationFilter, contextBudgetForMode, detectChatTaskEscalation, filterToolsForProfile, projectHistoryForChat, resolveContextMode, type ContextMode } from '../shared/contextMode';
import { t } from '../shared/i18n';
import { effectiveProxyUrl } from '../shared/proxy';
import { buildShellContext } from '../shared/shellEnv';
import { MCPClient, type MCPPromptSummary, type MCPResourceSummary } from '../harness/mcp/MCPClient';
import { parseMcpPromptCommand } from '../shared/mcpPrompt';
import type { MCPServerConfig } from '../adapter/mcp/MCPTransport';
import type { WorkspaceRestoreResult, WorkspaceSnapshotPort } from '../shared/workspaceSnapshot';
import type { DownloadProgressEvent } from './TauriToolAdapter';
import type {
  LLMAdapter,
  EngineEvent,
  ToolAdapter,
  ToolCall,
  ToolResult,
  ToolDefinition,
  Message,
  MessageImage,
  BudgetConfig,
  GeneratedImage,
  IStateStore,
  Checkpoint,
  EngineLlmPhase,
  SubagentActivityEvent,
  CommandReusePort,
  TokenUsage,
} from '../shared/types';
import { createCommandReuseSession, crossTurnDedupeEnabled, crossTurnReadReuseEnabled } from '../shared/commandReuseLedger';
import { EventFanout } from '../shared/asyncQueue';
import { judgeModelFor, phaseModelOverrides } from '../shared/phaseModels';
import type { PermissionMode, PermissionRequestHandler, PermissionRequestInfo, PermissionDecision, Plan, PlanVerificationSpec, TaskMode, IntentAssessment } from '../coding-agent/types';
import type { SessionAgentActivity } from './store';
import { createOptimizeCard } from './optimizeCard';
import { LiveTranscriptWindow, type LiveTurnHandle } from './liveTranscriptWindow';
import { wireTranscriptOutline } from './transcriptOutline';
import { setInlineCardHost } from './inlineCard';
import { createPathRepairNote } from './pathRepairNote';
import { resolveInterruptedDelegations } from '../shared/detachedResume';
import { warmPathIndex, type PathRepair } from './pathIndex';

// 取消味的粗筛 CANCELISH_RE 已于 2026-09-28 移除（用户定调：宿主侧不再猜
// 措辞）。它当年是为了堵「分类器把『把 X 这个调研取消掉』判成 task 且没带
// cancels_part」这个串台（判决 2026-09-25），但宿主自己嗅关键词等于在裁决
// 器之外另立一套判断——同一个句子在两边可能被读成相反的两件事。现在取消
// 的可靠性全部押在契约字段 signals.cancelsPart 上：提示词把 cancels_part
// 写成「即使判成 task 也必须报」的硬要求（漏报 = 反向执行，误报 = 少排一个
// 队，两者不对称，所以宁可多报不可漏报）。宿主只认信号。

// Tool-call JSON re-parse throttle: streaming a giant argument (write_file
// `content`, a whole HTML file) grows the buffer to tens of KB; re-parsing it
// and rebuilding the Input panel on every token is O(n²) and freezes the UI.
// Mirrors the 100ms streaming-render throttle (markdown.ts).
/** 会话内模型切换提示的屏上存活时间（2026-12-26 用户要求：显示 4s 后自动消失）。
 *  它是一次性提醒，不是对话内容；4s 后连同记录一起从状态行账上摸走，回放不复活。 */
const MODEL_SWITCH_NOTICE_MS = 4_000;
/** 退场淡出动画时长，与 styles.css 的 .status-row-fade-out 对齐。 */
const STATUS_ROW_FADE_MS = 320;

const TOOL_CALL_REFRESH_MS = 120;
// 回合中途检查点落盘的最小间隔（2026-11-09 强杀丢会话判例）：TurnCheckpoint
// 随每个工具批到达，长回合工具批可以很密；全量快照+写盘不便宜，3s 一拍足够
// ——强杀最多丢最后 3s 的进度，不再丢整回合产物。
const TURN_CHECKPOINT_PERSIST_MS = 3000;
// 大快照降频（2026-11-09 Windows 主线程洪水刀4）：检查点 invoke 的请求体是
// 全量消息账，工程生成场景单回合可滚到数 MB，而 WebView2 上 invoke 请求的
// JSON 解析发生在主线程（WebMessageReceived/WebResourceRequested 都在 UI
// 线程触发）。体量超阈后降一档——强杀保护仍在，窗口期从 3s 放宽到 12s。
const TURN_CHECKPOINT_PERSIST_MS_HEAVY = 12000;
const TURN_CHECKPOINT_HEAVY_BYTES = 512 * 1024;
/** 9.1 — cap on a rehydrated file read; the ContextEngine truncates what
 *  enters the prompt, this just keeps the bridge payload bounded. */
const REHYDRATION_READ_CAP = 20_000;
/** 主动压缩的软阈值（2026-10-20）：窗口过预算 85% 就在闲时槽 shed 到 70%，
 *  让窗口在 70~85% 之间锯齿往返，而不是第一次撞上 100% 才在发送关键路径上
 *  同步跑摘要（最长 60s）。与 CC 的 auto-compact-before-full 同一取舍。 */
const IDLE_PRECOMPACT_SOFT_TRIGGER = 0.85;
const IDLE_PRECOMPACT_SOFT_TARGET = 0.7;
/** 主动压缩 toast 的抑制窗：会话一旦长期坐在阈值上方，每回合都会触发一次
 *  shed——同一句话十分钟内不重复念。 */
const PREEMPTIVE_COMPACT_TOAST_COOLDOWN_MS = 10 * 60_000;
/** 小窗口诚实提示的上界：4k 级模型连 pure 的系统提示词 + 工具清单都装不下，
 *  装配层只能静默裁掉可选段。用户看到的是“模型不守规则”，根因却是窗口。
 *  每会话提醒一次（换模型后仍值得说一次），不刷屏。 */
const SMALL_WINDOW_NOTICE_TOKENS = 4_096;

/** 呈现纪律（2026-10-30）：传输层换路静默自愈，failover 文案与其 300ms
 *  显形门槛一并退役——过程取证走 transport_status 遥测，真话只在所有路
 *  试尽后的最终呈现里说。 */

// ── Interrupt-reason sanitization ──
// FailurePolicy.stop reasons are written as instructions FOR the model (they
// contain raw HTTP error text, tool names, and directives like "stop making it").
// Surfacing them verbatim leaks internals to the user.  This helper replaces
// the reason with a localized, user-friendly summary.

// Kept as a compatibility hook for the app shell. Transcript rows must not be
// removed from the live DOM: deleting them made upward scrolling show missing
// history and also raced session restore. Performance is handled by throttled
// rendering instead of destructive transcript pruning.

// ── "New content below" hint ──
// Auto-scroll pauses once the user scrolls up to re-read history. When new
// content then arrives below, a small floating pill appears above the input
// bar so the user knows the transcript is still growing (scrollPin fires
// onUnpinnedNewContent for every content change while unpinned; the pill is
// created once and stays until dismissed). Clicking it jumps back to the
// bottom; scrolling back to the bottom or sending a new message hides it.
let scrollHintBtn: HTMLButtonElement | null = null;

function showNewContentHint(chatEl: HTMLElement): void {
  if (scrollHintBtn && document.contains(scrollHintBtn)) return;
  scrollHintBtn?.remove();
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'new-content-hint';
  btn.textContent = t('chat.newContent');
  btn.title = t('chat.newContentHint');
  btn.setAttribute('aria-label', t('chat.newContentHint'));
  btn.addEventListener('click', () => {
    forceScrollToBottom(chatEl);
    hideNewContentHint();
  });
  document.getElementById('chat-view')?.appendChild(btn);
  scrollHintBtn = btn;
}

/** Remove the hint pill (exported for the fresh-turn path in send()). */
export function hideNewContentHint(): void {
  scrollHintBtn?.remove();
  scrollHintBtn = null;
}

/** Idempotent per-transcript wiring: bridges scrollPin observers → hint UI.
 * Exported for the replay suite's 串台 regression test (真实链路的接线口). */
export function wireNewContentHint(chatEl: HTMLElement): void {
  if (chatEl.dataset.newContentHintWired === '1') return;
  chatEl.dataset.newContentHintWired = '1';
  setScrollPinObservers({
    onUnpinnedNewContent: (el) => { if (el === chatEl) showNewContentHint(el); },
    onPinStateChange: (_el, pinned) => { if (pinned) hideNewContentHint(); },
  });
}

/**
 * Resolve which message history a continuation turn should run on: the
 * background pre-compacted window when it still matches the current session
 * and message state, otherwise the full transcript (whose in-engine trim then
 * runs synchronously as before).
 */
export function pickHistoryMessages(
  preCompacted: Message[] | null,
  preCompactSessionId: string,
  preCompactMessageCount: number,
  sessionId: string,
  messages: Message[],
  preCompactSource?: Message[] | null,
): Message[] {
  // [2026-11-13 崩轮判例] 崩栈指向 harness.continueTurn 对 messages 的 spread，
  // 现场是非数组对象。这里的第一条件原是 `preCompacted !== null`：undefined
  // （及任何运行时坏值——TS 类型拦不住）会穿过它，在 fresh 会话其余条件全可
  // 满足（sessionId 相同、length 0===0、source===undefined）时把坏值直接递进
  // continueTurn → spread 抛 unhandledrejection → webview UI 聋死假流式。
  // 消费点契约收紧：非数组一律回退全量历史，坏值形态同时留在调用方的
  // [ctx-shape] 打点里供溯源。
  return Array.isArray(preCompacted) &&
    preCompactSessionId === sessionId &&
    messages.length === preCompactMessageCount &&
    (preCompactSource === undefined || preCompactSource === messages)
    ? preCompacted
    : messages;
}

export { mergeTranscriptWithTurn } from '../shared/conversation';

export function shouldCancelForEscape(key: string, streaming: boolean): boolean {
  return streaming && key === 'Escape';
}

// Elastic by default: no hard caps set, so the GUI agent never hard-stops on a
// step / token / time limit. maxTurns is a soft "warn once" threshold only.
const DEFAULT_BUDGET: BudgetConfig = {
  maxTurns: 1000,
  maxTotalTokens: 4_000_000,
  maxExecutionTime: 7_200_000,
  warningThreshold: 0.9,
  graceTurns: 3,
};

// ── Tool row helpers ──────────────────────────────────────────────────────
// Tool calls render as Claude-Code-style inline rows in the chat transcript
// (`.tool-row`), NOT floating toasts. Each row shows a friendly name, args
// summary, and status (spinner → ✓/✗ + duration); click to expand Input/Output.
// Shared DOM building lives in toolRow.ts so live chat and session replay
// render identically.

type ToolRowEntry = {
  row: ToolRowHandle;
  toolName: string;
  args: Record<string, unknown>;
  toolCallId?: string;
  /** Live interior trace this card has shown (delegation tools only). Kept on
   *  the entry so a deduped repeat — collapsed onto this card and finalized
   *  with a synthetic result — keeps the trace the card already streamed. */
  subagentTrace?: string[];
};

/** Deterministic key for a tool call's arguments (sorted object keys), used to
 *  collapse a repeated identical call onto the card that already shows it. */
function stableArgsStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableArgsStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableArgsStringify(v)}`).join(',')}}`;
}

// Resolve every still-pending tool row (stream ended without a ToolResult —
// aborted mid-call, error, or budget stop) so none remains in `pending` state.
// Rows stay in the transcript, marked stopped (⏹) instead of dismissed, and
// carry one muted line saying WHY — a bare gray card reads as a mystery
// ("这张卡为什么是灰的"), the line turns it into a legible interruption.
// The per-call parse-throttle map is cleared alongside so stale keys never
// accumulate across turns.
function resolvePendingToolRows(refresh: Map<string, number>, ...maps: Map<string, ToolRowEntry>[]): void {
  refresh.clear();
  for (const map of maps) {
    for (const [, entry] of map) {
      markToolRowStopped(entry.row);
      appendToolStreamLine(entry.row, 'stdout', '本轮输出在此中断，该调用未执行完成');
    }
    map.clear();
  }
}


const WEB_TOOL_DEFS: ToolDefinition[] = getWebToolDefs();
const SYS_INFO_DEFS: ToolDefinition[] = getSysInfoToolDefs();

// Layered prompt assembly (L0 system core + L1 tools/behavior + L2 per-request
// user context — see src/shared/promptLayers.ts). The immutable identity,
// operating principles, permission modes, runtime and response-format contract
// come from the shared SYSTEM_CORE_PROMPT; the tools block and workspace
// capability note are application-layer; per-request fragments (traps,
// artifact protocol, approved plan) are composed into the USER message via
// composeUserTurn at the run call, never appended to the system prompt.
// Exported for the regression guard in chat.test.ts (asserts section headers
// appear exactly once — a past splice bug doubled "Output style:").
export const BASE_SYSTEM_PROMPT = (hasWorkspace: boolean, temporaryWorkspace = false): string =>
  promptAssembler.buildSystemPrompt({
    surface: 'gui',
    capabilities: buildGuiCapabilities(hasWorkspace, temporaryWorkspace),
  });

// The cross-session memory store singleton lives in ./memoryStore (own module
// so the settings panel can render the memory dashboard without importing this
// whole chat pipeline).

// Cross-session-stable environment context for the system prompt. Only
// location + answer language qualify: both derive from Settings and hold for
// the whole session, so they are safe to freeze into the session prefix
// (§2.1 cache freeze). Time and circuit-broken hosts are turn-scoped facts —
// they ride buildEnvFacts (task_context) and refresh every turn (缓存地基
// 刀A, 2026-11-06): the frozen system prompt used to carry turn 1's date into
// turn 10, and per-session host lists made every session's prefix unique.
function buildEnvironmentContext(config: PureConfig | null): string {
  const lang = config?.language === 'en' ? 'English' : 'Chinese (zh-CN)';
  const city = config?.city?.trim();
  if (!city) {
    return `Environment: reply in ${lang}. The user has NOT configured a location — when a task depends on where they are (trip planning, weather, local services), ask for it or state the assumption clearly.`;
  }
  return `Environment: reply in ${lang}; user location is ${city} (configured in Settings → General → Environment). Use ${city} as the user's home base — e.g. the departure point for trip planning, the reference for weather / local services.`;
}

/** LLM 主对话的代理路由（见 netRoute.ts）：唯一决策点是 netRouteProxyPair。
 *
 *  历史 bug：这里先自己调 resolveNetRoute 判一次路由，直连路由下返回空串，
 *  于是 llmProxyPairFor 拿到空串立刻 `return { proxyUrl: '' }` —— fallback
 *  被整个丢掉，RustLLMAdapter 的 fallbackProxyUrl 变 undefined，lib.rs 的
 *  `_ => return Err(primary_err)` 直接失败。而设置页的「测试连接」走的是完整
 *  netRouteProxyPair（兜底齐备），所以现象是「设置页绿灯、真实对话红灯」。
 *  现在两个出口共用同一个决策：分类面只回答谁是首选，兜底由通用契约给出。 */
function llmProxyPairFor(config: PureConfig | null, baseURL: string, providerId: string): { proxyUrl: string; fallbackProxyUrl?: string } {
  const proxy = config?.proxy;
  const base = proxy ? effectiveProxyUrl(proxy) : '';
  if (!base) return { proxyUrl: '' };
  // Bypass is provider-level by design (shouldBypassProxy): a model-level
  // list existed once but was two deciders disagreeing — removed.
  // Bypass is also the one case where NO fallback is right: the user asked for
  // this provider never to touch a proxy, so the reverse route must not smuggle
  // it back in after a direct failure.
  if (proxy?.bypassProviders?.includes(providerId)) return { proxyUrl: '' };
  const pair = netRouteProxyPair(baseURL, base);
  return { proxyUrl: pair.proxyUrl, fallbackProxyUrl: pair.fallbackProxyUrl ?? undefined };
}

/** MCP 的代理路由：和别的出口走同一张决策面，只是分类对象是「出口面」而不是
 *  某个 host——MCP 可能同时挂着 stdio 子进程和 HTTP 远端服务，没有单一目标。
 *  stdio 走的是给子进程注入 HTTP_PROXY，无法安全换路重跑（重跑一个 MCP
 *  server 是有害的），所以这个面不提供反向兜底，见 netRoute 的 NO_RETRY_SURFACES。 */
function mcpProxyUrl(config: PureConfig | null): string {
  const base = config ? effectiveProxyUrl(config.proxy) : '';
  return base ? netRouteSurfacePair('mcp', base).proxyUrl : '';
}

/** MCP 工具的 tools/call 结果正文：content 里逐个 part 取 text（resource
 *  part 取它内嵌的 text），拼不成正文才退回 JSON。只服务 UI 展示——模型
 *  拿到的始终是原始结果对象，这里不改协议语义。 */
export function mcpContentText(rawResult: object): string {
  const parts = (rawResult as { content?: unknown }).content;
  if (Array.isArray(parts)) {
    const lines: string[] = [];
    for (const part of parts) {
      if (typeof part === 'string') { lines.push(part); continue; }
      if (!part || typeof part !== 'object') continue;
      const p = part as { text?: unknown; resource?: { text?: unknown } };
      if (typeof p.text === 'string') lines.push(p.text);
      else if (typeof p.resource?.text === 'string') lines.push(p.resource.text);
    }
    const text = lines.join('\n').trim();
    if (text) return text;
  }
  try {
    return JSON.stringify(rawResult).slice(0, 4000);
  } catch {
    return '';
  }
}

function buildModelIdentity(config: PureConfig | null): { provider: string; model: string } | undefined {
  const provider = config?.provider?.trim();
  if (!provider) return undefined;
  const model = config?.model?.trim() || customDefaultModel(config?.customProviders, provider);
  return model ? { provider, model } : undefined;
}

/** Load + merge the two AGENTS.md layers for the Tauri GUI. App-level defaults to
 * the app resource dir; user-level comes from the active workspace (optional).
 * Returns '' outside the Tauri runtime or on any read failure (best-effort).
 * TTL-cached: the read is three IPC round trips and it used to run on EVERY
 * turn, all of it before the first token. Same 30s window as app skills, so
 * an edit to AGENTS.md still lands without a restart. */
let guiConventionsCache: { at: number; workspace: string; mention: string; text: string; nested: string[] } | null = null;

/** 本轮装配跟着请求文本并入 system prompt 的下层约定源。引擎按真读到的
 *  文件注入时拿它去重——两条口子撞在同一份规则上只该付一次 token。
 *  缓存命中也要恢复：那一轮的 prompt 里带的就是这份清单。 */
let guiPreloadedNestedSources: string[] = [];

/** 软预算告警一次一个进程：它说的是用户维护的那个文件，不是这一回合。 */
let guiConventionsWarned = false;

type GuiRuntimeConvention = {
  source: string;
  chars: number;
  at: number;
  pathContext?: { paths: string[] };
  scopes?: { section: string; by: string; paths: string[] }[];
  filteredScopes?: { section: string; by: string; paths: string[]; reason: string }[];
};

/** 运行中（read_file/edit_file 触发）注入的约定源，按会话累计；与装配快照
 *  分开记，方便在诊断里区分「预装配进 prompt」和「本会话读文件后补进转录」。 */
let guiRuntimeConventions: GuiRuntimeConvention[] = [];
let guiConventionsSessionId = '';

/** 会话切换/新建时清空运行中注入记录：新会话是新历史，旧记录不再对应。 */
export function resetGuiConventionsSession(sessionId: string): void {
  if (guiConventionsSessionId !== sessionId) {
    guiConventionsSessionId = sessionId;
    guiRuntimeConventions = [];
  }
}

/** 最近一次 GUI 装配的诊断快照（各层来源、被覆盖的节、被追加的节、`@import`
 *  展开、作用域、预算）+ 本会话运行中注入来源。设置 → 约定 页读它，与 CLI
 *  的 `bun run agents:show` 同源（装配部分）——两面对「这轮到底注入了什么」
 *  只该有一个答案。只在内存里：它说的是本次会话现在付的是什么。 */
let guiConventionsDiagnostics: {
  workspace: string;
  at: number;
  diagnostics: ConventionsDiagnostics;
  runtime: GuiRuntimeConvention[];
} | null = null;

export function getGuiConventionsDiagnostics(): typeof guiConventionsDiagnostics {
  return guiConventionsDiagnostics ? { ...guiConventionsDiagnostics, runtime: [...guiRuntimeConventions] } : null;
}

/** Sidecar recording what we last wrote into the user's global AGENTS.md, so
 * an upgrade can tell "our text, untouched" from "the user rewrote it". */
const SEED_STATE_FILE = 'AGENTS.default.json';

async function loadGuiConventions(userWorkspace?: string, mentionText?: string): Promise<string> {
  const ws = userWorkspace ?? '';
  // Nested layers depend on which paths this turn names, so the mention text
  // is part of the cache key (same 30s window, different turn → different key).
  const mention = (mentionText ?? '').slice(0, 400);
  if (
    guiConventionsCache &&
    Date.now() - guiConventionsCache.at < 30_000 &&
    guiConventionsCache.workspace === ws &&
    guiConventionsCache.mention === mention
  ) {
    guiPreloadedNestedSources = guiConventionsCache.nested;
    return guiConventionsCache.text;
  }
  const text = await readGuiConventions(ws, mention);
  guiConventionsCache = { at: Date.now(), workspace: ws, mention, text, nested: guiPreloadedNestedSources };
  return text;
}

/** 引擎侧下层约定的 GUI 实现（2026-11-15）：模型读到哪个文件，就把那个
 *  目录的 AGENTS.md 带进下一轮。读盘仍走 invoke（渲染进程没有 node:fs），
 *  与提前量那条口子共用 conventionsForPaths——两面不会各写一套去重与排序。
 *  delivered 是会话级「已进转录」账（宿主与引擎共用），同一份规则长会话里
 *  不重复注入；新会话新历史，必须换一份账（由 ChatController 持有并在切会话
 *  时重置）。 */
function guiWorkspaceConventions(
  workspace: string,
  delivered: Set<string>,
): (paths: string[]) => Promise<{ source: string; text: string }[]> {
  return async (paths) => {
    try {
      const rel = paths
        .map((path) => workspaceRelativePath(path, workspace))
        .filter((path) => path && !path.startsWith('..'));
      if (rel.length === 0) return [];
      const layers = await conventionsForPaths(
        rel,
        async (source) => {
          try {
            return await invoke<string>('read_file', { workspace, path: source });
          } catch {
            return null;
          }
        },
        delivered,
      );
      if (layers.length > 0) {
        const now = Date.now();
        for (const layer of layers) {
          // 同一源理论上只会注入一次（delivered 去重）；防御性地不重复记。
          if (!guiRuntimeConventions.some((r) => r.source === layer.source)) {
            // 运行中注入当前按整文件送入转录（不裁剪内容）；这里仍按触发路径
            // 做作用域判定，便于在诊断里看出哪些节命中/未命中本次读取。
            const analyzed = mergeLayers([{ name: 'nested', source: layer.source, text: layer.text }], { paths: rel });
            guiRuntimeConventions.push({
              source: layer.source,
              chars: layer.text.trim().length,
              at: now,
              pathContext: { paths: rel },
              scopes: analyzed.diagnostics.scopes,
              filteredScopes: (analyzed.diagnostics.filteredScopes ?? []).map((s) => ({
                ...s,
                reason: `${s.reason}（注入时按整文件写入转录，未按路径裁剪）`,
              })),
            });
          }
        }
      }
      return layers;
    } catch {
      return [];
    }
  };
}

async function readGuiConventions(userWorkspace?: string, mentionText?: string): Promise<string> {
  guiPreloadedNestedSources = [];
  if (!isTauriRuntime()) return '';
  try {
    const appRoot = await resourceDir();
    const globalRoot = await join(await homeDir(), '.pure');
    const read = async (root: string): Promise<{ text: string; file: string } | null> => {
      // 与 conventions.ts 同一优先级：AGENTS.md 开放标准优先，CLAUDE.md 是
      // Claude Code 生态项目的 fallback——同层读到一个就停，不双源。
      for (const name of ['AGENTS.md', 'CLAUDE.md']) {
        try {
          const text = await invoke<string>('read_file', { workspace: root, path: name });
          if (text) return { text, file: name };
        } catch {
          /* try the next alias */
        }
      }
      return null;
    };
    const [appMd, globalMd, userMd] = await Promise.all([
      read(appRoot),
      read(globalRoot),
      userWorkspace ? read(userWorkspace) : Promise.resolve(null),
    ]);
    // Seed on first run, then move an existing ~/.pure/AGENTS.md toward the
    // current default without touching sections the user rewrote. Same pure
    // logic as the CLI's syncSeededAgentsMd; the renderer cannot reach
    // node:fs, so the I/O goes through invoke. Best-effort throughout: a
    // read-only home must never break prompt assembly.
    // 不能先 stripDefaultMarkers：升级函数要从同一段文本里读版本号，剥掉标记会让
    // GUI 把基线写成 v0，和 CLI 写的 v4 来回覆盖——两边都判定「有更新」，每次
    // 启动都打印/重写一遍（2026-12-09 乒乓判例）。1、2 分隔线由 upgrade 内部剥。
    const appDefault = appMd?.text ?? DEFAULT_AGENTS_MD;
    let effectiveGlobal = globalMd?.text ?? null;
    try {
      const stateRaw = await invoke<string>('read_file', {
        workspace: globalRoot,
        path: SEED_STATE_FILE,
      }).catch(() => null);
      const result = upgradeSeededAgentsMd(
        effectiveGlobal ?? '',
        appDefault,
        parseSeedState(stateRaw),
      );
      const nextText = result.text.trim();
      if (effectiveGlobal === null || nextText !== effectiveGlobal.trim()) {
        await invoke<string>('write_file', {
          workspace: globalRoot,
          path: 'AGENTS.md',
          content: `${nextText}\n`,
        });
      }
      const nextState = `${JSON.stringify(result.state, null, 2)}\n`;
      if (stateRaw !== nextState) {
        await invoke<string>('write_file', {
          workspace: globalRoot,
          path: SEED_STATE_FILE,
          content: nextState,
        });
      }
      effectiveGlobal = nextText;
    } catch {
      /* ignore seeding/upgrade failure */
    }
    // `@file.md` imports expand per layer, layer-root-relative. Same pure
    // function the CLI loader uses; only the reader differs (Tauri bridge
    // here, node:fs there), so the two surfaces cannot drift.
    const imports: ConventionsImport[] = [];
    const expandLayer = async (
      root: string,
      text: string | null,
      filePath = 'AGENTS.md',
    ): Promise<string | null> => {
      if (!text?.trim()) return text;
      const reader = async (rel: string) => {
        try {
          return await invoke<string>('read_file', { workspace: root, path: rel });
        } catch {
          return null;
        }
      };
      const expanded = await expandImports(text, filePath, reader, { root: '' });
      imports.push(...expanded.imports);
      return expanded.text;
    };
    // One fold for every layer (app → global → workspace → nested), so the
    // diagnostics the settings page shows are the same object the prompt was
    // built from. Chained `mergeConventions` calls produced the same text but
    // threw away who replaced which section — which is exactly what the user
    // needs in order to see why their rule stopped applying.
    const layers: MergeInput[] = [];
    const appExpanded = (await expandLayer(appRoot, appDefault)) ?? appDefault;
    layers.push({ name: 'app', source: appMd ? `${appRoot}/${appMd.file}` : appRoot, text: appExpanded });
    const globalExpanded = await expandLayer(globalRoot, effectiveGlobal);
    layers.push({ name: 'global', source: globalMd ? `${globalRoot}/${globalMd.file}` : globalRoot, text: globalExpanded });
    const userExpanded = userWorkspace ? await expandLayer(userWorkspace, userMd?.text ?? null) : null;
    if (userWorkspace) {
      layers.push({ name: 'workspace', source: userMd ? `${userWorkspace}/${userMd.file}` : userWorkspace, text: userExpanded });
    }
    // Nested (monorepo): the AGENTS.md of directories this turn's text names,
    // nearest last so it overrides farther rules — same order as the CLI.
    if (userWorkspace && mentionText?.trim()) {
      const nestedLayers = await collectNestedConventions({
        mentionText,
        read: async (rel) => {
          try {
            return await invoke<string>('read_file', { workspace: userWorkspace, path: rel });
          } catch {
            return null;
          }
        },
      });
      for (const layer of nestedLayers) {
        const expanded = await expandLayer(userWorkspace, layer.text, layer.source);
        layers.push({ name: 'nested', source: layer.source, text: expanded ?? layer.text });
      }
      guiPreloadedNestedSources = nestedLayers.map((layer) => layer.source);
    }
    const scopePaths = mentionedPaths(mentionText);
    const merged = mergeLayers(layers, {
      imports,
      ...(scopePaths.length > 0 ? { paths: scopePaths } : {}),
    });
    guiConventionsDiagnostics = { workspace: userWorkspace ?? '', at: Date.now(), diagnostics: merged.diagnostics, runtime: [...guiRuntimeConventions] };
    // Soft-budget warning, once per session (same口径 as the CLI's
    // once-per-process): it is about the file the user maintains, not this
    // turn. The GUI otherwise has no way to say "these rules cost tokens every
    // single turn" — the agent just silently pays it.
    if (!guiConventionsWarned && merged.diagnostics.warnings.length > 0) {
      guiConventionsWarned = true;
      showToast(`AGENTS.md: ${merged.diagnostics.warnings.join('；')}`, 8000);
    }
    return merged.text;
  } catch {
    return '';
  }
}

/** 阶段 13.2 (loading half) — external subagent roles from ~/.pure/subagents/*.json.
 * The scan itself lives in `delegableRoles` so the settings dashboard measures
 * the SAME role surface this session delegates into — two private scans of the
 * same directory is how those two would drift into disagreeing about which
 * roles exist.
 *
 * This is the **delegable** view, not the scan: an archived role is still on disk
 * and still on the dashboard (it has to be, or nothing could offer the way back),
 * but it must not be registered here — a role the model can still delegate to is
 * not archived in any sense the user would recognize. */
const loadGuiExternalSubagents = delegableExternalSubagents;

/**
 * The scan, unfiltered: every generated role on disk, archived ones included.
 *
 * Needed for the **persona** surface, which is not the delegation surface. An
 * overlay is part of a role's definition and the role still exists after it is
 * archived — compiling overlays against the delegable view would log
 * 「unknown role」 for a role that plainly exists (it is just off the team), and
 * the warning would be wrong about the cause. Registration is the only thing
 * archiving is allowed to change.
 */
const loadGuiGeneratedRoles = loadGeneratedRoles;

// ── 阶段 13.4 — external script tools from ~/.pure/tools/<name>/TOOL.json ──
// Same shape as the 13.2 scan: Rust does the IO, the shared compiler validates;
// scanned once per app run. Delete the directory and the tool is gone at the
// next app start. Master switch off = don't load (Principle 1).
// A tool quarantined by the runtime failure gate (§13.4 验收口径 4) is dropped
// HERE, not just refused at execution: a tool the model cannot see is one fewer
// wasted turn than a tool it keeps calling into a wall. Its exec template goes
// with it, so a call that still slips through this turn is refused by the
// executor's quarantine backstop rather than answered with "no exec template"
// (which would read to the model like a missing manifest, not a stopped tool).
interface GuiExternalTools {
  tools: TaggedTool[];
  execs: Map<string, ExternalToolExec>;
  /** Every tool carrying a marker, quarantined or not — the counters of a
   *  not-yet-quarantined tool live here too, which is what lets "consecutive"
   *  span turns. Dropping these would reset the gate's memory each turn. */
  marked: QuarantinedToolEntry[];
}
let externalToolsPromise: Promise<GuiExternalTools> | null = null;
function loadGuiExternalTools(): Promise<GuiExternalTools> {
  externalToolsPromise ??= (async () => {
    const empty: GuiExternalTools = { tools: [], execs: new Map(), marked: [] };
    if (!isTauriRuntime()) return empty;
    const cfg = loadConfig();
    // P3-3：进化层 opt-in，只有显式 true 才装载外部工具。
    if (cfg?.skills?.evolution !== true) return empty;
    try {
      const sources = await tauriInvoke<Array<{ file: string; text: string; quarantined?: boolean; quarantineMarker?: QuarantineMarker | string | null }>>('list_external_tools');
      const live = (sources ?? []).filter((s) => s.quarantined !== true);
      const { tools, errors } = compileExternalTools(
        live,
        (name) => (sources ?? []).some((s) => s.file.startsWith(`${name}/`)),
      );
      for (const line of errors) console.warn(`[external-tools] ${line}`);
      // exec 模板从原始 manifest 里提取（编译器只出 TaggedTool，exec 模板留在
      // 这里拆——两件同源、一次扫描产出）。rawParams 随行（编译器已验证过
      // 每项都是声明过的参数名）。
      const execs = new Map<string, ExternalToolExec>();
      for (const source of live) {
        try {
          const m = JSON.parse(source.text) as { name?: string; exec?: string; timeoutMs?: number; rawParams?: string[] };
          if (m.name && m.exec && tools.some((t) => t.name === m.name)) {
            execs.set(m.name, {
              name: m.name,
              exec: m.exec,
              timeoutMs: Math.min(600_000, Math.max(5_000, Math.floor(m.timeoutMs ?? 120_000))),
              ...(Array.isArray(m.rawParams) ? { rawParams: m.rawParams.filter((p): p is string => typeof p === 'string') } : {}),
            });
          }
        } catch { /* 坏 manifest 编译器已报 */ }
      }
      // Every marker, not just the quarantined ones: the counters of a healthy
      // tool are exactly what makes "consecutive" span turns. Dropping them
      // here would reset the gate's memory on every turn.
      const marked: QuarantinedToolEntry[] = (sources ?? []).map((source) => ({
        name: source.file.replace(/\/TOOL\.json$/, ''),
        state: parseQuarantineMarker(source.quarantineMarker),
      }));
      return { tools, execs, marked };
    } catch (error) {
      console.warn('[external-tools] scan failed:', error);
      return empty;
    }
  })();
  return externalToolsPromise;
}

// ── 架构评审 v2 A1（S1-1）— 会话事件日志的 GUI 写手 ──
// 每会话一个串行化 sink（Rust append_session_event 做 O_APPEND 行写，多进程
// 并发追加是日志原语支持的正常形态）。浏览器模式降级为 no-op——日志失败/
// 缺席永远不挡回合（纯核的一次性熔断同款纪律）。
const sessionEventSinks = new Map<string, SessionEventSink>();
function getSessionEventSink(sessionId: string): SessionEventSink {
  let sink = sessionEventSinks.get(sessionId);
  if (!sink) {
    sink = isTauriRuntime()
      ? createSerializingSink(
          (line) => tauriInvoke('append_session_event', { sessionId, event: line }),
          (err) => recordGuiDiagnostic(`[session-event-log] ${sessionId} append failed: ${err instanceof Error ? err.message : String(err)}`),
        )
      : { append: async () => {} };
    sessionEventSinks.set(sessionId, sink);
  }
  return sink;
}

/** 会话摘除时丢掉写手：表按会话号存，不收的话每个删过的会话都永久留一个
 * 写手对象（串行链闭包）。下次同号会话再来会重建，语义不变。 */
function dropSessionEventSink(sessionId: string): void {
  sessionEventSinks.delete(sessionId);
}

/** 阶段 13.3 — persona overlays from ~/.pure/personas/*.overlay.md. Same shape
 * as the 13.2 scan: Rust does the IO, the shared compiler validates; scanned
 * once per app run, a broken file warns instead of blocking a turn. Deleting
 * an overlay file reverts the role at the next app start. */
let personaOverlaysPromise: Promise<Map<string, string>> | null = null;function loadGuiPersonaOverlays(knownRoles: string[]): Promise<Map<string, string>> {
  personaOverlaysPromise ??= (async () => {
    if (!isTauriRuntime()) return new Map<string, string>();
    try {
      const sources = await tauriInvoke<Array<{ file: string; text: string }>>('list_persona_overlays');
      // P1-2 回退护栏 — 装载侧过滤：13.3 流落盘的 overlay 带 meta（.bak 前版 +
      // 基线），meta.revertedAt ⇒ 回退到前版或 base；手写文件无 meta，照装不受管辖。
      const guarded = await applyOverlayGuardToSources(sources ?? []);
      const { overlays, errors } = compilePersonaOverlays(guarded, knownRoles);
      for (const line of errors) console.warn(`[persona-overlays] ${line}`);
      return overlays;
    } catch (error) {
      console.warn('[persona-overlays] scan failed:', error);
      return new Map<string, string>();
    }
  })();
  return personaOverlaysPromise;
}

/** P1-2 — 按回退 meta 过滤扫描结果（meta/bak 经 Rust read_file 读 ~/.pure）。 */
async function applyOverlayGuardToSources(sources: Array<{ file: string; text: string }>): Promise<Array<{ file: string; text: string }>> {
  const out: Array<{ file: string; text: string }> = [];
  const pureHome = await join(await homeDir(), '.pure');
  for (const source of sources) {
    const role = source.file.replace(/\.overlay\.md$/, '');
    const paths = overlayGuardPaths(role);
    const readSafe = async (path: string): Promise<string | undefined> => {
      try {
        return await tauriInvoke<string>('read_file', { workspace: pureHome, path });
      } catch {
        return undefined;
      }
    };
    const meta = parseOverlayGuardMeta(await readSafe(paths.meta));
    const text = loadOverlayText(meta, source.text, await readSafe(paths.bak));
    if (text !== undefined) out.push({ file: source.file, text });
  }
  return out;
}

function buildSystemPrompt(hasWorkspace: boolean, temporaryWorkspace = false, config: PureConfig | null = null, toolDefinitions: ToolDefinition[] = [], imageGeneration = false, conventions?: string, hasImageAttachment = false): string {
  return promptAssembler.buildSystemPrompt({
    surface: 'gui',
    capabilities: buildGuiCapabilities(hasWorkspace, temporaryWorkspace, { imageGeneration, hasImageAttachment }),
    imageGeneration,
    toolDefinitions,
    modelIdentity: buildModelIdentity(config),
    environment: buildEnvironmentContext(config),
    // 模型看得见当前真实放行口径：不再自行编造「命令需要审批/被禁用」。
    permissionMode: config?.permissionMode,
    skills: config?.hubSkills,
    budget: promptBudgetForProvider(config?.customProviders, config?.provider, config?.model, config?.providerOverrides, config?.capabilityProbes),
  });
}

/** 静态机器环境事实（runtimes / network / shell）：探针缓存后同会话跨回合稳定。
 *  独立成 user-turn 分区走 WorldStateRenderer diff，避免每回合变化的时间行/
 *  事件 facts 把整个 envFacts hash 击穿、惯例与机器环境被逐回合整段重发
 *  （2026-12-19 会话实测 envFacts ≈11K/回合，其中惯例 ≈6K、机器环境 ≈4.4K）。 */
function buildEnvironmentFacts(): string {
  const parts: string[] = [];
  const runtimes = buildRuntimesContext().trim();
  const network = buildNetworkContext().trim();
  const shell = buildShellContextLine().trim();
  if (runtimes) parts.push(runtimes);
  if (network) parts.push(network);
  if (shell) parts.push(shell);
  return parts.join('\n\n');
}

/** P2 下沉（2026-10-27）：逐回合环境事实拼装（时间基准行、熔断注、事件回流、
 *  工具面采集的账本事实）。惯例与静态机器环境各自独立分区（见 buildEnvironmentFacts
 *  与 renderTurn 传参），不住 system 前缀——项目切换/reflector 更新不再击穿缓存。
 *  缓存地基刀A（2026-11-06）吞并两件回合级事实：时间基准行（每回合现算现注入,
 *  timeContext 设计意图在此真正落地——冻进 system 时首回合日期会被用到会话结束）
 *  与本会话网络熔断注（随熔断发生逐轮出现,不再让跨会话前缀互不一致）。 */
function buildEnvFacts(formFeedback?: string, capabilityFacts?: string, providerHealFacts?: string, schemaQuarantineFacts?: string, parallelNudge?: string, repoMap?: string, verificationEntry?: string, branchLedger?: string, cacheWindowFacts?: string, failureStatusFacts?: string): string {
  const parts: string[] = [];
  // 时间基准行常驻：时间是每回合都要校准的参考点（timeContext.ts 顶部定调）。
  const time = formatTimeContextLine(currentTimeContext()).trim();
  if (time) parts.push(time);
  // Capability brief (planner + executor both read this): hosts that tripped
  // the network circuit breaker this session must not appear in any plan
  // step that depends on reaching them. 有熔断才出现——与 feedback/heal 同款。
  const blocked = blockedHosts();
  if (blocked.length) parts.push(`Known-unreachable hosts this session (circuit-broken): ${blocked.join(', ')} — do not plan or attempt downloads/fetches from them; use inline/local alternatives instead.`);
  // 刀 6 校验真话回流（2026-11-03）：渲染层（错误卡/自动修复）对模型全盲，
  // 同样的围栏语法错下次照犯。有事件才出现——没出错零注入，不常驻刷屏。
  const feedback = formFeedback?.trim();
  if (feedback) parts.push(feedback);
  // W1b-4 能力事实送达（2026-11-04）：带图×视觉未知/不支持、模型切换后首回合。
  // 同款「有事件才出现」。
  const capability = capabilityFacts?.trim();
  if (capability) parts.push(capability);
  // 刀一 自愈处方回流（2026-11-04）：模型失效中断时宿主只记处方不落盘，
  // 下回合在这里送达模型——裁决权归模型（5856e63 同构）。无事件零注入。
  const heal = providerHealFacts?.trim();
  if (heal) parts.push(heal);
  // schema 隔离摘除披露（2026-11-07 决策边界）：二振被摘的工具亮灯下送，
  // 与 CLI 面同构。无事件零注入。
  const quarantine = schemaQuarantineFacts?.trim();
  if (quarantine) parts.push(quarantine);
  // 生产侧并行提醒（2026-11-18 复测判例）：主线直写体量过阈+零委派时的一
  // 次性处方。是体量事实不是指令，拆不拆仍归模型。无事件零注入。
  const nudge = parallelNudge?.trim();
  if (nudge) parts.push(nudge);
  // 项目验证入口（2026-11-22）：清单里声明过的命令，读一次就是确定事实——
  // 省掉「猜 npm test → 换 bun test」那一轮，也不让一条猜测的红命令进转录。
  const verification = verificationEntry?.trim();
  if (verification) parts.push(verification);
  // 仓库符号地图（2026-11-21）：中大型仓库里「先看骨架再动手」。只有动手类
  // 回合才带，且由 collectRepoMap 自己判规模——小仓库一次 list_files 就看完，
  // 地图是纯开销。扫描失败返回空串，环境事实照旧。
  const map = repoMap?.trim();
  if (map) parts.push(map);
  // 分支事实账本（2026-12 B3.1）：模型自己派出去的支，此前只有插话裁决器
  // 看得到 call_id——模型想用 stop_branch 点名只能靠用户转述。有在飞支才
  // 出现（无支零注入），措辞是花名册不是命令。
  const branches = branchLedger?.trim();
  if (branches) parts.push(branches);
  // 缓存窗口事实（A-P3）：上一发被推迟/冷却时记下的那一行，下一回合在这里
  // 到达——回合内注入只属于那一次请求，跨回合的 idle 压缩必须靠 envFacts
  // 递话，否则模型看到的是「刚压完」却没有窗口状态。读即清，无推迟零注入。
  const cacheWindow = cacheWindowFacts?.trim();
  if (cacheWindow) parts.push(`CACHE WINDOW (host fact, from the previous request): ${cacheWindow}`);
  // 失败现状（2026-12 B3.6）：上一回合的阶梯计数与死路摘要。它只在失败
  // 之后出现一次（引擎记录、这里读即清），干净的工具体轮已由引擎作废。
  const failureStatus = failureStatusFacts?.trim();
  if (failureStatus) parts.push(failureStatus);
  return parts.join('\n\n');
}

function formatDigestSize(chars: number): string {
  // 消化笔记的体量口吻（中文界面）：大结果「12.3 万字符」，小些的「8k 字符」。
  return chars >= 10_000 ? `${(chars / 10_000).toFixed(1)} 万字符` : `${chars} 字符`;
}

function makeAbortError(message: string): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function makeTimeoutError(message: string): Error {
  const error = new Error(message);
  error.name = 'TimeoutError';
  return error;
}

/** Race preflight work against the active turn's AbortSignal. The underlying
 * IPC promise may finish later, but the UI never waits for an uncancellable
 * native call before releasing the composer and stop controls. */
function withAbortTimeout<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      callback();
    };
    const onAbort = (): void => finish(() => reject(makeAbortError(`${label} aborted`)));
    timer = setTimeout(() => finish(() => reject(makeTimeoutError(`${label} timed out`))), timeoutMs);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
  });
}

// ── Pending-announce echo for the tool-gap waiting card ──
// 多轮工作（如「基于文档生成 PPT」）中，模型常在正文里预告下一步（「现在写
// 生成脚本——这是纯代码产出，直接落盘」），随后进入长静默：长内容（脚本/
// 文档）作为 tool call 参数要等模型整轮生成，动辄 30-60s 无事件。空档卡若只
// 说「正在思考下一步…」，用户刚看过预告却等来泛化等待文案，无从分辨 pure 是
// 在干活还是卡死（2026-10-13 用户真机指认「体验非常不好」）。取正文最后一个
// 非空行作预告原话回指进 hint——预告是模型自己的话，回指它不是编造进度，是
// 把「在等什么」如实说出口。
function tailAnnounceLine(text: string): string {
  // 逐行扫，跟踪 ``` 围栏开合：模型动笔前常先贴一段代码，回指代码内部行
  // 是胡话外显（评审 P2）。XML 工具调用碎片段（seg.text 是原始流，渲染路径
  // 有 stripToolCallXml 而这里直读）同理跳过。
  let inFence = false;
  let last = '';
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !line) continue;
    if (/^<\/?[a-zA-Z_][\w.-]*>?$/.test(line)) continue; // <parameter>/</code> 等碎片行
    last = line;
  }
  if (!last) return '';
  const stripped = last
    .replace(/^#{1,6}\s+/, '') // 标题
    .replace(/^[-*+]\s+/, '') // 无序列表
    .replace(/^\d+[.)]\s+/, '') // 有序列表
    .replace(/^>\s*/, ''); // 引用
  if (!stripped) return '';
  const capped = [...stripped].slice(0, 50).join('');
  return capped.length < stripped.length ? `${capped}…` : capped;
}

// ── Environment probe: installed runtimes + network state ──
// Probed ONCE per session via the Rust sys_info backend (Tauri only) and
// cached, then injected into every system prompt so the model knows which
// runtimes exist on this machine (e.g. whether `node` is available before
// proposing a Node script) and which network it sits on (system/env proxy,
// VPN, domestic/international reachability — so web_search backends and
// web_fetch targets are chosen for what actually works). The Rust side now
// warms its own process-level cache at app startup (static fields permanent,
// network fields TTL), so this front-end promise resolves instantly after
// the first send AND every later sys_info tool call hits the same cache
// instead of re-probing. A missing probe (browser dev mode, Rust invoke
// failure) leaves the context empty — the sys_info tool still reports on
// demand in that case.
let cachedRuntimes = '';
let cachedNetwork = '';
let cachedOs = '';
let runtimesProbe: Promise<string> | null = null;
/** Epoch ms of the last FAILED probe. A failure no longer degrades the whole
 * session: after a short cooldown the next send re-triggers the probe, so a
 * transient network blip that hid the runtimes oracle at startup is
 * re-established once the network returns. */
let runtimesProbeFailedAt = 0;
const PROBE_RETRY_COOLDOWN_MS = 30_000;
/** ⑤ 首回复延迟：send 对探针的软等待上限。探针通常早已温好（Rust 端开机预热、
 * promise 会话内缓存），这里只是给冷启动/失败冷却重探兜底——超时不再扣住首 token，
 * 本轮提示词先不带 runtimes 行，探针继续跑完供后续轮次使用。 */
const PROBE_SOFT_WAIT_MS = 1_500;

/** Kick off the one-shot environment probe (idempotent). Callers await the
 * same promise so the first send doesn't race the probe. A failed probe is
 * cleared after a cooldown so a later send re-probes instead of silently
 * running the whole session with no runtimes/network context. */
export function ensureRuntimesProbed(signal?: AbortSignal): Promise<string> {
  if (!runtimesProbe) {
    if (runtimesProbeFailedAt > 0 && Date.now() - runtimesProbeFailedAt < PROBE_RETRY_COOLDOWN_MS) {
      // Still inside the cooldown: serve the last-known (possibly empty) state.
      return Promise.resolve(cachedRuntimes);
    }
    runtimesProbe = (async () => {
      try {
        const core = await loadTauriCore();
        if (!core) return '';
        const raw = await withAbortTimeout(
          core.invoke<string>('sys_info', { workspace: '', location: null }),
          undefined,
          8_000,
          'environment probe',
        ) ?? '';
        // sys_info output: "runtimes:  node: v22.x.x  bun: 1.3.x  python3: 3.x.x  rustc: …"
        // and "network:   proxy: …; env: …; vpn: …; reach: …"
        const m = raw.match(/^runtimes:\s*(.+)$/m);
        cachedRuntimes = m?.[1]?.trim() ?? '';
        const n = raw.match(/^network:\s*(.+)$/m);
        cachedNetwork = n?.[1]?.trim() ?? '';
        const o = raw.match(/^os:\s*(.+)$/m);
        cachedOs = o?.[1]?.trim() ?? '';
        runtimesProbeFailedAt = 0;
      } catch {
        // Network or runtime blip: remember the failure so a subsequent send
        // re-probes after the cooldown instead of running without environment
        // context forever. The probe promise itself stays settled (the caller
        // that started it still sees its resolved value).
        cachedRuntimes = '';
        cachedNetwork = '';
        cachedOs = '';
        runtimesProbeFailedAt = Date.now();
        runtimesProbe = null;
      }
      return cachedRuntimes;
    })();
  }
  return withAbortTimeout(runtimesProbe, signal, 8_500, 'environment probe');
}

function buildRuntimesContext(): string {
  return cachedRuntimes
    ? `\nEnvironment runtimes (installed on this machine): ${cachedRuntimes}. Use the actual versions above when the task depends on a runtime or tool version (e.g. writing a package.json engines field, a requirements.txt, or a CI/git workflow), and assume a tool is NOT installed when it is absent from this list.`
    : '';
}

function buildNetworkContext(): string {
  if (!cachedNetwork) return '';
  return `\nEnvironment network (this machine): ${cachedNetwork}. Use it to choose what will actually work: if international is blocked, prefer domestic search engines (cn.bing.com / sogou / baidu / 360) and domestic sources, and expect Google/DuckDuckGo to fail; if a system/env proxy is listed, requests route through it when proxy is enabled in Settings → 网络代理.`;
}

function buildShellContextLine(): string {
  return cachedOs ? buildShellContext(cachedOs) : '';
}

// ── Permission policy mapping ──
// The settings panel exposes a global permission mode plus fine-grained
// auto-approve toggles per tool category (read / write / cmd / git). Map them
// onto the PermissionManager modes and wrap the dialog handler.

function mapPermissionMode(mode: PureConfig['permissionMode'] | undefined): PermissionMode {
  switch (mode) {
    case 'auto': return 'YOLO';
    case 'restricted': return 'DONT_ASK';
    case 'confirm': return 'NORMAL';
    default: return 'NORMAL';
  }
}

function toolCategory(tool: string): 'read' | 'write' | 'cmd' | 'git' | 'other' {
  if (tool.startsWith('git_')) return 'git';
  if (tool === 'execute_command') return 'cmd';
  if (tool === 'write_file' || tool === 'edit_file' || tool === 'create_directory' || tool === 'replace_files' || tool === 'merge_branch') return 'write';
  // Web tools (DuckDuckGo search + plain HTTP fetch) are pure reads: they
  // never mutate state, never execute code, and the Rust backend restricts
  // web_fetch to text/html + text/plain content types and strips
  // <script>/<style> before returning. Grouping them under 'read' lets the
  // same autoPermRead toggle (default true in settings.ts) silently approve
  // web calls just like local file reads — plain-chat users aren't prompted
  // before every web_search / web_fetch.
  // NB: by short-circuiting here, this branch never reaches PermissionManager,
  // so the "Allow always for this session" option (remember:true) is moot for
  // web reads — auto-approve already covers them per session.
  // Includes MCP-discovered web tools (serverName__search / __fetch / ...) —
  // see isWebSearchLike in toolRow.ts for the base-name matching.
  if (isWebSearchLike(tool) || tool === 'sys_info' || tool === 'read_file' || tool === 'list_files' || tool === 'search_files' || tool === 'glob_files' || tool === 'diff_files') return 'read';
  return 'other';
}

/** 设置页逐类「自动放行」开关的纯判定：只回答「设置是否放行」，不弹卡。
 *  同一口径喂给两处——NORMAL 的对话确认 handler，和 DONT_ASK（只读模式）
 *  的 autoJudge（2026-10-31 用户铁律：设置写了就要被遵守，只读模式下开关
 *  不再是死字段）。 */
function settingsAutoApproves(config: PureConfig, tool: string): boolean {
  const cat = toolCategory(tool);
  return cat === 'read' ? config.autoPermRead
    : cat === 'git' ? config.autoPermGit
    : cat === 'write' ? config.autoPermWrite
    : cat === 'cmd' ? config.autoPermCmd
    : false;
}

function createPermissionHandler(config: PureConfig, hostFor?: () => HTMLElement, scope = 'default'): PermissionRequestHandler {
  return async (info: PermissionRequestInfo): Promise<PermissionDecision> => {
    if (settingsAutoApproves(config, info.tool)) return { allowed: true, autoApproved: true };
    return requestPermission(info, { host: hostFor?.(), scope });
  };
}

// ── Adapter factory ──

/**
 * 思考档的形态判据（预判层退役 2026-11-06）：这一回合要不要为深度推理付
 * 首字代价。没有路由裁决了——寒暄形状（短输入、无代码块、无 URL、会话
 * 历史里没有工具活动）走轻档，其余一律主档：不确定就当复杂。判错方向是
 * 安全的：寒暄误判主档只慢一两秒，工作误判轻档被工具历史判据挡住
 * （历史里有 tool 消息=干过活的会话，永不轻档）。纯函数，行为在
 * chat.test.ts 钉住。
 */
export function isLightShapedTurn(
  shape: TurnShape,
  forcedMode: TaskMode | undefined,
  historyHadToolUse: boolean,
): boolean {
  if (forcedMode) return false;
  if (historyHadToolUse) return false;
  return shape.shortChat;
}

// Exported for the Settings evolution dashboard (13.3 part 3), which drafts a
// persona overlay and runs its A/B gate on the SAME provider/adapter pipeline.
export function createLLMAdapter(
  config: ReturnType<typeof loadConfig>,
  opts: { disableThinking?: boolean; reasoningEffort?: ReasoningEffortSetting; journalSessionId?: string; maxTokens?: number } = {},
): LLMAdapter {
  if (!config) {
    throw new Error('No configuration');
  }
  const customs = config.customProviders ?? [];
  const custom = customProviderFor(customs, config.provider);
  // Custom providers resolve their own base URL / default model; built-ins
  // fall back to the shared registry (a per-provider override, e.g. a proxy
  // or mirror set in Settings → LLM → 连接设置, wins over the registry). The
  // legacy global config.baseURL is deliberately NOT read here — a stale
  // value once hijacked every provider's endpoint.
  const baseURL = customBaseURL(customs, config.provider, config.providerOverrides);
  const model = config.model || customDefaultModel(customs, config.provider);
  // DeepSeek reasoning models spend reasoning_content tokens from the SAME
  // output budget as content — at the shared 8192 default, complex tasks (e.g.
  // generating a full HTML animation) exhaust the budget on thinking and the
  // visible answer comes back EMPTY → verify failure → retry loop. Give
  // DeepSeek a larger budget; Qwen/GLM/custom keep the shared default.
  const maxTokens = opts.maxTokens ?? resolvePromptBudget(
    promptBudgetForProvider(customs, config.provider, model, config.providerOverrides, config.capabilityProbes),
  ).outputReserveTokens;
  const builtinOverride = providerOverrideFor(config.providerOverrides, config.provider);
  const providerProtocol = providerDef(config.provider)?.protocol;
  // A CUSTOM provider stores its explicit wire-protocol choice on its own
  // entry (Settings → LLM), never in providerOverrides (which only holds
  // built-ins) — so pass it through as the user override, and treat the
  // custom baseURL as an overridden endpoint for URL-based detection.
  const protocol = resolveProviderProtocol(
    providerProtocol,
    baseURL,
    Boolean(custom?.baseURL) || Boolean(builtinOverride?.baseURL),
    custom?.protocol ?? builtinOverride?.protocol,
  );
  // Reasoning effort — a PER-MODEL setting on the model row (modelBudgets
  // entry, same slot as the token budgets; Settings → LLM → 供应商面板 → 模型库).
  // resolveReasoningEffort applies the row's 低/中/高/关闭 choice, falling back
  // to the 2026+ name pattern (extend that list in shared/providers.ts).
  // DeepSeekAnthropicAdapter (browser-dev anthropic branch below) has no
  // extraBody plumb and anthropic endpoints reject unknown top-level fields,
  // so this stays an OpenAI-protocol-only parameter for now.
  const reasoning = resolveReasoningEffort({ ...config, protocol }, opts.reasoningEffort);
  // Anthropic 扩展思考独立于 reasoning_effort：官方 Claude 3.7/4 系走原生
  // thinking 块，其他 anthropic 兼容端点不保证接受该字段（resolve 里按模型门控）。
  const thinkingBudget = resolveAnthropicThinkingBudget({ ...config, protocol }, opts.reasoningEffort);
  // 引擎按轮思考上限的「只降不升」基础档：区分用户显式关闭/低档、命中名单
  // 的自动档、以及未命中名单（基础 undefined，动态上限仍会尝试发
  // reasoning_effort，端点拒收由 paramRejectionHeal 撤参、引擎回落字符兜底）。
  const modelRowEffort = custom?.modelBudgets?.[model]?.reasoningEffort
    ?? builtinOverride?.modelBudgets?.[model]?.reasoningEffort;
  let reasoningBaseEffort: ReasoningEffortSetting | undefined;
  if (modelRowEffort === 'off') reasoningBaseEffort = 'off';
  else if (opts.reasoningEffort === 'off') reasoningBaseEffort = 'off';
  else if (protocol === 'anthropic') {
    reasoningBaseEffort = thinkingBudget !== undefined
      ? (opts.reasoningEffort ?? modelRowEffort ?? 'medium')
      : undefined;
  } else if (reasoning.supported) {
    reasoningBaseEffort = reasoning.effort;
  } else if (opts.reasoningEffort) {
    // 未命中名单但调用方显式点名档位（lightTurn 的 low、修复轮 high 等）。
    reasoningBaseEffort = opts.reasoningEffort;
  } else {
    reasoningBaseEffort = undefined;
  }
  // 规划思考调用（disableThinking）在支持的 provider 上显式关掉暗推理：
  // 可见叙述本身就是思考，暗推理只把第一个可见字推迟 90s+（见
  // planThinkingOffExtraBody 的实测注）。不支持的 provider 得 undefined，
  // 什么 extra 都不加。
  // 自定义供应商的静态 extraBody（如 Windows WorkBuddy 端点的
  // `enable_thinking: true`）先铺底，本回合按模型档位/轻调用算出的旋钮后覆盖；
  // 两处都空时保持 undefined，不给端点多塞空对象。
  const autoExtraBody = (opts.disableThinking ? planThinkingOffExtraBody(config.provider, baseURL, model) : undefined)
    ?? (reasoning.effort ? { reasoning_effort: reasoning.effort } : undefined);
  const mergedExtraBody = { ...custom?.extraBody, ...autoExtraBody };
  const extraBody = Object.keys(mergedExtraBody).length > 0 ? mergedExtraBody : undefined;
  const apiKey = custom?.apiKey ?? builtinOverride?.apiKey ?? config.apiKey;
  if (protocol === 'anthropic' && !isTauriRuntime()) {
    if (!apiKey && !isCustomKeyless(customs, config.provider)) throw new Error('No API key configured');
    return new DeepSeekAnthropicAdapter({ apiKey: apiKey ?? '', model, baseURL, maxTokens, thinkingBudget });
  }
  if (isTauriRuntime()) {
    // Desktop: the key lives in Rust secrets (~/.pure/secrets.json, 0600) and
    // is resolved inside `chat_stream` — it never passes through the WebView.
    // Custom providers resolve their own named secret ('llm.apiKey.<id>');
    // keyless ones resolve to nothing and Rust omits the Authorization header.
    const llmProxy = llmProxyPairFor(config, baseURL, config.provider);
    return new RustLLMAdapter({
      provider: config.provider,
      model,
      protocol,
      baseURL,
      // Every provider resolves its key from its OWN Rust secret slot
      // ('llm.apiKey.<id>'). The Rust backend only falls back to the legacy
      // shared 'llm.apiKey' slot when that per-provider slot is empty, so a
      // setup written before per-provider slots still works — see
      // providerSecretKeyFor.
      secretKey: providerSecretKeyFor(config.provider, customs),
      allowLegacyKeyFallback: !custom,
      proxyUrl: llmProxy.proxyUrl,
      fallbackProxyUrl: llmProxy.fallbackProxyUrl,
      // P1-c：回合文本增量的崩溃打捞 journal。缺省（如设置页 A/B 预览）
      // 不写 journal，避免把非会话请求混进某个会话目录。
      ...(opts.journalSessionId ? { journalSessionId: opts.journalSessionId } : {}),
      // 实测学习：这条路由真的通了（或真的失败）就按主机记住，下次直接走
      // 可行的路。没配代理时不学——所有轮次都是直连，记了只是噪声。
      // 传完整 baseURL 而不是 host：recordNetOutcome 内部自己归一化，
      // 两侧永远落在同一个 key 上（历史上这里传 host、工具侧传 URL，
      // 学习表写的是死条目）。
      onNetOutcome: (outcome) => {
        if (!effectiveProxyUrl(config.proxy)) return;
        recordNetOutcome(baseURL, outcome.route, outcome.ok, Date.now(), outcome.headersMs);
        // 代理路撞墙：及时重探代理健康行（节流内跳过），让所有 proxy-first
        // 主机共享一个结论，而不是每个主机各自撞墙学一遍。
        if (!outcome.ok && outcome.route === 'proxy') notifyProxyFailure();
      },
      // Rust 内部换路救场时请求最终成功，adapter 的 catch 路径永远不触发——
      // 「首选路失败」只能从 failover 状态事件落学习表。2026-10-29 判例：
      // 学习表永远空着，每个会话第一个请求都重新首选死掉的代理端口，文案
      // 反复闪「这条路不通」。deadUntil 信号从这里才能活起来。
      onPrimaryFailure: () => {
        if (!effectiveProxyUrl(config.proxy)) return;
        recordNetOutcome(baseURL, llmProxy.proxyUrl ? 'proxy' : 'direct', false, Date.now());
        if (llmProxy.proxyUrl) notifyProxyFailure();
      },
      proxyBypassProviders: config.proxy?.bypassProviders ?? [],
      extraBody,
      reasoningBaseEffort,
      maxTokens,
      thinkingBudget,
    });
  }
  if (!apiKey && !isCustomKeyless(customs, config.provider)) {
    throw new Error('No API key configured');
  }
  return new OpenAICompatibleAdapter({
    baseURL,
    apiKey: apiKey ?? '',
    model,
    extraBody,
    reasoningBaseEffort,
    maxTokens,
  });
}

// TauriToolAdapter passes the effective workspace through to the Rust backend
// for every call. When the user has not selected a workspace, send() supplies
// an application-owned temporary directory for this session; web tools remain
// filesystem-independent.

/**
 * App skills from ~/.pure/skills plus the workspace's .agents/skills (the
 * capability-gap protocol's install targets), injected into the system prompt
 * like Skill Hub skills. Desktop: read via the Rust list_app_skills command;
 * browser dev mode: none. Cached for 30s (keyed on the workspace) so a skill
 * installed mid-session loads without a restart while a per-turn invoke is
 * avoided.
 */
let appSkillsCache: { at: number; workspace: string; items: PromptSkill[] } | null = null;
async function loadAppSkills(workspace: string): Promise<PromptSkill[]> {
  const ws = workspace || '';
  if (appSkillsCache && Date.now() - appSkillsCache.at < 30_000 && appSkillsCache.workspace === ws) {
    return appSkillsCache.items;
  }
  let items: PromptSkill[] = [];
  if (isTauriRuntime()) {
    try {
      const core = await loadTauriCore();
      const entries = await core?.invoke<AppSkillEntry[]>('list_app_skills', { workspace: ws });
      items = (entries ?? []).map((entry) => ({
        name: entry.name,
        body: entry.body,
        description: entry.description,
        // path = SKILL.md 文件路径(list_app_skills 返回的是技能目录)。
        // 有它 PromptAssembler 才走索引行;无 workspace 回合由调用方剥掉。
        path: entry.path ? `${entry.path}/SKILL.md` : undefined,
        enabled: true,
      }));
    } catch (err) {
      console.warn('[pure] failed to load app skills:', err);
    }
  }
  appSkillsCache = { at: Date.now(), workspace: ws, items };
  return items;
}
// The first MCP handshake: a configured-but-slow stdio server
// must not hold the first token hostage. The connection keeps running in the
// background and registers its tools as soon as it answers (next turn).
const MCP_FIRST_TURN_BUDGET_MS = 600;
// MCP resource bodies are optional context that joins the prompt as a
// lower-priority tier. Waiting the full 3s prefetch window on the FIRST turn
// (when the prefetch has just started, so it is always in flight) put that
// wait in front of the first token; the prefetch keeps running in the
// background and the resources land from the next turn onward.
const MCP_RESOURCE_FIRST_TURN_BUDGET_MS = 800;

const MAX_MESSAGE_HISTORY = MAX_PERSISTED_MESSAGES;

function limitMessageHistory(messages: Message[], max = MAX_MESSAGE_HISTORY): Message[] {
  return limitConversationMessages(messages, max);
}

// 预检不再有固定的“开工前确认几个问题”卡片，也不再做 LLM 实时预分析（该环节
// 从未稳定成功过：超时/空输出只会拖慢启动并留下失败提示与通用步骤兜底的噪音）。
// 计划直接来自本地规则分析（Planner.analyzeTask），关键细节由模型在执行语境中
// 自然提问解决——问题由执行过程驱动，而不是在思考前弹一张预制的卡片。

// Short display label for the auto-selected task mode (used in status bubbles
// and the plan-card chip).
// Short display label for the auto-selected task mode (used in status bubbles
// and the plan-card chip).
function modeLabel(mode: TaskMode): string {
  switch (mode) {
    case 'build': return t('plan.mode.build');
    case 'plan': return t('plan.mode.plan');
    default: return t('plan.mode.yolo');
  }
}

/** Short user-facing risk label used by the assessment card / status bubbles. */
function riskLabelOf(risk: IntentAssessment['riskLevel']): string {
  switch (risk) {
    case 'high': return '高风险';
    case 'medium': return '中风险';
    default: return '低风险';
  }
}

/**
 * Resolve the text-to-image context for the connected provider: undefined when
 * the provider/model has no image-generation support (SVG stays the fallback),
 * otherwise the image model id + endpoint + secrets key the generate_image
 * tool needs. Mirrors createLLMAdapter's resolution (same base URL / key).
 */
function imageGenContextFor(config: PureConfig): ImageGenContext | undefined {
  const customs = config.customProviders ?? [];
  if (!imageGenEnabled(customs, config.provider, config.model)) return undefined;
  const custom = customProviderFor(customs, config.provider);
  return {
    provider: config.provider,
    model: imageGenModelFor(customs, config.provider, config.model),
    baseURL: customBaseURL(customs, config.provider, config.providerOverrides),
    secretKey: providerSecretKeyFor(config.provider, customs),
    // Image generation hits the provider's LLM-family API — same decision point
    // as chat traffic, so a direct-first host also gets the proxy fallback.
    proxyUrl: llmProxyPairFor(config, customBaseURL(customs, config.provider, config.providerOverrides), config.provider).proxyUrl,
    proxyBypassProviders: config.proxy?.bypassProviders ?? [],
  };
}

/**
 * 期4 抓取后提炼层的宿主回调:超长网页正文用当前配置的模型压成要点(一次
 * 非流式 complete,暗思考关——提炼是机械活,不值得付深度推理的首字代价)。
 * 构造失败(无 key/无配置)返回 undefined,
 * adapter 侧抓取行为与旧版完全一致。
 */
export function extractSummarizerFor(config: PureConfig): SummarizeForExtract | undefined {
  let adapter: import('../shared/types').LLMAdapter;
  try {
    adapter = createLLMAdapter(config, { disableThinking: true });
  } catch {
    return undefined;
  }
  return (url, text, signal) =>
    adapter.complete([{ role: 'user', content: buildExtractPrompt(url, text) }], [], signal)
      .then((res) => res.content);
}

/** `sandboxCommands` 只在 macOS 且 sandbox-exec 还在时才真包命令（Windows/Linux
 *  上恒退化）。退化时命令照常跑，但从界面上看不出没上沙箱——这里每进程提示
 *  一次，别让用户以为已经拿到内核级约束。旧壳没有这个端口时静默。 */
let sandboxNoticeShown = false;
function warnIfSandboxUnavailable(enabled: boolean): void {
  if (!enabled || sandboxNoticeShown) return;
  sandboxNoticeShown = true;
  void tauriInvoke<boolean>('sandbox_available')
    .then((available) => {
      if (!available) showToast(t('settings.sandboxUnavailable'), 8000);
    })
    .catch(() => { /* 旧版本壳无 sandbox_available：维持原有静默行为 */ });
}

// 返回类型带上两个支级端口：包装层必须逐个透传，否则 CodingAgent 在
// getDelegate() 上探测不到它们（桌面端 overlay/合并会静默失效）。
function createToolAdapter(workspace: string, config: PureConfig, sessionId = '', capabilityHooks?: DynamicCapabilityHooks): ToolAdapter & BranchRawFilePort & BranchMergeCommitPort {
  warnIfSandboxUnavailable(config.sandboxCommands === true);
  const inner = new TauriToolAdapter(workspace, config.tavilyApiKey, config.serperApiKey, config.city, undefined, sessionId, effectiveProxyUrl(config.proxy), imageGenContextFor(config), config.searxngUrl, capabilityHooks, config.sandboxCommands === true, config.githubMirror, config.customGithubMirror ?? '', extractSummarizerFor(config));
  // A tool is available only when the settings toggle allows it. The caller
  // supplies either the selected user workspace or the session's application
  // temporary workspace, so filesystem tools have a valid root in both modes.
  // generate_image is workspace-independent (it calls the provider's image
  // API), so it stays available in plain-chat mode like the web tools.
  const enabled = (name: string): boolean => isToolEnabled(name, config);
  const hasRoot = (name: string): boolean =>
    !!workspace || isWebSearchLike(name) || name === 'sys_info' || name === 'generate_image' || DYNAMIC_CAPABILITY_TOOL_DEFS.some((tool) => tool.name === name);
  const available = (name: string): boolean => enabled(name) && hasRoot(name);
  return {
    getTools: () => inner.getTools().filter((t) => available(t.name)),
    getMetadata: (name) => (available(name) ? inner.getMetadata(name) : undefined),
    getSnapshotPort: () => inner.getSnapshotPort(),
    // 支级 overlay 的两个端口必须透传：CodingAgent 从 getDelegate() 上探测
    // 它们（账本基线读取、合并原子写），这层包装漏一个，桌面端开 overlay
    // 就会在第一次读/第一次合并时炸。
    readBranchFile: (pathArg, maxBytes) => inner.readBranchFile(pathArg, maxBytes),
    readCurrent: (pathArg) => inner.readCurrent(pathArg),
    atomicWrite: (pathArg, content) => inner.atomicWrite(pathArg, content),
    atomicRemove: (pathArg) => inner.atomicRemove(pathArg),
    execute: async (toolCall: ToolCall, signal?: AbortSignal): Promise<ToolResult> => {
      const name = toolCall.function.name;
      // 禁用原因分流，错误文案必须说真话（2026-10-31 用户铁律：设置放行了
      // 却报「Settings 已停用」= 文案撒谎）。没有工作区根的是「纯对话轮」
      // （寒暄路由不建临时工作区）——与设置开关无关，指引模型走对的路。
      if (!enabled(name)) {
        return { id: toolCall.id, toolName: name, error: `'${name}' is disabled by its Settings → Tools toggle.`, success: false, duration: 0 };
      }
      if (!hasRoot(name)) {
        return {
          id: toolCall.id,
          toolName: name,
          error: `This is a plain conversational turn: no workspace root, so '${name}' has nowhere to run. Web search, sys_info and image generation still work. If the user's request actually needs to run a command or touch files, tell the user to pick a workspace (Settings → Tools) or restate the task.`,
          success: false,
          duration: 0,
        };
      }
      return inner.execute(toolCall, signal);
    },
  };
}

// ── 规划证据采集（2026-11-17 规划落地刀）──────────────────────────────
// 规划提示词以前只拿到用户原话，计划里的路径与命令全靠联想。这里在出卡前
// 机械读一遍工作区（目录快照 + 请求点名文件的真实头部 + 清单里的命令），
// 把读数拼进规划请求；同一份快照同时充当解析阶段的路径存在性依据。
// 采集失败（无工作区 / fs 工具关闭 / 读取报错）返回 undefined——规划退回
// 「没有证据」的诚实措辞，绝不拿空快照冒充「这些路径不存在」。
const PLAN_EVIDENCE_MAX_ENTRIES_PER_DIR = 2000;
const PLAN_EVIDENCE_MAX_ROOT_ENTRIES = 500;
const PLAN_EVIDENCE_MAX_NAMED_FILES = 3;
const PLAN_EVIDENCE_MAX_LINES_PER_FILE = 200;
const PLAN_EVIDENCE_MAX_CHARS_PER_FILE = 3500;
const PLAN_EVIDENCE_MAX_GROUPS = 14;
const PLAN_EVIDENCE_MAX_SAMPLES = 3;
const PLAN_EVIDENCE_MAX_DIR_SAMPLES = 12;
const PLAN_EVIDENCE_MAX_COMMANDS = 10;
const PLAN_EVIDENCE_MAX_EXCERPT = 120;
const PLAN_EVIDENCE_DEPENDENCY_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'target', 'vendor', 'venv', '.venv',
  '__pycache__', '.next', '.nuxt', '.cache', 'coverage', 'out', '.idea', '.vscode',
]);
const PLAN_EVIDENCE_MANIFESTS = new Set([
  'package.json', 'tsconfig.json', 'pyproject.toml', 'requirements.txt', 'Cargo.toml',
  'go.mod', 'pom.xml', 'build.gradle', 'Makefile', 'pnpm-lock.yaml', 'package-lock.json',
  'yarn.lock', 'bun.lock', 'bun.lockb',
]);

function runEvidenceTool(
  adapter: ToolAdapter,
  name: string,
  args: Record<string, unknown>,
): Promise<string | undefined> {
  const call: ToolCall = { id: `plan_evidence_${name}`, index: 0, function: { name, arguments: JSON.stringify(args) } };
  return adapter.execute(call).then(
    (result) => (result.success && typeof result.result === 'string' ? result.result : undefined),
    () => undefined,
  );
}

/** 把 list_files 的相对路径清单按「前两段目录」分组：规划最需要的粒度就是这个
 *  （src/engine、packages/web），再深就是噪声、再浅就只有 src。 */
function planEvidenceGroups(paths: string[]): Array<{ dir: string; count: number; samples: string[] }> {
  const groups = new Map<string, { count: number; samples: string[] }>();
  for (const path of paths) {
    const parts = path.split('/');
    if (parts.length < 2) continue;
    const key = parts.length === 2 ? parts[0] : `${parts[0]}/${parts[1]}`;
    const entry = groups.get(key) ?? { count: 0, samples: [] };
    entry.count += 1;
    if (entry.samples.length < PLAN_EVIDENCE_MAX_SAMPLES) entry.samples.push(path);
    groups.set(key, entry);
  }
  return [...groups.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, PLAN_EVIDENCE_MAX_GROUPS)
    .map(([dir, entry]) => ({ dir, count: entry.count, samples: entry.samples }));
}

function evidenceListingLines(listing: string): string[] {
  return listing
    .split('\n')
    .map((line) => line.trim())
    // 截断提示与 glob 的「无匹配」句子不是文件；留着它们会把假路径写进快照。
    .filter((line) => line && !line.startsWith('[') && line !== '(empty directory)' && !line.startsWith('No files matching'))
    .map((line) => normalizePlanPath(line))
    .filter(Boolean);
}

/** 递归 list_files 会把 node_modules 全走一遍——它不剪依赖目录，4000 条配额
 *  在小仓库里够用、在有依赖目录的仓库里会被整个吃掉（排序发生在采集之后）。
 *  所以先列根目录、用 glob 区分文件/目录，再逐个子目录递归：依赖目录从根上
 *  就进不了快照，截断只可能发生在真实源码内部（此时标记 truncated，不拿它
 *  做存在性核对）。 */
async function readProjectPaths(
  adapter: ToolAdapter,
): Promise<{ paths: string[]; truncated: boolean } | undefined> {
  const rootListing = await runEvidenceTool(adapter, 'list_files', { path: '.', maxResults: PLAN_EVIDENCE_MAX_ROOT_ENTRIES });
  if (!rootListing) return undefined;
  const rootNames = evidenceListingLines(rootListing);
  if (rootNames.length === 0) return undefined;
  // pattern 只回文件，不回目录：与根目录名单的差集就是子目录。
  const rootFilesListing = await runEvidenceTool(adapter, 'list_files', { pattern: '*', path: '.', maxResults: PLAN_EVIDENCE_MAX_ROOT_ENTRIES });
  const rootFiles = new Set(rootFilesListing ? evidenceListingLines(rootFilesListing) : []);
  // 截断文案是中文的（"[截断] 仅显示前 N 项"），不能只认英文。
  let truncated = /\[截断\]|truncated/i.test(rootListing);

  const paths: string[] = [];
  for (const name of rootNames) {
    if (rootFiles.has(name)) {
      paths.push(name);
      continue;
    }
    if (PLAN_EVIDENCE_DEPENDENCY_DIRS.has(name)) continue;
    const listing = await runEvidenceTool(adapter, 'list_files', {
      path: name,
      recursive: true,
      maxResults: PLAN_EVIDENCE_MAX_ENTRIES_PER_DIR,
    });
    if (!listing) {
      // 不是目录（或读不了）：名单里保留它自己，当作一个条目。
      paths.push(name);
      continue;
    }
    if (/\[截断\]|truncated/i.test(listing)) truncated = true;
    const children = evidenceListingLines(listing).map((child) => `${name}/${child}`);
    paths.push(...(children.length > 0 ? children : [name]));
  }
  return { paths, truncated };
}

/** 规划证据包：`pathExists` 缺席表示快照不可信（被截断）——此时不核路径。 */
export interface PlanEvidenceBundle {
  text: string;
  pathExists?: (path: string) => boolean;
}

export async function gatherPlanEvidence(
  adapter: ToolAdapter | undefined,
  workspace: string,
  userText: string,
): Promise<PlanEvidenceBundle | undefined> {
  if (!adapter || !workspace) return undefined;
  const snapshot = await readProjectPaths(adapter);
  if (!snapshot) return undefined;
  const { truncated } = snapshot;
  // 归一化后统一过滤依赖目录：子目录内部的 node_modules 更不能进快照。
  const paths = snapshot.paths.filter(
    (path) => path && !path.split('/').some((segment) => PLAN_EVIDENCE_DEPENDENCY_DIRS.has(segment)),
  );
  if (paths.length === 0) return undefined;
  const known = new Set(paths);

  // 请求点名的路径：能读到的文件带真实头部；指向目录的给目录清单。
  const named: PlanEvidenceSnapshot['named'] = [];
  const extraGroups: Array<{ dir: string; count: number; samples: string[] }> = [];
  for (const candidate of extractPathTokens(userText)) {
    if (named.length >= PLAN_EVIDENCE_MAX_NAMED_FILES) break;
    if (known.has(candidate)) {
      const excerpt = await runEvidenceTool(adapter, 'read_file', {
        path: candidate,
        startLine: 1,
        endLine: PLAN_EVIDENCE_MAX_LINES_PER_FILE,
      });
      if (!excerpt) continue;
      named.push({
        path: candidate,
        lines: `1-${PLAN_EVIDENCE_MAX_LINES_PER_FILE}`,
        excerpt: excerpt.slice(0, PLAN_EVIDENCE_MAX_CHARS_PER_FILE),
      });
      continue;
    }
    const under = paths.filter((path) => path.startsWith(`${candidate}/`));
    if (under.length > 0) {
      extraGroups.push({
        dir: candidate,
        count: under.length,
        samples: under.slice(0, PLAN_EVIDENCE_MAX_DIR_SAMPLES),
      });
    }
  }

  // 项目命令只从 manifest 里抄，不猜：模型最能落地的验证步骤就在这里。
  const commands: PlanEvidenceSnapshot['commands'] = [];
  if (known.has('package.json')) {
    const raw = await runEvidenceTool(adapter, 'read_file', { path: 'package.json' });
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { scripts?: Record<string, unknown> };
        for (const [name, value] of Object.entries(parsed.scripts ?? {})) {
          if (commands.length >= PLAN_EVIDENCE_MAX_COMMANDS) break;
          if (typeof value === 'string' && value.trim()) {
            commands.push({ name, command: value.trim().slice(0, PLAN_EVIDENCE_MAX_EXCERPT) });
          }
        }
      } catch {
        /* manifest 读不成 JSON 就不给命令——比给错命令好 */
      }
    }
  }

  // 清单只看工作区根目录：子目录里的 package.json 是 workspace 成员，不是这次
  // 改动的项目根，列出来只会让验证命令看起来有多个答案。
  const manifests = paths
    .filter((path) => !path.includes('/') && PLAN_EVIDENCE_MANIFESTS.has(path))
    .slice(0, 10);
  const groups = [...extraGroups, ...planEvidenceGroups(paths)]
    .filter((group, index, all) => all.findIndex((item) => item.dir === group.dir) === index)
    .slice(0, PLAN_EVIDENCE_MAX_GROUPS);

  const text = formatPlanEvidence({
    workspace,
    scannedFiles: paths.length,
    truncated,
    groups,
    named,
    commands,
    manifests,
  });

  // 快照被截断时不做存在性判定：少扫到 ≠ 不存在。核对只交事实，不下结论。
  const pathExists = truncated
    ? undefined
    : (raw: string): boolean => {
      const path = normalizePlanPath(raw);
      if (!path || path === '.') return true;
      if (known.has(path)) return true;
      if (!path.includes('/') && paths.some((candidate) => candidate.endsWith(`/${path}`))) return true;
      return paths.some((candidate) => candidate.startsWith(`${path}/`));
    };

  return { text, pathExists };
}

/** Let the browser complete one paint after newly appended transcript
 * content before continuing with send-time setup or other expensive work. A
 * single rAF callback runs before its frame paints; the second callback proves
 * that at least the intervening frame was presented. */
function yieldToNextPaint(signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    timer = setTimeout(finish, 250);
    if (signal?.aborted) {
      finish();
      return;
    }
    signal?.addEventListener('abort', finish, { once: true });
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => requestAnimationFrame(finish));
    } else {
      finish();
    }
  });
}

// ── Multi-agent activity visualization ──
// Agent activity is task-scoped and stays in the transcript. The panel is
// updated from the orchestrator callbacks and restored from SessionUiState so
// a long-running multi-step task has one continuous visual status surface.

/**
 * 规则分析没能给出具体计划时的起步步骤兜底。关键：按用户真实诉求生成，而不是
 * 套用与上下文无关的“探明工作区现状，完成第一处真实改动”这类固定话术——一个
 * “项目做完了运行不起来，你给看看”的排查请求，不该被当成从零构建来对待。
 */
// 规划思考的超时上限：流式让用户全程看得见思考在长，宽裕收尾即可；
// 到点手里有什么算什么（有叙述走叙述指引，全无则安静落回兜底）。
const PLAN_THINKING_TIMEOUT_MS = 180_000;

// 静看门狗的「流活动保鲜」窗：引擎/规划流的事件间隔低于它时 UI 已 visibly
// 活着（气泡在长、卡在流），看门狗绝不开口。突发式生成在 burst 之间停
// 3-4 秒是常态，阈值必须盖过典型停顿——否则空档卡在活跃流式里反复弹了收、
// 收了弹（2026-09-27 用户报「欲言又止，闪动一下又没了，连续几次」）。
const GAP_STREAM_QUIET_MS = 4_000;

function deriveFallbackPlan(prompt: string): Plan {
  // 兜底计划：只引用用户这次请求的真实文本，按“先理解、再小步验证”的通用方式推进，
  // 绝不根据关键词把请求归类为“提问 / 创建 / 其他”之类的固定类型再去套模板。
  const summary = prompt.replace(/\s+/g, ' ').trim();
  const display = summary.length > 64 ? `${summary.slice(0, 64)}…` : summary;
  return {
    steps: [{
      id: '1',
      action: `先看清这次请求真正想要的结果：${display || '你的请求'}`,
      description: '结合对话上下文理解目标、约束与已知条件，再决定怎么动手；不要套用任何固定模板。',
      expectedOutcome: '目标与边界清楚后再开始。',
      todosRequired: false,
    }],
    reasoning: '没有可用的计划分析时，先按这次请求的真实语义理解目标，而不是把请求归类为某种固定任务类型。',
  };
}

// ── ChatController ──

interface DownloadCardState {
  card: HTMLElement;
  name: HTMLElement;
  sub: HTMLElement;
  actions: HTMLElement;
  pauseBtn: HTMLButtonElement;
  progress: HTMLElement;
  fill: HTMLElement;
  lastDownloaded: number;
  lastTs: number;
}

/** Pause/cancel a running download. On the Tauri build this kills the native
 * command (SIGKILL); the partial file is kept so a resume re-run continues. On
 * the Node build it pauses the in-process controller. */
function pauseDownload(toolCallId: string): void {
  try {
    downloadHub.pause(toolCallId);
  } catch {
    /* node build only */
  }
  cancelDownload(toolCallId).catch(() => {});
}

/** 下载卡只有一张：进度条、暂停按钮和完成后的文件信息共用同一张卡面。
 * 以前下载中是行内进度条、完成后又在下面挂一张文件卡，两片不同宽度和底色
 * 的块上下拼接，看着像两个组件没对齐。现在从「准备下载」到「打开所在文件夹」
 * 都是这张卡，进度行在完成时收起，头部直接变成文件名/大小和操作按钮。 */
function createDownloadCardEl(toolCallId: string | null): DownloadCardState {
  const card = document.createElement('div');
  card.className = 'download-card is-downloading';

  const head = document.createElement('div');
  head.className = 'download-card-head';
  const icon = document.createElement('span');
  icon.className = 'download-card-icon';
  icon.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#icon-download"/></svg>';
  const meta = document.createElement('div');
  meta.className = 'download-card-meta';
  const name = document.createElement('div');
  name.className = 'download-card-name';
  name.textContent = '准备下载…';
  const sub = document.createElement('div');
  sub.className = 'download-card-sub';
  meta.append(name, sub);

  const actions = document.createElement('div');
  actions.className = 'download-card-actions';
  const pauseBtn = document.createElement('button');
  pauseBtn.type = 'button';
  pauseBtn.className = 'download-card-btn download-pause-btn';
  pauseBtn.textContent = '停止';
  if (toolCallId) {
    pauseBtn.addEventListener('click', () => {
      pauseDownload(toolCallId);
      pauseBtn.textContent = '已停止';
      pauseBtn.disabled = true;
    });
  } else {
    // 静态完成卡（无活动下载可停）不占位。
    pauseBtn.hidden = true;
  }
  actions.append(pauseBtn);

  const progress = document.createElement('div');
  progress.className = 'download-card-progress';
  const track = document.createElement('div');
  track.className = 'download-track';
  const fill = document.createElement('div');
  fill.className = 'download-fill';
  track.appendChild(fill);
  progress.appendChild(track);

  head.append(icon, meta, actions);
  card.append(head, progress);
  return { card, name, sub, actions, pauseBtn, progress, fill, lastDownloaded: 0, lastTs: 0 };
}

/** 完成态：同一张卡换成文件信息 + 「打开所在文件夹」。可重复调用（进度侧
 * 通道的 done 和 ToolResult 都会走到这里），所以每次都重建动作区，保证按钮
 * 绑定的是最终路径。 */
function completeDownloadCard(state: DownloadCardState, path: string, size: number, via?: string): void {
  state.card.classList.remove('is-downloading');
  state.card.classList.add('is-done');
  state.progress.remove();
  state.name.textContent = path.split(/[\\/]/).pop() || path;
  state.sub.textContent = `${formatBytes(size)}${via ? ` · 通过 ${via}` : ''}`;
  state.actions.replaceChildren();
  const openFolder = document.createElement('button');
  openFolder.type = 'button';
  openFolder.className = 'download-card-btn download-open-btn';
  openFolder.textContent = '打开所在文件夹';
  // 整个文件路径交给 Rust reveal_path：文件存在 → Finder 定位选中；路径
  // 过期（文件被移走/目录被清）→ 上溯最近存在的祖先目录。不再在 TS 里字符串
  // 剥名猜目录——猜错一次用户就站在一个没有文件的文件夹里。
  openFolder.addEventListener('click', () => revealPath(path));
  state.actions.append(openFolder);
}

/** Completion card for a finished download: the one action that matters is
 * revealing the file's folder (opening the file itself lives in the folder). */
function createDownloadCard(path: string, size: number, via?: string): HTMLElement {
  const state = createDownloadCardEl(null);
  completeDownloadCard(state, path, size, via);
  return state.card;
}

export interface ChatControllerOptions {
  /** Session-owned transcript column (multi-session mode). When omitted the
   * controller renders into the shared #chat element (single-session mode). */
  host?: HTMLElement | null;
  /** False while this session is hidden behind another active conversation. A
   * hidden session keeps running — only its shared shell surfaces (activity
   * rail, plan narration) are unmounted until the session becomes visible again. */
  viewActive?: boolean;
  /** 窗口级模型覆盖的读取口（SessionChatManager 注入 getter，2026-11-06 多窗
   *  口各自选模型）：send 链的 adapter 构建 / model_identity / 预算全部以覆
   *  盖值优先，config.json 仍是全局默认（新窗口初值）。getter 形状让覆盖变
   *  更对已活 controller 立即可见，不必逐个通知。null = 未覆盖，回退全局。
   *  首发定型（2026-11-06 复验三）：getter 为 null 时本会话钉进 manager 会话
   *  表——全局是共享值，被别的窗口写盘就串，定型后本会话不再跟全局走。 */
  readWindowModelOverride?: () => { provider: string; model: string } | null;
  /** 首发定型写入口（manager 注入，幂等：表里已有条目则不写）。 */
  pinSessionModel?: (provider: string, model: string) => void;
  /** 会话内模型恢复入口（manager 注入）：把指定 provider/model 写回本会话覆盖表，
   *  并通知宿主刷新选择器/侧栏（2026-12-24 审计 backlog：切换披露的「恢复」按钮）。 */
  applySessionModel?: (provider: string, model: string) => void;
}

// ── Agent activity host layout ──
// The host is a full-height absolute overlay on #view-container's right edge
// (see #agent-activity-host in styles.css). Its bottom must stop ABOVE the
// composer, never over it (2026-09-23 user report: completed agent cards piled
// up on top of the input box). The composer's height is dynamic (multiline
// input, attachment previews), so no fixed CSS offset can be right; instead a
// ResizeObserver on #input-bar keeps the host's --agent-host-bottom custom
// property equal to the composer height plus a small gap.
let agentActivityHostLayoutInstalled = false;
function installAgentActivityHostLayout(): void {
  if (agentActivityHostLayoutInstalled) return;
  const host = document.getElementById('agent-activity-host');
  const inputBar = document.getElementById('input-bar');
  if (!host || !inputBar) return;
  agentActivityHostLayoutInstalled = true;
  let lastBottom = -1;
  const sync = (): void => {
    const h = inputBar.offsetHeight;
    const next = h > 0 ? h + 12 : 0;
    if (next === lastBottom) return;
    lastBottom = next;
    host.style.setProperty('--agent-host-bottom', `${next}px`);
  };
  // 拖动窗口时 resize 事件按帧连发，offsetHeight 读一次就是一次强制布局。
  // 合帧到一帧一次，并且值没变就不写自定义属性（2026-11-20 窗口卡顿 P0）。
  let layoutFrame = 0;
  const scheduleLayout = (): void => {
    if (layoutFrame) return;
    if (typeof requestAnimationFrame !== 'function') {
      applyAgentRailSpaceGate();
      sync();
      return;
    }
    layoutFrame = requestAnimationFrame(() => {
      layoutFrame = 0;
      // 拖窗口时输入栏高度不会变，这一拍的 offsetHeight 只会白做一次全布局；
      // 停手补一次即可（与流式渲染闸同一套全局事实）。
      if (isWindowResizing()) {
        onWindowResizeSettledOnce(() => { sync(); applyAgentRailSpaceGate(); });
        return;
      }
      // 先读后写：sync() 的 offsetHeight 若排在空间门的 class 写入之后，
      // 会在同一帧里强制一次全布局（拖动窗口时六条回调叠加的那份额外成本）。
      // 空间门（工作台设计 §2）跟布局同一拍；context-panel 展开态仍由
      // main.ts 的 setContextPanelCollapsed 同步调 applyAgentRailSpaceGate。
      sync();
      applyAgentRailSpaceGate();
    });
  };
  if (typeof ResizeObserver === 'function') new ResizeObserver(scheduleLayout).observe(inputBar);
  window.addEventListener('resize', scheduleLayout);
  sync();
  applyAgentRailSpaceGate();
}

/** 空间门判定+落点：一次 innerWidth 读取 + 一次谓词判定。gate-hidden 与
 *  hidden attr 分属两口——hidden 归「本会话无活动/挂载权」管（mount/
 *  hideAgentActivitySurface），gate class 归「空间不够」管；互不覆盖，
 *  两个开关都放行 rail 才可见。只藏不卸：隐藏期间数据照常进账。 */
export function applyAgentRailSpaceGate(): void {
  const host = document.getElementById('agent-activity-host');
  if (!host) return;
  const contextPanel = document.getElementById('context-panel');
  const contextExpanded = !!contextPanel && !contextPanel.classList.contains('collapsed');
  host.classList.toggle('gate-hidden', agentRailSpaceGateHit(window.innerWidth, contextExpanded));
}

/**
 * 这次工具调用真正写盘/改了哪个路径（期 2·结构账的产出证据）。
 * 只认写类工具的真实参数：失败调用、读类工具、非写工具都返回 undefined——
 * 「产出」是发生过的事，不是工具名暗示的事。
 */
export function writtenArtifactPath(toolName: string, args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined;
  if (toolName === 'write_file' || toolName === 'edit_file' || toolName === 'create_document') {
    return typeof args.path === 'string' && args.path.trim() ? args.path : undefined;
  }
  if (toolName === 'replace_files' && Array.isArray(args.files)) {
    return args.files.filter((f): f is string => typeof f === 'string' && f.trim() > '').join(', ') || undefined;
  }
  return undefined;
}

/** 插话呈现的引用匣（呈现层契约 2026-10-28）：ack 不再是状态行，createAck
 *  返回这个匣。echo=用户原话回显气泡（旁答气泡锚定用）；receiptBubble=
 *  收执气泡占位（编排器 clarify 路径先 settle 后回显时，占位落在末尾，
 *  回显落笔时插队到它前面，保证「用户的话在前、宿主的话在后」）。 */
type InterjectEchoRef = {
  echo: HTMLElement | null;
  receiptBubble: HTMLElement | null;
};

export class ChatController {
  private streaming = false;
  private abortController: AbortController | null = null;
  /** 1c 升级硬停：当本回合的 abortController 已经以 pause reason 中止后，
   * 再叫停走这条第二通道——立即掐掉宽限内的在飞工具（主信号二次 abort 是
   * no-op，升级必须走独立通道）。随回合创建、随释放置空。 */
  private hardStopController: AbortController | null = null;
  /** 阶段 12: the 「继续」 affordance appended under a paused turn. One at a
   * time; dismissed by any new send (a send IS the resume) or by clicking. */
  private pausedResumeBar: HTMLElement | null = null;
  private onStreamingChange?: (streaming: boolean) => void;
  /** 11.2 — set by the shell via onRestoreDraft (see that method). */
  private restoreDraftHandler?: (text: string) => void;
  private workspace: string = '';
  private effectiveWorkspace: string = '';
  private sessionId: string = '';
  /** 会话级「已进转录」的约定源：跨轮不重复注入同一份规则。新会话 = 新历史，必须重置。 */
  private conventionsDelivered = new Set<string>();
  /** 小窗口诚实提示（2026-12-10）：每会话只出一条，避免每回合重复念。 */
  private smallWindowNoticeShown = false;

  /** 从历史消息重建「已进转录」约定源：会话恢复/切换后若只清空集合而历史里已有
   *  <project_conventions> 注入，后续同目录读文件会再次注入同一份规则（长会话恢复去重漏口）。
   *  以转录为真相源回灌，保证跨恢复不重复注入。 */
  private rebuildConventionsDeliveredFromMessages(messages: Message[]): void {
    this.conventionsDelivered = new Set<string>();
    for (const m of messages) {
      if (m.role !== 'user' || !m.internal || typeof m.content !== 'string') continue;
      const match = m.content.match(/<project_conventions\s+source="([^"]+)">/);
      if (match?.[1]) this.conventionsDelivered.add(match[1]);
    }
  }
  /** Session-owned transcript column; null in single-session mode. */
  private readonly transcriptHost: HTMLElement | null;
  /** Whether this session is currently the visible conversation. */
  private viewActive: boolean;
  /** 窗口级模型覆盖读取口（manager 注入）：null = 未覆盖，回退全局 config。 */
  private readonly readWindowModelOverride: () => { provider: string; model: string } | null;
  private readonly pinSessionModel: (provider: string, model: string) => void;
  private readonly applySessionModel?: (provider: string, model: string) => void;
  private messages: Message[] = [];
  private hasHistory = false;
  // Cross-turn complex-task workflow state. The plan and cursor survive the
  // end of send() so the next user message continues the same Todo instead of
  // reopening the planning preflight.
  private activeComplexPlan: Plan | null = null;
  // 刀 6 分量判读：活跃计划的分量档位。判定发生在计划诞生的那个回合（宿主从
  // 用户措辞判出），「继续」回合不从继续提示词重判（"继续"没有分量信号，重判
  // 会把草稿任务顶回正式档）——与 activePlanProjectBuild 的 gate 同款纪律。
  private activePlanRegister: WorkOrderRegister = 'production';
  private activePlanNumber = 1;
  private activeTodoNumber = 1;
  private activePlanStarted = false;
  // Persistable snapshot of the in-chat plan card for the CURRENT turn, so a
  // session restore can rebuild the card in place with its progress. Reset at
  // the top of every send() and set whenever a plan card is shown or its
  // cursor advances; a completed plan keeps its final snapshot for that turn's
  // persist even though activeComplexPlan is cleared on completion.
  private activePlanCardSnapshot: PlanCardSnapshot | null = null;
  private activePlanProgress: PlanProgressModel | null = null;
  // Live handle of the plan card currently in the transcript. A continuation
  // turn rebinds THIS card to a fresh progress model (updatePlanCard) instead
  // of appending a duplicate card per round.
  private activePlanCardHandle: PlanCardHandle | null = null;
  /** 期 2·结构账：当前计划的剧本（只追加信号，状态现算）。没有计划卡时为 null。 */
  private activeTaskScript: TaskScript | null = null;
  private activeTaskScriptPersistence?: SessionTaskScriptPersistence;
  private activePlanProgressUnsubscribe?: () => void;
  private activePlanProgressPersistence?: SessionPlanProgressPersistence;
  /** Whether the active plan was approved as a project build — carried across
   * continuation turns so the delivery gate follows the plan, not the prompt. */
  private activePlanProjectBuild = false;
  /** 本轮该停在哪等一句确认（模型判的高风险请求）。置位后本轮不再自动开工，
   *  而是把计划与评估卡留在屏幕上、以「等你回复」的形态收尾；下一轮入口清零。 */
  private pendingHighRiskConfirmation = false;
  /** 上一轮是不是停在了「执行前等确认」。让下一轮的回复能被读成批准（一句
   *  「可以 / 行 / ok」）——而平时对话里的一句「好的」绝不会被当成开工指令。 */
  private confirmationAwaitingReply = false;
  /** 会话级交付证据：构建计划曾在某一回合真实通过机械验证（typecheck/测试/构建）。
   * 后续纯总结轮没有工具调用、不会重跑验证，收尾时仍可据此把计划置为完成，
   * 避免计划卡在项目交付后仍停在「执行中」。新对话/会话切换清零。 */
  private deliveryGatePassed = false;
  /** 本会话内已生成的第几个独立规划（1、2、…）。同一规划的细化/续跑不递增，
   * 只有新请求在对话里再开一份计划才 +1；会话切换/新对话清零。 */
  private planSeqCounter = 0;
  /** 期 4·会话账本（不重复问、不重复做、不重复规划）：asked/done/plans 三本
   * 账跨回合跨重启存活（快照持久化），记账点=委派结算、计划卡、旁答/澄清问。
   * 新对话/会话切换清零。 */
  private sessionLedger: SessionLedger = createSessionLedger();
  /** 跨回合命令复用账（2026-12-06 第 3 步）：会话级状态。每次 send 都重建
   *  CodingAgent，账本必须挂在 chat 实例上才能跨回合；灰度开关默认关闭，
   *  关着就是 undefined（引擎退回同回合短路）。内存态，重启即空——宁可少
   *  复用，不可拿上个进程的旧输出当新证据。 */
  private commandReuse: CommandReusePort | undefined = this.makeCommandReuse();
  // W1b-4：上次实际发出的 provider::model。装配时对比出「模型切换」事件；
  // 只在请求真正装配时推进（改配置没发话不触发）。
  private lastSentModelKey?: string;
  /** 上一回合真正发出的 provider/model（切换披露的对比基准，2026-12-24）。 */
  private lastSentModel?: ModelIdentity;
  /** 四期 4b 分区化渲染器（worldStateRender.ts）：世界状态分区逐回合 diff，
   *  状态不变只发指针。控制器即会话作用域——每个会话自己的账，冷恢复/新建
   *  控制器自然重置；历史被压缩替换时显式 reset（见 preCompactedMessages
   *  赋值点）。 */
  private worldState = new WorldStateRenderer();
  /** 澄清问的待回收句柄（UI 层细节，不进 shared 账本）：用户的回应被分类到
   * 与澄清预期同族的方向时，回填为该条 asked 的答案。一条澄清只等一次回应。 */
  private pendingClarification: { fingerprint: string; gatedFrom: 'stop' | 'replan'; ts: number } | null = null;
  /** 当前活动规划的会话内编号（applyPlanProgressSnapshot 从快照恢复）。 */
  private activePlanSeq = 1;
  /** Task-scoped collaboration trace shared by live execution and restore. */
  private agentActivities: SessionAgentActivity[] = [];
  /** 缺口②机械排除（第 6 期）：被用户点名取消并已整体离场的委派支（durable
   *  key = 委派 callId）。非空时后续每一处请求装配源（this.messages 装配、
   *  预压实窗、会话账本 done、剧本委派摘要）都要按它过滤；空集（绝大多数回
   *  合）全短路。随快照持久化——reload 后通道③/④的残留不复活。 */
  private strippedBranchIds = new Set<string>();
  /** 被剔除支的点名原文（与 ids 同序登记）：迟到/缺账时装配期二次匹配的依
   *  据（复用 1a 区分词匹配器，只认区分性命中）。 */
  private strippedBranchTopics: string[] = [];
  /** 剔除时那路工具消息的原始 content（渲染通道专用留底）：this.messages 里
   *  换成墓碑后落盘的 toolExec.resultText 不能回落到墓碑。reload 后从已持久化
   *  的 toolExec 回灌（见 loadFromStorage）——渲染通道的唯一形态没被复制。 */
  private strippedBranchOriginals = new Map<string, string>();
  private agentActivityPanel: AgentActivityPanelHandle | null = null;
  private agentActivityHistorical = false;
  /** P0-1：活动落盘节流器。写路径只碰 agent_activities.json sidecar，
   *  getValue 在 flush 入口同步快照（切会话前 flush 一定落到旧 sessionId）。 */
  private agentActivityPersister: AgentActivityPersister | null = null;
  // Cumulative list of every file written across all turns of the current
  // project (session-scoped, reset on a new chat). Used to present the
  // "project directory" card exactly once, on genuine completion — including
  // when the project was interrupted and resumed, where the final completion
  // turn itself may write no new files.
  private sessionArtifacts: ArtifactItem[] = [];
  private sessionArtifactSeen = new Set<string>();
  private projectDirectoryShown = false;
  // 待办队列卡与插话收执微光账已随呈现层契约退役（2026-10-28）：
  // 对话流里引擎不发声，排队由回显气泡 + 收尾模型自然话表达，账本仍在
  // RoundClosePlane。
  /** 押账插话账已迁 RoundClosePlane（S2 第五刀）：holdInsert/hasHeldInsert。
   * 插话分类编排已迁 InterjectOrchestrator（S2 第六刀）：interject() 入口、
   * 序列化链、裁决序、思考窗寄存器。 */
  /** The LLM adapter for the current turn — interject() reuses it to classify
   * a mid-run insert (set by send(); null before first run). */
  private turnLlm?: import('../shared/types').LLMAdapter;
  /** 主流 THINK 流在飞计数（嘴/手分开的「嘴」读数，2026-10-28 细化 1）：
   *  wrapThinkStream 给 turnLlm 与 THINK 相位路由适配器的 stream() 包一层——
   *  进流 +1、finally -1。旁答/judge 走 complete() 不计；planByThinking 的
   *  预检思考流走 planLlm 也不计（吸收机制自管掐流）。 */
  private thinkStreamDepth = 0;

  /** 给 LLM 适配器的流式方法包上在飞计数（只包 THINK 主流——见字段注）。 */
  private wrapThinkStream(llm: import('../shared/types').LLMAdapter): import('../shared/types').LLMAdapter {
    const chat = this;
    return {
      async *stream(messages, tools, signal) {
        chat.thinkStreamDepth += 1;
        try {
          yield* llm.stream(messages, tools, signal);
        } finally {
          chat.thinkStreamDepth -= 1;
        }
      },
      complete: (messages, tools, signal) => llm.complete(messages, tools, signal),
      // 模型侧思考控制的可选方法必须转发，否则包一层就把动态上限吃掉了。
      ...(llm.setReasoningCeiling
        ? { setReasoningCeiling: (ceiling) => llm.setReasoningCeiling!(ceiling) }
        : {}),
      ...(llm.reasoningControlAvailable
        ? { reasoningControlAvailable: () => llm.reasoningControlAvailable!() }
        : {}),
    };
  }
  /** 规划专用适配器：本调用的唯一使命是当着用户把思考讲出来——GLM 的暗推理
   * 在这路上是纯重复税（实测 baseline 首字 97.7s，关思考后 1.4s），所以规划
   * 实例关掉暗思考，主回合适配器保持原样（set by send()）。
   * 换掉 createLLMAdapter 签名会牵连非 Tauri 路径与测试，所以走独立实例。 */
  private planLlm?: import('../shared/types').LLMAdapter;
  /** 裁决专用适配器（2026-09-28 实测）：插话裁决的可见输出就是一个小 JSON，
   * 暗推理在这里是纯重复税——而且更贵：bigmodel 端点上同一批句子开着思考实测
   * 首字 8–28s、极端两句 90s 都不出字，关掉后 1.1–6.5s 全部判出。生产的裁决
   * 预算只有 8s（classifyInsertion 的默认超时），开着思考等于把大部分插话直接
   * 推给字面安全网——用户的话还能走，但「时机×内容」这一步就没了。与规划路径
   * 同款处置（planLlm）。
   *
   * **代价如实记**：关掉后拿到的判定不如深思时细。回放里加活族（"再加一个
   * 爱奇艺平台"）5 句从 task 变 steer——而开着思考时它们根本不返回判定，是
   * 安全网按"其余一律排队"排到 task 的（歪打正着，正是期望）。两害相权仍取关：
   * 开着思考时软停/premise-change/提问/寒暄/排期这 20 来句会全部落到安全网的
   * task 上（与意图相反），而这里只涉及 5 句加活。要真正两全，得让加活族在
   * 提示词里不靠深思也能与"往当前产出物里加"分开——那是下一件事。 */
  private judgeLlm?: import('../shared/types').LLMAdapter;
  /** 最近一次流活动的时间戳（引擎事件、规划叙述块都刷新它）。静看门狗据此
   * 分辨「真安静」与「活跃流式的 burst 间停顿」——后者不该弹空档卡。 */
  private lastStreamActivityAt = 0;
  /** 插话重构 — steering channel into the RUNNING turn. 插话编排器（
   * InterjectOrchestrator）的 steer 分支经动作缝入队; the engine drains the queue at each THINK boundary (via
   * takeSteerMessages) so the very next round reconciles the words mid-flight —
   * no abort, no replan. Leftovers after the turn ends fall back to a normal
   * send in the round-close dispatch (RoundClosePlane) so nothing typed is ever lost.
   * 1a 定向投递（对话智能升格）: 每条插话带着目的地入队——'parent' 只进父
   * 引擎（委派不在飞时的普通顺路带上）、'all' 广播给所有在飞的活、点名某支
   * 时直达那一支。渲染一致性：displayText 保存用户原话，回合结束后残留的
   * 插话以原话重入（不是引擎框架文），重载后与实时所见一致。 */
  /** S2 第一刀（P3-2 控制面抽出）— 转向队列改住宿主无关的 SteerBus：语义
   *  真相一份（投递/消费口径在 steerTargeting + bus），GUI 消费、CLI/通道
   *  宿主可同接——「手机遥控」的地基。 */
  private steerBus = new SteerBus();

  /**
   * S2 第四刀（P3-2）— 折入铺排（SteerBus 父边界回调的实现）：折入只在父
   * 引擎边界且没有在飞委派时交付——那恰好是父任务的汇合轮。分支拉取被 bus
   * 的身份检查结构性排除（回调根本不会被调）；在飞读数由回调注入账本，闸
   * 门住在 FoldInLedger（宿主无关，CLI/通道同接）。本方法只剩铺排：照账本
   * 给出的铺排指令铺框架消息（指令/取消/合并口径），交付与水位的记账全在
   * 账本；机械追加的代执行交付标记留给代执行闭包。
   * 早派注入（刀 2.2 早派版，2026-10-10）：先等在途早派支落地，把产出报告
   * 铺在最前——模型在汇合轮看到的是「追加已完成的产出」，不是「还有一项
   * 没跑完」。报告落进用户角色消息，与折入框架同通道。
   */
  private async prepareFoldDelivery(): Promise<import('../shared/types').Message[]> {
    await this.awaitEarlyDispatches();
    const messages: import('../shared/types').Message[] = this.earlyFoldDispatches.splice(0).map((r) => ({
      role: 'user' as const,
      images: r.images,
      content: r.report?.ok
        ? `【追加产出】用户中途追加的「${r.foldText}」已由 ${r.role} 并行补跑完成，产出如下，请把它并入本次任务的最终汇总（不要为它重复派工）：\n${r.report.output}`
        : `【追加产出】用户中途追加的「${r.foldText}」的补跑没有成功（${r.report?.output || '原因不明'}）。汇总时如实交代这项未完成，不要编造它的结果，也不要为它再派工。`,
    }));
    const plans = this.folds.beginDelivery({
      delegationInFlight: this.hasDelegationInFlight(),
      activityCount: this.agentActivities.length,
      lastAgentRole: () => this.agentActivities[this.agentActivities.length - 1]?.agentName,
    });
    messages.push(...plans.map((plan) =>
      plan.kind === 'instruction'
        ? { role: 'user' as const, content: plan.fold.cancels ? this.cancelFoldInstruction(plan.fold.text) : this.foldInInstruction(plan.fold.text), images: plan.fold.images }
        : {
            role: 'user' as const,
            content: `【系统接管执行】用户中途追加的任务「${plan.fold.text}」将在本轮由系统直接委派给 ${plan.role} 执行，结果稍后回收到本对话。请在追加结果回收后，把本次任务全部产出（含这项追加）合并，输出一份覆盖所有对象的最终汇总。`,
            images: plan.fold.images,
          },
    ));
    return messages;
  }
  /**
   * 委派起飞闸的挂号簿（2026-09-26 用户实测）：取消型插话落在委派出生之
   * 前时，点名路（abortBranch）无支可点，折入路只守汇报步、守不到还没出
   * 生的支——话先挂在这里，等委派批次起飞时由 gateDelegations 按区分词匹
   * 配兑现（命中即拦，一次性消费）。回合收尾清空：用户的「继续/再跑」永
   * 远是新指令，挂号绝不跨回合拦活。
   */
  /** S2 第二/三刀（P3-2）— 起飞闸挂号簿与委派参数捕获改住
   *  DelegationControlPlane（宿主无关，CLI/通道同接）。字段退役。 */
  private delegationControl = new DelegationControlPlane();
  /** 阶段感知的 scope 追加（2026-09-22 用户定稿）：并行委派还没收齐时插进
   * 来的追加活不走"收尾后排队"——那会先输出一份没有它的汇总。折入汇合轮：
   * 代执行回合（takeSyntheticToolCalls，2026-09-22 重设计）在委派收齐后的
   * 第一个 THINK 边界把追加包成普通委派调用交还引擎，走原生 ACT 管线——
   * 卡片/明细/回放全部原生，顺序由结构保证。指令型折入（mechanical=false）
   * 仍走 takeSteerMessages 框架注入 + 水位核验。收尾核验兜底转排队，话
   * 绝不丢。
   * S2 第五刀（P3-2）— 折入的闸/账/核验住 FoldInLedger（宿主无关，CLI/
   * 通道同接）：可交付判定、投递水位、机器核验、收尾裁决在账本；指令框架
   * /取消框架/合并口径文案与代执行任务书构造留在宿主（铺排）。分支级继续
   * 的待重派账住 DelegationControlPlane（与 delegationArgs 同账本）。 */
  private folds = new FoldInLedger();
  /** 早派在途账（刀 2.2 早派版，2026-10-10）：挂号即由宿主直接派出的机械
   *  追加支。promise 供汇合边界 hold；产出报告落地后由 prepareFoldDelivery
   *  取走注入。换会话清场（folds.reset 同点）。 */
  private earlyFoldDispatches: {
    callId: string;
    role: string;
    foldText: string;
    images: MessageImage[];
    promise: Promise<void>;
    report?: { ok: boolean; output: string };
  }[] = [];
  private earlyFoldDispatchSeq = 0;
  /** 主任务原文：早派任务书要用，但 send() 闭包够不着插话路径——挂号时
   *  抄一份。插话只能发生在本回合内，不存在跨回合读到旧话的路径。 */
  private activeTurnUserText = '';
  /** 插话纪元（刀 1.2 作废条件，2026-10-10）：任一插话入口挂号即 +1。
   *  交付修复轮的「失败步起重跑」修复账以此为作废条件——纪元变了 = 修复
   *  期间有插话进来，之前的通过证据不再免检、回全量（顺序铁律）。纯机械
   *  计数，不做任何「这插话会不会影响代码」的判断——判断归保守规则。 */
  private interjectEpoch = 0;
  /** S2 第五刀（P3-2）— 回合收尾派发序 + 待办账住 RoundClosePlane（宿主无
   * 关，CLI/通道同接）：待办队列与押账插话是 plane 私有态，收尾裁决序（回
   * 执结算 → 折入核验 → 续跑兜底 → 押账插话优先 → 残留 steer 重入 → 队列
   * 派发）在 plane；队列卡/交接叙述/回执行的 DOM 投影与回合生命周期
   * （autoContinue/统计/事件日志）经动作缝留给宿主。 */
  /** 落盘在飞深度 + 落定回调（审计批 4① 评审 P2）：写盘窗口内逐出会话，
   *  用户切回走冷恢复会读到缺最后回合的旧快照——在飞就否决回收，落定补收。 */
  private persistDepth = 0;
  private persistSettledCb: (() => void) | null = null;

  private roundClose = new RoundClosePlane({
    activityCount: () => this.agentActivities.length,
    isStreaming: () => this.isStreaming(),
    autoContinuePending: () => this.autoContinue.pending,
    steerSettleRound: () => this.steerBus.settleRound(),
    delegationSettleRound: () => this.delegationControl.settleRound(),
    // 折入残差按合并口径转成排队的新指令（口径文本在 insertionMessaging，
    // 一致性测试锁着）；账本只出残差，转排队由这半边宿主缝完成。
    foldSettle: (activityCount) => this.folds.settle(activityCount).map((fold) => ({ text: this.foldInFollowUpText(fold.text), images: fold.images, displayText: fold.displayText, ts: Date.now() })),
    resumeFallback: () => this.delegationControl.settleResumesFallback(),
    // 呈现层契约（2026-10-28）：收执微光与队列旁白退役——对话流里引擎不
    // 发声。账仍在（settleAck 落 receipt 事件日志，排队走 roundClose 队列），
    // 这里只留静默缝（deps 必需，不可删）。
    settleReceipts: () => {},
    supersedeAutoContinue: () => this.autoContinue.cancel(),
    reenter: (t) => void this.send(t.text, t.images, t.displayText, false, [], undefined, [], { skipUserBubble: t.echoUser === false }),
    // 排队表达改由回显气泡 + 收尾模型自然话承担，不再上机制旁白。
    narrateHandoff: () => {},
    timer: (fn, ms) => window.setTimeout(fn, ms),
    // 空手而归广播成集合变更：通知器/托盘的合并口径（streaming ∪ pending 活）
    // 靠这一拍感知「真收尾」，否则静默排空的会话永远挂在在跑集合里。
    onDispatchIdle: () => notifyRunningSessionsChanged(),
  });
  /** S2 第六刀（P3-2）— 插话分类编排住 InterjectOrchestrator（宿主无关，
   * CLI/通道同接）：interject() 入口与序列化链、classifyAndApply 的裁决序
   * （裁决 → 时机语义 → 置信门 → 思考窗吸收 → 三臂分流）、覆盖去重复核、
   * 点名停支/续支的编排、思考窗寄存器。决策核不猜宿主状态——流态/在飞/
   * 分支视图全部经读数缝注入；DOM（回显/收执）、LLM 产出（旁答/追问/计划
   * 思考）、铺排（转向框架）与引擎把手（abort/真停支/掐流重入）经动作与
   * 投影缝留给宿主。ack 句柄不透明：这里给 HTMLElement，通道宿主给什么都行。 */
  private interjectOrchestrator = new InterjectOrchestrator({
    decider: new DynamicInsertionCoordinator(),
    delegation: this.delegationControl,
    isStreaming: () => this.isStreaming(),
    isAborted: () => this.abortController?.signal?.aborted === true,
    decideSignal: () => this.abortController?.signal,
    decideLlm: () => this.judgeLlm ?? this.turnLlm ?? null,
    insertionContext: (images) => this.buildInsertionContext(images),
    hasDelegationInFlight: () => this.hasDelegationInFlight(),
    runningBranches: () => this.agentActivities
      .filter((item) => item.status === 'running')
      .map((item) => ({ callId: item.callId, name: item.agentName, role: item.agentRole, snippet: item.inputSnippet })),
    stoppedBranches: () => this.agentActivities
      .filter((item) => item.status === 'paused' || item.status === 'cancelled')
      .map((item) => ({ callId: item.callId, name: item.agentName, role: item.agentRole, snippet: item.inputSnippet })),
    coveringCandidates: () => this.agentActivities
      .filter((item) => item.status === 'running' || item.status === 'done')
      .map((item) => ({ callId: item.callId, name: item.agentName, role: item.agentRole, snippet: item.inputSnippet, status: item.status === 'running' ? 'running' as const : 'done' as const })),
    // 缺口②机械排除（2026-10-15）：已收工且产出已回的支（暂停/停掉的支结
    // 算不带产出，无从剔除）——整理窗取消的剔除候选面。
    settledBranches: () => this.agentActivities
      .filter((item) => item.status === 'done')
      .map((item) => ({ callId: item.callId, name: item.agentName, role: item.agentRole, snippet: item.inputSnippet })),
    stripSettledBranchOutput: (callId) => this.stripSettledBranchOutput(callId),
    registerStrippedBranch: (callId, topic) => this.registerStrippedBranch(callId, topic),
    branchLabel: (name, callId) => this.branchLabel(name, callId),
    // 阶段 C 窗读数（2026-10-15 样本口径接入）：委派已出生且一支不在飞、回合
    // 仍在流式——汇合后的整理/汇总窗。此刻追加/取消折入汇聚轮而非排队/转达。
    atAggregationWindow: () =>
      this.isStreaming()
      && this.agentActivities.length > 0
      && this.agentActivities.every((item) => item.status !== 'running'),
    // 续跑预检（第 2 期第三刀）：static 直摸 store 字段——不经过回合金的
    // 编排器实例（续跑常发生在会话恢复后，那时没有实例）；口径与 execute
    // 的 sessionId 生成同源（stableSessionId）。
    probeResume: (name, args) => SubagentOrchestrator.probeResumeCheckpoint(this.subagentStore, this.sessionId, name, args),
    // ── 嘴/手分开（2026-10-28 并线/另线改版，细化 1）────────────────────
    // 「嘴」读数：主流 THINK 流式请求在飞计数（wrapThinkStream 包住
    // llmForPhase('THINK') 会拿到的两个适配器——turnLlm 与 THINK 相位路由）。
    // 真 = 模型正在吐字，并线插话掐流重入；假 = 工具/支在飞，不打断。
    // 2026-10-31 判例补丁：wrapThinkStream 包出的实例整条传给 CodingAgent →
    // SubagentOrchestrator，子 agent 的 THINK 流也进同一个计数——3 支在飞时
    // depth 恒 >0，光看计数会把「手在跑」读成「嘴在说」，inline 直投的
    // abortReenter 会把主 controller 掐断，在飞支的 parentSignal 全体 abort
    // 走 tree-cancel 结算（真机「子agent路线被宿主中断了」）。委派在飞时
    // 「嘴」读数失真，一律不打断——插话已入 steerBus，下一 THINK 边界消化，
    // 与 inlineArm 的设计语义一致（主 THINK 吐字与委派在飞天然互斥，互斥的
    // 另一侧不受伤）。
    isThinkingStreamActive: () => this.thinkStreamDepth > 0 && !this.hasDelegationInFlight(),
    // 掐流重入把手：abort 带 INTERJECT_REENTER_REASON——引擎在 THINK 边界
    // yield Interrupted(reason='reenter')，收尾点据此立即带 steer 队列重开
    // 思考（不落暂停账、不渲染停止态）。
    abortReenter: () => abortReenter(this.abortController),
    send: (text, images, displayText) => { void this.send(text, images, displayText); },
    abort: (reason) => this.abortController?.abort(reason),
    stopBranchByCallId: (callId, mode) => this.stopBranchByCallId(callId, mode),
    steerRunningTurn: (text, images, ack, target, cancel, receipt) => this.steerRunningTurn(text, images, ack as InterjectEchoRef | null, target, cancel, receipt),
    queueInterjectTask: (text, images, displayText, priority) => this.queueInterjectTask(text, images, displayText, priority),
    foldInScopeAddition: (text, images, displayText, mechanical, ack, cancels, receipt) => this.foldInScopeAddition(text, images, displayText, mechanical, ack as InterjectEchoRef | null, cancels, receipt),
    answerMidrunQuestion: (text, images) => this.answerMidrunQuestion(text, images),
    askMidrunClarification: (decision, text, images, ack) => this.askMidrunClarification(decision, text, images, ack as InterjectEchoRef | null),
    deferTimedInsert: (timing, text, images, displayText) => this.deferTimedInsert(timing, text, images, displayText),
    // ack = 回显气泡引用匣（呈现层契约 2026-10-28）：不再造「处理中」状态
    // 行，只开一个空匣，各臂往里登记气泡——回显在 echo，收执在 receiptBubble。
    createAck: (): InterjectEchoRef => ({ echo: null, receiptBubble: null }),
    settleAck: (ack, text) => this.settleAck(ack as InterjectEchoRef | null, text),
    discardAckRow: (ack) => this.discardAckRow(ack as InterjectEchoRef | null),
    echoUser: (ack, displayText, images) => {
      const bubble = this.addBubble('user', displayText, images);
      // 回显落笔：clarify 路径先 settle 后回显，收执占位可能已在流里——
      // 有则插队到它前面（用户的话永远在宿主的话前面），无则留在末尾
      // （自然消息顺序）。行对行插（row 对 row），气泡跨行插会抛 NotFound。
      const ref = ack as InterjectEchoRef | null;
      const anchorRow = ref?.receiptBubble?.parentElement ?? null;
      const row = bubble.parentElement;
      if (anchorRow?.parentElement && row) {
        anchorRow.parentElement.insertBefore(row, anchorRow);
      }
      if (ref) ref.echo = bubble;
      // U3 微点：插话回显自带「已收到」呼吸点，主线可见进展即摘（账在上面）。
      bubble.classList.add('interject-pending');
      bubble.title = t('interject.pendingHint');
      this.interjectPendingEchoes.push(bubble);
    },
    logDecision: (decision, text) => {
      // 架构评审 v2 A1（S1-2）— 插话裁决进会话事件日志（远端 digest 的「这句
      // 被怎么处理了」一行）。payload 的 kind 槽承载三值 verdict,渲染面直读。
      void getSessionEventSink(this.sessionId).append({
        ts: Date.now(),
        kind: 'insertion_classified',
        actor: 'gui',
        payload: {
          kind: decision.kind,
          action: decision.action,
          via: decision.signals.via ?? null,
          text: capEventText(text),
        },
      });
      // 实时诊断（与协询器里的 recordInputDecision 同一份账）：设置页诊断区用来
      // 回看，这里让「这条是谁定的」当场可见（控制台）——排查「怎么被正则截胡
      // 了」时不必等回合结束。三个值：judge（裁决器）/ rule（正则快路径）/ net
      //（字面安全网）。
      console.info(`[pure] 插话决策 ${formatInputDecision(decision)} via=${String(decision.signals.via ?? 'judge')}`);
      // 澄清回答回收（窄启发式）：刚问过澄清且这句插话就是回应整停的方向
      // （三值契约下置信门只对 action:stop 降级，gatedFrom 只会是 'stop'），
      // 大概率就是回应。旁答问答对确定直接回填；澄清这里是猜方向——误回收
      // 比不回收更糟，所以窗口（10 分钟）与同向判定都收紧。句柄存在即消费
      // （用完即弃）：超窗只是不回填，不悬挂到下次覆盖。
      const pending = this.pendingClarification;
      if (pending) {
        const sameDirection = pending.gatedFrom === 'stop' && decision.action === 'stop';
        if (sameDirection && Date.now() - pending.ts < 10 * 60_000) {
          this.sessionLedger = recordAnswer(this.sessionLedger, pending.fingerprint, text, Date.now());
        }
        this.pendingClarification = null;
      }
    },
  });
  /** 插话重构 — REFLECT-phase adapter for the current turn, when 9.2 phase
   * routing is on: side-channel mid-run questions prefer the cheap model
   * (an answer is a summarization chore, not the main reasoning stream). */
  private turnPhaseLlm?: import('../shared/types').LLMAdapter;
  /** 旁答选档函数（呈现层契约 2026-10-28）：与 turnPhaseLlm 同源装配——
   *  phase 路由关着时 turnPhaseLlm 为 undefined，但旁答仍想按当前回合的
   *  主模型答而不是全局兜底，所以把 llmFor 函数本身也存一份。 */
  private turnLlmFor?: (phase: EngineLlmPhase) => import('../shared/types').LLMAdapter | undefined;
  /** 本回合后端是否支持轻档辅助调用（反思/旁答）：不支持的端点跳过旁答
   *  与反思 LLM，直接走模板 lesson / 留给收尾统一作答。 */
  private turnAuxLightSupported = true;
  // Background pre-compaction cache: the ContextEngine's LLM summarization —
  // the dominant pre-send cost once a long session crosses the token budget —
  // runs
  // after each completed turn (idle) instead of blocking the next send. The
  // reuse guard (sessionId + message count) makes a stale window inert.
  private contextEngine?: {
    compact(messages: Message[], options?: { force?: boolean }): Promise<ContextCompactionResult>;
    getLastCompactionResult?(): ContextCompactionResult | undefined;
    suggestCompaction?(messages: Message[]): import('../shared/cacheWindow').CompactionSchedule;
    configureBudget?(maxTokens: number): void;
    setBudgetCap?(maxTokens?: number): void;
  };
  /** 最近一回合的上下文档位（chat 轻聊 / work 任务），后台预压与手动压缩按它取预算。 */
  private activeContextMode: ContextMode = 'work';
  /** 本会话最近一次任务档回合计位：中途夹一句寒暄不能把工作线程追问的路由清掉。 */
  private lastWorkContextMode: ContextMode | undefined;
  private preCompactedMessages: Message[] | null = null;
  private lastPreemptiveCompactToastAt = 0;
  private preCompactSourceMessages: Message[] | null = null;
  private preCompactSessionId = '';
  private preCompactMessageCount = 0;
  private cancelPreCompaction: (() => void) | null = null;
  private mcpClient?: MCPClient;
  /** 第 2 期分支中断：本会话 agent 的句柄（send 时构建，与 mcpClient 同点
   * 赋值）。宿主的停支/续支控制流经它进编排器——观测仍单向（状态机在编排
   * 器，宿主只见投影），这是控制面，不是第二本账。 */
  private codingAgentRef?: import('../coding-agent/CodingAgent').CodingAgent;
  private deferredInitDone = false;
  // Session identity + MCP config the current mcpClient was built with. MCP
  // stdio transports are session-bound (the Rust registry keys subprocesses by
  // sessionId), so a client must be torn down and rebuilt when either changes.
  private mcpSessionId = '';
  private mcpConfigSnapshot = '';
  private dynamicMcpConnector: ((config: MCPServerConfig, signal?: AbortSignal) => Promise<DynamicMcpConnectionResult>) | null = null;
  private readonly dynamicCapabilityHooks: DynamicCapabilityHooks = {
    connectMcpServer: (config, signal) => {
      if (!this.dynamicMcpConnector) return Promise.reject(new Error('Dynamic MCP connection is not ready'));
      return this.dynamicMcpConnector(config, signal);
    },
  };
  // Generation counter: bumped on every session switch / new chat so an
  // in-flight send() loop notices it has been superseded (see send()).
  private generation = 0;
  // In-transcript pause cards (plan card + assessment card), hoisted from the
  // turn closure so the pause-bubble cancel shortcut can flip them out of the
  // "等待你回复" state. Cleared on continue / cancel / clear.
  private pausePlanCard: PlanCardHandle | null = null;
  private pauseAssessmentFlow: AssessmentFlowHandle | null = null;
  // Long-task auto-continue (docs/auto-continue-design.md): the scheduler owns
  // the pending round timer + per-user-message budget; pendingAutoContinue
  // carries the last completed round's signals from the engine loop to send()'s
  // finally, where streaming is released and the schedule actually happens.
  private autoContinue = new AutoContinueScheduler();
  private pendingAutoContinue: AutoContinueSignals | null = null;
  // Session-scoped permission manager: CodingAgent creates its own per send,
  // which would reset the "始终允许(本次会话)" cache after every turn. Hoisted
  // here so approvals last the whole chat session; cleared on new chat.
  private permissionManager: PermissionManager;
  // Per-session usage stats (token totals, cost, search / file / command
  // activity) for the right-panel 统计 tab. Reloaded on session switch,
  // persisted to localStorage after every completed turn.
  private sessionStats: SessionStats = { searches: [], fileWrites: [], fileReads: [], commands: [] };
  /** setSessionId 触发的磁盘统计读回。send() 先等它落地再落新账，否则刚恢复的
   *  会话在磁盘读回完成前交互，会把昨天的累计写成空档。 */
  private statsReady: Promise<void> = Promise.resolve();
  private onStatsChanged?: (stats: SessionStats) => void;
  /** 跟做率计数器绑定在哪个 sessionStats 对象上：会话切换会换对象，身份变了
   *  就重建，窗口不会跨会话续账。 */
  private noteFollowOwner?: SessionStats;
  private noteFollowPort?: NoteFollowThroughPort;
  private snapshotPort?: WorkspaceSnapshotPort;
  private sessionToolAdapter?: ToolAdapter;
  private sessionToolAdapterKey = '';
  private onSnapshotChanged?: (available: boolean) => void;
  // 持久子代理断点仓（第 3 期）：落盘 ~/.pure/checkpoints/，跨重启可续
  // （setSessionId 预热进镜像；非 Tauri 环境退化为纯镜像，语义同旧内存仓）。
  private subagentStore = new TauriCheckpointStore();
  // 第 3 期刀 2：本会话最后一个回合是否以 Interrupted(paused) 收场。persistSession
  // 把它写进 uiState.paused，恢复侧据此重建「继续」条；send() 开头清零——用户
  // 再次开口本身就是对暂停态的处置，落盘字段随之消失。
  private sessionEndedPaused = false;
  private liveTranscript: LiveTranscriptWindow;
  private liveTurn: LiveTurnHandle | null = null;
  // 回复版本账（重新生成/版本切换）：挂在最后一个用户回合上的变体组。
  // this.messages 永远只含选中链——切换 = 尾段替换，模型上下文绝不同时
  // 带着同一问的两份答。持久化随快照 uiState.turnVariants 走。
  private turnVariants: TurnVariantGroup | null = null;
  /** 变体账变化（重生成入册/切换生效）后通知宿主刷新切换条与重放。 */
  onTurnVariantsChanged: ((reason: 'regenerated' | 'switched') => void) | null = null;

  constructor(options: ChatControllerOptions = {}) {
    this.sessionId = `session_${Date.now()}`;
    this.conventionsDelivered = new Set<string>();
    this.smallWindowNoticeShown = false;
    resetGuiConventionsSession(this.sessionId);
    this.permissionManager = new PermissionManager();
    this.sessionStats = loadSessionStats(this.sessionId);
    this.transcriptHost = options.host ?? null;
    this.viewActive = options.viewActive ?? true;
    this.readWindowModelOverride = options.readWindowModelOverride ?? (() => null);
    this.pinSessionModel = options.pinSessionModel ?? (() => {});
    this.applySessionModel = options.applySessionModel;
    this.liveTranscript = new LiveTranscriptWindow({ root: this.transcriptHost, scrollRoot: this.scrollRoot() });
    this.wireFollowupChips();
    // 代理健康常态探测（期2 路由脑）：启动 + 每 5 分钟。幂等，多会话共享。
    startProxyProbeLoop();
    // LLM 预热循环（期3）：启动 + 每 30s 暖直连/代理两条路的 TCP+TLS，
    // 回合首字不再付握手钱。幂等，多会话共享。
    startLlmWarmLoop();
  }

  /** 窗口覆盖优先的生效配置：多窗口各自选模型后（2026-11-06），send 链所有
   *  模型相关消费（adapter 构建 / model_identity / 预算）都走这里，不再直接
   *  读全局值——config.json 的 model 只是默认与新窗口初值。 */
  private resolvedGuiConfig(base: PureConfig | null): PureConfig | null {
    const override = this.readWindowModelOverride();
    if (!base || !override) return base;
    return { ...base, provider: override.provider as PureConfig['provider'], model: override.model };
  }

  /** Suggested-followup chips (rendered by markdown.ts) dispatch a bubbling
   * 'pure-followup' event; the owning transcript answers it by sending the
   * question as the next user turn. The target check keeps shared-host
   * sessions (single-session mode roots everything at #chat) from answering
   * each other's chips — only chips inside THIS transcript send through THIS
   * controller. */
  private wireFollowupChips(): void {
    const host = this.transcriptHost ?? document.getElementById('chat');
    if (!host) return;
    host.addEventListener('pure-followup', (e) => {
      const myRoot = this.transcriptElement();
      if (!(e.target instanceof Element) || !myRoot.contains(e.target)) return;
      const q = (e as CustomEvent<string>).detail;
      if (typeof q === 'string' && q.trim()) void this.send(q.trim());
    });
  }

  /** The transcript column this session streams into: its own host when in
   * multi-session mode, otherwise the shared #chat element. */
  transcriptElement(): HTMLElement {
    return this.transcriptHost ?? document.getElementById('chat')!;
  }

  /** The session-owned host element (multi-session mode) or null. */
  getViewHost(): HTMLElement | null {
    return this.transcriptHost;
  }

  /** Whether this session is currently the visible conversation. */
  isViewActive(): boolean {
    return this.viewActive;
  }

  /** Mark this session as the visible conversation (or as a hidden background
   * session). Switching NEVER cancels the session: a hidden session keeps its
   * run alive in its own transcript host and re-mounts its shared surfaces
   * (activity rail / plan narration) when shown again. */
  setViewActive(on: boolean): void {
    if (this.viewActive === on) return;
    this.viewActive = on;
    if (this.transcriptHost) this.transcriptHost.hidden = !on;
    if (on) {
      this.mountAgentActivityPanel();
    } else {
      this.hideAgentActivitySurface();
      // 「有新内容」pill 只属于可见会话（scrollUi 的闸保证只有可见会话能
      // 亮它）——切走时这个会话不再是可见方，pill 留着就是替下一个会话
      // 串台。就地收掉，新会话若真有未读内容会自己再亮。
      hideNewContentHint();
    }
  }

  /** Actual scrolling container: the shared #chat box that owns the scrollbar
   * (per-session hosts live inside it). */
  private scrollRoot(): HTMLElement {
    const host = this.transcriptHost;
    if (host?.isConnected) return host.parentElement ?? this.transcriptElement();
    return this.transcriptElement();
  }

  /** 串台修复（2026-09-25）：滚动框是各会话共享的——scrollRoot 永远是同一
   * 个 #chat 盒子，等事件冒泡到观察者那层已经分不清是谁在写内容。所以闸设
   * 在触发侧：隐藏会话照常写自己的转写，但不许碰共享滚动面——既不准把用
   * 户正读着的那个会话拽走，也不准让「有新内容」pill 替别的会话亮起来。
   * 可见会话的滚动/pill 行为完全不变。 */
  private scrollUi(chatEl: HTMLElement = this.scrollRoot()): void {
    if (!this.viewActive) return;
    scrollChatToBottomIfPinned(chatEl);
  }

  private transcriptTarget(): HTMLElement {
    return this.liveTurn?.host.isConnected ? this.liveTurn.host : this.transcriptElement();
  }

  private appendToTranscript(node: Node): void {
    this.transcriptTarget().appendChild(node);
  }

  private beginLiveTurn(userText: string): LiveTurnHandle {
    const turn = this.liveTranscript.startTurn(userText);
    if (this.activeComplexPlan && this.activePlanCardHandle) {
      this.liveTranscript.moveNodeToTurn(this.activePlanCardHandle.el, turn);
    }
    this.liveTurn = turn;
    setInlineCardHost(turn.host);
    return turn;
  }

  private finishLiveTurn(turn: LiveTurnHandle | null): void {
    if (!turn || this.liveTurn !== turn) return;
    this.liveTranscript.finishTurn(turn);
    this.liveTurn = null;
    setInlineCardHost(null);
  }

  onStreamingStateChange(fn: (streaming: boolean) => void) {
    this.onStreamingChange = fn;
  }

  isStreaming(): boolean {
    return this.streaming;
  }

  getSessionId(): string {
    return this.sessionId;
  }

  getPlanProgressModel(): PlanProgressModel | null {
    return this.activePlanProgress;
  }

  /**
   * 期 2·结构账：把本轮真实发生的信号喂进剧本。只记账，不说话——
   * `taskScriptHandOver()` 给模型的收尾素材全是事实，由模型自己讲。
   */
  private recordTaskScript(signal: TaskScriptSignal): void {
    if (!this.activeTaskScript) return;
    this.activeTaskScript = applyTaskScriptSignal(this.activeTaskScript, signal);
    // 账变了，卡片上那一步的悬停提示就得跟着变（工具结果不改游标，不靠订阅刷新）。
    refreshPlanCardTaskScript(this.activePlanCardHandle);
    this.activeTaskScriptPersistence?.persist(this.activeTaskScript);
  }

  /** 只认结构完整的账本：版本、步骤表、信号列表任一不对就当没存过。 */
  private restoreTaskScript(raw: unknown): void {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const candidate = raw as Partial<TaskScript>;
    if (candidate.version !== 1) return;
    if (!candidate.plan || !Array.isArray(candidate.plan.steps)) return;
    if (!Array.isArray(candidate.signals)) return;
    this.activeTaskScript = {
      version: 1,
      plan: candidate.plan,
      signals: candidate.signals.filter((signal): signal is TaskScriptSignal => Boolean(signal) && typeof signal === 'object' && typeof (signal as { kind?: unknown }).kind === 'string'),
    };
  }

  getTaskScript(): TaskScript | null {
    return this.activeTaskScript;
  }

  getTaskScriptHandOver(): TaskScriptHandOver | null {
    return this.activeTaskScript ? taskScriptHandOver(this.activeTaskScript) : null;
  }

  private applyPlanProgressSnapshot(snapshot: PlanProgressSnapshot): void {
    // 快照带会话内计划编号：恢复旧会话时编号接续，后续新计划不会重复编号。
    this.activePlanSeq = snapshot.planSeq ?? 1;
    this.planSeqCounter = Math.max(this.planSeqCounter, this.activePlanSeq);
    const complete = snapshot.status === 'complete';
    this.activePlanCardSnapshot = {
      plan: snapshot.plan,
      currentPlan: snapshot.currentPlan,
      currentTodo: snapshot.currentTodo,
      complete,
    };
    if (complete) {
      this.activePlanNumber = snapshot.plan.steps.length;
      this.activeTodoNumber = (snapshot.plan.steps.at(-1)?.substeps?.length ?? 0) + 1;
      this.activePlanStarted = true;
      this.activeComplexPlan = null;
      return;
    }
    this.activeComplexPlan = snapshot.plan;
    this.activePlanNumber = snapshot.currentPlan;
    this.activeTodoNumber = snapshot.currentTodo;
    this.activePlanStarted = snapshot.status !== 'waiting';
  }

  private detachActivePlanProgress(): void {
    this.activePlanProgressUnsubscribe?.();
    this.activePlanProgressUnsubscribe = undefined;
    const persistence = this.activePlanProgressPersistence;
    this.activePlanProgressPersistence = undefined;
    if (persistence) {
      void persistence.flush();
      persistence.dispose();
    }
    // 账本落盘句柄跟着计划游标一起收：最后那笔必须写下去，否则重启后账比屏幕上少。
    const scriptPersistence = this.activeTaskScriptPersistence;
    this.activeTaskScriptPersistence = undefined;
    if (scriptPersistence) {
      void scriptPersistence.flush();
      scriptPersistence.dispose();
    }
  }

  private bindActivePlanProgress(
    model: PlanProgressModel,
    sessionId = this.sessionId,
    workspace = this.workspace,
  ): void {
    this.detachActivePlanProgress();
    this.activePlanProgress = model;
    this.activePlanProjectBuild = model.getSnapshot().projectBuild === true;
    this.applyPlanProgressSnapshot(model.getSnapshot());
    const persistence = createSessionPlanProgressPersistence(sessionId, workspace);
    this.activePlanProgressPersistence = persistence;
    this.activeTaskScriptPersistence = createSessionTaskScriptPersistence(sessionId, workspace);
    this.activePlanProgressUnsubscribe = model.subscribePersistence((snapshot) => {
      if (this.activePlanProgress !== model) return;
      this.applyPlanProgressSnapshot(snapshot);
      persistence.persist(snapshot);
    }, { emitCurrent: false });
  }

  /** 把统计视图指向 `id`，并把磁盘读回挂到 statsReady（send 落账前等它）。 */
  private syncSessionStats(id: string): void {
    this.sessionStats = loadSessionStats(id);
    this.statsReady = refreshSessionStatsFromDisk(id).then(() => {
      if (this.sessionId !== id) return; // session switched again meanwhile
      this.sessionStats = loadSessionStats(id);
      this.onStatsChanged?.(this.sessionStats);
    });
  }

  setSessionId(id: string) {
    this.cancelBackgroundPreCompaction();
    this.liveTranscript.reset();
    this.liveTurn = null;
    setInlineCardHost(null);
    // Session switch = human takeover: stop any pending auto-continue chain.
    this.autoContinue.cancel();
    this.pendingAutoContinue = null;
    this.detachActivePlanProgress();
    this.activePlanProgress = null;
    this.activeTaskScript = null;
    this.activePlanProjectBuild = false;
    this.activePlanRegister = 'production';
    resetActiveWorkOrderRegister();
    this.activeComplexPlan = null;
    this.activePlanNumber = 1;
    this.activeTodoNumber = 1;
    this.activePlanStarted = false;
    this.activePlanCardSnapshot = null;
    this.activePlanProgress = null;
    // 先把旧会话还没落盘的拍写完，再清内存与脏基线——切换本身不是丢弃。
    void this.flushAgentActivityPersistence();
    this.agentActivityPersister?.reset();
    this.agentActivities = [];
    this.agentActivityHistorical = false;
    this.removeAgentActivityPanel();
    // 会话切换 = 新的一次对话：规划编号重新起算。
    this.planSeqCounter = 0;
    this.activePlanSeq = 1;
    this.deliveryGatePassed = false;
    // 会话账本随会话走：切会话/新对话换新账。
    this.sessionLedger = createSessionLedger();
    // 命令复用账同属会话：换会话旧账必须丢弃（旧工作区的输出不代表新会话）。
    this.commandReuse = this.makeCommandReuse();
    // 澄清句柄跟旧账一起作废——跨会话回收会把答案记到不相干的问题上。
    this.pendingClarification = null;
    this.sessionId = id;
    this.conventionsDelivered = new Set<string>();
    this.smallWindowNoticeShown = false;
    resetGuiConventionsSession(this.sessionId);
    this.contextEngine = undefined;
    this.preCompactedMessages = null;
    this.preCompactSourceMessages = null;
    this.preCompactSessionId = '';
    this.preCompactMessageCount = 0;
    this.snapshotPort = undefined;
    this.sessionToolAdapter = undefined;
    this.sessionToolAdapterKey = '';
    this.onSnapshotChanged?.(false);
    // Session switch: invalidate any in-flight send loop so it stops writing
    // into the new transcript and never persists into the wrong session.
    this.generation++;
    // Loading a different session (sidebar click) is a new "本次会话": drop
    // approvals granted under the previous session so they don't leak across.
    this.permissionManager.clearCache();
    // Switch the stats view to the loaded session and refresh the panel. The
    // durable copy lives on disk (~/.pure/sessions/<id>/stats.json), so wait
    // for the async read to land before re-rendering — otherwise the panel
    // would briefly show the sync cache (possibly stale from a prior run).
    this.syncSessionStats(id);
    // Session-bound MCP must not outlive its session: actively close every
    // stdio transport (killing the spawned subprocesses) instead of leaving
    // them running until the next send() notices the sessionId changed.
    this.disconnectMcpClient();
    // 预热子代理断点（第 3 期持久性）：盘上一次拉进内存镜像——loadSession
    // 是同步签名只能读镜像，不预热则重启后的续跑永远诚实 miss。晚到的预热
    // 无污染：镜像键自带父会话前缀（sub_<parent>_…），跨会话不会误命中。
    void this.subagentStore.warm(id);
    // 刀 2：切走的会话暂停标记不残留；目标会话若有暂停档，回放完成时由
    // loadFromStorage（读快照）+ restorePausedAffordance（建条）接管。
    this.sessionEndedPaused = false;
    this.dismissPausedResumeBar();
  }

  /**
   * Tear down the current MCP client synchronously: disconnectAll() closes
   * every stdio transport, killing the spawned servers. Also clears the
   * deferred-init marker so the next send() reconnects under the new
   * sessionId/config. Safe to call when no client exists. Used on session
   * switches / new chat (MCP transports are session-bound — the Rust registry
   * keys subprocesses by sessionId) and from the send() identity check.
   */
  private disconnectMcpClient(): void {
    if (this.mcpClient) {
      this.mcpClient.disconnectAll();
      this.mcpClient = undefined;
    }
    this.deferredInitDone = false;
    this.mcpSessionId = '';
    this.mcpConfigSnapshot = '';
    this.dynamicMcpConnector = null;
  }

  /**
   * Prompt templates published by the connected MCP servers, for the composer
   * autocomplete (6.2). Deliberately side-effect free: it only reports what an
   * already-connected client knows, so typing in the composer can never spawn
   * third-party subprocesses. `waitMs` bounds a prefetch already in flight.
   */
  async listMcpPrompts(waitMs = 600): Promise<MCPPromptSummary[]> {
    if (!this.mcpClient) return [];
    return this.mcpClient.listPrompts(waitMs);
  }

  /**
   * 输入框 `@` 后面可选的技能：已启用的 Skill Hub 技能（正文在 config，
   * read_agent_skill 按需读）+ 已安装的 app skills（~/.pure/skills、工作区
   * .agents/skills，按 path 渐进披露）。只给名字和一句话描述——弹层是选择器，不是正文预览。
   * 读取复用 loadAppSkills 的 30s 缓存，打字路径上不做磁盘扫描。
   */
  async listSkillMentions(): Promise<Array<{ name: string; description: string }>> {
    const cfg = this.resolvedGuiConfig(loadConfig());
    const byName = new Map<string, string>();
    for (const skill of cfg?.hubSkills ?? []) {
      if (skill.enabled === false) continue;
      byName.set(sanitizeSkillName(skill.name), skill.description ?? '');
    }
    // 同名时以盘上的为准（read_file 真正读到的是它），描述也更接近实际版本。
    // 名字过一遍 sanitize：技能索引里的 <skill name> 也是这个形态，插入的
    // `@name` 必须与模型看到的索引逐字对得上（手写 SKILL.md 的名字可能带空格）。
    for (const skill of await loadAppSkills(this.getWorkspace())) {
      byName.set(sanitizeSkillName(skill.name), skill.description ?? '');
    }
    return [...byName.entries()]
      .map(([name, description]) => ({ name, description }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Resources the live MCP client has already discovered (Settings → MCP card
   * prefill). Read-only like listMcpPrompts: it never connects, so opening
   * Settings cannot spawn a server, and an empty list simply means this session
   * has none loaded yet.
   */
  async listMcpResources(waitMs = 600): Promise<MCPResourceSummary[]> {
    if (!this.mcpClient) return [];
    return this.mcpClient.listResources(waitMs);
  }

  /**
   * Expand a `/mcp-prompt <server__name> [key=value …]` composer command into
   * the server's template text (6.2). Returns null when the text is not a
   * prompt command, so callers can pass any draft through unchanged.
   *
   * A command IS an explicit request to use MCP, so this path may connect the
   * configured servers on demand (the composer often sees the first command
   * before any turn has run). The bookkeeping mirrors the deferred init below
   * so the first send afterwards does not reconnect what we just wired up.
   */
  async expandMcpPromptCommand(text: string): Promise<{ ok: true; text: string; label: string } | { ok: false; error: string } | null> {
    const invocation = parseMcpPromptCommand(text);
    if (!invocation) return null;
    try {
      const client = await this.ensureMcpReadyForComposer();
      if (!client) return { ok: false, error: '未配置 MCP 服务器，无法调用 prompt 模板。' };
      const result = await client.getPrompt(invocation.key, invocation.args);
      if (!result.ok) return { ok: false, error: result.error };
      return { ok: true, text: result.text, label: result.description?.trim() || invocation.key };
    } catch (err) {
      return { ok: false, error: `MCP 连接失败：${err instanceof Error ? err.message : String(err)}` };
    }
  }

  /**
   * E2.2 —「把这个做法沉淀成技能」。用户触发（正则识别，见 skillDistill）：
   * 取最近的过程记忆，一次 LLM 调用扩写成 SKILL.md，经 Rust write_app_skill
   * 落到 ~/.pure/skills/auto-<name>/，下个会话 <skills> 注入自动带上。任何
   * 一步失败都在原状态条上讲人话，不留半成品。
   */
  private async runSkillDistill(instruction: string): Promise<void> {
    this.addBubble('user', instruction);
    // addStatusBubble 返回的是气泡本身（不是行）——旧代码把它当行再
    // querySelector('.bubble')，拿到 null，成败终稿从来没写上去过。
    const bubble = this.addStatusBubble(t('skill.distill.running'), true);
    const row = bubble.parentElement;
    const fail = (text: string) => {
      row?.classList.remove('pending');
      row?.classList.add('error');
      bubble.textContent = text;
      this.patchStatusLine(bubble, { text, pending: false, error: true });
    };
    try {
      if (!isTauriRuntime()) {
        fail(t('skill.distill.desktopOnly'));
        return;
      }
      const source = pickDistillSource(memoryStore.list());
      if (!source) {
        fail(t('skill.distill.noSource'));
        return;
      }
      const config = this.resolvedGuiConfig(loadConfig());
      if (!config || !hasConfiguredKey(config)) {
        fail(t('skill.distill.failed'));
        return;
      }
      const skill = await distillSkill(createLLMAdapter(config), source.content, instruction);
      if (!skill) {
        fail(t('skill.distill.failed'));
        return;
      }
      await invoke('write_app_skill', { name: skill.name, description: skill.description, body: skill.body });
      row?.classList.remove('pending');
      bubble.classList.add('hl-success');
      const done = t('skill.distill.done').replace('{name}', skill.name);
      bubble.textContent = done;
      this.patchStatusLine(bubble, { text: done, pending: false, kind: 'success' });
    } catch (err) {
      fail(t('chat.error', 'Error: {msg}').replace('{msg}', err instanceof Error ? err.message : String(err)));
    }
  }

  /**
   * Connect MCP on demand for composer-level work. Reuses the live client when
   * one exists; otherwise builds it from the config the same way `send()` would
   * (a `servers: []` client that connects each configured server by hand), then
   * records the same session/config snapshot the deferred init records.
   */
  private async ensureMcpReadyForComposer(): Promise<MCPClient | null> {
    const config = loadConfig();
    if (!config) return null;
    const servers = config.mcpServers ?? [];
    if (servers.length === 0) return null;
    const proxyUrl = mcpProxyUrl(config);
    if (!this.mcpClient) {
      this.mcpClient = new MCPClient({
        servers: [],
        sessionId: this.sessionId,
        proxyUrl,
        excludedPrefixes: config.mcpExcludedPrefixes,
      });
    }
    const client = this.mcpClient;
    if (!this.deferredInitDone) {
      await withAbortTimeout(
        Promise.allSettled(servers.map((server) => client.connectServer(server))),
        undefined,
        20_000,
        'MCP initialization',
      );
      this.deferredInitDone = true;
      this.mcpSessionId = this.sessionId;
      this.mcpConfigSnapshot = JSON.stringify([servers, proxyUrl]);
    }
    return client;
  }

  /** Subscribe to per-session stats updates (right-panel 统计 tab). */
  onSessionStatsChanged(fn: (stats: SessionStats) => void): void {
    this.onStatsChanged = fn;
  }

  onWorkspaceSnapshotChanged(fn: (available: boolean) => void): void {
    this.onSnapshotChanged = fn;
    fn(this.hasUndoableWrites());
  }

  /** Whether this session has file writes that undo could restore. */
  hasUndoableWrites(): boolean {
    return !!this.snapshotPort?.getLatestWriteBatch();
  }

  async undoLastWriteBatch(): Promise<WorkspaceRestoreResult> {
    const result = this.snapshotPort
      ? await this.snapshotPort.undoLastWriteBatch()
      : { restored: false, restoredPaths: [], removedPaths: [], conflicts: [], message: '没有可撤销的写入。' };
    this.onSnapshotChanged?.(!!this.snapshotPort?.getLatestWriteBatch());
    return result;
  }

  async compactContext(): Promise<ContextCompactionResult> {
    const messages = this.messages;
    if (this.streaming || messages.length === 0) {
      return { messages, compacted: false, summarized: false, summaryUnavailable: false, evictedMessages: 0, estimatedTokens: 0, overBudget: false, oversizedNewestGroup: false, microcompactedToolResults: 0, microcompactedWriteBodies: 0, reclaimedTokens: 0, rehydratedFiles: 0, restoredPlan: false };
    }
    this.cancelBackgroundPreCompaction();
    const config = this.resolvedGuiConfig(loadConfig());
    const available = resolvePromptBudget(promptBudgetForProvider(config?.customProviders, config?.provider, config?.model, config?.providerOverrides, config?.capabilityProbes)).availableInputTokens;
    // 手动压缩走任务档有界窗口（不随 1M provider 窗口全量保留，也不被上一轮
    // 轻聊档的 8k 窗口夹死）。
    const maxTokens = contextBudgetForMode('work', available);
    const contextEngine = this.contextEngine ?? new ContextEngine({
      maxMessages: 20,
      maxTokens,
      rehydration: this.contextRehydration(),
      cacheWindowKey: this.sessionId,
      onSummaryUsage: (usage) => this.recordAuxUsage('compaction', usage),
    });
    contextEngine.setBudgetCap?.(maxTokens);
    contextEngine.configureBudget?.(maxTokens);
    this.contextEngine = contextEngine;
    const result = await contextEngine.compact(messages, { force: true });
    if (result.compacted) {
      this.preCompactedMessages = result.messages;
      this.preCompactSourceMessages = messages;
      this.preCompactSessionId = this.sessionId;
      this.preCompactMessageCount = messages.length;
      // 分区指针引用的旧全量拷贝可能已被压缩掉——忘账，下一回合全量重发。
      this.worldState.reset();
      this.recordCompaction('manual', {
        evictedMessages: result.evictedMessages,
        netSavedTokens: result.netSavedTokens,
      });
    }
    return result;
  }

  /** 9.1 — L3 rehydration hooks shared by EVERY ContextEngine this view builds
   *  (the Harness engine, the idle background pre-compaction engine, and the
   *  manual ⌁ fallback). One factory so a compaction path can never silently
   *  drop the workspace/plan restatement. */
  private contextRehydration(): ContextRehydrationConfig {
    return {
      readFile: async (path: string) => {
        const workspace = this.effectiveWorkspace || this.workspace;
        if (!workspace) return undefined;
        try {
          const text = await tauriInvoke<string>('read_file', { workspace, path });
          return text.length > REHYDRATION_READ_CAP ? text.slice(0, REHYDRATION_READ_CAP) : text;
        } catch {
          return undefined;
        }
      },
      todos: () => this.formatRehydrationPlan(),
    };
  }

  /** 9.1 — L3 rehydration payload: the in-flight plan compacted to plain lines.
   *  Only the guidance the model needs to resume — which stage is current, which
   *  todos are done — never the card markup. Undefined when no plan is active
   *  (a completed plan is cleared, and a simple task never had one). */
  private formatRehydrationPlan(): string | undefined {
    const plan = this.activeComplexPlan;
    if (!plan || plan.steps.length === 0) return undefined;
    return plan.steps.map((step, index) => {
      const number = index + 1;
      const stageMark = number < this.activePlanNumber ? '[done]'
        : number === this.activePlanNumber ? '[current]'
        : '[pending]';
      const todos = step.todosRequired === false ? [] : (step.substeps ?? []);
      const todoLines = todos.map((todo, todoIndex) => {
        const todoNumber = todoIndex + 1;
        const mark = todoNumber < this.activeTodoNumber ? '[x]'
          : todoNumber === this.activeTodoNumber ? '[>]'
          : '[ ]';
        return `    ${mark} ${todo.action}`;
      });
      return [`${stageMark} ${number}. ${step.action}`, ...todoLines].join('\n');
    }).join('\n');
  }

  /** Resume a paused plan from the pause-bubble shortcut. Reuses the normal
   * continuation pipeline: a synthetic "继续" turn hits the continuation
   * branch (no re-planning) and flips the chat plan card back to executing.
   * Returns false (and locks nothing) when a turn is already streaming. */
  continuePausedPlan(): boolean {
    if (this.streaming) return false;
    this.pausePlanCard = null;
    this.pauseAssessmentFlow = null;
    void this.send('继续');
    return true;
  }

  /** Abandon a paused plan from the pause-bubble shortcut: clears the plan
   * cursor, flips the in-transcript pause cards to
   * a cancelled state, and persists so a reload does not restore the paused
   * state. Returns false (and locks nothing) when there is nothing to cancel
   * or a turn is still streaming. */
  cancelPausedPlan(): boolean {
    if (!this.activeComplexPlan || this.streaming) return false;
    this.detachActivePlanProgress();
    this.activePlanProgress = null;
    this.activeTaskScript = null;
    this.activePlanProjectBuild = false;
    this.activePlanRegister = 'production';
    this.activeComplexPlan = null;
    this.activePlanNumber = 1;
    this.activeTodoNumber = 1;
    this.activePlanStarted = false;
    this.activePlanCardSnapshot = null;
    // The in-transcript plan/assessment cards must not stay stuck on
    // "等待你回复" next to a cancellation notice.
    this.pauseAssessmentFlow?.cancel('已取消本次执行计划。');
    this.pausePlanCard?.setActivity('已取消本次执行计划。');
    this.pausePlanCard = null;
    this.pauseAssessmentFlow = null;
    const chatEl = this.scrollRoot();
    this.addStatusBubble('已取消本次执行计划，未执行任何改动。如需继续，请重新描述需求。', true, false);
    this.scrollUi(chatEl);
    // Re-persist without planState so a reload no longer restores the plan
    // cursor or the pause bubble's "waiting for reply" flags.
    void this.persistSession(this.messages, new Map(), [], this.sessionId, this.workspace);
    return true;
  }

  /** Register the assessment card rebuilt on session restore so the cancel
   * shortcut can flip it when the restored paused plan is cancelled. */
  registerPausedAssessment(flow: AssessmentFlowHandle | null): void {
    this.pauseAssessmentFlow = flow;
  }

  /** Mount the task-scoped collaboration trace outside the transcript scroll box.
   * Only the VISIBLE session may own the shared activity rail; a hidden session
   * keeps tracking its own activities in memory/persistence and re-mounts the
   * rail when the user switches back. The panel object survives being replaced
   * on the shared host (it simply detaches), so an agent that is still running
   * does not replay its entry animation when its session regains focus. */
  mountAgentActivityPanel(): void {
    if (!this.viewActive) return;
    const host = document.getElementById('agent-activity-host');
    if (!host) return;
    installAgentActivityHostLayout();
    if (this.agentActivities.length === 0) {
      host.hidden = true;
      return;
    }
    // 工作台全屏盖住对话期间不画 rail（2026-11-19 用户定调：不显示的页面停
    // 渲染）：卡片的 DOM 更新挂起，只把快照喂给工作台（它开着，需要新数据）。
    // 关闭时由 AgentWorkbenchHooks.onClosed 让可见会话在关闭后再补画一次，
    // 挂起期间到达的活动不会丢。
    const workbench = agentWorkbench();
    if (workbench?.isVisible()) {
      host.hidden = true;
      workbench.sync(this.agentActivities, { historical: this.agentActivityHistorical, sessionId: this.sessionId });
      return;
    }
    if (this.agentActivityPanel && !this.agentActivityPanel.el.isConnected) {
      // Another session mounted over ours while we were hidden — reattach the
      // SAME panel (its per-agent animation state is still current).
      host.replaceChildren(this.agentActivityPanel.el);
    } else if (!this.agentActivityPanel) {
      this.agentActivityPanel = createAgentActivityPanel(this.sessionId, {
        // 刀 3：卡片点击 → Agent 工作台（callId 寻址）。
        onOpenAgent: (callId) => agentWorkbench()?.open(callId),
      });
      host.replaceChildren(this.agentActivityPanel.el);
    }
    host.hidden = false;
    applyAgentRailSpaceGate();
    this.agentActivityPanel.update(this.agentActivities, { historical: this.agentActivityHistorical, sessionId: this.sessionId });
    // 工作台第二消费者（§3.5）：同一条 funnel 喂两处。会话恢复/切换也走
    // 这里（sessionId 变化时工作台自动关闭重建）。
    agentWorkbench()?.sync(this.agentActivities, { historical: this.agentActivityHistorical, sessionId: this.sessionId });
  }

  /** Hide the shared rail only when THIS session's panel is mounted on it (a
   * visible session must not lose its rail). The panel stays alive detached so
   * reactivation can reattach it without replaying entry animations. */
  private hideAgentActivitySurface(): void {
    const host = document.getElementById('agent-activity-host');
    if (host && this.agentActivityPanel && host.contains(this.agentActivityPanel.el)) {
      host.hidden = true;
    }
  }

  /** Destroy this session's activity panel state (session cleared/deleted or a
   * fresh restore is about to mount a historical panel). The shared host is
   * only wiped when THIS session's panel is actually mounted on it — a hidden
   * session must never clear the visible session's rail. */
  private removeAgentActivityPanel(): void {
    const host = document.getElementById('agent-activity-host');
    if (this.agentActivityPanel) {
      if (host?.contains(this.agentActivityPanel.el)) {
        host.hidden = true;
        host.replaceChildren();
      }
      this.agentActivityPanel = null;
    } else if (host && this.viewActive) {
      host.hidden = true;
      host.replaceChildren();
    }
  }

  private updateAgentActivity(activity: SubagentActivity): void {
    const index = this.agentActivities.findIndex((item) => item.callId === activity.callId);
    const previous = index >= 0 ? this.agentActivities[index] : undefined;
    // Progress callbacks from parallel work can arrive after a terminal update.
    // A per-call sequence makes the latest observed lifecycle authoritative and
    // prevents a delayed state/tool callback from bringing a finished agent back.
    if (previous?.sequence !== undefined && activity.sequence !== undefined && activity.sequence <= previous.sequence) return;
    const next = mergeAgentActivity(previous, activity);
    if (index >= 0) {
      this.agentActivities[index] = next;
    } else {
      // First sighting of this delegation: number it among this task's
      // dispatches of the same agent, so four ui_designer cards read as
      // ui_designer（1）…（4）instead of four identical names.
      next.instanceNo = this.agentActivities.filter((item) => item.agentName === next.agentName).length + 1;
      this.agentActivities.push(next);
      // sidecar 是整列重写：会话跑得越久、委派越多，数组越大。保留在场支，
      // 超出上限先淘汰最旧的已结算支（工作台仍能看最近 60 支）。
      pruneAgentActivities(this.agentActivities);
    }
    if (this.viewActive) {
      // P1-2a（2026-11-13 性能审计）：mount 内部已带全参数（historical/
      // sessionId）各跑一遍 panel.update 与 workbench.sync——这里的显式第二遍
      // 让每个子 agent 事件都双跑一次 DOM 全量刷新，且它不带选项，会以 live
      // 态覆盖 mount 刚设好的 historical 标记。删掉，mount 一处 speaks。
      this.mountAgentActivityPanel();
    }
    this.scheduleAgentActivityPersistence();
  }

  /** 委派产出全文（2026-11-12 工作台全文刀）：活转写里 role:'tool' 且
   *  toolCallId 匹配的消息就是这次委派的 tool result 原文（引擎把子 agent
   *  最终产出全文折进 content）。找不到 → null（历史会话/老快照）。 */
  getDelegationFullOutput(callId: string): string | null {
    const hit = this.messages.find((m) => m.role === 'tool' && m.toolCallId === callId);
    const text = hit?.content;
    return typeof text === 'string' && text.length > 0 ? text : null;
  }

  private agentActivityPersisterInstance(): AgentActivityPersister {
    this.agentActivityPersister ??= createAgentActivityPersister({
      intervalMs: 1000,
      getValue: () => ({
        sessionId: this.sessionId,
        activities: this.agentActivities.map((item) => ({ ...item })),
      }),
      write: async ({ sessionId, activities }) => {
        await tauriInvoke('save_session_agent_activities', { sessionId, activities });
      },
    });
    return this.agentActivityPersister;
  }

  private scheduleAgentActivityPersistence(): void {
    // P0-1 根治刀（2026-11-13 性能审计）：①切片落盘（sidecar，永不读改写
    // 整份快照）；②1s 节流（旧实现是 250ms 尾沿 debounce——5–20Hz 事件会把
    // 定时器一路重置，整段生成只在流停后写一次，崩溃窗口等于整回合）；
    // ③dirty 检查在节流器内做，聚合状态没变时连 IPC 都不发。
    this.agentActivityPersisterInstance().touch();
  }

  /** 切会话/新对话/关窗前的收口：同步快照当前值，写的是旧 sessionId。 */
  private flushAgentActivityPersistence(): Promise<void> {
    return this.agentActivityPersisterInstance().flush().catch(() => {});
  }

  /** Register the restored plan card as the scroll target for the fixed progress bar. */
  registerRestoredPlanCard(card: PlanCardHandle): void {
    this.activePlanCardHandle = card;
  }

  /** Current session's aggregated stats (token totals, cost, tool activity). */
  getSessionStats(): SessionStats {
    return this.sessionStats;
  }

  /** Live transcript messages (current context). Consumers: session title
   * extraction and main.ts message helpers — sessionStats.usage.promptTokens
   * is cumulative across turns, not current. */
  getMessages(): Message[] {
    return this.messages;
  }

  private updateTurnCount(turnCount: number, persist = false): boolean {
    if (!Number.isFinite(turnCount)) return false;
    const next = Math.max(0, Math.floor(turnCount));
    if (next <= (this.sessionStats.turns ?? 0)) return false;
    this.sessionStats.turns = next;
    if (persist) this.persistStats();
    else this.onStatsChanged?.(this.sessionStats);
    return true;
  }

  /** 一次引擎 run 收口：轮数并进会话累计与峰值，usage 并进总账，再落盘刷新。
   *  主回合与交付门禁内部续跑（修复轮 / 收尾轮）都走这里——它们是真实的
   *  模型交互，只挂主回合的 Completed 会把它们从右侧栏轮次和 token 里漏掉。 */
  private recordEngineRun(turnCount: number, usage?: TokenUsage): void {
    if (!Number.isFinite(turnCount)) return;
    const next = Math.max(0, Math.floor(turnCount));
    if (next <= 0) return;
    const beforeTotal = this.sessionStats.totalTurns;
    const beforeTurns = this.sessionStats.turns ?? 0;
    addRunTurns(this.sessionStats, next);
    if (next > beforeTurns) this.sessionStats.turns = next;
    if (usage) this.sessionStats.usage = mergeTokenUsage(this.sessionStats.usage, usage);
    if (this.sessionStats.totalTurns !== beforeTotal || this.sessionStats.turns !== beforeTurns || usage) {
      this.persistStats();
    }
  }

  /** 后台辅助调用记账（2026-12-26 backlog 5）：反思/旁答的调用次数与 token
   *  单独成账，不进主回合 usage——用来确认轻档适配器是否真的按预期生效，
   *  以及长思考有没有在后台调用里抬头。 */
  private recordAuxUsage(kind: 'reflect' | 'sideAnswer' | 'compaction', usage?: TokenUsage): void {
    const calls = this.sessionStats.auxCalls ?? (this.sessionStats.auxCalls = {});
    calls[kind] = (calls[kind] ?? 0) + 1;
    if (usage) {
      const map = this.sessionStats.auxUsage ?? (this.sessionStats.auxUsage = {});
      map[kind] = mergeTokenUsage(map[kind], usage) ?? usage;
    }
    this.persistStats();
  }

  /** 跨回合命令复用的灰度入口（2026-12-06 第 4 步）：renderer 里没有
   *  process.env，所以桌面端走 config.json 的 crossTurnDedupe（手改即生效，
   *  与 sandboxCommands 同一条约定）；CLI 走环境变量。两者都关时返回
   *  undefined，引擎退回同回合短路，行为与从前逐字节一致。 */
  private makeCommandReuse(): CommandReusePort | undefined {
    // 读复用默认开（2026-12-13）：端口只要有一类复用开着就要建，否则跨回合重复读
    // 就没有账本可用。命令复用仍由配置/环境开关控制，两者共用同一份账与世界代。
    const commands = crossTurnDedupeEnabled() || loadConfig()?.crossTurnDedupe === true;
    const reads = crossTurnReadReuseEnabled();
    return commands || reads ? createCommandReuseSession({ command: commands, read: reads }) : undefined;
  }

  /** 模型侧通知的跟做计数（审计 §8.5）：窗口状态跟着 sessionStats 对象走。 */
  private noteFollow(): NoteFollowThroughPort {
    if (this.noteFollowOwner !== this.sessionStats) {
      this.noteFollowOwner = this.sessionStats;
      this.sessionStats.noteFollowThrough = this.sessionStats.noteFollowThrough ?? emptyNoteFollowThrough();
      this.noteFollowPort = createNoteFollowThrough(this.sessionStats.noteFollowThrough);
    }
    return this.noteFollowPort!;
  }

  /** Record a tool execution into the session's activity history (capped). */
  private recordToolActivity(toolName: string, args: Record<string, unknown> | undefined, success: boolean): void {
    const ts = Date.now();
    const s = this.sessionStats;
    const push = <T,>(list: T[], item: T): void => {
      list.push(item);
      if (list.length > 50) list.shift();
    };
    if (toolName === 'web_search' || toolName === 'researcher_web' || toolName === 'researcher_docs' || toolName === 'code_searcher') {
      const query = typeof args?.query === 'string'
        ? args.query
        : typeof args?.prompt === 'string'
          ? args.prompt
          : [args?.library, args?.topic].filter((value): value is string => typeof value === 'string').join(' ');
      if (query) push(s.searches, { query: query.slice(0, 200), ts });
    } else if (toolName === 'read_file') {
      const path = typeof args?.path === 'string' ? args.path : '';
      if (path) push(s.fileReads, { path, ts });
    } else if (toolName === 'write_file' || toolName === 'edit_file' || toolName === 'replace_files') {
      const path = typeof args?.path === 'string' ? args.path
        : Array.isArray(args?.files) ? (args!.files as string[]).join(', ') : '';
      if (path) upsertFileWrite(s.fileWrites, { path, ts, success }, this.workspace);
    } else if (toolName === 'execute_command') {
      const command = typeof args?.command === 'string' ? args.command : '';
      if (command) push(s.commands, { command: command.slice(0, 300), ts, success });
    }
  }

  /** Persist the current session's stats + notify the panel to re-render. */
  private persistStats(): void {
    // 委派路径的命中发生在子 agent 的引擎里，宿主看不到那条 ToolResult——
    // 从账本自己的计数器里取（见 CommandReusePort.hits），单独记一笔。
    const subagentHits = this.commandReuse?.hits?.().subagent;
    if (subagentHits !== undefined) this.sessionStats.subagentCommandReuseHits = subagentHits;
    saveSessionStats(this.sessionId, this.sessionStats);
    this.onStatsChanged?.(this.sessionStats);
  }

  /** 压缩埋点（2026-12）：压缩是缓存前缀最大的破坏源，次数必须落进
   *  sessionStats（stats.json），与同一份 usage 里的命中率同屏可比。
   *  只在压缩真发生（引擎 done 事件 / idle 预压实改动了窗口）时调用。
   *  压缩收益（净 token / 驱逐消息数）与摘要成本（auxCalls/auxUsage 的
   *  `compaction` 栏）同账，回答「这次压得值不值」。 */
  private recordCompaction(reason?: string, outcome?: { evictedMessages?: number; netSavedTokens?: number }): void {
    this.sessionStats.compactions = (this.sessionStats.compactions ?? 0) + 1;
    if (reason) {
      const reasons = this.sessionStats.compactionReasons ?? (this.sessionStats.compactionReasons = {});
      reasons[reason] = (reasons[reason] ?? 0) + 1;
    }
    if (outcome) {
      if (typeof outcome.evictedMessages === 'number' && Number.isFinite(outcome.evictedMessages) && outcome.evictedMessages > 0) {
        this.sessionStats.compactionEvictedMessages = (this.sessionStats.compactionEvictedMessages ?? 0) + Math.floor(outcome.evictedMessages);
      }
      if (typeof outcome.netSavedTokens === 'number' && Number.isFinite(outcome.netSavedTokens)) {
        this.sessionStats.compactionSavedTokens = (this.sessionStats.compactionSavedTokens ?? 0) + Math.trunc(outcome.netSavedTokens);
      }
    }
    this.persistStats();
  }

  /** 本回合按原因记一次压缩（turn_settled 与 turnTimings 用）。 */
  private noteTurnCompaction(turnTiming: TurnTiming, reason?: string): void {
    if (!reason) return;
    const reasons = turnTiming.compactionReasons ?? (turnTiming.compactionReasons = {});
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  }

  /** 回合落定三件套一次提交：耗时账入 turnTimings、转录增量落 turn_messages、
   *  落定事件写 turn_settled。成功路径必须在 setStreaming(false) 之前同步调用
   *  ——那一行会拉响收尾派发定时器（40ms），队列 reenter 一旦赶在 finally 之前
   *  bump generation，finally 的世代守卫就把同会话的落定一起杀掉（真机：队列
   *  派发后主任务的 SETTLED 与耗时账消失）。世代守卫原本只防跨会话污染——切走
   *  会话后不得写进别人的 stats；同会话被接替时 sessionId 未变，落定照记无害
   *  且必要。失败/中断路径仍走 finally 提交：那里的 scheduleDispatch 在提交
   *  之后，顺序天然安全。 */
  /** 回合落定日志的待刷写件：turn_messages 在快照写入前落盘，turn_settled 在
   *  终态快照落盘后再落盘（2026-12-27 复测：UI 已显示最终答复但 session.json /
   *  messages.jsonl / events.jsonl 仍停在旧时刻，退出应用会丢尾段）。 */
  private pendingTurnTranscriptFlush: Promise<void> | null = null;
  private pendingTurnSettledEvent: { sessionId: string; event: SessionLogEvent } | null = null;

  private async flushPendingTurnTranscript(): Promise<void> {
    const pending = this.pendingTurnTranscriptFlush;
    this.pendingTurnTranscriptFlush = null;
    if (pending) await pending;
  }

  private async flushPendingTurnSettled(): Promise<void> {
    const pending = this.pendingTurnSettledEvent;
    this.pendingTurnSettledEvent = null;
    if (!pending) return;
    await getSessionEventSink(pending.sessionId).append(pending.event);
  }

  private commitTurnSettled(turnStartMs: number, turnTiming: TurnTiming, logCursor: { count: number }): void {
    turnTiming.totalMs = Math.round(performance.now() - turnStartMs);
    const timings = this.sessionStats.turnTimings ?? (this.sessionStats.turnTimings = []);
    timings.push(turnTiming);
    if (timings.length > 20) timings.splice(0, timings.length - 20);
    this.persistStats();
    // 架构评审 v2 A1（S1-3）— 转录增量落日志：本提交点处 this.messages 已由
    // 本回合的提交点（完成/中断路径，都在 try 内）写入终态，切片即本回合新增。
    // 与 turn_settled 同一世代护栏（由调用方的 gen 守卫保证）。
    // 检查点已经逐段追加过的消息不再写第二遍：cursor 是本回合日志已覆盖的
    // 消息数，回合落定只补最后一段（未到检查点就落定的回合 cursor=基线）。
    const turnDelta = this.messages.slice(Math.min(logCursor.count, this.messages.length));
    if (turnDelta.length > 0) {
      const transcriptEventTs = Date.now();
      logCursor.count = this.messages.length;
      this.logFoldedThrough = transcriptEventTs;
      this.pendingTurnTranscriptFlush = getSessionEventSink(this.sessionId).append({
        ts: transcriptEventTs,
        kind: 'turn_messages',
        actor: 'gui',
        payload: { messages: turnDelta },
      });
    }
    // 架构评审 v2 A1（S1-1）— 回合落定进会话事件日志。ttft/分支账给远端 digest 用；
    // 修 5 加本回合计费账（provider 报了才有——digest 侧缓存归因读它）。
    const settledPayload: Record<string, unknown> = {
      totalMs: turnTiming.totalMs,
      ttftMs: turnTiming.ttftMs,
      engineMs: turnTiming.engineMs,
      branchEvents: turnTiming.branches?.length ?? 0,
      branches: turnTiming.branches,
    };
    if (turnTiming.usage) settledPayload.usage = turnTiming.usage;
    if (turnTiming.requests?.length) settledPayload.requests = turnTiming.requests;
    if (turnTiming.compactionReasons) settledPayload.compactionReasons = turnTiming.compactionReasons;
    this.pendingTurnSettledEvent = {
      sessionId: this.sessionId,
      event: {
        ts: Date.now(),
        kind: 'turn_settled',
        actor: 'gui',
        payload: settledPayload,
      },
    };
  }

  /** Load stored messages into the agent's internal state so subsequent turns use history. */
  loadFromStorage(snapshot: SessionSnapshotV2) {
    this.liveTranscript.reset();
    this.liveTurn = null;
    setInlineCardHost(null);
    // Switching to another session invalidates any in-flight send of the
    // previous one, so its subagent-progress callbacks can never recreate
    // multi-agent cards here (they check gen === this.generation).
    this.generation++;
    const boundedMessages = limitConversationMessages(snapshot.modelContext.messages);
    this.messages = boundedMessages.map(m => ({ ...m }));
    // 后台委派崩溃恢复（2026-11-18 档二续）：上个进程被杀时在飞的支，收执还
    // 挂着 deferred 标记、产出永远不会来。就地改写成通告——这里改的是宿主自己
    // 持有的转录对象，下次存档带得走（Harness 侧拿到的是重建副本时改不到盘上）。
    // 渲染面在投影期按同一批 callId 判 interrupted（main.ts renderSessionMessages
    // 取快照里的 deferred 收执）——这里不改存档条目：回放块在调用本方法之前
    // 就已从快照投影好，存档每轮又按消息重建，改条目两边都赶不上。
    resolveInterruptedDelegations(this.messages);
    // 恢复后的转录里可能已含运行中注入的目录约定：从历史回灌 delivered 集合，
    // 避免恢复后同目录再读时重复注入（会话级去重跨恢复不断档）。
    this.rebuildConventionsDeliveredFromMessages(this.messages);
    // A1（S1-4）fold 水位随快照恢复：恢复进来的 messages 已含日志中
    // ts ≤ foldedThrough 的转录，水位续在这里才不会重复计入。
    this.logFoldedThrough = snapshot.foldedThrough;
    this.detachActivePlanProgress();
    this.activePlanProgress = null;
    this.activeTaskScript = null;
    this.activePlanProjectBuild = false;
    this.activePlanRegister = 'production';
    resetActiveWorkOrderRegister();
    this.activeComplexPlan = null;
    this.activePlanNumber = 1;
    this.activeTodoNumber = 1;
    this.activePlanStarted = false;
    this.activePlanCardSnapshot = null;
    // 恢复会话时回灌历史产物：后续修订回合要据此识别网页项目、找回上一版文档。
    // events 与 transcript 两条恢复通道都扫（现代会话投影读 events，旧档只有
    // transcript），按归一化路径去重——只读 transcript 会让事件流会话漏历史。
    this.sessionArtifacts = [];
    this.sessionArtifactSeen.clear();
    const hydrateArtifacts = (items: Array<{ path: string; op?: 'edit' | 'create' }> | undefined): void => {
      for (const artifact of items ?? []) {
        const norm = artifact.path.trim().toLowerCase().replaceAll('\\', '/').replace(/^\.\//, '');
        if (!norm || this.sessionArtifactSeen.has(norm)) continue;
        this.sessionArtifactSeen.add(norm);
        this.sessionArtifacts.push({ ...artifact });
      }
    };
    for (const event of snapshot.events ?? []) hydrateArtifacts(event.artifacts);
    for (const entry of snapshot.transcript ?? []) hydrateArtifacts(entry.artifacts);
    this.projectDirectoryShown = this.sessionArtifacts.length > 0;
    this.agentActivities = (snapshot.uiState.agentActivities ?? []).map((activity) => ({ ...activity }));
    // Snapshots saved before per-instance numbering lacked instanceNo — derive
    // it from dispatch order so a restored roster numbers consistently with a
    // live one (and new delegations continue the sequence, not collide with it).
    const seen = new Map<string, number>();
    for (const activity of this.agentActivities) {
      const next = (seen.get(activity.agentName) ?? 0) + 1;
      seen.set(activity.agentName, next);
      activity.instanceNo = activity.instanceNo ?? next;
    }
    this.agentActivityHistorical = true;
    this.removeAgentActivityPanel();
    // 刀 2：暂停标记随快照回来（回放完成后由 restorePausedAffordance 重建
    // 「继续」条——这里只装状态，不碰 DOM，回放还没铺完）。
    this.sessionEndedPaused = snapshot.uiState.paused === true;
    // 第 4 期：会话账本随快照回来（normalize 兜底——损坏档/旧档缺字段归一为
    // 空账，读侧不崩）。澄清句柄不恢复：一个已死的进程收不到那个回答，句柄
    // 跟着旧进程走。
    this.sessionLedger = normalizeSessionLedger(snapshot.uiState.sessionLedger);
    // 回复版本账随快照回来（normalize 兜底——损坏档归 null，读侧不崩）。
    // userText 是否仍对得上最后一个用户回合，留到 regenerate/switch 运行时
    // 校验：恢复时装 messages 的时序在这里之后，就地比对不了。
    this.turnVariants = normalizeTurnVariants(snapshot.uiState.turnVariants);
    // 缺口②机械排除（第 6 期）：离场账随快照回来——reload 后装配侧据此继续
    // 剔除（通道③/④残留不复活）。渲染通道留底从**已持久化**的 toolExec 回灌
    // （剔除只动引擎上下文，渲染通道始终是原始输出——reload 后不能再落盘时拿
    // 墓碑顶替原状）。
    this.strippedBranchIds = new Set(Array.isArray(snapshot.uiState.strippedBranchIds) ? snapshot.uiState.strippedBranchIds : []);
    this.strippedBranchTopics = Array.isArray(snapshot.uiState.strippedBranchTopics) ? [...snapshot.uiState.strippedBranchTopics] : [];
    if (this.strippedBranchIds.size > 0) {
      for (const entry of snapshot.transcript ?? []) {
        if (entry.role !== 'tool' || !entry.toolCallId) continue;
        if (!this.strippedBranchIds.has(entry.toolCallId)) continue;
        const original = entry.toolExec?.resultText;
        if (original && original !== settledBranchCancelNote()) this.strippedBranchOriginals.set(entry.toolCallId, original);
      }
    }
    // E6：账随会话走——旧会话的活账在此弃掉（切走前已随快照落盘；在飞队列
    // 账有 hasPendingCloseWork 否决冷回收兜着），再从新会话的快照收账。不弃
    // 账的后果：上一会话排队的活在本会话的收尾派发里重入，还会被本会话的下
    // 一次落盘写成自己的 pendingQueue——跨会话串账落盘。（队列卡已退役：
    // 卡引用随旧转写子树自然丢弃，账恢复走 roundClose.restore。）
    this.roundClose.reset();
    if (snapshot.uiState.pendingQueue) this.roundClose.restore(snapshot.uiState.pendingQueue);
    this.planSeqCounter = 0;
    this.activePlanSeq = 1;

    const savedPlanState = snapshot.uiState.planState;
    const savedPlanCard = [...snapshot.transcript].reverse().find((entry) => entry.planCard)?.planCard;
    const savedProgress = snapshot.uiState.planProgress !== undefined
      ? snapshot.uiState.planProgress
      : savedPlanState
        ? {
            plan: savedPlanState.plan,
            currentPlan: savedPlanState.complete ? savedPlanState.plan.steps.length + 1 : savedPlanState.planNumber,
            currentTodo: savedPlanState.todoNumber,
            status: savedPlanState.complete ? 'complete' as const : savedPlanState.started ? 'active' as const : 'waiting' as const,
          }
        : savedPlanCard
          ? {
              plan: savedPlanCard.plan,
              currentPlan: savedPlanCard.complete ? savedPlanCard.plan.steps.length + 1 : savedPlanCard.currentPlan,
              currentTodo: savedPlanCard.currentTodo,
              status: savedPlanCard.complete ? 'complete' as const : 'active' as const,
            }
          : null;
    if (savedProgress) {
      const restoredProgress = PlanProgressModel.fromSnapshot(savedProgress);
      this.bindActivePlanProgress(restoredProgress);
      // 期 4：剧本跟着恢复（结构不合法就不认——宁可没账，不要一本坏账）。
      this.restoreTaskScript(snapshot.uiState.taskScript);
      if (savedProgress.status === 'complete') this.activePlanCardSnapshot = null;
    }
    this.hasHistory = this.messages.length > 0;
    // 状态叙述行的账随快照回来：之后的每次持久化都带上它们（连同新行），
    // 回放与后续保存不断档。
    this.statusLines = (snapshot.statusLines ?? []).map(line => ({ ...line }));
    // 押账的规划叙述属于被切走的那一回合，不跟进来（插入点已随会话切换作废）。
    this.pendingPlanNarration = null;
    // 缺口②：把离场账重放到恢复出来的三处装配源——① modelContext 里的原产出
    // （若那次剔除没来得及落盘）换墓碑、③ 账本 done 摘账、④ 剧本委派撤账。
    // 已在盘上剔过的条目重放幂等（② 预压实窗在恢复期尚未建，无需处理）。
    if (this.strippedBranchIds.size > 0) {
      for (const callId of [...this.strippedBranchIds]) {
        this.dropLedgerDelegateEntry(callId);
        this.recordTaskScript({ kind: 'delegationRetracted', callId });
      }
      this.applyStrippedBranches(this.messages);
    }
    // ⑥ 长会话恢复后立刻把 trim/摘要挪进 idle 窗口，首次发送不再在关键路径上
    // 同步等压实（见 preCompactAfterLoad）。
    this.preCompactAfterLoad();
  }

  /** Restore last session for view-only display. Messages are NOT loaded into CodingAgent. */
  async restoreLastSession(): Promise<SessionSnapshotV2 | null> {
    const saved = await loadLastSession();
    if (!saved) return null;
    this.sessionId = saved.sessionId;
    this.conventionsDelivered = new Set<string>();
    this.smallWindowNoticeShown = false;
    resetGuiConventionsSession(this.sessionId);
    this.syncSessionStats(saved.sessionId);
    this.generation++;
    // Route through setWorkspace so the clickable-path resolver stays in sync,
    // then resolve the application tmp path when this session has no user
    // workspace selected.
    this.setWorkspace(saved.workspace ?? '');
    await this.syncEffectiveWorkspace();
    return saved.snapshot;
  }

  setWorkspace(path: string) {
    this.workspace = path;
    this.effectiveWorkspace = path;
    this.snapshotPort = undefined;
    this.sessionToolAdapter = undefined;
    this.sessionToolAdapterKey = '';
    this.onSnapshotChanged?.(false);
    const fileWrites = dedupeFileWrites(this.sessionStats.fileWrites, path);
    if (fileWrites.length !== this.sessionStats.fileWrites.length || fileWrites.some((entry, index) => entry.path !== this.sessionStats.fileWrites[index]?.path)) {
      this.sessionStats = { ...this.sessionStats, fileWrites };
      saveSessionStats(this.sessionId, this.sessionStats);
      this.onStatsChanged?.(this.sessionStats);
    }
    // Keep the transcript's clickable-path resolver in sync with the session's
    // workspace so relative paths in bubbles/tool rows resolve correctly.
    setPathLinkWorkspace(path);
    // 11.2 — every workspace change funnels through here (picker, session load,
    // landing reset), so this is the one place that can warm the path index the
    // moment the workspace is known: by the time the user has typed a prompt the
    // index is ready, and the FIRST send already gets path repair. Fire and
    // forget — the composer never waits for it.
    void warmPathIndex(path, { force: true });
  }

  getWorkspace(): string {
    return this.workspace;
  }

  /** Workspace used to open generated files when the session has no selected
   * workspace and tools run inside the application-owned temporary directory. */
  getEffectiveWorkspace(): string {
    return this.effectiveWorkspace || this.workspace;
  }

  /** Sync path-link resolution with the effective session workspace without
   * changing the user-visible workspace selection. */
  async syncEffectiveWorkspace(): Promise<void> {
    const effective = this.workspace || await getApplicationTmpWorkspace(this.sessionId);
    this.effectiveWorkspace = effective;
    if (effective) setPathLinkWorkspace(effective);
  }

  private getOrCreateSessionToolAdapter(workspace: string, config: PureConfig, sessionId: string): ToolAdapter {
    const key = JSON.stringify([
      workspace,
      sessionId,
      config.tavilyApiKey,
      config.serperApiKey,
      config.searxngUrl,
      config.city,
      config.proxy?.enabled,
      config.proxy?.llmEnabled,
      config.proxy?.toolsEnabled,
      effectiveProxyUrl(config.proxy),
      effectiveProxyUrl(config.proxy),
      ...(config.proxy?.bypassProviders ?? []),
      config.toolBrowser,
      config.toolCmd,
      config.toolGit,
      config.toolFS,
    ]);
    if (this.sessionToolAdapter && this.sessionToolAdapterKey === key) return this.sessionToolAdapter;
    this.sessionToolAdapter = createToolAdapter(workspace, config, sessionId, this.dynamicCapabilityHooks);
    this.sessionToolAdapterKey = key;
    return this.sessionToolAdapter;
  }

  /** Compact snapshot of the current task, fed to classifyInsertion so it can
   *  judge whether a mid-run insert is related. v2 三要素（蓝图 §5.0）：同一句
   *  「预算改成 50 万」在「还没用到预算」和「已基于旧预算产出」两种情况下
   *  无法区分——判定输入必须三要素齐备：
   *  ① lastUserMessage（目标原点）② outputGist（输出到哪了）③ taskState
   *  （依据什么条件在做）。花名册节（live_branches/finished_branches）保留在
   *  三要素之外——stop_branch/covered_branch 点名靠它们，刀 F 以来从未变过。 */
  private buildInsertionContext(images?: MessageImage[]): string {
    const parts: string[] = [];
    // ① 用户上一句原话：正在跑的请求优先于 canonical（用户消息要等回合结束
    // 才落账，第一回合插话时 canonical 是空的——2026-09-27 排队事故根因）。
    // 活回合手里就有用户的原话（beginLiveTurn 存的）。
    const runningRequest = this.liveTurn?.userText?.trim();
    const lastUser = runningRequest ? null : [...this.messages].reverse().find((m) => m.role === 'user');
    const lastUserMessage = runningRequest ?? lastUser?.content ?? '';
    // ② 当前输出脉络：正在生成/执行的内容到哪了。思考窗开着 → 思考叙述尾
    // （裁决器能自己看见叙述里的错误前提，比如把 jev 当成 JEPA）；否则取最近
    // 的 assistant 输出尾（忠实脉络，不是 token 级全文）+ 在飞批次概览。
    const gistParts: string[] = [];
    if (this.interjectOrchestrator.preflightWindowActive()) {
      gistParts.push('当前状态：模型正在思考这个任务的规划、还未开始执行——此刻纠正事实或补充约束会并进请求重新思考');
      const narrationTail = this.interjectOrchestrator.preflightNarrationTailView();
      if (narrationTail) gistParts.push(`思考最新说到：……${narrationTail}`);
      if (this.interjectOrchestrator.pendingPreflightCount() > 0) {
        gistParts.push(`思考期间已并进来的补充：${this.interjectOrchestrator.pendingPreflightView().map((s) => s.text).join('；')}`);
      }
    } else {
      const lastAssistant = [...this.messages].reverse().find((m) => m.role === 'assistant' && m.content.trim());
      if (lastAssistant) gistParts.push(`输出最新说到：……${lastAssistant.content.trim().slice(-500)}`);
    }
    const inFlight = this.agentActivities.filter((item) => item.status === 'running');
    if (inFlight.length > 0) {
      gistParts.push(`当前批次：${inFlight.length} 路委派在飞（${inFlight.map((b) => b.agentName).join('、')}）`);
    }
    const outputGist = gistParts.join('\n');
    // ③ 任务状态投影：taskState 快照的轻量投影——在跑什么、依据什么条件、
    // 最近动了什么。没有任务账（未挂任务脚本）就给分支事实的兜底投影。
    parts.push(renderLiveContext({
      lastUserMessage: lastUserMessage.slice(0, 800) || '（无——回合由排程任务发起）',
      outputGist: outputGist.slice(0, 900) || '（刚起步，还没有实质产出）',
      taskStateProjection: this.projectTaskState().slice(0, 1_200),
    }));
    if (images?.length) parts.push(`（本回合含 ${images.length} 张图片）`);
    const plan = this.activeComplexPlan;
    if (plan && plan.steps.length > 0) {
      parts.push(`当前计划（第 ${Math.max(1, this.activePlanNumber)} 阶段 / 共 ${plan.steps.length} 步）`);
      for (const s of plan.steps.slice(0, 8)) {
        parts.push(`- ${(s.action ?? s.id).slice(0, 120)}`);
      }
    }
    // 委派在飞状态喂给分类器：steer 的承诺（"下个动作带上"）只有在真有
    // 下个动作时才可兑现——在飞/收尾的事实是转达 vs 排队判定的关键输入。
    if (this.agentActivities.length > 0) {
      const running = this.agentActivities.filter((item) => item.status === 'running');
      const standby = this.agentActivities.filter((item) => item.status === 'paused' || item.status === 'cancelled');
      parts.push(`并行委派：共 ${this.agentActivities.length} 个，在飞 ${running.length} 个${running.length === 0 ? '（已收齐，任务即将汇总收尾）' : ''}`);
      // 在飞支花名册（模型点名、宿主执行的地基，2026-10-10）：裁决器从这
      // 里指认「停掉那支」的确切 callId，宿主不再做任何文本匹配。id 必须
      // 原样在册——裁决器照抄，宿主照 id 执行。名字是代号、主题在任务书
      // 片段里，role 是第三条指认线索（「评审」→ code_reviewer）。
      if (running.length > 0) {
        parts.push('<live_branches>');
        for (const item of running) {
          parts.push(`- id=${item.callId} name=${item.agentName}${item.agentRole ? ` role=${item.agentRole}` : ''}${item.inputSnippet ? ` task=${item.inputSnippet.slice(0, 80)}` : ''}`);
        }
        parts.push('</live_branches>');
      }
      // 已收工支进花名册（2026-10-21 刀 F 覆盖点名）：跑完的那路同样是覆盖
      // 事实——插「必须包括X」而 X 那路已收工时，裁决器照 callId 点名、宿主
      // 核实后回「已跑完，在汇总里」。与在飞支同格式，块名区分（stop_branch
      // 只许点在飞块，covered_branch 两块都可点）。
      const finished = this.agentActivities.filter((item) => item.status === 'done');
      if (finished.length > 0) {
        parts.push('<finished_branches>');
        for (const item of finished) {
          parts.push(`- id=${item.callId} name=${item.agentName}${item.agentRole ? ` role=${item.agentRole}` : ''}${item.inputSnippet ? ` task=${item.inputSnippet.slice(0, 80)}` : ''}`);
        }
        parts.push('</finished_branches>');
      }
      // 分支级继续的判据输入：被暂停/被停的支是可续跑的候补，分类器只有
      // 看见它们存在，才能把「把 X 那支接着跑完」判成续跑（第 2 期第三刀）。
      // 名单带任务书片段——名字是代号，用户点的是主题。
      if (standby.length > 0) {
        const names = standby.map((item) => `${item.agentName}${item.inputSnippet ? `（${item.inputSnippet}）` : ''}`);
        parts.push(`已暂停/已停的支（用户点名可让它们接着跑）: ${names.join('、')}`);
      }
    }
    if (this.sessionArtifacts.length > 0) {
      parts.push(`本会话已写入文件：${this.sessionArtifacts.slice(0, 12).map((a) => a.path).join(', ')}`);
    }
    return parts.join('\n') || '（当前任务）';
  }

  /**
   * 任务状态投影（三要素之 ③ 的数据源）：有任务账（activeTaskScript）就折
   * 全量快照，投影出在跑节点 + 依附约束 + 最近副作用；没有就退化成分支事实
   * 的直读投影——投影函数永远有话可说，判定不该因账本缺席而失明。
   */
  private projectTaskState(): string {
    const lines: string[] = [];
    const script = this.activeTaskScript;
    if (script) {
      const branches = new Map(this.agentActivities.map((item) => [
        item.callId,
        (item.status === 'running' ? 'running'
          : item.status === 'paused' ? 'paused'
          : item.status === 'cancelled' ? 'aborted'
          : 'completed') as 'running' | 'paused' | 'aborted' | 'completed',
      ] as const));
      let snapshot: TaskStateSnapshot | null = null;
      try {
        snapshot = foldTaskState({ signals: script.signals, plan: script.plan, branches });
      } catch { /* 账本坏了不阻塞判定——落到下方分支直读投影 */ }
      if (snapshot) {
        const active = snapshot.nodes.filter((n) => n.state === 'running' || n.state === 'pending');
        if (active.length > 0) {
          lines.push(`在跑/待做：${active.slice(0, 6).map((n) => `${n.title}${n.state === 'running' ? '（进行中）' : ''}`).join('、')}`);
        }
        const liveConstraints = snapshot.constraints.filter((c) => c.status === 'active').slice(0, 6);
        if (liveConstraints.length > 0) {
          lines.push(`正在依据的条件：${liveConstraints.map((c) => c.text.slice(0, 60)).join('；')}`);
        }
        const recentEffects = snapshot.sideEffects.filter((e) => e.status !== 'compensated').slice(-4);
        if (recentEffects.length > 0) {
          lines.push(`最近动过的写操作：${recentEffects.map((e) => `${e.tool}${e.target ? `(${e.target.slice(0, 40)})` : ''}`).join('、')}`);
        }
        if (lines.length === 0) lines.push('任务账在册，暂无在跑节点');
        return lines.join('\n');
      }
    }
    // 兜底：分支直读（无任务脚本的会话——委派事实仍是对/改/停判定的关键输入）。
    if (this.agentActivities.length > 0) {
      lines.push(`委派：${this.agentActivities.slice(0, 6).map((item) => `${item.agentName}(${item.status === 'running' ? '在飞' : item.status === 'done' ? '已完成' : '已停'})`).join('、')}`);
    }
    return lines.join('\n') || '暂无结构化任务账';
  }

  /**
   * 副作用冻结（change 臂「已完成→冻结」）：真冻结账（TaskStateStore 的
   * sideEffects 台账挂进宿主）是后续一刀——当前宿主没有独立副作用台账，
   * 冻结语义以「中止后的重入回合不再引用旧产出」由上下文清理+重入承担。
   * 返回空数组=没有可机械冻结的条目，处置臂的收执就不会谎称冻结了几项。
   */
  private freezeSideEffects(): SideEffectEntry[] {
    return [];
  }

  /**
   * Handle a message the user typed while a turn is running (interrupt-and-
   * insert). S2 第六刀：入口、序列化链与裁决序住 InterjectOrchestrator——
   * 宿主只剩转发与 DOM 投影缝。语义注解（五类分发矩阵）见编排器模块头。
   * 对接点（插话唯一入口，契约见 interjectionPort.ts）：GUI 主输入、
   * 多会话面板（activeNow().interject）都汇到这；CLI/新通道接入只写转发。
   */
  async interject(text: string, images: MessageImage[] = [], displayText = text): Promise<void> {
    await this.interjectOrchestrator.interject(text, images, displayText);
  }

  /** 插话占位气泡的直接退场：收执占位（clarify 路径先 settle 后回显留下的
   *  那行）随引用匣摘除。ack 行机制退役后，各臂的 discard 不再有状态行可
   *  摘——只剩这个占位；引用清空，引用匣变回空匣。 */
  /** 插话待消化的回显气泡（体验刀 U3，2026-10-28）：微点挂在回显上——
   *  「已收到，等下一轮消化」的非文字信号（三声约束内：点不说话）。主线
   *  任一可见进展即摘点：THINK 边界（inline 消化点）、收执落定（stop/
   *  new_task/clarify）、旁答回注、回合终态兜底防悬挂。分支在飞的支内活动
   *  不算主线进展，不许摘——那正是微点要覆盖的等待窗口。 */
  private interjectPendingEchoes: HTMLDivElement[] = [];

  /** 摘掉全部待消化微点。幂等，空账直接返回。 */
  private settleInterjectEchoPending(): void {
    if (this.interjectPendingEchoes.length === 0) return;
    for (const el of this.interjectPendingEchoes) el.classList.remove('interject-pending');
    this.interjectPendingEchoes = [];
  }

  private discardAckRow(ack: InterjectEchoRef | null): void {
    const placeholder = ack?.receiptBubble ?? null;
    placeholder?.parentElement?.remove();
    if (ack) {
      ack.receiptBubble = null;
      ack.echo = null;
    }
  }

  /** 收执落定（呈现层契约 2026-10-28）：不再有 ack 行可顶替——收执就是一
   *  句普通助手气泡（引擎在回话），锚定在回显气泡后面；回显缺席（或已随
   *  转写滚走）退末尾追加。引用匣里已有占位（clarify 先落 / mixed 内层臂
   *  先落）就原地改写，不叠两条。text=null = 引擎沉默（receipt 缺席）：
   *  无话、不上屏，引用匣清空即可——固定话术已全废。keepPending/kind 已随
   *  状态行+微光的过渡稿机制退役（刀 B 签名收缩）。 */
  private settleAck(ref: InterjectEchoRef | null, text: string | null): void {
    // 收执或沉默落定即摘微点（U3）：宿主对插话有了可见动作。
    this.settleInterjectEchoPending();
    if (!ref) return;
    const existing = ref.receiptBubble;
    if (text === null) {
      // 沉默：可见气泡一个不留（占位在就摘掉），账不记——回放的沉默与实况一致。
      this.discardAckRow(ref);
      return;
    }
    // 架构评审 v2 A1（S1-2）— 收执进会话事件日志（远端 digest 的「这句被
    // 怎么处理了」一行）。原地改写不重复记：占位/内层臂落账时已记过一稿。
    if (!existing?.isConnected) {
      void getSessionEventSink(this.sessionId).append({
        ts: Date.now(),
        kind: 'receipt',
        actor: 'gui',
        payload: { text: capEventText(text), style: null },
      });
      const bubble = this.addBubble('assistant', '');
      bubble.textContent = text;
      linkifyPaths(bubble);
      // 锚定：回显在流里 → 收执行插在回执行正后方；否则末尾（addBubble 默认）。
      const echoRow = ref.echo?.isConnected ? ref.echo.parentElement : null;
      const row = bubble.parentElement;
      const container = echoRow?.parentElement ?? null;
      if (container && row) {
        const kids = container.children;
        const at = Array.prototype.indexOf.call(kids, echoRow);
        container.insertBefore(row, at >= 0 ? (kids[at + 1] ?? null) : null);
      }
      ref.receiptBubble = bubble;
      return;
    }
    existing.textContent = text;
    linkifyPaths(existing);
  }

  /** A1（S1-4）fold 水位：最近一次已落日志（且已进 this.messages）的
   *  turn_messages 事件 ts。快照保存时写进 foldedThrough；会话恢复时从快照
   *  读回，清空归 undefined（旧会话：保守忽略日志尾增量）。 */
  private logFoldedThrough: number | undefined;

  /** 架构评审 v2 A1（S1-2）— 委派落定进会话事件日志（subagentProgress 的
   *  onDone/onError 单点；世代护栏由调用方的 gen 检查承担）。 */
  private logDelegationSettled(a: import('../coding-agent/SubagentOrchestrator').SubagentActivity): void {
    // 账本 done 账：委派是重活（子代理几十秒起步），重复重派代价最高——
    // 记指纹（意图+参数）与结果摘要，模型动手前先翻（提示+确认，不静默跳过）。
    // 普通工具不进这本账：TaskScript 事实清单已覆盖同回合工具事实，轻工具
    // 重复执行无妨，记了反而把重活挤出素材窗口。
    this.sessionLedger = recordDone(this.sessionLedger, {
      ts: Date.now(),
      intent: `delegate:${a.agentName}`,
      args: a.inputSnippet ?? '',
      ok: a.success === true,
      summary: a.output?.trim() || a.error || '',
    });
    void getSessionEventSink(this.sessionId).append({
      ts: Date.now(),
      kind: 'delegation_settled',
      actor: 'gui',
      payload: {
        agentName: a.agentName,
        agentId: a.agentId ?? null,
        success: a.success === true,
        outcome: a.status ?? null,
        durationMs: a.durationMs ?? null,
        inputSnippet: a.inputSnippet ? capEventText(a.inputSnippet) : null,
      },
    });
  }

  /** 模型点名、宿主执行（2026-10-10 重构）：callId 由裁决器从花名册里指认
   * （或规则路径的单支集合事实），宿主只按这个确切 id 真停——不做任何自己
   * 的文本匹配（旧 stopNamedBranch 的区分词匹配/单支兜底整刀拆除，「停哪
   * 支」是理解，归模型）。状态面用编排器 branchView()（权威账）只认在飞
   * 支；id 不在飞/已结算 = 返回 null，调用方退回取消折入——宁可折叠不误
   * 杀。mode：abort = 祈使「停掉那支」（判例 13 的口径）；pause = 收掉一
   * 项「先停下」（复测案例二的口径，留的活口更大）。返回被停支的展示名。 */
  private stopBranchByCallId(callId: string, mode: 'abort' | 'pause'): string | null {
    const orchestrator = this.codingAgentRef?.subagentOrchestrator;
    if (!orchestrator) return null;
    const branch = orchestrator.branchView()
      .find((b) => b.callId === callId && (b.state === 'delegating' || b.state === 'running' || b.state === 'pausing'));
    if (!branch) return null;
    const ok = mode === 'pause' ? orchestrator.pauseBranch(callId) : orchestrator.abortBranch(callId);
    return ok ? this.branchLabel(branch.agentName, callId) : null;
  }

  /** 缺口②机械排除（2026-10-15，第 6 期四通道整体离场）：把已收工委派支在
   *  父请求的**全部装配源**里整体换掉/摘掉——① this.messages 里那路的工具
   *  结果换墓碑（后续装配从此看不见那路产出）；② 预压实窗作废；③ 会话账本
   *  done 里那笔「已做 delegate:<agent>」摘掉；④ 剧本里那条委派摘要撤掉。
   *  渲染通道（toolExec.resultText / 委派卡 agentActivities.output / 事件日志）
   *  一律不碰——剔的是引擎上下文，不是界面。返回 false = ① 里没找到那路的
   *  结果（同回合 settle 时结果还没进 this.messages，迟到/缺账），调用方按
   *  没剔处理，不预支任何「已剔除」的说法；②③④ 仍照剔（它们不依赖 ① 的
   *  命中——产出已回就该随取消离场）。 */
  private stripSettledBranchOutput(callId: string): boolean {
    // ② 预压实窗：identity+条数守卫拦不住「内容被就地改写」（数组引用与长度
    // 都没变），作废缓存让 pickHistoryMessages 自然回落到 this.messages。
    if (this.preCompactedMessages !== null) {
      this.preCompactedMessages = null;
      this.preCompactSourceMessages = null;
    }
    // ③ 会话账本 done：那笔委派的「已做」条目随产出离场。
    this.dropLedgerDelegateEntry(callId);
    // ④ 剧本委派摘要：summary 含支产出，随产出离场。
    this.recordTaskScript({ kind: 'delegationRetracted', callId });
    const hit = this.messages.find((m) => m.role === 'tool' && m.toolCallId === callId);
    if (!hit) return false;
    // 渲染通道留底（见 toolRowRenderText）：先记住原状再换墓碑。
    if (hit.content !== settledBranchCancelNote()) this.strippedBranchOriginals.set(callId, hit.content);
    hit.content = settledBranchCancelNote();
    return true;
  }

  /** 登记一路已收工支进入「离场账」（缺口②机械排除，第 6 期）：callId 是
   *  durable key，topic 是用户点名原文。登记与即时剔除解耦——同回合 settle
   *  的支此刻工具结果还没进 this.messages（见 stripSettledBranchOutput），
   *  登记让回合收尾（applyStrippedBranches）与下一轮装配兜底兑现。幂等：
   *  同一支重复点名不重复登记。 */
  private registerStrippedBranch(callId: string, topic: string): void {
    if (this.strippedBranchIds.has(callId)) return;
    this.strippedBranchIds.add(callId);
    this.strippedBranchTopics.push(topic);
  }

  /** ③ 会话账本 done 摘账：委派条目的指纹 = actionFingerprint('delegate:<agent>',
   *  inputSnippet)——与 logDelegationSettled 的记账口径同源，从 agentActivities
   *  的支视图重建（reload 后支视图仍在，指纹可复算）。 */
  private dropLedgerDelegateEntry(callId: string): void {
    const activity = this.agentActivities.find((item) => item.callId === callId);
    if (!activity) return;
    const fingerprint = actionFingerprint(`delegate:${activity.agentName}`, activity.inputSnippet ?? '');
    const done = this.sessionLedger.done.filter((entry) => entry.fingerprint !== fingerprint);
    if (done.length !== this.sessionLedger.done.length) {
      this.sessionLedger = { ...this.sessionLedger, done };
    }
  }

  /** 渲染通道专用：委派工具行落盘用的原始输出（缺口②修推断2）。被剔除的行
   *  content 已是墓碑——落盘时**绝不**回落墓碑（否则「剔除引擎上下文」把界面
   *  上的委派结果也擦掉）。原状来源：本进程剔除时留底 → reload 后从已持久化
   *  的 toolExec 回灌 → 兜底取委派卡读数 agentActivities.output（仍非墓碑）。 */
  private toolRowRenderText(callId: string | undefined, content: string): string | undefined {
    // 落盘的 tool 消息尾部带着引擎写给模型的方言通知（[reuse]/[write] 那一行）；
    // 这是要给人看、也要留底给回放的一层，只保留工具真实输出。
    const visible = stripTrailingModelNotes(content);
    if (!callId || visible !== settledBranchCancelNote()) return visible || undefined;
    // 留底是换墓碑**之前**的整段原文，尾部同样可能带着引擎写给模型的方言通知
    // （[reuse]/[write] 那一行）。回退分支不重走去尾，就等于在「界面永不显示
    // 方言原文」上开了个窄口：这行既进工具卡，也随落盘结果被持久化。委派卡
    // 读数同一口径处理。
    const original = this.strippedBranchOriginals.get(callId);
    const originalVisible = original === undefined ? undefined : stripTrailingModelNotes(original);
    if (originalVisible !== undefined && originalVisible !== settledBranchCancelNote()) {
      return originalVisible || undefined;
    }
    const branch = this.agentActivities.find((item) => item.callId === callId);
    return branch?.output ? stripTrailingModelNotes(branch.output) || undefined : undefined;
  }

  /** 回合收尾/下一轮装配的补剔（缺口②）：this.messages 是**回合级**重建的
   *  （只在 Completed/Interrupted 事件 merge），同回合 settle 的支在取消那一刻
   *  工具结果还没进 this.messages——stripSettledBranchOutput 落空，登记照在。
   *  merge 之后本方法按 strippedBranchIds 扫一遍，把本回合才进账的那路结果换
   *  墓碑（幂等）。迟到/缺账时用登记的点名原文做二次匹配（复用 1a 区分词匹配
   *  器：只认区分性命中，打平不剔）。空集短路——绝大多数回合零开销。 */
  private applyStrippedBranches(messages: Message[]): void {
    if (this.strippedBranchIds.size === 0) return;
    // 装配期二次匹配：支视图里已收工、但取消当时还没上榜（迟到）的支，用点名
    // 原文重放到当前已收工面上——同一匹配器、同一保守纪律（打平/认不出不剔）。
    if (this.strippedBranchTopics.length > 0) {
      const candidates = this.agentActivities
        .filter((item) => item.status === 'done')
        .map((item) => ({ callId: item.callId, name: item.agentName, role: item.agentRole, snippet: item.inputSnippet }));
      for (const topic of this.strippedBranchTopics) {
        const matched = matchInFlightBranch(topic, candidates);
        if (matched) this.registerStrippedBranch(matched.callId, topic);
      }
    }
    for (const message of messages) {
      if (message.role !== 'tool' || !message.toolCallId) continue;
      if (!this.strippedBranchIds.has(message.toolCallId)) continue;
      if (message.content === settledBranchCancelNote()) continue;
      this.strippedBranchOriginals.set(message.toolCallId, message.content);
      message.content = settledBranchCancelNote();
    }
  }

  /** 收执里引用支名时带上同任务第几号（researcher·2号）：同名多支时裸的
   * 「researcher」指不清是哪一支，用户对不上号。只此一支时保持裸名——
   * 「researcher」本来就清楚，别添噪音。 */
  private branchLabel(name: string, callId: string): string {
    const sameName = this.agentActivities.filter((item) => item.agentName === name);
    if (sameName.length <= 1) return name;
    const no = sameName.find((item) => item.callId === callId)?.instanceNo;
    return no ? `${name}·${no}号` : name;
  }

  /** 插话重构 — hand a remark to the RUNNING turn via the steering channel:
   * the engine drains it at the next THINK boundary and reconciles it in
   * stride. No abort, no replan, no queue — a nudge should steer, not
   * restart. The user prompt carries a light frame (2026-09-24 插话协议案例集):
   * the model sees a bare mid-transcript user line and could read it as a new
   * turn's instruction — the frame marks it as a steer and points at the
   * <insertion_protocol> rules so the reconciliation follows the protocol
   * (smallest action, state what changed/stays, never discard finished work).
   * 1a 定向投递：target='parent' 走父引擎；委派在飞时是 'all'（广播）或点名
   * 某一支（直达，其余照跑）。收执（2026-10-28 刀 2）：只转达裁决器现场写
   * 的 receipt，缺席沉默——话去了哪由转向通道的框架文本对模型交代。 */
  private steerRunningTurn(text: string, images: MessageImage[], ack: InterjectEchoRef | null, target: SteerTarget, cancel: boolean, receipt?: string): void {
    this.interjectEpoch++; // 插话纪元 +1（修复账作废条件，见字段注释）
    this.steerBus.enqueue({
      message: {
        role: 'user',
        // 取消型插话用专用框架（2026-09-26 用户反馈）：通用框架的「选最小
        // 动作，手头的活继续」会把取消引导成"计划照旧"——模型照数三支，
        // 叙述与闸的实际拦截自相矛盾（收执说不会派、计划书里三支全名）。
        // 框架直接教它：计划当场缩，说话只数会派的支，弃掉的方向点名交代。
        // （框架文本在 insertionMessaging.steerFrameText——三处取消口径的
        // 单一事实来源，一致性测试锁着。）
        content: steerFrameText(text, cancel),
        images,
      },
      target,
      displayText: text,
      images,
    });
    // 现场收执（2026-10-28 框架改革刀 2）：裁决器判的那一刻就在现场，它写
    // 的收执点名插话里的实际对象——唯一来源。2026-10-27 真机复验已废固定口
    // 径三族（独立于语境的模板句按构照就是错的）；steerFallbackReceipt 兜底
    // 随刀 2 整摘：receipt 缺席 = 沉默（引用匣清空、不上屏），插话已作为
    // 框架文本投进转向通道，机制状态不缺呈现。
    this.settleAck(ack, receipt?.trim() || null);
  }

  /** 计划必须是当着用户想出来的（2026-09-26 用户定调）：一次流式 LLM 调用，
   * 思考直接进对话气泡——形状由模型自己定（提示词不给提纲）——讲完从同一条
   * 回复末尾解析 ```json 步骤清单。返回 null = 什么都没落地（调用方安静兜底，
   * 绝不弹失败噪音：上一代 LLM 预分析就死在这上面）；返回无 plan 的 narration
   * = 思考可见但步骤没解析成（调用方不再放假卡，以思考为指引）。
   * 死空气回归（2026-09-26 用户报「改坏了」）的两处对策：走关暗思考的规划
   * 适配器 this.planLlm（GLM 上首字 97.7s→1.4s）；气泡懒创建 + streaming
   * 光标，第一个可见字落屏才收思考卡（onFirstVisible，方法收尾兜底再收一次）
   * ——安静期的等待由思考卡顶着，绝不出现没人说话的空档。 */
  private async planByThinking(
    chatEl: HTMLElement,
    userText: string,
    userImages: MessageImage[],
    projectBuild: boolean,
    onFirstVisible?: () => void,
    register: WorkOrderRegister = 'production',
    /** 工作区实测快照（目录 + 点名文件头部 + 项目命令）与路径存在性判定。
     *  缺席 = 无工作区/读取失败：提示词改用「没有证据」的诚实措辞，解析也
     *  不做路径核对——宁可不核对，也不把「没扫到」谎报成「不存在」。 */
    evidence?: PlanEvidenceBundle,
  ): Promise<{ narration: string; plan: Plan | null; restarted?: true } | null> {
    const llm = this.planLlm ?? this.turnLlm;
    if (!llm) return null;
    const { system, user } = buildPlanThinkingPrompt(userText, { projectBuild, hasImages: userImages.length > 0, register, evidence: evidence?.text });
    const request: import('../shared/types').Message[] = [
      { role: 'system', content: system },
      { role: 'user', content: user, images: userImages },
    ];
    // 独立的超时与中止转发：用户点「停止」立刻掐断；掐断后手里有什么算什么，
    // 判断全在收尾——这一层绝不冒噪音。preflightAbort 挂给吸收分支：原思考
    // 在飞时插话要推倒重想掐的就是这一条流；重想在飞时攒批不掐（刀 3.1），
    // 由收尾的暂存检查作废本轮。每轮新思考开局都清掉上一轮的重启请求
    // ——请求只对它打断的那条流有效，残留会把这个新 AbortController 的
    // 超时/中止误认成重启。（在飞把手与重启请求、叙述尾寄存在编排器——
    // S2 第六刀：吸收分支的置位面在那边。）
    const ac = new AbortController();
    this.interjectOrchestrator.beginPreflightThought(ac);
    const forwardAbort = (): void => ac.abort();
    this.abortController?.signal.addEventListener('abort', forwardAbort, { once: true });
    const timer = setTimeout(forwardAbort, PLAN_THINKING_TIMEOUT_MS);
    // 气泡懒创建：第一个可见字到了才落，落时带 streaming 光标并收思考卡。
    // onFirstVisible 即调用方的 removeThinkingCard（幂等）：首字收一次，此后
    // 每个内容块再收一次——顺路吃掉静看门狗在叙述中途弹的「正在思考下一步…」
    // 空档卡（叙述气泡本身就是活的指示器，空档卡在它旁边纯属噪音）；方法收尾
    // 再兜一次，有字没字都由这里收口。
    let bubble: HTMLElement | null = null;
    const reveal = (): void => { onFirstVisible?.(); };
    let full = '';
    try {
      for await (const chunk of llm.stream(request, [], ac.signal)) {
        if (this.abortController?.signal.aborted) break;
        if (ac.signal.aborted && this.interjectOrchestrator.wasPreflightRestarted() && !this.abortController?.signal.aborted) {
          // 推倒重想：不是用户的停（回合信号没断），是吸收分支要重开构图掐的。
          // 已想出的内容整体作废——气泡一并收走（它的叙述建立在旧构图上，
          // 留着就是假账）——send() 用并账后的请求重开一轮。
          this.interjectOrchestrator.clearPreflightRestart();
          bubble?.remove();
          bubble = null;
          full = '';
          break;
        }
        if (chunk.type === 'content' && chunk.content) {
          full += chunk.content;
          this.lastStreamActivityAt = Date.now();
          // 裸 JSON 抑制（2026-10-11 真机）：弱模型不守围栏约定、直接以计划
          // JSON 开场时，一个字都不上屏——liveNarrationPortion 只防得了带
          // 围栏的，防不了没围栏的。两层闸：以 { 开场先按疑似处理不建气泡
          // （"reasoning"/"steps" 记号没凑齐前不闪字），记号凑齐转确认抑制；
          // 抑制期思考卡保持活着（首字未落屏，onFirstVisible 不触发）。收尾
          // 由 splitNarrationAndPlan 的裸 JSON 支路转交解析通道出计划卡；
          // 解出来真是散文（{ 开头的正常叙述）时由收尾补上屏。
          const bareJson = isBarePlanJson(full);
          const maybeBareJson = !bareJson && full.trimStart().startsWith('{');
          const live = bareJson || maybeBareJson ? '' : liveNarrationPortion(full);
          // 叙述尾实时保鲜：插话裁决的时机证据（见编排器 preflightNarrationTail 注）。
          this.interjectOrchestrator.setPreflightNarrationTail(live.trim().slice(-400));
          if (!bubble && live.trim()) {
            bubble = this.addBubble('assistant', '');
            bubble.classList.add('streaming');
          }
          if (bubble) {
            bubble.textContent = live;
            this.scrollUi(chatEl);
            reveal();
          }
        } else if (chunk.type === 'done') {
          break;
        }
      }
    } catch {
      // 超时/网络/中止：静默落到底部判定，一个字的噪音都不冒。
    } finally {
      clearTimeout(timer);
      this.abortController?.signal.removeEventListener('abort', forwardAbort);
      this.interjectOrchestrator.endPreflightThought();
      reveal();
    }
    const { narration, planText } = splitNarrationAndPlan(full);
    const narrationText = narration.trim();
    if (this.abortController?.signal.aborted) {
      // 用户主动停：叙述留在屏幕上（真实产出的记录），但不进上下文、不进持久化。
      if (bubble && narrationText) {
        bubble.textContent = narrationText;
        bubble.classList.remove('streaming');
      } else bubble?.remove();
      return null;
    }
    if (ac.signal.aborted && this.interjectOrchestrator.wasPreflightRestarted()) {
      // 循环后兜底：重启请求落在流刚收尾的缝里（最后一块之后、返回之前），
      // 循环内没机会吃掉。同样整体作废，气泡收走，restart 哨兵让 send() 重开。
      this.interjectOrchestrator.clearPreflightRestart();
      bubble?.remove();
      return { narration: '', plan: null, restarted: true };
    }
    if (this.interjectOrchestrator.pendingPreflightCount() > 0) {
      // 刀 3.1 事件驱动攒批：补充落在这一轮在飞期间（重想在飞只入暂存不掐
      // 流）——本轮请求不带它们，产出建立在旧构图上，整体作废（同重启缝
      // 一路：气泡收走），restart 哨兵让 send() 并账重开一轮一次带上全部。
      bubble?.remove();
      return { narration: '', plan: null, restarted: true };
    }
    let plan: Plan | null = null;
    if (planText.trim()) {
      // 路径核对在解析时做（2026-11-17 规划落地刀）：模型编出来的路径在这里
      // 就被点名，而不是等执行到那一步才报错——那时用户已经批过一张错卡。
      const parsed = parsePlanJsonWithMeta(
        planText,
        register,
        evidence?.pathExists ? { pathExists: evidence.pathExists } : undefined,
      );
      if (isUsablePlan(parsed.plan)) plan = parsed.plan;
    }
    if (!narrationText && !plan) {
      bubble?.remove();
      return null;
    }
    if (bubble) {
      if (narrationText) {
        bubble.textContent = narrationText;
        bubble.classList.remove('streaming');
        this.scrollUi(chatEl);
      } else {
        bubble.remove();
      }
    } else if (narrationText) {
      // 裸 JSON 抑制期没建过气泡：解出来真是散文叙述（不是计划 JSON），
      // 这里补上屏——抑制不能把用户的思考吞掉。
      bubble = this.addBubble('assistant', narrationText);
      this.scrollUi(chatEl);
    }
    return { narration: narrationText, plan };
  }

  /** 插话重构 — answer a mid-run question out-of-band: one LLM call with the
   * current task snapshot (cheap REFLECT-phase adapter when 9.2 routing is
   * on). The running turn is never touched — no abort, no replan. 1b question
   * 入账（对话智能升格）：问答对折进运行回合的下个 THINK 边界（internal 消
   * 息），最终汇总与旁答口径不再打架。呈现层契约（2026-10-28）：答案就是一
   * 条普通助手气泡——无「边干边答」前缀、无标签；失败改沉默，只走账本回注。 */
  private async answerMidrunQuestion(text: string, images: MessageImage[]): Promise<void> {
    let answer = '';
    // 选档：优先本回合的 REFLECT 相位适配器（便宜快模型，旁答是总结类零活）；
    // 相位路由关着时退回本回合主模型，再退全局兜底。
    const llm = this.turnAuxLightSupported
      ? (this.turnLlmFor?.('REFLECT') ?? this.turnPhaseLlm ?? this.turnLlm)
      : undefined;
    if (llm) {
      // 时间事实由引擎机械注入（钟表算术豁免类，「现在几点」零工具直答）；
      // 本地时区，每次调用现取。
      const now = new Date();
      const system = `The user asked you something WHILE you are mid-task. Answer now, briefly and like a colleague who keeps working while talking: 2-4 sentences of plain flowing text in the user's language, no lists, no headings, no promises beyond what the current state supports. Current local time: ${now.toLocaleString()}. Here is where the task stands:
<current_task>
${this.buildInsertionContext(images).slice(0, 3_200)}
</current_task>`;
      const request: import('../shared/types').Message[] = [
        { role: 'system', content: system },
        { role: 'user', content: text, images },
      ];
      try {
        const response = await llm.complete(request, [], this.abortController?.signal);
        this.recordAuxUsage('sideAnswer', response.usage);
        answer = response.content?.trim() ?? '';
      } catch {
        this.recordAuxUsage('sideAnswer', undefined);
        answer = '';
      }
    }
    if (this.abortController?.signal?.aborted) return; // 回合正被叫停——账随止损走
    if (answer) {
      // 普通助手气泡：旁答的回答就是回答本身，不带任何机制标记。
      const bubble = this.addBubble('assistant', '');
      bubble.textContent = answer;
      this.settleInterjectEchoPending(); // 旁答回注 = 已答（U3 摘点）
      this.recordSideAnswer(text, answer);
      // 账本 asked 账：旁答的问答对确定无疑，入账即回填。steerBus 的 internal
      // 消息只在当前回合存活，账本才跨回合跨重启——用户再问同一件事，翻账即答。
      const asked = recordAsked(this.sessionLedger, { ts: Date.now(), question: text, source: 'sideAnswer' });
      this.sessionLedger = recordAnswer(asked, asked.asked.at(-1)!.fingerprint, answer, Date.now());
    } else {
      // 旁答失败 = 沉默：对话流里不出「没答上」的机制气泡，原话与空答案走
      // 账本回注，收尾模型统一作答（插话不丢由回注机制兜底）。
      this.recordSideAnswer(text, '');
      this.settleInterjectEchoPending(); // 兜底回注已接手（U3 摘点）
      // 没答上：只记问题（settled=false）——没有答案的条目不进素材，零误导。
      this.sessionLedger = recordAsked(this.sessionLedger, { ts: Date.now(), question: text, source: 'sideAnswer' });
    }
  }

  /** 1b question 入账 — 把问答对（answer 为空 = 没答上）作为 internal 消息
   * 折进运行回合：模型下个边界读到，最终输出与旁答口径一致。displayText 的
   * 区分兜底在收尾派发（RoundClosePlane.dispatch）：答上的记录回合就结束了 = 账已清，残留即弃；
   * 没答上的把问题原话重入（「收尾时统一答」的承诺必须兑现）。 */
  private recordSideAnswer(question: string, answer: string): void {
    this.interjectEpoch++; // 插话纪元 +1（修复账作废条件，见字段注释）
    // 机制事实一行（呈现层契约 2026-10-28）：只陈述发生了什么，不示范措辞、
    // 不布置口径——怎么承接是模型自己的事。
    const content = answer
      ? `【旁答回注】用户插话「${question}」已旁答：「${answer}」，知悉即可。`
      : `【旁答回注】用户插话「${question}」未答上，收尾时把这个问题答了。`;
    this.steerBus.enqueue({
      message: { role: 'user', content, internal: true },
      target: this.hasDelegationInFlight() ? 'all' : 'parent',
      displayText: answer ? '' : question,
    });
  }

  /** 置信门的「问」在这里落地：分类器对一句破坏性插话（三值契约下只剩整树
   * 停）明确报告了没把握时，不赌，把疑问一句话问出来。手头的活照跑；用户的
   * 回答作为新插话重新分类。同事拿不准你会问「你是要全停？还是先继续？」
   * ——而不是先拆了再说。ask 是旁路一次 LLM 调用（秒级）；问题气泡直接接管
   * 对话（呈现层契约：无占位系统话）。 */
  private async askMidrunClarification(decision: DynamicInsertionDecision, text: string, images: MessageImage[], ack: InterjectEchoRef | null): Promise<void> {
    const llm = this.turnPhaseLlm ?? this.turnLlm;
    // 三值契约下置信门只对 action:stop 降级（gatedFrom 恒 'stop'）——问询
    // 语义只有「要停吗」一种。
    const gatedFrom: 'stop' = 'stop';
    const reading = '把当前任务停掉';
    const fallback = `先不动手——你是想${reading}吗？还是我理解偏了，说一声我就照办。手头的活先照旧。`;
    let question = '';
    if (llm) {
      const system = `The user typed something WHILE you are mid-task, and the router is genuinely unsure what they want. Its best reading: "${reading}" (confidence ${Math.round(decision.confidence * 100)}%). Ask ONE short confirming question in the user's language: name your best reading and ask them to confirm or correct it. Like a colleague who keeps working while asking — no apology, no filler, 1-2 sentences, no lists. Here is where the task stands:
<current_task>
${this.buildInsertionContext(images).slice(0, 2_000)}
</current_task>`;
      const request: import('../shared/types').Message[] = [
        { role: 'system', content: system },
        { role: 'user', content: text, images },
      ];
      try {
        question = (await llm.complete(request, [], this.abortController?.signal)).content?.trim() ?? '';
      } catch {
        // 问询失败就用模板问——问题必须落到用户面前，静默等于赌了一把。
      }
    }
    // 引用匣退场（问题气泡接管对话；匣里本就无占位——呈现层契约）。
    this.discardAckRow(ack);
    const bubble = this.addBubble('assistant', '');
    const shown = question || fallback;
    bubble.textContent = shown;
    // 澄清问入账（settled=false）：挂上句柄等用户回应。句柄只等一次——
    // logDecision 无论方向是否同族都消费掉它，误回收比不回收更糟。
    const asked = recordAsked(this.sessionLedger, { ts: Date.now(), question: shown, source: 'clarification' });
    this.sessionLedger = asked;
    this.pendingClarification = { fingerprint: asked.asked.at(-1)!.fingerprint, gatedFrom, ts: Date.now() };
  }

  /** Queue an UNRELATED insert and make sure something will dispatch it. The
   * send() finally schedules the deferred dispatch only for turns that end
   * AFTER this point — a classification that lands after the turn already
   * finished (LLM judges can take seconds) would otherwise leave the queued
   * task or a RELATED insert frozen until the user's NEXT turn completed. */
  private queueInterjectTask(text: string, images: MessageImage[], displayText: string, priority?: number): void {
    this.interjectEpoch++; // 插话纪元 +1（修复账作废条件，见字段注释）
    // 交接框架（2026-10-21 刀 C）：入队时就框架化引擎文本——重入时模型收到
    // 「这是排队到的用户话+结合现场消化」的交接，屏幕（displayText）与队列卡
    // 显示的仍是原话。快照存的是框架化文本，恢复后重入同样带语境。
    this.roundClose.queueTask({ text: queuedHandoffText(text), images, displayText, ts: Date.now(), priority });
    if (!this.isStreaming()) this.roundClose.scheduleDispatch();
  }

  /** 回合收尾还有活没派：待办账、押账插话、残留 steer、折入账、待续跑
   *  凭据、自动续跑链——前五笔在收尾派发（roundClose.dispatch，40ms 定时器）
   *  里被消费并重入/派发。冷会话回收的否决依据（审计批 4① 评审 P1）：此刻
   *  逐出，dispatch 照跑在被逐 controller 上，LLM 调用、工具执行、写盘全在
   *  脱离 DOM 的宿主里进行——僵尸回合，插话「被记得执行而非忘掉」的主轴被
   *  打破。续跑链是第六笔（评审批 4 终审）：1.2s 回合间隙在飞时逐出，
   *  forgetSession 的 cancel 递增 token 掐断定时器，N/20 轮的计划半途静默
   *  停摆；fire 后交棒给 streaming 否决，链终了账自然清空。 */
  hasPendingCloseWork(): boolean {
    return this.roundClose.queueView().length > 0
      || this.roundClose.hasHeldInsert()
      // internal 且无原话的是已答上的旁答记录，dispatch 会按账弃，不算活。
      || this.steerBus.entries().some((entry) => !entry.message.internal || entry.displayText)
      // 折入账：dispatch 的收尾核验（folds.settle）把没被照办的转排队重入。
      || this.folds.entries().length > 0
      // 分支级继续凭据：dispatch 的兜底（settleResumesFallback）转排队重入。
      || this.delegationControl.pendingResumesView().length > 0
      // 自动续跑链在间隙窗口：pending 只盖住 1.2s 定时器，fire 后 send 拉起
      // streaming，由 streaming 否决接棒——两段无缝，链终了即恢复可逐。
      || this.autoContinue.pending;
  }

  /** 落盘是否在飞（审计批 4① 评审 P2）：写盘窗口内逐出，冷恢复读到旧快照。 */
  isPersisting(): boolean {
    return this.persistDepth > 0;
  }

  /** 落盘全部落定的一拍（深度归零时触发）：回收的补收点。 */
  onPersistSettled(cb: () => void): void {
    this.persistSettledCb = cb;
  }

  // 待办队列卡已随呈现层契约退役（2026-10-28）：对话流不出现机制卡，排队
  // 事实由回显气泡 + 收尾模型自然话表达；账与派发仍在 RoundClosePlane，
  // 语义零变化（快照账恢复见 loadFromStorage，公开面 hasPendingCloseWork）。

  /** 把定了时刻的插话交给能定时的那一层（main.ts 的持久化队列）。返回 true
   *  = 已接管，现在什么都不做。没有宿主队列（CLI / 单测）时返回 false，调用方
   * 按原有目的地处理——话一定会跑到，只是按"当前任务之后"而不是指定时刻。 */
  private deferTimedInsert(timing: InputTiming, text: string, images: MessageImage[], displayText: string): boolean {
    const at = timing.at;
    if (!at || !timedInputSink) return false;
    if (!timedInputSink({ text, images, displayText, at, timingText: timing.text })) return false;
    this.addBubble('user', displayText, images);
    const preview = text.length > 60 ? `${text.slice(0, 60)}…` : text;
    this.addStatusBubble(`已排期：${describeTiming(timing)}执行「${preview}」，当前任务不受影响。`, false, false, 'info');
    return true;
  }

  /** 阶段判据：还有在飞的并行委派吗（agentActivities 首见即入列，
   * 终态只改 status——有 running 就说明委派还没收齐）。 */
  private hasDelegationInFlight(): boolean {
    return this.agentActivities.some((item) => item.status === 'running');
  }

  /** 阶段感知：把插话折入当前任务的汇合轮。用户原话照常上屏（气泡）。
   * mechanical=true（scope 追加）：汇合边界直接把这项跑完、把结果喂给汇总
   * 轮——顺序由机制保证；mechanical=false（steer 类）：注入强框架指令。
   * 两者收尾都核验，没兑现就转排队兜底，话绝不丢。 */
  private foldInScopeAddition(text: string, images: MessageImage[], displayText: string, mechanical: boolean, ack: InterjectEchoRef | null, cancels: boolean, receipt?: string): void {
    this.interjectEpoch++; // 插话纪元 +1（修复账作废条件，见字段注释）
    const bubble = this.addBubble('user', displayText, images);
    // 回显登记进引用匣：后续 settleAck 的收执气泡锚在它后面（用户原话在前）。
    if (ack) ack.echo = bubble;
    this.folds.add(text, images, displayText, mechanical, cancels);
    // 早派（刀 2.2 早派版，2026-10-10）：在飞期间挂号的机械追加当场由宿主
    // 直接派出，与在飞支并行——不再等汇合轮串行补跑。只认追加型：取消/
    // 指令型是给模型的框架不是活，照旧走汇合路由。早派不成（无编排器/
    // 无末位角色）静默回落原路由，收执口径随之不撒谎。
    const earlyDispatched = mechanical && !cancels && this.dispatchFoldImmediately(text, images);
    // 取消型折入（2026-09-24 取消案例）：框架必须说"拿掉"，绝不能沿用追加
    // 口径——案例里用户收掉一项，回执却说"先补这项"，与意图正好相反。
    // 收执（刀 A2 收口）：裁决器现场写的 receipt 是唯一来源；缺席（含早派
    // 成功、点名停支没停成）一律沉默——机制状态由活动面板呈现，模型的
    // 下一动作被框架告知事实后自然带出（cancelFoldUnmatchedReceipt 已退）。
    this.settleAck(ack, earlyDispatched ? null : (receipt?.trim() || null));
  }

  /** 早派（刀 2.2 早派版，2026-10-10）：委派在飞时挂号进来的机械追加，宿主
   *  当场直接派出与其余几路并行。原路径的等待是「最慢原支收齐 → 汇合轮再
   *  派追加 → 再等它跑完」，早派把追加的执行与在飞支重叠，汇合等待变成
   *  max(最慢原支, 追加)。产出报告落地进 earlyFoldDispatches，由父边界
   *  （prepareFoldDelivery）注入；兑现回写与汇合路由同账
   *  （markMechanicallyDone，早派支不走引擎批次、ToolResult 事件不会来，
   *  记账由这里的完成回调补上）。 */
  private dispatchFoldImmediately(text: string, images: MessageImage[]): boolean {
    if (!this.hasDelegationInFlight()) return false;
    const orchestrator = this.codingAgentRef?.subagentOrchestrator;
    if (!orchestrator) return false;
    const role = this.agentActivities[this.agentActivities.length - 1]?.agentName;
    if (!role) return false;
    const callId = `foldin_${Date.now()}_early${this.earlyFoldDispatchSeq++}`;
    const claimed = this.folds.claimImmediate({ activityCount: this.agentActivities.length, syntheticCallId: callId });
    if (!claimed) return false;
    // 任务书与汇合路由同口径：子代理没有对话上下文，必须带上主任务原文，
    // 并约束它只补追加项、口径对齐（2026-09-22 实测跑成爱奇艺开放平台文档）。
    const brief = `用户的主任务：「${this.activeTurnUserText}」。任务进行中用户追加了新要求：${text}。请只针对这项追加内容完成工作，口径与主任务其他部分一致（如调研需给出时间范围、来源、关键事实与遗留风险），不要重复主任务已覆盖的其他对象。`;
    const call: ToolCall = { id: callId, index: 0, function: { name: role, arguments: JSON.stringify({ prompt: brief }) } };
    const record: {
      callId: string;
      role: string;
      foldText: string;
      images: MessageImage[];
      promise: Promise<void>;
      report?: { ok: boolean; output: string };
    } = { callId, role, foldText: text, images, promise: Promise.resolve() };
    record.promise = (async () => {
      try {
        const result = await orchestrator.execute(call, this.abortController?.signal);
        if (result.success) this.folds.markMechanicallyDone(callId);
        // 产出文本提取与宿主侧 execute 的既有消费方同形（result.result 是
        // 子代理结果对象，文本在 output/finalOutput；字符串形状兼容）。
        const inner: unknown = result.result;
        const output = typeof inner === 'string'
          ? inner
          : ((inner as { output?: string; finalOutput?: string } | null)?.output
            ?? (inner as { finalOutput?: string } | null)?.finalOutput
            ?? '');
        record.report = {
          ok: result.success === true,
          output: output.length > 40_000 ? `${output.slice(0, 40_000)}…（后文截断）` : output,
        };
      } catch (error) {
        record.report = { ok: false, output: error instanceof Error ? error.message : String(error) };
      }
    })();
    this.earlyFoldDispatches.push(record);
    return true;
  }

  /** 早派 hold（刀 2.2）：汇合边界等所有在途早派支落地。join 的等待从
   *  「最慢原支 + 追加串行」变成「max(最慢原支, 追加)」；中断/异常都会落
   *  report，hold 不会挂死。 */
  private async awaitEarlyDispatches(): Promise<void> {
    while (this.earlyFoldDispatches.some((r) => !r.report)) {
      await Promise.all(this.earlyFoldDispatches.filter((r) => !r.report).map((r) => r.promise));
    }
  }

  /** 引擎侧的折入指令：命令式框架，把"别光汇总"说死——模型在汇合轮看到
   * 的不是一句转达，而是排定的追加委派。下一刀（P2 fold 退役）随折入链
   * 整体退役，本刀只标注不拆除——编排器/收尾派发还在消费。 */
  private foldInInstruction(text: string): string {
    return foldInInstructionShared(text);
  }

  /** 取消型折入的汇合轮框架（2026-09-24 取消案例）：与追加框架反着说死——
   * 不许为它派新委派、部分产出不算结论不进汇总；幸存分支照常合并，取消
   * 用一句话入账。没有这个框架，取消在汇合轮会被追加口径（"派出去做完…
   * 覆盖所有对象"）反向执行。 */
  private cancelFoldInstruction(text: string): string {
    return cancelFoldInstructionShared(text);
  }

  /** 折入没被照办时的兜底口径（转排队后作为新指令重入）。文本在
   *  insertionMessaging.foldInFollowUpText（一致性测试锁着）。下一刀（P2
   *  fold 退役）随折入链整体退役，本刀只标注不拆除——roundClose 收尾核验
   *  还在消费。 */
  private foldInFollowUpText(text: string): string {
    return foldInFollowUpTextShared(text);
  }

  /** 收尾核验折入 / 续跑兜底 / 回合收尾派发序已迁 RoundClosePlane（S2 第五
   * 刀）：裁决序与待办账住 plane，roundClose 字段的依赖缝回接折入残差转
   * 排队与续跑兜底。 */

  /** 11.2 — how a path-repair note puts the original draft back in the
   *  composer. This controller does not own the composer; the shell (main.ts)
   *  registers it via SessionChatManager.onRestoreDraft. */
  onRestoreDraft(fn: (text: string) => void): void {
    this.restoreDraftHandler = fn;
  }

  // ── 回复版本（重新生成 + ‹n/m› 切换）────────────────────────────────
  // 账本只挂最后一个用户回合（变体只在「它是最后一轮」时产生）；切换 =
  // messages 尾段替换 + 全量落盘，重放由宿主（main.ts）在
  // onTurnVariantsChanged 里编排。

  /** 切换条数据：最后回合的变体组形状；没有可用组（无历史/流式中）返回
   *  null。挂靠校验在这里做——恢复时装 messages 的时序比 loadFromStorage
   *  晚，就地比对不了。 */
  getTurnVariantInfo(): { count: number; active: number } | null {
    if (this.streaming) return null;
    const group = this.turnVariants;
    if (!group || group.variants.length < 1) return null;
    if (!groupAnchoredToTurn(group, this.messages)) return null;
    return { count: group.variants.length, active: group.active };
  }

  /** 最后一问的可见文本（stripUserTurnContext 后，与重放/回填口径一致）
   *  ——编辑按钮取它回填输入框。 */
  getLastUserTurnText(): string | null {
    const start = lastUserTurnStart(this.messages);
    if (start === null) return null;
    return stripUserTurnContext(this.messages[start].content);
  }

  /** 变体账的入册/挂靠共用件：现有组不锚当前回合就弃旧开新（当前显示版
   *  占第 0 槽）；锚着就去重入册并指 active。重跑出来的「新版」槽位由落
   *  盘时的 syncTurnVariantsWithMessages 追加——不在这里预占，否则落定
   *  回写会覆盖掉刚入册的旧版。 */
  private adoptTurnVariantLedger(slice: Message[]): void {
    const fingerprint = variantFingerprint(slice);
    if (!this.turnVariants || !groupAnchoredToTurn(this.turnVariants, this.messages)) {
      this.turnVariants = { variants: [{ messages: slice, fingerprint }], active: 0 };
      return;
    }
    let position = this.turnVariants.variants.findIndex((v) => v.fingerprint === fingerprint);
    if (position === -1) {
      this.turnVariants.variants.push({ messages: slice, fingerprint });
      position = this.turnVariants.variants.length - 1;
      while (this.turnVariants.variants.length > TURN_VARIANT_CAP) this.turnVariants.variants.shift();
    }
    this.turnVariants.active = position;
  }

  /** 重新生成最后一个用户回合的回复：当前回复入变体账，messages 截断到
   *  回合起点后按原输入重跑（skipUserPersist——user_input 与用户气泡都
   *  已在账上/屏上，不重来）。新回复落定后成为最新变体。 */
  async regenerateLastTurn(): Promise<void> {
    if (this.streaming) return;
    const start = lastUserTurnStart(this.messages);
    if (start === null) return;
    const userMessage = this.messages[start];
    this.adoptTurnVariantLedger(this.messages.slice(start));
    // 截断 + 清屏：最后一个用户气泡之后的 DOM（旧回复、工具卡、状态行）
    // 全部让位，重跑的流式输出从同一位置长回来。
    this.messages = this.messages.slice(0, start);
    // 被剪的回合可能正攥着历史里最近一次全量世界状态拷贝——reset 让重发
    // 回合回退全量渲染，指针不悬空引用一段已不存在的「earlier copy」。
    this.worldState.reset();
    this.pruneTranscriptAfterLastUserBubble();
    this.onTurnVariantsChanged?.('regenerated');
    await this.send(
      userMessage.content,
      userMessage.images ?? [],
      userMessage.content,
      false,
      userMessage.attachments ?? [],
      undefined,
      [],
      { skipUserPersist: true },
    );
  }

  /** 编辑最后一问并重发：旧回合（原问+原回复）入变体账，截断后把编辑后
   *  的文本当**新输入**发出——skipUserPersist 为 false，user_input 照记
   *  （编辑是说了一句新话，与重新生成不同）。原 images/attachments 随行；
   *  落定后新回合成为最新变体，‹n/m› 可切回旧问旧答。 */
  async editLastTurn(newText: string): Promise<void> {
    if (this.streaming) return;
    const start = lastUserTurnStart(this.messages);
    if (start === null) return;
    const userMessage = this.messages[start];
    this.adoptTurnVariantLedger(this.messages.slice(start));
    this.messages = this.messages.slice(0, start);
    // 同 regenerate：剪掉的回合可能攥着最近一次全量世界状态拷贝，reset 防
    // 指针悬空（评审 F4）。
    this.worldState.reset();
    // 截断即刻落盘：磁盘立刻与新链一致（旧实现等新回合落定才写，中途崩
    // 溃会把已被上下文淘汰的旧回合恢复回来）。变体账此时锚着被删回合，
    // sync 在落盘路径里锚不上、不会误追加。
    await this.persistSession(this.messages, new Map(), []);
    // 原句气泡连同自身一起让位：屏上只留编辑后的新句，不再出现旧句+
    // 新句连续两句。
    this.pruneThroughLastUserBubble();
    this.onTurnVariantsChanged?.('regenerated');
    await this.send(newText, userMessage.images ?? [], newText, false, userMessage.attachments ?? []);
  }

  /** 切到最后回合的第 index 个变体：messages 尾段换上目标变体的切片
   *  （当前显示本就在自己的槽位里，无回写必要——尾段切片不受 limit 裁
   *  剪影响，fingerprint 不会漂）。落盘后由宿主重放转写。 */
  async switchTurnVariant(index: number): Promise<void> {
    if (this.streaming) return;
    const group = this.turnVariants;
    if (!group || index < 0 || index >= group.variants.length) return;
    const start = lastUserTurnStart(this.messages);
    if (start === null || !groupAnchoredToTurn(group, this.messages)) return;
    group.active = index;
    this.messages = [...this.messages.slice(0, start), ...group.variants[index].messages];
    await this.persistSession(this.messages, new Map(), []);
    this.onTurnVariantsChanged?.('switched');
  }

  /** 落盘前的账本同步：将落盘的消息尾段若不等于 active 槽位（重生成刚
   *  落定的新回复 / 暂停提交的中间态），作为新变体追加并指 active。返回
   *  是否追加了新变体（宿主据此刷新切换条）。幂等，全落盘路径共用——
   *  成功、失败、中断、暂停都经 doPersistSession；对参数消息做（暂停路
   *  径传切片，与 this.messages 可能短暂不同）。 */
  private syncTurnVariantsWithMessages(messages: Message[]): boolean {
    const group = this.turnVariants;
    if (!group) return false;
    const start = lastUserTurnStart(messages);
    if (start === null || !groupAnchoredToTurn(group, messages)) return false;
    const slice = messages.slice(start);
    const fingerprint = variantFingerprint(slice);
    if (group.variants[group.active]?.fingerprint === fingerprint) return false;
    group.variants.push({ messages: slice, fingerprint });
    while (group.variants.length > TURN_VARIANT_CAP) group.variants.shift();
    group.active = group.variants.length - 1;
    return true;
  }

  /** 清掉最后一个用户气泡之后的全部转写节点（重新生成的让位清理）。
   *  按文本锚定最后那个用户 row——row 上没有 id，唯一稳定锚是内容本身
   *  （stripUserTurnContext 后的可见文本，与重放口径一致）。 */
  private pruneTranscriptAfterLastUserBubble(): void {
    const host = this.transcriptElement();
    const rows = host.querySelectorAll<HTMLElement>('.bubble-row.user');
    const lastUserRow = rows[rows.length - 1];
    if (!lastUserRow) return;
    let node = lastUserRow.nextElementSibling;
    while (node) {
      const next = node.nextElementSibling;
      node.remove();
      node = next;
    }
  }

  /** 编辑重发的让位清理：最后一个用户气泡**连同它自己**一起移除——上下
   *  文侧 editLastTurn 已截断原句，DOM 侧不同步让位的话屏上会连续两句
   *  （旧句+编辑句）。重新生成不走这条：原输入气泡留着当旧回复的对账
   *  锚，只清它之后的兄弟（pruneTranscriptAfterLastUserBubble）。 */
  private pruneThroughLastUserBubble(): void {
    const host = this.transcriptElement();
    const rows = host.querySelectorAll<HTMLElement>('.bubble-row.user');
    const lastUserRow = rows[rows.length - 1];
    if (!lastUserRow) return;
    let node: Element | null = lastUserRow;
    while (node) {
      const next: Element | null = node.nextElementSibling;
      node.remove();
      node = next;
    }
  }

  async send(userText: string, userImages: MessageImage[] = [], displayUserText = userText, isAuto = false, userAttachments: import('../shared/types').MessageAttachment[] = [], attachmentViewer?: (attachment: import('../shared/types').MessageAttachment) => void, userPathRepairs: PathRepair[] = [], opts: { skipUserPersist?: boolean; skipUserBubble?: boolean; forceWork?: boolean } = {}) {
    // 磁盘统计先于本回合任何落账：会话刚从历史唤起时 statsReady 还在读昨天的
    // stats.json，抢跑会把累计轮次按空档写回去。
    await this.statsReady;
    const chatEl = this.scrollRoot();
    wireScrollPin(chatEl);
    wireNewContentHint(chatEl);
    // 左栏对话大纲刻度尺（2026-11-19 用户提案）：按回合打点、点节点直达锚点，
    // 两端回开头 / 最新——替代原先右下角的双向箭头。
    wireTranscriptOutline(chatEl);
    // 设置 agent 化（2026-11-01）：回合边界活检盘上 config.json——agent 上一
    // 回合用文件工具改的设置，本回合装配就生效（热生效，不重启）。
    await refreshConfigFromFile();
    // 刀 3：自定义表现形式卡随活检热生效（同配置短路，无热路径代价）。
    syncPresentationCardsFromConfig(loadConfig()?.presentationCards);
    // 窗口模型覆盖优先（多窗口各自选模型）：send 链的 config 快照从这里开始
    // 全部带覆盖——adapter / model_identity / 预算下游七处一并生效。
    const config = this.resolvedGuiConfig(loadConfig());
    if (!hasConfiguredKey(config)) return;
    // 首发定型（2026-11-06 复验三串线根治）：本会话没有任何覆盖（无表项也无
    // 窗口 lastChoice）时，把此刻生效的模型钉进会话表——全局 config 是共享
    // 值，别的窗口换模型就写盘，未定型的会话每回合跟全局走＝串线。定型只在
    // 表项空缺时发生（manager 侧幂等），之后用户在本会话显式换模型照常覆盖。
    if (!this.readWindowModelOverride() && config) {
      this.pinSessionModel(config.provider, config.model);
    }
    // A fresh turn's signals supersede any that were never consumed (defensive;
    // the finally of a completed turn always consumes them).
    this.pendingAutoContinue = null;
    // 上一轮的「等你确认」标记只在本轮生命周期内有效：那条回复已经到账，
    // 这轮按它自己的判断重设。而「上一轮停着等你一句确认」是跨轮事实——它
    // 决定这条回复能不能被读成批准，取走即失效。
    this.pendingHighRiskConfirmation = false;
    const confirmationReplyExpected = this.confirmationAwaitingReply;
    this.confirmationAwaitingReply = false;
    // 早派任务书的原料（刀 2.2）：主任务原文给中途追加的补跑支用。
    this.activeTurnUserText = userText;

    // First-token observability: one timing record per send attempt. The stage
    // stamps are filled in at each pre-request await below; the record is
    // committed in the turn's finally (generation-guarded so a turn superseded
    // by a session switch never writes into the session the user switched TO).
    const turnStartMs = performance.now();
    const turnTiming: TurnTiming = { ts: Date.now(), ttftMs: null, probeMs: null, contextMs: null, engineMs: null, totalMs: null };
    // 落定账已提交过没有：成功路径在 setStreaming(false) 之前提交（见该调用点），
    // finally 只补失败/中断路径的账，防双写。
    let turnSettledCommitted = false;
    // 架构评审 v2 A1（S1-3）— 转录增量基线：回合入口的窗口长度。finally 里
    // 以此切片出「本回合新增的消息」落 turn_messages 事件——日志自此带上
    // 引擎转录，快照可降级为日志的 fold。窗口若在回合中发生头部裁剪
    // （limitMessageHistory 越界），极端情况下会少记几条新消息：快照仍是
    // 权威、fold 读取侧会对账，这是绞杀期的已知边界。
    const turnMessageBaseline = this.messages.length;
    // P1-b：检查点与落定共用同一个日志游标——检查点先写增量，落定只补尾部，
    // 同一批消息不会在 events.jsonl 里出现两次。
    const turnLogCursor = { count: turnMessageBaseline };
    // 架构评审 v2 A1（S1-1）— 用户输入进会话事件日志（带 gui 来源；通道/CLI
    // 来源的输入事件由各自宿主在 S1-2 接入）。fire-and-forget：日志失败熔断
    // 降级，绝不挡回合。重新生成（skipUserPersist）不重记：这条输入的
    // user_input 在它首轮就已入账，账本是 append-only 的审计流水，同一句
    // 话不写两遍。
    if (!opts.skipUserPersist) {
      void getSessionEventSink(this.sessionId).append({
        ts: Date.now(),
        kind: 'user_input',
        actor: 'gui',
        origin: { surface: 'gui' },
        payload: { text: capEventText(displayUserText), isAuto },
      });
    }
    // First STREAMED byte counts — reasoning deltas open the visible card just
    // like answer text, so both TokenDelta and ReasoningDelta mark through here.
    const markFirstToken = (): void => {
      if (turnTiming.ttftMs === null) turnTiming.ttftMs = Math.round(performance.now() - turnStartMs);
    };

    // A previous turn may have queued an idle pre-compaction pass. Cancel it
    // before handling this input so an optimization can never compete with the
    // user's first frame or the new turn's setup.
    this.cancelBackgroundPreCompaction();

    // MCP prompt command: `/mcp-prompt <server__name> [key=value …]` is
    // expanded to the server's template BEFORE the turn is committed, so
    // history, intent analysis, and the engine all see the template itself
    // while the transcript keeps showing the command the user typed.
    // Skipped when the caller already passed a distinct display text: the
    // composer expands the draft itself (so a failed expansion keeps the text
    // in the box) and hands the template over as userText.
    if (!isAuto && displayUserText === userText) {
      // E2.2 —「把这个做法沉淀成技能」：元指令，不进引擎。拦在 beginLiveTurn
      // 之前自己渲染气泡，失败也不留 ghost 消息。
      if (matchSkillDistillInstruction(userText) !== null) {
        await this.runSkillDistill(userText);
        return;
      }
      const expansion = await this.expandMcpPromptCommand(userText);
      if (expansion?.ok === false) {
        showToast(expansion.error);
        return;
      }
      if (expansion?.ok) {
        displayUserText = userText;
        userText = expansion.text;
      }
    }

    // IMMEDIATE feedback: the user's own message renders synchronously here,
    // BEFORE any await below (workspace resolve, memory harvest, runtime
    // probe, LLM plan generation up to 8s, interactive review). Delaying it
    // made complex tasks feel like the submit didn't register — the transcript
    // stayed frozen while the pre-flight silently ran. If the plan review is
    // then cancelled, the bubble is removed (see the cancel branch) so no
    // ghost message remains.
    const liveTurn = this.beginLiveTurn(displayUserText || userText);
    // 重新生成（skipUserPersist）不重画用户气泡：那句话还挂在原位，回合
    // 重跑的只是回复；残留重入（skipUserBubble）同理——插话时 echoUser 已
    // 显示过，重入只补历史账，屏幕再来一遍就是用户报的「重复显示两遍」
    // （2026-10-27）。后续的 remove/linkify 引用全部空安全。
    const userBubble = opts.skipUserPersist || opts.skipUserBubble ? null : this.addBubble('user', userText);
    const userMessageAttachments = userAttachments.length > 0 ? userAttachments : undefined;
    const openUserAttachment = attachmentViewer;

    if (userBubble) {
      if (displayUserText !== userText || userImages.length > 0) {
        userBubble.textContent = displayUserText;
        renderUserImageAttachments(userBubble, userImages);
        for (const attachment of userAttachments) {
          // Images already render as thumbnails above (renderUserImageAttachments
          // from userImages) — don't double them as a full attachment card.
          if (attachment.kind === 'image') continue;
          userBubble.appendChild(renderAttachmentCard(attachment, () => openUserAttachment?.(attachment)));
        }
      }

      // 11.2 — path slips: the bubble keeps the user's OWN words (displayUserText),
      // the note names what pure read instead, and one click puts the original
      // draft back in the composer. Appended AFTER the block above, which
      // rewrites the bubble's textContent and would otherwise wipe the note.
      const repairNote = createPathRepairNote(userPathRepairs, () => this.restoreDraftHandler?.(displayUserText));
      if (repairNote) userBubble.appendChild(repairNote);
    }

    // Snapshot the user-selected workspace separately from the effective tool
    // workspace. An empty user workspace uses an application-owned tmp folder,
    // but the session must continue to persist an empty user workspace so the
    // UI still means "no user workspace selected" after reload.
    const sendSessionId = this.sessionId;
    const sendWorkspace = this.workspace;

    // Supersede any in-flight turn (abort + release). A user send also cancels
    // any pending auto-continue (full budget reset); an auto-continue round
    // must NOT reset the budget — it IS the chain.
    this.abortController?.abort();
    if (!isAuto) {
      this.autoContinue.cancel();
      // A manual send takes over the chain: drop the in-flight badge right away.
      this.activePlanCardHandle?.clearAutoContinue();
    }
    const gen = ++this.generation;
    // 阶段 12: a new send IS the resume (or a fresh task) — the paused-turn
    // affordance has served its purpose the moment anything streams again.
    this.dismissPausedResumeBar();

    // The activity panel is task-scoped: a continuation keeps the existing
    // rows, while a new top-level task starts a fresh collaboration trace.
    const preserveAgentActivities = this.activeComplexPlan !== null && this.hasHistory;
    this.agentActivityHistorical = false;
    if (!preserveAgentActivities) {
      this.agentActivities = [];
      this.removeAgentActivityPanel();
    }
    const subagentProgress: SubagentProgress = {
      onStart: (a) => {
        if (gen !== this.generation) return;
        this.updateAgentActivity(a);
      },
      onState: (a) => {
        if (gen !== this.generation) return;
        this.updateAgentActivity(a);
      },
      onTool: (a) => {
        if (gen !== this.generation) return;
        this.updateAgentActivity(a);
      },
      onDone: (a) => {
        if (gen !== this.generation) return;
        this.updateAgentActivity(a);
        this.logDelegationSettled(a);
      },
      onError: (a) => {
        if (gen !== this.generation) return;
        this.updateAgentActivity(a);
        this.logDelegationSettled(a);
      },
      // B-P3a-4：merge_branch 改变了支账——同一张卡从「待合并」刷新为剩余数/已合完。
      onMergeState: (a) => {
        if (gen !== this.generation) return;
        this.updateAgentActivity(a);
      },
    };
    // The plan-card snapshot belongs to this turn only; a follow-up simple
    // task must not re-attach a stale card from a previous complex plan.
    // The fixed progress pin is stale too — if this same turn spawns a new
    // plan, showPlanCard remounts it with the fresh plan.
    if (!this.activeComplexPlan) {
      this.detachActivePlanProgress();
      this.activePlanProgress = null;
      this.activeTaskScript = null;
      this.activePlanCardSnapshot = null;
    }
    // Create the turn controller before any preflight await. Previously the
    // controller and streaming state were installed only after workspace
    // resolution, so Stop/Escape could not interrupt a slow startup probe.
    const turnController = new AbortController();
    // 1c 升级硬停第二通道：暂停的宽限窗口里再叫停时，用它立即掐掉在飞工具
    // （主 controller 已 abort，规范规定二次 abort 是 no-op，换不掉 reason）。
    const turnHardStop = new AbortController();
    // 上一回合异常残留的押账叙述在这里作废：它的插入点（那一回合的用户消息）
    // 已经错过了，留着只会插进错误的回合（2026-09-27 时序修正）。
    this.pendingPlanNarration = null;
    // 新回合开始：思考窗寄存器清场（上一回合没被 planByThinking 消化的
    // 补充在这里作废——它们的插入点错过了，别漏进这个回合的请求正文）。
    // 重启请求同理：它是发给上一条思考流的，流已不在；叙述尾也是。
    this.interjectOrchestrator.resetPreflight();
    this.abortController = turnController;
    this.hardStopController = turnHardStop;
    this.setStreaming(true);
    // 刀 2：新回合开始 = 用户已对暂停态表态（点「继续」或直接发了新指令），
    // 清掉上一回合的暂停标记——本回合落盘时 uiState.paused 随之消失。
    this.sessionEndedPaused = false;
    // Set by the Interrupted(paused) branch; the release path must not eat the
    // 「继续」 bar it just showed. Any other ending clears a stale pausing notice.
    let pausedThisTurn = false;
    // 掐流重入旗（2026-10-28 嘴/手分开）：Interrupted 带 reenter reason 时置
    // 位——收尾点据此立即带 steer 队列重开思考，不落暂停账、不渲染停止态。
    let interjectReenter = false;
    const releaseSupersededTurn = (): void => {
      if (this.abortController !== turnController) return;
      this.setStreaming(false);
      this.abortController = null;
      this.hardStopController = null;
      if (!pausedThisTurn) this.dismissPausedResumeBar();
    };
    // A turn paused BEFORE the engine ran (Stop/Escape during pre-flight) keeps
    // its request as a visible bubble AND must enter the live model history.
    // Persisting to disk alone left `this.messages` without the request, so a
    // follow-up like "继续" reached the LLM with no trace of the original task
    // and the model answered that it did not know what to continue. Committing
    // here (+ hasHistory) makes the NEXT send resume via continueTurn with the
    // paused request in context; reloads were already covered by the disk write.
    // Tool meta/phases come in as parameters because early abort sites run
    // before their declarations below (a direct reference would be a TDZ error).
    const commitPausedUserTurn = (
      turnToolResults: Map<string, ToolExecMeta>,
      phases: Array<{ text: string; assistantIndex: number }>,
    ): Message[] => {
      // 押账的规划叙述跟在请求后面入账（2026-09-27 时序修正）：先请求后思考。
      const pendingNarration = this.takePendingPlanNarration();
      // isAuto（自动续跑的「继续」）打 internal：引擎代劳的输入不冒充用户的
      // 话——存档恢复时不渲染成用户气泡（transcriptProjection 认 internal），
      // 模型上下文里照旧保留（续跑指令要读得到）。
      const appended: Message[] = [{ role: 'user', content: userText, images: userImages, attachments: userMessageAttachments, internal: isAuto || undefined }];
      if (pendingNarration) appended.push(pendingNarration);
      const pausedMessages = limitMessageHistory([...this.messages, ...appended]);
      this.messages = pausedMessages;
      this.hasHistory = true;
      void this.persistSession(pausedMessages, turnToolResults, phases, sendSessionId, sendWorkspace);
      return pausedMessages;
    };
    // Do not let path-linkification, scrolling, workspace resolution, or any
    // other preflight work run in the same event turn as the user's click.
    // Long transcripts make even small DOM/layout work visible; yielding here
    // guarantees the new bubble gets a browser paint first.
    await yieldToNextPaint(turnController.signal);
    if (gen !== this.generation) {
      userBubble?.remove();
      this.finishLiveTurn(liveTurn);
      releaseSupersededTurn();
      return;
    }
    // 提交即落盘（2026-09-26 用户定调）：新会话的第一条消息一发出去，磁盘上
    // 立刻有这张卡（标题=输入前几个字，见 extractTitle），侧栏不再等首回合
    // 跑完——流停与回合落盘之间的消失窗口也一并焊死。只在会话尚无历史时
    // 做：后续回合结束时本来就有全量重写，别每回合双写。
    if (!this.hasHistory) {
      void this.persistSession(
        limitMessageHistory([
          ...this.messages,
          { role: 'user', content: userText, images: userImages, attachments: userMessageAttachments, internal: isAuto || undefined },
        ]),
        new Map<string, ToolExecMeta>(),
        [],
        sendSessionId,
        sendWorkspace,
      );
    }
    if (userBubble) linkifyPaths(userBubble);
    // Background sessions run their auto-continue chains inside the same
    // shared scroll container: yanking the viewport here used to drag the
    // session the user is ACTUALLY reading every ~1.2s. Fresh-turn re-pinning
    // is explicit intent only for the visible transcript.
    if (this.viewActive) {
      forceScrollToBottom(chatEl);
      hideNewContentHint(); // a fresh user turn resumes following the newest content
    }

    // Stage 1 of the turn-route decision (turnRoute.ts): the synchronous half,
    // needed before the workspace await below. 一期后它只读 timing 事实——
    // 这轮是什么由语义路由说，宿主不再有同步意见；寒暄也过路由（快模型档
    // 承担延迟），不再有免工作区直通。The async half re-runs nothing here:
    // it receives this object.
    const routePrefetch = prefetchTurnRoute(userText, userImages);
    const effectiveWorkspace = sendWorkspace || await withAbortTimeout(
      getApplicationTmpWorkspace(sendSessionId),
      turnController.signal,
      5_000,
      'workspace resolution',
    ).catch((error: Error) => {
      if (error.name === 'AbortError') return '';
      console.warn('[pure] workspace resolution timed out; continuing without a workspace:', error.message);
      return '';
    });
    if (gen !== this.generation) {
      // The immediately-rendered user bubble belongs to the superseded
      // transcript — drop it so no ghost message appears in the new session.
      userBubble?.remove();
      releaseSupersededTurn();
      return;
    }
    if (turnController.signal.aborted) {
      this.addStatusBubble('已暂停：你的请求已保留在对话中。', true, false);
      commitPausedUserTurn(new Map(), []);
      this.finishLiveTurn(liveTurn);
      releaseSupersededTurn();
      return;
    }
    if (effectiveWorkspace) setPathLinkWorkspace(effectiveWorkspace);

    // 用户点击「停止」时，已发送的消息必须留在对话里（这是发送记录，不是幽灵气泡），
    // 并写入会话存储，重载后依然可见；仅当切换到其他会话（generation 变化）时才移除
    // ——此时转录将由新会话重建，消息属于旧会话。
    const keepOrDropUserBubble = (pausedText: string): void => {
      if (gen !== this.generation) {
        userBubble?.remove();
        return;
      }
      this.addStatusBubble(pausedText, true, false);
      // 把被暂停的消息落盘（与运行中断路径一致），避免重载后“输入消失”，
      // 并提交进内存历史，让同会话的后续输入（如「继续」）仍能看到原始请求。
      commitPausedUserTurn(toolResults, thinkingPhases);
    };

    // Generation guard: if the user navigates to another session / starts a
    // new chat while this turn streams, the switch bumps `generation` and this
    // loop must stop appending to the (now different) transcript and must not
    // persist into the wrong session. Also snapshot the session identity: even
    // if a switch races the final persist, we write back to the session the
    // turn STARTED in — never the one the user just opened.

    // Hoist the streamingRender flag once — toggle defaults to true, but
    // users on low-end hardware can disable it from Settings → Chat to skip
    // the 100ms throttled markdown re-render entirely. Reading loadConfig()
    // on every TokenDelta would parse JSON hundreds of times per turn,
    // undermining the perf benefit the toggle is supposed to provide.
    const streamingRenderEnabled = (loadConfig()?.streamingRender ?? true);
    // 思考过程展示开关（2026-10-30 用户指令，默认开）：开着时 reasoning 流式
    // 展示且输出开始后不撤卡（看见的内容蒸发读作丢失）；关着时只隐藏推理
    // 文本——thinkingPhases 持久化照跑（session.json/重放仍可见），状态卡
    // 与重试/线路通知保留，textEl 恒空会走零内容撤卡，不留 ghost。
    const showThinkingEnabled = (loadConfig()?.showThinking ?? true) !== false;

    let finalMessages: Message[] = [];
    let interruptedMessages: Message[] | undefined;
    // 本回合累计消息（含压缩前后）：检查点逐拍对齐，完成/中断时用于补全被
    // 压缩窗口丢掉的回合内容（2026-12-27 复测：cache-cold 压缩把用户请求
    // 也压进摘要后，mergeTranscriptWithTurn 找不到锚点，整个第二回合从
    // 持久化转录里消失）。
    let turnProgressMessages: Message[] = [];
    // 终态事件处理器异常被吞掉后，循环正常退出却没有 Completed/Interrupted
    // 的落盘；只在回合真正结束后补一次快照，绝不中途改写 this.messages。
    let droppedTerminalEvent: string | null = null;
    // let：规划叙述押账后要 +1（叙述将占住回合内第一个 assistant 位，
    // 引擎思考段的索引随之顺延，persist 时才能对上同一份 canonical）。
    let thinkingAssistantOffset = this.messages.filter(message => message.role === 'assistant').length;
    let assistantIteration = -1;
    const thinkingPhases: Array<{ text: string; assistantIndex: number }> = [];
    // The preflight analysis card is separate from engine reasoning, but it is
    // still user-visible transcript content and must survive session restore.
    let taskAnalysisText = '';
    // Assistant output renders as ONE OR MORE bubbles in transcript order.
    // When text arrives AFTER tool rows have been appended, a new bubble is
    // started so the model's post-tool answer appears BELOW the tools the user
    // already watched execute — not glued into the pre-tool bubble that now
    // sits above them (the ordering bug this fixes). Each segment keeps its
    // own raw text for the final markdown pass on Completed.
    type AssistantSegment = { el: HTMLDivElement; text: string; mayContainToolCallXml: boolean; toolCallXmlTail: string; startsAfterToolRow: boolean };
    const assistantSegments: AssistantSegment[] = [];
    let currentSegment: AssistantSegment | null = null;
    // P1-4：chat 档流式过滤升级标记；命中后本轮不落盘/不显示，改用任务档
    // 把同一句用户请求自动重跑一次（保留用户气泡，不要求重发）。
    let chatEscalationFilter: ChatTaskEscalationFilter | undefined;
    let chatEscalationRequest: null | {
      userText: string;
      userImages: MessageImage[];
      displayUserText: string;
      isAuto: boolean;
      userAttachments: import('../shared/types').MessageAttachment[];
      attachmentViewer?: (attachment: import('../shared/types').MessageAttachment) => void;
      userPathRepairs: PathRepair[];
    } = null;
    // Files the agent actually wrote this turn (deduped). Folders created for
    // project scaffolding never become result cards. Collected from SUCCESSFUL
    // write/edit/replace tool results only. `op` records HOW the file came to
    // exist: 'edit' = an existing file modified in place — planArtifactDisplay
    // treats that as a must-show signal, because it is the file the user
    // handed over and they must be told where it ended up.
    const turnArtifacts: ArtifactItem[] = [];
    // 本轮开始前的会话产物快照：修订回合靠它找回上一版文档路径 / 识别网页项目。
    const priorSessionArtifacts: ArtifactItem[] = this.sessionArtifacts.map((a) => ({ ...a }));
    // 是否本轮真实交付了项目（projectDelivered 命中：非中断、且验证/计划/任务满足
    // 交付条件）。仅在此时把 artifact 块持久化进 transcript——否则一个"写到一半被中断
    // /未验证"的回合会把目录卡片写进历史，切回会话时错误重现。声明在最前以覆盖所有
    // persistSession 调用点（含计划暂停的早期分支）。
    let deliveredThisTurn = false;
    const artifactSeen = new Set<string>();
    const addArtifact = (path: string, op: 'edit' | 'create'): void => {
      const key = path;
      if (artifactSeen.has(key)) return;
      artifactSeen.add(key);
      const norm = path.trim().toLowerCase().replaceAll('\\', '/').replace(/^\.\//, '');
      // Only 'edit' is materialized (see transcriptProjection.artifactsFromToolExecs).
      const item: ArtifactItem = op === 'edit' ? { path, op } : { path };
      turnArtifacts.push(item);
      if (!this.sessionArtifactSeen.has(norm)) {
        this.sessionArtifactSeen.add(norm);
        this.sessionArtifacts.push(item);
      }
    };
    let toolRowSinceSegment = false;
    const createSegment = (startsAfterToolRow = false): AssistantSegment => {
      const el = this.addBubble('assistant', '');
      el.classList.add('streaming');
      const seg = { el, text: '', mayContainToolCallXml: false, toolCallXmlTail: '', startsAfterToolRow };
      assistantSegments.push(seg);
      currentSegment = seg;
      return seg;
    };
    // Reuse the current bubble while no tool row has been inserted after it;
    // otherwise (or on the first text) start a fresh bubble at the end of the
    // transcript — i.e. below any tool rows that were just appended.
    const ensureSegment = (): AssistantSegment => {
      if (currentSegment && !toolRowSinceSegment) return currentSegment;
      // New text is arriving after a tool row was inserted. In the normal
      // protocol a tool's ToolResult finalizes its row (✓/✗) before any
      // follow-up text streams, so any row still in `pending` here was cut off
      // mid-execution — e.g. a provider timeout that triggered an internal
      // retry: its result will never arrive. Leave it as a blinking "in
      // progress" row and the new text reads as a contradiction (a tool still
      // running above content that already continues the turn). Resolve the
      // orphaned rows (⏹ stopped) so they close cleanly beneath the new text.
      const startsAfterToolRow = toolRowSinceSegment || pendingRows.size > 0 || pendingByName.size > 0;
      if (pendingRows.size > 0 || pendingByName.size > 0) {
        resolvePendingToolRows(toolCallRefresh, pendingRows, pendingByName);
      }
      toolRowSinceSegment = false;
      return createSegment(startsAfterToolRow);
    };
    // Track pending tool-call rows so we can show "calling… (args)" before
    // execution and "✓/✗ duration" + parsed result preview on ToolResult. The
    // row element itself lives in the chat transcript; this map stores the
    // entry references + parsed args so we can update the summary line on each
    // subsequent TokenDelta (args grow as the JSON streams in).
    // pendingRows is keyed by toolCallId (BUG-6 fix): each tool call gets its
    // own row so parallel same-name calls can't overwrite each other.
    // pendingByName stages mid-stream argument deltas whose toolCallId hasn't
    // arrived yet; the engine's id-bearing TokenDelta (from the `tool_call` /
    // `done` chunks) migrates the staged row onto the id-keyed map.
    const pendingRows = new Map<string, ToolRowEntry>();
    // Last COMPLETED row per stable call key (tool + sorted args). When the
    // model repeats an identical call (continuation rounds love re-listing /
    // re-reading), the UI re-points at this card instead of appending a second
    // identical one. NOTE (2026-11-06): the engine's replay reuse only covers
    // the STRICTLY adjacent same-args case (AgentLoopEngine's lastExecuted
    // check) — a steer-induced re-issue farther back REALLY re-executes, and
    // its live output lands on this same card. That repetition is the model's
    // own decision (kept visible, stoppable), not a UI dedup promise.
    const completedToolRowKeys = new Map<string, ToolRowEntry>();
    const pendingByName = new Map<string, ToolRowEntry>();
    // 后台委派的委派卡（2026-11-18 档二）：受理收执已经结算过一次（「⏳ 后台
    // 运行中」），真实结果晚到时要找回同一张卡再 finalize 一次——不能新开
    // 一张（同一次委派两张卡），也不能丢下它永远挂着。
    const detachedRows = new Map<string, ToolRowEntry>();
    // Per-call throttle for tool-call JSON re-parses (keyed by toolCallId or
    // staged tool name). Streaming a giant argument (write_file `content`, a
    // whole HTML file) grows the buffer to tens of KB; re-parsing it AND
    // re-rendering the Input panel on every token freezes the UI mid-stream
    // ("stuck with only the blinking cursor"). See the TokenDelta handler.
    const toolCallRefresh = new Map<string, number>();
    /** Collapse target for a repeated identical call: the completed card with
     *  the same tool + args (see completedToolRowKeys), or null. */
    const tryCollapseDuplicateRow = (toolName: string, args: Record<string, unknown> | undefined): ToolRowEntry | null => {
      if (!args) return null;
      return completedToolRowKeys.get(`${toolName}::${stableArgsStringify(args)}`) ?? null;
    };
    type LiveToolOutputLine = { kind: 'stdout' | 'stderr'; line: string; progress?: boolean };
    const liveToolOutputQueue = new Map<string, LiveToolOutputLine[]>();
    let liveToolOutputFrame: number | undefined;
    const LIVE_OUTPUT_BATCH_SIZE = 24;
    const flushLiveToolOutput = (): void => {
      liveToolOutputFrame = undefined;
      let rendered = false;
      let hasMore = false;
      for (const [toolCallId, lines] of liveToolOutputQueue) {
        const entry = pendingRows.get(toolCallId);
        if (!entry || !entry.row.details.classList.contains('pending')) {
          liveToolOutputQueue.delete(toolCallId);
          continue;
        }
        for (let i = 0; i < LIVE_OUTPUT_BATCH_SIZE && lines.length > 0; i++) {
          const next = lines.shift()!;
          appendToolStreamLine(entry.row, next.kind, next.line, next.progress);
          rendered = true;
        }
        if (lines.length > 0) hasMore = true;
        else liveToolOutputQueue.delete(toolCallId);
      }
      if (rendered) this.scrollUi(chatEl);
      if (hasMore) scheduleLiveToolOutputFlush();
    };
    const scheduleLiveToolOutputFlush = (): void => {
      if (liveToolOutputFrame !== undefined) return;
      liveToolOutputFrame = typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(flushLiveToolOutput)
        : window.setTimeout(flushLiveToolOutput, 0);
    };
    // Live bash output: lines the Rust backend streams while a command runs
    // (execute_command_stream) are appended to the matching pending tool row's
    // Output panel in real time — a long-running command shows progress rather
    // than a silent wait. Keyed by the LLM tool call id, the same id the
    // engine uses for the id-bearing TokenDelta and the ToolResult event; rows
    // staged by name migrate onto the id key before execution, so the row
    // always exists by the time the first line streams.
    const unregisterToolOutput = registerToolOutputListener((toolCallId, kind, line, progress) => {
      if (gen !== this.generation) return;
      const entry = pendingRows.get(toolCallId);
      if (!entry || !entry.row.details.classList.contains('pending')) return;
      if (Number(entry.row.resultEl.dataset.streamLines ?? 0) >= MAX_LIVE_STREAM_LINES) return;
      const queued = liveToolOutputQueue.get(toolCallId) ?? [];
      // The final ToolResult still carries the complete output. The live DOM
      // only needs a bounded preview, so never let a chatty command build an
      // unbounded queue that can starve keyboard and click events.
      if (queued.length >= MAX_LIVE_STREAM_LINES) return;
      queued.push({ kind, line, progress });
      liveToolOutputQueue.set(toolCallId, queued);
      scheduleLiveToolOutputFlush();
    });
    // Live download progress: download_file streams machine-readable progress
    // (via downloadHub on the Node build, or registerDownloadProgressListener on
    // the Tauri build). One card carries the whole lifecycle — the progress row
    // lives inside it and collapses into the finished file card on completion,
    // so the transcript never shows a bar stacked on a second card.
    const downloadCards = new Map<string, DownloadCardState>();
    const unregisterDownloadProgress = registerDownloadProgressListener((toolCallId, p) => {
      if (gen !== this.generation) return;
      const entry = pendingRows.get(toolCallId);
      if (!entry) return;
      // A failed download must not leave a visible card behind — tear it down
      // and forget it (only successful downloads keep one). No-op if a card
      // was never created.
      if (p.state === 'hidden') {
        const existing = downloadCards.get(toolCallId);
        if (existing) {
          downloadCards.delete(toolCallId);
          existing.card.remove();
        }
        return;
      }
      const row = entry.row;
      let card = downloadCards.get(toolCallId);
      if (!card) {
        if (row.toolName !== 'download_file') return;
        card = createDownloadCardEl(toolCallId);
        row.el.appendChild(card.card);
        downloadCards.set(toolCallId, card);
      }
      const now = performance.now();
      let speed = p.speed;
      if (speed === 0 && card.lastTs > 0) {
        const dt = (now - card.lastTs) / 1000;
        if (dt > 0) speed = (p.downloaded - card.lastDownloaded) / dt;
      }
      card.lastDownloaded = p.downloaded;
      card.lastTs = now;
      const pct = p.percent >= 0 ? p.percent : 0;
      card.fill.style.width = `${pct}%`;
      if (p.filename) card.name.textContent = p.filename;
      const sizeStr = p.total > 0 ? `${formatBytes(p.downloaded)} / ${formatBytes(p.total)}` : formatBytes(p.downloaded);
      const speedStr = speed > 0 ? ` · ${formatBytes(speed)}/s` : '';
      const viaStr = p.via ? ` · ${p.via}` : '';
      if (p.state === 'done') {
        // 路径在完成事件里可能还没有（ToolResult 才带最终路径），先把进度行
        // 收起来；ToolResult 到达时再补成完整的文件动作。
        if (p.path) {
          completeDownloadCard(card, p.path, p.downloaded, p.via);
        } else {
          card.card.classList.remove('is-downloading');
          card.card.classList.add('is-done');
          card.progress.remove();
          card.actions.replaceChildren();
          card.sub.textContent = `完成 · ${formatBytes(p.downloaded)}`;
        }
      } else if (p.state === 'error') {
        card.sub.textContent = '下载出错';
      } else {
        card.sub.textContent = `${pct}%${p.total > 0 ? '' : '?'}${speedStr}${viaStr} · ${sizeStr}`;
      }
    });
    // toolCallId → outcome, replayed as status rows (StoredMessage.toolExec)
    // when the session is restored from storage.
    const toolResults = new Map<string, ToolExecMeta>();
    // 回合中途检查点的上次落盘时刻（TurnCheckpoint 节流，见 TURN_CHECKPOINT_PERSIST_MS）。
    let lastCheckpointPersistAt = 0;
    // 检查点体量累计账：逐次累加最新一条消息的 JSON 量（全量 stringify 本身
    // 就是 O(N) 渲染进程税，不做），落盘一次清零。超阈即切慢档（见
    // TURN_CHECKPOINT_HEAVY_BYTES）。
    let checkpointEstBytes = 0;
    // Subagent interior activity, round-tripped through the engine: CodingAgent
    // publishes orchestrator progress onto this fanout, the engine re-emits it
    // as SubagentActivity events (namespaced by the delegation toolCallId), and
    // the event loop below streams the lines into the matching delegation card.
    // The trace also lands in toolResults, so session replay restores the full
    // run narrative instead of a bare final output.
    const subagentEventFanout = new EventFanout<SubagentActivityEvent>();
    const subagentTraceByCall = new Map<string, string[]>();
    // Tool-round grids: tool calls issued in the SAME LLM iteration (e.g. two
    // parallel web_search calls) render side by side so the transcript reads
    // "running simultaneously" instead of a vertical stack of identical rows.
    // Cards group into CONSECUTIVE same-kind runs (toolCardKind): a plain tool
    // probe and subagent delegation cards never share one row — [sys_info,
    // agent×3] reads as one setup step above a row of three parallel
    // colleagues. A kind change opens a new row BELOW, never back into an
    // earlier row, so the timeline stays monotone (no visual reordering). A
    // single-card run is full-width (grid collapses to one column). Closed by
    // the next StateChange → THINK.
    let roundGrid: { el: HTMLElement; kind: ToolCardKind } | null = null;
    // 本回合是否出现过工具/委派行（appendToolRow 是唯一入口）。轻轮次思考
    // ghost 撤除（endThinking 的 'answer' 模式）拿它当护栏：工作轮永远留卡。
    let turnToolActivity = false;
    const appendToolRow = (toolName: string, args: Record<string, unknown>, kind: ToolCardKind): ToolRowHandle => {
      turnToolActivity = true;
      // Tool calls interrupt text streaming — the bubble above the new row
      // stops blinking now, not at turn completion (see above).
      finalizeStreamingSegments();
      if (!roundGrid || roundGrid.kind !== kind) {
        const el = document.createElement('div');
        el.className = toolGridClass(kind);
        this.appendToTranscript(el);
        roundGrid = { el, kind };
      }
      return this.addToolRow(toolName, args, roundGrid.el);
    };
    // Live thinking card: created once the user bubble lands, finalized on the
    // first content/tool delta, and nulled so a later reasoning phase (after
    // tool results) opens a fresh card below whatever it followed.
    let thinkingCard: ThinkingCardHandle | null = null;
    // 刚 finalize 的卡(2026-10-31 真机判例:思考与正文交错/正文极短时,一段
    // 思考被拆成前后两张卡)。reasoning 恢复若紧跟同一思考流, reopen 这张卡
    // 续写而不是开新卡——一张卡从头读到尾,落盘也合回一段。
    // `null as … | null`: 赋值发生在 endThinking 闭包里,不加宽 TS 会把
    // 声明的 null 当终态、把恢复分支的读取推成 never(同 assessmentFlow)。
    let lastThinkingCard: ThinkingCardHandle | null = null as ThinkingCardHandle | null;
    // 长结果的消化笔记（2026-10-15 用户实测：读很长文件/写很大文件后下一问
    // 的首字等待拉得很长，屏幕上却只剩「等待模型…」，读作卡死）。每个
    // ToolResult 落定时记下「最近一次大结果的工具公体量」，工具间隔卡与
    // 首字等待卡把泛化「等模型」换成具体「正在消化 read_file 的结果」——
    // 中间过程本身上屏。>= THINK_DIGEST_CHARS 才记（小结果不值得点名）。
    const THINK_DIGEST_CHARS = 8_000;
    let digestNote: { tool: string; chars: number } | null = null;
    // 大写入的等待因（2026-12-06 真机判例）：用户看到「正在消化 Write
    // 的结果（1.1 万字符）」在同一任务里反复出现，误以为模型每次都在整篇
    // 重写。两件事要分开：①「消化」只适用于读回来的结果，写出去的正文
    // 是模型自己生成的，不是它在读；②同一条因只该开一次等待卡——之前
    // 同一个 digestNote 留到回合结束，后面每个无因的等待都拖着它重播。
    let writeNote: { tool: string; chars: number } | null = null;
    // Consecutive LLM retry/reflect/degrade notices this turn (FailurePolicy
    // decisions) — shown on the live thinking card so silent retries become
    // visible feedback.
    let llmRetryNotices = 0;
    // 呈现纪律(2026-10-30):传输层 failover 不再上屏(pure 静默换路),原
    // 300ms 显形门槛与换路计数族随文案一起退役;过程取证走 transport_status
    // 遥测,真话只在所有路试尽后的最终呈现。
    // Reasoning deltas are batched into 50ms flushes before touching the DOM:
    // reasoning streams (DeepSeek/Qwen/GLM) can deliver hundreds of deltas per
    // second, and a per-delta append + scroll forces a layout read every time
    // (the classic streaming stutter). thinkingPhases still accumulates EVERY
    // delta for persistence — only the DOM append is throttled.
    let thinkingPending = '';
    let thinkingFlushTimer: number | undefined;
    const THINKING_FLUSH_MS = 50;
    const flushThinking = (): void => {
      thinkingFlushTimer = undefined;
      if (!thinkingCard || !thinkingPending) return;
      appendThinkingText(thinkingCard, thinkingPending);
      thinkingPending = '';
      this.scrollUi(chatEl);
    };
    // Tool-result gap watchdog: after a tool row finalizes (✓/✗), the model
    // must re-read the result and decide the next step — on slow models this
    // gap can last many seconds with NOTHING on screen, which reads as a
    // stuck/hung session. After a short debounce (so back-to-back tool calls
    // don't flash a card) we open a "正在思考下一步…" waiting card with live
    // dots; the next ReasoningDelta / TokenDelta / ToolCallStart cancels it
    // and takes over with real content.
    let toolGapTimer: number | undefined;
    const TOOL_GAP_DEBOUNCE_MS = 600;
    const scheduleToolGapCard = (): void => {
      if (toolGapTimer !== undefined) return;
      toolGapTimer = window.setTimeout(() => {
        toolGapTimer = undefined;
        if (gen !== this.generation || this.abortController?.signal.aborted) return;
        if (thinkingCard) return;
        // A tool row still executing (image generation, a long command) already
        // shows its own spinner — never stack a "正在思考下一步…" card on top.
        if (pendingRows.size > 0 || pendingByName.size > 0) return;
        thinkingCard = openThinkingCard();
        setThinkingLabel(thinkingCard, digestNote
          ? `正在消化 ${digestNote.tool} 的结果（${formatDigestSize(digestNote.chars)}）…`
          : writeNote
            ? `刚写入 ${writeNote.tool}（${formatDigestSize(writeNote.chars)}），等模型继续下一步…`
            : '正在思考下一步…');
        // 一条因只开一次卡：留着它会让本回合后面每个无因的等待都重播同一句。
        digestNote = null;
        writeNote = null;
        // 模型刚在正文里预告过下一步（如「现在写生成脚本」）时回指原话：
        // 15s 后的长静默 hint 从泛化「等模型」变成「在等它说的这一步」，
        // 用户能对上账（tailAnnounceLine 注释里有完整动机）。
        const announce = tailAnnounceLine(currentSegment?.text ?? '');
        if (announce) setThinkingPendingIntent(thinkingCard, announce);
        // 后台分支还没结算时，等的对象是分支而不是模型的下一句（2026-12-13 判例：
        // 模型说「已重新派测」，前台工具行已结算，hint 却回指那句话）。开卡时
        // 写一次，结算时再写一次，数量始终跟界面上那张卡对得上。
        if (detachedRows.size > 0) setThinkingBackgroundPending(thinkingCard, detachedRows.size);
        // Mark the card as a silence-waiter so the first real reasoning delta
        // resets this label back to the default thinking state.
        thinkingCard.card.classList.add('waiting');
        this.scrollUi(chatEl);
      }, TOOL_GAP_DEBOUNCE_MS);
    };
    const cancelToolGapCard = (): void => {
      if (toolGapTimer !== undefined) {
        clearTimeout(toolGapTimer);
        toolGapTimer = undefined;
      }
    };
    // Drop the live trace on aborted turns (pre-flight cancel / plan gate
    // rejection / fatal error) — a preflight waiting card must not linger as a
    // ghost when the turn never produced output.
    const removeThinkingCard = (): void => {
      cancelToolGapCard();
      cancelPreflightCard();
      if (thinkingFlushTimer !== undefined) {
        clearTimeout(thinkingFlushTimer);
        thinkingFlushTimer = undefined;
      }
      thinkingPending = '';
      if (thinkingCard) {
        stopThinkingTimer(thinkingCard);
        thinkingCard.el.remove();
        thinkingCard = null;
      }
    };
    // Stall watchdog: some engine phases emit NO events for a long time —
    // VERIFY rule checks (up to 60s), failure-policy backoff sleeps, context
    // summarization — and during those windows the UI looks frozen ("卡了？").
    // Every 3s while this turn streams: if NOTHING on screen shows a live
    // indicator, open the animated waiting card. Cheap no-op whenever any
    // other indicator (thinking card, tool rows) is already visible.
    const stallWatchdog = window.setInterval(() => {
      if (gen !== this.generation || this.abortController?.signal.aborted) {
        clearInterval(stallWatchdog);
        return;
      }
      // 流活动保鲜：burst 间停顿不是安静，UI 正 visibly 活着（气泡在长）。
      // 看门狗在这种停顿里弹空档卡、下一个事件又收掉 = 卡片反复闪现（用户
      // 报「欲言又止」）——只有真安静超过阈值才轮到它开口。
      if (Date.now() - this.lastStreamActivityAt < GAP_STREAM_QUIET_MS) return;
      if (!thinkingCard && pendingRows.size === 0 && pendingByName.size === 0) {
        scheduleToolGapCard();
      }
    }, 3000);
    // 轻轮次思考 ghost 的阈值。基准是模型真实思考量：glm 直答轮的一句话思考
    // 是英文，实测 ~320 字符（「1+1 等于几」真机判例），中文估的 160 会被它
    // 打穿。600 = 一两句琐碎思考的上沿——工作轮有工具护栏，纯文本深度思考
    // 轮（推理展示有价值）远超此数，都不受影响。
    const LIGHT_TURN_THINKING_CHARS = 600;
    const endThinking = (mode: 'answer' | 'handoff' = 'handoff') => {
      cancelToolGapCard();
      cancelPreflightCard();
      // 续写指针的失效规则：工具行/计划卡接管（handoff）一律作废——那是新的
      // LLM 迭代，旧卡不该被后面的 reasoning 抓回来续写。以前没作废，靠把旧卡
      // 搬到 transcript 尾部掩盖过期指针，搬运的副作用就是「正文在上、思考卡在
      // 下」（2026-11-15 真机判例）。
      if (mode === 'handoff') lastThinkingCard = null;
      if (thinkingFlushTimer !== undefined) {
        clearTimeout(thinkingFlushTimer);
        thinkingFlushTimer = undefined;
      }
      // Flush any buffered reasoning before finalizing so the card never loses
      // the last (un-flushed) slice of the stream.
      if (thinkingPending) {
        if (thinkingCard) appendThinkingText(thinkingCard, thinkingPending);
        thinkingPending = '';
      }
      if (!thinkingCard) return;
      // Non-reasoning models (standard GPT-4, Claude, …) never emit
      // ReasoningDelta — the card was opened with a "正在思考…" label but
      // received zero text. Finalizing it leaves an empty "思考完成" ghost
      // that cluttered the transcript. Drop it instead.
      if (!thinkingCard.textEl.textContent) {
        thinkingCard.el.remove();
        thinkingCard = null;
        lastThinkingCard = null;
        return;
      }
      // 轻轮次不留思考 ghost（发现 #6 割裂感，2026-10-12 用户真机指认——
      // 「答个 2 中间隔了一个思考？？？」）。仅 'answer' 模式（首个答案 token
      // 时刻）裁定：一句话思考 + 无工具/计划/评估的直答轮，「思考完成 · 6s」
      // 块头夹在气泡和两字符答案之间读作打断。撤卡不留尸——完整思考仍在
      // thinkingPhases（session.json / 重放）里，丢的只是屏上展位；与撤回执
      // 气泡同一哲学（内部认定不外显）。'handoff'（工具行/计划卡接管的时刻）
      // 一律照常 finalize：工作轮的思考是可回看的决策叙述。
      // 但展示开关开着时此护栏停用（2026-10-30 用户真机指认：思考已流式
      // 展示出来、用户看着它长大，答案一到整卡蒸发读作内容丢失）——设置
      // 「显示思考过程」的语义就是始终显示，包括轻轮次的折叠保留。
      const thinkingTextLength = (thinkingCard.textEl.textContent ?? '').length;
      if (
        mode === 'answer'
        && !showThinkingEnabled
        && thinkingTextLength <= LIGHT_TURN_THINKING_CHARS
        && !turnToolActivity
        && !planCard
        && !assessmentFlow
      ) {
        thinkingCard.el.remove();
        thinkingCard = null;
        lastThinkingCard = null;
        return;
      }
      resetThinkingLabelForOutput(thinkingCard);
      finalizeThinkingCard(thinkingCard);
      // 记下刚折叠的卡(仅 answer 模式):正文打断思考后 reasoning 若恢复,
      // 是同一思考流的续写,ReasoningDelta 会 reopen 这张卡而不是开第二张。
      // 工具行隔开的是新思考段(新 LLM 迭代),保持各自一张卡的设计不记。
      if (mode === 'answer') lastThinkingCard = thinkingCard;
      thinkingCard = null;
    };
    // Stop the streaming caret on every text bubble the moment a tool row is
    // appended: the pre-tool text is complete once the agent hands off to a
    // tool, and write_file / edit_file / execute_command can run for seconds
    // or minutes — the `|` cursor (.bubble.streaming::after) must not blink
    // above the row for the whole execution. Finalized segments keep their
    // rendered text; if the model streams again after the tool, ensureSegment
    // opens a fresh bubble below the tool rows (with its own caret).
    const finalizeStreamingSegments = (): void => {
      for (const seg of assistantSegments) {
        const text = seg.mayContainToolCallXml ? stripToolCallXml(seg.text) : seg.text;
        // A tool-call delta can arrive before the throttled markdown render for
        // the latest text slice. Commit that slice before cancelling the timer,
        // otherwise the tool row is inserted after the previous frame and the
        // user sees a sentence cut off halfway through.
        flushStreamingRender(seg.el, text);
        cancelStreamingRender(seg.el);
        // 块级模式（streamingRender=false）同理：段收口时把尾段也渲染出来，
        // 工具行/后续气泡出现前不留一截原文。
        flushBlockRender(seg.el);
        cancelBlockRender(seg.el);
        seg.el.classList.remove('streaming');
      }
    };
    // createThinkingCard() builds the element tree but does NOT attach it —
    // append to the transcript here, right below whatever was last added.
    // Every live card gets an elapsed-time chip: a long "正在思考下一步…" with
    // only dots reads as a hung session, ticking seconds prove it is alive.
    // 「仍在等待模型返回首个内容」的兜底文案说「暂未发现请求失败」，但真断网
    // 时这句是误导。hint 时刻用与真实请求完全同构的 test_llm_connection 主动
    // 探测一次（同路由决策 + 一次性反向兜底），探测**失败**时把诊断结论写到
    // 等待卡上——两条线路都连不上是网络的事，不是模型在深度思考。探测通过
    // 则保持泛化文案；每轮至多探测一次。
    let netDiagnosisDone = false;
    const scheduleNetDiagnosis = (card: ThinkingCardHandle, hintAfterMs: number): void => {
      if (netDiagnosisDone) return;
      netDiagnosisDone = true;
      window.setTimeout(async () => {
        if (!card.card.isConnected) return;
        try {
          const core = await loadTauriCore();
          if (!core) return;
          const probeBaseURL = customBaseURL(config.customProviders ?? [], config.provider, config.providerOverrides);
          const bypassed = config.proxy?.bypassProviders?.includes(config.provider);
          const rawProxy = bypassed ? '' : (effectiveProxyUrl(config.proxy) ?? '');
          const pair = rawProxy
            ? netRouteProxyPair(probeBaseURL, rawProxy)
            : { proxyUrl: '', fallbackProxyUrl: null as string | null };
          const probe = await core.invoke('test_llm_connection', {
            baseUrl: probeBaseURL,
            secretKey: providerSecretKeyFor(config.provider, config.customProviders ?? []),
            proxyUrl: pair.proxyUrl,
            ...(pair.fallbackProxyUrl !== null ? { fallbackProxyUrl: pair.fallbackProxyUrl } : {}),
            proxyBypassProviders: config.proxy?.bypassProviders ?? [],
            provider: config.provider,
          }) as { ok: boolean; status?: number; latencyMs?: number; error?: string; degraded?: boolean };
          // degraded（端点不暴露 /models，如火山 Agent Plan 专属网关）不算
          // 网络困难——此刻聊天流量本身正走同一端点正常返回。
          if (probe.ok || probe.degraded) return;
          // 真话纪律(2026-10-30):说已试的路与真因,pure 继续换路自救;
          // 不再把「检查网络或代理」的皮球踢回用户。
          const reason = probe.error || `HTTP ${probe.status ?? '?'}`;
          const detail = /refused|proxy/i.test(reason) ? '连接被拒（代理端口没有程序在监听）'
            : /timeout|timed out/i.test(reason) ? '连接超时'
            : '失败';
          const tried = pair.fallbackProxyUrl !== null ? '直连与代理两条线路' : '直连';
          setThinkingNetDiagnosis(card, `连接有困难——${tried}${detail}（${reason}）。pure 会继续尝试换路；若一直失败，可停止本轮。`);
        } catch { /* 探测失败不碰主流程：泛化文案兜底 */ }
      }, hintAfterMs + 500);
    };
    const openThinkingCard = (): ThinkingCardHandle => {
      const card = createThinkingCard();
      this.appendToTranscript(card.el);
      // Slow-reasoning / local models have a longer time-to-first-token: the
      // slow-response hint must wait for THIS provider's typical latency
      // instead of a fixed 15s that would cry wolf on deepseek-reasoner.
      const hintAfterMs = firstTokenHintTimeoutMs(config.provider, config.model || customDefaultModel(config.customProviders ?? [], config.provider));
      startThinkingTimer(card, { hintAfterMs });
      scheduleNetDiagnosis(card, hintAfterMs);
      return card;
    };
    // reopen 恢复卡时计时线用同一参数(openThinkingCard 同款),不复制表达式。
    const reviveThinkingTimer = (card: ThinkingCardHandle): void => {
      const hintAfterMs = firstTokenHintTimeoutMs(config.provider, config.model || customDefaultModel(config.customProviders ?? [], config.provider));
      startThinkingTimer(card, { hintAfterMs });
      scheduleNetDiagnosis(card, hintAfterMs);
    };
    // ── 首字前的等待卡：延迟出卡（2026-10-30 真机判例） ────────────────────
    // deepseek hello 首字 1-2s、glm-5.3-flash reasoning 首字 1-4s（z.ai 端点
    // 当日实测，思考参数各形态不敏感）——回合开局立刻开等待卡，快回合就是
    // 一闪而过的杂讯卡（用户点名「这个等是怎么发生的」）。卡是给「安静」用
    // 的：延迟窗内正文/思考/工具行先上屏，就当没这回事；慢回合到期出卡，
    // 默认「思考」标签+点画动画即心跳。标签不再点名「等首字」——等待是
    // 常态不是异常，常态不念叨（期1 呈现纪律的漏网收口）。
    const PREFLIGHT_CARD_DELAY_MS = 1_200;
    let preflightCardTimer: number | undefined;
    const cancelPreflightCard = (): void => {
      if (preflightCardTimer !== undefined) {
        clearTimeout(preflightCardTimer);
        preflightCardTimer = undefined;
      }
    };
    const schedulePreflightCard = (): void => {
      if (thinkingCard || preflightCardTimer !== undefined) return;
      preflightCardTimer = window.setTimeout(() => {
        preflightCardTimer = undefined;
        if (gen !== this.generation || this.abortController?.signal.aborted) return;
        if (thinkingCard) return;
        thinkingCard = openThinkingCard();
        thinkingCard.card.classList.add('waiting');
        this.scrollUi(chatEl);
      }, PREFLIGHT_CARD_DELAY_MS);
    };
    // `null as … | null`: TS control-flow can't see the assignment inside
    // maybeShowAssessment() (a closure), so without the widening cast it keeps
    // narrowing assessmentFlow to null and the later `if (assessmentFlow)`
    // reads see type `never` (same pattern as planCard below).
    let assessmentFlow: AssessmentFlowHandle | null = null as AssessmentFlowHandle | null;
    // planCard 住 try 块外：endThinking 的轻轮次撤除护栏要在闭包里读它
    // （工作轮留卡）。同款 widening cast，理由同上——赋值发生在下方闭包里。
    let planCard: PlanCardHandle | null = null as PlanCardHandle | null;
    try {
      if (turnController.signal.aborted) {
        keepOrDropUserBubble('已暂停：你的请求已保留在对话中。');
        return;
      }
      // ── 回合开头的事实收集 ──────────────────────────────────────────────
      // 「计划态判定 + 调度事实」都只读回合开始时的状态（config 与上一回合
      // 留下的计划/历史），不依赖工作区、记忆或运行时探针。回合前的语义路由
      // 已整体退役（2026-11-06）：主请求零预判秒发，workflow 编译在探针之后
      // 同步完成（compileTurnRoute，纯机械）。
      const forcedMode: TaskMode | undefined =
        config.taskMode && config.taskMode !== 'auto' ? config.taskMode : undefined;
      // A plan that already reached its final "## 计划 n 已完成" (or the turn-end
      // completion dispatch) is DONE — its progress model status is 'complete'. A
      // subsequent user message ("页面很丑，改一下" / a brand-new tweak) must NOT
      // be treated as a continuation of that finished plan: the old plan card
      // stays in the transcript as history, but the request is a fresh task that
      // may or may not spawn its own new plan. Treating a finished plan as still
      // active made the agent answer "收到，我们继续处理第 x 阶段的第 y 个 Todo"
      // even though the project was already delivered.
      const activePlanFinished =
        this.activePlanProgress?.getSnapshot().status === 'complete' ||
        this.activePlanCardSnapshot?.complete === true;
      const continuingPlan = !activePlanFinished && this.activeComplexPlan !== null && this.hasHistory && !forcedMode;
      const planPauseRequested = !activePlanFinished && this.activeComplexPlan !== null && !this.hasHistory && !forcedMode;
      // ── 智能上下文切换（2026-12-26）─────────────────────────────────────
      // 轻聊回合只带人物核心 + 最近对话，不挂工具/技能/工作区上下文；同一会话
      // 里下一句要做事时自动切回任务档。任务档有效窗口封顶（不随 1M 窗口全量
      // 重发），由 ContextEngine 的摘要 + 滑动窗口在有界预算里滚动。
      // P1-4：chat 档模型判定「这轮其实需要任务档」后，宿主用 forceWork 把
      // 同一句请求重跑一次；这是唯一允许绕过机械判据的入口，记独立 reason。
      const contextDecision = opts.forceWork
        ? { mode: 'work' as const, reason: 'chat-escalation' }
        : resolveContextMode({
            userText,
            hasImages: userImages.length > 0,
            hasAttachments: (userMessageAttachments?.length ?? 0) > 0,
            forcedMode,
            activePlan: !activePlanFinished && this.activeComplexPlan !== null,
            continuing: confirmationReplyExpected,
            hasHistory: this.hasHistory || this.messages.length > 0,
            // 最近一次任务档计入会话态（不只看上一回合）：任务→谢谢→追问仍要
            // 留在任务档，否则轻聊投影裁掉工具结果导致失忆。
            previousMode: (this.hasHistory || this.messages.length > 0) ? this.lastWorkContextMode : undefined,
          });
      const chatTurn = contextDecision.mode === 'chat';
      // 实时问答档（天气/航班/日期等）：工作档的精简工具面，跳过项目约定、
      // 技能索引、完整记忆注入与后台压缩/探针，避免 6 轮问答反复重发十几 k 固定成本。
      const liveTurn = !chatTurn && contextDecision.toolProfile === 'live';
      chatEscalationFilter = chatTurn && !opts.forceWork ? new ChatTaskEscalationFilter() : undefined;
      this.activeContextMode = contextDecision.mode;
      if (contextDecision.mode === 'work') this.lastWorkContextMode = 'work';
      const availableInputTokens = resolvePromptBudget(
        promptBudgetForProvider(config.customProviders, config.provider, config.model, config.providerOverrides, config.capabilityProbes),
      ).availableInputTokens;
      const contextBudgetCapTokens = contextBudgetForMode(contextDecision.mode, availableInputTokens);
      // 裁决实例：插话裁决要的是「时机×内容」那一下判断，不是一段思考散文，
      // 而暗推理会把预算整个吃掉（见 judgeLlm 字段注的实测数字）。
      // 刀 4.2 判例轻档：phaseModels.judge 配了轻模型时，这个缝整体换轻模型
      // ——插话分类/聚焦点名这类「判断但轻」的调用走轻档；没配时保持主模型
      // + 关暗思考。（回合前的语义路由已退役 2026-11-06：路由不再消费这个
      // 实例，judgeLlm 只剩插话裁决一个消费方。）
      // 第 6 期：disableThinking 只有 GLM 端真有「关思考」开关（thinking:
      // disabled）；别的 provider 会给 undefined，于是回落到 reasoning_effort
      // 的每模型默认（推理模型往往就是 medium）。再显式压一档到 low：
      // 判例只产一个小 JSON，不需要深度推理，把首字从十几秒拉回秒级。
      // lightOpts = 「不值得为一段深度思考空等」的共用轻档：插话裁决这一缝，
      // 以及下面按形态判定为寒暄的主回合共用（见 isLightShapedTurn）。
      const lightOpts = { disableThinking: true, reasoningEffort: 'low' } as const;
      const judgeModel = judgeModelFor(config.phaseModels, config.model);
      this.judgeLlm = judgeModel
        ? createLLMAdapter({ ...config, model: judgeModel }, lightOpts)
        : createLLMAdapter(config, lightOpts);
      // All setup that could throw synchronously (adapter creation, agent construction)
      // Memory skill toggle: when disabled, skip learning + memory injection.
      const memoryEnabled = config.skills?.memory ?? true;
      if (memoryEnabled && !chatTurn && !liveTurn) {
        const entries = harvestUserPreferences(userText, {
          sessionId: this.sessionId,
          projectPath: effectiveWorkspace,
        });
        await Promise.all(entries.map(e => memoryStore.add(e).catch(() => '')));
      }
      // Persona + tool list are split by the effective workspace: an
      // application temporary workspace is a real filesystem root for this
      // session, while web tools remain available independently.
      const usingTemporaryWorkspace = !sendWorkspace && !!effectiveWorkspace;
      // Eager feedback 的延迟版（2026-10-30）：preflight 立即开卡在快回合
      // （deepseek hello 首字 1-2s、glm reasoning 首字 1-4s）读作一闪而过
      // 的杂讯卡（用户点名）。改为 1.2s 延迟排程——排程窗内首字/工具行先
      // 上屏就当没这回事，慢回合到期照常出卡。任务分析回合在下方拿到早卡
      // 时立即开（有真实 trace 要写），不受此闸。
      schedulePreflightCard();
      // One-shot runtime probe (node/bun/python3/rustc/git versions) — the cached
      // promise resolves in ms after the first send; awaiting here guarantees
      // the first turn already carries the runtimes line in its prompt.
      const probeStartMs = performance.now();
      const probe = ensureRuntimesProbed(this.abortController?.signal);
      // 输在竞争里的那一侧（探针慢于软等待、或中止事件后到）不得变成未处理 rejection。
      probe.catch(() => {});
      await settleWithin(probe, PROBE_SOFT_WAIT_MS);
      turnTiming.probeMs = Math.round(performance.now() - probeStartMs);
      let systemPrompt = '';
      // L2 per-request context (promptLayers.ts): task-specific fragments ride
      // with the USER message via composeUserTurn, not the system prompt.
      let userBuildProtocol: string | undefined;
      let userPlan: string | undefined;
      // 刀 1.1：本回合计划声明的验证清单，从规划块带回收尾闸门（规划块与
      // 事件循环不同层作用域，清单经这里过桥）。
      let gatePlanVerification: PlanVerificationSpec[] | undefined;
      let taskContract: TaskContract | undefined;

      // ── 思考档：形态判据（预判层退役 2026-11-06）─────────────────────────
      // 没有路由裁决了，档位由纯机械形态决定：寒暄形状（短输入、无代码块、
      // 无 URL、会话历史里没有工具活动）走轻档，其余一律主档——不确定就当
      // 复杂。2026-10-30 z.ai 端点四参数形态复测（hello，各 2-3 轮）：thinking
      // 各形态首字无显著差异——轻档的杠杆只在 DeepSeek/OpenAI 系推理模型的
      // reasoning_effort 上；判错方向是安全的（寒暄误判主档只慢一两秒，
      // 工作误判轻档被工具历史判据挡住）。
      const historyHadToolUse = this.messages.some((m) => m.role === 'tool');
      // 轻聊档连历史里做过工具活也不升档：这一轮本身只是寒暄/常识问答。
      const lightTurn = chatTurn || isLightShapedTurn(turnShape(userText), forcedMode, historyHadToolUse);
      // 嘴/手分开（2026-10-28 细化 1）：主流 THINK 流适配器经 wrapThinkStream
      // 包一层——进流 +1、finally -1，isThinkingStreamActive 读这个计数。
      // P1-c：主回合的每个 chat_stream 都带当前会话 id，Rust 侧把文本增量
      // 追加到 turn.journal.jsonl。judge/plan/phase 等辅助适配器不写，
      // 避免把内部提示混进崩溃打捞文本。
      // 会话努力档（阶段 1）：作为工厂缺省的 reasoningEffort——优先级低于单轮
      // 覆盖（lightTurn 的 lightOpts 整对象展开在后仍生效）、高于每模型行/auto。
      // 'auto'/缺席时不传该键，resolve 行为与不加此参逐字节一致。
      const sessionEffort = config.sessionEffort && config.sessionEffort !== 'auto' ? config.sessionEffort : undefined;
      const llm = this.wrapThinkStream(createLLMAdapter(config, {
        ...(sessionEffort ? { reasoningEffort: sessionEffort } : {}),
        ...(lightTurn ? lightOpts : {}),
        journalSessionId: sendSessionId,
      }));
      this.turnLlm = llm;
      // 规划实例：planByThinking 的流式思考轮走它。GLM 端点上关暗思考
      // （planThinkingOffExtraBody），让「当着用户想」的第一个字秒级出现——
      // 死空气是上一版回归的根因（75s 无人说话，用户以为死了）。
      // 其他 provider 不给开关（planThinkingOffExtraBody 返回 undefined），
      // 于是回落到 reasoning_effort，与主回合行为一致。
      this.planLlm = createLLMAdapter(config, { disableThinking: true });
      // 9.2 — per-phase model routing (experimental). Each phase naming a
      // different model gets its own same-provider adapter through the shared
      // factory; blank / main-model entries fall through to `llm` via the E0.3
      // fallback contract (llmForPhase). Built once per turn — the factory
      // resolves provider key + protocol and is not free.
      const phaseOverrides = phaseModelOverrides(config.phaseModels, config.model);
      const phaseAdapters = new Map<EngineLlmPhase, LLMAdapter>();
      for (const [phase, model] of Object.entries(phaseOverrides) as [EngineLlmPhase, string][]) {
        if (phase === 'REFLECT') continue;
        // THINK 相位路由的适配器同样是主流思考流——同包计数；其余相位走
        // complete()（旁答/judge），与「嘴」无关。
        phaseAdapters.set(phase, phase === 'THINK'
          ? this.wrapThinkStream(createLLMAdapter({ ...config, model }, sessionEffort ? { reasoningEffort: sessionEffort } : {}))
          : createLLMAdapter({ ...config, model }, sessionEffort ? { reasoningEffort: sessionEffort } : {}));
      }
      // 后台反思/旁答始终走轻档：关暗思考（支持的 provider）+ 低档推理 +
      // 短输出上限；模型若仍长思考会被输出预算截断，按 Harness 契约回落模板
      // lesson，不让后台调用吃掉几十 K reasoning（2026-12-26 真机判例）。
      // 端点若没有可压住暗思考的旋钮（已知推理族但不认 reasoning_effort、
      // 也没有关思考开关），轻档形同虚设：不建 REFLECT 适配器、关掉反思
      // LLM 调用与旁答，直接优先模板 lesson / 收尾统一作答（backlog 5）。
      const reflectModel = phaseOverrides.REFLECT ?? config.model;
      const auxLightSupported = supportsLightAuxCall({
        provider: config.provider,
        model: reflectModel,
        customProviders: config.customProviders,
        providerOverrides: config.providerOverrides,
      });
      this.turnAuxLightSupported = auxLightSupported;
      if (auxLightSupported) {
        phaseAdapters.set('REFLECT', createLLMAdapter(
          { ...config, model: reflectModel },
          { disableThinking: true, reasoningEffort: 'low', maxTokens: REFLECTION_MAX_TOKENS },
        ));
      }
      const llmFor = (phase: EngineLlmPhase) => phaseAdapters.get(phase);
      // 插话重构 — side-channel mid-run questions answer on the REFLECT-phase
      // (cheap) adapter when routing is on, else the main model.
      this.turnPhaseLlm = phaseAdapters.get('REFLECT');
      this.turnLlmFor = llmFor;
      const toolAdapter = this.getOrCreateSessionToolAdapter(effectiveWorkspace, config, sendSessionId);
      // B-P3b-1 支级 worktree（桌面端口）：与支级写账同一个开关——只有开了
      // overlay 的会话才给 isolate 面。git 走 workspace.ts 那条 execute_command
      // 通路，工作树里的工具面是一份绑定到那个目录的适配器（读/写/命令都在里面）。
      const branchWorktree = effectiveWorkspace && config.branchOverlay === true
        ? new BranchWorktreeManager({
            git: tauriGitRunner(),
            pureHome: await join(await homeDir(), '.pure'),
            workspace: effectiveWorkspace,
            sessionId: sendSessionId,
            toolsFor: (workspace) => createToolAdapter(workspace, config, `${sendSessionId}-branch`),
          })
        : undefined;
      this.snapshotPort = toolAdapter.getSnapshotPort?.();
      this.onSnapshotChanged?.(!!this.snapshotPort?.getLatestWriteBatch());

      // Skill toggles: when a skill is disabled, drop its matching subagent so
      // the LLM can't delegate work it would expect to succeed (web_researcher
      // ↔ web-research, code_reviewer ↔ code-review, planner ↔ planning).
      // `undefined` keeps the full built-in set (CodingAgent defaults to
      // BUILT_IN_SUBAGENTS).
      // BUILT_IN_SUBAGENTS (code_reviewer / project_auditor) plus the coding
      // roles (task_planner / code_editor / deep_thinker / ui_designer /
      // bash_executor / researcher). Skill toggles gate by role name.
      const allSubagents = [...BUILT_IN_SUBAGENTS, ...CODING_AGENT_ROLES];
      // 阶段 13.2 — declarative roles from ~/.pure/subagents/ join the
      // delegation surface. They skip the skill toggles (they aren't skills)
      // and can never shadow a built-in (the compiler rejects the collision).
      const externalSubagents = (await loadGuiExternalSubagents()).map((entry) => entry.def);
      // 13.4 — external script tools: compile + register alongside built-ins
      // (MCP-same pathway). Collision with built-in names is rejected here —
      // the ToolRegistry would otherwise silently replace the built-in.
      const { tools: externalTools, execs: externalToolExecs, marked: externalToolMarkers } = await loadGuiExternalTools();
      const builtinToolNames = new Set(BUILT_IN_TOOLS.map((t) => t.name));
      const safeExternalTools = externalTools.filter((t) => {
        if (builtinToolNames.has(t.name)) {
          console.warn(`[external-tools] "${t.name}" collides with a built-in — skipped`);
          return false;
        }
        return true;
      });
      // 13.3 — overlays load alongside the roles; unknown-role files are
      // rejected at compile time against the full delegable surface.
      const personaOverlays = await loadGuiPersonaOverlays(
        [
          ...BUILT_IN_SUBAGENTS,
          ...CODING_AGENT_ROLES,
          ...(await loadGuiGeneratedRoles()).map((entry) => entry.def),
        ].map((def) => def.name),
      );
      const subagents = (() => {
        const keep = allSubagents.filter((def) => {
          if (def.name === 'task_planner') return config.skills?.planning ?? true;
          if (def.name === 'code_reviewer') return config.skills?.['code-review'] ?? true;
          if (def.name === 'project_auditor') return config.skills?.['code-review'] ?? true;
          if (def.name === 'researcher') return config.skills?.['web-research'] ?? true;
          return true;
        });
        const kept = keep.length === allSubagents.length ? undefined : keep;
        if (!externalSubagents.length) return kept;
        return [...(kept ?? allSubagents), ...externalSubagents];
      })();

      // Names of every subagent the model may delegate to — used to tag a
      // subagent's tool row so its activity card can trace back to it (Word-
      // comment style) and so trivial requests can stay single-agent.
      const subagentNames = new Set((subagents ?? allSubagents).map((d) => d.name));

      // Refresh mode + handler for this turn so a settings change (e.g.
      // toggling "自动放行命令") takes effect immediately on the next send
      // while keeping the session's approval cache alive.
      this.permissionManager.setMode(mapPermissionMode(config.permissionMode));
      // 只读模式（DONT_ASK）也要吃到设置页的逐类放行开关：纯判定面接线。
      this.permissionManager.setAutoJudge((ctx) => settingsAutoApproves(config, ctx.tool));
      this.permissionManager.setRequestHandler(createPermissionHandler(
        config,
        () => this.transcriptTarget(),
        this.sessionId || sendSessionId,
      ));

      // Rebuild MCP when the session identity or MCP config changed since the
      // last init. MCP transports are session-bound (the Rust subprocess
      // registry keys them by sessionId), so reusing a client across sessions
      // would leave subprocesses under a stale session AND ignore config edits
      // made in Settings. disconnectAll() closes every transport, killing the
      // spawned servers, before the next deferred init reconnects under the
      // new sessionId/config.
      if (this.deferredInitDone && (
        this.mcpSessionId !== sendSessionId ||
        this.mcpConfigSnapshot !== JSON.stringify([config.mcpServers ?? [], mcpProxyUrl(config)])
      )) {
        this.disconnectMcpClient();
      }

      // Text-to-image capability for this turn: true when the connected
      // provider/model exposes an OpenAI-compatible images API (explicit
      // provider setting or image-capable model name). When true the model
      // gets the generate_image tool and image requests render as <img> cards;
      // when false (DeepSeek/Qwen/GLM default) SVG remains the output path.
      const imageGen = imageGenEnabled(config.customProviders, config.provider, config.model);

      // ── request_plan 桥（决策边界刀 2，2026-11-07）──
      // 「何时规划」归模型：引擎首回合清单里有 request_plan 工具，模型流内
      // 自决调用后，这里桥接 send() 机械路径同源的规划编排（planByThinking
      // + 思考窗吸收 + 出卡 + 直批）。桥面比机械路径窄：引擎已在跑（无思考
      // 卡可揭、无评估卡阶段可落定、无模式气泡），批准语义恒为自动（2026-09-17
      // 产品决策），计划产物随工具结果回填——回合组装已发生，引擎语境不走
      // renderTurn 的 plan 分区。defs() 按回合状态判在场：首回合、无既存
      // 计划、无显式模式（那些走机械路径）；一回合一调（调过即收）。
      let bridgePlanRequested = false;
      const planControlDefs = (): ToolDefinition[] => {
        if (bridgePlanRequested) return [];
        if (forcedMode) return [];
        if (continuingPlan || planPauseRequested) return [];
        if (this.hasHistory || this.activeComplexPlan) return [];
        return [REQUEST_PLAN_TOOL_DEF];
      };
      const runBridgePlanning = async (toolCall: ToolCall, signal?: AbortSignal): Promise<ToolResult> => {
        const started = Date.now();
        bridgePlanRequested = true;
        const base = { id: toolCall.id, toolName: REQUEST_PLAN_TOOL_NAME };
        // focus：模型给的规划侧重点（可选），并进思考请求正文——它想先弄清
        // 什么，规划就先想什么。
        let focus = '';
        try {
          focus = ((JSON.parse(toolCall.function.arguments || '{}') as { focus?: string }).focus ?? '').trim();
        } catch { /* 无参调用合法 */ }
        let bridgeUserText = focus ? `${userText}\n\n【规划时请先弄清楚】${focus}` : userText;
        const bridgeUserImages = [...userImages];
        this.interjectOrchestrator.openPreflightWindow();
        let thought: Awaited<ReturnType<ChatController['planByThinking']>>;
        try {
          for (;;) {
            // 模型流内自决的规划同样先读真实代码（2026-11-17）：它已经能看到
            // 工具结果，但规划请求是独立的——不带上快照，卡片又会建在想象上。
            // 每轮重采：重启时并进来的补充可能点名了新文件。
            const bridgeEvidence = await gatherPlanEvidence(toolAdapter, effectiveWorkspace, bridgeUserText);
            thought = await this.planByThinking(chatEl, bridgeUserText, bridgeUserImages, needsDeliveryGate, undefined, workOrderRegister, bridgeEvidence);
            if (signal?.aborted || this.abortController?.signal.aborted) break;
            if ((this.interjectOrchestrator.pendingPreflightCount() > 0 || thought?.restarted) && thought !== null) {
              bridgeUserText = this.applyPreflightSupplements(bridgeUserText, bridgeUserImages);
              this.interjectOrchestrator.markPreflightRethink();
              this.addStatusBubble('已并入补充，重新规划…', false, false, 'info');
              continue;
            }
            break;
          }
        } finally {
          this.interjectOrchestrator.closePreflightWindow();
        }
        bridgeUserText = this.applyPreflightSupplements(bridgeUserText, bridgeUserImages);
        // 押账：叙述插在用户请求后面（canonical 时序契约与机械路径同款）；
        // 桥在回合内，合并点（完成/中断/暂停提交）照常消费。
        if (thought?.narration) this.pendingPlanNarration = thought.narration;
        const bridgePlan = thought?.plan ?? null;
        if (!bridgePlan) {
          if (thought?.narration) {
            // 有思考、没解析出结构化步骤：不放假卡（与机械路径同契约）。
            this.addStatusBubble(t('plan.narrationNoPlan', '思路讲完了，结构化步骤没能从里面解析出来——不硬凑卡片了，我按刚才的思路直接开工。'), false, false, 'info');
            return {
              ...base,
              success: true,
              result: `规划思考已完成（叙述已当着用户展示），但没有解析出结构化步骤——按下面这段思路直接推进，不要硬凑步骤：\n\n${thought.narration}`,
              duration: Date.now() - started,
            };
          }
          return {
            ...base,
            success: true,
            result: '规划没有落地（超时或没有产出有效内容）。按你自己的判断直接推进任务。',
            duration: Date.now() - started,
          };
        }
        // 并行角色标注与收尾闸清单（与机械路径同款）：推荐里可并行的角色域
        // 对到独立只读步骤；验证清单过桥到闸门口。
        const planStrategy = adaptiveControlPlane.select({
          prompt: bridgeUserText,
          environment: {
            now: Date.now(),
            projectPath: sendWorkspace || undefined,
            hasWorkspace: Boolean(sendWorkspace),
            toolCount: effectiveWorkspace ? 1 : 0,
            verifierAvailable: true,
            memoryAvailable: true,
          },
        });
        const finalPlan = markParallelPlanSteps(bridgePlan, planStrategy.parallelRoles);
        gatePlanVerification = finalPlan.verification;
        // 出卡（新卡精简版：桥一回合一卡，无 update 分支）+ 直批（自动语义）。
        const planSeq = ++this.planSeqCounter;
        this.activePlanSeq = planSeq;
        const bridgeProgress = new PlanProgressModel(finalPlan, 'active', 1, 1, needsDeliveryGate, planSeq, bridgeUserText);
        this.activeTaskScript = createTaskScript(finalPlan);
        this.sessionLedger = recordPlan(this.sessionLedger, {
          ts: Date.now(),
          planText: JSON.stringify(finalPlan),
          planSeq,
          reason: bridgeUserText,
        });
        const bridgeCard = createPlanCard(finalPlan, false, bridgeProgress, () => this.activeTaskScript);
        this.appendToTranscript(bridgeCard.el);
        this.activePlanCardHandle = bridgeCard;
        this.bindActivePlanProgress(bridgeProgress, sendSessionId, sendWorkspace);
        this.scrollUi(chatEl);
        this.activeComplexPlan = finalPlan;
        this.activePlanNumber = 1;
        this.activeTodoNumber = 1;
        this.activePlanStarted = false;
        bridgeCard.setActivity('方案已经整理好，马上从第一项开始验证。');
        // 路径核对的结果也回给模型（2026-11-17）：卡已出，但按不存在的路径
        // 施工是执行期才爆的错——事实此时交回，它下一步就能改路。
        const bridgeUnresolvedNote = finalPlan.unresolvedPaths?.length
          ? `\n\n路径核对（按出卡时的工作区快照）：以下路径没找到——${finalPlan.unresolvedPaths.join('、')}。新建目标照常建；如果是既有文件/目录，动手前先核实真实位置。`
          : '';
        return {
          ...base,
          success: true,
          result: `规划已完成，步骤卡已出（${finalPlan.steps.length} 步）。按下面这份已批准的计划立即开工，不要再等待确认：\n\n${formatPlanForPrompt(finalPlan, needsDeliveryGate, true)}${bridgeUnresolvedNote}`,
          duration: Date.now() - started,
        };
      };

      // ── ask_user / present_options 交互卡（2026-11-30 / 2026-12-18）──
      // 清单面只在桌面端宿主注入；执行面在 ToolRegistry 按名转发到这里。
      // 卡片只活在当前回合的 DOM 里，提交后移除，随后上屏的是纯文字结果。
      // present_options 是 ask_user 的方案决策特化：同一张卡，但要求模型给出
      // 多方案 + 自己的推荐，用户选定前工具不返回，回合就停在这里等。
      const userInteraction: UserInteractionPort = {
        defs: () => [ASK_USER_TOOL_DEF, PRESENT_OPTIONS_TOOL_DEF],
        execute: async (toolCall, signal): Promise<ToolResult> => {
          const started = Date.now();
          const isPresentOptions = toolCall.function.name === PRESENT_OPTIONS_TOOL_NAME;
          const toolName = isPresentOptions ? PRESENT_OPTIONS_TOOL_NAME : ASK_USER_TOOL_NAME;
          const base = { id: toolCall.id, toolName };
          let parsed: unknown;
          try {
            parsed = JSON.parse(toolCall.function.arguments || '{}');
          } catch {
            return { ...base, success: false, error: `${toolName} 参数不是合法 JSON。`, duration: Date.now() - started };
          }
          let request;
          if (isPresentOptions) {
            const normalized = normalizePresentOptions(parsed);
            if ('error' in normalized) {
              return { ...base, success: false, error: normalized.error, duration: Date.now() - started };
            }
            request = normalized.request;
          } else {
            request = normalizeInteractionRequest(parsed);
            if (!request) {
              return {
                ...base,
                success: false,
                error: 'ask_user 参数不合法：至少需要一道带 label 的题；single/multi 至少要 2 个选项。',
                duration: Date.now() - started,
              };
            }
          }
          // 卡片占对话的一整行，插在本轮工具行前面；工具行在卡片存活期隐藏，
          // 收场后由 finalizeToolRow 在同一行落答案文字。
          const rows = document.querySelectorAll<HTMLElement>(`.tool-row-row[data-tool-name="${toolName}"]`);
          const anchor = rows[rows.length - 1] ?? null;
          const outcome = await askUserCard(request, { host: chatEl, anchor, signal });
          return {
            ...base,
            success: true,
            result: formatInteractionOutcome(request, outcome),
            duration: Date.now() - started,
          };
        },
      };

      const codingAgent = new CodingAgent({
        sessionId: this.sessionId,
        // 跨回合命令复用账（会话级，见 this.commandReuse）；开关关着就是 undefined。
        commandReuse: this.commandReuse,
        llm,
        llmFor,
        // 插话重构 — the engine pulls queued steers at each THINK boundary, so
        // a mid-run remark lands in the very next reasoning round instead of
        // killing the turn. 1a 定向投递：拉取者自带身份（分支由编排器包上
        // branchCallId/branchName，不带参 = 父引擎），按身份过滤投递与消费。
        // 插入点 P1（轮中消息边界，契约见 interjectionPort.ts）。
        // S2 第一刀 — 队列本体已抽住宿主无关的 SteerBus（语义真相一份）；
        // 这里只剩 GUI 特有的折入铺排，经父边界回调缝交给 bus（bus 不猜
        // 在飞状态，回调里自己判）。
        // B3.2：模型 steer_branch 走同一条队列（定向 target），用户插话优先。
        enqueueSteer: (target, message, source) => this.steerBus.enqueue({ message, target, displayText: '', source }),
        hasPendingUserSteer: (callId, branchName) => this.steerBus.entries().some((entry) =>
          entry.source !== 'model' && Boolean(entry.displayText) && steerDeliversTo(entry.target, { branchCallId: callId, branchName })),
        hasPendingModelSteer: (callId, branchName) => this.steerBus.entries().some((entry) =>
          entry.source === 'model' && steerDeliversTo(entry.target, { branchCallId: callId, branchName })),
        takeSteerMessages: async (recipient) => {
          // 分支拉取不铺排折入（bus 的身份检查本来会跳过回调）；早派 hold
          // 也只该等在父边界——分支的 THINK 不为别人的追加买单（刀 2.2）。
          if (recipient?.branchCallId) return this.steerBus.drain(recipient);
          // 呈现层契约（2026-10-28）：holdGate 已随刀 B 整件退役——嘴/手分开
          // 后父边界无闸可扣，这里只剩折入铺排一个职责。
          const folded = await this.prepareFoldDelivery();
          return this.steerBus.drain(recipient, () => folded);
        },
        // 代执行回合（2026-09-22 插话重设计）：委派收齐后的第一个 THINK 边界，
        // 宿主把 scope 追加包成普通委派调用交还引擎——引擎跳过本轮模型调用，
        // 让这些调用走原生 ACT 管线（ToolStarted 出卡片、SubagentActivity 流
        // 明细、ToolResult 收尾入档、会话回放恢复）。插入点 P2（委派收齐派发，
        // 契约见 interjectionPort.ts）。顺序由结构保证：追加结果
        // 落地前模型不会被咨询，"先汇总再补跑"没有发生的材料；卡片和正常委派
        // 完全同源，不再手搓任何 UI（此前的合成卡片/事件泵/思考卡接管全删）。
        takeSyntheticToolCalls: async () => {
          // 呈现层契约（2026-10-28）：P2 派发前的 holdGate 扣压已随刀 B 退役
          // （理由同 takeSteerMessages）。
          // 早派 hold（刀 2.2 早派版）：同一边界先等在途早派支落地——早派
          // 账已被 claimImmediate 领走（claimForSynthetic 的 delivered 跳过
          // 不会二次派发），这里等是为了其余代执行与追加产出的注入同轮发生。
          await this.awaitEarlyDispatches();
          if (this.hasDelegationInFlight()) return [];
          const calls: ToolCall[] = [];
          let foldinSeq = 0;
          // S2 第四刀 — 领用记账在 FoldInLedger（投递标记/水位/代执行 id）；
          // 任务书拼装与因果叙述是铺排，留宿主。
          for (const { fold, callId, role } of this.folds.claimForSynthetic({
            activityCount: this.agentActivities.length,
            lastAgentRole: () => this.agentActivities[this.agentActivities.length - 1]?.agentName,
            assignId: () => `foldin_${Date.now()}_${foldinSeq++}`,
          })) {
            // 子代理没有对话上下文——fold.text 是用户原话速记（"新增一个平台，
            // 爱奇艺"），原样当任务书它只能瞎猜调研对象（2026-09-22 实测跑成了
            // 爱奇艺开放平台 API 文档）。任务书必须带上主任务原文，并约束它
            // 只补追加项、口径与兄弟调研对齐。
            const brief = `用户的主任务：「${userText}」。任务进行中用户追加了新要求：${fold.text}。请只针对这项追加内容完成工作，口径与主任务其他部分一致（如调研需给出时间范围、来源、关键事实与遗留风险），不要重复主任务已覆盖的其他对象。`;
            calls.push({ id: callId, index: calls.length, function: { name: role, arguments: JSON.stringify({ prompt: brief }) } });
          }
          // 分支级继续（第 2 期第三刀）：点名续跑的那支用**原始参数**同参
          // 重派——稳定 sessionId 命中 checkpoint，子引擎 continue。引擎
          // 沉默（branchResumeReceipt 已随刀 A2 退役）：续跑状态由活动面板
          // 呈现；checkpoint 命中与否的诚实二分只对模型走（兜底指令）。
          for (const resume of this.delegationControl.takeResumes()) {
            calls.push({ id: `resume_${resume.callId}`, index: calls.length, function: { name: resume.name, arguments: resume.args } });
          }
          return calls;
        },
        // S2 第三刀 — 起飞闸整体委托 DelegationControlPlane（宿主无关，
        // CLI/通道同接）：参数捕获、区分词匹配、一次性消费、合成重派豁免
        // 都住在 plane 里（语义与原闭包逐条一致，见 delegationControl.ts
        // 的方法级注释与测试）。
        gateDelegations: async (calls) => this.delegationControl.gate(calls, subagentNames),
        // request_plan 规划控制面（决策边界刀 2）：清单面 planControlDefs
        // 每 THINK 轮重算（首回合且无既存计划才在场），执行面 runBridgePlanning
        // 桥接机械路径同源的规划编排。CLI 不注入（无 UI 编排面，维持现状）。
        planControl: { defs: planControlDefs, execute: runBridgePlanning },
        userInteraction,
        toolAdapter,
        subagents,
        personaOverlays,
        // 13.4 — external script tools join the registry (MCP-same pathway);
        // the executor routes through the tool adapter's execute_command.
        // 停用看门狗的宿主缝也在这里接上：不接就没有计数，也就没有这道门。
        ...(safeExternalTools.length > 0 ? {
          externalTools: safeExternalTools,
          externalToolExecs,
          // 计数从同一次扫描灌进来：每回合新建的 host 若从零开始，这道门就只
          // 在「同一回合内连挂 3 次」时触发，跨回合的慢性损坏永远抓不到。
          externalToolQuarantine: createToolQuarantineHost({
            seed: externalToolMarkers,
            // 「出卡」这半句在这里兑现：模型当场看得见（工具列表里它消失了），
            // 用户也看得见（一条不会自己消失的通知，带证据与恢复路径）。只往
            // 控制台写等于这道门悄悄改了用户的能力面——那正是纪律 2 要防的。
            onQuarantined: (card) => {
              showToast(
                `已自动停用工具 ${card.toolName}：${card.evidence}。${card.reason.replace(card.toolName, '').trim()}`,
                12_000,
              );
            },
          }),
        } : {}),
        // In-memory subagent checkpoint store: lets the GUI resume a sub-task
        // after a stop + continue in this same conversation.
        stateStore: this.subagentStore,
        // With either a user workspace or an application temporary workspace,
        // defer to the live ToolRegistry so filesystem tools, subagents, and
        // MCP tools registered after construction are visible to the LLM.
        // generate_image joins the tool list when the provider supports
        // text-to-image (imageGen flag below) — otherwise models answer image
        // requests with ```svg blocks as before.
        toolsDefs: chatTurn ? [] : effectiveWorkspace ? undefined : [
          ...(config.toolBrowser ? WEB_TOOL_DEFS : []),
          ...SYS_INFO_DEFS,
          ...DYNAMIC_CAPABILITY_TOOL_DEFS,
          ...(desktopAppToolkitEnabled() ? DESKTOP_APP_TOOL_DEFS : []),
          ...(imageGen ? [IMAGE_GEN_TOOL_DEF] : []),
          // 纯聊天（无工作区）也保留交互卡：提问与方案选择跟文件系统无关。
          ASK_USER_TOOL_DEF,
          PRESENT_OPTIONS_TOOL_DEF,
        ],
        contextMode: contextDecision.mode,
        contextModeReason: contextDecision.reason,
        toolProfile: contextDecision.toolProfile,
        contextBudgetCapTokens,
        budget: DEFAULT_BUDGET,
        // P3-3 — 同一执行池内在飞读上限（Settings 尚无输入行，
        // 缺省走协调器默认 5；config.maxReadConcurrency 存在时生效）。
        maxReadConcurrency: config.maxReadConcurrency,
        // 后台委派（2026-11-18 档二）：默认开，config.detachDelegations ===
        // false 时退回同步委派（kill switch，不必回退版本）。
        detachDelegations: config.detachDelegations !== false,
        // B-P3a-2b：支级写账开关的桌面端口（CLI 侧是 PURE_BRANCH_OVERLAY=1）。
        // 默认关 = 写透；开了以后编辑只进支账，模型用 merge_branch 才落盘。
        branchOverlay: config.branchOverlay === true,
        // B-P3b-1：支级 git worktree（模型用 isolate:'worktree' 请求）。
        ...(branchWorktree ? { branchWorktree } : {}),
        // 下层 AGENTS.md 的引擎侧通路：模型真读了哪个文件，那个目录的规则
        // 就进下一轮（请求文本里的路径提示仍是提前量）。conventionsDelivered
        // 是会话级「已进转录」账，跨轮复用后长会话不重复注入同一份规则。
        workspaceConventions: !chatTurn && !liveTurn && effectiveWorkspace
          ? guiWorkspaceConventions(effectiveWorkspace, this.conventionsDelivered)
          : undefined,
        conventionsPreloaded: () => guiPreloadedNestedSources,
        conventionsDelivered: this.conventionsDelivered,
        // 生产侧并行提醒的回合中途通道（run4 判例：envFacts 只在 send 装配
        // 生效，单 send 长回合必须走引擎内部消息缝）。取走即清——同一处方
        // 只付一次 token；下次过阈会再记。
        pullTurnParallelNudge: chatTurn || liveTurn ? undefined : () => takeBuildParallelNudge(),
        // 并行提醒的回合账在引擎里（2026-11-23 收口）：宿主只回答「这次调用
        // 是不是委派」——委派出现后引擎就不再催拆分。
        isDelegationCall: (toolName) => subagentNames.has(toolName),
        // Cross-session memory: passed only when the Memory skill is enabled;
        // the Harness composes it into the system prompt at session start.
        memory: memoryEnabled && !chatTurn && !liveTurn ? memoryStore : undefined,
        // P0 棘轮 + P3-3 — 进化总开关默认关闭（opt-in）：只有显式 true
        // 才写归因记录、开启 E1.1 反思器与子代理记忆注入；默认路径仍保留
        // 显式技能沉淀、记忆健康分与归因/回滚读取。
        evolutionEnabled: config.skills?.evolution === true,
        // 轻档不可用的端点直接跳过反思 LLM（模板 lesson 兜底）。
        reflection: { enabled: this.turnAuxLightSupported },
        onAuxUsage: (kind, usage) => this.recordAuxUsage(kind, usage),
        injectedSkills: chatTurn || liveTurn ? [] : [
          ...(config.hubSkills ?? []).filter((s) => s.enabled).map((s) => s.name),
          ...(await loadAppSkills(effectiveWorkspace)).map((s) => s.name),
        ],
        // Skill 索引进子 agent（2026-11-12，渐进披露对齐）：闭包与上方
        // assemble 的 skills 同源（hub 索引型 + app skills；子 agent 恒
        // 有文件系统，path 型索引不剥——委派只在 workspace 模式可发）。
        // spawn 时实时解析：同回合安装的 skill 在 loadAppSkills 的 30s TTL
        // 窗口内即见。
        subagentSkillsProvider: async () => [
          ...(config.hubSkills ?? []),
          ...(await loadAppSkills(effectiveWorkspace)),
        ],
        // E1.2 — cross-session failure history: traps past sessions recorded
        // in error_pattern memories escalate the failure ladder immediately.
        // 只读当前项目（无工作区即 '' 桶）——list 不传 projectPath 会返回全项目，
        // A 项目的失败教训会污染 B 项目的失败阶梯（跨项目串台）。
        failureHistory: memoryEnabled && !chatTurn && !liveTurn
          ? failureHistoryFromMemories(memoryStore.list({ type: 'error_pattern', activeOnly: true, projectPath: effectiveWorkspace || '' }))
          : undefined,
        projectPath: effectiveWorkspace || '',
        workspaceAvailable: Boolean(effectiveWorkspace),
        promptAssembler,
        // T1 — 观测层只在「知道哪些工具名是角色」时才写 `delegations[]`
        // （PromptObservability.isDelegationRole），而这个判断是 CodingAgent 从
        // `config.observability` 装上去的。GUI 一直没传这个键，于是原本写在这里的
        // 一句 `config.observability?.setDelegationRolePredicate(...)` 整体静默
        // no-op：真机 32 条 agent_run 记录里 delegations 出现 0 次，设置页的成本
        // 视图（T4）因此永远读空，13.2 的试用制裁决也没有结局可读。这里补的就是
        // 那个键——与 main.ts 挂持久化 sink 的是同一个单例，GUI 的记账直接落 JSONL。
        observability: promptObservability,
        promptBudget: promptBudgetForProvider(config.customProviders, config.provider, config.model, config.providerOverrides, config.capabilityProbes),
        mcpClient: chatTurn || liveTurn ? undefined : this.mcpClient,
        mcpServers: chatTurn || liveTurn ? undefined : this.deferredInitDone ? undefined : (config.mcpServers ?? []),
        mcpExcludedPrefixes: config.mcpExcludedPrefixes,
        proxyUrl: mcpProxyUrl(config),
        permissionManager: this.permissionManager,
        // The engine verifier stays purely rule-based (non-empty-output check);
        // a hard failure there triggers an in-engine rewrite. No LLM re-check of
        // the final output surfaces internal verifier feedback to the user.
        verifier: createDefaultVerifier(),
        // Anti-stall guard: when the model ends its round with plain text while
        // plan stages remain, the engine re-enters THINK with a continue
        // directive instead of completing the turn. Independent of the
        // round-based auto-continue chain: the guard keeps the CURRENT turn
        // alive (bounded, 3 chances); the chain decides whether ANOTHER user
        // turn starts at all.
        // 2026-10-31 审计 P1-4：开关语义收拢——「关闭自动续跑」必须没有任何
        // 自动续。回合内 guard 与轮次链此前各自为政，用户关掉设置里的开关后
        // 引擎仍会续着走，观感就是开关撒谎；现在二者同闸（字段保留，将来要
        // 「关链留 guard」的细分随时可拆）。
        continueGuard: (config.planContinueGuard === false || config.autoContinue !== true)
          ? undefined
          : (args) => this.planContinueGuard(args),
        // Surface each spawned subagent as a live "which agent is working" card.
        subagentProgress,
        // And feed the same activity into the engine's event stream so the
        // delegation card can live-stream interior progress (see the
        // SubagentActivity case below).
        subagentEvents: subagentEventFanout,
        // 9.1 — L3 rehydration: after a compaction drops messages, re-read the
        // files this session most recently wrote (through the SAME Tauri
        // read_file bridge the tools use, so path resolution matches) and
        // restate the live plan/todos. The model then resumes against the real
        // workspace instead of a summary's memory of it.
        rehydration: this.contextRehydration(),
      });
      // P2-a：引擎驱动面收口。工具注册/可见性/MCP 发现/交付核验仍在下面
      // 直接走 codingAgent——这次只把「谁跑回合」抽成可替换的宿主。
      const engineHost = new MainThreadEngineHost(codingAgent);
      // MCP warm-up: kick the transport handshake off HERE so it overlaps the
      // local preflight that follows, instead of being awaited on its own right
      // before the first model call. A cold stdio server (spawn + initialize)
      // used to spend the full budget serially in front of the first token.
      let mcpConnectPromise: Promise<void> | null = null;
      if (!this.deferredInitDone && !chatTurn && !liveTurn) {
        this.mcpSessionId = sendSessionId;
        this.mcpConfigSnapshot = JSON.stringify([config.mcpServers ?? [], mcpProxyUrl(config)]);
        this.mcpClient = codingAgent.mcpClient;
        this.codingAgentRef = codingAgent;
        if (this.mcpClient) {
          this.deferredInitDone = true;
          mcpConnectPromise = this.mcpClient.connectAll().catch((err: Error) => {
            console.warn('[pure] MCP connection failed:', err.message);
          });
        }
      }
      // Text-to-image support: computed once per send from the connected
      // provider/model (see imageGenContextFor). When enabled, register the
      // generate_image tool with the live registry so the LLM sees it in
      // workspace mode too, and the prompt contracts switch from SVG to
      // image-generation (SVG stays the automatic fallback on tool failure).
      if (imageGen) {
        codingAgent.toolRegistry.register({ ...IMAGE_GEN_TOOL_DEF, tags: [Tags.READ], riskLevel: 'low' });
      }
      // 模型可见清单吃设置页工具开关（isToolEnabled 未知名默认放行，
      // MCP/子代理/动态工具不受影响）——「关掉=从清单消失」对模型清单
      // 同样成立，不再「看得见调不动」。
      codingAgent.toolRegistry.setVisibilityGate((name) => isToolEnabled(name, config));
      // 错误台账（shared/errorLog.ts）：WebView 无直写盘面，经 Rust
      // gui_error_log 命令 append 进同一份 JSONL；桥不可用即丢（isTauri
      // 之外的 web 预览态 invoke 会炸，catch 兜住）。
      codingAgent.toolRegistry.setErrorLogSink((line) => {
        void invoke('gui_error_log', { entries: [line] }).catch(() => {});
      });
      for (const tool of DYNAMIC_CAPABILITY_TOOL_DEFS) {
        codingAgent.toolRegistry.register({
          ...tool,
          // 注册自定义 server 和连接候选同级危险：都会启动第三方进程/连远程
          // 服务，同为 DESTRUCTIVE/high 弹卡。
          // control_pure_instance 会动到另一扇窗口（发消息/切会话/关窗），
          // 归 EXTERNAL；list_pure_instances 仍是纯只读。
          tags: tool.name === 'connect_mcp_server' || tool.name === 'register_mcp_server' ? [Tags.DESTRUCTIVE]
            : tool.name === 'control_pure_instance' ? [Tags.EXTERNAL]
            : [Tags.READ],
          riskLevel: tool.name === 'connect_mcp_server' || tool.name === 'register_mcp_server' ? 'high' : 'low',
          serverName: 'pure-capabilities',
        });
      }
      this.dynamicMcpConnector = async (server, signal): Promise<DynamicMcpConnectionResult> => {
        let client = this.mcpClient;
        if (!client) {
          client = new MCPClient({
            servers: [],
            sessionId: sendSessionId,
            onToolDiscovered: (tool) => codingAgent.toolRegistry.register(tool),
            proxyUrl: mcpProxyUrl(config),
            excludedPrefixes: config.mcpExcludedPrefixes,
          });
          codingAgent.toolRegistry.setMCPExecutor(client);
          this.mcpClient = client;
          this.deferredInitDone = true;
          this.mcpSessionId = sendSessionId;
        }
        await withAbortTimeout(client.connectServer(server), signal, 30_000, `MCP ${server.name} connection`);
        const current = loadConfig() ?? config;
        const servers = [...(current.mcpServers ?? [])];
        const existing = servers.findIndex((item) => item.name === server.name);
        if (existing >= 0) servers[existing] = server;
        else servers.push(server);
        persistConfig({ ...current, mcpServers: servers });
        this.mcpConfigSnapshot = JSON.stringify([servers, mcpProxyUrl(current)]);
        return { tools: client.getTools(), persisted: true };
      };
      const promptTools = chatTurn ? [] : filterToolsForProfile(
        effectiveWorkspace
          ? codingAgent.toolRegistry.getTools()
          : [
              ...(config.toolBrowser ? WEB_TOOL_DEFS : []),
              ...SYS_INFO_DEFS,
              ...DYNAMIC_CAPABILITY_TOOL_DEFS,
              // P3-1：无工作区分支没有 discover 通路，显式开关开启时直接把可选工具包
              // 放进 pinned 清单，否则 GUI 里开了 PURE_DESKTOP_APP_TOOLKIT=1 也看不到工具。
              ...(desktopAppToolkitEnabled() ? DESKTOP_APP_TOOL_DEFS : []),
              ...(imageGen ? [IMAGE_GEN_TOOL_DEF] : []),
            ],
        contextDecision.toolProfile,
      );
      const conventions = chatTurn || liveTurn ? '' : await loadGuiConventions(effectiveWorkspace || undefined, userText);
      if (!chatTurn) {
        systemPrompt = buildSystemPrompt(!!effectiveWorkspace, usingTemporaryWorkspace, config, promptTools, imageGen, conventions, (userMessageAttachments?.length ?? 0) > 0);
      }
      this.contextEngine = engineHost.getContextEngine();

      // ── Logical-trap pre-scan (runs in plain-chat AND workspace mode):
      // contradictory / impossible / trick premises are flagged before the
      // run and injected into the system prompt so the model verifies the
      // premise instead of following it into a failure loop. The same analysis
      // also drives the plan review below.
      // P0→退役后的现状（2026-11-06 路由退役）：LLM 三段式分析层已不存在，
      // effectiveIntent 恒为规则词表 assessIntent 的结果——评估卡/风险闸只由
      // 词表安全闸落定（只在毁灭性操作上抬，规则只升不降）。
      // The shared compiler keeps this preflight identical between GUI and CLI.
      // （forcedMode / activePlanFinished / continuingPlan / planPauseRequested
      //  已在回合开头提前算好——本函数 try 的第一段注释；这里直接用。）
      // 刀 6 分量判读：从用户措辞判这份活的分量（draft 决策稿 / spike 原型穿刺 /
      // production 正式）。接续回合不重判——"继续"没有分量信号，重判会把草稿
      // 任务的后续回合顶回正式档（与上面 continuingProjectBuild 同款纪律）。
      // 判定即注入子代理读取点（active.ts 全局，spawn 时读走）。判定保持内部：
      // 不向对话窗口出回执气泡（2026-10-12 用户真机定调——内部的档位认定不该
      // 显形，判轻的纠正通道是用户回一句"正式做"重新判定，机制不变）。
      // 刀 7：反问-答复断点——轻档回合模型反问澄清（无计划产出），答复回合
      // 无档位信号时旧逻辑重判回落 production，spike 案真机实跑成全量分量。
      // 裁决收敛进 resolveWorkOrderRegister：显式信号 > 接续通道 > 问句收尾
      // 继承 > production；档位仍住 activePlanRegister，生命周期不动。
      const workOrderResolution = resolveWorkOrderRegister({
        userText,
        activeRegister: this.activePlanRegister,
        lastAssistantText:
          [...this.messages].reverse().find((m) => m.role === 'assistant')?.content ?? null,
        continuingPlan,
        planPauseRequested,
      });
      const workOrderRegister: WorkOrderRegister = workOrderResolution.register;
      turnTiming.workOrderRegister = workOrderRegister;
      setActiveWorkOrderRegister(workOrderRegister);
      if (!continuingPlan && !planPauseRequested) this.activePlanRegister = workOrderRegister;
      // Semantic routing is the ONLY decision for ordinary turns (framework
      // reform phase 1): the keyword floor is gone, so nothing the host does
      // synchronously can decide that a design critique is a build, or that a
      // creative constraint needs a reasonableness card. Continuing plans skip
      // this extra call and keep their already-approved route.
      // Stage 2: the ONE producer (turnRoute.ts). It runs the router when stage
      // 1 said it is needed, folds the result through the shared workflow
      // compiler, and records the whole decision — action, confidence, timing,
      // scope, and which layer decided — into the replayable log. The callers
      // below consume `route` / `workflow` exactly as the five separate
      // derivations used to produce them.
      // 预判层退役（2026-11-06）：workflow 编译是纯机械步骤（形态 + 词表安全
      // 闸 + 事实），同步完成，不再等任何判定调用。
      const turnRoute = compileTurnRoute(routePrefetch, {
        forcedMode,
        hasTools: !!effectiveWorkspace,
        continuingPlan,
        planPauseRequested,
        // The delivery gate follows the approved plan's build-ness across
        // turns, not the continuation prompt ("继续" must not silently lose
        // the gate, and an ordinary complex plan must not gain it).
        continuingProjectBuild: this.activePlanProjectBuild,
      });
      const workflow = turnRoute.workflow;
      const analysis = workflow.analysis;
      let effectiveIntent: IntentAssessment = analysis.intent;

      // 主动评估卡绝不在此刻同步弹出：这里只有规则启发式，还不是真实思考。卡片延后
      // 到 LLM 真正完成分析之后才出现（maybeShowAssessment）——thinking 卡先行展示
      // 模型对这项任务的推理，评估卡的意图/风险节点以那次分析（effectiveIntent）落定。

      // 只读探针是否已真实完成（评估卡稍后创建时据此落定闸门节点）。
      let probeGateDone = false;
      // 探针发现（探索/契约气泡）只在 LLM 分析完成后呈现一次——先思考，再报告发现。
      // 空工作区换成诚实说明，不再输出“unknown/未发现验证入口”这类对全新项目无意义的内容。
      let probeFindingsReported = false;
      const reportProbeFindings = (): void => {
        if (probeFindingsReported) return;
        if (workflow.probeRequired && !workflow.probeAvailable) {
          probeFindingsReported = true;
          this.addStatusBubble('这项请求需要先做只读探针，但当前没有可用工作区工具，已降级为有限上下文执行。', false, false, 'warn');
          return;
        }
        // 刀 9：轻档（含产物形态降档——「做个 PPT」）的发现面不外显。探针照样
        // 跑（只读，给 LLM 分析做 grounding），但「已完成项目探索 / 已建立任务
        // 契约」是 production 交付管线的伴生陈述——轻产物吃这套全套，就是用户
        // 抱怨的「做完了还要校验、质量、验收」的体感来源。轻档的验证由计划的
        // 最小清单承担（刀 6 定的分工），契约这层结构在轻档不存在。
        if (workOrderRegister !== 'production') {
          probeFindingsReported = true;
          return;
        }
        if (!workspaceProfile || !taskContract) return;
        probeFindingsReported = true;
        if (isBareWorkspace(workspaceProfile)) {
          // “从零搭建”只在项目级构建语境下说；非构建请求没有可报告的探索结论。
          if (needsDeliveryGate) {
            this.addStatusBubble('当前工作区为空或尚未建立项目结构，将从零搭建。', false, false, 'info');
          }
          return;
        }
        this.addStatusBubble(`已完成项目探索：${workspaceProfileSummary(workspaceProfile)}`, true, false, 'info');
        this.addStatusBubble(`已建立任务契约：${taskContract.acceptanceCriteria.length} 项验收标准，验证结果将决定是否交付。`, true, false, 'info');
      };
      const maybeShowAssessment = (): void => {
        if (assessmentFlow) return;
        // 是否展示评估卡由词表安全闸（effectiveIntent = assessIntent）决定：
        // 毁灭性操作词命中抬 requiresConfirmation 时评估卡出现（LLM 校准层已
        // 随 2026-11-06 路由退役，不存在「模型把风险抬高」的来源）。
        // The normal build path already has a live reasoning trace and a
        // task-specific plan. Reserve a separate assessment surface for a
        // real safety boundary (or a concrete trap), rather than showing a
        // fixed checklist for every non-trivial request.
        const showAssessmentFlow = effectiveIntent.requiresConfirmation
          && effectiveIntent.intent !== 'question';
        if (!showAssessmentFlow) return;
        assessmentFlow = createAssessmentFlowCard(effectiveIntent);
        this.appendToTranscript(assessmentFlow.el);
        // 节点只落状态，不往卡片里塞编好的句子：卡片要说的内容（这次会动到
        // 什么、打算怎么做）是分析自己的结论，早已随 assessment 写进节点描述。
        // 之前这里传的是「已完成需求分析」这类过程回执，等于把判断盖成一句
        // 「已完成」，用户在确认前看不到任何推理。
        assessmentFlow.completePhase('intent');
        assessmentFlow.completePhase('risk');
        // 需要确认的：闸门停在「等你回复」，看清影响之前不宣布已经通过；
        // 其余（探针跑完或本就不需要探针）才落定进执行阶段。
        if (effectiveIntent.requiresConfirmation) {
          assessmentFlow.awaitPhase('gate');
        } else if (probeGateDone || !effectiveIntent.requiresProbe) {
          assessmentFlow.completePhase('gate');
        }
        // 探索/契约结论跟随评估卡一起呈现：先看到真实分析，再看到基于它的发现。
        reportProbeFindings();
      };
      // "写一个小游戏 / 做一个网页 / 开发一个工具" → build the artifact on disk
      // instead of printing the full source inline (see the compiled build protocol).
      // Multi-file builds also get the incremental-build protocol (outline
      // first, one verifiable step at a time, per-step report + verification,
      // next-step recommendation) — composed into the user turn on artifact
      // requests only, so plain Q&A turns don't carry its token cost.
      // 刀 6：轻档不进全量交付闸——typecheck/单测/e2e 修到全过的正式管线正是
      // 「快速出几版」不该吃的全套伺候；轻档的验证由计划的最小清单承担（主路径
      // 走通），跳过了什么由执行语境的诚实义务段落逼着说明。production 恒等。
      const needsDeliveryGate = workflow.needsDeliveryGate && workOrderRegister === 'production';
      const needsIntentProbe = workflow.needsProbe;
      const shouldRunTaskAnalysis = !continuingPlan && (
        workflow.requiresPlanReview
        || needsDeliveryGate
        || effectiveIntent.requiresConfirmation
        || forcedMode === 'plan'
        || forcedMode === 'build'
      );
      // The live trace opened before the preflight doubles as the analysis
      // card — one continuous feedback row instead of two stacked cards.
      // 早卡在此刻才真正需要：立即开（分析 trace 有真实内容要写），取消
      // 尚未到期的延迟排程；延迟窗已出卡则直接复用。
      let earlyAnalysisCard: ThinkingCardHandle | null = null;
      if (shouldRunTaskAnalysis) {
        cancelPreflightCard();
        earlyAnalysisCard = thinkingCard ?? (thinkingCard = openThinkingCard());
        setThinkingLabel(earlyAnalysisCard, '正在读取工作区，并结合你的目标判断…');
      }
      let workspaceProfile: WorkspaceProfile | undefined;
      // 探针本身只读、快速，照常先行（结果用于给 LLM 分析做 grounding）；但它的
      // 结论气泡不再此刻弹出——等 LLM 分析完成后由 reportProbeFindings() 统一呈现。
      if (effectiveWorkspace && (needsDeliveryGate || needsIntentProbe || analysis.complexity === 'complex')) {
        workspaceProfile = await discoverWorkspace(codingAgent.toolRegistry, this.abortController?.signal);
        // 刀 9：任务契约只随 production 建。轻档的验证清单就是计划的 verification
        // spec（planThinkingContext 档位段已教学），契约的 acceptanceCriteria 在
        // 轻档是第二套平行标准——「N 项验收标准」气泡加 prompt 里的折叠段，都是
        // 「做个 PPT」不该吃的重量。taskContract 保持 undefined，下游折叠
        // （formatTaskContract）与气泡守卫自然跳过。
        if (workOrderRegister === 'production') {
          taskContract = buildTaskContract(userText, workspaceProfile);
        }
        if (needsIntentProbe) {
          probeGateDone = true;
        }
      } else if (needsIntentProbe) {
        probeGateDone = true;
      }
      // 探针期间用户点击「停止」：立即收尾，不再进入访谈（探针只读，无副作用）。
      if (this.abortController?.signal.aborted) {
        removeThinkingCard();
        keepOrDropUserBubble('已暂停：你的请求已保留在对话中。');
        return;
      }
      if (workflow.userContext.buildProtocol) {
        userBuildProtocol = workflow.userContext.buildProtocol;
      }

      // ── Plan pre-flight: complex tasks get a plan before execution. It also
      // applies in the application temporary workspace when the user has not
      // selected a project directory. An approved plan becomes a live
      // phase-progress card in the transcript (planCard below) and the
      // model is told to emit `## 阶段 n/m` markers so the card can track
      // which phase is running.
      // 计划来自本地规则分析（Planner.analyzeTask）。曾经的 LLM 实时预分析环节
      // 已整体移除：它从未稳定成功（超时/空输出），每次都把失败提示与通用步骤
      // 兜底的噪音留给用户，还拖慢启动。项目级构建和高风险请求
      // 仍然要求用户在确认卡上批准计划后才开始写入；只有用户强制指定的计划/
      // 构建模式保留同样的确认对话框（显式选择进入的规划流程）。
      let planProgress: PlanProgressModel | null = null;
      const discardPlanCard = (): void => {
        if (!planCard) return;
        clearPlanCardRefining(planCard);
        planCard.el.remove();
        planCard = null;
        planProgress = null;
        this.activeTaskScript = null;
        this.activePlanCardHandle = null;
        this.detachActivePlanProgress();
        this.activePlanCardSnapshot = null;
        this.activePlanProgress = null;
      };
      // A plan is useful for a real build even when no approval is needed.
      // Approval is a separate safety decision, not a consequence of the word
      // “project” or the number of files involved.
      if (shouldRunTaskAnalysis) {
        // 规划评审的机械路径（决策边界刀 2，2026-11-07）：只剩用户显式模式
        // （forced plan/build）与安全闸（毁灭性词表 requiresConfirmation）。
        // 形态判据（长文/代码块/工程创作）不再替模型决定「这轮要规划」——
        // 引擎首回合清单里有 request_plan 工具，模型流内自决（见 planControl）。
        // needsDeliveryGate 同时撤出：交付闸（探针/落盘协议/收尾闸）保留机械，
        // 但不再强制「先想一遍」。
        const riskReview = effectiveIntent.requiresConfirmation;
        const wantsPlan = workflow.requiresPlanReview || riskReview || Boolean(
          forcedMode === 'plan' || forcedMode === 'build',
        );
        if (wantsPlan) {
          // 检测到的复杂任务：只有一条诚实的模式气泡。用户强制指定的计划/构建
          // 模式保留原有确认流程。
          const modeBubble = forcedMode
            ? this.addStatusBubble(t('plan.modeForced', '已按你的选择进入 {mode} 模式，正在生成执行计划…').replace('{mode}', modeLabel(analysis.mode)))
            : null;
          // 计划必须是当着用户想出来的（2026-09-26 用户定调，彻底替换规则出卡）：
          // 先让模型流式地把思考讲出来——形状模型自己定，提示词不给提纲——再从
          // 同一条回复末尾解析它自己承诺的步骤清单（```json）。规则分析只剩两个
          // 安静兜底位：用户强制模式的确认对话必须有一份具体方案可批、以及思考
          // 完全没落地时。自动路径上宁可没有卡片，也不再拿写死步骤冒充规划；
          // 任何失败都不留噪音——上一代 LLM 预分析就死在超时提示与通用兜底噪音上。
          // 思考卡在规划期间保持活着（死空气回归的教训：75s 无人说话 = 用户以为
          // 死了）；第一个可见字落屏时由 planByThinking 揭卡，叙述气泡接着顶上。
          if (thinkingCard) setThinkingLabel(thinkingCard, '正在想这个任务怎么做…');
          maybeShowAssessment();
          const needsInteractiveApproval = forcedMode === 'plan' || forcedMode === 'build';
          // 规划先读真实代码（2026-11-17）：先机械采一份工作区快照，再让模型
          // 带着这份证据想。采集失败是 undefined，规划自会退回「没有证据」的
          // 措辞——不让一次读盘失败拖死整次规划。采集放在重启循环内：插话并入
          // 后的新请求可能点名了新文件，旧快照看不见它们。
          // 思考窗吸收：开窗到关窗之间，插话分类若判 supplements_current 就落进
          // 编排器的暂存（吸收分支）。原思考在飞时照旧掐流重开；重想在飞时
          // 攒批（刀 3.1 事件驱动：只入暂存不掐流）。重启循环：暂存非空或
          // 重启哨兵 = 有思考途中吸收的话没进构图——并进请求正文（【你在思
          // 考时补充】块，图随文走）重开一轮，一轮带上窗内攒下的全部补充
          // （2026-09-27 用户定调：约束类的话必须长进构图里，旧思考推倒；
          // 刀 3.1：N 句补充不再 N 次废生成 N 次重启，在飞的重想流完那次
          // 收口并账）。引擎第一轮、canonical、暂停提交看到的都是同一段合并
          // 文本；补充是明文块不剥壳，回放也保得住用户原话。必须在 aborted
          // 检查之前并：暂停路径提交的同样是合并后的文本。窗开着跨整段循环：
          // 吸收分支整个期间都能接住新插话。
          // （窗与暂存、重启请求、在飞把手、攒批寄存器都寄存在
          // InterjectOrchestrator——S2 第六刀。）
          this.interjectOrchestrator.openPreflightWindow();
          let thought: Awaited<ReturnType<ChatController['planByThinking']>>;
          try {
            for (;;) {
              const planEvidence = await gatherPlanEvidence(toolAdapter, effectiveWorkspace, userText);
              thought = await this.planByThinking(chatEl, userText, userImages, needsDeliveryGate, removeThinkingCard, workOrderRegister, planEvidence);
              if (this.abortController?.signal.aborted) break;
              if ((this.interjectOrchestrator.pendingPreflightCount() > 0 || thought?.restarted) && thought !== null) {
                userText = this.applyPreflightSupplements(userText, userImages);
                // 刀 3.1：这一轮起是重想——在飞期间新到的补充只攒批不掐流，
                // 由 planByThinking 收尾见暂存非空作废、回到这里并账。
                this.interjectOrchestrator.markPreflightRethink();
                this.addStatusBubble('已并入补充，重新规划…', false, false, 'info');
                continue;
              }
              break;
            }
          } finally {
            this.interjectOrchestrator.closePreflightWindow();
          }
          userText = this.applyPreflightSupplements(userText, userImages);
          if (this.abortController?.signal.aborted) {
            // 思考被用户掐断：请求留在对话里，计划流程一并收场（探针同款收尾）。
            removeThinkingCard();
            keepOrDropUserBubble('已暂停：你的请求已保留在对话中。');
            return;
          }
          if (thought?.narration) {
            // 思考已可见，并将进入模型上下文：后续执行与交付都要对得上它（重放也在）。
            // 2026-09-27 时序修正：先押账不入 canonical——它发生在用户请求之后，
            // 等请求落账（合并/暂停提交）时插到请求后面；此前直接 push 会排出
            // [思考, 请求]，切回历史会话就成了“pure 先思考，人的话在后头”。
            // 叙述将占住回合内第一个 assistant 位，思考段的索引随之顺延。
            this.pendingPlanNarration = thought.narration;
            thinkingAssistantOffset += 1;
          }
          let planForReview: Plan | null = thought?.plan ?? null;
          // E2.3 — 策略层的 parallelRoles 接进计划卡：这里与 buildContext 用同一
          // 份输入复算一次 select（纯计算，无副作用），把推荐里可并行的角色域
          // 对到独立的只读步骤上；批准后的提示词让模型把这些步的派发合并进同一
          // 轮，reads 并发池真正并行。
          const planStrategy = adaptiveControlPlane.select({
            prompt: userText,
            environment: {
              now: Date.now(),
              projectPath: sendWorkspace || undefined,
              hasWorkspace: Boolean(sendWorkspace),
              toolCount: effectiveWorkspace ? 1 : 0,
              verifierAvailable: true,
              memoryAvailable: true,
            },
            // semantic 路由退役（2026-11-06）：策略层回落到自己的关键词兜底
            // 路径（select 的既有行为，undefined 即无理解输入）。
          });
          if (planForReview) {
            planForReview = markParallelPlanSteps(planForReview, planStrategy.parallelRoles);
            // 刀 1.1：清单随定稿计划过桥到收尾闸门（gateSpecs 的裁决在闸门口）。
            gatePlanVerification = planForReview.verification;
          } else if (thought?.narration && !needsInteractiveApproval && !effectiveIntent.requiresConfirmation) {
            // 有思考、没解析出结构化步骤：不放假卡。把思考本身当执行指引交给
            // 引擎——写死步骤冒充规划正是这次要根除的模式。
            // 判为需要确认的请求不走这条：确认闸门需要一个可被确认的对象，
            // 否则用户说了“确认”之后没有东西可以续跑（下面走完兜底起步安排）。
            this.addStatusBubble(
              t('plan.narrationNoPlan', '思路讲完了，结构化步骤没能从里面解析出来——不硬凑卡片了，我按刚才的思路直接开工。'),
              false, false, 'info',
            );
            userPlan = planThinkingContext(thought.narration, { projectBuild: needsDeliveryGate, register: workOrderRegister, unresolvedPaths: thought.plan?.unresolvedPaths });
            if (assessmentFlow) {
              // 跳过了 approvePlan，评估卡的阶段不能悬在半空：同样落定。
              assessmentFlow.completePhase('risk', `风险等级已确认：${riskLabelOf(effectiveIntent.riskLevel)}`);
              assessmentFlow.completePhase('gate', effectiveIntent.requiresConfirmation
                ? '影响范围已评估，安全闸门已通过。'
                : '评估完成，当前请求可以进入执行阶段。');
              assessmentFlow.setPhase('execute', '边界已确认，准备按小步策略执行…');
            }
            if (modeBubble) {
              modeBubble.remove();
              this.removeStatusLine(modeBubble);
            }
          } else {
            // 安静兜底：只有确认对话还必须有一份具体方案可批（强制模式/高风险）
            // 时，规则步骤才最后一次出场；没有思考 narration 时一声不吭。
            planForReview = analysis.plan ?? deriveFallbackPlan(userText);
            if (thought?.narration) {
              this.addStatusBubble(
                t('plan.narrationFallback', '思路在上面，步骤清单没能解析出来——确认卡里先放一份起步安排，你看着批。'),
                false, false, 'info',
              );
            }
          }
          const showPlanCard = (plan: Plan, refining = false): void => {
            if (!planProgress) {
              // 新计划：本会话内计划编号 +1，并把触发它的用户输入带给卡头，
              // 让第 1 份计划与「新一轮计划」（因反馈而来）一眼可分。
              const planSeq = ++this.planSeqCounter;
              this.activePlanSeq = planSeq;
              planProgress = new PlanProgressModel(plan, 'active', 1, 1, needsDeliveryGate, planSeq, userText);
              this.activeTaskScript = createTaskScript(plan);
              // 账本 plans 账：新版本入链（指纹=计划内容，跨重启可比）。
              this.sessionLedger = recordPlan(this.sessionLedger, {
                ts: Date.now(),
                planText: JSON.stringify(plan),
                planSeq,
                reason: userText,
              });
            } else if (planProgress.getSnapshot().plan !== plan) {
              // 同一规划在细化中换了步骤（planReplaced）：编号沿用，不递增。
              planProgress.dispatch({ type: 'planReplaced', plan });
              this.recordTaskScript({ kind: 'planReplaced', plan });
              // 账本 plans 状态链：先标旧条目被取代，再记新指纹（同编号）——
              // 顺序反了会把新条目也标成已被取代。
              this.sessionLedger = markPlanReplaced(this.sessionLedger, this.activePlanSeq);
              this.sessionLedger = recordPlan(this.sessionLedger, {
                ts: Date.now(),
                planText: JSON.stringify(plan),
                planSeq: this.activePlanSeq,
                reason: userText,
              });
            }
            if (planCard) {
              // Keep one stable, flat progress list in the transcript. Updating
              // its contents in place preserves the user's visual anchor and
              // makes later phase changes visible instead of replacing the
              // only plan card that appeared at the start.
              updatePlanCard(planCard, plan, refining, planProgress, () => this.activeTaskScript);
            } else {
              planCard = createPlanCard(plan, refining, planProgress, () => this.activeTaskScript);
              this.appendToTranscript(planCard.el);
            }
            this.activePlanCardHandle = planCard;
            this.bindActivePlanProgress(planProgress, sendSessionId, sendWorkspace);
            this.scrollUi(chatEl);
          };
          // 有模型的计划才有卡：渲染计划卡进入确认/执行流程；无卡路径（思考即
          // 指引）在上面已把 userPlan 交好，直接落到引擎，不冒充有规划。
          if (planForReview) {
            // 收窄成非空常量：下面的闭包（approvePlan / requestPlanReview）里
            // let 变量不带外层收窄，formatPlanForPrompt 要的是确切的 Plan。
            const approvedPlan: Plan = planForReview;
            showPlanCard(approvedPlan);
          const approvePlan = () => {
            if (assessmentFlow) {
              // 计划已确认：先落定风险与闸门两个前置节点，再进入执行。
              assessmentFlow.completePhase('risk', `风险等级已确认：${riskLabelOf(effectiveIntent.riskLevel)}`);
              assessmentFlow.completePhase('gate', effectiveIntent.requiresConfirmation
                ? '影响范围已评估，安全闸门已通过。'
                : '评估完成，当前请求可以进入执行阶段。');
              assessmentFlow.setPhase('execute', '边界已确认，准备按小步策略执行…');
            }
            // Keep the approved plan and cursor outside this send() so the next
            // user message continues the same phase/Todo instead of reopening
            // the planning interview.
            this.activeComplexPlan = approvedPlan;
            this.activePlanNumber = 1;
            this.activeTodoNumber = 1;
            this.activePlanStarted = false;
            // Inject the validated plan object, never the raw model response.
            // This keeps repaired JSON out of context while still ensuring the
            // approved project steps are the instructions the build follows.
            // 计划一就绪本轮直接开工（2026-09-17 产品决策：不再有“计划批准暂停”）
            // → approved=true，模型第一轮必须立即开始执行，不能再要求“等用户下一条
            // 消息才开工”，否则引擎第一轮就空转完成，界面会直接从计划跳到交付。
            userPlan = (thought?.narration
              ? `${planThinkingContext(thought.narration, { projectBuild: needsDeliveryGate, hasPlanCard: true, verification: approvedPlan.verification, register: workOrderRegister, unresolvedPaths: approvedPlan.unresolvedPaths })}\n\n`
              : '') + formatPlanForPrompt(approvedPlan, needsDeliveryGate, true);
            // Plan is ready: the bubble no longer promises generation.
            if (modeBubble) {
              const settled = forcedMode
                ? t('plan.modeActive', '已切换为 {mode} 模式，按方案执行').replace('{mode}', modeLabel(analysis.mode))
                : t('plan.humanActive', '方案已经整理好，按实际进展继续推进。');
              modeBubble.textContent = settled;
              this.patchStatusLine(modeBubble, { text: settled, pending: false });
            }
            planCard?.setActivity(needsInteractiveApproval
              ? '方案已经整理好，等待你确认后开始。'
              : '方案已经整理好，马上从第一项开始验证。');
          };
          // 用户强制 yolo 时不做任何门控：即使请求是项目级构建，也直接放行执行
          // （forceMode 是用户明确的“不要问我”选择）。
          // 高风险不再单独触发确认卡（2026-09-17 产品决策：默认自动允许，不等授权）；
          // 只有用户主动选择的计划/构建模式保留确认流程——那是模式本身的语义。
          if (needsInteractiveApproval) {
            if (riskReview) {
              assessmentFlow?.setPhase('gate', '高风险请求需要你的明确确认，尚未执行任何写入…');
            } else if (needsDeliveryGate) {
              assessmentFlow?.setPhase('gate', '这是你主动选择的执行模式，我先把方案停在这里，等你确认后开始…');
            }
            // 高风险 / 项目级构建 / 用户手动选择计划·构建模式：在任何写入或破坏性
            // 动作前保留明确的确认点——先展示影响与计划，用户批准后才开始构建。
            const decision = await requestPlanReview(
              { ...analysis, plan: approvedPlan, reasoning: approvedPlan.reasoning },
              {
                allowSkip: !needsDeliveryGate && !riskReview,
                riskReview,
                signal: this.abortController?.signal,
                host: this.transcriptTarget(),
                scope: this.sessionId || sendSessionId,
              },
            );
            if (decision === 'cancel') {
              // 用户点了「停止」与点了「取消」文案区分：停止=暂停保留，取消=拒绝执行。
              const stopped = this.abortController?.signal.aborted === true;
              assessmentFlow?.cancel(stopped ? '已暂停：尚未执行任何改动。' : '你暂未批准本次执行，未执行任何改动。');
              // 用户拒绝/停止执行：他的请求保留在对话里作为记录（只有切换会话才移除），
              // 计划卡与模式提示属于本次流程，一并清理。
              discardPlanCard();
              removeThinkingCard();
              keepOrDropUserBubble(stopped ? '已暂停：你的请求已保留在对话中。' : '已取消本次执行计划，你的请求已保留在对话中。');
              modeBubble?.remove();
              this.removeStatusLine(modeBubble);
              return; // finally resets streaming
            }
            if (decision === 'skip') {
              assessmentFlow?.skipPhase('gate', '你跳过了计划确认，继续按普通流程处理…');
              discardPlanCard();
              modeBubble?.remove();
              this.removeStatusLine(modeBubble);
            } else {
              approvePlan();
            }
          } else if (effectiveIntent.requiresConfirmation && !this.abortController?.signal.aborted) {
            // 模型判为需要确认的请求：不自动开工，停在对话里等一句话。
            // 判断与影响已经在思考卡和评估卡上（模型自己写的 impact /
            // recommendation），计划卡也摆好了——这里只记下游标并置位，真正的
            // 暂停渲染在下面与「计划就绪等开工」共用同一段。
            // 过去这里是直接 approvePlan() 开工（风险只影响展示），发送前另有一道
            // 模态窗。现在闸门挪到执行前、由模型判断，形态是对话而不是弹窗。
            this.pendingHighRiskConfirmation = true;
            this.activeComplexPlan = approvedPlan;
            this.activePlanNumber = 1;
            this.activeTodoNumber = 1;
            this.activePlanStarted = false;
            planCard?.setActivity('停在执行之前：等你说一声确认。');
            modeBubble?.remove();
            this.removeStatusLine(modeBubble);
          } else {
            // Auto-detected work keeps moving. The plan is visible context,
            // not a second confirmation prompt the user has to dismiss.
            approvePlan();
          }
          }
        } else if (forcedMode === 'plan' || forcedMode === 'build') {
          // The plan gate needs a real filesystem root (and the Planning skill);
          // without it a forced plan/build would silently do nothing. Surface the
          // mismatch instead of ignoring the user's mode choice.
          if (!needsDeliveryGate) {
            this.addStatusBubble(
              effectiveWorkspace
                ? t('plan.modeDisabled', '计划/构建模式已被禁用（设置 → Skills → Planning），本次按普通对话继续')
                : t('plan.modeNoWorkspace', '计划/构建模式需要先选择工作区，本次按普通对话继续'),
            );
          }
        }
      } else if (continuingPlan && this.activeComplexPlan) {
        // Continuation turn (auto-continue round or a user follow-up while a
        // plan is active): shouldRunTaskAnalysis is false by definition here,
        // so this branch MUST live outside that block. It used to be its
        // else-arm — dead code, since !continuingPlan gates the whole block —
        // leaving planProgress null for the entire round: stage markers had no
        // model to advance, the card froze on the first turn's state, and 🔁
        // rounds looped until maxRounds.
        // 明确的“继续/接着做”才注入续跑框架（计划作为上下文、模型按 Todo 推进）；
        // 中途的“新诉求”则不注入，让模型直接基于既有对话与计划卡自然理解处理。
        // 上一轮停在执行前等确认时，一句普通的确认（“可以/行/ok”）也算开工——
        // 用户说的是想不想干，不是“继续”这个词。
        const resumeApproved = isExplicitContinuation(userText)
          || (confirmationReplyExpected && isConfirmationReply(userText));
        userPlan = resumeApproved
          ? formatPlanContinuation(this.activeComplexPlan, this.activePlanNumber, this.activeTodoNumber, needsDeliveryGate)
          : undefined;
        planProgress = new PlanProgressModel(this.activeComplexPlan, 'active', this.activePlanNumber, this.activeTodoNumber, this.activePlanProjectBuild, this.activePlanSeq);
        // 续跑轮重建的是游标模型，剧本账本要跨轮延续（同一计划的工作是连续的）。
        // 只有剧本缺失（重载恢复）才重开一本，重开时从当前游标补一条起手信号，
        // 免得已进行的步看起来从没开工。
        if (!this.activeTaskScript) {
          this.activeTaskScript = createTaskScript(this.activeComplexPlan);
          this.recordTaskScript({ kind: 'control', marker: 'phaseStart', phase: this.activePlanNumber });
        }
        const existingCard = this.activePlanCardHandle?.el.isConnected
          ? this.activePlanCardHandle
          : null;
        if (existingCard && this.liveTurn && !this.liveTurn.host.contains(existingCard.el)) {
          existingCard.el.parentNode?.removeChild(existingCard.el);
          this.liveTurn.host.appendChild(existingCard.el);
        }
        if (existingCard) {
          // One stable progress list per transcript: rebind the SAME card to
          // the fresh model instead of stacking a duplicate every round.
          updatePlanCard(existingCard, this.activeComplexPlan, false, planProgress, () => this.activeTaskScript);
          planCard = existingCard;
        } else {
          planCard = createPlanCard(this.activeComplexPlan, false, planProgress, () => this.activeTaskScript);
          this.appendToTranscript(planCard.el);
        }
        this.activePlanCardHandle = planCard;
        this.bindActivePlanProgress(planProgress, sendSessionId, sendWorkspace);
        // 仅当是明确续跑指令时才输出“继续处理第 x 阶段第 y 个 Todo”的生硬框架；
        // 中途的新诉求沿用计划上下文，但不套用该文案，直接自然处理。
        if (resumeApproved) {
          this.addStatusBubble(`继续：第 ${this.activePlanNumber} 阶段 · 第 ${this.activeTodoNumber} 个 Todo。`, false, false);
        }
        // 用户回复即明确“开工”：聊天中的计划卡从「等待回复」切回「正在执行」。
        planProgress?.dispatch({ type: 'statusChanged', status: 'active' });
        this.scrollUi(chatEl);
      }

      if (needsDeliveryGate && !effectiveWorkspace) {
        this.addStatusBubble(t('plan.modeNoWorkspace', '项目构建需要先选择工作区；计划已确认，本次暂不执行'));
      }

      // The user bubble was already rendered synchronously at send() start
      // (immediate feedback, before the plan pre-flight above) — do NOT add it
      // again here; a duplicate would appear after the interactive review.
      // Approved execution plan → a compact phase tracker in the transcript:
      // total phase count + which phase is currently running, updated live
      // from the model's `## 阶段 n/m` markers (see formatPlanForPrompt).
  // The plan card was created during the plan gate (hoisted above) — no card
  // creation here; the transcript already shows the steps.
  const planTrack = { seg: null as { el: HTMLDivElement; text: string } | null, scanLen: 0, consumedMarkers: new Set<string>(), phaseStarted: new Set<number>(), phaseCompleted: new Set<number>(), protocolStarted: false, deferredMarkers: new Map<number, Array<Extract<PlanProgressMarker, { kind: 'substep' | 'substepDone' }>>>(), deferredPhase: null as number | null, deferredReason: null as 'protocol' | null, completedPlan: null as number | null, unblockDeferredOnWork: null as (() => void) | null };
      if (needsDeliveryGate && !effectiveWorkspace) {
        // 计划已确认但没有可选工作区：结束本轮，评估卡明确收尾而不是停在“执行中”。
        assessmentFlow?.cancel('未选择工作区，计划已确认但本次不执行。');
        return;
      }
      const trackPlanPhase = (seg: { el: HTMLDivElement; text: string }) => {
        if (!planCard) return;
        const card = planCard;
        const modelSnapshot = (): PlanProgressSnapshot | null => planProgress?.getSnapshot() ?? null;
        if (planTrack.seg !== seg) { planTrack.seg = seg; planTrack.scanLen = 0; planTrack.consumedMarkers.clear(); }
        if (planTrack.scanLen >= seg.text.length) return;
        // Overlap window keeps the previous 24 chars in the slice so a marker
        // split across token boundaries ("## 阶段 " + "2/4") is still seen whole.
        const tail = seg.text.slice(Math.max(0, planTrack.scanLen - 24));
        planTrack.scanLen = seg.text.length;         const markers = matchPlanProgressMarkers(tail);
         const finishPlan = (planNumber: number): void => {
          const finishSnapshot = modelSnapshot();
          if (!finishSnapshot || planNumber !== finishSnapshot.currentPlan) return;
          const isLastPlan = planNumber >= finishSnapshot.plan.steps.length;
          // 所有阶段一视同仁：Todo 未真实完成时，完成播报只更新文案、不推进
          // 游标。最后计划不再 force 清空未完成 Todo——收尾证据由回合末判定把关，
          // 否则“只做了一半就播报完成”会被当成整计划完成。
          if (!(planProgress?.canCompleteCurrentTodos() ?? false)) {
            card.setActivity(`计划 ${planNumber} 还有 Todo 没收尾，先不进下一计划…`);
            return;
          }
          planProgress?.dispatch({ type: 'todosCompleted' });
          card.setActivity(isLastPlan
            ? `计划 ${planNumber} 已完成，整个计划收尾中…`
            : `计划 ${planNumber} 已完成，正在准备下一个计划…`);
          planProgress?.dispatch({ type: 'phaseStarted', planNumber: planNumber + 1 });
          this.recordTaskScript({ kind: 'control', marker: 'phaseDone', phase: planNumber });
          planTrack.completedPlan = planNumber;
          consumeDeferredSubsteps(planNumber, planNumber + 1);
        };
        const consumeTodoMarker = (marker: Extract<PlanProgressMarker, { kind: 'substep' | 'substepDone' }>): void => {
          const todoSnapshot = modelSnapshot();
          if (!todoSnapshot) return;
          const activePlan = todoSnapshot.currentPlan;
          const activeStep = todoSnapshot.plan.steps[activePlan - 1];
          const todos = activeStep?.substeps ?? [];
          const totalTodos = todos.length;
          const todoLabel = todos[marker.number - 1]?.action;
          if (marker.kind === 'substepDone') {
            const wasCurrentTodo = activeStep?.todosRequired !== false && marker.number >= 1 && marker.number <= totalTodos && todoSnapshot.currentTodo === marker.number && planProgress?.isTodoStarted(marker.number) === true;
            planProgress?.dispatch({ type: 'todoCompleted', todoNumber: marker.number });
            this.recordTaskScript({ kind: 'control', marker: 'substepDone', phase: activePlan, substep: marker.number });
            if (wasCurrentTodo) {
              const nextTodo = planProgress?.getSnapshot().currentTodo ?? marker.number + 1;
              card.setActivity(`计划 ${activePlan} 的 Todo ${marker.number} 已完成${nextTodo <= totalTodos ? '，开始下一项…' : '，Todos 已全部完成，等待计划收尾…'}`);
            }
          } else {
            planProgress?.dispatch({ type: 'todoStarted', todoNumber: marker.number });
            this.recordTaskScript({ kind: 'control', marker: 'substepStart', phase: activePlan, substep: marker.number });
            card.setActivity(`正在执行计划 ${activePlan} 的 Todo ${marker.number}${todoLabel ? `：${todoLabel}` : ''}…`);
          }
          if ((planProgress?.canCompleteCurrentTodos() ?? false)) {
            card.setActivity(`计划 ${activePlan} 的 Todos 都完成了，就差「计划 ${activePlan} 已完成」这行标记收尾…`);
          }
          };
         // Strict-protocol safety net: the projection must follow the actual
         // build, not stall forever on a missing `## 计划 n 已完成` line. When a
         // later plan was announced but blocked (completion never announced),
         // the first real tool call for the announced plan advances the card
         // with implicit completion of everything before it. Delivery
         // verification is enforced at turn end by the deterministic backstop,
         // so mid-plan cursor movement no longer waits on it here.
         planTrack.unblockDeferredOnWork = (): void => {
           const target = planTrack.deferredPhase;
           if (target === null) return;
           const snapshot = modelSnapshot();
           if (!snapshot || !planTrack.phaseStarted.has(target) || target <= snapshot.currentPlan) return;
           planProgress?.dispatch({ type: 'phaseJumped', planNumber: target });
           this.recordTaskScript({ kind: 'control', marker: 'phaseJump', phase: target });
           planTrack.deferredPhase = null;
           planTrack.deferredReason = null;
           const after = modelSnapshot();
           if (after && after.currentPlan === target) {
             const stepLabel = after.plan.steps[target - 1]?.action;
             const todosRequired = after.plan.steps[target - 1]?.todosRequired !== false;
             card.setActivity(`已开始计划 ${target}${stepLabel ? `：${stepLabel}` : ''}${todosRequired ? '，正在执行它的 Todos…' : '，正在执行原子任务…'}`);
             const queued = planTrack.deferredMarkers.get(target) ?? [];
             planTrack.deferredMarkers.delete(target);
             for (const todoMarker of queued) consumeTodoMarker(todoMarker);
           }
         };
         const tailStart = Math.max(0, planTrack.scanLen - tail.length);
         for (const marker of markers) {
           const markerKey = `${marker.kind}:${marker.number}:${tailStart + marker.index}`;
           if (planTrack.consumedMarkers.has(markerKey)) continue;
           planTrack.consumedMarkers.add(markerKey);
           if (marker.kind === 'phase') {
            const markerText = tail.slice(marker.index, marker.end);
            const isProtocolStart = /(?:计划|Plan)\s*\d+\s*(?=[:：])/i.test(markerText);
            if (isProtocolStart) {
              planTrack.phaseStarted.add(marker.number);
              planTrack.protocolStarted = true;
            }
            const beforeSnapshot = modelSnapshot();
            if (!beforeSnapshot) continue;
            const before = beforeSnapshot.currentPlan;
            planProgress?.dispatch({ type: 'phaseStarted', planNumber: marker.number });
            const afterStart = modelSnapshot();
            if (afterStart?.currentPlan === marker.number) {
              this.recordTaskScript({ kind: 'control', marker: 'phaseStart', phase: marker.number });
              const stepLabel = afterStart.plan.steps[marker.number - 1]?.action;
              const todosRequired = afterStart.plan.steps[marker.number - 1]?.todosRequired !== false;
              card.setActivity(`已开始计划 ${marker.number}${stepLabel ? `：${stepLabel}` : ''}${todosRequired ? '，正在执行它的 Todos…' : '，正在执行原子任务…'}`);
              const queued = planTrack.deferredMarkers.get(marker.number) ?? [];
              planTrack.deferredMarkers.delete(marker.number);
              for (const todoMarker of queued) consumeTodoMarker(todoMarker);
              planTrack.deferredPhase = null;
              planTrack.deferredReason = null;
            } else if (marker.number > before) {
              // The model explicitly started a later plan, but a later stage may
              // start only after the current stage has emitted its explicit
              // completion event. This keeps both progress views driven by the
              // conversation protocol instead of tool timing.
              if (planTrack.protocolStarted && !planTrack.phaseCompleted.has(before)) {
                card.setActivity(`计划 ${before} 还没收尾，计划 ${marker.number} 先等一等…`);
                planTrack.deferredPhase = marker.number;
                planTrack.deferredReason = 'protocol';
              } else {
                // Jump straight to the reported plan instead of one step per
                // marker: a single-step imperative updater would advance by exactly one, so
                // a model that reports "## 计划 3：" while the card is on plan
                // 1 would otherwise leave the chat card
                // mirroring it stuck on the old step while the transcript
                // already shows plan 3 work. Everything in between is
                // implicitly done. total + 1 (beyond the list) completes.
                planProgress?.dispatch({ type: 'phaseJumped', planNumber: Math.max(before + 1, Math.min(marker.number, beforeSnapshot.plan.steps.length + 1)) });
                const afterJump = modelSnapshot();
                if (afterJump?.currentPlan === marker.number) {
                  this.recordTaskScript({ kind: 'control', marker: 'phaseJump', phase: marker.number });
                  const stepLabel = afterJump.plan.steps[marker.number - 1]?.action;
                  const todosRequired = afterJump.plan.steps[marker.number - 1]?.todosRequired !== false;
                  card.setActivity(`已开始计划 ${marker.number}${stepLabel ? `：${stepLabel}` : ''}${todosRequired ? '，正在执行它的 Todos…' : '，正在执行原子任务…'}`);
                  const queued = planTrack.deferredMarkers.get(marker.number) ?? [];
                  planTrack.deferredMarkers.delete(marker.number);
                  for (const todoMarker of queued) consumeTodoMarker(todoMarker);
                  planTrack.deferredPhase = null;
                  planTrack.deferredReason = null;
                } else {
                  planTrack.deferredPhase = marker.number;
                  planTrack.deferredReason = 'protocol';
                }
              }
            }
          } else if (marker.kind === 'phaseDone') {
            const markerText = tail.slice(marker.index, marker.end);
            if (/(?:计划|Plan)\s*\d+\s*(?:完成|已完成)/i.test(markerText)) {
              planTrack.phaseCompleted.add(marker.number);
              planTrack.protocolStarted = true;
            }
            finishPlan(marker.number);
            planTrack.deferredPhase = null;
            planTrack.deferredReason = null;
          } else if (planTrack.deferredPhase !== null) {
            const queued = planTrack.deferredMarkers.get(planTrack.deferredPhase) ?? [];
            queued.push(marker);
            planTrack.deferredMarkers.set(planTrack.deferredPhase, queued);
          } else {
            consumeTodoMarker(marker);
          }
        }
        const afterMarkers = planProgress?.getSnapshot();
        if (afterMarkers) consumeDeferredSubsteps(afterMarkers.currentPlan, afterMarkers.currentPlan + 1);
      };
      const consumeDeferredSubsteps = (finishedPlan: number, targetPlan: number): void => {
        if (!planCard) return;
        const snapshot = planProgress?.getSnapshot();
        const queued = planTrack.deferredMarkers.get(targetPlan);
        if (!snapshot || !queued || !planTrack.phaseCompleted.has(finishedPlan) || snapshot.currentPlan !== finishedPlan || !(planProgress?.canCompleteCurrentTodos() ?? false)) return;
        planProgress?.dispatch({ type: 'todosCompleted' });
        planProgress?.dispatch({ type: 'phaseStarted', planNumber: targetPlan });
        if (planProgress?.getSnapshot().currentPlan !== targetPlan) return;
        planTrack.deferredMarkers.delete(targetPlan);
        planCard.setActivity(`计划 ${finishedPlan} 已完成，正在执行计划 ${targetPlan}…`);
        for (const marker of queued) {
          const todo = snapshot.plan.steps[targetPlan - 1]?.substeps?.[marker.number - 1]?.action;
          if (marker.kind === 'substepDone') planProgress?.dispatch({ type: 'todoCompleted', todoNumber: marker.number });
          else planProgress?.dispatch({ type: 'todoStarted', todoNumber: marker.number });
          planCard.setActivity(`正在执行计划 ${targetPlan} 的 Todo ${marker.number}${todo ? `：${todo}` : ''}…`);
        }
      };
      const turnSignal = this.abortController.signal;
      // One bounded auto-fix round driven by REAL failing verification output
      // (Claude-Code stop-hook semantics): the model fixes root causes, re-runs
      // the failed checks itself, and the deterministic backstop re-runs after.
      const runDeliveryFixRound = async (
        messages: Message[],
        failed: DeliveryVerificationResult,
      ): Promise<{ completed: boolean; messages: Message[]; output: string }> => {
        // [ctx-shape 诊断] fix 轮启动现场（罕见事件；2026-11-13 崩轮栈帧指向
        // 本函数链，真跑没跑过以此为准）。fix 轮启动是设计内路径，落 info
        // 台账（Windows 判例 2026-11-14：正常流程曾以 kind:"error" + stack
        // 灌进 gui_errors.log，毁掉真故障的可检索性）。
        try {
          recordGuiDiagnostic(`[ctx-shape] 修复轮启动: messages=${Object.prototype.toString.call(messages)} len=${Array.isArray(messages) ? messages.length : '?'} steps=${failed.steps?.length ?? '?'}`);
        } catch { /* 台账不可用不追击 */ }
        const fixPrompt = formatDeliveryFixPrompt(failed);
        const fixCommandGuard = (command: string): string | null => isGitMutationCommand(command)
          ? '修复阶段禁止修改 Git 仓库状态（包括 git -C、shell 包装形式）；请只修复交付验证报告的代码问题。'
          : null;
        const fixStageBubble = this.addStatusBubble('修复阶段：正在根据真实失败输出修复并重新验证…', true);
        // [ctx-shape 诊断] 真机判例（2026-11-13）：fix 轮 messages 曾以非数组
        // 形态抵达 harness spread 点。守卫在 Harness 内兜底，这里负责留下
        // 「值进门时就坏」的现场（含上游引用链），落到 gui_errors.log。
        if (!Array.isArray(messages)) {
          try {
            window.dispatchEvent(new ErrorEvent('error', {
              message: `[ctx-shape] runDeliveryFixRound 调 continueTurn 前发现非数组 messages: ${Object.prototype.toString.call(messages)} preview=${JSON.stringify(messages)?.slice(0, 300) ?? '(unserializable)'}`,
              error: new Error(`[ctx-shape] runDeliveryFixRound 调 continueTurn 前发现非数组 messages: ${Object.prototype.toString.call(messages)} preview=${JSON.stringify(messages)?.slice(0, 300) ?? '(unserializable)'}`),
            }));
          } catch { /* 台账不可用不追击 */ }
        }
        const fixSegment = createSegment();
        // 修复轮只维护一条阶段状态（2026-12-06 真机判例：一次交付修复里连续
        // 11 条「修复工具 execute_command：已完成」把转写刷成一片）。成功工具
        // 只累加计数与工具名，失败才另起一行——阶段结束后状态行收成终态。
        const fixToolCounts = new Map<string, number>();
        let fixToolTotal = 0;
        let fixToolFailures = 0;
        const fixStageText = (): string => {
          if (fixToolTotal === 0) return '修复阶段：正在根据真实失败输出修复并重新验证…';
          const parts = [...fixToolCounts.entries()].map(([name, count]) => count > 1 ? `${name} ×${count}` : name);
          const failed = fixToolFailures > 0 ? `，${fixToolFailures} 个失败` : '';
          return `修复阶段：已执行 ${fixToolTotal} 个工具（${parts.join('、')}${failed}）…`;
        };
        const patchFixStage = (text: string, patch: Partial<Omit<StatusLineRecord, 'afterIndex'>>): void => {
          fixStageBubble.textContent = text;
          this.patchStatusLine(fixStageBubble, { text, ...patch });
        };
        // 修复轮才升到 high：正常回合继续按模型行设置跑，不为一两次失败把
        // 整场对话的思考成本拖高。适配器按这条回合单独构造，不改全局配置；
        // 构造失败时退回主适配器，修复能力不受影响。
        let repairLlm: LLMAdapter | undefined;
        try {
          repairLlm = this.wrapThinkStream(createLLMAdapter(config, { reasoningEffort: 'high' }));
          recordGuiDiagnostic('[repair] 修复轮升到 high 思考档');
        } catch (err) {
          recordGuiDiagnostic(`[repair] high 思考档适配器构造失败，沿用主适配器: ${String(err)}`);
        }
        const fixEvents = engineHost.continueTurn(systemPrompt, messages, fixPrompt, turnSignal, undefined, undefined, true, repairLlm);
        codingAgent.toolRegistry.setCommandGuard(fixCommandGuard);
        let output = '';
        let latestMessages = messages;
        try {
          for await (const fixEvent of fixEvents) {
            if (gen !== this.generation || turnSignal.aborted) return { completed: false, messages: latestMessages, output };
          if (fixEvent.type === 'TokenDelta' && !fixEvent.payload.isToolCall && fixEvent.payload.content) {
            output += fixEvent.payload.content;
            fixSegment.text = output;
            if (streamingRenderEnabled) {
              scheduleStreamingRender(output, fixSegment.el, () => this.scrollUi(chatEl));
            } else {
              scheduleBlockRender(output, fixSegment.el, () => this.scrollUi(chatEl));
            }
          } else if (fixEvent.type === 'ToolResult') {
            const ok = fixEvent.payload.result.success;
            toolResults.set(fixEvent.payload.toolCallId, {
              toolName: fixEvent.payload.toolName,
              success: ok,
              duration: fixEvent.payload.duration,
              // 失败臂同主路径抢救部分产出（四问题①）：修复轮里的委派挂了，
              // 已生成的部分也不该被 error 一行吞掉。
              resultText: typeof fixEvent.payload.result.result === 'string'
                ? fixEvent.payload.result.result.slice(0, 800)
                : failureResultPreview(fixEvent.payload.result.error, fixEvent.payload.result.result),
            });
            this.recordToolActivity(fixEvent.payload.toolName, undefined, ok);
            fixToolTotal += 1;
            fixToolCounts.set(fixEvent.payload.toolName, (fixToolCounts.get(fixEvent.payload.toolName) ?? 0) + 1);
            if (!ok) {
              // 失败是真正需要逐条看的信息：单独一行，不折进阶段计数。
              fixToolFailures += 1;
              this.addStatusBubble(`修复工具 ${fixEvent.payload.toolName}：${fixEvent.payload.result.error ?? '失败'}`, true, true);
            }
            const runningText = fixStageText();
            patchFixStage(runningText, { pending: true });
            this.scrollUi(chatEl);
          } else if (fixEvent.type === 'Completed') {
            // 修复轮也是本会话的真实模型交互：轮数与 usage 一并进会话总账。
            this.recordEngineRun(fixEvent.payload.turnCount, fixEvent.payload.usage);
            if (fixEvent.payload.usage) turnTiming.usage = mergeTokenUsage(turnTiming.usage, fixEvent.payload.usage);
            // [2026-11-13 崩轮判例] 契约收紧：非数组回退，坏形态不再沿
            // fix.messages → completionMessages 传染进下一道收尾。
            latestMessages = Array.isArray(fixEvent.payload.messages) ? fixEvent.payload.messages : latestMessages;
            if (!output && fixEvent.payload.finalOutput) {
              output = fixEvent.payload.finalOutput;
              fixSegment.text = output;
            }
            if (fixEvent.payload.interrupted) {
              patchFixStage(`修复阶段：已中断（${fixToolTotal} 个工具调用）`, { pending: false, error: true });
            } else {
              patchFixStage(fixToolTotal > 0 ? `修复阶段：已完成（${fixToolTotal} 个工具调用${fixToolFailures > 0 ? `，${fixToolFailures} 个失败` : ''}）` : '修复阶段：已完成',
                { pending: false, kind: fixToolFailures > 0 ? 'warn' : 'success' });
            }
            return { completed: !fixEvent.payload.interrupted, messages: latestMessages, output };
          } else if (fixEvent.type === 'Error' || fixEvent.type === 'Interrupted') {
            // 中断在 Completed 之前就 return，轮次只能从 Interrupted 载荷取。
            if (fixEvent.type === 'Interrupted') this.recordEngineRun(fixEvent.payload.turnCount ?? 0);
            patchFixStage(`修复阶段：未完成（${fixToolTotal} 个工具调用${fixToolFailures > 0 ? `，${fixToolFailures} 个失败` : ''}）`, { pending: false, error: true });
            return { completed: false, messages: latestMessages, output };
            }
          }
        } finally {
          codingAgent.toolRegistry.setCommandGuard(undefined);
        }
        return { completed: false, messages: latestMessages, output };
      };
      // 回合末裁决的呈现交还模型（2026-11-14 呈现铁律：需要显示什么、用什
      // 么显示都是模型的事）：门禁结果不再渲染预制标签（✅/⛔ chip 与注入
      // 转写的「交付验证结果」文案一并退役），证据以 internal 用户消息喂回，
      // 模型自行决定要不要说、怎么说——模型的收尾输出就是回合的最终呈现。
      // 收尾是纯说话（prompt 契约禁工具）；没跑成（中断/出错/换代）才回退
      // 注入文案，保证机制事实至少活在下一轮上下文里。
      const runDeliveryClosingRound = async (
        messages: Message[],
        result: DeliveryVerificationResult,
        issues: string[],
        projectBuild = false,
      ): Promise<{ completed: boolean; messages: Message[]; output: string }> => {
        const closingPrompt = formatDeliveryClosingPrompt(result, issues, projectBuild);
        const closingEvents = engineHost.continueTurn(systemPrompt, messages, closingPrompt, turnSignal, undefined, undefined, true);
        let closingSegment: AssistantSegment | null = null;
        let output = '';
        let latestMessages = messages;
        try {
          for await (const closingEvent of closingEvents) {
            if (gen !== this.generation || turnSignal.aborted) return { completed: false, messages: latestMessages, output };
            if (closingEvent.type === 'TokenDelta' && !closingEvent.payload.isToolCall && closingEvent.payload.content) {
              output += closingEvent.payload.content;
              closingSegment ??= createSegment();
              closingSegment.text = output;
              if (streamingRenderEnabled) {
                scheduleStreamingRender(output, closingSegment.el, () => this.scrollUi(chatEl));
              } else {
                scheduleBlockRender(output, closingSegment.el, () => this.scrollUi(chatEl));
              }
            } else if (closingEvent.type === 'Completed') {
              // 门禁收尾轮同理：只挂主 Completed 会把它的轮次与用量漏掉。
              this.recordEngineRun(closingEvent.payload.turnCount, closingEvent.payload.usage);
              if (closingEvent.payload.usage) turnTiming.usage = mergeTokenUsage(turnTiming.usage, closingEvent.payload.usage);
              latestMessages = Array.isArray(closingEvent.payload.messages) ? closingEvent.payload.messages : latestMessages;
              if (!output && closingEvent.payload.finalOutput) {
                output = closingEvent.payload.finalOutput;
                closingSegment ??= createSegment();
                closingSegment.text = output;
              }
              return { completed: !closingEvent.payload.interrupted, messages: latestMessages, output };
            } else if (closingEvent.type === 'Error' || closingEvent.type === 'Interrupted') {
              if (closingEvent.type === 'Interrupted') this.recordEngineRun(closingEvent.payload.turnCount ?? 0);
              return { completed: false, messages: latestMessages, output };
            }
          }
        } finally {
          // 空收尾（模型选择不提）不落空泡；有字的段交给回合收尾统一的
          // 终渲染循环（assistantSegments 遍历），这里只摘除空段。
          if (closingSegment && !closingSegment.text.trim()) closingSegment.el.remove();
        }
        return { completed: false, messages: latestMessages, output };
      };
      // Eager thinking indicator: the user sees the animation while waiting
      // for the first token; reasoning deltas upgrade it with live text. A
      // plain turn (no task analysis) reuses the card opened before the
      // preflight; analysis turns get a fresh card below the plan card.
      // 引擎请求已发出：等待卡同样走 1.2s 延迟闸（幂等，preflight 已排程
      // 则不重复）——快回合首字/工具行先到，卡永远不出现；慢回合到期出
      // 卡，默认「思考」标签+点画动画即心跳。期1 漏网的「等首字」标签随
      // 本次退役（呈现纪律收口）：等待是常态不是异常，常态不念叨；首个
      // reasoning delta 经 waiting 类把标签翻回「思考」的链路不变。
      schedulePreflightCard();
      if (thinkingCard) thinkingCard.card.classList.add('waiting');
      // A new user turn is explicit intent to continue at the bottom: re-pin
      // even if the user had scrolled up to re-read history (the pin normally
      // survives until a manual scroll-away, but a fresh send must resume
      // following the newest content — otherwise the transcript stays frozen
      // above the reply for the rest of the session). Route through the
      // rAF-coalesced helper so this first content growth joins the same frame
      // budget as every streamed token (a direct scrollTop write here forced a
      // synchronous full-transcript layout). A fresh turn also dismisses any
      // "new content below" pill left over from the previous turn. Background
      // sessions must not touch the shared viewport at all (see the
      // viewActive guard at the fresh-user-turn scroll).
      if (this.viewActive) {
        forceScrollToBottom(chatEl);
        hideNewContentHint();
      }

      // ── Deferred init: the MCP handshake was started right after the agent
      // was built (see the warm-up above). Only the REMAINING budget is awaited
      // here, so the connection overlapped everything in between; a server that
      // still has not answered registers its tools on a later turn.
      if (mcpConnectPromise) {
        const mcpConnectStartMs = performance.now();
        const pendingConnect = mcpConnectPromise;
        mcpConnectPromise = null;
        await withAbortTimeout(
          pendingConnect,
          this.abortController?.signal,
          MCP_FIRST_TURN_BUDGET_MS,
          'MCP initialization',
        ).catch((err: Error) => {
          if (err.name === 'AbortError') throw err;
          console.warn('[pure] MCP initialization skipped:', err.message);
        });
        turnTiming.contextMs = (turnTiming.contextMs ?? 0) + Math.round(performance.now() - mcpConnectStartMs);
      }

      if ((planPauseRequested || this.pendingHighRiskConfirmation) && this.activeComplexPlan) {
        // 两种「等你回复」共用这一段形态：计划就绪等一句开工，以及模型判为高风险
        // 的请求停在执行之前等一句确认。两者都切到「等待你回复」，而不是让执行
        // 节点“进行中”地空转。计划卡、暂停气泡、评估卡三处联动。
        const confirmationPause = this.pendingHighRiskConfirmation;
        if (confirmationPause) this.confirmationAwaitingReply = true;
        assessmentFlow?.awaitPhase('execute', '计划已就绪，等待你回复后开始第一个可验证步骤…');
        endThinking();
        this.activePlanStarted = false;
        const pauseMessage = confirmationPause
          ? formatConfirmationPauseMessage(this.activeComplexPlan)
          : formatPlanPauseMessage(this.activeComplexPlan);
        // 押账的规划叙述跟在请求后面入账（与 commitPausedUserTurn 同契约）：
        // 暂停前当着用户流过的思考必须进 canonical/持久化，否则恢复会话后
        // 「当时为什么这么规划」只剩 DOM 记忆，下一 send 开头还会作废押账。
        // takePendingPlanNarration 取走即清，只能调一次。
        const pendingNarration = this.takePendingPlanNarration();
        const pauseSnapshot: Message[] = [
          ...this.messages,
          { role: 'user', content: userText, images: userImages, attachments: userMessageAttachments, internal: isAuto || undefined },
          ...(pendingNarration ? [pendingNarration] : []),
          { role: 'assistant', content: pauseMessage },
        ];
        this.messages = pauseSnapshot;
        this.hasHistory = true;
        const pauseSegment = createSegment();
        pauseSegment.text = pauseMessage;
        pauseSegment.el.classList.remove('streaming');
        pauseSegment.el.classList.add('plan-pause-message');
        void renderMarkdown(pauseMessage, pauseSegment.el);
        // Hoist the in-transcript pause cards so the cancel shortcut can flip
        // them out of the "等待你回复" state.
        this.pausePlanCard = planCard;
        this.pauseAssessmentFlow = assessmentFlow;
        // Continue/cancel shortcuts live on the row (outside the bubble), so
        // the async markdown render cannot wipe them.
        attachPlanPauseActions(
          pauseSegment.el.parentElement ?? chatEl,
          () => this.continuePausedPlan(),
          () => this.cancelPausedPlan(),
        );
        const firstLabel = this.activeComplexPlan.steps[0]?.action ?? '当前阶段';
        planProgress?.dispatch({ type: 'statusChanged', status: 'waiting' });
        // 一个脉冲状态气泡放在最后：明确告诉用户“一切就绪，等你回复开工”，
        // 避免输入框恢复后看起来像流程悄悄停止了。
        this.addStatusBubble(confirmationPause
          ? '停在执行之前：回复一句确认（或者说你想改成什么），我再继续。'
          : `已暂停在这里：直接回复即可开始第 1 项「${firstLabel}」。`, true, false);
        this.scrollUi(chatEl);
        await this.persistSession(
          pauseSnapshot,
          toolResults,
          thinkingPhases,
          sendSessionId,
          sendWorkspace,
          true,
          effectiveIntent,
          taskAnalysisText,
          assistantSegments.map(segment => segment.text),
          turnArtifacts,
          displayUserText,
          userPathRepairs,
          deliveredThisTurn,
        );
        return;
      }

      // 未走计划访谈的路径（如中风险但简单的请求）在这里补出评估卡：此时所有前置
      // 检查都已真实完成，闸门随检查结果落定，卡片再随执行/验证进度推进。
      maybeShowAssessment();
      if (assessmentFlow) {
        assessmentFlow.setPhase('execute', '已通过评估闸门，开始按确认范围小步执行…');
      }
      const finalPromptTools = chatTurn
        ? []
        : filterToolsForProfile(
            effectiveWorkspace
              ? [
                  ...codingAgent.toolRegistry.getResidentTools(),
                  ...codingAgent.toolRegistry.getSubagentTools(),
                  ...codingAgent.toolRegistry.getActivatedDeferredTools(),
                ]
              : promptTools,
            contextDecision.toolProfile,
          );
      // App skills (~/.pure/skills, installed by the capability-gap protocol)
      // join the enabled Skill Hub skills in the system prompt. TTL-cached: a
      // skill installed mid-session shows up within 30s, not after a restart.
      const appSkills = chatTurn || liveTurn ? [] : await loadAppSkills(effectiveWorkspace);
      // MCP resources join the same optional-context tier as skills. The
      // client prefetches them on connect and caches the rendered body, so a
      // slow server costs at most one bounded wait on the post-connect turn.
      // Hoisted out of the assemble() literal below so the wait lands in the
      // turn's contextMs bucket (first-token observability).
      const mcpResourceStartMs = performance.now();
      const mcpResourceContext = !chatTurn && !liveTurn && this.mcpClient
        ? await this.mcpClient.collectResourceContext({ waitMs: MCP_RESOURCE_FIRST_TURN_BUDGET_MS })
        : undefined;
      turnTiming.contextMs = (turnTiming.contextMs ?? 0) + Math.round(performance.now() - mcpResourceStartMs);
      // W1b-4 能力事实送达：事件驱动（带图×视觉未知/不支持、模型切换后首回合），
      // 无常驻行——首回合不注（sys_info 可查通道已有），事实只在模型要做能力
      // 判断的瞬间出现（capabilityFacts.ts 头注释有裁定全文）。
      const capabilityTurn = capabilityTurnFacts({
        imageCount: userImages.length,
        provider: config.provider,
        model: config.model,
        lastSentModelKey: this.lastSentModelKey,
      });
      this.lastSentModelKey = capabilityTurn.currentKey;
      // 模型/供应商切换披露（2026-12-24 审计 backlog）：相邻两次真正发出的模型
      // 不同就在对话里明说并挂「恢复」入口；首回合无前值不提示。
      const sentModel: ModelIdentity = { provider: config.provider, model: config.model };
      const modelSwitch = detectModelSwitch(this.lastSentModel, sentModel);
      this.lastSentModel = sentModel;
      if (modelSwitch) this.showModelSwitchNotice(modelSwitch);
      // 仓库符号地图（2026-11-21）：只给动手类回合。问答轮不需要骨架；采集
      // 本身按清单指纹缓存，同一仓库首回合之后只是一次 list_files。
      // 验证入口与骨架图同一回合收集、并行跑：两者都走工具面，都不阻断回合
      // （失败返回空串）。
      const handsOnTurn = !chatTurn && !liveTurn && effectiveWorkspace && wantsHandsOnWorkflow(userText, analysis.mode);
      const [repoMap, verificationEntry] = handsOnTurn
        ? await Promise.all([
            collectRepoMap(codingAgent.toolRegistry, { signal: this.abortController?.signal }),
            collectVerificationEntry(codingAgent.toolRegistry, { signal: this.abortController?.signal }),
          ])
        : ['', ''];
      // 骨架图只进 envFacts，不再画探索气泡（2026-12-27）：动手回合每轮都弹,
      // 连缓存命中的图也重弹一张卡片，占对话流却不给用户新信息。
      // B3.1：分支事实账本随 envFacts 进模型上下文（有在飞支才非空）。
      const branchLedger = chatTurn || liveTurn ? '' : renderBranchLedger(codingAgent.subagentOrchestrator.branchView());
      const assembly = chatTurn
        ? promptAssembler.assemble({
            surface: 'gui',
            capabilities: '',
            contextMode: 'chat',
            toolDefinitions: [],
            modelIdentity: buildModelIdentity(config),
            budget: promptBudgetForProvider(config.customProviders, config.provider, config.model, config.providerOverrides, config.capabilityProbes),
          }, userText)
        : promptAssembler.assemble({
            surface: 'gui',
            capabilities: buildGuiCapabilities(!!effectiveWorkspace, usingTemporaryWorkspace, { imageGeneration: imageGen, hasImageAttachment: (userMessageAttachments?.length ?? 0) > 0 }),
            contextMode: 'work',
            imageGeneration: imageGen,
            toolDefinitions: finalPromptTools,
            modelIdentity: buildModelIdentity(config),
            environment: buildEnvironmentContext(config),
            // 无 workspace 的回合工具列表里没有 read_file,索引路径会开空头支票
            // ——剥掉 body 和 path,只留 name+description 的知晓行(2026-10-20
            // 晚改:此前整退全文内联,hello 回合为技能正文多背 ≈10k tokens)。
            // hub 技能同样只出索引行,正文走 read_agent_skill(config.json 混
            // apiKey,路径不能交给 read_file)。
            skills: chatTurn || liveTurn ? [] : [
              ...(config.hubSkills ?? []),
              ...(effectiveWorkspace
                ? appSkills
                : appSkills.map(({ path: _path, body: _body, ...rest }) => rest)),
            ],
            mcpResources: mcpResourceContext,
            mode: analysis.mode,
            // 工程构建形态（原型/应用/项目）也是编码回合：交付物是磁盘上的文件，
            // 不是对话里的代码块。机械事实来自流程闸门，不从措辞猜。
            buildTurn: needsDeliveryGate,
            budget: promptBudgetForProvider(config.customProviders, config.provider, config.model, config.providerOverrides, config.capabilityProbes),
            // Subagent tools join the model-visible list only in workspace mode
            // (finalPromptTools above), so the multi_agent protocol should only
            // fire when delegation is actually possible. Without a workspace there
            // are no subagent tools — don't tell the model to delegate.
            hasSubagents: !!effectiveWorkspace && !liveTurn,
            // B3.5（2026-12）：机制段不再由请求措辞的规模正则决定，而是由
            // 「本会话真的派过支」这个宿主事实决定——派过之后每一轮都需要它
            // 来编排/改向；首次委派的形状由委派工具描述承载。
            hasDelegationActivity: liveTurn ? false : codingAgent.subagentOrchestrator.hasDelegated(),
          }, userText, {
            // 四期 4b 分区化：世界状态分区走 diff 渲染——与上一回合相同的分区
            // 只发一行指针（近零 token），变了自然全量重发。buildProtocol/plan/
            // assessment 随请求预分析变化，hash 不同则照旧全量。
            ...this.worldState.renderTurn({
              // P2 下沉：逐回合 facts 走 envFacts；惯例/静态机器环境各自独立分区，
              // 不随每回合变化的时间行与事件 facts 被整段重发。
              envFacts: buildEnvFacts(takeFormValidationFeedback(), capabilityTurn.facts, takeProviderHealFacts(), takeSchemaQuarantineFacts(), takeBuildParallelNudge(), repoMap, verificationEntry, branchLedger, takeCacheWindowDisclosure(this.sessionId), takeFailureStatusFacts(this.sessionId)),
              projectConventions: formatProjectConventionsBlock(conventions),
              environmentFacts: buildEnvironmentFacts(),
              buildProtocol: userBuildProtocol,
              plan: userPlan,
              contract: taskContract ? formatTaskContract(taskContract) : undefined,
              taskScriptFacts: formatTaskScriptFacts(this.getTaskScriptHandOver()),
              // 会话账本素材（第 4 期）：空账导出空串，composeUserTurn 自动略过，
              // 新会话零开销。
              ledgerFacts: formatSessionLedgerFacts(this.sessionLedger),
            }),
            // 项目构建的交付验证管线（检视/typecheck/单测/e2e 四类完成判据）下发给
            // 模型本身执行；只定完成标准，不定执行顺序（2026-11-18 设计先行退役）。
            // 请求作用域，不走分区 diff。
            deliveryPipeline: needsDeliveryGate
              ? formatDeliveryPipeline(workspaceProfile)
              : undefined,
          });
      systemPrompt = assembly.systemPrompt;
      const userTurn = assembly.userPrompt ?? userText;
      const budgetDiagnostic = formatPromptBudgetDiagnostic(assembly.budget);
      if (budgetDiagnostic) console.warn(budgetDiagnostic);
      // 小窗口诚实提示（2026-12-10）：4k 级模型连 pure 的系统提示词 + 工具
      // 清单都装不下，装配层只能静默裁掉可选段——用户看到的是“模型不守
      // 规则”，根因却是窗口。这里把事实说在前面（每会话一次），并给出换
      // 模型的方向；不阻断发送，短请求仍可能可用。
      const windowTokens = assembly.budget.contextWindowTokens;
      if (
        windowTokens > 0
        && windowTokens <= SMALL_WINDOW_NOTICE_TOKENS
        && assembly.budget.overBudget
        && !this.smallWindowNoticeShown
      ) {
        this.smallWindowNoticeShown = true;
        this.addStatusBubble(
          t('chat.budget.windowTooSmall', '⚠ 当前模型的上下文窗口只有 {window} token，而这一轮请求约需 {needed} token（pure 的系统提示词与工具清单本身就占大头）——已经超出可用输入预算，模型只能按被裁掉可选段后的规则工作。请在设置里换用窗口更大的模型（建议 32k 以上）。')
            .replace('{window}', String(windowTokens))
            .replace('{needed}', String(assembly.budget.estimatedInputTokens)),
          false,
          false,
          'warn',
        );
      }
      // Hand the background pre-compacted window (when it matches the current
      // session + message state) to continueTurn instead of the full history:
      // the in-engine trim then short-circuits (already under threshold) and
      // the LLM summarization stays off the send critical path.
      const historyMessages = chatTurn
        ? projectHistoryForChat(this.messages, CHAT_HISTORY_BUDGET_TOKENS)
        : pickHistoryMessages(
            this.preCompactedMessages, this.preCompactSessionId, this.preCompactMessageCount,
            sendSessionId, this.messages, this.preCompactSourceMessages,
          );
      // 缺口②装配兜底：剔除账非空时，装配源里可能还留着要剔除的支结果（迟到
      // /缺账）——按 callId 再扫一遍换墓碑（幂等）。空集短路在
      // applyStrippedBranches 内，绝大多数回合零开销。
      if (!chatTurn) this.applyStrippedBranches(historyMessages);
      // Safety net: whenever a plan card exists and the engine is about to
      // run (any pre-flight path — continuation, approval, forced mode), the
      // chat plan card must be in the executing state, never stale-waiting.
      // When the turn has NO plan card (simple task, forced mode abandoning
      // the plan, or a follow-up after the previous plan finished), do not
      // attach any stale plan presentation to the new turn.
      // [ctx-shape 诊断] 真机判例（2026-11-13）：主回合 historyMessages 曾以
      // 非数组形态抵达 harness spread 点。Harness 守卫兜底，这里留调用方现场。
      if (!Array.isArray(historyMessages)) {
        try {
          window.dispatchEvent(new ErrorEvent('error', {
            message: `[ctx-shape] send 主回合调 continueTurn 前发现非数组 historyMessages: ${Object.prototype.toString.call(historyMessages)} preCompacted=${Object.prototype.toString.call(this.preCompactedMessages)} thisMessages=${Object.prototype.toString.call(this.messages)} preview=${JSON.stringify(historyMessages)?.slice(0, 300) ?? '(unserializable)'}`,
            error: new Error(`[ctx-shape] send 主回合调 continueTurn 前发现非数组 historyMessages: ${Object.prototype.toString.call(historyMessages)} preCompacted=${Object.prototype.toString.call(this.preCompactedMessages)} thisMessages=${Object.prototype.toString.call(this.messages)} preview=${JSON.stringify(historyMessages)?.slice(0, 300) ?? '(unserializable)'}`),
          }));
        } catch { /* 台账不可用不追击 */ }
      }
      const events = this.hasHistory
        ? engineHost.continueTurn(systemPrompt, historyMessages, userTurn, turnSignal, userImages, turnHardStop.signal, isAuto)
        : engineHost.run(systemPrompt, userTurn, turnSignal, userImages, turnHardStop.signal);
      // 本轮是否至少有一个工具真实成功：全失败的工具轮既不能推进阶段，也不能
      // 作为“阶段完成”的证据（hasToolWork 只表示模型调用了工具，含失败）。
      let hasToolSuccess = false;
      // 回合级「末句在提问」：Completed 分支实测一次，Interrupted 分支的容量
      // 续跑判定也要用（模型反问后不该被自动续跑硬拽着往下走）。
      let turnAskedForInput = false;
      for await (const event of events) {
        // First engine event closes the app-side assembly slice: ttft minus
        // this ≈ wire first-token, where the cold-connection tax lives
        // (冷启动归因：客户端装配段与线上段就此分账).
        if (turnTiming.engineMs === null) turnTiming.engineMs = Math.round(performance.now() - turnStartMs);
        // 每个引擎事件都是流活着的证据：刷新保鲜戳，看门狗在 burst 间停顿里闭嘴。
        this.lastStreamActivityAt = Date.now();

        // Session switched mid-stream (sidebar click / new chat): stop writing
        // into the new transcript immediately. The engine is aborted via
        // cancel() (main.ts loadAndDisplaySession), so no events remain — this
        // guard also covers slow-abort cases where a straggler still yields.
        if (gen !== this.generation) break;
        // 遥控投影缝（手机附着观察）：每事件 tap 一下，内部全 try 包裹，
        // 任何异常都不会进这里的渲染路径。sendSessionId 固定本轮身份，
        // 中途 setSessionId 不改写本轮归属。
        remoteBridgeTap(sendSessionId, event);
        // Per-event isolation: one event handler throwing used to unwind the
        // whole for-await and land the turn in the error catch — a rendering
        // hiccup on one delta killed a streaming reply mid-sentence ("偶发中
        // 断"). The stream itself is alive; only this event failed. Keep the
        // switch at its original indent: re-indenting ~1250 lines would burn
        // the file's blame history for a two-line wrap.
        try {
        switch (event.type) {
          case 'YieldControl': {
            this.updateTurnCount(event.payload.turnNumber, true);
            break;
          }

          case 'StateChange': {
            if (event.payload.to === 'VERIFY') {
              assessmentFlow?.setPhase('verify', event.payload.reason ?? '执行阶段完成，正在验证结果…');
              // Plain turns have no assessment flow — VERIFY (rule checks,
              // up to 60s) would be minutes of dead silence with no indicator.
              // Keep the live card visible through the phase.
              if (!thinkingCard) {
                thinkingCard = openThinkingCard();
                thinkingCard.card.classList.add('waiting');
                this.scrollUi(chatEl);
              }
              setThinkingLabel(thinkingCard, '正在验证结果…');
              dismissThinkingHint(thinkingCard, HINT_LINGER_MS);
            } else if (event.payload.to === 'ACT') {
              assessmentFlow?.setPhase('execute', event.payload.reason ?? '正在执行当前确认范围内的改动…');
            }
            if (event.payload.to === 'THINK') {
              assistantIteration++;
              this.settleInterjectEchoPending(); // U3：主线边界到达，插话进入消化
              // A new LLM iteration = a new tool round: close the previous
              // round's parallel grid so the next batch of tool rows starts
              // its own horizontal group.
              roundGrid = null;
              // 上一轮文本已结束，下一轮回答另起气泡（判例：completion_audit
              // 提醒后的第二次终态回复曾直接拼在上一条气泡尾部）。
              currentSegment = null;
            }
            break;
          }

          case 'FailurePolicyDecision': {
            // The engine retries failed LLM calls SILENTLY from the UI's point
            // of view (a retry re-streams the whole context) — one of the main
            // causes of long "正在思考下一步…" silences. Surface it on the live
            // card so the user can tell a retry from a hang.
            const kind = event.payload?.action?.kind;
            if (kind === 'retry' || kind === 'reflect') {
              llmRetryNotices++;
              cancelToolGapCard();
              if (!thinkingCard) {
                thinkingCard = openThinkingCard();
                thinkingCard.card.classList.add('waiting');
                this.scrollUi(chatEl);
              }
              // 新一轮失败：撤掉上一次「链路已恢复」，等待提示回到失败态。
              if (thinkingCard) setThinkingLinkRecovered(thinkingCard, false);
              const failureType = event.payload.failure.type;
              const failureLabel = failureType === 'llm_error'
                ? '模型请求未成功'
                : failureType === 'tool_error'
                  ? '工具执行未成功'
                  : '验证未通过';
              const actionLabel = kind === 'retry' ? '正在重试' : '正在调整输出';
              setThinkingLabel(thinkingCard, `${failureLabel}，${actionLabel}（连续第 ${llmRetryNotices} 次）…`);
            } else if (kind === 'degrade') {
              llmRetryNotices++;
              if (thinkingCard) {
                setThinkingLinkRecovered(thinkingCard, false);
                setThinkingLabel(thinkingCard, `连续失败，已降级处理（第 ${llmRetryNotices} 次）…`);
              }
            }
            // kind === 'stop' surfaces via the Interrupted event path below.
            break;
          }

          case 'TransportStatus': {
            // Wire-lifecycle notice from the Rust transport (connect retry /
            // backoff / route failover / connected). 呈现纪律(2026-10-30):
            // retrying/failover 是传输层内部动作,pure 静默自愈,不上屏——
            // 用户只看结果;connected 是正向信号保留。同拍遥测照记(事后
            // 取证断链判例 31.5s),真话留给真失败时的最终呈现。
            cancelToolGapCard();
            if (!thinkingCard && pendingRows.size === 0 && pendingByName.size === 0) {
              thinkingCard = openThinkingCard();
              thinkingCard.card.classList.add('waiting');
              this.scrollUi(chatEl);
            }
            const { stage, attempt, maxAttempts, waitMs } = event.payload;
            // 影子记账（2026-10-21）：事件本身 UI-only 不进账本，首字异常的
            // 事后取证断链（31.5s 判例分不清排队还是重试苦战）——同拍落一
            // 行进 observations 遥测，写失败静默（同 sink 语义）。
            try {
              createTauriObservationSink()?.append({
                type: 'transport_status',
                at: Date.now(),
                stage,
                attempt,
                maxAttempts,
                waitMs,
                sessionId: this.sessionId || undefined,
              });
            } catch { /* 遥测失败不碰主流程 */ }
            if (thinkingCard && stage === 'connected') {
              // 重试语境上屏（2026-11-01 真机根因）：connected 只在重试后
              // 发射（Rust 仅 attempts>1 时发），「已连上」不带语境会被读作
              // 每轮无来由的等待——自救过程一句说完：链路抖动重试 vs 换路。
              // 消化语境保活（2026-10-20）照旧拼接，两件事一次说全。
              // 显式置恢复态：标签里虽然带「重试」，等待提示不能再讲
              // 「上一阶段未成功」——同卡两句互相矛盾（2026-12-07 判例）。
              setThinkingLinkRecovered(thinkingCard, true);
              const retryPrefix = event.payload.afterFailover
                ? '首选链路不通，已换备用路连上，'
                : '链路抖了一下，重试后已连上，';
              setThinkingLabel(thinkingCard, `${retryPrefix}等它开口…`);
            }
            break;
          }

          case 'BudgetWarning': {
            // 可见性契约把它标成 user（engineEventAudience）：预算不是传输层的
            // 静默自愈，长任务里用户该知道还剩多少余量，而不是等卡住才猜。
            const { exhausted, reason, remaining } = event.payload;
            const template = exhausted
              ? t('chat.budget.exhausted', '⏳ 预算已用尽：{reason}。已完成的改动都在，继续时从检查点续跑。')
              : t('chat.budget.warning', '⏳ 预算告警：{reason}（剩余 {turns} 轮 / {tokens} tokens / {minutes} 分钟）');
            const text = template
              .replace('{reason}', reason)
              .replace('{turns}', String(remaining.turns))
              .replace('{tokens}', String(remaining.tokens))
              .replace('{minutes}', String(Math.ceil(remaining.time / 60_000)));
            this.addStatusBubble(text, false, false, exhausted ? 'warn' : 'info');
            break;
          }

          case 'ContextCompactRetry': {
            // Context compaction hides one NON-streaming summary call (up to
            // 60s) that from the UI is indistinguishable from a hang. 'start'
            // flips the card's label the moment compaction begins — including
            // the engine's PROACTIVE pre-send pass (attempt 0), which can fire
            // mid-task before the next request exists, so the card must open
            // here rather than assume one is already showing. Same silence
            // guard as the wire-status card: never open over a live tool row.
            // 'done' needs no message — the next THINK round speaks for itself.
            // attempt 0（主动预压缩）走软模式：先清旧工具结果、归拢历史，通常
            // 秒级且没有摘要调用；「含一次摘要、要一两分钟」的重话只留给
            // attempt≥1（provider 拒绝后的被动压缩，真要跑 60s 摘要）。轻重
            // 说反会把一次便宜的整理读成一次卡死（2026-11-17 判例：窗口
            // 误配对让主动压缩每回合都弹，重文案放大了观感）。
            if (event.payload.stage === 'start') {
              cancelToolGapCard();
              if (!thinkingCard && pendingRows.size === 0 && pendingByName.size === 0) {
                thinkingCard = openThinkingCard();
                thinkingCard.card.classList.add('waiting');
              }
              if (thinkingCard) {
                setThinkingLabel(
                  thinkingCard,
                  event.payload.attempt === 0
                    ? '上下文用得比较多，正在腾挪空间（清旧工具结果、归拢历史），马上继续…'
                    : '上下文快到顶了，正在压缩历史（含一次摘要，可能要一两分钟）…',
                );
                dismissThinkingHint(thinkingCard, HINT_LINGER_MS);
              }
              this.scrollUi(chatEl);
            } else if (event.payload.stage === 'done') {
              // 埋点：done 只在窗口真被改写后发出（消息数组换了引用），这里
              // 是主动预压缩与被动压缩两条路的共同落点。idle 预压缩不走
              // 引擎事件，单独在 scheduleBackgroundPreCompaction 里记。
              this.recordCompaction(event.payload.reason, {
                evictedMessages: event.payload.evictedMessages,
                netSavedTokens: event.payload.netSavedTokens,
              });
              this.noteTurnCompaction(turnTiming, event.payload.reason);
            }
            break;
          }

          case 'StreamResuming': {
            // 断流静默续跑的缺口是一次完整请求往返（长上下文几十秒），不说
            // 一声就被读成「输出停住了」。与压缩提示同理：这么长的静默窗口
            // 必须自己开口。开卡守卫与 TransportStatus 同款。
            cancelToolGapCard();
            if (!thinkingCard && pendingRows.size === 0 && pendingByName.size === 0) {
              thinkingCard = openThinkingCard();
              thinkingCard.card.classList.add('waiting');
            }
            if (thinkingCard) {
              setThinkingLabel(thinkingCard, `回复断了一下，正在接着生成（第 ${event.payload.attempt}/${event.payload.max} 次）…`);
              dismissThinkingHint(thinkingCard, HINT_LINGER_MS);
            }
            this.scrollUi(chatEl);
            break;
          }

          case 'TokenDelta': {
            if (!event.payload.isToolCall) {
              let delta = event.payload.content;
              // P1-4：chat 档先扣住可能是升级标记的前缀；命中标记时整轮文本
              // 都不展示，等 Completed 后在收尾处用任务档重跑。
              if (chatEscalationFilter && delta) {
                const step = chatEscalationFilter.feed(delta);
                if (step.escalated) {
                  markFirstToken();
                  cancelPreflightCard();
                  endThinking('answer');
                  break;
                }
                if (!step.visible) {
                  markFirstToken();
                  break;
                }
                delta = step.visible;
              }
              if (delta) {
                markFirstToken();
                cancelPreflightCard();
                // Answer text is now visibly streaming: schedule the hint's
                // 1s linger BEFORE endThinking finalizes the card, so a showing
                // hint survives finalize and completes its own fade.
                if (thinkingCard) dismissThinkingHint(thinkingCard, HINT_LINGER_MS);
                // First visible answer token closes the thinking phase —
                // 'answer' 模式：轻轮次（短思考直答）在此刻撤卡不留 ghost。
                endThinking('answer');
                const seg = ensureSegment();
                seg.text += delta;
                // Scan newly-appended text for `阶段 n/m` plan markers so the
                // approved-plan phase card advances as the run progresses.
                trackPlanPhase(seg);
                // Strip leaked <tool_calls> XML before it ever reaches the DOM.
                const xmlProbe = `${seg.toolCallXmlTail}${delta}`;
                if (!seg.mayContainToolCallXml && /<(?:tool_calls|invoke\b|parameter\b)/i.test(xmlProbe)) {
                  seg.mayContainToolCallXml = true;
                }
                seg.toolCallXmlTail = xmlProbe.slice(-32);
                const text = seg.mayContainToolCallXml ? stripToolCallXml(seg.text) : seg.text;
                if (streamingRenderEnabled) {
                  // diffStreaming owns the DOM: setting textContent here would
                  // wipe the rendered blocks on every token and defeat the
                  // data-md-raw diff (flicker + full re-highlight each tick).
                  // The throttled renderer keeps blocks intact and only updates
                  // changed ones; the callback re-syncs scroll since the DOM
                  // mutates up to 100ms after the token that triggered it.
                  scheduleStreamingRender(text, seg.el, () => {
                    this.scrollUi(chatEl);
                  });
                } else {
                  // streamingRender disabled → 低频块级渲染（2026-11-16）：
                  // 闭合的块每 BLOCK_RENDER_THROTTLE_MS 合并渲染一次，未闭合
                  // 的尾段保持原文逐 token 增量追加；完成时的全量渲染兜底。
                  // 旧行为是每 token 全文 textContent（长消息 O(N²) 整条重排，
                  // 且全程一屏源码），已在 markdown.ts 的 scheduleBlockRender
                  // 里换成块级增量。
                  scheduleBlockRender(text, seg.el, () => {
                    this.scrollUi(chatEl);
                  });
                }
                // Text streaming is itself visible feedback — no gap card
                // needed while tokens are arriving. (Re-arming here caused the
                // card to keep popping during long image rendering: every
                // token cancelled + re-armed the debounce, and every pause
                // longer than the debounce re-opened it. The gap card is only
                // for the silence AFTER a tool result, armed in ToolResult.)
              }
            } else {
              // ── Tool call delta → append/update inline tool row ──
              // A tool call for an announced-but-blocked later plan is hard
              // evidence the model actually started it — let the projection
              // catch up instead of waiting forever for the missing
              // completion line (see planTrack.unblockDeferredOnWork).
              planTrack.unblockDeferredOnWork?.();
              // "name" 只会出现在 buffer 开头；不切片时，裸参数形态（write_file
              // 的 {"path":…,"content":…}）没有 name 键，这个正则每个 delta 都
              // 对累积到几百 KB 的 buffer 全量扫描到尾才宣告失败（2026-11-09
              // Windows 写大文件周期性卡顿判例）。
              const toolName = event.payload.toolCallName ||
                (event.payload.toolCallBuffer || '').slice(0, 256).match(/"name"\s*:\s*"([^"]+)"/)?.[1];
              const toolCallId = event.payload.toolCallId;
              // 委派卡不在流式阶段出（2026-11-20 用户判例：同一批三支并行委派，
              // 第一张卡随第一支的任务书流完就亮，另两张要等各自参数流到才亮，
              // 看起来像「过了一会又同时冒出两张」。工具调用的 JSON 本来就是
              // 按调用顺序串行流出的，先出卡只会把「派出」拆成三个时刻；
              // ToolStarted 是引擎按整批一起发的，委派卡统一在那里落地。
              if (toolName && !subagentNames.has(toolName)) {
                const now = Date.now();
                if (toolCallId) {
                  // Id-bearing chunk (`tool_call` / `done`): the call's FINAL
                  // args — parse once (fires once per call) and fill the full
                  // Input section. Also key the row by toolCallId so parallel
                  // same-name calls get distinct rows, migrating a name-staged
                  // streaming row if one exists.
                  const args = parseToolCallBuffer(event.payload.toolCallBuffer).args || {};
                  let entry = pendingRows.get(toolCallId);
                  if (!entry) {
                    // A repeated identical call collapses onto the completed
                    // card that already shows it. The engine's replay reuse
                    // only guarantees this for the strictly adjacent case; a
                    // steer-induced re-issue really re-executes and its live
                    // output lands on this same card (visible by design —
                    // see completedToolRowKeys).
                    const collapse = tryCollapseDuplicateRow(toolName, args);
                    const staged = pendingByName.get(toolName);
                    if (collapse && staged) {
                      // The duplicate streamed its own placeholder row —
                      // remove it and point at the completed original.
                      staged.row.el.remove();
                      pendingByName.delete(toolName);
                      entry = { ...collapse, toolCallId };
                      pendingRows.set(toolCallId, entry);
                    } else if (collapse) {
                      entry = { ...collapse, toolCallId };
                      pendingRows.set(toolCallId, entry);
                    } else if (staged) {
                      pendingByName.delete(toolName);
                      entry = { ...staged, toolCallId };
                      // 流式半截行按 name 暂存着（id 未知），id 到手；
                      // 工作台入口改由 rail 卡点击进入，此处不再挂 ↗ chip。
                      pendingRows.set(toolCallId, entry);
                    } else {
                      endThinking();
                      const row = appendToolRow(toolName, args, subagentNames.has(toolName) ? 'agent' : 'tool');
                      toolRowSinceSegment = true;
                      entry = { row, toolName, args, toolCallId };
                      pendingRows.set(toolCallId, entry);
                    }
                  }
                  entry.args = args;
                  updateToolRowArgs(entry.row, toolName, args);
                } else {
                  // Mid-stream argument delta: id unknown, stage by name. The
                  // final id-bearing chunk migrates this entry. Streaming a
                  // giant argument (write_file `content`, a whole HTML file)
                  // grows the buffer to tens of KB, so parsing it AND
                  // re-rendering the Input section on every token is O(n²) and
                  // freezes the UI. Throttle the parse to ~120ms and only
                  // refresh the compact one-line summary while streaming; the
                  // Input body is filled on row creation and the id chunk.
                  const key = toolName;
                  const buf = event.payload.toolCallBuffer;
                  // 巨型 buffer（write_file 的 content 流到后半段，几百 KB）时
                  // 120ms 一轮的「全量扫描+解码」会把主线程周期性占满——行头
                  // 字节数降为 ~1s 一跳，人眼阅读节奏不变（2026-11-09 Windows
                  // 写大文件周期性卡顿判例）。
                  const refreshMs = (buf ?? '').length > 65536 ? 1000 : TOOL_CALL_REFRESH_MS;
                  const lastRefresh = toolCallRefresh.get(key) ?? 0;
                  const due = now - lastRefresh >= refreshMs;
                  if (due) toolCallRefresh.set(key, now);
                  let args: Record<string, unknown> | undefined;
                  let displayArgs: Record<string, unknown> | undefined;
                  if (due) {
                    // 容错兜底（2026-10-20 长文档读写零反馈缺陷）：巨型 content
                    // 没写完时严格解析整段失败——而未闭合的 buffer（trim 后末
                    // 尾不是裸 }）连 parse 都不必试，直接走探针，省掉白付的全
                    // 量 JSON.parse；可能闭合时才先严格解析、空了再探针，与原
                    // 逐分支行为一致。
                    if ((buf ?? '').trim().endsWith('}')) {
                      args = parseToolCallBuffer(buf).args || {};
                      if (Object.keys(args).length === 0) displayArgs = extractPartialToolArgs(buf);
                    } else {
                      args = {};
                      displayArgs = extractPartialToolArgs(buf);
                    }
                  }
                  const existing = pendingByName.get(toolName);
                  if (!existing) {
                    // Repeated identical call mid-stream: stage VIRTUALLY on
                    // the completed card instead of appending a new row.
                    // Collapse 判定仍只用严格 args——容错 args 是半截数据，
                    // 不拿来跟已完成卡做精确匹配。
                    const collapse = args ? tryCollapseDuplicateRow(toolName, args) : null;
                    if (collapse) {
                      pendingByName.set(toolName, { ...collapse, toolName });
                    } else {
                      endThinking();
                      const rowArgs = displayArgs ?? args ?? {};
                      const row = appendToolRow(toolName, rowArgs, subagentNames.has(toolName) ? 'agent' : 'tool');
                      toolRowSinceSegment = true;
                      pendingByName.set(toolName, { row, toolName, args: rowArgs });
                    }
                  } else {
                    const shown = displayArgs ?? args;
                    if (shown) {
                      existing.args = shown;
                      updateToolRowArgs(existing.row, toolName, shown, false);
                    }
                  }
                }
              }
            }
            break;
          }

          case 'ToolStarted': {
            cancelPreflightCard();
            // 委派卡统一在这里落地（2026-11-20）：委派不走 TokenDelta 出卡，
            // 引擎对整批 tool_call 一次性发 ToolStarted，三支并行委派的卡因此
            // 同帧亮起来。合成回合（fold-in 补跑）完全跳过模型流式调用，本来
            // 就只能靠这条兜底。普通工具的行仍由流式的 id 分块先建，这里跳过。
            const callId = event.payload.toolCallId;
            const toolName = event.payload.toolName;
            if (!callId || !toolName || pendingRows.has(callId)) break;
            const args = parseToolCallBuffer(event.payload.toolCallArgs ?? '').args || {};
            const staged = pendingByName.get(toolName);
            if (staged) {
              // 极少见：流式半截行按名字暂存着还没等来 id 分块——迁移它，
              // 别让 ToolStarted 再开一行。
              pendingByName.delete(toolName);
              const migrated = { ...staged, toolCallId: callId, args };
              pendingRows.set(callId, migrated);
              updateToolRowArgs(migrated.row, toolName, args);
              break;
            }
            endThinking();
            const row = appendToolRow(toolName, args, subagentNames.has(toolName) ? 'agent' : 'tool');
            // ask_user 的卡片要插在本行前面（同一条工具记录），按 callId 找得到。
            row.el.dataset.callId = callId;
            toolRowSinceSegment = true;

            pendingRows.set(callId, { row, toolName, args, toolCallId: callId });
            this.scrollUi(chatEl);
            break;
          }

          case 'ReasoningDelta': {
            const content = event.payload.content;
            if (!content) break;
            markFirstToken();
            cancelPreflightCard();
            cancelToolGapCard();
            // Reasoning can resume after tool rows (each LLM iteration), so a
            // fresh card opens below whatever was appended since the last one —
            // EXCEPT when the SAME reasoning stream resumes right after answer
            // text finalized its card (interleaved thinking, or a sliver of
            // prose splitting one thought in half — 真机两形态判例). Reopen
            // that card IN PLACE: one continuous card, and the persisted phase
            // stays ONE segment (the push guard below sees a non-empty textEl).
            // 不搬到尾部(2026-11-15 用户真机判例「总是先显示结果,再显示思考」)：
            // appendChild 会把这颗卡挪到正文下面,读者先读到答案、再读到思考,
            // 而思考是答案的前提。原地续写 = 思考在上、正文在下,续写的正文继续
            // 长在同一个气泡里(ensureSegment 不因卡片让位而新开气泡)。
            // 正文后的静默可能已开出空 waiting 壳(「正在思考下一步…」)——壳
            // 没收到过内容就让位给续写卡,否则壳长出后半、与前卡构成两张。
            const waitingShell = !!thinkingCard
              && thinkingCard !== lastThinkingCard
              && thinkingCard.card.classList.contains('waiting')
              && !thinkingCard.textEl.textContent;
            const resumingSameStream = !!lastThinkingCard && (!thinkingCard || waitingShell);
            if (resumingSameStream) {
              // 判据已保证 lastThinkingCard 非空;别名让 TS 的 narrowing 通过
              // (赋值链里 thinkingCard 经历 null 中转,控制流推不出非空)。
              const resumed = lastThinkingCard as ThinkingCardHandle;
              lastThinkingCard = null;
              if (thinkingCard) thinkingCard.el.remove();
              thinkingCard = resumed;
              reopenThinkingCard(resumed);
              reviveThinkingTimer(resumed);
            } else if (!thinkingCard) {
              thinkingCard = openThinkingCard();
            }
            // First real reasoning after a silence-waiter or recovery label
            // resets the card back to its default thinking state.
            resetThinkingLabelForOutput(thinkingCard);
            // The slow-response hint describes a silent wait: now that
            // reasoning is visibly streaming it lingers 1s, then fades. Called
            // OUTSIDE the waiting-branch so a plain first-token wait (no
            // 'waiting' class) dismisses its hint too — previously that hint
            // hung around until the phase ended.
            dismissThinkingHint(thinkingCard, HINT_LINGER_MS);
            // Phase tracking runs per-delta (persistence); the DOM append is
            // throttled, so "card empty" must also consider the pending buffer
            // to avoid opening a duplicate phase while text is only buffered.
            // 展示关闭时 textEl/thinkingPending 恒空，第二支会恒真导致每个
            // delta push 一个新 phase——textEl 判据只在展示开启时成立。
            if (thinkingPhases.length === 0 || (showThinkingEnabled && thinkingCard.textEl.textContent === '' && !thinkingPending)) {
              thinkingPhases.push({ text: '', assistantIndex: thinkingAssistantOffset + Math.max(assistantIteration, 0) });
            }
            thinkingPhases[thinkingPhases.length - 1].text += content;
            // 展示关闭时 reasoning 不进 DOM 缓冲（textEl 恒空 → 结束时零内容
            // 撤卡），持久化已在上行完成。防一个连带 bug：textEl 空判据在此
            // 形态下恒真，不挡住的话每个 delta 都会 push 一个新 phase。
            if (showThinkingEnabled) {
              thinkingPending += content;
              if (thinkingFlushTimer === undefined) {
                thinkingFlushTimer = window.setTimeout(flushThinking, THINKING_FLUSH_MS);
              }
            }
            break;
          }

          case 'SubagentActivity': {
            // Interior progress of a running subagent, namespaced by the
            // delegation toolCallId: stream one human line into the matching
            // delegation card and accumulate the trace — finalize re-renders
            // it after the result wipe, and session replay restores it from
            // toolResults. A delegation card no longer sits silently spinning
            // while its sub-agent works.
            const activity = event.payload;
            // 第 2 期第四刀：分支级事件一等化——同一份事件同时又进轨道卡（经
            // updateAgentActivity 的 lifecycle/attempt/resumed）又落进本回合的
            // 分支账（turnTimings.branches），随 turn finally 一起入盘。
            if (activity.kind === 'branch_aborted' || activity.kind === 'branch_resumed' || activity.kind === 'branch_retrying') {
              turnTiming.branches ??= [];
              turnTiming.branches.push({
                at: Date.now(),
                callId: activity.callId,
                agentName: activity.agentName,
                kind: activity.kind,
                ...(activity.kind === 'branch_aborted' ? { outcome: activity.outcome ?? 'stopped' as const } : {}),
                ...(activity.kind === 'branch_retrying' ? { attempt: activity.attempt, cause: activity.cause } : {}),
              });
            }
            const trace = subagentTraceByCall.get(activity.callId) ?? [];
            subagentTraceByCall.set(activity.callId, trace);
            const line = formatSubagentTraceLine(activity);
            if (line === null) break;
            // 相邻同文去重（2026-11-06 插话死循环刀的展示层半边）：stall tick
            // 每 30s 发一条恒定 waiting 文案，卡限流几分钟就是同一行堆 N 条，
            // 读起来像工具在反复输出。连续同文折叠为一条（中间隔了别的行再
            // 出现不折叠——那是真实的新事件）；账与卡同源，回放一致。
            if (trace[trace.length - 1] === line) break;
            trace.push(line);
            if (trace.length > MAX_LIVE_STREAM_LINES) trace.splice(0, trace.length - MAX_LIVE_STREAM_LINES);
            const agentRow = pendingRows.get(activity.callId);
            if (agentRow) {
              // The run id deliberately does NOT decorate the transcript card —
              // the floating rail card carries the id chip (and error trace
              // lines quote it); the conversation keeps clean cards.
              agentRow.subagentTrace = trace;
              appendToolStreamLine(agentRow.row, activity.kind === 'error' ? 'stderr' : 'stdout', line);
              this.scrollUi(chatEl);
            }
            break;
          }

          case 'TurnCheckpoint': {
            // 回合中途落盘（2026-11-09 强杀丢会话判例）：引擎在工具结果配平
            // 进消息账后发检查点，这里节流落盘中间态。此前整回合产物只活在
            // 渲染进程内存、回合收尾才落盘，强杀=盘上只剩用户最初输入。fire-
            // and-forget 即可：saveSession 按会话串行链保证先到先写，回合收
            // 尾的终态写永远排在最后。checkpoint=true 跳过变体账同步——中间
            // 态内容不该作为「一个回复版本」入册（重新生成场景会推垃圾变体）。
            if (gen !== this.generation) break;
            const checkpointNow = Date.now();
            // 体量账：只估算最新一条消息（工具批场景一次配平会新增多条，取
            // 尾条是下界估计——低估最多停留在快档，不会错杀保护）。超阈切
            // 慢档（Windows 主线程洪水刀4：全量快照的 invoke 解析在主线程）。
            const cpArr = event.payload.messages;
            // [2026-11-13 崩轮判例] 契约收紧：undefined 会在 [length-1] 与
            // mergeTranscriptWithTurn(.length) 两处炸出 unhandledrejection。
            const cpLast = Array.isArray(cpArr) ? cpArr[cpArr.length - 1] : undefined;
            if (cpLast) checkpointEstBytes += JSON.stringify(cpLast).length;
            // 进度账每拍都更新（不随落盘节流跳过）：压缩后下一次落盘要靠它
            // 补齐被压缩窗口丢掉的回合内容。
            const cpMessages = Array.isArray(cpArr) ? cpArr : [];
            turnProgressMessages = mergeTurnProgress(turnProgressMessages, cpMessages, userText);
            // P0-2（2026-11-13 性能审计）：闸门度量对象换成「上一份已落盘
            // 快照的真实字节 ∨ 回合内增量」——旧口径只看增量，11MB 会话每回合
            // 新消息小，永远错走 3s 快档全量重写。无记录（新会话）时回退增量
            // 口径，小会话行为不变（仍 3s）。
            const checkpointGate = turnCheckpointGateMs(Math.max(checkpointEstBytes, lastPersistedSnapshotBytes(this.sessionId)));
            if (checkpointNow - lastCheckpointPersistAt < checkpointGate) break;
            lastCheckpointPersistAt = checkpointNow;
            checkpointEstBytes = 0;
            const mergedCheckpoint = mergeTranscriptWithTurn(this.messages, cpMessages, userText);
            const progressCheckpoint = turnProgressMessages.length > 0
              ? joinTranscriptWithTurn(this.messages, turnProgressMessages, undefined, cpMessages)
              : mergedCheckpoint;
            const checkpointMessages = progressCheckpoint.length >= mergedCheckpoint.length
              ? progressCheckpoint
              : mergedCheckpoint;
            // P1-b：检查点不再只靠全量快照。按游标切出本回合新增的消息，同一
            // ts 写 turn_messages（模型上下文）与 transcript_delta（转录草稿）；
            // 快照仍是 fold，但强杀时日志已能独立恢复到最后一次检查点。
            const checkpointDeltaStart = Math.min(turnLogCursor.count, checkpointMessages.length);
            const checkpointDelta = checkpointMessages.slice(checkpointDeltaStart);
            if (checkpointDelta.length > 0) {
              const deltaTs = checkpointNow;
              turnLogCursor.count = checkpointMessages.length;
              // 同一次 persist 的快照会带上这些消息与新的 foldedThrough，
              // 所以恢复侧按 ts ≤ 水位跳过它们，不会重复。
              this.logFoldedThrough = deltaTs;
              const checkpointSink = getSessionEventSink(sendSessionId);
              void checkpointSink.append({
                ts: deltaTs,
                kind: 'turn_messages',
                actor: 'gui',
                payload: { messages: checkpointDelta },
              });
              void checkpointSink.append({
                ts: deltaTs,
                kind: 'transcript_delta',
                actor: 'gui',
                payload: { drafts: buildTranscriptDelta(checkpointDelta, checkpointDeltaStart) },
              });
            }
            void this.persistSession(
              checkpointMessages,
              toolResults,
              thinkingPhases,
              sendSessionId,
              sendWorkspace,
              false,
              undefined,
              taskAnalysisText,
              [],
              [],
              displayUserText,
              userPathRepairs,
              false,
              true,
            );
            break;
          }
          case 'ModelNote': {
            // 回合级过程提示（写入成本 / 拆分建议）：不属于某张工具卡，单独一行。
            // audience='model' 的通知 describeModelNote 返回空串，界面保持安静。
            const noteKind = event.payload.note.tag;
            // audience='model' 连计数都不进：界面没收到这条人话，就不能说投递过。
            if (event.payload.note.audience !== 'model' && (noteKind === 'write' || noteKind === 'parallel')) {
              this.noteFollow().delivered(noteKind);
              this.persistStats();
            }
            const label = describeModelNote(event.payload.note);
            if (label) {
              const line = document.createElement('div');
              line.className = 'model-note-line';
              line.textContent = label;
              this.appendToTranscript(line);
              this.scrollUi(chatEl);
            }
            break;
          }
          case 'ToolResult': {
            if (event.payload.result.success) hasToolSuccess = true;
            // 代执行回合的兑现回写（2026-09-22 重设计）：foldin_* 调用成功
            // 结束 ⇒ 对应折入机器核验完成，settle 直接放行。
            if (event.payload.toolCallId.startsWith('foldin_')) {
              // 兑现回写记账在 FoldInLedger（按 syntheticCallId 找账）。
              if (event.payload.result.success) this.folds.markMechanicallyDone(event.payload.toolCallId);
            }
            const status = event.payload.result.success ? '✓' : '✗';
            const toolName = event.payload.toolName;
            const duration = event.payload.duration;
            const rawResult = event.payload.result.result;
            // B4 委派结账：子代理跑的是自己的引擎，它的 usage 不会搭父引擎那次
            // Completed 回来——只并父用量的话，会话总账对每一次扇出都少算一份，而
            // 「能并则并」恰恰要先算得清账才敢定并发上限。这里随工具结果落地即时并
            // 账并刷新面板（不必等回合收尾）；形状校验在 readDelegationUsage 里。
            if (subagentNames.has(toolName)) {
              const delegationUsage = readDelegationUsage(rawResult);
              if (delegationUsage) {
                this.sessionStats.usage = mergeTokenUsage(this.sessionStats.usage, delegationUsage);
                this.persistStats();
              }
            }
            // 分支中断结算（第 2 期）：暂停/停掉一支子 agent 是用户自己的
            // 决定，不是失败——委派卡走静音态（灰 + ⏸/⏹），计划卡读"已暂
            // 停"，不进任何红色通道。
            const branchOutcome = rawResult && typeof rawResult === 'object' && !Array.isArray(rawResult)
              ? ((rawResult as { outcome?: unknown }).outcome === 'paused' ? 'paused' as const
                : (rawResult as { outcome?: unknown }).outcome === 'stopped' ? 'stopped' as const
                : undefined)
              : undefined;
            // generate_image returns a structured summary (the LLM must never
            // see megabytes of base64): pull the human text out of the object.
            // Subagent tools (code_reviewer / bash_executor / …) return a
            // SubagentResult carrying the delegated output — String() of that
            // object is "[object Object]", so the real body text is extracted
            // here too, otherwise the bash_executor console panel renders
            // garbage instead of the command's conclusion.
            const resultTextRaw = rawResult && typeof rawResult === 'object'
              ? 'summary' in rawResult
                ? String((rawResult as { summary?: unknown }).summary ?? '')
                // SubagentResult always carries the `output` key; a missing
                // value must become "" (the empty-result note), never
                // "[object Object]" from the object-stringify fallback.
                : 'output' in rawResult
                  ? String((rawResult as { output?: unknown }).output ?? '')
                  // MCP 的 tools/call 结果是 { content: [{type:'text', text}] }，
                  // 既没有 summary 也没有 output；落到 String(object) 就只剩
                  // "[object Object]"，桌面类工具的证据（快照、版本、错误说明）
                  // 在工具行里全丢。这里按 content 取正文，取不到再序列化。
                  : 'content' in rawResult
                    ? mcpContentText(rawResult)
                    : String(rawResult ?? '')
              : String(rawResult ?? '');
            // 模型侧通知是给模型的方言（[reuse] executed=false · …）：卡片上换成一句
            // 人话，不把键值串漏给读者。P2 起通知以结构随事件到达，正文零扫描——
            // 真实工具输出里恰好长得像通知的行不再被误吞。
            //
            // 译文进摘要行（.tool-row-note）而不是拼在 Output 前面：写入卡的
            // INPUT 动辄几千字符，把提醒顶到视口外等于没写（2026-12-09 真机）。
            const modelNoteLabels = (event.payload.notes ?? [])
              .map((note) => describeModelNote(note))
              .filter(Boolean);
            const noteLabel = modelNoteLabels.join(' · ');
            const resultText = resultTextRaw;
            // 消化笔记登记（2026-10-15）：大结果记 tool+体量，供工具间隔卡与
            // 首字卡点名「正在消化 read_file 的结果」；小结果不值得点名，
            // 不覆盖旧笔记（旧笔记比空笔记信息多）。
            if (resultText.length >= THINK_DIGEST_CHARS) {
              digestNote = { tool: toolDisplayName(toolName), chars: resultText.length };
            } else {
              // 大写入归因补全（2026-10-20）：write/edit 的“结果”只是一句
              // Wrote N bytes，永远够不到上面的闸——但写进正文的体量落在了
              // 本轮历史里，紧跟着的等待一样长、一样无因。按这次调用的 args
              // 内容体量补登记，间隔卡同样点名工具与体量，不让长写入后的
              // 静默退回泛化的「正在思考下一步…」。
              const callArgs = (pendingRows.get(event.payload.toolCallId) ?? pendingByName.get(toolName))?.args;
              const writtenChars = toolName === 'write_file'
                ? (typeof callArgs?.content === 'string' ? callArgs.content.length : 0)
                : toolName === 'edit_file'
                  ? (typeof callArgs?.oldString === 'string' ? callArgs.oldString.length : 0)
                    + (typeof callArgs?.newString === 'string' ? callArgs.newString.length : 0)
                  : 0;
              if (writtenChars >= THINK_DIGEST_CHARS) {
                writeNote = { tool: toolDisplayName(toolName), chars: writtenChars };
              }
            }
            // 附加：最小化工具结果摘要（不改现有 UI 文案）
            try { void summarizeToolResult(toolName, resultText); } catch {}
            // Special-parse web_search / web_fetch results for rich body
            // rendering; generated images render as <img> cards. Other tools
            // fall back to a raw preview in <pre>.
            let resultKind: 'search' | 'fetch' | 'image' | 'diff' | undefined;
            let resultItems: Array<{ title: string; snippet: string; url: string }> | undefined;
            let resultImages: GeneratedImage[] | undefined;
            let resultDiff: ToolDiffData | undefined;
            let resultPreview = '';
            let downloadMeta: { path: string; size: number; via?: string } | null = null;
            if (event.payload.result.success) {
              if (toolName === 'generate_image') {
                // The full base64 payloads never ride in ToolResult.result
                // (they would be JSON-serialized back into the LLM context);
                // they are claimed from the adapter's side channel here.
                resultImages = takeGeneratedImages(event.payload.toolCallId);
                if (resultImages?.length) {
                  resultKind = 'image';
                  resultPreview = resultText;
                } else {
                  resultPreview = resultText || '图片已生成（数据未送达界面）。';
                }
              } else if (toolName === 'edit_file' || toolName === 'write_file') {
                // diff 变更卡:old/new 走 adapter 旁路拿(见 tool-diff side
                // channel),这里压成紧凑行随 ToolExecMeta 持久化——会话重放
                // 免费继承同一张卡。压不动(超行数闸/无缓存)就落回普通文案。
                const payload = takeToolDiff(event.payload.toolCallId);
                if (payload) {
                  const built = buildDiffRows(payload.old, payload.new);
                  if (built) {
                    resultKind = 'diff';
                    resultDiff = { ...built, overwrite: payload.overwrite };
                  }
                }
                resultPreview = resultText;
              } else if (toolName === 'web_search' || toolName === 'researcher_web' || toolName === 'researcher_docs') {
                resultKind = 'search';
                resultItems = parseResearchResult(resultText);
                resultPreview = resultText.slice(0, 800);
              } else if (toolName === 'web_fetch') {
                resultKind = 'fetch';
                resultPreview = resultText.slice(0, 800);
              } else if (toolName === 'download_file') {
                try {
                  const parsed = JSON.parse(resultText) as { kind?: string; path?: string; size?: number; via?: string };
                  if (parsed && parsed.path) {
                    downloadMeta = { path: parsed.path, size: Number(parsed.size ?? 0), via: parsed.via };
                    resultPreview = `已下载到 ${parsed.path}（${formatBytes(Number(parsed.size ?? 0))}）`;
                  } else {
                    resultPreview = resultText.slice(0, 800);
                  }
                } catch {
                  resultPreview = resultText.slice(0, 800);
                }
              } else if (toolName === 'execute_command') {
                // Bash output was already streamed into the row live; keep the
                // trace on finalize (streaming was about progress, not
                // truncation) so the panel never visibly shrinks — but cap it
                // at MAX_LIVE_STREAM_LINES: a 5000-line build log must not
                // balloon the DOM (nor the persisted session preview). The
                // LLM still received the FULL output in the tool result.
                resultPreview = truncateResultLines(resultText);
              } else if (subagentNames.has(toolName)) {
                // Subagent bodies show the delegated output (bash conclusion,
                // review verdict, file list). Cap by line count like live
                // execute_command output — a fixed 800-char slice would cut a
                // build/conclusion summary off mid-sentence.
                resultPreview = truncateResultLines(resultText);
              } else {
                resultPreview = resultText.slice(0, 800);
              }
            } else {
              // 部分产出抢救（四问题①）：失败出口带回的 finalOutput 不被
              // error 文本吞掉——错因在前，中断前已生成的部分随卡呈现。
              resultPreview = failureResultPreview(event.payload.result.error, rawResult);
            }
            // Record the outcome so a session reload (main.ts flushToolExecs)
            // can replay the same tool row with full args + result preview.
            toolResults.set(event.payload.toolCallId, {
              toolName,
              success: event.payload.result.success,
              outcome: branchOutcome,
              duration,
              args: (pendingRows.get(event.payload.toolCallId) ?? pendingByName.get(toolName))?.args,
              resultKind,
              resultItems,
              resultImages,
              resultDiff,
              resultText: resultPreview,
              noteLabel: noteLabel || undefined,
              subagentTrace: subagentTraceByCall.get(event.payload.toolCallId),
              // 工作台跨链：恢复重放据此重建「工作台 ↗」入口（仅委派工具；
              // 旧快照无此字段=无入口，优雅降级）。
              ...(subagentNames.has(toolName) ? { callId: event.payload.toolCallId } : {}),
            });
            // Feed the session's activity history (search / file / command records).
            const resultArgs = (pendingRows.get(event.payload.toolCallId) ?? pendingByName.get(toolName))?.args;
            // 通知跟做率（审计 §8.5）：先看这次调用，再记本条结果带来的提醒——
            // 触发提醒的那次写入不算进窗口，窗口只覆盖模型之后的做法。
            const follow = this.noteFollow();
            let followChanged = !event.payload.backgroundSettle
              && follow.observe(toolName, resultArgs, subagentNames.has(toolName));
            for (const note of event.payload.notes ?? []) {
              if (note.audience === 'model') continue;
              if (note.tag === 'write' || note.tag === 'parallel') {
                follow.delivered(note.tag);
                followChanged = true;
              }
            }
            if (followChanged) this.persistStats();
            // Keep the plan card informative even when the model omits its
            // phase heading: tool results provide a local progress signal and
            // successful verification commands advance the visible checklist.
            if (planCard) {
                const cmd = String(resultArgs?.command ?? '');
              if (branchOutcome) {
                planCard.setActivity(branchOutcome === 'paused'
                  ? `${toolName} 已暂停，进度已存档`
                  // 出生即拦（起飞闸）：没有进度可言，别说"已存档"。
                  : duration === 0
                    ? `${toolName} 未派出——你提前收掉了它，不进汇总`
                    : `${toolName} 已按你的要求停止，进度已存档`);
              } else if (event.payload.result.success && event.payload.toolName === 'execute_command' && isVerificationCommand(cmd)) {
                planCard.setActivity(`验证命令已通过：${cmd}，正在继续交付验证管线…`);
              } else if (event.payload.result.success) {
                planCard.setActivity(`已完成 ${event.payload.toolName}，正在继续处理当前计划…`);
              } else {
                planCard.setActivity(`${event.payload.toolName} 未完成：${event.payload.result.error ?? '请查看工具输出'}`);
              }

              }
            // 期 2·结构账：工具结果进剧本（只记账，不说话）。写盘路径记为产出，
            // execute_command 的命令行记为验证证据（是否验证由下游消费方判定）。
            this.recordTaskScript({
              kind: 'tool',
              toolName,
              ok: event.payload.result.success,
              command: String(resultArgs?.command ?? '') || undefined,
              artifact: writtenArtifactPath(toolName, resultArgs),
            });
            if (branchOutcome) this.recordTaskScript({ kind: 'branch', outcome: branchOutcome, toolName });
            // 委派也算这一步的真实活动：把支交回的结论回灌到父步骤的账上，
            // 「这一步把活派给了谁、回来什么」才查得到。摘要用现成的行数截断
            // 口径（与工具卡一致），账本侧再按字符硬上限压一次。
            if (subagentNames.has(toolName)) {
              this.recordTaskScript({
                kind: 'delegation',
                toolName,
                ok: event.payload.result.success,
                ...(branchOutcome ? { outcome: branchOutcome } : {}),
                summary: truncateResultLines(resultText),
                // 缺口②机械排除：记 callId——被点名取消时按它撤掉这条委派摘要。
                callId: event.payload.toolCallId,
              });
            }
            // 账本复用的结果不是一次执行（2026-12-06 第 4 步）：不进 commands
            // 历史，单独计数——stats 里「跑了几条命令」必须仍是真实执行的条数。
            if (event.payload.result.reusedFrom === 'session') {
              this.sessionStats.commandReuseHits = (this.sessionStats.commandReuseHits ?? 0) + 1;
              this.persistStats();
            } else {
              this.recordToolActivity(
                toolName,
                resultArgs,
                event.payload.result.success,
              );
            }
            // Collect written artifacts for the end-of-turn file cards: only
            // successful writes count (a failed write_file created nothing).
            if (event.payload.result.success && resultArgs) {
              if (toolName === 'write_file' || toolName === 'edit_file' || toolName === 'create_document') {
                if (typeof resultArgs.path === 'string' && resultArgs.path.trim()) {
                  // edit_file modifies the user's existing file in place — the
                  // card must surface it even when the extension reads like
                  // source code. write_file / create_document are new files.
                  addArtifact(resultArgs.path, toolName === 'edit_file' ? 'edit' : 'create');
                }
              } else if (toolName === 'replace_files' && Array.isArray(resultArgs.files)) {
                for (const f of resultArgs.files) {
                  if (typeof f === 'string' && f.trim()) {
                    addArtifact(f, 'edit');
                  }
                }
              }
            }
            // Finalize the matching pending row — keyed by toolCallId (the
            // engine's id-bearing TokenDelta ensures one row per call).
            // 后台委派两态（2026-11-18 档二）：受理收执 → 挂起态并留卡；真实
            // 结算到达（backgroundSettle）→ 找回同一张卡换成真结果。
            liveToolOutputQueue.delete(event.payload.toolCallId);
            const detachedReceipt = event.payload.result.deferred === true;
            const backgroundSettle = event.payload.backgroundSettle === true;
            const pending = backgroundSettle
              ? detachedRows.get(event.payload.toolCallId)
                ?? pendingRows.get(event.payload.toolCallId)
                ?? pendingByName.get(toolName)
              : pendingRows.get(event.payload.toolCallId) ?? pendingByName.get(toolName);
            if (pending) {
              // Remember the completed card so a repeated identical call
              // collapses onto it instead of rendering twice. 受理收执不能进
              // 这张表：它不是产出，同参重派必须真派（真派回了收执也不能
              // 把新卡折进旧的挂起卡上）。
              if (pending.args && !detachedReceipt) {
                completedToolRowKeys.set(`${toolName}::${stableArgsStringify(pending.args)}`, pending);
              }

              finalizeToolRow(pending.row, {
                success: event.payload.result.success,
                outcome: branchOutcome,
                deferred: detachedReceipt && !backgroundSettle,
                duration,
                resultKind,
                resultItems,
                resultImages,
                resultText: resultPreview,
                noteLabel: noteLabel || undefined,
                // A deduped repeat has no trace of its own — fall back to the
                // lines this collapsed card already streamed, so the synthetic
                // finalize doesn't wipe them.
                subagentTrace: subagentTraceByCall.get(event.payload.toolCallId) ?? pending.subagentTrace,
              });
              if (downloadMeta && event.payload.result.success) {
                // Reuse the live card when the progress channel already built
                // one, so completion never appends a second file card below it.
                const liveCard = downloadCards.get(event.payload.toolCallId);
                if (liveCard) {
                  completeDownloadCard(liveCard, downloadMeta.path, downloadMeta.size, downloadMeta.via);
                  downloadCards.delete(event.payload.toolCallId);
                } else {
                  pending.row.el.appendChild(createDownloadCard(downloadMeta.path, downloadMeta.size, downloadMeta.via));
                }
              }
              if (detachedReceipt) detachedRows.set(event.payload.toolCallId, pending);
              else if (backgroundSettle) detachedRows.delete(event.payload.toolCallId);
              pendingRows.delete(event.payload.toolCallId);
              pendingByName.delete(toolName);
              if (thinkingCard) setThinkingBackgroundPending(thinkingCard, detachedRows.size);
              // 同参重派的收执卡：产出归在原支名下，但那张卡也必须跟着结算，
              // 否则它会永久挂在「⏳ 后台运行中」（重启还会被报成丢了的那批）。
              if (backgroundSettle) {
                for (const aliasId of event.payload.aliasToolCallIds ?? []) {
                  const aliasRow = detachedRows.get(aliasId);
                  if (!aliasRow) continue;
                  finalizeToolRow(aliasRow.row, {
                    success: event.payload.result.success,
                    duration,
                    resultKind,
                    resultItems,
                    resultImages,
                    resultText: resultPreview,
                    noteLabel: noteLabel || undefined,
                    subagentTrace: subagentTraceByCall.get(aliasId) ?? aliasRow.subagentTrace,
                  });
                  detachedRows.delete(aliasId);
                }
              }
            } else {
              // 没有对应工具行（极少见）时也要诚实：受理收执不是完成。
              this.addToolStatusBubble(toolName, detachedReceipt ? '⏳' : branchOutcome ? (branchOutcome === 'paused' ? '⏸' : '⏹') : status, duration);
            }
            this.scrollUi(chatEl);
            // The model now re-reads the tool result and plans the next step —
            // on slow models this gap is silent. Open a waiting card (debounced)
            // so the session never looks frozen between tool calls.
            scheduleToolGapCard();
            break;
          }

          case 'Error':
            this.settleInterjectEchoPending(); // U3：错误终态兜底摘点
            if (event.payload.recoverable) {
              assessmentFlow?.setPhase('verify', '正在调整输出…');
            } else {
              assessmentFlow?.fail(`流程未完成：${event.payload.message}`);
            }
            // Recoverable verifier failures are internal retries. Keep one
            // continuous thinking card alive while the engine changes its
            // approach; exposing the policy code as a transcript card makes a
            // normal recovery look like a user-facing failure.
            const recoverable = event.payload.recoverable === true;
            if (recoverable) {
              if (thinkingCard) setThinkingLabel(thinkingCard, '正在调整输出…');
              break;
            }
            endThinking();
            this.addStatusBubble(`${event.payload.code}: ${event.payload.message}`, false, true);
            this.scrollUi(chatEl);
            break;

          case 'Completed': {
            // P1-4：chat 档的升级标记无论经流式 TokenDelta 还是只从终态
            // finalOutput/messages 到达，都在这里拦下；本轮标记回复不显示、
            // 不并入转录，收尾后用任务档重跑同一句请求。
            const messagesList = Array.isArray(event.payload.messages) ? event.payload.messages : [];
            const lastAssistantContent = [...messagesList].reverse()
              .find((m) => m.role === 'assistant')?.content ?? '';
            const completedEscalation = !!chatEscalationFilter && (
              chatEscalationFilter.isEscalated()
              || detectChatTaskEscalation(event.payload.finalOutput ?? '')
              || detectChatTaskEscalation(typeof lastAssistantContent === 'string' ? lastAssistantContent : '')
              || assistantSegments.some((seg) => detectChatTaskEscalation(seg.text))
            );
            if (completedEscalation) {
              endThinking('answer');
              this.settleInterjectEchoPending();
              chatEscalationRequest = {
                userText,
                userImages,
                displayUserText,
                isAuto,
                userAttachments,
                attachmentViewer,
                userPathRepairs,
              };
              for (const seg of assistantSegments) seg.el.remove();
              assistantSegments.length = 0;
              currentSegment = null;
              break;
            }
            if (chatEscalationFilter) {
              const tail = chatEscalationFilter.flush();
              if (tail) {
                const seg = ensureSegment();
                seg.text += tail;
              }
            }
            // 每次 run 收口把它的内部轮数并进跨会话累计；峰值口径留给 turns。
            this.recordEngineRun(event.payload.turnCount);
            this.settleInterjectEchoPending(); // U3：回合终态兜底摘点
            // 本轮是否真的执行过工具（写文件/跑命令）：模型提问/确认轮没有 tool 消息，
            // 那不是交付完成而是“等待用户回答”——不触发交付验证卡，评估卡保持执行等待。
            // [2026-11-13 崩轮判例] 非 null 非数组（undefined/对象）会在这里
            // 先炸 .some——收紧先于一切消费。
            const hasToolWork = (Array.isArray(event.payload.messages) ? event.payload.messages : []).some((m) => m.role === 'tool');
            if (hasToolWork) {
              assessmentFlow?.setPhase('verify', event.payload.interrupted ? '运行被中断，正在整理已完成部分…' : '执行阶段完成，正在验证最终结果…');
            } else {
              assessmentFlow?.setPhase('execute', event.payload.interrupted
                ? '运行被中断，正在整理已完成部分…'
                : '本轮没有产生文件改动（如需确认细节，模型会直接提问），等待你的回复后继续…');
            }
            endThinking();
            let completionMessages = event.payload.messages ?? this.messages;
            // [2026-11-13 崩轮判例] fix 轮把这份 messages 直接递进
            // continueTurn（崩栈七参调用点）。引擎 payload 侧静态穷尽均为数组，
            // 崩现场却是非数组对象——消费点契约收紧：坏形态一律回退当前转录，
            // 现场由下方 [ctx-shape] 门禁打点留证。
            if (!Array.isArray(completionMessages)) {
              completionMessages = this.messages;
            }
            // Deterministic delivery backstop (end of turn): re-run the
            // workspace's mechanical verification specs for real — no model
            // claims involved. On failure, bounded agent-driven fix rounds get
            // the REAL failing output, and every round closes with a fresh
            // re-check. The model was already told (formatDeliveryPipeline) to
            // verify as the final plan stage; this is the stop-gate behind it.
            let qualityRepairRan = false;
            let qualityRepairRounds = 0;
            const qualityRepairIssues: string[] = [];
            const MAX_QUALITY_REPAIR_ROUNDS = 3;
            // 刀 1.2（2026-10-10）修复账：上轮已真通过、复查不再重跑的前缀，
            // 跨修复轮累加（steps 与 profile.verification 全局下标对齐）。
            // 作废读数在进闸时取定：此后任何插话挂号都会推高纪元。
            let verifiedPrefix: DeliveryStepResult[] = [];
            const interjectEpochAtGate = this.interjectEpoch;
            // 交付验证步骤气泡先收集到离屏容器，回合末再整体前置到“完成
            // 总结”之前（而非追加到末尾），避免“先声称完成、后验证”的顺序。
            const deliveryHolder = document.createElement('div');
            const addDeliveryBubble = (text: string, pending = false, isError = false): HTMLElement => {
              const bubble = document.createElement('div');
              bubble.className = 'bubble status';
              if (pending) bubble.classList.add('pending');
              if (isError) bubble.classList.add('error');
              bubble.textContent = text;
              linkifyPaths(bubble);
              const wrapper = document.createElement('div');
              wrapper.className = `bubble-row status${pending ? ' pending' : ''}${isError ? ' error' : ''}`;
              wrapper.appendChild(bubble);
              deliveryHolder.appendChild(wrapper);
              return bubble;
            };
            let deliveryResult: DeliveryVerificationResult | null = null;
            // 刀 1.1（2026-10-10）验证清单：收尾闸跑谁的清单由 resolveGateSpecs
            // 裁决（纯函数，delivery.test 锁语义）——计划声明且逐条过了宿主
            // 白名单才采用，否则回退工作区全量 profile。证据充足性（跑哪些、
            // 为什么够）由模型在计划阶段判断（刀 5 的分寸），证据真实性仍全在
            // 宿主：清单只是参数，每条命令、每个退出码都在这里机械发生。
            const gateSpecs = resolveGateSpecs(gatePlanVerification, workspaceProfile);
            if (needsDeliveryGate && hasToolWork && !event.payload.interrupted && gen === this.generation) {
              // [ctx-shape 诊断] 门禁进入现场（2026-11-13 崩轮取证：崩栈指向
              // fix 轮链路，但 fresh 会话 hasToolWork=false 与之矛盾——落一条
              // 进门现场，谁真谁假一次说清）。进门是设计内路径：落 info 台账
              // （Windows 判例 2026-11-14：它曾以 kind:"error" + stack 灌进
              // gui_errors.log，每次有交付门禁的回合都来一条）。非数组守卫
              // （下方 runDeliveryFixRound / send 两处）才是真异常，保持 error。
              try {
                recordGuiDiagnostic(`[ctx-shape] 交付门禁进入: needsDeliveryGate=${needsDeliveryGate} hasToolWork=${hasToolWork} interrupted=${event.payload.interrupted} payloadMessages=${Object.prototype.toString.call(event.payload.messages)} len=${Array.isArray(event.payload.messages) ? event.payload.messages.length : '?'}`);
              } catch { /* 台账不可用不追击 */ }
              addDeliveryBubble(gateSpecs.source === 'plan'
                ? `🧪 交付验证：按计划声明的清单机械重跑（${gateSpecs.specs.map((s) => s.command).join('、')}）…`
                : '🧪 交付验证：正在重跑机械检查（typecheck / 测试 / 构建）…', true);
              this.scrollUi(chatEl);
              // Surface each mechanical check as it finishes so the user can see
              // the verification actually running (instead of a static bubble
              // that appears to do nothing before "passed").
              const onDeliveryStep = (step: DeliveryStepResult): void => {
                if (gen !== this.generation) return;
                // 交付门禁的机械验证是真证据，进剧本账（skipped 不是一次真跑过）。
                if (step.status !== 'skipped') {
                  this.recordTaskScript({ kind: 'verification', command: step.command, ok: step.status === 'passed' });
                }
                // 2026-12-06 用户定案：项目做完后不再显示「交付验证 · 项目构建
                //（cargo build）· 45.6s」这类带耗时的逐条机械检查行——成功步骤
                // 不留标签墙，通不通过由收尾陈述表达。失败必须可见：修复轮要
                // 照着真实失败输出改，这里留一条不带耗时的行。
                if (step.status !== 'failed') return;
                this.addStatusBubble(`❌ 交付验证未通过 · ${step.label}（${step.command}）`, false, true);
                this.scrollUi(chatEl);
              };
              deliveryResult = await runDeliveryVerification(codingAgent.toolRegistry, gateSpecs.specs, turnSignal, onDeliveryStep);
              while (
                !deliveryResult.passed &&
                !turnSignal.aborted &&
                gen === this.generation &&
                qualityRepairRounds < MAX_QUALITY_REPAIR_ROUNDS
              ) {
                qualityRepairRounds++;
                const round = qualityRepairRounds;
                const issueSummary = deliveryVerificationSummary(deliveryResult);
                qualityRepairIssues.push(`第 ${round} 轮发现：${issueSummary}`);
                const fix = await runDeliveryFixRound(completionMessages, deliveryResult);
                qualityRepairRan = qualityRepairRan || fix.completed;
                completionMessages = fix.messages;
                if (gen !== this.generation || this.abortController?.signal.aborted) return;
                if (!fix.completed) {
                  qualityRepairIssues.push(`第 ${round} 轮修复未完成：修复 agent 未返回可继续验证的完成结果。`);
                  this.addStatusBubble(`第 ${round} 轮修复没有完成，仍先重新验证当前工作区；未达到三轮前不会让人工介入。`, true, true);
                  // 修复没完成 = 工作区状态不明，修复账不可信，回全量。
                  verifiedPrefix = [];
                  // Every round closes with a real re-check, never the previous
                  // round's evidence.
                  deliveryResult = await runDeliveryVerification(codingAgent.toolRegistry, gateSpecs.specs, turnSignal, onDeliveryStep);
                } else {
                  // 刀 1.2（2026-10-10）：复查从失败步起重跑其后全部——与
                  // formatDeliveryFixPrompt 对模型的承诺同一语义，省掉每轮
                  // 从头的全量重跑（A 类病灶「反复全量测」的主成本）。作废
                  // 条件（顺序铁律）：插话纪元变了 = 修复期间有插话进来，
                  // 之前的通过证据不再免检、回全量。每轮收尾都是真跑，
                  // 从不吃上一轮的证据。裁决在 planVerificationResume
                  // （宿主无关，delivery.test 锁语义），这里只执行。
                  const interjectUnchanged = this.interjectEpoch === interjectEpochAtGate;
                  const resume = planVerificationResume(deliveryResult, interjectUnchanged);
                  verifiedPrefix = resume.verifiedPrefix;
                  const resumedFrom = deliveryResult.steps[resume.fromIndex]?.label;
                  this.addStatusBubble(!interjectUnchanged
                    ? `第 ${round} 轮修复完成；期间有插话进来，之前的通过证据不再免检，回全量重跑…`
                    : resume.fromIndex > 0
                      ? `第 ${round} 轮修复完成：${verifiedPrefix.map((s) => s.label).join('、')} 上轮已通过，从「${resumedFrom}」起重跑其后全部…`
                      : `第 ${round} 轮修复完成，重新执行全部交付验证…`, true, false, 'info');
                  const fresh = await runDeliveryVerification(codingAgent.toolRegistry, gateSpecs.specs, turnSignal, onDeliveryStep, resume.fromIndex);
                  // 拼接全局视图：前缀是持账的免检证据，后缀是本轮真跑的。
                  deliveryResult = { passed: fresh.passed, steps: [...verifiedPrefix, ...fresh.steps] };
                }
              }
              if (gen !== this.generation || this.abortController?.signal.aborted) return;
              if (!deliveryResult.passed && qualityRepairRounds >= MAX_QUALITY_REPAIR_ROUNDS) {
                qualityRepairIssues.push(`第 ${MAX_QUALITY_REPAIR_ROUNDS} 轮后仍未通过：${deliveryVerificationSummary(deliveryResult)}`);
              }
              // 裁决呈现交还模型：收尾轮说不说、说什么，就是用户看到的全部。
              let closingDone = false;
              if (deliveryResult && completionMessages && gen === this.generation && !event.payload.interrupted) {
                const closing = await runDeliveryClosingRound(completionMessages, deliveryResult, qualityRepairIssues, needsDeliveryGate);
                if (gen !== this.generation || this.abortController?.signal.aborted) return;
                if (closing.completed) {
                  closingDone = true;
                  completionMessages = closing.messages;
                }
                this.scrollUi(chatEl);
              }
              // 收尾轮没跑成（中断/出错/换代）：机制事实至少要活在下一轮
              // 上下文里——回退注入（常规路径已退役，此为兜底）。
              if (deliveryResult && completionMessages && gen === this.generation && !closingDone) {
                const evidence = deliveryResult.steps.length > 0
                  ? deliveryResult.steps.map((s) => `$ ${s.command}\n${s.status === 'passed' ? '通过' : s.status === 'skipped' ? '跳过' : '失败'}${s.exitCode !== undefined ? `（exit ${s.exitCode}）` : ''}\n${s.output || '(无输出)'}`).join('\n\n')
                  : '本工作区没有标准机械验证入口（静态页面或空工作区），按通过处理。';
                completionMessages = [...completionMessages, { role: 'assistant', content: `交付验证结果（回合末机械检查重跑）：\n${evidence}` }];
              }
            }
            const qualityPassed = !needsDeliveryGate || (deliveryResult?.passed === true && gen === this.generation);
            // 交付验证结果是会话级证据：记下“本会话真实通过过一次机械验证”，供后续
            // 纯总结轮（无工具调用、不重跑验证）收尾时使用。
            if (needsDeliveryGate && !event.payload.interrupted && gen === this.generation && deliveryResult?.passed === true) {
              this.deliveryGatePassed = true;
            }
            // 计划完成的收尾不能只依赖模型的 `## 计划 n 已完成` 标记：模型漏发时
            // 卡片会永远停在第一步。只要回合正常结束、本轮真实执行过工具（与上方
            // hasToolWork 同一约定：提问/确认轮没有 tool 消息）、末句不是提问、且
            // 没有显式暂停，就按完成收尾——标记仍负责执行中的逐步推进。
            // 交付门禁的结果不参与收尾判定：步骤确实执行完了，计划卡就该推进到
            // 完成态（否则门禁一旦未通过，卡片会永远停在最后一步，和对话窗口内
            // 已经完成的步骤不一致）；门禁是否通过单独用气泡展示。
            const finalAnswer = String(event.payload.finalOutput ?? '').trim();
            const turnAsksForInput = finalAnswer.length > 0 && /[?？]\s*$/.test(finalAnswer);
            turnAskedForInput = turnAsksForInput;
            const planFinished = planCard && hasToolSuccess && !event.payload.interrupted
              && !turnAsksForInput && gen === this.generation && !this.pausePlanCard;
            const completionSnapshot = planProgress?.getSnapshot();
            // 期 2·结构账：回合收尾是真发生的边界，剧本据此做隐式收束兜底
            //（模型漏发 `## 计划 n 已完成` 时仍能按真实活动量记账）。
            // 被中断 / 会话已换代时不算“回合正常收尾”——那不是干完了。
            if (planCard && gen === this.generation && !event.payload.interrupted && !turnAsksForInput && !this.pausePlanCard) {
              this.recordTaskScript({ kind: 'turnEnd' });
            }
            // True when the turn-end finalize actually dispatched 'completed'
            // (needed by the auto-continue terminal gate below).
            let planMarkedCompleted = false;
            // A missing stage marker may only finish the CURRENT stage. The old
            // fallback treated every tool-bearing turn as the whole-plan
            // completion, which cleared activeComplexPlan after version 1/4.
            const legacyPlanFinished = planCard && !planTrack.protocolStarted
              && completionSnapshot !== undefined
              && completionSnapshot.currentPlan >= completionSnapshot.plan.steps.length;
            const protocolPlanFinished = planCard && completionSnapshot && planTrack.phaseCompleted.has(completionSnapshot.plan.steps.length);
            // Last-resort finalize under the strict stage protocol: the model
            // announced (and did real tool work for) the last plan but never
            // emitted its `## 计划 n 已完成` line. Real completed work must not
            // leave the chat card stuck on the last step.
            const toolFinishedLastPlan = planCard && completionSnapshot
              && planTrack.protocolStarted && planTrack.phaseStarted.has(completionSnapshot.plan.steps.length)
              && completionSnapshot.currentPlan === completionSnapshot.plan.steps.length && hasToolSuccess;
            // A final turn often contains NO tool calls at all (pure summary
            // after the last plan's work, or a plain user ack after the model
            // asked a closing question). If the card already reached the last
            // plan, that work finished in an earlier turn — only the finalize
            // step remained. Without this the chat card would stay at N-1/N
            // forever whenever the last turn ran no tools; this is the stale
            // progress state this path used to show.
            const turnText = finalAnswer || assistantSegments.map((segment) => segment.text).join('').trim();
            const planSummarized = planCard && !hasToolWork && !event.payload.interrupted
              && !turnAsksForInput && gen === this.generation && !this.pausePlanCard
              && completionSnapshot !== undefined
              && completionSnapshot.currentPlan === completionSnapshot.plan.steps.length && turnText.length > 0;
            const planCompletionCandidate = (planFinished || planSummarized) && planCard;
            // 交付门禁证据完成的兜底（修复游标卡在中段的场景）：构建计划的交付
            // 验证通过（真实 typecheck / 测试 / 构建全绿）即视为整个项目已交付，
            // 即使标记扫描的游标还停在列表中间——模型做文档类项目时后期常以自然
            // 语言叙述、漏发 `## 计划 n` 起始标记（或步骤 Todo 未逐项播报被
            // canCompleteCurrentTodos 卡住），项目完成后播报仍停在「第 N 步」。
            // 守卫：本轮已播报下一计划（游标正要由标记机制推进）时不抢跑。
            const deliveryCompletedPlan = planCard
              && needsDeliveryGate && qualityPassed === true
              && !event.payload.interrupted && gen === this.generation
              && !turnAsksForInput && !this.pausePlanCard
              && hasToolSuccess
              && completionSnapshot !== undefined
              && completionSnapshot.currentPlan < completionSnapshot.plan.steps.length
              && !planTrack.phaseStarted.has(completionSnapshot.currentPlan + 1);
            // 纯总结轮的交付兜底：构建计划的收尾回合常常不带工具调用（模型以自然语言
            // 总结并展示结果），deliveryResult 因此不会重算。只要本会话已真实通过过
            // 交付验证，且这轮是干净的总结/确认收尾，就视为项目已交付并把计划置为
            // 完成——否则进度播报就停留在「执行中 第 N 步」，与对话里已经结束
            // 的项目不一致。该轮未通过验证（或从未通过）时不触发，继续保持续跑上下文。
            const deliverySummarizedPlan = planCard
              && needsDeliveryGate && this.deliveryGatePassed === true
              && !hasToolWork && !event.payload.interrupted && gen === this.generation
              && !turnAsksForInput && !this.pausePlanCard
              && completionSnapshot !== undefined
              && completionSnapshot.currentPlan < completionSnapshot.plan.steps.length
              && completionSnapshot.status !== 'complete';
            // 完成标记驱动的一次推进（finishPlan）已把游标推到 completedPlan+1，
            // 回合收尾的兜底不能再推进一次——否则"一轮一阶段"时会把下一阶段整段跳过。
            const canAdvancePlan = completionSnapshot !== undefined
              && shouldAdvancePlanAtTurnEnd(planFinished === true, completionSnapshot, planTrack.completedPlan);
            if (canAdvancePlan && planProgress && planCard) {
              const finishedPlan = completionSnapshot.currentPlan;
              const nextPlan = finishedPlan + 1;
              // 兜底推进必须带真实证据，不能把只做了一半的阶段当成完成：
              // 当前阶段 Todo 已全部完成、或模型已显式播报下一阶段（隐式完成
              // 当前阶段）；构建计划还需要验证证据（模型自跑验证 / phase backstop
              // / 本轮交付门禁通过）。绝不 force 清空未完成的 Todo。
              const todosDone = planProgress.canCompleteCurrentTodos();
              const nextAnnounced = planTrack.phaseStarted.has(nextPlan);
              const noStandardVerification = workspaceProfile !== undefined
                && workspaceProfile.verification.length === 0;
              const evidenced = !needsDeliveryGate
                || noStandardVerification
                || qualityPassed === true;
              if ((todosDone || nextAnnounced) && evidenced) {
                if (todosDone) planProgress.dispatch({ type: 'todosCompleted' });
                planProgress.dispatch({ type: nextAnnounced && !todosDone ? 'phaseJumped' : 'phaseStarted', planNumber: nextPlan });
                planCard.setActivity(`计划 ${finishedPlan} 完成，计划 ${nextPlan} 已就绪；说声“继续”我就接着干。`);
              } else {
                planCard.setActivity(todosDone
                  ? `计划 ${finishedPlan} 的工作已完成，等待验证结果后继续…`
                  : `计划 ${finishedPlan} 的工作尚未全部完成，继续处理当前计划…`);
              }
            } else if (planCompletionCandidate && (protocolPlanFinished || legacyPlanFinished || planSummarized || toolFinishedLastPlan) && planCard || (deliveryCompletedPlan && planCard) || (deliverySummarizedPlan && planCard)) {
              // 收尾判定加独立证据（审计第 3 项）：不能只信模型一句“已完成”——
              // 最后阶段的 Todo 要真实完成、或构建计划的回合末交付验证通过。
              // 证据不足时只更新文案，不 dispatch completed。
              const lastPlanNumber = completionSnapshot?.plan.steps.length ?? 0;
              const lastTodosDone = (planProgress?.canCompleteCurrentTodos() ?? false);
              const deliveryBlocked = needsDeliveryGate && !qualityPassed && !this.deliveryGatePassed;
              if (deliveryBlocked) {
                // 交付门禁未通过（审计第 4 项）：不把计划标记为完成，保留续跑
                // 上下文（activeComplexPlan 不被清空），下一轮“修复/继续”仍走
                // 原计划续跑，而不是丢失计划卡后重新分析。
                planCard.setActivity('活都干完了，但交付检查没过；回我一声，我接着修并重新验证。');
              } else if (lastTodosDone || (needsDeliveryGate && (qualityPassed === true || this.deliveryGatePassed === true))) {
                planProgress?.dispatch({ type: 'completed' });
                planMarkedCompleted = true;
                if (this.activeComplexPlan)
                  planCard.setActivity('计划中的所有步骤已完成，交付检查也已结束。');
              } else {
                planCard.setActivity('最后阶段还没收口，我继续处理当前计划。');
              }
            }
            // Cancel any throttled streaming render on every segment so a
            // late-firing tick from before completion cannot race with the
            // final pipeline below.
            for (const seg of assistantSegments) {
              cancelStreamingRender(seg.el);
              cancelBlockRender(seg.el);
            }
            resolvePendingToolRows(toolCallRefresh, pendingRows, pendingByName);
            for (const seg of assistantSegments) seg.el.classList.remove('streaming');
            // Render the text the user actually watched stream in. Each segment
            // carries its own accumulated deltas; the engine's finalOutput only
            // holds the LAST turn's content and is used as the fallback for the
            // final segment (e.g. text produced without TokenDelta events).
            if (assistantSegments.length === 0 && event.payload.finalOutput) {
              const seg = createSegment();
              seg.el.classList.remove('streaming');
              seg.text = event.payload.finalOutput;
            }
            let previousRenderedText = '';
            for (let i = 0; i < assistantSegments.length; i++) {
              const seg = assistantSegments[i];
              const isLast = i === assistantSegments.length - 1;
              const finalText = seg.text || (isLast ? (event.payload.finalOutput || '') : '');
              if (!finalText) continue;
              // 同一条终态回复复读时只留第一条（中间没有工具行；复测第 7 轮判例）。
              const trimmedFinal = finalText.trim();
              if (trimmedFinal && !seg.startsAfterToolRow && trimmedFinal === previousRenderedText) {
                seg.el.remove();
                continue;
              }
              previousRenderedText = trimmedFinal;
              // 6b 交付直达卡：模型按标记协议自报的产物（「## 产物已就绪：<路径>」）
              // 并进本回合产物收集——工具收集面（write/edit）之外的产物（bash 生成的、
              // 脚本落盘的）也照卡送达，用户不用自己翻目录找。与重放投影共用
              // parseDeliveryMarkers（重载渲染纪律：实时=重放，同源解析）。
              if (!event.payload.interrupted && gen === this.generation) {
                for (const markerPath of parseDeliveryMarkers(finalText)) {
                  addArtifact(markerPath, 'create');
                }
              }
              // Render markdown + code highlights + mermaid + plantuml. Fire-and-forget so
              // the for-await loop doesn't block on the async mermaid render; the bubble is
              // visibly replaced as soon as innerHTML is set synchronously inside renderMarkdown.
              // Same XML filter as streaming, then re-scroll once the async diagram pass
              // has changed the bubble height. Protocol control lines (「## 计划
              // n：…」) are folded so a model echo of an already-announced stage
              // cannot render as duplicated headings.
              void renderMarkdown(stripToolCallXml(dedupePlanAnnouncements(finalText)), seg.el, { visualTiming: 'serial' }).then(() => {
                // The async diagram pass can resolve AFTER a session switch: the
                // bubble may already be detached and the transcript re-rendered
                // with another session's messages. Guard on the generation so a
                // stale render never scrolls the wrong transcript.
                if (gen !== this.generation) return;
                this.scrollUi(chatEl);
              });
            }
            // 中断回合的账已经在 Interrupted 分支记过（含「用户看到的半截回答」
            // 兜底）。引擎的中断路径是先 yield Interrupted、break 后再补一个
            // interrupted=true 的 Completed——同一份载荷会到这里第二次。若再
            // merge 一次，userTC 会进两份、本回合回复的合并位被顶掉（2026-09-27
            // HVC 复测存档 [system, 叙述, userTC, userTC] 的来源）。interrupted
            // 且 Interrupted 已 merge 过时这里必须跳过。
            if (completionMessages && !interruptedMessages) {
              const narrationBeforeMerge = this.pendingPlanNarration;
              // 押账的规划叙述插在本回合用户消息后面（2026-09-27 时序修正）。
              finalMessages = mergeTranscriptWithTurn(this.messages, completionMessages, userText, this.takePendingPlanNarration());
              // 压缩把本回合用户请求压进摘要时 mergeTranscriptWithTurn 找不到
              // 锚点会原样返回旧转录；用本回合进度续写，避免整回合从历史里消失。
              const completedProgress = mergeTurnProgress(turnProgressMessages, completionMessages, userText);
              if (completedProgress.length > 0) {
                const narration = narrationBeforeMerge
                  ? { role: 'assistant' as const, content: narrationBeforeMerge }
                  : undefined;
                const progressTranscript = joinTranscriptWithTurn(this.messages, completedProgress, narration, completionMessages);
                if (progressTranscript.length >= finalMessages.length) {
                  finalMessages = progressTranscript;
                }
              }
              // 缺口②：同回合 settle 的支此刻才进账——收尾补剔（登记在取消那
              // 一刻，工具结果到回合收尾才 merge 进来）。引擎自己的消息表
              // （completionMessages）也一并剔，否则后台预压实以它作输入，会
              // 把原产出写进第二轮的 preCompactedMessages。
              this.applyStrippedBranches(finalMessages);
              this.applyStrippedBranches(completionMessages);
              this.messages = limitMessageHistory(finalMessages);
              this.hasHistory = true;
              // Background pre-compaction: trim + LLM-summarize the model
              // history in the idle window so the next send is not blocked.
              this.preCompactedMessages = null;
              this.preCompactSourceMessages = null;
              if (!chatTurn && !liveTurn) this.preCompactInBackground(systemPrompt, completionMessages, gen, codingAgent, this.messages);
            }
            // Merge this turn's billing usage into the session totals, then
            // persist + refresh the right-panel 统计 tab. 修 5：同一份 per-turn
            // 账也钉在回合时序记录上——累计值看不出缓存是哪一回合被打掉的，
            // 逐回合的 prompt/cacheHit/cacheMiss 才能归因。commitTurnSettled
            // 在其后（7710/7830），引用后赋值即随落定账一起进 turn_settled。
            if (event.payload.requestUsages?.length) {
              turnTiming.requests = [...(turnTiming.requests ?? []), ...event.payload.requestUsages].slice(-200);
            }
            if (event.payload.requestCompositions?.length) {
              turnTiming.requestCompositions = [...(turnTiming.requestCompositions ?? []), ...event.payload.requestCompositions].slice(-200);
            }
            if (event.payload.usage) {
              turnTiming.usage = mergeTokenUsage(turnTiming.usage, event.payload.usage);
              this.sessionStats.usage = mergeTokenUsage(this.sessionStats.usage, event.payload.usage);
              // 端点缓存质量归账（感知手脚）：连续全 miss 的端点在 sys_info
              // 活设置行里对模型可见——裁决（换不换端点）归模型，宿主只记账。
              recordEndpointCacheOutcome(config.provider, config.model, event.payload.usage);
            }
            this.sessionStats.provider = config.provider;
            this.persistStats();


            // 修订回合产物校正（2026-12-26 用户反馈）：网页改版隐藏源码改动卡，
            // 文档改版找回上一版文档地址（脚本重生成也能给到卡片）。
            const reconciled = reconcileTurnArtifacts(turnArtifacts, {
              userRequest: userText,
              priorArtifacts: priorSessionArtifacts,
            });
            turnArtifacts.splice(0, turnArtifacts.length, ...reconciled);
            for (const item of reconciled) {
              const norm = item.path.trim().toLowerCase().replaceAll('\\', '/').replace(/^\.\//, '');
              if (!norm || this.sessionArtifactSeen.has(norm)) continue;
              this.sessionArtifactSeen.add(norm);
              this.sessionArtifacts.push(item);
            }
            // Artifact cards follow the human rule per TURN: a colleague who
            // edited your file this turn ends with "改好了，文件是 xxx" —
            // every turn that wrote files says so, not just the first one.
            // The once-per-session cumulative directory card survives only as
            // the wrap-up entry point for a plan-built project whose final
            // completion turn may write no new files (the reason the session
            // list, not the turn list, was used here historically). Rendering
            // the turn list also matches the replay projection, which has
            // always persisted per-turn artifacts.
            const deliveredPlanIndex = completionSnapshot?.plan.steps.length ?? 0;
            const deliveredOnFinalStage = completionSnapshot !== undefined
              && completionSnapshot.currentPlan >= deliveredPlanIndex;
            const isPlanBuild = planCard !== undefined;
            const projectDelivered =
              gen === this.generation
              && !event.payload.interrupted
              && (isPlanBuild
                ? (planMarkedCompleted || (needsDeliveryGate && qualityPassed && deliveredOnFinalStage))
                : (!needsDeliveryGate || qualityPassed) && hasToolWork);
            // 问题 6a（2026-09-29 用户反馈）：项目交付完成的一刻就把
            // activePlanProjectBuild 关掉——它是「接续已批准的构建计划」的
            // 门闩，计划完成后就成了泄漏源：下一条普通消息（"启动服务，
            // 打开浏览器看看"）会被 continuingProjectBuild 拉进 delivery
            // gate → 强制重新规划。交付后用户的话该由语义路由按它自己
            // 的意思读（运营/维护还是新构建），不再被上一轮的构建身份
            // 绑架。activeComplexPlan 已由完成路径置空，这里补齐同批状态。
            if (projectDelivered && isPlanBuild) {
              this.activePlanProjectBuild = false;
              // 刀 6：计划交付完成，分量档位一并收回 production——下一条消息
              // 是新任务，由它自己的措辞重新判定，不被上一份活的身份绑架。
              this.activePlanRegister = 'production';
              resetActiveWorkOrderRegister();
            }
            // 目录/路径卡片是「项目在哪」的信息，不是「交付合格」的声明：
            // 只要本轮正常结束且产生过文件就显示。此前它被交付门禁拦住——
            // 而会话恢复路径按 write 记录无条件重建卡片，导致「实时不显示、
            // 重载后反而出现」的分叉。门禁是否通过由状态气泡单独表达。
            const turnHasNewArtifacts =
              gen === this.generation
              && !event.payload.interrupted
              && turnArtifacts.length > 0;
            const projectWrapUp =
              !turnHasNewArtifacts
              && projectDelivered
              && this.sessionArtifacts.length > 0
              && !this.projectDirectoryShown;
            if (turnHasNewArtifacts || projectWrapUp) {
              const cardItems = turnHasNewArtifacts ? turnArtifacts : this.sessionArtifacts;
              const artifactRow = document.createElement('div');
              artifactRow.className = 'bubble-row artifact-row';
              this.appendToTranscript(artifactRow);
              renderArtifactCards(artifactRow, cardItems, computeProjectDir(cardItems, effectiveWorkspace) ?? effectiveWorkspace, { userRequest: userText, workspace: effectiveWorkspace });
              this.projectDirectoryShown = true;
              deliveredThisTurn = true;
              this.scrollUi(chatEl);
            }
            // 课后优化建议卡（非阻断）：交付通过且本回合写过文件时，给用户
            // 一个手动触发的「生成优化建议」入口。绝不自动跑——不烧 token、
            // 不拖慢回合收尾。
            if (projectDelivered && this.sessionArtifacts.length > 0 && gen === this.generation) {
              createOptimizeCard(this.transcriptTarget(), {
                files: this.sessionArtifacts.map((a) => a.path),
                workspace: effectiveWorkspace,
                userRequest: userText,
                runReview: async (prompt, files): Promise<string> => {
                  const toolCall: ToolCall = {
                    id: `optimize-${gen}-${Date.now()}`,
                    index: 0,
                    function: { name: 'code_reviewer', arguments: JSON.stringify({ prompt, files: files.join(', ') }) },
                  };
                  const result = await engineHost.executeSubagent(toolCall, this.abortController?.signal);
                  if (!result.success || result.error) throw new Error(result.error || 'code_reviewer failed');
                  // 修复（2026-09-29 用户反馈「[object Object]」）：execute 的
                  // result.result 是子代理结果对象（{ output, agentId, … }），
                  // 文本在 output/finalOutput 里——String(obj) 只会打出
                  // "[object Object]"。字符串形状也兼容（防御未来改形）。
                  const inner: unknown = result.result;
                  const text = typeof inner === 'string'
                    ? inner
                    : ((inner as { output?: string; finalOutput?: string } | null)?.output
                      ?? (inner as { finalOutput?: string } | null)?.finalOutput
                      ?? '');
                  if (!text.trim()) throw new Error('code_reviewer returned no text');
                  return text;
                },
              });
              this.scrollUi(chatEl);
            }
            if (assessmentFlow && !event.payload.interrupted && (!needsDeliveryGate || (hasToolWork && deliveryResult?.passed === true))) {
              assessmentFlow.complete('评估、执行与验证已完成，结果满足当前交付条件。');
            } else if (assessmentFlow && event.payload.interrupted) {
              assessmentFlow.cancel('运行已中断，已保留当前进度，未把未验证内容标记为完成。');
            } else if (assessmentFlow && needsDeliveryGate && deliveryResult && !deliveryResult.passed) {
              assessmentFlow.fail('交付验证未通过，结果已保留，等待修复或进一步确认。');
            } else if (assessmentFlow && needsDeliveryGate && !hasToolWork && !event.payload.interrupted) {
              assessmentFlow.setPhase('execute', '本轮没有产生文件改动（如需确认细节，模型会直接提问），等待你的回复后继续。');
            }
            // Long-task auto-continue (docs/auto-continue-design.md): record
            // this round's signals; send()'s finally schedules the next round
            // once streaming is released and the session persisted. planTerminal
            // stops the chain at completion / delivery-gate block — a completed
            // plan has activeComplexPlan nulled, so a continuation must never
            // fire after it (it would re-analyze "继续" as a fresh task).
            const lastPlanIndex = completionSnapshot?.plan.steps.length ?? 0;
            const onFinalStage = completionSnapshot !== undefined
              && completionSnapshot.currentPlan >= lastPlanIndex;
            this.pendingAutoContinue = {
              planActive: planCard !== undefined,
              // 被中断的回合（用户点停止 / Escape / 插话接管）绝不是 cleanEnd：
              // 链路必须随中止一起终止，否则 send() 的 finally 会在 1.2s 后重新
              // 排下一轮「自动续跑」——表现为“点了暂停，计划却继续跑”。
              cleanEnd: planCard !== undefined && !event.payload.interrupted && gen === this.generation && !this.pausePlanCard,
              asksForInput: turnAsksForInput,
              hasToolSuccess,
              currentPlan: completionSnapshot?.currentPlan ?? -1,
              currentTodo: completionSnapshot?.currentTodo ?? -1,
              // planTerminal must ALSO catch marker-driven completion: the last
              // stage's `## 计划 n 已完成` goes through finishPlan → phaseStarted
              // beyond the list → applyCompleted, which nulls activeComplexPlan
              // without ever dispatching the turn-end 'completed' action.
              // A failed delivery gate only stops the chain on the FINAL stage.
              // Mid-plan stages are partial work (e.g. stage 1 "set up project
              // structure" has no complete code to review); blocking the chain
              // there froze multi-stage builds on stage 1 forever.
              // activeComplexPlan 已被清走本身就是 terminal——fire 的第一件事
              // 就是检查它（!activeComplexPlan 拒发）。快照 complete 标志没跟
              // 上时（真机判例：装完 skill 队列忘），这条链挂上也必然开不了
              // 火，只会让队列派发 hold 1.2s 后搁浅；所以不再要求快照标志，
              // null 即 terminal，Gate1 直接不放行，队列收尾 +40ms 照常派发。
              planTerminal: planMarkedCompleted
                || this.activeComplexPlan === null
                || (needsDeliveryGate && !qualityPassed && onFinalStage),
            };
            break;
          }

          case 'Interrupted': {
            // 嘴/手分开（2026-10-28）：reenter = 并线插话的掐流重入——立即带
            // 原话重开思考。与 paused 的语义差：不落中断账（assessmentFlow
            // 照跑）、不渲染任何停止态（半截内容留底），收尾点据此重入。
            interjectReenter = event.payload.reason === 'reenter';
            if (!interjectReenter) assessmentFlow?.cancel(`运行已中断：${event.payload.reason}`);
            endThinking();
            this.settleInterjectEchoPending(); // U3：中断终态兜底摘点（reenter 重开后由 THINK 边界再结算）
            // [2026-11-13 崩轮判例] 契约收紧：非 null 非数组形态曾穿过这里
            // 进 mergeTranscriptWithTurn / applyStrippedBranches / 后台预压
            // （compact 内 .filter 在后台炸 = unhandledrejection）。非数组
            // 视同无消息，中断回合不写坏形态进历史。
            if (Array.isArray(event.payload.messages)) {
              const narrationBeforeInterrupt = this.pendingPlanNarration;
              // 押账的规划叙述插在本回合用户消息后面（2026-09-27 时序修正）：
              // 中断回合同样先请求后思考，别让思考在回放里跑到提问前面。
              interruptedMessages = mergeTranscriptWithTurn(this.messages, event.payload.messages, userText, this.takePendingPlanNarration());
              // 压缩丢锚点时同样按本回合进度补全（Completed 路径同款）。
              const interruptedProgress = mergeTurnProgress(turnProgressMessages, event.payload.messages, userText);
              if (interruptedProgress.length > 0) {
                const narration = narrationBeforeInterrupt
                  ? { role: 'assistant' as const, content: narrationBeforeInterrupt }
                  : undefined;
                const progressTranscript = joinTranscriptWithTurn(this.messages, interruptedProgress, narration, event.payload.messages);
                if (progressTranscript.length >= interruptedMessages.length) {
                  interruptedMessages = progressTranscript;
                }
              }
              // Safeguard against a lost in-flight partial reply: the DOM's
              // accumulated text is the ground truth for what the user actually
              // SAW this turn. If the engine's final messages (which depends on
              // the adapter throwing/rejecting on abort) did not carry that
              // partial, append it now — otherwise the interrupted answer is
              // silently dropped from history. Only touches the interrupted
              // path, and only when the partial is genuinely missing.
              const visiblePartial = assistantSegments.map((s) => s.text).filter(Boolean).join('\n\n').trim();
              const partialTail = visiblePartial.slice(-48);
              const alreadyCarried = partialTail.length > 0
                && interruptedMessages.some((m) => m.role === 'assistant' && (m.content ?? '').includes(partialTail));
              if (visiblePartial.length > 0 && !alreadyCarried) {
                interruptedMessages.push({ role: 'assistant', content: visiblePartial });
              }
              // 缺口②：中断回合也补剔同回合 settle 的支（登记照在）。
              this.applyStrippedBranches(interruptedMessages);
              this.applyStrippedBranches(event.payload.messages);
              finalMessages = interruptedMessages;
              this.messages = limitMessageHistory(interruptedMessages);
              this.hasHistory = true;
              // Background pre-compaction on interruption too: the next send
              // benefits from the already-trimmed window just the same.
              this.preCompactedMessages = null;
              this.preCompactSourceMessages = null;
              if (!chatTurn && !liveTurn) this.preCompactInBackground(systemPrompt, event.payload.messages, gen, codingAgent, this.messages);
            }
            // Stop any in-flight throttled render so a late tick can't race
            // the finalization below, and resolve any "calling…" pending tool
            // cards whose ToolResult will never arrive.
            for (const seg of assistantSegments) {
              cancelStreamingRender(seg.el);
              cancelBlockRender(seg.el);
            }
            resolvePendingToolRows(toolCallRefresh, pendingRows, pendingByName);
            for (const seg of assistantSegments) seg.el.classList.remove('streaming');
            // Re-render each segment through the full markdown pipeline so
            // interrupted sessions get code highlighting, mermaid diagrams,
            // and path linkification — same treatment as Completed.
            for (const seg of assistantSegments) {
              if (!seg.text) continue;
              void renderMarkdown(stripToolCallXml(dedupePlanAnnouncements(seg.text)), seg.el, { visualTiming: 'serial' }).then(() => {
                if (gen !== this.generation) return;
                this.scrollUi(chatEl);
              });
            }
            const hasContent = assistantSegments.some(s => s.el.textContent || s.el.children.length > 0);
            const lastSeg = assistantSegments.length ? assistantSegments[assistantSegments.length - 1] : null;
            if (interjectReenter) {
              // 重入不发声：半截思考已留底（上方统一摘 streaming+重渲染），
              // 新回合马上带着插话重新开口——「被打断后接着说」本就是重说，
              // 停止态文案只会撒谎。
            } else if (event.payload.reason === 'paused') {
              // 阶段 12: paused is not an interruption — the archive is on
              // disk (this branch's merge/persist above IS the archive) and
              // the subagent cards already flipped to ⏸ via the progress
              // sink. Friendly copy + the resume affordance instead of the
              // alarming "⏹ Interrupted".
              pausedThisTurn = true;
              // 刀 2：显式暂停标记——随本回合落盘进 uiState.paused，重启后
              // 恢复侧据此重建「继续」条。
              this.sessionEndedPaused = true;
              const pausedText = t('chat.paused', '已暂停：进度已存档，随时接着跑。');
              if (hasContent) {
                this.addStatusBubble(pausedText);
              } else if (lastSeg) {
                lastSeg.el.textContent = pausedText;
              } else {
                const seg = createSegment();
                seg.el.classList.remove('streaming');
                seg.el.textContent = pausedText;
              }
              this.showPausedResumeBar();
            } else if (event.payload.reason !== 'aborted') {
              // Keep the already-rendered content; surface the reason as a
              // separate status row instead of flattening a bubble to text.
              // Runtime interrupt notices follow the UI language (were hard-
              // coded English) — see chat.* keys in i18n.ts.
              // 模型失效处方（2026-11-02 判例；2026-11-04 决策边界改革刀一
              // 反转）：provider 明确说「这个模型没了」时，宿主不再静默剔除/
              // 切换——persistConfig 自动闭环是 5856e63 被否的形状（自愈裁决
              // 权归模型，pure 只做感知手脚）。改记处方事件：下回合 envFacts
              // 送达模型，模型自己改模型库接续或转告用户；本回合 UI 如实宣告
              // 现状与出路，不宣告既成事实。
              let healingNote = '';
              if (event.payload.reasonCode === 'failure_policy_stop') {
                const heal = planProviderSelfHeal({
                  message: event.payload.reason,
                  provider: config.provider,
                  model: config.model,
                  models: modelListForProvider(config, config.provider),
                });
                if (heal) {
                  recordProviderHealEvent(heal);
                  const template = heal.nextModel
                    ? t('chat.interrupted.selfHeal', 'Model "{dead}" is not available on {provider} ({detail}) — prescription recorded: pure can update the model list itself next turn, or adjust it in Settings.')
                    : t('chat.interrupted.selfHealNoModel', 'Model "{dead}" is not available on {provider} ({detail}) — that provider has no models left; pure will relay this next turn, or add a working one in Settings.');
                  healingNote = '\n' + template
                    .replace('{dead}', heal.deadModel)
                    .replace('{provider}', config.provider)
                    .replace('{detail}', heal.detail)
                    .replace('{next}', heal.nextModel ?? '');
                }
              }
              const interrupted = t('chat.interrupted', '⏹ Interrupted: {reason}').replace('{reason}', sanitizeInterruptedReason(event.payload.reason, event.payload.reasonCode)) + healingNote;
              if (hasContent) {
                this.addStatusBubble(interrupted);
              } else if (lastSeg) {
                lastSeg.el.textContent = interrupted;
              } else {
                const seg = createSegment();
                seg.el.classList.remove('streaming');
                seg.el.textContent = interrupted;
              }
            } else if (!hasContent) {
              const cancelled = t('chat.cancelled', '(cancelled)');
              if (lastSeg) {
                lastSeg.el.textContent = cancelled;
              } else {
                const seg = createSegment();
                seg.el.classList.remove('streaming');
                seg.el.textContent = cancelled;
              }
            }
            // 容量上限掐断 = 自动续跑（2026-12-01 真机判例：dashi-ppt 技能
            // 回合第一轮 5 分钟被掐，用户只能手打「继续」，后面的 21 分钟里
            // 上下文又被整份重发一次）。与用户暂停分开：reason 'paused' 就是
            // 用户按的 Esc/⏹（pauseSignal 只在那里产生），那是人的决定，不续。
            // 预算 / 步数 / 时间上限是宿主的物理参数，续一轮还有机会做完。
            // 没有计划卡的技能回合以前永远进不了续跑链（Gate1 要 planActive），
            // 这里用 capacityStop 信号补上同一套有界链：max rounds + stall 闸。
            if (
              !interjectReenter
              && !pausedThisTurn
              && gen === this.generation
              && isCapacityStopReason(event.payload.reason, event.payload.reasonCode)
            ) {
              this.pendingAutoContinue = {
                planActive: planCard !== undefined,
                cleanEnd: gen === this.generation,
                asksForInput: turnAskedForInput,
                hasToolSuccess,
                currentPlan: -1,
                currentTodo: -1,
                planTerminal: this.activeComplexPlan === null,
                capacityStop: true,
              };
            }
            // Do NOT surface the project-directory card here: an interruption
            // (e.g. max-steps reached) means the project is NOT done. The card
            // must only appear once on genuine completion (handled in the
            // Completed branch), so a mid-run abort never implies success.
            this.scrollUi(chatEl);
            break;
          }
        }
        } catch (err) {
          // Cancel / takeover are control flow, not accidents — hand them to
          // the outer catch so the interrupted-turn semantics stay untouched.
          if (gen !== this.generation || turnController.signal.aborted) throw err;
          console.error(`[turn] ${event.type} handler failed — event dropped, turn continues:`, err);
          recordGuiDiagnostic(`[turn] ${event.type} handler failed — event dropped, turn continues: ${err instanceof Error ? err.message : String(err)}`);
          // 中途事件失败时回合会继续跑，此时绝不能改写 this.messages 或提前
          // 结算（否则 Completed 合并会重复 user/partial，并双写 turn_settled）。
          // 只有终态事件被吞掉才在循环结束后补一次快照（见下方兜底）。
          if (event.type === 'Completed' || event.type === 'Interrupted') droppedTerminalEvent = event.type;
        }
      }

      // 终态事件处理器抛错被吞时，循环正常退出但不会走 Completed/Interrupted
      // 的落盘路径；这里在回合确定结束后补写一份截断快照，避免尾段只活在
      // turn.journal.jsonl（2026-12-25 复测判例：三份落盘文件停更）。
      if (droppedTerminalEvent && finalMessages.length === 0 && gen === this.generation) {
        const partialAssistant = assistantSegments.map(s => s.text).filter(Boolean).join('\n\n');
        const salvageSnapshot: Message[] = interruptedMessages ?? (partialAssistant || thinkingPhases.length > 0
          ? limitMessageHistory([
              ...this.messages,
              { role: 'user', content: userText, internal: isAuto || undefined },
              { role: 'assistant', content: partialAssistant },
            ])
          : []);
        if (salvageSnapshot.length > 0) {
          // 只把截断快照落盘，不改写 this.messages：终态只是被吞掉，内存
          // 转录仍由下一次正常收尾维护，避免重复 user/partial。
          const snapshot = limitMessageHistory(salvageSnapshot);
          this.hasHistory = true;
          try {
            await this.persistSession(
              snapshot,
              toolResults,
              thinkingPhases,
              sendSessionId,
              sendWorkspace,
              false,
              undefined,
              taskAnalysisText,
              assistantSegments.map(s => s.text),
              turnArtifacts,
              displayUserText,
              userPathRepairs,
              deliveredThisTurn,
            );
          } catch (persistErr) {
            recordGuiDiagnostic(`[turn] ${droppedTerminalEvent} salvage persist failed: ${persistErr instanceof Error ? persistErr.message : String(persistErr)}`);
          }
        }
      }

      // Persist session (memory is persisted inside the store on every add).
      // Only write when this send is still the current generation, and always
      // to the session/workspace snapshot captured at send() start.
      if (finalMessages.length > 0 && gen === this.generation) {
        // The turn's output is complete and on screen — release the streaming
        // UI (send button back to Send, input live) BEFORE the disk write so a
        // large session doesn't hold the UI in the "generating" state while
        // the JSON is serialized + written. chat.send() still awaits the write
        // below, so doSend's finally (sidebar refresh / queued send) keeps its
        // ordering — only the visual streaming state flips early.
        // 落定三件套必须赶在这一行之前同步提交：setStreaming(false) 拉响收尾
        // 派发定时器（40ms），persistSession 写大会话一旦超时，队列 reenter 先
        // bump generation，finally 的提交就被世代守卫杀掉——主任务 SETTLED
        // 消失的病根。此刻同步执行无 await，世代必然还是本回合的。
        if (!turnSettledCommitted) {
          turnSettledCommitted = true;
          this.commitTurnSettled(turnStartMs, turnTiming, turnLogCursor);
        }
        // 先把 turn_messages 日志落盘，再写终态快照（含 foldedThrough），最后
        // 才发 turn_settled 并释放流式态：界面显示「已完成」时磁盘已经齐全，
        // 不再出现 UI 有尾段、session/messages/events 停更到下一轮才补写。
        await this.flushPendingTurnTranscript();
        await this.persistSession(
          finalMessages,
          toolResults,
          thinkingPhases,
          sendSessionId,
          sendWorkspace,
          false,
          undefined,
          taskAnalysisText,
          assistantSegments.map(segment => segment.text),
          turnArtifacts,
          displayUserText,
          userPathRepairs,
          deliveredThisTurn,
        );
        await this.flushPendingTurnSettled();
        this.setStreaming(false);
      }
    } catch (err: any) {
      if (assessmentFlow) {
        if (err?.name === 'AbortError') {
          assessmentFlow.cancel('本轮运行已取消，未把未验证内容标记为完成。');
        } else {
          assessmentFlow.fail(`流程异常：${err?.message || err}`);
        }
      }
      endThinking();
      for (const seg of assistantSegments) {
        seg.el.classList.remove('streaming');
        cancelStreamingRender(seg.el);
        cancelBlockRender(seg.el);
      }
      resolvePendingToolRows(toolCallRefresh, pendingRows, pendingByName);
      // 旁路终态的终渲染（2026-11-16 bug2）：异常从这里浮出时，事件循环里的
      // Completed/Interrupted 终渲染都没跑，气泡停在最后一帧——若那帧恰好是
      // 流式 lexer 降级的 stream-raw 源码帧，源码就永久留在界面上。按已积累
      // 的段文本补一次终渲染（终态走默认 batch 序，不占活渲染的 serial 契约）；
      // 最后一段在下方（非 abort）会被错误文案覆写，覆写发生在这之后，错误
      // 显示仍然胜出。
      for (const seg of assistantSegments) {
        if (!seg.text) continue;
        void renderMarkdown(stripToolCallXml(dedupePlanAnnouncements(seg.text)), seg.el);
      }
      // Pre-flight failure (the plan gate threw before any engine event): the
      // immediately-rendered user bubble never entered this.messages, so drop
      // it — a visual-only ghost would otherwise linger until session reload.
      // A genuine streaming error always produced assistant segments, so this
      // cleanly distinguishes pre-flight failure from mid-stream failure.
      if (assistantSegments.length === 0 && finalMessages.length === 0 && !interruptedMessages) {
        // 前置检查失败/被停止时不再删除用户消息：它仍是发送过的记录。只有切换会话
        // 才移除（转录将由新会话重建）；同一会话内保留并给出提示。
        removeThinkingCard();
        keepOrDropUserBubble(err?.name === 'AbortError' ? '已暂停：你的请求已保留在对话中。' : '本轮处理未完成，你的请求已保留在对话中。');
      }
      if (interruptedMessages && gen === this.generation) {
        await this.persistSession(
          interruptedMessages,
          toolResults,
          thinkingPhases,
          sendSessionId,
          sendWorkspace,
          false,
          undefined,
          taskAnalysisText,
          assistantSegments.map(segment => segment.text),
          turnArtifacts,
          displayUserText,
          userPathRepairs,
          deliveredThisTurn,
        );
      } else if ((thinkingPhases.length > 0 || assistantSegments.some(segment => segment.text.trim().length > 0))
        && gen === this.generation) {
        const partialOutput = assistantSegments.map(segment => segment.text).filter(Boolean).join('\n\n');
        // Same commit semantics as the Interrupted event: the paused request +
        // partial answer enter the live history so a follow-up can continue.
        const interruptedSnapshot: Message[] = limitMessageHistory([
          ...this.messages,
          { role: 'user', content: userText, internal: isAuto || undefined },
          { role: 'assistant', content: partialOutput },
        ]);
        this.messages = interruptedSnapshot;
        this.hasHistory = true;
        await this.persistSession(
          interruptedSnapshot,
          toolResults,
          thinkingPhases,
          sendSessionId,
          sendWorkspace,
          false,
          undefined,
          taskAnalysisText,
          assistantSegments.map(segment => segment.text),
          turnArtifacts,
          displayUserText,
          userPathRepairs,
          deliveredThisTurn,
        );
      }
      const lastSeg = assistantSegments.length ? assistantSegments[assistantSegments.length - 1] : null;
      if (err.name === 'AbortError') {
        if (lastSeg && !lastSeg.el.textContent && lastSeg.el.children.length === 0) {
          lastSeg.el.textContent = t('chat.cancelled', '(cancelled)');
        }
      } else if (lastSeg) {
        const rawError = String(err?.message || err);
        const imageError = userImages.length > 0 && /image|vision|multimodal|content[_ -]?type|unsupported|400/i.test(rawError);
        const visibleError = imageError
          ? '当前模型或接口拒绝了图片输入，可能不支持视觉理解。请切换到支持图片的模型后重试；本次不会再通过 web_fetch 查找图片。'
          : rawError;
        lastSeg.el.textContent = t('chat.error', 'Error: {msg}').replace('{msg}', visibleError);
        lastSeg.el.classList.add('error');
      } else {
        // Failure before bubbles were created (e.g. plan review threw) — toast it.
        // Route through the shared toast helper (one module-level timer — an
        // inline setTimeout here could hide a NEWER toast early) and keep the
        // message up for 8s: actionable failures like an invalid API key must
        // not scroll out of sight in 2.5s.
        const rawError = String(err?.message || err);
        const visibleError = userImages.length > 0 && /image|vision|multimodal|content[_ -]?type|unsupported|400/i.test(rawError)
          ? '当前模型或接口拒绝了图片输入，可能不支持视觉理解。请切换到支持图片的模型后重试；本次不会再通过 web_fetch 查找图片。'
          : rawError;
        showToast(t('chat.error', 'Error: {msg}').replace('{msg}', visibleError), 8000);
      }
    } finally {
      // P1-4：chat 档升级标记轮不记落定账，收尾后用任务档自动重跑同一句；
      // 先抓住请求再清空，下面各收尾分支据此让路。
      const chatEscalation = chatEscalationRequest;
      chatEscalationRequest = null;
      // Commit the turn's timing record (completed, failed, or aborted — all
      // three carry attribution). Superseded turns are dropped: their session
      // id now points at the session the user switched TO, and writing there
      // would pollute another conversation's stats.
      // 成功路径已在 setStreaming(false) 之前提交过（turnSettledCommitted）：
      // 队列 reenter 接替后这里的世代守卫会误杀同会话落定，防双写即可。这里
      // 只补失败/中断路径——它们的 scheduleDispatch 在提交之后，顺序安全。
      if (!turnSettledCommitted && gen === this.generation) {
        if (!chatEscalation) this.commitTurnSettled(turnStartMs, turnTiming, turnLogCursor);
      }
      if (gen === this.generation) {
        await this.flushPendingTurnTranscript();
        await this.flushPendingTurnSettled();
      }
      if (liveToolOutputFrame !== undefined) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(liveToolOutputFrame);
        else clearTimeout(liveToolOutputFrame);
      }
      liveToolOutputFrame = undefined;
      liveToolOutputQueue.clear();
      // Release the turn-scoped closure (pendingRows, toolResults, chatEl,
      // assistantSegments DOM nodes …) held by the module-level tool output
      // listener; otherwise it keeps the whole last turn alive until the next
      // send (and, after a chat.clear(), detached bubbles stay in memory).
      unregisterToolOutput();
      unregisterDownloadProgress();
      clearInterval(stallWatchdog);
      // Turn-scoped UI teardown for EVERY exit — not just Interrupted/catch.
      // A superseded turn (send() bumped this.generation: a queued task,
      // auto-continue round or session switch started a new send while this
      // turn was mid-tool) leaves the event loop via the generation-guard
      // `break`, so its Interrupted branch never runs. Without this block the
      // background transcript kept a forever-animating thinking card, tool
      // rows stuck on "calling…", a blinking streaming caret and an
      // assessment card pinned on 执行中 — all visible the moment the user
      // switches back to that session. Every call is idempotent (null /
      // empty / finished guards), so paths that already cleaned up are
      // no-ops here. The assessment card is only force-cancelled on the
      // superseded path: a normal turn's flow has already reached a terminal
      // state (or intentionally stays open), and cancel() must not rewrite it.
      endThinking();
      resolvePendingToolRows(toolCallRefresh, pendingRows, pendingByName);
      for (const seg of assistantSegments) {
        cancelStreamingRender(seg.el);
        cancelBlockRender(seg.el);
        seg.el.classList.remove('streaming');
      }
      if (gen !== this.generation) assessmentFlow?.cancel('本轮被新的请求接管，未继续执行。');
      // Release the streaming state ONLY if this turn still owns the
      // controller. An unconditional setStreaming(false) here could run AFTER
      // a newer send has already installed its own turn controller + set
      // streaming(true) — the abort is processed asynchronously, so the old
      // turn's finally can land mid-stream of the new turn and flicker the UI
      // back to "not generating". releaseSupersededTurn() is idempotent for
      // the already-released early-return paths.
      const ownsTurn = this.abortController === turnController;
      try {
        this.finishLiveTurn(liveTurn);
        releaseSupersededTurn();
        // Long-task auto-continue: schedule the next round only when THIS turn
        // still owns the controller (a newer send superseding us cancels the
        // chain) and the round recorded eligible signals. Streaming is already
        // released here and the session persisted, so the fire-time checks are
        // race-free; the scheduler's token guards against any late cancel().
        const pendingAuto = chatEscalation ? null : this.pendingAutoContinue;
        this.pendingAutoContinue = null;
        if (ownsTurn && chatEscalation && gen === this.generation) {
          this.autoContinue.cancel();
          this.activePlanCardHandle?.clearAutoContinue();
          // 延后一拍，等本回合 finally 与 doSend 的收尾栈完全退栈后再重入；
          // 世代守卫防用户在重跑前切会话/发新消息。
          setTimeout(() => {
            if (gen !== this.generation) return;
            void this.send(
              chatEscalation.userText,
              chatEscalation.userImages,
              chatEscalation.displayUserText,
              chatEscalation.isAuto,
              chatEscalation.userAttachments,
              chatEscalation.attachmentViewer,
              chatEscalation.userPathRepairs,
              { skipUserPersist: true, skipUserBubble: true, forceWork: true },
            );
          }, 0);
        } else if (ownsTurn && pendingAuto !== null && gen === this.generation) {
          const cfgNow = loadConfig();
          if (cfgNow?.autoContinue === true) {
            const max = cfgNow.autoContinueMaxRounds ?? DEFAULT_AUTO_CONTINUE_MAX_ROUNDS;
            const scheduled = this.autoContinue.schedule(
              pendingAuto,
              max,
              AUTO_CONTINUE_DELAY_MS,
              () => this.fireAutoContinue(),
            );
            // Reflect the chain state on the plan card: a scheduled next round
            // keeps the badge (advanced to the pending round), the chain ending
            // (terminal / budget / stall) clears it.
            if (scheduled) this.activePlanCardHandle?.setAutoContinue(this.autoContinue.roundCount + 1, max);
            else {
              this.activePlanCardHandle?.clearAutoContinue();
              // The chain ended WITHOUT a scheduled round — say WHY instead of
              // letting the badge silently vanish (capped vs stalled).
              const deny = this.autoContinue.denyReason;
              if (deny === 'budget') {
                this.addStatusBubble(t('chat.autoContinue.capped').replace('{n}', String(this.autoContinue.roundCount)).replace('{max}', String(max)), false, false);
              } else if (deny === 'stall') {
                this.addStatusBubble(t('chat.autoContinue.stalled'), false, false);
              }
            }
          } else {
            // Auto-continue turned off mid-chain — drop the badge.
            this.activePlanCardHandle?.clearAutoContinue();
          }
        } else {
          // No eligible signals / superseded turn: the chain is over.
          this.activePlanCardHandle?.clearAutoContinue();
        }
      } finally {
        // After a turn fully finalizes (this turn still owns the controller),
        // fold in any RELATED insert or start the next queued UNRELATED task once
        // the current task/plan is terminal (no auto-continue pending). Defers via
        // a timer so it never re-enters send() synchronously from inside the
        // finally stack.
        // 兜底加固（2026-09-27 排队事故的第二层）：以前这行裸排在收尾末尾，
        // 上面任何一步先抛（统计、徽章、配置读取……），派发定时器就装不上
        // ——排队卡挂着，活永远没人派。包进 finally：收尾路再怎么断，排队
        // 的扫除照跑。与 setStreaming(false) 的空闲扫除互为备份（那边管
        // "置 false 的每条路"，这边管"ownsTurn 的收尾整体"）。
        // 问题 2 修复（2026-09-29）：暂停语义的收尾会开「继续」条——但由
        // 用户自己的插话（premise-change 止损）引发的暂停不一样：held insert
        // 马上就在收尾派发（roundClose.dispatch）里重入，挂一条「点继续」会误导用户去手
        // 动续跑一个已经要自动重排的回合。pausedThisTurn 为真且还押着
        // 押账插话时，链条就是该取消的——重入本身在 roundClose.dispatch
        // 里也会再取消一次，这里提前取消只是让「继续」条不闪现。
        if (ownsTurn) {
          if (chatEscalation) {
            // 已排程任务档重跑，本次收尾不再派发排队/残留插话，避免双重入。
          } else {
            if (pausedThisTurn && this.roundClose.hasHeldInsert()) this.autoContinue.cancel();
            if (this.roundClose.isUserStopArmed()) {
              // 用户显式停止：插话掐流重入也让路（send('继续') 会无视停止把
              // 回合拉起来）。残留账由这拍收尾派发清（拦截态：只清不复活）。
              this.roundClose.scheduleDispatch();
            } else if (interjectReenter && this.steerBus.entries().some((e) => !!e.displayText.trim())) {
              // 掐流重入（2026-10-28 嘴/手分开）：并线插话的 abortReenter 掐断
              // 思考流，原话已在 steerBus——立即带队列重开思考，不经收尾派发
              // （那条路是慢路：先收尾再残留重入）。'继续' 是 isAuto→internal
              // 的载体词（skipUserBubble 不画气泡、skipUserPersist 不入账），
              // 插话原话在新回合第一个 THINK 边界经 takeSteerMessages 带框架
              // 注入。不变量：消息史保留（上方 merge/persist 已落）、系统段逐字
              // 不动（缓存全命中）、插话必达下一轮。扑空竞态（abort 时流已自然
              // 收完、没 yield Interrupted）不进这支，落回 scheduleDispatch 的
              // 残留重入路径，话同样不丢。
              this.autoContinue.cancel();
              void this.send('继续', [], '继续', true, [], undefined, [], { skipUserPersist: true, skipUserBubble: true });
            } else {
              this.roundClose.scheduleDispatch();
            }
          }
        }
      }
    }
  }

  clear() {
    this.cancel();
    this.liveTranscript.reset();
    this.liveTurn = null;
    setInlineCardHost(null);
    this.snapshotPort = undefined;
    this.sessionToolAdapter = undefined;
    this.sessionToolAdapterKey = '';
    this.onSnapshotChanged?.(false);
    this.cancelBackgroundPreCompaction();
    // New chat supersedes any in-flight send loop.
    this.generation++;
    this.messages = [];
    this.logFoldedThrough = undefined; // A1（S1-4）：清空即新会话，水位归零
    this.contextEngine = undefined;
    this.hasHistory = false;
    this.activeComplexPlan = null;
    this.roundClose.reset();
    // 思考窗吸收的暂存一并清场：新对话不带上一段的补充，重启请求、在飞
    // 思考流的句柄与叙述尾同样作废。
    this.interjectOrchestrator.resetPreflight();
    // 插话重构 — new chat discards steers aimed at the old conversation.
    this.steerBus.settleRound(); // 取空即弃（残留不重入：那是旧会话的话）
    this.delegationControl.settleRound();
    this.folds.reset();
    // 早派在途账同点清场：旧会话的追加产出不闯新会话（在途 promise 落地时
    // 记录已不在账上，报告自然丢弃）。
    this.earlyFoldDispatches = [];
    this.activeTurnUserText = '';
    this.activePlanNumber = 1;
    this.activeTodoNumber = 1;
    this.activePlanStarted = false;
    this.activePlanCardSnapshot = null;
    this.activePlanCardHandle = null;
    void this.flushAgentActivityPersistence();
    this.agentActivityPersister?.reset();
    this.agentActivities = [];
    this.agentActivityHistorical = false;
    this.removeAgentActivityPanel();
    this.detachActivePlanProgress();
    this.activePlanProgress = null;
    this.activeTaskScript = null;
    this.activePlanProjectBuild = false;
    this.activePlanRegister = 'production';
    resetActiveWorkOrderRegister();
    // 新对话 = 新的一次会话：规划编号重新起算。
    this.planSeqCounter = 0;
    this.activePlanSeq = 1;
    this.deliveryGatePassed = false;
    this.sessionArtifacts = [];
    this.sessionArtifactSeen.clear();
    this.projectDirectoryShown = false;
    this.pausePlanCard = null;
    this.pauseAssessmentFlow = null;
    // 新对话 = 新账本：状态叙述行不跨会话携带。
    this.statusLines = [];
    // 会话账本与澄清句柄同理：不清的话旧对话的问答/动作账会跟着落进新会话
    // 的快照（persistSession 只看账非空），恢复后模型对着新对话答「按你
    // 刚才说的」——跨会话持久污染。
    this.sessionLedger = createSessionLedger();
    this.commandReuse = this.makeCommandReuse();
    this.pendingClarification = null;
    // 押账的规划叙述同理：插入点属于旧会话的回合，不跨会话携带。
    this.pendingPlanNarration = null;
    // Invalidate any background pre-compaction from the previous session.
    this.preCompactedMessages = null;
    this.preCompactSourceMessages = null;
    this.preCompactSessionId = '';
    this.preCompactMessageCount = 0;
    this.sessionId = `session_${Date.now()}`;
    this.conventionsDelivered = new Set<string>();
    this.smallWindowNoticeShown = false;
    resetGuiConventionsSession(this.sessionId);
    // New chat = a fresh session: drop any session-scoped tool approvals.
    this.permissionManager.clearCache();
    // Fresh session → fresh stats view.
    this.sessionStats = loadSessionStats(this.sessionId);
    this.statsReady = Promise.resolve();
    this.onStatsChanged?.(this.sessionStats);
    // New chat = a fresh session (new sessionId): MCP transports are
    // session-bound, so actively close every stdio subprocess now instead of
    // leaving it running until the next send().
    this.disconnectMcpClient();
    // Clear only this session's own transcript column (host mode) or the
    // shared #chat element in single-session mode.
    const transcript = this.transcriptElement();
    // 清空即丢弃：子树里的活地图一并收（审计批 4②）。必须**先同步收册**
    // 再 innerHTML=''——回收是懒加载异步的，等 import 落定画布已被清出
    // 子树，扫描必空；按册 disposeMap 不依赖 DOM 连接。
    const canvases = [...transcript.querySelectorAll<HTMLElement>('.map-canvas, .map-lightbox-canvas')];
    transcript.innerHTML = '';
    if (canvases.length > 0) {
      void import('./leafletMap')
        .then((m) => m.disposeCanvases(canvases))
        .catch(() => {});
    }
  }

  cancel() {
    // 1c 升级硬停（S2 第四刀收口）：暂停的宽限窗口里再叫停，不等宽限——
    // 立即掐掉在飞工具（记账仍归暂停：断点照存、卡片如实标 ⏸）。判定必须
    // 先于本方 abort：abort 会把暂停 reason 冲掉。与工具协调器两路监听
    // （宽限升级 / abort 转发）顺序可交换：两路幂等，最终态一致。
    upgradeToHardStop(this.abortController?.signal, this.hardStopController);
    this.abortController?.abort();
    // Stop / Escape take the human back: kill any pending auto-continue too.
    this.autoContinue.cancel();
    this.activePlanCardHandle?.clearAutoContinue();
    // 停止即终局（2026-11-06 插话死循环刀）：武装收尾派发的拦截态——残留
    // steer 不重入、插话掐流重入让路。没有这拍，工具执行中的插话会随收尾
    // 派发原话重入成新回合，用户按停又被拉起来循环。
    this.roundClose.onUserStop();
  }

  /** 阶段 12 — pause, not stop: aborts the turn with the pause reason so the
   * engine cuts the LLM stream immediately, in-flight tools finish and land in
   * the archive, queued tools never start, and subagent cards flip to ⏸. The
   * checkpoint machinery (stable sessionId + subagent_interrupted + engine
   * continue) does the rest — resume is a plain "继续" send away. Hard cancel
   * (session switch, new chat) stays on cancel(). */
  pause() {
    if (!this.isStreaming()) return;
    // 手感修复（2026-09-20 用户试用反馈）：中断后的收尾——在跑的工具先做完、
    // 排队的合成跳过、子 agent 走到 THINK 边界——可能要几秒到几十秒。回执必须
    // 与点击同步出现，否则收尾期间的连点全是无声 no-op，读起来就是"暂停失灵"。
    this.showPausingNotice();
    abortPaused(this.abortController);
    this.autoContinue.cancel();
    this.activePlanCardHandle?.clearAutoContinue();
  }

  /** 1c Esc 语义统一（对话智能升格）：Esc 双轨收敛为一个确认层级——第一下
   * Esc = 暂停（收尾、存档、可继续）；「正在暂停」的收尾期里再按一次 =
   * 升级为硬停。差别由两条链路各自的条子说清（pausing 条 → 继续条 / 停止
   * 回执），用户永远知道按的是哪一档。 */
  escapeWhileStreaming(): void {
    if (this.pausedResumeBar?.dataset.state === 'pausing') {
      this.cancel();
      return;
    }
    this.pause();
  }

  /** Transitional notice the instant the user asks for a pause. Replaced by
   * the 「继续」 bar when the Interrupted(paused) event lands; cleared by the
   * turn-release path if the turn ended some other way (pause raced the end). */
  private showPausingNotice(): void {
    if (this.pausedResumeBar?.dataset.state === 'pausing') return;
    this.dismissPausedResumeBar();
    const bar = document.createElement('div');
    bar.className = 'paused-resume-bar paused-resume-bar--pausing';
    bar.dataset.state = 'pausing';
    const note = document.createElement('span');
    note.className = 'paused-resume-note';
    note.textContent = t('chat.paused.draining', '正在暂停：等在跑的步骤收尾（子 agent 会存档进度）——等不及就再点 ⏹ 或按 Esc，立即停。');
    bar.appendChild(note);
    this.transcriptElement().appendChild(bar);
    this.pausedResumeBar = bar;
  }

  /** The resume affordance under a paused turn: one 「继续」 button. Clicking
   * injects a resume turn through the normal send path — the parent sees its
   * archived transcript (paused delegation results included) and naturally
   * re-delegates; identical subtasks hit the same stable sessionIds and the
   * subagents continue from their checkpoints. Single-flight: ignored while
   * another turn streams — two writers on one session is the one thing we
   * never allow. */
  private showPausedResumeBar(): void {
    this.dismissPausedResumeBar();
    const bar = document.createElement('div');
    bar.className = 'paused-resume-bar';
    bar.dataset.state = 'paused';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'paused-resume-btn';
    btn.textContent = `▶ ${t('chat.paused.resume', '继续')}`;
    btn.title = t('chat.paused.resumeTitle', '从暂停点接着跑——子 agent 从存档续，不重头来');
    btn.addEventListener('click', () => {
      if (this.isStreaming()) return;
      this.dismissPausedResumeBar();
      void this.send('继续');
    });
    bar.appendChild(btn);
    this.transcriptElement().appendChild(bar);
    this.pausedResumeBar = bar;
  }

  /** 刀 2：回放完成后由宿主调用——快照带暂停标记时重建「继续」条。回放期间
   *  不能建（条会被铺在回放内容中间），回放后建则自然落在转写尾部，与实况
   *  暂停时的位置一致。回合正在跑（warm 会话的后台流）时不建——单写者铁律，
   *  正在流的回合自己会在收尾时决定要不要展示。 */
  restorePausedAffordance(): void {
    if (!this.sessionEndedPaused || this.isStreaming()) return;
    this.showPausedResumeBar();
  }

  private dismissPausedResumeBar(): void {
    this.pausedResumeBar?.remove();
    this.pausedResumeBar = null;
  }

  /** Cancel a pending auto-continue (user started typing / any other takeover). */
  cancelAutoContinue(): void {
    this.autoContinue.cancel();
    this.activePlanCardHandle?.clearAutoContinue();
  }

  /** Fire the next auto round. Runs from the scheduler timer; re-checks that
   * the chain is still wanted (config on, plan still active) before re-entering
   * send(). No streaming check needed — any user send/Stop cleared the timer. */
  /** Engine continueGuard closure: thin adapter over the pure decision,
   *  feeding it THIS controller's live plan state. */
  private planContinueGuard(args: { content: string; turnCount: number; guardContinues: number }): string | false {
    const snapshot = this.activePlanProgress?.getSnapshot() ?? null;
    return evaluatePlanContinuation({
      content: args.content,
      plan: this.activeComplexPlan,
      snapshot: snapshot ? { currentPlan: snapshot.currentPlan, currentTodo: snapshot.currentTodo, status: snapshot.status } : null,
      paused: !!(this.pausePlanCard || this.pauseAssessmentFlow),
    });
  }

  private fireAutoContinue(): void {
    // 链的死亡必须补派发一刀。dispatch 在 autoPending 上给队列放行让路
    // （hold），定时器 fire 是那条路上唯一的后续触发点：这里静默 return 的
    // 话 pending 已随回调清空，却再没有任何东西会装上派发定时器——待办
    // 队列就此搁浅（真机判例：装完 dashi-ppt-skill，排队的 handraw-style
    // 永远没人做）。所以每个「不续跑」出口都补一次 scheduleDispatch，让
    // hold 中的队列立刻获得派发机会（此时 autoPending 已为 false）。
    const cfg = loadConfig();
    if (!cfg || cfg.autoContinue !== true) {
      this.roundClose.scheduleDispatch();
      return;
    }
    // 技能回合没有计划卡：它进链的门票是「上一轮被容量上限掐断」，续跑时
    // 同样不该因为 activeComplexPlan 为空就被拦下。
    const planless = this.autoContinue.planless;
    if ((!planless && !this.activeComplexPlan) || this.pausePlanCard) {
      this.roundClose.scheduleDispatch();
      return;
    }
    // Round/max hint: the scheduler already bumped its counter to this round,
    // so the bubble tells the user how far along the auto chain is — and the
    // plan card shows the same N/M on its live badge.
    const round = this.autoContinue.roundCount;
    const max = cfg.autoContinueMaxRounds ?? DEFAULT_AUTO_CONTINUE_MAX_ROUNDS;
    this.activePlanCardHandle?.setAutoContinue(round, max);
    const gen = this.generation;
    const label = planless
      ? `🔁 自动续跑 ${round}/${max}：继续未完成的任务`
      : `🔁 自动续跑 ${round}/${max}：继续处理计划 ${this.activePlanNumber}`;
    // A-P3（2026-12-02）：容量间隙先按排期压缩再续跑。这条链的入场券就是
    // 「上一轮被容量上限掐断」，窗口往往已经很高——直接重发同一份上下文，
    // 下一轮大概率停在同一处。只压 compact-now；defer 的语义是「缓存还热，
    // 别动前缀」，照旧发。压缩期间用户可能已经接管（新 send 或 Stop），
    // 两重守卫后不再续跑。
    void this.compactCapacityGap().then((ready) => {
      if (!ready || gen !== this.generation || this.streaming) return;
      void this.send('继续', [], label, true);
    });
  }

  /** A-P3：autoContinue 容量间隙的单次压缩尝试。
   *  返回 false 表示压缩已改写消息而回合被新请求取代——别再续跑。
   *  压缩失败不拦续跑：宁可带着旧窗口继续，也不让链静默断掉。 */
  private async compactCapacityGap(): Promise<boolean> {
    const agent = this.codingAgentRef;
    const ctx = agent?.getHarness().getContextEngine();
    if (!ctx?.suggestCompaction) return true;
    const transcriptMessages = this.messages;
    // 系统提示词用占位版：Harness.continueTurn 会用真提示词重装配，且
    // 预算只取决于消息体量；与 preCompactAfterLoad 同一取舍。
    const systemPrompt = BASE_SYSTEM_PROMPT(!!(this.effectiveWorkspace || this.workspace));
    const priorSummaries = transcriptMessages.filter((message) => message.role === 'system' && message.content.startsWith('Earlier conversation summary:'));
    const compactionInput: Message[] = [
      { role: 'system', content: systemPrompt },
      ...priorSummaries,
      ...transcriptMessages.filter((message) => message.role !== 'system'),
    ];
    const schedule = ctx.suggestCompaction(compactionInput);
    if (schedule.action !== 'compact-now') return true;
    try {
      // 绝对水位优先（2026-12-03）：排期按 provider 单位判（硬线是
      // max − hardMarginTokens），折回比例会在小窗口把那个决定丢掉。
      const compaction = schedule.triggerTokens > 0 && schedule.targetTokens > 0
        ? await ctx.compact(compactionInput, {
            softTokens: { trigger: schedule.triggerTokens, target: schedule.targetTokens },
          })
        : await ctx.compact(compactionInput, { soft: { trigger: schedule.trigger, target: schedule.target } });
      if (this.messages !== transcriptMessages) return false;
      this.preCompactedMessages = compaction.messages;
      this.preCompactSourceMessages = transcriptMessages;
      this.preCompactSessionId = this.sessionId;
      this.preCompactMessageCount = transcriptMessages.length;
      // 淘汰过历史（evictedMessages>0）就让分区指针全部失效——指针引用的
      // 全量拷贝可能正好在被淘汰的那段里。
      if (compaction.evictedMessages > 0) this.worldState.reset();
      if (compaction.messages !== compactionInput) {
        this.recordCompaction(schedule.reason, {
          evictedMessages: compaction.evictedMessages,
          netSavedTokens: compaction.netSavedTokens,
        });
      }
      return true;
    } catch {
      return true;
    }
  }

  /** 落盘的唯一入口：在飞深度计数 + 归零一拍回调（审计批 4① 评审 P2）。
   *  回收在写盘窗口内逐出会话，冷恢复会读到缺最后回合的旧快照——在飞就
   *  否决，落定补收。真实写盘在 doPersistSession。 */
  private async persistSession(
    messages: Message[],
    toolResults: Map<string, ToolExecMeta>,
    thinkingPhases: Array<{ text: string; assistantIndex: number }>,
    sessionId = this.sessionId,
    workspace = this.workspace,
    planPause = false,
    pauseAssessment?: IntentAssessment,
    taskAnalysisText = '',
    renderedAssistantTexts: string[] = [],
    artifacts: Array<{ path: string; op?: 'edit' | 'create' }> = [],
    visibleUserText = '',
    pathRepairs: PathRepair[] = [],
    artifactsDelivered = false,
    /** 回合中途检查点（TurnCheckpoint）标记：跳过变体账同步——中间态不是
     * 一个完整的回复版本，重新生成场景下入册只会推垃圾变体。 */
    checkpoint = false,
  ): Promise<void> {
    this.persistDepth += 1;
    // P1-1（2026-11-13 性能审计）埋点：快照重建+IPC 是 O(全部消息) 主线程活，
    // 大会话单次几十 ms——先量出真实分布再决定要不要 Worker 化（生产可关：
    // 该日志只在 DevTools 打开时可见，无性能影响面）。
    const persistStarted = performance.now();
    try {
      await this.doPersistSession(messages, toolResults, thinkingPhases, sessionId, workspace, planPause, pauseAssessment, taskAnalysisText, renderedAssistantTexts, artifacts, visibleUserText, pathRepairs, artifactsDelivered, checkpoint);
      if (import.meta.env.DEV) {
        const bytes = lastPersistedSnapshotBytes(sessionId);
        const elapsed = performance.now() - persistStarted;
        if (elapsed > 16) console.debug(`[perf] persistSession ${Math.round(elapsed)}ms snapshot≈${Math.round(bytes / 1024)}KB checkpoint=${checkpoint}`);
      }
    } finally {
      this.persistDepth -= 1;
      if (this.persistDepth === 0) this.persistSettledCb?.();
    }
  }

  private async doPersistSession(
    messages: Message[],
    toolResults: Map<string, ToolExecMeta>,
    thinkingPhases: Array<{ text: string; assistantIndex: number }>,
    sessionId = this.sessionId,
    workspace = this.workspace,
    planPause = false,
    pauseAssessment?: IntentAssessment,
    taskAnalysisText = '',
    renderedAssistantTexts: string[] = [],
    artifacts: Array<{ path: string; op?: 'edit' | 'create' }> = [],
    visibleUserText = '',
    /** 11.2 — path repairs this turn applied, so the transcript note survives a
     *  reload (the bubble shows the original words, modelContext the fixed
     *  text; the pairs are the only record of the difference). */
    pathRepairs: PathRepair[] = [],
    /** Only persist the artifact block when this turn genuinely delivered the
     * project (projectDelivered). Without this, an interrupted / unverified
     * turn writes its artifacts into the transcript and the directory/file
     * card wrongly reappears when the history session is replayed. */
    artifactsDelivered = false,
    /** 回合中途检查点（TurnCheckpoint）：跳过变体账同步——中间态不是完整
     * 的回复版本，重新生成场景下入册只会推垃圾变体。 */
    checkpoint = false,
  ) {
    if (messages.length <= 0) return;
    // 回复版本账随落盘同步（幂等）：重生成落定的新回复 / 暂停提交的中间态
    // 在这里追加入册，快照带走的账永远与将要写的消息一致。追加了新变体就
    // 喊宿主刷切换条（流式结束点 persist 还在飞，宿主不能只盯 streaming
    // 边沿）。检查点落盘（checkpoint）不入册。
    if (!checkpoint && this.syncTurnVariantsWithMessages(messages)) {
      this.onTurnVariantsChanged?.('regenerated');
    }
    await this.activePlanProgressPersistence?.flush();
    let assistantIndex = 0;
    let renderedAssistantIndex = 0;
    let analysisAttached = false;
    let planCardAttached = false;
    // A completed plan nulls activeComplexPlan, so
    // the cross-turn cursor alone would leave the finished plan with no
    // persisted state and the chat plan card would not survive a reload.
    // The final card snapshot (complete: true) stands in for the cursor so the
    // completed chat card can be restored; an in-progress plan keeps its cursor.
    const turnPlanState = this.activeComplexPlan
      ? { plan: this.activeComplexPlan, planNumber: this.activePlanNumber, todoNumber: this.activeTodoNumber, started: this.activePlanStarted }
      : this.activePlanCardSnapshot?.complete
        ? { plan: this.activePlanCardSnapshot.plan, planNumber: this.activePlanCardSnapshot.currentPlan, todoNumber: this.activePlanCardSnapshot.currentTodo, started: true, complete: true }
        : null;
    const latestUserIndex = messages.reduce((latest, message, index) => message.role === 'user' ? index : latest, -1);
    const lastAssistantIndex = messages.reduce((latest, message, index) => message.role === 'assistant' ? index : latest, -1);
    const canonicalMessages = messages.map((message, index) => {
      if (message.role !== 'assistant' || message.toolCalls?.length || index <= latestUserIndex) return message;
      const rendered = renderedAssistantTexts[renderedAssistantIndex++];
      return !message.content && rendered ? { ...message, content: rendered } : message;
    });
    const toolCallsById = new Map<string, { toolName: string; args: Record<string, unknown> }>();
    for (const message of messages) {
      if (message.role !== 'assistant') continue;
      for (const call of message.toolCalls ?? []) {
        let args: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(call.function.arguments);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
        } catch {}
        toolCallsById.set(call.id, { toolName: call.function.name, args });
      }
    }
    const transcriptDrafts: TranscriptDraft[] = canonicalMessages.flatMap((m, index): TranscriptDraft[] => {
      if (m.role === 'system') return [];
      const currentAssistantIndex = m.role === 'assistant' ? assistantIndex++ : -1;
      const phases = currentAssistantIndex >= 0
        ? thinkingPhases.filter(candidate => candidate.assistantIndex === currentAssistantIndex && candidate.text)
        : [];
      const isCurrentTurnAssistant = m.role === 'assistant' && index > latestUserIndex;
      const analysis = isCurrentTurnAssistant && !analysisAttached && taskAnalysisText
        ? (analysisAttached = true, taskAnalysisText)
        : undefined;
      const isPauseMessage = planPause && m.role === 'assistant' && index === messages.length - 1;
      // The plan card lives between the preflight analysis and the engine's
      // reasoning, so persist it on the same (first) assistant entry of this
      // turn that carries the analysis.
      const planCard = isCurrentTurnAssistant && !planCardAttached && this.activePlanCardSnapshot
        ? (planCardAttached = true, this.activePlanCardSnapshot)
        : undefined;
      const storedToolCall = m.toolCallId ? toolCallsById.get(m.toolCallId) : undefined;
      const recordedToolExec = m.role === 'tool' && m.toolCallId
        ? (() => {
            const existing = toolResults.get(m.toolCallId);
            if (existing) {
              return {
                ...existing,
                toolName: existing.toolName || m.toolName || storedToolCall?.toolName || 'tool',
                args: existing.args ?? storedToolCall?.args,
                resultText: existing.resultText ?? this.toolRowRenderText(m.toolCallId, m.content),
              };
            }
            return {
              toolName: m.toolName || storedToolCall?.toolName || 'tool',
              success: !/^Error:\s/i.test(m.content),
              duration: 0,
              args: storedToolCall?.args,
              // 缺口②（修推断2）：被剔除的委派工具行 content 是墓碑——落盘绝不
              // 回落墓碑，取专门留底（见 toolRowRenderText），渲染通道保持原样。
              resultText: this.toolRowRenderText(m.toolCallId, m.content),
            } satisfies ToolExecMeta;
          })()
        : undefined;
      const planState = index === messages.length - 1 && turnPlanState
        ? turnPlanState
        : m === messages[messages.length - 1] ? null : undefined;
      return [{
        message: m,
        modelMessageIndex: index,
        content: m.role === 'user' && index === latestUserIndex && visibleUserText ? visibleUserText : m.content,
        pathRepairs: m.role === 'user' && index === latestUserIndex && pathRepairs.length > 0 ? pathRepairs : undefined,
        images: m.images,
        attachments: m.attachments,
        analysis,
        artifacts: m.role === 'assistant' && index === lastAssistantIndex && artifactsDelivered && artifacts.length > 0 ? artifacts : undefined,
        thinkingPhases: phases.length > 0 ? phases : undefined,
        toolExec: recordedToolExec,
        isPlanPause: isPauseMessage || undefined,
        assessment: isPauseMessage ? pauseAssessment : undefined,
        planState,
        planCard,
      }];
    });
    // Merge with the previously saved transcript before writing: in-memory
    // messages never carry stored-only fields (analysis, thinking phases,
    // display snapshot), so a plain rebuild would wipe the preflight analysis
    // and reasoning trace of every earlier turn on the next persist — the
    // "analysis shows live but disappears from history" bug. Load the last
    // saved session and carry those fields over by message position.
    const progressSnapshot = this.activePlanProgress?.getSnapshot()
      ?? (turnPlanState
        ? {
            plan: turnPlanState.plan,
            currentPlan: turnPlanState.complete ? turnPlanState.plan.steps.length + 1 : turnPlanState.planNumber,
            currentTodo: turnPlanState.todoNumber,
            status: turnPlanState.complete ? 'complete' as const : turnPlanState.started ? 'active' as const : 'waiting' as const,
          }
        : null);
    const nextSnapshotV2 = createSessionSnapshot(canonicalMessages, transcriptDrafts, {
      planProgress: progressSnapshot,
      planState: turnPlanState,
    }, this.statusLines, lastSavedTranscript(sessionId));
    const events = nextSnapshotV2.events;
    const nextSnapshot: SessionSnapshot = {
      version: 3,
      modelContext: nextSnapshotV2.modelContext,
      // A1（S1-4）fold 标记：本快照已含日志中 ts ≤ 此值的 turn_messages。
      ...(this.logFoldedThrough !== undefined ? { foldedThrough: this.logFoldedThrough } : {}),
      events,
      transcript: nextSnapshotV2.transcript,
      uiState: {
        ...nextSnapshotV2.uiState,
        agentActivities: this.agentActivities.length > 0 ? this.agentActivities.map((activity) => ({ ...activity })) : undefined,
        paused: this.sessionEndedPaused || undefined,
        // 会话账本随快照走（第 4 期）：空账写 undefined 不留字段，快照不膨胀。
        sessionLedger: this.sessionLedger.asked.length + this.sessionLedger.done.length + this.sessionLedger.plans.length > 0
          ? this.sessionLedger
          : undefined,
        // E6（第 3 期最小核心）：待办队列与押账插话随快照走——重启不再丢
        // 排队的话。空账写 undefined 不留字段，快照不膨胀。
        pendingQueue: this.roundClose.queueView().length > 0 || this.roundClose.hasHeldInsert()
          ? this.roundClose.snapshot()
          : undefined,
        // 缺口②机械排除（第 6 期）：已离场支的 callId 随快照走——reload 后
        // 装配侧据此继续剔除（否则通道③/④的残留复活）。空账写 undefined。
        strippedBranchIds: this.strippedBranchIds.size > 0 ? [...this.strippedBranchIds] : undefined,
        strippedBranchTopics: this.strippedBranchTopics.length > 0 ? [...this.strippedBranchTopics] : undefined,
        // 回复版本账随快照走；空组写 undefined 不留字段，快照不膨胀。
        turnVariants: this.turnVariants ?? undefined,
      },
    };
    // 会话级模型覆盖（2026-11-06）：生效模型随存档走（重启后模型跟会话回来）。
    // 只在真有覆盖时传值——undefined 让 Rust 侧保留旧档值，未覆盖的会话
    // 存档保持空（读全局默认），改全局默认不影响已有会话的「未覆盖」语义。
    const modelOverride = this.readWindowModelOverride();
    await saveSession(sessionId, nextSnapshot, workspace, modelOverride?.model, modelOverride?.provider);
  }

  /** Cancel a queued idle pre-compaction pass before a new user turn. */
    private cancelBackgroundPreCompaction(): void {
      this.cancelPreCompaction?.();
      this.cancelPreCompaction = null;
    }

    /**
     * Background context pre-compaction (see the preCompactedMessages field):
     * run ContextEngine.trim — whose LLM summarization is the dominant pre-send
     * cost in long sessions — only during a browser idle slot after a completed
     * turn. The pending slot is cancellable when the user sends again, and the
     * result is cached only while the generation and message state still match.
     */
    private preCompactInBackground(
      systemPrompt: string,
      msgs: Message[],
      gen: number,
      agent: CodingAgent,
      transcriptMessages: Message[] = this.messages,
    ): void {
      const ctx = agent.getHarness().getContextEngine();
      if (!ctx) return;
      this.scheduleBackgroundPreCompaction(ctx, systemPrompt, msgs, gen, transcriptMessages, true);
    }

    /**
     * ⑥ 首回复延迟：载入会话时的后台预压实。刚恢复的长会话若不这样做，首次
     * 发送就要在关键路径上同步跑 trim + LLM 摘要（摘要最长 60s）。要点：
     * - 引擎与适配器经工厂惰性构建（idle 守卫全过之后才执行）；预算内的会话
     *   被廉价估算直接豁免，一次适配器都不建；
     * - 系统提示词用占位版本——Harness.continueTurn 会把 messages[0] 换成
     *   真系统提示词，且 pickHistoryMessages 按 身份+条数 校验缓存窗口；
     * - overBudget 静默：与今天发送期内联 trim 的行为一致（Harness 无 toast）。
     */
    private preCompactAfterLoad(): void {
      if (this.streaming || this.messages.length === 0) return;
      const transcriptMessages = this.messages;
      const cfg = this.resolvedGuiConfig(loadConfig());
      const available = resolvePromptBudget(promptBudgetForProvider(cfg?.customProviders, cfg?.provider, cfg?.model, cfg?.providerOverrides, cfg?.capabilityProbes)).availableInputTokens;
      const maxTokens = contextBudgetForMode('work', available);
      const placeholderSystem = BASE_SYSTEM_PROMPT(!!(this.effectiveWorkspace || this.workspace));
      const priorSummaries = transcriptMessages.filter((message) => message.role === 'system' && message.content.startsWith('Earlier conversation summary:'));
      const compactionInput: Message[] = [
        { role: 'system', content: placeholderSystem },
        ...priorSummaries,
        ...transcriptMessages.filter((message) => message.role !== 'system'),
      ];
      // 廉价闸：窗口明显放得下（给工具 schema + 真提示词增量留足半个预算）时，
      // 发送期 trim 本来就是 no-op，整条链路（含适配器构建）直接跳过。
      // 估算走 ContextEngine 的同一出处——工具参数是线上载荷的一部分，
      // 只数正文会在这里错误豁免长任务会话的预压缩。
      //
      // 5MB 级输入上 estimateTokens 的逐字符扫描本身就是一次长任务（实测
      // 108ms）。先用字符数下界短路：tokens ≥ contentChars/4（CJK 更密），
      // 下界已越过半预算时无需再扫全文；下界不足才走精确估算，行为不变。
      const inputChars = compactionInput.reduce((total, message) => total + (message.content?.length ?? 0), 0);
      if (inputChars / 4 < maxTokens / 2 && estimateTokens(compactionInput) < maxTokens / 2) return;
      this.scheduleBackgroundPreCompaction(
        () => new ContextEngine({
          maxMessages: 20,
          maxTokens,
          llm: createLLMAdapter(cfg),
          rehydration: this.contextRehydration(),
          cacheWindowKey: this.sessionId,
          onSummaryUsage: (usage) => this.recordAuxUsage('compaction', usage),
        }),
        placeholderSystem,
        transcriptMessages,
        this.generation,
        transcriptMessages,
        false,
      );
    }

    /** 主动压缩发生过才提醒，且在冷却窗内不重复念——否则长会话坐在阈值上方
     *  时，这句话每个回合都要念一遍。 */
    private shouldNotifyPreemptiveCompaction(): boolean {
      const now = Date.now();
      if (now - this.lastPreemptiveCompactToastAt < PREEMPTIVE_COMPACT_TOAST_COOLDOWN_MS) return false;
      this.lastPreemptiveCompactToastAt = now;
      return true;
    }

    /**
     * Shared idle-slot scheduler behind both pre-compaction entry points. The
     * engine is either the live harness one (post-turn) or lazily built for a
     * freshly loaded transcript (preCompactAfterLoad); guards, double-yield
     * and the cache write are identical.
     */
    private scheduleBackgroundPreCompaction(
      ctxOrFactory: ContextEngine | (() => ContextEngine | null),
      systemPrompt: string,
      msgs: Message[],
      gen: number,
      transcriptMessages: Message[],
      notifyOverBudget: boolean,
    ): void {
      this.cancelBackgroundPreCompaction();
      let cancelled = false;
      const run = (): void => {
        this.cancelPreCompaction = null;
        if (cancelled || gen !== this.generation || this.messages !== transcriptMessages || this.streaming) return;
        void (async () => {
          try {
            if (cancelled || gen !== this.generation || this.messages !== transcriptMessages || this.streaming) return;
            // Even an idle callback can be followed immediately by a user
            // input task. Yield once more so cancellation gets a chance to run
            // before ContextEngine.trim begins its synchronous transcript scan.
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
            if (cancelled || gen !== this.generation || this.messages !== transcriptMessages || this.streaming) return;
            const ctx = typeof ctxOrFactory === 'function' ? ctxOrFactory() : ctxOrFactory;
            if (!ctx) return;
            const priorSummaries = msgs.filter((message) => message.role === 'system' && message.content.startsWith('Earlier conversation summary:'));
            const compactionInput: Message[] = [
              { role: 'system', content: systemPrompt },
              ...priorSummaries,
              ...msgs.filter((message) => message.role !== 'system'),
            ];
            // 软阈值主动压缩（2026-10-20）：闲时预压缩此前调 compact() 不带
            // force——窗口在 50%~100% 之间时它整个是 no-op，永远等撞墙
            // （provider 拒超长 / 发送期同步 trim）才开始压。给了 soft 档，
            // 窗口过 85% 就在 idle 槽 shed 到 70%，撞墙这件事从关键路径上消失。
            // A-P2：闲时槽也过缓存窗口排期。连续命中时压一次会把整段前缀打掉，
            // 推迟到缓存自然断掉再压更便宜；defer 时这一槽直接跳过（下一槽会
            // 重新问，冷却/命中序列由 ContextEngine 自己记）。
            const schedule = ctx.suggestCompaction?.(compactionInput);
            if (schedule?.action === 'defer') return;
            // 绝对水位优先（2026-12-03）：同发送前执行器与 CLI idle 槽，
            // 排期按 provider 单位判（硬线是 max − hardMarginTokens），
            // 这里自己折回 85/70 会在小窗口里白等那一槽；max 未知
            // （triggerTokens=0）才退回旧值。
            const compaction = await ctx.compact(
              compactionInput,
              schedule && schedule.triggerTokens > 0 && schedule.targetTokens > 0
                ? { softTokens: { trigger: schedule.triggerTokens, target: schedule.targetTokens } }
                : { soft: { trigger: IDLE_PRECOMPACT_SOFT_TRIGGER, target: IDLE_PRECOMPACT_SOFT_TARGET } },
            );
            const trimmed = compaction.messages;
            if (gen === this.generation && this.messages === transcriptMessages) {
              if (compaction.overBudget && notifyOverBudget) {
                showToast(t(compaction.oversizedNewestGroup ? 'context.compact.overBudget' : 'context.compact.contextOverBudget'));
              } else if (notifyOverBudget && compaction.evictedMessages > 0 && this.shouldNotifyPreemptiveCompaction()) {
                showToast(t('context.compact.preemptive'));
              }
              this.preCompactedMessages = trimmed;
              this.preCompactSourceMessages = transcriptMessages;
              this.preCompactSessionId = this.sessionId;
              this.preCompactMessageCount = transcriptMessages.length;
              // 淘汰过历史（evictedMessages>0）就让分区指针全部失效——
              // 指针引用的全量拷贝可能正好在被淘汰的那段里。
              if (compaction.evictedMessages > 0) this.worldState.reset();
              // idle 预压缩不走引擎的 ContextCompactRetry，改动同样要计数。
              if (compaction.messages !== compactionInput) {
                this.recordCompaction(schedule?.reason ?? 'idle', {
                  evictedMessages: compaction.evictedMessages,
                  netSavedTokens: compaction.netSavedTokens,
                });
              }
            }
          } catch {
            // Background pre-compaction must never break the session.
          }
        })();
      };
      const browserWindow = typeof window !== 'undefined'
        ? window as unknown as {
            requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
            cancelIdleCallback?: (id: number) => void;
          }
        : undefined;
      if (browserWindow?.requestIdleCallback) {
        const id = browserWindow.requestIdleCallback(run, { timeout: 1500 });
        this.cancelPreCompaction = () => {
          cancelled = true;
          browserWindow.cancelIdleCallback?.(id);
        };
      } else {
        const timer = setTimeout(run, 1000);
        this.cancelPreCompaction = () => {
          cancelled = true;
          clearTimeout(timer);
        };
      }
    }

  private addBubble(role: 'user' | 'assistant', content: string, images: MessageImage[] = []): HTMLDivElement {
    const wrapper = document.createElement('div');
    wrapper.className = `bubble-row ${role}`;
    const label = document.createElement('span');
    label.className = 'bubble-label';
    label.textContent = role === 'user' ? 'You' : 'pure';
    wrapper.appendChild(label);
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    // Assistant bubbles start empty: they get markdown-rendered at the
    // `Completed` event (see send()); user bubbles stay as raw escaped text
    // and gain the double-click select-all shortcut.
    if (role === 'user') {
      bubble.textContent = content;
      renderUserImageAttachments(bubble, images);
      bindUserBubbleSelectAll(bubble);
    } else {
      bindAssistantBubbleCopy(bubble);
    }
    wrapper.appendChild(bubble);
    this.appendToTranscript(wrapper);
    return bubble;
  }

  /**
   * Append a system status bubble to the transcript. `pending` pulses in
   * accent (in-progress); `isError` renders the full-width danger row. `kind`
   * adds a tonal highlight for result-bearing messages so key moments (root
   * cause found, a bug discovered, verification all-green) are noticed at a
   * glance instead of blending into neutral notices:
   *  - 'success' → green: verification passed, a step completed cleanly
   *  - 'warn'    → amber: a defect/bug found, degraded mode, needs attention
   *  - 'info'    → accent: root-cause / probe findings, contract established
   */
  /** Host-facing: leave a status line in the visible transcript for something
   *  the host did around the engine. A held (scheduled) input needs it most —
   *  the composer is already cleared, so with no trace the message reads as
   *  dropped, and the status line is what quotes it back. */
  notifyStatus(text: string): void {
    this.addStatusBubble(text, false, false, 'info');
  }

  /** 状态叙述行的账（2026-09-27 一致性定调：切回历史会话要与实际对话一模一样）。
   * 这些行过去只进 DOM，回放里整段消失；现在随快照持久化、按锚点拼回事件流。 */
  private statusLines: StatusLineRecord[] = [];
  /** 按行（wrapper）索引账面记录：所有改动点手里都拿得到行——气泡方
   * （settleAck/modeBubble/蒸馏收尾）走 parentElement 解析，行方（收尾扫除）
   * 直接命中，不依赖 querySelector。 */
  private statusRecords = new WeakMap<HTMLElement, StatusLineRecord>();

  /** 规划叙述的押账（2026-09-27 时序修正）：planByThinking 想出来的思考发生
   * 在用户请求之后，canonical 里必须排在请求后面。它不再直接 push（那会把
   * 顺序打成 [思考, 请求]，回放就成了“先思考后提问”），先押在这里，等回合
   * 的用户消息落进转录（完成/中断合并、暂停提交）时插到它后面。
   * takePendingPlanNarration 取走即清，插入点各自消费一次。 */
  private pendingPlanNarration: string | null = null;

  private takePendingPlanNarration(): Message | undefined {
    const narration = this.pendingPlanNarration;
    this.pendingPlanNarration = null;
    return narration ? { role: 'assistant', content: narration } : undefined;
  }

  /** 思考窗吸收的寄存器（窗开关、暂存、在飞把手、重启请求、叙述尾、攒批
   * 寄存器）已迁 InterjectOrchestrator（S2 第六刀）：吸收分支的置位面与
   * send() 的重启循环经窄 API（openPreflightWindow/beginPreflightThought/
   * take… 等）对接。并账消费（splice 语义）在这里：取走的补充并进请求正文。
   * 插入点 P3（思考窗补充，契约见 interjectionPort.ts）。 */
  private applyPreflightSupplements(userText: string, userImages: MessageImage[]): string {
    const taken = this.interjectOrchestrator.takePreflightSupplements();
    if (taken.length === 0) return userText;
    for (const supplement of taken) userImages.push(...supplement.images);
    const block = taken.map((s) => `【你在思考时补充】${s.text}`).join('\n');
    return `${userText}\n\n${block}`;
  }

  private anchorIndex(): number {
    // 流式回合里，本回合的用户消息还没入账（收尾才 merge 进 this.messages），
    // 它将占的正是 messages.length 这个下标——插话收执、预检播报这些行跟着
    // 它走，回放才落在用户输入后面（实况里它们就长在用户气泡之后）。旧算法
    // 一律 length - 1：开局第一回合 messages 为空时给 -1，flushStatuses(-1)
    // 把行拼到整段会话最顶上，压在第一条用户输入前面（2026-09-29 用户报：
    // 开局插话改前提，收执标签占了历史会话第一行）。空闲时尾行就是最后一条
    // 已入账消息；空会话钳到 0（下一条消息之后，别再产生 -1 锚）。
    const next = this.streaming ? this.messages.length : this.messages.length - 1;
    return Math.max(0, next);
  }

  private patchStatusRecord(record: StatusLineRecord | undefined, patch: Partial<Omit<StatusLineRecord, 'afterIndex'>>): void {
    if (!record) return;
    if (patch.text !== undefined) record.text = patch.text;
    if (patch.pending !== undefined) record.pending = patch.pending || undefined;
    if (patch.error !== undefined) record.error = patch.error || undefined;
    if (patch.kind !== undefined) record.kind = patch.kind;
  }

  /** 状态行变了（settleAck 终稿、修复轮次、成败收尾），账上的记录跟着改——
   * 不然回放的是出生时的草稿文本，不是用户实际看到的终稿。 */
  private patchStatusLine(bubble: HTMLElement | null, patch: Partial<Omit<StatusLineRecord, 'afterIndex'>>): void {
    const row = bubble?.parentElement;
    this.patchStatusRecord(row ? this.statusRecords.get(row) : undefined, patch);
  }

  private removeStatusRow(row: HTMLElement | null): void {
    if (!row) return;
    const record = this.statusRecords.get(row);
    if (!record) return;
    const i = this.statusLines.indexOf(record);
    if (i >= 0) this.statusLines.splice(i, 1);
  }

  /** 状态行被从转写里摘掉（ack 终稿顶替、modeBubble 让位计划卡），账上的
   * 记录同步销账——回放不复活用户已经看着它消失的行。 */
  private removeStatusLine(bubble: HTMLElement | null): void {
    this.removeStatusRow(bubble?.parentElement ?? null);
  }

  private addStatusBubble(
    text: string,
    pending = false,
    isError = false,
    kind: 'success' | 'warn' | 'info' | undefined = undefined,
  ): HTMLElement {
    const { row, bubble } = buildStatusRow(text, { pending, error: isError, kind });
    this.appendToTranscript(row);
    const record: StatusLineRecord = {
      afterIndex: this.anchorIndex(),
      text,
      ...(pending ? { pending: true } : {}),
      ...(isError ? { error: true } : {}),
      ...(kind ? { kind } : {}),
    };
    this.statusLines.push(record);
    this.statusRecords.set(row, record);
    return bubble;
  }

  /** 会话内模型切换的状态行披露 + 「恢复」按钮（2026-12-24 审计 backlog）：
   *  用户不知道这个会话换了模型时，至少有一条在对话里可回看的明说；点恢复
   *  把本会话覆盖写回切换前的 provider/model。它是瞬态行：只活 4 秒，不随
   *  statusLines 落盘/回放（2026-12-26 审计）。提示只起提醒作用，同供应商
   *  切换只列模型名，跨供应商才带供应商前缀，避免一长串名字。 */
  private showModelSwitchNotice(sw: ModelSwitch): void {
    const cfg = loadConfig();
    const providerChanged = sw.from.provider !== sw.to.provider;
    const label = (id: ModelIdentity) => providerChanged
      ? `${customProviderLabel(cfg?.customProviders, id.provider, cfg?.providerOverrides)} · ${id.model}`
      : id.model;
    const text = t('chat.modelSwitched', '模型已切换：{from} → {to}')
      .replace('{from}', label(sw.from))
      .replace('{to}', label(sw.to));
    const bubble = this.addStatusBubble(text, false, false, 'info');
    const noticeRecord = bubble.parentElement ? this.statusRecords.get(bubble.parentElement) : undefined;
    if (noticeRecord) noticeRecord.transient = true;
    if (!this.applySessionModel || typeof document === 'undefined') return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'model-restore-btn';
    button.textContent = t('chat.modelRestore', '恢复 {model}').replace('{model}', sw.from.model);
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      if (button.disabled) return;
      button.disabled = true;
      button.textContent = t('chat.modelRestored', '已恢复：{model}').replace('{model}', sw.from.model);
      // 基准跟着回到切换前：否则恢复后的下一回合会再报一次同义的「切换」。
      this.lastSentModel = { ...sw.from };
      this.applySessionModel?.(sw.from.provider, sw.from.model);
    });
    bubble.appendChild(document.createTextNode(' '));
    bubble.appendChild(button);
    // 4s 后淡出退场（用户要求：消失要带动效）。点恢复的窗口就在这几秒内，
    // 之后这条提醒不再占对话空间；先播淡出、再摘 DOM 并销账
    // （removeStatusLine 只销账不摘字），回放不复活。偏好减弱动效时直接摘掉。
    setTimeout(() => {
      const row = bubble.parentElement;
      const reduce = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      if (!row || reduce) {
        row?.remove();
        this.removeStatusLine(bubble);
        return;
      }
      row.classList.add('status-row-fade-out');
      setTimeout(() => {
        row.remove();
        this.removeStatusLine(bubble);
      }, STATUS_ROW_FADE_MS);
    }, MODEL_SWITCH_NOTICE_MS);
  }

  // Fallback tool-result status bubble (no live tool row existed for this
  // call): render the tool name highlighted, matching .tool-row-name.
  private addToolStatusBubble(toolName: string, status: string, duration: number) {
    const wrapper = document.createElement('div');
    wrapper.className = 'bubble-row status';
    const bubble = document.createElement('div');
    bubble.className = 'bubble status';
    bubble.appendChild(document.createTextNode('🔧 '));
    const name = document.createElement('span');
    name.className = 'tool-name';
    name.textContent = toolName;
    bubble.appendChild(name);
    bubble.appendChild(document.createTextNode(`: ${status} (${duration}ms)`));
    // Same path-linkification as addStatusBubble (tool names are identifiers,
    // but path-shaped text must stay clickable for parity).
    linkifyPaths(bubble);
    wrapper.appendChild(bubble);
    this.appendToTranscript(wrapper);
  }

  private addToolRow(toolName: string, args: Record<string, unknown>, parent: HTMLElement): ToolRowHandle {
    const row = createToolRow(toolName, args);
    parent.appendChild(row.el);
    this.scrollUi();
    return row;
  }

  private setStreaming(v: boolean) {
    this.streaming = v;
    // 流式 UI 回调是宿主回调，抛错不得带走收尾链（落定后的 persistSession、
    // finally 里的 ownsTurn 清理都排在它后面）。2026-12-24 复测判例：界面停在
    // 「正在生成…」时最容易怀疑的就是这里打断了收尾；兜住并进错误台账，界面
    // 由 main.ts 的对账巡检拉回。
    try {
      this.onStreamingChange?.(v);
    } catch (err) {
      console.error('[turn] streaming UI callback failed:', err);
      recordGuiLedgerEntry({
        kind: 'error',
        message: `streaming UI callback failed (streaming=${v}): ${err instanceof Error ? err.message : String(err)}`,
        stack: err instanceof Error ? err.stack : undefined,
      });
    }
    // 空闲即扫除（2026-09-27 排队事故的第三层）：落到 false 是"回合结束"的
    // 权威时刻——以前只有 send() finally 末尾一处 scheduleDeferred，任何一段
    // 收尾代码先抛了（或被上位的 try 提前带走），排队任务的派发定时器就永远
    // 不再装上，队列卡挂在屏上、活再也没人做。这里兜底：所有置 false 的路
    // （正常收尾、被接管、测试、未来新路径）统一触发一次扫除；dispatch/
    // schedule 自身幂等，与 finally 里的那次重复无害。
    if (!v) this.roundClose.scheduleDispatch();
  }
}

// ── Multi-session chat manager ──
// Pure supports several concurrent conversations. Each session owns a
// ChatController + its own .session-transcript host inside the shared #chat
// scroll box, so switching to another session NEVER cancels the previous one:
// its engine loop keeps running and streaming into its (hidden) host, its
// state keeps persisting under its own session id, and switching back
// re-attaches exactly the live state it was left in — mid-search, mid-plan,
// or already finished with results — instead of rebuilding from disk.
// The facade below forwards the app-shell calls to the CURRENT (visible)
// controller, so main.ts / sessionSidebar.ts keep their existing call shapes.

export interface OpenSessionResult {
  /** Controller owning the requested session (existing live or freshly made). */
  controller: ChatController;
  /** Its .session-transcript host inside #chat (the DOM restore target). */
  host: HTMLElement;
  /** True when the session was already open and running in this app instance. */
  warm: boolean;
}

// ── Live-session registry (sidebar running dots) ──
// Sessions whose controller is currently streaming, regardless of whether
// they are the visible conversation. The sidebar reads this to pulse a dot
// on cards whose session is still working in the background.
const runningSessionIds = new Set<string>();
const runningSessionsListeners = new Set<() => void>();

/** 广播 running 集合可能变了：流态起落之外，收尾派发空手而归（RoundClosePlane
 *  onDispatchIdle）也是一次集合变更——pending 活的静默排空（如已照办的折入
 *  账清账）没有流态事件，不补这一拍，合并口径的订阅者就永远等不到收尾边界。 */
function notifyRunningSessionsChanged(): void {
  runningSessionsListeners.forEach((cb) => cb());
}

/** An input the user asked to run at a named moment. */
export interface TimedInputRequest {
  text: string;
  images: MessageImage[];
  displayText: string;
  /** Absolute epoch ms. */
  at: number;
  /** The user's own words for the time, for echoing back. */
  timingText?: string;
}

/**
 * Host hook for input-level time semantics: `main.ts` owns the durable task
 * queue (it survives a reload and re-arms its timer), so the queue is the only
 * place a "下午三点再跑" can actually wait. A module-level sink rather than a
 * per-session field because the queue it feeds is per-APP, while the decision
 * to hold is taken inside whichever session's chat the input arrived on.
 *
 * Returning false means nobody can hold it (CLI, tests, a host without a
 * queue) — the caller then keeps the words in its own in-memory lane rather
 * than dropping them.
 */
let timedInputSink: ((request: TimedInputRequest) => boolean) | null = null;

export function setTimedInputSink(sink: ((request: TimedInputRequest) => boolean) | null): void {
  timedInputSink = sink;
}

/** True when `sessionId` has a live controller that is streaming right now. */
export function isSessionRunning(sessionId: string): boolean {
  return runningSessionIds.has(sessionId);
}

/** Snapshot of every currently-streaming session id (roadmap 4.3): the
 * parallel-task cards enumerate the set to build one card per background
 * session — a boolean probe alone cannot discover who is running. */
export function runningSessionIdList(): string[] {
  return [...runningSessionIds];
}

/** Subscribe to running-set changes (session started/finished streaming).
 * Returns an unsubscribe function. */
export function onRunningSessionsChanged(cb: () => void): () => void {
  runningSessionsListeners.add(cb);
  return () => {
    runningSessionsListeners.delete(cb);
  };
}

/** 状态叙述行的统一 DOM 形状：实时入账（addStatusBubble）与回放重放
 * （renderSessionMessages）都从这里长出来——两条路一张脸，回放才像实况。 */
export function buildStatusRow(
  text: string,
  opts: { pending?: boolean; error?: boolean; kind?: 'success' | 'warn' | 'info' } = {},
): { row: HTMLElement; bubble: HTMLElement } {
  const row = document.createElement('div');
  row.className = 'bubble-row status';
  if (opts.pending) row.classList.add('pending');
  if (opts.error) row.classList.add('error');
  const bubble = document.createElement('div');
  bubble.className = 'bubble status';
  if (opts.error) bubble.classList.add('error');
  if (opts.kind) bubble.classList.add(`hl-${opts.kind}`);
  bubble.textContent = text;
  linkifyPaths(bubble);
  row.appendChild(bubble);
  return { row, bubble };
}

/** 冷会话在册上限（审计批 4①）：controllers/hosts 曾只进不出——keepRunning
 *  跳过的会话流结束无人清扫、侧栏点过的全程常驻，每个隐会话连转写 DOM 带
 *  消息账本一挂几十 MB，长跑实例攒到数百 MB。上限内的照旧暖开；超限才逐
 *  最旧冷者。 */
const MAX_WARM_SESSIONS = 6;

export class SessionChatManager {
  private controllers = new Map<string, ChatController>();
  private hosts = new Map<string, HTMLElement>();
  private currentSessionId = '';
  private current: ChatController | null = null;
  private currentHost: HTMLElement | null = null;
  private nextSessionSeq = 1;
  /** 会话级模型覆盖（2026-11-06 多窗口各自选模型）：模型跟会话存档走——窗口
   *  是视图、会话是实体，重启后模型随会话回来（session.json 的 model/provider
   *  字段，恢复链 adoptSessionModel 直写本表）。config.json 的 model 仍是全局
   *  默认（新窗口初值 / agent 可改）；无覆盖的会话行为与旧版完全一致。
   *  真机判例（2026-11-06 复验二打回）：选择不能只挂 currentSessionId——它随
   *  「新对话」/landing 懒创建随时换新 id，挂在旧 id 上的选择不会跟到新会话，
   *  新会话悄悄回退全局（等于按最后写盘的全局值执行，正是用户看到的串线）。
   *  所以兜底层是窗口级常驻 lastChoice（只进不出）：会话表优先，查不到落到
   *  「本窗口最近一次选择」——用户直觉是「我在这个窗口选了 glm，接下来都用
   *  glm」，新开对话照旧继承。 */
  private sessionModels = new Map<string, { provider: string; model: string }>();
  /** 本窗口最近一次显式选择的模型（跨会话常驻，不落盘——重启归零，靠存档
   *  回填已有会话；全新会话无存档时以它兜底而非全局）。 */
  private lastChoice: { provider: string; model: string } | null = null;

  /** 选模型时由选择器调用：当前会话立即生效（钉进会话表），本窗口后续新
   *  会话也以它兜底（lastChoice 常驻）。 */
  setActiveSessionModel(provider: string, model: string): void {
    const value = { provider, model };
    this.lastChoice = value;
    if (this.currentSessionId) this.sessionModels.set(this.currentSessionId, value);
  }

  /** 某会话的生效覆盖：会话表优先，回退窗口最近选择（null = 走全局默认）。 */
  sessionModelFor(sessionId: string): { provider: string; model: string } | null {
    return this.sessionModels.get(sessionId) ?? this.lastChoice;
  }

  /** 当前会话的生效覆盖（main.ts 显示链/预热读）：null = 未覆盖，显示全局默认。 */
  activeSessionModel(): { provider: string; model: string } | null {
    return this.sessionModelFor(this.currentSessionId);
  }

  /** 恢复链：从 session.json 读回的 model/provider 直写会话表——重启后模型
   *  跟会话回来。字段不全（老档/未覆盖）时不落表，走窗口兜底/全局默认。 */
  adoptSessionModel(sessionId: string, provider: string, model: string): void {
    if (!sessionId || !provider || !model) return;
    this.sessionModels.set(sessionId, { provider, model });
  }

  /** 首发定型（复验三串线根治）：会话首次发送且无任何覆盖时,把当时生效的
   *  模型钉进会话表。幂等——表里已有条目（显式选择/上次定型/存档回填）绝不
   *  覆盖：定型一次,之后全局怎么变都不影响本会话。 */
  private pinSessionModelIfUnset(sessionId: string, provider: string, model: string): void {
    if (!sessionId || !provider || !model) return;
    if (this.sessionModels.has(sessionId)) return;
    this.sessionModels.set(sessionId, { provider, model });
  }
  /** 冷会话回收的否决钩子（main 注册）：返回 true = 队列仍在此会话上有
   *  在册/在跑任务，逐出会搁浅它们（controllerFor 返 null 即挂起）。 */
  private reapGuard: ((sessionId: string) => boolean) | null = null;

  private streamingCb?: (streaming: boolean) => void;
  private statsCb?: (stats: SessionStats) => void;
  private snapshotCb?: (available: boolean) => void;
  private restoreDraftCb?: (text: string) => void;
  private activeSessionCb?: (sessionId: string) => void;
  private turnVariantsCb?: (reason: 'regenerated' | 'switched') => void;
  private modelChangedCb?: (provider: string, model: string) => void;

  /** 会话内模型切换披露的「恢复」落地后通知宿主刷新选择器/侧栏/toast。 */
  onSessionModelChanged(fn: (provider: string, model: string) => void): void {
    this.modelChangedCb = fn;
  }

  /** Register the reap veto (taskQueue ownership check). */
  onReapGuard(fn: (sessionId: string) => boolean): void {
    this.reapGuard = fn;
  }

  private container(): HTMLElement {
    return document.getElementById('chat')!;
  }

  private createSessionHost(sessionId: string): HTMLElement {
    const host = document.createElement('div');
    host.className = 'session-transcript';
    host.dataset.sessionId = sessionId;
    host.hidden = true;
    this.container().appendChild(host);
    return host;
  }

  private wireController(controller: ChatController, sessionId: string): void {
    controller.onStreamingStateChange((streaming) => {
      // Track EVERY session's streaming state for the sidebar's running dots —
      // background sessions keep working while another one is visible.
      const changed = streaming ? !runningSessionIds.has(sessionId) : runningSessionIds.has(sessionId);
      if (streaming) runningSessionIds.add(sessionId);
      else runningSessionIds.delete(sessionId);
      if (changed) notifyRunningSessionsChanged();
      // 开跑即点亮（2026-09-26 用户反馈）：从 landing/新对话发出的第一回合
      // 不经过任何 makeActive——侧栏的选中态还停在 null，任务卡片冒进列表
      // 却没有选中态。可见会话一开跑就把高亮钉到它身上；后台会话开跑不抢
      // 焦点（可见会话的高亮不动）。
      if (streaming && controller === this.current) this.activeSessionCb?.(sessionId);
      // Only the visible conversation drives the shared streaming UI.
      if (controller === this.current) this.streamingCb?.(streaming);
      // 收口审计批 4① 的正洞：keepRunning 留下的后台会话流一结束就是冷账，
      // 此刻正是它该被清扫的点——不扫就永远挂在 controllers/hosts 上。
      if (!streaming) this.reapColdSessions();
    });
    // 写盘落定的一拍补收（评审 P2）：流结束点写盘还在飞，此刻逐出会让
    // 切回的用户冷恢复到旧快照；落定回调兜住「流结束但 persist 在飞」
    // 的会话——被否决跳过，等这一拍再收。
    controller.onPersistSettled(() => {
      if (controller !== this.current) this.reapColdSessions();
    });
    controller.onSessionStatsChanged((stats) => {
      if (controller === this.current) this.statsCb?.(stats);
    });
    controller.onWorkspaceSnapshotChanged((available) => {
      if (controller === this.current) this.snapshotCb?.(available);
    });
    controller.onRestoreDraft((text) => {
      if (controller === this.current) this.restoreDraftCb?.(text);
    });
    controller.onTurnVariantsChanged = (reason) => {
      if (controller === this.current) this.turnVariantsCb?.(reason);
    };
  }

  /** 11.2 — register the composer's "put the original draft back" action. */
  onRestoreDraft(fn: (text: string) => void): void {
    this.restoreDraftCb = fn;
  }

  /** Register the reply-variants bar refresh hook (regenerated / switched). */
  onTurnVariantsChanged(fn: (reason: 'regenerated' | 'switched') => void): void {
    this.turnVariantsCb = fn;
  }

  /** 回复版本条数据（可见会话的最后一个用户回合）。 */
  getTurnVariantInfo(): { count: number; active: number } | null {
    return this.current?.getTurnVariantInfo() ?? null;
  }

  /** 最后一问的可见文本（编辑重发回填用）。 */
  getLastUserTurnText(): string | null {
    return this.current?.getLastUserTurnText() ?? null;
  }

  /** 重新生成可见会话最后一个回合的回复。 */
  async regenerateLastTurn(): Promise<void> {
    await this.activeNow().regenerateLastTurn();
  }

  /** 编辑可见会话最后一问并重发（旧问旧答入变体账）。 */
  async editLastTurn(newText: string): Promise<void> {
    await this.activeNow().editLastTurn(newText);
  }

  /** 切换可见会话最后回合的回复变体（落盘后宿主重放转写）。 */
  async switchTurnVariant(index: number): Promise<void> {
    await this.activeNow().switchTurnVariant(index);
  }

  /** Register a "the visible session changed" listener. Session switches have
   * many entry points — sidebar click, parallel-task dock card, tray 前往,
   * notification click, lazy first session — and every one funnels through
   * openSession/makeActive, so this is the single chokepoint for UI that must
   * follow the visible conversation (the sidebar's active highlight). */
  onActiveSessionChanged(fn: (sessionId: string) => void): void {
    this.activeSessionCb = fn;
  }

  /** The visible controller; creates the first session lazily when needed. */
  private activeNow(): ChatController {
    if (this.current) return this.current;
    this.openSession(`session_${Date.now()}_${this.nextSessionSeq++}`);
    return this.current!;
  }

  private makeActive(controller: ChatController, host: HTMLElement, sessionId: string): void {
    const changed = this.current !== controller;
    if (this.current && changed) this.current.setViewActive(false);
    this.current = controller;
    this.currentHost = host;
    this.currentSessionId = sessionId;
    if (changed) {
      controller.setViewActive(true);
      // Relative-path resolution must follow the now-VISIBLE session. Warm
      // switches bypass ChatController.setWorkspace entirely, so without this
      // a transcript clicked right after returning from another conversation
      // resolved against the previous session's workspace and opened the
      // wrong directory.
      setPathLinkWorkspace(controller.getEffectiveWorkspace());
      this.streamingCb?.(controller.isStreaming());
      // Re-publish the newly visible session's undo availability + stats so the
      // shell chrome (undo button, context panel) reflects the session that is
      // actually shown, not the previous one. The per-controller wiring above
      // only forwards events while the session stays current, so a switch needs
      // an explicit refresh here.
      this.snapshotCb?.(controller.hasUndoableWrites());
      this.statsCb?.(controller.getSessionStats());
      // The switch may have come from outside the sidebar (dock card, tray,
      // notification) — let listeners move the sidebar highlight along.
      this.activeSessionCb?.(sessionId);
      const scroll = document.getElementById('chat');
      if (scroll && typeof requestAnimationFrame === 'function') forceScrollToBottom(scroll);
      // 主题切换时本会话若在隐藏暖 host 里只被标脏(data-theme-stale)——
      // 激活此刻补渲,否则切回来的是旧主题的图(甚至空白 loading 卡)。
      void rehydrateThemeStaleDiagrams(host);
    }
  }

  /** Fires when the visible session changes (sidebar click, new chat, …).
   * One-way notification for UI state that must follow the conversation —
   * e.g. the per-session input history store warms the new session's bucket. */
  onSessionIdChanged: ((sessionId: string) => void) | null = null;

  /** Make `sessionId` the visible conversation, reusing its live controller
   * when this app instance already has it open. Returns the session's host so
   * a cold session can be rendered from disk into it. Never cancels work. */
  openSession(sessionId: string): OpenSessionResult {
    const opened = this.ensureSession(sessionId);
    this.makeActive(opened.controller, opened.host, sessionId);
    // 微任务延迟「会话已切换」广播：消费方（main.ts 的输入历史/草稿/侧栏
    // 高亮链）注册在模块前段、却引用模块后段才声明的 UI 常量。首个会话在
    // 模块求值期被懒创建时（TaskQueue 构造、输入历史预热等内部查询都可能
    // 触发），同步广播会踩进那些常量的 TDZ——2026-10-19 E2E 判例：模块
    // 求值当场中断，半数 UI 没接线。微任务在求值整体结束后才跑，同一任
    // 务轮内消费者语义不变（桶加载/草稿恢复均幂等）。
    queueMicrotask(() => this.onSessionIdChanged?.(sessionId));
    this.reapColdSessions();
    return opened;
  }

  /**
   * 后台会话入口（手机遥控）：建/取控制器，但绝不切换可见会话。
   * 远处的手机不能替坐在电脑前的人换屏——当前对话、滚动位置与流式 UI 保持
   * 原样。新宿目标 restored=pending：用户之后自己点开这个会话且它已空闲时，
   * 侧栏走冷恢复整屏重建；否则看到的会是一段没有历史的空转写。
   */
  openSessionHidden(sessionId: string): OpenSessionResult {
    const opened = this.ensureSession(sessionId);
    if (!opened.warm) opened.host.dataset.restored = 'pending';
    return opened;
  }

  /** 取/建控制器与宿主（激活与否由调用方决定）。 */
  private ensureSession(sessionId: string): OpenSessionResult {
    let controller = this.controllers.get(sessionId) ?? null;
    let host = this.hosts.get(sessionId) ?? null;
    const warm = controller !== null;
    if (!controller) {
      host = this.createSessionHost(sessionId);
      // 会话级覆盖 getter：闭包捕获本会话 id，controller 每回合消费时按会话
      // 查表；表里没有落到窗口 lastChoice 兜底（新会话继承最近选择）。
      // pinSessionModel：首发定型写入口（幂等,见 pinSessionModelIfUnset）。
      controller = new ChatController({
        host,
        viewActive: false,
        readWindowModelOverride: () => this.sessionModelFor(sessionId),
        pinSessionModel: (provider, model) => this.pinSessionModelIfUnset(sessionId, provider, model),
        applySessionModel: (provider, model) => {
          this.sessionModels.set(sessionId, { provider, model });
          this.lastChoice = { provider, model };
          this.modelChangedCb?.(provider, model);
        },
      });
      // Bind the fresh controller to the REAL session id (the constructor only
      // mints a placeholder) before it goes live, so persistence, stats and
      // MCP ownership all key on the actual session.
      controller.setSessionId(sessionId);
      this.wireController(controller, sessionId);
      this.controllers.set(sessionId, controller);
      this.hosts.set(sessionId, host);
    }
    return { controller, host: host!, warm };
  }

  /** 冷会话回收（审计批 4①）：在册超上限时按打开序逐出「不可见、没在跑、
   *  没收尾活、没在写盘、队列不要」的最旧者。被逐者随时可从盘上冷恢复
   *  （openSession 的 cold 路径照旧）；在跑的绝不逐——后台 lane 依赖隐会话
   *  持续流式是既定设计。收尾活（待办/押账/残留 steer）与写盘在飞同样
   *  绝不逐：前者逐了就是僵尸回合（dispatch 照跑在脱离 DOM 的宿主里），
   *  后者逐了冷恢复会读到旧快照（评审 P1/P2）。 */
  private reapColdSessions(): void {
    let excess = this.controllers.size - MAX_WARM_SESSIONS;
    if (excess <= 0) return;
    for (const [sessionId, controller] of this.controllers) {
      if (excess <= 0) break;
      if (controller === this.current) continue;
      if (controller.isStreaming()) continue;
      if (controller.hasPendingCloseWork()) continue;
      if (controller.isPersisting()) continue;
      if (this.reapGuard?.(sessionId)) continue;
      this.forgetSession(sessionId);
      excess -= 1;
    }
  }

  /** Switch to an already-open session (sidebar click on a live one). */
  setSessionId(sessionId: string): void {
    this.openSession(sessionId);
  }

  /** The live controller for `sessionId`, WITHOUT activating or creating it
   * (roadmap 4.2): the task queue's background lanes drive sessions that are
   * already open this app-run — hidden controllers keep streaming by design,
   * so a lane can run against one while another conversation is visible.
   * Returns null for sessions never opened here; those stay pending until
   * the user actually visits the workspace. */
  controllerFor(sessionId: string): ChatController | null {
    return this.controllers.get(sessionId) ?? null;
  }

  /** Snapshot of sessions whose controller holds unfinished round-close work
   *  (queued tasks / held inserts / a pending 继续 chain / …). Notification,
   *  tray and worktree surfaces union this with the streaming set: a chain's
   *  inter-round gap (streaming=false for ~1.2s) must not read as "settled" —
   *  the true settle edge is dispatch going idle (onDispatchIdle → set-change). */
  pendingWorkSessionIds(): string[] {
    const ids: string[] = [];
    for (const [sessionId, controller] of this.controllers) {
      if (controller.hasPendingCloseWork()) ids.push(sessionId);
    }
    return ids;
  }

  /** The transcript host of a live session (roadmap 5.2: settle-notification
   * classification probes the settled transcript's tail). Null when the
   * controller is not live. */
  sessionHost(sessionId: string): HTMLElement | null {
    return this.hosts.get(sessionId) ?? null;
  }

  /** Cancel and drop every live session controller + host (delete-all). */
  clearAll(): void {
    for (const sessionId of [...this.controllers.keys()]) this.forgetSession(sessionId);
  }

  /** Current visible session id. */
  getSessionId(): string {
    return this.activeNow().getSessionId();
  }

  /** Whether the session identified by `sessionId` is still open (live). */
  hasOpenSession(sessionId: string): boolean {
    return this.controllers.has(sessionId);
  }

  /** Live sessions streaming RIGHT NOW, including ones never persisted to disk
   * (a first turn still running has no SessionMeta yet). The sidebar merges
   * these into its list so background work stays visible with a running dot
   * instead of vanishing until its first persist. Titles come from the live
   * transcript via the same extractTitle rule persistence uses, so the entry
   * the user sees now matches the one disk will show later. */
  getRunningLiveSessions(): Array<{ id: string; title: string; workspace: string }> {
    const out: Array<{ id: string; title: string; workspace: string }> = [];
    for (const id of runningSessionIds) {
      const controller = this.controllers.get(id);
      if (controller) {
        out.push({
          id,
          title: extractTitle(controller.getMessages()),
          workspace: controller.getEffectiveWorkspace(),
        });
      }
    }
    return out;
  }

  /** Dispose a session's controller: cancels its run and removes its host.
   * Used when a session is deleted from the sidebar. If it was the visible
   * session the caller is expected to follow with clear()/landing. */
  forgetSession(sessionId: string): void {
    const controller = this.controllers.get(sessionId);
    if (!controller) return;
    controller.cancel();
    controller.setViewActive(false);
    const host = this.hosts.get(sessionId);
    // 会话一去不回，宿主子树里挂着的活地图一起收（审计批 4②）：不收的话
    // mapInstances 强引用着 Leaflet 实例，删一个会话漏一个。
    if (host) {
      if (host.querySelector('.map-canvas') !== null || document.querySelector('.map-lightbox') !== null) {
        void import('./leafletMap')
          .then((m) => {
            m.disposeMapsUnder(host);
            // 灯箱挂在 body 不在宿主子树里，会话没了它就是僵尸视图。
            m.closeMapLightbox();
          })
          .catch(() => {});
      }
      host.remove();
    }
    this.hosts.delete(sessionId);
    this.controllers.delete(sessionId);
    dropSessionEventSink(sessionId);
    if (runningSessionIds.delete(sessionId)) notifyRunningSessionsChanged();
    if (this.current === controller) {
      this.current = null;
      this.currentHost = null;
      this.currentSessionId = '';
    }
  }

  /** New chat: start a fresh conversation. On the 新建对话 / ⌘N path
   * (keepRunningSession) a still-streaming visible session is NOT cancelled —
   * it keeps running in the background exactly like a hidden session does on a
   * sidebar switch: own host, own persistence, sidebar running dot. The user
   * can stop it explicitly or switch back mid-run. Without the flag (the
   * delete-visible-session path via resetToLanding) the run IS stopped: a
   * deleted session must not keep executing or re-persisting after its disk
   * state is gone. Idle sessions are always dropped, so repeated new-chats
   * never build up dead controllers. */
  clear({ keepRunningSession = false }: { keepRunningSession?: boolean } = {}): void {
    const id = this.currentSessionId || this.getSessionId();
    const keepRunning = keepRunningSession && this.controllers.get(id)?.isStreaming() === true;
    if (!keepRunning) this.forgetSession(id);
    // A fresh, empty conversation becomes the new active session. makeActive()
    // flips the kept controller to viewActive(false), so it parks in the
    // background through the same path a sidebar switch uses.
    this.openSession(`session_${Date.now()}_${this.nextSessionSeq++}`);
  }

  cancel(): void {
    this.activeNow().cancel();
  }

  /** 阶段 12: pause = resumable stop. Delegates to the visible controller;
   * the 「继续」 bar lives inside it, so a pause in a background session waits
   * there until that session is shown again. */
  pause(): void {
    this.activeNow().pause();
  }

  /** 1c Esc 统一：第一下暂停、暂停收尾期里再按升级硬停（转发到可见会话）。 */
  escapeWhileStreaming(): void {
    this.activeNow().escapeWhileStreaming();
  }

  cancelAutoContinue(): void {
    this.activeNow().cancelAutoContinue();
  }

  async send(...args: Parameters<ChatController['send']>): Promise<void> {
    await this.activeNow().send(...args);
  }

  /** Append a status line to the visible transcript (see ChatController's). */
  notifyStatus(text: string): void {
    this.activeNow().notifyStatus(text);
  }

  /** MCP prompt templates of the visible session's client (composer
   *  autocomplete, 6.2). Read-only: never connects on its own. */
  async listMcpPrompts(waitMs?: number): Promise<MCPPromptSummary[]> {
    return this.activeNow().listMcpPrompts(waitMs);
  }

  /** 输入框 `@` 弹层可选的技能（已启用 Hub 技能 + 已安装 app skills）。 */
  async listSkillMentions(): Promise<Array<{ name: string; description: string }>> {
    return this.activeNow().listSkillMentions();
  }

  /** Resources the visible session's MCP client already discovered (Settings
   *  card prefill). Read-only: never connects on its own. */
  async listMcpResources(waitMs?: number): Promise<MCPResourceSummary[]> {
    return this.activeNow().listMcpResources(waitMs);
  }

  /** Expand a `/mcp-prompt …` composer draft (6.2). Null for non-commands. */
  async expandMcpPromptCommand(text: string): Promise<{ ok: true; text: string; label: string } | { ok: false; error: string } | null> {
    return this.activeNow().expandMcpPromptCommand(text);
  }

  async interject(...args: Parameters<ChatController['interject']>): Promise<void> {
    await this.activeNow().interject(...args);
  }

  isStreaming(): boolean {
    return this.activeNow().isStreaming();
  }

  onStreamingStateChange(fn: (streaming: boolean) => void): void {
    this.streamingCb = fn;
  }

  setWorkspace(path: string): void {
    this.activeNow().setWorkspace(path);
  }

  getWorkspace(): string {
    return this.activeNow().getWorkspace();
  }

  getEffectiveWorkspace(): string {
    return this.activeNow().getEffectiveWorkspace();
  }

  /** 委派产出全文（2026-11-12 工作台全文刀）：按 callId 从可见会话的
   *  活转写取委派 tool result 原文。历史会话转写不进内存 → null（工作台
   *  回退 2000 字符存档镜像）。 */
  getDelegationFullOutput(callId: string): string | null {
    return this.activeNow().getDelegationFullOutput(callId);
  }

  async syncEffectiveWorkspace(): Promise<void> {
    await this.activeNow().syncEffectiveWorkspace();
  }

  loadFromStorage(snapshot: SessionSnapshotV2): void {
    this.activeNow().loadFromStorage(snapshot);
  }

  mountAgentActivityPanel(): void {
    this.activeNow().mountAgentActivityPanel();
  }

  /** 刀 2：回放收尾转发——「继续」条住在可见会话的 controller 里。 */
  restorePausedAffordance(): void {
    this.activeNow().restorePausedAffordance();
  }

  registerPausedAssessment(flow: AssessmentFlowHandle | null): void {
    this.activeNow().registerPausedAssessment(flow);
  }

  registerRestoredPlanCard(card: PlanCardHandle): void {
    this.activeNow().registerRestoredPlanCard(card);
  }

  getPlanProgressModel(): PlanProgressModel | null {
    return this.activeNow().getPlanProgressModel();
  }

  /** 本会话当前的剧本账本（期 4：随快照持久化，重启后恢复同一本）。 */
  getTaskScript(): TaskScript | null {
    return this.activeNow().getTaskScript();
  }

  continuePausedPlan(): boolean {
    return this.activeNow().continuePausedPlan();
  }

  cancelPausedPlan(): boolean {
    return this.activeNow().cancelPausedPlan();
  }

  onSessionStatsChanged(fn: (stats: SessionStats) => void): void {
    this.statsCb = fn;
  }

  getSessionStats(): SessionStats {
    return this.activeNow().getSessionStats();
  }

  onWorkspaceSnapshotChanged(fn: (available: boolean) => void): void {
    this.snapshotCb = fn;
    const current = this.current;
    if (current) fn(current.hasUndoableWrites());
  }

  getMessages(): Message[] {
    return this.activeNow().getMessages();
  }

  async undoLastWriteBatch(): Promise<WorkspaceRestoreResult> {
    return this.activeNow().undoLastWriteBatch();
  }

  async compactContext(): Promise<ContextCompactionResult> {
    return this.activeNow().compactContext();
  }
}
