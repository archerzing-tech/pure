// 支级 worktree（B-P3b-1）：需要跑命令的支才开目录隔离。
//
// 为什么需要它：overlay（B-P3a）只隔离**编辑**，支跑测试/构建时看见的仍是
// 会话树（设计稿 §3.7 的唯一分叉点）。需要「测试看见自己的改动」的支，只能
// 给它一个真的目录。判据（[branch-isolation-merge-design-2026-12.md] §四）：
// 默认 overlay、由委派显式声明 `isolate: 'worktree'`，宿主只在 git 仓库里接受；
// 并发上限 2；不自动复制/链接 node_modules（冷依赖导致跑不起来就如实报）。
//
// 形状：本类只管「支的工作树」生命周期——建、交出绑定到该目录的工具面、
// 结算后保留、由父模型显式 merge_branch 时才合回。git 全走注入的 GitRunner，
// 路径都是普通字符串（与 worktreeBinding/worktreeFinish 同一套约定，GUI 打包
// 也跑得动）。合并出口复用 `mergeWorktreeBack`（自动提交脏支 → 合并 → 冲突
// abort → 清理尽力而为），不另写一份合并语义。
//
// 清理：结算后**不自动删**（保留可复查/可重试）；合并成功时 mergeWorktreeBack
// 自己移除。未合并的树留在 ~/.pure/worktrees 下，`unmerged()` 说清它们是哪些
// ——会话结束不静默销毁。

import type { ToolAdapter, ToolCall, ToolDefinition, ToolResult } from '../shared/types';
import {
  branchWorktreeLocation,
  describeWorktree,
  type GitRunner,
  type WorktreeBinding,
} from '../shared/worktreeBinding';
import {
  discardWorktree,
  inspectWorktreeFinish,
  mergeWorktreeBack,
} from '../shared/worktreeFinish';
import type { BranchOverlaySummary } from './branchWriteLedger';

/** 并发上限（物理不变量）：会话级 worktree 不计入（设计稿 §四）。 */
export const MAX_BRANCH_WORKTREES = 2;

export interface BranchWorktreeRecord {
  callId: string;
  workspace: string;
  branch: string;
  repoRoot: string;
}

export type BranchWorktreePrepare =
  | { ok: true; worktree: BranchWorktreeRecord }
  | { ok: false; reason: 'not-git' | 'limit' | 'git'; error: string };

export type BranchWorktreeMerge =
  | { ok: true; autoCommitted: boolean; worktreeRemoved: boolean; branchDeleted: boolean }
  | { ok: false; error: string };

/** 编排器只需要这些能力；实现由 BranchWorktreeManager 提供，测试可直接替身。 */
export interface BranchWorktreePort {
  has(callId: string): boolean;
  callIds(): string[];
  describe(callId: string): BranchWorktreeRecord | undefined;
  prepare(callId: string): Promise<BranchWorktreePrepare>;
  /** 绑定到该支工作树的工具面（读/写/命令都落那里）。调用方自己叠共享面
   *  （非文件工具仍走宿主），见 WorktreeScopedTools。 */
  tools(callId: string): ToolAdapter;
  merge(callId: string): Promise<BranchWorktreeMerge>;
  /** 未合并的支工作树（会话结束如实披露，不静默销毁）。 */
  unmerged(): BranchWorktreeRecord[];
  /** 支里还没合进会话树的改动计数（活动卡「N 个文件待合并」用）。 */
  summary(callId: string): Promise<BranchOverlaySummary | undefined>;
}

export interface BranchWorktreeDeps {
  /** 宿主能直接跑 git（argv 形式，不经 shell）。 */
  git: GitRunner;
  /** ~/.pure（worktree 区所在地）。 */
  pureHome: string;
  /** 会话树根：判定 git 仓库、命名 slug、合并目标都以它为准。 */
  workspace: string;
  /** 为某个目录根建一份工具面（CLI NodeToolAdapter / GUI TauriToolAdapter）。 */
  toolsFor: (workspace: string) => ToolAdapter;
  sessionId: string;
}

export class BranchWorktreeManager implements BranchWorktreePort {
  private readonly open = new Map<string, BranchWorktreeRecord>();
  private readonly branchTools = new Map<string, ToolAdapter>();

  constructor(private readonly deps: BranchWorktreeDeps) {}

  has(callId: string): boolean {
    return this.open.has(callId);
  }

  callIds(): string[] {
    return [...this.open.keys()];
  }

  describe(callId: string): BranchWorktreeRecord | undefined {
    return this.open.get(callId);
  }

  unmerged(): BranchWorktreeRecord[] {
    return [...this.open.values()];
  }

  async prepare(callId: string): Promise<BranchWorktreePrepare> {
    const existing = this.open.get(callId);
    if (existing) return { ok: true, worktree: existing };
    if (this.open.size >= MAX_BRANCH_WORKTREES) {
      return {
        ok: false,
        reason: 'limit',
        error: `isolate: 'worktree' is at its host limit (${MAX_BRANCH_WORKTREES} branch worktrees live at once: ${this.callIds().join(', ')}). Wait until one is merged, or run this branch without isolation.`,
      };
    }

    let repoRoot: string;
    try {
      repoRoot = (await this.deps.git(['rev-parse', '--show-toplevel'], this.deps.workspace)).trim();
    } catch {
      return {
        ok: false,
        reason: 'not-git',
        error: "isolate: 'worktree' needs a git repository, and this workspace is not one (or git is unavailable). Run the branch without isolation, or run its commands on the session tree.",
      };
    }
    if (!repoRoot) {
      return {
        ok: false,
        reason: 'not-git',
        error: "isolate: 'worktree' needs a git repository, and this workspace is not one. Run the branch without isolation.",
      };
    }

    const { workspace, branch } = branchWorktreeLocation(this.deps.pureHome, repoRoot, this.deps.sessionId, callId);
    try {
      await this.deps.git(['worktree', 'add', workspace, '-b', branch], repoRoot);
    } catch (err) {
      // 目录/分支已存在：同一次委派被受理两次（排队支在起飞时重入）时复用
      // 自己那棵；判据是分支确实 checkout 在这里，不是路径字符串比较
      // （git 报 realpath，符号链接家目录永远比不相等）。别的情况如实报。
      try {
        const current = (await this.deps.git(['branch', '--show-current'], workspace)).trim();
        if (current === branch) {
          const record = { callId, workspace, branch, repoRoot };
          this.open.set(callId, record);
          return { ok: true, worktree: record };
        }
      } catch {
        // 不是可复用的树——落到下面的诚实错误。
      }
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, reason: 'git', error: `isolate: 'worktree' could not create a branch worktree: ${message}. Nothing was isolated; run the branch without isolation or fix the git error.` };
    }

    const record = { callId, workspace, branch, repoRoot };
    this.open.set(callId, record);
    return { ok: true, worktree: record };
  }

  tools(callId: string): ToolAdapter {
    const record = this.open.get(callId);
    if (!record) throw new Error(`no branch worktree for ${callId}`);
    const cached = this.branchTools.get(callId);
    if (cached) return cached;
    // 只有工作树里真实存在的工具走本地适配器；MCP / 动态能力工具等
    // 由宿主自己的适配器执行（它们与文件隔离无关，不该因为开了支就消失）。
    const local = this.deps.toolsFor(record.workspace);
    this.branchTools.set(callId, local);
    return local;
  }

  async merge(callId: string): Promise<BranchWorktreeMerge> {
    const record = this.open.get(callId);
    if (!record) {
      return { ok: false, error: `No branch worktree with call_id=${callId}. Worktree branches in this session: ${this.callIds().join(', ') || '(none)'}.` };
    }
    const status = await inspectWorktreeFinish(this.deps.git, record.workspace);
    if (!status) {
      return { ok: false, error: `The worktree for branch ${callId} is gone or is no longer a git worktree (${record.workspace}); nothing was merged. Re-delegate the work on the session tree if it is still needed.` };
    }
    const result = await mergeWorktreeBack(this.deps.git, status);
    if (!result.ok) {
      return { ok: false, error: `Merging branch worktree ${callId} failed at stage '${result.stage}': ${result.message}. Nothing was merged into the session tree.` };
    }
    this.open.delete(callId);
    this.branchTools.delete(callId);
    return result;
  }

  async summary(callId: string): Promise<BranchOverlaySummary | undefined> {
    const record = this.open.get(callId);
    if (!record) return undefined;
    let entries: string[];
    try {
      entries = (await this.deps.git(['status', '--porcelain'], record.workspace)).split('\n').filter(Boolean);
    } catch {
      return undefined;
    }
    const created = entries.filter((line) => line.startsWith('??') || line.startsWith('A ')).length;
    const files = entries.length;
    return { files, created, modified: files - created, bytes: 0, notMerged: true };
  }

  /** 显式丢弃（未合并的树 + 分支）：UI/宿主确认后调用，编排器不自动走这里。 */
  async discard(callId: string): Promise<{ ok: boolean; error?: string }> {
    const record = this.open.get(callId);
    if (!record) return { ok: false, error: `No branch worktree with call_id=${callId}.` };
    const binding: WorktreeBinding | null = await describeWorktree(this.deps.git, record.workspace);
    if (!binding) return { ok: false, error: `The worktree for branch ${callId} is gone; nothing to discard.` };
    const result = await discardWorktree(this.deps.git, binding);
    if (result.worktreeRemoved) {
      this.open.delete(callId);
      this.branchTools.delete(callId);
    }
    return result.ok ? { ok: true } : { ok: false, error: result.message };
  }
}

/**
 * 支工作树的工具面：工作树适配器认识的工具（读/写/编辑/命令/git…）在
 * 工作树里执行，其余（MCP、动态能力工具）交给宿主原适配器。这是「隔离生效
 * 范围 = 读 + 写 + 命令」的最小实现——不需要给每个工具手写路径改写。
 */
export class WorktreeScopedTools implements ToolAdapter {
  private readonly localNames: Set<string>;

  constructor(
    private readonly local: ToolAdapter,
    private readonly host: ToolAdapter,
  ) {
    this.localNames = new Set(local.getTools().map((tool) => tool.name));
  }

  getTools(): ToolDefinition[] {
    return this.host.getTools();
  }

  getMetadata(toolName: string): { sideEffects?: boolean; isWrite?: boolean; timeoutMs?: number; interruptible?: boolean } | undefined {
    return this.localNames.has(toolName)
      ? (this.local.getMetadata(toolName) ?? this.host.getMetadata(toolName))
      : this.host.getMetadata(toolName);
  }

  getSnapshotPort(): ReturnType<NonNullable<ToolAdapter['getSnapshotPort']>> {
    return this.local.getSnapshotPort?.() ?? this.host.getSnapshotPort?.();
  }

  diagnoseProject(projectDir: string): Promise<import('../shared/tsDiagnostics').TsDiagnostic[] | undefined> {
    const local = this.local.diagnoseProject ? this.local : this.host;
    return local.diagnoseProject ? local.diagnoseProject(projectDir) : Promise.resolve(undefined);
  }

  emitQueued(toolCall: ToolCall): void {
    this.host.emitQueued?.(toolCall);
  }

  emitDenied(toolCall: ToolCall, reason: string): void {
    this.host.emitDenied?.(toolCall, reason);
  }

  execute(toolCall: ToolCall, signal?: AbortSignal): Promise<ToolResult> {
    const target = this.localNames.has(toolCall.function.name) ? this.local : this.host;
    return target.execute(toolCall, signal);
  }
}
