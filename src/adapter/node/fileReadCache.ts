// src/adapter/node/fileReadCache.ts
// read_file 执行层的按文件指纹缓存（2027-01-01，见 docs/duplicate-read-audit-2027-01.md）。
// 为什么放在读取执行层而不是引擎：写别的文件、跑命令都不该让无关文件的正文失效；
// 是否可复用只看目标文件在磁盘上的真实形态（mtime + ctime + size + inode），
// 以及写入口的定向失效（覆盖同毫秒同大小的写入）。缓存只在内存，进程重启即空。

import { realpathSync, statSync } from 'node:fs';
import { resolve as pathResolve } from 'node:path';

export const FILE_READ_CACHE_MAX_ENTRIES = 64;
export const FILE_READ_CACHE_MAX_BYTES = 16 * 1024 * 1024;

interface CachedRead {
  fingerprint: string;
  text: string;
  bytes: number;
}

const cache = new Map<string, CachedRead>();

/** 解析并规范化绝对路径；存在时走 realpath（消掉符号链接与大小写差异）。 */
export function canonicalReadPath(path: string): string {
  let canonical = pathResolve(path);
  try {
    canonical = realpathSync(canonical);
  } catch {
    // 文件不存在/不可读时回退到词法绝对路径；写入口在写完后路径已存在，
    // 两边会收敛到同一 key。
  }
  if (process.platform === 'win32') canonical = canonical.toLowerCase();
  return canonical;
}

/**
 * 文件指纹：mtime + ctime + size + inode。ctime 兜住 cp -p / tar -x / touch -r
 * 这类保留 mtime 的修改；inode 兜住删后重建同路径。目录、不可 stat 不缓存。
 */
export function fileReadFingerprint(path: string): string | undefined {
  try {
    const st = statSync(path, { bigint: true });
    if (!st.isFile()) return undefined;
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    return undefined;
  }
}

export function lookupFileReadCache(canonicalPath: string, fingerprint: string): string | undefined {
  const entry = cache.get(canonicalPath);
  if (!entry) return undefined;
  if (entry.fingerprint !== fingerprint) {
    cache.delete(canonicalPath);
    return undefined;
  }
  // LRU：命中后挪到队尾。
  cache.delete(canonicalPath);
  cache.set(canonicalPath, entry);
  return entry.text;
}

export function rememberFileReadCache(canonicalPath: string, fingerprint: string, text: string): void {
  const bytes = Buffer.byteLength(text, 'utf8');
  cache.delete(canonicalPath);
  cache.set(canonicalPath, { fingerprint, text, bytes });
  let total = 0;
  for (const entry of cache.values()) total += entry.bytes;
  while (cache.size > FILE_READ_CACHE_MAX_ENTRIES || total > FILE_READ_CACHE_MAX_BYTES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    const removed = cache.get(oldest);
    cache.delete(oldest);
    total -= removed?.bytes ?? 0;
  }
}

/** 写入口定向失效：写到哪个路径就清哪个路径的缓存。 */
export function invalidateFileReadCache(path: string): void {
  cache.delete(canonicalReadPath(path));
}

export function clearFileReadCache(): void {
  cache.clear();
}
