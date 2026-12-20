// src/__tests__/cliSource.test.ts
// GUI 的 file 级换源降级提示指向 `pure source ...`，这里锁定这个入口真的能
// 解析参数、预览不落盘、带 --confirm 才写且写入内容正确。
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSourceCommand } from '../cliSource';

describe('pure source CLI', () => {
  it('prints usage and lists ecosystems for --help', async () => {
    const logs: string[] = [];
    const orig = console.log;
    console.log = (...args: unknown[]) => { logs.push(args.join(' ')); };
    try {
      expect(await runSourceCommand(['--help'])).toBe(0);
    } finally {
      console.log = orig;
    }
    const text = logs.join('\n');
    expect(text).toContain('pure source <生态>');
    expect(text).toContain('npm');
    expect(text).toContain('--scope file --confirm');
  });

  it('rejects an unknown ecosystem', async () => {
    const errs: string[] = [];
    const orig = console.error;
    console.error = (...args: unknown[]) => { errs.push(args.join(' ')); };
    try {
      expect(await runSourceCommand(['apt'])).toBe(1);
    } finally {
      console.error = orig;
    }
    expect(errs.join('\n')).toContain('未知生态');
  });

  it('file scope writes only with --confirm and journals the undo first', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pure-cli-source-'));
    const writes: Array<{ path: string; content: string }> = [];
    const journals: unknown[] = [];
    const deps = {
      homeDir: home,
      readFile: () => null,
      writeFile: (path: string, content: string) => { writes.push({ path, content }); },
      journal: (entry: unknown) => { journals.push(entry); return { ok: true, path: join(home, 'journal.jsonl') }; },
    };
    const origLog = console.log;
    const origErr = console.error;
    console.log = () => {};
    console.error = () => {};
    try {
      const preview = await runSourceCommand(
        ['npm', '--source', 'https://registry.npmmirror.com', '--scope', 'file'],
        deps,
      );
      expect(preview).toBe(1);
      expect(writes).toHaveLength(0);
      expect(journals).toHaveLength(0);

      const applied = await runSourceCommand(
        ['npm', '--source', 'https://registry.npmmirror.com', '--scope', 'file', '--confirm'],
        deps,
      );
      expect(applied).toBe(0);
      expect(writes).toHaveLength(1);
      expect(writes[0]!.content).toContain('registry=https://registry.npmmirror.com');
      expect(journals).toHaveLength(1);
    } finally {
      console.log = origLog;
      console.error = origErr;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
