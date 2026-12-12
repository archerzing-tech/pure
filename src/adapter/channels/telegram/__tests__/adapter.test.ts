import { describe, it, expect } from 'bun:test';
import { createTelegramAdapter, telegramCapabilities } from '../index';
import type { TelegramInlineButton, TelegramRawMessage, TelegramTransport, TelegramTransportHandlers } from '../types';
import type { ChannelRuntimeContext, InboundEvent } from '../../../../channels/types';

interface MockTransport extends TelegramTransport {
  handlers?: TelegramTransportHandlers;
  texts: Array<{ chatId: string; text: string; buttons?: TelegramInlineButton[] }>;
  rich: Array<{ chatId: string; text: string; buttons?: TelegramInlineButton[] }>;
  images: Array<{ chatId: string; name: string; bytes: number }>;
  richFails?: boolean;
}

function mockTransport(): MockTransport {
  const transport: MockTransport = {
    texts: [],
    rich: [],
    images: [],
    async start(handlers) { transport.handlers = handlers; },
    async stop() {},
    async sendText(chatId, text, buttons) { transport.texts.push({ chatId, text, buttons }); return `tg_t${transport.texts.length}`; },
    async sendRich(chatId, text, buttons) {
      if (transport.richFails) throw new Error('sendRichMessage not supported');
      transport.rich.push({ chatId, text, buttons });
      return `tg_r${transport.rich.length}`;
    },
    async sendImage(chatId, image, name) {
      transport.images.push({ chatId, name, bytes: image.length });
      return `tg_i${transport.images.length}`;
    },
  };
  return transport;
}

function setup() {
  const transport = mockTransport();
  const inbound: InboundEvent[] = [];
  const logs: string[] = [];
  const ctx: ChannelRuntimeContext = { accountId: 'main', onInbound: (e) => inbound.push(e), log: (m) => logs.push(m) };
  const adapter = createTelegramAdapter({ accountId: 'main', transport });
  return { transport, adapter, inbound, logs, ctx };
}

describe('telegram capabilities', () => {
  it('declares plain-text delivery + inline keyboard honestly', () => {
    const caps = telegramCapabilities();
    expect(caps.chatTypes).toEqual(['dm', 'group']);
    expect(caps.streaming).toBe('none');
    expect(caps.markdown).toBe('none');
    // 遥控列表改用内联键盘（审批仍走文字双轨：send 里按 kind 分流）。
    expect(caps.buttons).toBe(true);
    expect(caps.media.images).toBe(true);
    // 出站图片由 transport 是否实现 sendImage 决定（默认无实现时如实 false）。
    expect(caps.canDeliverImages).toBe(false);
    expect(caps.requiresMentionInGroup).toBe(true);
  });

  it('enables image delivery only when the transport implements sendImage', () => {
    const { adapter } = setup();
    expect(adapter.capabilities.canDeliverImages).toBe(true);
    expect(adapter.capabilities.media.images).toBe(true);
  });
});

describe('telegram adapter', () => {
  it('normalizes inbound and drops channel-broadcast updates', async () => {
    const { adapter, transport, inbound, ctx } = setup();
    await adapter.start(ctx);
    transport.handlers!.onMessage({
      messageId: 1, chat: { id: 42, type: 'private' }, date: 1_700_000_000, text: 'hi', botUsername: 'pure_bot',
    });
    transport.handlers!.onMessage({
      messageId: 2, chat: { id: -77, type: 'channel', title: '广播' }, date: 1_700_000_000, text: '公告',
    });
    expect(inbound).toHaveLength(1);
    expect(inbound[0].channelId).toBe('telegram');
    expect(inbound[0].peer.kind).toBe('dm');
    expect(inbound[0].text).toBe('hi');
  });

  it('sends final answers as rich messages so markdown tables render', async () => {
    const { adapter, transport } = setup();
    const text = '| 指标 | 值 |\n| :-- | :-- |\n| 通过 | 42 |';
    const result = await adapter.send(
      { accountId: 'main', peerId: '42', peerKind: 'dm' },
      { kind: 'final', text },
    );
    expect(result.messageId).toBe('tg_r1');
    expect(transport.rich[0].text).toBe(text);
    expect(transport.texts).toHaveLength(0);
  });

  it('falls back to plain text when the server rejects rich messages', async () => {
    const { adapter, transport } = setup();
    transport.richFails = true;
    const result = await adapter.send(
      { accountId: 'main', peerId: '42', peerKind: 'dm' },
      { kind: 'final', text: '调研结论：……' },
    );
    expect(result.messageId).toBe('tg_t1');
    expect(transport.texts[0].text).toBe('调研结论：……');
  });

  it('chunks over-long finals as plain text (rich has a 32k ceiling)', async () => {
    const { transport, adapter } = setup();
    await adapter.send(
      { accountId: 'main', peerId: '42', peerKind: 'dm' },
      { kind: 'final', text: 'a'.repeat(31_000) },
    );
    expect(transport.rich).toHaveLength(0);
    expect(transport.texts.length).toBeGreaterThan(1);
    for (const frame of transport.texts) expect(frame.text.length).toBeLessThanOrEqual(4000);
  });

  it('renders command buttons as an inline keyboard (attached to the last chunk only)', async () => {
    const { adapter, transport } = setup();
    await adapter.send({ accountId: 'main', peerId: '42', peerKind: 'dm' }, {
      kind: 'notice',
      text: 'pure 桌面会话',
      buttons: [{ id: '/attach session_1', label: '1·修日志' }, { id: '/detach', label: '退出监督' }],
      final: true,
    });
    expect(transport.texts).toHaveLength(1);
    expect(transport.texts[0].buttons).toEqual([
      { data: '/attach session_1', label: '1·修日志' },
      { data: '/detach', label: '退出监督' },
    ]);
  });

  it('does not turn approval buttons into command callbacks', async () => {
    const { adapter, transport } = setup();
    await adapter.send({ accountId: 'main', peerId: '42', peerKind: 'dm' }, {
      kind: 'approval',
      text: '需要批准',
      buttons: [{ id: 'allow', label: '批准' }, { id: 'deny', label: '拒绝' }],
      approvalId: 'ap1',
    });
    expect(transport.texts[0].buttons).toBeUndefined();
    expect(transport.texts[0].text).toContain('[批准]');
  });

  it('appends the text-dual-track hint on approval frames', async () => {
    const { transport, adapter } = setup();
    await adapter.send(
      { accountId: 'main', peerId: '42', peerKind: 'dm' },
      { kind: 'approval', text: '要执行 rm -rf 吗', approvalId: 'ap1' },
    );
    expect(transport.texts).toHaveLength(1);
    expect(transport.texts[0].text).toContain('要执行 rm -rf 吗');
    expect(transport.texts[0].text).toContain('回复 y 批准 / n 拒绝 / a 本次会话总是允许');
  });

  it('delivers attachments via sendImage and returns the last image id', async () => {
    const { adapter, transport } = setup();
    const result = await adapter.send({ accountId: 'main', peerId: '42', peerKind: 'dm' }, {
      kind: 'final',
      text: '',
      attachments: [{ name: 'diagram-1.png', mimeType: 'image/png', data: new Uint8Array([1, 2, 3]) }],
    });
    expect(transport.texts).toHaveLength(0);
    expect(transport.images).toEqual([{ chatId: '42', name: 'diagram-1.png', bytes: 3 }]);
    expect(result.messageId).toBe('tg_i1');
  });

  it('listAccountIds reports the configured account', () => {
    const { adapter } = setup();
    expect(adapter.listAccountIds()).toEqual(['main']);
  });
});
