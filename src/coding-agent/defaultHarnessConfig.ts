// src/coding-agent/defaultHarnessConfig.ts
// Both entrypoints assemble the same "default Harness plumbing": a ContextEngine
// (maxTokens sized from the prompt budget governs retention; the 20-message
// count is only the no-token-budget fallback, see 8.1), the rule-based
// default verifier, an empty default hook router, and the escalating default
// failure policy. The CLI builds Harness directly (cliHarness.ts) and the GUI
// goes through CodingAgent — without a shared factory these four pieces lived
// in two places and could drift apart. This is the single source for the
// defaults.
import { ContextEngine, type ContextRehydrationConfig } from '../harness/ContextEngine';
import { DefaultHookRouter } from '../engine/HookRouter';
import { DefaultFailurePolicy } from '../engine/FailurePolicy';
import { Verifier, createDefaultVerifier } from './Verifier';
import { resolvePromptBudget } from '../shared/PromptAssembler';
import type { PromptBudgetConfig } from '../shared/providers';
import type { LLMAdapter, ToolDefinition, FailurePolicy, FailureHistory, HookRouter, TokenUsage } from '../shared/types';

export interface DefaultHarnessPlumbing {
  contextEngine: ContextEngine;
  verifier: Verifier;
  hooks: HookRouter;
  failurePolicy: FailurePolicy;
}

export interface DefaultHarnessConfigOptions {
  llm: LLMAdapter;
  /** Optional — resolvePromptBudget falls back to the built-in defaults. */
  promptBudget?: PromptBudgetConfig;
  /** Resolves the model-visible tool list lazily (after MCP/subagents register). */
  toolsProvider: () => ToolDefinition[];
  /** E1.2 — preloaded cross-session failure history; accelerates the failure
   *  ladder for traps past sessions already recorded (undefined = stock ladder). */
  failureHistory?: FailureHistory;
  /** 9.1 — post-compaction rehydration hooks (L3). Host-specific by nature:
   *  the CLI reads through node:fs, the Tauri GUI through its IPC read_file,
   *  and only the GUI has a plan/todo surface to restate. Deliberately NOT
   *  defaulted here — this factory is shared by hosts with and without a
   *  filesystem, so an fs import would break the WebView bundle. */
  rehydration?: ContextRehydrationConfig | false;
  /** 跨回合缓存窗口披露的会话键（2026-12-02）：多窗口/多会话共进程时隔离
   *  信箱；缺省空串保持单会话旧行为。 */
  cacheWindowKey?: string;
  /** 智能上下文档位的有效窗口封顶（见 shared/contextMode）。 */
  maxTokensCap?: number;
  /** L2 摘要调用的用量回调（2026-12-28）：透传给 ContextEngine，由宿主
   *  计入压缩成本账，摘要调用不再游离在主/辅助账之外。 */
  onSummaryUsage?: (usage?: TokenUsage) => void;
}

export function createDefaultHarnessConfig(options: DefaultHarnessConfigOptions): DefaultHarnessPlumbing {
  const available = resolvePromptBudget(options.promptBudget).availableInputTokens;
  const maxTokens = options.maxTokensCap !== undefined
    ? Math.max(1, Math.min(available, options.maxTokensCap))
    : available;
  return {
    contextEngine: new ContextEngine({
      maxMessages: 20,
      maxTokens,
      toolsProvider: options.toolsProvider,
      llm: options.llm,
      rehydration: options.rehydration,
      cacheWindowKey: options.cacheWindowKey,
      onSummaryUsage: options.onSummaryUsage,
    }),
    verifier: createDefaultVerifier(),
    hooks: new DefaultHookRouter(),
    failurePolicy: new DefaultFailurePolicy(options.failureHistory),
  };
}
