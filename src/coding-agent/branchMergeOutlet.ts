// merge_branch 的执行面（2026-12 B-P3a-3）。
//
// 为什么单独放一层：编排器持有支账与「哪支还在跑」的事实，但合并的判定与
// 落盘已经在 `shared/branchChangeSet.ts`（三路表）与 `shared/branchMergeCommit.ts`
// （prepare → commit → 回滚）里。这里只做编排器这一侧的三件事：按 call_id
// 找到账、拒绝在飞/排队中的支、合并成功后把已落盘的路径从账里划掉。形状
// 做成可注入依赖的类，是为了让「running 支拒绝」「未知 call_id」「部分合并
// 后账本剩什么」都能在纯测试里钉住，不必真派一支子代理。
//
// 判据（设计稿 §3.5）：合不合是模型的显式请求，怎么落盘是宿主的物理不变量；
// 端口缺席时返回诚实错误，不退化到直接写文件。子代理永远不能自合——那条
// 拒绝在 `BranchToolOverlay` 里（工具面），这里的执行面只认父侧调用。

import type { ToolCall, ToolResult } from '../shared/types';
import { MERGE_BRANCH_TOOL_NAME } from '../shared/toolDefs';
import { safeParseArgs } from '../shared/format';
import { planMerge } from '../shared/branchChangeSet';
import { commitMergePlan, type BranchMergeCommitPort } from '../shared/branchMergeCommit';
import type { BranchOverlaySummary, BranchWriteLedger } from './branchWriteLedger';
import type { BranchWorktreeMerge } from './branchWorktree';

export interface BranchMergeOutletDeps {
  /** 宿主的原子写端口；缺席 = 这个宿主不能落盘，合并诚实拒绝。 */
  port?: BranchMergeCommitPort;
  ledger(callId: string): BranchWriteLedger | undefined;
  /** 这一支是否还在飞/排队：账本在跑的时候不能合。 */
  isRunning(callId: string): boolean;
  /** 会话内还持有账的 call_id（错误里给模型自我纠正用）。 */
  listCallIds(): string[];
  /** 账清空后收回账本，避免「合完了还能再合一次」。 */
  dropLedger(callId: string): void;
  /** B-P3b：支级 worktree 的合并出口（git 分支合并，不走原子写文本账）。
   *  缺席 = 这个宿主不支持支级 worktree，那个人 isolate 声明根本不会出现。 */
  worktree?: {
    has(callId: string): boolean;
    merge(callId: string): Promise<BranchWorktreeMerge>;
  };
  /** B-P3a-4：合并成功后把剩余账摘要推回宿主（活动卡从「待合并」变为剩余数
   *  或已合完）。失败/零写不推——账没变，卡也不该变。 */
  onMerged?(callId: string, remaining: BranchOverlaySummary): void;
}

export class BranchMergeOutlet {
  constructor(private readonly deps: BranchMergeOutletDeps) {}

  async executeMerge(toolCall: ToolCall): Promise<ToolResult> {
    const startedAt = Date.now();
    const base = { id: toolCall.id, toolName: MERGE_BRANCH_TOOL_NAME };
    const fail = (error: string): ToolResult => ({ ...base, error, success: false, duration: Date.now() - startedAt });
    const args = safeParseArgs(toolCall.function.arguments);
    const callId = String(args.call_id ?? '').trim();

    if (!callId) {
      return fail(`call_id is required — copy it EXACTLY from your delegation call or from the changeSet note in the subagent result. Branch accounts this session: ${this.accountList()}.`);
    }
    // 支级 worktree（B-P3b）：它的出口是 git 分支合并，不需要原子写端口，
    // 也没有按路径的子集——整条分支一起合。
    if (this.deps.worktree?.has(callId)) {
      if (this.deps.isRunning(callId)) {
        return fail(`Branch ${callId} is still running (or queued to take off), so its worktree is still moving — merging now could bring in a half-finished state. Wait until it settles, then merge.`);
      }
      if (Array.isArray(args.paths) && args.paths.length > 0) {
        return fail(`Branch ${callId} is an isolated git worktree: it merges as a whole branch, not by path. Call merge_branch with only call_id to merge everything it changed.`);
      }
      const merged = await this.deps.worktree.merge(callId);
      if (!merged.ok) return fail(merged.error);
      const cleanup = merged.worktreeRemoved
        ? (merged.branchDeleted ? 'The worktree and its branch were cleaned up.' : 'The worktree was removed; its branch is still there.')
        : 'The worktree is still on disk (cleanup is best-effort); the work is already on the main branch.';
      return {
        ...base,
        success: true,
        result: `Merged branch worktree ${callId} into the session tree's branch (git merge).`
          + (merged.autoCommitted ? ' Uncommitted edits were committed first so nothing was left behind.' : '')
          + ` ${cleanup}`,
        duration: Date.now() - startedAt,
      };
    }
    if (!this.deps.port) {
      return fail('merge_branch is unavailable: this host has no atomic write port (temporary file + rename), so a merge could leave the session tree half-written. Do the work on the main line instead.');
    }
    const ledger = this.deps.ledger(callId);
    if (!ledger) {
      return fail(`No branch account with call_id=${callId}. A branch only has an account if it edited files while the branch overlay was on, and an account is closed once everything has been merged. Branch accounts this session: ${this.accountList()}.`);
    }
    if (this.deps.isRunning(callId)) {
      return fail(`Branch ${callId} is still running (or queued to take off), so its account is still moving — merging now could write a half-finished version. Wait until it settles, then merge.`);
    }

    const input = ledger.mergeInput();
    if (input.changes.length === 0) {
      return {
        ...base,
        success: true,
        result: `Branch ${callId} has nothing pending to merge — its account is empty.`,
        duration: Date.now() - startedAt,
      };
    }

    const available = new Map(input.changes.map((change) => [change.path, change]));
    let selected = input.changes;
    if (Array.isArray(args.paths) && args.paths.length > 0) {
      const wanted = new Set<string>();
      for (const raw of args.paths.map(String)) {
        const key = ledger.keyOf(raw);
        if (!key) continue;
        if (!available.has(key)) {
          return fail(`'${raw}' is not pending in branch ${callId}. Pending paths: ${[...available.keys()].join(', ')}.`);
        }
        wanted.add(key);
      }
      if (wanted.size === 0) {
        return fail(`paths was provided but contained no usable path. Pending paths in branch ${callId}: ${[...available.keys()].join(', ')}.`);
      }
      selected = input.changes.filter((change) => wanted.has(change.path));
    }

    // 先读主树当前内容：读失败发生在任何写之前，账本与主树都保持原样。
    const current = new Map<string, string | null>();
    for (const change of selected) {
      try {
        current.set(change.path, await this.deps.port.readCurrent(change.path));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return fail(`merge refused: could not read '${change.path}' from the session tree: ${message}. Nothing was written.`);
      }
    }

    const plan = planMerge(selected, current, input.base, input.branch);
    const committed = await commitMergePlan(plan, input.branch, this.deps.port);
    if (!committed.ok) {
      return { ...base, error: committed.error, success: false, duration: Date.now() - startedAt };
    }
    if (committed.paths.length === 0) {
      return {
        ...base,
        success: true,
        result: `Nothing to merge for branch ${callId}: the session tree already matches what the branch wrote. The branch account is unchanged.`,
        duration: Date.now() - startedAt,
      };
    }

    const remaining = ledger.consume(committed.paths);
    if (ledger.size === 0) this.deps.dropLedger(callId);
    this.deps.onMerged?.(callId, remaining);
    return {
      ...base,
      success: true,
      result: `Merged ${committed.paths.length} path(s) from branch ${callId} into the session tree: ${committed.paths.join(', ')}.`
        + (remaining.files > 0
          ? ` ${remaining.files} path(s) in this branch account are still unmerged.`
          : ' The branch account is now empty and was closed.'),
      duration: Date.now() - startedAt,
    };
  }

  private accountList(): string {
    const ids = this.deps.listCallIds();
    return ids.length > 0 ? ids.join(', ') : '(none)';
  }
}
