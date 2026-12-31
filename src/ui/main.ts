// src/ui/main.ts
// App shell: wires the domain controllers together and owns the chat
// transcript + composer. Extracted concerns live in:
//   • ./workspace.ts      — workspace picker, drag & drop, file attach
//   • ./sessionSidebar.ts — session list, grouping, deletion
//   • ./settings.ts       — settings panel (lazy-loaded on first open)
//   • ../shared/providers.ts — provider metadata (labels / default models)

import { SessionChatManager, bindAssistantBubbleCopy, bindUserBubbleSelectAll, renderUserImageAttachments, shouldCancelForEscape, ensureRuntimesProbed, onRunningSessionsChanged, runningSessionIdList, setTimedInputSink, buildStatusRow, applyAgentRailSpaceGate, type TimedInputRequest } from './chat';
import { initAgentWorkbench, agentWorkbench } from './agentWorkbench';
import { prefetchTurnRoute, recordScheduledInput } from '../coding-agent/turnRoute';
import { describeTiming } from '../coding-agent/inputDecision';
import { loadConfig, hasConfiguredKey, defaults, invalidateConfigCache, initConfigFile, persistConfig, modelListForProvider, providerHasKey, type PureConfig } from './config';
import { syncPresentationCardsFromConfig, markComposerTyping, setStreamingRenderGate } from './markdown';
import { setRichPresentationPreference } from '../shared/presentationPack';
import { setWindowModelOverrideGetter } from './llmWarm';
import { setCustomPresentationCardsLoader } from '../coding-agent/ToolRegistry';
import { setHistoricalImagePolicy } from '../shared/imageContext';
import { setActiveCharacterProfile, applySoulOverrideTexts } from '../character';
import type { SettingsPanel } from './settings';
import { groupFileWrites, type BranchEventRecord, type SessionSnapshotV2, type ToolExecMeta } from './store';
import { projectCanonicalSession } from './sessionEvents';
import { findInterruptedDelegations } from '../shared/detachedResume';
import type { TranscriptReplayBlock } from './transcriptProjection';
import { estimateCostUsd, formatCostUsd, formatTokens, totalSessionUsage } from '../shared/usage';
import { formatCacheDigest, formatTurnUsageLine, summarizeTurnCache } from '../shared/turnCache';
import { escapeHtml } from '../shared/html';
import { buildExportSavedToast } from './statsExportToast';
import { stripUserTurnContext } from '../shared/promptLayers';
import { checkForUpdatesSilently, fetchAppVersion } from './updater';
import { t, updateLanguage } from '../shared/i18n';
import { isTauriRuntime, loadTauriCore, tauriInvoke } from '../shared/tauri';
import { createTauriObservationSink } from '../shared/tauriObservationSink';
import { promptObservability } from '../shared/promptObservability';
import { allRoleNames } from './delegableRoles';
import { workspaceBase } from '../shared/paths';
import { loadSession, loadSessionList, loadSessionStatsForList, flushSessionSaves, saveSessionWorkspace, type SessionMeta, type SessionStats, type TurnTiming } from './store';
import type { Language as I18nLanguage } from '../shared/i18n';
import { showToast, showToastHtml } from '../shared/toast';
import { copyTextToClipboard } from '../shared/clipboard';
import { PROVIDERS, defaultModelFor, customProviderLabel, type ProviderId } from '../shared/providers';
import type { Message } from '../shared/types';
import { ComposerSelect } from './composerSelect';
import { wireComposerDraft } from './composerDraft';
import { renderMarkdown, stripToolCallXml } from './markdownLoader';
import { createToolRow, finalizeToolRow, markToolRowStopped, appendToolStreamLine, groupToolRoundRuns, toolCardKind, toolGridClass } from './toolRow';
import { appendStoredThinking } from './thinkingCard';
import { createAssessmentFlowCard } from './assessmentFlow';
import { createRestoredPlanCard } from './plan';
import { renderArtifactCards } from './artifactCards';
import { attachPlanPauseActions } from './planPauseActions';
import { wireScrollPin, scrollChatToBottomIfPinned, forceScrollToBottom } from './scrollPin';
import { wireTranscriptOutline } from './transcriptOutline';
import { initPathLinks, linkifyPaths, openPathLink } from './pathLink';
import { setupWindowChrome } from './windowChrome';
import { setupResizeZones } from './resizeZones';
import { setupInstanceControl, reportInstanceSession } from './instanceControl';
import { PasteChipManager, PASTE_FILE_THRESHOLD, THUMB_IMAGE_PIXELS, attachmentToMessageImage, composeMessageWithAttachments, renderAttachmentCard, scaleImageDataUrl } from './pasteChip';
import { startMemoryDecayTimer } from './memoryDecayTimer';
import { startEvolutionOrchestratorTimer } from './evolutionOrchestratorTimer';
import { maybeOfferProxyOnboarding } from './proxyOnboarding';
import { memoryStore } from './memoryStore';
import { showConfirmModal } from './modal';
import { normalizeDraft } from './inputRepair';
import { correctWorkspacePaths, getPathIndex, warmPathIndex, findAmbiguousPaths, type AmbiguityHint } from './pathIndex';
import { createPathRepairNote } from './pathRepairNote';
import { ComposerAmbiguityHint, composeAmbiguitySend } from './ambiguityHint';
import { InlineAutocomplete, type AutocompleteCandidate } from './inlineAutocomplete';
import { ComposerInputHistory, SessionInputHistoryStore } from './inputHistory';
import { MCP_PROMPT_COMMAND, describeMcpPrompt } from '../shared/mcpPrompt';
import { SLASH_COMMANDS, SLASH_COMMAND_I18N, parseSlashCommand, pickModelEntry, type ModelEntry, type SlashCommand } from '../shared/slashCommands';
import { TaskQueue } from './taskQueue';
import { Scheduler } from './scheduler';
import { WorkspaceController, tauriGitRunner } from './workspace';
import { inspectWorktreeFinish, mergeWorktreeBack, discardWorktree } from '../shared/worktreeFinish';
import { WorktreeFinishCard, bindWorktreeFinishCard, retentionMessage, type WorktreeFinishCardDeps } from './worktreeFinishCard';
import { SettleNotifier } from './notify';
import { buildTraySessionItems } from './traySessions';
import { SessionSidebar, openPureWindow } from './sessionSidebar';
import { shouldYieldAfterRestoreBlock } from './sessionRestorePolicy';
import { formatSegmentSummary, groupConversationTurns, segmentConversationTurns } from './conversationTurns';
import { createHistoryGroup, type HistoryGroupHandle } from './transcriptHistory';
import { loadDeferredStyles } from './deferredStyles';
import { invoke } from '@tauri-apps/api/core';
import { createErrorLedger, setGuiLedgerSink } from './errorLedger';
import { startFrameWatchdog } from './frameWatchdog';
import { needsStreamingUiSync } from './streamingUiSync';
import { renderSessionNarrative } from './statsNarrative';
import { buildSessionNarrative } from '../shared/sessionNarrative';

import { installWindowResizeGate, isWindowResizing } from './windowResizeGate';

// ── GUI 未捕获异常台账(尽量早装:本模块后续装配代码抛的错也要接得住)──
// 僵尸态事故(按钮全死/窗口空白)唯一的页面内第一手证据,机制见 errorLedger.ts;
// Rust 侧 gui_error_log 只管把 JSONL 行 append 进 ~/.pure/gui_errors.log。
const guiErrorLedger = createErrorLedger({
  sink: lines => (isTauriRuntime() ? invoke('gui_error_log', { entries: lines }) : Promise.resolve()),
});
// 模块级故障通道（窗口拖动等拿不到 ledger 实例的装配点走这里）。
setGuiLedgerSink(entry => guiErrorLedger.record(entry));
// 缩放总闸必须在任何启动分支之前装好：dismissBootSplash 在无 splash 的
// 恢复路径上会提前返回，挂在那里会让这套保护静默失效。
installWindowResizeGate();
window.addEventListener('error', e => {
  guiErrorLedger.record({
    kind: 'error',
    message: e.message,
    source: e.filename,
    line: e.lineno,
    column: e.colno,
    stack: e.error?.stack,
  });
});
window.addEventListener('unhandledrejection', e => {
  const reason = e.reason as { stack?: string; message?: string } | undefined;
  guiErrorLedger.record({ kind: 'unhandledrejection', message: reason?.message ?? String(reason), stack: reason?.stack });
  // [2026-11-13 假流式判例] 流式中的未捕获异常会让引擎侧状态与 UI 呈现脱钩：
  // 回合其实已经结束，停止按钮却常红、「正在生成」不消失，页面聋死 22 分钟。
  // 台账历史（2026-11-08 起）里流式外的 unhandledrejection 从未出现过——
  // 它本身就是致命信号。延迟一拍走 cancel 的完整收尾链（abort + UI 翻面），
  // 宁可结束这一回合，也不留一个不响应的界面。
  setTimeout(() => {
    try {
      if (chat.isStreaming()) chat.cancel();
    } catch { /* 收尾失败不追击 */ }
  }, 250);
});
window.addEventListener('pagehide', () => {
  void guiErrorLedger.flush();
});

const chat = new SessionChatManager();

// E0.1 — mirror every prompt/run observation to ~/.pure/observations/app.jsonl
// via Rust. The singleton previously fed only an in-process ring buffer with
// no product reader; this makes the data durable for later analysis without
// touching the run loop (a failed write is swallowed inside the sink).
const observationSink = createTauriObservationSink();
if (observationSink) promptObservability.setSink(observationSink);

// Long text submissions are converted into the same temporary text-file chip
// used by oversized pastes, so the model receives a read_file reference rather
// than the entire prompt body.
const pasteChips = new PasteChipManager(() => chat.getSessionId(), () => {
  // Attachments enable send-with-no-text and tint the composer attach button.
  const has = pasteChips.hasAttachments();
  document.querySelectorAll('.attach-btn').forEach(b => b.classList.toggle('has-attachments', has));
  enableInputIfReady();
}, () => chat.getWorkspace());  const composerBox = document.getElementById('composer-box')!;
  pasteChips.mount(composerBox);
  pasteChips.mount(document.getElementById('landing-input-wrap')!);

// ── App controllers ──
// `sessionSidebar` is declared before `workspace` so the workspace's onCommitted
// callback can close over it without a forward-reference; the callbacks only
// fire on user interaction (after both are initialized), never during module
// evaluation.
let sessionSidebar: SessionSidebar;

const workspace = new WorkspaceController({
  chat,
  pasteChips,
  onWorkspaceChanged: () => {
    updateStatusBar();
  },
  onAttachmentsChanged: () => {
    enableInputIfReady();
  },
  onCommitted: () => {
    // Workspace selection is already reflected in the active chat. Defer the
    // expensive grouped-session/sidebar IPC refresh until the WebView is idle.
    sessionSidebar.refreshIdle();
  },
});

// Set once the wrap-up card (4.4) is wired below; session activation and
// clear happen through the sidebar deps declared here, which fire before —
// and independently of — the card's own mount block.
let worktreeFinishCardRef: WorktreeFinishCard | null = null;

sessionSidebar = new SessionSidebar({
  chat,
  pasteChips,
  confirm: confirmDialog,
  loadSession,
  renderMessages: renderSessionMessages,
  showSessionLoading,
  // 侧栏呈现「有内容的会话」必经此口，而 landing 会把整个转写列 display:none
  // （#chat-view.landing #chat）——删卡/新建对话落 landing 后点在跑会话卡，
  // warm 快路只聚焦不退 landing，浮窗挂出来了、转写看不见（2026-09-26 用户
  // 反馈「切不过来/会话没显示出来」）。enterChatMode 幂等：已在聊天视图时
  // 零成本，落到 landing 的空白分支走 onChatCleared 不经过这里。
  focusPrompt: () => {
    enterChatMode();
    focusPromptCaretEnd();
  },
  onSessionActivated: () => {
    queuedWhileStreaming = null;
    workspace.refresh();
    updateContextPanelStage();
    // Warm re-attach does not re-run the disk render that normally refreshes
    // the stats panel — pull the visible session's live numbers here so the
    // right panel always matches the conversation that is actually shown.
    renderSessionStats();
    // Switching sessions swaps the reviewed worktree — re-inspect (4.4).
    void worktreeFinishCardRef?.refresh();
  },
  onChatCleared: () => {
    goToLanding();
    // 与「新建对话」同一收尾（2026-09-26 用户定调：删掉选中会话 = 开一个
    // 新空白会话并聚焦）——焦点落进 landing 输入框，落点看得见。
    landingPrompt.focus();
    workspace.refresh();
    updateContextPanelStage();
    void worktreeFinishCardRef?.refresh();
  },
  retentionNotice: async (sessionId) => {
    if (!isTauriRuntime()) return null;
    const rows = await loadSessionList();
    const ws = rows.find((s) => s.id === sessionId)?.workspace
      ?? chat.controllerFor(sessionId)?.getWorkspace()
      ?? '';
    if (!ws) return null;
    const status = await inspectWorktreeFinish(tauriGitRunner(), ws);
    return status && (status.commits.length > 0 || status.uncommitted > 0) ? retentionMessage(status) : null;
  },
  delegationNotice: async (sessionId) => {
    if (!isTauriRuntime()) return null;
    try {
      // 角色名单从这里传进去：Rust 侧那份是缺省兜底（内建七角色），而生成角色
      // 落进 `~/.pure/subagents/` 后同样可委派、同样是「删了会丢的原料」。
      // 用盘上全量名单（含已归档——它们的委派就在存档里，照样收得回）。
      const summary = await tauriInvoke<{ delegationCount?: number; byRole?: Record<string, number> }>(
        'summarize_session_delegations',
        { sessionId, roles: await allRoleNames() },
      );
      const count = summary?.delegationCount ?? 0;
      if (count <= 0) return null;
      const detail = Object.entries(summary?.byRole ?? {})
        .map(([role, n]) => `${role}×${n}`)
        .join('、');
      return t('confirm.deleteSessionDelegations').replace('{n}', String(count)) + (detail ? `（${detail}）` : '');
    } catch {
      return null;
    }
  },
});

// A session switch can start outside the sidebar — clicking a parallel-task
// dock card, the tray 前往 menu, a notification click — and those paths used
// to leave the sidebar highlighting the previous conversation (only load()
// moved it). The sidebar follows the activation chokepoint instead.
chat.onActiveSessionChanged((sessionId) => sessionSidebar.setActive(sessionId));

// ── Settings panel: lazy-loaded on first open so the eager startup bundle
//    stays lean. The panel binds its DOM (index.html) when constructed. ──

let settingsPanelPromise: Promise<SettingsPanel> | null = null;

// Warm the lazy settings chunk during idle: the dynamic import otherwise pays
// its full fetch + parse on the FIRST click, which read as "the settings
// button is broken". After this warm-up the click only constructs the panel.
if (typeof requestIdleCallback === 'function') {
  requestIdleCallback(() => { void import('./settings').catch(() => {}); });
} else {
  setTimeout(() => { void import('./settings').catch(() => {}); }, 3000);
}

// ── Agent 工作台（2026-11-12）：整页视图单例 + 流式渲染闸注册。──
// 互斥双向：工作台打开先收设置页（此处）；设置页 onOpen 回调里收工作台。
// 渲染闸（工作台设计 §3.5）：工作台全开（chat 挤到 0 宽不可见）时挂起
// chat 流式 DOM 渲染，数据照收，关闭后下一拍追平——推迟不丢弃。
initAgentWorkbench({
  requestCloseSettings: () => {
    if (settingsPanelPromise) closeSettings().catch(() => {});
  },
  // 委派产出全文（2026-11-12 用户定案：工作台=详情页显示全部）：活会话
  // 转写按 callId 取委派 tool result 原文，历史会话返回 null 走存档镜像。
  getFullOutput: (callId) => chat.getDelegationFullOutput(callId),
  // 工作台盖住对话期间 rail 卡片 DOM 更新被挂起（不显示的页面不渲染）：
  // 关闭后让可见会话补画一次，挂起期间到达的活动不会丢。
  onClosed: () => chat.mountAgentActivityPanel(),
});
// 拖动窗口期间整段挂起流式 markdown 渲染：diffStreaming 的 lexer/高亮/图片门
// 都带强制布局，叠在 WKWebView 自己的 resize 重排上会把主线程吃满。
setStreamingRenderGate(() => isWindowResizing() || (agentWorkbench()?.shouldSuspendChatStreamingRender() ?? false));

function getSettingsPanel(): Promise<SettingsPanel> {
  if (!settingsPanelPromise) {
    settingsPanelPromise = import('./settings')
      .then(({ SettingsPanel }) => {
        const panel = new SettingsPanel(
          onConfigSaved,
          () => {
            contextCollapsedBeforeSettings = contextCollapsed;
            setContextPanelCollapsed(true);
            document.getElementById('main')?.classList.add('settings-mode');
            if (contextPanelReopen) contextPanelReopen.hidden = true;
            // 双整页互斥：设置页占 view-container 的 squeeze 位，工作台必须
            // 先收（否则两个 100% 同排，flex 布局分赃）。
            agentWorkbench()?.close();
          },
          () => {
            document.getElementById('main')?.classList.remove('settings-mode');
            // The open callback hides the edge toggle (see above); it must be
            // restored here or the right-side button stays gone until reload.
            if (contextPanelReopen) contextPanelReopen.hidden = false;
            setContextPanelCollapsed(contextCollapsedBeforeSettings);
            updateContextPanelStage();
            enableInputIfReady();
          },
          // Skills page reads the current workspace for the project-local
          // skills inventory (.agents/skills) — same source of truth as chat.
          () => chat.getWorkspace(),
        );
        // Settings → MCP cards show the resources the running session already
        // discovered, so the user doesn't have to probe (spawn a second server
        // process) just to see the list. Read-only by construction.
        panel.setLiveMcpResourcesSource(() => chat.listMcpResources());
        return panel;
      })
      // A failed import/construction must not brick the panel for the whole
      // session: reset the cached promise so the next open retries.
      .catch((err) => {
        settingsPanelPromise = null;
        throw err;
      });
  }
  return settingsPanelPromise;
}

async function openSettings(): Promise<void> {
  await loadDeferredStyles();
  (await getSettingsPanel()).open();
}

async function closeSettings(): Promise<void> {
  (await getSettingsPanel()).close();
}

async function settingsVisible(): Promise<boolean> {
  return (await getSettingsPanel()).isVisible();
}

let hasStartedChat = false;
let contextCollapsed = false;
let contextCollapsedBeforeSettings = false;

// App version cached from fetchAppVersion() — shown in the status footer.
let appVersion = '';

// Message typed while the assistant is generating — queued and auto-sent when
// the current turn finishes (Claude Code behavior, so the input stays live).
let queuedWhileStreaming: string | null = null;
// 插话发送前的附件就绪窗口（prepareForSend 是异步的）：防止连续回车把同一批
// 粘贴文件重复提交两次。
let interjectPreparing = false;

/** 插话提交的即时手感：只动输入框自身的短暂动画，不改处理流程、不写文字
 *  状态行（呈现层契约 2026-10-28）。sent = 已接收轻亮；busy = 上一条还在
 *  装配附件，轻推提醒稍等（文字保留在框里）。 */
function pulseComposer(kind: 'sent' | 'busy'): void {
  const cls = kind === 'sent' ? 'interject-sent' : 'interject-busy';
  composerBox.classList.remove('interject-sent', 'interject-busy');
  void composerBox.offsetWidth; // 强制重排以重启动画
  composerBox.classList.add(cls);
  window.setTimeout(() => composerBox.classList.remove(cls), kind === 'sent' ? 520 : 320);
}

// ── Streaming state → update both send buttons ──

// Background sessions starting/stopping work: pulse the sidebar's running
// dots without re-rendering the list. refreshIdle also merges in / drops the
// live-only entries — a first-turn session that just started streaming has no
// disk row yet, so only a list rebuild can make it visible.
onRunningSessionsChanged(() => {
  sessionSidebar?.refreshRunningDots();
  sessionSidebar?.refreshIdle();
});

function applyStreamingUi(streaming: boolean): void {
  document.querySelectorAll<HTMLButtonElement>('.undo-write-btn, .compact-context-btn').forEach((button) => {
    button.disabled = streaming;
  });
  const sendBtn = document.getElementById('send-btn') as HTMLButtonElement;
  const promptEl = document.getElementById('prompt') as HTMLTextAreaElement;
  const landingSend = document.getElementById('landing-send-btn') as HTMLButtonElement;
  const landingPrompt = document.getElementById('landing-prompt') as HTMLTextAreaElement;

  if (streaming) {
    const stopSvg = `<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><rect x="4" y="4" width="16" height="16" rx="2"/></svg>`;
    sendBtn.innerHTML = stopSvg;
    sendBtn.title = t('input.stop.title');
    sendBtn.setAttribute('aria-label', t('input.stop.title'));
    sendBtn.classList.add('stopping');
    // The stop/pause button must ALWAYS be clickable while a task runs: send()
    // disables the button when it empties the input, and this branch is the
    // only place that can re-enable it for the interrupt affordance. Without
    // this, the square pause icon renders disabled and clicking it can't
    // cancel the running task.
    sendBtn.disabled = false;
    landingSend.disabled = false;
    // Keep the input ENABLED while generating: the caret stays visible and the
    // user can type the next message. Enter queues it (see keydown handler).
    promptEl.placeholder = queuedWhileStreaming ? t('input.queued') : t('input.streaming');
    landingSend.innerHTML = stopSvg;
    landingSend.title = t('input.stop.title');
    landingSend.setAttribute('aria-label', t('input.stop.title'));
    syncTurnVariantBar(); // 流式起：无可用变体组即隐藏（重生成中的让位）
    if (editResendActive) cancelEditResend(); // 编辑入口只在空闲时存在，流式起即作废
    updateContextPanelStage(true);
  } else {
    const sendSvg = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>`;
    sendBtn.innerHTML = sendSvg;
    sendBtn.title = t('input.send.title');
    sendBtn.setAttribute('aria-label', t('input.send.title'));
    sendBtn.classList.remove('stopping');
    // A message consisting only of pasted file chips (no typed text) is still
    // sendable — the chips' content rides along in the composed message.
    sendBtn.disabled = !promptEl.value.trim() && !pasteChips.hasAttachments();
    promptEl.placeholder = t('input.placeholder');
    promptEl.disabled = !hasConfiguredKey(loadConfig());
    landingSend.innerHTML = sendSvg;
    landingSend.title = t('input.send.title');
    landingSend.setAttribute('aria-label', t('input.send.title'));
    landingSend.disabled = !landingPrompt.value.trim() && !pasteChips.hasAttachments();
    syncTurnVariantBar(); // 流式落：新回合若有变体账（重生成完成）条就回来
    updateContextPanelStage(false);
  }
}

chat.onStreamingStateChange(applyStreamingUi);

// 流式 UI 对账（2026-12-24 复测判例）：回调是唯一的翻转点，漏一拍（页面在后台
// 被节流/挂起、回调抛错、控制器切换）界面就停在「正在生成…」+ 停止按钮。停止
// 按钮的 .stopping 是 DOM 侧的当前呈现，chat.isStreaming() 是唯一事实源；两者
// 不一致就重画。回前台/重新获得焦点立即对账（此时画面也最可能停在旧帧），
// 另有一拍低速巡检兜住留在窗口里的漂移。
function reconcileStreamingUi(): void {
  const btn = document.getElementById('send-btn');
  if (!btn) return;
  const actual = chat.isStreaming();
  if (needsStreamingUiSync(btn.classList.contains('stopping'), actual)) applyStreamingUi(actual);
}
window.addEventListener('focus', reconcileStreamingUi);
window.addEventListener('pageshow', reconcileStreamingUi);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') reconcileStreamingUi();
});
window.setInterval(() => {
  if (document.visibilityState === 'visible') reconcileStreamingUi();
}, 2000);

// 模型切换披露的「恢复」落地后（2026-12-24 审计 backlog）：会话覆盖表已写回，
// 刷新选择器与侧栏/上下文档，并给一声 toast 确认。
chat.onSessionModelChanged((_provider, model) => {
  populateComposerSelects();
  updateSidebarModel();
  showToast(t('chat.modelRestored', '已恢复：{model}').replace('{model}', model));
});

function onConfigSaved() {
  // Each session owns its workspace independently (persisted with the
  // session); a settings save must never touch the current chat's workspace.
  workspace.refresh();
  updateSidebarModel();
  updateContextPanelStage();
  enableInputIfReady();
  // The composer's mode/model dropdowns mirror the persisted config — a
  // settings save (provider/model change, language switch) must re-sync them.
  populateComposerSelects();
  // Schedule edits (Settings → 定时任务) persist via the config — re-arm the
  // frontend scheduler so changes apply immediately without an app restart.
  scheduler?.reschedule();
}

// ── DOM refs ──
/** 输入框自动增高的硬上限：大量文字/分段粘贴只能在框内滚动，不能把首屏或
 *  对话输入区越撑越高（2026-12-26 用户要求）。CSS 的 max-height 与此对齐。 */
const PROMPT_MAX_HEIGHT = 120;
const LANDING_PROMPT_MAX_HEIGHT = 160;

const chatView = document.getElementById('chat-view')!;
const promptEl = document.getElementById('prompt') as HTMLTextAreaElement;
const sendBtn = document.getElementById('send-btn') as HTMLButtonElement;
const landingPrompt = document.getElementById('landing-prompt') as HTMLTextAreaElement;
const landingSend = document.getElementById('landing-send-btn') as HTMLButtonElement;
const sidebarNewChat = document.getElementById('sidebar-new-chat') as HTMLButtonElement;
const sidebarSettingsBtn = document.getElementById('sidebar-settings-btn') as HTMLButtonElement;

// ── Composer inline autocomplete (context-based suggestions) ──
// Suggests recent session titles / past commands / written paths while typing,
// plus the MCP prompt templates of the connected servers (6.2): picking one
// inserts `/mcp-prompt <server__name>` for the user to fill in. The prompt
// source is read-only — it reports prompts of an already-connected client and
// never connects (typing must not spawn third-party subprocesses).
const mcpPromptCandidates = async (waitMs = 600): Promise<AutocompleteCandidate[]> => {
  const prompts = await chat.listMcpPrompts(waitMs);
  return prompts.map((prompt) => ({
    label: describeMcpPrompt(prompt),
    insert: `${MCP_PROMPT_COMMAND} ${prompt.key} `,
    kind: 'prompt' as const,
  }));
};
// Built-in slash commands rank above the store-scan candidates: typing "/m"
// should offer /model first, not an old shell line that happens to contain it.
const slashCandidates = (): AutocompleteCandidate[] =>
  SLASH_COMMANDS.map((name) => ({
    label: `${name} — ${t(SLASH_COMMAND_I18N[name].desc)}`,
    // 选中只把命令填进输入框（opencode 的 insertSlash 同款），执行留给下一次
    // Enter：用户能先看清/补充参数，也不会因为菜单里按了一下 Enter 就直接
    // 清空会话或弹提示。尾随空格让过滤菜单关闭。
    insert: `${name} `,
    kind: 'slash' as const,
  }));
// `/` 是命令菜单（内置命令 + MCP 提示模板），`@` 是技能菜单，两者与普通
// 前缀补全分开：打 `/` 不该冒出会话标题，打 `@` 也不该冒出历史命令。
// 刚打 `/` 要立刻出内置命令：MCP 提示模板只取已经发现的（waitMs=0），
// 不为一个可能不存在的服务拖住整个菜单。
const commandCandidates = async (): Promise<AutocompleteCandidate[]> => [
  ...slashCandidates(),
  ...(await mcpPromptCandidates(0)),
];
// `@` 是技能选择入口：只列已启用的 Hub skill 和已安装的 app skill，选中后
// 插入 `@name `，后面接着写任务内容。引擎侧靠技能索引把这行点名读成显式选择
// （见 PromptAssembler.buildSkills）。match 只给名字：描述里的词不参与匹配，
// 否则一个技能会因为描述提到 "文件" 而出现在 @file 的意图里。
const skillCandidates = async (): Promise<AutocompleteCandidate[]> =>
  (await chat.listSkillMentions()).map((skill) => {
    const desc = skill.description.trim();
    return {
      label: desc ? `${skill.name} — ${desc.length > 80 ? `${desc.slice(0, 80)}…` : desc}` : skill.name,
      insert: `@${skill.name} `,
      kind: 'skill' as const,
      match: skill.name,
    };
  });
const composerSources = {
  extraCandidates: mcpPromptCandidates,
  commandCandidates,
  skillCandidates,
};
new InlineAutocomplete(promptEl, composerSources);
if (landingPrompt) new InlineAutocomplete(landingPrompt, composerSources);

// ── 11.3 ambiguity hint (read-only: show, never rewrite) ────────────────────
// When a typed path fits ≥2 files equally well, correction declines (no unique
// reading) and this shows the candidates instead. It reads the SAME warm,
// in-memory index correction uses — never awaited, never a glob on the keystroke
// path — and only after the chat has started (a cold index means "no hint",
// mirroring 11.2's honest failure mode). Same address as the autocomplete above;
// the two layers yield to each other (see ComposerAmbiguityHint).
const ambiguityHintsFor = (el: HTMLTextAreaElement) => (): AmbiguityHint[] => {
  if (!hasStartedChat) return [];
  const index = getPathIndex();
  if (index.length === 0) return [];
  // Same normalization the send path applies, so hint and correction agree on
  // what the token is.
  return findAmbiguousPaths(normalizeDraft(el.value), index);
};
const promptAmbiguity = new ComposerAmbiguityHint(promptEl, ambiguityHintsFor(promptEl));
const landingAmbiguity = landingPrompt ? new ComposerAmbiguityHint(landingPrompt, ambiguityHintsFor(landingPrompt)) : null;

// ── 输入历史（↑/↓ 翻回之前发过的指令，shell 口径，按会话分桶）──
// A 会话翻不到 B 会话发过的内容：每会话一份 ~/.pure/input-history/<id>.json
// （CLI REPL 用旧的全局文件，互不串台）。landing 与主输入框共享同一个仓库，
// 首条消息从哪个框发出都能被 ↑ 翻回来。浏览器模式退化为页面内按会话隔离。
// 发过的内容在 sendMessage / interject 两条路径上记。
const inputHistoryStore = new SessionInputHistoryStore();
const promptHistory = new ComposerInputHistory(promptEl, inputHistoryStore, () => chat.getSessionId());
const landingHistory = landingPrompt ? new ComposerInputHistory(landingPrompt, inputHistoryStore, () => chat.getSessionId()) : null;
// 模块求值陷阱：这里同步一路打到 chat.getSessionId() → activeNow() →
// openSession → makeActive，其回调链会摸到本模块更下方才声明的 UI 常量
// （turnVariantBar 那排）——每次启动都是一条 TDZ 未处理拒绝
// （~/.pure/gui_errors.log 2026-10-19 判例）。微任务把首次建会话推迟到本
// 模块求值完成之后；EOF 之前没有任何代码依赖它提前跑。
queueMicrotask(() => void promptHistory.load());
// ── Per-session composer drafts: a half-typed message survives refresh,
// restart and session switches. Same lifecycle as the input history above —
// the composer is ONE shared element, so without this the outgoing session's
// text simply became the incoming session's box content.
const composerDrafts = wireComposerDraft(promptEl, {
  getSessionId: () => chat.getSessionId(),
  onRestored: () => {
    autoResizePrompt();
    sendBtn.disabled = !promptEl.value.trim() && !pasteChips.hasAttachments();
  },
});
chat.onSessionIdChanged = (sessionId) => {
  reportInstanceSession(sessionId);
  void promptHistory.onSessionChanged(sessionId);
  landingHistory?.onSessionChanged(sessionId);
  composerDrafts.onSessionChanged(sessionId);
  // 会话各自的模型（多窗口隔离）此刻已生效——选择器/侧栏徽章/上下文面板
  // 必须跟着读当前会话的实际模型。不刷的话显示的是上个会话或全局默认的
  // 选择：用户拿着 A 会话的 poolside 以为在测 B 会话选的 xingchen（2026-11-06
  // 真机判例：选择器显示 xingchen、实跑 poolside，「答非所问」的真凶）。
  populateComposerSelects();
  updateSidebarModel();
};

// ── 回复版本条（重新生成 + ‹n/m› 切换，最后一轮）────────────────────────
// 条住 composer 上方：不挂转写流里就没有「被后续气泡/收尾卡顶位」的时序
// 问题，live 与重放两端共用同一个显隐口径（chat.getTurnVariantInfo）。
const turnVariantBar = document.getElementById('turn-variant-bar') as HTMLDivElement;
const tvPrev = document.getElementById('tv-prev') as HTMLButtonElement;
const tvPos = document.getElementById('tv-pos') as HTMLSpanElement;
const tvNext = document.getElementById('tv-next') as HTMLButtonElement;
const tvRegen = document.getElementById('tv-regen') as HTMLButtonElement;

function syncTurnVariantBar(): void {
  const info = chat.getTurnVariantInfo();
  if (!info) {
    turnVariantBar.hidden = true;
  } else {
    turnVariantBar.hidden = false;
    tvPos.textContent = `${info.active + 1}/${info.count}`;
    tvPrev.disabled = info.active <= 0;
    tvNext.disabled = info.active >= info.count - 1;
    tvRegen.textContent = t('turnVariants.regenerate');
  }
  syncUserEditButton();
}

// ── 编辑重发：最后用户气泡上的「编辑」入口 ─────────────────────────────
// 按钮由本函数统一挂/摘（先清后挂，只挂最后一个 user row）——live 流结束
// 与重放完成都会走到 syncTurnVariantBar，两端同一口径。挂 row 内右下角，
// hover 才显（不发认真模式的视觉噪音）。
function syncUserEditButton(): void {
  document.querySelectorAll('.user-edit-btn').forEach((button) => button.remove());
  if (chat.isStreaming()) return;
  const rows = document.getElementById('chat')?.querySelectorAll<HTMLElement>('.bubble-row.user');
  const lastRow = rows ? rows[rows.length - 1] : null;
  if (!lastRow) return;
  const button = document.createElement('button');
  button.className = 'user-edit-btn';
  button.type = 'button';
  button.textContent = t('turnVariants.edit');
  button.title = t('turnVariants.editTitle');
  button.addEventListener('click', () => {
    const text = chat.getLastUserTurnText();
    if (text) startEditResend(text);
  });
  lastRow.appendChild(button);
}

let editResendActive = false;
const editResendBanner = document.getElementById('edit-resend-banner') as HTMLDivElement;
const editResendLabel = document.getElementById('edit-resend-label') as HTMLElement;
const editResendCancel = document.getElementById('edit-resend-cancel') as HTMLButtonElement;

function startEditResend(text: string): void {
  editResendActive = true;
  restoreDraftToComposer(text);
  editResendLabel.textContent = t('turnVariants.editBanner');
  editResendCancel.textContent = t('turnVariants.cancel');
  editResendBanner.hidden = false;
}

function cancelEditResend(): void {
  editResendActive = false;
  editResendBanner.hidden = true;
  // 回填的文字留给用户处置（改发成新消息也行），只撤编辑态本身。
}

editResendCancel.addEventListener('click', cancelEditResend);

// 切换变体 = 内存链已换 + 已全量落盘，这里从盘重读当前会话整屏重放
// （复用冷恢复的渲染链，折叠/卡片/染色全一致）。读盘前后守会话竞态：
// 用户已切走就放弃，交给新会话自己的渲染。
async function reloadVisibleSessionTranscript(): Promise<void> {
  const sessionId = chat.getSessionId();
  const loaded = await loadSession(sessionId);
  if (!loaded || chat.getSessionId() !== sessionId) return;
  // 变体重放也补固化存档模型（幂等）：盘上是最新的选择时以此为准。
  chat.adoptSessionModel(sessionId, loaded.provider ?? '', loaded.model ?? '');
  const opened = chat.openSession(sessionId);
  await renderSessionMessages(loaded.snapshot, opened.host);
}

tvPrev.addEventListener('click', () => {
  const info = chat.getTurnVariantInfo();
  if (info && info.active > 0) void chat.switchTurnVariant(info.active - 1);
});
tvNext.addEventListener('click', () => {
  const info = chat.getTurnVariantInfo();
  if (info && info.active < info.count - 1) void chat.switchTurnVariant(info.active + 1);
});
tvRegen.addEventListener('click', () => {
  void chat.regenerateLastTurn();
});

chat.onTurnVariantsChanged((reason) => {
  if (reason === 'switched') void reloadVisibleSessionTranscript();
  // 'regenerated' 两个来源统一为刷条：重生成开始时流式已起、info 为 null
  // 即隐藏；落盘同步追加了新变体则刷新 ‹n/m›。
  syncTurnVariantBar();
});

// ── Batch task queue (single-flight per worktree since 4.2: tasks in the
// visible conversation run through the facade; tasks of OTHER worktrees run
// in parallel lanes against their still-live background controllers) ──
// Model + popover panel. Tasks persist to localStorage, so a reload resumes any
// that were still pending.
const taskQueue = new TaskQueue({
  chat,
  chatFor: (ctx) => chat.controllerFor(ctx.sessionId),
  getContext: () => ({ workspace: chat.getWorkspace(), sessionId: chat.getSessionId() }),
});
// 冷会话回收的否决钩子（审计批 4①）：队列在此会话上还有待跑/在跑任务时，
// 回收必须让路，否则 lane 的 controllerFor 拿到 null，任务当场搁浅。
chat.onReapGuard((sessionId) => taskQueue.hasActiveWorkFor(sessionId));

// ── Input-level time semantics ────────────────────────────────────────────
// "下午三点再跑一遍测试" must not start now. Only the queue can actually WAIT
// (its `dueAt` is persisted and re-arms its own timer across a reload), so the
// decision to hold is taken here and handed straight to it. Both echo surfaces
// quote the user's OWN words for the time when they gave any — showing only a
// resolved "15:00" reads like a schedule the user never asked for.
function scheduleTimedInput(request: TimedInputRequest): boolean {
  if (!Number.isFinite(request.at) || request.at <= Date.now()) return false;
  const label = describeTiming({ mode: 'at', at: request.at, text: request.timingText });
  const preview = request.displayText.length > 60 ? `${request.displayText.slice(0, 60)}…` : request.displayText;
  // Recorded as its own decision, in the same log as the routing ones: "when
  // does this run" is a second question about the same input, and a replay must
  // be able to see both.
  recordScheduledInput(prefetchTurnRoute(request.text, request.images), request.at);
  taskQueue.enqueue(request.text, { dueAt: request.at });
  chat.notifyStatus(`⏳ 排期好了：${label}自动开始「${preview}」——到点自己跑，不用你盯着。`);
  showToast(`⏳ 已排期：${label}执行`, 4000);
  return true;
}
setTimedInputSink(scheduleTimedInput);

/** The host-side gate: does this input name its own run time? Returns true when
 *  it was held, so the caller must not send it.
 *
 *  It sits at the HOST boundary (here / the interject key, not chat.send) for a
 *  hard reason: a send that already reached the engine resolves the same clock
 *  against "now" at a later moment, rolls to tomorrow, and quietly turns one
 *  scheduled run into a daily one. The queue's own dispatches call chat.send
 *  directly — one hop below this gate, so they can never be re-held. */
function holdIfScheduled(text: string, displayText: string, images: import('../shared/types').MessageImage[] = []): boolean {
  const prefetch = prefetchTurnRoute(text, images);
  if (!prefetch.defer || !prefetch.timing.at) return false;
  return scheduleTimedInput({ text, images, displayText, at: prefetch.timing.at, timingText: prefetch.timing.text });
}

// The parallel-task dock (4.3) was removed on 2026-09-23 (user decision): a
// floating bottom-right card per background streaming session duplicated what
// the sidebar's pulsing running dot already says — the session list is the
// single ambient surface for "this conversation is still working".

// ── Worktree wrap-up card (4.4) ──
// Diff preview + one-click merge-back/discard for the visible session when it
// works in an auto-created worktree (4.1) with unmerged work. Event-driven:
// refreshed on activation, running-state changes and after its own actions.
const worktreeFinishHost = document.getElementById('worktree-finish-host');
if (worktreeFinishHost) {
  const worktreeFinishDeps: WorktreeFinishCardDeps = {
    host: worktreeFinishHost,
    chat: {
      currentId: () => chat.getSessionId(),
      isRunning: (sessionId) => busySessionIdList().includes(sessionId),
      workspaceOf: (sessionId) => chat.controllerFor(sessionId)?.getWorkspace() ?? '',
    },
    // Plain-web dev mode has no execute_command bridge — no card, no noise.
    inspect: (worktreePath) => isTauriRuntime()
      ? inspectWorktreeFinish(tauriGitRunner(), worktreePath)
      : Promise.resolve(null),
    merge: (status) => mergeWorktreeBack(tauriGitRunner(), status),
    discard: (binding) => discardWorktree(tauriGitRunner(), binding),
    confirm: confirmDialog,
    notify: showToast,
    // The worktree is gone; give the session a live workspace again. This is
    // the normal commit path — if another session owns the repo root, the
    // usual 4.1 auto-worktree rule kicks in (isolation stays intact).
    onReleased: (repoRoot) => void workspace.commit(repoRoot).catch((err) => {
      console.error('[pure] post-merge workspace commit failed:', err);
    }),
  };
  const worktreeFinishCard = new WorktreeFinishCard(worktreeFinishDeps);
  bindWorktreeFinishCard(worktreeFinishHost, worktreeFinishCard);
  worktreeFinishCardRef = worktreeFinishCard;
  onRunningSessionsChanged(() => void worktreeFinishCard.refresh());
  void worktreeFinishCard.refresh();
}

// Display title for a session (5.2 notifications, 5.3 tray list): persisted
// row title first, else the workspace basename, else a stable id suffix.
async function resolveSessionTitle(sessionId: string): Promise<string> {
  const live = chat.controllerFor(sessionId)?.getWorkspace() ?? '';
  const row = (await loadSessionList()).find((s) => s.id === sessionId);
  return row?.title || workspaceBase(live) || `…${sessionId.slice(-4)}`;
}

// Sessions that are streaming OR hold unfinished round-close work (a pending
// 继续 chain, queued tasks, held inserts, …). A chain's ~1.2s inter-round gap
// (streaming=false) and a queue handoff must not read as "settled" — so the
// notification / tray / worktree surfaces all key off this merged set, and the
// true settle edge arrives when round-close dispatch goes idle (the set-change
// event it fires). See hasPendingCloseWork for the exact pending inventory.
function busySessionIdList(): string[] {
  const ids = new Set(runningSessionIdList());
  for (const id of chat.pendingWorkSessionIds()) ids.add(id);
  return [...ids];
}

// ── System notifications (5.2) ──
// A settled background session (done / waiting for your confirmation /
// failed — classified from the transcript tail) raises a native notification;
// clicking it jumps straight to that session (listener bound below). In the
// plain-web dev runtime there is no bridge — the notifier wires anyway and
// the notify step stays a silent no-op.
const settleNotifier = new SettleNotifier({
  runningIds: () => busySessionIdList(),
  currentId: () => chat.getSessionId(),
  windowVisible: async () => {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      return await getCurrentWindow().isVisible();
    } catch {
      // No window API — DOM visibility is the best available signal.
      return !document.hidden;
    }
  },
  hostOf: (sessionId) => chat.sessionHost(sessionId),
  messagesOf: (sessionId) => chat.controllerFor(sessionId)?.getMessages() ?? null,
  titleOf: (sessionId) => resolveSessionTitle(sessionId),
  notify: async (payload) => {
    if (!isTauriRuntime()) return;
    await tauriInvoke('send_turn_notification', { notification: payload });
    // 通知发出去 = 用户当时没在看：进未读账，钉在 Dock 上等回看。
    const ledger = loadUnreadSettles();
    ledger[payload.sessionId] = (ledger[payload.sessionId] ?? 0) + 1;
    localStorage.setItem(UNREAD_SETTLES_KEY, JSON.stringify(ledger));
    pushDockBadge();
  },
});
onRunningSessionsChanged(() => settleNotifier.refresh());

// ── Dock badge for unread background results (2026-10-27 后台异步三小片) ──
// The unread ledger rides localStorage (survives restarts — an unseen result
// stays visible until seen); revealSession (notification click / tray 前往)
// is the single "user is now looking" entry and clears the session's count.
// Rust's set_dock_badge is a no-op off macOS.
const UNREAD_SETTLES_KEY = 'pure_unread_settles';
function loadUnreadSettles(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(UNREAD_SETTLES_KEY) ?? '{}') as Record<string, number>;
  } catch {
    return {};
  }
}
function pushDockBadge(): void {
  if (!isTauriRuntime()) return;
  const total = Object.values(loadUnreadSettles()).reduce((sum, n) => sum + n, 0);
  void tauriInvoke('set_dock_badge', { count: total }).catch(() => undefined);
}
function clearUnreadSettles(sessionId: string): void {
  const ledger = loadUnreadSettles();
  if (!ledger[sessionId]) return;
  delete ledger[sessionId];
  localStorage.setItem(UNREAD_SETTLES_KEY, JSON.stringify(ledger));
  pushDockBadge();
}
void pushDockBadge();

// ── Tray running-session list (5.3) ──
// The frontend owns session state; every running-set change re-resolves the
// titles and pushes a fresh snapshot to Rust, which rebuilds the tray menu
// wholesale. Menu clicks come back as tray-open-session / tray-cancel-session
// (listeners bound below). Plain-web runtime has no tray — skip the push.
async function pushTraySessions(): Promise<void> {
  if (!isTauriRuntime()) return;
  const ids = busySessionIdList();
  const titles = await Promise.all(ids.map((id) => resolveSessionTitle(id)));
  const items = buildTraySessionItems(ids, (id) => titles[ids.indexOf(id)]);
  await tauriInvoke('update_tray_sessions', { sessions: items });
}
onRunningSessionsChanged(() => void pushTraySessions());
void pushTraySessions();

// ── Scheduled tasks (frontend scheduler) ──
// Schedules live in the config (Settings → 定时任务). A due task enqueues into
// the queue; it is skipped for that cycle while a chat turn is active so it
// never hijacks an in-progress conversation.
const scheduler = new Scheduler({
  queue: taskQueue,
  isBusy: () => chat.isStreaming(),
});
scheduler.start();

// ── Composer quick selectors (mode + model) ──
// Both the chat composer and the landing hero have the same pair of frameless
// dropdowns that write straight into the config the Settings panel uses
// (config.taskMode, provider + model). populateComposerSelects() rebuilds the
// <option> lists and re-syncs the values — it is called on boot and after
// every settings save so the selects always mirror the persisted config. The
// change listeners are attached ONCE in wireComposerSelects (to the <select>
// elements, not the options), so re-populating never duplicates them.

const MODE_SELECT_IDS = ['composer-mode-select', 'landing-mode-select'] as const;
const MODEL_SELECT_IDS = ['composer-model-select', 'landing-model-select'] as const;

// Custom in-page dropdowns (ComposerSelect) replace the former native
// <select> elements: macOS WKWebView under Tauri's drag-drop handler dismisses
// native select popups instantly, which made models unselectable.
const modeSelects = new Map<string, ComposerSelect>();
const modelSelects = new Map<string, ComposerSelect>();

function ensureComposerSelects(): void {
  for (const id of MODE_SELECT_IDS) {
    if (modeSelects.has(id)) continue;
    const host = document.getElementById(id);
    if (!host) continue;
    modeSelects.set(id, new ComposerSelect(host, (value) => {
      const cfg = loadConfig() ?? defaults();
      cfg.taskMode = value as PureConfig['taskMode'];
      persistConfig(cfg);
      invalidateConfigCache();
      showToast(t('composer.modeSaved'));
    }, t('composer.mode.title')));
  }
  for (const id of MODEL_SELECT_IDS) {
    if (modelSelects.has(id)) continue;
    const host = document.getElementById(id);
    if (!host) continue;
    modelSelects.set(id, new ComposerSelect(host, (value) => {
      const cfg = loadConfig() ?? defaults();
      const providerId = value.split('::')[0] || value;
      const model = value.split('::')[1];
      cfg.provider = providerId as ProviderId;
      cfg.model = model !== undefined ? (modelListForProvider(cfg, providerId)[Number(model)] ?? defaultModelFor(providerId)) : defaultModelFor(providerId);
      // 会话级覆盖先行（多窗口各自选模型）：本会话立即以此生效，且随存档
      // 落 session.json（重启后模型跟会话回来）；写盘只是更新全局默认
      // （新窗口初值），不动别的窗口。
      chat.setActiveSessionModel(providerId, cfg.model);
      persistConfig(cfg);
      invalidateConfigCache();
      // updateSidebarModel() cascades into the status footer + context panel.
      updateSidebarModel();
      showToast(t('composer.modelSaved'));
    }, t('composer.model.title')));
  }
}

function populateModeSelect(cs: ComposerSelect, cfg: PureConfig): void {
  const modes: Array<[PureConfig['taskMode'], string]> = [
    ['auto', t('composer.mode.auto')],
    ['yolo', t('composer.mode.yolo')],
    ['plan', t('composer.mode.plan')],
    ['build', t('composer.mode.build')],
  ];
  cs.setOptions(modes.map(([value, label]) => ({ value, label })), cfg.taskMode ?? 'auto');
}

/** Every selectable model for the providers whose credentials are configured
 *  (key present, or key marked 非必须 / keyless local) — the one source both
 *  the dropdown (populateModelSelect) and the /model command read, so the two
 *  can never disagree on what is selectable. Order follows the registry
 *  (keyed providers, then customs). 2026-11-10 定案：不再做可用性探测判断
 *  （opencode/claude-code 式配置即列表），列表内容就是 providerHasKey 一条缝。 */
function modelOptionsForConfig(cfg: PureConfig): Array<ModelEntry & { value: string }> {
  const out: Array<ModelEntry & { value: string }> = [];
  const appendProvider = (provider: string, providerLabel: string): void => {
    modelListForProvider(cfg, provider).forEach((model, index) => {
      out.push({ value: `${provider}::${index}`, provider, model, providerLabel });
    });
  };
  const hidden = new Set(cfg.hiddenProviders ?? []);
  for (const p of PROVIDERS) {
    if (hidden.has(p.id) || !providerHasKey(cfg, p.id)) continue;
    appendProvider(p.id, t(p.i18nKey));
  }
  for (const c of cfg.customProviders ?? []) {
    if (!providerHasKey(cfg, c.id)) continue;
    appendProvider(c.id, c.name);
  }
  return out;
}

function populateModelSelect(cs: ComposerSelect, cfg: PureConfig): void {
  const entries = modelOptionsForConfig(cfg);
  const currentModel = cfg.model?.trim() || '';
  let selectedValue = '';
  const options = entries.map((entry) => {
    if (entry.provider === cfg.provider && entry.model === currentModel) selectedValue = entry.value;
    return { value: entry.value, label: entry.model, hint: entry.providerLabel };
  });
  // 诚实显示：config 指着一个不在可用列表里的模型时，trigger 显示「—」，
  // 不认领第一个可用模型——那会让用户以为自己在用它。修法由状态栏 ⚠ 与
  // 空态条目给，绝不静默改配置（自动改配置是被否的闭环形状）。
  const strict = Boolean(cfg.provider && currentModel);
  cs.setOptions(options, selectedValue || undefined, {
    strictSelection: strict,
    // 列表为空 = 没有任何已配置供应商（去设置配置），不再有「检查中」态——
    // 2026-11-10 拆可用性探测门禁，列表即时即真。
    emptyAction: options.length === 0
      ? {
          label: t('composer.model.checkSettings'),
          onPick: () => { void openSettings(); },
        }
      : undefined,
  });
}

function populateComposerSelects(): void {
  ensureComposerSelects();
  const cfg = effectiveModelConfig() ?? defaults();
  for (const cs of modeSelects.values()) {
    cs.setTriggerTitle(t('composer.mode.title'));
    populateModeSelect(cs, cfg);
  }
  for (const cs of modelSelects.values()) {
    cs.setTriggerTitle(t('composer.model.title'));
    populateModelSelect(cs, cfg);
  }
}

function wireComposerSelects(): void {
  populateComposerSelects();
}

// ── Context panel display ──

/** 本会话生效的模型配置：会话级覆盖（chat.setActiveSessionModel，2026-11-06
 *  多窗口各自选模型，模型跟会话存档走）优先于全局 config。所有「当前用的是
 *  哪个模型」的显示与下拉回填都读这里；config.json 的 model 只是默认与新窗
 *  口初值。 */
function effectiveModelConfig(): PureConfig | null {
  const base = loadConfig();
  const override = chat.activeSessionModel();
  if (!base || !override) return base;
  return { ...base, provider: override.provider as ProviderId, model: override.model };
}

/** Provider display label, resolving custom providers by their saved name and
 *  built-in providers by their per-provider override (Settings → LLM). */
function providerDisplayLabel(cfg: PureConfig | null): string {
  if (!cfg) return '';
  return customProviderLabel(cfg.customProviders ?? [], cfg.provider, cfg.providerOverrides);
}

function updateContextPanelModel() {
  const cfg = effectiveModelConfig();
  const model = document.getElementById('context-model');
  if (!model) return;
  model.textContent = cfg?.model ? `${providerDisplayLabel(cfg)} · ${cfg.model}` : (cfg?.provider ? providerDisplayLabel(cfg) : t('context.model.notConfigured'));
}

/** Persistent status footer: workspace · model · live state · version. */
function updateStatusBar() {
  const cfg = effectiveModelConfig();
  const ws = chat.getWorkspace();

  // Workspace shortcut (left) — same ghost-button language as the sidebar.
  const wsBtn = document.getElementById('status-workspace');
  const wsText = document.getElementById('status-workspace-text');
  if (wsBtn) {
    wsBtn.classList.toggle('has-workspace', !!ws);
    wsBtn.title = ws || t('workspace.browseTitle');
    wsBtn.setAttribute('aria-label', ws || t('workspace.browseTitle'));
  }
  if (wsText) {
    wsText.textContent = ws || t('workspace.none');
    wsText.title = ws || '';
  }

  // Model badge — same format as the sidebar model chip.
  const model = document.getElementById('status-model');
  if (model) {
    model.textContent = cfg?.model
      ? `${providerDisplayLabel(cfg)} · ${cfg.model}`
      : (cfg?.provider ? providerDisplayLabel(cfg) : t('context.model.notConfigured'));
    model.title = cfg?.model ? cfg.model : '';
  }

  // Live state dot + text (busy while the agent is generating). When no
  // provider is configured the model badge already reads 未配置 — the state
  // text must match instead of claiming 就绪 while the composer is disabled.
  const bar = document.getElementById('status-bar');
  const statusText = document.getElementById('status-text');
  const busy = chat.isStreaming();
  if (bar) bar.classList.toggle('busy', busy);
  if (statusText) {
    statusText.textContent = busy
      ? t('status.generating')
      : (cfg?.provider ? t('status.ready') : t('status.notConfigured'));
  }

  // App version pill (right).
  const version = document.getElementById('status-version');
  if (version) version.textContent = appVersion ? `v${appVersion}` : '';
}

function updateContextPanelStage(streaming = chat.isStreaming()) {
  updateStatusBar();
}

// ── Boot splash ──
// The branded splash (index.html #boot-splash) covers the window from first
// paint while the app initializes. dismissBootSplash() reveals the landing
// once it has been painted AND a short minimum display time has passed, so
// fast machines get a smooth transition instead of a blink. The 6s no-JS
// failsafe lives in critical.css (this module can fail to evaluate at all).
const bootStartedAt = performance.now();
let bootSplashDismissed = false;

function dismissBootSplash(minVisibleMs = 450): void {
  if (bootSplashDismissed) return;
  const splash = document.getElementById('boot-splash');
  if (!splash) { bootSplashDismissed = true; return; }
  bootSplashDismissed = true;
  // macOS 画面冻结两件（2026-11-21）：关掉 WKWebView 的遮挡检测（防再次
  // 停帧），并起帧停自愈（rAF 停够久就发一次原生命令强制重绘）。
  // 2026-11-26 冻结复现判例：boot 时一次性调用会 applied:false（WKWebView
  // 视图尚浅、递归找不到响应 selector 的层），禁用补丁没打上 → occlusion
  // suspension 活着 → 窗口被覆盖后停帧 368s 不恢复（frame_stall frames=0
  // 实证）。改为指数重试直到补丁真正打上。
  startFrameWatchdog();
  const applyOcclusionOff = async (attempt: number): Promise<void> => {
    try {
      const core = await loadTauriCore();
      if (!core) return;
      const applied = (await core.invoke('set_webview_occlusion_detection', { enabled: false })) === true;
      // 平台闸（2026-11-27 双窗口日志判例）：该开关是 macOS 专属（非 macOS
      // 恒 false），Windows 上的重试从根上是在重试一个不存在的开关——每窗
      // 4 条无效 retry 纯噪声。非 macOS 一次即停。
      const isMac = /Mac/i.test(navigator.platform || navigator.userAgent);
      if (!applied && isMac && attempt < 4) {
        const delays = [2_000, 8_000, 20_000, 45_000];
        setTimeout(() => void applyOcclusionOff(attempt + 1), delays[attempt] ?? 45_000);
      }
    } catch { /* 非 macOS 或旧后端：静默 */ }
  };
  void applyOcclusionOff(0);
  const wait = Math.max(0, minVisibleMs - (performance.now() - bootStartedAt));
  setTimeout(() => {
    // Two rAFs guarantee the landing page has actually painted before the
    // fade starts — otherwise the reveal could flash a blank background.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      splash.classList.add('boot-dismiss');
      document.getElementById('chat-view')?.classList.add('boot-reveal');
      const remove = () => splash.remove();
      splash.addEventListener('transitionend', remove, { once: true });
      setTimeout(remove, 600); // fallback if transitionend never fires
    }));
  }, wait);
}

// 终极兜底：关键初始化异常或挂起时，最多 10s 强制撤掉 splash，保证用户能进
// 到界面（可能处于退化状态，但不会永远卡在加载页）。
setTimeout(() => {
  if (!bootSplashDismissed) {
    console.warn('[pure] boot splash force-dismissed after timeout');
    dismissBootSplash(0);
  }
}, 10000);

/** Run non-essential work after the landing is revealed, in idle slots
 * (falls back to a short timeout where requestIdleCallback is missing). */
function deferToIdle(fn: () => void): void {
  const idle = (window as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void }).requestIdleCallback;
  if (idle) {
    idle(() => fn(), { timeout: 500 });
  } else {
    setTimeout(fn, 200);
  }
}

// ── Init ──
// Startup is split into a CRITICAL path and a DEFERRED path so the landing
// page becomes interactive as early as possible:
//   • critical — theme/language (applySavedAppearance), landing mode, the
//     composer's mode/model dropdowns and input enablement: everything the
//     landing hero needs. dismissBootSplash() runs as soon as this finishes.
//   • deferred — status-bar chrome, session list, drag & drop, version fetch:
//     all safe to run in idle slots after the first reveal, so none of it can
//     delay the first paint or the splash transition.
(async () => {
  tagPlatform();
  await initConfigFile();
  // 刀 3：盘上 config.json 的自定义表现形式卡 → 表现库 + 围栏路由（启动注册）；
  // 同款 loader 注给 ToolRegistry——GUI 引擎（CodingAgent）在 webview 里跑，
  // 它的 presentation_guide 惰性加载走这里而不是 cliConfig（node:fs 进不了
  // 浏览器 bundle）。
  setCustomPresentationCardsLoader(() => loadConfig()?.presentationCards);
  syncPresentationCardsFromConfig(loadConfig()?.presentationCards);
  setRichPresentationPreference(loadConfig()?.richPresentation);
  // P1-2（2026-11-13 性能审计）：历史截图降级开关跟配置走（默认开；关掉即
  // 回到「每轮重传全部历史原图」的旧行为）。
  setHistoricalImagePolicy({ enabled: loadConfig()?.trimHistoricalImages !== false });
  // LLM 预热目标跟本会话覆盖走（多窗口各自选模型）：不注入的话预热循环
  // 永远打全局 config 的端点，被覆盖选中的模型端点零预热、每回合付全款握手。
  setWindowModelOverrideGetter(() => chat.activeSessionModel());
  applySavedAppearance();
  await applySoulOverrideFromDisk();
  applySavedCharacterProfile();
  // 冷启动就把运行时/网络探测放到后台：用户阅读 landing 页期间 sys_info 已完成，
  // 首条消息不再在关键路径上等环境探针（与 memoryStore.warmUp() 同一预热模式）。
  void ensureRuntimesProbed();
  chat.setWorkspace('');
  wireComposerSelects();
  checkLandingState();
  enableInputIfReady();
  // 启动即聚焦输入框（2026-11-08 用户定调：pure 默认打开就能直接打字）。
  // boot splash 只是视觉覆盖层，DOM focus 立即生效，reveal 后光标已在框内。
  // 启动无会话恢复路径，落地页 landing 输入框就是唯一入口。
  landingPrompt.focus();
  // Corner chrome reveal (CSS): the top-left sidebar toggle and top-right
  // settings button are hidden while the pointer is outside the app window
  // and fade in when it enters. `mousemove` inside the window shows them;
  // `mouseleave` on the root document schedules a delayed hide (fires when
  // the pointer leaves the webview). The delay lets a quick departure — e.g.
  // overshooting toward the corner buttons themselves — keep the buttons
  // visible instead of blinking them out and back under the cursor, which is
  // where accidental clicks come from. classList is idempotent, so the
  // high-frequency mousemove is safe — it only ever adds, never churns the
  // DOM.
  const CHROME_HIDE_DELAY_MS = 1000;
  const appShell = document.getElementById('main');
  if (appShell) {
    let hideChromeTimer: ReturnType<typeof setTimeout> | undefined;
    const revealChrome = (): void => {
      if (hideChromeTimer) {
        clearTimeout(hideChromeTimer);
        hideChromeTimer = undefined;
      }
      appShell.classList.add('window-hover');
    };
    document.addEventListener('mousemove', revealChrome, { passive: true });
    // 「鼠标在窗口里」不总会产生 mousemove：Alt+Tab / 点任务栏把窗口拉回前台时
    // 指针可能就停在窗口内却没有任何移动事件，window-hover 便一直缺失——右上角
    // 设置按钮停在 pointer-events:none，那片区域的点击穿透到子 agent 卡片上
    // （2026-10-07 用户报「设置按钮被卡片遮住、点不动」）。鼠标真正进入视图、
    // 以及窗口重新获得焦点，都算「人在窗口前」，补上这两个信号。
    document.addEventListener('mouseenter', revealChrome, { passive: true });
    window.addEventListener('focus', revealChrome);
    // 最小化→Dock 唤回后窗口恢复 key（Rust show_all_windows 补刀），但 DOM
    // 焦点可能停在 body（最小化前没点过输入框），打字落空（2026-11-13 焦点
    // 死锁案的边角）。窗口重新获得焦点时，若焦点不在可见的输入框上，补给它。
    window.addEventListener('focus', () => {
      const ae = document.activeElement;
      if (ae instanceof HTMLTextAreaElement) return;
      const onLanding = document.getElementById('chat-view')?.classList.contains('landing') ?? false;
      const target = (onLanding
        ? document.getElementById('landing-prompt')
        : document.getElementById('prompt')) as HTMLTextAreaElement | null;
      if (target && !target.disabled) target.focus();
    });
    document.documentElement.addEventListener('mouseleave', () => {
      if (!hideChromeTimer) {
        hideChromeTimer = setTimeout(() => {
          hideChromeTimer = undefined;
          appShell.classList.remove('window-hover');
        }, CHROME_HIDE_DELAY_MS);
      }
    });
  }
  // Bind folder buttons on the critical path. The native dialog bridge is
  // preloaded by workspace.ts, so a first click can open the macOS picker
  // immediately instead of waiting for the idle bootstrap callback.
  workspace.init();
  window.addEventListener('pagehide', () => {
    void flushSessionSaves();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void flushSessionSaves();
  });
  setupWindowChrome();
  // 无边框窗口边缘 resize 热区(4 边+4 角)+ 原生热区灭活(2026-11-09 卡死判例)
  setupResizeZones();
  // 多实例：本窗注册实例编号（标题 pure #N + 标题栏徽标），并接收别的窗口
  // 发来的操作请求（发消息 / 切会话 / 读状态）。
  void setupInstanceControl({
    getState: () => {
      const messages = chat.getMessages();
      const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant' && m.content.trim());
      return {
        sessionId: chat.getSessionId(),
        streaming: chat.isStreaming(),
        workspace: chat.getWorkspace(),
        lastAssistantMessage: lastAssistant?.content.trim() ?? '',
      };
    },
    sendMessage: (text) => {
      return doSend(text);
    },
    openSession: (sessionId) => {
      void sessionSidebar.load(sessionId);
    },
    putDraft: (text) => {
      const onLanding = document.getElementById('chat-view')?.classList.contains('landing') ?? false;
      const el = (onLanding ? landingPrompt : promptEl) as HTMLTextAreaElement | null;
      if (!el) return;
      el.value = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.focus();
    },
  });
  dismissBootSplash();
  // Preload the memory embedder (WASM + model) so the first message of a new
  // chat never blocks on the one-time load. Deferred to an idle slot (NOT run
  // inline on the critical path): the transformers.js module evaluation + WASM
  // runtime init are CPU-heavy on the main thread, and on slower Intel Macs
  // running them right after the splash competed with the user's first click —
  // notably the native folder picker, whose AppKit init then had to wait and
  // felt frozen. Best-effort; a failure just means the next search pays the
  // load as before.
  deferToIdle(() => {
    void memoryStore.warmUp().catch(() => {});
  });

  deferToIdle(async () => {
    // Feature styles are a separate CSS chunk. Await it before the deferred
    // controllers so the first tool/session render never flashes unstyled.
    // Error isolation: a throw in any single deferred step must not silently
    // skip the rest (e.g. an unbound session sidebar for the whole session).
    try {
      await loadDeferredStyles().catch((err) => {
        console.error('[pure] deferred styles failed:', err);
      });
      workspace.refresh();
      updateSidebarModel();
      updateContextPanelStage();
      sessionSidebar.refresh();
      sessionSidebar.init();
      // Multi-window: a secondary window boots scoped to the session named in
      // its URL (?session=<id>) — the same app, one conversation per window.
      const bootSession = new URLSearchParams(location.search).get('session');
      if (bootSession) void sessionSidebar.load(bootSession);
      initPathLinks();
      // 首启代理引导：GUI 就绪后静默探测一次系统代理，机器上有代理而应用内
      // 代理没开时弹一次非阻塞引导卡（每次启动至多一次，详见 proxyOnboarding.ts）。
      // 放 idle 路径不占关键启动链路，也绝不挂在聊天失败路径上。
      void maybeOfferProxyOnboarding();
      // Background memory decay: Harness only decays at session start (1h
      // throttle), so idle apps never forget. A timer re-runs decay after the
      // throttle window elapses — see src/ui/memoryDecayTimer.ts.
      // `notify` is the P1-2 overlay-revert gate's "出卡": a revert changes which
      // persona text gets loaded, and the user has to hear about that from the
      // app, not from a role that quietly started behaving like its old self.
      startMemoryDecayTimer({ notify: showToast });
      // Idle sleep-time evolution: reflect on finished sessions / route advice
      // while nobody is chatting (30min min gap, busy ⇒ yield). See
      // src/ui/evolutionOrchestratorTimer.ts.
      // `notify` is the 13.2 archive gate's "出卡": archiving takes a role off the
      // delegation surface, and the user has to hear about that from the app, not
      // from a tool call that stopped happening.
      startEvolutionOrchestratorTimer({
        isBusy: () => chat.isStreaming(),
        getWorkspace: () => chat.getWorkspace(),
        notify: showToast,
      });
      // Stats panel: subscribe to per-session updates + draw the empty state.
      chat.onSessionStatsChanged(() => {
        renderSessionStats();
        sessionSidebar.refreshIdle();
      });
      chat.onWorkspaceSnapshotChanged((available) => {
        document.querySelectorAll<HTMLButtonElement>('.undo-write-btn').forEach((button) => {
          button.hidden = !available;
          button.disabled = chat.isStreaming();
        });
        document.querySelectorAll<HTMLButtonElement>('.compact-context-btn').forEach((button) => {
          button.disabled = chat.isStreaming();
        });
      });
      renderSessionStats();
      void fetchAppVersion().then((version) => {
        appVersion = version;
        const el = document.getElementById('landing-version');
        if (el) el.textContent = `v${version}`;
        updateStatusBar();
      });
    } catch (err) {
      console.error('[pure] deferred init failed:', err);
    }
  });
  // Silent update probe: defer long enough for the boot splash + landing to
  // reveal before the version check hits the network. Named constant so the
  // delay is discoverable/tunable instead of a bare magic number.
  const UPDATE_CHECK_DELAY_MS = 3_000;
  setTimeout(() => checkForUpdatesSilently(), UPDATE_CHECK_DELAY_MS);
})().catch(err => {
  console.error('[pure] init failed:', err);
  dismissBootSplash();
});

/** Ensure the landing class is set correctly based on chat state */
function checkLandingState() {
  if (!hasStartedChat) {
    chatView.classList.add('landing');
  } else {
    chatView.classList.remove('landing');
  }
}

/** Transition from landing to chat view */
function enterChatMode() {
  if (hasStartedChat) return;
  hasStartedChat = true;
  chatView.classList.remove('landing');
  // The composer model selector was populated at startup with the initial
  // config; the user may have changed the model on the landing selector since
  // then — sync it so the chat input shows the correct model.
  populateComposerSelects();
  updateContextPanelStage();
  promptEl.focus();
}

/** Update sidebar model badge from config */
function updateSidebarModel() {
  const cfg = effectiveModelConfig();
  const el = document.getElementById('sidebar-model');
  if (!el) return;
  const base = cfg?.model ? `${providerDisplayLabel(cfg)} · ${cfg.model}` : (cfg?.provider ? providerDisplayLabel(cfg) : '');
  el.textContent = base;
  updateContextPanelModel();
  // updateContextPanelStage() already refreshes the status footer.
  updateContextPanelStage();
}

/** Reset to landing state for a new conversation */
function goToLanding() {
  hasStartedChat = false;
  queuedWhileStreaming = null;
  pasteChips.clear();
  updateContextPanelStage(false);
  chatView.classList.add('landing');
  landingPrompt.value = '';
  landingPrompt.style.height = 'auto';
  syncLandingHasText();
  landingSend.disabled = !landingPrompt.value.trim() && !pasteChips.hasAttachments();
}

/** Tag the platform for CSS (Windows WebView2 renders crisper with ClearType
 * subpixel AA; macOS keeps its preferred grayscale antialiasing). Runs before
 * any config-dependent setup so it applies even on a first-run profile. */
function tagPlatform(): void {
  if (/Windows/i.test(navigator.userAgent) || navigator.platform?.startsWith('Win')) {
    document.documentElement.setAttribute('data-platform', 'win');
  }
}

/** Apply saved theme, language, font size, and density on initial load */
function applySavedAppearance() {
  const cfg = loadConfig();
  if (!cfg) return;

  if (cfg.theme === 'system') {
    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    document.documentElement.setAttribute('data-theme', prefersDark ? 'dark' : 'light');
  } else {
    document.documentElement.setAttribute('data-theme', cfg.theme);
  }

  updateLanguage(cfg.language as I18nLanguage);

  document.documentElement.style.setProperty('--font-size',
    cfg.fontSize === 'small' ? '13px' : cfg.fontSize === 'large' ? '15px' : '14px');
  document.documentElement.style.setProperty('--spacing',
    cfg.density === 'compact' ? '8px' : cfg.density === 'spacious' ? '16px' : '12px');
}

/**
 * 人格轨道 刀 5 — 把配置里的活跃性格内核注入运行时。
 *
 * 必须在**任何一轮对话之前**跑（critical path 里紧跟 applySavedAppearance），
 * 否则第一轮用的还是默认内核。注入只影响之后取值的人，读者分两类：
 *   · 决策面阈值（Planner / adaptiveControl / inputDecision）**每次真读**，本会话
 *     下一次调用就是新值；
 *   · 提示词两张投影（PromptAssembler 的 character_core / character_expression）
 *     与子代理继承（SubagentOrchestrator）在会话开始后取值——Harness 会把首次
 *     装配的 system prompt 逐字冻结（保 provider 侧缓存前缀稳定），所以同一个
 *     会话中途换内核，提示词要到下个会话才换。
 *
 * 认不出的 id 由 setActiveCharacterProfile 挡下（保持默认内核），这里不报错：
 * 手改配置或版本回退留下的陈旧值不该炸启动。
 */
function applySavedCharacterProfile(): void {
  setActiveCharacterProfile(loadConfig()?.characterProfileId);
}

/**
 * SOUL.md 运行时覆盖层的 GUI 读盘（2026-11-06）。GUI 只做 global 层：
 * `~/.pure/SOUL.md`（WebView 不能拉 node:fs，读盘走 Tauri invoke；CLI 侧
 * 另有 workspace 覆盖层，见 character/soulOverrideIO.ts）。覆盖必须在
 * applySavedCharacterProfile 之前落位——覆盖生效点是 activeCharacterProfile()
 * 的读取瞬间，先选内核再铺覆盖会把首条消息打在内置人格上。
 *
 * 缺文件/读不了 = 缺省走内置（静默，与 CLI readSoulAt 同语义）；覆盖文本被
 * 校验拒绝时 toast 一行（拒绝原因已落 trace，soul_override 事件），人不能
 * 对「改了人格却没生效」全盲。
 */
async function applySoulOverrideFromDisk(): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    const { homeDir, join } = await import('@tauri-apps/api/path');
    const pureHome = await join(await homeDir(), '.pure');
    const raw = await tauriInvoke<string | null>('read_file', { workspace: pureHome, path: 'SOUL.md' });
    if (typeof raw !== 'string' || !raw.trim()) return;
    const report = applySoulOverrideTexts({ global: raw });
    for (const rejection of report.rejected) {
      showToast(`[soul] ${rejection.id}/${rejection.face} 覆盖被拒：${rejection.reason}`, 6000);
    }
  } catch {
    // 缺文件或读盘失败 = 缺省，内置人格照常生效。
  }
}

let sessionRestoreToken = 0;

// ── Session-loading transition ──
// Opening a historical conversation can take a moment (disk read + one bubble
// per rAF yield), so the content area shows a semi-transparent loading
// overlay the instant a session card is clicked, then fades it out and fades
// the restored transcript in when the restore completes. The overlay lives in
// #chat-view and never blocks the sidebar or composer.
let sessionLoadingEl: HTMLElement | null = null;

function showSessionLoading(): void {
  if (sessionLoadingEl) return; // already visible
  const host = document.getElementById('chat-view');
  if (!host) return;
  const overlay = document.createElement('div');
  overlay.id = 'session-loading-overlay';
  overlay.setAttribute('role', 'status');
  overlay.setAttribute('aria-live', 'polite');
  overlay.innerHTML =
    `<span class="session-loading-ring" aria-hidden="true"></span>` +
    `<span class="session-loading-label">${t('session.loading.history')}</span>`;
  sessionLoadingEl = overlay;
  host.appendChild(overlay);
  // One frame later the element is in the DOM, so the opacity transition from
  // 0 → 1 actually animates (a same-frame class toggle would jump instantly).
  requestAnimationFrame(() => overlay.classList.add('visible'));
}

function hideSessionLoading(): void {
  const overlay = sessionLoadingEl;
  sessionLoadingEl = null;
  if (!overlay) return;
  overlay.classList.remove('visible');
  // Wait for the fade-out before removing the node so the transition is
  // visible; the fallback timer covers reduced-motion / stalled frames.
  const remove = () => overlay.remove();
  overlay.addEventListener('transitionend', remove, { once: true });
  setTimeout(remove, 220);
}

async function renderSessionMessages(snapshot: SessionSnapshotV2, hostEl?: HTMLElement) {
  // 活动档案同路进投影：孤儿委派卡（结算 ToolResult 没赶上落盘）据此重建
  // 「用户暂停/停掉」的中断结算（第四刀收尾），普通调用保持原兜底。
  // 上个进程丢掉的后台委派（2026-11-18 档二续）：投影发生在 loadFromStorage
  // 改写模型面之前，所以判据直接取快照里仍挂 deferred 的收执——卡面据此渲
  // 灰态「已中断」，而不是把「已受理」当完成。
  const interruptedCallIds = findInterruptedDelegations(snapshot.modelContext.messages).map((d) => d.toolCallId);
  const blocks = projectCanonicalSession(snapshot.events, snapshot.transcript, snapshot.uiState?.agentActivities, interruptedCallIds);
  const grouped = groupConversationTurns(blocks);
  const segments = segmentConversationTurns(grouped.turns);
  const restoreGroups = [
    ...(grouped.preamble.length > 0 ? [{ blocks: grouped.preamble, historical: false, segment: null }] : []),
    ...segments.map(segment => ({
      blocks: segment.turns.flatMap(turn => turn.blocks),
      historical: segment.historical,
      segment,
    })),
  ];
  const restoreToken = ++sessionRestoreToken;
  const isCurrentRestore = (): boolean => restoreToken === sessionRestoreToken;
  enterChatMode();
  chat.loadFromStorage(snapshot);

  // The transcript content belongs to the session's own host element (a cold
  // session is rendered into the host its controller owns), while scroll
  // pinning/auto-scroll stays on the shared #chat scroll box.
  const scrollContainer = document.getElementById('chat')!;
  const chatEl = hostEl ?? scrollContainer;
  // 从盘重建前回收旧子树里的地图：这一步是真丢弃（内容马上重渲染），不回收
  // 的活 Leaflet 实例跟着每次重建漏一个（审计批 4②）。先同步收册再清空——
  // 回收是懒加载异步的，等 import 落定画布已被清出子树，扫描必空。有图才
  // 懒加载模块——leafletMap eager import leaflet，无脑引入会把启动拖上地图包。
  const canvases = [...chatEl.querySelectorAll<HTMLElement>('.map-canvas, .map-lightbox-canvas')];
  chatEl.innerHTML = '';
  if (canvases.length > 0) {
    void import('./leafletMap')
      .then((m) => m.disposeCanvases(canvases))
      .catch(() => {});
  }
  chat.mountAgentActivityPanel();
  // A disk restore is 'pending' until it finishes while still current. A
  // superseded restore stays 'pending' so a later warm re-open rebuilds the
  // transcript from disk instead of re-showing the half-restored host.
  chatEl.dataset.restored = 'pending';
  // Same coalesced scroll machinery as live streaming (chat.ts), so the
  // one-shot restore scroll joins the shared rAF budget instead of forcing a
  // synchronous full-transcript layout at the end of the restore.
  wireScrollPin(scrollContainer);
  // 恢复出来的长会话一打开就该有左栏大纲（不必等到下一次 send）：刻度尺自己
  // 按 DOM 量刻度，恢复期间逐块追加的 mutation 会驱动它重测。
  wireTranscriptOutline(scrollContainer);
  // Loading notice while the transcript replays: a long session restores
  // bubble-by-bubble with rAF yields (seconds), so without feedback the app
  // looks frozen. Removed in the finally below on success or failure.
  const loadingRow = document.createElement('div');
  loadingRow.className = 'bubble-row status loading';
  const loadingBubble = document.createElement('div');
  loadingBubble.className = 'bubble status';
  loadingBubble.textContent = t('session.restoring');
  loadingRow.appendChild(loadingBubble);
  chatEl.appendChild(loadingRow);  // Restoring a long session must not block the GUI. Render only the visible
  // groups initially; collapsed history is materialized on first expansion.
  const yieldToUI = (): Promise<void> => new Promise(resolve => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(finish, 32);
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(finish);
  });
  let blocksSinceYield = 0;
  const yieldIfNeeded = async (): Promise<void> => {
    blocksSinceYield++;
    if (!shouldYieldAfterRestoreBlock(blocksSinceYield)) return;
    blocksSinceYield = 0;
    await yieldToUI();
  };

  const renderReplayBlocks = async (blocks: TranscriptReplayBlock[], target: HTMLElement): Promise<void> => {
    const replayTools: Array<{ exec: ToolExecMeta; stopped: boolean }> = [];
    const flushReplayTools = (): void => {
      if (replayTools.length === 0) return;
      // Same rule as live rendering (chat.ts roundGrid): consecutive
      // same-kind cards share a grid row, a kind change starts a new row
      // below — tool probes and parallel subagent cards never mix in one row,
      // and the replayed timeline never reorders.
      for (const run of groupToolRoundRuns(replayTools, (item) => toolCardKind(item.exec.toolName))) {
        const grid = document.createElement('div');
        grid.className = toolGridClass(toolCardKind(run[0].exec.toolName));
        for (const item of run) {
          const row = createToolRow(item.exec.toolName, item.exec.args ?? {});
          // 工作台跨链（2026-11-12）：恢复的委派卡按持久化的 callId 重建
          // 工作台入口改由 rail 卡点击进入，委派卡不再挂 ↗ chip；
          // 老快照无 callId 字段 = 无入口（优雅降级）。
          if (item.stopped) {
            // Restored orphan. Two species now: (a) a subagent delegation the
            // activity ledger marks paused/cancelled — rebuild the user's
            // interruption settlement (grey ⏸/⏹ + the archived trace) instead
            // of a mystery card; (b) anything else keeps the historic
            // self-explaining interruption line.
            if (item.exec.outcome) {
              finalizeToolRow(row, item.exec);
            } else {
              markToolRowStopped(row);
              appendToolStreamLine(row, 'stdout', '本轮输出在此中断，该调用未执行完成');
            }
          } else finalizeToolRow(row, item.exec);
          grid.appendChild(row.el);
        }
        target.appendChild(grid);
      }
      replayTools.length = 0;
    };

    for (const block of blocks) {
      if (!isCurrentRestore()) return;
      if (block.type === 'tool') {
        replayTools.push(block);
        await yieldIfNeeded();
        continue;
      }
      flushReplayTools();
      try {
        if (block.type === 'user') {
          const wrapper = document.createElement('div');
          wrapper.className = 'bubble-row user';
          const label = document.createElement('span');
          label.className = 'bubble-label';
          label.textContent = t('context.role.you');
          wrapper.appendChild(label);
          const bubble = document.createElement('div');
          bubble.className = 'bubble';
          bubble.textContent = stripUserTurnContext(block.content);
          renderUserImageAttachments(bubble, block.images);
          for (const attachment of block.attachments) {
            bubble.appendChild(renderAttachmentCard(attachment, () => pasteChips.openStoredAttachment(attachment)));
          }
          bindUserBubbleSelectAll(bubble);
          linkifyPaths(bubble);
          // 11.2 — a restored turn that had paths repaired keeps the note under
          // the bubble, with the same way back to the original draft.
          const replayRepairNote = createPathRepairNote(block.repairs ?? [], () => restoreDraftToComposer(block.content));
          if (replayRepairNote) bubble.appendChild(replayRepairNote);
          wrapper.appendChild(bubble);
          target.appendChild(wrapper);
        } else if (block.type === 'analysis' || block.type === 'thinking') {
          appendStoredThinking(block.text, target);
        } else if (block.type === 'assessment') {
          const flow = createAssessmentFlowCard(block.assessment);
          flow.completePhase('gate');
          flow.awaitPhase('execute', '计划已就绪，等待你回复后开始第一个可验证步骤…');
          target.appendChild(flow.el);
          chat.registerPausedAssessment(flow);
        } else if (block.type === 'plan') {
          const progress = chat.getPlanProgressModel();
          if (!progress) continue;
          const restoredPlanCard = createRestoredPlanCard(progress, () => chat.getTaskScript());
          target.appendChild(restoredPlanCard.el);
          chat.registerRestoredPlanCard(restoredPlanCard);
        } else if (block.type === 'assistant') {
          const wrapper = document.createElement('div');
          wrapper.className = 'bubble-row assistant';
          const label = document.createElement('span');
          label.className = 'bubble-label';
          label.textContent = t('context.role.pure');
          wrapper.appendChild(label);
          const bubble = document.createElement('div');
          bubble.className = block.isPlanPause ? 'bubble plan-pause-message' : 'bubble';
          bindAssistantBubbleCopy(bubble);
          wrapper.appendChild(bubble);
          target.appendChild(wrapper);
          await renderMarkdown(stripToolCallXml(block.content), bubble, { yieldBeforeParse: false });
          if (block.isPlanPause) {
            attachPlanPauseActions(
              wrapper,
              () => chat.continuePausedPlan(),
              () => chat.cancelPausedPlan(),
            );
          }
        } else if (block.type === 'status') {
          // 状态叙述行回位（2026-09-27 一致性定调）：与实况同一张脸
          // （buildStatusRow 一个出处），位置由事件拼接保序。
          const { row } = buildStatusRow(block.text, { pending: false, error: block.error, kind: block.kind });
          target.appendChild(row);
        } else if (block.type === 'artifact') {
          const artifactRow = document.createElement('div');
          artifactRow.className = 'bubble-row artifact-row';
          target.appendChild(artifactRow);
          renderArtifactCards(artifactRow, block.items, chat.getEffectiveWorkspace() || '.', { userRequest: block.userRequest, workspace: chat.getEffectiveWorkspace() });
        }
      } catch (blockErr) {
        console.warn('[pure] restore: skipping unrenderable transcript block', block.type, blockErr);
      }
      await yieldIfNeeded();
    }
    flushReplayTools();
  };

  // History groups come from the SAME container the live transcript folds
  // with (transcriptHistory.ts): expanded by default, materialized as they
  // approach the viewport, so scrolling up reveals history instead of a click
  // being required — and a reopened session looks exactly like it did live.
  const historyGroups: HistoryGroupHandle[] = [];

  try {
    for (const group of restoreGroups) {
      if (!isCurrentRestore()) return;
      if (!group.historical || !group.segment) {
        await renderReplayBlocks(group.blocks, chatEl);
        continue;
      }

      const segment = group.segment;
      // parkOffscreen: the restore sweep materializes every group whose
      // skeleton briefly sits inside the viewport (the transcript is still
      // short while it renders top-down), so a reopened giant session used to
      // end up with its WHOLE history mounted — hundreds of MB of DOM that
      // then killed the WebContent process during the next streaming turn
      // (2026-11-14 mac freeze repro: settled → dead page 10–50s later, 2/2
      // on a 3.5M-token clone, small session with the same prompt fine).
      // Parking only detaches scrolled-away bodies; re-entering the band
      // re-mounts them instantly (content is kept, never re-rendered).
      const historyGroup = createHistoryGroup({ scrollRoot: scrollContainer, parkOffscreen: true });
      historyGroup.setSummary(formatSegmentSummary(segment));
      chatEl.appendChild(historyGroup.el);
      historyGroup.setLazyRenderer(() => renderReplayBlocks(group.blocks, historyGroup.body));
      historyGroups.push(historyGroup);
      // No IntersectionObserver (tests / old webviews) means nothing will ever
      // ask for the content, so build it here.
      if (typeof IntersectionObserver !== 'function') await historyGroup.renderNow();
      await yieldIfNeeded();
    }
    if (!isCurrentRestore()) return;
    // Only a restore that finished while still current marks the host complete:
    // a superseded (or failed) restore stays 'pending' so the sidebar rebuilds
    // it from disk on the next open instead of showing a half-rendered host.
    chatEl.dataset.restored = 'complete';
  } catch (err) {
    // Only the current restore may dismiss the shared overlay. An older
    // restore can fail after the user has already selected another session and
    // must not hide the new session's loading feedback.
    if (isCurrentRestore()) hideSessionLoading();
    throw err;
  } finally {
    // The local loading row belongs to THIS restore's host — remove it even
    // when the restore was superseded, so a hidden session never keeps a stuck
    // "正在加载会话…" spinner in its transcript column.
    loadingRow.remove();
    // Groups own the observers that drive their materialization; a superseded
    // restore must not keep building DOM into a host the user has already
    // navigated away from (the token guard in renderReplayBlocks would stop it,
    // but leaving observers alive also leaks one per group).
    if (!isCurrentRestore()) {
      for (const group of historyGroups) group.disconnect();
      historyGroups.length = 0;
    }
  }
  // Only the CURRENT restore may dismiss the overlay: a stale restore (user
  // already clicked a newer session) must not hide the newer session's
  // loading feedback.
  if (!isCurrentRestore()) return;
  hideSessionLoading();
  if (!isCurrentRestore()) return;
  // 刀 2（第 3 期持久性）：回放铺完才重建「继续」条——快照带暂停标记的会话，
  // 重启后恢复原样：半截转写 + 一条继续按钮，与实况暂停时的形态一致。
  chat.restorePausedAffordance();
  // 队列卡已随呈现层契约退役（2026-10-28）：快照的 pendingQueue 账在
  // loadFromStorage 装回，派发等下一个自然收尾点，不再有卡可重建。
  // 回复版本条同一拍刷新：恢复/切换变体重放后，条按快照带回的变体账显隐。
  syncTurnVariantBar();
  // A session restore rebuilds the transcript from scratch, so it always
  // lands at the newest content — force the pin state the same way a fresh
  // stream would, then scroll through the shared coalesced helper.
  forceScrollToBottom(scrollContainer);
  // Fade the restored transcript in so the swap from loading overlay to
  // content reads as one smooth transition instead of an abrupt cut.
  scrollContainer.classList.add('session-transition-fade');
  scrollContainer.addEventListener('animationend', () => scrollContainer.classList.remove('session-transition-fade'), { once: true });
  // The restored session's stats belong to the same conversation id —
  // re-render the 统计 tab so the panel matches the transcript.
  renderSessionStats();
}

// ── Input handling ──

function enableInputIfReady() {
  const config = loadConfig();
  const ready = hasConfiguredKey(config);
  promptEl.disabled = !ready;
  sendBtn.disabled = !ready || (!promptEl.value.trim() && !pasteChips.hasAttachments());
  landingSend.disabled = !landingPrompt.value.trim() && !pasteChips.hasAttachments();
  // Keep the landing composer usable before setup so the user can write a
  // draft first. Sending it opens Settings and the draft remains intact.
  landingPrompt.disabled = false;
  if (!ready) {
    promptEl.placeholder = t('input.placeholderDisabled');
    landingPrompt.placeholder = t('landing.placeholderDisabled');
  } else {
    promptEl.placeholder = t('input.placeholder');
    landingPrompt.placeholder = t('landing.placeholder');
  }
}

// ── Landing input auto-resize ──

// The landing send button fades in once the user has typed something (or the
// box has focus). Because the send button now lives in the toolbar row below
// the prompt, the old `:not(:placeholder-shown) ~ #landing-send-btn` sibling
// selector no longer matches — a .has-text class on the wrap drives the same
// reveal from JS (see #landing-input-wrap.has-text in styles.css).
function syncLandingHasText(): void {
  const wrap = document.getElementById('landing-input-wrap');
  if (wrap) wrap.classList.toggle('has-text', !!landingPrompt.value.trim());
}

// ── Input event profiling (performance.measure) ──
// Records each input event's synchronous handler cost (auto-resize, send
// button state) so the jank fixes — no per-keystroke forced layout, purely
// compositor sidebar animation, #chat layout containment — can be verified
// numerically. Every INPUT_PROFILE_WINDOW events a compact summary logs to
// the console; per-event records are inspectable via
// performance.getEntriesByType('measure'); an on-demand dump is available as
// window.__pureInputProfile().
const INPUT_PROFILE_WINDOW = 200;

interface InputProfileStats {
  count: number;
  max: number;
  recent: number[];
}

const inputProfileStats = new Map<string, InputProfileStats>();

function logInputProfileSummary(name: string, s: InputProfileStats): void {
  const recent = s.recent;
  const sorted = [...recent].sort((a, b) => a - b);
  const avg = recent.reduce((a, b) => a + b, 0) / recent.length;
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
  console.log(
    `[pure] input profile "${name}" — ${recent.length} events · avg ${avg.toFixed(2)}ms · p95 ${p95.toFixed(2)}ms · max ${s.max.toFixed(2)}ms`,
  );
}

function recordInputProfile(name: string, duration: number): void {
  let s = inputProfileStats.get(name);
  if (!s) {
    s = { count: 0, max: 0, recent: [] };
    inputProfileStats.set(name, s);
  }
  s.count += 1;
  s.max = Math.max(s.max, duration);
  s.recent.push(duration);
  if (s.recent.length > INPUT_PROFILE_WINDOW) s.recent.shift();
  if (s.count % INPUT_PROFILE_WINDOW === 0) logInputProfileSummary(name, s);
}

/** Run fn under a performance.measure record named `input:${name}`. */
function profileInput(name: string, fn: () => void): void {
  const startMark = `input:${name}:${performance.now()}`;
  performance.mark(startMark);
  const start = performance.now();
  fn();
  const duration = performance.now() - start;
  try {
    performance.measure(`input:${name}`, startMark);
  } catch {
    // The start mark may have been evicted from the performance buffer — the
    // manual now() delta above is the source of truth for the stats.
  }
  recordInputProfile(name, duration);
}

function dumpInputProfiles(): void {
  if (inputProfileStats.size === 0) {
    console.log('[pure] input profile: no data yet — type in either composer.');
    return;
  }
  for (const [name, s] of inputProfileStats) logInputProfileSummary(name, s);
}

const profileGlobal = window as unknown as { __pureInputProfile: () => void };
profileGlobal.__pureInputProfile = dumpInputProfiles;

landingPrompt.addEventListener('input', () => {
  // Typing = human takeover: stop any pending auto-continue chain.
  chat.cancelAutoContinue();
  // 流式重渲染退避信号（打字优先）：见 markdown.ts markComposerTyping。
  markComposerTyping();
  profileInput('landing', () => {
    // Only write when the height actually changed — see autoResizePrompt() for
    // why per-keystroke forced layout stalls sidebar animations.
    const next = Math.min(landingPrompt.scrollHeight, LANDING_PROMPT_MAX_HEIGHT);
    if (landingPrompt.style.height !== `${next}px`) {
      landingPrompt.style.height = `${next}px`;
    }
    syncLandingHasText();
    if (!chat.isStreaming()) {
      landingSend.disabled = !landingPrompt.value.trim() && !pasteChips.hasAttachments();
    }
  });
});

landingPrompt.addEventListener('keydown', (e) => {
  // 输入法组字（拼音→汉字）时，Enter 是确认候选字，绝不能当成发送。
  if (e.isComposing || e.keyCode === 229) return;
  // 同一元素上先注册的监听器（补全弹层）已经处理了这次按键：preventDefault
  // 只阻止浏览器默认行为，不会阻止后面的监听器。不在这里让路，`@skill` /
  // `/help` 菜单里按 Enter 选中后会紧接着发出一条空消息或半截草稿。
  if (e.defaultPrevented) return;
  // 输入历史：首屏输入框与主输入框共用一份历史（弹层开着时让路）。
  if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && landingHistory?.handleArrowKeyDown(e)) return;
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    handleLandingSendOrStop();
  }
  if (e.key === 'Escape' && chat.isStreaming()) {
    // 1c Esc 统一：与 document 层同一语义（先暂停，再按升级硬停）。
    chat.escapeWhileStreaming();
  }
});

// ── Chat (bottom) input auto-resize ──

promptEl.addEventListener('input', () => {
  // Typing = human takeover: stop any pending auto-continue chain.
  chat.cancelAutoContinue();
  // 流式重渲染退避信号（打字优先）：见 markdown.ts markComposerTyping。
  markComposerTyping();
  profileInput('chat', () => {
    autoResizePrompt();
    if (!chat.isStreaming()) {
      sendBtn.disabled = !promptEl.value.trim() && !pasteChips.hasAttachments();
    }
  });
  // 11.2 — warm the workspace path index while the user types, so the FIRST
  // send already gets path repair. TTL-guarded and never awaited: with a warm
  // index this is one comparison, so the keystroke path stays free. Gated on
  // hasStartedChat because chat.getWorkspace() lazily creates the first
  // session — typing on the landing page must not spawn one.
  if (hasStartedChat && getPathIndex().length === 0) void warmPathIndex(chat.getWorkspace());
});

// 11.2 — the "use my original words" action on a path-repair note. The note is
// a way BACK to the user's own draft, not a resend: a click that replayed a
// turn by itself would be an unasked-for side effect (and cost) from a click in
// the transcript, and the composer is also where they can fix the typo their way.
function restoreDraftToComposer(text: string): void {
  enterChatMode();
  promptEl.value = stripUserTurnContext(text);
  promptEl.dispatchEvent(new Event('input'));
  focusPromptCaretEnd();
  showToast(t('repair.restored'));
}

chat.onRestoreDraft(restoreDraftToComposer);

// Double-click either composer to copy the current draft without disturbing
// the selection or send behavior. Empty drafts are ignored.
function bindDraftDoubleClickCopy(input: HTMLTextAreaElement): void {
  input.addEventListener('dblclick', async () => {
    const text = input.value;
    if (!text) return;
    const copied = await copyTextToClipboard(text);
    showToast(copied ? t('input.copied') : t('input.copyFailed'));
  });
}

bindDraftDoubleClickCopy(promptEl);
bindDraftDoubleClickCopy(landingPrompt);

// Explicit copy button in each composer's tool row: one click copies the whole
// draft (no manual select-all needed). The button mirrors the attach button's
// ghost-icon look and is disabled while the input is empty.
function bindComposerCopyButton(btnId: string, input: HTMLTextAreaElement): void {
  const btn = document.getElementById(btnId) as HTMLButtonElement | null;
  if (!btn) return;
  const sync = (): void => {
    btn.disabled = !input.value.trim();
  };
  btn.addEventListener('click', async () => {
    const text = input.value;
    if (!text) return;
    const copied = await copyTextToClipboard(text);
    showToast(copied ? t('input.copied') : t('input.copyFailed'));
    // Keep the textarea selection intact after copying so the user can see
    // exactly what was copied.
  });
  input.addEventListener('input', sync);
  input.addEventListener('keyup', sync);
  sync();
}

bindComposerCopyButton('copy-btn', promptEl);
bindComposerCopyButton('landing-copy-btn', landingPrompt);

// Oversized pastes are intercepted here (both inputs) and become file chips.
promptEl.addEventListener('paste', (e) => { pasteChips.consumePaste(e); });
landingPrompt.addEventListener('paste', (e) => { pasteChips.consumePaste(e); });

document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented) return;
  // A confirm modal owns Escape while it is open: the modal's own keydown
  // handler (src/ui/modal.ts) closes it. Skipping the stream-cancel path here
  // keeps Esc from ALSO aborting an in-flight turn behind the dialog — two
  // document-level Escape handlers would otherwise both fire.
  if (document.querySelector('.modal-overlay')) return;
  // Stop must win over any inline permission/plan card. A stale card can remain
  // in the transcript while a tool is already running; letting it short-circuit
  // here made Escape appear broken even though the active turn was cancellable.
  if (shouldCancelForEscape(e.key, chat.isStreaming())) {
    e.preventDefault();
    queuedWhileStreaming = null;
    // 1c Esc 统一：第一下暂停、暂停收尾期里再按升级硬停——语义分层，
    // 回执说清差别（chat.escapeWhileStreaming）。
    chat.escapeWhileStreaming();
    return;
  }
  if (document.querySelector('.bubble-row.inline-card')) return;
});

// Right-click on empty space in the desktop WebView would only offer the native
// navigation menu (Reload / Back / Forward) — useless here, and Reload wipes the
// in-memory session. Suppress the native menu in that case, but keep it whenever
// it has something useful: a text selection (Copy), a link (Open/Copy Link), an
// image, or an editable field (Paste).
document.addEventListener('contextmenu', (e) => {
  const target = e.target;
  if (!(target instanceof Element)) return;
  const editable = target.closest('input, textarea, [contenteditable="true"], [contenteditable=""]');
  const link = target.closest('a[href]');
  const image = target.closest('img');
  const selection = window.getSelection();
  const hasSelection = !!selection && !selection.isCollapsed;
  if (!editable && !link && !image && !hasSelection) {
    e.preventDefault();
  }
});

promptEl.addEventListener('keydown', (e) => {
  // 输入法组字（拼音→汉字）时，Enter 是确认候选字，绝不能当成发送。
  if (e.isComposing || e.keyCode === 229) return;
  // 补全弹层先处理过这次按键（选中技能/命令）——同元素多监听器不共享阻止，
  // 不在这里让路就会"选中即发送"（@skill 为用户报的 bug）。
  if (e.defaultPrevented) return;
  // 输入历史：↑/↓ 在 shell 口径下翻回之前发过的指令（弹层开着时让路）。
  if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && promptHistory.handleArrowKeyDown(e)) return;
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    if (chat.isStreaming()) {
      // Enter while generating: interrupt-and-insert. chat.interject() judges
      // whether the new message is RELATED to the current task (fold in +
      // re-plan) or UNRELATED (queue it, run after the task completes), instead
      // of the old behaviour of dumping it as a follow-up after the run.
      const text = promptEl.value.trim();
      // 纯粘贴文件 chip（无输入文字）同样可以插话；没有文字也没有附件就忽略。
      if (text || pasteChips.hasAttachments()) {
        if (interjectPreparing) {
          // 上一条还在装配附件：闸门保持原样，文字留在框里；只给一个轻推
          // 的手感，别让第二次回车像按键失灵（不改接收语义）。
          pulseComposer('busy');
          return;
        }
        if (text) promptHistory.remember(text);
        promptEl.value = '';
        composerDrafts.onSent();
        promptEl.style.height = 'auto';
        promptEl.placeholder = t('input.interjectSent');
        pulseComposer('sent');
        interjectPreparing = true;
        void (async () => {
          try {
            // 插话与普通发送走同一条附件装配：大段粘贴转成的临时文件、图片 chip
            // 都要带进插话消息（此前这里只读 textarea 文本，附件全部丢失）。
            const payload = await prepareOutgoingMessage(text);
            pasteChips.clear();
            // 插话也可能自带时刻（"下午三点再跑一遍"）——在收走输入框之后、
            // 真正入插话链之前判断，否则这条会被当成"插进当前轮的活"当场跑掉。
            if (holdIfScheduled(payload.fullText, payload.attachmentDisplayText, payload.imagesWithThumbs)) return;
            await chat.interject(payload.fullText, payload.imagesWithThumbs, payload.attachmentDisplayText);
          } catch (err: any) {
            // 装配失败时输入框已清空：把文字放回去（用户这段时间没新打字的话），
            // 否则一次失败的插话会把用户刚写的消息吃掉。粘贴 chip 在装配成功后才清，
            // 失败路径本来就会保留。
            if (text && !promptEl.value.trim()) {
              promptEl.value = text;
              promptEl.style.height = 'auto';
            }
            showToast(`${t('toast.sendFailed')}: ${err?.message || err}`);
            console.error('[pure] interject failed:', err);
          } finally {
            interjectPreparing = false;
            // 判定/回显落定：placeholder 收回流态真话（等待期间流态可能已变）。
            promptEl.placeholder = chat.isStreaming() ? t('input.streaming') : t('input.placeholder');
          }
        })();
      }
      return;
    }
    handleSendOrStop();
  }
  if (e.key === 'Escape' && chat.isStreaming()) {
    queuedWhileStreaming = null;
    // 阶段 12: Escape pauses too — same resumable semantics as the ⏹ button.
    chat.pause();
  } else if (e.key === 'Escape' && editResendActive) {
    // 编辑态的 Escape = 只撤编辑（回填文字留在框里），与取消按钮同义。
    cancelEditResend();
  }
});

sendBtn.addEventListener('click', handleSendOrStop);
landingSend.addEventListener('click', handleLandingSendOrStop);

function bindUndoWriteButton(id: string): void {
  const button = document.getElementById(id) as HTMLButtonElement | null;
  if (!button) return;
  button.addEventListener('click', async () => {
    if (chat.isStreaming()) return;
    button.disabled = true;
    try {
      const result = await chat.undoLastWriteBatch();
      showToast(result.message);
      renderSessionStats();
      updateContextPanelStage();
    } catch (error) {
      showToast(`撤销失败：${error instanceof Error ? error.message : String(error)}`);
    }
  });
}

/** Compact the active session's context and toast the outcome — shared by the
 *  ⌁ toolbar button and the /compact command (one behavior, two doors). */
async function compactContextWithToast(): Promise<void> {
  if (chat.isStreaming()) return;
  try {
    const result = await chat.compactContext();
    if (result.overBudget) {
      showToast(t(result.oversizedNewestGroup ? 'context.compact.overBudget' : 'context.compact.contextOverBudget'));
    } else if (result.evictedMessages > 0) {
      const summary = result.summarized
        ? '，已生成摘要'
        : result.summaryUnavailable ? `，${t('context.compact.noSummary')}` : '';
      showToast(t('context.compact.done').replace('{n}', String(result.evictedMessages)).replace('{summary}', summary));
    } else if (result.messages.length === 0) {
      showToast(t('context.compact.empty'));
    } else {
      showToast(t('context.compact.none'));
    }
  } catch (error) {
    showToast(`上下文压缩失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

function bindCompactContextButton(id: string): void {
  const button = document.getElementById(id) as HTMLButtonElement | null;
  if (!button) return;
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await compactContextWithToast();
    } finally {
      button.disabled = chat.isStreaming();
    }
  });
}

bindUndoWriteButton('undo-write-btn');
bindUndoWriteButton('landing-undo-write-btn');
bindCompactContextButton('compact-btn');
bindCompactContextButton('landing-compact-btn');

// ── Built-in slash commands (/model /compact /help) ──
// Executed host-side, never sent to the engine: sendMessage intercepts the
// draft before every message gate. /model resolves through the SAME option
// list as the model dropdown and /compact reuses the ⌁ button's handler
// verbatim, so there is exactly one behavior per action and the command is
// only a second door into it. (No /clear — see slashCommands.ts.)

function applyModelChoice(entry: ModelEntry): void {
  const cfg = loadConfig() ?? defaults();
  cfg.provider = entry.provider as ProviderId;
  cfg.model = entry.model;
  // 与下拉同一语义：本会话立即生效且随存档走（重启后模型跟会话回来），
  // 写盘只更新全局默认。
  chat.setActiveSessionModel(entry.provider, entry.model);
  persistConfig(cfg);
  invalidateConfigCache();
  // Same cascade as the dropdown's onSelect: the composer selects re-mirror
  // the persisted config, and updateSidebarModel() cascades into the status
  // footer + context panel.
  populateComposerSelects();
  updateSidebarModel();
  showToast(t('composer.modelSaved'));
}

function runModelCommand(arg: string): void {
  const cfg = loadConfig() ?? defaults();
  const entries = modelOptionsForConfig(cfg);
  if (!arg) {
    // Bare /model opens the same picker as the toolbar dropdown — of the
    // SURFACE IN FRONT. The chat composer's select stays in the DOM (hidden)
    // on the landing view, and its 0×0 rect made the popup anchor at the
    // window's top-left corner. Pick the landing select there instead.
    const select = modelSelects.get(hasStartedChat ? 'composer-model-select' : 'landing-model-select')
      ?? modelSelects.get('composer-model-select');
    if (select && entries.length > 0) {
      select.showPicker();
      return;
    }
    showToast(t('slash.model.usage').replace('{current}', cfg.model || '—'), 5000);
    return;
  }
  const pick = pickModelEntry(arg, entries, cfg.provider);
  if (pick.kind === 'exact' || pick.kind === 'unique') {
    applyModelChoice(pick.entry);
    return;
  }
  if (pick.kind === 'ambiguous') {
    const names = [...new Set(pick.matches.map((e) => e.model))].slice(0, 6).join('、');
    showToast(t('slash.model.ambiguous').replace('{matches}', names), 6000);
    return;
  }
  const names = [...new Set(entries.map((e) => e.model))].slice(0, 8).join('、');
  showToast(t('slash.model.notFound').replace('{query}', arg).replace('{list}', names || '—'), 6000);
}

function runHelpCommand(): void {
  showToast(t('slash.help.text'), 6000);
}

async function runSlashCommand(command: SlashCommand, arg: string): Promise<void> {
  if (command === '/model') runModelCommand(arg);
  else if (command === '/compact') await compactContextWithToast();
  else if (command === '/clear') newChatSession();
  else runHelpCommand();
}

function handleSendOrStop() {
  if (chat.isStreaming()) {
    queuedWhileStreaming = null;
    // 阶段 12: the button pauses (drain-style, resumable) instead of hard-
    // stopping — in-flight tools finish into the archive and a 继续 brings
    // the whole fan-out back from its checkpoints. 1c 双档：收尾期里再点一下
    // 升级为立即硬停（2026-09-27 用户反馈：收尾的几十秒里连点是无声 no-op，
    // 读起来就是"按钮失灵、Esc 才管用"——现在按钮与 Esc 同一套 escapeWhileStreaming，
    // 第一击暂停、再击立即停，两扇门一个语义）。
    chat.escapeWhileStreaming();
    return;
  }
  sendMessage(promptEl);
}

function handleLandingSendOrStop() {
  if (chat.isStreaming()) {
    queuedWhileStreaming = null;
    chat.escapeWhileStreaming();
    return;
  }
  sendMessage(landingPrompt);
}

async function sendMessage(sourceEl: HTMLTextAreaElement) {
  // 阶段 11.1：先做无损归一化，后面每一步都用它 —— 全角字母/数字、零宽字符和
  // 全角标点会让 `/mcp-prompt` 名字、路径和高危词全部匹配失手。归一化不改变
  // 语义，所以不上屏解释、也不问用户；风险判定若因此读到更高档，由模型在
  // 回合内说清楚（评估卡）。取消发送时输入框原文原样留着。
  const normalized = normalizeDraft(sourceEl.value);
  // 编辑重发改道：编辑态下的发送不走普通 sendMessage——旧问旧答已在
  // editLastTurn 里入变体账，编辑后的文本作为新输入重开回合。清空发送
  // 等于取消编辑（框已清，横幅已撤，文字不重发）。
  if (editResendActive && sourceEl === promptEl) {
    cancelEditResend();
    sourceEl.value = '';
    composerDrafts.onSent();
    if (normalized) await chat.editLastTurn(normalized);
    return;
  }
  // Empty typed text is fine when pasted file chips carry the message.
  if ((!normalized && !pasteChips.hasAttachments()) || chat.isStreaming()) return;

  // Built-in slash commands run host-side and never reach the engine — parsed
  // after normalization (full-width characters would break the match) but
  // before every message gate: a command is not a draft, so the API-key
  // check, path repair, preflight and MCP expansion don't apply. (While a
  // turn is streaming the guard above holds the command too, same as any
  // send; /model can always use the toolbar dropdown in the meantime.)
  const slash = parseSlashCommand(normalized);
  if (slash) {
    (sourceEl === promptEl ? promptHistory : landingHistory)?.remember(sourceEl.value);
    sourceEl.value = '';
    if (sourceEl === promptEl) composerDrafts.onSent();
    sourceEl.style.height = 'auto';
    if (sourceEl === landingPrompt) {
      landingSend.disabled = true;
      syncLandingHasText();
    }
    await runSlashCommand(slash.command, slash.arg);
    return;
  }

  // Validate BEFORE clearing the input: without a key we return here and the
  // user's draft stays in the box (doSend's own check covers the queued path).
  if (!hasConfiguredKey(loadConfig())) {
    showToast(t('toast.setApiKey'));
    void openSettings();
    return;
  }

  // 11.2 — path slips. Only a UNIQUE candidate within a small edit distance is
  // applied, and only from an index warmed in the background: a cold index
  // means "no correction this turn", never a send that waits on a glob.
  const correction = correctWorkspacePaths(normalized, getPathIndex());
  const text = correction.text;
  const pathRepairs = correction.repairs;
  void warmPathIndex(chat.getWorkspace());

  // 这里原本有一道发送前的高危门（checkPreflight + 模态确认窗）：本地关键词
  // 单命里就弹窗拦人，模型连这句话都没见过，用户看不到任何判断过程。
  // 2026-10-14 用户定调：高风险由模型判（语义路由的 requiresConfirmation），
  // 拦的位置从「发送前」挑到「执行前」——请求先发出去，模型先把理解与风险
  // 说清楚（思考卡 + 评估卡），回合停在对话里等用户一句话；用户说确认就继续，
  // 说别的就重新想。本地规则不再决定能不能发出。

  // MCP prompt command (6.2): expanded HERE, before the composer is cleared,
  // so a typo in the prompt name or a missing required argument shows a toast
  // and leaves the draft in place instead of dropping it. The transcript still
  // shows the command; the engine receives the template.
  const expansion = await chat.expandMcpPromptCommand(text);
  if (expansion?.ok === false) {
    showToast(expansion.error);
    return;
  }

  // 11.3 — Tab-adopted ambiguity hints. The note is appended to the MODEL's copy
  // of the draft; the transcript still shows the user's own words (display
  // override below). Only Tab populates this, so a plain Enter carries nothing.
  const ambiguityHint = (sourceEl === promptEl ? promptAmbiguity : landingAmbiguity)?.consumeAccepted() ?? [];
  const ambiguity = composeAmbiguitySend(text, ambiguityHint);

  // 过了所有门，这条指令真的要发了 —— 记进输入历史（之后 ↑ 可以翻回来）。
  (sourceEl === promptEl ? promptHistory : landingHistory)?.remember(sourceEl.value);
  sourceEl.value = '';
  if (sourceEl === promptEl) composerDrafts.onSent();
  sourceEl.style.height = 'auto';
  if (sourceEl === landingPrompt) {
    landingSend.disabled = true;
    syncLandingHasText();
  }
  sendBtn.disabled = true;
  // Display channel: an expanded `/mcp-prompt` shows the command the user typed,
  // a repaired path or an adopted ambiguity note shows their ORIGINAL words
  // (the engine still receives the corrected / annotated text).
  const displayOverride = expansion?.ok ? text : pathRepairs.length > 0 || ambiguityHint.length > 0 ? normalized : undefined;
  await doSend(expansion?.ok ? expansion.text : ambiguity.text, displayOverride, expansion?.ok ? [] : pathRepairs);
}

/**
 * 发送/插话共用的附件装配：等粘贴文件落盘、把超长文字转成临时文件 chip、
 * 拼出模型要看的正文（含附件绝对路径）与图片缩略图。普通发送与流式插话
 * 必须共用这一份，否则插话会绕过临时文件、只发 textarea 里的裸文本。
 */
async function prepareOutgoingMessage(text: string) {
  // Snapshot attachments before sending. Images are awaited so the vision
  // payload is complete, then the composer is cleared before the request starts;
  // the submitted image lives in the transcript instead of remaining attached
  // to the input bar.
  const attachments = await pasteChips.prepareForSend();
  const hasSameTextAttachment = attachments.some((a) => a.kind === 'text' && a.content === text);
  const longTextAttachment = [...text].length > PASTE_FILE_THRESHOLD && !hasSameTextAttachment
    ? pasteChips.addLongText(text)
    : null;
  const outgoingAttachments = longTextAttachment ? await pasteChips.prepareForSend() : attachments;
  const fullText = composeMessageWithAttachments(longTextAttachment || hasSameTextAttachment ? '' : text, outgoingAttachments);
  const images = outgoingAttachments.map(attachmentToMessageImage).filter((image): image is NonNullable<typeof image> => image !== null);
  // P0-4（2026-11-13 性能审计）：发送时生成展示缩略图（≤~0.5MP）。快照的
  // transcript/events 侧只落缩略图，原图 base64 只留在 modelContext（vision
  // 真输入）。downscale 对小图原样返回 → 不设 thumb（避免同字节白存一份）。
  // P2-3（2026-11-13 性能审计）：同一次解码顺带记下原图固有尺寸，气泡在
  // 缩略图解码前就能按比例占位。
  const imagesWithThumbs = await Promise.all(images.map(async (image) => {
    try {
      const scaled = await scaleImageDataUrl(image.dataUrl, THUMB_IMAGE_PIXELS);
      const measured = scaled.width > 0 && scaled.height > 0
        ? { width: scaled.width, height: scaled.height }
        : {};
      const thumb = scaled.dataUrl !== image.dataUrl ? { thumbDataUrl: scaled.dataUrl } : {};
      return Object.keys(measured).length || Object.keys(thumb).length
        ? { ...image, ...measured, ...thumb }
        : image;
    } catch {
      return image;
    }
  }));
  const textAttachment = outgoingAttachments.find((a) => a.kind === 'text' && a.content === text);
  const attachmentDisplayText = longTextAttachment || hasSameTextAttachment
    ? `已附加长文本文件：${textAttachment?.name ?? '文本文件'}`
    : text;
  const attachmentMetadata = outgoingAttachments.map((a) => ({ id: a.id, name: a.name, path: a.path, size: a.size, kind: a.kind, truncated: a.truncated }));
  const openAttachment = (attachment: import('../shared/types').MessageAttachment) => pasteChips.openStoredAttachment(attachment);
  return { fullText, imagesWithThumbs, attachmentDisplayText, attachmentMetadata, openAttachment };
}

/**
 * Shared send core (also used by flushQueued so a queued message can be sent
 * even when the user has already started typing a new draft).
 *
 * `displayOverride` keeps an expanded `/mcp-prompt` command visible in the
 * transcript instead of the (long) template that actually reaches the engine.
 */
async function doSend(text: string, displayOverride?: string, pathRepairs: import('./pathIndex').PathRepair[] = []) {
  if (!hasConfiguredKey(loadConfig())) {
    showToast(t('toast.setApiKey'));
    void openSettings();
    return;
  }
  await guardWorkspaceAlive();
  const {
    fullText,
    imagesWithThumbs,
    attachmentDisplayText,
    attachmentMetadata,
    openAttachment,
  } = await prepareOutgoingMessage(text);
  const displayText = displayOverride ?? attachmentDisplayText;
  pasteChips.clear();
  try {
    enterChatMode();
    // 输入级时间语义：草稿自己报了执行时刻就不发出去，交给能等的队列（见
    // holdIfScheduled）。放在 enterChatMode 之后，因为"已排期"的状态行要落在
    // 真实会话的转录里，而不是 landing 视图上。
    if (holdIfScheduled(fullText, displayText, imagesWithThumbs)) return;
    await chat.send(fullText, imagesWithThumbs, displayText, false, attachmentMetadata, openAttachment, pathRepairs);
  } catch (err: any) {
    showToast(`${t('toast.sendFailed')}: ${err?.message || err}`);
    console.error('[pure] sendMessage failed:', err);
  } finally {
    sendBtn.disabled = !promptEl.value.trim() && !pasteChips.hasAttachments();
    focusPromptCaretEnd();
    // A conversation created from the landing page never went through
    // SessionSidebar.load(), so the sidebar didn't know it was active — deleting
    // it then left a stale transcript instead of returning to the landing view.
    // Marking the current session active on every send keeps delete-in-place
    // (resetToLanding) and the list highlight correct.
    sessionSidebar.setActive(chat.getSessionId());
    sessionSidebar.refresh();
    // 11.2 — the turn just wrote files, and those are exactly what the next
    // prompt will name. Force past the warm TTL so the index sees them, still
    // fire-and-forget (a glob in the background, never on the send path).
    void warmPathIndex(chat.getWorkspace(), { force: true });
    flushQueued();
  }
}

/**
 * A selected workspace can vanish behind pure's back — the folder gets moved
 * or deleted in Finder while no task ever touched it. Every tool would then
 * fail with raw ENOENT noise that the model cannot judge, so probe once per
 * send and self-heal: clear the dead pointer (in memory + session store),
 * tell the user plainly, and let the conversation proceed without a
 * workspace. A local stat is all this costs on the happy path.
 */
async function guardWorkspaceAlive(): Promise<void> {
  const ws = chat.getWorkspace();
  if (!ws || !isTauriRuntime()) return;
  try {
    const core = await loadTauriCore();
    if (!core) return;
    // path_info canonicalizes the workspace first: a deleted/moved folder
    // makes the command itself reject — that rejection IS the signal.
    const info = await core.invoke<{ exists?: boolean }>('path_info', { workspace: ws, path: '.' });
    if (info?.exists) return;
  } catch {
    // fall through — the workspace is gone
  }
  chat.setWorkspace('');
  workspace.refresh();
  void saveSessionWorkspace(chat.getSessionId(), '').catch(() => {});
  showToast(t('workspace.missingCleared').replace('{path}', ws));
}

/** Focus the bottom input with the caret at the end of its content. */
function focusPromptCaretEnd() {
  promptEl.focus();
  const len = promptEl.value.length;
  promptEl.setSelectionRange(len, len);
}

/**
 * Match the bottom input's auto-resize so programmatic value sets grow the
 * box. Writing style.height twice per keystroke forces a synchronous layout
 * (style write → scrollHeight read → write) that steals the main thread and
 * makes sidebar width animations jank while typing — so only touch the DOM
 * when the height actually changed.
 */
function autoResizePrompt() {
  profileInput('autoresize', () => {
    const next = Math.min(promptEl.scrollHeight, PROMPT_MAX_HEIGHT);
    if (promptEl.style.height !== `${next}px`) {
      promptEl.style.height = `${next}px`;
    }
  });
}

/** Auto-send a message queued with Enter while the assistant was generating. */
function flushQueued() {
  if (!queuedWhileStreaming) return;
  const text = queuedWhileStreaming;
  queuedWhileStreaming = null;
  // The input stays live during generation, so the user may have already
  // started typing a new draft. Never clobber it AND never drop the queue:
  // send the queued message (it was typed first) while leaving the draft
  // untouched in the input for the next turn.
  if (promptEl.value.trim()) {
    void doSend(text);
    return;
  }
  promptEl.value = text;
  autoResizePrompt();
  promptEl.placeholder = t('input.placeholder');
  sendMessage(promptEl);
}

// ── Sidebar: new chat ──

const sidebarToggle = document.getElementById('sidebar-toggle') as HTMLButtonElement;
const sidebar = document.getElementById('sidebar')!;

// The chat view carries a 0.4s width transition for the settings-mode
// squeeze (#chat-view.squeezed). A sidebar toggle reclaims flex width in a
// SINGLE layout at the end of its transform tween — without this guard that
// snap would replay a per-frame width animation on the chat area (composer
// included) right while the user might be typing. Drop the transition for
// the duration of the tween so the chat area snaps with the sidebar instead.
// The 600ms restore covers the longest reclaim (context panel: 0.35s tween +
// 0.35s width delay) — keep it in sync with those durations if they change.
function withChatWidthSnap(action: () => void) {
  const main = document.getElementById('main');
  const chatView = document.getElementById('chat-view');
  if (!main || !chatView || main.classList.contains('settings-mode')) {
    action();
    return;
  }
  chatView.style.transition = 'none';
  // Schedule the restore BEFORE running the action so a synchronous throw
  // can never leave the chat view permanently transition-less.
  window.setTimeout(() => {
    chatView.style.transition = '';
  }, 600);
  action();
}

sidebarToggle.addEventListener('click', () => {
  withChatWidthSnap(() => sidebar.classList.toggle('collapsed'));
  // The picker button is hidden when the sidebar collapses — don't leave a
  // floating popover behind.
  if (sidebar.classList.contains('collapsed')) {
    workspace.closePopover();
  }
});

// The in-sidebar collapse handle (right-pointing chevron) is visible only
// while the sidebar is open — its only job is to close it again, handing
// focus back to the floating hamburger for keyboard users.
const sidebarClose = document.getElementById('sidebar-close') as HTMLButtonElement | null;
sidebarClose?.addEventListener('click', () => {
  withChatWidthSnap(() => sidebar.classList.add('collapsed'));
  workspace.closePopover();
  sidebarToggle.focus();
});

// ── Multi-window: spawn another full pure app window (sidebar bottom menu) ──
document.getElementById('status-new-window')?.addEventListener('click', () => {
  void openPureWindow();
});

// Bring the app out of the tray (if hidden) and switch to a session — shared
// by notification clicks (5.2) and the tray menu 前往 entry (5.3).
function revealSession(sessionId: string): void {
  void (async () => {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      const win = getCurrentWindow();
      await win.show();
      await win.setFocus();
    } catch {
      // Window API unavailable — the session switch below still happens.
    }
  })();
  clearUnreadSettles(sessionId);
  chat.setSessionId(sessionId);
}

// Native macOS menu bar actions (Rust emits these): 新建对话 / 设置…
if (isTauriRuntime()) {
  // 遥控桥（手机经通道遥控桌面会话）：连网关 /internal/bridge，投影出站+
  // 指挥注入。内部自带重连与幂等，装配失败不拖累主界面。
  void import('./remoteBridgeClient').then(({ startRemoteBridge }) => startRemoteBridge(chat));
  void (async () => {
    try {
      await loadTauriCore();
      const { listen } = await import('@tauri-apps/api/event');
      await listen('menu:new-chat', () => sidebarNewChat.click());
      await listen('menu:open-settings', () => { void openSettings(); });
      // Notification click (5.2): Rust emits the settled session's id —
      // bring the window out of the tray and switch to that conversation.
      await listen('notification-clicked', (event) => {
        const sessionId = String((event as unknown as { payload?: unknown }).payload ?? '');
        if (sessionId) revealSession(sessionId);
      });
      // Tray session-list clicks (5.3): 前往 reveals the session (same reveal
      // as a notification click), 取消 stops its running turn — the same
      // semantics as the dock card's stop button.
      await listen('tray-open-session', (event) => {
        const sessionId = String((event as unknown as { payload?: unknown }).payload ?? '');
        if (sessionId) revealSession(sessionId);
      });
      await listen('tray-cancel-session', (event) => {
        const sessionId = String((event as unknown as { payload?: unknown }).payload ?? '');
        if (sessionId) taskQueue.cancelForSession(sessionId);
      });
    } catch (err) {
      console.error('[pure] native menu event bind failed:', err);
    }
  })();
}

sidebarNewChat.addEventListener('click', () => {
  newChatSession();
});

// /clear 与侧栏「新对话」同一套清场(2026-10-30 用户定调:两个入口并存,
// 行为不各说各话):在跑的会话转入后台继续,当前视图切到落地页开新会话。
function newChatSession(): void {
  // A still-running conversation keeps working in the background — new chat
  // only switches away, it never interrupts (same as a sidebar switch).
  chat.clear({ keepRunningSession: true });
  goToLanding();
  landingPrompt.focus();
  sessionSidebar.setActive(null);
  // A fresh session is independent: it starts with no workspace.
  chat.setWorkspace('');
  workspace.refresh();
}

// ── Sidebar: settings ──

sidebarSettingsBtn.addEventListener('click', () => {
  workspace.closePopover();
  void openSettings();
});

// ── Right-side floating settings button ──

const rightSettingsBtn = document.getElementById('right-settings-btn') as HTMLButtonElement;
if (rightSettingsBtn) {
  rightSettingsBtn.addEventListener('click', () => {
    workspace.closePopover();
    void openSettings();
  });
}

const contextPanel = document.getElementById('context-panel');
const contextPanelReopen = document.getElementById('context-panel-reopen');

function setContextPanelCollapsed(collapsed: boolean) {
  if (!contextPanel || !contextPanelReopen) return;
  contextCollapsed = collapsed;
  contextPanel.classList.toggle('collapsed', collapsed);
  document.getElementById('main')?.classList.toggle('context-collapsed', collapsed);
  // 空间门联动（工作台设计 §2）：context panel 展开 = 右侧被占 → rail 让位。
  // 这里是展开/收起的权威时刻，补一拍判定（resize 路径在 chat.ts 闸门监听里）。
  applyAgentRailSpaceGate();
  // The edge toggle stays visible in both states — only its arrow flips:
  // pointing right while the panel is open (collapse), left while collapsed
  // (expand). The hidden attribute is reserved for settings mode (see the
  // SettingsPanel open/close callbacks above).
  const contextLabel = collapsed ? t('context.show') : t('context.hide');
  contextPanelReopen.setAttribute('aria-label', contextLabel);
  contextPanelReopen.title = contextLabel;
  const poly = contextPanelReopen.querySelector('polyline');
  if (poly) poly.setAttribute('points', collapsed ? '15 18 9 12 15 6' : '9 18 15 12 9 6');
}

contextPanelReopen?.addEventListener('click', () => {
  withChatWidthSnap(() => setContextPanelCollapsed(!contextCollapsed));
});

// Both sidebars start collapsed: the right context panel begins hidden and its
// edge toggle flips to the left-pointing "expand" arrow (the left sidebar's
// collapsed class lives in index.html).
setContextPanelCollapsed(true);

// The right panel is now a single always-visible stats view (预览/变更/结构
// tabs were removed).

// Stats panel export menu (导出 → JSON / Markdown).
initStatsExportMenu();
initStatsCopyButtons();

// ── Per-session stats (右面板「统计」tab) ──
// Renders the CURRENT conversation's aggregated token usage, cache hit rate,
// estimated cost, and tool-activity history (searches / file reads+writes /
// commands). Refreshed on every completed turn, session switch, and restore.

/** Human latency: sub-second in ms, under a minute in s, beyond in m+s. */
function formatLatencyMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return seconds > 0 ? `${minutes}m${seconds}s` : `${minutes}m`;
}

/** TTFT aggregation over a session's turn timings: the average across turns
 * that actually streamed, plus the newest record (null when none exist yet). */
function summarizeTurnTimings(timings: TurnTiming[]): { avgTtftMs: number | null; last: TurnTiming | null } {
  const streamed = timings.map((entry) => entry.ttftMs).filter((v): v is number => typeof v === 'number');
  return {
    avgTtftMs: streamed.length > 0 ? streamed.reduce((sum, v) => sum + v, 0) / streamed.length : null,
    last: timings.length > 0 ? timings[timings.length - 1] : null,
  };
}

/** 分支账一行的文案：与活动面板/trace 行同一套图标词汇（⏸ 暂停、⏹ 停、
 *  🔄 重试、↻ 续跑），前面带时刻——铺平的多轮账靠时刻排序才读得出先后。 */
function branchRowLabel(e: BranchEventRecord): string {
  const time = formatTs(e.at);
  const name = e.agentName || '?';
  if (e.kind === 'branch_aborted') {
    return `${time} — ${e.outcome === 'paused' ? '⏸' : '⏹'} ${name} ${e.outcome === 'paused' ? '暂停' : '被停'}`;
  }
  if (e.kind === 'branch_retrying') {
    return `${time} — 🔄 ${name} 重试${typeof e.attempt === 'number' ? `#${e.attempt}` : ''}${e.cause ? `（${e.cause}）` : ''}`;
  }
  if (e.kind === 'branch_resumed') {
    return `${time} — ↻ ${name} 续跑`;
  }
  return `${time} — ${name}`;
}

function renderSessionStats() {
  const stats = chat.getSessionStats();
  const provider = stats.provider ?? loadConfig()?.provider ?? 'deepseek-openai';
  // 输入/输出展示真实总消耗：后台辅助调用单独记在 auxUsage，但也是花掉的 token。
  const usage = totalSessionUsage(stats.usage, stats.auxUsage);
  const cost = estimateCostUsd(usage, provider);
  const setText = (id: string, v: string): void => {
    const el = document.getElementById(id);
    if (el) el.textContent = v;
  };

  // 端点不报 usage 时，面板原本把输入/输出写成 0——读起来像「这轮没花钱」，
  // 实际是「不知道」。与 CLI 的「provider reported none」保持同一口径：未知
  // 就画「—」，不拿 0 顶账（2026-12-03 双视图对照判例）。
  const usageKnown = usage !== undefined
    && (usage.promptTokens ?? 0) + (usage.completionTokens ?? 0) > 0;
  setText('stat-turns', String(stats.totalTurns ?? stats.turns ?? 0));
  setText('stat-input', usageKnown ? formatTokens(usage?.promptTokens) : '—');
  setText('stat-output', usageKnown ? formatTokens(usage?.completionTokens) : '—');
  setText('stat-cost', formatCostUsd(cost));

  const hit = usage?.cacheHitTokens ?? 0;
  const miss = usage?.cacheMissTokens ?? Math.max(0, (usage?.promptTokens ?? 0) - hit);
  const total = hit + miss;
  const rate = total > 0 ? Math.round((hit / total) * 100) : null;
  setText('stat-cache-rate', rate === null ? '—' : `${rate}%`);
  // 逐回合命中率（2026-12-03）：累计值看不出哪一回合把前缀打掉——压缩、换
  // 系统提示、大改工具清单都只在一回合内发生。面板列最近 8 轮，骤降行带 ⚠。
  const cacheSamples = summarizeTurnCache(stats.turnTimings ?? []);
  const cacheDrops = cacheSamples.filter((s) => s.dropped).length;
  setText('stat-cache-turns-summary', cacheSamples.length === 0
    ? '—'
    : `${cacheSamples.length} 轮${cacheDrops > 0 ? ` · ${cacheDrops} 次骤降` : ''}`);
  setText('stat-cache-turns', cacheSamples.length === 0
    ? '尚无逐回合 usage（provider 未报）'
    : cacheSamples.slice(-8).reverse().map((s) => {
        const rowRate = s.hitRate === null ? '—' : `${Math.round(s.hitRate * 100)}%`;
        return `${s.dropped ? '⚠ ' : '  '}#${s.turn} ${formatTokens(s.promptTokens)} · 命中 ${formatTokens(s.hitTokens)} · ${rowRate}`;
      }).join('\n'));
  setText('stat-cache-hit', usageKnown ? formatTokens(hit) : '—');
  setText('stat-cache-miss', usageKnown ? formatTokens(miss) : '—');
  // 压缩埋点（2026-12）：次数与命中率同屏——压缩是前缀失效的最大来源，
  // 两者放在一起才看得出来「命中率掉是因为压过」。
  setText('stat-compactions', String(stats.compactions ?? 0));
  // P0-2（2026-12-28）：收益与摘要成本同屏，回答「这次压得值不值」。旧档
  // 缺字段时不写 0 顶账（无数据 ≠ 零收益），整行隐藏。
  const compactionDetail = document.getElementById('stat-compaction-detail');
  if (compactionDetail) {
    const saved = stats.compactionSavedTokens;
    const evicted = stats.compactionEvictedMessages;
    const summaryCalls = stats.auxCalls?.compaction ?? 0;
    const summaryUsage = stats.auxUsage?.compaction;
    const parts: string[] = [];
    if (saved !== undefined) {
      const sign = saved < 0 ? '−' : '+';
      parts.push(`${t('stats.compaction.saved', '净省')} ${sign}${formatTokens(Math.abs(saved))}`);
    }
    if (evicted !== undefined) {
      parts.push(`${t('stats.compaction.evicted', '驱逐')} ${evicted} ${t('stats.compaction.messages', '条')}`);
    }
    if (summaryCalls > 0) {
      parts.push(summaryUsage
        ? `${t('stats.compaction.summary', '摘要')} ${summaryCalls} ${t('stats.compaction.times', '次')} · ${formatTokens((summaryUsage.promptTokens ?? 0) + (summaryUsage.completionTokens ?? 0))} tokens`
        : `${t('stats.compaction.summaryNoUsage', '摘要')} ${summaryCalls} ${t('stats.compaction.times', '次')}（${t('stats.compaction.usageMissing', '用量未报')}）`);
    }
    compactionDetail.hidden = parts.length === 0;
    compactionDetail.textContent = parts.join(' · ');
  }
  const bar = document.getElementById('stat-cache-bar');
  if (bar) bar.style.width = rate === null ? '0%' : `${Math.max(2, Math.min(100, rate))}%`;

  // 首字延迟：均值 + 上一轮的 TTFT。回合前路由已退役（2026-11-06），
  // 首字慢的剩余嫌疑只有探针/MCP 等待与模型本身。
  const { avgTtftMs, last } = summarizeTurnTimings(stats.turnTimings ?? []);
  setText('stat-ttft-avg', avgTtftMs === null ? '—' : formatLatencyMs(avgTtftMs));
  setText('stat-ttft-last', !last || last.ttftMs === null ? t('stats.ttft.missing', '本轮未出字') : formatLatencyMs(last.ttftMs));

  // 通知跟做率（审计 §8.5）：一条写给模型的提醒值不值，看它之后三次调用里
  // 模型有没有换做法。样本不足时只报计数——一条提醒就 100% 会误导。
  const follow = stats.noteFollowThrough;
  const followNotes = (follow?.writeNotes ?? 0) + (follow?.parallelNotes ?? 0);
  const followHit = (follow?.writeFollowed ?? 0) + (follow?.parallelFollowed ?? 0);
  setText('stat-note-follow-rate', followNotes === 0 ? '—' : `${Math.round((followHit / followNotes) * 100)}%`);
  const followDetail = document.getElementById('stat-note-follow');
  if (followDetail) {
    followDetail.textContent = followNotes === 0
      ? t('stats.noteFollow.none', '尚无提醒')
      : `${t('stats.noteFollow.write', '写入')} ${follow?.writeFollowed ?? 0}/${follow?.writeNotes ?? 0}`
        + ` · ${t('stats.noteFollow.parallel', '拆分')} ${follow?.parallelFollowed ?? 0}/${follow?.parallelNotes ?? 0}`;
  }

  const fileGroups = groupFileWrites(stats.fileWrites);
  setText('stat-search-count', String(stats.searches.length));
  setText('stat-write-count', String(fileGroups.length));
  setText('stat-read-count', String(stats.fileReads.length));
  setText('stat-cmd-count', String(stats.commands.length));
  // 账本复用命中：分主线与子 agent 两栏。子 agent 的命中发生在分支自己的引擎
  // 里，上面的命令列表里根本不会出现那一次——不单列就等于把它藏起来。
  const reuseNote = document.getElementById('stat-cmd-reuse');
  if (reuseNote) {
    const mainHits = stats.commandReuseHits ?? 0;
    const subHits = stats.subagentCommandReuseHits ?? 0;
    reuseNote.hidden = mainHits + subHits === 0;
    reuseNote.textContent = `⟳ ${t('stats.commandReuse', '复用命中')} ${t('stats.commandReuse.main', '主线')} ${mainHits} · ${t('stats.commandReuse.sub', '子 agent')} ${subHits}`;
  }

  // 本会话小结：把上面这些计数说成一句话。面板里全是数字与列表，读者要自己
  // 判断「这次跑得顺不顺」——按时间对半切命令、比失败率即可，不需要新采集。
  // 与进化仪表盘那段窗口摘要同一立场：不打分，样本不足就不下结论。
  const narrativeEl = document.getElementById('stats-narrative');
  if (narrativeEl) {
    narrativeEl.innerHTML = renderSessionNarrative(buildSessionNarrative({
      commands: stats.commands ?? [],
      fileWrites: fileGroups.length,
      fileReads: (stats.fileReads ?? []).length,
      reuseHits: stats.commandReuseHits ?? 0,
      subagentReuseHits: stats.subagentCommandReuseHits ?? 0,
      compactions: stats.compactions ?? 0,
      usage,
      turns: stats.totalTurns,
    }));
  }

  // 分支账（第 2 期第四刀）：turnTimings 里逐轮记的分支事件铺平成一条时
  // 间线——哪支被停/第几次重试/谁续了跑，账本写了就得有人看。
  const branchRows = (stats.turnTimings ?? []).flatMap((tt) => tt.branches ?? []).sort((a, b) => a.at - b.at);
  setText('stat-branch-count', String(branchRows.length));
  renderStatsList('stat-branch-list', branchRows, branchRowLabel);

  renderStatsList('stat-search-list', stats.searches, (s) => s.query);
  // File writes are grouped by normalized path. Each row shows only the
  // newest operation for that file, while retaining the path-open affordance.
  renderFileWriteGroups('stat-write-list', fileGroups);
  renderStatsList('stat-read-list', stats.fileReads, (r) => r.path, (r) => r.path);
  // Command rows are copyable: a hover-revealed copy button copies the raw
  // command (without the ✗ failure prefix shown in the label).
  renderStatsList('stat-cmd-list', stats.commands, (c) => (c.success ? '' : '✗ ') + c.command, undefined, (c) => c.command);
}

function renderFileWriteGroups(
  id: string,
  groups: Array<{ path: string; ts: number; success: boolean }>,
): void {
  const el = document.getElementById(id);
  if (!el) return;
  if (groups.length === 0) {
    el.innerHTML = `<div class="stats-empty">${t('stats.empty')}</div>`;
    return;
  }
  el.innerHTML = '';
  for (const group of groups.slice(0, 20)) {
    const row = document.createElement('div');
    row.className = 'stats-file-group stats-list-item-openable';
    row.title = `${t('stats.dblclickOpen')} ${group.path}`;
    row.dataset.path = group.path;
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    row.setAttribute('aria-label', `${group.path} — ${group.success ? t('stats.write.success') : t('stats.write.failed')}`);

    const top = document.createElement('div');
    top.className = 'stats-file-group-top';
    const path = document.createElement('span');
    path.className = 'stats-file-path';
    path.textContent = group.path;
    top.appendChild(path);

    const status = document.createElement('span');
    status.className = `stats-file-status ${group.success ? 'success' : 'failure'}`;
    status.textContent = group.success ? t('stats.write.success') : t('stats.write.failed');
    top.appendChild(status);
    row.appendChild(top);

    const meta = document.createElement('div');
    meta.className = 'stats-file-group-meta';
    const latest = document.createElement('span');
    latest.textContent = t('stats.write.latest');
    const time = document.createElement('time');
    const date = new Date(group.ts);
    if (!Number.isNaN(date.getTime())) time.dateTime = date.toISOString();
    time.textContent = formatTs(group.ts);
    meta.append(latest, time);
    row.appendChild(meta);

    const open = () => openPathLink(group.path);
    row.addEventListener('dblclick', open);
    row.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        open();
      }
    });
    el.appendChild(row);
  }
}

function renderStatsList<T>(
  id: string,
  items: T[],
  label: (item: T) => string,
  /** When given, each row becomes double-click-to-open with this path. */
  pathFor?: (item: T) => string,
  /** When given, each row gets a hover-revealed copy button copying this value. */
  copyValueFor?: (item: T) => string,
): void {
  const el = document.getElementById(id);
  if (!el) return;
  if (items.length === 0) {
    el.innerHTML = `<div class="stats-empty">${t('stats.empty')}</div>`;
    return;
  }
  // Newest first; cap the DOM so a long session can't flood the panel.
  const rows = items
    .slice()
    .reverse()
    .slice(0, 20)
    .map((item) => {
      const text = label(item);
      const path = pathFor ? pathFor(item) : '';
      const copyValue = copyValueFor ? copyValueFor(item) : '';
      const cls = path ? 'stats-list-item stats-list-item-openable' : 'stats-list-item';
      const title = path ? `${t('stats.dblclickOpen')} ${text}` : text;
      const dataAttr = path ? ` data-path="${escapeHtml(path)}"` : '';
      // data-command is the RAW value (label may carry a status prefix like
      // "✗ "); copying the row text would include that prefix.
      const copyBtn = copyValue
        ? `<button type="button" class="stats-cmd-copy" data-command="${escapeHtml(copyValue)}" title="${t('stats.commandCopy')}" aria-label="${t('stats.commandCopy')}">` +
          `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>` +
          `</button>`
        : '';
      return `<div class="${cls}" title="${escapeHtml(title)}"${dataAttr}>${escapeHtml(text)}${copyBtn}</div>`;
    })
    .join('');
  el.innerHTML = rows;
  // One delegated listener per list (not per row): the list survives session
  // re-renders (only innerHTML changes), so handlers are never duplicated.
  if (copyValueFor && !el.dataset.copyBound) {
    el.dataset.copyBound = '1';
    el.addEventListener('click', async (event) => {
      const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('.stats-cmd-copy');
      if (!btn) return;
      const command = btn.dataset.command ?? '';
      if (!command) return;
      const copied = await copyTextToClipboard(command);
      btn.classList.toggle('copied', copied);
      btn.setAttribute('aria-label', copied ? t('stats.commandCopied') : t('codeBlock.copyError'));
      btn.setAttribute('title', copied ? t('stats.commandCopied') : t('codeBlock.copyError'));
      // Swap the icon to a check briefly, then restore the copy glyph.
      if (copied) {
        const restore = () => btn.classList.remove('copied');
        btn.addEventListener('transitionend', restore, { once: true });
        setTimeout(restore, 1400);
      }
      showToast(copied ? t('stats.commandCopied') : t('codeBlock.copyError'));
    });
  }
  if (!pathFor) return;
  // Double-click a file row → open with the OS default app (relative paths
  // resolve against the active workspace via openPathLink).
  el.querySelectorAll('.stats-list-item-openable').forEach((row) => {
    row.addEventListener('dblclick', () => {
      const p = (row as HTMLElement).getAttribute('data-path') ?? '';
      if (p) openPathLink(p);
    });
  });
}

// ── Stats export (导出: JSON / Markdown) ──
// Same save flow as markdown.ts code-block exports: native save dialog + the
// save_file invoke in Tauri, File System Access API then a download anchor in
// plain browser dev. Content builders are pure so they stay unit-testable.

function formatTs(ts: number): string {
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return String(ts);
  }
}

function buildStatsExportJson(stats: SessionStats, provider: string, meta?: SessionMeta): string {
  const usage = totalSessionUsage(stats.usage, stats.auxUsage);
  const cost = estimateCostUsd(usage, provider);
  const hit = usage?.cacheHitTokens ?? 0;
  const miss = usage?.cacheMissTokens ?? Math.max(0, (usage?.promptTokens ?? 0) - hit);
  const total = hit + miss;
  return JSON.stringify(
    {
      exportedAt: new Date().toISOString(),
      sessionId: meta?.id,
      title: meta?.title,
      createdAt: meta?.createdAt,
      provider,
      usage: usage ?? null,
      turns: stats.turns ?? 0,
      totalTurns: stats.totalTurns ?? stats.turns ?? 0,
      totalTokens: (usage?.promptTokens ?? 0) + (usage?.completionTokens ?? 0),
      cacheHitRate: total > 0 ? Math.round((hit / total) * 1000) / 10 : null,
      turnTimings: stats.turnTimings ?? [],
      costUsd: cost,
      noteFollowThrough: stats.noteFollowThrough ?? null,
      searches: stats.searches,
      fileWrites: stats.fileWrites,
      fileReads: stats.fileReads,
      commands: stats.commands,
    },
    null,
    2,
  );
}

function buildStatsExportMarkdown(stats: SessionStats, provider: string, meta?: SessionMeta): string {
  const usage = totalSessionUsage(stats.usage, stats.auxUsage);
  const cost = estimateCostUsd(usage, provider);
  const hit = usage?.cacheHitTokens ?? 0;
  const miss = usage?.cacheMissTokens ?? Math.max(0, (usage?.promptTokens ?? 0) - hit);
  const total = hit + miss;
  const rate = total > 0 ? `${Math.round((hit / total) * 100)}%` : '—';
  // 报告里的用量字段也不能拿 0 顶「不知道」（与面板同一口径）：端点没报
  // usage 时写「—」，否则 0 会让报告读者以为这一场没花 token。
  const usageKnown = usage !== undefined
    && (usage.promptTokens ?? 0) + (usage.completionTokens ?? 0) > 0;
  const tokens = (n: number | undefined): string => (usageKnown ? formatTokens(n) : '—');
  const cacheSamples = summarizeTurnCache(stats.turnTimings ?? []);
  const { avgTtftMs, last } = summarizeTurnTimings(stats.turnTimings ?? []);
  const branchRows = (stats.turnTimings ?? []).flatMap((tt) => tt.branches ?? []).sort((a, b) => a.at - b.at);

  const lines: string[] = [
    '# 会话统计',
    '',
    // Archive header: the session title + first-message time make exported
    // reports self-identifying when collected into a folder of reports.
    ...(meta?.title ? [`> **${meta.title}**`] : []),
    ...(meta?.createdAt ? [`> 创建于 ${formatTs(meta.createdAt)}`] : []),
    ...(meta?.title || meta?.createdAt ? [''] : []),
    `- **Provider**: \`${provider}\``,
    `- **模型交互轮次**: ${stats.totalTurns ?? stats.turns ?? 0}（单次运行峰值 ${stats.turns ?? 0}）`,
    `- **输入 tokens**: ${tokens(usage?.promptTokens)}`,
    `- **输出 tokens**: ${tokens(usage?.completionTokens)}`,
    `- **缓存命中**: ${usageKnown ? `${formatTokens(hit)}（${rate}）` : '—'}（provider 未报用量）`,
    `- **缓存未命中**: ${usageKnown ? formatTokens(miss) : '—'}`,
    `- **总 tokens**: ${usageKnown ? formatTokens((usage?.promptTokens ?? 0) + (usage?.completionTokens ?? 0)) : '—'}`,
    `- **估算花费**: ${usageKnown ? formatCostUsd(cost) : '—'}`,
    `- **首字延迟均值**: ${avgTtftMs === null ? '—' : formatLatencyMs(avgTtftMs)}`,
    // 通知跟做（审计 §8.5）：与面板同一份读数，导出报告里也要能回答
    // 「这些提醒到底有没有用」。样本为 0 时写“尚无”，不写 0%。
    `- **提醒跟做**: ${((stats.noteFollowThrough?.writeNotes ?? 0) + (stats.noteFollowThrough?.parallelNotes ?? 0)) === 0
      ? '尚无提醒'
      : `写入 ${stats.noteFollowThrough?.writeFollowed ?? 0}/${stats.noteFollowThrough?.writeNotes ?? 0}`
        + `、拆分 ${stats.noteFollowThrough?.parallelFollowed ?? 0}/${stats.noteFollowThrough?.parallelNotes ?? 0}`}`,
    ...(last
      ? [
          `- **上轮首字延迟**: ${last.ttftMs === null ? '未出字' : formatLatencyMs(last.ttftMs)}` +
            `（引擎装配 ${last.engineMs == null ? '—' : formatLatencyMs(last.engineMs)}` +
            `、线上首字 ${last.engineMs != null && last.ttftMs != null ? formatLatencyMs(last.ttftMs - last.engineMs) : '—'}）`,
        ]
      : []),
    '',
    // 逐回合命中率（2026-12-03）：累计值看不出哪一回合把前缀打掉，报告
    // 里把骤降行标出来（⚠），与面板同一份读数。
    '## 逐回合缓存',
    ...(cacheSamples.length
      ? cacheSamples.map((s) => {
          const rowRate = s.hitRate === null ? '—' : `${Math.round(s.hitRate * 100)}%`;
          return `- ${s.dropped ? '⚠ ' : ''}#${s.turn} — 输入 ${formatTokens(s.promptTokens)}`
            + `、命中 ${formatTokens(s.hitTokens)}（${rowRate}）`;
        })
      : ['暂无逐回合 usage']),
    '',
    '## 搜索历史',
    ...(stats.searches.length
      ? stats.searches.map((s) => `- ${formatTs(s.ts)} — ${s.query}`)
      : ['暂无记录']),
    '',
    '## 文件写入',
    ...(stats.fileWrites.length
      ? stats.fileWrites.map((w) => `- ${formatTs(w.ts)} — ${w.success ? '✓' : '✗'} \`${w.path}\``)
      : ['暂无记录']),
    '',
    '## 文件读取',
    ...(stats.fileReads.length
      ? stats.fileReads.map((r) => `- ${formatTs(r.ts)} — \`${r.path}\``)
      : ['暂无记录']),
    '',
    '## 命令执行',
    ...(stats.commands.length
      ? stats.commands.map((c) => `- ${formatTs(c.ts)} — ${c.success ? '✓' : '✗'} \`${c.command}\``)
      : ['暂无记录']),
    // 跨回合复用命中（2026-12-06 第 4 步）：单独一行，不复用条数自己就说
    // 明多跑了多少次——与上面「真实执行」同屏对比才能判断省下的墙钟。
    ...((stats.commandReuseHits ?? 0) > 0
      ? [`- 账本复用命中 ${stats.commandReuseHits} 次（未真执行，不计入命令执行条数）`]
      : []),
    // 子 agent 的命中单独一行：它发生在分支自己的引擎里，父会话的命令历史本来
    // 就看不到——混进上一行会让人以为主线又省了一次。
    ...((stats.subagentCommandReuseHits ?? 0) > 0
      ? [`- 子 agent 里的账本复用命中 ${stats.subagentCommandReuseHits} 次（委派分支未真执行）`]
      : []),
    '',
    // 分支账（第 2 期第四刀）：与统计面板同源的铺平分支事件，导出的报告
    // 自带「哪支被停、第几次重试、谁续了跑」。
    '## 分支账',
    ...(branchRows.length
      ? branchRows.map((e) => `- ${branchRowLabel(e)}`)
      : ['暂无记录']),
    '',
  ];
  return lines.join('\n');
}

/** Escape one CSV field per RFC 4180 (quotes doubled; commas/CRLF quoted). */
function csvField(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/**
 * Build a spreadsheet-friendly CSV (long format: one row per activity entry,
 * prefixed by summary rows). The UTF-8 BOM makes Excel/Numbers detect the
 * encoding correctly instead of showing mojibake for the CJK column names.
 */
function buildStatsExportCsv(stats: SessionStats, provider: string, meta?: SessionMeta): string {
  const usage = totalSessionUsage(stats.usage, stats.auxUsage);
  const hit = usage?.cacheHitTokens ?? 0;
  const miss = usage?.cacheMissTokens ?? Math.max(0, (usage?.promptTokens ?? 0) - hit);
  const total = hit + miss;
  const cost = estimateCostUsd(usage, provider);
  const rows: string[] = [];
  const header = ['category', 'time', 'status', 'detail'].map(csvField).join(',');

  // Summary rows (category = summary; detail carries the value).
  rows.push(header);
  if (meta?.title) rows.push(['summary', 'session_title', '', meta.title].map(csvField).join(','));
  if (meta?.createdAt) rows.push(['summary', 'session_created', '', formatTs(meta.createdAt)].map(csvField).join(','));
  rows.push(['summary', 'provider', '', provider].map(csvField).join(','));
  rows.push(['summary', 'llm_turns', '', String(stats.totalTurns ?? stats.turns ?? 0)].map(csvField).join(','));
  rows.push(['summary', 'llm_turns_peak', '', String(stats.turns ?? 0)].map(csvField).join(','));
  rows.push(['summary', 'input_tokens', '', String(usage?.promptTokens ?? 0)].map(csvField).join(','));
  rows.push(['summary', 'output_tokens', '', String(usage?.completionTokens ?? 0)].map(csvField).join(','));
  rows.push(['summary', 'cache_hit_tokens', '', String(hit)].map(csvField).join(','));
  rows.push(['summary', 'cache_miss_tokens', '', String(miss)].map(csvField).join(','));
  rows.push(['summary', 'cache_hit_rate', '', total > 0 ? `${Math.round((hit / total) * 100)}%` : ''].map(csvField).join(','));
  rows.push(['summary', 'cost_usd', '', cost > 0 ? cost.toFixed(6) : ''].map(csvField).join(','));
  rows.push(['summary', 'command_reuse_hits', '', String(stats.commandReuseHits ?? 0)].map(csvField).join(','));
  rows.push(['summary', 'subagent_command_reuse_hits', '', String(stats.subagentCommandReuseHits ?? 0)].map(csvField).join(','));
  rows.push(['summary', 'note_write_follow', '', `${stats.noteFollowThrough?.writeFollowed ?? 0}/${stats.noteFollowThrough?.writeNotes ?? 0}`].map(csvField).join(','));
  rows.push(['summary', 'note_parallel_follow', '', `${stats.noteFollowThrough?.parallelFollowed ?? 0}/${stats.noteFollowThrough?.parallelNotes ?? 0}`].map(csvField).join(','));

  const pushRows = <T,>(
    category: string,
    items: T[],
    extract: (item: T) => { status: string; detail: string; ts: number },
  ): void => {
    for (const item of items) {
      const { status, detail, ts } = extract(item);
      rows.push([category, formatTs(ts), status, detail].map(csvField).join(','));
    }
  };

  pushRows('search', stats.searches, (s) => ({ status: '', detail: s.query, ts: s.ts }));
  pushRows('file_write', stats.fileWrites, (w) => ({ status: w.success ? 'ok' : 'fail', detail: w.path, ts: w.ts }));
  pushRows('file_read', stats.fileReads, (r) => ({ status: '', detail: r.path, ts: r.ts }));
  pushRows('command', stats.commands, (c) => ({ status: c.success ? 'ok' : 'fail', detail: c.command, ts: c.ts }));

  // \uFEFF BOM + CRLF line endings (the most spreadsheet-compatible combo).
  return `\uFEFF${rows.join('\r\n')}\r\n`;
}

/**
 * Save text through the native save dialog (Tauri: plugin-dialog save + the
 * dedicated save_file invoke) or the browser fallback (File System Access API
 * → download anchor). Returns the path saved to, or null when cancelled.
 */
async function saveStatsExport(content: string, filename: string, ext: string): Promise<string | null> {
  if (isTauriRuntime()) {
    const { save } = await import('@tauri-apps/plugin-dialog');
    const path = await save({ defaultPath: filename, filters: [{ name: ext.toUpperCase(), extensions: [ext] }] });
    if (!path) return null; // cancelled
    const core = await loadTauriCore();
    if (!core) throw new Error('Tauri core unavailable');
    await core.invoke('save_file', { path, content });
    return path;
  }

  // Browser dev mode: File System Access API (Chrome/Edge).
  const w = window as unknown as {
    showSaveFilePicker?: (opts: {
      suggestedName?: string;
      types?: Array<{ description: string; accept: Record<string, string[]> }>;
    }) => Promise<{
      createWritable(): Promise<{ write(d: Blob): Promise<void>; close(): Promise<void> }>;
    }>;
  };
  if (typeof w.showSaveFilePicker === 'function') {
    try {
      const mime = ext === 'json' ? 'application/json' : ext === 'csv' ? 'text/csv' : 'text/markdown';
      const handle = await w.showSaveFilePicker({
        suggestedName: filename,
        types: [{ description: ext.toUpperCase(), accept: { [mime]: [`.${ext}`] } }],
      });
      const writable = await handle.createWritable();
      await writable.write(new Blob([content], { type: 'text/plain;charset=utf-8' }));
      await writable.close();
      return filename;
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return null; // cancelled
      // Any other failure — fall through to the download fallback.
    }
  }

  // Last-resort download (works everywhere).
  const url = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  return null;
}

/**
 * Save binary bytes (base64 over IPC in Tauri) via the native save dialog,
 * mirroring markdown.ts's saveImageFile flow: Tauri → save_file_binary,
 * browser File System Access API → download anchor fallback.
 */
async function saveStatsExportBinary(bytes: Uint8Array<ArrayBuffer>, filename: string, mime: string): Promise<string | null> {
  if (isTauriRuntime()) {
    const { save } = await import('@tauri-apps/plugin-dialog');
    const path = await save({ defaultPath: filename, filters: [{ name: 'ZIP', extensions: ['zip'] }] });
    if (!path) return null; // cancelled
    // Base64-encode the raw bytes for the save_file_binary IPC command.
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    const dataBase64 = btoa(binary);
    const core = await loadTauriCore();
    if (!core) throw new Error('Tauri core unavailable');
    await core.invoke('save_file_binary', { path, dataBase64 });
    return path;
  }

  // Browser dev mode: File System Access API (Chrome/Edge).
  const w = window as unknown as {
    showSaveFilePicker?: (opts: {
      suggestedName?: string;
      types?: Array<{ description: string; accept: Record<string, string[]> }>;
    }) => Promise<{
      createWritable(): Promise<{ write(d: Blob): Promise<void>; close(): Promise<void> }>;
    }>;
  };
  if (typeof w.showSaveFilePicker === 'function') {
    try {
      const handle = await w.showSaveFilePicker({
        suggestedName: filename,
        types: [{ description: 'ZIP', accept: { [mime]: ['.zip'] } }],
      });
      const writable = await handle.createWritable();
      await writable.write(new Blob([bytes], { type: mime }));
      await writable.close();
      return filename;
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return null; // cancelled
    }
  }

  // Last-resort download (works everywhere).
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  return null;
}

/**
 * Export EVERY session's stats as one ZIP archive: one JSON file per session
 * (named by its title, fallback to session id), plus a human-readable
 * README.md overview. Sessions without a stats.json are skipped.
 */
async function exportAllSessionStatsZip(): Promise<void> {
  let list: SessionMeta[] = [];
  try {
    list = await loadSessionList();
  } catch {
    showToast(`${t('toast.sendFailed')}: ${t('stats.export')}`);
    return;
  }
  if (list.length === 0) {
    showToast(t('stats.export.zipEmpty'));
    return;
  }

  const sessionIds = list.map((s) => s.id);
  const statsMap = await loadSessionStatsForList(sessionIds);
  const statsById = new Map(list.map((s) => [s.id, s]));
  const provider = loadConfig()?.provider ?? 'deepseek-openai';

  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  const summary: Array<{ id: string; title: string; totalTokens: number; costUsd: number }> = [];
  let exported = 0;

  for (const session of list) {
    const stats = statsMap.get(session.id);
    const usage = stats ? totalSessionUsage(stats.usage, stats.auxUsage) : undefined;
    if (!stats || !usage) continue; // no usage recorded → nothing worth archiving
    const sessProvider = stats.provider ?? provider;
    const content = buildStatsExportJson(stats, sessProvider, session);
    const safeTitle = (session.title || session.id).replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 60);
    zip.file(`${safeTitle}.json`, content);
    summary.push({
      id: session.id,
      title: session.title,
      totalTokens: (usage.promptTokens ?? 0) + (usage.completionTokens ?? 0),
      costUsd: estimateCostUsd(usage, sessProvider),
    });
    exported++;
  }

  if (exported === 0) {
    showToast(t('stats.export.zipEmpty'));
    return;
  }

  // Human-readable overview: a markdown table (by tokens, heaviest first)
  // plus aggregate totals, so the archive reads without opening a single
  // per-session file. Title pipes/backticks are escaped to keep the table
  // well-formed.
  const sorted = summary.sort((a, b) => b.totalTokens - a.totalTokens);
  const mdTitle = (title: string): string => title.replace(/\|/g, '\|').replace(/`/g, '\`');
  const totalTokens = sorted.reduce((n, s) => n + s.totalTokens, 0);
  const totalCost = sorted.reduce((n, s) => n + s.costUsd, 0);
  const readme = [
    '# Pure 会话统计导出',
    '',
    `- **导出时间**: ${new Date().toLocaleString()}`,
    `- **会话数**: ${exported}`,
    `- **总 tokens**: ${formatTokens(totalTokens)}`,
    `- **总花费**: ${formatCostUsd(totalCost)}`,
    '',
    '| # | 会话 | tokens | 花费 |',
    '|---|------|-------:|-----:|',
    ...sorted.map((s, i) => `| ${i + 1} | ${mdTitle(s.title || s.id)} | ${formatTokens(s.totalTokens)} | ${formatCostUsd(s.costUsd)} |`),
    '',
    '> 每个会话的完整统计见同名 JSON 文件。',
    '',
  ].join('\n');
  zip.file('README.md', readme);

  const generated = await zip.generateAsync({ type: 'uint8array' });
  // Copy into a fresh ArrayBuffer-backed view — JSZip's returned view is
  // typed ArrayBufferLike, which Blob/TS strictness rejects.
  const bytes: Uint8Array<ArrayBuffer> = Uint8Array.from(generated);
  const filename = `pure-stats-all-${new Date().toISOString().slice(0, 10)}.zip`;
  try {
    const savedTo = await saveStatsExportBinary(bytes, filename, 'application/zip');
    if (savedTo) showToastHtml(buildExportSavedToast(savedTo));
  } catch {
    showToast(`${t('toast.sendFailed')}: ${t('stats.export')}`);
  }
}

async function exportSessionStats(format: 'json' | 'markdown' | 'csv'): Promise<void> {
  const stats = chat.getSessionStats();
  const provider = stats.provider ?? loadConfig()?.provider ?? 'deepseek-openai';
  // Session metadata (title / first-message time) for the report header —
  // looked up from the session index so archives identify themselves.
  const sessionId = chat.getSessionId();
  let meta: SessionMeta | undefined;
  try {
    const list = await loadSessionList();
    meta = list.find((s) => s.id === sessionId);
  } catch { /* export still works without the meta line */ }

  const ext = format === 'json' ? 'json' : format === 'csv' ? 'csv' : 'md';
  const content = format === 'json'
    ? buildStatsExportJson(stats, provider, meta)
    : format === 'csv'
      ? buildStatsExportCsv(stats, provider, meta)
      : buildStatsExportMarkdown(stats, provider, meta);
  const filename = `session-stats-${sessionId.replace(/[^\w-]/g, '')}.${ext}`;

  try {
    const savedTo = await saveStatsExport(content, filename, ext);
    if (savedTo) showToastHtml(buildExportSavedToast(savedTo));
  } catch {
    showToast(`${t('toast.sendFailed')}: ${t('stats.export')}`);
  }
}

// 统计面板的两个复制按钮（2026-12-03）：真机读数要粘进验收记录，导出一份
// 文件反而绕。两钮都只读当前 stats（点击时现取），不缓存旧快照。
function initStatsCopyButtons(): void {
  const copyCache = document.getElementById('stats-copy-cache-btn');
  copyCache?.addEventListener('click', async () => {
    const stats = chat.getSessionStats();
    const cfg = loadConfig();
    // 标签用显示名（火山引擎）而不是内部 id（custom001），轮数用有账的回合
    // 数：stats.turns 是「单次 run 峰值」，stats.totalTurns 才是跨会话累计；
    // 拿峰值当「跑了几轮」会让人以为只跑了一轮（真机两轮显示 1 turns）。
    const provider = customProviderLabel(cfg?.customProviders, stats.provider ?? cfg?.provider, cfg?.providerOverrides);
    const timings = stats.turnTimings ?? [];
    const text = formatCacheDigest(timings, {
      label: `${provider} · ${summarizeTurnCache(timings).length} 轮`,
    });
    // 走共享的 copyTextToClipboard：它在 WebView 剪贴板不可用时还有兜底，
    // 自己接 navigator.clipboard 会在同一台机器上时灵时不灵。
    const copied = await copyTextToClipboard(text);
    showToast(copied ? '已复制命中率明细（逐回合）' : '剪贴板不可用：命中率明细未复制');
  });
  const copyTurn = document.getElementById('stats-copy-turn-btn');
  copyTurn?.addEventListener('click', async () => {
    const stats = chat.getSessionStats();
    const last = (stats.turnTimings ?? []).at(-1);
    const text = formatTurnUsageLine(last?.usage, last?.ttftMs);
    const copied = await copyTextToClipboard(text);
    showToast(copied ? '已复制本轮用量' : '剪贴板不可用：本轮用量未复制');
  });
}

function initStatsExportMenu(): void {
  const btn = document.getElementById('stats-export-btn');
  const menu = document.getElementById('stats-export-menu');
  if (!btn || !menu) return;

  const close = (): void => {
    menu.classList.add('hidden');
    btn.setAttribute('aria-expanded', 'false');
  };

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const isOpen = !menu.classList.contains('hidden');
    close();
    if (!isOpen) {
      menu.classList.remove('hidden');
      btn.setAttribute('aria-expanded', 'true');
    }
  });

  menu.querySelectorAll<HTMLButtonElement>('[data-export-format]').forEach((item) => {
    item.addEventListener('click', () => {
      close();
      const fmt = item.getAttribute('data-export-format');
      if (fmt === 'zip') {
        void exportAllSessionStatsZip();
      } else if (fmt === 'json' || fmt === 'markdown' || fmt === 'csv') {
        void exportSessionStats(fmt);
      }
    });
  });

  // Close on outside click / Escape.
  document.addEventListener('click', (e) => {
    if (!menu.contains(e.target as Node) && e.target !== btn) close();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
  });
}

// ── Confirm modal (destructive actions) ──
// Session deletion / delete-all render in a centered MODAL overlay (see
// modal.ts) instead of a card in the chat transcript: a destructive action
// deserves an explicit dialog that can't be missed mid-conversation, and unlike
// window.confirm() (which Tauri's WKWebView does not implement) it works
// everywhere. The permission / plan-review confirmations keep their inline-card
// form (they belong in the conversation flow).
function confirmDialog(message: string): Promise<boolean> {
  return showConfirmModal({
    title: t('confirm.title'),
    message,
    okLabel: t('confirm.ok'),
    cancelLabel: t('confirm.cancel'),
    danger: true,
  });
}

// ── Theme: respond to system preference change ──

const darkModeMedia = window.matchMedia('(prefers-color-scheme: dark)');
darkModeMedia.addEventListener('change', () => {
  const cfg = loadConfig();
  if (cfg?.theme === 'system') {
    document.documentElement.setAttribute('data-theme', darkModeMedia.matches ? 'dark' : 'light');
  }
});

// ── Global keyboard shortcuts ──

document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === ',') {
    e.preventDefault();
    void (async () => {
      if (await settingsVisible()) {
        await closeSettings();
      } else {
        workspace.closePopover();
        await openSettings();
      }
    })();
  }
  if ((e.metaKey || e.ctrlKey) && e.key === 'n') {
    e.preventDefault();
    void (async () => {
      if (!(await settingsVisible())) {
        workspace.closePopover();
        newChatSession();
      }
    })();
  }
  if ((e.metaKey || e.ctrlKey) && e.key === '\\') {
    e.preventDefault();
    withChatWidthSnap(() => sidebar.classList.toggle('collapsed'));
    // Same as the sidebarToggle click handler: don't leave a floating popover
    // when the sidebar (and its picker button) collapse.
    if (sidebar.classList.contains('collapsed')) {
      workspace.closePopover();
    }
  }
  if (e.key === 'Escape') {
    void (async () => {
      if (await settingsVisible()) {
        await closeSettings();
      } else if (agentWorkbench()?.isVisible()) {
        // 工作台 Esc（设计 §3.1）：只在 agent view 展开时劫持，不越权；
        // 与设置页互斥（open 互收），else-if 天然无双重命中。
        agentWorkbench()!.close();
      }
      if (!document.getElementById('workspace-picker-popover')!.classList.contains('hidden')) {
        workspace.closePopover();
      }
    })();
  }
});
