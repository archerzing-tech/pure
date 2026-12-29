// src/coding-agent/ToolRegistry.ts
// v0.3 — Flat tagged tool registry implementing ToolAdapter.
// Each tool carries tags for permission control, risk classification, and routing.
// Subagent tools (Tags.AGENT) and MCP tools (Tags.MCP) are routed to separate executors.
// Tool schemas/descriptions live in shared/toolDefs.ts (single source of truth
// shared with the CLI/GUI adapters); this module only adds the permission-layer
// tags + risk levels on top.

import { hostEnv } from '../shared/hostEnv';
import type { ToolAdapter, ToolCall, ToolResult, ToolDefinition } from '../shared/types';
import type { TaggedTool, PermissionContext } from './types';
import type { WorkspaceSnapshotPort } from '../shared/workspaceSnapshot';
import type { PermissionManager } from './PermissionManager';
import { REQUEST_PLAN_TOOL_NAME, REQUEST_PLAN_TIMEOUT_MS, type PlanControl } from './planControlTool';
import { ASK_USER_TOOL_NAME, PRESENT_OPTIONS_TOOL_NAME, ASK_USER_TIMEOUT_MS, type UserInteractionPort } from './interactionTool';
import { BUILT_IN_TOOL_DEFS, CORE_TOOL_NAMES, TAIL_DEFERRED_TOOLS, MERGE_BRANCH_TOOL_NAME, isHiddenToolName, isPublicToolName, tailToolsResidentEnabled } from '../shared/toolDefs';
import { DESKTOP_APP_TOOL_DEFS, desktopAppToolkitEnabled, type DesktopAppToolName } from '../shared/desktopAppToolkit';
import { isDynamicCapabilityTool } from '../shared/dynamicCapabilityTools';
import { safeParseArgs } from '../shared/format';
import { formatErrorLine, buildToolErrorEntry } from '../shared/errorLog';
import { withRelaySchema } from '../engine/relayPipeline';
import { matchPresentationCards, registerCustomCards, renderPresentationCard, renderPresentationCatalog, type CustomCardInput } from '../shared/presentationLibrary';

// 刀 3 组合式自定义：自定义卡的盘上加载经注入口进入（ToolRegistry 同时活在
// CLI 与 GUI 浏览器 bundle 里——GUI 侧只为常量引用，静态 import cliConfig
// 会把 node:fs 拖进 vite 而炸打包）。宿主在创建 registry 前注册一次；
// 缺席时表现库只含内置卡。
let customCardsLoader: (() => CustomCardInput[] | undefined) | null = null;
export function setCustomPresentationCardsLoader(loader: () => CustomCardInput[] | undefined): void {
  customCardsLoader = loader;
}

/** P1-2 回退开关：`PURE_CAPABILITY_TOOLS_RESIDENT=1` 把动态能力工具恢复为常驻
 *  （2026-12-28 前的行为）。动态工具延迟化是默认路径，但线上若发现发现路径
 *  在某 provider/宿主下不可达，可用环境变量立刻退回旧清单，不必回滚版本。
 *  GUI 浏览器 bundle 里 `process` 可能不存在，用 typeof 守卫。 */
function capabilityToolsStayResident(): boolean {
  return hostEnv()?.PURE_CAPABILITY_TOOLS_RESIDENT === '1';
}

// ── Tag constants ──

export const Tags = {
  READ: 'read',
  WRITE: 'write',
  DESTRUCTIVE: 'destructive',
  SHELL: 'shell',
  AGENT: 'agent',
  PLAN: 'plan',
  FS: 'fs',
  SEARCH: 'search',
  MCP: 'mcp',
  DOWNLOAD: 'download',
  EXTERNAL: 'external',
} as const;

// ── Built-in tool definitions with tags ──
// The LLM-visible schema (name/description/input_schema) comes from the shared
// BUILT_IN_TOOL_DEFS; only the permission annotations live here, keyed by tool
// name so a new shared def can never silently run without its gate.

// Keyed by the exact tool-name union from BUILT_IN_TOOL_DEFS (`as const` in
// toolDefs.ts): adding a tool there without a permission mapping here is a
// compile error, so a new tool can never silently run un-gated.
type BuiltinToolName = (typeof BUILT_IN_TOOL_DEFS)[number]['name'] | DesktopAppToolName;

const TOOL_TAGS: Record<BuiltinToolName, { tags: string[]; riskLevel?: 'low' | 'medium' | 'high' }> = {
  read_file: { tags: [Tags.FS, Tags.READ], riskLevel: 'low' },
  write_file: { tags: [Tags.FS, Tags.WRITE, Tags.DESTRUCTIVE], riskLevel: 'medium' },
  edit_file: { tags: [Tags.FS, Tags.WRITE, Tags.DESTRUCTIVE], riskLevel: 'medium' },
  list_files: { tags: [Tags.FS, Tags.READ], riskLevel: 'low' },
  find_files: { tags: [Tags.FS, Tags.READ, Tags.SEARCH], riskLevel: 'low' },
  search_files: { tags: [Tags.FS, Tags.READ, Tags.SEARCH], riskLevel: 'low' },
  execute_command: { tags: [Tags.SHELL, Tags.DESTRUCTIVE], riskLevel: 'high' },
  git_diff: { tags: [Tags.SHELL, Tags.READ], riskLevel: 'low' },
  git_log: { tags: [Tags.SHELL, Tags.READ], riskLevel: 'low' },
  git_status: { tags: [Tags.SHELL, Tags.READ], riskLevel: 'low' },
  // Git writes run friction-free: product decision (the owner finds per-commit
  // confirmation cards more costly than the risk — commits are local and
  // revertible, and 3.4's pre-commit code review is the quality gate, not the
  // permission layer). riskLevel 'low' auto-approves in NORMAL; the WRITE tag
  // still keeps the write-lock/snapshot classification and PLAN/DONT_ASK
  // blocking. History-rewriting or remote git (push / reset --hard) stays on
  // execute_command's existing high-risk path — no extra command guard.
  git_commit: { tags: [Tags.SHELL, Tags.WRITE], riskLevel: 'low' },
  git_branch: { tags: [Tags.SHELL, Tags.WRITE], riskLevel: 'low' },
  sys_info: { tags: [Tags.READ], riskLevel: 'low' },
  create_directory: { tags: [Tags.FS, Tags.WRITE], riskLevel: 'low' },
  diff_files: { tags: [Tags.FS, Tags.READ], riskLevel: 'low' },
  researcher_web: { tags: [Tags.SEARCH, Tags.READ], riskLevel: 'low' },
  researcher_docs: { tags: [Tags.SEARCH, Tags.READ], riskLevel: 'low' },
  create_document: { tags: [Tags.WRITE], riskLevel: 'medium' },
  code_searcher: { tags: [Tags.FS, Tags.READ, Tags.SEARCH], riskLevel: 'low' },
  web_search: { tags: [Tags.SEARCH, Tags.READ], riskLevel: 'low' },
  web_fetch: { tags: [Tags.READ], riskLevel: 'low' },
  web_public_api: { tags: [Tags.SEARCH, Tags.READ], riskLevel: 'low' },
  web_scrape: { tags: [Tags.READ], riskLevel: 'low' },
  download_file: { tags: [Tags.DOWNLOAD, Tags.WRITE], riskLevel: 'medium' },
  glob_files: { tags: [Tags.FS, Tags.READ, Tags.SEARCH], riskLevel: 'low' },
  replace_files: { tags: [Tags.FS, Tags.WRITE, Tags.DESTRUCTIVE], riskLevel: 'medium' },
  // diagnose_network 只观测网络，纯只读，永远自动放行。
  // switch_package_source 的风险随 scope 变：session 档不落盘，file 档会改用户
  // 的 ~/.npmrc / pip.conf。原先把它标成 READ + low 是错的——low 会被
  // PermissionManager 直接自动放行，于是「file 级必须显式批准」这道产品决定
  // 在权限层完全落空：confirm:true 是模型自己能填的字段，用户全程没有参与。
  // 改法沿用 git_commit / git_branch 的既有模式（见上方那条断言）：WRITE tag
  // 让 PLAN 与 DONT_ASK 真正拦住它（只读计划期不该被改配置），riskLevel 保持
  // low 以免把 session 档那类零落盘调用也堵在确认卡后面。
  diagnose_network: { tags: [Tags.READ], riskLevel: 'low' },
  switch_package_source: { tags: [Tags.WRITE], riskLevel: 'low' },
  // discover_tools 由注册表自持（索引+激活都在这里完成），永不下沉执行器；
  // 纯只读，无副作用。
  discover_tools: { tags: [Tags.SEARCH, Tags.READ], riskLevel: 'low' },
  // 桌面应用智能 P0：只读探测本地应用与静态查询；不修改目标应用、不启动/注入。
  app_probe: { tags: [Tags.FS, Tags.READ], riskLevel: 'low' },
  binary_query: { tags: [Tags.FS, Tags.READ], riskLevel: 'low' },
  // P1：UI 映射只读低风险；runtime probe 可启动/观察外部应用，medium 让权限层弹确认卡。
  desktop_ui_map: { tags: [Tags.READ], riskLevel: 'low' },
  app_runtime_probe: { tags: [Tags.EXTERNAL], riskLevel: 'medium' },
  // P2：副本创建/回滚写 AppMap 工作区（medium 弹确认）；验证在副本上跑命令。
  app_copy: { tags: [Tags.WRITE, Tags.EXTERNAL], riskLevel: 'medium' },
  app_verify: { tags: [Tags.EXTERNAL], riskLevel: 'medium' },
  app_rollback: { tags: [Tags.WRITE], riskLevel: 'medium' },
  // presentation_guide 同为注册表自持（卡片目录住在本仓库
  // shared/presentationLibrary.ts），永不下沉执行器；纯只读。
  presentation_guide: { tags: [Tags.READ], riskLevel: 'low' },
  // P2-3 recall_history 注册表自持（读 ContextEngine 的有界归档），纯只读。
  recall_history: { tags: [Tags.READ], riskLevel: 'low' },
  // W4 视觉闭环（tools/impl/browser.ts 单源执行）：browser 驱动页面——导航/
  // 点击/输入是外部可见动作（EXTERNAL），非文件写；screenshot 纯只读。
  browser: { tags: [Tags.EXTERNAL], riskLevel: 'low' },
  screenshot: { tags: [Tags.READ], riskLevel: 'low' },
  // 后台任务闭环：task_list 纯只读；task_kill 停的是本会话 background:true
  // 自己起的进程（EXTERNAL 外部状态，非文件写）——放行等级对齐 git_commit
  // 的低摩擦纪律（杀自己起的 dev server 比每回确认卡更贵）。
  task_list: { tags: [Tags.READ], riskLevel: 'low' },
  task_kill: { tags: [Tags.EXTERNAL], riskLevel: 'low' },
  // B-P3a-3：合并支账是写动作，必须过写闸（PLAN/DONT_ASK 也要拦得住），
  // 且子代理没有执行通路——编排器在 overlay 包装里直接拒绝自合。
  [MERGE_BRANCH_TOOL_NAME]: { tags: [Tags.WRITE, Tags.DESTRUCTIVE], riskLevel: 'medium' },
};

export const BUILT_IN_TOOLS: readonly TaggedTool[] = Object.freeze(
  BUILT_IN_TOOL_DEFS.map((def) => ({ ...def, ...TOOL_TAGS[def.name] })),
);

/** P3-1：桌面逆向/扩展工具包只在显式开关开启时进入注册表；默认目录不含它。 */
function desktopAppTools(): TaggedTool[] {
  if (!desktopAppToolkitEnabled()) return [];
  return DESKTOP_APP_TOOL_DEFS.map((def) => ({ ...def, ...TOOL_TAGS[def.name as DesktopAppToolName] }));
}

// ── ToolRegistry ──

/** Return true for shell commands that mutate Git repository state. */
export function isGitMutationCommand(command: string): boolean {
  return /\bgit(?:\s+(?:-C\s+\S+|--git-dir(?:=|\s+)\S+|--work-tree(?:=|\s+)\S+))*\s+(?:init|add|commit|reset|clean|checkout|switch|restore|push|pull|config|stash|tag|mv|rm|rebase|merge)\b/i.test(command);
}

export class ToolRegistry implements ToolAdapter {
  private tools: TaggedTool[] = [...BUILT_IN_TOOLS, ...desktopAppTools()];
  // 工具 deferred 化（框架改革三期）：discover_tools 激活过的长尾/MCP 工具
  // 名单。激活是会话级决定——一旦搜出过，后续请求的 tools 数组持续携带，
  // 模型不必每次用前重搜。
  private activatedDeferred = new Set<string>();
  private subagentExecutor?: ToolAdapter;
  // request_plan 规划控制面（决策边界刀 2，2026-11-07）：清单面在 CodingAgent
  // 装配点，执行面在此按名转发（known 检查前）。宿主（GUI）注入；CLI 不注入。
  private planControl?: PlanControl;
  // ask_user 的宿主编排面（只桌面端注入）：清单面在 CodingAgent 装配点，
  // 执行面在这里按名转发（与 request_plan 同构）。
  private userInteraction?: UserInteractionPort;
  /** P2-3 已驱逐历史回取端口：宿主把 ContextEngine 的只读检索接进来。 */
  private historyRecall?: { recall(query: string, options?: { limit?: number; role?: string }): string };
  /** 支级合并控制面（编排器持有支账）：执行面在权限闸之后按名转发。 */
  private branchMergeControl?: {
    executeMerge(toolCall: ToolCall, signal?: AbortSignal): Promise<ToolResult>;
  };
  private mcpExecutor?: ToolAdapter;
  private externalToolsExecutor?: ToolAdapter;
  /** 外部脚本执行器拥有的工具名；null = 未声明（旧接线，按标签放行）。 */
  private externalToolNames: Set<string> | null = null;
  private permissionManager?: PermissionManager;
  private commandGuard?: (command: string) => string | null;
  private errorLogSink?: (line: string) => void;
  // 模型可见清单的设置闸（宿主接线 isToolEnabled）：注册表种子是全量
  // BUILT_IN_TOOLS，不经过 delegate 的过滤面——此前「关掉开关工具立刻从
  // 清单消失」的承诺只对设置页 inventory 成立，模型清单里 execute_command
  // 等仍看得见、调用时才被 wrapper 拦（2026-10-31 判例）。谓词对未知名
  // （MCP/子代理/动态/外部）默认放行，连接层排除面不受影响。
  private visibilityGate?: (name: string) => boolean;

  constructor(private delegate: ToolAdapter) {}

  setVisibilityGate(gate: ((name: string) => boolean) | undefined): void {
    this.visibilityGate = gate;
  }

  /** The underlying adapter (NodeToolAdapter / TauriToolAdapter) — used by
   * the external-tools executor to route through execute_command. */
  getDelegate(): ToolAdapter {
    return this.delegate;
  }

  /** Set the executor for subagent (Tags.AGENT) tools. */
  setSubagentExecutor(executor: ToolAdapter): void {
    this.subagentExecutor = executor;
  }

  /** Set the request_plan planning control plane (host bridge). */
  setPlanControl(control: PlanControl): void {
    this.planControl = control;
  }

  /** Set the ask_user interaction port (desktop only). */
  setUserInteraction(port: UserInteractionPort): void {
    this.userInteraction = port;
  }

  /** P2-3：接入已驱逐历史只读检索（ContextEngine.recallEvictedHistory）。 */
  setHistoryRecall(port: { recall(query: string, options?: { limit?: number; role?: string }): string }): void {
    this.historyRecall = port;
  }

  /** Set the branch-merge control plane (B-P3a-3). The gate still runs first. */
  setBranchMergeControl(control: { executeMerge(toolCall: ToolCall, signal?: AbortSignal): Promise<ToolResult> }): void {
    this.branchMergeControl = control;
  }

  /** Set the executor for MCP (Tags.MCP) tools. */
  setMCPExecutor(executor: ToolAdapter): void {
    this.mcpExecutor = executor;
  }

  /** Set the executor for external script tools (Tags.EXTERNAL). */
  /** 错误台账 sink（JSONL 行进、宿主自选写入通道）。缺席即不记账。 */
  setErrorLogSink(sink: (line: string) => void): void {
    this.errorLogSink = sink;
  }

  /**
   * `ownedNames`：执行器真正拥有 exec 模板的工具名。必须给——Tags.EXTERNAL
   * 是「外部可见动作」的分类标签，不是「属于外部脚本执行器」的所有权证明：
   * 内建的 browser / task_kill 也带 EXTERNAL，按标签转发会把它们送进一个
   * 没有模板的执行器，模型只收到一句 has no exec template（2026-11-21 大屏
   * 真机：browser 被 discover_tools 激活后主线程与 code_editor worker 都撞
   * 上，worker 因此白烧 4 次重试）。旧的按标签路由保留给未传名单的测试接线。
   */
  setExternalToolsExecutor(executor: ToolAdapter, ownedNames?: Iterable<string>): void {
    this.externalToolsExecutor = executor;
    this.externalToolNames = ownedNames ? new Set(ownedNames) : null;
  }

  /** Set the permission manager consulted before every tool execution. */
  setPermissionManager(pm: PermissionManager): void {
    this.permissionManager = pm;
  }

  /** Temporarily reject dangerous command patterns for a scoped workflow. */
  setCommandGuard(guard?: (command: string) => string | null): void {
    this.commandGuard = guard;
  }

  /** Register an MCP or custom tool. */
  register(tool: TaggedTool): void {
    const existing = this.tools.findIndex(t => t.name === tool.name);
    if (existing >= 0) {
      this.tools[existing] = tool;
    } else {
      this.tools.push(tool);
    }
  }

  /** P1-2：常驻可见工具判定（不含 discover 激活项）。
   *  - public 工具：只有 CORE 常驻（长尾内置走 discover）。
   *  - 非 public：用户自装外部脚本工具常驻（少数派、用户明确装过，藏起来是
   *    敌意）；动态能力工具（skill/MCP 获取回路、渠道配置、桌面控制/多窗）
   *    从 2026-12-28 起也走 discover——它们原本整体常驻 ≈2.2k token，而近
   *    30 天观测里多数零调用。MCP 工具仍默认隐藏。 */
  private isResidentVisible(tool: TaggedTool): boolean {
    const { name, tags } = tool;
    if (isPublicToolName(name)) {
      if (name === 'discover_tools') return true;
      // P3-5：按使用面数据退回 deferred 的低频工具，开关打开时可整体恢复常驻。
      if (TAIL_DEFERRED_TOOLS.has(name)) return tailToolsResidentEnabled();
      return CORE_TOOL_NAMES.has(name);
    }
    if (isDynamicCapabilityTool(name)) return capabilityToolsStayResident();
    return tags.includes(Tags.EXTERNAL);
  }

  /** 可被 discover_tools 索引并激活的工具：非子代理、非隐藏、非常驻，
   *  且属于长尾内置 / 动态能力 / MCP 三类（任意自定义非公开工具不因搜索
   *  意外变成模型可见）。 */
  private isDeferableTool(tool: TaggedTool): boolean {
    if (tool.tags.includes(Tags.AGENT)) return false;
    if (isHiddenToolName(tool.name)) return false;
    if (this.isResidentVisible(tool)) return false;
    if (isDynamicCapabilityTool(tool.name)) return true;
    return isPublicToolName(tool.name) || tool.tags.includes(Tags.MCP);
  }

  /** P1-2：常驻可见工具（按注册序）。调用方把常驻工具放在工具清单前段、
   *  把其他固定组（子代理等）排在它们之后、把 getActivatedDeferredTools()
   *  放到最后一组——这样 discover_tools 激活新工具只向后追加，既有整个
   *  数组前缀原样不动。 */
  getResidentTools(): ToolDefinition[] {
    return this.tools
      .filter((tool) => this.isResidentVisible(tool))
      .filter((tool) => !this.visibilityGate || this.visibilityGate(tool.name))
      .map(({ name, description, input_schema }) => ({ name, description, input_schema }));
  }

  /** P1-2：已激活的 deferred 工具（按激活顺序，应追加在整个工具清单最尾部）。 */
  getActivatedDeferredTools(): ToolDefinition[] {
    const byName = new Map(this.tools.map((tool) => [tool.name, tool]));
    const activated: TaggedTool[] = [];
    for (const name of this.activatedDeferred) {
      const tool = byName.get(name);
      if (tool && !isHiddenToolName(tool.name) && !this.isResidentVisible(tool)) activated.push(tool);
    }
    return activated
      .filter((tool) => !this.visibilityGate || this.visibilityGate(tool.name))
      .map(({ name, description, input_schema }) => ({ name, description, input_schema }));
  }

  getTools(): ToolDefinition[] {
    // 工具 deferred 化（框架改革三期 + P1-2）：模型可见清单 = 常驻核心
    // （CORE_TOOL_NAMES）+ 用户自装外部脚本工具 + **已激活**的长尾内置 /
    // 动态能力工具 / MCP 工具。常驻部分永远在前、保持注册顺序；已激活项
    // 按激活顺序追加到尾部——这样 discover_tools 展开一项时既有工具数组
    // 仍是新数组的前缀，provider 的前缀缓存不会被中部插入打断（旧实现按
    // 注册位置插入，git_log 这类中段工具一激活就改写前面所有 schema 位置）。
    // MCP 工具的排除面仍在连接层（mcpExcludedPrefixes），这里不再滤第二次。
    return [...this.getResidentTools(), ...this.getActivatedDeferredTools()];
  }

  /** P1-2 稳定前缀观测：当前已激活的 deferred 工具名（激活顺序）。
   *  观测层据此从完整工具清单里剥离尾部增量，判断常驻前缀是否被改写。 */
  getActivatedDeferredNames(): string[] {
    return [...this.activatedDeferred];
  }

  /** Subagent tools (Tags.AGENT) — the parent LLM's delegation surface. These
   * are deliberately NOT part of getTools() (the public tool list); callers
   * that want the model to actually spawn subagents must merge them into the
   * model-visible tool list (CodingAgent / CLI createHarness do).
   * 接力流水线（北极星第 5 步）：出口处给每个委派工具注入保留参数 relay
   * （as/from）的 schema——这里是所有模型可见路径（CodingAgent / CLI /
   * GUI chat）的单一咽喉，注册表里存的定义保持原样不被污染。 */
  getSubagentTools(): ToolDefinition[] {
    return this.tools
      .filter(({ tags }) => tags.includes(Tags.AGENT))
      .map(({ name, description, input_schema }) => ({ name, description, input_schema: withRelaySchema(input_schema) }));
  }

  /**
   * discover_tools 的搜索半边：在长尾内置工具与 MCP 工具（未激活、非子代理、
   * 过设置闸）里按关键词打分（名字命中 3 分 / 描述命中 1 分），取前 N 名并
   * **当场激活**。返回的是完整 schema——激活的目的就是让模型下一请求就能照
   * 着调用，省一轮再要详情的往返。
   */
  searchDeferredTools(query: string, limit = 8): ToolDefinition[] {
    const tokens = (query ?? '').toLowerCase().split(/[\s,]+/).filter(Boolean);
    const scored: { tool: TaggedTool; score: number }[] = [];
    for (const tool of this.tools) {
      // 隐藏工具没有发现路径：discover 激活它们只会把「已退役但能用」的工具
      // 重新推给模型，与收口检索面的目的相反。
      if (!this.isDeferableTool(tool)) continue;
      if (this.activatedDeferred.has(tool.name)) continue;
      if (this.visibilityGate && !this.visibilityGate(tool.name)) continue;
      const haystack = `${tool.name} ${tool.description}`.toLowerCase();
      let score = 0;
      for (const token of tokens) {
        if (tool.name.toLowerCase().includes(token)) score += 3;
        else if (haystack.includes(token)) score += 1;
      }
      if (score > 0) scored.push({ tool, score });
    }
    scored.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));
    const picked = scored.slice(0, Math.max(1, Math.min(Math.floor(limit) || 8, 20)));
    for (const { tool } of picked) this.activatedDeferred.add(tool.name);
    return picked.map(({ tool }) => ({ name: tool.name, description: tool.description, input_schema: tool.input_schema }));
  }

  /** discover_tools 的执行半边：搜索 → 激活 → 把完整 schema 交到对话里。 */
  private executeDiscoverTools(toolCall: ToolCall): ToolResult {
    const started = Date.now();
    const args = safeParseArgs(toolCall.function.arguments);
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (!query) {
      return {
        id: toolCall.id,
        toolName: toolCall.function.name,
        error: 'query is required — space-separated keywords matched against tool names and descriptions',
        success: false,
        duration: Date.now() - started,
      };
    }
    const limit = typeof args.limit === 'number' ? args.limit : 8;
    const activated = this.searchDeferredTools(query, limit);
    if (activated.length === 0) {
      // 零命中时把目录亮出来：模型此时最需要的是「还有什么可找」，而不是
      // 一句干巴巴的 no results。目录只在被搜索时进对话，不占常驻预算。
      const catalog = this.tools
        .filter((tool) => this.isDeferableTool(tool)
          && !this.activatedDeferred.has(tool.name)
          && (!this.visibilityGate || this.visibilityGate(tool.name)))
        .map((tool) => tool.name);
      return {
        id: toolCall.id,
        toolName: toolCall.function.name,
        success: true,
        duration: Date.now() - started,
        result: `No deferred tool matches "${query}". The resident tools already cover the everyday loop (file read/write/edit, list_files/code_searcher, execute_command, web_search/web_fetch). The deferred catalog currently holds: ${catalog.join(', ') || '(empty — everything matching is already activated)'}. Try different or broader keywords.`,
      };
    }
    const rendered = activated
      .map((def) => [`── ${def.name} ──`, def.description, `Arguments: ${JSON.stringify(def.input_schema)}`].join('\n'))
      .join('\n\n');
    return {
      id: toolCall.id,
      toolName: toolCall.function.name,
      success: true,
      duration: Date.now() - started,
      result: `Activated ${activated.length} tool(s) for "${query}" — callable now with the full schemas below, and they stay available for the rest of this session:\n\n${rendered}`,
    };
  }

  /**
   * presentation_guide 的执行半边：form 命中（id/别名/族/子串容错）→ 卡片全文；
   * 省略或零命中 → 目录索引（复制 discover_tools 的「目录只在被搜索时进对话」
   * 模式——展现是 push 型输出语法，卡片是知识不是工具，不需要激活态）。
   */
  /** 刀 3 组合式自定义：进程内一次惰性加载 ~/.pure/config.json 的
   *  presentationCards 并注册进表现库。加载失败/键缺席都安静跳过（引擎侧
   *  无 config 的环境照常工作）；与「设置必须被遵守」同口径——注册表真实
   *  源在盘上，引擎不复制第二份真相。 */
  private customPresentationCardsLoaded = false;
  private ensureCustomPresentationCards(): void {
    if (this.customPresentationCardsLoaded) return;
    this.customPresentationCardsLoaded = true;
    try {
      const cards = customCardsLoader?.();
      if (Array.isArray(cards) && cards.length > 0) {
        registerCustomCards(cards);
      }
    } catch {
      /* config unreadable — built-in cards only */
    }
  }

  private executeRecallHistory(toolCall: ToolCall): ToolResult {
    const started = Date.now();
    if (!this.historyRecall) {
      return {
        id: toolCall.id,
        toolName: toolCall.function.name,
        error: 'recall_history is unavailable: this session has no evicted-history archive installed.',
        success: false,
        duration: Date.now() - started,
      };
    }
    const args = safeParseArgs(toolCall.function.arguments);
    const query = typeof args.query === 'string' ? args.query : '';
    const limit = typeof args.limit === 'number' && Number.isFinite(args.limit)
      ? Math.max(1, Math.min(Math.floor(args.limit), 20))
      : undefined;
    const role = typeof args.role === 'string' ? args.role : undefined;
    const result = this.historyRecall.recall(query, {
      ...(limit !== undefined ? { limit } : {}),
      ...(role !== undefined ? { role } : {}),
    });
    return {
      id: toolCall.id,
      toolName: toolCall.function.name,
      success: true,
      duration: Date.now() - started,
      result,
    };
  }

  private executePresentationGuide(toolCall: ToolCall): ToolResult {
    const started = Date.now();
    const args = safeParseArgs(toolCall.function.arguments);
    const form = typeof args.form === 'string' ? args.form.trim() : '';
    // 刀 3：先惰性吸收盘上 config.json 的自定义卡（进程内一次）——目录与
    // 匹配走 allPresentationCards 合并视图，注册后自定义卡即可被拉取。
    this.ensureCustomPresentationCards();
    if (!form) {
      return {
        id: toolCall.id,
        toolName: toolCall.function.name,
        success: true,
        duration: Date.now() - started,
        result: renderPresentationCatalog(),
      };
    }
    const matches = matchPresentationCards(form);
    if (matches.length === 0) {
      return {
        id: toolCall.id,
        toolName: toolCall.function.name,
        success: true,
        duration: Date.now() - started,
        result: `No presentation card matches "${form}". The catalog currently holds:\n\n${renderPresentationCatalog()}`,
      };
    }
    const rendered = matches.map(renderPresentationCard).join('\n\n');
    return {
      id: toolCall.id,
      toolName: toolCall.function.name,
      success: true,
      duration: Date.now() - started,
      result: rendered,
    };
  }

  getSnapshotPort(): WorkspaceSnapshotPort | undefined {
    return this.delegate.getSnapshotPort?.();
  }

  getMetadata(toolName: string): { sideEffects?: boolean; isWrite?: boolean; timeoutMs?: number } | undefined {
    // ask_user 同样不在 tools 名单（按名转发面）：用户在填表上花的时间
    // 远长于通用工具闸，声明独立超时；纯只读交互，不产生快照。
    if ((toolName === ASK_USER_TOOL_NAME || toolName === PRESENT_OPTIONS_TOOL_NAME) && this.userInteraction) {
      return { sideEffects: false, isWrite: false, timeoutMs: ASK_USER_TIMEOUT_MS };
    }
    // request_plan 不在 tools 名单（按名转发面）：声明独立超时（规划自身
    // 180s + 出卡收尾），不被通用工具闸（180s）贴线掐断。只读思考面。
    if (toolName === REQUEST_PLAN_TOOL_NAME && this.planControl) {
      return { sideEffects: false, isWrite: false, timeoutMs: REQUEST_PLAN_TIMEOUT_MS };
    }
    const tool = this.tools.find(t => t.name === toolName);
    if (!tool) return this.delegate.getMetadata(toolName);
    const meta = {
      sideEffects: tool.tags.includes(Tags.DESTRUCTIVE)
        || tool.tags.includes(Tags.SHELL)
        || tool.tags.includes(Tags.MCP)
        || tool.tags.includes(Tags.AGENT),
      isWrite: tool.tags.includes(Tags.WRITE) || tool.tags.includes(Tags.DESTRUCTIVE),
    };
    // A delegation is one tool call wrapping a whole nested agent loop, so the
    // executor's declared budget must reach the engine's tool-execution cap —
    // otherwise the generic tool timeout kills subagents that were given far
    // more. Delegations are NEVER isWrite: they run concurrently in the
    // parent's reads pool (2026-09-20 — four bash_executor scans must overlap,
    // not queue). Same-file write safety comes from the shared FileLockManager
    // at the inner write_file/edit_file level, not from serializing whole
    // agents — serializing them killed the fan-out delegations exist for.
    if (tool.tags.includes(Tags.AGENT)) {
      const sub = this.subagentExecutor?.getMetadata(toolName);
      if (sub) return { sideEffects: sub.sideEffects ?? true, isWrite: false, timeoutMs: sub.timeoutMs };
    }
    return meta;
  }

  async execute(toolCall: ToolCall, signal?: AbortSignal): Promise<ToolResult> {
    const startedAt = Date.now();
    const result = await this.executeRouted(toolCall, signal);
    const errorText = typeof result.error === 'string' ? result.error : '';
    // 失败记账闸口（错误台账四源之一，见 shared/errorLog.ts）：所有真失败
    // 都在此处过账——未知工具、守卫拦截、MCP/外部/子代理/内建执行器的失败
    // 一网打尽。权限拒绝不算（用户说不，是预期交互流，记账即噪音）；「无
    // 匹配 exit 1」这类良性语义在适配器里已是 success，天然不进账。台账
    // 自身永不成为故障源：sink 抛错按没有记账处理。
    const failed = result.success === false || errorText.length > 0;
    if (failed && this.errorLogSink && !errorText.startsWith('Permission denied')) {
      try {
        this.errorLogSink(formatErrorLine(buildToolErrorEntry(Date.now(), toolCall.function.name, errorText, Date.now() - startedAt)));
      } catch {
        // 记账失败静默丢弃。
      }
    }
    return result;
  }

  private async executeRouted(toolCall: ToolCall, signal?: AbortSignal): Promise<ToolResult> {
    // stop_branch（分支控制工具，2026-11-05）不走 defs 名单：编排器在飞时
    // 才出现在模型清单（branchControlToolDefs），执行转发编排器（其 execute
    // 顶部按名短路）。放在 known 检查之前——它天然不在公共/委派 defs 里。
    // 停支不设权限卡：pause/abort 都保留断点存档（非破坏），与插话链的
    // 宿主缝 stopBranchByCallId 同为直接执行。
    if (toolCall.function.name === 'stop_branch' && this.subagentExecutor) {
      return this.subagentExecutor.execute(toolCall, signal);
    }
    // steer_branch（B3.2）同构：模型改向只在宿主给了转向通路时出现在清单，
    // 执行转发编排器（其 execute 顶部按名短路）。不设权限卡（改向不破坏）。
    if (toolCall.function.name === 'steer_branch' && this.subagentExecutor) {
      return this.subagentExecutor.execute(toolCall, signal);
    }
    // request_plan（决策边界刀 2，2026-11-07）同构转发：宿主 PlanControl
    // 桥接规划编排（planByThinking + 出卡），规划产物随工具结果回填。同样
    // 放在 known 检查之前——它天然不在公共/委派 defs 里。不设权限卡（规划
    // 是只读思考面，非破坏）。
    if (toolCall.function.name === REQUEST_PLAN_TOOL_NAME && this.planControl) {
      return this.planControl.execute(toolCall, signal);
    }
    // ask_user（2026-11-30）同构转发：宿主渲染交互卡并等待提交，答案文字
    // 随工具结果回填。放在 known 检查之前——它天然不在公共/委派 defs 里，
    // 只有桌面端注入了宿主。
    if (
      (toolCall.function.name === ASK_USER_TOOL_NAME || toolCall.function.name === PRESENT_OPTIONS_TOOL_NAME)
      && this.userInteraction
    ) {
      return this.userInteraction.execute(toolCall, signal);
    }

    const known = this.tools.find(t => t.name === toolCall.function.name);
    if (!known) {
      return {
        id: toolCall.id,
        toolName: toolCall.function.name,
        error: `Unknown tool "${toolCall.function.name}". If it is a deferred built-in or MCP tool, call discover_tools with "${toolCall.function.name}" (or its keywords) and retry — do not invent tool names.`,
        success: false,
        duration: 0,
      };
    }

    if (toolCall.function.name === 'execute_command' && this.commandGuard) {
      const args = safeParseArgs(toolCall.function.arguments);
      const command = typeof args.command === 'string' ? args.command : '';
      const blocked = this.commandGuard(command);
      if (blocked) {
        return {
          id: toolCall.id,
          toolName: toolCall.function.name,
          error: blocked,
          success: false,
          duration: 0,
        };
      }
    }

    // ── Permission gate: consult PermissionManager before executing ──
    // 闸前预出卡（2026-11-16 bug1）：agent 类委派在问用户之前先亮「已受理、
    // 待批准」卡——同批多支委派（一写代码一跑测试）的卡不再逐张跟着权限
    // 审批冒出来，第二张卡的出现时刻不被用户决策时间绑架。
    if (known.tags.includes(Tags.AGENT) && this.subagentExecutor?.emitQueued) {
      try {
        this.subagentExecutor.emitQueued(toolCall);
      } catch {
        // 显示故障不阻断执行（与编排器内 emit 同纪律）。
      }
    }
    // hostAuthorized：宿主自己的手脚（交付闸的验证命令）。非交互模式下没有 TTY
    // 可确认，权限层若照旧拦就必然判「不交付」；只跳过宿主发的调用，模型发起的
    // 命令照旧过闸（标记不可由模型伪造，见 ToolCall.hostAuthorized 注释）。
    if (this.permissionManager && toolCall.hostAuthorized !== true) {
      const args = safeParseArgs(toolCall.function.arguments);
      const isWrite = known.tags.includes(Tags.WRITE) || known.tags.includes(Tags.DESTRUCTIVE);
      // 写性未知 ≠ 只读（审计批 5①）：MCP 工具的写性客户端永远无从得知
      // （注册恒 [Tags.MCP]），外部脚本工具执行的是模板+模型参数拼出的任意
      // 命令——两者缺省都不是可证明的读。判成 isRead 让 PLAN/DONT_ASK
      // 放行 MCP 服务的写工具和任意脚本执行（只读模式形同虚设，且外部
      // 执行器把翻译出的 execute_command 直打裸 adapter，不再有第二道闸）。
      // 显式声明 Tags.READ 的外部工具仍算读；NORMAL 不受影响（中风险照旧
      // 弹卡）。
      const unknownSideEffects = known.tags.includes(Tags.MCP)
        || (known.tags.includes(Tags.EXTERNAL) && !known.tags.includes(Tags.READ));
      const preview = buildWritePreview(toolCall.function.name, args);
      const ctx: PermissionContext = {
        tool: toolCall.function.name,
        command: typeof args.command === 'string' ? args.command : undefined,
        description: known.description,
        isRead: !isWrite && !unknownSideEffects,
        riskLevel: known.riskLevel ?? 'medium',
        serverName: known.serverName,
        path: preview?.path,
        contentPreview: preview?.contentPreview,
        signal,
      };
      const decision = await this.permissionManager.askUser(ctx);
      if (!decision.allowed) {
        // 闸前卡收口（2026-11-16 bug1）：拒绝时把「待批准」卡结算为
        // 「用户没批」，不让它永远挂在活跃队列。
        if (known.tags.includes(Tags.AGENT) && this.subagentExecutor?.emitDenied) {
          try {
            this.subagentExecutor.emitDenied(toolCall, `Permission denied${decision.reason ? `: ${decision.reason}` : ''}`);
          } catch {
            /* 显示故障不阻断结算 */
          }
        }
        return {
          id: toolCall.id,
          toolName: toolCall.function.name,
          error: `Permission denied${decision.reason ? `: ${decision.reason}` : ''}`,
          success: false,
          duration: 0,
        };
      }
    }

    // merge_branch 必须过完上面的写闸才转发（设计稿 §3.5.6）。编排器持有
    // 支账与提交端口；控制面缺席时返回诚实错误，不悄悄落到文件适配器上。
    if (toolCall.function.name === MERGE_BRANCH_TOOL_NAME) {
      if (!this.branchMergeControl) {
        return {
          id: toolCall.id,
          toolName: toolCall.function.name,
          error: 'merge_branch is unavailable: no branch-merge control plane was installed by this host.',
          success: false,
          duration: 0,
        };
      }
      return this.branchMergeControl.executeMerge(toolCall, signal);
    }

    // discover_tools 是注册表自持的索引工具：搜索与激活都发生在注册表里，
    // 不下沉任何执行器（delegate 适配器的清单里没有它的实现）。放在权限闸
    // 之后——它带 READ/low，所有模式静默放行，不影响写闸语义。
    if (toolCall.function.name === 'discover_tools') {
      return this.executeDiscoverTools(toolCall);
    }

    // presentation_guide 同为注册表自持：表现形式卡的目录与全文渲染都在
    // 注册表完成（卡片本体在 shared/presentationLibrary.ts），不下沉执行器。
    if (toolCall.function.name === 'presentation_guide') {
      return this.executePresentationGuide(toolCall);
    }

    // P2-3 recall_history 注册表自持：调到宿主注入的只读归档检索端口。
    if (toolCall.function.name === 'recall_history') {
      return this.executeRecallHistory(toolCall);
    }

    // Route subagent tools to the orchestrator
    if (known.tags.includes(Tags.AGENT) && this.subagentExecutor) {
      return this.subagentExecutor.execute(toolCall, signal);
    }

    // Route MCP tools to the MCP client
    if (known.tags.includes(Tags.MCP) && this.mcpExecutor) {
      return this.mcpExecutor.execute(toolCall, signal);
    }

    // Route external script tools to their adapter. Ownership beats the tag:
    // 内建 browser/task_kill 也带 EXTERNAL，但它们的执行面在 delegate 里。
    if (known.tags.includes(Tags.EXTERNAL) && this.externalToolsExecutor
      && (!this.externalToolNames || this.externalToolNames.has(known.name))) {
      return this.externalToolsExecutor.execute(toolCall, signal);
    }

    return this.delegate.execute(toolCall, signal);
  }

  /** Get full tagged tool definitions (for permission UI). */
  getTaggedTools(): TaggedTool[] {
    return [...this.tools];
  }

  /** Look up a tool's tags. */
  getTags(toolName: string): string[] {
    return this.tools.find(t => t.name === toolName)?.tags ?? [];
  }
}

/**
 * Build a content preview for write tools so the confirmation dialog can show
 * exactly what will be written:
 * - write_file → the full target path + the content that will be written
 * - edit_file  → the target path + a compact `-old / +new` diff snippet
 * Returns undefined for non-write tools (nothing to preview).
 */
const WRITE_FILE_PREVIEW_MAX = 4000;
const EDIT_SNIPPET_MAX = 200;

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * Build a content preview for write tools so the confirmation dialog can show
 * exactly what will be written:
 * - write_file → the full target path + the content that will be written
 *   (capped so a large generated file doesn't flood the dialog)
 * - edit_file  → the target path + a compact `-old / +new` diff snippet
 * - git_commit → the commit scope + the message itself (the reviewable part)
 * Returns undefined for non-write tools (nothing to preview).
 */
export function buildWritePreview(
  toolName: string,
  args: Record<string, unknown>,
): { path?: string; contentPreview?: string } | undefined {
  if (toolName === 'git_commit') {
    const message = typeof args.message === 'string' ? args.message : '';
    const paths = Array.isArray(args.paths) ? args.paths.map(String) : [];
    return {
      // The card must answer "what exactly am I committing": the message is the
      // reviewable intent, the scope line tells all-changes from a subset.
      path: paths.length > 0 ? paths.join(', ') : '(all changes)',
      contentPreview: clip(message, WRITE_FILE_PREVIEW_MAX),
    };
  }
  if (toolName === 'git_branch') {
    return {
      path: typeof args.name === 'string' ? args.name : undefined,
      contentPreview: typeof args.action === 'string' ? args.action : undefined,
    };
  }
  if (toolName === MERGE_BRANCH_TOOL_NAME) {
    const paths = Array.isArray(args.paths) ? args.paths.map(String) : [];
    return {
      path: `branch ${String(args.call_id ?? '(missing call_id)')}`,
      contentPreview: paths.length ? `paths: ${paths.join(', ')}` : 'all pending branch edits (see the branch change set in the delegation result)',
    };
  }
  if (toolName !== 'write_file' && toolName !== 'edit_file' && toolName !== 'replace_files') return undefined;
  if (toolName === 'replace_files') {
    const files = Array.isArray(args.files) ? args.files.map(String) : [];
    const oldStr = typeof args.oldString === 'string' ? args.oldString : '';
    const newStr = typeof args.newString === 'string' ? args.newString : '';
    return {
      path: files.length > 0 ? files.join(', ') : undefined,
      contentPreview: `- ${clip(oldStr, EDIT_SNIPPET_MAX)}\n+ ${clip(newStr, EDIT_SNIPPET_MAX)}`,
    };
  }
  const path = typeof args.path === 'string' ? args.path : undefined;
  if (toolName === 'write_file') {
    const content = typeof args.content === 'string' ? args.content : '';
    return { path, contentPreview: clip(content, WRITE_FILE_PREVIEW_MAX) };
  }
  const oldStr = typeof args.oldString === 'string' ? args.oldString : '';
  const newStr = typeof args.newString === 'string' ? args.newString : '';
  return {
    path,
    contentPreview: `- ${clip(oldStr, EDIT_SNIPPET_MAX)}\n+ ${clip(newStr, EDIT_SNIPPET_MAX)}`,
  };
}

