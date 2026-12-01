import { describe, expect, it } from 'bun:test';
import {
  FOLDED_IMAGE_NOTE,
  FOLDED_TOOL_IMAGE_NOTE,
  setHistoricalImagePolicy,
  trimHistoricalImages,
} from '../imageContext';
import type { Message } from '../types';

const full = (name: string, bytes: number) => ({
  dataUrl: `data:image/png;base64,${name}${'A'.repeat(bytes)}`,
  thumbDataUrl: `data:image/png;base64,thumb-${name}`,
  mimeType: 'image/png',
  path: `~/.pure/attachments/s/${name}.png`,
});

function userWithImage(name: string, content = `看这张 ${name}`): Message {
  return { role: 'user', content, images: [full(name, 8)] };
}

describe('historical image trimming (P1-2)', () => {
  it('keeps the newest image turns and folds older ones to thumbnails', () => {
    const messages: Message[] = [
      userWithImage('one'),
      { role: 'assistant', content: '收到' },
      userWithImage('two'),
      userWithImage('three'),
    ];

    const out = trimHistoricalImages(messages, { enabled: true, keepRecentUserImages: 2 });

    expect(out[0].images?.[0].dataUrl).toContain('thumb-one');
    expect(out[2].images?.[0].dataUrl).toContain('data:image/png;base64,two');
    expect(out[3].images?.[0].dataUrl).toContain('data:image/png;base64,three');
    // 模型上下文之外的东西一个都不动。
    expect(out[1]).toBe(messages[1]);
  });

  it('returns the original array when nothing is old enough to fold', () => {
    const messages: Message[] = [userWithImage('one'), userWithImage('two')];
    expect(trimHistoricalImages(messages, { enabled: true, keepRecentUserImages: 2 })).toBe(messages);
  });

  it('drops legacy images without a thumbnail and leaves a note instead of a dangling reference', () => {
    const legacy: Message = {
      role: 'user',
      content: '这几张图里有什么',
      images: [{ dataUrl: 'data:image/png;base64,OLD', mimeType: 'image/png' }],
    };
    const out = trimHistoricalImages([legacy, userWithImage('two'), userWithImage('three')], {
      enabled: true,
      keepRecentUserImages: 2,
    });

    expect(out[0].images).toBeUndefined();
    expect(out[0].content).toContain(FOLDED_IMAGE_NOTE);
    expect(out[0].content).toContain('这几张图里有什么');
  });

  it('keeps the newest tool screenshots and folds older ones into a text note with the path', () => {
    // read_file 读图走 ToolResult.images，没有 thumbDataUrl——折叠后只剩文字说明。
    const shot = (name: string): Message => ({
      role: 'tool',
      content: `[image: /tmp/${name}.png — image/png, 200KB — returned as a visible image attachment]`,
      toolCallId: `call_${name}`,
      toolName: 'read_file',
      images: [{ dataUrl: `data:image/png;base64,${name}`, mimeType: 'image/png', path: `/tmp/${name}.png` }],
    });
    const messages: Message[] = [shot('slide-01'), shot('slide-02'), shot('slide-03'), shot('slide-04')];

    const out = trimHistoricalImages(messages, { enabled: true, keepRecentToolImages: 3 });

    expect(out[0].images).toBeUndefined();
    expect(out[0].content).toContain(FOLDED_TOOL_IMAGE_NOTE);
    expect(out[0].content).toContain('/tmp/slide-01.png');
    expect(out[1].images?.[0].dataUrl).toContain('slide-02');
    expect(out[3].images?.[0].dataUrl).toContain('slide-04');
  });

  it('keeps every tool screenshot when the tool policy is negative or nothing is old enough', () => {
    const shot = (name: string): Message => ({
      role: 'tool',
      content: name,
      toolCallId: name,
      images: [{ dataUrl: `data:image/png;base64,${name}`, mimeType: 'image/png' }],
    });
    const recent = [shot('a'), shot('b')];
    expect(trimHistoricalImages(recent, { keepRecentToolImages: 3 })).toBe(recent);
    const messages = [shot('a'), shot('b'), shot('c'), shot('d')];
    expect(trimHistoricalImages(messages, { keepRecentToolImages: -1 })).toBe(messages);
  });

  it('folds tool screenshots to a thumbnail when one exists (visual evidence survives)', () => {
    const messages: Message[] = [1, 2, 3].map((n) => ({
      role: 'tool' as const,
      content: `shot ${n}`,
      toolCallId: `c${n}`,
      images: [full(`t${n}`, 8)],
    }));
    const out = trimHistoricalImages(messages, { keepRecentToolImages: 1 });
    expect(out[0].images?.[0].dataUrl).toContain('thumb-t1');
    expect(out[1].images?.[0].dataUrl).toContain('thumb-t2');
    expect(out[2].images?.[0].dataUrl).toContain('data:image/png;base64,t3');
  });

  it('leaves assistant/system messages alone', () => {
    const assistant: Message = { role: 'assistant', content: 'x', images: [full('meta', 4)] };
    const messages: Message[] = [assistant, ...Array.from({ length: 4 }, (_, i) => userWithImage(`u${i}`))];
    const out = trimHistoricalImages(messages, { keepRecentUserImages: 1, keepRecentToolImages: 1 });
    expect(out[0]).toBe(assistant);
  });

  it('can be switched off (old behaviour: every historical image keeps its bytes)', () => {
    const messages: Message[] = [userWithImage('one'), userWithImage('two'), userWithImage('three')];
    expect(trimHistoricalImages(messages, { enabled: false })).toBe(messages);
  });

  it('honours the host policy default', () => {
    setHistoricalImagePolicy({ enabled: false });
    try {
      const messages: Message[] = [userWithImage('one'), userWithImage('two'), userWithImage('three')];
      expect(trimHistoricalImages(messages)).toBe(messages);
    } finally {
      setHistoricalImagePolicy({ enabled: true });
    }
  });
});
