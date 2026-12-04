// 支级写账与三路合并契约（2026-12 B-P3a，纯逻辑，无 IO）。
//
// 为什么先做这一层：支的写今天经同一个工具适配器直接落进会话树，结算时没有
// 「这支改了什么」的可合并单位——模型/用户无法在落盘前决定合不合、合哪些。
// 这里把「支的写」变成一份账：默认不合，模型显式请求才合；三路判定的所有
// 分支都收在这一个纯函数里，宿主只喂内容、不读磁盘，因此可测、可回滚。
//
// 判据：合并是契约 + 物理不变量。「合不合、合哪些路径」是模型的决定；
// 「怎么判冲突、主树永远不留半成品」是宿主的手脚。本模块只回答前者——
// 给定支账、主树当前内容、基线与支版本，产出一份可执行的计划；真正的
// 落盘（临时文件 + rename + 失败回滚）与上限拒绝是 B-P3a-2 的宿主接线。
//
// 红线（与设计稿 3.5 同源）：
//   - 全有或全无：返回 conflict/stale 时宿主一个字节都不写；
//   - 缺基线按 stale 拒绝，不猜「大概是没改」；
//   - 二进制/大文件只做相等比较，不做行级合并。

export type ChangeKind = 'create' | 'modify' | 'delete';

/** 一支的一笔写：基线版本号来自宿主在支起飞时/首次写时拍的快照。 */
export interface BranchChange {
  path: string;
  kind: ChangeKind;
  /** 基线内容的哈希（起飞后第一次写时拍；用于三路比较）。 */
  baseHash: string;
  /** 支写下的内容哈希（create/modify）；delete 时为 null。 */
  branchHash: string | null;
}

export interface BranchChangeSet {
  callId: string;
  /** 起飞代次：同一路径被不同代的支各写一次时，账不混。 */
  epoch: number;
  changes: BranchChange[];
  /** 账本本身的上限事实（超限即拒绝写，不静默丢弃）。 */
  truncated: boolean;
}

export type MergePlan =
  | { kind: 'clean'; files: BranchChange[] }
  | { kind: 'conflict'; paths: string[]; reason: 'both-changed' | 'delete-vs-modify' }
  | { kind: 'stale'; paths: string[] }
  | { kind: 'empty' };

/**
 * 基线/支版本的内容哈希。账只存哈希不存内容，宿主要用同一个函数拍哈希，
 * 否则 stale 判定会整片误报——所以函数从这里导出，不做第二份实现。
 * FNV-1a 32 位足够：它只防「同一路径内容悄悄变了」，不防对抗性碰撞。
 */
export function hashChangeContent(content: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < content.length; i += 1) {
    hash ^= content.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `fnv1a:${(hash >>> 0).toString(16)}`;
}

/**
 * 三路判定（设计稿 3.3 的表）。输入一律只读，不读时钟、不读磁盘、不改入参。
 *
 * `current` / `branch` 里的 null 表示「此刻不存在」；`base` 只有存在的版本。
 * 返回 clean 时 `files` 是宿主该落的子集（含 delete），其余路径不动。
 */
export function planMerge(
  changes: readonly BranchChange[],
  current: ReadonlyMap<string, string | null>,
  base: ReadonlyMap<string, string>,
  branch: ReadonlyMap<string, string | null>,
): MergePlan {
  const files: BranchChange[] = [];
  const conflicts = new Set<string>();
  const stale = new Set<string>();
  const seen = new Set<string>();
  let deleteVsModify = false;

  for (const change of changes) {
    const { path } = change;

    // 账本自相矛盾：同一路径两笔写。哪一笔算数只能猜，按 stale 整笔拒绝。
    if (seen.has(path)) {
      stale.add(path);
      continue;
    }
    seen.add(path);

    const baseContent = base.get(path);
    const branchHasEntry = branch.has(path);
    const branchContent = branchHasEntry ? branch.get(path) ?? null : null;
    const branchExists = branchContent !== null;
    const currentHasEntry = current.has(path);
    const currentContent = currentHasEntry ? current.get(path) ?? null : null;
    const currentExists = currentContent !== null;

    // 三路判定的前提是三方版本都可信：声明与内容不符、哈希对不上、
    // 缺基线，都按 stale 拒绝——宁可问，不可猜。
    if (!isTrustworthy(change, baseContent, branchExists, branchContent)) {
      stale.add(path);
      continue;
    }

    // 支版本 = 基线：这一笔没改任何东西，不进计划。
    const branchChanged = branchExists !== (baseContent !== undefined)
      || (branchExists && branchContent !== baseContent);
    if (!branchChanged) continue;

    // 主树自基线未变 → 落支版本（create/modify/delete 全在内）。
    const currentChanged = currentExists !== (baseContent !== undefined)
      || (currentExists && currentContent !== baseContent);
    if (!currentChanged) {
      files.push(change);
      continue;
    }

    // 主树已变且与支版本相同 → 两边收敛，no-op（clean）。
    if (branchExists && currentExists && branchContent === currentContent) continue;

    // 一边删、一边改：谁对谁错只能由模型/用户定，冲突。
    if (!branchExists && currentExists) {
      conflicts.add(path);
      deleteVsModify = true;
      continue;
    }
    if (branchExists && !currentExists) {
      conflicts.add(path);
      deleteVsModify = true;
      continue;
    }

    // 两边都存在但内容不同（含「同名新建撞上已有文件」）→ both-changed。
    conflicts.add(path);
  }

  if (stale.size > 0) return { kind: 'stale', paths: sortPaths(stale) };
  if (conflicts.size > 0) {
    return {
      kind: 'conflict',
      paths: sortPaths(conflicts),
      // 一份计划只带一个 reason：delete-vs-modify 更难自动判断，优先披露它。
      reason: deleteVsModify ? 'delete-vs-modify' : 'both-changed',
    };
  }
  if (files.length === 0) return { kind: 'empty' };

  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { kind: 'clean', files: sorted };
}

/** 声明与内容/哈希是否自洽：不自洽的账不能当成「没改」或「改了」。 */
function isTrustworthy(
  change: BranchChange,
  baseContent: string | undefined,
  branchExists: boolean,
  branchContent: string | null,
): boolean {
  const baseExists = baseContent !== undefined;
  switch (change.kind) {
    case 'create':
      return !baseExists
        && branchExists
        && change.branchHash === hashChangeContent(branchContent ?? '');
    case 'modify':
      return baseExists
        && change.baseHash === hashChangeContent(baseContent)
        && branchExists
        && change.branchHash === hashChangeContent(branchContent ?? '');
    case 'delete':
      return baseExists
        && change.baseHash === hashChangeContent(baseContent)
        && !branchExists
        && change.branchHash === null;
  }
}

function sortPaths(paths: ReadonlySet<string>): string[] {
  return [...paths].sort();
}
