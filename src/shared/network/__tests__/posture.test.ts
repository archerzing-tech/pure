// src/shared/network/__tests__/posture.test.ts
// 网络现状识别的契约：多信号组合判例（直连死活、慢直连、代理健康、账本
// 证据）与优先级——硬证据（死/活结局）永远压过软信号（时延）。只认实测，
// 不认时区/区域：无证据恒 unknown。GitHub 加速只是第一个消费者（见
// githubAccel 的 githubAutoMirrorFirst），本文件锁的是 posture 自身的读侧
// 语义。

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { resetNetworkStateForTests } from '../testSupport';

let postureMod: typeof import('../posture');
let netRoute: typeof import('../../netRoute');
let ledger: typeof import('../ledger');

beforeAll(async () => {
  GlobalRegistrator.register();
  postureMod = await import('../posture');
  netRoute = await import('../../netRoute');
  ledger = await import('../ledger');
});

beforeEach(() => resetNetworkStateForTests());

afterAll(() => GlobalRegistrator.unregister());

const GH = 'github.com';
const P = 'http://127.0.0.1:7890';

describe('networkPosture · 直连面', () => {
  it('无任何证据：direct=unknown，不降档、不猜测', () => {
    const p = postureMod.networkPosture(GH);
    expect(p.direct).toBe('unknown');
    expect(p.reasons).toEqual([]);
  });

  it('直连死期 → dead；直连刚跑通 → alive（且覆盖慢样本）', () => {
    netRoute.recordNetOutcome(GH, 'direct', false);
    expect(postureMod.networkPosture(GH).direct).toBe('dead');
    netRoute.resetLearnedRoutes();
    netRoute.recordNetOutcome(GH, 'direct', true);
    expect(postureMod.networkPosture(GH).direct).toBe('alive');
    // 刚跑通时 netRoute 双槽 EMA 读口返回 > 阈值样本也不翻面为 slow：
    // alive 是「现在能用」的证据，比历史慢样本新（与 netRoute 写侧同语义）。
    const p = postureMod.networkPosture(GH, {}, Date.now(), () => 9000);
    expect(p.direct).toBe('alive');
  });

  it('慢直连：账本 headersEwma 超阈值 → slow；EMA 读口单独喂入亦然', () => {
    ledger.recordAttempt(
      { key: GH, class: 'vcs', idempotent: true, replayable: true, mirrorable: false, expect: 'bytes' },
      { transport: 'direct', ok: true, ms: 9000, msScope: 'headers' },
    );
    const p = postureMod.networkPosture(GH);
    expect(p.direct).toBe('slow');
    expect(p.ledgerDirectEmaMs).toBe(9000);
    ledger.resetNetLedgerForTests();
    const viaEma = postureMod.networkPosture(GH, {}, Date.now(), () => 8000);
    expect(viaEma.direct).toBe('slow');
    expect(viaEma.directLatencyEmaMs).toBe(8000);
  });

  it('账本快样本 → alive（ledger 证据面）', () => {
    ledger.recordAttempt(
      { key: GH, class: 'vcs', idempotent: true, replayable: true, mirrorable: false, expect: 'bytes' },
      { transport: 'direct', ok: true, ms: 300, msScope: 'headers' },
    );
    const p = postureMod.networkPosture(GH);
    expect(p.direct).toBe('alive');
    expect(p.reasons).toContain('direct-alive-ledger');
  });
});

describe('networkPosture · 代理面', () => {
  it('代理死期 → proxy=dead；代理活 → alive；无 proxyUrl → unknown', () => {
    netRoute.recordProxyProbe(P, false);
    expect(postureMod.networkPosture(GH, { proxyUrl: P }).proxy).toBe('dead');
    netRoute.resetLearnedRoutes();
    netRoute.recordProxyProbe(P, true, Date.now(), 200);
    expect(postureMod.networkPosture(GH, { proxyUrl: P }).proxy).toBe('alive');
    expect(postureMod.networkPosture(GH).proxy).toBe('unknown');
  });

  it('直连刚跑通 → alive（不读时区，不猜区域）', () => {
    netRoute.recordNetOutcome(GH, 'direct', true);
    const p = postureMod.networkPosture(GH);
    expect(p.direct).toBe('alive');
  });
});

describe('formatNetworkPostureLine · 诊断报告用的一行摘要', () => {
  it('无样本：直连/代理都如实 unknown，并把「无样本」写在判据里', () => {
    const line = postureMod.formatNetworkPostureLine(postureMod.networkPosture(GH));
    expect(line).toContain('网络现状（实测）:');
    expect(line).toContain('直连=unknown');
    expect(line).toContain('代理=unknown');
    expect(line).toContain('无样本');
  });

  it('慢直连带响应头 EMA（取整毫秒）；直连死 + 代理死时两面都报 dead', () => {
    ledger.recordAttempt(
      { key: GH, class: 'vcs', idempotent: true, replayable: true, mirrorable: false, expect: 'bytes' },
      { transport: 'direct', ok: true, ms: 9000.4, msScope: 'headers' },
    );
    const slow = postureMod.formatNetworkPostureLine(postureMod.networkPosture(GH));
    expect(slow).toContain('直连=slow');
    expect(slow).toContain('响应头EMA≈9000ms');
    expect(slow).toContain('direct-slow-ledger');
    ledger.resetNetLedgerForTests();
    netRoute.recordNetOutcome(GH, 'direct', false);
    netRoute.recordProxyProbe(P, false);
    const dead = postureMod.formatNetworkPostureLine(postureMod.networkPosture(GH, { proxyUrl: P }));
    expect(dead).toContain('直连=dead');
    expect(dead).toContain('代理=dead');
    expect(dead).toContain('direct-dead');
    expect(dead).toContain('proxy-dead');
  });
});
