import { describe, expect, it } from 'bun:test';
import { buildChatParams, mapMessages, stripHistoricalThinking } from '../mapping';
import type { Message } from '../../../shared/types';

describe('Anthropic thinking blocks on the wire', () => {
  const thinking = [{ type: 'thinking' as const, thinking: 'plan', signature: 'sig' }];

  it('includes thinking blocks only when the transport opts in', () => {
    const messages: Message[] = [{ role: 'assistant', content: '', thinkingBlocks: thinking }];
    expect(mapMessages(messages)[0]).not.toHaveProperty('thinkingBlocks');
    expect(mapMessages(messages, true)[0]).toMatchObject({ thinkingBlocks: thinking });
  });

  it('sends the latest tool-calling assistant thinking and drops older turns', () => {
    const messages: Message[] = [
      { role: 'assistant', content: 'old', thinkingBlocks: thinking },
      { role: 'user', content: 'next' },
      {
        role: 'assistant',
        content: '',
        thinkingBlocks: thinking,
        toolCalls: [{ id: 'c1', index: 0, function: { name: 'read_file', arguments: '{}' } }],
      },
      { role: 'tool', toolCallId: 'c1', toolName: 'read_file', content: 'ok' },
    ];
    const stripped = stripHistoricalThinking(messages);
    expect(stripped[0].thinkingBlocks).toBeUndefined();
    expect(stripped[2].thinkingBlocks).toEqual(thinking);
  });

  it('drops all thinking blocks when the last assistant turn has no tool call', () => {
    const stripped = stripHistoricalThinking([
      { role: 'assistant', content: 'old', thinkingBlocks: thinking },
      { role: 'user', content: 'new ask' },
    ]);
    expect(stripped[0].thinkingBlocks).toBeUndefined();
  });
});

describe('OpenAI message mapping with image attachments', () => {
  it('maps a user image to an image_url content block without dropping the text', () => {
    const messages: Message[] = [{
      role: 'user',
      content: '[Pasted screenshot/image: shot.png (1 KB)]',
      images: [{ dataUrl: 'data:image/png;base64,AAAA', mimeType: 'image/png', name: 'shot.png', path: '/tmp/shot.png', sizeBytes: 1024 }],
    }];

    expect(mapMessages(messages)).toEqual([{
      role: 'user',
      content: [
        { type: 'text', text: '[Pasted screenshot/image: shot.png (1 KB)]' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      ],
    }]);
  });

  it('keeps ordinary text messages on the compact string wire format', () => {
    expect(mapMessages([{ role: 'user', content: 'hello' }])).toEqual([{ role: 'user', content: 'hello' }]);
  });

  it('folds tool-message screenshots into a content-parts array (W4-2)', () => {
    const messages: Message[] = [{
      role: 'tool',
      content: 'Screenshot saved: /tmp/shot.png',
      toolCallId: 'call_1',
      toolName: 'browser',
      images: [{ dataUrl: 'data:image/png;base64,BBBB', mimeType: 'image/png', path: '/tmp/shot.png' }],
    }];
    expect(mapMessages(messages)).toEqual([{
      role: 'tool',
      tool_call_id: 'call_1',
      content: [
        { type: 'text', text: 'Screenshot saved: /tmp/shot.png' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } },
      ],
    }]);
  });

  it('keeps tool messages without images on the plain-string shape', () => {
    expect(mapMessages([{ role: 'tool', content: 'ok', toolCallId: 'c2', toolName: 'x' }]))
      .toEqual([{ role: 'tool', tool_call_id: 'c2', content: 'ok' }]);
  });

  it('sends thumbnails for older screenshots and full bytes for the newest turns (P1-2)', () => {
    const image = (name: string) => ({
      dataUrl: `data:image/png;base64,FULL-${name}`,
      thumbDataUrl: `data:image/png;base64,THUMB-${name}`,
      mimeType: 'image/png',
    });
    const wire = mapMessages([
      { role: 'user', content: 'old shot', images: [image('one')] },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'middle shot', images: [image('two')] },
      { role: 'user', content: 'newest shot', images: [image('three')] },
    ]);

    const urls = wire.map((message) => Array.isArray(message.content)
      ? message.content
        .filter((part) => part.type === 'image_url')
        .map((part) => (part.type === 'image_url' ? part.image_url.url : ''))
      : []);
    expect(urls[0]).toEqual(['data:image/png;base64,THUMB-one']);
    expect(urls[2]).toEqual(['data:image/png;base64,FULL-two']);
    expect(urls[3]).toEqual(['data:image/png;base64,FULL-three']);
  });
});

describe('stream usage request（流式 usage 请求）', () => {
  const base = { model: 'm', messages: [{ role: 'user' as const, content: 'hi' }], tools: [] };

  it('asks for usage on a stream, never on a non-stream call', () => {
    // GLM / 火山引擎 只在被问时才在最后一帧回 usage；不问就整条流没有计数。
    expect(buildChatParams({ ...base, stream: true }).stream_options).toEqual({ include_usage: true });
    expect(buildChatParams({ ...base, stream: false })).not.toHaveProperty('stream_options');
  });

  it('lets the adapter withdraw it after a 400 names the field', () => {
    expect(buildChatParams({ ...base, stream: true, includeUsage: false })).not.toHaveProperty('stream_options');
  });

  it('keeps vendor extras layered on top', () => {
    const params = buildChatParams({ ...base, stream: true, extraBody: { tool_stream: true } });
    expect(params.stream_options).toEqual({ include_usage: true });
    expect(params.tool_stream).toBe(true);
  });
});
