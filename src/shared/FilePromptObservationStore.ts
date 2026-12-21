import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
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
    // 进来时文件已超字节预算，无条件是最近 maxRecords 条有效记录重写，
    // 坏行/超大记录也一并被物理清掉。
    const records = this.list();
    const temporaryPath = `${this.path}.tmp-${process.pid}`;
    writeFileSync(temporaryPath, records.map((item) => `${JSON.stringify({ schemaVersion: 1, ...item })}\n`).join(''), 'utf8');
    renameSync(temporaryPath, this.path);
  }

  list(): PromptObservation[] {
    if (!existsSync(this.path)) return [];
    // 从文件尾往前扫，凑够 maxRecords 条有效记录就停：50k 上限的文件里
    // 旧记录不必再逐条 JSON.parse，且每次解析出来的都是新对象，无需深拷贝。
    // 行解析仍走共享 parsePromptObservations（与 GUI 尾读同一条行策略）。
    const lines = readFileSync(this.path, 'utf8').split('\n');
    const records: PromptObservation[] = [];
    for (let i = lines.length - 1; i >= 0 && records.length < this.maxRecords; i--) {
      const parsed = parsePromptObservations(lines[i]);
      if (parsed.length > 0) records.push(parsed[0]);
    }
    records.reverse();
    return records;
  }

  clear(): void {
    writeFileSync(this.path, '', 'utf8');
  }
}
