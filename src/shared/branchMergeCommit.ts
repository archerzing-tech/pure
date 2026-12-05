// 支级合并的落盘执行器（2026-12 B-P3a-3，纯编排，无 IO）。
//
// 为什么单独放一层：`planMerge` 只回答「该不该合」，真正危险的是「合到一半
// 失败」——主树绝不能留半成品。这里把「逐个 prepare → commit、失败按原内容
// 回滚」写成对注入端口的纯流程：CLI 的 node:fs 与 GUI 的 Tauri IPC 各自实现
// 端口，但全有或全无的语义只有这一份。
//
// 判据（设计稿 §3.3/§3.5）：合不合由模型显式请求；怎么落盘、冲突怎么拦、
// 失败怎么回滚是宿主的物理不变量。返回的 conflict/stale 一律一个字节都不写。
//
// 边界：端口的 `atomicWrite` 必须自己保证「同目录临时文件 + rename」，否则
// 进程在写一半时死掉会留下半份文件——这是端口的契约，不在这里重复实现。
// 回滚按 prepare 阶段读到的原内容逐条倒序恢复；回滚自身失败会如实报出，
// 不把「部分恢复」说成已成功。

import { hashChangeContent, type BranchChange, type MergePlan } from './branchChangeSet';

export interface BranchMergeCommitPort {
  /** 主树此刻的原始内容；null = 文件不存在。只用于 prepare 与回滚。 */
  readCurrent(path: string): Promise<string | null>;
  /** 原子写：写同目录临时文件后 rename 到 path，失败时清理临时文件。 */
  atomicWrite(path: string, content: string): Promise<void>;
  /** 删除一个文件；文件已不存在时应视为幂等成功。 */
  atomicRemove(path: string): Promise<void>;
}

/**
 * 宿主适配器是否实现了落盘端口。GUI 侧暂时没有原子写（Tauri IPC 只有直写
 * `write_file`），此时 `merge_branch` 必须诚实拒绝——探测放在这里，接线点
 * 不 spread 一个半实现的端口。
 */
export function asBranchMergeCommitPort(candidate: unknown): BranchMergeCommitPort | undefined {
  if (!candidate || typeof candidate !== 'object') return undefined;
  const port = candidate as Partial<BranchMergeCommitPort>;
  return typeof port.readCurrent === 'function'
    && typeof port.atomicWrite === 'function'
    && typeof port.atomicRemove === 'function'
    ? (candidate as BranchMergeCommitPort)
    : undefined;
}

export type MergeFailureReason = 'conflict' | 'stale' | 'invalid' | 'write-failed' | 'rollback-failed';

export type MergeCommitResult =
  | { ok: true; paths: string[] }
  | { ok: false; reason: MergeFailureReason; error: string; paths?: string[] };

type Prepared = { change: BranchChange; content: string | null; previous: string | null };

/** 把一份 clean 计划落盘；非 clean 计划直接拒绝，不碰主树。 */
export async function commitMergePlan(
  plan: MergePlan,
  branchContent: ReadonlyMap<string, string | null>,
  port: BranchMergeCommitPort,
): Promise<MergeCommitResult> {
  if (plan.kind === 'conflict' || plan.kind === 'stale') {
    return {
      ok: false,
      reason: plan.kind,
      paths: plan.paths,
      error: plan.kind === 'conflict'
        ? `merge refused: ${plan.paths.join(', ')} changed in both the branch and the session tree (${plan.reason}); the session tree was NOT touched.`
        : `merge refused: ${plan.paths.join(', ')} has no trustworthy base version; the session tree was NOT touched.`,
    };
  }
  if (plan.kind === 'empty') return { ok: true, paths: [] };

  // prepare：先把原内容与支内容都拿到手，再动第一个字节。任何一步失败都
  // 发生在写之前，回滚账本还是空的。
  const prepared: Prepared[] = [];
  for (const change of plan.files) {
    if (!branchContent.has(change.path)) {
      return rollbackFreeFailure('invalid', `merge refused: no branch content for '${change.path}'; the session tree was NOT touched.`);
    }
    const content = branchContent.get(change.path) ?? null;
    const hashMatches = change.branchHash === null
      ? content === null // delete 的哈希按契约就是 null
      : hashChangeContent(content ?? '') === change.branchHash;
    if (!hashMatches) {
      return rollbackFreeFailure('invalid', `merge refused: '${change.path}' no longer matches the branch account (hash mismatch); the session tree was NOT touched.`);
    }
    if (change.kind !== 'delete' && content === null) {
      return rollbackFreeFailure('invalid', `merge refused: '${change.path}' is a ${change.kind} with no content; the session tree was NOT touched.`);
    }
    if (change.kind === 'delete' && content !== null) {
      return rollbackFreeFailure('invalid', `merge refused: '${change.path}' is a delete but still has content; the session tree was NOT touched.`);
    }
    let previous: string | null;
    try {
      previous = await port.readCurrent(change.path);
    } catch (err) {
      return rollbackFreeFailure('write-failed', `merge refused: could not read '${change.path}' from the session tree: ${messageOf(err)}; the session tree was NOT touched.`);
    }
    prepared.push({ change, content, previous });
  }

  // commit：按顺序落盘，任何一步失败都倒序恢复 prepare 时读到的原内容。
  const done: Prepared[] = [];
  for (const item of prepared) {
    try {
      if (item.change.kind === 'delete') await port.atomicRemove(item.change.path);
      else await port.atomicWrite(item.change.path, item.content ?? '');
      done.push(item);
    } catch (err) {
      const rollbackErrors = await rollback(done, port);
      const reason = rollbackErrors.length ? 'rollback-failed' : 'write-failed';
      const suffix = rollbackErrors.length
        ? ` Rollback was incomplete: ${rollbackErrors.join('; ')}`
        : ' All already-written files were restored to their pre-merge content.';
      return {
        ok: false,
        reason,
        paths: [item.change.path],
        error: `merge failed while writing '${item.change.path}': ${messageOf(err)}. The session tree was NOT left half-merged.${suffix}`,
      };
    }
  }

  return { ok: true, paths: prepared.map((item) => item.change.path) };
}

function rollbackFreeFailure(reason: MergeFailureReason, error: string): MergeCommitResult {
  return { ok: false, reason, error };
}

async function rollback(done: readonly Prepared[], port: BranchMergeCommitPort): Promise<string[]> {
  const errors: string[] = [];
  for (const item of [...done].reverse()) {
    try {
      if (item.previous === null) await port.atomicRemove(item.change.path);
      else await port.atomicWrite(item.change.path, item.previous);
    } catch (err) {
      errors.push(`${item.change.path}: ${messageOf(err)}`);
    }
  }
  return errors;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
