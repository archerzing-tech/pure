// src/shared/__tests__/environmentAdapters.test.ts
// P3-4：环境适配层开关清单与三类适配的显式关闭回退。

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import {
  ENVIRONMENT_ADAPTERS,
  envAdapterFlagDisabled,
  environmentAdapterEnabled,
  environmentAdapterStatus,
  githubAccelerationEnabled,
  networkRoutingEnabled,
  workbuddyBridgeEnabled,
} from '../environmentAdapters';
import { resetNetworkStateForTests } from '../network/testSupport';

let githubAccel: typeof import('../githubAccel');
let netRoute: typeof import('../netRoute');

beforeAll(async () => {
  GlobalRegistrator.register();
  githubAccel = await import('../githubAccel');
  netRoute = await import('../netRoute');
});

afterAll(() => GlobalRegistrator.unregister());

function withEnv<T>(name: string, value: string, fn: () => T): T {
  const prev = process.env[name];
  process.env[name] = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  }
}

describe('environment adapter manifest', () => {
  it('registers the three environment adapters with distinct switches and default-on semantics', () => {
    expect(ENVIRONMENT_ADAPTERS.map((a) => a.id)).toEqual([
      'workbuddy-bridge',
      'github-acceleration',
      'network-routing',
    ]);
    const switches = ENVIRONMENT_ADAPTERS.map((a) => a.switch);
    expect(new Set(switches).size).toBe(switches.length);
    for (const adapter of ENVIRONMENT_ADAPTERS) {
      expect(adapter.defaultEnabled).toBe(true);
      expect(adapter.switch.startsWith('PURE_ENV_')).toBe(true);
      expect(adapter.fallback.length).toBeGreaterThan(0);
    }
    expect(environmentsEnabled(undefined)).toBe(true);
  });

  function environmentsEnabled(env: Record<string, string | undefined> | undefined): boolean {
    return ENVIRONMENT_ADAPTERS.every((a) => environmentAdapterEnabled(a.id, env));
  }

  it('disables only on explicit 0/false/off and keeps unknown values on default', () => {
    for (const raw of ['0', 'false', 'FALSE', 'off', ' Off ']) {
      expect(envAdapterFlagDisabled('PURE_ENV_GITHUB_ACCEL', { PURE_ENV_GITHUB_ACCEL: raw })).toBe(true);
    }
    for (const raw of ['', '1', 'true', 'on', 'yes', 'nonsense']) {
      expect(envAdapterFlagDisabled('PURE_ENV_GITHUB_ACCEL', { PURE_ENV_GITHUB_ACCEL: raw })).toBe(false);
    }
    expect(githubAccelerationEnabled({})).toBe(true);
    expect(networkRoutingEnabled({ PURE_ENV_NET_ROUTING: '0' })).toBe(false);
    expect(workbuddyBridgeEnabled({ PURE_ENV_WORKBUDDY_BRIDGE: 'false' })).toBe(false);
    const status = environmentAdapterStatus({ PURE_ENV_NET_ROUTING: 'off' });
    expect(status.find((s) => s.id === 'network-routing')?.enabled).toBe(false);
    expect(status.find((s) => s.id === 'github-acceleration')?.enabled).toBe(true);
  });
});

describe('GitHub acceleration fallback when disabled', () => {
  it('returns only direct / no mirror ladder / no auto mirror-first', () => {
    withEnv('PURE_ENV_GITHUB_ACCEL', '0', () => {
      expect(githubAccelerationEnabled()).toBe(false);
      expect(githubAccel.githubFallbackPrefixes('ghfast')).toEqual(['']);
      expect(githubAccel.githubDownloadAttempts('https://github.com/o/r/releases/download/v1/a.zip', 'ghfast')).toEqual([]);
      expect(githubAccel.githubMirrorLadderPrefixes('https://raw.githubusercontent.com/', 'ghfast')).toEqual([]);
      expect(githubAccel.githubAutoMirrorFirst('https://github.com/o/r/releases/download/v1/a.zip')).toBe(false);
    });
    expect(githubAccel.githubFallbackPrefixes('ghfast').length).toBeGreaterThan(1);
  });
});

describe('network routing fallback when disabled', () => {
  it('uses direct-first with generic proxy fallback and no classification/learning', () => {
    resetNetworkStateForTests();
    withEnv('PURE_ENV_NET_ROUTING', '0', () => {
      expect(networkRoutingEnabled()).toBe(false);
      expect(netRoute.resolveNetRoute('https://api.openai.com', true, Date.now(), 'http://127.0.0.1:7890')).toBe('direct');
      expect(netRoute.netRouteProxyPair('https://api.openai.com/v1', 'http://127.0.0.1:7890')).toEqual({
        proxyUrl: '',
        fallbackProxyUrl: 'http://127.0.0.1:7890',
        host: 'api.openai.com',
      });
      expect(netRoute.netRouteSurfacePair('web_search', 'http://127.0.0.1:7890')).toEqual({
        proxyUrl: '',
        fallbackProxyUrl: 'http://127.0.0.1:7890',
      });
      expect(netRoute.resolveNetRoute('http://127.0.0.1:8080', true)).toBe('direct');
      netRoute.recordNetOutcome('https://api.openai.com', 'proxy', true);
      expect(netRoute.directRouteAlive('https://api.openai.com')).toBe(false);
      expect(netRoute.directRouteDead('https://api.openai.com')).toBe(false);
      expect(netRoute.directLatencyEmaOf('https://api.openai.com')).toBeUndefined();
    });
    resetNetworkStateForTests();
  });
});

// 三个桥脚本是 POSIX/launchd 专用（sh + macOS 路径），没有 sh 的 Windows 环境跳过，
// 否则 spawnSync('sh', ...) 会报 ENOENT 把用例拖红。
(process.platform === 'win32' ? describe.skip : describe)('WorkBuddy bridge external script switch', () => {
  it('launcher exits cleanly without starting node when the adapter is disabled', () => {
    const script = join(import.meta.dir, '../../../scripts/workbuddy-hy4-bridge.sh');
    const res = spawnSync('sh', [script], {
      env: { ...process.env, PURE_ENV_WORKBUDDY_BRIDGE: '0' },
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);
    expect(res.stderr).toContain('PURE_ENV_WORKBUDDY_BRIDGE');
  });

  it('mjs bridge exits cleanly before binding a port when the adapter is disabled', () => {
    const script = join(import.meta.dir, '../../../scripts/workbuddy-hy4-bridge.mjs');
    const res = spawnSync(process.execPath, [script], {
      env: { ...process.env, PURE_ENV_WORKBUDDY_BRIDGE: 'off' },
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);
    expect(res.stderr).toContain('PURE_ENV_WORKBUDDY_BRIDGE');
  });

  it('installer refuses to install when the adapter is disabled', () => {
    const script = join(import.meta.dir, '../../../scripts/install-workbuddy-hy4-bridge.sh');
    const res = spawnSync('sh', [script], {
      env: { ...process.env, PURE_ENV_WORKBUDDY_BRIDGE: 'false' },
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);
    expect(res.stderr).toContain('PURE_ENV_WORKBUDDY_BRIDGE');
  });
});
