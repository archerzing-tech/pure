// src/coding-agent/__tests__/deferredTools.test.ts
// 工具 deferred 化（框架改革三期 docs/framework-reform-2026-11.md）的注册表
// 契约：常驻核心 + discover_tools 常在；长尾内置与 MCP 工具默认不进模型可见
// 清单，经 discover_tools 搜索当场激活；执行面不受可见性影响；设置闸对被藏
// 工具同样生效；子代理工具永不入搜索结果。

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { ToolRegistry, Tags } from '../ToolRegistry';
import { CodingAgent } from '../CodingAgent';
import { BUILT_IN_TOOL_DEFS, CORE_TOOL_NAMES, isHiddenToolName } from '../../shared/toolDefs';
import { DYNAMIC_CAPABILITY_TOOL_DEFS } from '../../shared/dynamicCapabilityTools';
import type { LLMAdapter } from '../../shared/types';

const noopExecutor = {
  getTools: () => [],
  getMetadata: () => ({}),
  execute: async (): Promise<import('../../shared/types').ToolResult> => ({ id: 'x', toolName: 'x', success: true, duration: 0 }),
};

// P3-2：presentation_guide 的富卡片契约在表现包开启时验证；默认核心目录见
// shared/__tests__/presentationPack.test.ts。
let savedRichFlag: string | undefined;
beforeEach(() => {
  savedRichFlag = process.env.PURE_RICH_PRESENTATION;
  process.env.PURE_RICH_PRESENTATION = '1';
});
afterEach(() => {
  if (savedRichFlag === undefined) delete process.env.PURE_RICH_PRESENTATION;
  else process.env.PURE_RICH_PRESENTATION = savedRichFlag;
});

function call(name: string, args: Record<string, unknown>) {
  return { id: `call_${name}`, index: 0, toolName: name, function: { name, arguments: JSON.stringify(args) } };
}

describe('deferred tool table (framework-reform phase 3)', () => {
  it('resident table = core built-ins + discover_tools; long tail stays hidden', () => {
    const registry = new ToolRegistry(noopExecutor);
    const names = registry.getTools().map((t) => t.name);
    for (const core of CORE_TOOL_NAMES) {
      if (core === 'generate_image') continue; // 条件注册，测试注册表里没有
      expect(names, core).toContain(core);
    }
    // git 三家（status/diff/commit）2026-11-22 起回常驻——编码收尾不再先
    // discover 一轮；长尾默认缺席的是 git 的历史/分支、深检索变体、诊断、
    // 文档写作与隐藏工具。
    for (const resident of ['git_status', 'git_diff', 'git_commit']) {
      expect(names, resident).toContain(resident);
    }
    for (const tail of ['git_log', 'git_branch', 'researcher_web', 'web_scrape', 'glob_files', 'find_files', 'download_file', 'diagnose_network', 'switch_package_source', 'create_document', 'sys_info', 'search_files']) {
      expect(names, tail).not.toContain(tail);
    }
    // P3-5：find_files / download_file 退回 discover 目录后仍可按名激活；
    // web_scrape / glob_files 已并入 web_fetch / list_files，默认连 discover 也不出现。
    expect(registry.searchDeferredTools('find_files', 5).map((t) => t.name)).toContain('find_files');
    expect(registry.searchDeferredTools('download_file', 5).map((t) => t.name)).toContain('download_file');
    expect(registry.searchDeferredTools('web_scrape', 5).map((t) => t.name)).not.toContain('web_scrape');
    expect(registry.searchDeferredTools('glob_files', 5).map((t) => t.name)).not.toContain('glob_files');
  });

  it('PURE_TAIL_TOOLS_RESIDENT=1 restores find_files / download_file to the resident table', () => {
    const registry = new ToolRegistry(noopExecutor);
    const prev = process.env.PURE_TAIL_TOOLS_RESIDENT;
    process.env.PURE_TAIL_TOOLS_RESIDENT = '1';
    try {
      const names = registry.getTools().map((t) => t.name);
      expect(names).toContain('find_files');
      expect(names).toContain('download_file');
      // 旧别名/永久隐藏项不随此开关恢复。
      expect(names).not.toContain('glob_files');
      expect(names).not.toContain('web_scrape');
      expect(names).not.toContain('search_files');
    } finally {
      if (prev === undefined) delete process.env.PURE_TAIL_TOOLS_RESIDENT;
      else process.env.PURE_TAIL_TOOLS_RESIDENT = prev;
    }
    const restored = registry.getTools().map((t) => t.name);
    expect(restored).not.toContain('find_files');
    expect(restored).not.toContain('download_file');
  });

  it('PURE_LEGACY_TOOL_ALIASES=1 restores deferred discoverability without making aliases resident', () => {
    const registry = new ToolRegistry(noopExecutor);
    const prev = process.env.PURE_LEGACY_TOOL_ALIASES;
    process.env.PURE_LEGACY_TOOL_ALIASES = '1';
    try {
      const names = registry.getTools().map((t) => t.name);
      expect(names).not.toContain('web_scrape');
      expect(names).not.toContain('glob_files');
      expect(registry.searchDeferredTools('web_scrape', 5).map((t) => t.name)).toContain('web_scrape');
      expect(registry.searchDeferredTools('glob_files', 5).map((t) => t.name)).toContain('glob_files');
    } finally {
      if (prev === undefined) delete process.env.PURE_LEGACY_TOOL_ALIASES;
      else process.env.PURE_LEGACY_TOOL_ALIASES = prev;
    }
  });

  it('discover_tools search activates matches and they become visible + callable', async () => {
    const registry = new ToolRegistry(noopExecutor);
    expect(registry.getTools().map((t) => t.name)).not.toContain('git_log');
    const result = await registry.execute(call('discover_tools', { query: 'git log' }));
    expect(result.success).toBe(true);
    const text = String(result.result);
    expect(text).toContain('Activated');
    expect(text).toContain('── git_log ──');
    // 激活后进可见清单——引擎逐请求重算 toolsDefs，下一请求就能看到。
    expect(registry.getTools().map((t) => t.name)).toContain('git_log');
    // 幂等：重复搜索不重复计数，已激活工具不再回搜。
    const again = await registry.execute(call('discover_tools', { query: 'git log' }));
    expect(String(again.result)).not.toContain('── git_log ──');
  });

  it('zero-result search lists the remaining catalog instead of a bare no', async () => {
    const registry = new ToolRegistry(noopExecutor);
    const result = await registry.execute(call('discover_tools', { query: 'zzz_nonexistent_tool' }));
    expect(result.success).toBe(true);
    const text = String(result.result);
    expect(text).toContain('No deferred tool matches');
    expect(text).toContain('git_log'); // 目录里点名还藏着什么
  });

  it('MCP + dynamic capability tools hide until discovered; EXTERNAL stays resident (P1-2)', async () => {
    const registry = new ToolRegistry(noopExecutor);
    registry.register({ name: 'rea__do_thing', description: 'rea tool', input_schema: { type: 'object' }, tags: [Tags.MCP] });
    registry.register({ name: 'hello_tool', description: 'user-installed', input_schema: { type: 'object' }, tags: [Tags.EXTERNAL] });
    // 动态能力工具由宿主注册（GUI/CLI 启动时），测试里照同款姿态注册。
    for (const def of DYNAMIC_CAPABILITY_TOOL_DEFS) {
      registry.register({ ...def, tags: [Tags.READ] });
    }
    let names = registry.getTools().map((t) => t.name);
    expect(names).not.toContain('rea__do_thing'); // MCP 强制走 discover（rea 两百工具的刚需）
    expect(names).toContain('hello_tool'); // 用户自装的外部工具藏起来是敌意
    // P1-2：动态能力工具（skill/MCP 获取回路、渠道、桌面控制、多窗）不再常驻，
    // 10 个 schema ≈2.2k token 从 work 档固定成本移出，改经 discover_tools 激活。
    for (const def of DYNAMIC_CAPABILITY_TOOL_DEFS) {
      expect(names, def.name).not.toContain(def.name);
    }
    const beforePrefix = names;
    const dynFound = await registry.execute(call('discover_tools', { query: 'agent skills' }));
    expect(String(dynFound.result)).toContain('search_agent_skills');
    names = registry.getTools().map((t) => t.name);
    expect(names).toContain('search_agent_skills');
    // 激活项只追加到尾部，常驻前缀保持逐项一致（provider 前缀缓存不被插入打断）。
    expect(names.slice(0, beforePrefix.length)).toEqual(beforePrefix);
    expect(names.length).toBeGreaterThan(beforePrefix.length);
    const found = await registry.execute(call('discover_tools', { query: 'rea thing' }));
    expect(String(found.result)).toContain('rea__do_thing');
    names = registry.getTools().map((t) => t.name);
    expect(names).toContain('rea__do_thing');
    expect(names.slice(0, beforePrefix.length)).toEqual(beforePrefix);
  });

  it('PURE_CAPABILITY_TOOLS_RESIDENT=1 rolls dynamic capability tools back to resident', () => {
    const registry = new ToolRegistry(noopExecutor);
    for (const def of DYNAMIC_CAPABILITY_TOOL_DEFS) registry.register({ ...def, tags: [Tags.READ] });
    const prev = process.env.PURE_CAPABILITY_TOOLS_RESIDENT;
    process.env.PURE_CAPABILITY_TOOLS_RESIDENT = '1';
    try {
      const names = registry.getTools().map((t) => t.name);
      for (const def of DYNAMIC_CAPABILITY_TOOL_DEFS) expect(names, def.name).toContain(def.name);
    } finally {
      if (prev === undefined) delete process.env.PURE_CAPABILITY_TOOLS_RESIDENT;
      else process.env.PURE_CAPABILITY_TOOLS_RESIDENT = prev;
    }
    const hidden = registry.getTools().map((t) => t.name);
    for (const def of DYNAMIC_CAPABILITY_TOOL_DEFS) expect(hidden, def.name).not.toContain(def.name);
  });

  it('activated deferred tools append at the tail, not at their registration position (stable prefix)', () => {
    const registry = new ToolRegistry(noopExecutor);
    const before = registry.getTools().map((t) => t.name);
    // git_log 在 BUILT_IN_TOOL_DEFS 里位于中段；旧实现按注册位置插回，激活时
    // 会改写中段之后所有工具的位置。
    const picked = registry.searchDeferredTools('git_log', 1).map((t) => t.name);
    expect(picked).toEqual(['git_log']);
    const after = registry.getTools().map((t) => t.name);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.slice(before.length)).toEqual(['git_log']);
  });

  it('阶段 1：两份独立注册表序列化逐字节一致，激活 deferred 只追加尾部不改写既有字节', () => {
    const a = new ToolRegistry(noopExecutor);
    const b = new ToolRegistry(noopExecutor);
    const aResident = a.getTools();
    const bResident = b.getTools();
    // 跨会话/重启：同版本注册表重放出的常驻工具 JSON 必须完全相同（顺序与
    // schema 键序都稳定），否则 provider 前缀缓存无法复用于新会话。
    expect(JSON.stringify(aResident)).toBe(JSON.stringify(bResident));
    const beforeJson = JSON.stringify(aResident);
    a.searchDeferredTools('git_log', 1);
    const after = a.getTools();
    expect(after.length).toBeGreaterThan(aResident.length);
    expect(JSON.stringify(after.slice(0, aResident.length))).toBe(beforeJson);
    expect(after.slice(aResident.length).map((t) => t.name)).toEqual(['git_log']);
  });

  it('CodingAgent puts resident + subagent tools first and activated deferred tools at the very tail', async () => {
    const calls: string[][] = [];
    const llm: LLMAdapter = {
      stream: async function* (_messages, tools = []) {
        calls.push((tools ?? []).map((t) => t.name));
        yield { type: 'content', content: 'ok' };
        yield { type: 'done', content: 'ok', toolCalls: [] };
      },
      complete: async () => ({ content: 'ok', toolCalls: [] }),
    };
    const agent = new CodingAgent({
      sessionId: 'prefix-order-test',
      llm,
      promptBudget: { contextWindowTokens: 100_000, outputReserveTokens: 0, safetyMarginTokens: 0 },
      toolAdapter: {
        getTools: () => [],
        getMetadata: () => undefined,
        execute: async () => ({ id: 'x', toolName: 'x', success: false, duration: 0 }),
      },
      budget: { maxTurns: 5, maxTotalTokens: 100_000, maxExecutionTime: 60_000, warningThreshold: 0.8, graceTurns: 1 },
    });
    for (const def of DYNAMIC_CAPABILITY_TOOL_DEFS) {
      agent.toolRegistry.register({ ...def, tags: [Tags.READ], riskLevel: 'low', serverName: 'pure-capabilities' });
    }
    const runOnce = async () => {
      for await (const _ of agent.getHarness().run('SYS', 'hello')) { /* drain */ }
    };
    await runOnce();
    const before = calls[0]!;
    expect(before).toContain('read_file');
    expect(before).toContain('discover_tools');
    expect(before).toContain('code_reviewer');
    expect(before).not.toContain('install_agent_skill');

    const picked = agent.toolRegistry.searchDeferredTools('install_agent_skill', 1).map((t) => t.name);
    expect(picked).toEqual(['install_agent_skill']);
    await runOnce();
    const after = calls[1]!;
    // 既有工具（含子代理）逐项保持原位；新激活项只出现在最后，不插进中段。
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after[after.length - 1]).toBe('install_agent_skill');
  });

  it('EXTERNAL 标签不是执行器所有权：browser 走 delegate，只有自家脚本走外部执行器', async () => {
    // 2026-11-21 大屏真机：内建 browser 带 EXTERNAL 标签，被外部脚本执行器
    // （按标签路由）截胡，主线程和 code_editor worker 都收到 "has no exec
    // template"，worker 还白烧了 4 次重试。所有权 = 执行器真有模板的名字。
    const delegated: string[] = [];
    const delegate = {
      getTools: () => [],
      getMetadata: () => ({}),
      execute: async (tc: import('../../shared/types').ToolCall): Promise<import('../../shared/types').ToolResult> => {
        delegated.push(tc.function.name);
        return { id: tc.id, toolName: tc.function.name, success: true, duration: 0 };
      },
    };
    const registry = new ToolRegistry(delegate);
    const viaExternal: string[] = [];
    const externalExecutor = {
      getTools: () => [],
      getMetadata: () => ({}),
      execute: async (tc: import('../../shared/types').ToolCall): Promise<import('../../shared/types').ToolResult> => {
        viaExternal.push(tc.function.name);
        return { id: tc.id, toolName: tc.function.name, success: true, duration: 0 };
      },
    };
    registry.register({ name: 'my_script_tool', description: 'user script', input_schema: { type: 'object' }, tags: [Tags.EXTERNAL] });
    registry.setExternalToolsExecutor(externalExecutor, ['my_script_tool']);

    await registry.execute(call('browser', { action: 'navigate', url: 'http://x' }));
    await registry.execute(call('my_script_tool', { x: '1' }));

    expect(delegated).toEqual(['browser']);
    expect(viaExternal).toEqual(['my_script_tool']);
  });

  it('the settings visibility gate also hides deferred tools from discovery', async () => {
    const registry = new ToolRegistry(noopExecutor);
    registry.setVisibilityGate((name) => name !== 'switch_package_source');
    const result = await registry.execute(call('discover_tools', { query: 'package source switch' }));
    expect(String(result.result)).not.toContain('switch_package_source');
    expect(registry.getTools().map((t) => t.name)).not.toContain('switch_package_source');
  });

  it('subagent tools never surface in discovery results', async () => {
    const registry = new ToolRegistry(noopExecutor);
    registry.register({ name: 'task_planner', description: 'plan tasks', input_schema: { type: 'object' }, tags: [Tags.AGENT] });
    const result = await registry.execute(call('discover_tools', { query: 'plan tasks' }));
    expect(String(result.result)).not.toContain('task_planner');
  });

  it('discover_tools rejects an empty query and clamps the limit', async () => {
    const registry = new ToolRegistry(noopExecutor);
    const bad = await registry.execute(call('discover_tools', { query: '  ' }));
    expect(bad.success).toBe(false);
    expect(bad.error).toContain('query is required');
    // limit=0/负数回落到默认 8，不产生空结果假成功。
    const result = await registry.execute(call('discover_tools', { query: 'git', limit: 0 }));
    expect(result.success).toBe(true);
    expect(String(result.result)).toContain('Activated');
  });

  it('every non-core built-in is discoverable by its own name — the core/deferred split has no dead zone', () => {
    // 防新增工具漏登记：BUILT_IN_TOOL_DEFS 里每个非常驻工具都必须能被
    // discover_tools 搜出（否则就是「注册了、藏了、还没路可寻」——
    // 2026-10-13 判例的 deferred 版）。generate_image 不在数组里（条件
    // 注册），单独豁免。每个工具用**全新注册表**隔离验证：模糊描述命中会
    // 顺带激活近邻工具（召回优先的预期行为），共享注册表会让后面的名字
    // 假阴性。
    for (const def of BUILT_IN_TOOL_DEFS) {
      if (CORE_TOOL_NAMES.has(def.name)) continue;
      // 隐藏工具（search_files）是 2026-11-22 检索面收口的刻意结果：执行面
      // 保留兼容、模型侧没有发现路径。它们不属于「死区」，单独豁免。
      if (isHiddenToolName(def.name)) continue;
      const registry = new ToolRegistry(noopExecutor);
      const found = registry.searchDeferredTools(def.name, 20).map((t) => t.name);
      expect(found, `${def.name} must be discoverable`).toContain(def.name);
    }
  });
});

describe('presentation_guide (presentation capability library, 2026-11-02)', () => {
  it('stays resident (a discovery tool nobody sees is dead weight) and never enters the deferred catalog', () => {
    const registry = new ToolRegistry(noopExecutor);
    const names = registry.getTools().map((t) => t.name);
    expect(names).toContain('presentation_guide');
    // deferred 目录不该收录它：零命中亮目录时也不出现。
    const result = registry.searchDeferredTools('presentation guide cards', 20).map((t) => t.name);
    expect(result).not.toContain('presentation_guide');
  });

  it('a form id returns the full card with the DSL detail text', async () => {
    const registry = new ToolRegistry(noopExecutor);
    const result = await registry.execute(call('presentation_guide', { form: 'chart' }));
    expect(result.success).toBe(true);
    const text = String(result.result);
    expect(text).toContain('── chart (data-viz)');
    expect(text).toContain('Avoid when:'); // 负面判据必须在场（防过度可视化）
    expect(text).toContain('type: on its own line'); // CHART_DSL_PROMPT 全文在场
  });

  it('a family name pulls the whole family; aliases route to the same card', async () => {
    const registry = new ToolRegistry(noopExecutor);
    const family = await registry.execute(call('presentation_guide', { form: 'illustration' }));
    const familyText = String(family.result);
    expect(familyText).toContain('── svg (illustration)');
    expect(familyText).toContain('── paint (illustration)');
    const alias = await registry.execute(call('presentation_guide', { form: 'plantuml' }));
    expect(String(alias.result)).toContain('── puml (diagram)');
  });

  it('no form → catalog index; unknown form → catalog too (directory only enters on search)', async () => {
    const registry = new ToolRegistry(noopExecutor);
    const index = await registry.execute(call('presentation_guide', {}));
    const indexText = String(index.result);
    expect(indexText).toContain('Presentation forms you can deliver');
    expect(indexText).toContain('- routing (meta)'); // 决策卡在目录首位
    expect(indexText).toContain('- mermaid (diagram)');
    expect(indexText).toContain('- table (document)');
    const miss = await registry.execute(call('presentation_guide', { form: 'zzz_no_such' }));
    expect(String(miss.result)).toContain('No presentation card matches');
    expect(String(miss.result)).toContain('Presentation forms you can deliver');
  });

  it('the routing card returns the full decision path (form-choice logic, 2026-11-02)', async () => {
    const registry = new ToolRegistry(noopExecutor);
    const result = await registry.execute(call('presentation_guide', { form: 'routing' }));
    expect(result.success).toBe(true);
    const text = String(result.result);
    expect(text).toContain('── routing (meta)');
    expect(text).toContain('Decision path, in order');
    expect(text).toContain('0. Fence first, file second'); // 双交付纪律（真机复测判例）
    expect(text).toContain('deliver BOTH');
    expect(text).toContain('TOPOLOGY');
    expect(text).toContain('the layout IS the semantic');
    // 别名同路。
    const alias = await registry.execute(call('presentation_guide', { form: 'decision' }));
    expect(String(alias.result)).toContain('── routing (meta)');
  });

  it('custom presentation cards (config.json) join the catalog and matching (刀 3)', async () => {
    // 引擎侧注册走惰性盘上加载；测试直接注注册表验证消费面——目录、匹配、
    // 全卡渲染对自定义卡与内置卡同形态。
    const { registerCustomCards, resetCustomCards } = await import('../../shared/presentationLibrary');
    registerCustomCards([{ id: 'myarch', base: 'paint', whenToUse: '公司内部三层架构' }]);
    try {
      const registry = new ToolRegistry(noopExecutor);
      const catalog = await registry.execute(call('presentation_guide', {}));
      const catalogText = String(catalog.result);
      expect(catalogText).toContain('- myarch (illustration)');
      expect(catalogText).toContain('presentationCards'); // 注册说明句（agent 可语义加卡）
      expect(catalogText).toContain('hot-reload it every turn'); // 生效口径两面同锚（GUI 热生效判例）
      const full = await registry.execute(call('presentation_guide', { form: 'myarch' }));
      const fullText = String(full.result);
      expect(fullText).toContain('── myarch (illustration)');
      expect(fullText).toContain('公司内部三层架构');
    } finally {
      resetCustomCards();
    }
  });
});
