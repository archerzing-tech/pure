import type { ToolAdapter, ToolCall, ToolResult } from './types';

export type WorkspaceProjectType = 'node' | 'bun' | 'rust' | 'python' | 'go' | 'unknown';
export type PackageManager = 'bun' | 'npm' | 'pnpm' | 'yarn' | 'cargo' | 'pip' | 'unknown';
export type DeliveryStatus = 'pending' | 'running' | 'passed' | 'degraded' | 'failed' | 'blocked' | 'skipped' | 'not_applicable';
export type DeliveryFailureKind =
  | 'code_error'
  | 'test_failure'
  | 'typecheck_failure'
  | 'build_failure'
  | 'lint_failure'
  | 'audit_finding'
  | 'tool_unavailable'
  | 'network_failure'
  | 'permission_blocked'
  | 'timeout'
  | 'no_evidence'
  | 'scope_drift';

export interface VerificationSpec {
  id: string;
  label: string;
  command: string;
  required: boolean;
  reason: string;
  timeoutMs?: number;
}

export interface WorkspaceProfile {
  projectType: WorkspaceProjectType;
  packageManager: PackageManager;
  manifests: string[];
  /** Actual manifest paths found in the listing (may be nested, e.g.
   * `my-app/package.json`) — used to locate the project directory the
   * delivery gate should audit and verify inside. */
  manifestPaths?: string[];
  scripts: Record<string, string>;
  testFilesFound: boolean;
  gitRepository: boolean;
  relevantFiles: string[];
  verification: VerificationSpec[];
  explorationComplete?: boolean;
}

export interface TaskAcceptanceCriterion {
  id: string;
  description: string;
  verification?: string;
  required: boolean;
}

export interface TaskContract {
  goal: string;
  scope: string[];
  outOfScope: string[];
  constraints: string[];
  acceptanceCriteria: TaskAcceptanceCriterion[];
  verification: VerificationSpec[];
}

export interface DeliveryEvidence {
  id: string;
  phase: 'explore' | 'execute' | 'verify' | 'review' | 'audit' | 'delivery';
  label: string;
  status: DeliveryStatus;
  command?: string;
  exitCode?: number;
  durationMs?: number;
  summary: string;
  output?: string;
  failureKind?: DeliveryFailureKind;
  repairable?: boolean;
  timestamp: number;
}

function call(toolName: string, args: Record<string, unknown>): ToolCall {
  return {
    id: `discovery_${toolName}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    index: 0,
    function: { name: toolName, arguments: JSON.stringify(args) },
  };
}

const DISCOVERY_TOOL_TIMEOUT_MS = 8_000;

async function execute(
  tools: ToolAdapter,
  toolName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ToolResult | null> {
  if (signal?.aborted) return null;
  const local = new AbortController();
  let onOuterAbort: (() => void) | undefined;
  try {
    return await new Promise<ToolResult | null>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout>;
      const cleanup = (): void => {
        clearTimeout(timer);
        local.abort();
        if (onOuterAbort) signal?.removeEventListener('abort', onOuterAbort);
      };
      const finish = (value: ToolResult | null): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      onOuterAbort = (): void => finish(null);
      signal?.addEventListener('abort', onOuterAbort, { once: true });
      timer = setTimeout(() => finish(null), DISCOVERY_TOOL_TIMEOUT_MS);
      tools.execute(call(toolName, args), local.signal).then(finish, () => finish(null));
    });
  } catch {
    return null;
  } finally {
    if (onOuterAbort) signal?.removeEventListener('abort', onOuterAbort);
  }
}

function resultString(result: ToolResult | null): string {
  if (!result?.success) return '';
  if (typeof result.result === 'string') return result.result;
  try { return JSON.stringify(result.result ?? ''); } catch { return ''; }
}

function parseScripts(packageJson: string): Record<string, string> {
  try {
    const parsed = JSON.parse(packageJson) as { scripts?: Record<string, unknown> };
    return Object.fromEntries(Object.entries(parsed.scripts ?? {}).filter(([, value]) => typeof value === 'string')) as Record<string, string>;
  } catch {
    return {};
  }
}

function isIgnoredWorkspacePath(value: string): boolean {
  const normalized = value.trim().replaceAll('\\\\', '/').replace(/^\.\//, '');
  return /^(?:node_modules|dist|build|target|coverage|vendor|\.next|\.git)(?:\/|$)/i.test(normalized);
}

function projectListing(listing: string): string {
  return listing.split(/\r?\n/).filter((entry) => entry.trim() && !isIgnoredWorkspacePath(entry)).join('\n');
}

function hasTestFile(listing: string): boolean {
  return listing.split(/\r?\n/).some((entry) => {
    const line = entry.trim();
    if (!line) return false;
    // 非递归清单只给到目录：约定名为 test/tests/specs/__tests__ 的目录本身就是
    // 「可发现的测试入口」。只看文件名会把标准 test/ 布局判成「没有测试文件」，
    // 交付闸于是以 verify-missing-tests 硬失败（2026-11-23 非交互模式判例：
    // 工作区里 package.json 有 test script、test/smoke.test.mjs 也在，仍然判缺）。
    if (/(?:^|\/)(?:tests?|specs?|__tests__)(?:\/|$)/i.test(line)) return true;
    return /(?:^|[./_-])[^/\n]+\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|[./_-])test_[^/\n]+/i.test(line);
  });
}

function hasAny(listing: string, names: string[]): boolean {
  return names.some((name) => listing.includes(name));
}

function commandForScript(manager: PackageManager, script: string): string {
  if (manager === 'bun') return `bun run ${script}`;
  if (manager === 'pnpm') return `pnpm run ${script}`;
  if (manager === 'yarn') return `yarn ${script}`;
  return `npm run ${script}`;
}

// 刀 1.5 超时分档（2026-10-10）：误杀真测试/构建套件比超时本身贵得多——
// 一个 200s 的正经测试套被 180s 掐死，触发的是一整轮修复（模型重跑、再
// 失败、再复查）；而 lint 挂死多等一分钟只是白等。三档纯配置：快档
// （lint）120s、标准档（typecheck）180s、重档（test/build）300s。
export const TIER_FAST_TIMEOUT_MS = 120_000;
export const TIER_STANDARD_TIMEOUT_MS = 180_000;
export const TIER_HEAVY_TIMEOUT_MS = 300_000;

/** 刀 1.1：按命令关键词套超时分档——模型声明的清单项没有 profile 那份
 *  逐项标注，这里给同一套档位，避免清单项吃 180s 一刀切的默认值。 */
export function verificationTimeoutFor(command: string): number {
  if (/lint/i.test(command)) return TIER_FAST_TIMEOUT_MS;
  if (/(?:typecheck|\btsc\b|check|clippy|analyze)/i.test(command)) return TIER_STANDARD_TIMEOUT_MS;
  return TIER_HEAVY_TIMEOUT_MS;
}

export function buildVerificationPlan(profile: Omit<WorkspaceProfile, 'verification'>): VerificationSpec[] {
  const specs: VerificationSpec[] = [];
  const addScript = (id: string, label: string, script: string, reason: string, required: boolean, timeoutMs: number): void => {
    if (!profile.scripts[script]) return;
    specs.push({ id, label, command: commandForScript(profile.packageManager, script), required, reason, timeoutMs });
  };

  if (profile.projectType === 'rust') {
    specs.push({ id: 'typecheck', label: '类型/编译检查', command: 'cargo check', required: true, reason: 'Rust 项目必须先通过编译检查。', timeoutMs: TIER_STANDARD_TIMEOUT_MS });
    specs.push({ id: 'test', label: '自动化测试', command: 'cargo test', required: true, reason: 'Rust 项目必须有真实测试结果。', timeoutMs: TIER_HEAVY_TIMEOUT_MS });
    specs.push({ id: 'build', label: '项目构建', command: 'cargo build', required: true, reason: 'Rust 项目必须能构建。', timeoutMs: TIER_HEAVY_TIMEOUT_MS });
    return specs;
  }

  if (profile.projectType === 'python') {
    specs.push({ id: 'test', label: '自动化测试', command: 'pytest', required: profile.testFilesFound, reason: 'Python 项目使用 pytest 验证行为。', timeoutMs: TIER_HEAVY_TIMEOUT_MS });
    addScript('typecheck', '类型检查', 'typecheck', '项目声明了类型检查脚本。', true, TIER_STANDARD_TIMEOUT_MS);
    addScript('lint', '代码规范检查', 'lint', '项目声明了 lint 脚本。', true, TIER_FAST_TIMEOUT_MS);
    addScript('build', '项目构建', 'build', '项目声明了生产构建脚本。', true, TIER_HEAVY_TIMEOUT_MS);
    return specs;
  }

  addScript('typecheck', '类型检查', 'typecheck', '项目声明了类型检查脚本。', true, TIER_STANDARD_TIMEOUT_MS);
  addScript('lint', '代码规范检查', 'lint', '项目声明了 lint 脚本。', true, TIER_FAST_TIMEOUT_MS);
  if (profile.scripts.test) {
    specs.push({
      id: 'test',
      label: '自动化测试',
      command: commandForScript(profile.packageManager, 'test'),
      required: profile.testFilesFound,
      reason: profile.testFilesFound ? '项目存在测试入口和测试文件。' : '项目声明了测试脚本，但没有发现可识别的测试文件。',
      timeoutMs: TIER_HEAVY_TIMEOUT_MS,
    });
  }
  addScript('build', '项目构建', 'build', '项目声明了生产构建脚本。', true, TIER_HEAVY_TIMEOUT_MS);
  return specs;
}

// ── 刀 1.4：discoverWorkspace 会话内缓存 ──
// 探针每轮全量递归扫描（~2s，工具级 8s 超时封顶），而一个会话里工作区的
// 「骨架」——manifest 布局、package.json scripts、测试文件存在性，即
// profile 的全部输入——极少变。缓存按机械指纹校验，指纹不变直接复用：
// - git_status --short 全文：git 工作区的强信号，任何深度的增删改都翻面；
// - 根目录非递归清单：非 git 工作区唯一可得的结构信号（退路）；
// - package.json 内容复读：提交可能藏住已跟踪文件的改动，scripts 直接进
//   验证计划，必须逐字比对兜底。
// 附-5 已言明指纹会静默失效（未跟踪目录深处的增删两边都看不见），这是
// 接受的残余风险：宿主不判「哪些改动影响 profile」——那是判断，不是缓存。
// 任何校验读取失败（超时/中止/通道坏）一律回全量：宁可重扫，不给陈旧
// profile。缓存随 ToolAdapter 实例走（WeakMap）——宿主一个会话一个实例，
// 会话结束实例即弃，天然会话内作用域。

interface WorkspaceFingerprint {
  /** git_status 全文；null = 非 git 仓库或捕获时 git 通道失灵。 */
  gitStatus: string | null;
  /** 根目录非递归清单。 */
  rootListing: string;
  /** package.json 实际路径（嵌套 manifest 也认）与捕获时内容。 */
  packageJsonPath: string | null;
  packageJson: string;
}

const workspaceProfileCache = new WeakMap<ToolAdapter, { profile: WorkspaceProfile; fingerprint: WorkspaceFingerprint }>();

function workspacePackageJsonPath(profile: Omit<WorkspaceProfile, 'verification'>): string | null {
  return profile.manifestPaths?.find((entry) => entry === 'package.json' || entry.endsWith('/package.json')) ?? null;
}

async function captureWorkspaceFingerprint(tools: ToolAdapter, profile: WorkspaceProfile, signal?: AbortSignal): Promise<WorkspaceFingerprint | null> {
  const status = await execute(tools, 'git_status', {}, signal);
  const root = await execute(tools, 'list_files', { path: '.', recursive: false }, signal);
  if (root?.success !== true) return null;
  const packageJsonPath = workspacePackageJsonPath(profile);
  const packageJson = packageJsonPath ? resultString(await execute(tools, 'read_file', { path: packageJsonPath, lineNumbers: false }, signal)) : '';
  return {
    gitStatus: status?.success === true ? resultString(status) : null,
    rootListing: resultString(root),
    packageJsonPath,
    packageJson,
  };
}

async function workspaceUnchanged(tools: ToolAdapter, prev: WorkspaceFingerprint, signal?: AbortSignal): Promise<boolean> {
  if (prev.gitStatus !== null) {
    // 捕获时有 git 信号、校验时失灵——不赌，回全量（指纹强度不许悄悄降级）。
    const status = await execute(tools, 'git_status', {}, signal);
    if (status?.success !== true || resultString(status) !== prev.gitStatus) return false;
  }
  const root = await execute(tools, 'list_files', { path: '.', recursive: false }, signal);
  if (root?.success !== true || resultString(root) !== prev.rootListing) return false;
  if (prev.packageJsonPath) {
    const packageJson = resultString(await execute(tools, 'read_file', { path: prev.packageJsonPath, lineNumbers: false }, signal));
    if (packageJson !== prev.packageJson) return false;
  }
  return true;
}

export async function discoverWorkspace(tools: ToolAdapter, signal?: AbortSignal): Promise<WorkspaceProfile> {
  const cached = workspaceProfileCache.get(tools);
  if (cached && await workspaceUnchanged(tools, cached.fingerprint, signal)) {
    // 浅拷贝隔离：调用方拿到的是快照，改坏它也毒不到缓存。
    return { ...cached.profile };
  }
  const profile = await scanWorkspace(tools, signal);
  // 探索本身失败的 profile 不进缓存（下一轮照常重试）；指纹抓不到（根清单
  // 读失败）同样放弃——有缓存但校验不动等于白背状态。
  if (profile.explorationComplete === true) {
    const fingerprint = await captureWorkspaceFingerprint(tools, profile, signal);
    if (fingerprint) workspaceProfileCache.set(tools, { profile, fingerprint });
  }
  return profile;
}

async function scanWorkspace(tools: ToolAdapter, signal?: AbortSignal): Promise<WorkspaceProfile> {
  const listingResult = await execute(tools, 'list_files', { path: '.', recursive: true }, signal);
  const rawListing = resultString(listingResult).slice(0, 40_000);
  const listing = projectListing(rawListing);
  const manifestNames = ['package.json', 'bun.lock', 'bun.lockb', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'Cargo.toml', 'Cargo.lock', 'pyproject.toml', 'requirements.txt', 'go.mod'];
  const listingLines = listing.split(/\r?\n/).map((entry) => entry.trim()).filter(Boolean);
  const manifestPaths = listingLines.filter((entry) => manifestNames.includes(entry.split('/').pop() ?? ''));
  const manifests = manifestNames.filter((name) => manifestPaths.some((entry) => entry === name || entry.endsWith(`/${name}`)));
  // The manifest may live at the workspace root OR inside a generated project
  // subdirectory (e.g. `my-app/package.json`). Read scripts from wherever the
  // manifest actually is so a nested project gets a real verification plan.
  const hasManifest = (name: string): boolean => manifests.some((entry) => entry === name || entry.endsWith(`/${name}`));
  const packageJsonPath = manifestPaths.find((entry) => entry === 'package.json' || entry.endsWith('/package.json'));
  const packageJson = packageJsonPath ? resultString(await execute(tools, 'read_file', { path: packageJsonPath, lineNumbers: false }, signal)) : '';
  const scripts = parseScripts(packageJson);
  const projectType: WorkspaceProjectType = hasManifest('Cargo.toml')
    ? 'rust'
    : hasManifest('pyproject.toml') || hasManifest('requirements.txt')
      ? 'python'
      : hasManifest('go.mod')
        ? 'go'
        : hasManifest('bun.lock') || hasManifest('bun.lockb')
          ? 'bun'
          : hasManifest('package.json')
            ? 'node'
            : 'unknown';
  const packageManager: PackageManager = projectType === 'rust'
    ? 'cargo'
    : projectType === 'python'
      ? 'pip'
      : hasManifest('bun.lock') || hasManifest('bun.lockb')
        ? 'bun'
        : hasManifest('pnpm-lock.yaml')
          ? 'pnpm'
          : hasManifest('yarn.lock')
            ? 'yarn'
            : hasManifest('package.json')
              ? 'npm'
              : 'unknown';
  const profile: Omit<WorkspaceProfile, 'verification'> = {
    projectType,
    packageManager,
    manifests,
    manifestPaths,
    scripts,
    testFilesFound: hasTestFile(listing),
    gitRepository: hasAny(rawListing, ['.git']),
    relevantFiles: manifests.filter((name) => !name.endsWith('.lock') && !name.endsWith('.lockb')),
    explorationComplete: listingResult?.success === true,
  };
  return { ...profile, verification: buildVerificationPlan(profile) };
}

export function classifyDeliveryFailure(output: string, exitCode?: number): DeliveryFailureKind {
  const text = `${output} ${exitCode ?? ''}`;
  if (/(?:command not found|not installed|no such file|missing.*lock|lockfile.*missing)/i.test(text)) return 'tool_unavailable';
  if (/(?:permission denied|operation not permitted|权限不足)/i.test(text)) return 'permission_blocked';
  if (/(?:timeout|timed out|ETIMEDOUT|ECONNRESET|ENETUNREACH|ENOTFOUND|network|registry)/i.test(text)) return 'network_failure';
  if (/(?:type error|ts\d{3,4}|typecheck)/i.test(text)) return 'typecheck_failure';
  if (/(?:lint|eslint|ruff|clippy)/i.test(text)) return 'lint_failure';
  if (/(?:build failed|compile error|compilation failed|编译失败)/i.test(text)) return 'build_failure';
  if (/(?:assert|test failed|tests failed|expected .* received|FAIL)/i.test(text)) return 'test_failure';
  return 'code_error';
}

export function deliveryStatusLabel(status: DeliveryStatus): string {
  switch (status) {
    case 'passed': return '通过';
    case 'failed': return '失败';
    case 'degraded': return '降级完成';
    case 'blocked': return '环境阻断';
    case 'running': return '进行中';
    case 'skipped': return '已跳过';
    case 'not_applicable': return '不适用';
    default: return '待执行';
  }
}

/** True when the workspace has no recognizable project structure — callers use
 * this to present the probe result honestly ("从零搭建") instead of printing
 * unknown/unknown noise for a from-scratch build. */
export function isBareWorkspace(profile: Pick<WorkspaceProfile, 'projectType' | 'manifests' | 'verification'>): boolean {
  return profile.projectType === 'unknown' && profile.manifests.length === 0 && profile.verification.length === 0;
}

export function workspaceProfileSummary(profile: WorkspaceProfile): string {
  const commands = profile.verification.filter((spec) => spec.command).map((spec) => `${spec.label}: ${spec.command}`).join('；');
  const exploration = profile.explorationComplete === false ? '探索不完整' : '探索完成';
  return `项目类型：${profile.projectType}；包管理器：${profile.packageManager}；${exploration}；验证入口：${commands || '未发现标准验证入口'}`;
}

/** 从用户原话里提取显式编号要求（1）/(1)/1. 等），作为可核对的验收条目。
 *  2026-12-24 案例：用户列了 5 条编号要求（3 关 / 钥匙门匹配 / 玩家走位…），
 *  bare 工作区只生成了「1 项验收标准」，逐条诉求在契约层丢失。只做确定性
 *  拆分：至少 2 条、编号 1..12、每条去尾标点并截到 160 字；不提要求时返回空。 */
export function extractNumberedRequirements(request: string): string[] {
  const text = (request ?? '').trim();
  if (!text) return [];
  // 「v2.0」「3.5」不是编号：. 后不许紧跟数字；编号前必须是行首或分隔符。
  const re = /(?:^|[\s,，;；。:：])(?:(\d{1,2})[）)、]|[（(](\d{1,2})[）)]|(\d{1,2})\.(?!\d))\s*/g;
  const matches: Array<{ num: number; start: number; end: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const num = Number(m[1] ?? m[2] ?? m[3]);
    if (!Number.isFinite(num) || num < 1 || num > 12) continue;
    matches.push({ num, start: m.index, end: re.lastIndex });
  }
  // 要求编号从 1 开始、整体递增：过滤掉「第一步/2 小时」类偶发数字。
  const ordered: typeof matches = [];
  let expect = 1;
  for (const hit of matches) {
    if (hit.num === expect) {
      ordered.push(hit);
      expect += 1;
    }
  }
  if (ordered.length < 2) return [];
  const out: string[] = [];
  for (let i = 0; i < ordered.length; i++) {
    const from = ordered[i].end;
    const to = i + 1 < ordered.length ? ordered[i + 1].start : text.length;
    const raw = text.slice(from, to).replace(/^[\s:：]+/, '').replace(/[\s;；。]+$/, '').trim();
    if (!raw) continue;
    out.push(raw.length > 160 ? `${raw.slice(0, 160)}…` : raw);
  }
  return out.length >= 2 ? out.slice(0, 12) : [];
}

/** 只有情绪判断、没有具体改动点的反馈（2026-12-24 案例：用户只说「当前的项目
 *  UI 和交互我不满意，你来改。」，模型直接涨 50% 代码重做）。判定只做确定性
 *  词面识别：短句、带不满关键词，且没有点名具体控件/文件/做法。命中时宿主
 *  把「先给 2–3 个具体假设或只读计划再动」写进验收契约，不替模型决定改什么。 */
export function isVagueRedesignFeedback(request: string): boolean {
  const text = (request ?? '').replace(/\s+/g, ' ').trim();
  if (!text || text.length > 80) return false;
  const dissatisfied = /(?:不满意|不喜欢|不好看|难看|太丑|很丑|不行|不好|很乱|差劲|垃圾|丑|不咋地)/.test(text);
  if (!dissatisfied) return false;
  // 点名了具体对象/做法就不算含糊：文件名、路径、颜色、按钮、字号、间距、
  // 交互细节、明确动词（改成/换成/加上）都说明用户已经说了要什么。
  const specific = /(?:[\w.-]+\/(?:[\w.-]+\/)*[\w.-]+|\.[a-z]{2,4}\b|按钮|颜色|字体|字号|间距|布局|动画|文案|标题|位置|文件名|路径|第\s*\d|改成|换成|加上|去掉|删除|重写|行号|函数|接口)/i.test(text);
  return !specific;
}

export function buildTaskContract(request: string, profile: WorkspaceProfile): TaskContract {
  const verification = profile.verification;
  const acceptanceCriteria: TaskAcceptanceCriterion[] = verification.map((spec) => ({
    id: spec.id,
    description: `${spec.label}必须有真实结果：${spec.command}`,
    verification: spec.command,
    required: spec.required,
  }));
  // 用户逐条列的要求原样成为验收条目：验证命令之外的产物形状（关数、交互、
  // 视觉）不能只靠仓根测试覆盖，也不能被「1 项通用证据」吸收掉。
  for (const [index, requirement] of extractNumberedRequirements(request).entries()) {
    acceptanceCriteria.push({
      id: `req-${index + 1}`,
      description: requirement,
      required: true,
    });
  }
  // 模糊反馈先问后改：情绪判断不能当成明确需求，确认前不动文件。
  if (isVagueRedesignFeedback(request)) {
    acceptanceCriteria.unshift({
      id: 'clarify-first',
      description: '反馈只有情绪判断、没有具体改动点：先给出 2–3 个具体的猜测/选项（或一份只读修改计划），等用户确认后再改文件。',
      required: true,
    });
  }
  const missingTestInfrastructure = profile.projectType !== 'unknown'
    && (!profile.scripts.test || !profile.testFilesFound);
  if (missingTestInfrastructure) {
    acceptanceCriteria.unshift({
      id: 'test-infrastructure',
      description: '必须先补齐项目测试基础设施：选择合适的测试 runner，加入可执行的 test script，并创建至少一个覆盖主流程的 smoke/focused 测试文件；完成后实际运行测试。',
      required: true,
    });
  }
  if (profile.explorationComplete === false) {
    acceptanceCriteria.unshift({
      id: 'explore',
      description: '写码/改文件的交付必须先完成项目探索；当前目录结构或清单不完整时禁止宣称交付。分析/审阅/答疑类请求不适用此条——直接读用户点名的目标，不必先探查工作区。',
      required: true,
    });
  }
  if (acceptanceCriteria.length === 0) {
    acceptanceCriteria.push({
      id: 'evidence',
      description: '必须形成可复现的交付验证证据，不能只依据模型口头确认。',
      required: true,
    });
  }
  return {
    goal: request.trim(),
    scope: profile.relevantFiles.length > 0 ? profile.relevantFiles : ['由探索阶段确认的相关源文件'],
    outOfScope: ['不改变 Git 历史、暂存区或提交状态', '不因验证失败而隐瞒结果或跳过质量门禁'],
    constraints: ['先读取再修改', '每个阶段完成后保留实际验证结果', '工具、权限或网络阻断时标记为阻断，不伪造通过', '不写针对具体数据/测试期望的特例硬编码来凑绿；用户要求与现有测试期望冲突时先指出冲突，按用户点名的权威来源实现'],
    acceptanceCriteria,
    verification,
  };
}

export function formatTaskContract(contract: TaskContract): string {
  const criteria = contract.acceptanceCriteria
    .map((criterion) => `- ${criterion.id}：${criterion.description}${criterion.verification ? `（验证：${criterion.verification}）` : ''}`)
    .join('\n');
  const scope = contract.scope.map((item) => `- ${item}`).join('\n');
  const constraints = contract.constraints.map((item) => `- ${item}`).join('\n');
  const outOfScope = contract.outOfScope.map((item) => `- ${item}`).join('\n');
  return `<delivery_contract>\n目标：${contract.goal}\n范围：\n${scope}\n验收标准：\n${criteria}\n约束：\n${constraints}\n不包含：\n${outOfScope}\n</delivery_contract>`;
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Delivery verification pipeline (agent-driven loop + deterministic backstop)
// ═══════════════════════════════════════════════════════════════════════════════
// Replaces the old post-hoc "交付前测试与审计" gate (LLM VERDICT parsing +
// separate audit runner), which was brittle and slow. The model now runs the
// pipeline ITSELF as the final plan stage (Claude-Code-style verification
// loop), and the GUI re-runs only the mechanical checks at turn end as a
// deterministic stop-gate with a bounded auto-fix loop.

// ── 交付直达卡（人格轨道刀 6b）：产物标记协议 ──
// 产物卡的收集面此前只认 write/edit 类工具调用——bash heredoc、生成器脚本、
// 或模型在无工具路径下给出的文件都会漏卡，用户被迫自己去翻文件系统找「东西
// 在哪」。先例（已随设计先行闸退役）：模型明说「产物已就绪：<路径>」
// （每份一行），宿主解析后与工具收集并集去重，实时渲染与重载回放走同一个
// 解析函数（重载渲染纪律：实时=重放，不许两套口径）。

/** Deliverable marker the model emits when a finished artifact is ready for
 * the user — the text-side collection channel that complements the write/edit
 * tool side. One line per deliverable. */
export const DELIVERY_MARKER = '## 产物已就绪：';

/** Extract every deliverable path from DELIVERY_MARKER lines in the assistant
 * output (e.g. `## 产物已就绪：designs/v2.html`), in order of appearance,
 * deduplicated. Empty when the marker is absent or names no file. */
export function parseDeliveryMarkers(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const re = /##\s*产物已就绪：[^\S\n]*([^\s\n]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const path = match[1];
    if (path && !seen.has(path)) {
      seen.add(path);
      out.push(path);
    }
  }
  return out;
}

/**
 * Build the delivery-pipeline prompt injected into the user turn for project
 * build tasks. Four classes of checks form the completion bar: the model
 * reviews its own code and runs typecheck → unit tests → e2e/build checks
 * with the exact commands discovered from the workspace, fixing root causes
 * and re-running until everything passes. Evidence (command + real result) is
 * mandatory. 2026-11-18 用户定案：这里只定「完成时什么必须为真」，不再规定
 * 执行顺序——先检视还是先跑测试、验证安排在实现中还是实现后，都是模型的事
 * （何时做的裁决权归模型，机制只答怎么做成）。
 */
// profile 无默认值（footgun 纪律延续）：忘传会让构建任务静默丢掉工作区实测
// 的验证命令清单。
export function formatDeliveryPipeline(profile: WorkspaceProfile | undefined): string {
  const commands = profile && profile.verification.length > 0
    ? profile.verification.map((spec) => `- ${spec.label}：\`${spec.command}\`${spec.required ? '' : '（可选）'}`).join('\n')
    : '- 先探明项目的验证入口（package.json scripts / Cargo.toml / pyproject.toml），没有标准入口时先补齐测试基础设施再验证。';
  return `<delivery_pipeline>
交付验证管线（项目交付的唯一完成标准）：
1. 代码检视：实现完成后，用 git_diff / 重读改动文件的方式审查自己的代码——正确性、边界条件、与需求的一致性；发现的问题当场修复。
2. Typecheck：运行项目声明的类型/编译检查。
3. 单元测试：运行项目的自动化测试；没有测试基础设施时先补齐再运行。
4. 端到端验证：运行构建/启动/端到端检查，确认产物真实可用。

本工作区发现的验证命令（必须真实执行，不得跳过或虚构结果）：
${commands}

规则：
- 任何一步失败：定位根因并修复，然后从失败的那一步重新执行——循环直到全部通过，禁止带着失败的检查宣布完成。
- 每一步在回复中给出真实证据（执行的命令 + 关键结果摘要），禁止只说"已通过"。
- 四类检查全部真实通过，交付才算完成；何时插进工作流、按什么顺序跑，按任务自行安排。
- 全部通过就收尾交付，验证循环到此为止（2026-11-18 大屏原型判例：31 项全绿后又自磨 30+ 分钟）。之后再冒出问题先归类：真实产品缺陷才修（修完重验）；自己的断言写错或太弱，改断言本身，不算产品问题；环境抖动（网络、瓦片、超时类）如实点名，不算失败。继续打磨美化不是重启循环的理由——想继续，一句话向用户提出，由用户决定。
- 验证脚本放工作区内可复现的位置（如 \`tests/verify.mjs\`），不要写到 \`/tmp\` 等临时目录（2026-12-24 复测：7 个验证脚本留在 \`/tmp\`，工作区不可复现）。收尾前清理自己起的临时物：无头浏览器进程、临时 profile、一次性截图；工作区只留产物与可复现的验证脚本。
- 同一份代码已经跑通过的验证不要重跑：文件内容没变，结果不会变；失败过的验证先修根因（改代码）再重跑一次。
- 自建验证脚本保持精简，只断言用户要求的行为，不要重写一份与产品等量的 DOM/Canvas stub 来逐帧模拟（2026-12-25 复测：12.6KB 校验脚本逼近 35KB 产物三分之一，改脚本比改产品更费时）；优先用现成无头浏览器或静态断言，修不一致时先改产品代码，别反复调测试脚本凑绿。
- 用户要求/README 与现有测试期望冲突时：不要为了让测试变绿在产品代码里写数据特例或硬编码常量（判例：把退款率分母写成 \`gross - 20\` 去凑某条断言）；发现冲突就停，先在回复里明确指出哪条要求与哪条测试期望冲突，按用户点名的权威来源实现；用户未指定时以需求文档/用户要求为准，并说明哪些测试期望需要同步更新，不要反复推导同一处冲突。
- 工具、权限或网络原因导致某步无法执行时，如实标记为受阻并说明原因，不得伪造通过。
</delivery_pipeline>`;
}

// ── Deterministic delivery verification (end-of-turn backstop) ──

/** Heuristic: does this shell command look like a verification step
 * (typecheck / test / build / lint)? Used to recognize the model's own
 * verification commands in the live tool stream. */
export function isVerificationCommand(command: string): boolean {
  // `node --test` / `node --run test`（2026-11-23 一次性 CLI 判例）：Node 内置
  // 测试跑器是零依赖项目里最常见的验收入口，漏了它，非交互授权与绿信号都
  // 认不出「模型已经在跑项目自己的测试」。
  return /(?:npm run (?:typecheck|test|build|lint|check|verify)|npm test|bun (?:test|run (?:typecheck|test|build|lint|check))|pnpm (?:test|run (?:typecheck|test|build|lint|check))|tsc(?: --noEmit)?|cargo (?:test|build|check|clippy)|pytest|python -m pytest|vitest|jest|go test|make (?:test|check)|flutter test|flutter analyze|node\s+(?:--test|--run\s+(?:test|build|lint|typecheck))|deno\s+test)/i.test(command);
}

export interface DeliveryStepResult {
  id: string;
  label: string;
  command: string;
  status: 'passed' | 'failed' | 'skipped';
  exitCode?: number;
  durationMs: number;
  output: string;
  failureKind?: DeliveryFailureKind;
}

export interface DeliveryVerificationResult {
  passed: boolean;
  steps: DeliveryStepResult[];
}

const DELIVERY_STEP_TIMEOUT_MS = 180_000;
const DELIVERY_OUTPUT_MAX_CHARS = 6_000;

function deliveryCall(toolName: string, args: Record<string, unknown>): ToolCall {
  return {
    id: `delivery_${toolName}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    index: 0,
    function: { name: toolName, arguments: JSON.stringify(args) },
  };
}

/** Run one verification spec exactly once, resolving null on timeout/abort. */
async function runDeliveryStepOnce(
  tools: ToolAdapter,
  spec: VerificationSpec,
  signal?: AbortSignal,
): Promise<ToolResult | null> {
  try {
    return await new Promise<ToolResult | null>((resolve) => {
      let settled = false;
      const local = new AbortController();
      const onAbort = (): void => finish(null);
      const timer = setTimeout(() => finish(null), spec.timeoutMs ?? DELIVERY_STEP_TIMEOUT_MS);
      const finish = (value: ToolResult | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        local.abort();
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      tools.execute(deliveryCall('execute_command', { command: spec.command }), local.signal).then(finish, () => finish(null));
    });
  } catch {
    return null;
  }
}

/** Retry a transiently-failed verification step once so a command that died on
 * a network/registry/tool-channel blip is re-run instead of killing the whole
 * delivery pipeline. Deterministic failures (real compile/test errors) are
 * never retried — the exit code and output are the evidence. */
async function runDeliveryStep(
  tools: ToolAdapter,
  spec: VerificationSpec,
  signal?: AbortSignal,
): Promise<{ result: ToolResult | null; retried: boolean }> {
  const first = await runDeliveryStepOnce(tools, spec, signal);
  if (signal?.aborted || first === null || first.success === true) return { result: first, retried: false };
  const output = String(first.error ?? first.result ?? '');
  const kind = classifyDeliveryFailure(output, 1);
  const transient = kind === 'timeout' || kind === 'network_failure' || kind === 'tool_unavailable';
  if (!transient) return { result: first, retried: false };
  const again = await runDeliveryStepOnce(tools, spec, signal);
  return { result: again, retried: true };
}

/**
 * Run the given mechanical verification specs one by one and collect real
 * evidence for each. This is the deterministic stop-gate behind the
 * agent-driven pipeline: it never parses model claims, only command results.
 * 刀 1.1（2026-10-10）：清单参数化——跑哪几条由调用方裁决（工作区 profile
 * 全量，或模型声明并过了宿主白名单的计划清单，见 resolveGateSpecs），这里
 * 只对参数负责。空清单 = 没有机械可验证项 → passed（not_applicable），
 * matching the honest "no standard entry" reporting upstream.
 */
export async function runDeliveryVerification(
  tools: ToolAdapter,
  specs: VerificationSpec[],
  signal?: AbortSignal,
  onStep?: (step: DeliveryStepResult) => void,
  fromIndex = 0,
): Promise<DeliveryVerificationResult> {
  if (specs.length === 0) {
    return { passed: true, steps: [] };
  }
  const steps: DeliveryStepResult[] = [];
  // 刀 1.2（2026-10-10）：fromIndex > 0 = 修复轮复查只跑「失败步起重跑其后
  // 全部」的后缀；前缀的证据由宿主持修复账拼接（裁决在 planVerification
  // Resume，语义 = formatDeliveryFixPrompt 对模型的同一承诺）。fromIndex 按
  // 传入清单的全局下标对齐，宿主跨轮累加前缀后对齐不变。
  for (let i = Math.max(0, Math.min(fromIndex, specs.length)); i < specs.length; i++) {
    const spec = specs[i];
    if (signal?.aborted) break;
    const start = Date.now();
    const { result, retried } = await runDeliveryStep(tools, spec, signal);
    const durationMs = Date.now() - start;
    const output = (typeof result?.result === 'string' ? result.result : result?.error ?? '').slice(0, DELIVERY_OUTPUT_MAX_CHARS);
    const timedOut = result === null && !signal?.aborted;
    const environmentBlocked = !timedOut && result !== null
      && classifyDeliveryFailure(output, result.success ? 0 : 1) === 'tool_unavailable';
    const step: DeliveryStepResult = result === null || result.success !== true
      ? {
        id: spec.id,
        label: spec.label,
        command: spec.command,
        status: (signal?.aborted || (environmentBlocked && !spec.required)) ? 'skipped' : 'failed',
        exitCode: result ? -1 : undefined,
        durationMs,
        output: timedOut
          ? `命令超时（>${Math.round((spec.timeoutMs ?? DELIVERY_STEP_TIMEOUT_MS) / 1000)}s）${retried ? '，已自动重试一次' : ''}`
          : output,
        failureKind: timedOut ? 'timeout' : result ? classifyDeliveryFailure(output, 1) : 'tool_unavailable',
      }
      : {
        id: spec.id,
        label: spec.label,
        command: spec.command,
        status: 'passed',
        exitCode: 0,
        durationMs,
        output,
      };
    steps.push(step);
    onStep?.(step);
    if (step.status === 'failed' && spec.required) break;
  }
  return { passed: steps.every((s) => s.status !== 'failed'), steps };
}

/**
 * 刀 1.2（2026-10-10）：修复轮复查的「失败步起重跑其后全部」判据。输入上
 * 一轮的验证结果与「插话纪元未变」读数，输出本轮从哪一步重跑、哪些前缀
 * 证据可免检。三条裁决全机械、零模型参与：
 *  - 插话入回合即作废（顺序铁律）：插话可能改变代码或要求，之前轮次的
 *    通过证据不再可信——回全量、清空修复账。宁可多跑一次全量，不作假免检。
 *  - 前缀 = 从头连续的 passed 步；首个非 passed（failed 或 skipped）的步
 *    起重跑其后全部——「只重跑失败步」是危险的（修好 typecheck 而 test
 *    从未跑过就宣布通过），与 formatDeliveryFixPrompt 对模型的承诺同一语义。
 *  - 全部通过却进了修复轮（不该发生）按防御回全量。
 * 调用方持跨轮修复账：每轮把 returned verifiedPrefix 与本轮后缀里新通过
 * 的部分累加（steps 与 profile.verification 全局下标保持对齐，fromIndex
 * 直接可作 runDeliveryVerification 的入参）。
 */
export function planVerificationResume(
  previous: DeliveryVerificationResult,
  interjectEpochUnchanged: boolean,
): { fromIndex: number; verifiedPrefix: DeliveryStepResult[] } {
  if (!interjectEpochUnchanged) return { fromIndex: 0, verifiedPrefix: [] };
  const firstNotPassed = previous.steps.findIndex((s) => s.status !== 'passed');
  if (firstNotPassed <= 0) return { fromIndex: 0, verifiedPrefix: [] };
  return { fromIndex: firstNotPassed, verifiedPrefix: previous.steps.slice(0, firstNotPassed) };
}

/**
 * 刀 1.1（2026-10-10）验证清单的门禁裁决（纯函数）：模型在计划里声明的
 * 清单经宿主逐条把关后成为收尾门禁的执行清单；任何一关不过都回退工作区
 * profile 全量。附-5 三条铁律的前两条落在这里（第三条「planTerminal 机械
 * 锚」由回合末闸门本体承担）：
 *  - 白名单（isVerificationCommand）：宿主只执行「长得像验证命令」的项。
 *    门禁是唯一不解析模型声称的机械闸——清单若不过闸直接执行，等于把闸
 *    交给被评判的一方。
 *  - 非空强制：没声明、坏项全滤、白名单全滤——任何一种空都回退 profile
 *    全量，绝不空清单放行。
 *  - final 语义：标了 final 的项构成收尾必跑集（刀 5.2 的分寸——低风险
 *    任务的收尾验证可以不是全量；全量保留给 profile 兜底与用户点名）；
 *    没有任何 final 标记时整份清单就是收尾集（向后兼容）。
 * source 如实回报清单来源，供门禁气泡向用户交代「这次闸跑的是谁的清单」。
 */
export function resolveGateSpecs(
  planVerification: ReadonlyArray<{ command?: unknown; reason?: unknown; final?: unknown }> | undefined,
  profile: WorkspaceProfile | undefined,
): { specs: VerificationSpec[]; source: 'plan' | 'profile' } {
  const declared = (planVerification ?? []).filter(
    (item): item is { command: string; reason: string; final?: boolean } =>
      typeof item?.command === 'string' && item.command.trim().length > 0,
  ).filter((item) => isVerificationCommand(item.command));
  if (declared.length === 0) {
    return { specs: profile?.verification ?? [], source: 'profile' };
  }
  const gateSet = declared.some((item) => item.final === true)
    ? declared.filter((item) => item.final === true)
    : declared;
  return {
    specs: gateSet.map((item, index) => ({
      id: `plan_${index + 1}`,
      label: item.command,
      command: item.command,
      required: true,
      reason: item.reason || '模型声明的验证清单项（已过宿主白名单）。',
      timeoutMs: verificationTimeoutFor(item.command),
    })),
    source: 'plan',
  };
}

/** 真机判例（2026-11-10，gui_errors.log unhandledrejection）：收尾瞬间
 *  formatDeliveryFixPrompt/Summary 收到 undefined（t.steps 炸）。两个呈现
 *  函数是回合收尾链的叶子，输入防御在这里兜底——坏账不能炸掉收尾渲染，
 *  最多退化成一句安全文案进状态卡。 */
function safeDeliverySteps(result: DeliveryVerificationResult | null | undefined): DeliveryStepResult[] {
  return Array.isArray(result?.steps) ? result!.steps : [];
}

/** Compact human-readable summary of a backstop run for status bubbles. */
export function deliveryVerificationSummary(result: DeliveryVerificationResult): string {
  const steps = safeDeliverySteps(result);
  if (steps.length === 0) return '本工作区没有标准机械验证入口（静态页面或空工作区）';
  return steps
    .map((s) => `${s.status === 'passed' ? '✅' : s.status === 'skipped' ? '⏭️' : '❌'} ${s.label}（${s.command}）`)
    .join('；');
}

/** Build the fix-round prompt sent back to the model when the deterministic
 * backstop fails. Carries the REAL failing output so the model fixes root
 * causes instead of guessing. */
export function formatDeliveryFixPrompt(result: DeliveryVerificationResult): string {
  const failures = safeDeliverySteps(result).filter((s) => s.status === 'failed');
  const lines = failures.map((s) => `### ${s.label} 失败（${s.command}）\n\`\`\`\n${s.output || '(无输出)'}\n\`\`\``).join('\n\n');
  return `交付验证未通过，以下是真实失败输出：\n\n${lines}\n\n请修复根因（不要掩盖或跳过失败），然后重新运行失败的检查以及它之后的所有检查，直到交付验证管线全部通过。注意：这还是当前同一个计划内的修复轮，不要重复输出「## 计划 n：…」等阶段宣布行——只在真正进入一个全新计划时才需要宣布。`;
}

/** Build the turn-end closing prompt: the deterministic gate has settled and
 * the evidence is fed back so the MODEL decides whether the outcome needs
 * saying, and how. Pure itself renders no verdict labels (2026-11-14
 * presentation rule: what the user sees is the model's words, never a prefab
 * chip). Tool-less by contract — the verification already ran; this call only
 * produces the closing voice. */
export function formatDeliveryClosingPrompt(result: DeliveryVerificationResult, extraIssues?: string[], projectBuild = false): string {
  const steps = safeDeliverySteps(result);
  const evidence = steps.length === 0
    ? '本工作区没有标准机械验证入口（静态页面或空工作区），按通过处理。'
    : steps
      .map((s) => `### ${s.label}（${s.command}）→ ${s.status === 'passed' ? '通过' : s.status === 'skipped' ? '跳过' : '失败'}${s.exitCode !== undefined ? `（exit ${s.exitCode}）` : ''}\n\`\`\`\n${s.output || '(无输出)'}\n\`\`\``)
      .join('\n\n');
  const issues = extraIssues?.length ? `\n\n修复轮账目：\n${extraIssues.join('\n')}` : '';
  // 项目级构建的收尾只给入口（2026-12-06 用户定案）：用户要的是「怎么打开」，
  // 不是生成文件清单——逐个列出来只会把入口埋掉（界面已有项目入口卡）。
  const entry = projectBuild
    ? '\n\n这是项目级构建的收尾：只说一个入口——怎么打开或启动它（入口文件，或启动命令与本地地址），让用户一步就能看到结果；不要罗列生成的文件清单，界面已经给出项目入口卡。'
    : '';
  return `回合末机械验证已完成，结果如下：\n\n${evidence}${issues}\n\n要不要向用户交代、交代什么、怎么措辞，由你决定：全部通过且没有值得展开的就一句带过甚至不提；有失败或需要用户介入的就讲清楚。这是纯收尾，不要调用任何工具。${entry}`;
}
