// src/ui/__tests__/configMigration.test.ts
// loadConfig() 级别的配置迁移回归测试（mock localStorage + window.location）。
// 重点覆盖 v10：修复「全局 Base URL 残留劫持」——迁移清空全局 baseURL 字段，
// 把非默认地址转入对应内置供应商的 providerOverrides，避免所有供应商卡片与
// 请求被一个陈旧的地址（如阿里百炼）劫持。

import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { loadConfig, invalidateConfigCache, STORAGE_KEY, type PureConfig, upgradeWebSearchCommand, defaultWebSearchCommand } from '../config';

const mem: Record<string, string> = {};

function stubGlobals(): void {
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => mem[k] ?? null,
    setItem: (k: string, v: string) => { mem[k] = v; },
    removeItem: (k: string) => { delete mem[k]; },
  };
  // config.ts's loadConfig() reads window.location.search (dev query params).
  (globalThis as Record<string, unknown>).window = { location: { search: '' } };
}

function seedConfig(partial: Record<string, unknown>): void {
  mem[STORAGE_KEY] = JSON.stringify({ configVersion: 9, ...partial });
}

beforeEach(() => {
  Object.keys(mem).forEach(k => delete mem[k]);
  invalidateConfigCache();
  stubGlobals();
});

afterEach(() => {
  Object.keys(mem).forEach(k => delete mem[k]);
  delete (globalThis as Record<string, unknown>).localStorage;
  delete (globalThis as Record<string, unknown>).window;
  invalidateConfigCache();
});

describe('hiddenProviders — 删除内置供应商后的隐藏列表', () => {
  it('读取配置时只保留合法内置供应商 id 并去重', () => {
    seedConfig({ hiddenProviders: ['glm', 'glm', 'not-a-provider', 42] });
    const cfg = loadConfig()!;
    expect(cfg.hiddenProviders).toEqual(['glm']);
  });

  it('旧配置缺少该字段时归一化为空列表', () => {
    seedConfig({ provider: 'deepseek-openai' });
    expect(loadConfig()!.hiddenProviders).toEqual([]);
  });
});

describe('config v10 migration — legacy global Base URL', () => {
  it('drops a stale global Base URL that matches a registry default (the hijack bug)', () => {
    // The exact regression: a DashScope URL left in the global field made
    // DeepSeek/GLM cards and requests all point at it. Matching a built-in
    // default means it was never a deliberate override → just scrub it.
    seedConfig({
      provider: 'deepseek-openai',
      baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    });
    const cfg = loadConfig()!;
    expect(cfg.baseURL).toBe('');
    expect(cfg.providerOverrides).toEqual({});
    expect(cfg.configVersion).toBe(18);
  });

  it('moves a non-default global Base URL to the active built-in override', () => {
    // A genuinely custom endpoint (gateway / mirror) must survive the cleanup
    // — it lands on the provider it was last edited for.
    seedConfig({
      provider: 'glm',
      baseURL: 'https://my-gateway.example.com/v1',
    });
    const cfg = loadConfig()!;
    expect(cfg.baseURL).toBe('');
    expect(cfg.providerOverrides.glm?.baseURL).toBe('https://my-gateway.example.com/v1');
    expect(cfg.configVersion).toBe(18);
  });

  it('never overwrites an existing override during migration', () => {
    seedConfig({
      provider: 'glm',
      baseURL: 'https://old-global.example.com/v1',
      providerOverrides: { glm: { baseURL: 'https://existing.example.com/v1' } },
    });
    const cfg = loadConfig()!;
    expect(cfg.providerOverrides.glm?.baseURL).toBe('https://existing.example.com/v1');
    expect(cfg.baseURL).toBe('');
  });

  it('does not migrate the global Base URL for non-built-in providers', () => {
    // Custom providers own their endpoint on their entry — a leftover global
    // value is meaningless for them and must not surface as an override.
    seedConfig({
      provider: 'my-custom',
      baseURL: 'https://custom.example.com/v1',
    });
    const cfg = loadConfig()!;
    expect(cfg.baseURL).toBe('');
    expect(cfg.providerOverrides).toEqual({});
    expect(cfg.configVersion).toBe(18);
  });

  it('persists the migrated config back to storage (idempotent re-read)', () => {
    seedConfig({
      provider: 'qwen',
      baseURL: 'https://gateway.example.com/v1',
    });
    loadConfig();
    const persisted = JSON.parse(mem[STORAGE_KEY]!) as PureConfig;
    expect(persisted.configVersion).toBe(18);
    expect(persisted.baseURL).toBe('');
    expect(persisted.providerOverrides.qwen?.baseURL).toBe('https://gateway.example.com/v1');
    // A second read must not re-migrate or change anything.
    invalidateConfigCache();
    const again = loadConfig()!;
    expect(again.configVersion).toBe(18);
    expect(again.baseURL).toBe('');
    expect(again.providerOverrides.qwen?.baseURL).toBe('https://gateway.example.com/v1');
  });

  it('flips autoContinue on once when migrating a pre-v14 config', () => {
    const v13 = {
      configVersion: 13,
      provider: 'qwen',
      baseURL: '',
      autoContinue: false,
      providerOverrides: { qwen: { baseURL: 'https://mirror.example.com/v1' } },
    };
    mem[STORAGE_KEY] = JSON.stringify(v13);
    const cfg = loadConfig()!;
    expect(cfg.providerOverrides.qwen?.baseURL).toBe('https://mirror.example.com/v1');
    expect(cfg.configVersion).toBe(18);
    // v14: long-task auto-continue becomes default-on for existing configs.
    expect(cfg.autoContinue).toBe(true);
    // Migrated → persisted; a re-read is stable and does NOT re-flip an
    // explicit user opt-out.
    invalidateConfigCache();
    const again = loadConfig()!;
    expect(again.autoContinue).toBe(true);
    mem[STORAGE_KEY] = JSON.stringify({ ...JSON.parse(mem[STORAGE_KEY]!), configVersion: 14, autoContinue: false });
    invalidateConfigCache();
    const explicitOff = loadConfig()!;
    expect(explicitOff.autoContinue).toBe(false);
    expect(explicitOff.configVersion).toBe(18);
  });

  it('chains older migrations (v1 → v11) without breaking the final state', () => {
    mem[STORAGE_KEY] = JSON.stringify({
      provider: 'glm',
      baseURL: 'https://gateway.example.com/v1',
      apiKey: 'sk-legacy',
      model: 'glm-5.2',
      toolBrowser: false, // pre-v2 decorative false must be restored
    });
    const cfg = loadConfig()!;
    expect(cfg.configVersion).toBe(18);
    expect(cfg.toolBrowser).toBe(true); // v2 restored the real gate
    expect(cfg.baseURL).toBe(''); // v10 scrubbed the global field
    expect(cfg.providerOverrides.glm?.baseURL).toBe('https://gateway.example.com/v1');
    expect(cfg.mcpServers.some(s => s.name === 'web-search')).toBe(true); // v3
    expect(cfg.hubSkills).toEqual([]); // v4
    expect(cfg.customProviders).toEqual([]); // v5
    expect(cfg.mcpExcludedPrefixes).toEqual([]); // v9
  });
});

describe('config v11 migration — scrub registry-default override leftovers', () => {
  it('removes a trailing-slash copy of a registry default from its own provider', () => {
    // e.g. the v10 migration could have carried 'https://dashscope.…/v1/'
    // (exact string differs from the registry → migrated) — v11 normalizes
    // and recognizes it as the default again, so the card shows the clean
    // official endpoint.
    seedConfig({
      provider: 'qwen',
      providerOverrides: { qwen: { baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1/' } },
    });
    const cfg = loadConfig()!;
    expect(cfg.providerOverrides).toEqual({});
    expect(cfg.configVersion).toBe(18);
  });

  it('removes a cross-provider default (DashScope URL sitting on DeepSeek)', () => {
    // The hijack-era contamination: a DashScope URL stored as DeepSeek's
    // override. It equals a registry default → scrub, restoring DeepSeek's
    // official endpoint.
    seedConfig({
      provider: 'deepseek-openai',
      providerOverrides: {
        'deepseek-openai': { baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
      },
    });
    const cfg = loadConfig()!;
    expect(cfg.providerOverrides).toEqual({});
  });

  it('keeps a genuine custom endpoint override', () => {
    seedConfig({
      provider: 'glm',
      providerOverrides: { glm: { baseURL: 'https://my-gateway.example.com/v1' } },
    });
    const cfg = loadConfig()!;
    expect(cfg.providerOverrides.glm?.baseURL).toBe('https://my-gateway.example.com/v1');
  });

  it('drops only the default endpoint, keeping sibling override fields', () => {
    seedConfig({
      provider: 'glm',
      providerOverrides: {
        glm: { name: 'GLM 网关', baseURL: 'https://open.bigmodel.cn/api/paas/v4', hasApiKey: true },
      },
    });
    const cfg = loadConfig()!;
    expect(cfg.providerOverrides.glm?.baseURL).toBeUndefined();
    expect(cfg.providerOverrides.glm?.name).toBe('GLM 网关');
    expect(cfg.providerOverrides.glm?.hasApiKey).toBe(true);
  });

  it('case/whitespace variants of a default are scrubbed too', () => {
    seedConfig({
      provider: 'glm',
      providerOverrides: { glm: { baseURL: '  HTTPS://OPEN.BIGMODEL.CN/API/PAAS/V4/  ' } },
    });
    const cfg = loadConfig()!;
    expect(cfg.providerOverrides).toEqual({});
  });
});

describe('config v12 migration — DeepSeek is ONE provider', () => {
  it('repoints the active provider from the retired anthropic id', () => {
    seedConfig({ provider: 'deepseek-anthropic', model: 'deepseek-v4-flash' });
    const cfg = loadConfig()!;
    expect(cfg.provider).toBe('deepseek-openai');
    expect(cfg.model).toBe('deepseek-v4-flash');
  });

  it('merges the retired model library into deepseek-openai', () => {
    seedConfig({
      provider: 'deepseek-openai',
      providerModels: {
        'deepseek-anthropic': ['deepseek-reasoner', 'deepseek-chat'],
        'deepseek-openai': ['deepseek-v4-flash'],
      },
    });
    const cfg = loadConfig()!;
    expect(cfg.providerModels['deepseek-anthropic']).toBeUndefined();
    expect(cfg.providerModels['deepseek-openai']).toEqual(['deepseek-v4-flash', 'deepseek-reasoner', 'deepseek-chat']);
  });

  it('merges the retired override into deepseek-openai without clobbering existing fields', () => {
    seedConfig({
      provider: 'deepseek-anthropic',
      providerOverrides: {
        'deepseek-anthropic': { name: 'DeepSeek 网关', hasApiKey: true },
        'deepseek-openai': { baseURL: 'https://gateway.example.com/v1' },
      },
    });
    const cfg = loadConfig()!;
    expect(cfg.providerOverrides['deepseek-anthropic']).toBeUndefined();
    expect(cfg.providerOverrides['deepseek-openai']).toEqual({
      baseURL: 'https://gateway.example.com/v1',
      name: 'DeepSeek 网关',
      hasApiKey: true,
    });
  });

  it('at v15, only the v16 sandbox reset applies; explicit opt-outs survive', () => {
    const raw = JSON.stringify({ configVersion: 15, provider: 'glm', model: 'glm-5.2', autoContinue: false, permissionMode: 'confirm', autoPermWrite: false, autoPermCmd: false });
    mem[STORAGE_KEY] = raw;
    const cfg = loadConfig()!;
    // v16 (2026-09-21) turns the command sandbox off ONCE — the flag never
    // had a Settings toggle, so the persisted `true` was gatherForm
    // backfill, not a deliberate choice.
    expect(cfg.configVersion).toBe(18);
    expect(cfg.sandboxCommands).toBe(false);
    // Deliberate opt-outs for the OTHER flipped defaults stay byte-identical
    // (v14 flipped auto-continue once, v15 flipped auto-allow once) — v16
    // touches nothing else.
    expect(cfg.autoContinue).toBe(false);
    expect(cfg.permissionMode).toBe('confirm');
    expect(cfg.autoPermWrite).toBe(false);
    expect(cfg.autoPermCmd).toBe(false);
  });

  it('at v16, only the v17 githubMirror flip applies; explicit opt-outs survive', () => {
    const raw = JSON.stringify({ configVersion: 16, provider: 'glm', model: 'glm-5.2', autoContinue: false, permissionMode: 'confirm', autoPermWrite: false, autoPermCmd: false, sandboxCommands: true });
    mem[STORAGE_KEY] = raw;
    const cfg = loadConfig()!;
    // v17（2026-10-31）只翻旧默认 githubMirror 'direct' → 'auto'；fixture 里
    // 没有 githubMirror（并入默认即 'auto'），所以其余一字不动。
    expect(cfg.configVersion).toBe(18);
    expect(cfg.githubMirror).toBe('auto');
    // Even a hand-edited sandbox opt-in (the flag's only entry point) is
    // preserved as-is.
    expect(cfg.sandboxCommands).toBe(true);
    expect(cfg.autoContinue).toBe(false);
    expect(cfg.permissionMode).toBe('confirm');
  });

  it('stays put when the config is already at v18', () => {
    const raw = JSON.stringify({ configVersion: 18, provider: 'glm', model: 'glm-5.2', autoContinue: false, permissionMode: 'confirm', autoPermWrite: false, autoPermCmd: false, sandboxCommands: true, githubMirror: 'direct' });
    mem[STORAGE_KEY] = raw;
    const cfg = loadConfig()!;
    expect(cfg.configVersion).toBe(18);
    // Already at the newest schema → no rewrite; even the explicit accel-off
    // choice saved after the migration is preserved.
    expect(cfg.githubMirror).toBe('direct');
    expect(cfg.sandboxCommands).toBe(true);
    expect(mem[STORAGE_KEY]).toBe(raw);
  });
});

describe('config v15 migration — authorization prompts off by default', () => {
  it('flips the old ask-first defaults to auto-allow once', () => {
    // A legacy config still carrying the pre-v15 defaults: every tool call
    // asked, writes and shell commands waited on a dialog. The product runs
    // without waiting now — the old defaults inherit the new auto behavior.
    seedConfig({
      provider: 'deepseek-openai',
      permissionMode: 'confirm',
      autoPermWrite: false,
      autoPermCmd: false,
    });
    const cfg = loadConfig()!;
    expect(cfg.permissionMode).toBe('auto');
    expect(cfg.autoPermWrite).toBe(true);
    expect(cfg.autoPermCmd).toBe(true);
    expect(cfg.configVersion).toBe(18);
  });

  it('never downgrades an explicit stronger choice (restricted stays)', () => {
    // 'restricted' was never the old default — it is a deliberate read-only
    // intent, so the migration must not touch it.
    seedConfig({ provider: 'deepseek-openai', permissionMode: 'restricted' });
    const cfg = loadConfig()!;
    expect(cfg.permissionMode).toBe('restricted');
    expect(cfg.configVersion).toBe(18);
  });

  it('does not re-flip a deliberate opt-out saved after the migration', () => {
    seedConfig({
      provider: 'deepseek-openai',
      permissionMode: 'auto',
      autoPermWrite: true,
      autoPermCmd: true,
    });
    loadConfig();
    mem[STORAGE_KEY] = JSON.stringify({ ...JSON.parse(mem[STORAGE_KEY]!), configVersion: 15, permissionMode: 'confirm', autoPermWrite: false, autoPermCmd: false });
    invalidateConfigCache();
    const optOut = loadConfig()!;
    expect(optOut.permissionMode).toBe('confirm');
    expect(optOut.autoPermWrite).toBe(false);
    expect(optOut.autoPermCmd).toBe(false);
    expect(optOut.configVersion).toBe(18);
  });
});

describe('config v17 migration — GitHub 加速默认智能 auto', () => {
  it('翻一次旧默认 direct → auto；迁移后再显式关掉不被二次翻转', () => {
    // 旧下拉/设置开关本就能显式选 direct；这次一次性翻转依据的是产品定调
    // （2026-10-31：加速交给智能体自动决策，不靠人工开关）。auto 证据先行，
    // 直连健康时绝不碰镜像；翻转后显式关闭不被二次翻转。
    seedConfig({ provider: 'glm', githubMirror: 'direct' });
    const cfg = loadConfig()!;
    expect(cfg.githubMirror).toBe('auto');
    expect(cfg.configVersion).toBe(18);
    // 迁移落盘后用户显式关（direct）→ configVersion 已 17 → 不再翻。
    mem[STORAGE_KEY] = JSON.stringify({ ...JSON.parse(mem[STORAGE_KEY]!), githubMirror: 'direct' });
    invalidateConfigCache();
    expect(loadConfig()!.githubMirror).toBe('direct');
  });

  it('显式选过的节点与陈旧 key 各归其位', () => {
    seedConfig({ provider: 'glm', githubMirror: 'ghfast' });
    expect(loadConfig()!.githubMirror).toBe('ghfast');
    seedConfig({ provider: 'glm', githubMirror: 'nope' });
    invalidateConfigCache();
    // load 不做归一化：陈旧 key 原样保留，由使用点（normalizeGithubMirrorKey）
    // 回落到默认 auto——迁移不特殊化、不替用户改手改值。
    expect(loadConfig()!.githubMirror).toBe('nope');
  });
});

describe('phaseModels — 9.2 按阶段模型路由的加载清洗', () => {
  it('keeps well-formed entries and trims whitespace', () => {
    seedConfig({
      provider: 'glm',
      phaseModels: { think: '  glm-5.3 ', reflect: 'glm-4.5-flash' },
    });
    const cfg = loadConfig()!;
    expect(cfg.phaseModels).toEqual({ think: 'glm-5.3', reflect: 'glm-4.5-flash' });
  });

  it('drops a corrupted shape instead of letting it reach the adapters', () => {
    // phaseModels 只该有三字符串字段；存储层可能被手改坏（数组/数字/空对象）。
    // 坏形状直接归 undefined —— 路由关掉，加载不炸。
    seedConfig({ provider: 'glm', phaseModels: ['glm-5.3'] });
    expect(loadConfig()!.phaseModels).toBeUndefined();

    seedConfig({ provider: 'glm', phaseModels: { think: 42, reflect: null } });
    expect(loadConfig()!.phaseModels).toBeUndefined();

    seedConfig({ provider: 'glm', phaseModels: {} });
    expect(loadConfig()!.phaseModels).toBeUndefined();
  });
});

describe('web-search 内置命令的平台默认值（v18 迁移）', () => {
  // bun 1.4.3 的 bunx 垫片在 Windows 上跑不动 @sthbryan/web-search-mcp
  // （包 bin 的 `#!/usr/bin/env -S` shebang），npx 能起——默认值必须分平台。
  const legacy = { name: 'web-search', transport: 'stdio' as const, command: ['bunx', '-y', '@sthbryan/web-search-mcp'] };

  it('Windows 上把仍是旧默认的 bunx 换成 npx', () => {
    const [out] = upgradeWebSearchCommand([legacy], true);
    expect(out.command).toEqual(['npx', '-y', '@sthbryan/web-search-mcp']);
  });

  it('Windows 上用户改过的命令不动', () => {
    const custom = { ...legacy, command: ['npx', '-y', '@other/web-search-mcp', '--port', '7070'] };
    const [out] = upgradeWebSearchCommand([custom], true);
    expect(out.command).toEqual(custom.command);
  });

  it('非 Windows 原样返回，不引入 npx 依赖', () => {
    const [out] = upgradeWebSearchCommand([legacy], false);
    expect(out.command).toEqual(legacy.command);
  });

  it('默认命令按平台取值', () => {
    expect(defaultWebSearchCommand(true)[0]).toBe('npx');
    expect(defaultWebSearchCommand(false)[0]).toBe('bunx');
  });
});

describe('scrub legacy model token budgets（2026-12-15 与 CLI 共用 scrubLegacyModelTokenBudgets）', () => {
  it('GUI 加载路径清掉手填窗口/输出，保留 reasoningEffort，并回写', () => {
    const seeded = {
      configVersion: 18,
      provider: 'glm',
      customProviders: [{
        id: 'custom001',
        name: 'relay',
        baseURL: 'https://relay.example.com/v1',
        models: ['m1'],
        defaultModel: 'm1',
        modelBudgets: { m1: { contextWindowTokens: 32000, outputReserveTokens: 4096, reasoningEffort: 'high' } },
      }],
      providerOverrides: { glm: { modelBudgets: { m: { contextWindowTokens: 64000 } } } },
    };
    mem[STORAGE_KEY] = JSON.stringify(seeded);
    const cfg = loadConfig()!;
    expect(cfg.customProviders?.[0].modelBudgets as Record<string, unknown> | undefined).toEqual({ m1: { reasoningEffort: 'high' } });
    // providerOverrides 里只剩被清的覆盖 → 整个 modelBudgets 删除
    expect(cfg.providerOverrides?.glm?.modelBudgets).toBeUndefined();
    // 回写落盘：重读同一份已清理结果
    const persisted = JSON.parse(mem[STORAGE_KEY]!) as typeof seeded;
    expect(persisted.customProviders[0].modelBudgets as Record<string, unknown> | undefined).toEqual({ m1: { reasoningEffort: 'high' } });
  });

  it('没有旧覆盖时不改配置、不触发回写', () => {
    const raw = JSON.stringify({
      configVersion: 18,
      provider: 'glm',
      customProviders: [{ id: 'c1', modelBudgets: { m: { reasoningEffort: 'low' } } }],
    });
    mem[STORAGE_KEY] = raw;
    loadConfig();
    expect(mem[STORAGE_KEY]).toBe(raw);
  });
});
