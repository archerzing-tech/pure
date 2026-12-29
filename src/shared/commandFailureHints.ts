// src/shared/commandFailureHints.ts
// 命令失败的机械归因提示（2026-12-29）：只按输出文本追加一条明确提示，
// 让模型不用只靠自己读 stderr；不自动重跑，避免重复执行有副作用的命令。
// CLI 与 GUI 共用（formatCommandError / 超时兜底都走这里），保证两端一致。

export type CommandFailureKind =
  | 'command_not_found'
  | 'permission_denied'
  | 'port_in_use'
  | 'disk_full'
  | 'network_timeout'
  | 'timeout_truncated';

const HINTS: Record<CommandFailureKind, string> = {
  command_not_found:
    'Executable or path not found — verify the command name/path; install it or use an absolute path before retrying.',
  permission_denied:
    'Permission denied — check file/directory permissions or sandbox restrictions; do not retry the same command unchanged.',
  port_in_use:
    'Port already in use — stop the process holding it or pick another port; retrying on the same port will fail again.',
  disk_full:
    'Disk space exhausted — free space or choose another output location before retrying.',
  network_timeout:
    'Network error/timeout — check connectivity or proxy and try an alternative source; this is not necessarily a code error.',
  timeout_truncated:
    'Command timed out — partial output above is salvaged; for long builds/tests use background:true and poll task_list, or raise timeoutMs instead of rerunning synchronously.',
};

const PATTERNS: Array<{ kind: CommandFailureKind; re: RegExp }> = [
  { kind: 'timeout_truncated', re: /Command timed out after|timed out and was terminated|Terminated by timeout/i },
  {
    kind: 'port_in_use',
    re: /EADDRINUSE|address already in use|port .* already in use|端口.*被占用|address already in use/i,
  },
  {
    kind: 'disk_full',
    re: /ENOSPC|No space left on device|not enough space on the disk|磁盘空间不足|设备上没有空间/i,
  },
  {
    kind: 'permission_denied',
    re: /EACCES|EPERM|Permission denied|operation not permitted|Access is denied|权限不足|拒绝访问/i,
  },
  {
    kind: 'command_not_found',
    re: /command not found|: not found\b|is not recognized as an internal or external command|不是内部或外部命令|不是可运行的程序|无法将.*识别为|No such file or directory/i,
  },
  {
    kind: 'network_timeout',
    re: /ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|getaddrinfo|Temporary failure in name resolution|Could not resolve host|Connection timed out|Operation timed out|network is unreachable|TLS handshake|SSL handshake/i,
  },
];

/** 按输出文本判定常见失败类别；无法判定返回 null。 */
export function classifyCommandFailure(message: string): CommandFailureKind | null {
  if (!message) return null;
  for (const { kind, re } of PATTERNS) {
    if (re.test(message)) return kind;
  }
  return null;
}

/** 返回一行归因提示（不含换行）；无法判定或已有等价恢复提示时返回 ''。 */
export function commandFailureHint(message: string): string {
  const kind = classifyCommandFailure(message);
  if (!kind) return '';
  // 超时输出若已自带可执行恢复路径（Node/GUI 超时 salvage 文案），不重复提示。
  if (kind === 'timeout_truncated' && /background:true|timeoutMs up to|poll with task_list/i.test(message)) return '';
  return `Hint: ${HINTS[kind]}`;
}

/** 给错误文本追加归因提示（已有则原样返回）。 */
export function appendCommandFailureHint(message: string): string {
  const hint = commandFailureHint(message);
  if (!hint) return message;
  return `${message}\n${hint}`;
}
