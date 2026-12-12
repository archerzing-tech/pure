import { describe, it, expect } from 'bun:test';
import { buildCommandCard, stripLeadingMention, toInboundEvent } from '../normalize';
import type { WeComRawMessage } from '../types';

function raw(overrides: Partial<WeComRawMessage> = {}): WeComRawMessage {
  return {
    msgId: 'msg_1',
    reqId: 'req_1',
    userId: 'zhangsan',
    chatType: 'single',
    msgType: 'text',
    text: '跑一下测试',
    ...overrides,
  };
}

describe('wecom normalize', () => {
  it('strips only the leading group mention', () => {
    expect(stripLeadingMention('@pure 帮我看下 @张三 的方案')).toBe('帮我看下 @张三 的方案');
    expect(stripLeadingMention('没有提及时原样')).toBe('没有提及时原样');
  });

  it('maps a single chat message to a dm peer', () => {
    const event = toInboundEvent(raw(), 'main');
    expect(event).toMatchObject({
      channelId: 'wecom',
      accountId: 'main',
      peer: { id: 'zhangsan', kind: 'dm' },
      messageId: 'msg_1',
      text: '跑一下测试',
      addressed: true,
    });
  });

  it('maps a group message to the chatid peer and treats it as addressed', () => {
    const event = toInboundEvent(raw({ chatType: 'group', chatId: 'wr_chat', text: '@pure 在吗' }), 'main');
    expect(event?.peer).toEqual({ id: 'wr_chat', kind: 'group' });
    expect(event?.text).toBe('在吗');
    expect(event?.addressed).toBe(true);
  });

  it('turns a template-card button key into a command event', () => {
    const event = toInboundEvent(raw({
      msgType: 'event',
      eventType: 'template_card_event',
      eventKey: '/attach session_1',
      text: '',
      chatType: 'group',
      chatId: 'wr_chat',
    }), 'main');
    expect(event?.text).toBe('/attach session_1');
    expect(event?.peer).toEqual({ id: 'wr_chat', kind: 'group' });
  });

  it('drops non-command card events and enter_chat events', () => {
    expect(toInboundEvent(raw({ msgType: 'event', eventType: 'template_card_event', eventKey: 'pure' }), 'main')).toBeNull();
    expect(toInboundEvent(raw({ msgType: 'event', eventType: 'enter_chat' }), 'main')).toBeNull();
  });

  it('builds a button_interaction card with command keys', () => {
    const card = buildCommandCard([
      { id: '/attach session_1', label: '1·重构错误台账' },
      { id: '/detach', label: '退出监督' },
    ]) as { card_type: string; button_list: Array<{ key: string; text: string; style: number }> };
    expect(card.card_type).toBe('button_interaction');
    expect(card.button_list.map((b) => b.key)).toEqual(['/attach session_1', '/detach']);
    expect(card.button_list[1].style).toBe(2);
    // 平台侧按钮数量上限：超过 6 颗会溢出，构建器只取前 6。
    const many = buildCommandCard(Array.from({ length: 9 }, (_, i) => ({ id: `/attach s${i}`, label: `s${i}` }))) as { button_list: unknown[] };
    expect(many.button_list).toHaveLength(6);
  });
});
