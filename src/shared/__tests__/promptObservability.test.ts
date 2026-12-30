import { describe, expect, it } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { FilePromptObservationStore } from '../FilePromptObservationStore';
import { InMemoryPromptObservationStore, parsePromptObservations, PromptObservability } from '../promptObservability';
import type { EngineEvent } from '../types';

describe('PromptObservability', () => {
  it('stores prompt and tool observations without raw content', () => {
    const observability = new PromptObservability({}, new InMemoryPromptObservationStore());
    const traceId = observability.recordAssembly({
      sessionId: 'session-1',
      surface: 'cli',
      provider: 'test',
      model: 'model',
      systemPrompt: 'Authorization: Bearer super-secret-token',
      userPrompt: 'password=hunter2',
      promptVersion: 'prompt_test',
      budget: {
        contextWindowTokens: 1000,
        outputReserveTokens: 100,
        safetyMarginTokens: 20,
        availableInputTokens: 880,
        estimatedInputTokens: 20,
        estimatedToolTokens: 0,
        includedFragmentIds: ['system_core'],
        omittedFragmentIds: [],
        overBudget: false,
      },
    });
    const runId = observability.startRun({ sessionId: 'session-1' });
    const toolEvent: EngineEvent = {
      type: 'ToolResult',
      timestamp: Date.now(),
      payload: {
        toolName: 'read_file',
        duration: 4,
        toolCallId: 'call-1',
        result: {
          id: 'call-1',
          toolName: 'read_file',
          success: true,
          result: 'secret=top-secret',
          duration: 4,
        },
      },
    };
    observability.recordEvent(runId, toolEvent);
    observability.finishRun(runId);

    const serialized = observability.toJsonl();
    expect(serialized).not.toContain('super-secret-token');
    expect(serialized).not.toContain('hunter2');
    expect(serialized).not.toContain('top-secret');
    expect(serialized).toContain(traceId);
    expect(observability.records()).toHaveLength(2);
  });

  it('记录本回合上下文档位与判定 reason；缺省不写字段', () => {
    const observability = new PromptObservability({}, new InMemoryPromptObservationStore());
    const withMode = observability.startRun({ sessionId: 's-mode', contextMode: 'chat', contextModeReason: 'light-chat', toolProfile: 'live' });
    observability.finishRun(withMode);
    const legacy = observability.startRun({ sessionId: 's-legacy' });
    observability.finishRun(legacy);
    const runs = observability.records().filter((r) => r.type === 'agent_run');
    const modeRun = runs.find((r) => r.type === 'agent_run' && r.sessionId === 's-mode');
    expect(modeRun && modeRun.type === 'agent_run' ? modeRun.contextMode : undefined).toBe('chat');
    expect(modeRun && modeRun.type === 'agent_run' ? modeRun.contextModeReason : undefined).toBe('light-chat');
    expect(modeRun && modeRun.type === 'agent_run' ? modeRun.toolProfile : undefined).toBe('live');
    const legacyRun = runs.find((r) => r.type === 'agent_run' && r.sessionId === 's-legacy');
    expect(legacyRun && legacyRun.type === 'agent_run' ? 'contextMode' in legacyRun : true).toBe(false);
    expect(JSON.stringify(legacyRun)).not.toContain('contextMode');
    expect(JSON.stringify(legacyRun)).not.toContain('toolProfile');
  });

  it('P1-2：prefix 指纹随 startRun 写入，缺省不写字段（旧格式兼容）', () => {
    const observability = new PromptObservability({}, new InMemoryPromptObservationStore());
    const withPrefix = observability.startRun({
      sessionId: 's-prefix',
      prefix: { systemHash: 'a1', toolsHash: 't1', stableHash: 'st1', toolCount: 4, residentToolCount: 4 },
    });
    observability.finishRun(withPrefix);
    const legacy = observability.startRun({ sessionId: 's-prefix-legacy' });
    observability.finishRun(legacy);
    const runs = observability.records().filter((r) => r.type === 'agent_run');
    const prefixRun = runs.find((r) => r.sessionId === 's-prefix');
    expect(prefixRun && prefixRun.type === 'agent_run' ? prefixRun.prefix : undefined).toEqual({
      systemHash: 'a1', toolsHash: 't1', stableHash: 'st1', toolCount: 4, residentToolCount: 4,
    });
    const legacyRun = runs.find((r) => r.sessionId === 's-prefix-legacy');
    expect(legacyRun && legacyRun.type === 'agent_run' ? 'prefix' in legacyRun : true).toBe(false);
  });

  it('每发请求 token 构成进 agent_run 记录（最近 200 发封顶）', () => {
    const observability = new PromptObservability({}, new InMemoryPromptObservationStore());
    const traceId = observability.startRun({ sessionId: 'session-comp' });
    const composition: EngineEvent = {
      type: 'RequestComposition',
      timestamp: Date.now(),
      payload: {
        requestIndex: 1,
        systemTokens: 500,
        toolSchemaTokens: 700,
        historyTokens: 120,
        toolResultTokens: 300,
        reasoningTokens: 40,
        estimatedInputTokens: 1660,
        toolCount: 12,
        messageCount: 6,
        usage: { promptTokens: 1500 },
        outputReasoningChars: 400,
        outputReasoningTokens: 120,
      },
    };
    observability.recordEvent(traceId, composition);
    observability.recordEvent(traceId, { ...composition, payload: { ...composition.payload, requestIndex: 2 } });
    observability.finishRun(traceId);
    const run = observability.records().find((r) => r.type === 'agent_run');
    expect(run && run.type === 'agent_run' ? run.requestCompositions : undefined).toHaveLength(2);
    expect(run && run.type === 'agent_run' ? run.requestCompositions?.[1]?.requestIndex : undefined).toBe(2);
  });

  it('redacts verification summaries, commands, and output while retaining hashes and status', () => {
    const observability = new PromptObservability();
    const traceId = observability.startRun();
    const event: EngineEvent = {
      type: 'Completed',
      timestamp: Date.now(),
      payload: {
        finalOutput: 'done',
        isComplete: true,
        interrupted: false,
        turnCount: 1,
        verification: {
          status: 'failed',
          evidence: [{
            id: 'check-1',
            checkName: 'tests',
            status: 'failed',
            summary: 'API_KEY=hidden',
            command: 'bun test --token hidden',
            output: 'private failure output',
            source: 'command',
            timestamp: Date.now(),
          }],
        },
      },
    };
    observability.recordEvent(traceId, event);
    observability.finishRun(traceId);

    const record = observability.records().find((item) => item.type === 'agent_run');
    expect(record?.type).toBe('agent_run');
    if (record?.type === 'agent_run') {
      expect(record.verification?.status).toBe('failed');
      expect(record.verification?.evidence[0].summary.hash).toBeDefined();
      expect(record.verification?.evidence[0].command?.hash).toBeDefined();
      expect(record.verification?.evidence[0].output?.hash).toBeDefined();
    }
    expect(observability.toJsonl()).not.toContain('API_KEY=hidden');
    expect(observability.toJsonl()).not.toContain('private failure output');
  });

  it('writes the provider cache split onto the run record as a marker (8.3)', () => {
    const observability = new PromptObservability();
    const traceId = observability.startRun();
    const event: EngineEvent = {
      type: 'Completed',
      timestamp: Date.now(),
      payload: {
        finalOutput: 'done',
        isComplete: true,
        interrupted: false,
        turnCount: 1,
        usage: { promptTokens: 850, completionTokens: 20, cacheHitTokens: 700, cacheMissTokens: 150 },
      },
    };
    observability.recordEvent(traceId, event);
    observability.finishRun(traceId);

    const record = observability.records().find((item) => item.type === 'agent_run');
    if (record?.type !== 'agent_run') throw new Error('missing agent_run record');
    // 700 / 850 = 82.35… → one decimal.
    expect(record.cache).toEqual({ hitTokens: 700, missTokens: 150, hitRate: 82.4 });
  });

  it('omits the cache marker when the provider reports no split, and nulls the rate on an empty one', () => {
    const observability = new PromptObservability();

    const noCacheRun = observability.startRun();
    observability.recordEvent(noCacheRun, {
      type: 'Completed',
      timestamp: Date.now(),
      payload: { finalOutput: '', isComplete: true, interrupted: false, turnCount: 1, usage: { promptTokens: 10, completionTokens: 5 } },
    });
    observability.finishRun(noCacheRun);

    const emptySplitRun = observability.startRun();
    observability.recordEvent(emptySplitRun, {
      type: 'Completed',
      timestamp: Date.now(),
      payload: { finalOutput: '', isComplete: true, interrupted: false, turnCount: 1, usage: { promptTokens: 10, completionTokens: 5, cacheHitTokens: 0, cacheMissTokens: 0 } },
    });
    observability.finishRun(emptySplitRun);

    const runs = observability.records().filter((record) => record.type === 'agent_run');
    expect(runs).toHaveLength(2);
    if (runs[0].type === 'agent_run' && runs[1].type === 'agent_run') {
      expect(runs[0].cache).toBeUndefined();
      expect(runs[1].cache).toEqual({ hitRate: null });
    }
  });

  it('correlates a Harness run with the matching assembly trace', () => {
    const observability = new PromptObservability();
    const systemPrompt = 'system';
    const userPrompt = 'user';
    const assemblyTrace = observability.recordAssembly({
      sessionId: 'session-correlated',
      systemPrompt,
      userPrompt,
      promptVersion: 'prompt_test',
      budget: {
        contextWindowTokens: 100,
        outputReserveTokens: 10,
        safetyMarginTokens: 5,
        availableInputTokens: 85,
        estimatedInputTokens: 2,
        estimatedToolTokens: 0,
        includedFragmentIds: [],
        omittedFragmentIds: [],
        overBudget: false,
      },
    });
    const runTrace = observability.startRun({
      traceId: observability.findAssemblyTrace({ sessionId: 'session-correlated', systemPrompt, userPrompt }),
    });
    expect(runTrace).toBe(assemblyTrace);
    observability.finishRun(runTrace);
    expect(observability.records().filter((record) => (record.type === 'agent_run' || record.type === 'prompt_assembly') && record.traceId === assemblyTrace)).toHaveLength(2);
  });

  it('can be disabled without changing trace ids or retaining records', () => {
    const observability = new PromptObservability({ enabled: false });
    const traceId = observability.startRun({ sessionId: 'disabled' });
    observability.finishRun(traceId, { isComplete: true, interrupted: false });
    expect(traceId).toMatch(/^run_/);
    expect(observability.records()).toEqual([]);
  });

  it('persists bounded JSONL records and ignores a corrupt line', async () => {
    const directory = await mkdtemp('/tmp/pure-observability-test-');
    try {
      const path = join(directory, 'traces.jsonl');
      const store = new FilePromptObservationStore(path, 2);
      await writeFile(path, '{not-json}\\n', 'utf8');
      const observability = new PromptObservability({}, store);
      for (let index = 0; index < 3; index++) {
        const traceId = observability.startRun({ sessionId: `s-${index}` });
        observability.finishRun(traceId);
      }
      expect(store.list()).toHaveLength(2);
      expect(store.list().every((record) => record.type === 'agent_run')).toBe(true);
      expect(observability.records().every((record) => record.type !== 'prompt_assembly' || !JSON.stringify(record).includes('{not-json}'))).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('compacts the file once the size budget is exceeded, keeping recent records', async () => {
    const directory = await mkdtemp('/tmp/pure-observability-rotate-');
    try {
      const path = join(directory, 'traces.jsonl');
      // 1-byte budget → every append after the first trips the compacting pass.
      const store = new FilePromptObservationStore(path, 2, 1);
      for (let index = 0; index < 4; index++) {
        store.append({ type: 'agent_run', traceId: `run-${index}`, startedAt: Date.now(), eventCounts: {}, toolCalls: [], reasoningChars: 0, outputChars: 0 });
      }
      const retained = store.list();
      // 1 字节预算装不下任何一条记录：按字节裁剪只保留最新一条，不能清空。
      expect(retained.filter((record) => record.type === 'agent_run').map((record) => record.traceId)).toEqual(['run-3']);
      expect(existsSync(`${path}.tmp-${process.pid}`)).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('compacts to the byte budget instead of rewriting a still-oversized file on every append', async () => {
    const directory = await mkdtemp('/tmp/pure-observability-bytes-');
    try {
      const path = join(directory, 'traces.jsonl');
      const make = (index: number) => ({ type: 'agent_run' as const, traceId: `run-${index}`, startedAt: 1, eventCounts: {}, toolCalls: [], reasoningChars: 0, outputChars: 0 });
      const lineSize = Buffer.byteLength(`${JSON.stringify({ schemaVersion: 1, ...make(0) })}\n`, 'utf8');
      // 记录数上限 10 远未触顶，字节预算只够留两条：append 第 4 条后压缩到最近两条。
      const store = new FilePromptObservationStore(path, 10, lineSize * 2);
      for (let index = 0; index < 4; index++) store.append(make(index));
      expect(store.list().map((record) => (record.type === 'agent_run' ? record.traceId : ''))).toEqual(['run-2', 'run-3']);
      expect(statSync(path).size).toBeLessThanOrEqual(lineSize * 2);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('list() returns the newest valid records in order even when the tail has corrupt lines', async () => {
    const directory = await mkdtemp('/tmp/pure-observability-tail-');
    try {
      const path = join(directory, 'traces.jsonl');
      const store = new FilePromptObservationStore(path, 2);
      for (let index = 0; index < 4; index++) {
        store.append({ type: 'agent_run', traceId: `run-${index}`, startedAt: Date.now(), eventCounts: {}, toolCalls: [], reasoningChars: 0, outputChars: 0 });
      }
      await writeFile(path, `${readFileSync(path, 'utf8')}{broken\n`, 'utf8');
      const listed = store.list();
      expect(listed.filter((record) => record.type === 'agent_run').map((record) => record.traceId)).toEqual(['run-2', 'run-3']);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('list() reassembles records longer than the tail-read chunk across multibyte boundaries', async () => {
    const directory = await mkdtemp('/tmp/pure-observability-chunk-');
    try {
      const path = join(directory, 'traces.jsonl');
      const big = {
        type: 'agent_run', traceId: 'big', provider: 'é'.repeat(80_000), startedAt: 1,
        eventCounts: {}, toolCalls: [], reasoningChars: 0, outputChars: 0,
      };
      const small = { type: 'agent_run', traceId: 'small', startedAt: 2, eventCounts: {}, toolCalls: [], reasoningChars: 0, outputChars: 0 };
      await writeFile(path, `${JSON.stringify(big)}\n${JSON.stringify(small)}\n`, 'utf8');
      const store = new FilePromptObservationStore(path, 2);
      const listed = store.list();
      expect(listed.map((record) => (record.type === 'agent_run' ? record.traceId : ''))).toEqual(['big', 'small']);
      expect(listed[0]?.type === 'agent_run' ? listed[0].provider?.length : 0).toBe(80_000);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('bounds stored records and clears active runs', () => {
    const store = new InMemoryPromptObservationStore(2);
    const observability = new PromptObservability({}, store);
    for (let index = 0; index < 3; index++) {
      const traceId = observability.startRun();
      observability.finishRun(traceId);
    }
    expect(observability.records()).toHaveLength(2);
    observability.clear();
    expect(observability.records()).toEqual([]);
  });

  it('mirrors every persisted record to the sink (E0.1 durability)', () => {
    const sunk: string[] = [];
    const observability = new PromptObservability({ sink: { append: (record) => { if (record.type === 'agent_run' || record.type === 'prompt_assembly') sunk.push(record.traceId); } } });
    const assemblyTrace = observability.recordAssembly({
      sessionId: 's',
      systemPrompt: 'system',
      promptVersion: 'prompt_test',
      budget: {
        contextWindowTokens: 100, outputReserveTokens: 10, safetyMarginTokens: 5, availableInputTokens: 85,
        estimatedInputTokens: 2, estimatedToolTokens: 0, includedFragmentIds: [], omittedFragmentIds: [], overBudget: false,
      },
    });
    const runTrace = observability.startRun({ sessionId: 's' });
    observability.finishRun(runTrace, { isComplete: true, interrupted: false });
    expect(sunk).toEqual([assemblyTrace, runTrace]);
  });

  it('keeps recording when the sink fails — persistence must not break a run', () => {
    const observability = new PromptObservability({ sink: { append: () => { throw new Error('disk on fire'); } } });
    const traceId = observability.startRun({ sessionId: 's' });
    expect(() => observability.finishRun(traceId, { isComplete: true, interrupted: false })).not.toThrow();
    expect(observability.records()).toHaveLength(1);
  });

  it('can attach and detach the sink after construction', () => {
    const sunk: string[] = [];
    const observability = new PromptObservability();
    const traceId = observability.startRun({ sessionId: 's' });
    observability.finishRun(traceId);
    observability.setSink({ append: (record) => { if (record.type === 'agent_run') sunk.push(record.traceId); } });
    const second = observability.startRun({ sessionId: 's' });
    observability.finishRun(second);
    observability.setSink(undefined);
    const third = observability.startRun({ sessionId: 's' });
    observability.finishRun(third);
    expect(sunk).toEqual([second]);
  });
});

describe('阶段 0 度量（单轮 reasoning 峰值与绿后计数）', () => {
  function reasoning(content: string): EngineEvent {
    return { type: 'ReasoningDelta', payload: { content, stateId: 's1' }, timestamp: Date.now() } as EngineEvent;
  }
  function toolStarted(id: string, args: string): EngineEvent {
    return { type: 'ToolStarted', payload: { toolName: 'execute_command', toolCallId: id, toolCallArgs: args }, timestamp: Date.now() } as EngineEvent;
  }
  function toolResult(id: string, success = true): EngineEvent {
    return { type: 'ToolResult', payload: { toolName: 'execute_command', duration: 1, toolCallId: id, result: { id, toolName: 'execute_command', success, duration: 1 } }, timestamp: Date.now() } as EngineEvent;
  }
  function yieldCtl(): EngineEvent {
    return { type: 'YieldControl', payload: { turnNumber: 1, budget: {} as never }, timestamp: Date.now() } as EngineEvent;
  }
  function runRecord(obs: PromptObservability) {
    const r = obs.records().find((x) => x.type === 'agent_run');
    if (r?.type !== 'agent_run') throw new Error('missing');
    return r;
  }

  it('单轮峰值按 YieldControl 分轮（总量 27K、峰值 5K 的 appwall 形状）', () => {
    const obs = new PromptObservability();
    const id = obs.startRun();
    obs.recordEvent(id, reasoning('x'.repeat(5_000)));
    obs.recordEvent(id, reasoning('y'.repeat(1_000)));
    obs.recordEvent(id, yieldCtl());
    obs.recordEvent(id, reasoning('z'.repeat(2_000)));
    obs.finishRun(id);
    const rec = runRecord(obs);
    expect(rec.reasoningChars).toBe(8_000);
    expect(rec.maxRoundReasoningChars).toBe(6_000);
  });

  it('从未变绿时绿后计数字段缺席（缺席≠零）', () => {
    const obs = new PromptObservability();
    const id = obs.startRun();
    obs.recordEvent(id, toolStarted('c1', JSON.stringify({ command: 'echo hi' })));
    obs.recordEvent(id, toolResult('c1'));
    obs.finishRun(id);
    expect(runRecord(obs)).not.toHaveProperty('postGreenToolCalls');
    expect(runRecord(obs)).not.toHaveProperty('maxRoundReasoningChars');
  });

  it('项目级验证变绿后继续调用才计数；管道尾巴冒充的绿不算', () => {
    const obs = new PromptObservability();
    const id = obs.startRun();
    // 管道尾巴：测试挂了退出码是 tail 的——不算绿证据
    obs.recordEvent(id, toolStarted('bad', JSON.stringify({ command: 'bun test 2>&1 | tail -5' })));
    obs.recordEvent(id, toolResult('bad'));
    expect(runRecordIds(obs)).toBeUndefined();
    // 真绿
    obs.recordEvent(id, toolStarted('g1', JSON.stringify({ command: 'bun run typecheck' })));
    obs.recordEvent(id, toolResult('g1'));
    // 绿后两发
    obs.recordEvent(id, toolStarted('p1', JSON.stringify({ command: 'bun test src/a.test.ts' })));
    obs.recordEvent(id, toolResult('p1'));
    obs.recordEvent(id, toolStarted('p2', JSON.stringify({ command: 'ls' })));
    obs.recordEvent(id, toolResult('p2'));
    obs.finishRun(id);
    expect(runRecord(obs).postGreenToolCalls).toBe(2);
  });

  function runRecordIds(obs: PromptObservability) {
    const r = obs.records().find((x) => x.type === 'agent_run');
    return r?.type === 'agent_run' ? r.postGreenToolCalls : undefined;
  }
});

describe('delegation observations (T1)', () => {
  const delegationEvent = (overrides: Record<string, unknown> = {}): EngineEvent => ({
    type: 'ToolResult',
    timestamp: Date.now(),
    payload: {
      toolName: 'researcher',
      duration: 1200,
      toolCallId: 'call-r1',
      result: {
        id: 'call-r1',
        toolName: 'researcher',
        success: true,
        duration: 1200,
        result: {
          id: 'call-r1',
          agentId: 'ag-deadbeef',
          agentName: 'researcher',
          success: true,
          output: 'findings so far'.repeat(10),
          tokensUsed: 42,
          usage: { promptTokens: 100, completionTokens: 20, cacheHitTokens: 60, cacheMissTokens: 40 },
        },
        ...overrides,
      },
    },
  } as unknown as EngineEvent);

  it('writes nothing without a predicate — pre-T1 behavior byte-identical', () => {
    const observability = new PromptObservability({}, new InMemoryPromptObservationStore());
    const run = observability.startRun();
    observability.recordEvent(run, delegationEvent());
    observability.finishRun(run);
    const record = observability.records().find((r) => r.type === 'agent_run');
    expect(record && 'delegations' in record ? record.delegations : undefined).toBeUndefined();
    expect(record && record.type === 'agent_run' ? record.toolCalls : []).toHaveLength(1);
  });

  it('lands a delegation with identity, usage split, and derived startedAt', () => {
    const observability = new PromptObservability({}, new InMemoryPromptObservationStore());
    observability.setDelegationRolePredicate((name) => name === 'researcher');
    const run = observability.startRun();
    observability.recordEvent(run, delegationEvent());
    observability.finishRun(run);
    const record = observability.records().find((r) => r.type === 'agent_run');
    expect(record && record.type === 'agent_run' ? record.delegations : undefined).toHaveLength(1);
    const delegation = record && record.type === 'agent_run' ? record.delegations![0] : undefined;
    expect(delegation?.agentId).toBe('ag-deadbeef');
    expect(delegation?.role).toBe('researcher');
    expect(delegation?.success).toBe(true);
    expect(delegation?.outputChars).toBe(150);
    expect(delegation?.usage?.cacheHitTokens).toBe(60);
    expect(delegation?.startedAt).toBeLessThanOrEqual(Date.now());
  });

  // P0-3（两柱焊点）— 子代理记忆注入的归因面：进块的条目 id 随结果上抛，
  // 贡献统计将来据此切「给子代理的记忆有没有用」。旧结果（无字段）照旧可读。
  it('carries the injected memory entry ids on the delegation observation', () => {
    const observability = new PromptObservability({}, new InMemoryPromptObservationStore());
    observability.setDelegationRolePredicate(() => true);
    const run = observability.startRun();
    observability.recordEvent(run, delegationEvent({
      result: { agentId: 'ag-deadbeef', memoryInjected: ['p1', 'p2'] },
    }));
    observability.finishRun(run);
    const record = observability.records().find((r) => r.type === 'agent_run');
    const delegation = record && record.type === 'agent_run' ? record.delegations![0] : undefined;
    expect(delegation?.memoryInjected).toEqual(['p1', 'p2']);
    // 无注入 = 字段缺席（与 usage 同款可选语义，不冒充空数组）。
    const bareObservability = new PromptObservability({}, new InMemoryPromptObservationStore());
    bareObservability.setDelegationRolePredicate(() => true);
    const bareRun = bareObservability.startRun();
    bareObservability.recordEvent(bareRun, delegationEvent());
    bareObservability.finishRun(bareRun);
    const bare = bareObservability.records().find((r) => r.type === 'agent_run');
    expect(bare && bare.type === 'agent_run' ? bare.delegations![0].memoryInjected : 'present').toBeUndefined();
  });

  it('records the failure path with an error kind and no output size', () => {    const observability = new PromptObservability({}, new InMemoryPromptObservationStore());
    observability.setDelegationRolePredicate(() => true);
    const run = observability.startRun();
    observability.recordEvent(run, delegationEvent({ success: false, result: { agentId: 'ag-failed1' }, error: 'Connection reset while fetching' }));
    observability.finishRun(run);
    const record = observability.records().find((r) => r.type === 'agent_run');
    const delegation = record && record.type === 'agent_run' ? record.delegations![0] : undefined;
    expect(delegation?.success).toBe(false);
    expect(delegation?.agentId).toBe('ag-failed1');
    expect(delegation?.errorKind).toBe('network');
    expect(delegation?.outputChars).toBeUndefined();
    expect(delegation?.usage).toBeUndefined();
  });

  it('keeps a stable fallback id when the result carries no agentId', () => {
    const observability = new PromptObservability({}, new InMemoryPromptObservationStore());
    observability.setDelegationRolePredicate(() => true);
    const run = observability.startRun();
    observability.recordEvent(run, delegationEvent({ result: 'plain string result' }));
    observability.finishRun(run);
    const record = observability.records().find((r) => r.type === 'agent_run');
    const delegation = record && record.type === 'agent_run' ? record.delegations![0] : undefined;
    expect(delegation?.agentId).toMatch(/^ag-unknown-[0-9a-f]{8}$/);
  });

  it('parser keeps pre-T1 records (no delegations field) readable', () => {
    const jsonl = JSON.stringify({ type: 'agent_run', traceId: 'old', startedAt: 1, eventCounts: {}, toolCalls: [], reasoningChars: 0, outputChars: 0 });
    const parsed = parsePromptObservations(jsonl);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.type === 'agent_run' ? parsed[0]!.delegations : undefined).toBeUndefined();
  });
});

describe('parsePromptObservations (E4.2 shared reader)', () => {
  it('keeps only readable run/assembly lines and skips garbage', () => {
    const jsonl = [
      JSON.stringify({ type: 'agent_run', traceId: 'a', startedAt: 1, eventCounts: {}, toolCalls: [], reasoningChars: 0, outputChars: 0 }),
      '{not-json}',
      '',
      JSON.stringify({ type: 'prompt_assembly', traceId: 'b', timestamp: 2 }),
      JSON.stringify({ type: 'something_else', traceId: 'c' }),
    ].join('\n');
    expect(parsePromptObservations(jsonl).filter((record) => record.type !== 'advice_applied' && record.type !== 'transport_status').map((record) => record.traceId)).toEqual(['a', 'b']);
  });

  it('reads advice_applied records through (13.1) and still skips unknown types', () => {
    const jsonl = [
      JSON.stringify({ type: 'advice_applied', appliedAt: 10, kind: 'skill-gate', target: 'researcher', detail: 'web-research', evidence: { delegations: 4, failures: 3, failureRate: 75 } }),
      JSON.stringify({ type: 'advice_applied', appliedAt: 20, kind: 'tool-note', target: 'web_fetch' }),
      JSON.stringify({ type: 'advice_applied_noth', appliedAt: 30 }),
    ].join('\n');
    const parsed = parsePromptObservations(jsonl);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ type: 'advice_applied', kind: 'skill-gate', target: 'researcher', detail: 'web-research' });
    expect(parsed[1]).toMatchObject({ type: 'advice_applied', kind: 'tool-note', target: 'web_fetch' });
  });

  it('returns nothing for an empty dump', () => {
    expect(parsePromptObservations('')).toEqual([]);
    expect(parsePromptObservations('\n\n')).toEqual([]);
  });

  it('reads transport_status shadow lines through (2026-10-21 首字取证)', () => {
    // TransportStatus 刻意不进会话账本（UI-only），影子落 observations——
    // 31.5s 首字判例的事后定责线：retrying→failover→connected 时间线可读。
    const jsonl = [
      JSON.stringify({ type: 'transport_status', at: 100, stage: 'retrying', attempt: 1, maxAttempts: 3, waitMs: 2000, sessionId: 's1' }),
      JSON.stringify({ type: 'transport_status', at: 4000, stage: 'failover' }),
      JSON.stringify({ type: 'transport_status', at: 5200, stage: 'connected' }),
      JSON.stringify({ type: 'transport_status_typo', at: 6000 }),
    ].join('\n');
    const parsed = parsePromptObservations(jsonl);
    expect(parsed).toHaveLength(3);
    expect(parsed.map((r) => (r as { stage?: string }).stage)).toEqual(['retrying', 'failover', 'connected']);
  });
});
