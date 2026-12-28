// src/shared/__tests__/evolutionSwitch.test.ts
// P3-3 自进化/睡眠反思 opt-in 判据：默认关闭；config=true 或
// PURE_EVOLUTION_ENABLED=1 开启；PURE_EVOLUTION_DISABLED=1 优先级最高。

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  EVOLUTION_DISABLED_ENV,
  EVOLUTION_ENABLED_ENV,
  evolutionEnvOptedIn,
  evolutionForceDisabled,
  evolutionOptedIn,
} from '../evolutionSwitch';
import { REFLECTION_DEFAULTS } from '../../harness/LessonReflector';

let savedDisabled: string | undefined;
let savedEnabled: string | undefined;

beforeEach(() => {
  savedDisabled = process.env[EVOLUTION_DISABLED_ENV];
  savedEnabled = process.env[EVOLUTION_ENABLED_ENV];
  delete process.env[EVOLUTION_DISABLED_ENV];
  delete process.env[EVOLUTION_ENABLED_ENV];
});

afterEach(() => {
  if (savedDisabled === undefined) delete process.env[EVOLUTION_DISABLED_ENV];
  else process.env[EVOLUTION_DISABLED_ENV] = savedDisabled;
  if (savedEnabled === undefined) delete process.env[EVOLUTION_ENABLED_ENV];
  else process.env[EVOLUTION_ENABLED_ENV] = savedEnabled;
});

describe('evolution opt-in switch (P3-3)', () => {
  it('is off by default and for omitted/false config values', () => {
    expect(evolutionForceDisabled()).toBe(false);
    expect(evolutionEnvOptedIn()).toBe(false);
    expect(evolutionOptedIn(undefined)).toBe(false);
    expect(evolutionOptedIn(false)).toBe(false);
    expect(REFLECTION_DEFAULTS.enabled).toBe(false);
  });

  it('turns on with config.skills.evolution=true or PURE_EVOLUTION_ENABLED=1', () => {
    expect(evolutionOptedIn(true)).toBe(true);
    process.env[EVOLUTION_ENABLED_ENV] = '1';
    expect(evolutionEnvOptedIn()).toBe(true);
    expect(evolutionOptedIn(false)).toBe(true);
    expect(evolutionOptedIn(undefined)).toBe(true);
  });

  it('PURE_EVOLUTION_DISABLED=1 force-disables over config and enable env', () => {
    process.env[EVOLUTION_ENABLED_ENV] = '1';
    process.env[EVOLUTION_DISABLED_ENV] = '1';
    expect(evolutionForceDisabled()).toBe(true);
    expect(evolutionEnvOptedIn()).toBe(false);
    expect(evolutionOptedIn(true)).toBe(false);
  });

  it('ignores non-1 values (only explicit 1 opts in or force-disables)', () => {
    process.env[EVOLUTION_ENABLED_ENV] = 'true';
    expect(evolutionOptedIn(undefined)).toBe(false);
    process.env[EVOLUTION_ENABLED_ENV] = '1';
    process.env[EVOLUTION_DISABLED_ENV] = '0';
    expect(evolutionOptedIn(undefined)).toBe(true);
  });
});
