// src/adapter/openai/OpenAICompatibleAdapter.ts
// v0.2 — single adapter for all OpenAI-compatible Chinese LLMs.
// DeepSeek / Qwen / GLM — just swap baseURL + model.
// GLM uses extraBody { tool_stream: true } spread into params.

import OpenAI from 'openai';
import type { LLMAdapter, Message, ToolDefinition, LLMChunk, LLMResponse, ToolCall, TokenUsage } from '../../shared/types';
import { normalizeTokenUsage } from '../../shared/usage';
import { buildChatParams } from './mapping';
import { paramHealScope, planParamWithdrawal, recordParamWithdrawal, withdrawExtraBody, withdrawnParams } from '../../shared/paramRejectionHeal';
import { capReasoningEffort, fitReasoningEffortToVocabulary, type ReasoningEffortSetting } from '../../shared/providers';

export interface OpenAICompatibleConfig {
  baseURL: string;
  apiKey: string;
  model: string;
  maxTokens?: number;
  temperature?: number;
  extraBody?: Record<string, unknown>;
  /** 模型侧思考控制基础档（见 createLLMAdapter）。 */
  reasoningBaseEffort?: ReasoningEffortSetting;
}

export class OpenAICompatibleAdapter implements LLMAdapter {
  private client: OpenAI;
  private model: string;
  private maxTokens: number;
  private temperature: number;
  private extraBody?: Record<string, unknown>;
  /** 模型侧思考控制：基础档与按轮上限（只降不升）。 */
  private baseEffort: ReasoningEffortSetting | undefined;
  private ceilingEffort: ReasoningEffortSetting | undefined;
  /** 参数拒绝自愈的记账格（baseURL+model，见 paramRejectionHeal）。 */
  private healScope: string;
  /** `stream_options.include_usage` 是否还带（2026-12-03）：端点 400 不认识
   *  该字段就撤掉重发一次，本适配器后续流式请求也不再带——为了拿 usage
   *  把整个请求打挂不值得。 */
  private streamUsage = true;

  constructor(config: OpenAICompatibleConfig) {
    // The openai SDK constructor THROWS 'Missing credentials' on an empty
    // apiKey — but keyless local endpoints (Ollama / LM Studio) don't need
    // one and ignore the Authorization header anyway. A placeholder keeps the
    // constructor happy; the emitted `Bearer ollama` header is never validated
    // by these servers (matches the community standard for local LLMs). The
    // Rust transport omits the header entirely for keyless providers.
    const apiKey = config.apiKey || 'ollama';
    this.client = new OpenAI({
      apiKey,
      baseURL: config.baseURL,
      dangerouslyAllowBrowser: true,
    });
    this.model = config.model;
    this.maxTokens = config.maxTokens ?? 8192;
    this.temperature = config.temperature ?? 0;
    this.extraBody = config.extraBody;
    this.healScope = paramHealScope(config.baseURL, config.model);
    const fromBody = config.extraBody?.reasoning_effort;
    this.baseEffort = config.reasoningBaseEffort
      ?? (fromBody === 'off' || fromBody === 'low' || fromBody === 'medium' || fromBody === 'high' ? fromBody : undefined);
  }

  setReasoningCeiling(ceiling: ReasoningEffortSetting | undefined): void {
    this.ceilingEffort = ceiling;
  }

  reasoningControlAvailable(): boolean {
    if (withdrawnParams(this.healScope).has('reasoning_effort')) return false;
    if (this.baseEffort === 'off') return true;
    if (!this.ceilingEffort) return false;
    const capped = capReasoningEffort(this.baseEffort, this.ceilingEffort);
    return capped !== 'off' && fitReasoningEffortToVocabulary(this.model, capped) !== undefined;
  }

  /** 当前生效的 extraBody：撤参账过滤后的构造期 extraBody；本轮上限生效时
   *  覆盖 reasoning_effort（只降不升，端点词表适配；'off' 用户关闸不加）。 */
  private currentExtraBody(): Record<string, unknown> | undefined {
    const base = withdrawExtraBody(this.extraBody, this.healScope);
    if (!this.ceilingEffort || this.baseEffort === 'off') return base;
    if (withdrawnParams(this.healScope).has('reasoning_effort')) return base;
    const capped = capReasoningEffort(this.baseEffort, this.ceilingEffort);
    if (capped === 'off') return base;
    const wire = fitReasoningEffortToVocabulary(this.model, capped);
    if (!wire) return base;
    return { ...(base ?? {}), reasoning_effort: wire };
  }

  /** 发请求 + 参数拒绝自愈：端点 400 拒收 extraBody 里的某个键时，记账撤参
   *  原地重试一次（撤参后本进程后续请求都不再带它——回合不中断）。重试仍败
   *  原样上抛，引擎的确定性止损阶梯照旧接手。只有第一次失败尝试参与撤参
   *  判定：第二回合再撤同一个键没有意义。 */
  private async sendWithParamHeal<T>(
    send: (params: unknown) => Promise<T>,
    rebuildParams: () => unknown,
  ): Promise<T> {
    let params: unknown = rebuildParams();
    for (let attempt = 0; ; attempt++) {
      try {
        return await send(params);
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        // 候选键从注入源头（this.extraBody）读：buildChatParams 把旋钮摊平在
        // 请求顶层，构建产物上没有 extraBody 属性可查。
        // 内置候选 stream_options：它是本适配器自己加的，不在 extraBody 里，
        // 但端点一旦报错就也要能撤（否则报告 usage 的诉求反而把请求打挂）。
        const param = attempt === 0
          ? planParamWithdrawal(text, [
              ...new Set([
                ...Object.keys(this.extraBody ?? {}),
                ...Object.keys(this.currentExtraBody() ?? {}),
                ...(this.ceilingEffort && this.baseEffort !== 'off' ? ['reasoning_effort'] : []),
                'stream_options',
              ]),
            ])
          : null;
        if (!param) throw err;
        if (param === 'stream_options') this.streamUsage = false;
        else recordParamWithdrawal(this.healScope, param);
        params = rebuildParams();
      }
    }
  }

  async *stream(
    messages: Message[],
    tools: ToolDefinition[],
    signal?: AbortSignal,
  ): AsyncGenerator<LLMChunk, void, void> {
    const stream = (await this.sendWithParamHeal(
      (params) => this.client.chat.completions.create(params as never, { signal }),
      () => this.buildParams(messages, tools, true),
    )) as unknown as AsyncIterable<any>;

    const toolCallAccum: Map<number, { id: string; name: string; arguments: string }> = new Map();
    let content = '';
    // Billing usage arrives on the FINAL stream chunk (choices may be empty,
    // so capture it before the `!delta` skip below).
    let rawUsage: unknown;
    // OpenAI wire marks output-limit cuts with finish_reason=length. Forward
    // it so the engine can tell a truncated tool call from malformed JSON.
    let truncated = false;

    for await (const chunk of stream) {
      if (chunk.usage) rawUsage = chunk.usage;
      const choice = chunk.choices?.[0];
      if (choice?.finish_reason === 'length') truncated = true;
      const delta = choice?.delta;
      if (!delta) continue;

      if (delta.content) {
        content += delta.content;
        yield { type: 'content', content: delta.content };
      }

      // Reasoning deltas: DeepSeek/Qwen/GLM expose `reasoning_content`;
      // OpenAI-style responses use `reasoning` (string or {content: [{text}]}).
      // Yielded separately so the GUI can render a live thinking card while
      // keeping the reasoning out of the visible answer.
      const d = delta as any;
      const reasoning =
        typeof d.reasoning_content === 'string'
          ? d.reasoning_content
          : typeof d.reasoning === 'string'
            ? d.reasoning
            : Array.isArray(d.reasoning?.content)
              ? d.reasoning.content.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('')
              : undefined;
      if (reasoning) yield { type: 'reasoning', content: reasoning };

      if (delta.tool_calls) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index;
          if (!toolCallAccum.has(idx)) {
            toolCallAccum.set(idx, { id: tc.id ?? '', name: '', arguments: '' });
          }
          const acc = toolCallAccum.get(idx)!;
          if (tc.id) acc.id = tc.id;
          if (tc.function?.name) acc.name = tc.function.name;
          if (tc.function?.arguments) acc.arguments += tc.function.arguments;

          yield {
            type: 'tool_call_delta',
            index: idx,
            name: tc.function?.name,
            arguments: tc.function?.arguments,
          };
        }
      }
    }

    const toolCalls: ToolCall[] = [...toolCallAccum.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, acc]) => ({
        id: acc.id || `call_${index}`,
        index,
        function: { name: acc.name, arguments: acc.arguments },
      }));

    const usage: TokenUsage | undefined = normalizeTokenUsage(rawUsage);
    if (usage) yield { type: 'usage', usage };
    yield { type: 'done', content, toolCalls, ...(truncated ? { truncated: true } : {}) };
  }

  async complete(
    messages: Message[],
    tools: ToolDefinition[],
    signal?: AbortSignal,
  ): Promise<LLMResponse> {
    const response = await this.sendWithParamHeal(
      (params) => this.client.chat.completions.create(params as never, signal ? { signal } : undefined),
      () => this.buildParams(messages, tools, false),
    );

    const choice = response.choices[0]?.message;
    const content = choice?.content ?? '';

    const rawToolCalls = choice?.tool_calls ?? [];
    const toolCalls: ToolCall[] = [];
    for (let i = 0; i < rawToolCalls.length; i++) {
      const tc = rawToolCalls[i];
      if (tc.type === 'function' && 'function' in tc && tc.function) {
        toolCalls.push({
          id: tc.id || `call_${i}`,
          index: i,
          function: { name: tc.function.name, arguments: tc.function.arguments ?? '' },
        });
      }
    }

    const usage = normalizeTokenUsage(response.usage);
    return {
      content,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      // 非流式同样回报 usage：后台反思/旁答走 complete()，不回报就无法单独记账。
      ...(usage ? { usage } : {}),
    };
  }

  private buildParams(
    messages: Message[],
    tools: ToolDefinition[],
    stream: true,
  ): OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming;
  private buildParams(
    messages: Message[],
    tools: ToolDefinition[],
    stream: false,
  ): OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming;
  private buildParams(
    messages: Message[],
    tools: ToolDefinition[],
    stream: boolean,
  ): any {
    return buildChatParams({
      model: this.model,
      messages,
      tools,
      maxTokens: this.maxTokens,
      temperature: this.temperature,
      stream,
      // 撤参闸读账本 + 本轮只降不升的思考上限（paramRejectionHeal）。
      extraBody: this.currentExtraBody(),
      includeUsage: this.streamUsage,
    });
  }
}

// ── Pre-configured factory functions ──

export function createDeepSeekAdapter(apiKey: string, model = 'deepseek-flash', baseURL?: string, maxTokens?: number, extraBody?: Record<string, unknown>) {
  return new OpenAICompatibleAdapter({
    // A per-provider override (Settings → LLM → 连接设置, synced via
    // providerOverrides) wins over the official endpoint.
    baseURL: baseURL || 'https://api.deepseek.com',
    apiKey,
    model,
    // DeepSeek reasoning models draw reasoning_content and content from the
    // SAME output-token budget. The shared 8192 default gets exhausted by
    // thinking on complex tasks (e.g. generating a full HTML animation), so
    // the visible answer comes back EMPTY → non-empty-output verify failure →
    // retry loop. 32768 leaves room for reasoning AND the actual answer.
    maxTokens: maxTokens ?? 32768,
    extraBody,
  });
}

export function createQwenAdapter(apiKey: string, workspaceId: string, model = 'qwen3-coder-next', baseURL?: string, maxTokens?: number, extraBody?: Record<string, unknown>) {
  return new OpenAICompatibleAdapter({
    // Default = the dedicated workspace deployment; an explicit override
    // (e.g. a DashScope compatible-mode endpoint or a gateway) replaces it
    // and drops the workspace requirement.
    baseURL: baseURL || `https://${workspaceId}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`,
    apiKey,
    model,
    maxTokens,
    extraBody,
  });
}

export function createGLMAdapter(
  apiKey: string,
  model = 'glm-5.3-flash',
  baseURL?: string,
  maxTokens?: number,
  /** Vendor extra body — the judge/routing call sites pass
   *  planThinkingOffExtraBody() here, because hidden reasoning turns a 3-6s
   *  classification into a 12-38s one (measured on glm-5.3-flash, 2026-10-14). */
  extraBody?: Record<string, unknown>,
) {
  return new OpenAICompatibleAdapter({
    baseURL: baseURL || 'https://api.z.ai/api/coding/paas/v4',
    apiKey,
    model,
    maxTokens: maxTokens ?? 32768,
    extraBody,
  });
}
