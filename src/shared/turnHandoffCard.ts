// src/shared/turnHandoffCard.ts
// 跨回合交接卡（2026-12-24 GUI 真机判例）：一个项目做几轮后，上一轮的
// 全部转录（1300 行文件、验证日志、截图）都还在上下文里；模型没有「上一轮
// 改了什么/跑过什么/最后说了什么」的短账，只好把整文件分段重读。
//
// 这里只做确定性摘录（不调模型、不猜结论）：最后一条真实用户消息、其后
// 成功调用过的写/改工具路径、跑过的命令、最后一段助手回复尾。总长度控制在
// 几百字符，作为 internal user 事实在下一轮起手处注入；模型看到它就能直接
// 去改/去验证，而不是先重读一遍。
//
// 决策边界：宿主递事实，不做「上一轮做完没有」的裁决；没有写/命令的纯问答
// 回合返回空串（零注入）。

import { stripInjectionBlocks } from './langDetect';
import type { Message } from './types';

export const HANDOFF_REQUEST_CHARS = 120;
export const HANDOFF_REPLY_CHARS = 240;
export const HANDOFF_MAX_FILES = 8;
export const HANDOFF_MAX_COMMANDS = 5;
export const HANDOFF_COMMAND_CHARS = 100;

type Args = Record<string, unknown>;

function parseArgs(raw: string | undefined): Args {
  try {
    const parsed: unknown = JSON.parse(raw ?? '{}');
    return parsed && typeof parsed === 'object' ? (parsed as Args) : {};
  } catch {
    return {};
  }
}

const WRITE_TOOLS = new Set(['write_file', 'edit_file', 'apply_patch', 'code_editor']);

/** 从已有转录生成下一轮用的交接卡；纯问答/没有工具动作时返回空串。 */
export function buildTurnHandoffCard(messages: Message[]): string {
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'user' && !m.internal) { lastUser = i; break; }
  }
  if (lastUser < 0) return '';
  const turn = messages.slice(lastUser + 1);

  const files = new Map<string, 'write' | 'edit'>();
  const commands: string[] = [];
  let reply = '';
  for (const m of turn) {
    if (m.role !== 'assistant') continue;
    if (typeof m.content === 'string' && m.content.trim()) reply = m.content.trim();
    for (const call of m.toolCalls ?? []) {
      const name = call.function?.name ?? '';
      const base = name.includes('__') ? name.slice(name.lastIndexOf('__') + 2) : name;
      const args = parseArgs(call.function?.arguments);
      if (WRITE_TOOLS.has(base) && typeof args.path === 'string' && args.path.trim()) {
        const path = args.path.trim();
        // 同文件先写后改：保留「改」更能说明它已存在；只有写记录时保持 write。
        files.set(path, files.has(path) ? 'edit' : base === 'write_file' ? 'write' : 'edit');
      } else if (base === 'execute_command' && typeof args.command === 'string') {
        const cmd = args.command.replace(/\s+/g, ' ').trim();
        if (cmd) commands.push(cmd.length > HANDOFF_COMMAND_CHARS ? `${cmd.slice(0, HANDOFF_COMMAND_CHARS)}…` : cmd);
      }
    }
  }
  if (files.size === 0 && commands.length === 0) return '';

  // 请求摘录只认真人文本：Harness 首轮会把 <session_memory>/<adaptive_context>
  // 拼在 user 消息前，直接截断 120 字只会得到注入头，丢掉真正要做什么
  // （判例 session_1798629717766_1）。
  const request = stripInjectionBlocks(messages[lastUser].content ?? '').replace(/\s+/g, ' ').trim();
  const reqExcerpt = request.length > HANDOFF_REQUEST_CHARS ? `${request.slice(0, HANDOFF_REQUEST_CHARS)}…` : request;
  const parts: string[] = [
    `TURN HANDOFF (host fact, from the previous turn): request: "${reqExcerpt}"`,
  ];
  if (files.size > 0) {
    const listed = [...files.entries()].slice(0, HANDOFF_MAX_FILES).map(([path, op]) => `${path} (${op})`);
    const more = files.size > HANDOFF_MAX_FILES ? `, +${files.size - HANDOFF_MAX_FILES} more` : '';
    parts.push(`changed files: ${listed.join(', ')}${more}`);
  }
  if (commands.length > 0) {
    const uniq = [...new Set(commands)].slice(-HANDOFF_MAX_COMMANDS);
    parts.push(`commands run: ${uniq.map((c) => `\`${c}\``).join('; ')}`);
  }
  if (reply) {
    const tail = reply.length > HANDOFF_REPLY_CHARS ? reply.slice(-HANDOFF_REPLY_CHARS) : reply;
    parts.push(`last reply tail: ${tail.replace(/\s+/g, ' ')}`);
  }
  parts.push('Re-read only the specific ranges you need; do not reload the whole file.');
  return parts.join(' | ');
}
