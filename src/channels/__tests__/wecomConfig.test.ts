// 企业微信配置的端到端校验：channels.json 的 wecom 条目要能被接受、materialize
// 出账号（botId + secretRef），并在文档里查得到同样的键——配置与文档漂移是接入
// 时最常见的坑（照文档写却加载不了，或加载了却没写怎么配）。
import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { materializeChannelsConfig, validateChannelsConfig } from '../config';

const raw = {
  enabled: true,
  channels: {
    wecom: {
      enabled: true,
      dmPolicy: 'pairing',
      accounts: { main: { botId: 'aib_demo', secretRef: 'wecom.botSecret' } },
    },
  },
  bindings: [{ match: { channel: 'wecom' }, workspace: '/tmp/project', permissionMode: 'PLAN' }],
};

describe('wecom channels.json', () => {
  it('accepts a wecom entry with botId + secretRef', () => {
    expect(validateChannelsConfig(raw)).toEqual([]);
  });

  it('materializes the account and keeps unknown account keys intact', () => {
    const config = materializeChannelsConfig(raw);
    expect(config.channels.wecom).toMatchObject({
      enabled: true,
      dmPolicy: 'pairing',
      accounts: { main: { botId: 'aib_demo', secretRef: 'wecom.botSecret' } },
    });
    expect(config.bindings[0]).toMatchObject({ match: { channel: 'wecom' }, workspace: '/tmp/project' });
  });

  it('defaults enabled=true when the entry omits the flag', () => {
    const config = materializeChannelsConfig({ channels: { wecom: { accounts: { main: {} } } } });
    expect(config.channels.wecom?.enabled).toBe(true);
  });

  it('documented setup keys match what the config schema reads', () => {
    const doc = readFileSync(join(import.meta.dir, '..', '..', '..', 'docs', 'channel-setup.md'), 'utf8');
    // 配置示例与平台表：两处都必须写出 wecom 的凭据键，缺一处就会让人配错。
    const example = doc.slice(doc.indexOf('"wecom": {'), doc.indexOf('"wecom": {') + 400);
    expect(example).toContain('"botId"');
    expect(example).toContain('"secretRef"');
    expect(doc).toContain('wecom.botSecret');
    expect(doc).toMatch(/\|\s*企业微信\s*\|[^\n]*BotID/);
  });
});
