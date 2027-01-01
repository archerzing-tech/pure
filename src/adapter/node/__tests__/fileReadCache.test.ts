import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeToolAdapter } from '../NodeToolAdapter';
import { clearFileReadCache } from '../fileReadCache';
import type { ToolCall, ToolResult } from '../../../shared/types';

let workspace: string;
let adapter: NodeToolAdapter;

function call(id: string, name: string, args: Record<string, unknown>): ToolCall {
  return { id, index: 0, function: { name, arguments: JSON.stringify(args) } };
}

async function run(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  return adapter.execute(call(`c_${Math.random().toString(36).slice(2)}`, name, args));
}

beforeEach(() => {
  clearFileReadCache();
  workspace = mkdtempSync(join(tmpdir(), 'pure-read-cache-'));
  adapter = new NodeToolAdapter({ workspace, sessionId: 'cache-test' });
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
  clearFileReadCache();
});

describe('read_file per-file fingerprint cache', () => {
  it('reuses the cached text on a repeat read and marks the hit', async () => {
    writeFileSync(join(workspace, 'a.txt'), 'alpha\nbeta\n');
    const first = await run('read_file', { path: 'a.txt' });
    const second = await run('read_file', { path: 'a.txt' });
    expect(first.readCacheHit).toBeUndefined();
    expect(second.readCacheHit).toBe(true);
    expect(second.result).toBe(first.result);
    expect(second.success).toBe(true);
  });

  it('keeps A cached after writing an unrelated file B', async () => {
    writeFileSync(join(workspace, 'a.txt'), 'alpha\n');
    await run('read_file', { path: 'a.txt' });
    await run('write_file', { path: 'b.txt', content: 'bee' });
    const again = await run('read_file', { path: 'a.txt' });
    expect(again.readCacheHit).toBe(true);
  });

  it('works with edit_file and replace_files invalidating only the written path', async () => {
    writeFileSync(join(workspace, 'a.txt'), 'one two\n');
    writeFileSync(join(workspace, 'b.txt'), 'one two\n');
    await run('read_file', { path: 'a.txt' });
    await run('read_file', { path: 'b.txt' });
    await run('edit_file', { path: 'a.txt', oldString: 'one', newString: 'ONE' });
    const a = await run('read_file', { path: 'a.txt' });
    const b = await run('read_file', { path: 'b.txt' });
    expect(a.readCacheHit).toBeUndefined();
    expect(String(a.result)).toContain('ONE two');
    expect(b.readCacheHit).toBe(true);

    await run('replace_files', { files: ['b.txt'], oldString: 'two', newString: 'TWO' });
    const b2 = await run('read_file', { path: 'b.txt' });
    expect(b2.readCacheHit).toBeUndefined();
    expect(String(b2.result)).toContain('one TWO');
  });

  it('invalidates after write_file, including a same-size same-mtime rewrite', async () => {
    const file = join(workspace, 'a.txt');
    writeFileSync(file, 'aaaa');
    await run('read_file', { path: 'a.txt' });
    const before = statSync(file);
    writeFileSync(file, 'bbbb');
    // 模拟保留 mtime 的写入：写入口定向失效必须兜住指纹可能不动的情况。
    utimesSync(file, before.atime, before.mtime);
    const after = await run('read_file', { path: 'a.txt' });
    expect(after.readCacheHit).toBeUndefined();
    expect(String(after.result)).toContain('bbbb');
  });

  it('re-reads when an external command changes the file, but reuses when it changes another file', async () => {
    writeFileSync(join(workspace, 'a.txt'), 'alpha\n');
    writeFileSync(join(workspace, 'b.txt'), 'bee\n');
    await run('read_file', { path: 'a.txt' });
    await run('execute_command', { command: 'echo changed > b.txt' });
    const stillA = await run('read_file', { path: 'a.txt' });
    expect(stillA.readCacheHit).toBe(true);
    await run('execute_command', { command: 'echo changed > a.txt' });
    const changedA = await run('read_file', { path: 'a.txt' });
    expect(changedA.readCacheHit).toBeUndefined();
    expect(String(changedA.result)).toContain('changed');
  });

  it('detects a rewrite that preserves mtime (ctime changes) and delete/recreate', async () => {
    const file = join(workspace, 'a.txt');
    writeFileSync(file, 'old');
    await run('read_file', { path: 'a.txt' });
    const before = statSync(file);
    writeFileSync(file, 'new');
    utimesSync(file, before.atime, before.mtime);
    const after = await run('read_file', { path: 'a.txt' });
    expect(after.readCacheHit).toBeUndefined();
    expect(String(after.result)).toContain('new');
    await run('read_file', { path: 'a.txt' });
    rmSync(file);
    writeFileSync(file, 'new');
    const recreated = await run('read_file', { path: 'a.txt' });
    expect(recreated.readCacheHit).toBeUndefined();
  });

  it('serves range, outline and lineNumbers:false from cached full text byte-for-byte', async () => {
    const file = join(workspace, 'a.txt');
    writeFileSync(file, 'l1\nl2\nl3\nl4\nl5\n');
    await run('read_file', { path: 'a.txt' });

    const cachedRange = await run('read_file', { path: 'a.txt', startLine: 2, endLine: 4 });
    const cachedPlain = await run('read_file', { path: 'a.txt', startLine: 2, endLine: 4, lineNumbers: false });
    const cachedOutline = await run('read_file', { path: 'a.txt', outline: true });
    expect(cachedRange.readCacheHit).toBe(true);
    expect(cachedPlain.readCacheHit).toBe(true);
    expect(cachedOutline.readCacheHit).toBe(true);

    clearFileReadCache();
    const freshRange = await run('read_file', { path: 'a.txt', startLine: 2, endLine: 4 });
    const freshPlain = await run('read_file', { path: 'a.txt', startLine: 2, endLine: 4, lineNumbers: false });
    const freshOutline = await run('read_file', { path: 'a.txt', outline: true });
    expect(cachedRange.result).toBe(freshRange.result);
    expect(cachedPlain.result).toBe(freshPlain.result);
    expect(cachedOutline.result).toBe(freshOutline.result);
    expect(String(cachedPlain.result)).toBe('l2\nl3\nl4');
  });

  it('does not cache directories', async () => {
    const dirResult = await run('read_file', { path: '.' });
    expect(dirResult.success).toBe(true);
    expect(dirResult.readCacheHit).toBeUndefined();
    const again = await run('read_file', { path: '.' });
    expect(again.readCacheHit).toBeUndefined();
  });

  it('reuses after a full read of a large file (head slice) when read again', async () => {
    const file = join(workspace, 'big.txt');
    const lines = Array.from({ length: 3000 }, (_, i) => `line-${i + 1}`).join('\n');
    writeFileSync(file, lines);
    const first = await run('read_file', { path: 'big.txt' });
    expect(String(first.result)).toContain('以上是前 2000 行');
    const second = await run('read_file', { path: 'big.txt' });
    expect(second.readCacheHit).toBe(true);
    expect(second.result).toBe(first.result);
    expect(readFileSync(file, 'utf8')).toBe(lines);
  });
});
