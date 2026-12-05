// 支级写账的宿主账本（2026-12 B-P3a-2a，纯存储 + 上限，无接线）。
//
// 为什么先做账本、不先接线：B-P3a-1 的三路合并契约已经落地，但「支写了
// 什么」还只是 `BranchChange` 的形状——谁把支的字节收进这份账、超限时谁拒、
// 结算时谁抄摘要，今天一个都没有。账本先把这个「谁」的契约写死，接线（读/
// 写工具的 overlay 包装、GUI 的原始文件端口）再按它来，否则接线一改口径，
// 测试就得推倒。
//
// 判据（设计稿 §3.2/3.4）：基线是「支读到的这一版」，不是「落盘那一刻的
// 版本」——主树后来变了，合并没有错的 clean；账只存内容与哈希，不做三路
// 判定（那是 `planMerge` 的事）。上限是物理不变量：超限**拒绝写**、一个
// 字节都不收，绝不静默截断（截断的账会让合并悄悄丢改动）。
//
// 与 `shared/branchChangeSet.ts` 的分工：那份纯函数回答「怎么判冲突」；
// 这份宿主账本回答「支的哪一版被收下、收不收得下、结算时报什么」。两层都
// 不读时钟、不读磁盘——树内容由调用方喂进来（`noteRead`），账本只做记账。

import { hashChangeContent, type BranchChange, type BranchChangeSet } from '../shared/branchChangeSet';

/** 账本的物理上限（设计稿 §3.2 暂定值；真机判例前不改）。 */
export const BRANCH_OVERLAY_LIMITS = {
  /** 单文件内容上限。 */
  maxFileBytes: 256 * 1024,
  /** 单支全部内容上限。 */
  maxTotalBytes: 5 * 1024 * 1024,
  /** 单支文件数上限。 */
  maxFiles: 200,
} as const;

export type OverlayKind = 'create' | 'modify';

export interface BranchOverlayEntry {
  kind: OverlayKind;
  content: string;
}

export interface BranchOverlaySummary {
  files: number;
  created: number;
  modified: number;
  bytes: number;
  /** 账里内容还没有一条落进会话树（合并是 B-P3a-3 的事）。 */
  notMerged: true;
}

export type OverlayStoreResult =
  | { ok: true; entry: BranchOverlayEntry; bytes: number }
  | { ok: false; error: string };

/** UTF-8 字节数。不用 Buffer：GUI 的渲染层没有 node:*（账本要两面同源）。 */
function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${bytes}B`;
}

/**
 * 一支的写账。生命周期由编排器持有；账本自身不知道会话、不落存档。
 *
 * `keyOf` 由宿主注入：同一个文件的不同写法（`./a.ts` / 绝对路径 / 反斜杠）
 * 必须落到同一个键，否则支会同时存在两份「同一文件的改动」。
 */
export class BranchWriteLedger {
  private entries = new Map<string, BranchOverlayEntry>();
  /** 支读到的树版本；null = 读的时候文件不存在。 */
  private bases = new Map<string, string | null>();
  /** 树版本太大、装不进账本的内容：改写时诚实拒绝，不假装读过。 */
  private oversizedBases = new Set<string>();
  private totalBytes = 0;

  constructor(
    readonly callId: string,
    readonly keyOf: (path: string) => string = (path) => path,
  ) {}

  /**
   * 支读过了树里的这一版。`content` 为 null 表示此刻不存在（create 的基线）。
   *
   * 已经记过基线的路径不重拍：基线是「支第一次看到的那版」——后来的读只
   * 改变模型视野，不改变合并判定的基准。
   */
  noteRead(pathArg: string, content: string | null): void {
    const key = this.keyOf(pathArg);
    if (!key || this.bases.has(key)) return;
    if (content !== null && byteLength(content) > BRANCH_OVERLAY_LIMITS.maxFileBytes) {
      this.oversizedBases.add(key);
      return;
    }
    this.bases.set(key, content);
  }

  hasEntry(pathArg: string): boolean {
    return this.entries.has(this.keyOf(pathArg));
  }

  entry(pathArg: string): BranchOverlayEntry | undefined {
    return this.entries.get(this.keyOf(pathArg));
  }

  /** 支读自己的写：账里有就用账里的版本，没有就返回 undefined（让宿主读树）。 */
  content(pathArg: string): string | undefined {
    return this.entries.get(this.keyOf(pathArg))?.content;
  }

  /** 支在这一版里的基线（debug / 未来合并用）。 */
  baseOf(pathArg: string): string | null | undefined {
    return this.bases.get(this.keyOf(pathArg));
  }

  /** 原始读口拒绝读回基线（二进制/超限/不可读）：改写必须诚实拒绝，不假装读过。 */
  noteOversized(pathArg: string): void {
    const key = this.keyOf(pathArg);
    if (key) this.oversizedBases.add(key);
  }

  /**
   * 收下一笔支写。`kind` 必须与基线自洽：create 的基线是「不存在」，
   * modify/delete 的基线必须读到过——不自洽或超限一律拒绝，不猜。
   */
  store(pathArg: string, content: string, kind: OverlayKind): OverlayStoreResult {
    const key = this.keyOf(pathArg);
    if (!key) return { ok: false, error: 'branch edit refused: empty path — the session tree was not touched.' };

    if (this.oversizedBases.has(key)) {
      return {
        ok: false,
        error: `branch edit refused: '${pathArg}' is over the ${formatBytes(BRANCH_OVERLAY_LIMITS.maxFileBytes)} per-file overlay limit, so this branch never captured a base version of it. The session tree was NOT touched — split the file or edit it outside this branch.`,
      };
    }
    if (!this.bases.has(key)) {
      return {
        ok: false,
        error: `branch edit refused: no base version for '${pathArg}'. Read it first (a branch writes only against the version it read); the session tree was NOT touched.`,
      };
    }
    const base = this.bases.get(key) ?? null;
    if (kind === 'create' && base !== null) {
      return {
        ok: false,
        error: `branch edit refused: '${pathArg}' already exists in the session tree, so this is not a create. Use modify; the session tree was NOT touched.`,
      };
    }
    if (kind === 'modify' && base === null) {
      return {
        ok: false,
        error: `branch edit refused: '${pathArg}' did not exist when this branch read it, so this is not a modify. Use create; the session tree was NOT touched.`,
      };
    }

    const bytes = byteLength(content);
    const previous = this.entries.get(key);
    const previousBytes = previous ? byteLength(previous.content) : 0;
    const nextTotal = this.totalBytes - previousBytes + bytes;

    if (bytes > BRANCH_OVERLAY_LIMITS.maxFileBytes) {
      return {
        ok: false,
        error: `branch edit refused: '${pathArg}' would be ${formatBytes(bytes)}, over the ${formatBytes(BRANCH_OVERLAY_LIMITS.maxFileBytes)} per-file overlay limit. The session tree was NOT touched; split the file or edit it outside this branch.`,
      };
    }
    if (!previous && this.entries.size >= BRANCH_OVERLAY_LIMITS.maxFiles) {
      return {
        ok: false,
        error: `branch edit refused: this branch already holds ${BRANCH_OVERLAY_LIMITS.maxFiles} files, the overlay limit. The session tree was NOT touched; split the branch's work or merge some of it back before adding '${pathArg}'.`,
      };
    }
    if (nextTotal > BRANCH_OVERLAY_LIMITS.maxTotalBytes) {
      return {
        ok: false,
        error: `branch edit refused: this branch would hold ${formatBytes(nextTotal)}, over the ${formatBytes(BRANCH_OVERLAY_LIMITS.maxTotalBytes)} overlay limit. The session tree was NOT touched; merge or drop some of this branch's files before adding '${pathArg}'.`,
      };
    }

    const entry: BranchOverlayEntry = { kind, content };
    this.entries.set(key, entry);
    this.totalBytes = nextTotal;
    return { ok: true, entry, bytes };
  }

  /** 结算附摘要（设计稿 §3.4）：只说事实，不说「建议合并」。 */
  summary(): BranchOverlaySummary {
    let created = 0;
    let modified = 0;
    for (const entry of this.entries.values()) {
      if (entry.kind === 'create') created += 1;
      else modified += 1;
    }
    return { files: this.entries.size, created, modified, bytes: this.totalBytes, notMerged: true };
  }

  /** 交给 `planMerge` 的账（B-P3a-3 才消费；这里只保证哈希口径同源）。 */
  toChangeSet(epoch = 0): BranchChangeSet {
    return {
      callId: this.callId,
      epoch,
      changes: this.mergeInput().changes,
      // truncated 恒 false：超限是拒绝写，不是静默截断——账里没有「被丢掉」的改动。
      truncated: false,
    };
  }

  /** 合并出口要的三方输入：账内改动、支读到的基线版本、支写下的版本。 */
  mergeInput(): {
    changes: BranchChange[];
    base: Map<string, string>;
    branch: Map<string, string | null>;
  } {
    const changes: BranchChange[] = [];
    const base = new Map<string, string>();
    const branch = new Map<string, string | null>();
    for (const [path, entry] of this.entries) {
      const baseContent = this.bases.get(path) ?? null;
      if (baseContent !== null) base.set(path, baseContent);
      branch.set(path, entry.content);
      changes.push({
        path,
        // 账本只有 create/modify（overlay 不支持删文件）；delete 由 planMerge 的
        // 三路判定产生，不由账本伪造。
        kind: entry.kind,
        baseHash: hashChangeContent(baseContent ?? ''),
        branchHash: hashChangeContent(entry.content),
      });
    }
    changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return { changes, base, branch };
  }

  /** 账里还有几笔未合并的写。 */
  get size(): number {
    return this.entries.size;
  }

  /**
   * 合并成功后把已落盘的路径从账里划掉：留下的才是「还没合」的。
   * 基线一并删除——这笔改动已经结算，之后同路径再写应当重新拍基线。
   */
  consume(paths: readonly string[]): BranchOverlaySummary {
    for (const pathArg of paths) {
      const key = this.keyOf(pathArg);
      const entry = this.entries.get(key);
      if (!entry) continue;
      this.totalBytes -= byteLength(entry.content);
      this.entries.delete(key);
      this.bases.delete(key);
    }
    return this.summary();
  }
}
