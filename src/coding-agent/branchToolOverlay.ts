// 支级 overlay 的工具包装（2026-12 B-P3a-2b）。
//
// 为什么需要它：账本（branchWriteLedger）只回答「收不收下」，但子代理的
// `write_file`/`edit_file` 今天经同一份工具适配器直接落会话树——没有一个
// 位置能说「这一支的写只落账、不落树」。包装就是那个位置：它在编排器给
// 每支包一层 `ToolAdapter` 时生效，宿主只负责执行（读树、写盘）。
//
// 判据（设计稿 §3.6/3.7）：读/写编辑落账；`execute_command` 仍看会话树
// （这是 overlay 的唯一分叉点，工具说明与 envFacts 里明写）；账里没有的读
// 先捕捉基线再原样交给宿主——基线是「支读到的版本」，不是「此刻落盘的
// 版本」。上限与拒绝全在账本里，包装不另做一份口径。
//
// 边界：面板/进度不是模型反馈；这里的工具结果把「未合并」明说给模型，
// 不静默。

import type { ToolAdapter, ToolCall, ToolResult, ToolDefinition } from '../shared/types';
import type { WorkspaceSnapshotPort } from '../shared/workspaceSnapshot';
import type { BranchRawFilePort } from '../shared/branchOverlayPort';
import { editStringNotFoundError, findEditMatch } from '../shared/editMatch';
import { formatEditHunk, formatNumberedLines, lineRangeAt, stripLineNumberGutter } from '../shared/lineGutter';
import { formatSymbolOutline } from '../shared/symbolOutline';
import { safeParseArgs } from '../shared/format';
import { MERGE_BRANCH_TOOL_NAME } from '../shared/toolDefs';
import { BRANCH_OVERLAY_LIMITS, type BranchWriteLedger } from './branchWriteLedger';

/** 每一条 overlay 结果都带的事实：命令仍看会话树，别让它以为测试看见了改动。 */
const NOT_MERGED_NOTE = 'branch overlay: this edit lives only in this branch\'s account — not merged into the session tree; commands and other branches still see the old version';

export class BranchToolOverlay implements ToolAdapter {
  constructor(
    private readonly host: ToolAdapter,
    private readonly port: BranchRawFilePort,
    private readonly ledger: BranchWriteLedger,
  ) {}

  getTools(): ToolDefinition[] {
    return this.host.getTools();
  }

  getMetadata(toolName: string) {
    const meta = this.host.getMetadata(toolName);
    // overlay 的写不碰会话树：不取写锁、也不记树写所有权
    //（FileWriteOwnership 只管落盘的写）。代价是同批同路径的 overlay 写在
    // 引擎里不再串行——账本自己的写入是同步的，先后顺序仍由调用顺序决定。
    if (toolName === 'write_file' || toolName === 'edit_file' || toolName === 'replace_files') {
      return { ...meta, isWrite: false };
    }
    return meta;
  }

  getSnapshotPort(): WorkspaceSnapshotPort | undefined {
    return this.host.getSnapshotPort?.();
  }

  diagnoseProject(projectDir: string): Promise<import('../shared/tsDiagnostics').TsDiagnostic[] | undefined> {
    return this.host.diagnoseProject
      ? this.host.diagnoseProject(projectDir)
      : Promise.resolve(undefined);
  }

  emitQueued(toolCall: ToolCall): void {
    this.host.emitQueued?.(toolCall);
  }

  emitDenied(toolCall: ToolCall, reason: string): void {
    this.host.emitDenied?.(toolCall, reason);
  }

  async execute(toolCall: ToolCall, signal?: AbortSignal): Promise<ToolResult> {
    switch (toolCall.function.name) {
      case 'read_file': return this.readFile(toolCall);
      case 'write_file': return this.writeFile(toolCall);
      case 'edit_file': return this.editFile(toolCall);
      case 'replace_files': return this.replaceFiles(toolCall);
      // 子代理不能自合（设计稿 §3.5.6）：父侧没结算前它的账还在动，
      // 自合等于绕过「合不合由父模型/用户决定」。诚实拒绝，并告诉它怎么交账。
      case MERGE_BRANCH_TOOL_NAME:
        return this.fail(
          toolCall,
          'merge_branch cannot be called from inside a delegated branch — only the parent decides what merges. Put the changed paths and what you verified into your final result; the parent will merge them.',
        );
      // execute_command 仍落会话树（设计稿 §3.7 的唯一分叉点），一律交给宿主。
      default: return this.host.execute(toolCall, signal);
    }
  }

  /** 账里有这一版就读账（支读自己的写）；否则先捕捉基线再原样交给宿主。 */
  private async readFile(toolCall: ToolCall): Promise<ToolResult> {
    const args = safeParseArgs(toolCall.function.arguments);
    const pathArg = String(args.path ?? '');
    const entry = this.ledger.entry(pathArg);
    if (entry) return overlayReadResult(toolCall, pathArg, entry.content, args);

    const base = await this.port.readBranchFile(pathArg, BRANCH_OVERLAY_LIMITS.maxFileBytes);
    if (base.ok) this.ledger.noteRead(pathArg, base.content);
    else if (base.reason === 'missing') this.ledger.noteRead(pathArg, null);
    else this.ledger.noteOversized(pathArg);
    return this.host.execute(toolCall);
  }

  private async writeFile(toolCall: ToolCall): Promise<ToolResult> {
    const args = safeParseArgs(toolCall.function.arguments);
    const pathArg = String(args.path ?? '');
    const content = String(args.content ?? '');
    const append = args.append === true;
    const overwrite = args.overwrite === true;

    const existing = this.ledger.entry(pathArg);
    let base = this.ledger.baseOf(pathArg);
    if (base === undefined) {
      const read = await this.port.readBranchFile(pathArg, BRANCH_OVERLAY_LIMITS.maxFileBytes);
      if (read.ok) {
        base = read.content;
        this.ledger.noteRead(pathArg, read.content);
      } else if (read.reason === 'missing') {
        base = null;
        this.ledger.noteRead(pathArg, null);
      } else {
        return this.fail(toolCall, read.error);
      }
    }

    // 读前门（与适配器同文案口径）：覆写一个已存在、本支没读过的文件，会
    // 静默丢掉模型从未见过的内容。
    if (!append && !overwrite && !existing && base !== null) {
      return this.fail(
        toolCall,
        `write_file refused: ${pathArg} already exists and has not been read in this session. Read it first with read_file (then edit_file for a targeted change), or pass overwrite:true to replace the whole file.`,
      );
    }

    const kind = existing?.kind ?? (base === null ? 'create' : 'modify');
    const final = append ? `${existing?.content ?? base ?? ''}${content}` : content;
    const stored = this.ledger.store(pathArg, final, kind);
    if (!stored.ok) return this.fail(toolCall, stored.error);

    const summary = this.ledger.summary();
    return {
      id: `tool_${Date.now()}`,
      toolName: 'write_file',
      result: `${append ? 'Appended' : 'Wrote'} ${content.length} bytes to ${pathArg} (${NOT_MERGED_NOTE}; ${summary.files} file(s) pending; file now ${stored.bytes} bytes in this branch)`,
      success: true,
      duration: 0,
    };
  }

  private async editFile(toolCall: ToolCall): Promise<ToolResult> {
    const args = safeParseArgs(toolCall.function.arguments);
    const pathArg = String(args.path ?? '');
    const oldStr = stripLineNumberGutter(String(args.oldString ?? '')) ?? String(args.oldString ?? '');
    const newStr = stripLineNumberGutter(String(args.newString ?? '')) ?? String(args.newString ?? '');
    const allowMultiple = Boolean(args.allowMultiple);
    return this.applyEdit(toolCall, pathArg, oldStr, newStr, allowMultiple);
  }

  /** 多文件替换：逐文件应用同一处替换，与适配器一样逐个报结果（不是合并事务）。 */
  private async replaceFiles(toolCall: ToolCall): Promise<ToolResult> {
    const args = safeParseArgs(toolCall.function.arguments);
    const files = Array.isArray(args.files) ? args.files.map(String) : [];
    const oldStr = String(args.oldString ?? '');
    const newStr = String(args.newString ?? '');
    const allowMultiple = Boolean(args.allowMultiple);
    if (files.length === 0) return this.fail(toolCall, 'No files specified');

    const lines: string[] = [];
    let errors = 0;
    let replacements = 0;
    for (const file of files) {
      const result = await this.applyEdit(toolCall, file, oldStr, newStr, allowMultiple);
      if (result.success) {
        replacements += 1;
        lines.push(`✓ ${file}: replaced ${allowMultiple ? 'all' : '1'} occurrence(s)`);
      } else {
        errors += 1;
        lines.push(`✗ ${file}: ${result.error ?? 'edit failed'}`);
      }
    }
    const summary = this.ledger.summary();
    return {
      id: `tool_${Date.now()}`,
      toolName: 'replace_files',
      result: `${files.length} file(s) processed, ${replacements} replaced, ${errors} error(s) (${NOT_MERGED_NOTE}; ${summary.files} file(s) pending)\n${lines.join('\n')}`,
      success: errors === 0,
      duration: 0,
    };
  }

  private async applyEdit(
    toolCall: ToolCall,
    pathArg: string,
    oldStr: string,
    newStr: string,
    allowMultiple: boolean,
  ): Promise<ToolResult> {
    const entry = this.ledger.entry(pathArg);
    let text: string;
    if (entry) {
      text = entry.content;
    } else {
      const read = await this.port.readBranchFile(pathArg, BRANCH_OVERLAY_LIMITS.maxFileBytes);
      if (!read.ok) {
        return this.fail(toolCall, read.reason === 'missing' ? `File not found: ${pathArg}` : read.error, 'edit_file');
      }
      text = read.content;
      if (this.ledger.baseOf(pathArg) === undefined) this.ledger.noteRead(pathArg, read.content);
    }

    const match = findEditMatch(text, oldStr);
    if (!match) return this.fail(toolCall, editStringNotFoundError(pathArg, oldStr), 'edit_file');
    const occurrences = match.normalizedText.split(match.normalizedOld).length - 1;
    if (occurrences > 1 && !allowMultiple) {
      return this.fail(
        toolCall,
        `Found ${occurrences} occurrences of the string. Set allowMultiple:true to replace all, or provide more context to narrow the match.`,
        'edit_file',
      );
    }

    const replacement = match.lineEnding === 'crlf' ? newStr.replace(/\r?\n/g, '\r\n') : newStr.replace(/\r\n/g, '\n');
    const newText = allowMultiple
      ? match.text.replaceAll(match.old, replacement)
      : match.text.slice(0, match.index) + replacement + match.text.slice(match.index + match.old.length);

    const stored = this.ledger.store(pathArg, newText, 'modify');
    if (!stored.ok) return this.fail(toolCall, stored.error, 'edit_file');

    const range = lineRangeAt(newText, match.index, replacement);
    const hunk = formatEditHunk(newText, range.startLine, range.endLine);
    const summary = this.ledger.summary();
    return {
      id: `tool_${Date.now()}`,
      toolName: toolCall.function.name,
      result: `Replaced ${allowMultiple ? occurrences : 1} occurrence(s) in ${pathArg} (now ${newText.split('\n').length} lines) (${NOT_MERGED_NOTE}; ${summary.files} file(s) pending).\nChanged region:\n${hunk}`,
      success: true,
      duration: 0,
    };
  }

  private fail(toolCall: ToolCall, error: string, toolName?: string): ToolResult {
    return {
      id: toolCall.id,
      toolName: toolName ?? toolCall.function.name,
      error,
      success: false,
      duration: 0,
    };
  }
}

/** 账里这一版按 read_file 的形状读出（行号/范围/大纲），再冠以未合并事实。 */
function overlayReadResult(
  toolCall: ToolCall,
  pathArg: string,
  content: string,
  args: Record<string, unknown>,
): ToolResult {
  const lines = content.split('\n');
  const numbered = args.lineNumbers !== false;
  const startLine = typeof args.startLine === 'number' ? Math.max(1, args.startLine) : null;
  const endLine = typeof args.endLine === 'number' ? Math.max(1, args.endLine) : null;

  let body: string;
  if (args.outline === true) {
    body = formatSymbolOutline(pathArg, content);
  } else if (startLine !== null || endLine !== null) {
    const from = startLine ?? 1;
    const to = endLine !== null ? Math.min(endLine, lines.length) : lines.length;
    const slice = lines.slice(from - 1, to);
    body = numbered ? formatNumberedLines(slice, from) : slice.join('\n');
  } else {
    body = numbered ? formatNumberedLines(lines, 1) : content;
  }

  return {
    id: toolCall.id,
    toolName: 'read_file',
    result: `[${NOT_MERGED_NOTE}]\n${body}`,
    success: true,
    duration: 0,
  };
}
