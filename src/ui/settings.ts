// src/ui/settings.ts
// Modal settings panel. Lazy-loaded on first open (see src/ui/main.ts) so the
// eager startup bundle stays lean; the config model it edits lives in
// ./config.ts (needed at startup by chat.ts / main.ts) and provider defaults
// come from ../shared/providers.ts.

import { DEFAULT_CHARACTER_PROFILE_ID, isCharacterProfileId, listCharacterProfiles, setActiveCharacterProfile } from '../character';
import { fetchAndDisplayVersion, checkForUpdatesManual } from './updater';
import { copyTextToClipboard } from '../shared/clipboard';
import { escapeHtml } from '../shared/html';
import { t, updateLanguage, applyTranslations, type Language as I18nLanguage } from '../shared/i18n';
import { setRichPresentationPreference, richPresentationEnabled } from '../shared/presentationPack';
import { approveToolCorrection, buildToolNoteAppliedRecord, scanToolCorrections } from '../adapter/memory/toolCorrections';
import { confirmedDraftEntry, isDraftEntry } from '../adapter/memory/correctionDrafts';
import { isTauriRuntime, loadTauriCore } from '../shared/tauri';
import { probeProxyNow, proxyHealthSnapshot, reprobeProxyAfterConfigChange, isProbeInFlight } from './proxyProbe';
import { join, homeDir } from '@tauri-apps/api/path';
import { formatBytes, relativeTime } from '../shared/format';
import { memoryStore } from './memoryStore';
import { EVOLUTION_DEFAULTS, healthScore, lifecycleOf, resolveEvolutionConfig } from '../adapter/memory/evolution';
import type { MemoryEntry } from '../adapter/memory/IMemoryStore';
import { GLOBAL_MEMORY_SCOPE } from '../shared/types';
import { buildMemoryExportJson, buildMemoryExportMarkdown, parseMemoryImport } from './memoryTransfer';
import { showToastHtml } from '../shared/toast';
import { showConfirmModal } from './modal';
import { renderSchedulesSettings } from './scheduleSettings';
import { enhanceAppSelects } from './appSelect';
import { renderChannelSettings } from './channelSettings';
import { renderGatewaySettings } from './gatewaySettings';
import { buildEvolutionDashboard, DASHBOARD_WINDOW_DAYS, type DashboardRange } from '../shared/evolutionDashboard';
import type { StrategyDimension } from '../shared/strategyEffect';
import { buildSkillGateAppliedRecord, scanSubagentAdvice } from '../shared/subagentAdvisory';
import { buildDraftRoleManifest, roleDraftManifest, runRoleDraftFlow } from '../shared/subagentDraft';
import { compileExternalSubagents } from '../harness/externalSubagents';
import { BUILT_IN_SUBAGENTS, CODING_AGENT_ROLES } from '../coding-agent/SubagentOrchestrator';
import { readGuiObservations } from './observationSource';
import { createTauriObservationSink } from '../shared/tauriObservationSink';
import { toolDisplayName } from './toolRow';
import { compilePersonaOverlays } from '../harness/personaOverlays';
import { runOverlayFlowForAdvice } from './overlayFlowHost';
import {
  buildExperienceItems,
  DEFAULT_STRATEGY_DIMENSION,
  MAX_EXPERIENCE_ROWS,
  renderAppliedAdviceSection,
  renderBaselineSection,
  renderBaselineTrendSection,
  renderCapabilityRegressionSection,
  renderContributionSection,
  renderDriftAlerts,
  renderShapeTrendSection,
  renderErrorClusters,
  renderExperienceList,
  renderObservationStats,
  renderParallelismSection,
  renderArchivedRolesSection,
  renderQuarantineSection,
  renderRevertedOverlaysSection,
  renderStrategySection,
  renderStrategyTabs,
  renderSubagentAdvice,
  renderTeamCostSection,
  renderTeamRosterSection,
  renderNarrative,
  renderTotals,
  renderTrendCards,
} from './evolutionDashboard';
import { buildEvolutionNarrative, type EvolutionExperienceSummary } from '../shared/evolutionNarrative';
import { collectAppliedAdvice } from '../shared/adviceApplication';
import { buildTrialBadges, deleteGeneratedRole, findRoleDefinition, loadGeneratedRoles, loadDelegableRoleNames, promoteGeneratedRole, restoreGeneratedRole, startRoleTrial } from './delegableRoles';
import { loadQuarantinedTools, reinstateTool } from './toolQuarantineHost';
import { loadRevertedOverlays, reinstateOverlay } from './overlayRevertHost';
import { detectContributionDrift } from '../adapter/memory/ratchet';
import { BASELINE_SNAPSHOT } from '../shared/baselineSnapshot';
import { BASELINE_HISTORY } from '../shared/baselineHistoryData';
import { buildBaselineTrends } from '../shared/baselineHistory';
import { detectCapabilityRegressions } from '../shared/capabilityRegression';
import { clearInputDecisionLog, decisorOf, describeInsertionScene, describeTiming, formatInputDecisionLog, getInputDecisionLog, type InputDecision } from '../coding-agent/inputDecision';
import { DEFAULT_AUTO_CONTINUE_MAX_ROUNDS } from './autoContinue';
import { buildExportSavedToast } from './statsExportToast';
import { formatConventionsDiagnostics } from '../shared/conventions';
import { createLLMAdapter, getGuiConventionsDiagnostics } from './chat';
import {
  customBaseURL,
  customProviderFor,
  customProviderLabel,
  defaultModelFor,
  isCustomProviderId,
  isLocalEndpoint,
  OLLAMA_PRESET,
  OPENAI_PRESET,
  OPENROUTER_PRESET,
  NVIDIA_PRESET,
  nextCustomProviderId,
  parseExtraBodyJson,
  PROVIDERS,
  protocolForURL,
  providerDef,
  providerOverrideFor,
  validateCustomProviderId,
  resolveProviderProtocol,
  type CustomProvider,
  type LLMProtocol,
  type ReasoningEffortSetting,
} from '../shared/providers';
import { composeProxyUrl, effectiveProxyUrl, isUsableProxyUrl, normalizeProxyConfig, normalizeProxyList, parseProxyUrl, proxyUrlWithAuth } from '../shared/proxy';
import { probeLlmEndpoint } from '../shared/llmProbe';
import { probeModelCapability, probedCapabilityKey } from '../shared/capabilityProbe';
import { resolveModelCapability } from '../shared/modelCapabilities';
import { netRouteProxyPair } from '../shared/netRoute';
import {
  defaults,
  DEFAULT_MAP_TILE_CACHE_MB,
  hasConfiguredKey,
  withDefaultModel,
  invalidateConfigCache,
  isDefaultMcpServer,
  loadConfig,
  persistConfig,
  SCRAPLING_MCP_PRESET,
  revokeCustomSecretFromRust,
  renameCustomSecretInRust,
  revokeSecretFromRust,
  storeCustomSecretInRust,
  storeSecretInRust,
  revokeProxyPasswordFromRust,
  storeProxyPasswordInRust,
  providerSecretKeyFor,
  modelListForProvider,
  providerHasKey,
  providerKeyOptional,
  normalizeProviderModels,
  uniqueModels,
  type PureConfig,
} from './config';
import type { PhaseModelConfig } from '../shared/phaseModels';
import {
  DEFAULT_HUB_REPO,
  fetchHubIndex,
  fetchSkillBody,
  makeHubSkill,
  normalizeHubRepo,
  skillContentHash,
  splitSkillMarkdown,
  type HubSkill,
} from './skillHub';
import {
  GITHUB_MIRRORS,
  GITHUB_MIRROR_PROBE_URL,
  githubFallbackPrefixes,
  githubMirrorLadderPrefixes,
  githubProbeEntries,
  latencyBucket,
  normalizeGithubMirrorKey,
  githubMirrorDropdownEntries,
  normalizeGithubMirrorPrefix,
  probeGithubMirrorLatency,
  recordMirrorOutcome,
} from '../shared/githubAccel';
import { listToolInventory } from './toolInventory';
import { probeMcpServerTools, renderMcpPoisonRow, renderMcpResourcesRow, type McpProbeResult, type McpProbeResource } from './mcpProbe';
import { planMcpCommandRefresh } from '../shared/mcpUpdate';
import { loginMcpServer, logoutMcpServer, mcpLoginState, type McpLoginState, type McpOAuthStage } from './mcpOAuthFlow';
import type { MCPResourceSummary } from '../harness/mcp/MCPClient';
import type { AppSkillEntry } from '../shared/skillFiles';

/**
 * AbortSignal.timeout needs Safari 16+ (macOS 13). Older WKWebView versions
 * throw a TypeError here, which would make every connection test / fetch
 * fail with a generic network error — fall back to AbortController + setTimeout.
 */
function abortSignal(ms: number): AbortSignal {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), ms);
  return ctrl.signal;
}

// Shared throttle for system-proxy detection: app start fetches once (Rust
// setup), opening the 网络代理 page fetches once, and ANY two detections —
// automatic or manual — must sit more than 5s apart so rapid menu toggling
// never hammers scutil / the registry.
let lastProxyPageDetectAt = 0;
const PROXY_DETECT_MIN_INTERVAL_MS = 5_000;

export class SettingsPanel {
  private onSave: () => void;
  private toastTimer: ReturnType<typeof setTimeout> | undefined;
  private onOpen?: () => void;
  private onClose?: () => void;
  private currentCategory: string = 'general';
  private visible = false;
  private focusBeforeOpen: HTMLElement | null = null;
  private mcpServers: PureConfig['mcpServers'] = [];
  /** Per-server "查看工具" results, cached in-memory so re-rendering the list
   *  (or closing/reopening settings) never re-spawns a server process. */
  private mcpToolProbes = new Map<string, McpProbeResult>();
  /** Resource metadata per server, as discovered by the live chat session
   *  (see refreshLiveMcpResources). Replaced by a probe result when one lands. */
  private liveMcpResources = new Map<string, McpProbeResource[]>();
  /** Live-session lookup, wired by main.ts. Absent in tests / CLI. */
  private liveMcpResourcesSource: (() => Promise<MCPResourceSummary[]>) | null = null;
  /** E4.2 仪表盘的时间范围（周/月），只活在面板生命周期里 —— 下次打开回到周视图。 */
  private evolutionRange: DashboardRange = 'week';
  /** E4.2 策略区当前展示的维度（五选一），同样只活在面板生命周期里。 */
  private evolutionStrategyDimension: StrategyDimension = DEFAULT_STRATEGY_DIMENSION;

  /** Registered once by main.ts: "what has the running session's MCP client
   *  already discovered?". Never connects (see ChatController.listMcpResources). */
  setLiveMcpResourcesSource(source: () => Promise<MCPResourceSummary[]>): void {
    this.liveMcpResourcesSource = source;
  }
  /** Server names with a probe in flight (guards double-clicks). */
  private mcpProbing = new Set<string>();
  /** 6.4 OAuth login state per auth-configured HTTP server, from the token
   *  store. Fetched once per panel open (refreshMcpLoginStates), then updated
   *  locally by the login/logout buttons. */
  private mcpLoginStates = new Map<string, McpLoginState>();
  private mcpLoginStatesLoaded = false;
  /** Server names with an OAuth flow in flight → the stage to display. */
  private mcpLoginBusy = new Map<string, McpOAuthStage>();
  /** Last login failure per server, shown inside the auth row. */
  private mcpLoginErrors = new Map<string, string>();
  /** Bound in the constructor; refreshes the paste-file footprint on open. */
  private refreshTmpUsage: () => Promise<void> = async () => {};
  /** Bound in the constructor; refreshes the offline map-tile cache footprint. */
  private refreshMapTileUsage: () => Promise<void> = async () => {};
  /**
   * Provider whose expanded configuration panel is open (null = all cards
   * collapsed). Only one panel can be expanded at a time; the grid renders
   * the panel in place of that provider's card.
   */
  private editingProvider: string | null = null;
  /** Pending debounced save (text-input keystrokes only). */
  private autoSaveTimer: ReturnType<typeof setTimeout> | undefined;
  /** Reset timer for the connectivity-verify button's ✓ / ✗ flash. */
  private testConnResetTimer: ReturnType<typeof setTimeout> | undefined;
  /** 本次设置面板打开期间已确认最新的技能：更新成功后把更新按钮换成「已是最新」徽标。 */
  private appSkillsUpToDate = new Set<string>();
  private hubSkillsUpToDate = new Set<string>();

  /** Current workspace path, injected by main.ts (the panel must not import
   *  chat.ts). Powers the project-local skills inventory on the Skills page. */
  private getWorkspace: () => string;

  constructor(onSave: () => void, onOpen?: () => void, onClose?: () => void, getWorkspace: () => string = () => '') {
    this.onSave = onSave;
    this.onOpen = onOpen;
    this.onClose = onClose;
    this.getWorkspace = getWorkspace;

    // 先把静态标记里的原生 <select> 升级为应用统一下拉（页内弹层），
    // 再绑定事件、载入表单；动态渲染的设置下拉在各自渲染点再升级。
    enhanceAppSelects(document);

    this.bindNav();
    this.bindActions();
    this.loadToForm();
  }

  // ── Open / Close (horizontal squeeze animation) ──

  open() {
    if (this.visible) return;
    this.focusBeforeOpen = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.visible = true;
    // 重新打开面板允许再次检查更新；本次打开期间已更新过的技能不重复显示更新按钮。
    this.appSkillsUpToDate.clear();
    this.hubSkillsUpToDate.clear();
    const settingsView = document.getElementById('settings-view')!;
    const chatView = document.getElementById('chat-view')!;
    const toggleBtn = document.getElementById('sidebar-toggle')!;
    settingsView.classList.add('expanded');
    chatView.classList.add('squeezed');
    toggleBtn.style.display = 'none';
    this.loadToForm();
    // Reopening straight onto the 网络代理 page must also auto-probe —
    // switchCategory never fires when the page is already active.
    if (this.currentCategory === 'proxy') void this.autoDetectProxyForPage();
    // Same for the evolution dashboard: reopening on it (or opening the panel
    // for the first time while it is the active page) must refresh its data.
    if (this.currentCategory === 'evolution') void this.renderEvolutionDashboard();
    // 插话决策日志同理：面板开在通用页时要重读，否则看到的是上次关面板时的快照。
    if (this.currentCategory === 'general') this.renderInsertionDecisionLog();
    // 代理健康徽标：开面板就按路由脑已有结论重绘（正在探测则显示探测中）。
    this.renderProxyHealthBadge();
    this.onOpen?.();
    // Move keyboard focus into the settings view so opening it never leaves
    // the user tabbing through controls behind the squeezed chat view.
    document.getElementById('settings-back-btn')?.focus();
    // Refresh the paste-file footprint every time the panel opens.
    void this.refreshTmpUsage();
    void this.refreshMapTileUsage();
  }

  close() {
    if (!this.visible) return;
    // 展开的供应商面板里还有非法草稿时不能悄悄关掉设置页（错误提示会随页面
    // 隐藏一起消失，草稿也没落盘）；留在原地亮出错误，修好再关。
    if (this.editingProvider && !this.commitAndValidateProviderPanel()) return;
    // Flush any pending debounced save first — the last keystrokes in a text
    // field must not be lost when the panel closes within the debounce window.
    this.flushAutoSave();
    this.visible = false;
    const settingsView = document.getElementById('settings-view')!;
    const chatView = document.getElementById('chat-view')!;
    const toggleBtn = document.getElementById('sidebar-toggle')!;
    settingsView.classList.remove('expanded');
    chatView.classList.remove('squeezed');
    toggleBtn.style.display = '';
    this.onClose?.();
    if (this.focusBeforeOpen?.isConnected) this.focusBeforeOpen.focus();
    this.focusBeforeOpen = null;
  }

  isVisible(): boolean {
    return this.visible;
  }

  // ── Navigation ──

  switchCategory(category: string) {
    if (category !== 'llm' && this.editingProvider) {
      // Leaving the LLM page collapses the expanded panel (edits are
      // auto-saved, so nothing is lost). 非法草稿不收起，留在原地提示。
      if (!this.collapseProviderPanel()) return;
    }
    this.currentCategory = category;

    document.querySelectorAll('.settings-nav-item').forEach(el => {
      const isActive = el.getAttribute('data-category') === category;
      el.classList.toggle('active', isActive);
      if (isActive) el.setAttribute('aria-current', 'page');
      else el.removeAttribute('aria-current');
    });

    document.querySelectorAll('.settings-page').forEach(el => {
      el.classList.toggle('active', el.getAttribute('data-page') === category);
    });

    const navItem = document.querySelector(`.settings-nav-item[data-category="${category}"]`);
    const title = navItem?.querySelector('span')?.textContent || 'Settings';
    document.getElementById('settings-title')!.textContent = title;

    // 记忆库是只读仪表盘：切换到该页时重新渲染，反映最新的进化状态
    // （比如刚结束的会话刚写入新记忆 / 某条被取代降级）。
    if (category === 'memory') this.renderMemoryDashboard();
    // 插话决策日志：切到通用页就重读——面板开着时看的是刚过去那几句话。
    if (category === 'general') this.renderInsertionDecisionLog();
    // 定时任务页：每次进入重建列表；改动后通知主线程 reschedule 调度器。
    if (category === 'schedules') {
      const el = document.getElementById('schedules-dashboard');
      if (el) renderSchedulesSettings(el, () => this.onSave());
    }
    // 频道页（已并入原 Gateway 页）：每次进入重建两块——gateway 运行时进页
    // 即拉状态开轮询，频道卡重读 channels.json 与密钥的最新状态。
    if (category === 'channels') {
      const gatewayEl = document.getElementById('gateway-dashboard');
      if (gatewayEl) renderGatewaySettings(gatewayEl);
      const el = document.getElementById('channels-dashboard');
      if (el) renderChannelSettings(el, () => this.onSave());
    }
    // 进化仪表盘：切过来就重读观测日志 + 记忆库（刚跑完的会话立刻反映在趋势里）。
    if (category === 'evolution') void this.renderEvolutionDashboard();
    // 工具清单与已装技能都是"进页面读最新"的只读区块：开关刚拨过、
    // workspace 刚切换、或助手刚在会话里装了新技能，切过来就能看到。
    if (category === 'tools') this.renderToolInventory();
    if (category === 'skills') {
      void this.renderAppSkills();
      this.renderConventionsDiagnostics();
    }
    // 打开网络代理页：自动探测一次系统代理（静默，≥5s 节流）。
    if (category === 'proxy') {
      void this.autoDetectProxyForPage();
      // 代理健康徽标：先按已有结论重绘，再立即补一次探测（完成后重绘）——
      // 打开这页时用户想看的就是"现在到底通不通"。
      this.renderProxyHealthBadge();
      void probeProxyNow('manual').then(() => this.renderProxyHealthBadge());
    }
  }

  // ── Config queries ──

  isConfigured(): boolean {
    return hasConfiguredKey(loadConfig());
  }

  getAppliedConfig(): PureConfig {
    const cfg = loadConfig();
    if (!cfg) return defaults();
    return cfg;
  }

  // ── Bind navigation ──

  private bindNav() {
    document.querySelectorAll('.settings-nav-item').forEach(el => {
      el.addEventListener('click', () => {
        const cat = el.getAttribute('data-category');
        if (cat) this.switchCategory(cat);
      });
    });

    document.getElementById('settings-close')!.addEventListener('click', () => this.close());
    document.getElementById('settings-back-btn')?.addEventListener('click', () => this.close());
  }

  /** 通用页绑定：更新检查、插话决策日志、工具纠正批准（general 页诊断区）。自 bindActions 原样拆出，行为不变。 */
  private bindGeneralPage() {
    // Update check
    fetchAndDisplayVersion();
    document.getElementById('cfg-check-updates')?.addEventListener('click', () => checkForUpdatesManual());

    // ── Insertion decision log: refresh + clear ──
    // 日志在内存里（inputDecision.ts），所以清空只是清本次会话的账：用户
    // 想「现在开始数」时用，不影响任何决策逻辑。
    document.getElementById('insertion-diag-refresh')?.addEventListener('click', () => this.renderInsertionDecisionLog());
    document.getElementById('insertion-diag-copy')?.addEventListener('click', () => {
      // 每行一个 JSON 对象（formatInputDecisionLog）——可以直接贴出去当回放
      // 样本，而不是一张要人肉誊抄的图。
      void copyTextToClipboard(formatInputDecisionLog(getInputDecisionLog())).then((ok) => {
        this.toast(ok ? t('insertionDiag.copied') : t('insertionDiag.copyFailed'));
      });
    });
    document.getElementById('insertion-diag-clear')?.addEventListener('click', () => {
      clearInputDecisionLog();
      this.renderInsertionDecisionLog();
    });
    document.getElementById('conventions-diag-refresh')?.addEventListener('click', () => this.renderConventionsDiagnostics());

    // E1.3 tool-correction approve buttons — event-delegated (the card list
    // re-renders after every approval). The click is the whole approval flow:
    // nothing is written to memory until this button is pressed.
    document.getElementById('tool-corrections')?.addEventListener('click', async (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('.tool-correction-approve');
      if (!btn || btn.disabled) return;
      const key = btn.dataset.correctionKey;
      if (!key) return;
      btn.disabled = true;
      btn.textContent = t('tools.corrections.approved');
      await this.approveToolCorrectionClick(key);
    });
  }

  /** 通用页存储用量区：临时粘贴文件与地图瓦片缓存的用量刷新与清理。赋值给 this.refreshTmpUsage/refreshMapTileUsage 必须在构造期发生（open() 调用它们）。 */
  private bindStorageSection() {
    // ── Temp paste files: usage + one-click cleanup (Tauri only) ──
    const tmpUsageEl = document.getElementById('tmp-usage');

    this.refreshTmpUsage = async () => {
      if (!tmpUsageEl || !isTauriRuntime()) return;
      try {
        const core = await loadTauriCore();
        const usage = await core?.invoke<{ files: number; bytes: number }>('tmp_paste_usage');
        tmpUsageEl.textContent = usage && usage.files > 0
          ? `${usage.files} · ${formatBytes(usage.bytes)}`
          : t('tmp.usageNone');
      } catch (err) {
        console.error('[pure] tmp_paste_usage failed:', err);
      }
    };

    // ── Map tile cache: usage + one-click clear + open directory (Tauri only) ──
    const mapTileUsageEl = document.getElementById('map-tile-usage');
    const mapTileDirEl = document.getElementById('map-tile-dir');
    const mapTileClearBtn = document.getElementById('map-tile-cache-clear') as HTMLButtonElement | null;
    const mapTileOpenBtn = document.getElementById('map-tile-cache-open') as HTMLButtonElement | null;
    let mapTileCacheDir: string | undefined;

    this.refreshMapTileUsage = async () => {
      if (!mapTileUsageEl || !isTauriRuntime()) return;
      try {
        const core = await loadTauriCore();
        const usage = await core?.invoke<{ files: number; bytes: number; dir: string }>('map_tile_cache_usage');
        mapTileUsageEl.textContent = usage && usage.files > 0
          ? `${usage.files} · ${formatBytes(usage.bytes)}`
          : t('mapCache.usageNone');
        mapTileCacheDir = usage?.dir;
        if (mapTileDirEl) mapTileDirEl.textContent = mapTileCacheDir ?? '—';
        if (mapTileOpenBtn) mapTileOpenBtn.disabled = !mapTileCacheDir;
      } catch (err) {
        console.error('[pure] map_tile_cache_usage failed:', err);
      }
    };

    mapTileOpenBtn?.addEventListener('click', async () => {
      if (!isTauriRuntime() || !mapTileCacheDir) return;
      try {
        const core = await loadTauriCore();
        await core?.invoke('open_path', { path: mapTileCacheDir });
      } catch (err) {
        console.error('[pure] open map tile cache dir failed:', err);
        this.toast(t('mapCache.openFailed'));
      }
    });

    mapTileClearBtn?.addEventListener('click', async () => {
      if (!isTauriRuntime()) return;
      mapTileClearBtn.disabled = true;
      try {
        const core = await loadTauriCore();
        const res = await core?.invoke<{ deleted: number; freedBytes: number }>('clear_map_tile_cache');
        const deleted = res?.deleted ?? 0;
        this.toast(deleted > 0
          ? t('mapCache.cleared').replace('{n}', String(deleted)).replace('{size}', formatBytes(res?.freedBytes ?? 0))
          : t('mapCache.nothing'));
      } catch (err) {
        console.error('[pure] clear_map_tile_cache failed:', err);
        this.toast(t('mapCache.clearFailed'));
      } finally {
        mapTileClearBtn.disabled = false;
        void this.refreshMapTileUsage();
      }
    });
  }

  /** 技能页 Skill Hub 区：浏览、安装、启停、卸载已装技能。自 bindActions 原样拆出，行为不变。 */
  private bindSkillHub() {
    // ── Skill Hub: browse + install third-party skills ──
    const hubRepoSelect = document.getElementById('hub-repo') as HTMLSelectElement | null;
    const hubBrowseBtn = document.getElementById('hub-browse-btn') as HTMLButtonElement | null;
    const hubStatusEl = document.getElementById('hub-status');
    const hubGroupedEl = document.getElementById('hub-grouped');
    const hubInstalledEl = document.getElementById('hub-installed');

    const setHubStatus = (msg: string, isError = false) => {
      if (!hubStatusEl) return;
      hubStatusEl.textContent = msg;
      hubStatusEl.hidden = !msg;
      hubStatusEl.classList.toggle('hub-status-error', isError);
    };

    const renderInstalled = () => this.renderInstalledHubSkills();

    // 列表简易搜索：MCP 卡片与已安装技能卡片按当前关键字收起来。
    const mcpSearchEl = document.getElementById('mcp-search') as HTMLInputElement | null;
    mcpSearchEl?.addEventListener('input', () => this.applyMcpSearch());
    const skillSearchEl = document.getElementById('app-skills-search') as HTMLInputElement | null;
    skillSearchEl?.addEventListener('input', () => this.applySkillsSearch());

    // Filter the browsed skill cards by name/description as the user types.
    const hubFilterEl = document.getElementById('hub-filter') as HTMLInputElement | null;
    hubFilterEl?.addEventListener('input', () => {
      const query = hubFilterEl.value.trim().toLowerCase();
      hubGroupedEl?.querySelectorAll<HTMLElement>('.hub-skill-card').forEach(card => {
        const name = card.querySelector('.skill-name')?.textContent?.toLowerCase() ?? '';
        const desc = card.querySelector('.skill-desc')?.textContent?.toLowerCase() ?? '';
        const matches = !query || name.includes(query) || desc.includes(query);
        card.classList.toggle('hidden', !matches);
      });
    });

    hubBrowseBtn?.addEventListener('click', async () => {
      const repo = normalizeHubRepo(hubRepoSelect?.value.trim() || DEFAULT_HUB_REPO);
      if (!repo) return;
      hubBrowseBtn.disabled = true;
      hubBrowseBtn.textContent = t('hub.loading');
      hubGroupedEl!.innerHTML = '';
      setHubStatus('');
      try {
        const mirrorCfg = loadConfig() ?? defaults();
        // auto（默认）证据先行：raw host 直连被实测打死才给镜像档，健康直连不绕镜像。
        const mirrorPrefixes = githubMirrorLadderPrefixes('https://raw.githubusercontent.com/', mirrorCfg.githubMirror, mirrorCfg.customGithubMirror, Date.now(), { proxyUrl: effectiveProxyUrl(mirrorCfg.proxy) });
        const index = await fetchHubIndex(repo, '', mirrorPrefixes);
        const cfg = mirrorCfg;
        const installed = new Set((cfg.hubSkills ?? []).map(s => s.name));
        const groups = index.groupings.length > 0 ? index.groupings : [{
          title: t('hub.allSkills'),
          description: '',
          skills: index.skills,
        }];
        hubGroupedEl!.innerHTML = groups.map(g => `
          <div class="hub-group">
            <div class="hub-group-title">${escapeHtml(g.title)}</div>
            ${g.description ? `<div class="hub-group-desc">${escapeHtml(g.description)}</div>` : ''}
            <div class="hub-group-skills">
              ${g.skills.map(s => {
                const upToDate = installed.has(s.name) && this.hubSkillsUpToDate.has(s.name);
                return `
                <div class="skill-card hub-skill-card" data-repo="${escapeHtml(repo)}" data-skill="${escapeHtml(s.name)}">
                  <div class="skill-card-header">
                    <span class="skill-name">${escapeHtml(s.name)}</span>
                    ${installed.has(s.name) ? `<span class="hub-badge hub-badge-installed" data-i18n="hub.installedBadge">已安装</span>` : ''}
                  </div>
                  <p class="skill-desc">${escapeHtml(s.description || '')}</p>
                  ${upToDate
                    ? `<span class="skill-updated-badge" data-i18n="skills.upToDateBadge">${escapeHtml(t('skills.upToDateBadge'))}</span>`
                    : `<button class="hub-install-btn" data-repo="${escapeHtml(repo)}" data-skill="${escapeHtml(s.name)}" data-i18n="${installed.has(s.name) ? 'hub.update' : 'hub.install'}">${installed.has(s.name) ? '更新' : '安装'}</button>`}
                </div>`;
              }).join('')}
            </div>
          </div>`).join('');
        applyTranslations();
        setHubStatus(index.groupings.length === 0 && index.skills.length === 0
          ? t('hub.empty')
          : t('hub.loaded').replace('{n}', String((index.groupings.length > 0 ? index.groupings.reduce((a, g) => a + g.skills.length, 0) : index.skills.length))));
      } catch (err) {
        console.error('[pure] skill hub browse failed:', err);
        setHubStatus((err as Error)?.message || t('hub.failed'), true);
      } finally {
        hubBrowseBtn.disabled = false;
        hubBrowseBtn.textContent = t('hub.browse');
      }
    });

    // Install buttons are event-delegated (the grid is rebuilt on each browse).
    hubGroupedEl?.addEventListener('click', async (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('.hub-install-btn');
      if (!btn || btn.disabled) return;
      const repo = btn.dataset.repo;
      const skill = btn.dataset.skill;
      if (!repo || !skill) return;
      btn.disabled = true;
      btn.classList.add('is-loading');
      btn.setAttribute('data-i18n', 'hub.installing');
      btn.textContent = t('hub.installing');
      try {
        const mirrorCfg = loadConfig() ?? defaults();
        // auto（默认）证据先行：raw host 直连被实测打死才给镜像档，健康直连不绕镜像。
        const mirrorPrefixes = githubMirrorLadderPrefixes('https://raw.githubusercontent.com/', mirrorCfg.githubMirror, mirrorCfg.customGithubMirror, Date.now(), { proxyUrl: effectiveProxyUrl(mirrorCfg.proxy) });
        const raw = await fetchSkillBody(repo, skill, '', mirrorPrefixes);
        if (raw === null) {
          setHubStatus(t('hub.bodyFailed').replace('{s}', skill), true);
          return;
        }
        const split = splitSkillMarkdown(raw);
        const body = split.body || raw;
        // 同名即更新而非拒绝（与 CLI/GUI 工具路同语义）：比对内容 hash——
        // 相同就明说「已是同版本」，不同（或旧记录没有 hash）就覆盖更新，
        // toast 里写明旧 hash → 新 hash。
        const hash = skillContentHash(body);
        const cfg = loadConfig() ?? defaults();
        const skills = [...(cfg.hubSkills ?? [])];
        const idx = skills.findIndex(s => s.name === skill);
        if (idx >= 0 && skills[idx].hash && skills[idx].hash === hash) {
          setHubStatus(t('hub.upToDate').replace('{s}', skill));
          this.hubSkillsUpToDate.add(skill);
          btn.outerHTML = `<span class="skill-updated-badge" data-i18n="skills.upToDateBadge">${escapeHtml(t('skills.upToDateBadge'))}</span>`;
          return;
        }
        const summary = { name: skill, description: split.description ?? '', hasDescription: !!split.description };
        const entry: HubSkill = { ...makeHubSkill(repo, summary, body), hash };
        let updatedToast: string | null = null;
        if (idx >= 0) {
          const oldHash = skills[idx].hash || '—';
          // 更新：保留用户自己的启停开关，只换内容与版本戳。
          entry.enabled = skills[idx].enabled;
          skills[idx] = entry;
          updatedToast = t('hub.updatedToast').replace('{s}', skill).replace('{old}', oldHash).replace('{new}', hash);
        } else {
          skills.push(entry);
        }
        cfg.hubSkills = skills;
        persistConfig(cfg);
        invalidateConfigCache();
        renderInstalled();
        // Mark the card installed IN PLACE (badge + update button) instead of
        // re-fetching the whole index — no extra network round-trip, and the
        // success toast below is not overwritten by a browse status. The
        // button stays enabled: the same-name semantic is update, not reject.
        const card = hubGroupedEl?.querySelector(`.hub-skill-card[data-skill="${CSS.escape(skill)}"]`);
        const cardBtn = card?.querySelector<HTMLButtonElement>('.hub-install-btn');
        if (card && idx < 0) {
          card.querySelector('.skill-card-header')?.insertAdjacentHTML('beforeend',
            `<span class="hub-badge hub-badge-installed" data-i18n="hub.installedBadge">已安装</span>`);
          applyTranslations();
        }
        this.hubSkillsUpToDate.add(skill);
        if (cardBtn) {
          cardBtn.outerHTML = `<span class="skill-updated-badge" data-i18n="skills.upToDateBadge">${escapeHtml(t('skills.upToDateBadge'))}</span>`;
        }
        applyTranslations();
        setHubStatus(updatedToast ?? t('hub.installedToast').replace('{s}', skill));
      } catch (err) {
        console.error('[pure] skill hub install failed:', err);
        setHubStatus((err as Error)?.message || t('hub.failed'), true);
        if (btn.isConnected) {
          btn.disabled = false;
          btn.classList.remove('is-loading');
          // 已装过的技能失败后回到「更新」，没装过才是「安装」。
          const stillInstalled = (loadConfig()?.hubSkills ?? []).some(s => s.name === skill);
          btn.setAttribute('data-i18n', stillInstalled ? 'hub.update' : 'hub.install');
          btn.textContent = t(stillInstalled ? 'hub.update' : 'hub.install');
        }
      }
    });

    // Installed-skill enable/disable toggles + remove buttons.
    hubInstalledEl?.addEventListener('change', (e) => {
      const input = e.target as HTMLInputElement;
      if (!input.classList.contains('cfg-hub-skill-toggle')) return;
      const idx = parseInt(input.dataset.hubSkill || '', 10);
      if (isNaN(idx)) return;
      const cfg = loadConfig() ?? defaults();
      const skills = [...(cfg.hubSkills ?? [])];
      if (skills[idx]) {
        skills[idx] = { ...skills[idx], enabled: input.checked };
        cfg.hubSkills = skills;
        persistConfig(cfg);
        invalidateConfigCache();
      }
    });
    hubInstalledEl?.addEventListener('click', (e) => {
      const updateBtn = (e.target as HTMLElement).closest<HTMLButtonElement>('.hub-update-btn');
      if (updateBtn) {
        const idx = parseInt(updateBtn.dataset.index || '', 10);
        if (isNaN(idx) || updateBtn.disabled) return;
        updateBtn.disabled = true;
        updateBtn.classList.add('is-loading');
        updateBtn.setAttribute('data-i18n', 'skills.updating');
        updateBtn.textContent = t('skills.updating');
        void this.updateHubSkillFromSource(idx).finally(() => {
          if (!updateBtn.isConnected) return;
          updateBtn.disabled = false;
          updateBtn.classList.remove('is-loading');
          updateBtn.setAttribute('data-i18n', 'skills.update');
          updateBtn.textContent = t('skills.update');
        });
        return;
      }
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('.hub-remove-btn');
      if (!btn) return;
      const idx = parseInt(btn.dataset.index || '', 10);
      if (isNaN(idx)) return;
      const cfg = loadConfig() ?? defaults();
      const skills = [...(cfg.hubSkills ?? [])];
      skills.splice(idx, 1);
      cfg.hubSkills = skills;
      persistConfig(cfg);
      invalidateConfigCache();
      renderInstalled();
      setHubStatus(t('hub.removed'));
    });

    // Installed list renders on first bind (the provider dropdown always has a
    // default selection, so it needs no seeding).
    renderInstalled();
  }

  /** 通用页环境区：IP 定位、系统权限、临时文件清理按钮。自 bindActions 原样拆出，行为不变。 */
  private bindEnvironmentSection() {
    const tmpDaysEl = document.getElementById('tmp-days') as HTMLInputElement | null;
    const tmpCleanBtn = document.getElementById('tmp-clean-btn') as HTMLButtonElement | null;

    // ── Environment: auto-detect the user's city from IP ──
    const locateBtn = document.getElementById('cfg-locate-btn') as HTMLButtonElement | null;
    locateBtn?.addEventListener('click', async () => {
      if (locateBtn.disabled) return;
      locateBtn.disabled = true;
      locateBtn.textContent = t('env.detecting');
      try {
        const city = await this.detectLocation();
        const cityInput = document.getElementById('cfg-city') as HTMLInputElement | null;
        if (cityInput) {
          cityInput.value = city;
          this.autoSave();
        }
        this.toast(t('env.detected').replace('{city}', city));
      } catch (err) {
        console.error('[pure] location detection failed:', err);
        this.toast(t('env.detectFailed'));
      } finally {
        locateBtn.disabled = false;
        locateBtn.textContent = t('env.detectBtn');
      }
    });

    // ── System permissions: status + native request dialog (Tauri only) ──
    const permSection = document.getElementById('perm-section');
    if (permSection) {
      if (!isTauriRuntime()) {
        permSection.hidden = true;
      } else {
        permSection.addEventListener('click', async (event) => {
          const btn = (event.target as HTMLElement).closest('.perm-request-btn') as HTMLButtonElement | null;
          if (!btn || btn.disabled) return;
          const kind = btn.getAttribute('data-perm');
          if (!kind) return;
          btn.disabled = true;
          btn.textContent = t('perm.requesting');
          try {
            const core = await loadTauriCore();
            // Blocks until the user answers the macOS dialog (location:
            // system dialog; camera/mic: requestAccess completion).
            await core?.invoke<string>('request_system_permission', { kind });
            await this.refreshSystemPermissions();
            this.toast(t('perm.status.updated'));
          } catch (err) {
            console.error('[pure] request_system_permission failed:', err);
            this.toast(t('perm.requestFailed'));
          } finally {
            btn.disabled = false;
            btn.textContent = t('perm.request');
          }
        });
      }
    }

    tmpCleanBtn?.addEventListener('click', async () => {
      if (!isTauriRuntime()) return;
      const days = Math.max(1, Math.min(365, parseInt(tmpDaysEl?.value || '7', 10) || 7));
      tmpCleanBtn.disabled = true;
      try {
        const core = await loadTauriCore();
        const res = await core?.invoke<{ deleted: number; freedBytes: number }>('cleanup_tmp_pastes', { days });
        const deleted = res?.deleted ?? 0;
        this.toast(deleted > 0
          ? t('tmp.cleaned').replace('{n}', String(deleted)).replace('{size}', formatBytes(res?.freedBytes ?? 0))
          : t('tmp.nothing'));
      } catch (err) {
        console.error('[pure] cleanup_tmp_pastes failed:', err);
        this.toast(t('tmp.cleanFailed'));
      } finally {
        tmpCleanBtn.disabled = false;
        void this.refreshTmpUsage();
      }
    });
  }

  /** LLM 页绑定：供应商卡片网格的事件委托 + 默认模型条。自 bindActions 原样拆出，行为不变。 */
  private bindLlmPage() {
    // ── LLM page: default-model bar + provider card grid ──
    // The whole LLM page is event-delegated on the grid container: cards,
    // the expanded panel and every model-row action are re-rendered on save,
    // so direct listeners would need constant rebinding.
    const llmGrid = document.getElementById('llm-provider-grid');
    llmGrid?.addEventListener('click', (event) => {
      const target = event.target as HTMLElement;
      // Provider-id chip: copy the id (proxy bypass rules) without opening
      // the card. Checked before every other action since the chip sits
      // inside the card / panel buttons.
      const idChip = target.closest<HTMLElement>('[data-copy-provider-id]');
      if (idChip) {
        event.stopPropagation();
        void this.copyProviderId(idChip.dataset.copyProviderId ?? '');
        return;
      }
      // Expanded-panel actions.
      if (target.closest('#cfg-extra-body-format')) {
        this.formatExtraBodyDraft();
        return;
      }
      if (target.closest('#cfg-test-conn-btn')) {
        void this.testProviderConnection();
        return;
      }
      const removeRow = target.closest<HTMLElement>('[data-remove-row]');
      if (removeRow) {
        event.stopPropagation();
        this.removeModelRow(parseInt(removeRow.dataset.removeRow || '0', 10));
        return;
      }
      if (target.closest('#cfg-add-model-btn')) { this.addModelRow(); return; }
      if (target.closest('#cfg-clear-models-btn')) { this.clearModels(); return; }
      if (target.closest('#cfg-fetch-models-btn')) { void this.fetchProviderModels(); return; }
      // Card-corner × → delete the provider without expanding its panel.
      if (target.closest('[data-del-provider]')) {
        const id = target.closest<HTMLElement>('[data-del-provider]')!.dataset.delProvider || '';
        this.removeProvider(id);
        return;
      }
      if (target.closest('[data-restore-providers]')) {
        this.restoreHiddenProviders();
        return;
      }
      if (target.closest('[data-close-panel]')) { this.collapseProviderPanel(); return; }
      if (target.closest('[data-save-panel]')) { this.saveAndCollapsePanel(); return; }
      const toggleKey = target.closest('#cfg-toggle-key');
      if (toggleKey) {
        const keyInput = document.getElementById('cfg-apikey') as HTMLInputElement | null;
        if (!keyInput) return;
        const isPassword = keyInput.type === 'password';
        keyInput.type = isPassword ? 'text' : 'password';
        toggleKey.querySelector('svg')?.style.setProperty('opacity', isPassword ? '1' : '0.5');
        return;
      }
      // "＋ 新增供应商" card.
      if (target.closest('[data-add-provider]')) {
        this.addBlankCustomProvider();
        return;
      }
      // Collapsed provider card → expand (or collapse when re-clicked).
      const card = target.closest<HTMLElement>('.llm-provider-card');
      if (card?.dataset.provider) this.toggleProviderPanel(card.dataset.provider);
    });

    // Enter in a model row commits the typed id / name (add or rename).
    llmGrid?.addEventListener('keydown', (event) => {
      const input = event.target as HTMLInputElement;
      if (input?.id === 'cfg-provider-id' && event.key === 'Enter') {
        event.preventDefault();
        this.commitProviderIdChange(input.value);
        return;
      }
      if (input && (input.classList.contains('llm-model-row-id') || input.classList.contains('llm-model-row-name')) && event.key === 'Enter') {
        event.preventDefault();
        this.commitModelRows();
      }
    });

    // Live edits inside the expanded panel: per-keystroke saves are debounced,
    // the API-key field additionally tracks "touched" so a cleared field only
    // revokes a stored secret when the user actually edited it.
    llmGrid?.addEventListener('input', (event) => {
      const el = event.target as HTMLInputElement;
      if (el.id === 'cfg-apikey') {
        if (el.value.trim()) el.dataset.touched = '1';
        this.debouncedAutoSave();
        return;
      }
      if (el.id === 'cfg-provider-id') {
        this.validateProviderIdInput(el);
        return;
      }
      if (el.id === 'cfg-extra-body') {
        this.clearExtraBodyError();
        this.debouncedAutoSave();
        return;
      }
      if (el.id === 'cfg-custom-name-edit' || el.id === 'cfg-baseurl' || el.id === 'cfg-imagegen-model') {
        this.debouncedAutoSave();
      }
      // Typing in a model row: debounce, then re-render UNLESS the caret is
      // still inside the list (the autoSave grid re-render would kill focus).
      if (el.classList.contains('llm-model-row-id') || el.classList.contains('llm-model-row-name')) {
        this.debouncedAutoSave();
      }
    });
    llmGrid?.addEventListener('change', (event) => {
      const el = event.target as HTMLInputElement;
      if (el.id === 'cfg-provider-id') {
        this.commitProviderIdChange(el.value);
        return;
      }
      if (el.id === 'cfg-imagegen') this.autoSave();
      // 接口协议下拉：选择即落盘（与模型行的推理强度下拉同款）。
      if (el.id === 'cfg-protocol') { this.autoSave(); return; }
      // API Key 要求两段式选择：选中项即落盘语义（无需 Key → keyRequired=false）。
      if (el.name === 'cfg-keyreq') this.autoSave();
      // Default-model radio inside a row → commit the selection.
      if (el.classList.contains('llm-model-row-radio')) this.commitModelRows();
      // Reasoning-effort select on a model row → immediate save (discrete
      // choice, no debounce needed; rides the normal budgets gather path).
      if (el.classList.contains('llm-model-row-reasoning')) this.autoSave();
    });

    // Default-model bar: open the grouped model menu, pick a model, close on
    // outside click.
    const defaultBtn = document.getElementById('llm-default-model-btn');
    const defaultMenu = document.getElementById('llm-default-model-menu');
    defaultBtn?.addEventListener('click', () => this.toggleDefaultModelMenu());
    defaultMenu?.addEventListener('click', (event) => {
      const item = (event.target as HTMLElement).closest<HTMLElement>('[data-default-model]');
      if (!item) return;
      const parts = (item.dataset.defaultModel || '').split('::');
      if (parts.length === 2) this.setDefaultModelFromMenu(parts[0], parts[1]);
    });
    document.addEventListener('click', (event) => {
      if (!defaultMenu || defaultMenu.hidden) return;
      const t = event.target as HTMLElement;
      if (defaultMenu.contains(t) || defaultBtn?.contains(t)) return;
      this.closeDefaultModelMenu();
    });
  }

  /** 外观页绑定：主题选择器 + 工具卡片默认展开。自 bindActions 原样拆出，行为不变。 */
  private bindAppearancePage() {
    // Theme selector
    document.querySelectorAll('.theme-option').forEach(el => {
      const selectTheme = () => {
        document.querySelectorAll('.theme-option').forEach(o => {
          const active = o === el;
          o.classList.toggle('active', active);
          o.setAttribute('aria-checked', String(active));
        });
        this.applyTheme(el.getAttribute('data-theme') || 'dark');
        this.autoSave();
      };
      el.addEventListener('click', selectTheme);
      el.addEventListener('keydown', (event) => {
        const key = (event as KeyboardEvent).key;
        if (key === 'Enter' || key === ' ') {
          event.preventDefault();
          selectTheme();
          return;
        }
        if (key === 'ArrowRight' || key === 'ArrowDown' || key === 'ArrowLeft' || key === 'ArrowUp') {
          event.preventDefault();
          const options = [...document.querySelectorAll<HTMLElement>('.theme-option')];
          const index = options.indexOf(el as HTMLElement);
          const step = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1;
          const next = options[(index + step + options.length) % options.length];
          next?.focus();
          next?.click();
        }
      });
    });

    // ── 外观：工具卡片默认展开 ──
    // 关掉的瞬间就把当前对话里还开着的卡片全部折起（此后新卡片生来折叠）；
    // 重新打开只影响之后的新卡片，不强行掀开用户手动折起的行。
    document.getElementById('cfg-tool-cards-expanded')?.addEventListener('change', (e) => {
      if (!(e.target as HTMLInputElement).checked) {
        document.querySelectorAll<HTMLDetailsElement>('details.tool-row[open]').forEach((d) => { d.open = false; });
      }
    });
  }

  /** MCP 页绑定：新增服务器表单与传输方式切换。自 bindActions 原样拆出，行为不变。 */
  private bindMcpPage() {
    // Add MCP server
    document.getElementById('cfg-add-mcp')?.addEventListener('click', () => this.showAddForm());
    document.getElementById('cfg-add-scrapling-mcp')?.addEventListener('click', () => {
      this.addScraplingMcp();
      this.autoSave();
    });
    document.getElementById('mcp-form-save')?.addEventListener('click', () => {
      this.addMcpServer();
      this.autoSave();
    });
    document.getElementById('mcp-form-cancel')?.addEventListener('click', () => this.hideAddForm());

    // Transport toggle — show command or url field
    const transportSelect = document.getElementById('mcp-form-transport') as HTMLSelectElement;
    transportSelect?.addEventListener('change', () => {
      const isStdio = transportSelect.value === 'stdio';
      document.getElementById('mcp-form-cmd-row')?.classList.toggle('hidden', !isStdio);
      document.getElementById('mcp-form-url-row')?.classList.toggle('hidden', isStdio);
    });
  }

  /** 代理页绑定：连通测试、系统代理探测、地址拼装、GitHub 加速开关。自 bindActions 原样拆出，行为不变。 */
  private bindProxyPage() {
    // ── Proxy: test the configured URL before relying on it — a malformed
    // address must not silently break every subsequent LLM / tool request. ──
    document.getElementById('cfg-proxy-test-btn')?.addEventListener('click', () => void this.testProxyConnection());
    document.getElementById('cfg-proxy-detect-btn')?.addEventListener('click', () => {
      // Manual click counts toward the same 5s window as the automatic
      // page-open probe — one detection bookkeeping, whichever triggers it.
      lastProxyPageDetectAt = Date.now();
      void this.detectSystemProxy();
    });

    // The address is split into scheme + host + port fields; keep the hidden
    // cfg-proxy-url mirror in sync so save/test read one composed value.
    const recomposeProxyUrl = (): void => {
      const urlEl = document.getElementById('cfg-proxy-url') as HTMLInputElement | null;
      if (!urlEl) return;
      const scheme = (document.getElementById('cfg-proxy-scheme') as HTMLSelectElement | null)?.value ?? '';
      const host = (document.getElementById('cfg-proxy-host') as HTMLInputElement | null)?.value ?? '';
      const port = (document.getElementById('cfg-proxy-port') as HTMLInputElement | null)?.value ?? '';
      urlEl.value = composeProxyUrl(scheme, host, port);
    };
    ['#cfg-proxy-scheme', '#cfg-proxy-host', '#cfg-proxy-port'].forEach(sel => {
      document.querySelector(sel)?.addEventListener('change', recomposeProxyUrl);
      document.querySelector(sel)?.addEventListener('input', recomposeProxyUrl);
    });
    document.getElementById('cfg-proxy-mode')?.addEventListener('change', () => this.updateProxyModeVisibility());

    // The max-rounds field only makes sense while auto-continue is on — reveal
    // it when the toggle is checked, hide it otherwise.
    document.getElementById('cfg-auto-continue')?.addEventListener('change', () => this.updateAutoContinueVisibility());

    // ── GitHub 加速（设置 → 通用）──
    // 开关状态不另存布尔字段：githubMirror !== 'direct' 就是「开」。关掉时
    // select 仍留着上次选中的节点，重新打开即恢复——避免「关了再开丢选择」。
    document.getElementById('cfg-github-accel')?.addEventListener('change', () => {
      const select = document.getElementById('cfg-github-mirror') as HTMLSelectElement | null;
      // select 的选项里没有 direct（那就是关闭态）；空值只可能是首帧，补第一个节点。
      if (select && !select.value) select.value = GITHUB_MIRRORS.find((m) => m.key !== 'custom' && m.key !== 'direct')?.key ?? 'ghfast';
      this.updateGithubAccelVisibility();
      this.autoSave();
    });
    document.getElementById('cfg-github-mirror')?.addEventListener('change', () => {
      this.updateGithubAccelVisibility();
      this.autoSave();
    });
    document.getElementById('cfg-github-mirror-test')?.addEventListener('click', () => {
      void this.testGithubMirrors();
    });
  }

  /** 统一自动保存绑定：所有普通输入框走 change/防抖 input 保存。自 bindActions 原样拆出，行为不变。 */
  private bindAutoSave() {
    // Auto-save on all input/select/checkbox changes
    const autoSaveSelectors = [
      // LLM fields (api key / name / base URL / image gen / model editor) are
      // handled by the grid-delegated listeners above — the panel is
      // re-rendered on every save, so a static binding would go stale.
      '#cfg-language',
      // '#cfg-character' 不在这里：它的 change 除了存盘还要**立刻注入运行时**
      // （见 renderCharacterOptions），自己接管监听。
      '#cfg-city',
      '#cfg-fontsize', '#cfg-density', '#cfg-tool-cards-expanded', '#cfg-show-thinking',
      '#cfg-tool-fs', '#cfg-tool-cmd', '#cfg-tool-git', '#cfg-tool-browser',
      '#cfg-tavily-key', '#cfg-serper-key',
      '#cfg-mcp-exclude-prefixes',
      '#cfg-proxy-enabled', '#cfg-proxy-mode', '#cfg-proxy-llm', '#cfg-proxy-tools', '#cfg-proxy-scheme', '#cfg-proxy-host', '#cfg-proxy-port', '#cfg-proxy-username', '#cfg-proxy-password', '#cfg-proxy-bypass-providers',
      '#cfg-tls-verify',
      '#cfg-proxy-probe-0-enabled', '#cfg-proxy-probe-0-url', '#cfg-proxy-probe-1-enabled', '#cfg-proxy-probe-1-url', '#cfg-proxy-probe-2-enabled', '#cfg-proxy-probe-2-url',
      '#cfg-streaming-render',
      '#cfg-rich-presentation',
      '#cfg-auto-continue',
      '#cfg-session-effort',
      '#cfg-auto-continue-rounds',
      '#cfg-branch-overlay',
      // 跨回合命令去重（面板化 2026-12-07）：改完即写盘，不需要再手改 config.json。
      '#cfg-cross-turn-dedupe',
      // GitHub 加速的自定义前缀（节点下拉自带 change 监听，上面的开关语义要一起更新可见性）。
      '#cfg-github-mirror-custom',
      '#cfg-permission-mode', '#cfg-perm-read', '#cfg-perm-write', '#cfg-perm-cmd', '#cfg-perm-git',
      '.cfg-skill-toggle',
      // Map-tile cache cap (number input saves on change/blur).
      '#cfg-map-tile-cache-mb', '#cfg-map-tianditu-key',
      // 9.2 — per-phase model routing ids (text inputs, debounced save).
      '#cfg-phase-think', '#cfg-phase-handover', '#cfg-phase-reflect',
      // 刀 4.2 — judge-tier model id rides the same debounced save.
      '#cfg-phase-judge',
      // Memory evolution thresholds (number inputs save on change/blur).
      '#cfg-mem-half-life', '#cfg-mem-active-min', '#cfg-mem-dormant-max',
      '#cfg-mem-delete-floor', '#cfg-mem-grace', '#cfg-mem-supersede-sim'
    ];
    autoSaveSelectors.forEach(sel => {
      document.querySelectorAll(sel).forEach(el => {
        el.addEventListener('change', () => this.autoSave());
        // Password inputs (the API key field) get the same debounced per-keystroke
        // save as text inputs — otherwise a typed key only persists on blur, and
        // the connection state looks stale while the user is still typing.
        if (el.tagName === 'INPUT' && ((el as HTMLInputElement).type === 'text' || (el as HTMLInputElement).type === 'password')) {
          el.addEventListener('input', () => {
            // The proxy password is stored in Rust secrets; a typed value
            // marks the field touched so autoSave can tell "user cleared it"
            // (revoke) apart from "never retyped it" (keep the stored secret).
            if (el.id === 'cfg-proxy-password' && (el as HTMLInputElement).value.trim()) (el as HTMLInputElement).dataset.touched = '1';
            // Per-keystroke writes are debounced: autoSave() rebuilds the
            // whole form + writes localStorage (+ calls the Rust secret store
            // when a key is present), so a burst of typing must coalesce into
            // one save after the user pauses. Discrete actions (change / click
            // / select) still autoSave() immediately; close() flushes.
            this.debouncedAutoSave();
          });
        }
      });
    });
  }

  /** 记忆页 + 进化仪表盘绑定：阈值重置、诊断、导出导入、角色建议卡、后台衰减刷新。自 bindActions 原样拆出，行为不变。 */
  private bindMemoryAndEvolution() {
    // ── Memory forgetting-speed: reset to engine defaults ──
    document.getElementById('cfg-mem-reset-btn')?.addEventListener('click', () => {
      this.loadEvolutionToForm();
      this.autoSave();
      this.toast(t('memory.resetDone'));
      // The reset landed on the memory page — reflect it in the dashboard
      // and diagnostics (custom markers clear).
      this.renderMemoryDashboard();
      this.renderMemoryDiagnostics();
    });

    // ── Memory diagnostics: run decay now（按当前阈值重算全部记忆）──
    document.getElementById('cfg-mem-decay-btn')?.addEventListener('click', async () => {
      const btn = document.getElementById('cfg-mem-decay-btn') as HTMLButtonElement | null;
      if (btn) btn.disabled = true;
      try {
        // olderThan = 0：无视"闲置超过阈值才处理"的门槛，立即按当前生效的
        // 遗忘速度重算全部记忆 —— 调整阈值后手动触发即可看到新分数落盘。
        await memoryStore.decay(0);
        this.toast(t('memory.diag.ran'));
      } catch (err) {
        console.error('[pure] manual memory decay failed:', err);
        this.toast(t('memory.diag.runFailed'));
      } finally {
        if (btn) btn.disabled = false;
        this.renderMemoryDiagnostics();
        this.renderMemoryDashboard();
      }
    });

    // ── Memory: per-entry delete（记忆卡片的逐条删除，确认后移除）──
    // 委托到容器而不是每卡绑定：卡片随衰减/删除重渲染，委托免于反复重建。
    document.getElementById('memory-list')?.addEventListener('click', async (event) => {
      const btn = (event.target as HTMLElement).closest<HTMLElement>('[data-mem-del]');
      if (!btn) return;
      event.stopPropagation();
      const id = btn.dataset.memDel || '';
      if (!id) return;
      const ok = await showConfirmModal({
        title: t('memory.deleteTitle'),
        message: t('memory.deleteConfirm'),
        okLabel: t('memory.deleteOk'),
        cancelLabel: t('common.cancel'),
        danger: true,
      });
      if (!ok) return;
      try {
        await memoryStore.removeById(id);
        this.toast(t('memory.deleted'));
        this.renderMemoryDashboard();
      } catch (err) {
        console.error('[pure] memory delete failed:', err);
        this.toast(t('memory.deleteFailed'));
      }
    });

    // ── Memory: draft confirm（E3.1 纠正草稿转正 —— 点头才获得注入资格）──
    // 同一容器委托。确认 = removeById + 重写一条（IMemoryStore 无 update）：
    // confidence 抬到 'high'，注入端放行、健康分不再减半；dedupeKey 原样保留，
    // 反思器之后再写同一句纠正会被去重，不再冒草稿卡。确认是安全方向的操
    // 作，不再叠一层确认弹窗。
    document.getElementById('memory-list')?.addEventListener('click', async (event) => {
      const btn = (event.target as HTMLElement).closest<HTMLElement>('[data-mem-confirm]');
      if (!btn) return;
      event.stopPropagation();
      const id = btn.dataset.memConfirm || '';
      if (!id) return;
      let entry: MemoryEntry | undefined;
      try {
        entry = memoryStore.list().find(e => e.id === id);
      } catch (err) {
        console.error('[pure] memory confirm lookup failed:', err);
      }
      if (!entry) return;
      try {
        await memoryStore.removeById(id);
        await memoryStore.add(confirmedDraftEntry(entry));
        this.toast(t('memory.confirmed'));
        this.renderMemoryDashboard();
      } catch (err) {
        console.error('[pure] memory confirm failed:', err);
        this.toast(t('memory.confirmFailed'));
      }
    });

    // ── Evolution dashboard（E4.2）时间范围切换 ──
    // 只重渲染，不重读后端：观测记录已经拿在手里（renderEvolutionDashboard 每次
    // 进页会重读），切周/月只是换个窗口重新切桶。
    document.getElementById('evolution-range')?.addEventListener('click', (event) => {
      const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-range]');
      if (!btn) return;
      const range: DashboardRange = btn.dataset.range === 'month' ? 'month' : 'week';
      if (range === this.evolutionRange) return;
      this.evolutionRange = range;
      document.querySelectorAll('#evolution-range [data-range]').forEach(el => {
        el.classList.toggle('active', el.getAttribute('data-range') === range);
      });
      void this.renderEvolutionDashboard();
    });

    // ── Evolution dashboard：策略维度切换 ──
    // 五个维度共用一个表格位，切换只是换数据切片（tab 的 active 态由重渲染时
    // 的 renderStrategyTabs 给出，不像静态的周/月那样手动 toggle）。
    document.getElementById('evolution-strategy-tabs')?.addEventListener('click', (event) => {
      const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-strategy-dim]');
      const dimension = btn?.dataset.strategyDim as StrategyDimension | undefined;
      if (!dimension || dimension === this.evolutionStrategyDimension) return;
      this.evolutionStrategyDimension = dimension;
      void this.renderEvolutionDashboard();
    });

    // ── Evolution dashboard：经验条目直达清理（与记忆页同一条删除通道）──
    document.getElementById('evolution-experience')
    // ── P2-2：procedure 固化成工具（data-evo-solidify 按钮）──
    document.getElementById('evolution-experience')?.addEventListener('click', async (event) => {
      const btn = (event.target as HTMLElement).closest<HTMLElement>('[data-evo-solidify]');
      if (!btn) return;
      event.stopPropagation();
      const id = btn.dataset.evoSolidify || '';
      if (!id) return;
      await this.runSolidifyFromDashboard(id, btn);
    });

    // ── Evolution dashboard：经验条目直达清理（与记忆页同一条删除通道）──
    document.getElementById('evolution-experience')?.addEventListener('click', async (event) => {
      const btn = (event.target as HTMLElement).closest<HTMLElement>('[data-evo-del]');
      if (!btn) return;
      event.stopPropagation();
      const id = btn.dataset.evoDel || '';
      if (!id) return;
      const ok = await showConfirmModal({
        title: t('evolution.experience.deleteTitle'),
        message: t('evolution.experience.deleteConfirm'),
        okLabel: t('memory.deleteOk'),
        cancelLabel: t('common.cancel'),
        danger: true,
      });
      if (!ok) return;
      try {
        await memoryStore.removeById(id);
        this.toast(t('evolution.experience.deleted'));
        void this.renderEvolutionDashboard();
      } catch (err) {
        console.error('[pure] evolution experience delete failed:', err);
        this.toast(t('evolution.experience.deleteFailed'));
      }
    });

    // ── 13.4 停用门：重新启用 ──
    // 只清标记，不碰脚本 —— 那是用户自己的文件，我们没有资格替他改。重新启用
    // 后下一次扫描就会把它装回工具列表。
    document.getElementById('evolution-quarantine')?.addEventListener('click', async (event) => {
      const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-evo-reinstate]');
      if (!btn) return;
      event.stopPropagation();
      const name = btn.dataset.evoReinstate || '';
      if (!name) return;
      btn.disabled = true;
      try {
        await reinstateTool(name);
        this.toast(t('evolution.quarantine.reinstated', '已重新启用工具 {name}').replace('{name}', name));
      } catch (err) {
        console.error('[pure] reinstate tool failed:', err);
        this.toast(t('evolution.quarantine.reinstateFailed'));
      } finally {
        btn.disabled = false;
        void this.renderEvolutionDashboard();
      }
    });

    // ── P1-2 回退护栏：恢复 ──
    // 只删 meta 的回退标记，不碰 overlay 正文 —— 恢复的就是被回退的那份文本；
    // 归档 .reverted.md 保留作历史。恢复后下一次装载即回到 overlay 正文。
    document.getElementById('evolution-overlays-reverted')?.addEventListener('click', async (event) => {
      const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-evo-reinstate-overlay]');
      if (!btn) return;
      event.stopPropagation();
      const role = btn.dataset.evoReinstateOverlay || '';
      if (!role) return;
      btn.disabled = true;
      try {
        await reinstateOverlay(role);
        this.toast(t('evolution.overlayReverted.reinstated', '已恢复角色 {role} 的 overlay').replace('{role}', role));
      } catch (err) {
        console.error('[pure] reinstate overlay failed:', err);
        this.toast(t('evolution.overlayReverted.reinstateFailed', '恢复失败——读不到该 overlay 的 meta 文件'));
      } finally {
        btn.disabled = false;
        void this.renderEvolutionDashboard();
      }
    });

    // ── 13.2 归档：重新启用（一段新的试用期）──
    // 只把旁挂账写回试用态，不碰 manifest —— 那是角色的定义，归档本来就没动它。
    // 重新启用会把 registeredAt 重置：不重置的话下一次裁决读到的还是当年把它送进
    // 归档的那批委派，同一个角色会被立刻再次归档（一个出不来的门）。
    document.getElementById('evolution-roles-archived')?.addEventListener('click', async (event) => {
      const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-evo-restore-role]');
      if (!btn) return;
      event.stopPropagation();
      const role = btn.dataset.evoRestoreRole || '';
      if (!role) return;
      btn.disabled = true;
      try {
        const restored = await restoreGeneratedRole(role);
        this.toast(restored
          ? t('evolution.archivedRoles.restored', '已重新启用角色 {role}——它会从头开始一段新的试用期').replace('{role}', role)
          : t('evolution.archivedRoles.restoreFailed'));
      } catch (err) {
        console.error('[pure] restore role failed:', err);
        this.toast(t('evolution.archivedRoles.restoreFailed'));
      } finally {
        btn.disabled = false;
        void this.renderEvolutionDashboard();
      }
    });

    // ── 13.2 归档：彻底删除（manifest + 旁挂账）──
    // 与「重新启用」同一条事件委托、同一个列表：两个动作是同一件事的两半——
    // 「再给它一次机会」与「不留了」。删除不可逆，所以先弹一次确认；确认文案必须
    // 说清丢的是什么（manifest 与旁挂账）以及不丢的是什么（已收割的样本）。
    document.getElementById('evolution-roles-archived')?.addEventListener('click', async (event) => {
      const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-evo-delete-role]');
      if (!btn) return;
      event.stopPropagation();
      const role = btn.dataset.evoDeleteRole || '';
      if (!role) return;
      const ok = await showConfirmModal({
        title: t('evolution.archivedRoles.deleteTitle', '删掉 manifest 与旁挂账，它不会再出现在可委派面里'),
        message: t('evolution.archivedRoles.deleteConfirm', '彻底删除生成角色 {role}：manifest 与试用旁挂账（~/.pure/subagents/）都会被删掉，已收割的样本留在 ~/.pure/roles/ 不动。删除不可恢复。').replace('{role}', role),
        okLabel: t('common.ok'),
        cancelLabel: t('common.cancel'),
      });
      if (!ok) return;
      btn.disabled = true;
      try {
        const deleted = await deleteGeneratedRole(role);
        this.toast(deleted
          ? t('evolution.archivedRoles.deleted', '已彻底删除角色 {role}').replace('{role}', role)
          : t('evolution.archivedRoles.deleteFailed'));
      } catch (err) {
        console.error('[pure] delete role failed:', err);
        this.toast(t('evolution.archivedRoles.deleteFailed'));
      } finally {
        btn.disabled = false;
        void this.renderEvolutionDashboard();
      }
    });

    // ── 13.2 试用制：够格转正 → 落盘转正标记 ──
    // 用户点确认而不是系统自动写：转正是「这个角色从此不再是临时产物」的永久性结论，
    // 而读数已经摆在旁边（够格转正 + 父角色对比证据）。
    // 反方向（不达标）是**自动**的，且由空闲循环做而不是设置页做（见
    // sleepTimeOrchestrator 的归档扫掠）；两边的不对称是有意的：转正给一个角色
    // 永久身份，归档只是把它从可委派面摘下来、随时可恢复（隔离，不删文件）。
    document.getElementById('evolution-team')?.addEventListener('click', async (event) => {
      const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-evo-promote-role]');
      if (!btn) return;
      event.stopPropagation();
      const role = btn.dataset.evoPromoteRole || '';
      if (!role) return;
      btn.disabled = true;
      try {
        const promoted = await promoteGeneratedRole(role, btn.dataset.evoPromoteEvidence || undefined);
        if (!promoted) {
          this.toast(t('evolution.team.promoteRoleFailed'));
        } else {
          this.toast(t('evolution.team.promoteRoleDone', '已转正角色 {role}').replace('{role}', role));
        }
      } catch (err) {
        console.error('[pure] promote role failed:', err);
        this.toast(t('evolution.team.promoteRoleFailed'));
      } finally {
        btn.disabled = false;
        void this.renderEvolutionDashboard();
      }
    });

    // ── 13.2 生成半边 MVP：角色建议卡 → 一键生成收窄版角色草稿 ──
    // 草稿落盘 ~/.pure/subagents/<role>_focused.json，用户改完重启生效。
    // 三道门都保留：自己生成的草稿也要过加载半边的校验器；落盘前弹确认；
    // 同名文件已存在时拒绝覆盖（那是用户手改过的草稿，不是 ours to clobber）。
    document.getElementById('evolution-advice')?.addEventListener('click', async (event) => {
      const btn = (event.target as HTMLElement).closest<HTMLElement>('[data-evo-draft]');
      if (!btn || !isTauriRuntime()) return;
      const role = btn.dataset.evoDraft || '';
      if (!role) return;
      // 处理器端重扫拿完整失败画像（按钮只带角色名），与卡片同一数据源。
      const read = await readGuiObservations();
      const advice = scanSubagentAdvice(read.records, { now: Date.now(), roles: await loadDelegableRoleNames() }).find((item) => item.role === role);
      if (!advice) {
        this.toast(t('evolution.advice.draft.stale'));
        return;
      }
      const draft = buildDraftRoleManifest(advice);
      const reserved = [...BUILT_IN_SUBAGENTS, ...CODING_AGENT_ROLES].map((d) => d.name);
      const { errors } = compileExternalSubagents([{ file: draft.file, text: draft.json }], reserved);
      if (errors.length > 0) {
        console.error('[pure] draft role manifest failed validation:', errors);
        this.toast(t('evolution.advice.draft.invalid'));
        return;
      }
      const core = await loadTauriCore();
      if (!core) return;
      const pureHome = await join(await homeDir(), '.pure');
      try {
        await core.invoke('read_file', { workspace: pureHome, path: `subagents/${draft.file}` });
        this.toast(t('evolution.advice.draft.exists').replace('{file}', draft.file));
        return;
      } catch {
        // 读不到 = 文件还不存在，正是我们要的落盘前提。
      }
      const ok = await showConfirmModal({
        title: t('evolution.advice.draft.title'),
        message: t('evolution.advice.draft.confirm').replace('{file}', `${pureHome}/subagents/${draft.file}`),
        okLabel: t('common.ok'),
        cancelLabel: t('common.cancel'),
      });
      if (!ok) return;
      try {
        await core.invoke('write_file', { workspace: pureHome, path: `subagents/${draft.file}`, content: draft.json });
        // 13.2 试用制：立刻开试用期并记下父角色。**这是整道门唯一知道父角色是谁的
        // 时刻**（建议卡带着 role，manifest 的 description 也写着「<role> 的收窄变
        // 体」）——不落这笔账，转正裁决就永远找不到基线，「够格转正」在真机上不会
        // 出现，转正按钮等于死代码。
        // 试用期记录写不进去 ≠ 角色没生成：manifest 已在盘上，那个角色会永远停在
        // 「未记父角色」、永不转正、且没有任何提示。必须说出来。
        const trialStarted = await startRoleTrial(draft.file.replace(/\.json$/, ''), advice.role);
        this.toast(trialStarted
          ? t('evolution.advice.draft.done').replace('{file}', draft.file)
          : t('evolution.advice.draft.trialMissing').replace('{file}', draft.file));
      } catch (err) {
        console.error('[pure] draft role manifest write failed:', err);
        this.toast(t('evolution.advice.draft.failed'));
      }
    });

    // ── 13.2 完整版：模型起草角色 manifest（同一张建议卡的第二个入口）──
    // 与上方确定性草稿**共用三道门**（同一校验器 / 落盘前确认 / 同名拒覆盖），
    // 不新开通路；差别只在草稿从哪来：确定性模板 vs 模型起草。
    // 为什么两条并存：确定性草稿零 provider 依赖、瞬间完成，是模型起草不可用
    // （无 key / 起草失败 / 模型拒绝）时的退路，不能因为加了完整版就拆掉。
    document.getElementById('evolution-advice')?.addEventListener('click', async (event) => {
      const btn = (event.target as HTMLElement).closest<HTMLElement>('[data-evo-model-draft]');
      if (!btn || !isTauriRuntime()) return;
      const role = btn.dataset.evoModelDraft || '';
      if (!role) return;
      const read = await readGuiObservations();
      const advice = scanSubagentAdvice(read.records, { now: Date.now(), roles: await loadDelegableRoleNames() }).find((item) => item.role === role);
      if (!advice) {
        this.toast(t('evolution.advice.draft.stale'));
        return;
      }
      const cfg = loadConfig() ?? defaults();
      this.toast(t('evolution.advice.modelDraft.drafting'));
      const outcome = await runRoleDraftFlow({
        advice,
        llm: createLLMAdapter(cfg, { disableThinking: true }),
        reservedNames: [...BUILT_IN_SUBAGENTS, ...CODING_AGENT_ROLES].map((d) => d.name),
      });
      if (outcome.kind === 'none') {
        // 模型真的说了 NONE：画像不足以支撑设计新角色。这是模型的判断，不是故障。
        this.toast(t('evolution.advice.modelDraft.none'));
        return;
      }
      if (outcome.kind === 'invalid') {
        console.error('[pure] model-drafted role manifest rejected:', outcome.reason);
        this.toast(t('evolution.advice.modelDraft.invalid'));
        return;
      }
      const draft = outcome.draft;
      const file = `${draft.name}.json`;
      const core = await loadTauriCore();
      if (!core) return;
      const pureHome = await join(await homeDir(), '.pure');
      // 第二道门：同名拒覆盖（模型可能给出与现有外部角色重名的名字）。
      try {
        await core.invoke('read_file', { workspace: pureHome, path: `subagents/${file}` });
        this.toast(t('evolution.advice.draft.exists').replace('{file}', file));
        return;
      } catch {
        // 读不到 = 文件还不存在，正是落盘前提。
      }
      // 第三道门：落盘前确认。先把 manifest 全文给用户看——模型起草的东西比模板
      // 不可控，用户得能拒绝一段自己看不懂的提示词。
      const manifestText = roleDraftManifest(draft);
      const ok = await showConfirmModal({
        title: t('evolution.advice.modelDraft.title'),
        message: t('evolution.advice.modelDraft.confirm')
          .replace('{file}', `${pureHome}/subagents/${file}`)
          .replace('{manifest}', manifestText),
        okLabel: t('common.ok'),
        cancelLabel: t('common.cancel'),
      });
      if (!ok) return;
      try {
        await core.invoke('write_file', { workspace: pureHome, path: `subagents/${file}`, content: manifestText });
        // 同上：模型起草那条路也必须开试用期，否则模型自取的名字与父角色的关系就断了。
        // 名字不派生自父角色时 startRoleTrial 会拒绝写——那是有意的保守，见它的注释。
        const trialStarted = await startRoleTrial(draft.name, advice.role);
        if (!trialStarted) console.warn(`[evolution] role "${draft.name}" generated without a trial record; it will not auto-promote`);
        this.toast(t('evolution.advice.draft.done').replace('{file}', file));
      } catch (err) {
        console.error('[pure] model-drafted role manifest write failed:', err);
        this.toast(t('evolution.advice.draft.failed'));
      }
    });

    // ── 13.3 part 3：角色建议卡 → 起草 prompt overlay → A/B 门槛 → 落盘 ──
    // 设计口径（capability-self-extension-design.md §13.3）：overlay 只在跑通该
    // 角色的回归 A/B 后落盘（写盘前强跑；样本不足一律 DENY）。草稿过
    // compilePersonaOverlays 同一校验器；A/B 用共享编排核心（判卷/裁决只有一份
    // 定义），宿主差异只在 runCase（GUI 用 TauriToolAdapter）。
    document.getElementById('evolution-advice')?.addEventListener('click', async (event) => {
      const btn = (event.target as HTMLElement).closest<HTMLElement>('[data-evo-overlay]');
      if (!btn || !isTauriRuntime()) return;
      const role = btn.dataset.evoOverlay || '';
      if (!role) return;

      const read = await readGuiObservations();
      const advice = scanSubagentAdvice(read.records, { now: Date.now(), roles: await loadDelegableRoleNames() }).find((item) => item.role === role);
      if (!advice) {
        this.toast(t('evolution.advice.overlay.stale'));
        return;
      }
      // 生成角色也算角色：渲染这个按钮的建议卡，其角色面已经是「内建 ∪
      // ~/.pure/subagents/」（`scanSubagentAdvice` 吃 loadDelegableRoleNames），
      // 只查内建名单等于给生成角色发一个点下去必报「无效」的按钮。
      const def = await findRoleDefinition(role);
      if (!def) {
        this.toast(t('evolution.advice.overlay.invalid'));
        return;
      }
      // Tauri IO / adapter / A-B 跑例装配在 overlayFlowHost（settings 与
      // sleep-time 编排器共用一份）；这里只接确认弹窗与进度 toast。
      const pureHome = await join(await homeDir(), '.pure');
      const pct = (side: { passed: number; total: number }): string =>
        `${side.total > 0 ? Math.round((side.passed / side.total) * 100) : 0}%`;
      const result = await runOverlayFlowForAdvice({
        role,
        advice,
        cfg: loadConfig() ?? defaults(),
        confirm: ({ role: target, base, overlay: overlayScore }) => showConfirmModal({
          title: t('evolution.advice.overlay.title'),
          message: t('evolution.advice.overlay.confirm')
            .replace('{basePct}', pct(base))
            .replace('{overlayPct}', pct(overlayScore))
            .replace('{file}', `${pureHome}/personas/${target}.overlay.md`),
          okLabel: t('common.ok'),
          cancelLabel: t('common.cancel'),
        }),
        onStage: (stage, detail) => {
          if (stage === 'draft') this.toast(t('evolution.advice.overlay.drafting'));
          else if (stage === 'gate') this.toast(t('evolution.advice.overlay.gateRunning').replace('{n}', detail ?? '0'));
        },
      });
      if (!result) return; // 非 Tauri / core 缺失（未知角色已在上面拦过）

      switch (result.outcome) {
        case 'written':
          this.toast(t('evolution.advice.overlay.done').replace('{file}', `${role}.overlay.md`));
          void this.renderEvolutionDashboard(); // 徐章立刻跟上，不等下次渲染
          break;
        case 'none':
          this.toast(t('evolution.advice.overlay.none'));
          break;
        case 'invalid':
          console.error('[pure] drafted overlay failed validation:', result.reason);
          this.toast(t('evolution.advice.overlay.invalid'));
          break;
        case 'deny':
          this.toast(t('evolution.advice.overlay.deny').replace('{reason}', result.reason ?? ''));
          break;
        case 'reject':
          this.toast(t('evolution.advice.overlay.reject').replace('{reason}', result.reason ?? ''));
          break;
        case 'exists':
          this.toast(t('evolution.advice.overlay.exists').replace('{file}', `${role}.overlay.md`));
          break;
        case 'failed':
          console.error('[pure] overlay flow failed:', result.reason);
          this.toast(t('evolution.advice.overlay.failed'));
          break;
        case 'cancelled':
          break;
      }
    });

    // ── 13.1：建议卡「一键应用技能闸」——按下 = 写开关 + 记观测，不再只是指路 ──
    // 与 draft/overlay 同一套自我防护：处理器端重扫确认建议仍在（数据可能刚过
    // 期）；只认 skill-gate（其余建议没有可机械执行的闸，按钮本就不会渲染）。
    // 应用照记一条 advice_applied 观测，仪表盘的回看半边（postApplyStats）
    // 从这一刻起算"应用后"。观测走 Tauri 落盘，浏览器模式没有意义，直接不接。
    document.getElementById('evolution-advice')?.addEventListener('click', async (event) => {
      const btn = (event.target as HTMLElement).closest<HTMLElement>('[data-evo-apply]');
      if (!btn || !isTauriRuntime()) return;
      const role = btn.dataset.evoApply || '';
      if (!role) return;
      const read = await readGuiObservations();
      const advice = scanSubagentAdvice(read.records, { now: Date.now(), roles: await loadDelegableRoleNames() }).find((item) => item.role === role);
      if (!advice) {
        this.toast(t('evolution.advice.apply.stale'));
        return;
      }
      const appliedRecord = buildSkillGateAppliedRecord(advice, Date.now());
      if (!appliedRecord || !advice.skillId) return;
      const cfg = loadConfig() ?? defaults();
      cfg.skills[advice.skillId] = false;
      persistConfig(cfg);
      invalidateConfigCache();
      createTauriObservationSink()?.append(appliedRecord);
      this.toast(t('evolution.advice.apply.done')
        .replace('{skill}', t(`skills.${advice.skillId}`, advice.skillId))
        .replace('{role}', toolDisplayName(advice.role)));
      void this.renderEvolutionDashboard(); // 卡片换"已应用"说明、回看列表立刻跟上
    });

    // ── Memory export/import（记忆页导出/导入，迁移到新机器）──
    document.getElementById('cfg-mem-export-json')?.addEventListener('click', () => this.exportMemoryLibrary('json'));
    document.getElementById('cfg-mem-export-md')?.addEventListener('click', () => this.exportMemoryLibrary('markdown'));
    const importBtn = document.getElementById('cfg-mem-import');
    const importFile = document.getElementById('cfg-mem-import-file') as HTMLInputElement | null;
    importBtn?.addEventListener('click', () => importFile?.click());
    // The hidden input persists across clicks — reset value so re-importing the
    // SAME file after a change fires change() again (File inputs don't repeat
    // on an identical selection otherwise).
    importFile?.addEventListener('change', () => {
      const file = importFile.files?.[0];
      importFile.value = '';
      if (file) void this.importMemoryLibrary(file);
    });

    // Memory threshold edits: out-of-range typed values snap back to the
    // field's default (the spinner's min/max don't constrain typed input),
    // and the dashboard above re-renders with the new thresholds so the
    // health bars reflect the change immediately.
    const MEM_EVO_IDS = ['cfg-mem-half-life', 'cfg-mem-active-min', 'cfg-mem-dormant-max', 'cfg-mem-delete-floor', 'cfg-mem-grace', 'cfg-mem-supersede-sim'];
    for (const id of MEM_EVO_IDS) {
      const el = document.getElementById(id) as HTMLInputElement | null;
      if (!el) continue;
      el.addEventListener('change', () => {
        const v = parseFloat(el.value);
        const min = el.min ? parseFloat(el.min) : -Infinity;
        const max = el.max ? parseFloat(el.max) : Infinity;
        if (!Number.isFinite(v) || v < min || v > max) {
          this.loadEvolutionToForm(); // snap back to persisted/default value
        }
        this.renderMemoryDashboard();
        this.renderMemoryDiagnostics(); // custom markers + effective params update
      });
    }

    // Background memory decay (src/ui/memoryDecayTimer.ts) fires after the 1h
    // throttle window even without a new chat session. When it runs while the
    // memory page is open, refresh the diagnostics + dashboard so the last-run
    // time / next-run estimate / health bars stay truthful.
    document.addEventListener('pure:memory-decay-run', () => {
      if (!this.visible) return;
      this.renderMemoryDiagnostics();
      this.renderMemoryDashboard();
    });
  }

  /** 面板键盘绑定：Esc 逐层收起（展开的供应商面板 → 默认模型菜单 → 面板本身）。自 bindActions 原样拆出，行为不变。 */
  private bindKeyboard() {
    // Keyboard: Escape collapses the expanded provider panel first, then the
    // default-model menu, and only then leaves Settings.
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !this.visible) return;
      const defaultMenu = document.getElementById('llm-default-model-menu');
      if (this.editingProvider) {
        this.collapseProviderPanel();
        return;
      }
      if (defaultMenu && !defaultMenu.hidden) {
        this.closeDefaultModelMenu();
        return;
      }
      this.close();
    });
  }

  // ── Bind form actions + auto-save ──

  private bindActions() {
    this.bindGeneralPage();
    this.bindStorageSection();
    this.bindSkillHub();
    this.bindEnvironmentSection();
    this.bindLlmPage();
    this.bindAppearancePage();
    this.bindMcpPage();
    this.bindProxyPage();
    this.bindAutoSave();
    this.bindMemoryAndEvolution();
    this.bindKeyboard();
  }


  // ── LLM page: default-model bar + provider card grid ──

  /** Provider mark letters per built-in id (kept short for the card chip). */
  private static readonly PROVIDER_MARKS: Record<string, string> = {
    'deepseek-openai': 'DS',
    qwen: 'Q',
    glm: 'GLM',
    moonshot: 'K',
    minimax: 'MM',
    openai: 'AI',
    openrouter: 'OR',
    nvidia: 'NV',
  };

  /** 展开面板收起/保存统一的提交前校验：ID 改名提交并校验 + extraBody 校验。
   *  任何一项不合法都留在原地——草稿与错误提示不随重绘被静默丢掉
   *  （2026-12-26 审计：防抖 autoSave 重绘/收起面板曾清掉非法草稿）。 */
  private commitAndValidateProviderPanel(): boolean {
    const idInput = document.getElementById('cfg-provider-id') as HTMLInputElement | null;
    if (idInput && !idInput.readOnly) {
      this.commitProviderIdChange(idInput.value);
      const fresh = document.getElementById('cfg-provider-id') as HTMLInputElement | null;
      const error = this.providerIdValidationError(fresh?.value ?? '');
      if (error) {
        this.renderProviderIdError(error);
        return false;
      }
    }
    return this.validateProviderExtraBodyDraft();
  }

  private clearExtraBodyError(): void {
    const errorEl = document.getElementById('cfg-extra-body-error');
    const editor = document.getElementById('cfg-extra-body-editor');
    editor?.classList.remove('is-invalid');
    const field = document.getElementById('cfg-extra-body') as HTMLTextAreaElement | null;
    field?.setAttribute('aria-invalid', 'false');
    if (errorEl) errorEl.hidden = true;
  }

  private showExtraBodyError(): void {
    const errorEl = document.getElementById('cfg-extra-body-error');
    const editor = document.getElementById('cfg-extra-body-editor');
    const field = document.getElementById('cfg-extra-body') as HTMLTextAreaElement | null;
    editor?.classList.add('is-invalid');
    field?.setAttribute('aria-invalid', 'true');
    if (!errorEl) return;
    errorEl.hidden = false;
    errorEl.textContent = t('llm.custom.extraBody.err');
  }

  /** 额外请求体面板的格式化按钮：合法 JSON 重排缩进，非法时原地报错不丢草稿。 */
  private formatExtraBodyDraft(): void {
    const field = document.getElementById('cfg-extra-body') as HTMLTextAreaElement | null;
    if (!field) return;
    const parsed = parseExtraBodyJson(field.value);
    if (!parsed.ok) {
      this.showExtraBodyError();
      field.focus();
      return;
    }
    field.value = parsed.value ? JSON.stringify(parsed.value, null, 2) : '';
    this.clearExtraBodyError();
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.focus();
  }

  /** extraBody 草稿校验；字段不在（未展开面板）视为通过。 */
  private validateProviderExtraBodyDraft(): boolean {
    const field = document.getElementById('cfg-extra-body') as HTMLTextAreaElement | null;
    if (!field) return true;
    if (parseExtraBodyJson(field.value).ok) return true;
    this.showExtraBodyError();
    return false;
  }

  private toggleProviderPanel(provider: string): void {
    if (this.editingProvider === provider) {
      this.collapseProviderPanel();
      return;
    }
    if (this.editingProvider) {
      if (!this.commitAndValidateProviderPanel()) return;
      this.flushAutoSave();
    }
    this.editingProvider = provider;
    this.renderProviderGrid();
    const nameEl = document.getElementById('cfg-custom-name-edit') as HTMLInputElement | null;
    nameEl?.focus();
    nameEl?.select();
  }

  /** Collapse the expanded panel (auto-saves pending edits first). 非法草稿
   *  不收起，留在原地并显示错误提示。 */
  private collapseProviderPanel(): boolean {
    if (!this.commitAndValidateProviderPanel()) return false;
    this.flushAutoSave();
    this.editingProvider = null;
    this.renderProviderGrid();
    this.renderDefaultBar();
    return true;
  }

  /** 保存 button: flush, collapse, toast. */
  private saveAndCollapsePanel(): void {
    if (!this.commitAndValidateProviderPanel()) return;
    this.flushAutoSave();
    this.editingProvider = null;
    this.renderProviderGrid();
    this.renderDefaultBar();
    this.toast(t('llm.panel.saved'));
  }

  /** Render the provider grid: collapsed cards (2-col) + the expanded panel
   *  (full width) when one provider is being edited + the add-provider card. */
  private renderProviderGrid(): void {
    const grid = document.getElementById('llm-provider-grid');
    if (!grid) return;
    const cfg = loadConfig() ?? defaults();
    const customs = cfg.customProviders ?? [];
    const overrides = cfg.providerOverrides ?? {};
    const hidden = new Set(cfg.hiddenProviders ?? []);
    const cards: string[] = [];
    const editing = this.editingProvider;

    const cardOrPanel = (id: string, label: string, defaultModel: string, hasKey: boolean, custom: boolean, mark: string, markClass: string): string => {
      if (editing === id) {
        return this.expandedPanelTemplate(id, label, defaultModel, hasKey, custom, mark, markClass);
      }
      const status = hasKey ? t('llm.card.configured') : t('llm.card.notConfigured');
      const entry = customProviderFor(customs, id);
      const override = providerOverrideFor(overrides, id);
      const resolvedProtocol = entry
        ? (entry.protocol ?? protocolForURL(entry.baseURL))
        : (override?.protocol && override.protocol !== 'auto'
          ? override.protocol
          : providerDef(id)?.protocol ?? protocolForURL(customBaseURL(customs, id, overrides)));
      const protocolBadge = `<span class="llm-provider-card-protocol">${escapeHtml(t(`llm.protocol.${resolvedProtocol}`))}</span>`;
      // 所有卡片都可删：自定义条目从 customProviders 移除，内置供应商记入
      // hiddenProviders（2026-12-30 用户反馈内置卡删不掉——此前内置卡没有 ×，
      // removeProvider 也静默返回）。隐藏后可经「恢复内置供应商」找回。
      return `<button type="button" class="llm-provider-card" data-provider="${escapeHtml(id)}" title="${t('llm.card.open')}">
        <span class="llm-provider-card-del" data-del-provider="${escapeHtml(id)}" role="button" aria-label="${escapeHtml(t('llm.custom.delete'))}" title="${escapeHtml(t('llm.custom.delete'))}">×</span>
        <span class="llm-provider-card-top">
          <span class="provider-card-mark ${markClass}">${escapeHtml(mark)}</span>
          <span class="llm-provider-card-status${hasKey ? '' : ' llm-provider-card-status-empty'}">${escapeHtml(status)}</span>
        </span>
        <span class="llm-provider-card-name">${escapeHtml(label)}</span>
        <span class="llm-provider-card-id" data-copy-provider-id="${escapeHtml(id)}" title="${t('llm.card.id.copy')}"><code>${escapeHtml(id)}</code><svg class="llm-id-copy-glyph" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><use href="#icon-copy"/></svg></span>
        <span class="llm-provider-card-meta">${escapeHtml(defaultModel || '—')}</span>
        <span class="llm-provider-card-meta">${protocolBadge}</span>
      </button>`;
    };

    // Built-ins first (registry order), then custom providers, then the add card.
    for (const def of PROVIDERS) {
      if (hidden.has(def.id)) continue;
      const custom = customProviderFor(customs, def.id);
      const override = providerOverrideFor(overrides, def.id);
      const label = custom?.name ?? override?.name ?? t(def.i18nKey);
      const defaultModel = custom?.defaultModel
        ?? (def.id === cfg.provider ? cfg.model.trim() : cfg.providerModels?.[def.id]?.[0])
        ?? def.defaultModel;
      const hasKey = providerHasKey(cfg, def.id);
      cards.push(cardOrPanel(
        def.id,
        label,
        defaultModel,
        hasKey,
        !!custom,
        SettingsPanel.PROVIDER_MARKS[def.id] ?? (def.label.slice(0, 2) || 'P').toUpperCase(),
        `provider-mark-${def.id}`,
      ));
    }
    for (const c of customs) {
      if (hidden.has(c.id)) continue;
      cards.push(cardOrPanel(
        c.id,
        c.name,
        c.defaultModel || c.models[0] || '',
        providerHasKey(cfg, c.id),
        true,
        (c.name.slice(0, 2) || 'C').toUpperCase(),
        c.id === 'ollama' ? 'provider-mark-ollama' : 'provider-mark-custom',
      ));
    }
    cards.push(`<button type="button" class="llm-provider-card llm-provider-add-card" data-add-provider data-i18n="llm.addProvider">
      <span class="llm-provider-add-plus" aria-hidden="true">＋</span>
      <span class="llm-provider-add-label" data-i18n="llm.addProvider">＋ 新增供应商</span>
      <span class="llm-provider-add-hint" data-i18n="llm.addProvider.hint">添加 OpenAI 兼容的自定义端点</span>
    </button>`);
    if (hidden.size > 0) {
      const hiddenBuiltins = [...hidden].filter(id => !!providerDef(id) && !customProviderFor(customs, id));
      if (hiddenBuiltins.length > 0) {
        cards.push(`<button type="button" class="llm-provider-card llm-provider-add-card llm-provider-restore-card" data-restore-providers>
          <span class="llm-provider-add-plus" aria-hidden="true">↺</span>
          <span class="llm-provider-add-label">${escapeHtml(t('llm.restoreProviders'))}</span>
          <span class="llm-provider-add-hint">${escapeHtml(t('llm.restoreProviders.hint'))}</span>
        </button>`);
      }
    }

    grid.innerHTML = cards.join('');
    enhanceAppSelects(grid);
    const count = document.getElementById('llm-provider-count');
    if (count) {
      const visibleBuiltins = PROVIDERS.filter((p) => !hidden.has(p.id)).length;
      const visibleCustoms = customs.filter((c) => !hidden.has(c.id)).length;
      count.textContent = String(visibleBuiltins + visibleCustoms);
    }
    if (editing) this.renderModelList(editing);
    applyTranslations();
  }

  /** Full-width expanded configuration panel for one provider. Field ids are
   *  stable (cfg-apikey / cfg-baseurl / cfg-model-list / …) so the shared
   *  gather / model-editor logic keeps working; only one panel exists at a
   *  time, so the ids never collide. */
  private expandedPanelTemplate(id: string, label: string, defaultModel: string, hasKey: boolean, custom: boolean, mark: string, markClass: string): string {
    const cfg = loadConfig() ?? defaults();
    const customEntry = customProviderFor(cfg.customProviders ?? [], id);
    const def = providerDef(id);
    const override = providerOverrideFor(cfg.providerOverrides, id);
    const baseURL = customEntry?.baseURL ?? override?.baseURL ?? '';
    const savedKey = isTauriRuntime() && (customEntry?.hasApiKey === true || override?.hasApiKey === true || (id === cfg.provider && cfg.hasApiKey === true));
    const imageGen = customEntry?.imageGen === true;
    const imageGenModel = customEntry?.imageGenModel ?? '';
    const extraBodyJson = customEntry?.extraBody && Object.keys(customEntry.extraBody).length > 0
      ? JSON.stringify(customEntry.extraBody, null, 2)
      : '';
    // API Key 要求（2026-12-15 改为两段式选择，取代反直觉的开关）：
    // 本地预设/loopback 端点天生免 key，控件锁定在「无需 Key」；其余由用户
    // 显式选 keyRequired=false，缺省 = 需要 Key。判据与 providerKeyOptional 同源。
    const autoKeyless = customEntry
      ? (customEntry.local === true || isLocalEndpoint(customEntry.baseURL))
      : (isLocalEndpoint(baseURL) || isLocalEndpoint(def?.baseURL ?? ''));
    const keyOptional = autoKeyless || (customEntry
      ? customEntry.keyRequired === false
      : override?.keyRequired === false);
    const keyPlaceholder = savedKey
      ? t('llm.apiKey.savedPlaceholder')
      // 非必须（toggle / local 标记 / loopback URL）→ key 可留空。
      : (keyOptional
        ? t('llm.custom.apiKeyOptional.hint')
        : t('llm.apiKey.placeholder'));
    const urlPlaceholder = custom
      ? t('llm.baseURL.placeholder')
      : t('llm.baseURL.builtinPlaceholder').replace('{url}', def?.baseURL ?? '');
    const namePlaceholder = custom ? t('llm.custom.name.ph') : t('llm.panel.name.placeholder');
    const savedProtocol: LLMProtocol = customEntry?.protocol ?? override?.protocol ?? 'auto';
    const protocolOptions: LLMProtocol[] = ['auto', 'openai', 'anthropic'];
    const idEditable = !!customEntry && !def;
    return `<div class="llm-provider-panel" data-provider="${escapeHtml(id)}">
      <div class="llm-provider-panel-head">
        <span class="provider-card-mark ${markClass}">${escapeHtml(mark)}</span>
        <div class="llm-provider-panel-head-copy">
          <span class="llm-kicker">${custom ? t('llm.custom.formTitle') : t('llm.connection.settings')}</span>
        </div>
        <button type="button" class="llm-provider-panel-close" data-close-panel aria-label="${t('llm.panel.collapse')}" title="${t('llm.panel.collapse')}">✕</button>
      </div>
      <div class="llm-provider-panel-body">
        <div class="llm-form-row">
          <label class="llm-form-label" for="cfg-provider-id" data-i18n="llm.panel.id" data-i18n-title="${idEditable ? 'llm.panel.id.editableHint' : 'llm.panel.id.hint'}" title="${idEditable ? t('llm.panel.id.editableHint') : t('llm.panel.id.hint')}">供应商 ID</label>
          <div class="llm-form-input-group">
            <div class="llm-provider-id-wrap">
              <input id="cfg-provider-id" class="setting-input llm-form-input" type="text" value="${escapeHtml(id)}" ${idEditable ? '' : 'readonly'} placeholder="${idEditable ? escapeHtml(t('llm.panel.id.placeholder')) : ''}" autocomplete="off" aria-label="${t('llm.panel.id')}" aria-describedby="cfg-provider-id-error" />
              <span id="cfg-provider-id-error" class="setting-hint llm-id-error" role="alert" hidden></span>
            </div>
            <button id="cfg-copy-provider-id" class="setting-icon-btn" type="button" data-copy-provider-id="${escapeHtml(id)}" data-i18n-title="llm.card.id.copy" title="复制供应商 ID（用于代理直连例外）" aria-label="${t('llm.card.id.copy')}"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><use href="#icon-copy"/></svg></button>
          </div>
        </div>
        <div class="llm-form-row">
          <label class="llm-form-label" for="cfg-custom-name-edit" data-i18n="llm.panel.name">供应商名称</label>
          <input id="cfg-custom-name-edit" class="setting-input llm-form-input" type="text" value="${escapeHtml(label)}" placeholder="${escapeHtml(namePlaceholder)}" aria-label="${t('llm.panel.name')}" />
        </div>
        <div class="llm-form-row">
          <label class="llm-form-label" for="cfg-baseurl" data-i18n="llm.baseURL">Base URL</label>
          <input id="cfg-baseurl" class="setting-input llm-form-input" type="text" value="${escapeHtml(baseURL)}" placeholder="${escapeHtml(urlPlaceholder)}" autocomplete="off" />
        </div>
        <div class="llm-form-row">
          <label class="llm-form-label" for="cfg-protocol" data-i18n="llm.protocol">接口协议</label>
          <div class="llm-form-input-group">
            <select id="cfg-protocol" class="setting-select llm-form-input" aria-label="${t('llm.protocol')}">
              ${protocolOptions.map((value) => {
                const urlDetected = value === 'auto' && baseURL ? protocolForURL(baseURL) : undefined;
                const label = t(`llm.protocol.${value}`) + (urlDetected ? ` (${t(`llm.protocol.${urlDetected}`)})` : '');
                return `<option value="${value}" ${savedProtocol === value ? 'selected' : ''}>${escapeHtml(label)}</option>`;
              }).join('')}
            </select>
            <span class="setting-hint" data-i18n="llm.protocol.hint">自动 = 按端点地址识别；Anthropic 兼容端点可写在任意 URL</span>
          </div>
        </div>
        <div class="llm-form-row">
          <label class="llm-form-label" for="cfg-apikey" data-i18n="llm.apiKey">API Key</label>
          <div class="llm-form-input-group">
            <div class="llm-key-input-wrap">
              <input id="cfg-apikey" class="setting-input llm-form-input" type="password" placeholder="${escapeHtml(keyPlaceholder)}" autocomplete="off" />
              <button id="cfg-toggle-key" class="setting-icon-btn" type="button" data-i18n-title="llm.apiKey.toggle" title="Toggle visibility"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg></button>
            </div>
            <div class="llm-keyreq${autoKeyless ? ' is-locked' : ''}" role="radiogroup" aria-label="${t('llm.apiKey.keyReq.label')}" title="${t('llm.apiKey.keyReq.hint')}">
              <label class="llm-keyreq-opt">
                <input type="radio" name="cfg-keyreq" value="required" ${keyOptional ? '' : 'checked'} ${autoKeyless ? 'disabled' : ''} />
                <span>${t('llm.apiKey.required')}</span>
              </label>
              <label class="llm-keyreq-opt">
                <input type="radio" name="cfg-keyreq" value="optional" ${keyOptional ? 'checked' : ''} ${autoKeyless ? 'disabled' : ''} />
                <span>${t('llm.apiKey.optional')}</span>
              </label>
            </div>
            <button id="cfg-test-conn-btn" class="setting-btn llm-test-conn-btn" type="button" data-i18n="llm.connection.verify">连通性验证</button>
          </div>
        </div>
        <div class="llm-form-row llm-form-row-models">
          <span class="llm-form-label" data-i18n="llm.model.library">模型列表</span>
          <div class="llm-form-row-actions">
            <span class="setting-hint" data-i18n="llm.model.hint">模型标识符（可添加多个，点击模型行设为默认）</span>
            ${custom ? `<button id="cfg-fetch-models-btn" class="fetch-models-btn" type="button" data-i18n="llm.custom.fetch" title="从 API 获取模型列表">⟳ 获取模型</button>` : ''}
            <button id="cfg-add-model-btn" class="provider-model-add-btn" type="button" data-i18n="llm.custom.addModel" data-i18n-title="llm.custom.addModelTitle" title="将输入框中的模型加入列表">＋ 添加模型</button>
            <button id="cfg-clear-models-btn" class="provider-model-clear-btn" type="button" data-i18n="llm.custom.clearModels" data-i18n-title="llm.custom.clearModelsTitle" title="删除除默认模型外的所有模型">全部删除</button>
          </div>
        </div>
        <div class="llm-model-rows-wrap">
          <input id="cfg-model" type="hidden" value="${escapeHtml(defaultModel)}" />
          <div id="cfg-model-list" class="llm-model-rows" role="list"></div>
        </div>
        ${custom ? `
        <div class="llm-form-row">
          <label class="llm-form-label" for="cfg-imagegen" data-i18n="llm.custom.imageGen">文生图</label>
          <div class="llm-form-input-group">
            <input id="cfg-imagegen-model" class="setting-input llm-form-input" type="text" placeholder="gpt-image-1" value="${escapeHtml(imageGenModel)}" aria-label="Image model" />
            <label class="toggle"><input type="checkbox" id="cfg-imagegen" ${imageGen ? 'checked' : ''} /><span class="toggle-slider"></span></label>
          </div>
        </div>
        <div class="llm-form-row llm-form-row-extra-body">
          <label class="llm-form-label" for="cfg-extra-body" data-i18n="llm.custom.extraBody" data-i18n-title="llm.custom.extraBody.hint" title="${t('llm.custom.extraBody.hint')}">额外请求体</label>
          <div class="llm-form-input-group">
            <div class="llm-extra-body-wrap">
              <div id="cfg-extra-body-editor" class="llm-extra-body-editor">
                <div class="llm-extra-body-bar">
                  <span class="llm-extra-body-tag">JSON</span>
                  <button id="cfg-extra-body-format" class="llm-extra-body-format" type="button" data-i18n="llm.custom.extraBody.format" data-i18n-title="llm.custom.extraBody.formatHint" title="格式化 JSON">格式化</button>
                </div>
                <textarea id="cfg-extra-body" class="llm-extra-body-input" rows="4" spellcheck="false" placeholder="${escapeHtml(t('llm.custom.extraBody.ph'))}" aria-label="${t('llm.custom.extraBody')}" aria-describedby="cfg-extra-body-error cfg-extra-body-hint">${escapeHtml(extraBodyJson)}</textarea>
              </div>
              <span id="cfg-extra-body-error" class="setting-hint llm-id-error" role="alert" hidden></span>
              <span id="cfg-extra-body-hint" class="setting-hint llm-extra-body-hint" data-i18n="llm.custom.extraBody.hint">JSON 对象，字段原样合入请求体顶层；端点要求显式开启思考时可填 {"enable_thinking": true}。留空则不附带</span>
            </div>
          </div>
        </div>` : ''}
      </div>
      <div class="llm-provider-panel-foot">
        <span class="llm-provider-panel-spacer"></span>
        <button type="button" class="setting-btn primary" data-save-panel data-i18n="llm.panel.save">保存</button>
      </div>
    </div>`;
  }

  /** Provider-level connectivity test (the API-key row button): runs the SAME
   *  probe real chats use (Rust reqwest on desktop, fetch mirror in browser),
   *  passing the current default model so a typo'd / retired model name fails
   *  loudly instead of passing a generic endpoint check. The button shows
   *  ✓ / ✗ briefly. */
  private async testProviderConnection(): Promise<void> {
    const provider = this.editingProvider;
    if (!provider) return;
    const cfg = loadConfig() ?? defaults();
    const custom = customProviderFor(cfg.customProviders ?? [], provider);
    const def = providerDef(provider);
    const baseURL = ((document.getElementById('cfg-baseurl') as HTMLInputElement | null)?.value.trim()
      || custom?.baseURL
      || def?.baseURL
      || '').replace(/([^:])\/+$/, '$1');
    const apiKey = (document.getElementById('cfg-apikey') as HTMLInputElement | null)?.value.trim() || '';
    if (!baseURL) {
      this.toast(t('llm.custom.needURL'));
      return;
    }
    // Keyless 豁免：判据与 providerKeyOptional 同源——本地服务、用户显式选的
    //「无需 Key」（keyRequired=false，自定义与内置 override 都支持）、已存 key
    // 都放行；表单里刚选还没落盘的「无需 Key」也算。
    if (!apiKey
      && !this.isKeyRequirementOptionalSelected()
      && !providerKeyOptional(cfg, provider)
      && !(custom?.hasApiKey || providerOverrideFor(cfg.providerOverrides, provider)?.hasApiKey)) {
      this.toast(t('llm.model.testNeedKey'));
      return;
    }
    const btn = document.getElementById('cfg-test-conn-btn') as HTMLButtonElement | null;
    if (!btn) return;
    if (this.testConnResetTimer) clearTimeout(this.testConnResetTimer);
    btn.disabled = true;
    btn.textContent = t('llm.connection.testing');
    const started = performance.now();
    let probe: { ok: boolean; status?: number; latencyMs?: number; error?: string; degraded?: boolean };
    let routeLabel = '';
    // 协议 PARITY（两种运行时同款）：探测头按协议分流（anthropic 走
    // x-api-key，openai 走 Bearer），与 createLLMAdapter 同一套解析——
    // 此前恒发 Bearer，anthropic/minimax 端点连表单里的测试都恒 401。
    const formOverride = providerOverrideFor(cfg.providerOverrides, provider);
    const wireProtocol = resolveProviderProtocol(
      def?.protocol,
      baseURL,
      Boolean(custom?.baseURL) || Boolean(formOverride?.baseURL),
      custom?.protocol ?? formOverride?.protocol,
    );
    if (isTauriRuntime()) {
      const proxy = normalizeProxyConfig(cfg.proxy);
      // Route PARITY with real chats: the probe takes the same netRoute
      // decision (direct-first, learned route, opposite-route fallback) as
      // llmProxyPairFor — otherwise the number measures the raw proxy path
      // and swings with every proxy node change while actual chats go
      // direct. Only a manual provider bypass skips the route entirely.
      const bypassed = proxy.bypassProviders.includes(provider);
      const rawProxy = bypassed ? '' : (effectiveProxyUrl(proxy) ?? '');
      const pair = rawProxy
        ? netRouteProxyPair(baseURL, rawProxy)
        : { proxyUrl: '', fallbackProxyUrl: null as string | null };
      const servedRoute = pair.proxyUrl ? t('llm.connection.routeProxy') : t('llm.connection.routeDirect');
      try {
        const core = await loadTauriCore();
        if (!core) throw new Error('Tauri runtime unavailable');
        probe = await core.invoke('test_llm_connection', {
          baseUrl: baseURL,
          apiKey,
          secretKey: providerSecretKeyFor(provider, cfg.customProviders ?? []),
          allowLegacyKeyFallback: !custom,
          proxyUrl: pair.proxyUrl,
          // Absent (not empty) when there is no fallback: '' means DIRECT.
          ...(pair.fallbackProxyUrl !== null ? { fallbackProxyUrl: pair.fallbackProxyUrl } : {}),
          proxyBypassProviders: proxy?.bypassProviders ?? [],
          provider,
          protocol: wireProtocol,
        });
        routeLabel = servedRoute;
      } catch (err) {
        probe = { ok: false, error: (err as Error)?.message || String(err) };
      }
    } else {
      probe = await probeLlmEndpoint(baseURL, apiKey, { anthropic: wireProtocol === 'anthropic' });
    }
    const elapsed = Math.max(0, Math.round(performance.now() - started));
    btn.disabled = false;
    btn.classList.remove('llm-model-test-ok', 'llm-model-test-fail', 'llm-model-test-degraded');
    if (probe.ok) {
      btn.textContent = t('llm.connection.testOk').replace('{ms}', String(probe.latencyMs ?? elapsed));
      btn.classList.add('llm-model-test-ok');
      btn.title = `${t('llm.model.testOk').replace('{ms}', String(probe.latencyMs ?? elapsed))} · ${routeLabel}`;
      // W1b-1 自探测：连通性通过后顺延向端点拉一次 /models 窗口元数据
      //（manifest 无档的模型组合才需要；写缓存不弹卡，详见方法注释）。
      void this.probeCapabilityAfterConn(loadConfig() ?? defaults(), provider, baseURL, apiKey);
    } else if (probe.degraded) {
      // 404 降级：端点活着但不暴露 /models（火山 Agent Plan 专属网关），
      // 显示 ⚠ 而非 ✗；/models 都没有，能力自探测不必跑（必 404）。
      btn.textContent = t('llm.connection.degraded').replace('{ms}', String(probe.latencyMs ?? elapsed));
      btn.classList.add('llm-model-test-degraded');
      btn.title = `${t('llm.connection.degradedHint')} · ${routeLabel}`;
    } else {
      btn.textContent = '✗ ' + t('llm.connection.testFailed');
      btn.classList.add('llm-model-test-fail');
      btn.title = t('llm.model.testErr').replace('{err}', probe.error || t('llm.model.testFailed'));
    }
    this.testConnResetTimer = setTimeout(() => {
      btn.textContent = t('llm.connection.verify');
      btn.classList.remove('llm-model-test-ok', 'llm-model-test-fail', 'llm-model-test-degraded');
    }, 2500);
  }

  /** W1b-1 自探测（双腿蓝图）：连通性测试通过后顺延向端点拉一次 /models
   * 元数据。manifest（modelCapabilities）已认得的模型直接跳过——探测只填
   * provider 收窄后的空档，不推翻族知识；`probeCapabilities === false`
   * 整个关闭。读数写进 config.capabilityProbes（键 provider::model，含
   * 端点快照，换端点即失效）；下一回合 sys_info 预算现状行说真话
   *（source=probed-from-endpoint）。失败静默——现状行本身就是明确告警出口。 */
  private async probeCapabilityAfterConn(cfg: PureConfig, provider: string, baseURL: string, apiKey: string): Promise<void> {
    if (cfg.probeCapabilities === false) return;
    const model = (document.getElementById('cfg-model') as HTMLInputElement | null)?.value.trim()
      || cfg.model.trim()
      || providerDef(provider)?.defaultModel
      || '';
    if (!model) return;
    // manifest 有档 = 族知识已在，探测读数不会被消费，省一次请求。
    if (resolveModelCapability(provider, model).budget) return;
    try {
      const result = await probeModelCapability(baseURL, apiKey, model, { protocol: protocolForURL(baseURL) });
      if (!result.ok || !result.modelFound || !result.contextWindowTokens) return;
      const current = loadConfig() ?? defaults();
      persistConfig({
        ...current,
        capabilityProbes: {
          ...(current.capabilityProbes ?? {}),
          [probedCapabilityKey(provider, model)]: {
            contextWindowTokens: result.contextWindowTokens,
            ...(result.outputReserveTokens ? { outputReserveTokens: result.outputReserveTokens } : {}),
            endpoint: baseURL,
            probedAt: new Date().toISOString(),
          },
        },
      });
    } catch {
      // 探测是增强，不把连通性测试的成败拖下水。
    }
  }

  // ── Default-model bar (top strip) ──

  /** The bar shows the default model + its provider; empty state when no
   *  model is configured. Picking from the dropdown writes BOTH cfg.model and
   *  cfg.provider (derived from the model's provider) — there is no separate
   *  "active provider" concept anymore. */
  private renderDefaultBar(): void {
    const nameEl = document.getElementById('llm-default-model-name');
    const providerEl = document.getElementById('llm-default-model-provider');
    if (!nameEl || !providerEl) return;
    const cfg = loadConfig() ?? defaults();
    const model = cfg.model.trim();
    if (model) {
      nameEl.textContent = model;
      nameEl.classList.remove('llm-default-model-name-empty');
      providerEl.textContent = customProviderLabel(cfg.customProviders ?? [], cfg.provider, cfg.providerOverrides);
    } else {
      nameEl.textContent = t('llm.defaultBar.empty');
      nameEl.classList.add('llm-default-model-name-empty');
      providerEl.textContent = '';
    }
    // The phase-model datalist follows the provider that would serve the next
    // request — after a default-model switch the suggestions must too.
    this.refreshPhaseModelOptions();
  }

  // ── 9.2 — per-phase model routing (experimental) ──

  /** Suggest the CURRENT provider's model library for the phase inputs. A
   * phase model rides the same provider key/endpoint, so only same-provider
   * ids are offered; free typing stays allowed for models not yet saved in
   * the library. */
  private refreshPhaseModelOptions(): void {
    const datalist = document.getElementById('llm-phase-model-options');
    if (!datalist) return;
    const cfg = loadConfig() ?? defaults();
    const models = modelListForProvider(cfg, cfg.provider);
    datalist.innerHTML = models.map((m) => `<option value="${escapeHtml(m)}"></option>`).join('');
  }

  /** Gather the phase inputs (含刀 4.2 判断轻档); empty strings collapse to a
   * missing config (routing off), not an empty object. */
  private gatherPhaseModels(): PhaseModelConfig | undefined {
    const read = (id: string) => (document.getElementById(id) as HTMLInputElement | null)?.value.trim() ?? '';
    const cfg: PhaseModelConfig = {};
    const think = read('cfg-phase-think');
    const handover = read('cfg-phase-handover');
    const reflect = read('cfg-phase-reflect');
    const judge = read('cfg-phase-judge');
    if (think) cfg.think = think;
    if (handover) cfg.handover = handover;
    if (reflect) cfg.reflect = reflect;
    if (judge) cfg.judge = judge;
    return Object.keys(cfg).length > 0 ? cfg : undefined;
  }

  private toggleDefaultModelMenu(): void {
    const menu = document.getElementById('llm-default-model-menu');
    const btn = document.getElementById('llm-default-model-btn');
    if (!menu) return;
    if (menu.hidden) {
      this.renderDefaultModelMenu();
      menu.hidden = false;
      btn?.setAttribute('aria-expanded', 'true');
    } else {
      this.closeDefaultModelMenu();
    }
  }

  private closeDefaultModelMenu(): void {
    const menu = document.getElementById('llm-default-model-menu');
    const btn = document.getElementById('llm-default-model-btn');
    if (!menu) return;
    menu.hidden = true;
    btn?.setAttribute('aria-expanded', 'false');
  }

  /** Grouped model picker: every provider's model library, grouped by
   *  provider, current default marked. Empty libraries are skipped. */
  private renderDefaultModelMenu(): void {
    const menu = document.getElementById('llm-default-model-menu');
    if (!menu) return;
    const cfg = loadConfig() ?? defaults();
    const customs = cfg.customProviders ?? [];
    const hidden = new Set(cfg.hiddenProviders ?? []);
    const groups: Array<{ id: string; label: string; models: string[] }> = [];
    for (const def of PROVIDERS) {
      if (hidden.has(def.id)) continue;
      const custom = customProviderFor(customs, def.id);
      const override = providerOverrideFor(cfg.providerOverrides, def.id);
      const label = custom?.name ?? override?.name ?? t(def.i18nKey);
      const models = modelListForProvider(cfg, def.id);
      if (models.length > 0) groups.push({ id: def.id, label, models });
    }
    for (const c of customs) {
      if (hidden.has(c.id)) continue;
      const models = modelListForProvider(cfg, c.id);
      if (models.length > 0) groups.push({ id: c.id, label: c.name, models });
    }
    menu.innerHTML = groups.map(g => {
      const custom = customProviderFor(customs, g.id);
      const names = custom?.modelNames ?? cfg.providerModelNames?.[g.id] ?? {};
      return `
      <div class="llm-default-menu-group">
        <div class="llm-default-menu-group-title">${escapeHtml(g.label)}</div>
        ${g.models.map(m => {
          const isDefault = g.id === cfg.provider && m === cfg.model;
          const displayName = names[m];
          return `<button type="button" class="llm-default-menu-item${isDefault ? ' active' : ''}" data-default-model="${escapeHtml(g.id)}::${escapeHtml(m)}">
            <span class="llm-default-menu-check" aria-hidden="true">${isDefault ? '✓' : ''}</span>
            <span class="llm-default-menu-model">${escapeHtml(displayName ? `${m} · ${displayName}` : m)}</span>
          </button>`;
        }).join('')}
      </div>`;
    }).join('');
    applyTranslations();
  }

  /** Pick a default model from the dropdown: the provider is derived from the
   *  model's library, the model is ensured to be in that library, and the
   *  choice persists immediately. */
  private setDefaultModelFromMenu(provider: string, model: string): void {
    const prev = loadConfig() ?? defaults();
    const cfg = withDefaultModel(prev, provider, model);
    persistConfig(cfg);
    invalidateConfigCache();
    this.closeDefaultModelMenu();
    this.renderDefaultBar();
    this.renderProviderGrid();
    this.autoSave();
    this.toast(t('llm.custom.defaultChanged').replace('{m}', model));
  }

  // ── Proxy connection test ──

  /**
   * Validate the proxy URL format locally, then (desktop) ask Rust to build
   * the real client and probe endpoints through it. The Rust side enforces
   * the same scheme allowlist and reports dead proxies / unreachable hosts
   * with the actual error — instead of the user discovering later that every
   * LLM call fails through a broken address.
   */
  /** 代理状态徽标：按路由脑的健康结论三态重绘（可达绿/不可达红/未探测灰）。
   *  未配置代理时整行隐藏——没有可探的东西就不占版面。结论来自后台探测
   *  （proxyProbe 调度），这里只读不探。 */
  private renderProxyHealthBadge(): void {
    const row = document.getElementById('proxy-health-row');
    const badge = document.getElementById('proxy-health-badge');
    if (!row || !badge) return;
    const snap = proxyHealthSnapshot();
    if (!snap.configured) {
      row.hidden = true;
      return;
    }
    row.hidden = false;
    const state = snap.state === 'unknown' && isProbeInFlight() ? 'checking' : snap.state;
    badge.className = `proxy-health-badge ${state}`;
    if (state === 'alive') {
      badge.textContent = t('proxy.health.alive').replace('{ms}', String(snap.latencyMs ?? 0));
    } else if (state === 'dead') {
      const since = snap.deadSince
        ? new Date(snap.deadSince).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : '';
      badge.textContent = t('proxy.health.dead').replace('{time}', since);
    } else if (state === 'checking') {
      badge.textContent = t('proxy.health.checking');
    } else {
      badge.textContent = t('proxy.health.unknown');
    }
  }

  private async testProxyConnection(): Promise<void> {
    const btn = document.getElementById('cfg-proxy-test-btn') as HTMLButtonElement | null;
    const url = composeProxyUrl(
      (document.getElementById('cfg-proxy-scheme') as HTMLSelectElement | null)?.value ?? '',
      (document.getElementById('cfg-proxy-host') as HTMLInputElement | null)?.value ?? '',
      (document.getElementById('cfg-proxy-port') as HTMLInputElement | null)?.value ?? '',
    );
    const username = (document.getElementById('cfg-proxy-username') as HTMLInputElement | null)?.value ?? '';
    const password = (document.getElementById('cfg-proxy-password') as HTMLInputElement | null)?.value ?? '';
    if (!url) {
      this.toast(t('proxy.test.empty'));
      return;
    }
    // Local format check: catch bad schemes (e.g. `socks5:localhost:1080`
    // without //) before any network call — mirrors the Rust allowlist.
    if (!isUsableProxyUrl(url)) {
      this.toast(t('proxy.test.invalid'));
      return;
    }
    if (!isTauriRuntime()) {
      // Browser fetch cannot route through a proxy — only the desktop app
      // exercises the real client. Be honest instead of pretending success.
      this.toast(t('proxy.test.browserOnly'));
      return;
    }
    const probeUrls = [0, 1, 2]
      .map((i) => {
        const enabled = (document.getElementById(`cfg-proxy-probe-${i}-enabled`) as HTMLInputElement | null)?.checked ?? false;
        const probeUrl = (document.getElementById(`cfg-proxy-probe-${i}-url`) as HTMLInputElement | null)?.value.trim() ?? '';
        return enabled && probeUrl ? probeUrl : null;
      })
      .filter((u): u is string => Boolean(u));
    if (probeUrls.length === 0) {
      this.toast(t('proxy.test.noProbes'));
      return;
    }
    if (btn) {
      btn.disabled = true;
      btn.textContent = t('proxy.testing');
    }
    try {
      const core = await loadTauriCore();
      const reached = await core?.invoke<string>('test_proxy', { proxyUrl: proxyUrlWithAuth(url, username, password), probeUrls });
      this.toast(t('proxy.test.ok') + (reached ? `：${reached}` : ''));
    } catch (err) {
      console.warn('[pure] proxy test failed:', err);
      this.toast(t('proxy.test.fail') + '：' + ((err as Error)?.message || String(err)));
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = t('proxy.test');
      }
    }
  }

  /**
   * Read the OS-level system proxy (macOS scutil / Windows registry) or the
   * standard proxy environment variables and back-fill the scheme/host/port
   * fields — a Clash / VPN / corporate proxy already active on the machine is
   * one click away instead of hand-typed. Desktop-only: browser JS cannot
   * read the OS proxy, so be honest instead of pretending a detection ran.
   */
  /** 打开网络代理页时自动探测一次系统代理：静默（不弹提示、不闪按钮），
   *  检测到的地址仅在手动地址为空时填入并随 autoSave 持久化（首次便利），
   *  用户手填的地址永不覆盖。与手动"检测"按钮共用 5 秒节流窗口 — 连续
   *  开关菜单不会反复触发 OS 读取。 */
  private async autoDetectProxyForPage(): Promise<void> {
    if (!isTauriRuntime()) return;
    const now = Date.now();
    if (now - lastProxyPageDetectAt < PROXY_DETECT_MIN_INTERVAL_MS) return;
    lastProxyPageDetectAt = now;
    await this.detectSystemProxy(true);
  }

  private async detectSystemProxy(silent = false): Promise<void> {
    const btn = document.getElementById('cfg-proxy-detect-btn') as HTMLButtonElement | null;
    if (!isTauriRuntime()) {
      if (!silent) this.toast(t('proxy.detect.browserOnly'));
      return;
    }
    if (btn && !silent) {
      btn.disabled = true;
      btn.textContent = t('proxy.detecting');
    }
    try {
      const core = await loadTauriCore();
      const found = await core?.invoke<
        { scheme: string; host: string; port: string; source: string; detail: string } | null
      >('detect_system_proxy');
      if (!found) {
        // Silent auto-probe: no OS proxy found is a normal state, stay quiet
        // and leave the fields untouched.
        if (!silent) this.toast(t('proxy.detect.none'));
        return;
      }
      // 静默自动探测只信 OS 级来源（macOS scutil / Windows 注册表）。env 变量和
      // 本地端口探测出来的地址可能是死代理——静默写进配置就是"自动代理不好用"
      // 的污染源。手动"检测"按钮不受此限，完整结果仍会展示给用户。
      if (silent && found.source !== 'macos' && found.source !== 'windows') return;
      const schemeEl = document.getElementById('cfg-proxy-scheme') as HTMLSelectElement | null;
      const hostEl = document.getElementById('cfg-proxy-host') as HTMLInputElement | null;
      const portEl = document.getElementById('cfg-proxy-port') as HTMLInputElement | null;
      // 静默自动探测只在地址为空时填入（首次便利）：手填的地址是用户的
      // 明确配置，翻一下设置页就被静默覆盖说不过去。手动"检测"按钮是显式
      // 动作，不受此限。
      if (silent && !!hostEl?.value.trim()) return;
      if (schemeEl) schemeEl.value = found.scheme;
      if (hostEl) hostEl.value = found.host;
      if (portEl) portEl.value = found.port;
      this.autoSave();
      if (silent) return;
      const source = found.detail
        ? `${t(`proxy.detect.source.${found.source}`)} ${found.detail}`
        : t(`proxy.detect.source.${found.source}`);
      this.toast(`${t('proxy.detect.ok')}：${source}`);
    } catch (err) {
      console.warn('[pure] system proxy detection failed:', err);
      if (!silent) this.toast(t('proxy.detect.fail') + '：' + ((err as Error)?.message || String(err)));
    } finally {
      if (btn && !silent) {
        btn.disabled = false;
        btn.textContent = t('proxy.detect');
      }
    }
  }

  /**
   * Show/hide the manual-address-only proxy fields (address row, username,
   * password) based on the 代理方式 selector. In system mode the app resolves
   * the OS proxy transparently, so the hand-typed address is irrelevant.
   */
  private updateProxyModeVisibility(): void {
    const mode = (document.getElementById('cfg-proxy-mode') as HTMLSelectElement | null)?.value;
    const system = mode === 'system';
    document.querySelectorAll('.proxy-manual-field').forEach(el => {
      el.classList.toggle('hidden', system);
    });
  }

  /** Show/hide the max-rounds field based on the auto-continue toggle: the cap
   *  is meaningless while the feature is off, so it stays collapsed then. */
  private updateAutoContinueVisibility(): void {
    const on = (document.getElementById('cfg-auto-continue') as HTMLInputElement | null)?.checked ?? false;
    document.querySelectorAll('.auto-continue-rounds-row').forEach(el => {
      el.classList.toggle('hidden', !on);
    });
  }

  // ── GitHub 下载加速（设置 → 通用）──
  // 「URL 前缀代理 + 多级回退」的唯一开关。开关不另存布尔字段：
  // githubMirror !== 'direct' 就是开——两处状态永远不会互相矛盾。

  /** 节点下拉按注册表现建（加/删节点只改 shared/githubAccel.ts）。 */
  private renderGithubAccelForm(cfg: PureConfig): void {
    const toggle = document.getElementById('cfg-github-accel') as HTMLInputElement | null;
    const select = document.getElementById('cfg-github-mirror') as HTMLSelectElement | null;
    const custom = document.getElementById('cfg-github-mirror-custom') as HTMLInputElement | null;
    const latency = document.getElementById('gh-accel-latency');
    if (latency) {
      latency.hidden = true;
      latency.innerHTML = '';
    }
    if (!toggle || !select) return;

    // 使用共享函数生成下拉选项，包含新增的镜像节点和延迟标签
    const options = githubMirrorDropdownEntries(cfg.customGithubMirror);
    if (select.innerHTML !== options) select.innerHTML = options;

    const current = normalizeGithubMirrorKey(cfg.githubMirror);
    toggle.checked = current !== 'direct';
    if (current !== 'direct') select.value = current;
    // direct 时 select 不强行复位：下拉首项天然默认选中（HTML 行为），
    // 重新打开开关拿到的就是可用节点，无需额外摆值。
    if (custom) custom.value = cfg.customGithubMirror ?? '';
    this.updateGithubAccelVisibility();
  }

  private githubMirrorLabel(key: string, fallback: string): string {
    if (key === 'auto') return t('ghAccel.mirror.auto');
    if (key === 'custom') return t('ghAccel.mirror.custom');
    if (key === 'direct') return t('ghAccel.mirror.direct');
    return fallback;
  }

  private updateGithubAccelVisibility(): void {
    const on = (document.getElementById('cfg-github-accel') as HTMLInputElement | null)?.checked ?? false;
    const detail = document.getElementById('gh-accel-detail');
    if (detail) detail.hidden = !on;
    // 自定义地址只在选 custom 时出现——它是一个补充输入，不是常驻字段。
    const mirror = (document.getElementById('cfg-github-mirror') as HTMLSelectElement | null)?.value ?? '';
    document.getElementById('gh-accel-custom-row')?.classList.toggle('hidden', mirror !== 'custom');
  }

  /**
   * 测速（参考实现的「测速」按钮）：所有节点 + 直连并发 HEAD 一个固定的
   * release 资产。判定刻意宽松——任何 HTTP 应答都算可达，只有连不上/超时
   * 才判死；目的只是告诉用户「此刻哪条路快」，不是鉴权验证。
   */
  private async testGithubMirrors(): Promise<void> {
    const btn = document.getElementById('cfg-github-mirror-test') as HTMLButtonElement | null;
    const box = document.getElementById('gh-accel-latency');
    if (!btn || !box) return;
    const selected = (document.getElementById('cfg-github-mirror') as HTMLSelectElement | null)?.value ?? '';
    const customPrefix = (document.getElementById('cfg-github-mirror-custom') as HTMLInputElement | null)?.value ?? '';
    if (selected === 'custom' && !normalizeGithubMirrorPrefix(customPrefix)) {
      this.toast(t('ghAccel.customNeeded'));
      return;
    }
    const entries = githubProbeEntries(customPrefix);
    const previous = btn.textContent;
    btn.disabled = true;
    btn.textContent = t('ghAccel.testing');
    box.hidden = false;
    box.innerHTML = '';
    try {
      let results: Array<{ ok: boolean; latencyMs: number; error?: string }>;
      if (isTauriRuntime()) {
        const core = await loadTauriCore();
        if (!core) throw new Error('Tauri core unavailable');
        const proxy = effectiveProxyUrl((loadConfig() ?? defaults()).proxy);
        results = await core.invoke<Array<{ ok: boolean; latencyMs: number; error?: string }>>('github_mirror_probe', {
          prefixes: entries.map((entry) => entry.prefix),
          probeUrl: GITHUB_MIRROR_PROBE_URL,
          proxyUrl: proxy || null,
          // 节点清单自注有 8s 上下的慢镜像，Rust 默认 8s 恰好把可用的慢节点
          // 判死（「探测死、实际活」）；显式放宽到 15s（Rust 侧仍钳 20s 上限）。
          timeoutMs: 15000,
        });
      } else {
        results = await Promise.all(entries.map((entry) => probeGithubMirrorLatency(entry.prefix)));
      }
      // 测速结果写入节点健康（与下载链共用同一本账，见 githubAccel 的健康区）：
      // 刚测出 dead 的节点在接下来 5 分钟内不再被下载链白打，延迟样本同时喂
      // EMA 排序——下次下载链按本次测速结果排顺序，不需要用户再动任何开关。
      entries.forEach((entry, i) => {
        const result = results[i];
        if (result) recordMirrorOutcome(entry.key, result.ok, result.error, result.latencyMs);
      });
      box.innerHTML = entries.map((entry, i) => {
        const result = results[i] ?? { ok: false, latencyMs: 0, error: 'no result' };
        // 渲染护栏：时延不是有限数值就绝不插值进 UI（宁可显示「—」，不让
        // 任何跨端字段错位再演出「undefined ms」）。
        const finite = Number.isFinite(result.latencyMs);
        const tag = latencyBucket(finite ? result.latencyMs : Infinity, result.ok);
        const text = !result.ok
          ? t('ghAccel.unreachable')
          : finite
            ? t('ghAccel.ms').replace('{ms}', String(result.latencyMs))
            : '—';
        const title = result.error ? ` title="${escapeHtml(result.error)}"` : '';
        return `<div class="gh-accel-latency-row"><span class="gh-accel-latency-name">${escapeHtml(this.githubMirrorLabel(entry.key, entry.label))}</span><span class="gh-accel-latency-tag ${tag}"${title}>${escapeHtml(text)}</span></div>`;
      }).join('');
    } catch (err) {
      console.error('[pure] github mirror probe failed:', err);
      box.innerHTML = `<div class="gh-accel-latency-row"><span class="gh-accel-latency-name">${escapeHtml(t('ghAccel.testFailed'))}</span></div>`;
    } finally {
      btn.disabled = false;
      btn.textContent = previous || t('ghAccel.testBtn');
    }
  }

  // ── Theme ──

  private applyTheme(theme: string) {
    const resolved: 'light' | 'dark' = (
      theme === 'system'
        ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
        : (theme as 'light' | 'dark')
    );
    const prev = document.documentElement.getAttribute('data-theme');
    document.documentElement.setAttribute('data-theme', resolved);
    // Notify markdown.ts so it can re-render mermaid diagrams (their colors are baked
    // in at render time and ignore CSS variables) — but ONLY when the resolved theme
    // actually changed. loadToForm() calls applyTheme() on every settings open;
    // dispatching unconditionally would re-render every mermaid diagram on the page
    // (async, flash) each time the panel opens even when nothing changed.
    if (prev !== resolved) {
      document.dispatchEvent(new CustomEvent('pure:theme-changed', { detail: { theme: resolved } }));
    }
  }

  // ── System permissions: native macOS status (Tauri only) ──

  /** Refresh the location / camera / microphone status rows in Settings →
   * General. Each row shows a colored dot + localized status; the request
   * button stays visible while the OS can still prompt (not determined) and
   * is hidden once the user has already decided (authorized / denied / …). */
  private async refreshSystemPermissions(): Promise<void> {
    if (!isTauriRuntime()) return;
    const core = await loadTauriCore();
    if (!core) return;
    const kinds = ['location', 'camera', 'microphone'] as const;
    for (const kind of kinds) {
      const dot = document.getElementById(`perm-${kind}-dot`);
      const statusEl = document.getElementById(`perm-${kind}-status`);
      const btn = document.querySelector(
        `.perm-request-btn[data-perm="${kind}"]`
      ) as HTMLButtonElement | null;
      if (!dot || !statusEl) continue;
      let status = 'unsupported';
      try {
        status = (await core.invoke<string>('check_system_permission', { kind })) || 'unsupported';
      } catch (err) {
        console.warn(`[pure] check_system_permission(${kind}) failed:`, err);
      }
      dot.className = `perm-dot perm-dot-${status}`;
      statusEl.textContent = status === 'denied'
        ? `${t('perm.status.denied')} · ${t('perm.status.deniedHint')}`
        : t(`perm.status.${status}`);
      if (btn) {
        btn.hidden = status === 'authorized' || status === 'unsupported' || status === 'disabled';
      }
    }
  }

  // ── Environment: IP-based city detection ──

  /** Detect the user's city from their IP address. In the Tauri app this runs
   * in Rust (detect_location, multi-backend: ipwho.is → ipinfo.io →
   * ip-api.com); in plain browser dev mode it probes the two HTTPS endpoints
   * directly (the browser blocks mixed http:// content on an https page).
   * Returns the composed "city, region, country" string or throws. */
  private async detectLocation(): Promise<string> {
    if (isTauriRuntime()) {
      const core = await loadTauriCore();
      const proxy = normalizeProxyConfig(loadConfig()?.proxy);
      const loc = await core?.invoke<string>('detect_location', { proxyUrl: effectiveProxyUrl(proxy) });
      if (!loc) throw new Error('empty location result');
      return loc;
    }
    for (const url of ['https://ipwho.is/', 'https://ipinfo.io/json']) {
      try {
        const resp = await fetch(url, { signal: abortSignal(8000) });
        if (!resp.ok) continue;
        const data = await resp.json() as { city?: string; region?: string; regionName?: string; country?: string };
        const parts = [data.city, data.region ?? data.regionName, data.country]
          .map(s => (s ?? '').trim())
          .filter(Boolean);
        if (parts.length > 0) return parts.join(', ');
      } catch { /* try next backend */ }
    }
    throw new Error('all geolocation backends failed');
  }

  // ── Load config into form ──

  /**
   * 性格内核选择器（人格轨道 刀 5）。选项来自名册（src/character/registry.ts），
   * 不是静态标记——加内核只需在名册登记，这里自动出现，也不会漏进没登记的 id。
   *
   * 选中值落 `PureConfig.characterProfileId`，并**立刻**注入运行时（不必重启）。
   *
   * 生效面分两半，写清楚免得被误读成「当场全换」：
   *   · 决策面（mode 阈值 / 计划上限 / 验证条数 / 并行上限 / 插话置信门）是每次
   *     真读（见 src/character/active.ts 的分工说明），本会话下一次调用就是新值；
   *   · 两张提示词投影（character_core / character_expression）在本会话里已被
   *     Harness 逐字冻结（sessionSystemPrompt，保 provider 侧 prompt 缓存前缀
   *     稳定），所以它们从**下一个会话**起生效；当前活跃内核也会被子代理继承
   *     （spawn 时读当前值），这是「同一性格」铁律 4 的代价面。
   *
   * 陈旧值（手改过配置 / 老版本留下的 id）不静默改配置、也不假装选中了别的内核：
   * 回显默认内核，用户一保存就被写正（gatherConfig 写的是同一个回退值）。
   */
  private renderCharacterOptions(cfg: PureConfig) {
    const select = document.getElementById('cfg-character') as HTMLSelectElement | null;
    if (!select) return;
    select.replaceChildren(...listCharacterProfiles().map((profile) => {
      const option = document.createElement('option');
      option.value = profile.id;
      option.textContent = profile.name;
      option.title = profile.description;
      return option;
    }));
    select.value = isCharacterProfileId(cfg.characterProfileId)
      ? cfg.characterProfileId
      : DEFAULT_CHARACTER_PROFILE_ID;
    // 面板每次打开都会重跑本方法（select 元素不重建），所以监听只挂一次。
    if (select.dataset.bound !== '1') {
      select.dataset.bound = '1';
      select.addEventListener('change', () => {
        setActiveCharacterProfile(select.value);
        this.autoSave();
      });
    }
  }

  private loadToForm() {
    // Re-apply translations for dynamic content
    applyTranslations();
    const cfg = loadConfig() || defaults();
    // LLM page is fully re-rendered on open: collapsed provider grid + the
    // default-model bar. Nothing is "selected" — the default model drives
    // which provider serves requests (see setDefaultModelFromMenu).
    this.editingProvider = null;
    this.renderProviderGrid();
    this.renderDefaultBar();
    // 9.2 — per-phase model routing inputs follow the stored config; the
    // datalist refreshes against the current provider's model library.
    const phaseThinkEl = document.getElementById('cfg-phase-think') as HTMLInputElement | null;
    const phaseHandoverEl = document.getElementById('cfg-phase-handover') as HTMLInputElement | null;
    const phaseReflectEl = document.getElementById('cfg-phase-reflect') as HTMLInputElement | null;
    const phaseJudgeEl = document.getElementById('cfg-phase-judge') as HTMLInputElement | null;
    if (phaseThinkEl) phaseThinkEl.value = cfg.phaseModels?.think ?? '';
    if (phaseHandoverEl) phaseHandoverEl.value = cfg.phaseModels?.handover ?? '';
    if (phaseReflectEl) phaseReflectEl.value = cfg.phaseModels?.reflect ?? '';
    if (phaseJudgeEl) phaseJudgeEl.value = cfg.phaseModels?.judge ?? '';
    this.refreshPhaseModelOptions();
    (document.getElementById('cfg-language') as HTMLSelectElement).value = cfg.language;
    this.renderCharacterOptions(cfg);
    const cityEl = document.getElementById('cfg-city') as HTMLInputElement | null;
    if (cityEl) cityEl.value = cfg.city ?? '';

    const streamingRenderEl = document.getElementById('cfg-streaming-render') as HTMLInputElement | null;
    if (streamingRenderEl) streamingRenderEl.checked = cfg.streamingRender;
    const richPresentationEl = document.getElementById('cfg-rich-presentation') as HTMLInputElement | null;
    if (richPresentationEl) {
      richPresentationEl.checked = cfg.richPresentation !== undefined ? cfg.richPresentation !== false : richPresentationEnabled();
    }
    const sessionEffortEl = document.getElementById('cfg-session-effort') as HTMLSelectElement | null;
    if (sessionEffortEl) sessionEffortEl.value = cfg.sessionEffort && cfg.sessionEffort !== 'auto' ? cfg.sessionEffort : 'auto';
    const autoContinueEl = document.getElementById('cfg-auto-continue') as HTMLInputElement | null;
    if (autoContinueEl) autoContinueEl.checked = cfg.autoContinue;
    const autoContinueRoundsEl = document.getElementById('cfg-auto-continue-rounds') as HTMLInputElement | null;
    if (autoContinueRoundsEl) autoContinueRoundsEl.value = String(cfg.autoContinueMaxRounds ?? DEFAULT_AUTO_CONTINUE_MAX_ROUNDS);
    const branchOverlayEl = document.getElementById('cfg-branch-overlay') as HTMLInputElement | null;
    if (branchOverlayEl) branchOverlayEl.checked = cfg.branchOverlay === true;
    const crossTurnDedupeEl = document.getElementById('cfg-cross-turn-dedupe') as HTMLInputElement | null;
    if (crossTurnDedupeEl) crossTurnDedupeEl.checked = cfg.crossTurnDedupe === true;
    this.updateAutoContinueVisibility();
    this.renderGithubAccelForm(cfg);
    const mapTileCacheMbEl = document.getElementById('cfg-map-tile-cache-mb') as HTMLInputElement | null;
    if (mapTileCacheMbEl) mapTileCacheMbEl.value = String(cfg.mapTileCacheMB ?? DEFAULT_MAP_TILE_CACHE_MB);
    const mapTianDiTuKeyEl = document.getElementById('cfg-map-tianditu-key') as HTMLInputElement | null;
    if (mapTianDiTuKeyEl) mapTianDiTuKeyEl.value = cfg.mapTileKey ?? '';

    (document.getElementById('cfg-fontsize') as HTMLSelectElement).value = cfg.fontSize;
    (document.getElementById('cfg-density') as HTMLSelectElement).value = cfg.density;
    const toolCardsEl = document.getElementById('cfg-tool-cards-expanded') as HTMLInputElement | null;
    if (toolCardsEl) toolCardsEl.checked = cfg.toolCardsExpanded ?? true;
    // 旧配置无此字段时默认开（2026-10-30 用户指令：默认始终显示思考过程）。
    const showThinkingEl = document.getElementById('cfg-show-thinking') as HTMLInputElement | null;
    if (showThinkingEl) showThinkingEl.checked = cfg.showThinking !== false;

    const permMode = document.getElementById('cfg-permission-mode') as HTMLSelectElement | null;
    if (permMode) permMode.value = cfg.permissionMode;
    const permRead = document.getElementById('cfg-perm-read') as HTMLInputElement | null;
    if (permRead) permRead.checked = cfg.autoPermRead;
    const permWrite = document.getElementById('cfg-perm-write') as HTMLInputElement | null;
    if (permWrite) permWrite.checked = cfg.autoPermWrite;
    const permCmd = document.getElementById('cfg-perm-cmd') as HTMLInputElement | null;
    if (permCmd) permCmd.checked = cfg.autoPermCmd;
    const permGit = document.getElementById('cfg-perm-git') as HTMLInputElement | null;
    if (permGit) permGit.checked = cfg.autoPermGit;

    (document.getElementById('cfg-tool-fs') as HTMLInputElement).checked = cfg.toolFS;
    (document.getElementById('cfg-tool-cmd') as HTMLInputElement).checked = cfg.toolCmd;
    (document.getElementById('cfg-tool-git') as HTMLInputElement).checked = cfg.toolGit;
    (document.getElementById('cfg-tool-browser') as HTMLInputElement).checked = cfg.toolBrowser;
    const tavilyKeyEl = document.getElementById('cfg-tavily-key') as HTMLInputElement | null;
    if (tavilyKeyEl) tavilyKeyEl.value = cfg.tavilyApiKey ?? '';
    const serperKeyEl = document.getElementById('cfg-serper-key') as HTMLInputElement | null;
    if (serperKeyEl) serperKeyEl.value = cfg.serperApiKey ?? '';
    const searxngUrlEl = document.getElementById('cfg-searxng-url') as HTMLInputElement | null;
    if (searxngUrlEl) searxngUrlEl.value = cfg.searxngUrl ?? '';
    const proxy = normalizeProxyConfig(cfg.proxy);
    const proxyEnabledEl = document.getElementById('cfg-proxy-enabled') as HTMLInputElement | null;
    if (proxyEnabledEl) proxyEnabledEl.checked = proxy.enabled;
    // TLS 证书校验开关（undefined = 默认不校验 → 不勾选）。
    const tlsVerifyEl = document.getElementById('cfg-tls-verify') as HTMLInputElement | null;
    if (tlsVerifyEl) tlsVerifyEl.checked = cfg.tlsVerify === true;
    const proxyModeEl = document.getElementById('cfg-proxy-mode') as HTMLSelectElement | null;
    if (proxyModeEl) proxyModeEl.value = proxy.mode;
    this.updateProxyModeVisibility();
    const proxyUrlEl = document.getElementById('cfg-proxy-url') as HTMLInputElement | null;
    const proxySchemeEl = document.getElementById('cfg-proxy-scheme') as HTMLSelectElement | null;
    const proxyHostEl = document.getElementById('cfg-proxy-host') as HTMLInputElement | null;
    const proxyPortEl = document.getElementById('cfg-proxy-port') as HTMLInputElement | null;
    const parsed = parseProxyUrl(proxy.url);
    if (proxyUrlEl) proxyUrlEl.value = proxy.url;
    if (proxySchemeEl) proxySchemeEl.value = parsed.scheme;
    if (proxyHostEl) proxyHostEl.value = parsed.host;
    if (proxyPortEl) proxyPortEl.value = parsed.port;
    const proxyUsernameEl = document.getElementById('cfg-proxy-username') as HTMLInputElement | null;
    if (proxyUsernameEl) proxyUsernameEl.value = proxy.username;
    const proxyPasswordEl = document.getElementById('cfg-proxy-password') as HTMLInputElement | null;
    if (proxyPasswordEl) {
      proxyPasswordEl.value = proxy.password;
      if (proxy.hasPassword) {
        proxyPasswordEl.placeholder = t('proxy.password.savedPlaceholder');
        delete proxyPasswordEl.dataset.touched;
      } else {
        proxyPasswordEl.placeholder = t('proxy.password.placeholder');
      }
    }
    const proxyProvidersEl = document.getElementById('cfg-proxy-bypass-providers') as HTMLInputElement | null;
    if (proxyProvidersEl) proxyProvidersEl.value = proxy.bypassProviders.join(', ');
    proxy.probeUrls.forEach((probe, i) => {
      const enabledEl = document.getElementById(`cfg-proxy-probe-${i}-enabled`) as HTMLInputElement | null;
      const urlEl = document.getElementById(`cfg-proxy-probe-${i}-url`) as HTMLInputElement | null;
      if (enabledEl) enabledEl.checked = probe.enabled;
      if (urlEl) urlEl.value = probe.url;
    });

    document.querySelectorAll('.cfg-skill-toggle').forEach(el => {
      const skill = el.getAttribute('data-skill');
      if (skill && cfg.skills[skill] !== undefined) {
        (el as HTMLInputElement).checked = cfg.skills[skill];
      }
    });

    // Re-render the Skill Hub installed list so toggles reflect the persisted
    // enabled state when the panel reopens.
    this.renderInstalledHubSkills();

    // Memory evolution thresholds (Settings → Memory → 遗忘速度) — fill the
    // fields from the persisted (partial) config, defaulting to engine values.
    this.loadEvolutionToForm();

    // Memory dashboard: live health / lifecycle / supersession per entry.
    this.renderMemoryDashboard();

    // Runtime diagnostics: effective evolution params + last decay run info.
    this.renderMemoryDiagnostics();

    document.querySelectorAll('.theme-option').forEach(el => {
      const active = el.getAttribute('data-theme') === cfg.theme;
      el.classList.toggle('active', active);
      el.setAttribute('aria-checked', String(active));
    });
    this.applyTheme(cfg.theme);

    // ── MCP servers ──
    this.mcpServers = cfg.mcpServers ? [...cfg.mcpServers] : [];
    // Each panel open re-reads OAuth login states from the token store —
    // tokens can change while the panel is closed.
    this.mcpLoginStatesLoaded = false;
    const excludeInput = document.getElementById('cfg-mcp-exclude-prefixes') as HTMLInputElement | null;
    if (excludeInput) excludeInput.value = (cfg.mcpExcludedPrefixes ?? []).join(', ');
    this.renderMcpServers();
    // Resources of the running session (if any) fill the card rows that no
    // probe has answered yet; the render above is the immediate, sync pass.
    void this.refreshLiveMcpResources();

    // Read-only inventories: effective tool list + skills installed on disk.
    this.renderToolInventory();
    void this.renderAppSkills();
    this.renderConventionsDiagnostics();

    // System permission statuses refresh on every panel open.
    void this.refreshSystemPermissions();
  }

  // ── MCP Server Management ──

  private renderMcpServers() {
    const list = document.getElementById('mcp-server-list')!;
    if (this.mcpServers.length === 0) {
      list.innerHTML = `<div class="mcp-server-empty">${t('mcp.empty')}</div>`;
      return;
    }

    list.innerHTML = this.mcpServers.map((s, i) => {
      const label = s.transport === 'stdio'
        ? (s.command ? s.command.join(' ') : 'stdio')
        : (s.url || 'http');
      const builtin = isDefaultMcpServer(s.name)
        ? ` <span class="mcp-server-badge mcp-server-badge-builtin">${t('mcp.builtin')}</span>`
        : '';
      return `<div class="mcp-server-card" data-index="${i}">
        <div class="mcp-server-info">
          <div>
            <span class="mcp-server-name">${escapeHtml(s.name)}</span>
            <span class="mcp-server-badge">${escapeHtml(s.transport)}</span>${builtin}
            <div class="mcp-server-command">${escapeHtml(label)}</div>
            ${this.mcpUpdateButtonHtml(s, i)}
            <div class="mcp-server-tools">${this.mcpToolsRowHtml(s, i)}</div>
            ${this.mcpAuthRowHtml(s, i)}
            ${this.mcpPoisonRowHtml(s)}
            ${this.mcpResourcesRowHtml(s)}
          </div>
        </div>
        <button class="mcp-server-delete" data-index="${i}" title="${t('mcp.remove.title')}">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>`;
    }).join('');

    // Bind delete buttons
    list.querySelectorAll('.mcp-server-delete').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.getAttribute('data-index') || '', 10);
        if (!isNaN(idx)) this.removeMcpServer(idx);
      });
    });
    // Bind "查看工具" / re-probe buttons
    list.querySelectorAll('.mcp-probe-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.getAttribute('data-index') || '', 10);
        if (!isNaN(idx)) void this.probeMcpTools(idx);
      });
    });
    // 更新到最新：改写启动命令后立刻重新探测，启动即触发包管理器拉取最新版。
    list.querySelectorAll('.mcp-update-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.getAttribute('data-index') || '', 10);
        if (!isNaN(idx)) this.updateMcpServerCommand(idx);
      });
    });
    // Bind OAuth login / logout (6.4)
    list.querySelectorAll('[data-mcp-login]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.getAttribute('data-mcp-login') || '', 10);
        if (!isNaN(idx)) void this.startMcpLogin(idx);
      });
    });
    list.querySelectorAll('[data-mcp-logout]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.getAttribute('data-mcp-logout') || '', 10);
        if (!isNaN(idx)) void this.startMcpLogout(idx);
      });
    });

    // Login states come from the token store (async); the first render of a
    // panel open triggers one fetch, later renders reuse the cached verdict.
    if (!this.mcpLoginStatesLoaded) void this.refreshMcpLoginStates();

    // 搜索框里的关键字在重建 innerHTML 后要重新落一遍，否则探测/删除一次
    // 就会把收起来的卡片全部放出来。
    this.applyMcpSearch();
  }

  /** MCP 列表的简易搜索：只翻 hidden，不重建 DOM（重建会丢探测结果）。
   *  匹配整张卡片的文本，所以除名称和命令外，探到过的工具名也能搜到。 */
  private applyMcpSearch(): void {
    const input = document.getElementById('mcp-search') as HTMLInputElement | null;
    const list = document.getElementById('mcp-server-list');
    if (!input || !list) return;
    const query = input.value.trim().toLowerCase();
    let visible = 0;
    list.querySelectorAll<HTMLElement>('.mcp-server-card').forEach((card) => {
      const match = !query || (card.textContent ?? '').toLowerCase().includes(query);
      card.hidden = !match;
      if (match) visible += 1;
    });
    const empty = document.getElementById('mcp-search-empty');
    if (empty) {
      empty.textContent = t('mcp.searchEmpty');
      empty.hidden = visible > 0 || query === '';
    }
  }

  /** Second row of an MCP server card: probe button → probing state → tool
   *  chips (excluded ones struck through) or the failure reason. */
  /** 可更新的 MCP 服务器（启动命令是包管理器拉包的）：卡片上出示「更新到最新」。
   *  已经始终取最新（plan.changed=false）不显示按钮——没有可改写的命令。 */
  private mcpUpdateButtonHtml(s: PureConfig['mcpServers'][number], index: number): string {
    if (s.transport !== 'stdio' || !s.command) return '';
    const plan = planMcpCommandRefresh(s.command);
    if (!plan?.changed) return '';
    return `<div class="mcp-update-row"><button class="mcp-probe-btn mcp-update-btn" data-index="${index}" title="${escapeHtml(t('mcp.updateHint'))}">${escapeHtml(t('mcp.update'))}</button></div>`;
  }

  /** 把启动命令改成始终取最新（npm 系 @latest / uv 去 pin 加 --refresh），
   *  持久化后立即用短命探测进程重新拉取工具列表（不改动活跃会话的连接）。 */
  private updateMcpServerCommand(index: number): void {
    const server = this.mcpServers[index];
    if (!server || server.transport !== 'stdio' || !server.command) return;
    const plan = planMcpCommandRefresh(server.command);
    if (!plan?.changed) return;
    const cfg = loadConfig() ?? defaults();
    const servers = [...(cfg.mcpServers ?? [])];
    const cfgIdx = servers.findIndex((x) => x.name === server.name);
    if (cfgIdx < 0) {
      // 配置里已没有同名项（面板陈旧/已被别处改掉）：不单改内存假装成功。
      this.toast(t('mcp.updateMissing').replace('{name}', server.name));
      return;
    }
    servers[cfgIdx] = { ...servers[cfgIdx], command: plan.command };
    persistConfig({ ...cfg, mcpServers: servers });
    invalidateConfigCache();
    this.mcpServers = this.mcpServers.map((s) => (s.name === server.name ? { ...s, command: plan.command } : s));
    this.mcpToolProbes.delete(server.name);
    this.toast(t('mcp.updated').replace('{name}', server.name));
    this.renderMcpServers();
    void this.probeMcpTools(index);
  }

  private mcpToolsRowHtml(s: PureConfig['mcpServers'][number], index: number): string {
    if (this.mcpProbing.has(s.name)) {
      return `<span class="mcp-probe-status">${t('mcp.tools.probing')}</span>`;
    }
    const probe = this.mcpToolProbes.get(s.name);
    if (!probe) {
      return `<button class="mcp-probe-btn" data-index="${index}">${t('mcp.tools.probe')}</button>`;
    }
    const again = `<button class="mcp-probe-btn mcp-probe-again" data-index="${index}" title="${t('mcp.tools.probe')}">↻</button>`;
    if (probe.error) {
      // A 401 is not a broken connection — point at the 登录 button instead
      // of a generic failure the user can't act on.
      const label = probe.authRequired
        ? t('mcp.auth.required')
        : `${t('mcp.tools.failed')}：${escapeHtml(probe.error)}`;
      return `<span class="mcp-probe-status mcp-probe-status-error">${label}</span>${again}`;
    }
    if (probe.tools.length === 0) {
      return `<span class="mcp-probe-status">${t('mcp.tools.none')}</span>${again}`;
    }
    const hiddenCount = probe.tools.filter((tool) => tool.excluded).length;
    const summary = `${t('mcp.tools.count').replace('{n}', String(probe.tools.length))}` +
      (hiddenCount > 0 ? ` · ${hiddenCount} ${t('mcp.tools.hidden')}` : '');
    const chips = probe.tools.map((tool) => {
      const short = tool.name.slice(tool.name.indexOf('__') + 2);
      const title = tool.excluded ? t('mcp.tools.hiddenHint') : tool.description;
      return `<span class="mcp-tool-chip${tool.excluded ? ' mcp-tool-chip-excluded' : ''}" title="${escapeHtml(title)}">${escapeHtml(short)}${tool.excluded ? ` <i>· ${t('mcp.tools.hidden')}</i>` : ''}</span>`;
    }).join('');
    return `<div class="mcp-probe-summary">${escapeHtml(summary)}${again}</div><div class="mcp-tool-chips">${chips}</div>`;
  }

  /** Resources row of an MCP server card. A probe result wins (fresh, and it
   *  can say "offers none"); without one the row shows what the running chat
   *  session already discovered, so resources are visible without spawning a
   *  second probe process. Rendering lives in mcpProbe.ts (pure, tested). */
  private mcpResourcesRowHtml(s: PureConfig['mcpServers'][number]): string {
    const probe = this.mcpToolProbes.get(s.name);
    if (probe) return renderMcpResourcesRow(probe, 'probe');
    const live = this.liveMcpResources.get(s.name);
    return live ? renderMcpResourcesRow({ serverName: s.name, tools: [], resources: live, resourcesSupported: true, durationMs: 0 }, 'live') : '';
  }

  /** Poisoning-scan row (6.3): only rendered from a probe — the scan runs at
   *  discovery, so there is no live-session fallback (the probe is the card's
   *  one source of tool metadata). Rendering lives in mcpProbe.ts. */
  private mcpPoisonRowHtml(s: PureConfig['mcpServers'][number]): string {
    const probe = this.mcpToolProbes.get(s.name);
    return probe ? renderMcpPoisonRow(probe) : '';
  }

  // ── MCP OAuth login (6.4) ──
  // User-triggered only: the 登录 button below is the sole entry point. The
  // flow itself lives in mcpOAuthFlow.ts; this is presentation + state.

  private static MCP_AUTH_STAGE_KEYS: Record<McpOAuthStage, string> = {
    opening: 'mcp.auth.stage.opening',
    waiting: 'mcp.auth.stage.waiting',
    exchanging: 'mcp.auth.stage.exchanging',
  };

  /** Auth row of an HTTP server card with an `auth` block: login state badge,
   *  登录/登出 button, in-flight stage, and the last failure. Nothing renders
   *  without a config `auth` block or outside the desktop runtime. */
  private mcpAuthRowHtml(s: PureConfig['mcpServers'][number], index: number): string {
    if (s.transport !== 'http' || !s.auth) return '';
    const state = this.mcpLoginStates.get(s.name);
    if (!state || state === 'unsupported') return '';
    const busy = this.mcpLoginBusy.get(s.name);
    if (busy) {
      return `<div class="mcp-auth-row"><span class="mcp-probe-status">${t(SettingsPanel.MCP_AUTH_STAGE_KEYS[busy])}</span></div>`;
    }
    const loggedIn = state === 'logged_in';
    const badge = `<span class="mcp-server-badge${loggedIn ? ' mcp-auth-badge-in' : ''}">${loggedIn ? t('mcp.auth.loggedIn') : t('mcp.auth.loggedOut')}</span>`;
    const button = loggedIn
      ? `<button class="mcp-auth-btn mcp-auth-btn-quiet" data-mcp-logout="${index}">${t('mcp.auth.logout')}</button>`
      : `<button class="mcp-auth-btn" data-mcp-login="${index}">${t('mcp.auth.login')}</button>`;
    const error = this.mcpLoginErrors.get(s.name);
    const errorHtml = error
      ? `<span class="mcp-probe-status mcp-probe-status-error" title="${escapeHtml(error)}">${t('mcp.auth.failed')}：${escapeHtml(error.slice(0, 80))}</span>`
      : '';
    return `<div class="mcp-auth-row">${badge}${button}${errorHtml}</div>`;
  }

  /** Token-store verdict for every auth-configured server, once per open. */
  private async refreshMcpLoginStates(): Promise<void> {
    this.mcpLoginStatesLoaded = true;
    const targets = this.mcpServers.filter((s) => s.transport === 'http' && s.auth);
    if (targets.length === 0) return;
    const results = await Promise.all(targets.map(async (s) => [s.name, await mcpLoginState(s)] as const));
    for (const [name, state] of results) {
      if (!this.mcpLoginBusy.has(name)) this.mcpLoginStates.set(name, state);
    }
    this.renderMcpServers();
  }

  /** One login, start to finish. Stage updates re-render the row; success
   *  flips the badge and re-probes so the card shows what the token unlocks. */
  private async startMcpLogin(index: number): Promise<void> {
    const server = this.mcpServers[index];
    if (!server || this.mcpLoginBusy.has(server.name)) return;
    this.mcpLoginErrors.delete(server.name);
    this.mcpLoginBusy.set(server.name, 'opening');
    this.renderMcpServers();
    await loginMcpServer(server, {
      onStage: (stage) => {
        if (!this.mcpLoginBusy.has(server.name)) return;
        this.mcpLoginBusy.set(server.name, stage);
        this.renderMcpServers();
      },
      onSuccess: () => {
        this.mcpLoginBusy.delete(server.name);
        this.mcpLoginStates.set(server.name, 'logged_in');
        this.renderMcpServers();
        void this.probeMcpTools(index);
      },
      onError: (message) => {
        this.mcpLoginBusy.delete(server.name);
        this.mcpLoginErrors.set(server.name, message);
        this.renderMcpServers();
      },
    });
  }

  private async startMcpLogout(index: number): Promise<void> {
    const server = this.mcpServers[index];
    if (!server) return;
    try {
      await logoutMcpServer(server);
    } finally {
      this.mcpLoginStates.set(server.name, 'logged_out');
      this.renderMcpServers();
    }
  }

  /** Prefill the resource rows from the running session's MCP client. */
  private async refreshLiveMcpResources(): Promise<void> {
    if (this.liveMcpResourcesSource) {
      try {
        const discovered = await this.liveMcpResourcesSource();
        const grouped = new Map<string, McpProbeResource[]>();
        for (const resource of discovered) {
          const bucket = grouped.get(resource.serverName) ?? [];
          bucket.push({ uri: resource.uri, name: resource.name, description: resource.description, mimeType: resource.mimeType });
          grouped.set(resource.serverName, bucket);
        }
        if (grouped.size > 0) this.liveMcpResources = grouped;
      } catch {
        // A session without MCP just means no prefill — the probe still works.
      }
    }
    this.renderMcpServers();
  }

  /** On-demand MCP tool discovery: spawns a short-lived probe (never the chat
   *  session's own MCP processes — see mcpProbe.ts for why) and renders the
   *  result as chips on the server card. Excluded prefixes are read from the
   *  input's CURRENT value so freshly typed prefixes are reflected. */
  private async probeMcpTools(index: number) {
    const server = this.mcpServers[index];
    if (!server || this.mcpProbing.has(server.name)) return;
    this.mcpProbing.add(server.name);
    this.mcpToolProbes.delete(server.name);
    this.renderMcpServers();

    const excludeInput = document.getElementById('cfg-mcp-exclude-prefixes') as HTMLInputElement | null;
    // Same split rule as gatherForm — the marking must match what will be saved.
    const excludedPrefixes = (excludeInput?.value ?? '').split(',').map((p) => p.trim()).filter(Boolean);
    const proxy = normalizeProxyConfig(loadConfig()?.proxy);

    const result = await probeMcpServerTools(server, {
      excludedPrefixes,
      proxyUrl: effectiveProxyUrl(proxy),
      timeoutLabel: t('mcp.tools.timeout'),
    });

    this.mcpProbing.delete(server.name);
    this.mcpToolProbes.set(server.name, result);
    this.renderMcpServers();
  }

  // ── Tools page: effective tool inventory ("当前可用工具") ──

  /** Grouped list of every tool the model can call right now, honoring the
   *  Settings → Tools toggles and (without a workspace) the plain-chat gate.
   *  Display-only: re-rendered from loadToForm, switchCategory and autoSave,
   *  so flipping a toggle refreshes the rows through the normal save path. */
  private renderToolInventory(): void {
    const host = document.getElementById('tool-inventory');
    if (!host) return;
    this.renderToolCorrections();
    const cfg = loadConfig() ?? defaults();
    const toggleLabels: Record<string, string> = {
      fs: t('tools.fs'), cmd: t('tools.cmd'), git: t('tools.git'), browser: t('tools.browser'),
    };
    const groups = listToolInventory(cfg, { hasWorkspace: !!this.getWorkspace() });
    host.innerHTML = groups.map((group) => {
      if (group.tools.length === 0) return '';
      const rows = group.tools.map((tool) => {
        let pill = t('tools.inventory.on');
        let pillClass = 'tool-inv-state-on';
        let title = tool.description;
        if (!tool.enabled && tool.disabledReason?.startsWith('toggle:')) {
          pill = t('tools.inventory.off');
          pillClass = 'tool-inv-state-off';
          const gate = tool.disabledReason.slice('toggle:'.length);
          title = `${t('tools.inventory.offReason').replace('{toggle}', toggleLabels[gate] ?? gate)} — ${tool.description}`;
        } else if (tool.disabledReason === 'needWorkspace') {
          pill = t('tools.inventory.needWorkspace');
          pillClass = 'tool-inv-state-off';
        } else if (tool.disabledReason === 'imageGenUnsupported') {
          pill = t('tools.inventory.imageGenUnsupported');
          pillClass = 'tool-inv-state-off';
        }
        return `<div class="tool-inv-row${tool.enabled ? '' : ' tool-inv-row-off'}" title="${escapeHtml(title)}">
          <code class="tool-inv-name">${escapeHtml(tool.name)}</code>
          <span class="tool-inv-desc">${escapeHtml(tool.description)}</span>
          <span class="tool-inv-state ${pillClass}">${escapeHtml(pill)}</span>
        </div>`;
      }).join('');
      return `<div class="tool-inv-group">
        <div class="tool-inv-group-head">
          <span class="tool-inv-group-name" data-i18n="tools.inventory.group.${group.id}">${escapeHtml(t(`tools.inventory.group.${group.id}`))}</span>
          <span class="tool-inv-group-count">${group.tools.length}</span>
        </div>
        ${rows}
      </div>`;
    }).join('');
    applyTranslations();
  }

  // ── E1.3 工具使用建议（tool corrections）──

  /** Scan the memory store for (tool × error-class) clusters and render one
   *  card per suggestion with an approve button. Approval writes the note as
   *  a machine-global tool_preference (dedupeKey-keyed) via the SAME memory
   *  store the agent injects from — so the note reaches every later session's
   *  prompt. Never automatic: the card only suggests, the click decides. */
  private renderToolCorrections(): void {
    const host = document.getElementById('tool-corrections');
    if (!host) return;
    let suggestions: ReturnType<typeof scanToolCorrections> = [];
    try {
      // list() 不带条件 = 全部条目（含已采纳的 tool_preference，扫描器用它排重）。
      suggestions = scanToolCorrections(memoryStore.list());
    } catch {
      suggestions = [];
    }
    if (suggestions.length === 0) {
      host.innerHTML = `<div class="mcp-server-empty" data-i18n="tools.corrections.empty">${escapeHtml(t('tools.corrections.empty'))}</div>`;
      applyTranslations();
      return;
    }
    host.innerHTML = suggestions.map((s) => `
      <div class="tool-inv-row tool-correction-row" title="${escapeHtml(s.sampleMessage)}">
        <code class="tool-inv-name">${escapeHtml(s.toolName)}</code>
        <span class="tool-inv-desc">${escapeHtml(s.note)}</span>
        <button class="setting-btn tool-correction-approve" data-correction-key="${escapeHtml(s.dedupeKey)}">${escapeHtml(t('tools.corrections.approve'))}</button>
      </div>`).join('');
    applyTranslations();
  }

  private async approveToolCorrectionClick(key: string): Promise<void> {
    const entries = memoryStore.list();
    const suggestion = scanToolCorrections(entries).find((s) => s.dedupeKey === key);
    if (!suggestion) return; // already approved or cluster aged out — nothing to do
    try {
      await approveToolCorrection(memoryStore, suggestion);
    } catch {
      return; // store write failed — the card stays so the user can retry
    }
    // 13.1 — 采纳照记一条观测（写入半边）："应用后有没有用"从这里起算。
    createTauriObservationSink()?.append(buildToolNoteAppliedRecord(suggestion, Date.now()));
    this.renderToolCorrections();
  }

  // ── Skills page: installed app skills (disk inventory) ──

  /** Skills on disk — ~/.pure/skills (user) plus <workspace>/.agents/skills
   *  (project) — the ones the agent installs mid-session and the Skill Hub
   *  knows nothing about. Disk skills are always injected into the prompt, so
   *  there is no toggle here, just visibility, an open-folder affordance, and
   *  (E2.2) a delete button on distilled `auto-` skills in the user dir. */
  private async renderAppSkills(): Promise<void> {
    const listEl = document.getElementById('app-skills-list');
    const dirsEl = document.getElementById('skills-dir-rows');
    if (!listEl || !dirsEl) return;

    if (!isTauriRuntime()) {
      dirsEl.innerHTML = '';
      listEl.innerHTML = `<div class="mcp-server-empty" data-i18n="skills.installed.browserEmpty">浏览器模式下读不到本机技能目录，用桌面版就能看到</div>`;
      applyTranslations();
      this.applySkillsSearch();
      return;
    }

    const workspace = this.getWorkspace();
    const core = await loadTauriCore();
    if (!core) return;
    let entries: AppSkillEntry[] = [];
    let dirs: { user: string; project: string | null } = { user: '', project: null };
    try {
      const [skillEntries, skillDirs] = await Promise.all([
        core.invoke<AppSkillEntry[]>('list_app_skills', { workspace }),
        core.invoke<{ user: string; project: string | null }>('app_skills_dirs', { workspace }),
      ]);
      entries = skillEntries ?? [];
      dirs = skillDirs ?? dirs;
    } catch (err) {
      console.warn('[pure] failed to list app skills:', err);
    }
    // The user may have switched workspaces while the read was in flight —
    // drop the result instead of showing another project's skills.
    if (this.getWorkspace() !== workspace) return;

    const dirRow = (labelKey: string, path: string | null, kind: string): string => {
      if (!path) return '';
      return `<div class="skills-dir-row">
        <span class="skills-dir-label" data-i18n="${labelKey}">${escapeHtml(t(labelKey))}</span>
        <code class="skills-dir-path">${escapeHtml(path)}</code>
        <button class="skills-dir-open" data-dir="${kind}" title="${t('skills.openDir')}">${escapeHtml(t('skills.openDir'))}</button>
      </div>`;
    };
    dirsEl.innerHTML = dirRow('skills.userDir', dirs.user, 'user') + dirRow('skills.projectDir', dirs.project, 'project');
    dirsEl.querySelectorAll('.skills-dir-open').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const path = btn.getAttribute('data-dir') === 'project' ? dirs.project : dirs.user;
        if (!path) return;
        try {
          await core.invoke('open_path', { path });
        } catch {
          this.toast(t('skills.openDirFailed'));
        }
      });
    });

    if (entries.length === 0) {
      listEl.innerHTML = `<div class="mcp-server-empty" data-i18n="skills.installed.empty">这里还没有技能。把含 SKILL.md 的文件夹放进下面的目录，或者在聊天里让助手用 install_agent_skill 装一个。</div>`;
      applyTranslations();
      this.applySkillsSearch();
      return;
    }
    const sourceBadge = (source?: string) => source === 'project'
      ? `<span class="skill-source-badge skill-source-project" data-i18n="skills.source.project">${escapeHtml(t('skills.source.project'))}</span>`
      : `<span class="skill-source-badge" data-i18n="skills.source.user">${escapeHtml(t('skills.source.user'))}</span>`;
    // E2.2 — 沉淀出来的技能（auto- 前缀，用户目录）给一键删除；手工装的
    // 和项目目录里的保持只读——那些是用户自己放的，不在这次范围内。
    const deleteButton = (entry: AppSkillEntry) => entry.source === 'user' && entry.name.startsWith('auto-')
      ? `<button class="app-skill-delete" data-skill-delete="${escapeHtml(entry.name)}">${escapeHtml(t('skills.installed.delete'))}</button>`
      : '';
    // 记了来源仓库的用户技能可以回源更新（2026-12-26 要求第 6 条）；
    // 手工放的、项目目录里的、自动沉淀的没有源头，不给按钮。
    const updateButton = (entry: AppSkillEntry) => {
      if (entry.source !== 'user' || !entry.repo) return '';
      if (this.appSkillsUpToDate.has(entry.name)) {
        return `<span class="skill-updated-badge" data-i18n="skills.upToDateBadge">${escapeHtml(t('skills.upToDateBadge'))}</span>`;
      }
      return `<button class="app-skill-update" data-skill-update="${escapeHtml(entry.name)}">${escapeHtml(t('skills.update'))}</button>`;
    };
    listEl.innerHTML = entries.map((entry) => `
      <div class="skill-card app-skill-card" title="${escapeHtml(entry.path ?? '')}">
        <div class="skill-card-header">
          <span class="skill-name">${escapeHtml(entry.name)}</span>
          ${sourceBadge(entry.source)}
          ${updateButton(entry)}
          ${deleteButton(entry)}
        </div>
        <p class="skill-desc">${escapeHtml(entry.description || '')}</p>
      </div>`).join('');
    listEl.querySelectorAll<HTMLButtonElement>('.app-skill-delete').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const name = btn.getAttribute('data-skill-delete');
        if (!name) return;
        btn.disabled = true;
        try {
          await core.invoke('delete_app_skill', { name });
          void this.renderAppSkills();
        } catch (err) {
          btn.disabled = false;
          this.toast(err instanceof Error ? err.message : String(err));
        }
      });
    });
    listEl.querySelectorAll<HTMLButtonElement>('.app-skill-update').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const name = btn.getAttribute('data-skill-update');
        if (!name) return;
        btn.disabled = true;
        btn.classList.add('is-loading');
        btn.setAttribute('data-i18n', 'skills.updating');
        btn.textContent = t('skills.updating');
        try {
          await this.updateAppSkill(name);
        } finally {
          if (!btn.isConnected) return;
          btn.disabled = false;
          btn.classList.remove('is-loading');
          btn.setAttribute('data-i18n', 'skills.update');
          btn.textContent = t('skills.update');
        }
      });
    });
    applyTranslations();
    this.applySkillsSearch();
  }

  /** 已安装技能列表的简易搜索：同 MCP，只翻 hidden。匹配整张卡片的文本，
   *  所以名称、描述里的词都能命中。 */
  private applySkillsSearch(): void {
    const input = document.getElementById('app-skills-search') as HTMLInputElement | null;
    const list = document.getElementById('app-skills-list');
    if (!input || !list) return;
    const query = input.value.trim().toLowerCase();
    let visible = 0;
    list.querySelectorAll<HTMLElement>('.app-skill-card').forEach((card) => {
      const match = !query || (card.textContent ?? '').toLowerCase().includes(query);
      card.hidden = !match;
      if (match) visible += 1;
    });
    const empty = document.getElementById('app-skills-search-empty');
    if (empty) {
      empty.textContent = t('skills.installed.searchEmpty');
      empty.hidden = visible > 0 || query === '';
    }
  }

  // ── Skills page: AGENTS.md conventions diagnostics ──

  private renderConventionsDiagnostics(): void {
    const el = document.getElementById('conventions-diag');
    if (!el) return;
    const snap = getGuiConventionsDiagnostics();
    if (!snap) {
      el.innerHTML = `<div class="mcp-server-empty" data-i18n="conventions.diag.empty">${escapeHtml(t('conventions.diag.empty', '还没有诊断快照——发一条消息触发一次装配后，这里会显示本轮实际注入了哪些约定。'))}</div>`;
      applyTranslations();
      return;
    }
    const at = new Date(snap.at);
    const hhmmss = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}:${String(at.getSeconds()).padStart(2, '0')}`;
    const wsLabel = snap.workspace ? escapeHtml(snap.workspace) : escapeHtml(t('conventions.diag.noWorkspace', '（未打开工作区）'));
    const pre = formatConventionsDiagnostics(snap.diagnostics);
    const runtime = snap.runtime ?? [];
    let runtimeBlock = '';
    if (runtime.length > 0) {
      const lines: string[] = [];
      for (const r of runtime) {
        const rt = new Date(r.at);
        const rtTime = `${String(rt.getHours()).padStart(2, '0')}:${String(rt.getMinutes()).padStart(2, '0')}:${String(rt.getSeconds()).padStart(2, '0')}`;
        lines.push(`  ${rtTime}  ${r.source}  —  ${r.chars} 字符`);
        const ctxPaths = r.pathContext?.paths ?? [];
        if (ctxPaths.length > 0) {
          const shown = ctxPaths.length <= 6 ? ctxPaths.join(', ') : `${ctxPaths.slice(0, 6).join(', ')} …(+${ctxPaths.length - 6})`;
          lines.push(`    触发路径：${shown}`);
        }
        const hits = r.scopes ?? [];
        const misses = r.filteredScopes ?? [];
        if (ctxPaths.length > 0 || hits.length > 0 || misses.length > 0) {
          if (hits.length === 0) {
            lines.push('    作用域命中：无');
          } else {
            lines.push('    作用域命中：');
            for (const s of hits) lines.push(`      「${s.section}」  ${s.paths.join(' / ')}  by ${s.by}`);
          }
          if (misses.length === 0) {
            lines.push('    未命中本次路径的作用域节：无');
          } else {
            lines.push('    未命中本次路径的作用域节：');
            for (const s of misses) lines.push(`      「${s.section}」  ${s.paths.join(' / ')}  by ${s.by}  —  ${s.reason}`);
          }
        }
      }
      runtimeBlock = `\n\n${t('conventions.diag.runtime.title', '运行中注入（read_file / edit_file 触发，已写入转录）')}：\n${lines.join('\n')}`;
    } else {
      runtimeBlock = `\n\n${t('conventions.diag.runtime.title', '运行中注入（read_file / edit_file 触发，已写入转录）')}：\n  ${t('conventions.diag.runtime.empty', '本会话尚未因实际读文件注入新的下层约定。')}`;
    }
    const report = escapeHtml(`${pre}${runtimeBlock}`);
    el.innerHTML = `<div class="conventions-diag-meta">${escapeHtml(t('conventions.diag.capturedAt', '快照时间'))} ${hhmmss} · ${escapeHtml(t('conventions.diag.workspace', '工作区'))} ${wsLabel}</div><div class="conventions-diag-legend">${escapeHtml(t('conventions.diag.legend', '上半部分为预装配（本轮随请求文本并入 prompt 的各层合并结果）；下半部分为运行中按实际读文件补进转录的来源。'))}</div><pre class="conventions-diag-pre">${report}</pre>`;
    applyTranslations();
  }

  private showAddForm() {
    const form = document.getElementById('mcp-add-form')!;
    form.classList.remove('hidden');
    (document.getElementById('mcp-form-name') as HTMLInputElement).value = '';
    (document.getElementById('mcp-form-command') as HTMLInputElement).value = '';
    (document.getElementById('mcp-form-url') as HTMLInputElement).value = '';
    (document.getElementById('mcp-form-transport') as HTMLSelectElement).value = 'stdio';
    document.getElementById('mcp-form-cmd-row')?.classList.remove('hidden');
    document.getElementById('mcp-form-url-row')?.classList.add('hidden');
    document.getElementById('mcp-form-name')?.focus();
  }

  private hideAddForm() {
    document.getElementById('mcp-add-form')!.classList.add('hidden');
  }

  private addMcpServer() {
    const name = (document.getElementById('mcp-form-name') as HTMLInputElement).value.trim();
    if (!name) {
      this.toast(t('toast.serverNameRequired'));
      return;
    }

    if (this.mcpServers.some(s => s.name === name)) {
      this.toast(t('toast.serverNameExists'));
      return;
    }

    const transport = (document.getElementById('mcp-form-transport') as HTMLSelectElement).value as 'stdio' | 'http';
    const server: PureConfig['mcpServers'][number] = { name, transport };

    if (transport === 'stdio') {
      const cmd = (document.getElementById('mcp-form-command') as HTMLInputElement).value.trim();
      if (!cmd) {
        this.toast(t('toast.commandRequired'));
        return;
      }
      server.command = cmd.split(/\s+/);
    } else {
      const url = (document.getElementById('mcp-form-url') as HTMLInputElement).value.trim();
      if (!url) {
        this.toast(t('toast.urlRequired'));
        return;
      }
      server.url = url;
    }

    this.mcpServers.push(server);
    this.renderMcpServers();
    this.hideAddForm();
  }

  private removeMcpServer(index: number) {
    this.mcpServers.splice(index, 1);
    this.renderMcpServers();
  }

  /** One-click Scrapling MCP preset (adaptive stealth scraping, `uvx scrapling
   * mcp`). Opt-in: requires Python + uv; see the hint next to the button. */
  private addScraplingMcp() {
    if (this.mcpServers.some(s => s.name === SCRAPLING_MCP_PRESET.name)) {
      this.toast(t('toast.serverNameExists'));
      return;
    }
    this.mcpServers.push({ ...SCRAPLING_MCP_PRESET });
    this.renderMcpServers();
    this.toast(t('toast.scraplingAdded'));
  }

  /** Hub 已装技能从源头仓库重新拉取 SKILL.md：内容变则覆盖（保留启停开关），
   *  没变就如实说已是最新。2026-12-26 要求：技能要可更新，不能装一次永远同版。 */
  private async updateHubSkillFromSource(index: number): Promise<void> {
    const cfg = loadConfig() ?? defaults();
    const skills = [...(cfg.hubSkills ?? [])];
    const skill = skills[index];
    if (!skill || !skill.source) return;
    try {
      const mirrorPrefixes = githubMirrorLadderPrefixes('https://raw.githubusercontent.com/', cfg.githubMirror, cfg.customGithubMirror, Date.now(), { proxyUrl: effectiveProxyUrl(cfg.proxy) });
      const raw = await fetchSkillBody(skill.source, skill.name, '', mirrorPrefixes);
      if (raw === null) {
        this.toast(t('skills.updateFailed').replace('{s}', skill.name).replace('{err}', t('hub.bodyFailed').replace('{s}', skill.name)));
        return;
      }
      const split = splitSkillMarkdown(raw);
      const body = split.body || raw;
      const hash = skillContentHash(body);
      if (skill.hash && skill.hash === hash) {
        this.hubSkillsUpToDate.add(skill.name);
        this.toast(t('skills.upToDate').replace('{s}', skill.name));
        this.renderInstalledHubSkills();
        return;
      }
      const oldHash = skill.hash || '—';
      skills[index] = { ...skill, body, description: split.description || skill.description, hash };
      cfg.hubSkills = skills;
      persistConfig(cfg);
      invalidateConfigCache();
      this.hubSkillsUpToDate.add(skill.name);
      this.toast(t('skills.updatedToast').replace('{s}', skill.name).replace('{old}', oldHash).replace('{new}', hash));
      this.renderInstalledHubSkills();
    } catch (err) {
      this.toast(t('skills.updateFailed').replace('{s}', skill.name).replace('{err}', err instanceof Error ? err.message : String(err)));
    }
  }

  /** 磁盘技能（~/.pure/skills）从 sidecar 记的来源仓库重新拉取：先拉新正文，
   *  不同才经 write_app_skill 覆盖（同一个 hash 口径，相同则不动）。 */
  private async updateAppSkill(name: string): Promise<void> {
    const cfg = loadConfig() ?? defaults();
    const core = await loadTauriCore();
    if (!core) return;
    try {
      const entries = await core.invoke<AppSkillEntry[]>('list_app_skills', { workspace: this.getWorkspace() });
      const entry = (entries ?? []).find((e) => e.name === name && e.source === 'user');
      if (!entry?.repo) {
        this.toast(t('skills.updateFailed').replace('{s}', name).replace('{err}', t('skills.updateNoSource')));
        return;
      }
      const mirrorPrefixes = githubMirrorLadderPrefixes('https://raw.githubusercontent.com/', cfg.githubMirror, cfg.customGithubMirror, Date.now(), { proxyUrl: effectiveProxyUrl(cfg.proxy) });
      const raw = await fetchSkillBody(entry.repo, name, '', mirrorPrefixes);
      if (raw === null) {
        this.toast(t('skills.updateFailed').replace('{s}', name).replace('{err}', t('hub.bodyFailed').replace('{s}', name)));
        return;
      }
      const split = splitSkillMarkdown(raw);
      const body = split.body.trim();
      if (!body) {
        this.toast(t('skills.updateFailed').replace('{s}', name).replace('{err}', t('hub.bodyFailed').replace('{s}', name)));
        return;
      }
      const outcome = await core.invoke<{ updated?: boolean; hash?: string; previousHash?: string | null } | string>('write_app_skill', {
        name,
        description: split.description ?? entry.description ?? '',
        body,
        source: entry.repo,
      });
      if (typeof outcome === 'object' && outcome) {
        if (outcome.updated === false) {
          this.toast(t('skills.upToDate').replace('{s}', name));
        } else {
          this.toast(t('skills.updatedToast').replace('{s}', name).replace('{old}', outcome.previousHash || '—').replace('{new}', outcome.hash || ''));
        }
      } else {
        // 旧后端只回字符串 path，没有 hash 对比数据：不能拼出「— → —」的
        // 假版本差异，按已写入如实提示（新后端返回对象才带版本对比）。
        this.toast(t('skills.updatedLegacyToast').replace('{s}', name));
      }
      this.appSkillsUpToDate.add(name);
      await this.renderAppSkills();
    } catch (err) {
      this.toast(t('skills.updateFailed').replace('{s}', name).replace('{err}', err instanceof Error ? err.message : String(err)));
    }
  }

  // ── Skill Hub installed-list rendering (shared by bindActions + loadToForm) ──

  /** Render the installed third-party skills (toggle + remove per card).
   * Called on settings open and after every install/remove/toggle. */
  private renderInstalledHubSkills(): void {
    const hubInstalledEl = document.getElementById('hub-installed');
    if (!hubInstalledEl) return;
    const skills = (loadConfig() ?? defaults()).hubSkills ?? [];
    if (skills.length === 0) {
      hubInstalledEl.innerHTML = '';
      return;
    }
    hubInstalledEl.innerHTML = `<div class="hub-section-label" data-i18n="hub.installed">已安装</div>` + skills.map((s, i) => `
      <div class="skill-card hub-installed-card" data-index="${i}">
        <div class="skill-card-header">
          <span class="skill-name">${escapeHtml(s.name)}</span>
          <span class="hub-source">${escapeHtml(s.source)}</span>
          <label class="toggle"><input type="checkbox" class="cfg-hub-skill-toggle" data-hub-skill="${i}" ${s.enabled ? 'checked' : ''} /><span class="toggle-slider"></span></label>
        </div>
        <p class="skill-desc">${escapeHtml(s.description || '')}</p>
        ${this.hubSkillsUpToDate.has(s.name)
          ? `<span class="skill-updated-badge" data-i18n="skills.upToDateBadge">${escapeHtml(t('skills.upToDateBadge'))}</span>`
          : `<button class="hub-update-btn" data-index="${i}" data-i18n="skills.update">更新</button>`}
        <button class="hub-remove-btn" data-index="${i}" data-i18n="hub.remove">移除</button>
      </div>`).join('');
    applyTranslations();
  }

  // ── Memory evolution thresholds（遗忘速度设置区）──

  private static readonly DAY_MS = 24 * 3600 * 1000;

  /** 把（可能缺省的）evolution 配置填充进设置表单；缺省字段显示引擎默认值。 */
  private loadEvolutionToForm(): void {
    const evo = (loadConfig() ?? defaults()).evolution;
    const D = EVOLUTION_DEFAULTS;
    const set = (id: string, v: string): void => {
      const el = document.getElementById(id) as HTMLInputElement | null;
      if (el) el.value = v;
    };
    set('cfg-mem-half-life', String((evo?.recencyHalfLifeMs ?? D.recencyHalfLifeMs) / SettingsPanel.DAY_MS));
    set('cfg-mem-grace', String((evo?.dormantGraceMs ?? D.dormantGraceMs) / SettingsPanel.DAY_MS));
    set('cfg-mem-active-min', String((evo?.activeMin ?? D.activeMin) * 100));
    set('cfg-mem-dormant-max', String((evo?.dormantMax ?? D.dormantMax) * 100));
    set('cfg-mem-delete-floor', String((evo?.deleteFloor ?? D.deleteFloor) * 100));
    set('cfg-mem-supersede-sim', String((evo?.supersedeSimilarity ?? D.supersedeSimilarity) * 100));
  }

  /** 从表单收集 evolution 配置：只保留与引擎默认不同的字段（用户未改动的项
   *  不落盘，天然跟随升级后的默认值）。超出 min/max 的键入值（如手输 0 半衰
   *  期）直接拒绝 —— 不持久化，回落引擎默认，防止除零类破坏。 */
  private gatherEvolution(): PureConfig['evolution'] {
    const num = (id: string): number | null => {
      const el = document.getElementById(id) as HTMLInputElement | null;
      if (!el) return null;
      const v = parseFloat(el.value);
      if (!Number.isFinite(v)) return null;
      const min = el.min ? parseFloat(el.min) : -Infinity;
      const max = el.max ? parseFloat(el.max) : Infinity;
      if (v < min || v > max) return null;
      // 输入框 step=1：取整避免 30.5 这类小数（引擎能处理，但 UI 口径是整数）。
      return Math.round(v);
    };
    const D = EVOLUTION_DEFAULTS;
    const DAY = SettingsPanel.DAY_MS;
    const evo: NonNullable<PureConfig['evolution']> = {};
    const half = num('cfg-mem-half-life');
    const grace = num('cfg-mem-grace');
    const active = num('cfg-mem-active-min');
    const dormant = num('cfg-mem-dormant-max');
    const floor = num('cfg-mem-delete-floor');
    const sim = num('cfg-mem-supersede-sim');
    if (half !== null && half * DAY !== D.recencyHalfLifeMs) evo.recencyHalfLifeMs = half * DAY;
    if (grace !== null && grace * DAY !== D.dormantGraceMs) evo.dormantGraceMs = grace * DAY;
    if (active !== null && active / 100 !== D.activeMin) evo.activeMin = active / 100;
    if (dormant !== null && dormant / 100 !== D.dormantMax) evo.dormantMax = dormant / 100;
    if (floor !== null && floor / 100 !== D.deleteFloor) evo.deleteFloor = floor / 100;
    if (sim !== null && sim / 100 !== D.supersedeSimilarity) evo.supersedeSimilarity = sim / 100;
    return Object.keys(evo).length > 0 ? evo : undefined;
  }

  // ── Insertion decision log（通用页诊断区）──
  // 每次任务进行中的插话都留一条：谁定的处置（裁决器 / 机械正则快路径 /
  // 字面安全网）、判成了什么、置信度、为什么这么判。这是「决策不看关键词」
  // 这条定调的验收窗口——裁决器被正则接管的次数一眼可见，正则（rule）和
  // 安全网（net）的条目就是需要回去看证据的地方。

  /** Show the newest N entries; the log itself caps at 200 (inputDecision.ts). */
  private static readonly INSERTION_DIAG_ROWS = 50;

  private renderInsertionDecisionLog(): void {
    const el = document.getElementById('insertion-diag');
    if (!el) return;
    // 插话会产生两类账：mid-run-insert（分类器/正则负责处置）和 host-schedule
    // （话里自带执行时刻，由宿主直接排期）。turn-route 是回合级路由，不属于
    // 插话，不进这个面板。
    const entries = getInputDecisionLog().filter((entry) => entry.source !== 'turn-route');
    const countEl = document.getElementById('insertion-diag-count');
    if (countEl) countEl.textContent = String(entries.length);
    if (entries.length === 0) {
      el.innerHTML = `<div class="insertion-diag-empty">${escapeHtml(t('insertionDiag.empty'))}</div>`;
      return;
    }
    const newest = entries.slice(-SettingsPanel.INSERTION_DIAG_ROWS).reverse();
    el.innerHTML = newest.map((entry) => {
      const scheduled = entry.source === 'host-schedule';
      const decisor = decisorOf(entry);
      const netReason = entry.signals.netReason;
      const badge = scheduled ? 'scheduled' : decisor;
      const label = scheduled
        ? t('insertionDiag.via.scheduled')
        : decisor === 'judge'
          ? t('insertionDiag.via.judge')
          : decisor === 'rule'
            ? t('insertionDiag.via.rule')
            : decisor === 'passthrough'
              ? netReason === 'no-judge'
                ? t('insertionDiag.via.passthroughNoJudge')
                : t('insertionDiag.via.passthroughDown')
              : netReason === 'no-judge'
                ? t('insertionDiag.via.netNoJudge')
                : t('insertionDiag.via.netDown');
      const rule = typeof entry.signals.rule === 'string' ? entry.signals.rule : '';
      const time = new Date(entry.ts);
      const hhmmss = `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}:${String(time.getSeconds()).padStart(2, '0')}`;
      const gatedFrom = typeof entry.signals.gatedFrom === 'string'
        ? ` · ${t('insertionDiag.gated').replace('{action}', entry.signals.gatedFrom)}`
        : '';
      // 场景徽章：判它时看到的是什么局面（思考中 / 在飞 N / 执行中）——"判
      // 错了"只有配上"在什么场景下判的"才可行动。没记下场景的行（排期插话
      // 没经过裁决器）不挂徽章：给它编一个"执行中"就是伪造一次没发生过的观察。
      const scene = describeInsertionScene(entry.inputContext);
      const sceneLabel = scene.key === 'unrecorded'
        ? ''
        : scene.key === 'inflight'
          ? t('insertionDiag.scene.inflight').replace('{n}', String(scene.count))
          : scene.key === 'thinking'
            ? t('insertionDiag.scene.thinking')
            : t('insertionDiag.scene.executing');
      return `<div class="insertion-diag-entry"${entry.inputContext ? ` title="${escapeHtml(entry.inputContext)}"` : ''}>
        <div class="insertion-diag-head">
          <i class="insertion-diag-via via-${badge}">${escapeHtml(label)}</i>
          ${rule ? `<span class="insertion-diag-rule">${escapeHtml(rule)}</span>` : ''}
          ${sceneLabel ? `<span class="insertion-diag-scene">${escapeHtml(sceneLabel)}</span>` : ''}
          <span class="insertion-diag-route">${escapeHtml(entry.kind)} → ${escapeHtml(entry.action)}</span>
          <span class="insertion-diag-conf">${Math.round(entry.confidence * 100)}%</span>
          <span class="insertion-diag-timing">${escapeHtml(describeTiming(entry.timing))}</span>
          <span class="insertion-diag-time">${hhmmss}</span>
        </div>
        ${entry.inputText ? `<div class="insertion-diag-said">「${escapeHtml(entry.inputText)}」</div>` : ''}
        <div class="insertion-diag-reason">${escapeHtml(entry.reason)}${escapeHtml(gatedFrom)}</div>
      </div>`;
    }).join('');
  }

  // ── Memory runtime diagnostics（记忆页诊断区）──

  /** 渲染生效的进化参数（合并用户自定义后）+ 上次衰减运行信息。 */
  private renderMemoryDiagnostics(): void {
    const el = document.getElementById('memory-diag');
    if (!el) return;
    const cfg = loadConfig() ?? defaults();
    const evo = resolveEvolutionConfig(cfg.evolution);
    const custom = cfg.evolution ?? {};
    const DAY = SettingsPanel.DAY_MS;
    const pct = (v: number) => `${Math.round(v * 100)}%`;
    const day = (v: number) => `${v / DAY}${t('memory.unitDay')}`;
    const rows: Array<[string, string, boolean]> = [
      [t('memory.diag.halfLife'), day(evo.recencyHalfLifeMs), custom.recencyHalfLifeMs !== undefined],
      [t('memory.diag.activeMin'), pct(evo.activeMin), custom.activeMin !== undefined],
      [t('memory.diag.dormantMax'), pct(evo.dormantMax), custom.dormantMax !== undefined],
      [t('memory.diag.deleteFloor'), pct(evo.deleteFloor), custom.deleteFloor !== undefined],
      [t('memory.diag.grace'), day(evo.dormantGraceMs), custom.dormantGraceMs !== undefined],
      [t('memory.diag.supersedeSim'), pct(evo.supersedeSimilarity), custom.supersedeSimilarity !== undefined],
      [t('memory.diag.supersededPenalty'), pct(evo.supersededPenalty), custom.supersededPenalty !== undefined],
      [t('memory.diag.hitsFull'), String(evo.hitsForFullUsage), custom.hitsForFullUsage !== undefined],
    ];
    const info = memoryStore.getLastDecayInfo();
    const now = Date.now();
    const parts: string[] = [];
    if (info.lastDecayAt) parts.push(relativeTime(info.lastDecayAt, now));
    const del = info.lastDeleted ?? 0;
    const upd = info.lastUpdated ?? 0;
    if (parts.length > 0 && (del > 0 || upd > 0)) {
      parts.push(t('memory.diag.deleted').replace('{n}', String(del)));
      parts.push(t('memory.diag.updated').replace('{n}', String(upd)));
    }
    const lastRunText = parts.length > 0 ? parts.join(' · ') : t('memory.diag.never');
    // 下次自动衰减：后台定时器（memoryDecayTimer.ts）在节流窗（1h，与 Harness
    // MEMORY_DECAY_INTERVAL_MS 一致）过后自动执行，即使没有新会话。上次运行 +
    // 节流窗即下次触发点；节流窗已过 → 后台定时器立即补跑。
    const AUTO_DECAY_INTERVAL = 60 * 60 * 1000;
    let nextRunText: string;
    if (info.lastDecayAt) {
      const nextAt = info.lastDecayAt + AUTO_DECAY_INTERVAL;
      if (nextAt > now) {
        const diff = nextAt - now;
        const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
        const t0 = diff < MIN
          ? t('memory.diag.inMin').replace('{n}', '1')
          : diff < HOUR
            ? t('memory.diag.inMin').replace('{n}', String(Math.floor(diff / MIN)))
            : diff < DAY
              ? t('memory.diag.inHour').replace('{n}', String(Math.floor(diff / HOUR)))
              : t('memory.diag.inDay').replace('{n}', String(Math.floor(diff / DAY)));
        nextRunText = t('memory.diag.nextRunIn').replace('{t}', t0);
      } else {
        nextRunText = t('memory.diag.nextRunSoon');
      }
    } else {
      // 从未运行：后台定时器启动后立即补跑第一轮。
      nextRunText = t('memory.diag.nextRunSoon');
    }
    // 后台定时器徽章：显示衰减由 idle 定时器守护，不依赖新会话触发。
    const timerBadge = `<i class="memory-diag-timer">${t('memory.diag.timerEnabled')}</i>`;
    el.innerHTML = `<div class="memory-diag-params">
      ${rows.map(([label, value, isCustom]) => `<div class="memory-diag-row">
        <span class="memory-diag-key">${escapeHtml(label)}</span>
        <b class="memory-diag-value">${escapeHtml(value)}</b>
        ${isCustom ? `<i class="memory-diag-custom">${t('memory.diag.custom')}</i>` : ''}
      </div>`).join('')}
    </div>
    <div class="memory-diag-lastrun">
      <span class="memory-diag-key">${t('memory.diag.lastRunLabel')}</span>
      <span class="memory-diag-value">${escapeHtml(lastRunText)}</span>
    </div>
    <div class="memory-diag-lastrun">
      <span class="memory-diag-key">${t('memory.diag.nextRunLabel')}</span>
      <span class="memory-diag-value">${escapeHtml(nextRunText)}</span>
    </div>
    <div class="memory-diag-timer-row">${timerBadge} ${t('memory.diag.timerHint')}</div>`;
  }

  // ── Memory dashboard（智能进化记忆库可视化，Adapter Layer 设计文档 §12.9）──

  // Type badge classes + i18n keys only exist for the five known kinds; the
  // fallback text is escaped (entries are read from user-editable localStorage,
  // so an unexpected `type` must never reach innerHTML unescaped).
  private static readonly MEMORY_TYPES: ReadonlySet<string> = new Set([
    'user_preference', 'error_pattern', 'successful_pattern', 'project_convention', 'procedure', 'tool_preference',
  ]);

  // 相对时间标签改用 shared/format 的 relativeTime（原先这里又抄了一份）。

  private truncateForMemory(text: string, n: number): string {
    return text.length > n ? `${text.slice(0, n)}…` : text;
  }

  /** 渲染记忆库：汇总（总数 + 各生命周期计数）+ 逐条卡片（健康分进度条、
   *  生命周期徽章、被取代标记、检索次数、上次使用、项目）。
   *  在面板打开（loadToForm）与切到「记忆」页时刷新。
   *  健康分取实时计算值（decayScore 是存储值，可能滞后一次衰减）。 */
  private renderMemoryDashboard(): void {
    const listEl = document.getElementById('memory-list');
    if (!listEl) return;
    const cfg = loadConfig() ?? defaults();
    const enabled = cfg.skills?.memory ?? true;
    const disabledHint = document.getElementById('memory-disabled-hint');
    if (disabledHint) {
      disabledHint.textContent = t('memory.disabled');
      disabledHint.hidden = enabled;
    }
    // Memory skill off: show only the hint — no summary, no card list, so the
    // page never mixes "disabled" with a populated dashboard.
    if (!enabled) {
      listEl.innerHTML = '';
      const summaryEl = document.getElementById('memory-summary');
      if (summaryEl) summaryEl.innerHTML = '';
      const cappedEl = document.getElementById('memory-capped');
      if (cappedEl) cappedEl.hidden = true;
      return;
    }

    let entries: MemoryEntry[] = [];
    try {
      entries = memoryStore.list();
    } catch (err) {
      console.error('[pure] memory dashboard list failed:', err);
    }

    const now = Date.now();
    const summaryEl = document.getElementById('memory-summary');
    if (summaryEl) {
      const counts = { active: 0, degraded: 0, dormant: 0 };
      for (const e of entries) counts[lifecycleOf(healthScore(e, now, cfg.evolution), cfg.evolution)]++;
      summaryEl.innerHTML = `<span class="memory-summary-count">${t('memory.summary').replace('{n}', String(entries.length))}</span>` +
        (entries.length > 0
          ? `<span class="memory-summary-chip memory-chip-active">${t('memory.lifecycle.active')} · ${counts.active}</span>` +
            `<span class="memory-summary-chip memory-chip-degraded">${t('memory.lifecycle.degraded')} · ${counts.degraded}</span>` +
            `<span class="memory-summary-chip memory-chip-dormant">${t('memory.lifecycle.dormant')} · ${counts.dormant}</span>`
          : '');
    }

    const MAX_CARDS = 100;
    const cappedEl = document.getElementById('memory-capped');
    if (cappedEl) {
      cappedEl.textContent = t('memory.capped').replace('{n}', String(MAX_CARDS));
      cappedEl.hidden = entries.length <= MAX_CARDS;
    }

    if (entries.length === 0) {
      listEl.innerHTML = `<div class="memory-empty">${t('memory.empty')}</div>`;
      return;
    }

    // 被取代标记的悬浮提示解析出取代者的内容（更直观），找不到则回退到 id。
    const byId = new Map(entries.map(e => [e.id, e]));
    listEl.innerHTML = entries
      .map(e => ({ e, score: healthScore(e, now, cfg.evolution) }))
      .sort((a, b) => b.score - a.score || b.e.timestamp - a.e.timestamp)
      .slice(0, MAX_CARDS)
      .map(({ e, score }) => {
        const lifecycle = lifecycleOf(score, cfg.evolution);
        const pct = Math.min(100, Math.max(0, Math.round(score * 100)));
        const superseded = e.supersededBy
          ? (() => {
              const replacer = byId.get(e.supersededBy!);
              const tip = replacer
                ? t('memory.supersededByTitle').replace('{content}', this.truncateForMemory(replacer.content, 120))
                : t('memory.supersededByTitle').replace('{content}', e.supersededBy!);
              return `<span class="memory-badge memory-badge-superseded" title="${escapeHtml(tip)}">${t('memory.superseded')}</span>`;
            })()
          : '';
        const lastUsed = e.lastUsedAt ?? e.timestamp;
        const project = e.projectPath || '';
        // 机器级全局记忆（tool_preference 常驻注入作用域）不归属任何项目：
        // 显示"机器级"标签而非哨兵字符串。
        const isGlobalScope = project === GLOBAL_MEMORY_SCOPE;
        const projectShort = isGlobalScope
          ? t('memory.globalScope', '机器级')
          : (project.split('/').filter(Boolean).pop() || project);
        const knownType = SettingsPanel.MEMORY_TYPES.has(e.type) ? e.type : undefined;
        const typeClass = knownType ? ` memory-type-${knownType}` : '';
        const typeLabel = escapeHtml(knownType ? t(`memory.type.${knownType}`, knownType) : e.type);
        // 工具偏好额外显示平台徽章（darwin / win32 / linux），让用户一眼看出
        // 这条偏好是在哪个系统上验证的；无 platform（用户明说）则不显示。
        const platformBadge = e.type === 'tool_preference' && e.platform
          ? `<span class="memory-badge memory-badge-platform" title="${escapeHtml(t('memory.platformTitle').replace('{p}', e.platform))}">${escapeHtml(e.platform)}</span>`
          : '';
        // E3.1 — 反思器纠正草稿：确认前没有注入资格，卡片上标"草稿"并给
        // 确认按钮，让用户一眼分得清"已生效的规矩"和"待拍板的建议"。
        const draftBadge = isDraftEntry(e)
          ? `<span class="memory-badge memory-badge-draft" title="${escapeHtml(t('memory.draftTitle'))}">${t('memory.draft')}</span>`
          : '';
        const confirmBtn = isDraftEntry(e)
          ? `<button type="button" class="memory-confirm-btn" data-mem-confirm="${escapeHtml(e.id)}" title="${escapeHtml(t('memory.confirmDraftTitle'))}" aria-label="${escapeHtml(t('memory.confirmDraftTitle'))}">${t('memory.confirmDraft')}</button>`
          : '';
        return `<div class="memory-card">
          <div class="memory-card-header">
            <span class="memory-badge memory-badge-type${typeClass}">${typeLabel}</span>
            ${platformBadge}
            ${draftBadge}
            <span class="memory-badge memory-badge-life memory-life-${lifecycle}">${t(`memory.lifecycle.${lifecycle}`, lifecycle)}</span>
            ${superseded}
            ${confirmBtn}
            <button type="button" class="memory-delete-btn" data-mem-del="${escapeHtml(e.id)}" title="${escapeHtml(t('memory.deleteTitle'))}" aria-label="${escapeHtml(t('memory.deleteTitle'))}">✕</button>
          </div>
          <div class="memory-content" title="${escapeHtml(e.content)}">${escapeHtml(this.truncateForMemory(e.content, 160))}</div>
          <div class="memory-meta">
            <span class="memory-score" title="${escapeHtml(t('memory.health'))}: ${pct}%">
              <span class="memory-score-track"><i class="memory-score-bar memory-bar-${lifecycle}" style="width:${pct}%"></i></span>
              <b>${pct}%</b>
            </span>
            <span class="memory-meta-item">${t('memory.hits').replace('{n}', String(e.hitCount ?? 0))}</span>
            <span class="memory-meta-item">${t('memory.lastUsed').replace('{t}', relativeTime(lastUsed, now))}</span>
            ${project ? `<span class="memory-meta-item memory-project" title="${escapeHtml(isGlobalScope ? t('memory.globalScopeTitle') : project)}">${escapeHtml(projectShort)}</span>` : ''}
          </div>
        </div>`;
      })
      .join('');
  }

  // ── Evolution dashboard（E4.2 进化仪表盘）──

  /**
   * 进化仪表盘：一次读三处数据再交给纯渲染模块 ——
   *   1. 观测日志（Rust 尾巴读 ~/.pure/observations/app.jsonl）→ 趋势/错误簇/策略切片
   *   2. 记忆库（memoryStore.list()）→ 经验条目 + 直达清理
   *   3. 面板自己的周/月选择器
   * 读失败一律降级成"没有数据"而不是报错：仪表盘空了应该能看出原因（下面各区块
   * 自己的空状态文案），绝不能让设置页白屏。
   */
  /**
   * P2-2 — 从仪表盘发起 procedure→工具固化流。按钮 → 找到 procedure 条目 →
   * 走 runSolidifyFlow（起草→编译校验→试跑→确认→写盘）→ 按钮就地反馈结果。
   */
  private async runSolidifyFromDashboard(entryId: string, btn: HTMLElement): Promise<void> {
    const entry = memoryStore.list().find((e) => e.id === entryId);
    if (!entry || entry.type !== 'procedure') return;
    const cfg = loadConfig();
    if (!hasConfiguredKey(cfg)) return;

    const original = btn.textContent;
    btn.textContent = '⏳ 起草中…';
    btn.setAttribute('disabled', 'true');
    try {
      const { runSolidifyFlow } = await import('../harness/toolSolidification');
      const { createLLMAdapter } = await import('./chat');
      const { tauriInvoke, loadTauriCore } = await import('../shared/tauri');
      const { join, homeDir } = await import('@tauri-apps/api/path');
      const core = await loadTauriCore();
      if (!core) return;
      const pureHome = await join(await homeDir(), '.pure');

      const outcome = await runSolidifyFlow({
        procedure: { procedureId: entry.id, content: entry.content, hitCount: entry.hitCount ?? 0 },
        llm: createLLMAdapter(cfg),
        io: {
          runCommand: async (command, timeoutMs) => {
            try {
              const result = await tauriInvoke<{ stdout?: string; stderr?: string; code?: number }>('execute_command', {
                workspace: pureHome,
                command,
                timeout_ms: timeoutMs,
              });
              const ok = (result?.code ?? 0) === 0;
              return { ok, output: `${result?.stdout ?? ''}${result?.stderr ?? ''}`.trim() };
            } catch (err) {
              return { ok: false, output: err instanceof Error ? err.message : String(err) };
            }
          },
          writeToolDir: async (name, manifest) => {
            await core.invoke('write_file', {
              workspace: pureHome,
              path: `tools/${name}/TOOL.json`,
              content: manifest,
            });
          },
          toolExists: async (name) => {
            try {
              await core.invoke('read_file', { workspace: pureHome, path: `tools/${name}/TOOL.json` });
              return true;
            } catch {
              return false;
            }
          },
        },
        confirm: async (info) => {
          const ok = await showConfirmModal({
            title: t('evolution.solidify.confirmTitle', '固化成工具'),
            message: t('evolution.solidify.confirmMessage', `将创建 ~/.pure/tools/${info.name}/TOOL.json\n\n名称：${info.name}\n描述：${info.description}\n命令：${info.exec}\n\n下次启动 pure 后，模型就能直接调用这个工具。`),
            okLabel: t('evolution.solidify.confirmOk', '固化'),
            cancelLabel: t('common.cancel', '取消'),
          });
          return ok;
        },
      });

      switch (outcome.kind) {
        case 'written':
          btn.textContent = `✅ 已创建 ${outcome.name}`;
          btn.classList.add('evo-solidify-done');
          break;
        case 'none':
          btn.textContent = '🤷 模型认为不适合做工具';
          break;
        case 'test_failed':
          btn.textContent = '❌ 试跑失败';
          btn.title = outcome.reason;
          break;
        case 'exists':
          btn.textContent = '⚠️ 已有同名工具';
          break;
        case 'cancelled':
          btn.textContent = original ?? '';
          break;
        default:
          btn.textContent = '❌ 失败';
          btn.title = (outcome as { reason?: string }).reason ?? '';
      }
    } catch (err) {
      btn.textContent = '❌ 出错';
      btn.title = err instanceof Error ? err.message : String(err);
    } finally {
      btn.removeAttribute('disabled');
    }
  }

  private async renderEvolutionDashboard(): Promise<void> {
    const now = Date.now();
    const read = await readGuiObservations();
    // The delegable role surface: built-ins + roles compiled from
    // ~/.pure/subagents/. Every slice below measures this, not a hardcoded list
    // of eight — otherwise a generated role's delegations land nowhere and 13.2's
    // trial-period verdict has nothing to read.
    const roleSurface = await loadDelegableRoleNames();
    const dashboard = buildEvolutionDashboard(read.records, { range: this.evolutionRange, now, roles: roleSurface });

    const windowEl = document.getElementById('evolution-window');
    if (windowEl) {
      windowEl.textContent = t('evolution.window')
        .replace('{days}', String(DASHBOARD_WINDOW_DAYS[this.evolutionRange]));
    }

    const totalsEl = document.getElementById('evolution-totals');
    if (totalsEl) totalsEl.innerHTML = renderTotals(dashboard);

    const chartsEl = document.getElementById('evolution-charts');
    if (chartsEl) chartsEl.innerHTML = renderTrendCards(dashboard);

    const errorsEl = document.getElementById('evolution-errors');
    if (errorsEl) errorsEl.innerHTML = renderErrorClusters(dashboard.errorClusters, now);

    const strategyTabsEl = document.getElementById('evolution-strategy-tabs');
    if (strategyTabsEl) strategyTabsEl.innerHTML = renderStrategyTabs(dashboard.strategy, this.evolutionStrategyDimension);

    // 13.3 part 3 — 哪些角色带 prompt overlay（读 ~/.pure/personas/），角色表里标出来。
    // 浏览器模式/无 Tauri 时是空集，不渲染徐章。
    let overlayRoles = new Set<string>();
    try {
      const core = await loadTauriCore();
      if (core) {
        const sources = await core.invoke<Array<{ file: string; text: string }>>('list_persona_overlays');
        const known = [...BUILT_IN_SUBAGENTS, ...CODING_AGENT_ROLES].map((d) => d.name);
        overlayRoles = new Set(compilePersonaOverlays(sources ?? [], known).overlays.keys());
      }
    } catch {
      overlayRoles = new Set();
    }

    const strategyEl = document.getElementById('evolution-strategy');
    if (strategyEl) strategyEl.innerHTML = renderStrategySection(dashboard.strategy, this.evolutionStrategyDimension, overlayRoles);

    // 前后半段的形态对照：同一窗口、同一份切片，说明两半段的任务结构是否可比。
    const shapesEl = document.getElementById('evolution-shapes');
    if (shapesEl) shapesEl.innerHTML = renderShapeTrendSection(dashboard.shapeEffects);

    // E1.4 角色建议：与趋势同一个观测切片（同一窗口、同一次读取），只建议不改配置。
    // 13.1：已应用过一键关闸的角色，卡上换成"已应用"说明，不再重复给按钮。
    const applied = collectAppliedAdvice(read.records);
    const appliedSkills = new Set(applied.filter((item) => item.kind === 'skill-gate').map((item) => item.target));
    const adviceEl = document.getElementById('evolution-advice');
    if (adviceEl) {
      // §13 边界表原文：总开关关着时「建议卡不再出」。这一节此前**从来没被隐藏过**
      // —— 卡片照样渲染、按钮照样可点，于是关着开关点一下会落一个 manifest，而
      // startRoleTrial 因同一开关拒绝写账，用户拿到一句「试用期记录没写成」，
      // 被指向一个完全错误的成因。门不存在，卡也不该在：与 evolution-drift 同一口径。
      const adviceOff = loadConfig()?.skills?.evolution !== true;
      const adviceSection = adviceEl.closest('.settings-section');
      const adviceTitle = adviceSection?.previousElementSibling;
      if (adviceSection) (adviceSection as HTMLElement).hidden = adviceOff;
      if (adviceTitle) (adviceTitle as HTMLElement).hidden = adviceOff;
      adviceEl.innerHTML = adviceOff
        ? ''
        : renderSubagentAdvice(scanSubagentAdvice(read.records, { now, roles: roleSurface }), now, appliedSkills);
    }

    // 13.1 已应用的建议：同一份记录的回看半边——"应用前"是落盘时的快照，
    // "应用后"由 postApplyStats 从其后的 agent_run 记录现算。
    const appliedEl = document.getElementById('evolution-applied');
    if (appliedEl) appliedEl.innerHTML = renderAppliedAdviceSection(applied, read.records, now);

    // 顶部人话摘要：把同一份观测切前后两半，直接说出「这段窗口里变了什么」。
    // 四个数据源（观测 / 经验库 / 应用账 / 角色试用账）各自可能失败：任一失败
    // 只少一条要点，整卡仍在——摘要正是给「看不懂数字块」的人看的，不能因为
    // 记忆库读失败就整段消失。
    const narrativeEl = document.getElementById('evolution-narrative');
    if (narrativeEl) {
      const windowStart = dashboard.windowStart;
      let experience: EvolutionExperienceSummary = { count: 0, latest: null };
      try {
        const items = buildExperienceItems(memoryStore.list(), now, loadConfig()?.evolution, 500)
          .filter((item) => item.entry.timestamp >= windowStart);
        experience = { count: items.length, latest: items[0]?.entry.content ?? null };
      } catch (err) {
        console.warn('[pure] evolution narrative: memory list failed:', err);
      }
      let promotedRoles: string[] = [];
      let archivedRoles: string[] = [];
      try {
        const generated = await loadGeneratedRoles();
        promotedRoles = generated
          .filter((entry) => entry.trial.status === 'promoted' && (entry.trial.decidedAt ?? 0) >= windowStart)
          .map((entry) => entry.def.name);
        archivedRoles = generated
          .filter((entry) => entry.trial.status === 'archived' && (entry.trial.archivedAt ?? entry.trial.decidedAt ?? 0) >= windowStart)
          .map((entry) => entry.def.name);
      } catch {
        // 浏览器模式没有生成角色目录；摘要少这两条即可。
      }
      narrativeEl.innerHTML = renderNarrative(buildEvolutionNarrative({
        dashboard,
        experience,
        appliedCount: applied.filter((item) => item.appliedAt >= windowStart).length,
        promotedRoles,
        archivedRoles,
      }));
    }

    // P0 棘轮 — 贡献漂移报警：同一观测切片上找"在场即翻车"的记忆/技能。
    // 只报警不删；进化总开关关闭时整段隐藏（该区块读的是进化自己的归因数据）。
    const driftEl = document.getElementById('evolution-drift');
    if (driftEl) {
      const driftSection = driftEl.closest('.settings-section');
      const driftTitle = driftSection?.previousElementSibling;
      const driftOff = loadConfig()?.skills?.evolution !== true;
      if (driftSection) (driftSection as HTMLElement).hidden = driftOff;
      if (driftTitle) (driftTitle as HTMLElement).hidden = driftOff;
      if (!driftOff) {
        driftEl.innerHTML = renderDriftAlerts(detectContributionDrift(read.records, { now }));
      }
    }

    // 记忆/技能贡献表：与棘轮淘汰、漂移报警同一份归因数据，页面只消费不重算。
    const contribEl = document.getElementById('evolution-contrib');
    if (contribEl) {
      const contribSection = contribEl.closest('.settings-section');
      const contribTitle = contribSection?.previousElementSibling;
      const contribOff = loadConfig()?.skills?.evolution !== true;
      if (contribSection) (contribSection as HTMLElement).hidden = contribOff;
      if (contribTitle) (contribTitle as HTMLElement).hidden = contribOff;
      if (!contribOff) contribEl.innerHTML = renderContributionSection(dashboard.contributions, now);
    }

    // T3 团队阵容：同一观测切片 + 每角色已入库 case 数（读 ~/.pure/roles/<role>/
    // 的文件名清单，浏览器模式为空 → 样本列全部显示 0 但派发数据照常）。
    const teamEl = document.getElementById('evolution-team');
    if (teamEl) {
      const caseCounts: Record<string, number> = {};
      try {
        const core = await loadTauriCore();
        if (core) {
          for (const role of roleSurface) {
            const cases = await core.invoke<Array<{ file: string }>>('list_role_cases', { role }).catch(() => [] as Array<{ file: string }>);
            if (cases.length > 0) caseCounts[role] = cases.length;
          }
        }
      } catch {
        // Browser mode: delegation data still renders; stock shows 0.
      }
      teamEl.innerHTML = renderTeamRosterSection(read.records, {
        now, caseCounts, roles: roleSurface,
        trialBadges: buildTrialBadges(await loadGeneratedRoles(), read.records, now),
      });
    }

    // B5 并行机会：同一观测切片，把「派了几支、实际同时跑了几支」摆出来。只读，
    // 不改判据——串行扇出/扇出超限要攒够数据才谈硬化。
    const parallelismEl = document.getElementById('evolution-parallelism');
    if (parallelismEl) {
      parallelismEl.innerHTML = renderParallelismSection(read.records, { now });
    }

    // T4 成本视图：同一观测切片，按 角色 × provider 聚合 T1 的委派 usage。
    const teamCostEl = document.getElementById('evolution-team-cost');
    if (teamCostEl) {
      teamCostEl.innerHTML = renderTeamCostSection(read.records, { now, roles: roleSurface });
    }

    const statsEl = document.getElementById('evolution-stats');
    if (statsEl) {
      statsEl.innerHTML = renderObservationStats(dashboard.observations, read, now);
    }

    // 13.4 停用门：被自动停用的生成工具。数据来自 ~/.pure/tools/<name>/ 的
    // 停用标记，由 `loadQuarantinedTools` 做一次**新鲜重扫**（刻意不共用装载面的
    // 进程级缓存——十秒前刚停用的工具必须立刻出现在屏上）。
    // 总开关关着时整节隐藏，与上面的 evolution-drift 同一口径：门不存在，卡也不该在。
    const evolutionOff = loadConfig()?.skills?.evolution !== true;
    const quarantineEl = document.getElementById('evolution-quarantine');
    if (quarantineEl) {
      const quarantineSection = quarantineEl.closest('.settings-section');
      const quarantineTitle = quarantineSection?.previousElementSibling;
      if (quarantineSection) (quarantineSection as HTMLElement).hidden = evolutionOff;
      if (quarantineTitle) (quarantineTitle as HTMLElement).hidden = evolutionOff;
      if (!evolutionOff) {
        try {
          quarantineEl.innerHTML = renderQuarantineSection(await loadQuarantinedTools(), now);
        } catch (err) {
          console.warn('[pure] quarantine list failed:', err);
          quarantineEl.innerHTML = `<div class="evo-empty">${escapeHtml(t('evolution.quarantine.unavailable', '读不到停用名单——重新进入本页再试。'))}</div>`;
        }
      }
    }

    // 13.2 归档：被自动停用的生成角色。数据来自同一个装载面（**含已归档的那些**
    // ——可委派面把它们排除在外，这一节正是它们唯一还能被看见、被恢复的地方）。
    // 与停用工具那一节同口径：总开关关着时整节隐藏（门不存在，卡也不该在）。
    const archivedEl = document.getElementById('evolution-roles-archived');
    if (archivedEl) {
      const archivedSection = archivedEl.closest('.settings-section');
      const archivedTitle = archivedSection?.previousElementSibling;
      if (archivedSection) (archivedSection as HTMLElement).hidden = evolutionOff;
      if (archivedTitle) (archivedTitle as HTMLElement).hidden = evolutionOff;
      if (!evolutionOff) {
        try {
          const generated = await loadGeneratedRoles();
          archivedEl.innerHTML = renderArchivedRolesSection(
            generated
              .filter((entry) => entry.trial.status === 'archived')
              .map((entry) => ({
                role: entry.def.name,
                reason: entry.trial.reason,
                archivedAt: entry.trial.archivedAt ?? entry.trial.decidedAt,
              })),
            now,
          );
        } catch (err) {
          console.warn('[pure] archived roles list failed:', err);
          archivedEl.innerHTML = `<div class="evo-empty">${escapeHtml(t('evolution.archivedRoles.unavailable', '读不到归档名单——重新进入本页再试。'))}</div>`;
        }
      }
    }

    // P1-2 回退护栏：被自动回退的角色 overlay。数据来自 personas 的 meta
    // （`loadRevertedOverlays` 做一次**新鲜重扫**——十秒前刚回退的必须立刻
    // 在屏上），恢复动作只是删 meta 的回退标记，装载侧随即回到 overlay 正文。
    // 与停用工具那一节同口径：总开关关着时整节隐藏（门不存在，卡也不该在）。
    const revertedEl = document.getElementById('evolution-overlays-reverted');
    if (revertedEl) {
      const revertedSection = revertedEl.closest('.settings-section');
      const revertedTitle = revertedSection?.previousElementSibling;
      if (revertedSection) (revertedSection as HTMLElement).hidden = evolutionOff;
      if (revertedTitle) (revertedTitle as HTMLElement).hidden = evolutionOff;
      if (!evolutionOff) {
        try {
          revertedEl.innerHTML = renderRevertedOverlaysSection(await loadRevertedOverlays(), now);
        } catch (err) {
          console.warn('[pure] reverted overlays list failed:', err);
          revertedEl.innerHTML = `<div class="evo-empty">${escapeHtml(t('evolution.overlayReverted.unavailable', '读不到回退名单——重新进入本页再试。'))}</div>`;
        }
      }
    }

    // 发布口径的基线成绩：数据是随发布提交进仓库的快照（不读盘、不依赖
    // Tauri），所以浏览器模式与桌面版看到的是同一份记录。
    const baselineEl = document.getElementById('evolution-baseline');
    if (baselineEl) baselineEl.innerHTML = renderBaselineSection(BASELINE_SNAPSHOT);

    // 逐版趋势：历史点随每次 eval:snapshot 追加，单点只陈述而不画趋势线。
    const baselineTrendEl = document.getElementById('evolution-baseline-trend');
    const trends = buildBaselineTrends(BASELINE_HISTORY);
    if (baselineTrendEl) baselineTrendEl.innerHTML = renderBaselineTrendSection(trends);

    // 能力回归：同一套题的前后两次对照，旧能力坏掉就报警（不靠当前窗口猜）。
    const regressionEl = document.getElementById('evolution-regression');
    if (regressionEl) regressionEl.innerHTML = renderCapabilityRegressionSection(detectCapabilityRegressions(trends));

    const experienceEl = document.getElementById('evolution-experience');
    const cappedEl = document.getElementById('evolution-experience-capped');
    if (!experienceEl) return;
    // 记忆功能关着时，这里和记忆页同一口径：不列卡片，只说清为什么空。
    const cfg = loadConfig() ?? defaults();
    if (!(cfg.skills?.memory ?? true)) {
      experienceEl.innerHTML = `<div class="evo-empty">${escapeHtml(t('memory.disabled'))}</div>`;
      if (cappedEl) cappedEl.hidden = true;
      return;
    }
    let entries: MemoryEntry[] = [];
    try {
      entries = memoryStore.list();
    } catch (err) {
      console.error('[pure] evolution dashboard memory list failed:', err);
    }
    const items = buildExperienceItems(entries, now, cfg.evolution);
    experienceEl.innerHTML = renderExperienceList(items, now);
    if (cappedEl) {
      cappedEl.textContent = t('evolution.experience.capped').replace('{n}', String(MAX_EXPERIENCE_ROWS));
      cappedEl.hidden = items.length < MAX_EXPERIENCE_ROWS;
    }
  }

  // ── Memory export / import（导出/导入，迁移到新机器）──

  /** 导出记忆库：JSON（完整字段 + 实时健康分/生命周期）或 Markdown（报告）。
   *  空库提示而非导出空文件。保存走与 stats 导出相同的 Tauri save_file /
   *  browser fallback 流程。 */
  private async exportMemoryLibrary(format: 'json' | 'markdown'): Promise<void> {
    try {
      const entries = memoryStore.list();
      if (entries.length === 0) {
        this.toast(t('memory.transfer.empty'));
        return;
      }
      const cfg = (loadConfig() ?? defaults()).evolution;
      const stamp = new Date().toISOString().slice(0, 10);
      if (format === 'json') {
        const content = buildMemoryExportJson(entries, cfg);
        const savedTo = await this.saveTextFile(content, `pure-memories-${stamp}.json`, 'json');
        if (savedTo) showToastHtml(buildExportSavedToast(savedTo));
      } else {
        const content = buildMemoryExportMarkdown(entries, cfg);
        const savedTo = await this.saveTextFile(content, `pure-memories-${stamp}.md`, 'md');
        if (savedTo) showToastHtml(buildExportSavedToast(savedTo));
      }
    } catch (err) {
      console.error('[pure] memory export failed:', err);
      this.toast(t('memory.transfer.exportFailed'));
    }
  }

  /** 导入记忆库：读取 JSON 文件 → 解析校验 → 去重写入 → 刷新仪表盘。 */
  private async importMemoryLibrary(file: File): Promise<void> {
    try {
      const text = await file.text();
      const entries = parseMemoryImport(text);
      if (entries.length === 0) {
        this.toast(t('memory.transfer.noEntries'));
        return;
      }
      const { imported, skipped } = await memoryStore.importEntries(entries);
      this.toast(t('memory.transfer.imported')
        .replace('{n}', String(imported))
        .replace('{m}', String(skipped)));
      this.renderMemoryDashboard();
    } catch (err) {
      console.error('[pure] memory import failed:', err);
      const msg = (err as Error)?.message;
      this.toast(msg === 'unsupported-envelope'
        ? t('memory.transfer.invalidEnvelope')
        : msg === 'unsupported-version'
          ? t('memory.transfer.invalidVersion')
          : msg === 'storage-full'
            ? t('memory.transfer.storageFull')
            : t('memory.transfer.invalidFile'));
    }
  }

  /** 通过原生保存对话框写出文本（Tauri：plugin-dialog save + save_file
   *  invoke；browser：File System Access API → download anchor 回退）。
   *  返回保存路径；取消返回 null。镜像 main.ts 的 stats 导出流程。 */
  private async saveTextFile(content: string, filename: string, ext: string): Promise<string | null> {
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
        const mime = ext === 'json' ? 'application/json' : 'text/markdown';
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

  // ── Custom providers ──

  /**
   * (Re)render the user-defined provider cards into the grid. Called on every
   * settings open and after add/delete so the grid mirrors the persisted list.
   */
  private gatherProviderModels(): Record<string, string[]> {
    const cfg = loadConfig() ?? defaults();
    const result = normalizeProviderModels(cfg.providerModels);
    // The open panel's rows are the live source for the editing provider;
    // carry every other provider's library through untouched.
    const editing = this.editingProvider || '';
    if (editing && !customProviderFor(cfg.customProviders ?? [], editing)) {
      const rows = this.readModelRowsFromDom();
      if (rows.models.length > 0) result[editing] = rows.models;
    }
    return result;
  }

  private gatherProviderModelNames(): Record<string, Record<string, string>> {
    const prev = (loadConfig() ?? defaults()).providerModelNames ?? {};
    const out: Record<string, Record<string, string>> = { ...prev };
    const editing = this.editingProvider || '';
    if (editing && !customProviderFor((loadConfig() ?? defaults()).customProviders ?? [], editing)) {
      out[editing] = this.readModelRowsFromDom().names;
    }
    return out;
  }

  /** Carry the custom-provider list through, applying the expanded panel's
   *  live edits (no panel open = unchanged list). */
  private gatherCustomProviders(): PureConfig['customProviders'] {
    const prev = (loadConfig() ?? defaults()).customProviders ?? [];
    const list = prev.map(p => ({ ...p }));
    const provider = this.editingProvider || '';
    const idx = list.findIndex(p => p.id === provider);
    if (idx < 0) return list;
    const entry = { ...list[idx] };
    const name = (document.getElementById('cfg-custom-name-edit') as HTMLInputElement | null)?.value.trim();
    const baseURL = (document.getElementById('cfg-baseurl') as HTMLInputElement | null)?.value.trim().replace(/([^:])\/+$/, '$1') ?? '';
    const model = (document.getElementById('cfg-model') as HTMLInputElement | null)?.value.trim() ?? '';
    if (name) entry.name = name;
    if (baseURL) entry.baseURL = baseURL;
    // 模型库由下方行列表管理（每行：模型 ID + 可选名称 + 默认圆点）；这里
    // 直接读取行输入框，击键即生效。默认模型 = 行列表圆点（否则回退旧默认
    // 或列表首项），名称同步进 modelNames。
    const rows = this.readModelRowsFromDom();
    if (rows.models.length > 0) {
      entry.models = rows.models;
      entry.modelNames = rows.names;
      entry.modelBudgets = rows.budgets;
      // #cfg-model 是渲染时的旧值快照：重命名默认模型后它仍指向旧 ID，
      // 不能再拿它覆盖行列表给出的默认值，否则旧 ID 会被当默认模型复活。
      entry.defaultModel = rows.defaultModel
        || (model && rows.models.includes(model) ? model : '')
        || (rows.models.includes(entry.defaultModel) ? entry.defaultModel : '')
        || rows.models[0] || '';
    } else {
      if (model) entry.defaultModel = model;
      else if (!entry.models.includes(entry.defaultModel)) entry.defaultModel = entry.models[0] ?? '';
    }
    // 文生图开关 + 图片模型名（仅自定义供应商表单里存在这些字段）。
    const imageGenToggle = document.getElementById('cfg-imagegen') as HTMLInputElement | null;
    const imageGenModel = (document.getElementById('cfg-imagegen-model') as HTMLInputElement | null)?.value.trim();
    entry.imageGen = imageGenToggle?.checked === true;
    if (imageGenModel) entry.imageGenModel = imageGenModel;
    else delete entry.imageGenModel;
    // Wire protocol: 'auto' removes the field so URL detection stays in effect.
    const protocol = (document.getElementById('cfg-protocol') as HTMLSelectElement | null)?.value as LLMProtocol | undefined;
    if (protocol && protocol !== 'auto') entry.protocol = protocol;
    else delete entry.protocol;
    // 额外请求体：格式不合法时不改写已存值，也不让半截 JSON 落盘。
    const extraBodyField = document.getElementById('cfg-extra-body') as HTMLTextAreaElement | null;
    const parsedExtra = extraBodyField ? parseExtraBodyJson(extraBodyField.value) : null;
    if (parsedExtra && !parsedExtra.ok) {
      this.showExtraBodyError();
    } else {
      this.clearExtraBodyError();
      if (parsedExtra?.ok) {
        if (parsedExtra.value) entry.extraBody = parsedExtra.value;
        else delete entry.extraBody;
      }
    }
    // Raw key from the field; autoSave() scrubs/redirects it per platform.
    entry.apiKey = (document.getElementById('cfg-apikey') as HTMLInputElement | null)?.value.trim() ?? '';
    // API Key 要求：选「无需 Key」= keyRequired=false；选「需要 Key」= 删字段
    // （缺省，本地预设/loopback 由判据兜底）。
    if (this.isKeyRequirementOptionalSelected()) entry.keyRequired = false;
    else delete entry.keyRequired;
    list[idx] = entry;
    return list;
  }

  /** 当前面板的 API Key 要求选择：true = 无需 Key（keyRequired=false）。 */
  private isKeyRequirementOptionalSelected(): boolean {
    const radio = document.querySelector<HTMLInputElement>('input[name="cfg-keyreq"][value="optional"]');
    return radio?.checked === true;
  }

  /**
   * Collect name / Base URL overrides for the BUILT-IN provider currently
   * being edited (custom providers own those fields on their entry, so they
   * never appear in this map). An empty input clears the override and the
   * registry default takes over again. API keys are handled separately in
   * autoSave() (Rust secrets on desktop) and are carried through untouched.
   */
  private gatherProviderOverrides(): PureConfig['providerOverrides'] {
    const prev = (loadConfig() ?? defaults()).providerOverrides ?? {};
    const out: PureConfig['providerOverrides'] = { ...prev };
    const editing = this.editingProvider || '';
    if (!editing || customProviderFor((loadConfig() ?? defaults()).customProviders ?? [], editing)) {
      return out;
    }
    const name = (document.getElementById('cfg-custom-name-edit') as HTMLInputElement | null)?.value.trim() || '';
    const baseURL = (document.getElementById('cfg-baseurl') as HTMLInputElement | null)?.value.trim().replace(/([^:])\/+$/, '$1') ?? '';
    const protocol = (document.getElementById('cfg-protocol') as HTMLSelectElement | null)?.value as LLMProtocol | undefined;
    const next = { ...(prev[editing] ?? {}) };
    const rows = this.readModelRowsFromDom();
    if (rows.models.length > 0) next.modelBudgets = rows.budgets;
    else delete next.modelBudgets;
    if (name) next.name = name; else delete next.name;
    if (baseURL) next.baseURL = baseURL; else delete next.baseURL;
    // Wire protocol: 'auto' clears the override so URL detection takes over.
    if (protocol && protocol !== 'auto') next.protocol = protocol; else delete next.protocol;
    // API Key 要求（与 custom 表单同款两段式选择）。
    if (this.isKeyRequirementOptionalSelected()) next.keyRequired = false;
    else delete next.keyRequired;
    out[editing] = next;
    return out;
  }

  /**
   * 用户自定义 chip：一键生成一张空白自定义供应商卡片（默认名，暂无地址），
   * 并打开它的配置卡 —— 名称 + Base URL 在下方填写。卡片不会自动启用；
   * 配置完成后用户点击卡片（或"启用此供应商"）才成为活动大模型。
   */
  private addBlankCustomProvider(): void {
    const prev = loadConfig() ?? defaults();
    const customs = [...(prev.customProviders ?? [])];
    // 幂等：已有未配置的空白卡片（默认名 + 无地址）就直接选中它，重复点击不新建。
    const existing = customs.find(p => !p.baseURL && p.name === t('llm.custom.defaultName'));
    let id: string;
    if (existing) {
      id = existing.id;
    } else {
      id = nextCustomProviderId(customs);
      const entry: CustomProvider = {
        id,
        name: t('llm.custom.defaultName'),
        baseURL: '',
        models: [],
        defaultModel: '',
        apiKey: '',
        hasApiKey: false,
      };
      customs.push(entry);
    }
    // The provider only enters service once the user picks one of its models
    // from the default-model bar — the blank card just opens for editing.
    const cfg: PureConfig = { ...prev, customProviders: customs };
    persistConfig(cfg);
    invalidateConfigCache();
    this.editingProvider = id;
    this.renderProviderGrid();
    this.toast(t('llm.custom.addedBlank'));
    document.getElementById('cfg-custom-name-edit')?.focus();
  }

  /** Fetch model list from the form's base URL via /v1/models (OpenAI-compatible
   * standard). Fills the models input on success; toasts any error. */
  /** Fetch the model list from the config card's Base URL via /v1/models
   * (OpenAI-compatible standard). Fills the model field with the first model
   * and persists the full list into the custom provider entry. */
  private async fetchProviderModels(): Promise<void> {
    const baseURL = (document.getElementById('cfg-baseurl') as HTMLInputElement)?.value.trim();
    const apiKey = (document.getElementById('cfg-apikey') as HTMLInputElement)?.value.trim();
    if (!baseURL) {
      this.toast(t('llm.custom.fetchNoURL'));
      return;
    }
    const btn = document.getElementById('cfg-fetch-models-btn') as HTMLButtonElement | null;
    if (btn) btn.disabled = true;
    try {
      // Normalize: strip trailing slash, then try /v1/models first (the
      // OpenAI-compatible standard); fall back to just /models for servers
      // that serve the list at a different path.
      const normalized = baseURL.replace(/([^:])\/+$/, '$1');
      const candidates = normalized.endsWith('/v1')
        ? [normalized + '/models', normalized.replace(/\/v1$/, '') + '/models']
        : [normalized + '/models', normalized.replace(/\/v1\/?.*$/, '') + '/v1/models'];
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
      interface ModelsResponse { data?: Array<{ id: string }>; models?: Array<{ name: string }> }
      let data: ModelsResponse | null = null;
      for (const url of candidates) {
        try {
          const res = await fetch(url, { headers, signal: abortSignal(8000) });
          if (!res.ok) continue;
          data = await res.json() as ModelsResponse;
          if (data && ((Array.isArray(data.data) && data.data.length > 0) || (Array.isArray(data.models) && data.models.length > 0))) break;
          data = null;
        } catch { /* try next candidate */ }
      }
      if (!data) throw new Error('all endpoints returned empty or failed');
      const ids: string[] = [];
      if (Array.isArray(data.data)) ids.push(...data.data.map((m) => m.id));
      if (Array.isArray(data.models)) ids.push(...data.models.map((m) => m.name));
      if (ids.length === 0) throw new Error('no models in response');
      // Replace the library, but keep the current default when the endpoint
      // still returns it. Only an invalid or missing default falls back to the
      // first fetched model.
      const modelInput = document.getElementById('cfg-model') as HTMLInputElement | null;
      const provider = this.editingProvider || '';
      const prev = loadConfig() ?? defaults();
      const entry = (prev.customProviders ?? []).find(p => p.id === provider);
      const fetchedModels = uniqueModels(ids.slice(0, 30));
      if (fetchedModels.length === 0) throw new Error('no valid models in response');
      const existingDefault = entry?.defaultModel?.trim() || '';
      const nextDefault = fetchedModels.includes(existingDefault) ? existingDefault : fetchedModels[0];
      if (modelInput) modelInput.value = nextDefault;
      if (entry) {
        entry.models = fetchedModels;
        entry.defaultModel = nextDefault;
        const cfg: PureConfig = { ...prev, customProviders: [...(prev.customProviders ?? [])] };
        persistConfig(cfg);
        invalidateConfigCache();
        this.renderProviderGrid();
      }
      this.renderModelList(provider);
      this.autoSave();
      this.toast(t('llm.custom.fetchOk').replace('{n}', String(fetchedModels.length)));
    } catch (err) {
      console.warn('[pure] fetch models failed:', err);
      this.toast(t('llm.custom.fetchFail') + '：' + ((err as Error)?.message || ''));
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // ── Multi-model editor: editable rows (id + optional name), min 2 rows ──

  /** Read the current model rows straight from the DOM: the inputs are the
   *  source of truth while the panel is open, so typing a new id (or renaming
   *  an existing one) is picked up by the debounced autosave without a
   *  re-render racing the caret. Rows with an empty id are add-slots. */
  private readModelRowsFromDom(): {
    models: string[];
    names: Record<string, string>;
    budgets: Record<string, { reasoningEffort?: ReasoningEffortSetting }>;
    defaultModel: string;
  } {
    const list = document.getElementById('cfg-model-list');
    const rows = list ? [...list.querySelectorAll<HTMLElement>('.llm-model-row')] : [];
    const models: string[] = [];
    const names: Record<string, string> = {};
    const budgets: Record<string, { reasoningEffort?: ReasoningEffortSetting }> = {};
    let defaultModel = '';
    for (const row of rows) {
      const idInput = row.querySelector<HTMLInputElement>('.llm-model-row-id');
      const nameInput = row.querySelector<HTMLInputElement>('.llm-model-row-name');
      const reasoningSelect = row.querySelector<HTMLSelectElement>('.llm-model-row-reasoning');
      const radio = row.querySelector<HTMLInputElement>('.llm-model-row-radio');
      const id = (idInput?.value ?? '').trim();
      if (!id) continue;
      if (!models.includes(id)) models.push(id);
      const name = (nameInput?.value ?? '').trim();
      if (name) names[id] = name;
      // 输入/输出 token 上限由模型能力清单与端点探测自动给出（2026-12-15：
      // 取消 UI 手填，避免旧的手填值继续覆盖最优默认值）；这里只保留推理强度。
      // '' = 自动 (the 2026+ name pattern decides) — nothing to persist.
      const reasoningEffort = (reasoningSelect?.value ?? '') as ReasoningEffortSetting | '';
      if (reasoningEffort) budgets[id] = { reasoningEffort };
      if (radio?.checked) defaultModel = id;
    }
    return { models, names, budgets, defaultModel };
  }

  private renderModelList(provider: string): void {
    const list = document.getElementById('cfg-model-list');
    if (!list) return;
    const cfg = loadConfig() ?? defaults();
    const custom = customProviderFor(cfg.customProviders ?? [], provider);
    const models = modelListForProvider(cfg, provider);
    const names = custom?.modelNames ?? cfg.providerModelNames?.[provider] ?? {};
    const override = providerOverrideFor(cfg.providerOverrides, provider);
    const budgets = custom?.modelBudgets ?? override?.modelBudgets ?? {};
    const defaultModel = custom?.defaultModel
      || (provider === cfg.provider ? cfg.model.trim() : cfg.providerModels?.[provider]?.[0])
      || models[0]
      || '';

    // 渲染真实的模型行，不为“凑两行”自动补空槽（2026-11-21 用户反馈：
    // 火山引擎有两行模型，删掉一行后列表仍显示一行空输入框、toast 却说已
    // 删除——补位空行把删除效果吃掉了）。空库才给一行空白入口；要加模型
    // 走「添加模型」按钮。
    const rows = models.length > 0 ? models : [''];
    const hidden = document.getElementById('cfg-model') as HTMLInputElement | null;
    if (hidden) hidden.value = defaultModel;
    list.hidden = false;
    list.innerHTML = rows.map((model, i) => this.modelRowHtml(model, i, defaultModel, models.length, names, budgets)).join('');
    enhanceAppSelects(list);
    applyTranslations();
  }

  /** One editable model row: radio (set default) + id input + optional name
   *  input + reasoning-effort select + a remove × button. An empty id is an
   *  add-slot (no × button). Token limits are NOT editable: they follow the
   *  model capability manifest / endpoint probe automatically. */
  private modelRowHtml(
    model: string,
    i: number,
    defaultModel: string,
    modelCount: number,
    names: Record<string, string>,
    budgets: Record<string, { reasoningEffort?: ReasoningEffortSetting }>,
  ): string {
    const isDefault = !!model && model === defaultModel;
    const canRemove = !!model && modelCount > 1;
    const budget = model ? budgets[model] ?? {} : {};
    // Reasoning effort lives on the MODEL row:
    // '' (auto) → the 2026+ pattern decides then medium; a concrete level
    // forces it; 'off' never sends the parameter.
    const reasoning = (model ? budget.reasoningEffort ?? '' : '') as ReasoningEffortSetting | '';
    const reasoningTitle = t('llm.model.reasoning.title');
    const reasoningOption = (value: ReasoningEffortSetting | '', label: string): string =>
      `<option value="${value}" ${reasoning === value ? 'selected' : ''}>${escapeHtml(label)}</option>`;
    return `<div class="llm-model-row${isDefault ? ' llm-model-row-default' : ''}" data-row="${i}">
      <input type="radio" name="cfg-model-default" class="llm-model-row-radio" data-radio-row="${i}" ${isDefault ? 'checked' : ''} title="${t('llm.model.setDefault')}" aria-label="${t('llm.model.setDefault')}" />
      <input class="setting-input llm-model-row-id" data-row-id="${i}" type="text" value="${escapeHtml(model)}" placeholder="${t('llm.model.idPlaceholder')}" autocomplete="off" />
      <input class="setting-input llm-model-row-name" data-row-name="${i}" type="text" value="${escapeHtml(model ? (names[model] ?? '') : '')}" placeholder="${t('llm.model.namePlaceholder')}" autocomplete="off" />
      <select class="setting-select llm-model-row-reasoning" data-row-reasoning="${i}" title="${reasoningTitle}" aria-label="${reasoningTitle}">
        ${reasoningOption('', t('llm.model.reasoning.auto'))}
        ${reasoningOption('low', t('llm.model.reasoning.low'))}
        ${reasoningOption('medium', t('llm.model.reasoning.medium'))}
        ${reasoningOption('high', t('llm.model.reasoning.high'))}
        ${reasoningOption('off', t('llm.model.reasoning.off'))}
      </select>
      ${canRemove ? `<button type="button" class="llm-model-row-remove" data-remove-row="${i}" title="${t('llm.custom.removeModel')}" aria-label="${t('llm.custom.removeModel')}">×</button>` : ''}
    </div>`;
  }

  /** Commit the current row edits: id/name inputs → models + names, radio →
   *  default. Re-renders so rows re-sync with what was just saved. The toast
   *  only fires when the default model actually moved (Enter-to-add or a
   *  rename should not claim a default change). */
  private commitModelRows(): void {
    const provider = this.editingProvider || '';
    if (!provider) return;
    const { models, names, defaultModel } = this.readModelRowsFromDom();
    const prev = loadConfig() ?? defaults();
    const custom = customProviderFor(prev.customProviders ?? [], provider);
    const oldDefault = custom?.defaultModel
      || (provider === prev.provider ? prev.model.trim() : '')
      || '';
    const fallbackDefault = oldDefault || models[0] || '';
    const nextDefault = defaultModel || (models.includes(fallbackDefault) ? fallbackDefault : (models[0] ?? ''));
    let cfg: PureConfig;
    if (custom) {
      const entry = { ...custom, models, modelNames: names, defaultModel: nextDefault };
      cfg = { ...prev, customProviders: (prev.customProviders ?? []).map(p => p.id === provider ? entry : p) };
    } else {
      cfg = { ...prev, providerModels: { ...normalizeProviderModels(prev.providerModels), [provider]: models }, providerModelNames: { ...(prev.providerModelNames ?? {}), [provider]: names } };
      if (provider === prev.provider) cfg.model = nextDefault;
    }
    persistConfig(cfg);
    invalidateConfigCache();
    const hidden = document.getElementById('cfg-model') as HTMLInputElement | null;
    if (hidden) hidden.value = nextDefault;
    const defaultMoved = oldDefault !== nextDefault && !!nextDefault;
    this.renderModelList(provider);
    this.renderDefaultBar();
    if (defaultMoved) this.toast(t('llm.custom.defaultChanged').replace('{m}', nextDefault));
  }

  // ── 自定义供应商 ID 编辑与唯一性校验 ──

  /** 当前输入值对应的校验错误（null = 可保存）。 */
  private providerIdValidationError(raw: string): 'empty' | 'duplicate' | 'invalid' | null {
    const cfg = loadConfig() ?? defaults();
    const result = validateCustomProviderId(raw, cfg.customProviders ?? [], this.editingProvider ?? undefined);
    return result.ok ? null : result.reason;
  }

  /** 把校验结果画到 ID 输入框与行内错误提示上。 */
  private renderProviderIdError(error: 'empty' | 'duplicate' | 'invalid' | null): void {
    const input = document.getElementById('cfg-provider-id') as HTMLInputElement | null;
    const errorEl = document.getElementById('cfg-provider-id-error');
    input?.classList.toggle('llm-id-invalid', !!error);
    input?.setAttribute('aria-invalid', error ? 'true' : 'false');
    if (errorEl) {
      errorEl.hidden = !error;
      errorEl.textContent = error === 'empty'
        ? t('llm.panel.id.error.empty')
        : error === 'duplicate'
          ? t('llm.panel.id.error.duplicate')
          : error === 'invalid'
            ? t('llm.panel.id.error.invalid')
            : '';
    }
  }

  private validateProviderIdInput(input: HTMLInputElement): void {
    this.renderProviderIdError(this.providerIdValidationError(input.value));
  }

  /** 提交编辑后的供应商 ID：校验通过才落盘并迁移所有引用；非法时保留旧配置。 */
  private commitProviderIdChange(raw: string): void {
    const oldId = this.editingProvider || '';
    const cfg = loadConfig() ?? defaults();
    const entry = customProviderFor(cfg.customProviders ?? [], oldId);
    if (!entry || providerDef(oldId)) return;
    const result = validateCustomProviderId(raw, cfg.customProviders ?? [], oldId);
    if (!result.ok) {
      this.renderProviderIdError(result.reason);
      return;
    }
    if (result.id === oldId) {
      const input = document.getElementById('cfg-provider-id') as HTMLInputElement | null;
      if (input) input.value = oldId;
      this.renderProviderIdError(null);
      return;
    }
    // 先把其他字段的防抖保存冲刷到旧 ID 名下，再改名。
    this.flushAutoSave();
    this.renameCustomProvider(oldId, result.id);
  }

  /** 自定义供应商改名：更新条目 id，并同步活跃供应商、代理直连、探测缓存与密钥槽。 */
  private renameCustomProvider(oldId: string, newId: string): void {
    const prev = loadConfig() ?? defaults();
    const entry = customProviderFor(prev.customProviders ?? [], oldId);
    if (!entry) return;
    const customProviders = (prev.customProviders ?? []).map(p => p.id === oldId ? { ...p, id: newId } : p);
    const capabilityProbes = prev.capabilityProbes
      ? Object.fromEntries(Object.entries(prev.capabilityProbes).map(([key, value]) => [
          key.startsWith(`${oldId}::`) ? `${newId}${key.slice(oldId.length)}` : key,
          value,
        ]))
      : undefined;
    const bypassProviders = prev.proxy?.bypassProviders?.map(id => id === oldId ? newId : id);
    const providerModels = { ...(prev.providerModels ?? {}) };
    if (providerModels[oldId]) {
      providerModels[newId] = providerModels[oldId];
      delete providerModels[oldId];
    }
    const providerModelNames = { ...(prev.providerModelNames ?? {}) };
    if (providerModelNames[oldId]) {
      providerModelNames[newId] = providerModelNames[oldId];
      delete providerModelNames[oldId];
    }
    const next: PureConfig = {
      ...prev,
      customProviders,
      provider: prev.provider === oldId ? newId : prev.provider,
      providerModels,
      providerModelNames,
      ...(capabilityProbes ? { capabilityProbes } : {}),
      ...(bypassProviders ? { proxy: { ...prev.proxy, bypassProviders } } : {}),
    };
    persistConfig(next);
    invalidateConfigCache();
    if (isTauriRuntime() && entry.hasApiKey) {
      // 搬迁失败不能静默：配置已改名、新 ID 下没有 key 时用户会以为 Key 丢了，
      // 实际只是槽还没搬；明确提示去重新填一次，旧槽里的 key 也保留在原处。
      void renameCustomSecretInRust(oldId, newId).then((moved) => {
        if (!moved) this.toast(t('llm.panel.id.secretMigrationFailed'));
      });
    }
    this.editingProvider = newId;
    // 当前面板原地更新引用，不重绘整张网格（避免丢掉正在操作的表单焦点）。
    const panel = document.querySelector<HTMLElement>('.llm-provider-panel');
    if (panel) panel.dataset.provider = newId;
    const copyBtn = document.getElementById('cfg-copy-provider-id') as HTMLButtonElement | null;
    if (copyBtn) copyBtn.dataset.copyProviderId = newId;
    const input = document.getElementById('cfg-provider-id') as HTMLInputElement | null;
    if (input) input.value = newId;
    this.renderProviderIdError(null);
    this.renderDefaultBar();
    this.toast(t('llm.panel.id.renamed').replace('{id}', newId));
  }

  /** 全部删除: keep only the default model, drop the rest (rows re-render). */
  private clearModels(): void {
    const provider = this.editingProvider || '';
    const prev = loadConfig() ?? defaults();
    const custom = customProviderFor(prev.customProviders ?? [], provider);
    const models = modelListForProvider(prev, provider);
    if (models.length <= 1) return;
    const keep = custom?.defaultModel?.trim()
      || (provider === prev.provider ? prev.model.trim() : '')
      || models[0];
    let cfg: PureConfig;
    if (custom) {
      const nextEntry = { ...custom, models: [keep], defaultModel: keep };
      cfg = { ...prev, customProviders: (prev.customProviders ?? []).map(p => p.id === provider ? nextEntry : p) };
    } else {
      cfg = { ...prev, providerModels: { ...normalizeProviderModels(prev.providerModels), [provider]: [keep] } };
      if (provider === prev.provider) cfg.model = keep;
    }
    persistConfig(cfg);
    invalidateConfigCache();
    const modelEl = document.getElementById('cfg-model') as HTMLInputElement | null;
    if (modelEl) modelEl.value = keep;
    this.renderModelList(provider);
    this.autoSave();
    this.toast(t('llm.custom.clearModelsDone'));
  }

  /** ＋ 添加模型: commit any pending row edits, then append a fresh add-slot
   *  row and focus its id input so a new model can be typed immediately. */
  private addModelRow(): void {
    const provider = this.editingProvider || '';
    if (!provider) return;
    this.commitModelRows();
    const list = document.getElementById('cfg-model-list');
    if (!list) return;
    // 末尾已有空白行就聚焦它（空库渲染的一行空白入口），不再叠出第二行。
    const lastId = list.querySelector<HTMLInputElement>('.llm-model-row:last-child .llm-model-row-id');
    if (lastId && !lastId.value.trim()) {
      lastId.focus();
      return;
    }
    const index = list.querySelectorAll('.llm-model-row').length;
    const row = document.createElement('div');
    row.className = 'llm-model-row';
    row.dataset.row = String(index);
    row.innerHTML = this.modelRowHtml('', index, '', 0, {}, {});
    list.appendChild(row);
    applyTranslations();
    row.querySelector<HTMLInputElement>('.llm-model-row-id')?.focus();
  }

  /** Remove the model in DOM row `index`; rows re-render after the commit. */
  private removeModelRow(index: number): void {
    const provider = this.editingProvider || '';
    const rows = this.readModelRowsFromDom();
    const model = rows.models[index];
    if (!model) return;
    const prev = loadConfig() ?? defaults();
    const custom = customProviderFor(prev.customProviders ?? [], provider);
    if (rows.models.length <= 1) return;
    const remaining = rows.models.filter((_, i) => i !== index);
    const names = { ...rows.names };
    delete names[model];
    const currentDefault = custom?.defaultModel || (provider === prev.provider ? prev.model.trim() : '') || rows.models[0];
    const defaultModel = currentDefault === model ? remaining[0] : currentDefault;
    let cfg: PureConfig;
    if (custom) {
      const nextEntry = { ...custom, models: remaining, modelNames: names, defaultModel };
      cfg = { ...prev, customProviders: (prev.customProviders ?? []).map(p => p.id === provider ? nextEntry : p) };
    } else {
      cfg = { ...prev, providerModels: { ...normalizeProviderModels(prev.providerModels), [provider]: remaining }, providerModelNames: { ...(prev.providerModelNames ?? {}), [provider]: names } };
      if (provider === prev.provider) cfg.model = defaultModel;
    }
    persistConfig(cfg);
    invalidateConfigCache();
    const modelEl = document.getElementById('cfg-model') as HTMLInputElement | null;
    if (modelEl) modelEl.value = defaultModel;
    this.renderModelList(provider);
    this.autoSave();
    this.toast(t('llm.custom.removedModel').replace('{m}', model));
  }

  /** Resolve a quick-preset chip by slug (openai / openrouter / nvidia / ollama). */
  private customPresetFor(id: string): CustomProvider | undefined {
    switch (id) {
      case OPENAI_PRESET.id: return OPENAI_PRESET;
      case OPENROUTER_PRESET.id: return OPENROUTER_PRESET;
      case NVIDIA_PRESET.id: return NVIDIA_PRESET;
      case OLLAMA_PRESET.id: return OLLAMA_PRESET;
      default: return undefined;
    }
  }

  /**
   * Add a quick-preset entry (idempotent) and open its expanded panel. The
   * provider only enters service when the user picks one of its models from
   * the default-model bar.
   */
  private addCustomPreset(preset: CustomProvider): void {
    const prev = loadConfig() ?? defaults();
    const customs = [...(prev.customProviders ?? [])];
    if (!customs.some(p => p.id === preset.id)) {
      customs.push({ ...preset });
    }
    const cfg: PureConfig = { ...prev, customProviders: customs };
    persistConfig(cfg);
    invalidateConfigCache();
    this.editingProvider = preset.id;
    this.renderProviderGrid();
    this.toast(t('llm.custom.addedConfig').replace('{name}', preset.name));
  }

  /** 按 id 删除供应商卡片：自定义条目从 customProviders 移除，内置供应商记入
   *  hiddenProviders 隐藏（配置、模型库与已存密钥一并清理）。若删除的是当前
   *  选中的供应商，回退到下一个可见供应商；否则保持当前选择。 */
  private removeProvider(id: string): void {
    const prev = loadConfig() ?? defaults();
    const removed = customProviderFor(prev.customProviders ?? [], id);
    const builtin = providerDef(id);
    if (!removed && !builtin) return;
    const override = providerOverrideFor(prev.providerOverrides, id);
    const hasStoredSecret = removed?.hasApiKey === true || override?.hasApiKey === true
      || (prev.provider === id && prev.hasApiKey === true);
    if (isTauriRuntime() && hasStoredSecret) {
      void revokeCustomSecretFromRust(id);
    }
    const wasSelected = prev.provider === id;
    const remainingCustoms = removed
      ? (prev.customProviders ?? []).filter(p => p.id !== id)
      : (prev.customProviders ?? []);
    const hiddenProviders = builtin
      ? [...new Set([...(prev.hiddenProviders ?? []), id])]
      : [...(prev.hiddenProviders ?? [])];
    const providerOverrides = { ...(prev.providerOverrides ?? {}) };
    delete providerOverrides[id];
    const providerModels = { ...(prev.providerModels ?? {}) };
    delete providerModels[id];
    const providerModelNames = { ...(prev.providerModelNames ?? {}) };
    delete providerModelNames[id];
    const hiddenAfter = new Set(hiddenProviders);
    const fallbackProvider = wasSelected
      ? ([...PROVIDERS.map(p => p.id), ...remainingCustoms.map(c => c.id)]
          .find(candidate => candidate !== id && !hiddenAfter.has(candidate)) ?? '')
      : prev.provider;
    const cfg: PureConfig = {
      ...prev,
      hiddenProviders,
      customProviders: remainingCustoms,
      providerOverrides,
      providerModels,
      providerModelNames,
      provider: wasSelected ? fallbackProvider : prev.provider,
      model: wasSelected ? '' : prev.model,
      baseURL: wasSelected ? '' : prev.baseURL,
      apiKey: wasSelected ? '' : prev.apiKey,
      hasApiKey: wasSelected ? false : prev.hasApiKey,
    };
    persistConfig(cfg);
    invalidateConfigCache();
    if (this.editingProvider === id) this.editingProvider = null;
    this.renderProviderGrid();
    this.renderDefaultBar();
    this.toast(t('llm.custom.deleted'));
  }

  /** 恢复被删除（隐藏）的内置供应商卡片。 */
  private restoreHiddenProviders(): void {
    const prev = loadConfig() ?? defaults();
    if ((prev.hiddenProviders ?? []).length === 0) return;
    const cfg: PureConfig = { ...prev, hiddenProviders: [] };
    persistConfig(cfg);
    invalidateConfigCache();
    this.renderProviderGrid();
    this.renderDefaultBar();
    this.toast(t('llm.restoreProviders.done'));
  }

  // ── Gather form values ──

  private gatherForm(): PureConfig {
    const skills: Record<string, boolean> = {};
    document.querySelectorAll('.cfg-skill-toggle').forEach(el => {
      const skill = el.getAttribute('data-skill');
      if (skill) skills[skill] = (el as HTMLInputElement).checked;
    });

    // Third-party hub skills: carry the persisted list through, syncing each
    // entry's enabled state from its toggle (the remove button mutates the
    // list in place before this runs).
    const hubSkills = [...((loadConfig() ?? defaults()).hubSkills ?? [])];
    document.querySelectorAll<HTMLInputElement>('.cfg-hub-skill-toggle').forEach(el => {
      const idx = parseInt(el.dataset.hubSkill || '', 10);
      if (!isNaN(idx) && hubSkills[idx]) hubSkills[idx] = { ...hubSkills[idx], enabled: el.checked };
    });

    // The default model (chosen from the top bar) drives which provider
    // serves requests; the expanded panel edits that provider's entry
    // (models / overrides / custom fields) without changing the active
    // provider unless the user picks a new default model.
    const prev = loadConfig() ?? defaults();
    const editing = this.editingProvider;
    const editingActive = editing !== null && editing === prev.provider;
    const apiKey = editing
      ? ((document.getElementById('cfg-apikey') as HTMLInputElement | null)?.value.trim() ?? '')
      : '';
    const hiddenModel = editing
      ? ((document.getElementById('cfg-model') as HTMLInputElement | null)?.value.trim() ?? '')
      : '';
    // 面板开着时行列表才是真源：默认模型被改名后隐藏输入仍是旧 ID，
    // 直接落盘会让 modelListForProvider 把旧 ID 当当前模型并回来（出现两个模型）。
    const editingRows = editing ? this.readModelRowsFromDom() : null;
    const model = editing
      ? (editingRows && editingRows.models.length > 0
        ? (editingRows.defaultModel
          || (hiddenModel && editingRows.models.includes(hiddenModel) ? hiddenModel : '')
          || editingRows.models[0])
        : hiddenModel)
      : '';

    return {
      provider: prev.provider,
      planContinueGuard: prev.planContinueGuard ?? true,
      sandboxCommands: prev.sandboxCommands ?? false,
      customProviders: this.gatherCustomProviders(),
      providerModels: this.gatherProviderModels(),
      providerModelNames: this.gatherProviderModelNames(),
      providerOverrides: this.gatherProviderOverrides(),
      hiddenProviders: prev.hiddenProviders ?? [],
      apiKey: editingActive ? apiKey : prev.apiKey,
      model: editingActive ? model : prev.model,
      phaseModels: this.gatherPhaseModels(),
      // The legacy global baseURL is frozen after the v10 migration (a stale
      // value once hijacked every provider's endpoint); per-provider edits now
      // land in providerOverrides via gatherProviderOverrides().
      baseURL: prev.baseURL,
      language: (document.getElementById('cfg-language') as HTMLSelectElement).value as PureConfig['language'],
      characterProfileId: (document.getElementById('cfg-character') as HTMLSelectElement | null)?.value
        || DEFAULT_CHARACTER_PROFILE_ID,
      city: (document.getElementById('cfg-city') as HTMLInputElement | null)?.value.trim() ?? '',
      theme: (document.querySelector('.theme-option.active')?.getAttribute('data-theme') || 'dark') as PureConfig['theme'],
      fontSize: (document.getElementById('cfg-fontsize') as HTMLSelectElement).value as PureConfig['fontSize'],
      density: (document.getElementById('cfg-density') as HTMLSelectElement).value as PureConfig['density'],
      toolCardsExpanded: (document.getElementById('cfg-tool-cards-expanded') as HTMLInputElement | null)?.checked ?? true,
      showThinking: (document.getElementById('cfg-show-thinking') as HTMLInputElement | null)?.checked ?? true,
      hasApiKey: (loadConfig() ?? defaults()).hasApiKey,
      permissionMode: (document.getElementById('cfg-permission-mode') as HTMLSelectElement | null)?.value as PureConfig['permissionMode'] || 'auto',
      autoPermRead: (document.getElementById('cfg-perm-read') as HTMLInputElement | null)?.checked ?? true,
      autoPermWrite: (document.getElementById('cfg-perm-write') as HTMLInputElement | null)?.checked ?? true,
      autoPermCmd: (document.getElementById('cfg-perm-cmd') as HTMLInputElement | null)?.checked ?? true,
      autoPermGit: (document.getElementById('cfg-perm-git') as HTMLInputElement | null)?.checked ?? true,
      toolFS: (document.getElementById('cfg-tool-fs') as HTMLInputElement).checked,
      toolCmd: (document.getElementById('cfg-tool-cmd') as HTMLInputElement).checked,
      toolGit: (document.getElementById('cfg-tool-git') as HTMLInputElement).checked,
      toolBrowser: (document.getElementById('cfg-tool-browser') as HTMLInputElement).checked,
      tavilyApiKey: (document.getElementById('cfg-tavily-key') as HTMLInputElement | null)?.value.trim() ?? '',
      serperApiKey: (document.getElementById('cfg-serper-key') as HTMLInputElement | null)?.value.trim() ?? '',
      searxngUrl: (document.getElementById('cfg-searxng-url') as HTMLInputElement | null)?.value.trim() ?? '',
      mcpExcludedPrefixes: (document.getElementById('cfg-mcp-exclude-prefixes') as HTMLInputElement | null)?.value.split(',').map((p) => p.trim()).filter(Boolean) ?? [],
      proxy: normalizeProxyConfig({
        enabled: (document.getElementById('cfg-proxy-enabled') as HTMLInputElement | null)?.checked ?? false,
        mode: ((document.getElementById('cfg-proxy-mode') as HTMLSelectElement | null)?.value ?? 'manual') as 'manual' | 'system',
        url: composeProxyUrl(
          (document.getElementById('cfg-proxy-scheme') as HTMLSelectElement | null)?.value ?? '',
          (document.getElementById('cfg-proxy-host') as HTMLInputElement | null)?.value ?? '',
          (document.getElementById('cfg-proxy-port') as HTMLInputElement | null)?.value ?? '',
        ),
        username: (document.getElementById('cfg-proxy-username') as HTMLInputElement | null)?.value ?? '',
        password: (document.getElementById('cfg-proxy-password') as HTMLInputElement | null)?.value ?? '',
        bypassProviders: normalizeProxyList((document.getElementById('cfg-proxy-bypass-providers') as HTMLInputElement | null)?.value),
        probeUrls: [0, 1, 2].map((i) => ({
          url: (document.getElementById(`cfg-proxy-probe-${i}-url`) as HTMLInputElement | null)?.value ?? '',
          enabled: (document.getElementById(`cfg-proxy-probe-${i}-enabled`) as HTMLInputElement | null)?.checked ?? false,
        })),
      }),
      // TLS 证书校验开关（默认不校验，见 PureConfig.tlsVerify 注）。persistConfig
      // 会把值同步给 Rust（set_tls_verify），Rust 侧换策略时清 LLM 连接池。
      tlsVerify: (document.getElementById('cfg-tls-verify') as HTMLInputElement | null)?.checked ?? false,
      // GitHub 加速：开关就是「mirror !== direct」，自定义前缀只在 custom 时生效。
      githubMirror: (document.getElementById('cfg-github-accel') as HTMLInputElement | null)?.checked
        ? normalizeGithubMirrorKey((document.getElementById('cfg-github-mirror') as HTMLSelectElement | null)?.value)
        : 'direct',
      customGithubMirror: ((document.getElementById('cfg-github-mirror-custom') as HTMLInputElement | null)?.value ?? '').trim().slice(0, 300),
      skills,
      hubSkills,
      mcpServers: [...this.mcpServers],
      streamingRender: (document.getElementById('cfg-streaming-render') as HTMLInputElement | null)?.checked ?? true,
      richPresentation: (document.getElementById('cfg-rich-presentation') as HTMLInputElement | null)?.checked ?? true,
      // 会话努力档（阶段 1）：'auto' 不写键（字段缺席即 auto，老配置零迁移）。
      sessionEffort: (() => { const v = (document.getElementById('cfg-session-effort') as HTMLSelectElement | null)?.value; return v && v !== 'auto' ? v as PureConfig['sessionEffort'] : undefined; })(),
      autoContinue: (document.getElementById('cfg-auto-continue') as HTMLInputElement | null)?.checked ?? false,
      // Max auto rounds per user message (Settings → General, next to the
      // auto-continue toggle). Clamp to 1..50 so a typed value can't zero out
      // the chain or spin it forever.
      autoContinueMaxRounds: Math.min(50, Math.max(1, parseInt((document.getElementById('cfg-auto-continue-rounds') as HTMLInputElement | null)?.value ?? '', 10) || DEFAULT_AUTO_CONTINUE_MAX_ROUNDS)),
      branchOverlay: (document.getElementById('cfg-branch-overlay') as HTMLInputElement | null)?.checked ?? false,
      // 跨回合命令去重（2026-12-07 面板化）：此前只能手改 config.json。面板改的值
      // 在新建会话/切换会话时被 makeCommandReuse() 读走，不开回合也安全——
      // 这个开关只决定要不要建账本端口，不参与回合级判定。
      crossTurnDedupe: (document.getElementById('cfg-cross-turn-dedupe') as HTMLInputElement | null)?.checked ?? false,
      mapTileCacheMB: Math.min(2000, Math.max(10, parseInt((document.getElementById('cfg-map-tile-cache-mb') as HTMLInputElement | null)?.value ?? '', 10) || DEFAULT_MAP_TILE_CACHE_MB)),
      mapTileKey: (document.getElementById('cfg-map-tianditu-key') as HTMLInputElement | null)?.value.trim().slice(0, 128) ?? '',
      // The composer's mode selector lives outside this form — carry its value
      // through so a settings save never silently resets a user's mode choice.
      taskMode: (loadConfig() ?? defaults()).taskMode,
      // Preserve the current config version (defaults() always sets it, so the
      // merged value is never undefined — keep the spread rather than a bare
      // constant so a future v3 bump survives the round-trip).
      configVersion: Math.max(8, (loadConfig() ?? defaults()).configVersion),
      // Memory evolution thresholds（遗忘速度）—— only non-default fields.
      evolution: this.gatherEvolution(),
      // Scheduled tasks live outside this form — carry them through so any
      // other settings save never silently wipes the schedule list.
      schedules: (loadConfig() ?? defaults()).schedules ?? [],
    };
  }

  // ── Auto-save (silent, no close, no toast) ──

  /** Debounced variant for text-input keystrokes (see the input listener in
   *  bindActions): trailing edge, ~300ms after typing pauses. */
  private debouncedAutoSave(): void {
    if (this.autoSaveTimer) clearTimeout(this.autoSaveTimer);
    this.autoSaveTimer = setTimeout(() => {
      this.autoSaveTimer = undefined;
      this.autoSave();
    }, 300);
  }

  /** Flush a pending debounced save synchronously (panel close, so the last
   *  keystrokes are never lost). */
  private flushAutoSave(): void {
    if (!this.autoSaveTimer) return;
    clearTimeout(this.autoSaveTimer);
    this.autoSaveTimer = undefined;
    this.autoSave();
  }

  private autoSave() {
    // 非法 extraBody 草稿：保留 DOM 里的文本与错误提示，不落盘、不重绘
    // （防抖回调曾在失焦后重绘面板，把用户正在改的半截 JSON 连同错误一起抹掉）。
    if (!this.validateProviderExtraBodyDraft()) return;
    const prev = loadConfig() ?? defaults();
    const cfg = this.gatherForm();
    cfg.hasApiKey = prev.hasApiKey;

    // API keys belong to the provider whose panel is open (per-provider slots
    // for built-ins, the entry for customs). The legacy global key is frozen:
    // existing setups keep working, but new keys never land there.
    const editing = this.editingProvider;
    const keyInput = document.getElementById('cfg-apikey') as HTMLInputElement | null;
    const selectedCustom = editing ? customProviderFor(cfg.customProviders ?? [], editing) : undefined;
    if (selectedCustom) {
      // Custom provider: its key lives in its OWN Rust secret slot
      // (llm.apiKey.<id>, desktop) or the config entry (browser). Keyless
      // locals (Ollama) simply stay empty on both platforms.
      if (isTauriRuntime()) {
        if (selectedCustom.apiKey) {
          void storeCustomSecretInRust(selectedCustom.id, selectedCustom.apiKey);
          selectedCustom.hasApiKey = true;
        } else if (selectedCustom.hasApiKey && keyInput?.dataset.touched === '1') {
          // User edited the field and cleared it → revoke the stored key.
          void revokeCustomSecretFromRust(selectedCustom.id);
          selectedCustom.hasApiKey = false;
          delete keyInput.dataset.touched;
        }
        selectedCustom.apiKey = ''; // never persist the raw key
      } else {
        selectedCustom.hasApiKey = !!selectedCustom.apiKey;
      }
    } else if (editing) {
      if (!cfg.model) {
        cfg.model = defaultModelFor(cfg.provider);
      }
      // Built-in provider being edited: its key lives in the override slot
      // 'llm.apiKey.<id>' (desktop Rust secrets / browser entry).
      const override = cfg.providerOverrides[editing] ?? {};
      const hasOverrideKey = !!override.apiKey || override.hasApiKey === true;
      const typedKey = keyInput?.value.trim() ?? '';
      if (isTauriRuntime()) {
        if (typedKey) {
          void storeCustomSecretInRust(editing, typedKey);
          cfg.providerOverrides[editing] = { ...override, hasApiKey: true };
        } else if (hasOverrideKey && keyInput?.dataset.touched === '1') {
          // User edited the field and cleared it → revoke the stored key.
          void revokeCustomSecretFromRust(editing);
          cfg.providerOverrides[editing] = { ...override, hasApiKey: false };
          delete keyInput.dataset.touched;
        }
      } else if (typedKey) {
        // Browser: the key lives in the override entry (plain storage).
        cfg.providerOverrides[editing] = { ...override, apiKey: typedKey };
      } else if (hasOverrideKey && keyInput?.dataset.touched === '1') {
        // User edited the field and cleared it → drop the stored key.
        cfg.providerOverrides[editing] = { ...override, apiKey: '', hasApiKey: false };
        delete keyInput.dataset.touched;
      }
    }

    // Proxy password: desktop keeps it in Rust secrets (slot proxy.password)
    // and only a hasPassword flag in localStorage; browser falls back to the
    // plaintext entry. The raw value must never be persisted on desktop.
    const proxyPasswordInput = document.getElementById('cfg-proxy-password') as HTMLInputElement | null;
    const typedProxyPassword = proxyPasswordInput?.value ?? '';
    if (isTauriRuntime()) {
      if (typedProxyPassword) {
        void storeProxyPasswordInRust(typedProxyPassword);
        cfg.proxy = { ...cfg.proxy, hasPassword: true, password: '' };
        // Clear the field so the plaintext never lingers in the DOM.
        if (proxyPasswordInput) {
          proxyPasswordInput.value = '';
          delete proxyPasswordInput.dataset.touched;
        }
      } else if (prev.proxy?.hasPassword && proxyPasswordInput?.dataset.touched === '1') {
        // User edited the field and cleared it → revoke the stored password.
        void revokeProxyPasswordFromRust();
        cfg.proxy = { ...cfg.proxy, hasPassword: false, password: '' };
        delete proxyPasswordInput.dataset.touched;
      } else {
        cfg.proxy = { ...cfg.proxy, hasPassword: prev.proxy?.hasPassword === true, password: '' };
      }
    } else {
      cfg.proxy = { ...cfg.proxy, hasPassword: false, password: typedProxyPassword };
    }
    if (proxyPasswordInput) {
      proxyPasswordInput.placeholder = cfg.proxy.hasPassword
        ? t('proxy.password.savedPlaceholder')
        : t('proxy.password.placeholder');
    }

    persistConfig(cfg);
    // Drop the cached config so the next loadConfig() re-reads the saved state.
    invalidateConfigCache();
    // 富呈现开关立即注入运行时：下一回合的提示词与渲染同步生效，无需重启。
    setRichPresentationPreference(cfg.richPresentation);

    // 代理配置变了：旧的健康结论作废，立即按新地址重探（不受节流约束），
    // 完成后重绘徽标——用户保存完代理就该看到新地址的真实状态。
    void reprobeProxyAfterConfigChange().then(() => this.renderProxyHealthBadge());

    updateLanguage(cfg.language as I18nLanguage);
    this.applyTheme(cfg.theme);

    document.documentElement.style.setProperty('--font-size',
      cfg.fontSize === 'small' ? '13px' : cfg.fontSize === 'large' ? '15px' : '14px');
    document.documentElement.style.setProperty('--spacing',
      cfg.density === 'compact' ? '8px' : cfg.density === 'spacious' ? '16px' : '12px');

    // Refresh the grid + default-model bar after a save — card labels, status
    // pills and the bar must reflect the state the user just changed. BUT skip
    // the grid re-render while the caret is inside a model row: the panel is
    // rebuilt from config and would kill the focus mid-typing (the row inputs
    // are the source of truth until commit/blur).
    // Skip the grid re-render while the caret is inside a field that is the
    // source of truth during typing — model rows, and the free-text name /
    // Base URL / image-gen-model inputs. Rebuilding those inputs mid-edit would
    // drop focus and swallow the keystrokes the user just entered (e.g. pasting
    // a Base URL then continuing to type would lose both focus and text).
    const activeEl = document.activeElement as HTMLElement | null;
    const caretInRows = !!activeEl?.closest('#cfg-model-list');
    const caretInPanelField = !!activeEl
      && (activeEl.id === 'cfg-baseurl'
        || activeEl.id === 'cfg-custom-name-edit'
        || activeEl.id === 'cfg-provider-id'
        || activeEl.id === 'cfg-imagegen-model'
        || activeEl.id === 'cfg-extra-body');
    if (this.editingProvider && !caretInRows && !caretInPanelField) {
      // The rebuilt panel renders #cfg-apikey value-less by design (the raw
      // secret never persists in markup), so a debounced save firing mid-edit
      // would visually swallow what was just pasted/typed. Capture the
      // in-progress state and restore it into the fresh input — type=password
      // keeps it masked as ●●●●.
      const keyBefore = document.getElementById('cfg-apikey') as HTMLInputElement | null;
      const keyValue = keyBefore?.value ?? '';
      const keyTouched = keyBefore?.dataset.touched === '1';
      const keyHadFocus = !!keyBefore && document.activeElement === keyBefore;
      this.renderProviderGrid();
      if ((keyValue || keyTouched || keyHadFocus)) {
        const keyAfter = document.getElementById('cfg-apikey') as HTMLInputElement | null;
        if (keyAfter) {
          if (keyValue && !keyAfter.value) keyAfter.value = keyValue;
          if (keyTouched) keyAfter.dataset.touched = '1';
          if (keyHadFocus) keyAfter.focus();
        }
      }
    }
    this.renderDefaultBar();
    // The toggles are part of autoSaveSelectors — keep the read-only
    // inventory in sync with them on the same change event.
    this.renderToolInventory();

    this.onSave();
  }

  // ── Toast ──

  /** Copy a provider id to the clipboard (proxy bypass rules / debugging). */
  private async copyProviderId(id: string): Promise<void> {
    if (!id) return;
    const ok = await copyTextToClipboard(id);
    this.toast(ok ? t('llm.id.copied').replace('{id}', id) : t('llm.card.id.copy'));
  }

  private toast(msg: string) {
    const el = document.getElementById('toast')!;
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => el.classList.add('hidden'), 2000);
  }
}
