// src/cli_permission.ts
// v0.1 — Permission prompts for the CLI direct-harness path (P1-8).
// The GUI wires PermissionManager via a PermissionDialog; the terminal has no
// dialog, so this module renders a compact confirmation block (tool + risk +
// path + content preview) and reads y / a / n from stdin. Non-TTY runs
// (piped input, CI) auto-allow safe reads and deny writes — a write can never
// slip through without an explicit interactive confirmation.
// Kept out of src/cli.ts so tests can import these pure helpers without
// triggering the CLI's module-level `main()` side effect.

import * as readline from 'node:readline';
import { relative as relativePath, resolve as resolvePath, sep } from 'node:path';
import type { PermissionDecision, PermissionRequestHandler, PermissionRequestInfo } from './coding-agent/types';
import { hookApprovalKey, type HookApprovalStore } from './shared/userHookApprovals';
import type { UserHookGate } from './shared/userHookRunner';
import type { UserHook, UserHookEvent } from './shared/userHooks';
import { bold, cyan, dim, green, magenta, red, yellow } from './termcolors';
import { isVerificationCommand } from './shared/delivery';

/**
 * Render the confirmation block shown before a permission-sensitive tool runs.
 * Pure (no I/O) so it can be unit-tested.
 */
export function formatPermissionRequest(info: PermissionRequestInfo): string {
  const lines: string[] = [];
  lines.push(`  ${magenta('🔐')} ${cyan(info.tool)} ${dim('—')} ${dim(info.description)}`);
  lines.push(`    ${dim('Risk:')} ${riskColor(info.dangerLevel)}`);
  if (info.command) lines.push(`    ${dim('Command:')} ${info.command}`);
  if (info.path) lines.push(`    ${dim('Path:')} ${info.path}`);
  if (info.contentPreview) {
    const rule = dim('─'.repeat(38));
    lines.push(`    ${rule}`);
    for (const raw of info.contentPreview.split('\n')) {
      lines.push(`    ${wrapLine(raw, 120)}`);
    }
    lines.push(`    ${rule}`);
  }
  return lines.join('\n') + '\n';
}

/** Cap a preview line so a 4000-char single-line write can't flood the terminal. */
function wrapLine(line: string, max: number): string {
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

/**
 * Parse the user's answer to the permission prompt.
 * Returns null for unrecognized input (denied by default upstream).
 */
export function parsePermissionAnswer(raw: string): { allowed: boolean; remember: boolean } | null {
  const a = raw.trim().toLowerCase();
  if (a === 'y' || a === 'yes' || a === '是' || a === '允许') return { allowed: true, remember: false };
  if (a === 'a' || a === 'always' || a === '始终允许') return { allowed: true, remember: true };
  if (a === 'n' || a === 'no' || a === '否' || a === '拒绝') return { allowed: false, remember: false };
  return null;
}

/**
 * Non-interactive stdin (pipe/CI): safe reads auto-approve, everything that
 * would normally require a confirmation is denied. Exported for tests.
 */
export function nonTtyDecision(info: PermissionRequestInfo): PermissionDecision {
  if (info.dangerLevel === 'safe') {
    return { allowed: true, autoApproved: true, reason: 'non-interactive read (auto-approved)' };
  }
  // 措辞自解释（2026-10-10）：拒绝原因是「非交互环境无法确认」，不是「没有
  // 权限」——模型把上一版措辞转述成「没有权限了」，用户以为配置被改。
  return { allowed: false, reason: 'Non-interactive: this operation requires TTY confirmation (write/command; danger-level operations are never auto-approved).' };
}

/**
 * Create the CLI permission request handler. Interactive on a TTY, safe-denies
 * writes on piped stdin.
 *
 * `autoApprove`: `true` short-circuits every non-aborted call with
 * `{ allowed: true, autoApproved: true }` — **except** danger-level operations
 * (`dangerLevel === 'danger'`，不可逆/破坏性）：那一档永远落到交互门（TTY 确认
 * / 非 TTY 拒绝）。这是 2026-10-10 的立场修正：请求级风险评估不再关闭
 * autoApprove（那会把「做着做着突然没权限」暴露给用户），护栏换到操作分级
 * ——模型说这轮有风险只影响提示行，操作本身危不危险由 dangerLevel 说了算。
 *
 * The function-level default is `false` (interactive prompt / non-tty
 * safe-reads-only fallback) — deliberately the *safer* path, so a future
 * caller who forgets to pass the arg will be asked instead of silently
 * approving. The CLI passes `true` for ordinary requests when its default
 * auto-approve policy is active.
 */
/** 非交互授权里绝不放行的动作：写盘重定向之外，任何变更类命令都不算「项目自证」。 */
const DESTRUCTIVE_COMMAND_RE = /\b(?:rm|rmdir|mv|cp|dd|sudo|su|chmod|chown|kill|pkill|curl|wget|ssh|scp|nc|git\s+(?:push|reset|clean|checkout|restore|commit)|npm\s+(?:install|i|publish|ci)|bun\s+(?:add|install|remove)|pnpm\s+(?:add|install|remove)|yarn\s+(?:add|install)|pip3?\s+install|docker\s+)/i;
/** 管道后段只允许「读输出」的过滤器（tail/head/grep 一类的常规写法）。 */
const READ_ONLY_PIPE_RE = /^(?:\d+\s*)?(?:tail|head|grep|rg|cat|wc|sort|uniq|cut|tr|sed|awk|jq|column|nl|echo|true|false|date)\b/i;

/**
 * 这条命令是否属于「本次运行已授权的项目自证」（2026-11-23 一次性 CLI 判例）：
 * 非交互模式没有 TTY，命令一律拿不到确认，修复类任务因此只剩「手算」这一条
 * 路——模型的结论没被任何一次真实执行验证过，还会把「手算通过」当成交付证据。
 *
 * 授权边界与交付闸一致：第一段必须是 test / typecheck / build / lint 这类项目
 * 自己的验收入口；后续管道段只能是读输出的过滤器；出现写盘重定向，或 rm / mv /
 * git push / 安装类动作，一律不授权（那些不是自证，是变更）。
 */
/** 运行时跑工作区自建验证脚本的写法（`python3 verify.py`、`node tests/verify.mjs`）。
 *  2027-01-01 游戏实测判例：交付提示要求把验证脚本放工作区（tests/verify.mjs），
 *  但非交互授权只认内置验收入口，模型跑 `python3 verify.py v0` 被门禁拦下，只能
 *  改写 /tmp 运行器绕路，重复 5 次还丢掉了验收。 */
const VERIFICATION_RUNTIME_RE = /^(?:python3?|py|node|deno|bun|tsx|ts-node|bash|sh)$/i;
/** 只认相对路径且文件名像验证脚本，避免把任意 `python3 app.py` 当自证放行。
 *  目录不限（`evidence/verify.py`、`tests/verify.mjs` 都算），只看文件名里带
 *  verify/check/test/e2e/smoke/acceptance/diag 词段（2027-01-01 游戏实测：模型
 *  把脚本放到 evidence/ 下，旧表只认固定目录名，execute_command 仍被拦）。 */
const WORKSPACE_VERIFICATION_SCRIPT_RE = /^(?:[\w.-]+\/)*(?:[\w.-]*[._-])?(?:verify|e2e|smoke|acceptance|check|diag|tests?)(?:[._-][\w.-]*)?\.(?:py|mjs|cjs|js|mts|cts|ts|sh|bash|zsh)$/i;
/** 只读探路命令（看版本/目录/文件内容）：不写盘、不装包、不联网。
 *  2027-01-01 游戏实测：模型开场 `node -v && pwd` 被 TTY 门禁拒，于是认定
 *  「命令全被封」，绕去外部工具，连验证脚本也不敢用 execute_command 跑。 */
const READ_ONLY_INSPECTION_CMD_RE = /^(?:pwd|ls|cat|head|tail|wc|which|stat|file|realpath|dirname|basename|uname|whoami|id|grep|rg|column|nl|jq|echo|printf|true|false|tail|head|sort|uniq|cut|tr)(?:\s|$)/i;
/** 运行时版本探针：只认无参数的版本旗标。 */
const VERSION_PROBE_RE = /^(?:node|python3?|py|bun|deno|npm|npx|tsc|rustc|cargo|git)\s+(?:-v|-V|--version)$/i;
/** git 只读子命令（查状态与历史，不改树）。 */
const GIT_READ_ONLY_RE = /^git\s+(?:status|diff|log|show|rev-parse|branch|ls-files|remote)(?:\s|$)/i;
/** `node --check file`：只做语法检查，不执行代码。 */
const NODE_SYNTAX_CHECK_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*node\s+(?:--check|-c)\s+[^\s;&|]+$/i;
/** 输出重定向只允许落到临时目录：测试把结果写到 /tmp 是常规写法，不碰产品。 */
const TEMP_OUTPUT_RE = /^(?:\/tmp(?:\/|$)|\/private\/tmp(?:\/|$)|\/var\/folders(?:\/|$)|\/var\/tmp(?:\/|$))/;

function isReadOnlyInspectionSegment(segment: string): boolean {
  const s = segment.trim();
  if (!s) return false;
  if (/^exit(?:\s+\d+)?$/i.test(s)) return true;
  return READ_ONLY_INSPECTION_CMD_RE.test(s) || VERSION_PROBE_RE.test(s) || GIT_READ_ONLY_RE.test(s) || NODE_SYNTAX_CHECK_RE.test(s);
}

/** 展开有界的 `for x in ...; do BODY; done`（只认 `for`，不认可能死循环的 `while`）。
 *  2027-01-01 游戏实测：模型用 `for r in 0 1 2 3; do python3 verify.py $r || exit 1; done`
 *  一次跑完各轮验证，旧拆分把它当普通 shell 命令拒绝。 */
function flattenBoundedForLoops(command: string): string {
  return command.replace(/\bfor\s+\w+\s+in\s+[^;]+;\s*do\b([\s\S]*?)\bdone\b/gi, ' $1 ');
}

/** `cd <dir>` 前缀：只允许不带 `..`、不落到根目录或临时目录的目录，避免借切 cwd 跑工作区外的脚本。 */
function isSafeCdSegment(segment: string): boolean {
  const m = /^(?:cd|pushd)\s+(.+)$/i.exec(segment.trim());
  if (!m) return false;
  const raw = m[1]!.trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/');
  if (!raw || raw === '/' || raw.split('/').includes('..')) return false;
  if (TEMP_OUTPUT_RE.test(raw) || /^\$\{?(?:TMPDIR|TEMP)\b/i.test(raw)) return false;
  return true;
}

/** 检查命令里的每个重定向都只写向临时目录或 /dev/null（`2>&1` 已先摘掉）。 */
function redirectsOnlyToTemp(command: string): boolean {
  if (command.includes('<<')) return false;
  for (const match of command.matchAll(/\d?>>?\s*([^\s;&|]+)/g)) {
    const target = (match[1] ?? '').replace(/^['"]|['"]$/g, '');
    if (target === '/dev/null' || TEMP_OUTPUT_RE.test(target)) continue;
    return false;
  }
  return true;
}

function isWorkspaceVerificationScriptInvocation(segment: string, workspaceDir?: string): boolean {
  const tokens = segment.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) i++;
  const runner = tokens[i];
  if (!runner || !VERIFICATION_RUNTIME_RE.test(runner)) return false;
  const args = tokens.slice(i + 1).map((t) => t.replace(/^['"]|['"]$/g, ''));
  // 内联代码（-c/-e）不是可复现的验证脚本。
  if (args.some((a) => a === '-c' || a === '-e' || a.startsWith('--eval'))) return false;
  const script = args.find((a) => !a.startsWith('-'));
  if (!script) return false;
  const norm = script.replace(/\\/g, '/');
  if (norm.split('/').includes('..')) return false;
  // 路径里不能带命令替换/重定向/引号残留。
  if (/[`>$<>|;&]/.test(norm)) return false;
  if (norm.startsWith('/') || /^[A-Za-z]:\//.test(norm)) {
    // 绝对路径只允许落在传入的 CLI 工作区内（2027-01-01 游戏实测：模型直接用
    // 工作区绝对路径跑 verify_game.py，旧规则一律拒）。
    if (!workspaceDir) return false;
    const root = resolvePath(workspaceDir);
    const abs = resolvePath(norm);
    if (abs !== root && !abs.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)) return false;
    const rel = relativePath(root, abs).replace(/\\/g, '/');
    if (!rel || rel.startsWith('..')) return false;
    return WORKSPACE_VERIFICATION_SCRIPT_RE.test(rel);
  }
  return WORKSPACE_VERIFICATION_SCRIPT_RE.test(norm);
}

export function isAuthorizableVerificationCommand(command: string, workspaceDir?: string): boolean {
  // 2>&1 / 2>/dev/null 是读输出的常规写法，先摘掉再判重定向。
  const cleaned = command.replace(/\d?>>?\s*(?:&\d|\/dev\/null)/g, ' ').trim();
  if (!cleaned) return false;
  if (!redirectsOnlyToTemp(cleaned)) return false;
  // 命令替换/反引号能藏任意命令，非交互授权一律不认。
  if (/`|\$\(/.test(cleaned)) return false;
  const flattened = flattenBoundedForLoops(cleaned);
  const segments = flattened.split(/&&|\|\||[;|]/).map((s) => s.trim()).filter(Boolean);
  if (segments.length === 0) return false;
  if (segments.some((s) => DESTRUCTIVE_COMMAND_RE.test(s))) return false;
  // `cd <dir>` 只是切目录，不算验证本身；不安全的 cd（根/临时目录/..）直接拒。
  for (const s of segments) {
    if (/^(?:cd|pushd)\b/i.test(s) && !isSafeCdSegment(s)) return false;
  }
  const meaningful = segments.filter((s) => !/^(?:cd|pushd)\b/i.test(s));
  if (meaningful.length === 0) return false;
  const isVerificationSegment = (s: string): boolean => isVerificationCommand(s) || isWorkspaceVerificationScriptInvocation(s, workspaceDir);
  const isReadOnlySegment = (s: string): boolean => isReadOnlyInspectionSegment(s) || READ_ONLY_PIPE_RE.test(s);
  // 整条都是只读探路（`node -v && pwd`）：不需要批准任何新决定，直接放行。
  if (meaningful.every(isReadOnlySegment)) return true;
  // 至少有一段是验证命令；其余段只能是验证命令、读输出的过滤器/只读探路
  // （`node --check a.js && node test.js` 的语法检查段在前也算）。
  if (!meaningful.some(isVerificationSegment)) return false;
  return meaningful.every((s) => isVerificationSegment(s) || isReadOnlySegment(s));
}

export interface CliPermissionOptions {
  /** 非 TTY 下把项目自己的验证命令视为本次运行的授权（见 isAuthorizableVerificationCommand）。 */
  authorizeVerificationCommands?: boolean;
  /** 当前 CLI 工作区目录：验证脚本的绝对路径只在这个目录内被授权。 */
  workspaceDir?: string;
}

// REPL 主 readline 是否正在等待输入。权限确认临时开的 readline 调 close()
// 会把 process.stdin 暂停，主 REPL 的下一轮 rl.question 于是永远收不到行
// （2026-12-30 真机判例：经历一次 Allow? 后，第二轮输入只回显不执行）。
// 只在 REPL 会话里恢复，避免一次性 CLI 因 stdin 保持流动而不退出。
let cliReplInputActive = false;
export function setCliReplInputActive(active: boolean): void {
  cliReplInputActive = active;
}

function closePromptReadline(rl: readline.Interface): void {
  rl.close();
  if (cliReplInputActive) process.stdin.resume();
}

export function createCliPermissionHandler(autoApprove = false, options: CliPermissionOptions = {}): PermissionRequestHandler {
  return async (info: PermissionRequestInfo): Promise<PermissionDecision> => {
    // Already-aborted signal: addEventListener on an aborted signal never
    // fires, so without this the prompt would hang forever. Honored *before*
    // the auto-approve shortcut so Ctrl+C still cancels an in-flight tool call.
    if (info.signal?.aborted) return { allowed: false, reason: 'aborted by user' };

    // Ordinary CLI requests may trust the operator's prompt and approve every
    // tool call. Danger-level operations are the carve-out: the interactive
    // gate below still applies to them. Use `--prompt-on-tool` (handled in
    // cli.ts parseArgs) to opt into interactive confirmation for EVERY call.
    if (autoApprove && info.dangerLevel !== 'danger') {
      return { allowed: true, autoApproved: true, reason: 'CLI auto-approve (operator reviewed the prompt)' };
    }

    if (!process.stdin.isTTY) {
      // 项目自证的确认路径：没有人在键盘前，但「跑一遍项目自己的测试」不需要
      // 人去批准什么新决定，它就是本次运行被要求做的事。模型发起的其他命令
      // 照旧落到 nonTtyDecision 的拒绝。
      if (options.authorizeVerificationCommands && info.command && isAuthorizableVerificationCommand(info.command, options.workspaceDir)) {
        return { allowed: true, autoApproved: true, reason: 'non-interactive: project verification or read-only inspection command (authorized for this run)' };
      }
      return nonTtyDecision(info);
    }

    // Leading newline separates the prompt from streamed token output (the
    // engine is blocked awaiting this decision, so nothing interleaves here).
    process.stdout.write('\n' + formatPermissionRequest(info));

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let aborted = false;
    const answer = await new Promise<string>(resolve => {
      const onAbort = () => {
        aborted = true;
        resolve('');
      };
      info.signal?.addEventListener('abort', onAbort, { once: true });
      rl.question(`  Allow? ${bold('y')}es / ${bold('n')}o / ${bold('a')}llow always (session): `, raw => {
        info.signal?.removeEventListener('abort', onAbort);
        resolve(raw);
      });
    });
    closePromptReadline(rl);

    process.stdout.write('\n');
    if (aborted) {
      // The run was cancelled (e.g. REPL Ctrl+C) while this prompt was pending.
      process.stdout.write(`  ${yellow('⏹')}  ${dim('Cancelled.')}\n`);
      return { allowed: false, reason: 'aborted by user' };
    }
    const parsed = parsePermissionAnswer(answer);
    if (!parsed) {
      process.stdout.write(`  ${yellow('⏹')}  ${dim('Invalid answer — denying.')}\n`);
      return { allowed: false, reason: 'invalid answer, denied' };
    }
    if (parsed.allowed) {
      process.stdout.write(`  ${green('✓')} ${parsed.remember ? dim('Allowed for this session.') : dim('Allowed once.')}\n`);
      return { allowed: true, remember: parsed.remember };
    }
    process.stdout.write(`  ${red('✗')} ${dim('Denied.')}\n`);
    return { allowed: false, reason: 'denied by user' };
  };
}

function riskColor(level: 'safe' | 'caution' | 'danger'): string {
  switch (level) {
    case 'safe': return green('safe');
    case 'caution': return yellow('caution');
    case 'danger': return red('danger');
  }
}

// ── User-hook approval gate (2.3) ──
// The same y/a/n flow as tool permissions, one layer earlier: before a hook
// from hooks.json runs for the first time, the user confirms it. `a` persists
// per command text in the approval store (~/.pure/hooks-approved.json); `y`
// lasts the session only. Editing a command changes its SHA-256 key and so
// re-prompts — an approval never transfers to different code.

export type HookApprovalAnswer = 'once' | 'always' | 'deny';

/** Same answer vocabulary as parsePermissionAnswer, mapped to hook outcomes. */
export function parseHookApprovalAnswer(raw: string): HookApprovalAnswer | null {
  const a = raw.trim().toLowerCase();
  if (a === 'y' || a === 'yes' || a === '是' || a === '允许') return 'once';
  if (a === 'a' || a === 'always' || a === '始终允许') return 'always';
  if (a === 'n' || a === 'no' || a === '否' || a === '拒绝') return 'deny';
  return null;
}

/** Render the first-enable confirmation block for a hook. Pure (no I/O). */
export function formatHookApprovalRequest(command: string, event: UserHookEvent): string {
  const lines: string[] = [];
  lines.push(`  ${magenta('🪝')} ${cyan(`hook:${event}`)} ${dim('—')} ${dim('first enable, approval required')}`);
  lines.push(`    ${dim('Command:')} ${wrapLine(command, 120)}`);
  return lines.join('\n') + '\n';
}

/**
 * CLI hook gate: approved ("always") or session-approved ("y") hooks run;
 * everything else prompts once per command. Non-TTY stdin cannot confirm a
 * first enable, so unapproved hooks are denied there (the run logs the skip).
 *
 * Checks are serialized behind one queue: parallel read-tool calls share a
 * stdin, and two concurrent readline interfaces would interleave their prompts.
 */
export function createCliHookGate(store: HookApprovalStore): UserHookGate {
  const sessionOnce = new Set<string>();
  let queue: Promise<unknown> = Promise.resolve();

  async function check(hook: UserHook, event: UserHookEvent): Promise<boolean> {
    const key = hookApprovalKey(hook.command);
    if (store.isApproved(hook.command) || sessionOnce.has(key)) return true;
    if (!process.stdin.isTTY) return false;

    process.stdout.write('\n' + formatHookApprovalRequest(hook.command, event));
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise<string>(resolve => {
      rl.question(`  Allow this hook? ${bold('y')}es (this session) / ${bold('a')}lways / ${bold('n')}o: `, resolve);
    });
    closePromptReadline(rl);
    process.stdout.write('\n');

    const parsed = parseHookApprovalAnswer(answer);
    if (!parsed || parsed === 'deny') {
      process.stdout.write(`  ${red('✗')} ${dim('Hook denied — it will be skipped.')}\n`);
      return false;
    }
    if (parsed === 'always') {
      store.approve(hook.command);
      process.stdout.write(`  ${green('✓')} ${dim('Allowed always (cached per command).')}\n`);
    } else {
      sessionOnce.add(key);
      process.stdout.write(`  ${green('✓')} ${dim('Allowed for this session.')}\n`);
    }
    return true;
  }

  return {
    check(hook: UserHook, event: UserHookEvent): Promise<boolean> {
      const run = queue.then(() => check(hook, event));
      queue = run.then(() => undefined, () => undefined);
      return run;
    },
  };
}
