// src/__tests__/cli-config-scrub.test.ts
// CLI 侧 loadConfig 的 token 上限清理回归（2026-12-15 修复）：
// scrubLegacyModelTokenBudgets 原先只挂在 GUI 的 loadConfig 上，
// 只用 CLI 的用户手改/旧版写进 modelBudgets 的手填窗口值会继续压过
// 模型能力清单与端点探测的自动档。CLI 路径在 cliConfig.loadConfig 里
// 单独清一次，并通过 saveConfig 回写，避免每次启动重复解析旧文件。

import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, saveConfig, PURE_DIR, type PureConfig } from '../cliConfig';

const originalHome = process.env.HOME;

function writeRawConfig(raw: string): void {
  // cliConfig 在模块加载时按 HOME 算 PURE_DIR/CONFIG_PATH，常量导出后不可变；
  // 测试里通过直接写 CONFIG_PATH 文件验证真实 IO。
  writeFileSync(join(PURE_DIR, 'config.json'), raw, 'utf-8');
}

function readRawConfig(): string {
  return readFileSync(join(PURE_DIR, 'config.json'), 'utf-8');
}

describe('cliConfig.loadConfig — 清理旧版手填 token 上限并回写', () => {
  let backup: string | null = null;

  beforeEach(() => {
    // 隔离测试 HOME 已在模块加载时固定到真实 ~/.pure；改 HOME 不改变
    // 已导出的 CONFIG_PATH，所以这里备份并恢复真实配置，避免互相污染。
    try { backup = readRawConfig(); } catch { backup = null; }
  });

  afterEach(() => {
    if (backup !== null) writeFileSync(join(PURE_DIR, 'config.json'), backup, 'utf-8');
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
  });

  it('清掉 customProviders/providerOverrides 的 modelBudgets 手填值，保留 reasoningEffort 并回写', () => {
    const cfg: PureConfig = {
      provider: 'glm',
      apiKey: '',
      model: 'glm-5.2',
      customProviders: [{
        id: 'custom001', name: 'relay', baseURL: 'https://relay.example.com/v1',
        models: ['m1'], defaultModel: 'm1',
        modelBudgets: { m1: { contextWindowTokens: 32000, outputReserveTokens: 4096, reasoningEffort: 'high' } },
      } as never],
      providerOverrides: { glm: { modelBudgets: { m: { contextWindowTokens: 64000 } } } as never },
    };
    saveConfig(cfg);
    const loaded = loadConfig()!;
    expect(loaded.customProviders?.[0].modelBudgets).toEqual({ m1: { reasoningEffort: 'high' } });
    expect(loaded.providerOverrides?.glm?.modelBudgets).toBeUndefined();
    const persisted = JSON.parse(readRawConfig()) as PureConfig;
    expect(persisted.customProviders?.[0].modelBudgets).toEqual({ m1: { reasoningEffort: 'high' } });
  });

  it('没有旧覆盖时不回写（文件内容不变）', () => {
    const cfg: PureConfig = {
      provider: 'glm', apiKey: '', model: 'glm-5.2',
      customProviders: [{ id: 'c1', name: 'n', baseURL: 'https://x.example.com/v1', models: ['m'], defaultModel: 'm', modelBudgets: { m: { reasoningEffort: 'low' } } } as never],
    };
    const raw = JSON.stringify(cfg, null, 2);
    writeRawConfig(raw);
    const loaded = loadConfig()!;
    expect(loaded.customProviders?.[0].modelBudgets).toEqual({ m: { reasoningEffort: 'low' } });
    expect(readRawConfig()).toBe(raw);
  });

  it('tmp HOME 隔离目录可写可读（环境基线）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pure-cli-scrub-'));
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ provider: 'glm', apiKey: '', model: 'm' }), 'utf-8');
    expect(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf-8')).provider).toBe('glm');
    rmSync(dir, { recursive: true, force: true });
  });
});
