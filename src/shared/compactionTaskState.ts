// src/shared/compactionTaskState.ts
// P2-1 结构化任务状态（2026-12-28）：压缩时在 L2 摘要之外，确定性维护/注入
// 一份任务状态——改动文件、已通过/失败验证命令、未决问题、关键错误原文摘录。
//
// 为什么单独成层而不是塞进摘要：L2 摘要是一次 LLM 概括，贵、会超时、会漏掉
// 精确标识符（路径、命令、报错原文）；压缩后模型反复重跑同一验证、忘记改过
// 哪些文件、把已失败的命令当没跑过，都发生在这类「事实」丢失上。这些事实在
// 转录里本来就有（tool calls + tool results），纯函数直接数出来即可，零 LLM
// 调用。本模块不做判断、不写计划，只维护可核对的事实。
//
// 跨压缩续存：注入块是 internal system 消息，下一次压缩先解析旧块再与新窗口里
// 的事实合并（旧事实在记录被驱逐后仍然保留），块本身只保留一份、不叠加。

import { estimateTextTokens } from './tokenEstimate';
import type { Message } from './types';

export const TASK_STATE_PREFIX = 'Task state (deterministic';
export const TASK_STATE_BUDGET_TOKENS = 1_200;

const CHANGED_FILES_MAX = 20;
const PASSED_COMMANDS_MAX = 8;
const FAILED_COMMANDS_MAX = 5;
const OPEN_QUESTIONS_MAX = 5;
const ERROR_EXCERPTS_MAX = 5;
const ERROR_EXCERPT_CHARS = 240;
const COMMAND_CHARS = 160;
const QUESTION_CHARS = 240;

const MUTATION_TOOL_RE = /^(write_file|create_file|edit_file|apply_patch|str_replace|multi_edit|notebook_edit|write|edit)$/i;
const CLEARED_MARK = 'result cleared after compaction';

export interface FailedCommand {
  command: string;
  error: string;
}

export interface TaskErrorExcerpt {
  tool: string;
  excerpt: string;
}

export interface CompactionTaskState {
  /** 本会话改过的文件路径（最新在前、去重）。 */
  changedFiles: string[];
  /** 最近一次状态为成功的命令。 */
  passedCommands: string[];
  /** 最近一次状态为失败的命令 + 报错原文摘录。 */
  failedCommands: FailedCommand[];
  /** 失败工具结果的关键原文摘录。 */
  errors: TaskErrorExcerpt[];
  /** 助手回复里提出、尚未被后续回答消解的问句。 */
  openQuestions: string[];
}

export interface TaskStateCounts {
  changedFiles: number;
  passedCommands: number;
  failedCommands: number;
  errors: number;
  openQuestions: number;
  /** 注入块本身的 token 估算（计入窗口预算）。 */
  tokens: number;
}

export function emptyTaskState(): CompactionTaskState {
  return { changedFiles: [], passedCommands: [], failedCommands: [], errors: [], openQuestions: [] };
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function capText(text: string, cap: number): string {
  const line = oneLine(text);
  return line.length > cap ? `${line.slice(0, cap - 1)}…` : line;
}

function extractPath(args: string): string | undefined {
  try {
    const parsed = JSON.parse(args) as Record<string, unknown>;
    for (const key of ['path', 'file_path', 'filePath', 'filename', 'file', 'target_file']) {
      const value = parsed[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  } catch {
    // 流式残片或非 JSON：没有可用的路径。
  }
  return undefined;
}

function extractCommand(args: string): string | undefined {
  try {
    const parsed = JSON.parse(args || '{}') as { command?: unknown; background?: unknown };
    if (parsed.background === true) return undefined;
    if (typeof parsed.command === 'string' && parsed.command.trim()) {
      const first = parsed.command.trim().split('\n')[0]!;
      const multi = parsed.command.trim().split('\n').length > 1;
      return capText(first, COMMAND_CHARS) + (multi ? ' …' : '');
    }
  } catch {
    // 忽略残片。
  }
  return undefined;
}

function isClearedResult(content: string): boolean {
  return content.startsWith('[old ') && content.includes(CLEARED_MARK);
}

function isErrorResult(content: string): boolean {
  return content.startsWith('Error:');
}

function pushUnique(list: string[], value: string, max: number): void {
  if (!value || list.includes(value)) return;
  list.push(value);
  if (list.length > max) list.length = max;
}

/**
 * 纯函数：从当前窗口转录 + 上一份状态里折出最新的任务状态。
 * 同一窗口里最新的一次事实覆盖旧状态（失败后重跑成功即从失败清单移走）。
 */
export function foldCompactionTaskState(messages: Message[], previous?: CompactionTaskState): CompactionTaskState {
  const state: CompactionTaskState = previous
    ? {
        changedFiles: [...previous.changedFiles],
        passedCommands: [...previous.passedCommands],
        failedCommands: previous.failedCommands.map(command => ({ ...command })),
        errors: previous.errors.map(error => ({ ...error })),
        openQuestions: [...previous.openQuestions],
      }
    : emptyTaskState();

  // 先按时间顺序扫窗口内的新事实；记录被驱逐的旧事实靠 previous 保留。
  const resultsByCallId = new Map<string, Message>();
  for (const message of messages) {
    if (message.role === 'tool' && message.toolCallId) resultsByCallId.set(message.toolCallId, message);
  }

  const changedSince: string[] = [];
  const passedSince: string[] = [];
  const failedSince: FailedCommand[] = [];
  const errorsSince: TaskErrorExcerpt[] = [];

  for (const message of messages) {
    if (message.role === 'assistant' && message.toolCalls?.length) {
      for (const call of message.toolCalls) {
        const result = resultsByCallId.get(call.id);
        if (!result) continue;
        const content = result.content ?? '';
        // L1 占位符不是新事实（也不代表失败）；旧事实由 previous 携带。
        if (isClearedResult(content)) continue;
        if (MUTATION_TOOL_RE.test(call.function.name)) {
          if (content.startsWith('Error:')) continue;
          const path = extractPath(call.function.arguments);
          if (path) changedSince.push(path);
          continue;
        }
        if (call.function.name === 'execute_command') {
          const command = extractCommand(call.function.arguments);
          if (!command) continue;
          if (isErrorResult(content)) {
            failedSince.push({ command, error: capText(content.slice('Error:'.length), ERROR_EXCERPT_CHARS) });
          } else {
            passedSince.push(command);
          }
          continue;
        }
        if (isErrorResult(content)) {
          errorsSince.push({ tool: call.function.name, excerpt: capText(content, ERROR_EXCERPT_CHARS) });
        }
      }
    }
  }

  // 命令按「同一命令取最后一次状态」合并：新成功覆盖旧失败，新失败覆盖旧通过。
  const commandStatus = new Map<string, { ok: boolean; error?: string }>();
  for (const entry of state.passedCommands) commandStatus.set(entry, { ok: true });
  for (const entry of state.failedCommands) commandStatus.set(entry.command, { ok: false, error: entry.error });
  for (const command of passedSince) commandStatus.set(command, { ok: true });
  for (const entry of failedSince) commandStatus.set(entry.command, { ok: false, error: entry.error });
  state.passedCommands = [...commandStatus.entries()]
    .filter(([, status]) => status.ok)
    .map(([command]) => command)
    .reverse()
    .slice(0, PASSED_COMMANDS_MAX);
  state.failedCommands = [...commandStatus.entries()]
    .filter(([, status]) => !status.ok)
    .map(([command, status]) => ({ command, error: status.error ?? '' }))
    .reverse()
    .slice(0, FAILED_COMMANDS_MAX);

  // 改动文件：新事实在前，旧状态补后。
  state.changedFiles = [];
  for (const path of [...changedSince].reverse()) pushUnique(state.changedFiles, path, CHANGED_FILES_MAX);
  for (const path of previous?.changedFiles ?? []) pushUnique(state.changedFiles, path, CHANGED_FILES_MAX);

  // 错误摘录：新在前、旧补后，按 tool+excerpt 去重。
  state.errors = [];
  const seenErrors = new Set<string>();
  for (const entry of [...errorsSince].reverse()) {
    const key = `${entry.tool}\u0000${entry.excerpt}`;
    if (seenErrors.has(key)) continue;
    seenErrors.add(key);
    state.errors.push(entry);
    if (state.errors.length >= ERROR_EXCERPTS_MAX) break;
  }
  for (const entry of previous?.errors ?? []) {
    if (state.errors.length >= ERROR_EXCERPTS_MAX) break;
    const key = `${entry.tool}\u0000${entry.excerpt}`;
    if (seenErrors.has(key)) continue;
    seenErrors.add(key);
    state.errors.push({ ...entry });
  }

  // 未决问题：从窗口内助手回复里取最新问句；旧状态补后。
  const questionsSince: string[] = [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== 'assistant' || message.internal) continue;
    const text = message.content ?? '';
    if (!text.trim()) continue;
    for (const rawLine of text.split('\n')) {
      const line = rawLine.trim().replace(/^[-*]\s*/, '');
      if (!line || !/[?？]$/.test(line)) continue;
      const capped = capText(line, QUESTION_CHARS);
      if (!questionsSince.includes(capped)) questionsSince.push(capped);
      if (questionsSince.length >= OPEN_QUESTIONS_MAX) break;
    }
    if (questionsSince.length >= OPEN_QUESTIONS_MAX) break;
  }
  state.openQuestions = [];
  for (const question of questionsSince) pushUnique(state.openQuestions, question, OPEN_QUESTIONS_MAX);
  for (const question of previous?.openQuestions ?? []) {
    pushUnique(state.openQuestions, question, OPEN_QUESTIONS_MAX);
  }

  return state;
}

export function hasTaskStateFacts(state: CompactionTaskState): boolean {
  return state.changedFiles.length > 0
    || state.passedCommands.length > 0
    || state.failedCommands.length > 0
    || state.errors.length > 0
    || state.openQuestions.length > 0;
}

function sectionLines(state: CompactionTaskState): { title: string; lines: string[] }[] {
  const sections: { title: string; lines: string[] }[] = [];
  if (state.changedFiles.length > 0) {
    sections.push({ title: 'Changed files:', lines: state.changedFiles.map(path => `- ${path}`) });
  }
  const commandLines: string[] = [];
  for (const entry of state.failedCommands) {
    commandLines.push(entry.error
      ? `- failed: \`${entry.command}\` — ${entry.error}`
      : `- failed: \`${entry.command}\``);
  }
  for (const command of state.passedCommands) commandLines.push(`- passed: \`${command}\``);
  if (commandLines.length > 0) sections.push({ title: 'Verification commands:', lines: commandLines });
  if (state.errors.length > 0) {
    sections.push({ title: 'Key errors:', lines: state.errors.map(entry => `- ${entry.tool}: ${entry.excerpt}`) });
  }
  if (state.openQuestions.length > 0) {
    sections.push({ title: 'Open questions:', lines: state.openQuestions.map(question => `- ${question}`) });
  }
  return sections;
}

/**
 * 格式化成注入块，并强制执行独立预算（默认 1200 token 估算量级）。
 * 预算不够时按条目裁剪，宁缺勿超；单条超长行先截断。
 */
export function formatCompactionTaskState(
  state: CompactionTaskState,
  budgetTokens: number = TASK_STATE_BUDGET_TOKENS,
): { content: string; counts: TaskStateCounts } | undefined {
  if (!hasTaskStateFacts(state)) return undefined;
  const header = `${TASK_STATE_PREFIX}; facts from tool calls/results, not an LLM summary — no need to re-run passed commands unless the workspace changed):`;
  const sections = sectionLines(state);
  const keptSections: { title: string; lines: string[] }[] = [];
  const counts: TaskStateCounts = { changedFiles: 0, passedCommands: 0, failedCommands: 0, errors: 0, openQuestions: 0, tokens: 0 };
  let content = header;
  const tryAppend = (candidate: string): boolean => {
    if (estimateTextTokens(candidate) > budgetTokens) return false;
    content = candidate;
    return true;
  };
  for (const section of sections) {
    let sectionAdded = false;
    for (const line of section.lines) {
      const attempt = `${content}\n${sectionAdded ? '' : `${section.title}\n`}${line}`;
      if (!tryAppend(attempt)) {
        // 条目级预算：这一条放不下就停止该节（后面的通常同理，保持确定性截断）。
        break;
      }
      if (!sectionAdded) {
        keptSections.push({ title: section.title, lines: [line] });
        sectionAdded = true;
      } else {
        keptSections[keptSections.length - 1]!.lines.push(line);
      }
      if (section.title === 'Changed files:') counts.changedFiles++;
      else if (section.title === 'Verification commands:') {
        if (line.startsWith('- passed: ')) counts.passedCommands++;
        else counts.failedCommands++;
      } else if (section.title === 'Key errors:') counts.errors++;
      else counts.openQuestions++;
    }
  }
  if (keptSections.length === 0) return undefined;
  counts.tokens = estimateTextTokens(content);
  return { content, counts };
}

/** 解析上一次压缩注入的状态块。格式不匹配的行直接忽略，不猜。 */
export function parseCompactionTaskState(content: string): CompactionTaskState | undefined {
  if (!content.startsWith(TASK_STATE_PREFIX)) return undefined;
  const state = emptyTaskState();
  let section: 'files' | 'commands' | 'errors' | 'questions' | undefined;
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (line === 'Changed files:') { section = 'files'; continue; }
    if (line === 'Verification commands:') { section = 'commands'; continue; }
    if (line === 'Key errors:') { section = 'errors'; continue; }
    if (line === 'Open questions:') { section = 'questions'; continue; }
    if (!line.startsWith('- ')) continue;
    const body = line.slice(2);
    if (section === 'files') {
      pushUnique(state.changedFiles, body, CHANGED_FILES_MAX);
    } else if (section === 'commands') {
      if (body.startsWith('passed: ')) {
        const command = body.slice('passed: '.length).replace(/^`|`$/g, '');
        pushUnique(state.passedCommands, command, PASSED_COMMANDS_MAX);
      } else if (body.startsWith('failed: ')) {
        const escaped = body.slice('failed: '.length);
        const match = /^`(.*?)`(?:\s+—\s+(.*))?$/.exec(escaped);
        if (match) {
          const command = match[1]!;
          if (!state.failedCommands.some(entry => entry.command === command)) {
            state.failedCommands.push({ command, error: match[2] ?? '' });
            if (state.failedCommands.length > FAILED_COMMANDS_MAX) state.failedCommands.length = FAILED_COMMANDS_MAX;
          }
        }
      }
    } else if (section === 'errors') {
      const separator = body.indexOf(': ');
      if (separator > 0 && state.errors.length < ERROR_EXCERPTS_MAX) {
        state.errors.push({ tool: body.slice(0, separator), excerpt: body.slice(separator + 2) });
      }
    } else if (section === 'questions') {
      pushUnique(state.openQuestions, body, OPEN_QUESTIONS_MAX);
    }
  }
  return state;
}

