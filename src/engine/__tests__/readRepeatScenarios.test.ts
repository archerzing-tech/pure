import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentLoopEngine } from '../AgentLoopEngine';
import { NodeToolAdapter } from '../../adapter/node/NodeToolAdapter';
import { clearFileReadCache } from '../../adapter/node/fileReadCache';
import type { BudgetConfig, EngineContext, LLMAdapter, LLMChunk, ToolAdapter, ToolCall, ToolDefinition, ToolResult } from '../../shared/types';

const BUDGET: BudgetConfig = { maxTurns: 30, maxTotalTokens: 200_000, maxExecutionTime: 600_000, warningThreshold: 0.8, graceTurns: 3, hardMaxTurns: 60, hardMaxTokens: 400_000, hardMaxTime: 1_200_000 };
const READ_FILE_TOOL: ToolDefinition = { name: 'read_file', description: 'Read', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } };
const WRITE_FILE_TOOL: ToolDefinition = { name: 'write_file', description: 'Write', input_schema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path'] } };
const CMD_TOOL: ToolDefinition = { name: 'execute_command', description: 'Cmd', input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } };
const TOOLS = [READ_FILE_TOOL, WRITE_FILE_TOOL, CMD_TOOL];

function roundsLLM(rounds: Array<Array<{ toolName: string; toolArgs: string }>>): LLMAdapter {
  let i = 0;
  return {
    stream: async function* (): AsyncGenerator<LLMChunk, void, void> {
      if (i < rounds.length) {
        const round = rounds[i++];
        const tcs: ToolCall[] = round.map((r, j) => ({ id: `c_${i}_${j}`, index: j, function: { name: r.toolName, arguments: r.toolArgs } }));
        for (const tc of tcs) {
          yield { type: 'tool_call_delta', index: tc.index, name: tc.function.name, arguments: tc.function.arguments };
          yield { type: 'tool_call', index: tc.index, id: tc.id, name: tc.function.name, arguments: tc.function.arguments };
        }
        yield { type: 'done', content: '', toolCalls: tcs };
      } else {
        yield { type: 'content', content: 'done' };
        yield { type: 'done', content: 'done', toolCalls: [] };
      }
    },
    complete: async () => ({ content: 'done', toolCalls: [] }),
  };
}

interface Probe {
  adapter: ToolAdapter;
  reads: Array<{ cached: boolean; args: string }>;
  run: (rounds: Array<Array<{ toolName: string; toolArgs: string }>>) => Promise<number>;
}

let workspace: string;
let engine: AgentLoopEngine;

function makeProbe(): Probe {
  const base = new NodeToolAdapter({ workspace, sessionId: 'probe' });
  const reads: Array<{ cached: boolean; args: string }> = [];
  const adapter: ToolAdapter = {
    execute: async (tc, signal): Promise<ToolResult> => {
      const r = await base.execute(tc, signal);
      if (tc.function.name === 'read_file') reads.push({ cached: r.readCacheHit === true, args: tc.function.arguments });
      return r;
    },
    getTools: () => base.getTools(),
    getMetadata: (n) => base.getMetadata(n),
  };
  return {
    adapter,
    reads,
    run: async (rounds) => {
      let toolResults = 0;
      for await (const e of engine.run(
        { sessionId: 'probe', systemPrompt: 'X', userPrompt: 'Y', budget: BUDGET },
        { llm: roundsLLM(rounds), tools: adapter, toolsDefs: TOOLS, budget: BUDGET } as EngineContext,
      )) {
        if (e.type === 'ToolResult') toolResults += 1;
      }
      return toolResults;
    },
  };
}

const R = (path: string, extra: Record<string, unknown> = {}) => ({ toolName: 'read_file', toolArgs: JSON.stringify({ path, ...extra }) });
const W = (path: string) => ({ toolName: 'write_file', toolArgs: JSON.stringify({ path, content: 'x' }) });
const C = (command: string) => ({ toolName: 'execute_command', toolArgs: JSON.stringify({ command }) });

beforeEach(() => {
  clearFileReadCache();
  workspace = mkdtempSync(join(tmpdir(), 'pure-repeat-read-'));
  writeFileSync(join(workspace, 'a.ts'), 'const a = 1;\nconst b = 2;\n');
  writeFileSync(join(workspace, 'b.ts'), 'export const b = 2;\n');
  engine = new AgentLoopEngine();
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
  clearFileReadCache();
});

describe('repeat-read control scenarios (real Node read cache + engine)', () => {
  it('1 same turn: read A -> read B -> read A reuses A from cache', async () => {
    const p = makeProbe();
    await p.run([[R('a.ts')], [R('b.ts')], [R('a.ts')]]);
    expect(p.reads).toHaveLength(3);
    expect(p.reads[0]!.cached).toBe(false);
    expect(p.reads[1]!.cached).toBe(false);
    expect(p.reads[2]!.cached).toBe(true);
  });

  it('2 same turn: read A -> write unrelated B -> read A reuses A', async () => {
    const p = makeProbe();
    await p.run([[R('a.ts')], [W('b.ts')], [R('a.ts')]]);
    expect(p.reads).toHaveLength(2);
    expect(p.reads[1]!.cached).toBe(true);
  });

  it('3 same turn: read A -> run command -> read A reuses A', async () => {
    const p = makeProbe();
    await p.run([[R('a.ts')], [C('echo hi')], [R('a.ts')]]);
    expect(p.reads).toHaveLength(2);
    expect(p.reads[1]!.cached).toBe(true);
  });

  it('4 cross turn: read A -> read A reuses A in the same process cache', async () => {
    const p = makeProbe();
    await p.run([[R('a.ts')]]);
    await p.run([[R('a.ts')]]);
    expect(p.reads).toHaveLength(2);
    expect(p.reads[1]!.cached).toBe(true);
  });

  it('5 cross turn: read A -> write unrelated B -> read A reuses A', async () => {
    const p = makeProbe();
    await p.run([[R('a.ts')]]);
    await p.run([[W('b.ts')], [R('a.ts')]]);
    expect(p.reads).toHaveLength(2);
    expect(p.reads[1]!.cached).toBe(true);
  });

  it('6 same turn: full read A -> range read A reuses cached full text', async () => {
    const p = makeProbe();
    await p.run([[R('a.ts')], [R('a.ts', { startLine: 1, endLine: 1 })]]);
    expect(p.reads).toHaveLength(2);
    expect(p.reads[1]!.cached).toBe(true);
  });

  it('7 same batch: two parallel read A calls execute once (same-round dedupe)', async () => {
    const p = makeProbe();
    await p.run([[R('a.ts'), R('a.ts')]]);
    expect(p.reads).toHaveLength(1);
    expect(p.reads[0]!.cached).toBe(false);
  });

  it('command that modifies A forces a real re-read', async () => {
    const p = makeProbe();
    await p.run([[R('a.ts')], [C('echo "const a = 9;" > a.ts')], [R('a.ts')]]);
    expect(p.reads).toHaveLength(2);
    expect(p.reads[1]!.cached).toBe(false);
  });
});
