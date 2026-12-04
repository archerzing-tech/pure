import { describe, expect, test } from 'bun:test';
import { BranchToolOverlay } from '../branchToolOverlay';
import { BranchWriteLedger } from '../branchWriteLedger';
import type { BranchRawFilePort } from '../../shared/branchOverlayPort';
import type { ToolAdapter, ToolCall, ToolResult } from '../../shared/types';

function toolCall(name: string, args: Record<string, unknown>): ToolCall {
  return { id: `call_${name}`, index: 0, function: { name, arguments: JSON.stringify(args) } };
}

function fakeHost(tree: Map<string, string>, seen: string[]): ToolAdapter {
  return {
    getTools: () => [],
    getMetadata: () => undefined,
    execute: async (tc: ToolCall): Promise<ToolResult> => {
      seen.push(tc.function.name);
      const args = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
      if (tc.function.name === 'read_file') {
        const content = tree.get(String(args.path));
        if (content === undefined) {
          return { id: tc.id, toolName: 'read_file', error: `File not found: ${String(args.path)}`, success: false, duration: 0 };
        }
        return { id: tc.id, toolName: 'read_file', result: content, success: true, duration: 0 };
      }
      if (tc.function.name === 'write_file') {
        tree.set(String(args.path), String(args.content));
        return { id: tc.id, toolName: 'write_file', result: 'host wrote', success: true, duration: 0 };
      }
      return { id: tc.id, toolName: tc.function.name, result: 'host', success: true, duration: 0 };
    },
  };
}

function fakePort(tree: Map<string, string>): BranchRawFilePort {
  return {
    readBranchFile: async (pathArg, maxBytes) => {
      const content = tree.get(pathArg);
      if (content === undefined) return { ok: false, reason: 'missing', error: `File not found: ${pathArg}` };
      if (new TextEncoder().encode(content).length > maxBytes) {
        return { ok: false, reason: 'too-large', error: `'${pathArg}' over the byte limit` };
      }
      return { ok: true, content };
    },
  };
}

function setup(tree: Map<string, string> = new Map()) {
  const seen: string[] = [];
  const ledger = new BranchWriteLedger('call_1');
  const overlay = new BranchToolOverlay(fakeHost(tree, seen), fakePort(tree), ledger);
  return { tree, seen, ledger, overlay };
}

describe('BranchToolOverlay (B-P3a-2b)', () => {
  test('新建走账，不写会话树', async () => {
    const { tree, overlay, ledger } = setup();
    const result = await overlay.execute(toolCall('write_file', { path: 'new.ts', content: 'export const a = 1;\n' }));
    expect(result.success).toBe(true);
    expect(tree.has('new.ts')).toBe(false);
    expect(ledger.content('new.ts')).toBe('export const a = 1;\n');
    expect(String(result.result)).toContain('not merged into the session tree');
  });

  test('支读自己的写：账里有就读账，不再请求宿主', async () => {
    const { seen, overlay } = setup();
    await overlay.execute(toolCall('write_file', { path: 'new.ts', content: 'hello' }));
    const before = seen.length;
    const result = await overlay.execute(toolCall('read_file', { path: 'new.ts', lineNumbers: false }));
    expect(result.success).toBe(true);
    expect(String(result.result)).toContain('hello');
    expect(seen.length).toBe(before);
  });

  test('非账内读先捕捉基线，再原样交给宿主', async () => {
    const { tree, seen, overlay, ledger } = setup(new Map([['src/a.ts', 'old\n']]));
    const result = await overlay.execute(toolCall('read_file', { path: 'src/a.ts', lineNumbers: false }));
    expect(result.success).toBe(true);
    expect(String(result.result)).toBe('old\n');
    expect(seen).toContain('read_file');
    expect(ledger.baseOf('src/a.ts')).toBe('old\n');
  });

  test('覆写已存在、本支没读过的文件：拒绝且树与账都不变', async () => {
    const { tree, overlay, ledger } = setup(new Map([['b.ts', 'secret\n']]));
    const result = await overlay.execute(toolCall('write_file', { path: 'b.ts', content: 'lost\n' }));
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('has not been read in this session');
    expect(tree.get('b.ts')).toBe('secret\n');
    expect(ledger.summary().files).toBe(0);
  });

  test('append 以树版本为底，落账不落树', async () => {
    const { tree, overlay, ledger } = setup(new Map([['log.txt', 'a']]));
    const result = await overlay.execute(toolCall('write_file', { path: 'log.txt', content: 'b', append: true }));
    expect(result.success).toBe(true);
    expect(tree.get('log.txt')).toBe('a');
    expect(ledger.content('log.txt')).toBe('ab');
  });

  test('edit 在账里的版本上做替换，会话树逐字节不变', async () => {
    const { tree, overlay, ledger } = setup(new Map([['src/a.ts', 'const a = 1;\nconst b = 2;\n']]));
    const result = await overlay.execute(toolCall('edit_file', { path: 'src/a.ts', oldString: 'const b = 2;', newString: 'const b = 3;' }));
    expect(result.success).toBe(true);
    expect(ledger.content('src/a.ts')).toBe('const a = 1;\nconst b = 3;\n');
    expect(tree.get('src/a.ts')).toBe('const a = 1;\nconst b = 2;\n');
    expect(String(result.result)).toContain('Changed region');
  });

  test('edit 找不到原文时报「String not found」，账不变', async () => {
    const { tree, overlay, ledger } = setup(new Map([['src/a.ts', 'foo\n']]));
    const result = await overlay.execute(toolCall('edit_file', { path: 'src/a.ts', oldString: 'bar', newString: 'baz' }));
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('String not found');
    expect(ledger.summary().files).toBe(0);
    expect(tree.get('src/a.ts')).toBe('foo\n');
  });

  test('replace_files 逐文件落账，不碰会话树', async () => {
    const { tree, overlay, ledger } = setup(new Map([['a.ts', 'old a\n'], ['b.ts', 'old b\n']]));
    const result = await overlay.execute(toolCall('replace_files', { files: ['a.ts', 'b.ts'], oldString: 'old', newString: 'new' }));
    expect(result.success).toBe(true);
    expect(ledger.content('a.ts')).toBe('new a\n');
    expect(ledger.content('b.ts')).toBe('new b\n');
    expect(tree.get('a.ts')).toBe('old a\n');
  });

  test('execute_command 仍落会话树（设计稿 §3.7 的唯一分叉点）', async () => {
    const { seen, overlay, ledger } = setup();
    const result = await overlay.execute(toolCall('execute_command', { command: 'bun test' }));
    expect(result.success).toBe(true);
    expect(seen).toContain('execute_command');
    expect(ledger.summary().files).toBe(0);
  });
});
