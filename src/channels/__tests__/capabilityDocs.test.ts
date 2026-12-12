// 文档与代码的能力声明一致性：cn-im-channels.md 里四份能力块（飞书 / 企微 /
// 钉钉 / Telegram）必须与适配器实际导出的 ChannelCapabilities 对得上。
// 能力声明是渲染降级的唯一分支依据，文档写错一个 streaming 值，接入方就会按
// 错的语义预期（例如以为 Telegram 会逐帧编辑消息）。
import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChannelCapabilities } from '../types';
import { FEISHU_CAPABILITIES } from '../../adapter/channels/feishu';
import { WECOM_CAPABILITIES } from '../../adapter/channels/wecom';
import { dingtalkCapabilities } from '../../adapter/channels/dingtalk';
import { telegramCapabilities } from '../../adapter/channels/telegram';

const DOC = readFileSync(join(import.meta.dir, '..', '..', '..', 'docs', 'cn-im-channels.md'), 'utf8');

function capabilityBlock(marker: string): string {
  const at = DOC.indexOf(marker);
  if (at < 0) throw new Error(`docs/cn-im-channels.md 缺少章节「${marker}」`);
  const fence = DOC.indexOf('```ts', at);
  if (fence < 0) throw new Error(`章节「${marker}」缺少 ts 能力块`);
  const end = DOC.indexOf('```', fence + 5);
  if (end < 0) throw new Error(`章节「${marker}」能力块未闭合`);
  return DOC.slice(fence + 5, end);
}

function readString(block: string, key: string): string | undefined {
  return block.match(new RegExp(`\\b${key}:\\s*'([^']+)'`))?.[1];
}

function readBool(block: string, key: string): boolean | undefined {
  const raw = block.match(new RegExp(`\\b${key}:\\s*(true|false)`))?.[1];
  return raw === undefined ? undefined : raw === 'true';
}

function readChatTypes(block: string): string[] | undefined {
  const raw = block.match(/chatTypes:\s*\[([^\]]*)\]/)?.[1];
  return raw === undefined ? undefined : [...raw.matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

function readMedia(block: string): Record<string, boolean> | undefined {
  const raw = block.match(/media:\s*\{([^}]*)\}/)?.[1];
  if (raw === undefined) return undefined;
  const out: Record<string, boolean> = {};
  for (const m of raw.matchAll(/(\w+):\s*(true|false)/g)) out[m[1]] = m[2] === 'true';
  return out;
}

interface Case {
  name: string;
  marker: string;
  caps: ChannelCapabilities;
}

const CASES: Case[] = [
  { name: '飞书', marker: '### 2.3 能力声明', caps: FEISHU_CAPABILITIES },
  { name: '企业微信', marker: '### 3.3 能力声明', caps: WECOM_CAPABILITIES },
  { name: '钉钉', marker: '### 4.3 能力声明', caps: dingtalkCapabilities(true, true) },
  { name: 'Telegram', marker: '## 10. Telegram', caps: telegramCapabilities() },
];

describe('cn-im-channels capability tables', () => {
  for (const { name, marker, caps } of CASES) {
    it(`${name}：文档能力块与适配器声明一致`, () => {
      const block = capabilityBlock(marker);

      const chatTypes = readChatTypes(block);
      expect(chatTypes, `${name} 文档缺 chatTypes`).toBeDefined();
      expect(chatTypes).toEqual(caps.chatTypes);

      const streaming = readString(block, 'streaming');
      expect(streaming, `${name} 文档缺 streaming`).toBeDefined();
      expect(streaming).toBe(caps.streaming);

      const markdown = readString(block, 'markdown');
      expect(markdown, `${name} 文档缺 markdown`).toBeDefined();
      expect(markdown).toBe(caps.markdown);

      for (const key of ['buttons', 'editMessages', 'requiresMentionInGroup'] as const) {
        const documented = readBool(block, key);
        expect(documented, `${name} 文档缺 ${key}`).toBeDefined();
        expect(documented).toBe(caps[key]);
      }

      const media = readMedia(block);
      expect(media, `${name} 文档缺 media`).toBeDefined();
      expect(media).toEqual(caps.media);

      // 表格排版是 2026-12 新增的能力位：文档写了就必须与代码一致。
      const tables = readBool(block, 'markdownTables');
      if (tables !== undefined) expect(tables).toBe(caps.markdownTables === true);
    });
  }

  it('四份能力块都存在且各自独立', () => {
    const blocks = CASES.map(({ marker }) => capabilityBlock(marker));
    expect(new Set(blocks).size).toBe(CASES.length);
    for (const block of blocks) expect(block).toContain('chatTypes');
  });
});
