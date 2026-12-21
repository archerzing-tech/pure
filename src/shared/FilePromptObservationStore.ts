import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parsePromptObservations, type PromptObservation, type PromptObservationStore } from './promptObservability';

/** Default retention ≈ 50k records (~64MB at a 1.2KB average record) so a week
 *  of real usage still supports time-window statistics (E0.1 — the old 2k cap
 *  rotated history away faster than it accumulated). */
export const DEFAULT_OBSERVATION_MAX_RECORDS = 50_000;
export const DEFAULT_OBSERVATION_MAX_BYTES = 64 * 1024 * 1024;

/** JSONL sink for local persistence; malformed lines are ignored. The append
 *  path stays cheap (one stat + one append) and the full-file compacting
 *  rewrite runs only when the size budget is exceeded — the previous
 *  rotate-on-every-append design read the whole file per record, which does
 *  not survive a 50k-record budget. */
export class FilePromptObservationStore implements PromptObservationStore {
  constructor(
    private readonly path: string,
    private readonly maxRecords = DEFAULT_OBSERVATION_MAX_RECORDS,
    private readonly maxBytes = DEFAULT_OBSERVATION_MAX_BYTES,
  ) {
    mkdirSync(dirname(path), { recursive: true });
  }

  append(record: PromptObservation): void {
    appendFileSync(this.path, `${JSON.stringify({ schemaVersion: 1, ...record })}\n`, 'utf8');
    try {
      if (statSync(this.path).size > this.maxBytes) this.compact();
    } catch {
      // A stat failure must not fail the observation that was already written.
    }
  }

  private compact(): void {
    // 进来时文件已超字节预算：先取最近 maxRecords 条有效记录，再按字节预算
    // 从旧到新裁剪，避免保留下来的记录本身仍超预算导致每 append 一条就重写
    // 一次整份文件。单条记录自身超预算时至少留最新一条，否则刚写的观测也会
    // 被清掉；坏行/超大记录在重写时一并物理清掉。
    const lines = this.list().map((item) => `${JSON.stringify({ schemaVersion: 1, ...item })}\n`);
    let start = 0;
    let bytes = 0;
    for (const line of lines) bytes += Buffer.byteLength(line, 'utf8');
    while (start < lines.length - 1 && bytes > this.maxBytes) {
      bytes -= Buffer.byteLength(lines[start], 'utf8');
      start++;
    }
    const temporaryPath = `${this.path}.tmp-${process.pid}`;
    writeFileSync(temporaryPath, lines.slice(start).join(''), 'utf8');
    renameSync(temporaryPath, this.path);
  }

  list(): PromptObservation[] {
    let fd: number | undefined;
    try {
      fd = openSync(this.path, 'r');
      const size = fstatSync(fd).size;
      if (size === 0) return [];
      // 从文件尾按块倒读，凑够 maxRecords 条有效记录就停：不再把最多 64MB
      // 的文件整份读成字符串再 split。按字节切块、按 \n 分行后再解码，跨块
      // 的多字节字符不会被截断；跨块的长行用 carry 拼回后再解析。
      const chunkSize = 64 * 1024;
      const records: PromptObservation[] = [];
      let position = size;
      let carry: Buffer = Buffer.alloc(0);
      while (position > 0 && records.length < this.maxRecords) {
        const toRead = Math.min(chunkSize, position);
        position -= toRead;
        const chunk = Buffer.allocUnsafe(toRead);
        let filled = 0;
        while (filled < toRead) {
          const bytesRead = readSync(fd, chunk, filled, toRead - filled, position + filled);
          if (bytesRead <= 0) break;
          filled += bytesRead;
        }
        if (filled === 0) break;
        const buffer = carry.length > 0
          ? Buffer.concat([chunk.subarray(0, filled), carry])
          : chunk.subarray(0, filled);
        carry = Buffer.alloc(0);
        let segmentEnd = buffer.length;
        while (records.length < this.maxRecords && segmentEnd > 0) {
          const newline = buffer.lastIndexOf(0x0a, segmentEnd - 1);
          if (newline < 0 && position > 0) {
            // 文件头还没读到，这行只是半截，留给下一块从前面拼全。
            carry = Buffer.from(buffer.subarray(0, segmentEnd));
            break;
          }
          const line = buffer.subarray(newline + 1, segmentEnd);
          if (line.length > 0) {
            const parsed = parsePromptObservations(line.toString('utf8'));
            if (parsed.length > 0) records.push(parsed[0]);
          }
          if (newline < 0) break;
          segmentEnd = newline;
        }
      }
      records.reverse();
      return records;
    } catch {
      // 文件不存在或读失败都按空列表处理：观测读取不应打断调用方。
      return [];
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* 关闭失败无可挽回 */ }
      }
    }
  }

  clear(): void {
    writeFileSync(this.path, '', 'utf8');
  }
}
