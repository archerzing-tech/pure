// src/ui/__tests__/customExtraBody.test.ts
// Windows 判例（2026-12-26）：WorkBuddy 兼容端点不在请求体顶层显式带
// `enable_thinking: true` 时只回正文、不吐 `reasoning_content`，GUI 看不到思考过程。
// 开关形态因端点而异，收在自定义 provider 行的 extraBody 里透传。

import { describe, expect, it } from 'bun:test';
import { createLLMAdapter } from '../chat';
import { defaults } from '../config';
import type { CustomProvider } from '../../shared/providers';

// 桌面路径是 RustLLMAdapter（extraBody 在 config 下），浏览器路径是
// OpenAICompatibleAdapter（extraBody 在实例上）。其它测试可能注入
// window.__TAURI_INTERNALS__ 改变 isTauriRuntime()，两边都要认。
const extraBodyOf = (adapter: unknown): unknown => {
  const obj = adapter as { extraBody?: unknown; config?: { extraBody?: unknown } };
  return obj.extraBody ?? obj.config?.extraBody;
};

function configWith(custom: CustomProvider, model = 'hy4-flash-free') {
  return { ...defaults(), provider: custom.id, model, customProviders: [custom] };
}

const WINDOWS_CUSTOM: CustomProvider = {
  id: 'WorkBuddy',
  name: 'WorkBuddy Hy4',
  baseURL: 'http://127.0.0.1:18491/v1',
  models: ['hy4-flash-free'],
  defaultModel: 'hy4-flash-free',
  apiKey: '',
  hasApiKey: false,
  keyRequired: false,
  extraBody: { enable_thinking: true },
};

describe('自定义 provider extraBody 透传', () => {
  it('把 enable_thinking: true 带进请求体，且不影响其他自定义端点', () => {
    const adapter = createLLMAdapter(configWith(WINDOWS_CUSTOM));
    expect(extraBodyOf(adapter)).toEqual({ enable_thinking: true });

    const plain = createLLMAdapter(configWith({ ...WINDOWS_CUSTOM, extraBody: undefined }));
    expect(extraBodyOf(plain)).toBeUndefined();
  });

  it('按模型档位算出的旋钮与静态字段并存，冲突时档位旋钮优先', () => {
    const withEffort = createLLMAdapter(configWith(WINDOWS_CUSTOM, 'deepseek-v4-flash'), { reasoningEffort: 'low' });
    expect(extraBodyOf(withEffort)).toEqual({ enable_thinking: true, reasoning_effort: 'low' });

    const conflicting = createLLMAdapter(
      configWith({ ...WINDOWS_CUSTOM, extraBody: { enable_thinking: true, reasoning_effort: 'high' } }, 'deepseek-v4-flash'),
      { reasoningEffort: 'low' },
    );
    expect(extraBodyOf(conflicting)).toEqual({ enable_thinking: true, reasoning_effort: 'low' });
  });

  it('轻调用（disableThinking）不会抹掉用户显式配置的字段', () => {
    const light = createLLMAdapter(configWith(WINDOWS_CUSTOM), { disableThinking: true });
    expect(extraBodyOf(light)).toEqual({ enable_thinking: true });
  });
});
