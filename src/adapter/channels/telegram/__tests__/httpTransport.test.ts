// src/adapter/channels/telegram/__tests__/httpTransport.test.ts
// 长轮询 transport 的编排纪律：start 序列（deleteWebhook → getMe → getUpdates）、
// offset 确认消费、getMe 失败就地抛（token 无效不该被静默吞掉）、stop 打断挂起。
// 全部走注入 fetchImpl，不发真网。
import { describe, it, expect } from 'bun:test';
import { createTelegramHttpTransport } from '../httpTransport';
import type { TelegramRawMessage } from '../types';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function json(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200 });
}

function makeFetch(routes: {
  deleteWebhook?: () => Response;
  getMe: () => Response;
  getUpdates: (body: { offset?: number }) => Response;
  sendMessage?: (body: unknown) => Response;
  sendRichMessage?: (body: unknown) => Response;
  sendPhoto?: (form: FormData) => Response;
  answerCallbackQuery?: (body: unknown) => Response;
}, calls: Array<{ method: string; path: string; body?: unknown }>) {
  return (async (url: string, init?: { method?: string; body?: string | FormData }) => {
    const path = String(url).replace(/^.*\/bot[^/]+\//, '');
    const rawBody = init?.body;
    const jsonBody = typeof rawBody === 'string' ? JSON.parse(rawBody) : undefined;
    calls.push({ method: init?.method ?? 'GET', path, body: rawBody instanceof FormData ? rawBody : jsonBody });
    switch (path) {
      case 'deleteWebhook': return routes.deleteWebhook?.() ?? json({ ok: true, result: true });
      case 'getMe': return routes.getMe();
      case 'getUpdates': return routes.getUpdates((jsonBody ?? {}) as { offset?: number });
      case 'sendMessage': return routes.sendMessage?.(jsonBody) ?? json({ ok: true, result: { message_id: 9 } });
      case 'sendRichMessage': return routes.sendRichMessage?.(jsonBody) ?? json({ ok: true, result: { message_id: 11 } });
      case 'sendPhoto': return routes.sendPhoto?.(rawBody as FormData) ?? json({ ok: true, result: { message_id: 13 } });
      case 'answerCallbackQuery': return routes.answerCallbackQuery?.(jsonBody) ?? json({ ok: true, result: true });
      default: throw new Error(`fetchStub: no route for ${path}`);
    }
  }) as typeof fetch;
}

const TOKEN = '111222333:AAAbbbCCCdddEEEfffGGGhhhIIIjjjKKK';
const ME_OK = { ok: true, result: { id: 111222333, username: 'pure_bot' } };

describe('telegram httpTransport', () => {
  it('start 序列：先 deleteWebhook 再 getMe 再长轮询，getMe 捕获 botUsername', async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const fetchImpl = makeFetch({
      getMe: () => json(ME_OK),
      getUpdates: () => json({ ok: true, result: [] }),
    }, calls);
    const transport = createTelegramHttpTransport({ botToken: TOKEN, apiBase: 'http://mock', fetchImpl });
    const logs: string[] = [];
    const running = transport.start({ onMessage: () => {}, log: (m) => logs.push(m) });
    for (let i = 0; i < 100 && calls.filter((c) => c.path === 'getUpdates').length === 0; i++) await sleep(10);
    await transport.stop();
    await running;
    expect(calls[0].path).toBe('deleteWebhook');
    expect(calls[1].path).toBe('getMe');
    expect(calls.filter((c) => c.path === 'getUpdates').length).toBeGreaterThan(0);
    expect(logs.some((m) => m.includes('@pure_bot'))).toBe(true);
  });

  it('getUpdates 消息投递 onMessage，offset 递增确认消费', async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    let round = 0;
    const got: TelegramRawMessage[] = [];
    const fetchImpl = makeFetch({
      getMe: () => json(ME_OK),
      getUpdates: () => {
        round++;
        if (round === 1) {
          return json({ ok: true, result: [{ update_id: 100, message: { message_id: 5, date: 1_700_000_000, text: 'hi', chat: { id: 42, type: 'private' }, from: { id: 7 } } }] });
        }
        return json({ ok: true, result: [] });
      },
    }, calls);
    const transport = createTelegramHttpTransport({ botToken: TOKEN, apiBase: 'http://mock', fetchImpl });
    const running = transport.start({ onMessage: (m) => got.push(m), log: () => {} });
    for (let i = 0; i < 100 && round < 2; i++) await sleep(10);
    await transport.stop();
    await running;
    expect(got).toHaveLength(1);
    expect(got[0].text).toBe('hi');
    expect(got[0].botUsername).toBe('pure_bot');
    const second = calls.filter((c) => c.path === 'getUpdates')[1];
    expect(second.body).toMatchObject({ offset: 101 });
  });

  it('内联按钮回调 → 与手打命令等价的入站消息，并应答 callback_query', async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    let round = 0;
    const got: TelegramRawMessage[] = [];
    const fetchImpl = makeFetch({
      getMe: () => json(ME_OK),
      getUpdates: () => {
        round++;
        if (round === 1) {
          return json({
            ok: true,
            result: [{
              update_id: 200,
              callback_query: {
                id: 'cb1',
                data: '/attach session_1',
                from: { id: 7, username: 'eric' },
                message: { message_id: 5, date: 1_700_000_000, chat: { id: 42, type: 'private' } },
              },
            }],
          });
        }
        return json({ ok: true, result: [] });
      },
    }, calls);
    const transport = createTelegramHttpTransport({ botToken: TOKEN, apiBase: 'http://mock', fetchImpl });
    const running = transport.start({ onMessage: (m) => got.push(m), log: () => {} });
    for (let i = 0; i < 100 && round < 2; i++) await sleep(10);
    for (let i = 0; i < 20 && !calls.some((c) => c.path === 'answerCallbackQuery'); i++) await sleep(10);
    await transport.stop();
    await running;
    expect(got).toHaveLength(1);
    expect(got[0].text).toBe('/attach session_1');
    expect(got[0].chat.id).toBe(42);
    expect(calls.find((c) => c.path === 'answerCallbackQuery')?.body).toEqual({ callback_query_id: 'cb1' });
  });

  it('getMe 被拒（token 无效）就地抛，不进轮询循环', async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const fetchImpl = makeFetch({
      getMe: () => json({ ok: false, description: 'Unauthorized' }),
      getUpdates: () => json({ ok: true, result: [] }),
    }, calls);
    const transport = createTelegramHttpTransport({ botToken: TOKEN, apiBase: 'http://mock', fetchImpl });
    await expect(transport.start({ onMessage: () => {}, log: () => {} })).rejects.toThrow(/getMe/);
    await transport.stop();
    expect(calls.filter((c) => c.path === 'getUpdates')).toHaveLength(0);
  });

  it('网络错误指数退避后自愈（成功重置，log 记录重试）', async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    let round = 0;
    const logs: string[] = [];
    const fetchImpl = makeFetch({
      getMe: () => json(ME_OK),
      getUpdates: () => {
        round++;
        if (round === 1) throw new Error('connect ECONNRESET');
        return json({ ok: true, result: [] });
      },
    }, calls);
    const transport = createTelegramHttpTransport({ botToken: TOKEN, apiBase: 'http://mock', fetchImpl, retryBaseDelayMs: 5 });
    const running = transport.start({ onMessage: () => {}, log: (m) => logs.push(m) });
    for (let i = 0; i < 200 && round < 2; i++) await sleep(10);
    await transport.stop();
    await running;
    expect(logs.some((m) => m.includes('retrying'))).toBe(true);
    expect(calls.filter((c) => c.path === 'getUpdates').length).toBeGreaterThanOrEqual(2);
  });

  it('sendText 走 POST sendMessage，返回平台 message_id 字符串', async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const fetchImpl = makeFetch({
      getMe: () => json(ME_OK),
      getUpdates: () => json({ ok: true, result: [] }),
      sendMessage: () => json({ ok: true, result: { message_id: 77 } }),
    }, calls);
    const transport = createTelegramHttpTransport({ botToken: TOKEN, apiBase: 'http://mock', fetchImpl });
    const id = await transport.sendText('42', '你好');
    expect(id).toBe('77');
    const send = calls.find((c) => c.path === 'sendMessage');
    expect(send?.method).toBe('POST');
    expect(send?.body).toEqual({ chat_id: '42', text: '你好' });
  });

  it('sendRich 走 sendRichMessage，rich_message.markdown + inline keyboard', async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const fetchImpl = makeFetch({
      getMe: () => json(ME_OK),
      getUpdates: () => json({ ok: true, result: [] }),
    }, calls);
    const transport = createTelegramHttpTransport({ botToken: TOKEN, apiBase: 'http://mock', fetchImpl });
    const running = transport.start({ onMessage: () => {}, log: () => {} });
    for (let i = 0; i < 100 && calls.filter((c) => c.path === 'getUpdates').length === 0; i++) await sleep(10);
    const id = await transport.sendRich!('42', '| a | b |', [{ label: '看 1', data: '/attach s1' }]);
    await transport.stop();
    await running;
    expect(id).toBe('11');
    const sent = calls.find((c) => c.path === 'sendRichMessage');
    expect(sent?.body).toMatchObject({
      chat_id: '42',
      rich_message: { markdown: '| a | b |' },
      reply_markup: { inline_keyboard: [[{ text: '看 1', callback_data: '/attach s1' }]] },
    });
  });

  it('sendMessage 失败抛错（带平台原话）', async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const fetchImpl = makeFetch({
      getMe: () => json(ME_OK),
      getUpdates: () => json({ ok: true, result: [] }),
      sendMessage: () => json({ ok: false, description: 'chat not found' }),
    }, calls);
    const transport = createTelegramHttpTransport({ botToken: TOKEN, apiBase: 'http://mock', fetchImpl });
    await expect(transport.sendText('42', 'x')).rejects.toThrow(/chat not found/);
  });

  it('sendImage 走 sendPhoto multipart，chat_id + photo 文件字段齐全', async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const fetchImpl = makeFetch({
      getMe: () => json(ME_OK),
      getUpdates: () => json({ ok: true, result: [] }),
    }, calls);
    const transport = createTelegramHttpTransport({ botToken: TOKEN, apiBase: 'http://mock', fetchImpl });
    const id = await transport.sendImage!('42', new Uint8Array([137, 80, 78, 71]), 'diagram-1.png');
    expect(id).toBe('13');
    const sent = calls.find((c) => c.path === 'sendPhoto');
    expect(sent?.method).toBe('POST');
    const form = sent?.body as FormData;
    expect(form.get('chat_id')).toBe('42');
    const photo = form.get('photo') as File;
    expect(photo.name).toBe('diagram-1.png');
    expect(photo.size).toBe(4);
  });
});
