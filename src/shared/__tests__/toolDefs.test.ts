// src/shared/__tests__/toolDefs.test.ts
// Tool-table consistency. The `satisfies`/`Record` guards already make a
// missing TOOL_TAGS or TOOL_METADATA_TABLE entry a compile error; this file
// locks the tables typecheck cannot see: PUBLIC_TOOL_NAMES is a plain runtime
// Set (a missing name would silently hide the tool from every model), and the
// git write classification is the behavior the pre-commit confirmation and
// command guard build on.

import { describe, expect, it } from 'bun:test';
import { BUILT_IN_TOOL_DEFS, PUBLIC_TOOL_NAMES, TOOL_METADATA } from '../toolDefs';
import { BUILT_IN_TOOLS } from '../../coding-agent/ToolRegistry';

describe('tool table consistency', () => {
  // Deliberately hidden legacy tools: search_files was superseded by
  // code_searcher + find_files. Anything else missing from the Set is a bug —
  // the model would see the schema nowhere and calls would die as unknown.
  // （web_search/web_fetch 曾被当「旧别名」藏在这里，2026-10-31 审计证伪：
  // 两者是一直按一线工具维护的独立实现，公开集漏收已纠正——见 P0-1。）
  const DELIBERATELY_HIDDEN = new Set(['search_files']);

  it('every built-in def is public — otherwise the model never sees it', () => {
    for (const def of BUILT_IN_TOOL_DEFS) {
      if (DELIBERATELY_HIDDEN.has(def.name)) continue;
      expect(PUBLIC_TOOL_NAMES.has(def.name)).toBe(true);
    }
  });

  it('every built-in def has side-effect metadata', () => {
    for (const def of BUILT_IN_TOOL_DEFS) {
      expect(TOOL_METADATA[def.name]).toBeDefined();
    }
  });

  it('BUILT_IN_TOOLS fuses every schema with its permission tags 1:1', () => {
    expect(BUILT_IN_TOOLS.length).toBe(BUILT_IN_TOOL_DEFS.length);
    // Runtime net under the compiler guard: a fused tool without tags/riskLevel
    // would silently skip the permission gate's write classification.
    for (const tool of BUILT_IN_TOOLS) {
      expect(tool.tags.length).toBeGreaterThan(0);
      expect(tool.riskLevel).toBeDefined();
    }
  });

  it('git write tools keep write semantics but run friction-free in NORMAL mode', () => {
    for (const name of ['git_commit', 'git_branch']) {
      expect(TOOL_METADATA[name]?.isWrite).toBe(true);
      expect(TOOL_METADATA[name]?.sideEffects).toBe(true);
      const tagged = BUILT_IN_TOOLS.find((t) => t.name === name);
      // low → PermissionManager auto-approves in NORMAL; the WRITE tag keeps
      // the lock/snapshot classification and PLAN/DONT_ASK blocking.
      expect(tagged?.riskLevel).toBe('low');
      expect(tagged?.tags).toContain('write');
    }
  });

  // switch_package_source at scope=file rewrites the user's ~/.npmrc / pip.conf /
  // cargo config.toml. Its own confirm flag is set by the model, so it is NOT a
  // user-facing gate — if the permission layer classified this as a plain read,
  // a file write would land with the user never asked and PLAN/DONT_ASK unable
  // to stop it. Locked here because the classification is metadata that no
  // typecheck guard can catch: it was silently wrong once already.
  it('classifies switch_package_source as a write while keeping it low-risk', () => {
    expect(TOOL_METADATA.switch_package_source?.isWrite).toBe(true);
    expect(TOOL_METADATA.switch_package_source?.sideEffects).toBe(true);
    const tagged = BUILT_IN_TOOLS.find((t) => t.name === 'switch_package_source');
    expect(tagged?.tags).toContain('write');
    expect(tagged?.riskLevel).toBe('low');
  });

  // The counterpart: a tool that only ever observes the network must stay a
  // plain read, or every diagnosis gets gated behind a confirmation card —
  // exactly the moment the agent most needs to be allowed to look.
  it('keeps diagnose_network a pure read', () => {
    expect(TOOL_METADATA.diagnose_network?.isWrite).toBe(false);
    expect(TOOL_METADATA.diagnose_network?.sideEffects).toBe(false);
    const tagged = BUILT_IN_TOOLS.find((t) => t.name === 'diagnose_network');
    expect(tagged?.tags).toContain('read');
    expect(tagged?.tags).not.toContain('write');
  });
});

// 期4 抓取后提炼层:可见抓取面(web_scrape/web_fetch)必须声明 raw 旁路,
// 描述写明提炼行为——模型不知道 raw 存在,「需要精确原文」就成了死胡同。
// (web_fetch 曾被误当隐藏别名,2026-10-31 起公开——见 P0-1。)
describe('web 抓取后提炼层契约', () => {
  const schemaProps = (name: string): Record<string, unknown> => {
    const def = BUILT_IN_TOOL_DEFS.find((d) => d.name === name);
    expect(def).toBeDefined();
    return (def!.input_schema as { properties: Record<string, unknown> }).properties;
  };

  it('web_scrape 声明 raw 旁路且描述写明提炼行为', () => {
    expect(schemaProps('web_scrape').raw).toBeDefined();
    const def = BUILT_IN_TOOL_DEFS.find((d) => d.name === 'web_scrape')!;
    expect(def.description).toContain('raw:true');
    expect(def.description).toContain('auto-condensed');
  });

  it('web_fetch schema 同步带 raw 与 selector（P3-5 吸收旧 web_scrape 能力）', () => {
    expect(schemaProps('web_fetch').raw).toBeDefined();
    expect(schemaProps('web_fetch').selector).toBeDefined();
    const def = BUILT_IN_TOOL_DEFS.find((d) => d.name === 'web_fetch')!;
    expect(def.description).toContain('raw:true');
    expect(def.description).toContain('auto-condense');
  });

  it('list_files schema carries pattern for the folded glob_files capability', () => {
    expect(schemaProps('list_files').pattern).toBeDefined();
    expect(schemaProps('list_files').maxResults).toBeDefined();
  });
});
