// scripts/workbuddy-hy4-bridge.mjs
// 把本机 WorkBuddy 自带的 hy4flash-free / hy4.1-flash 免费模型暴露成 OpenAI 兼容端点，
// 让 Pure 以普通自定义 provider 的方式直接接线使用。
//
// 为什么直连上游而不是走 WBIPC 的 wb.request/http.fetch：
//   · WBIPC 单帧上限 1MB、内联响应 640KB、调用超时 50s，Pure 的真实
//     系统提示 + 工具清单 + 会话历史经常撞帧上限（broker 断链 → write EPIPE
//     或 413），长思考响应也会超限；
//   · 直连 https://<domain>/v2/chat/completions 是真流式、无帧上限，
//     并且由 WorkBuddy 自己的网关负责鉴权与免费额度。
//
// 凭据来源：只读本机 WorkBuddy 已登录会话，不落盘复制 token。
//   · build key 由 WorkBuddy 自带的 Electron 二进制以 ELECTRON_RUN_AS_NODE=1
//     暴露 _linkedBinding('electron_browser_workbuddy_storage').loggerGet()
//     取得（随 WorkBuddy 升级自动跟随，不硬编码构建期密钥）；
//   · ~/.workbuddy/auth/workbuddy-desktop.info 里的 $wbEncrypted 字段按
//     sym-v1 AES-256-GCM + WB-AAD 上下文解密，token 仅驻留本进程内存；
//   · 上游 401 时重新读取 auth 文件（WorkBuddy 会自行刷新并回写）。

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

// P3-4：环境适配层显式开关，默认保持现状；显式关闭时静默退出。
const ENV_ADAPTER_FLAG = String(process.env.PURE_ENV_WORKBUDDY_BRIDGE ?? '').trim().toLowerCase();
if (ENV_ADAPTER_FLAG === '0' || ENV_ADAPTER_FLAG === 'false' || ENV_ADAPTER_FLAG === 'off') {
  console.error('[workbuddy-hy4-bridge] PURE_ENV_WORKBUDDY_BRIDGE 已关闭，桥不启动');
  process.exit(0);
}

const PORT = Number(process.env.WORKBUDDY_BRIDGE_PORT || 18491);
const HOST = '127.0.0.1';
const HOME = os.homedir();
const ELECTRON = process.env.WORKBUDDY_ELECTRON
  || '/Applications/WorkBuddy.app/Contents/MacOS/Electron';
const AUTH_FILE = path.join(HOME, '.workbuddy', 'auth', 'workbuddy-desktop.info');
const ALIASES = new Map([
  ['hy4-flash-free', 'hy4flash-free'],
  ['hy4.1-flash-free', 'hy4.1-flash'],
  ['hy4flash-free', 'hy4flash-free'],
  ['hy4.1-flash', 'hy4.1-flash'],
  ['hy4-flash', 'hy4flash-free'],
  ['hy4flash', 'hy4flash-free'],
  ['hy4free', 'hy4flash-free'],
  ['hy4-flash-free-trial', 'hy4flash-free'],
]);
const PUBLIC_MODELS = ['hy4-flash-free', 'hy4.1-flash-free'];
const MAX_BODY_BYTES = 24 * 1024 * 1024;

function log(...args) {
  console.error(`[workbuddy-hy4-bridge] ${new Date().toISOString()}`, ...args);
}

let cachedKey = null;
let cachedSession = null;

function readBuildKey() {
  if (cachedKey) return cachedKey;
  const raw = execFileSync(ELECTRON, [
    '-e',
    'process.stdout.write(process._linkedBinding("electron_browser_workbuddy_storage").loggerGet())',
  ], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const bootstrap = JSON.parse(raw);
  if (typeof bootstrap.atRestSecretKey !== 'string') {
    throw new Error('WorkBuddy build key payload 缺少 atRestSecretKey');
  }
  cachedKey = crypto.createHash('sha256').update(bootstrap.atRestSecretKey, 'utf8').digest();
  return cachedKey;
}

function lengthPrefixed(s) {
  const b = Buffer.from(s, 'utf8');
  const n = Buffer.alloc(4);
  n.writeUInt32BE(b.length, 0);
  return Buffer.concat([n, b]);
}

// sym-v1 的 AAD 布局（与 WorkBuddy credential-protection.js 一致）：
// "WB-AAD\0" + version(1) + framingTag + scheme + suite + keyId + frameCode + seq + final
function buildAad(keyId, suite, framing) {
  const tags = { file: 'WBEF1', field: 'WBEV1', record: 'WBER1', stream: 'WBES1' };
  const codes = { file: 1, field: 2, record: 3, stream: 4 };
  return Buffer.concat([
    Buffer.from('WB-AAD\0', 'ascii'),
    Buffer.from([1]),
    lengthPrefixed(tags[framing]),
    lengthPrefixed('sym-v1'),
    Buffer.from([0, 0, 0, suite]),
    lengthPrefixed(keyId),
    Buffer.from([codes[framing]]),
    Buffer.from([0]), // sequence absent
    Buffer.from([0]), // final absent
  ]);
}

function openFieldEnvelope(envStr, key) {
  const env = JSON.parse(Buffer.from(envStr, 'base64').toString('utf8'));
  const d = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(env.nonce, 'base64'),
    { authTagLength: 16 },
  );
  d.setAAD(buildAad(env.keyId, env.suite, 'field'));
  d.setAuthTag(Buffer.from(env.authTag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(env.ciphertext, 'base64')), d.final()]).toString('utf8');
}

function readSession(forceRefresh = false) {
  if (!forceRefresh && cachedSession && cachedSession.expiresAt > Date.now() + 60_000) {
    return cachedSession;
  }
  const info = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
  const wrapped = info.auth?.accessToken;
  if (!wrapped || typeof wrapped.envelope !== 'string') {
    throw new Error('WorkBuddy 未登录或缺少 accessToken');
  }
  let key;
  try {
    key = readBuildKey();
  } catch (err) {
    cachedKey = null;
    throw err;
  }
  let token;
  try {
    token = openFieldEnvelope(wrapped.envelope, key);
  } catch (err) {
    // WorkBuddy 升级换密钥时重新取一次构建期密钥。
    cachedKey = null;
    token = openFieldEnvelope(wrapped.envelope, readBuildKey());
  }
  const domain = String(info.auth?.domain || 'www.workbuddy.cn').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  cachedSession = {
    token,
    uid: String(info.account?.uid || ''),
    origin: `https://${domain}`,
    expiresAt: typeof info.auth?.expiresAt === 'number' ? info.auth.expiresAt : Date.now() + 60_000,
  };
  return cachedSession;
}

function upstreamHeaders(session, body) {
  return {
    'content-type': 'application/json',
    accept: body.stream === false ? 'application/json' : 'text/event-stream',
    authorization: `Bearer ${session.token}`,
    'x-user-id': session.uid,
    'x-ide-type': 'WorkBuddy',
    'x-ide-name': 'WorkBuddy',
    'x-ide-version': '5.13.2',
    'x-product': 'SaaS',
    'x-private-data': 'true',
  };
}

function parseSse(text) {
  const chunks = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try { chunks.push(JSON.parse(data)); } catch { /* 忽略半截行 */ }
  }
  return chunks;
}

function cleanDelta(delta) {
  if (!delta || typeof delta !== 'object') return {};
  const out = {};
  if (delta.role) out.role = delta.role;
  if (delta.content) out.content = delta.content;
  if (delta.reasoning_content) out.reasoning_content = delta.reasoning_content;
  if (typeof delta.refusal === 'string' && delta.refusal) out.refusal = delta.refusal;
  if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
    out.tool_calls = delta.tool_calls.map((tc) => ({
      ...(tc.id ? { id: tc.id } : {}),
      ...(tc.type ? { type: tc.type } : {}),
      ...(tc.index !== undefined ? { index: tc.index } : {}),
      function: {
        ...(tc.function?.name ? { name: tc.function.name } : {}),
        ...(tc.function?.arguments !== undefined ? { arguments: tc.function.arguments } : {}),
      },
    }));
  }
  return out;
}

function toSseChunk(chunk, requestedModel) {
  const choices = (chunk.choices ?? []).map((c) => ({
    index: c.index ?? 0,
    delta: cleanDelta(c.delta),
    logprobs: null,
    finish_reason: c.finish_reason || null,
  }));
  return {
    id: chunk.id,
    object: 'chat.completion.chunk',
    created: chunk.created,
    model: requestedModel,
    choices,
    ...(chunk.usage ? { usage: chunk.usage } : {}),
  };
}

function aggregateCompletion(chunks, requestedModel) {
  let id = '';
  let created = Math.floor(Date.now() / 1000);
  let usage = null;
  let content = '';
  let reasoning = '';
  let finishReason = 'stop';
  const toolCalls = new Map();

  for (const chunk of chunks) {
    id ||= chunk.id || '';
    if (chunk.created) created = chunk.created;
    if (chunk.usage) usage = chunk.usage;
    for (const c of chunk.choices ?? []) {
      if (c.finish_reason) finishReason = c.finish_reason;
      const d = cleanDelta(c.delta);
      if (d.content) content += d.content;
      if (d.reasoning_content) reasoning += d.reasoning_content;
      for (const tc of d.tool_calls ?? []) {
        const key = tc.index ?? toolCalls.size;
        const prev = toolCalls.get(key) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
        if (tc.id) prev.id = tc.id;
        if (tc.type) prev.type = tc.type;
        if (tc.function?.name) prev.function.name += tc.function.name;
        if (tc.function?.arguments) prev.function.arguments += tc.function.arguments;
        toolCalls.set(key, prev);
      }
    }
  }

  const message = { role: 'assistant', content: content || null };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.size > 0) message.tool_calls = [...toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);

  return {
    id: id || `chatcmpl-${crypto.randomUUID()}`,
    object: 'chat.completion',
    created,
    model: requestedModel,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  };
}

function sendJson(res, status, obj) {
  if (res.headersSent) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      parts.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8'))); }
      catch { reject(new Error('invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
    try {
      const s = readSession();
      // model 保留旧单模型字段，兼容已有外部健康检查；models 是新列表。
      sendJson(res, 200, { ok: true, provider: 'workbuddy', model: PUBLIC_MODELS[0], models: PUBLIC_MODELS, uid: s.uid, origin: s.origin });
    } catch (err) {
      sendJson(res, 503, { ok: false, error: err.message });
    }
    return;
  }
  if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
    sendJson(res, 200, {
      object: 'list',
      data: PUBLIC_MODELS.map((id) => ({ id, object: 'model', created: 0, owned_by: 'workbuddy' })),
    });
    return;
  }
  if (req.method !== 'POST' || (url.pathname !== '/v1/chat/completions' && url.pathname !== '/chat/completions')) {
    sendJson(res, 404, { error: { message: `not found: ${req.method} ${url.pathname}`, type: 'not_found' } });
    return;
  }

  let requested;
  try {
    requested = await readJsonBody(req);
  } catch (err) {
    sendJson(res, 400, { error: { message: err.message, type: 'invalid_request_error' } });
    return;
  }
  const requestedModel = typeof requested.model === 'string' ? requested.model.trim() : PUBLIC_MODELS[0];
  const upstreamModel = ALIASES.get(requestedModel);
  if (!upstreamModel) {
    sendJson(res, 400, {
      error: { message: `unsupported model: ${requestedModel} (available: ${PUBLIC_MODELS.join(', ')})`, type: 'invalid_request_error' },
    });
    return;
  }

  // 上游只支持流式；非流式请求在桥内聚合 SSE 后一次性返回。
  const upstreamBody = { ...requested, model: upstreamModel, stream: true };
  if (upstreamBody.stream_options === undefined) {
    upstreamBody.stream_options = { include_usage: true };
  }

  let upstream = null;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const session = readSession(attempt > 0);
      upstream = await fetch(`${session.origin}/v2/chat/completions`, {
        method: 'POST',
        headers: upstreamHeaders(session, upstreamBody),
        body: JSON.stringify(upstreamBody),
        signal: AbortSignal.timeout(600_000),
      });
      if (upstream.status !== 401) break;
      await upstream.body?.cancel().catch(() => {});
      if (attempt === 1) break;
    }
  } catch (err) {
    log('upstream error:', err.message);
    sendJson(res, 502, { error: { message: `WorkBuddy 上游调用失败: ${err.message}`, type: 'upstream_error' } });
    return;
  }

  if (!upstream.ok) {
    const text = (await upstream.text().catch(() => '')).slice(0, 1000);
    let detail = text;
    try {
      const j = JSON.parse(text);
      detail = j.displayMsg?.zh || j.msg || j.message || detail;
    } catch { /* 非 JSON 原样透传 */ }
    sendJson(res, upstream.status, {
      error: { message: `WorkBuddy upstream HTTP ${upstream.status}: ${detail}`, type: 'upstream_error', code: upstream.status },
    });
    return;
  }

  if (requested.stream === false) {
    const chunks = parseSse(await upstream.text());
    sendJson(res, 200, aggregateCompletion(chunks, requestedModel));
    return;
  }

  // 真流式转发：逐行解析上游 SSE，规范化 model 字段并即时写给 Pure。
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, idx).replace(/\r$/, '');
        pending = pending.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') continue;
        let chunk;
        try { chunk = JSON.parse(data); } catch { continue; }
        res.write(`data: ${JSON.stringify(toSseChunk(chunk, requestedModel))}\n\n`);
      }
    }
    if (pending.startsWith('data:')) {
      const data = pending.slice(5).trim();
      if (data && data !== '[DONE]') {
        try { res.write(`data: ${JSON.stringify(toSseChunk(JSON.parse(data), requestedModel))}\n\n`); } catch {}
      }
    }
  } catch (err) {
    log('stream interrupted:', err.message);
  } finally {
    res.end('data: [DONE]\n\n');
  }
});

server.listen(PORT, HOST, () => {
  log(`listening on http://${HOST}:${PORT}/v1 (models ${PUBLIC_MODELS.join(', ')} -> WorkBuddy, direct HTTPS)`);
});
