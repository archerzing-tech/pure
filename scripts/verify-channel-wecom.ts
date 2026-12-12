// scripts/verify-channel-wecom.ts
// 企业微信验收：mock 长连接 transport 上跑完整 gateway 链路（适配器、路由、
// 真实 harness、工具门控都是生产代码），覆盖两件真机前必须机器验证的事：
//   1) 流式：入站占位开 stream 气泡 → 节流快照原位替换 → final 同一条气泡 finish；
//   2) 监督闭环：表格列表 + 模板卡片按钮 → 按钮 attach → 暂停中「继续」inject
//      到（假）GUI → 回合终点推送 → /stop。
// GUI 换成脚本里的假客户端，但它连的是真实 bridge WS 与真实 RemoteControl。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Gateway } from '../src/channels/gateway';
import { ChannelRegistry } from '../src/channels/registry';
import { ChannelSessionIndex } from '../src/channels/sessionIndex';
import { createWeComAdapter } from '../src/adapter/channels/wecom';
import { bridgeDiscoverPath } from '../src/channels/remoteBridgeServer';
import { defaultChannelsConfig } from '../src/channels/config';
import type { ChannelsConfig } from '../src/channels/config';
import type { WeComRawMessage, WeComSendTarget, WeComTransport, WeComTransportHandlers } from '../src/adapter/channels/wecom/types';
import type { BridgeFrame, BridgeGatewayMessage } from '../src/shared/remoteBridge';
import { createScriptedChannelFactory } from './lib/scriptedChannelAgent';

interface MockWeCom extends WeComTransport {
  handlers?: WeComTransportHandlers;
  markdowns: Array<{ target: WeComSendTarget; content: string }>;
  cards: Array<{ target: WeComSendTarget; card: unknown }>;
  opened: Array<{ target: WeComSendTarget; content: string; reqId: string }>;
  updates: Array<{ streamId: string; content: string; finish: boolean }>;
  /** 最近一次入站回调时刻：openStream 必须回在新鲜回调上（与真 transport 同纪律）。 */
  lastInboundAt?: number;
  lastInboundReq?: string;
}

function mockTransport(): MockWeCom {
  const transport: MockWeCom = {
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
      if (!transport.lastInboundAt || Date.now() - transport.lastInboundAt > 5 * 60_000) {
        throw new Error('wecom stream: no fresh inbound callback to reply to');
      }
      transport.opened.push({ target, content, reqId: transport.lastInboundReq ?? '' });
      return `wcs_${transport.opened.length}`;
    },
    async updateStream(streamId, content, finish) {
      transport.updates.push({ streamId, content, finish });
    },
  };
  return transport;
}

function emitText(transport: MockWeCom, text: string, id: string): void {
  transport.lastInboundAt = Date.now();
  transport.lastInboundReq = `req_${id}`;
  const raw: WeComRawMessage = { msgId: id, reqId: `req_${id}`, userId: 'u1', chatType: 'single', msgType: 'text', text };
  transport.handlers!.onMessage(raw);
}

/** 模板卡片按钮回执：event_key 就是命令原文。 */
function clickCard(transport: MockWeCom, command: string, id: string): void {
  transport.lastInboundAt = Date.now();
  transport.lastInboundReq = `req_${id}`;
  transport.handlers!.onMessage({
    msgId: id,
    reqId: `req_${id}`,
    userId: 'u1',
    chatType: 'single',
    msgType: 'event',
    eventType: 'template_card_event',
    eventKey: command,
    text: '',
  });
}

interface MockGui {
  received: BridgeGatewayMessage[];
  send(message: unknown): void;
  close(): void;
}

async function connectGui(pureDir: string): Promise<MockGui> {
  const discover = JSON.parse(readFileSync(bridgeDiscoverPath(pureDir), 'utf8')) as { port: number };
  const socket = new WebSocket(`ws://127.0.0.1:${discover.port}/internal/bridge`);
  const received: BridgeGatewayMessage[] = [];
  socket.onmessage = (event) => {
    try {
      received.push(JSON.parse(String(event.data)) as BridgeGatewayMessage);
    } catch {
      // 非协议帧忽略。
    }
  };
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('bridge ws connect timeout')), 5000);
    socket.onopen = () => { clearTimeout(timer); resolve(); };
    socket.onerror = () => { clearTimeout(timer); reject(new Error('bridge ws connect failed')); };
  });
  return { received, send: (message) => socket.send(JSON.stringify(message)), close: () => socket.close() };
}

function configFor(workspace: string, bridgePort: number): ChannelsConfig {
  const config = defaultChannelsConfig();
  config.enabled = true;
  config.gateway.port = bridgePort;
  config.channels = { wecom: { enabled: true, dmPolicy: 'open', accounts: { main: {} } } };
  config.default = { workspace: null, permissionMode: 'PLAN', toolProfile: 'readonly', evolutionEnabled: false };
  config.bindings = [{ match: { channel: 'wecom' }, workspace, permissionMode: 'NORMAL', toolProfile: 'coding' }];
  // 流式帧越密越好断言；真人观感靠节流，验收不需要。
  config.streaming.throttleMs = 0;
  return config;
}

async function waitFor(predicate: () => boolean, timeoutMs = 15_000, what = 'condition'): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`断言失败：${message}`);
}

async function main(): Promise<void> {
  const base = mkdtempSync(join(tmpdir(), 'pure-wecom-verify-'));
  const workspace = join(base, 'workspace');
  const sessionsDir = join(base, 'sessions');
  const channelsDir = join(base, 'channels');
  const pureDir = join(base, 'pure');
  const desktopSession = 'session_desk1';
  const deskDir = join(pureDir, 'sessions', desktopSession);
  mkdirSync(workspace, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(channelsDir, { recursive: true });
  mkdirSync(deskDir, { recursive: true });
  const deskStartedAt = Date.now() - 120_000;
  writeFileSync(
    join(deskDir, 'events.jsonl'),
    [
      { ts: deskStartedAt, kind: 'user_input', actor: 'gui', origin: { surface: 'gui' }, payload: { text: '重构错误台账' } },
      { ts: deskStartedAt + 8_000, kind: 'turn_settled', actor: 'gui', payload: { totalMs: 8_000 } },
    ].map((event) => JSON.stringify(event)).join('\n') + '\n',
    'utf8',
  );
  writeFileSync(join(pureDir, 'sessions', 'index.json'), JSON.stringify([{ id: desktopSession, title: '重构错误台账' }]), 'utf8');

  const transport = mockTransport();
  const registry = new ChannelRegistry({ log: () => {} });
  registry.register(createWeComAdapter({ accountId: 'main', transport }));
  const gateway = new Gateway({
    config: configFor(workspace, 18_991),
    pureDir,
    registry,
    factory: createScriptedChannelFactory({ sessionsDir }),
    lockPath: join(channelsDir, 'gateway.lock'),
    index: new ChannelSessionIndex(join(channelsDir, 'sessions.json')),
    evictionIntervalMs: 0,
    log: (m) => process.stdout.write(`  ${m}\n`),
  });

  let gui: MockGui | undefined;
  try {
    process.stdout.write('▶ 企业微信通道验收（mock transport）\n');
    await gateway.start();

    // 1) 流式：占位开气泡 → 快照原位替换 → final 同一条气泡 finish。
    const markdownsBefore = transport.markdowns.length;
    // 不发需要审批的写操作：这轮只验流式帧，别让回合卡在审批上。
    emitText(transport, '你好', 'wm_stream_1');
    await waitFor(() => transport.updates.some((u) => u.finish), 20_000, 'stream finish');
    assert(transport.opened.length === 1, `一轮回复应只开一条 stream 气泡，实际 ${transport.opened.length}`);
    assert(transport.opened[0].content === '正在处理…', `首帧应是占位文本，实际「${transport.opened[0].content}」`);
    assert(transport.opened[0].reqId === 'req_wm_stream_1', '流式帧必须回在入站回调的 req_id 上');
    assert(transport.updates.length >= 2, '应至少有一帧续帧 + 一帧收尾（原位替换而非新消息）');
    const finish = transport.updates[transport.updates.length - 1];
    assert(finish.finish === true && finish.streamId === 'wcs_1', 'final 应给同一条气泡发 finish');
    assert(finish.content.includes('脚本化适配器'), `final 内容应是完整回答，实际「${finish.content}」`);
    assert(transport.markdowns.length === markdownsBefore, '流式成功时不应再新发 markdown 消息（否则同一回答发两遍）');
    process.stdout.write(`  ✓ 流式：1 条气泡、${transport.updates.length} 帧原位替换、final finish\n`);

    // 2) 列表：企微声明 markdownTables → 表格正文 + 模板卡片按钮。
    gui = await connectGui(pureDir);
    const desktop = gui;
    desktop.send({ type: 'hello', sessions: [{ sessionId: desktopSession, running: false, paused: true, step: 3 }] });
    await new Promise((r) => setTimeout(r, 100));

    const markdownsBeforeList = transport.markdowns.length;
    const cardsBeforeList = transport.cards.length;
    emitText(transport, '有哪些会话在跑', 'wm_sup_1');
    await waitFor(() => transport.cards.length > cardsBeforeList, 8000, 'session list card');
    const listMarkdown = transport.markdowns.slice(markdownsBeforeList).map((m) => m.content).join('\n');
    assert(listMarkdown.includes('| # | 会话 | 状态 | 最近 |'), '企微列表应使用 markdown 表格');
    assert(listMarkdown.includes('重构错误台账'), '表格应包含桌面会话标题');
    assert(listMarkdown.includes('⏸ 已暂停'), '表格应显示 GUI 上报的暂停态');
    const listCard = JSON.stringify(transport.cards[transport.cards.length - 1].card);
    assert(listCard.includes('/attach session_desk1'), '模板卡片按钮的 key 应是 attach 命令');
    process.stdout.write('  ✓ 监督列表：表格正文 + 模板卡片按钮\n');

    // 3) 按钮 attach → 回执；暂停中「继续」→ inject 到假 GUI。
    clickCard(transport, `/attach ${desktopSession}`, 'wm_sup_2');
    await waitFor(() => transport.markdowns.some((m) => m.content.includes('已附着')), 8000, 'attach receipt');
    const attachText = transport.markdowns.find((m) => m.content.includes('已附着'))!.content;
    assert(attachText.includes('重构错误台账'), '附着回执应带会话标题');
    assert(attachText.includes('⏸ 已暂停'), '附着回执应带暂停态与「继续」指引');

    emitText(transport, '继续', 'wm_sup_3');
    await waitFor(
      () => desktop.received.some((m) => m.type === 'inject' && m.sessionId === desktopSession && m.text === '继续'),
      8000,
      'inject 继续 to gui',
    );
    await waitFor(() => transport.markdowns.some((m) => m.content.includes('已送达桌面')), 5000, 'inject ack');
    process.stdout.write('  ✓ 按钮 attach：暂停 → 继续 inject 送达假 GUI\n');

    // 4) 终点推送 + /stop。
    const turnFrame: BridgeFrame = { kind: 'turn', text: '✓ 回合完成 · 重构错误台账 · 42 个测试通过' };
    desktop.send({ type: 'projection', sessionId: desktopSession, frame: turnFrame });
    await waitFor(() => transport.markdowns.some((m) => m.content.includes('42 个测试通过')), 8000, 'turn projection');
    emitText(transport, '/stop', 'wm_sup_4');
    await waitFor(
      () => desktop.received.some((m) => m.type === 'stop' && m.sessionId === desktopSession),
      8000,
      'stop to gui',
    );
    process.stdout.write('  ✓ 终点推送与 /stop 均送达监督私信/假 GUI\n');

    process.stdout.write('✅ verify:channel-wecom PASS\n');
  } finally {
    gui?.close();
    await gateway.stop();
    rmSync(base, { recursive: true, force: true });
  }
}

main().catch((err) => {
  process.stderr.write(`❌ verify:channel-wecom FAIL: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
