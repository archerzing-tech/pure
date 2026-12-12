import { describe, it, expect } from 'bun:test';
import { createWeComAdapter, WECOM_CAPABILITIES } from '../index';
import type { WeComRawMessage, WeComSendTarget, WeComTransport, WeComTransportHandlers } from '../types';
import type { ChannelRuntimeContext, InboundEvent } from '../../../../channels/types';

interface MockTransport extends WeComTransport {
  handlers?: WeComTransportHandlers;
  markdowns: Array<{ target: WeComSendTarget; content: string }>;
  cards: Array<{ target: WeComSendTarget; card: unknown }>;
  opened: Array<{ target: WeComSendTarget; content: string }>;
  updates: Array<{ streamId: string; content: string; finish: boolean }>;
  streamUnavailable?: boolean;
}

function mockTransport(): MockTransport {
  const transport: MockTransport = {
    markdowns: [],
    cards: [],
    opened: [],
    updates: [],
    async start(handlers) { transport.handlers = handlers; },
    async stop() {},
    async sendMarkdown(target, content) {
      transport.markdowns.push({ target, content });
      return `md_${transport.markdowns.length}`;
    },
    async sendTemplateCard(target, card) {
      transport.cards.push({ target, card });
      return `card_${transport.cards.length}`;
    },
    async openStream(target, content) {
      if (transport.streamUnavailable) throw new Error('no fresh callback');
      transport.opened.push({ target, content });
      return `wcs_${transport.opened.length}`;
    },
    async updateStream(streamId, content, finish) {
      transport.updates.push({ streamId, content, finish });
    },
  };
  return transport;
}

function setup() {
  const transport = mockTransport();
  const inbound: InboundEvent[] = [];
  const logs: string[] = [];
  const ctx: ChannelRuntimeContext = { accountId: 'main', onInbound: (e) => inbound.push(e), log: (m) => logs.push(m) };
  const adapter = createWeComAdapter({ accountId: 'main', transport });
  return { transport, adapter, inbound, logs, ctx };
}

function raw(overrides: Partial<WeComRawMessage> = {}): WeComRawMessage {
  return { msgId: 'm1', reqId: 'r1', userId: 'u1', chatType: 'single', msgType: 'text', text: 'hi', ...overrides };
}

describe('wecom capabilities', () => {
  it('declares markdown tables and template-card buttons', () => {
    expect(WECOM_CAPABILITIES.markdown).toBe('full');
    expect(WECOM_CAPABILITIES.markdownTables).toBe(true);
    expect(WECOM_CAPABILITIES.buttons).toBe(true);
    expect(WECOM_CAPABILITIES.streaming).toBe('stream');
    expect(WECOM_CAPABILITIES.editMessages).toBe(true);
    expect(WECOM_CAPABILITIES.maxTextLength).toBe(6000);
  });
});

describe('wecom adapter', () => {
  it('drops events without a command and forwards user text', async () => {
    const { adapter, transport, inbound, ctx } = setup();
    await adapter.start(ctx);
    transport.handlers!.onMessage(raw({ msgType: 'event', eventType: 'enter_chat', text: '' }));
    transport.handlers!.onMessage(raw({ text: '跑个测试' }));
    expect(inbound).toHaveLength(1);
    expect(inbound[0]).toMatchObject({ channelId: 'wecom', text: '跑个测试' });
  });

  it('opens one stream bubble for progress and replaces it in place', async () => {
    const { adapter, transport } = setup();
    const target = { accountId: 'main', peerId: 'u1', peerKind: 'dm' as const };
    const first = await adapter.send(target, { kind: 'progress', text: '正在处理…' });
    expect(first.messageId).toBe('wcs_1');
    expect(transport.opened).toHaveLength(1);
    expect(transport.markdowns).toHaveLength(0);

    const second = await adapter.send(target, { kind: 'progress', text: '正在调用 read_file…', messageId: first.messageId });
    expect(second.messageId).toBe('wcs_1');
    expect(transport.opened).toHaveLength(1);
    expect(transport.updates).toEqual([{ streamId: 'wcs_1', content: '正在调用 read_file…', finish: false }]);
  });

  it('finishes the stream bubble with the final answer instead of a new message', async () => {
    const { adapter, transport } = setup();
    const target = { accountId: 'main', peerId: 'u1', peerKind: 'dm' as const };
    await adapter.send(target, { kind: 'progress', text: '正在处理…' });
    await adapter.editMessage!(target, 'wcs_1', { kind: 'final', text: '完成：42 pass', final: true });
    expect(transport.updates).toEqual([{ streamId: 'wcs_1', content: '完成：42 pass', finish: true }]);
    expect(transport.markdowns).toHaveLength(0);
  });

  it('falls back to markdown when no fresh callback can open a stream', async () => {
    const { adapter, transport } = setup();
    transport.streamUnavailable = true;
    const result = await adapter.send({ accountId: 'main', peerId: 'u1', peerKind: 'dm' }, { kind: 'progress', text: '正在处理…' });
    expect(result.messageId).toBe('md_1');
    expect(transport.markdowns[0].content).toBe('正在处理…');
  });

  it('sends a notice as markdown followed by a template card for buttons', async () => {
    const { adapter, transport } = setup();
    await adapter.send({ accountId: 'main', peerId: 'u1', peerKind: 'dm' }, {
      kind: 'notice',
      text: '| # | 会话 |\n| :-- | :-- |\n| 1 | 甲 |',
      buttons: [{ id: '/attach session_1', label: '1·甲' }],
      final: true,
    });
    expect(transport.markdowns).toHaveLength(1);
    expect(transport.markdowns[0].target).toEqual({ chatId: 'u1', chatType: 'single' });
    expect(transport.markdowns[0].content).toContain('| 1 | 甲 |');
    expect(transport.cards).toHaveLength(1);
    expect(transport.cards[0].target).toEqual({ chatId: 'u1', chatType: 'single' });
  });

  it('uses chat_type 2 for group targets', async () => {
    const { adapter, transport } = setup();
    await adapter.send({ accountId: 'main', peerId: 'wr_chat', peerKind: 'group' }, { kind: 'final', text: '完成', final: true });
    expect(transport.markdowns[0].target).toEqual({ chatId: 'wr_chat', chatType: 'group' });
  });

  it('keeps approvals on the text dual track (no command card)', async () => {
    const { adapter, transport } = setup();
    await adapter.send({ accountId: 'main', peerId: 'u1', peerKind: 'dm' }, {
      kind: 'approval',
      text: '需要批准：execute_command',
      buttons: [{ id: 'allow', label: '批准' }, { id: 'deny', label: '拒绝' }],
      approvalId: 'ap1',
    });
    expect(transport.cards).toHaveLength(0);
    expect(transport.markdowns[0].content).toContain('回复 y 批准');
  });

  it('does not let a card failure break the text delivery', async () => {
    const transport = mockTransport();
    transport.sendTemplateCard = async () => { throw new Error('card unsupported'); };
    const adapter = createWeComAdapter({ accountId: 'main', transport });
    const result = await adapter.send({ accountId: 'main', peerId: 'u1', peerKind: 'dm' }, {
      kind: 'notice',
      text: '有会话在跑',
      buttons: [{ id: '/attach session_1', label: '看 1' }],
      final: true,
    });
    expect(result.messageId).toBe('md_1');
  });
});
