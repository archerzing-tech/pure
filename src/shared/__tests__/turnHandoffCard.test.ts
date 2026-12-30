import { describe, expect, it } from 'bun:test';
import { buildTurnHandoffCard, HANDOFF_REQUEST_CHARS } from '../turnHandoffCard';
import type { Message } from '../types';

const user = (content: string, internal = false): Message => ({ role: 'user', content, internal: internal || undefined });
const assistant = (content: string, calls: Array<{ name: string; args: Record<string, unknown> }> = []): Message => ({
  role: 'assistant',
  content,
  toolCalls: calls.map((c, i) => ({
    id: `c${i}`,
    index: i,
    type: 'function' as const,
    function: { name: c.name, arguments: JSON.stringify(c.args) },
  })),
});

describe('buildTurnHandoffCard (2026-12-24 跨回合交接卡)', () => {
  it('列出上一轮改过的文件、跑过的命令和回复尾，不再要求整文件重读', () => {
    const messages: Message[] = [
      user('第一轮：做一个地牢游戏'),
      assistant('写好了', [{ name: 'write_file', args: { path: 'game/index.html', content: '…' } }]),
      assistant('修了钥匙门逻辑', [{ name: 'edit_file', args: { path: 'game/index.html', oldString: 'a', newString: 'b' } }]),
      assistant('跑通了', [{ name: 'execute_command', args: { command: 'node /tmp/dungeon_verify/verify.js' } }]),
      assistant('已完成 3 关、钥匙门匹配，验证通过。'),
      // 新用户消息已在转录里时，取最后一条真实用户消息为界
      user('当前的项目 UI 和交互我不满意，你来改。'),
      assistant('好的，先看现状。', [{ name: 'read_file', args: { path: 'game/index.html' } }]),
    ];
    const card = buildTurnHandoffCard(messages);
    // 最后一轮只有 read_file，不存在写/命令动作 → 不注入。
    expect(card).toBe('');
  });

  it('上一轮有写/改/命令时生成短卡；同文件先写后改记为 edit', () => {
    const messages: Message[] = [
      user('做一个游戏'),
      assistant('先写文件', [{ name: 'write_file', args: { path: 'game/index.html', content: '…' } }]),
      assistant('再改样式', [{ name: 'edit_file', args: { path: 'game/index.html', oldString: 'a', newString: 'b' } }]),
      assistant('跑验证', [
        { name: 'execute_command', args: { command: 'node verify.js' } },
        { name: 'execute_command', args: { command: 'node verify.js' } },
        { name: 'execute_command', args: { command: 'node fullrun.js' } },
      ]),
      assistant('三关都通了。'),
    ];
    const card = buildTurnHandoffCard(messages);
    expect(card).toContain('TURN HANDOFF');
    expect(card).toContain('game/index.html (edit)');
    expect(card).toContain('`node verify.js`');
    expect(card).toContain('`node fullrun.js`');
    expect(card).toContain('三关都通了');
    expect(card).toContain('do not reload the whole file');
    // 重复命令去重：verify.js 只列一次。
    expect(card.split('`node verify.js`').length - 1).toBe(1);
  });

  it('纯问答（没有写/改/命令）返回空串，零注入', () => {
    const messages: Message[] = [user('你好'), assistant('你好，有什么可以帮你？')];
    expect(buildTurnHandoffCard(messages)).toBe('');
  });

  it('请求过长会截断，内部续跑消息不作为请求来源', () => {
    const long = '做'.repeat(HANDOFF_REQUEST_CHARS + 50);
    const messages: Message[] = [
      user(long),
      assistant('好', [{ name: 'write_file', args: { path: 'a.txt', content: 'x' } }]),
      user('继续', true),
    ];
    const card = buildTurnHandoffCard(messages);
    expect(card).toContain(`${'做'.repeat(HANDOFF_REQUEST_CHARS)}…`);
    expect(card).not.toContain('"继续"');
  });

  it('剥掉宿主注入块再摘录请求，不把 <session_memory> 头当成用户的话', () => {
    const messages: Message[] = [
      user('<session_memory>\nProject: /tmp/ws\n</session_memory>\n\n<adaptive_context>\n<adaptive_strategy>routing</adaptive_strategy>\n</adaptive_context>\n\n<task_context>\n[envFacts] unchanged\n</task_context>\n\nUI改的好看一些'),
      assistant('改好了', [{ name: 'write_file', args: { path: 'game/index.html', content: 'x' } }]),
    ];
    const card = buildTurnHandoffCard(messages);
    expect(card).toContain('request: "UI改的好看一些"');
    expect(card).not.toContain('session_memory');
    expect(card).not.toContain('adaptive_strategy');
  });
});
