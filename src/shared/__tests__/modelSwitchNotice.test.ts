// src/shared/__tests__/modelSwitchNotice.test.ts
// 会话内模型/供应商切换的披露判据（2026-12-24 审计 backlog）。

import { describe, expect, it } from 'bun:test';
import { detectModelSwitch, modelIdentityKey } from '../modelSwitchNotice';

describe('会话内模型切换披露判据', () => {
  it('相邻两次发出的 (provider, model) 不同 → 返回切换前后值', () => {
    const sw = detectModelSwitch(
      { provider: 'WorkBuddy', model: 'hy4-flash-free' },
      { provider: 'deepseek', model: 'deepseek-v4-flash' },
    );
    expect(sw).toEqual({
      from: { provider: 'WorkBuddy', model: 'hy4-flash-free' },
      to: { provider: 'deepseek', model: 'deepseek-v4-flash' },
    });
  });

  it('同 model 换 provider 也算一次切换', () => {
    expect(detectModelSwitch({ provider: 'a', model: 'm' }, { provider: 'b', model: 'm' })).not.toBeNull();
  });

  it('首回合无前值/同模型/残缺不算切换', () => {
    expect(detectModelSwitch(undefined, { provider: 'p', model: 'm' })).toBeNull();
    expect(detectModelSwitch({ provider: 'p', model: 'm' }, { provider: 'p', model: 'm' })).toBeNull();
    expect(detectModelSwitch({ provider: 'p', model: 'm' }, { provider: 'p', model: '' })).toBeNull();
    expect(detectModelSwitch({ provider: '', model: 'm' }, { provider: 'p', model: 'm' })).toBeNull();
    expect(modelIdentityKey({ provider: '  ', model: 'm' })).toBe('');
  });
});
