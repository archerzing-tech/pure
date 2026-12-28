// src/adapter/rust/__tests__/RustLLMAdapter.test.ts

import { describe, it, expect } from 'bun:test';
import { RustLLMAdapter, type RustLLMDeps } from '../RustLLMAdapter';
import type { LLMChunk, Message, ToolDefinition } from '../../../shared/types';

// ── Mock Tauri primitives ──

class MockChannel<T = unknown> {
  onmessage: ((message: T) => void) | null = null;
  closed = false;
  send(message: T) {
    this.onmessage?.(message);
  }
  close() {
    this.closed = true;
  }
}

interface MockInvokeScript {
  /** Simulated SSE deltas to push through the channel before resolving. */
  deltas?: string[];
  /** Final resolved value (the accumulated result from Rust). */
  result?: unknown;
  /** Simulated invoke rejection. */
  error?: string;
}

function makeDeps(script: MockInvokeScript): { deps: RustLLMDeps; lastArgs: () => any } {
  let lastArgs: any = null;
  const invoke = async (cmd: string, args: any) => {
    expect(cmd).toBe('chat_stream');
    lastArgs = args;
    const channel = args.onChunk as MockChannel<string>;
    for (const delta of script.deltas ?? []) {
      channel.send(delta);
    }
    if (script.error) throw new Error(script.error);
    return script.result;
  };
  return {
    deps: { invoke, Channel: MockChannel as unknown as RustLLMDeps['Channel'] },
    lastArgs: () => lastArgs,
  };
}

const TOOL: ToolDefinition = {
  name: 'read_file',
  description: 'Read a file',
  input_schema: { type: 'object', properties: { path: { type: 'string' } } },
};

const MSGS: Message[] = [{ role: 'user', content: 'hi' }];

describe('RustLLMAdapter', () => {
  it('streams content deltas and emits a final done chunk with tool calls', async () => {
    const { deps, lastArgs } = makeDeps({
      deltas: [
        JSON.stringify({ type: 'delta', content: 'Hel' }),
        JSON.stringify({ type: 'delta', content: 'lo' }),
      ],
      result: {
        text: 'Hello',
        toolCalls: [{ id: 'c1', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }],
      },
    });

    const adapter = new RustLLMAdapter(
      { provider: 'deepseek-openai', model: 'deepseek-v4-flash', baseURL: 'https://api.deepseek.com' },
      deps,
    );

    const chunks: string[] = [];
    let done: { content: string; toolCalls: any[] } | null = null;
    for await (const chunk of adapter.stream(MSGS, [TOOL])) {
      if (chunk.type === 'content') chunks.push(chunk.content);
      if (chunk.type === 'done') done = { content: chunk.content, toolCalls: chunk.toolCalls };
    }

    expect(chunks).toEqual(['Hel', 'lo']);
    expect(done).not.toBeNull();
    expect(done!.content).toBe('Hello');
    expect(done!.toolCalls).toHaveLength(1);
    expect(done!.toolCalls[0].function.name).toBe('read_file');

    // The API key must never leave the WebView.
    const args = lastArgs();
    expect(args.args.apiKey).toBe('');
    expect(args.args.messages[0]).toEqual({ role: 'user', content: 'hi' });
    expect(args.args.tools[0].type).toBe('function');
    expect(args.args.baseUrl).toBe('https://api.deepseek.com');
  });

  it('模型侧按轮思考上限写入 extraBody；端点拒收 reasoning_effort 时撤参且报告不可用', async () => {
    const { deps, lastArgs } = makeDeps({ result: { text: 'ok', toolCalls: [] } });
    const adapter = new RustLLMAdapter({
      provider: 'workbuddy',
      model: 'hy4.1-flash-free',
      baseURL: 'https://rust-bridge.local/v1',
    }, deps);
    adapter.setReasoningCeiling?.('low');
    expect(adapter.reasoningControlAvailable?.()).toBe(true);
    for await (const _ of adapter.stream(MSGS, [])) { /* drain */ }
    expect(lastArgs().args.extraBody).toEqual({ reasoning_effort: 'low' });

    // 显式 off 不发送任何推理参数。
    const offDeps = makeDeps({ result: { text: 'ok', toolCalls: [] } });
    const off = new RustLLMAdapter({
      provider: 'workbuddy',
      model: 'hy4.1-off',
      baseURL: 'https://rust-bridge-off.local/v1',
      reasoningBaseEffort: 'off',
    }, offDeps.deps);
    off.setReasoningCeiling?.('low');
    for await (const _ of off.stream(MSGS, [])) { /* drain */ }
    expect(offDeps.lastArgs().args.extraBody).toBeUndefined();
    expect(off.reasoningControlAvailable?.()).toBe(true);

    // 端点 400 拒收 reasoning_effort：撤参原地重试一次，之后不可用。
    let attempts = 0;
    let lastRetryArgs: any = null;
    const rejectingDeps: RustLLMDeps = {
      invoke: async (_cmd: string, args: any) => {
        attempts += 1;
        lastRetryArgs = args;
        if (attempts === 1) throw new Error('400 Bad Request: unknown parameter reasoning_effort');
        return { text: 'ok', toolCalls: [] };
      },
      Channel: MockChannel as unknown as RustLLMDeps['Channel'],
    };
    const rejecting = new RustLLMAdapter({
      provider: 'workbuddy',
      model: 'hy4.1-reject',
      baseURL: 'https://rust-bridge-reject.local/v1',
    }, rejectingDeps);
    rejecting.setReasoningCeiling?.('low');
    for await (const _ of rejecting.stream(MSGS, [])) { /* drain */ }
    expect(attempts).toBe(2);
    expect(lastRetryArgs.args.extraBody).toBeUndefined();
    expect(rejecting.reasoningControlAvailable?.()).toBe(false);
  });

  it('passes journalSessionId to chat_stream for crash salvage', async () => {
    const { deps, lastArgs } = makeDeps({ result: { text: 'ok', toolCalls: [] } });
    const adapter = new RustLLMAdapter({
      provider: 'deepseek-openai',
      model: 'deepseek-v4-flash',
      journalSessionId: 'session_1700000000000_1',
    }, deps);
    for await (const _chunk of adapter.stream(MSGS, [])) { /* drain */ }
    expect(lastArgs().args.journalSessionId).toBe('session_1700000000000_1');
  });

  it('passes proxy settings and provider identity to Rust without sending the API key', async () => {
    const { deps, lastArgs } = makeDeps({ result: { text: 'ok', toolCalls: [] } });
    const adapter = new RustLLMAdapter({
      provider: 'ollama',
      model: 'qwen2.5-coder:7b',
      proxyUrl: 'socks5://127.0.0.1:1080',
      proxyBypassProviders: ['ollama'],
    }, deps);
    for await (const _chunk of adapter.stream(MSGS, [])) { /* drain */ }
    expect(lastArgs().args.provider).toBe('ollama');
    expect(lastArgs().args.proxyUrl).toBe('socks5://127.0.0.1:1080');
    expect(lastArgs().args.proxyBypassProviders).toEqual(['ollama']);
    expect(lastArgs().args.proxyBypassModels).toBeUndefined();
    expect(lastArgs().args.apiKey).toBe('');
    // 没配置 journal 的调用（设置页预览等）不能凭空带上会话 id。
    expect(lastArgs().args.journalSessionId).toBeUndefined();
  });

  it('streams reasoning deltas as reasoning chunks, separate from content', async () => {
    const { deps } = makeDeps({
      deltas: [
        JSON.stringify({ type: 'reasoning', content: 'Let me think about this.' }),
        JSON.stringify({ type: 'delta', content: 'Answer here.' }),
      ],
      result: { text: 'Answer here.', toolCalls: [] },
    });

    const adapter = new RustLLMAdapter(
      { provider: 'deepseek-openai', model: 'deepseek-v4-flash', baseURL: 'https://api.deepseek.com' },
      deps,
    );

    const contents: string[] = [];
    const reasoning: string[] = [];
    for await (const chunk of adapter.stream(MSGS, [])) {
      if (chunk.type === 'content') contents.push(chunk.content);
      if (chunk.type === 'reasoning') reasoning.push(chunk.content);
    }

    expect(reasoning).toEqual(['Let me think about this.']);
    expect(contents).toEqual(['Answer here.']);
  });

  it('forwards tool_call_delta payloads as tool_call_delta chunks', async () => {
    const { deps } = makeDeps({
      deltas: [
        JSON.stringify({ type: 'tool_call_delta', index: 0, name: 'write_file', arguments: '{"path":' }),
        JSON.stringify({ type: 'tool_call_delta', index: 0, name: 'write_file', arguments: '{"path":"snake.html","content":"<html>' }),
      ],
      result: { text: '', toolCalls: [{ id: 'c1', function: { name: 'write_file', arguments: '{"path":"snake.html","content":"<html></html>"}' } }] },
    });

    const adapter = new RustLLMAdapter(
      { provider: 'deepseek-openai', model: 'deepseek-v4-flash' },
      deps,
    );

    const deltas: string[] = [];
    for await (const chunk of adapter.stream(MSGS, [])) {
      if (chunk.type === 'tool_call_delta') {
        deltas.push(`${chunk.name ?? ''}:${chunk.arguments ?? ''}`);
      }
    }

    expect(deltas).toEqual([
      'write_file:{"path":',
      'write_file:{"path":"snake.html","content":"<html>',
    ]);
  });

  it('forwards wire status payloads as status chunks (unknown stages dropped)', async () => {
    const { deps } = makeDeps({
      deltas: [
        JSON.stringify({ type: 'status', stage: 'retrying', attempt: 1, maxAttempts: 3, waitMs: 800 }),
        JSON.stringify({ type: 'status', stage: 'connected', attempt: 2, maxAttempts: 3, waitMs: 0 }),
        // Malformed/garbage stages must be dropped, not guessed at.
        JSON.stringify({ type: 'status', stage: 'warp-drive' }),
        JSON.stringify({ type: 'status' }),
        JSON.stringify({ type: 'delta', content: 'ok' }),
      ],
      result: { text: 'ok', toolCalls: [] },
    });

    const adapter = new RustLLMAdapter(
      { provider: 'deepseek-openai', model: 'm' },
      deps,
    );

    const statuses: any[] = [];
    const contents: string[] = [];
    for await (const chunk of adapter.stream(MSGS, [])) {
      if (chunk.type === 'status') statuses.push(chunk);
      if (chunk.type === 'content') contents.push(chunk.content);
    }
    expect(statuses).toEqual([
      { type: 'status', stage: 'retrying', attempt: 1, maxAttempts: 3, waitMs: 800 },
      { type: 'status', stage: 'connected', attempt: 2, maxAttempts: 3, waitMs: 0 },
    ]);
    expect(contents).toEqual(['ok']);
  });

  it('fires onPrimaryFailure on failover (and only there) even though the rescued request resolves ok', async () => {
    // 2026-10-29 判例：Rust 内部换路救场时 invoke 正常 resolve，catch 不触发
    // ——「首选路失败」只能从 failover 状态事件落学习表，否则表永远空，
    // 每个会话第一个请求重新首选死掉的代理端口。
    const { deps } = makeDeps({
      deltas: [
        JSON.stringify({ type: 'status', stage: 'retrying', attempt: 1 }),
        JSON.stringify({ type: 'status', stage: 'failover' }),
        JSON.stringify({ type: 'delta', content: 'ok' }),
      ],
      result: { text: 'ok', toolCalls: [], netRoute: 'direct', headersMs: 800 },
    });

    const failures: number[] = [];
    const outcomes: any[] = [];
    const adapter = new RustLLMAdapter(
      { provider: 'glm', model: 'glm-5.3-flash', proxyUrl: 'http://127.0.0.1:7897', onPrimaryFailure: () => failures.push(1), onNetOutcome: (o) => outcomes.push(o) },
      deps,
    );
    for await (const _ of adapter.stream(MSGS, [])) { /* drain */ }
    expect(failures).toHaveLength(1);
    // Rescued turn still reports the route that SERVED it (fallback direct).
    expect(outcomes).toEqual([{ route: 'direct', ok: true, headersMs: 800 }]);
  });

  it('passes provider extraBody through to the request args', async () => {
    const { deps, lastArgs } = makeDeps({ deltas: [JSON.stringify({ type: 'delta', content: 'ok' })], result: { text: 'ok', toolCalls: [] } });
    const adapter = new RustLLMAdapter(
      { provider: 'glm', model: 'glm-5.2', extraBody: { tool_stream: true } },
      deps,
    );
    const out: string[] = [];
    for await (const chunk of adapter.stream(MSGS, [])) {
      if (chunk.type === 'content') out.push(chunk.content);
    }
    expect(out).toEqual(['ok']);
    expect(lastArgs().args.extraBody).toEqual({ tool_stream: true });
  });

  it('stops without emitting done when aborted mid-stream', async () => {
    const { deps } = makeDeps({
      deltas: [JSON.stringify({ type: 'delta', content: 'partial' })],
      result: { text: 'partial', toolCalls: [] },
    });
    const adapter = new RustLLMAdapter(
      { provider: 'deepseek-openai', model: 'm' },
      deps,
    );

    const controller = new AbortController();
    const received: string[] = [];
    const iterator = adapter.stream(MSGS, [], controller.signal)[Symbol.asyncIterator]();

    const first = await iterator.next();
    const chunk = first.value as Extract<LLMChunk, { type: 'content' }>;
    expect(chunk.type).toBe('content');
    received.push(chunk.content);

    controller.abort();
    const second = await iterator.next();
    expect(second.done).toBe(true);
    expect(received).toEqual(['partial']);
  });

  it('rethrows invoke errors (e.g. HTTP 401) to the caller', async () => {
    const { deps } = makeDeps({ error: '401 Unauthorized: invalid key' });
    const adapter = new RustLLMAdapter(
      { provider: 'deepseek-openai', model: 'm' },
      deps,
    );

    let caught: Error | null = null;
    try {
      for await (const _ of adapter.stream(MSGS, [])) { /* drain */ }
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).not.toBeNull();
    expect(caught!.message).toContain('401 Unauthorized');
  });

  // ── Connection-pool self-heal: network-class failures drop the cached pool ──

  /** Mock that records EVERY invoked command (the default above asserts
   *  chat_stream only, which would reject the fire-and-forget reset call). */
  function makeRecordingDeps(error: string): { deps: RustLLMDeps; commands: () => string[] } {
    const invoked: string[] = [];
    const invoke = async (cmd: string, args: any) => {
      invoked.push(cmd);
      if (cmd === 'chat_stream') {
        const channel = args.onChunk as MockChannel<string>;
        channel.send(JSON.stringify({ type: 'delta', content: 'x' }));
        throw new Error(error);
      }
      return null;
    };
    return {
      deps: { invoke, Channel: MockChannel as unknown as RustLLMDeps['Channel'] },
      commands: () => invoked,
    };
  }

  it('network-class stream failure asks Rust to reset the LLM client pool', async () => {
    const { deps, commands } = makeRecordingDeps('error sending request: connection reset by peer');
    const adapter = new RustLLMAdapter({ provider: 'deepseek-openai', model: 'm' }, deps);
    await expect(async () => {
      for await (const _ of adapter.stream(MSGS, [])) { /* drain */ }
    }).toThrow(/connection reset/);
    expect(commands()).toContain('reset_llm_stream_clients');
  });

  it('provider rejections (401) do NOT touch the client pool', async () => {
    const { deps, commands } = makeRecordingDeps('401 Unauthorized: invalid key');
    const adapter = new RustLLMAdapter({ provider: 'deepseek-openai', model: 'm' }, deps);
    await expect(async () => {
      for await (const _ of adapter.stream(MSGS, [])) { /* drain */ }
    }).toThrow(/401/);
    expect(commands()).not.toContain('reset_llm_stream_clients');
  });

  it('cancelled streams neither reset the pool nor report net outcome', async () => {
    const { deps, commands } = makeRecordingDeps('cancelled');
    const adapter = new RustLLMAdapter({ provider: 'deepseek-openai', model: 'm' }, deps);
    await expect(async () => {
      for await (const _ of adapter.stream(MSGS, [])) { /* drain */ }
    }).toThrow(/cancelled/);
    expect(commands()).not.toContain('reset_llm_stream_clients');
  });

  it('complete() accumulates the final response and usage frames', async () => {
    const { deps } = makeDeps({
      deltas: [
        JSON.stringify({ type: 'delta', content: 'answer' }),
        JSON.stringify({ type: 'usage', usage: { prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 60 } }),
        JSON.stringify({ type: 'usage', usage: { completion_tokens: 5 } }),
      ],
      result: { text: 'answer', toolCalls: [{ id: 'c1', function: { name: 'write_file', arguments: '{}' } }] },
    });
    const adapter = new RustLLMAdapter(
      { provider: 'deepseek-openai', model: 'm' },
      deps,
    );
    const res = await adapter.complete(MSGS, []);
    expect(res.content).toBe('answer');
    expect(res.toolCalls).toHaveLength(1);
    expect(res.usage).toMatchObject({ promptTokens: 100, cacheHitTokens: 60 });
    expect((res.usage?.completionTokens ?? 0)).toBeGreaterThan(0);
  });

  it('aborting the stream fires cancel_chat_stream with the same request id', async () => {
    const invokeCalls: Array<{ cmd: string; args: any }> = [];
    // chat_stream never resolves in this test; only cancel_chat_stream does.
    const never = new Promise<unknown>(() => {});
    const deps = {
      invoke: async (cmd: string, args: any) => {
        invokeCalls.push({ cmd, args });
        if (cmd === 'cancel_chat_stream') return true;
        return never;
      },
      Channel: MockChannel as unknown as RustLLMDeps['Channel'],
    };
    const adapter = new RustLLMAdapter(
      { provider: 'deepseek-openai', model: 'deepseek-v4-flash' },
      deps,
    );

    const ac = new AbortController();
    const gen = adapter.stream(MSGS, [], ac.signal);

    // Async generators are lazy — kick the body with a first next() (it
    // suspends at `await this.getDeps()` before invoking chat_stream, hence
    // the microtask flush), then keep the returned promise for draining below
    // so the stream is never double-awaited.
    const first = gen.next();
    await new Promise((r) => setTimeout(r, 0));

    // chat_stream is invoked with a fresh request id (nested under the outer
    // { args, onChunk } invoke payload, unlike cancel_chat_stream's flat args).
    const startArgs = invokeCalls.find(c => c.cmd === 'chat_stream')!.args;
    expect(startArgs.args.requestId).toBeTruthy();

    // Abort → the handler must tell Rust to cancel THE SAME stream.
    ac.abort();
    const cancel = invokeCalls.find(c => c.cmd === 'cancel_chat_stream');
    expect(cancel?.args.requestId).toBe(startArgs.args.requestId);

    // The generator ends without emitting a synthetic `done`.
    const types: string[] = [];
    const firstResult = await first;
    if (!firstResult.done) types.push(firstResult.value.type);
    for await (const c of gen) types.push(c.type);
    expect(types).not.toContain('done');
  });

  // 参数拒绝自愈（2026-11-18 DeepSeek V4.1 真机 400 判例）：第一次 chat_stream
  // 被端点 400 拒收 reasoning_effort → 撤参原地重试一次，回合不中断。
  it('retries once without the rejected extraBody key on a param-rejection 400', async () => {
    const DEEPSEEK_400 = '400 Bad Request: {"error":{"message":"DeepSeek V4.1 reasoning_effort must be low, high, xhigh, max, or an integer within [1, 100] in chat_template_kwargs"}}';
    const chatCalls: any[] = [];
    let call = 0;
    const deps: RustLLMDeps = {
      invoke: async (cmd: string, args: any) => {
        if (cmd !== 'chat_stream') return true;
        call++;
        chatCalls.push(args);
        if (call === 1) throw new Error(DEEPSEEK_400);
        return { text: 'ok', toolCalls: [] };
      },
      Channel: MockChannel as unknown as RustLLMDeps['Channel'],
    };
    const adapter = new RustLLMAdapter(
      {
        provider: 'deepseek-openai',
        model: 'deepseek-v4.1',
        extraBody: { reasoning_effort: 'medium', tool_stream: true },
      },
      deps,
    );

    const chunks: LLMChunk[] = [];
    for await (const c of adapter.stream(MSGS, [])) chunks.push(c);
    const done = chunks.find((c) => c.type === 'done');
    expect(done && (done as { content: string }).content).toBe('ok');
    // 两次请求；第二次的 extraBody 撤掉了被拒的键、保留了没被拒的。
    expect(call).toBe(2);
    expect(chatCalls[0].args.extraBody).toEqual({ reasoning_effort: 'medium', tool_stream: true });
    expect(chatCalls[1].args.extraBody).toEqual({ tool_stream: true });
  });

  it('does NOT retry when payloads were already streamed before the error', async () => {
    let call = 0;
    const deps: RustLLMDeps = {
      invoke: async (cmd: string, args: any) => {
        if (cmd !== 'chat_stream') return true;
        call++;
        const channel = args.onChunk as MockChannel<string>;
        channel.send(JSON.stringify({ type: 'delta', content: 'partial' }));
        throw new Error('400 Bad Request: {"error":{"message":"reasoning_effort must be low"}}');
      },
      Channel: MockChannel as unknown as RustLLMDeps['Channel'],
    };
    const adapter = new RustLLMAdapter(
      { provider: 'x', model: 'm', extraBody: { reasoning_effort: 'medium' } },
      deps,
    );

    const chunks: LLMChunk[] = [];
    let threw = false;
    try {
      for await (const c of adapter.stream(MSGS, [])) chunks.push(c);
    } catch {
      threw = true;
    }
    // 已有内容吐给消费者，重发会造成重复输出——原样上抛，不重试。
    expect(threw).toBe(true);
    expect(call).toBe(1);
    expect(chunks.some((c) => c.type === 'content')).toBe(true);
  });
});
