// 长连接传输的单测：用假 WebSocket 覆盖订阅、入站回调、出站帧形状与凭据拒绝。
// 不发真网，也不依赖官方 SDK。
import { describe, it, expect } from 'bun:test';
import { createWeComWsTransport } from '../wsTransport';
import type { WeComRawMessage } from '../types';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Listener = ((event: { data: string }) => void) | null;

class FakeSocket {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  static subscribeReply: (reqId: string) => unknown = (reqId) => ({ headers: { req_id: reqId }, errcode: 0, errmsg: 'ok' });

  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: Listener = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(public readonly url: string) {
    FakeSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = FakeSocket.OPEN;
      this.onopen?.();
    });
  }

  send(data: string): void {
    this.sent.push(data);
    const frame = JSON.parse(data) as { cmd?: string; headers?: { req_id?: string } };
    const reqId = frame.headers?.req_id;
    if (!frame.cmd || !reqId) return;
    if (frame.cmd === 'aibot_subscribe') {
      const payload = FakeSocket.subscribeReply(reqId);
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(payload) }));
    } else if (frame.cmd === 'aibot_send_msg' || frame.cmd === 'aibot_respond_msg') {
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ headers: { req_id: reqId }, errcode: 0, errmsg: 'ok' }) }));
    }
  }

  emit(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.();
  }
}

function makeTransport() {
  const messages: WeComRawMessage[] = [];
  const transport = createWeComWsTransport({
    botId: 'bot_1',
    secret: 'secret_1',
    wsUrl: 'ws://mock',
    webSocketImpl: FakeSocket as unknown as typeof WebSocket,
    pingIntervalMs: 60_000,
    log: () => {},
  });
  return { transport, messages };
}

describe('wecom ws transport', () => {
  it('subscribes with bot_id + secret and receives inbound messages', async () => {
    FakeSocket.instances = [];
    const { transport, messages } = makeTransport();
    await transport.start({ onMessage: (m) => messages.push(m), log: () => {} });
    const socket = FakeSocket.instances[0];
    expect(socket.url).toBe('ws://mock');
    const subscribe = JSON.parse(socket.sent[0]) as { cmd: string; body: { bot_id: string; secret: string } };
    expect(subscribe.cmd).toBe('aibot_subscribe');
    expect(subscribe.body).toEqual({ bot_id: 'bot_1', secret: 'secret_1' });

    socket.emit({
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'r1' },
      body: {
        msgid: 'm1',
        chattype: 'single',
        from: { userid: 'u1' },
        msgtype: 'text',
        text: { content: '你好' },
      },
    });
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ msgId: 'm1', userId: 'u1', chatType: 'single', text: '你好' });
    await transport.stop();
  });

  it('sends markdown with chatid + chat_type and template cards', async () => {
    FakeSocket.instances = [];
    const { transport } = makeTransport();
    await transport.start({ onMessage: () => {}, log: () => {} });
    const socket = FakeSocket.instances[0];
    await transport.sendMarkdown({ chatId: 'wr_chat', chatType: 'group' }, '| a | b |');
    await transport.sendTemplateCard({ chatId: 'u1', chatType: 'single' }, { card_type: 'button_interaction' });

    const sends = socket.sent.map((line) => JSON.parse(line) as { cmd: string; body: Record<string, unknown> });
    const markdown = sends.find((f) => f.cmd === 'aibot_send_msg' && f.body.msgtype === 'markdown');
    expect(markdown?.body).toMatchObject({ chatid: 'wr_chat', chat_type: 2, markdown: { content: '| a | b |' } });
    const card = sends.find((f) => f.cmd === 'aibot_send_msg' && f.body.msgtype === 'template_card');
    expect(card?.body).toMatchObject({ chatid: 'u1', chat_type: 1 });
    await transport.stop();
  });

  it('replies to the inbound callback with stream frames (same req_id, in-place content)', async () => {
    FakeSocket.instances = [];
    const { transport } = makeTransport();
    await transport.start({ onMessage: () => {}, log: () => {} });
    const socket = FakeSocket.instances[0];
    socket.emit({
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'r-in-1' },
      body: { msgid: 'm1', chattype: 'single', from: { userid: 'u1' }, msgtype: 'text', text: { content: '你好' } },
    });

    const streamId = await transport.openStream!({ chatId: 'u1', chatType: 'single' }, '正在处理…');
    await transport.updateStream!(streamId, '完成：42 pass', true);

    const respond = socket.sent
      .map((line) => JSON.parse(line) as { cmd: string; headers: { req_id: string }; body: { msgtype: string; stream: { id: string; finish: boolean; content: string } } })
      .filter((frame) => frame.cmd === 'aibot_respond_msg');
    expect(respond).toHaveLength(2);
    expect(respond[0].headers.req_id).toBe('r-in-1');
    expect(respond[0].body).toMatchObject({ msgtype: 'stream', stream: { id: streamId, finish: false, content: '正在处理…' } });
    expect(respond[1].body.stream).toMatchObject({ id: streamId, finish: true, content: '完成：42 pass' });
    await transport.stop();
  });

  it('refuses to open a stream without a fresh inbound callback', async () => {
    FakeSocket.instances = [];
    const { transport } = makeTransport();
    await transport.start({ onMessage: () => {}, log: () => {} });
    await expect(transport.openStream!({ chatId: 'u1', chatType: 'single' }, '占位')).rejects.toThrow(/fresh inbound callback/);
    await transport.stop();
  });

  it('rejects start when the platform refuses the subscription', async () => {
    FakeSocket.instances = [];
    FakeSocket.subscribeReply = (reqId) => ({ headers: { req_id: reqId }, errcode: 40001, errmsg: 'invalid secret' });
    const { transport } = makeTransport();
    await expect(transport.start({ onMessage: () => {}, log: () => {} })).rejects.toThrow(/40001/);
    FakeSocket.subscribeReply = (reqId) => ({ headers: { req_id: reqId }, errcode: 0, errmsg: 'ok' });
    await transport.stop();
    await sleep(0);
  });
});
