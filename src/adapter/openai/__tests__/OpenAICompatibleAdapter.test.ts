// src/adapter/openai/__tests__/OpenAICompatibleAdapter.test.ts
// Provider factory functions honor a per-provider endpoint override (CLI
// providerOverrides, synced from the GUI's Settings → LLM → 连接设置).

import { describe, it, expect, beforeEach } from 'bun:test';
import { createDeepSeekAdapter, createQwenAdapter, createGLMAdapter, OpenAICompatibleAdapter } from '../OpenAICompatibleAdapter';
import { resetParamHealForTests } from '../../../shared/paramRejectionHeal';
import type { Message, ToolDefinition } from '../../../shared/types';

beforeEach(() => resetParamHealForTests());

/** Read the base URL the OpenAI SDK client actually holds. */
function clientBaseURL(adapter: { client: { baseURL: string } }): string {
  return adapter.client.baseURL;
}

describe('provider adapter factories — endpoint overrides', () => {
  it('createDeepSeekAdapter defaults to the official endpoint and honors an override', () => {
    expect(clientBaseURL(createDeepSeekAdapter('sk-1', 'deepseek-v4-flash') as never))
      .toBe('https://api.deepseek.com');
    expect(clientBaseURL(createDeepSeekAdapter('sk-1', 'deepseek-v4-flash', 'https://gateway.example.com/v1') as never))
      .toBe('https://gateway.example.com/v1');
  });

  it('createQwenAdapter defaults to the workspace deployment and honors an override without a workspace', () => {
    expect(clientBaseURL(createQwenAdapter('sk-1', 'ws-123', 'qwen3-coder-next') as never))
      .toBe('https://ws-123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1');
    expect(clientBaseURL(createQwenAdapter('sk-1', '', 'qwen3-coder-next', 'https://dashscope.aliyuncs.com/compatible-mode/v1') as never))
      .toBe('https://dashscope.aliyuncs.com/compatible-mode/v1');
  });

  it('createGLMAdapter defaults to the z.ai endpoint and honors an override', () => {
    expect(clientBaseURL(createGLMAdapter('sk-1') as never))
      .toBe('https://api.z.ai/api/coding/paas/v4');
    expect(clientBaseURL(createGLMAdapter('sk-1', 'glm-5.3-flash', 'https://open.bigmodel.cn/api/paas/v4') as never))
      .toBe('https://open.bigmodel.cn/api/paas/v4');
  });
});

// ── 参数拒绝自愈（2026-11-18 DeepSeek V4.1 真机 400 判例）─────────────────

describe('OpenAICompatibleAdapter param-rejection heal', () => {
  const MSGS: Message[] = [{ role: 'user', content: 'hi' }];
  const TOOLS: ToolDefinition[] = [];
  const DEEPSEEK_400 = '400 Bad Request: {"error":{"message":"DeepSeek V4.1 reasoning_effort must be low, high, xhigh, max, or an integer within [1, 100] in chat_template_kwargs"}}';

  function adapterWithScript(script: Array<{ ok: boolean; params?: unknown; stream?: boolean }>) {
    const adapter = new OpenAICompatibleAdapter({
      baseURL: 'https://api.deepseek.com/v1',
      apiKey: 'sk-test',
      model: 'deepseek-v4.1',
      extraBody: { reasoning_effort: 'medium', tool_stream: true },
    });
    const calls: unknown[] = [];
    let step = 0;
    (adapter as unknown as { client: unknown }).client = {
      chat: {
        completions: {
          create: async (params: unknown) => {
            calls.push(params);
            const entry = script[Math.min(step, script.length - 1)];
            step++;
            if (!entry.ok) throw new Error(DEEPSEEK_400);
            if (entry.stream) {
              return (async function* () {
                yield { choices: [{ delta: { content: 'ok' } }] };
                yield { choices: [{}], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
              })();
            }
            return {
              choices: [{ message: { content: 'ok', tool_calls: [] } }],
              usage: { prompt_tokens: 120, completion_tokens: 34, prompt_cache_hit_tokens: 90, prompt_cache_miss_tokens: 30 },
            };
          },
        },
      },
    };
    return { adapter: adapter as OpenAICompatibleAdapter, calls };
  }

  it('stream: 400 拒参后撤参原地重试一次，回合不中断', async () => {
    const { adapter, calls } = adapterWithScript([{ ok: false }, { ok: true, stream: true }]);
    const chunks = [];
    for await (const c of adapter.stream(MSGS, TOOLS)) chunks.push(c);
    expect(chunks.some((c) => c.type === 'content' && c.content === 'ok')).toBe(true);
    expect(calls.length).toBe(2);
    expect(calls[0]).toMatchObject({ reasoning_effort: 'medium', tool_stream: true });
    // 重试请求撤掉了被拒的键、保留了没被拒的。
    expect(calls[1]).toMatchObject({ tool_stream: true });
    expect((calls[1] as Record<string, unknown>).reasoning_effort).toBeUndefined();
  });

  it('complete: 同一条自愈路径覆盖非流式调用', async () => {
    const { adapter, calls } = adapterWithScript([{ ok: false }, { ok: true }]);
    const res = await adapter.complete(MSGS, TOOLS);
    expect(res.content).toBe('ok');
    // complete() 也要回报 usage：反思/旁答的独立记账靠它。
    expect(res.usage).toEqual({ promptTokens: 120, completionTokens: 34, cacheHitTokens: 90, cacheMissTokens: 30 });
    expect(calls.length).toBe(2);
    expect((calls[1] as Record<string, unknown>).reasoning_effort).toBeUndefined();
  });

  it('撤参后本进程后续请求不再带该键（sticky 记账）', async () => {
    const { adapter, calls } = adapterWithScript([{ ok: false }, { ok: true, stream: true }, { ok: true, stream: true }]);
    for await (const _ of adapter.stream(MSGS, TOOLS)) { void _; }
    for await (const _ of adapter.stream(MSGS, TOOLS)) { void _; }
    expect(calls.length).toBe(3);
    // 第二次 stream 的首个请求直接就是撤参后的形状——无需再吃一个 400。
    expect(calls[2]).toMatchObject({ tool_stream: true });
    expect((calls[2] as Record<string, unknown>).reasoning_effort).toBeUndefined();
  });

  it('模型侧按轮思考上限只降不升：未命中名单也发 low，显式关闭不加回，端点拒收后回落', async () => {
    const mk = (model: string, baseURL: string, opts: { extraBody?: Record<string, unknown>; reasoningBaseEffort?: 'off' | 'low' | 'medium' | 'high' } = {}) => {
      const adapter = new OpenAICompatibleAdapter({ baseURL, apiKey: 'sk', model, ...opts });
      const calls: Array<Record<string, unknown>> = [];
      let rejectNext = false;
      (adapter as unknown as { client: unknown }).client = {
        chat: {
          completions: {
            create: async (params: unknown) => {
              calls.push(params as Record<string, unknown>);
              if (rejectNext) {
                rejectNext = false;
                throw new Error('400 Bad Request: unknown parameter reasoning_effort');
              }
              return (async function* () {
                yield { choices: [{ delta: { content: 'ok' } }] };
              })();
            },
          },
        },
      };
      return { adapter, calls, rejectNext: () => { rejectNext = true; } };
    };
    const drain = async (adapter: OpenAICompatibleAdapter) => {
      for await (const _ of adapter.stream(MSGS, TOOLS)) { void _; }
    };

    // 未命中名单（WorkBuddy hy4.1-flash-free 判例）：动态上限仍发 low。
    const unlisted = mk('hy4.1-flash-free', 'https://bridge-unlisted.local/v1');
    expect(unlisted.adapter.reasoningControlAvailable?.()).toBe(false);
    unlisted.adapter.setReasoningCeiling?.('low');
    expect(unlisted.adapter.reasoningControlAvailable?.()).toBe(true);
    await drain(unlisted.adapter);
    expect(unlisted.calls[0]!.reasoning_effort).toBe('low');

    // 基础 high + 上限 low → low；上限 medium 不会把基础 low 抬高。
    const highBase = mk('model-high', 'https://bridge-high.local/v1', { reasoningBaseEffort: 'high' });
    highBase.adapter.setReasoningCeiling?.('medium');
    await drain(highBase.adapter);
    expect(highBase.calls[0]!.reasoning_effort).toBe('medium');
    highBase.adapter.setReasoningCeiling?.('low');
    await drain(highBase.adapter);
    expect(highBase.calls[1]!.reasoning_effort).toBe('low');
    const lowBase = mk('model-low', 'https://bridge-low.local/v1', { reasoningBaseEffort: 'low' });
    lowBase.adapter.setReasoningCeiling?.('high');
    await drain(lowBase.adapter);
    expect(lowBase.calls[0]!.reasoning_effort).toBe('low');

    // 用户显式 off：动态上限不加回。
    const off = mk('model-off', 'https://bridge-off.local/v1', { reasoningBaseEffort: 'off' });
    off.adapter.setReasoningCeiling?.('low');
    await drain(off.adapter);
    expect(off.calls[0]!.reasoning_effort).toBeUndefined();

    // DeepSeek V4.1 词表只有 low/high：medium 上限要落 low，不发非法的 medium。
    const ds = mk('deepseek-v4.1', 'https://bridge-ds.local/v1', { reasoningBaseEffort: 'high' });
    ds.adapter.setReasoningCeiling?.('medium');
    await drain(ds.adapter);
    expect(ds.calls[0]!.reasoning_effort).toBe('low');

    // 端点 400 拒收 reasoning_effort：撤参原地重试且之后模型侧控制不可用。
    const rejecting = mk('hy4.1-reject', 'https://bridge-reject.local/v1');
    rejecting.adapter.setReasoningCeiling?.('low');
    rejecting.rejectNext();
    await drain(rejecting.adapter);
    expect(rejecting.calls.length).toBe(2);
    expect(rejecting.calls[0]!.reasoning_effort).toBe('low');
    expect(rejecting.calls[1]!.reasoning_effort).toBeUndefined();
    expect(rejecting.adapter.reasoningControlAvailable?.()).toBe(false);
    await drain(rejecting.adapter);
    expect(rejecting.calls[2]!.reasoning_effort).toBeUndefined();
  });

  it('非参数类 400（网络/凭证）不触发撤参重试', async () => {
    const adapter = new OpenAICompatibleAdapter({
      baseURL: 'https://api.deepseek.com/v1', apiKey: 'sk', model: 'm',
      extraBody: { reasoning_effort: 'medium' },
    });
    let calls = 0;
    (adapter as unknown as { client: unknown }).client = {
      chat: { completions: { create: async () => { calls++; throw new Error('401 Unauthorized: invalid api key'); } } },
    };
    let threw = false;
    try {
      await adapter.complete(MSGS, TOOLS);
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(calls).toBe(1);
  });
});

describe('OpenAICompatibleAdapter stream truncation signal', () => {
  const MSGS: Message[] = [{ role: 'user', content: 'write a file' }];
  const TOOLS: ToolDefinition[] = [];

  function mockStream(chunks: unknown[]): OpenAICompatibleAdapter {
    const adapter = new OpenAICompatibleAdapter({ baseURL: 'https://x.local/v1', apiKey: 'sk', model: 'm' });
    (adapter as unknown as { client: unknown }).client = {
      chat: {
        completions: {
          create: async () => (async function* () { for (const c of chunks) yield c; })(),
        },
      },
    };
    return adapter;
  }

  async function drain(adapter: OpenAICompatibleAdapter) {
    const out = [];
    for await (const c of adapter.stream(MSGS, TOOLS)) out.push(c);
    return out;
  }

  it('marks done.truncated when finish_reason=length cuts a tool call mid-JSON', async () => {
    const adapter = mockStream([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'write_file', arguments: '{"path":"a.txt","content":"hi' } }] } }] },
      { choices: [{ delta: {}, finish_reason: 'length' }] },
    ]);
    const chunks = await drain(adapter);
    const done = chunks.find((c) => c.type === 'done') as { type: 'done'; truncated?: boolean; toolCalls: Array<{ function: { arguments: string } }> };
    expect(done.truncated).toBe(true);
    expect(() => JSON.parse(done.toolCalls[0].function.arguments)).toThrow();
  });

  it('leaves done.truncated unset on a normal stop', async () => {
    const adapter = mockStream([
      { choices: [{ delta: { content: 'ok' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ]);
    const chunks = await drain(adapter);
    const done = chunks.find((c) => c.type === 'done') as { type: 'done'; truncated?: boolean };
    expect(done.truncated).toBeUndefined();
  });
});
