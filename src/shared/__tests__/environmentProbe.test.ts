// src/shared/__tests__/environmentProbe.test.ts
// 阶段 1：静态机器环境的跨会话归一化测试。同一台机器两次启动（时间/公网 IP
// 等易变字段不同、空白形态不同）必须产出逐字节一致的 environmentFacts。

import { describe, expect, it } from 'bun:test';
import {
  extractStaticEnvironmentFacts,
  formatStaticEnvironmentFacts,
  parseSysInfoEnvironment,
  normalizeProbeValue,
} from '../environmentProbe';

const PROBE_BEFORE_RESTART = [
  'timezone:  Asia/Shanghai',
  'language:  zh_CN',
  'encoding:  UTF-8',
  'ip:        58.246.12.x · Shanghai, Shanghai, China · Asia/Shanghai',
  'time:      2026-12-30 10:00:00 CST',
  'os:        macOS 15.6 (aarch64)',
  'location:  not set',
  'runtimes:  node: v22.11.0  bun: 1.3.14  python3: Python 3.12.7  rustc: rustc 1.85.0 (abc 2025-01-01)  git: git version 2.48.1',
  'network:   proxy: none; env: none; vpn: none; reach: domestic ok, international blocked',
].join('\n');

const PROBE_AFTER_RESTART = [
  'timezone:  Asia/Shanghai',
  'language:  zh_CN',
  'encoding:  UTF-8',
  'ip:        61.170.88.x · Shanghai, Shanghai, China · Asia/Shanghai',
  'time:      2026-12-31 23:59:59 CST',
  'os:        macOS 15.6 (aarch64)',
  'location:  not set',
  'runtimes:  node: v22.11.0   bun: 1.3.14  python3: Python 3.12.7  rustc: rustc 1.85.0 (abc 2025-01-01)  git: git version 2.48.1',
  'network:   proxy: none;  env: none; vpn: none; reach: domestic ok, international blocked',
].join('\n');

describe('environmentProbe（阶段 1 跨会话归一化）', () => {
  it('折叠空白并只取稳定字段，time/ip/location 变化不影响解析结果', () => {
    const before = parseSysInfoEnvironment(PROBE_BEFORE_RESTART);
    const after = parseSysInfoEnvironment(PROBE_AFTER_RESTART);
    expect(after).toEqual(before);
    expect(before.runtimes).toContain('node: v22.11.0 bun: 1.3.14');
    expect(before.runtimes).not.toContain('\n');
    expect(before.network).toBe('proxy: none; env: none; vpn: none; reach: domestic ok, international blocked');
    expect(before.os).toBe('macOS 15.6 (aarch64)');
    expect(normalizeProbeValue('  a \n  b  ')).toBe('a b');
  });

  it('重启前后两套环境探测产出逐字节一致的 environmentFacts（含 shell 指引）', () => {
    const before = formatStaticEnvironmentFacts(parseSysInfoEnvironment(PROBE_BEFORE_RESTART));
    const after = formatStaticEnvironmentFacts(parseSysInfoEnvironment(PROBE_AFTER_RESTART));
    expect(after).toBe(before);
    expect(before).toContain('Environment runtimes (installed on this machine):');
    expect(before).toContain('Environment network (this machine):');
    expect(before).toContain('Environment shell (this machine): macOS 15.6 (aarch64)');
    // 易变字段绝不混进静态环境事实。
    expect(before).not.toContain('2026-12-31');
    expect(before).not.toContain('61.170.88.x');
  });

  it('字段顺序固定，缺字段不产空块', () => {
    const facts = formatStaticEnvironmentFacts({
      os: 'macOS 15.6 (aarch64)',
      network: 'proxy: none',
      runtimes: 'bun: 1.3.14',
    });
    const runtimesIdx = facts.indexOf('Environment runtimes');
    const networkIdx = facts.indexOf('Environment network');
    const shellIdx = facts.indexOf('Environment shell');
    expect(runtimesIdx).toBeGreaterThanOrEqual(0);
    expect(networkIdx).toBeGreaterThan(runtimesIdx);
    expect(shellIdx).toBeGreaterThan(networkIdx);
    expect(formatStaticEnvironmentFacts({})).toBe('');
  });

  it('CLI surface 保留无设置页的代理提示，GUI 文案不变', () => {
    const gui = formatStaticEnvironmentFacts({ network: 'proxy: none', runtimes: 'bun: 1.3.14', os: 'darwin arm64' });
    const cli = formatStaticEnvironmentFacts({ network: 'proxy: none', runtimes: 'bun: 1.3.14', os: 'darwin arm64' }, { surface: 'cli' });
    expect(gui).toContain('when proxy is enabled in Settings → 网络代理.');
    expect(cli).toContain('when proxy is enabled.');
    expect(cli).not.toContain('Settings → 网络代理');
    expect(cli.replace('when proxy is enabled.', 'when proxy is enabled in Settings → 网络代理.')).toBe(gui);
  });

  it('从 user turn 的 <task_context> 里只抽出静态环境块，忽略逐回合时间行与用户正文', () => {
    const env = formatStaticEnvironmentFacts(parseSysInfoEnvironment(PROBE_BEFORE_RESTART));
    const prompt = [
      '<task_context>',
      'Current date/time: 2026-12-31 10:00 (CST)',
      '',
      env,
      '',
      '<project_conventions>',
      'use bun',
      '</project_conventions>',
      '</task_context>',
      '',
      'the user request body',
    ].join('\n');
    expect(extractStaticEnvironmentFacts(prompt)).toBe(env);
    expect(extractStaticEnvironmentFacts('plain request')).toBeUndefined();
    expect(extractStaticEnvironmentFacts('<task_context>\n[environmentFacts] unchanged since the previous task_context\n</task_context>\n\nnext')).toBeUndefined();
  });
});
