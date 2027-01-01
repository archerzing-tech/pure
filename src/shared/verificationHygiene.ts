import { hostEnv } from './hostEnv';
// src/shared/verificationHygiene.ts
// 验证卫生与重复验证硬收口（2026-12-24 审计 backlog 1 / 4）。
//
// 判例（session_1798097680311_3）：一个单文件游戏项目，模型把 4 个验证脚本
// 写进 /tmp 并反复重跑同一句 `node /tmp/verify_dungeon.js`；文件没变、结果
// 当然没变，纯白烧轮次与上下文。这里只放确定性判据（路径、哈希、同命令计数），
// 不猜任务是否完成：
// - 临时目录里的验证脚本不可复现、还会遗留 → 给建议落点 `tests/`。
// - 输入文件哈希没变、上次通过 → 复用上次结论，不重跑。
// - 同一验证命令在没有代码改动的回合里重复执行：拦下并喂回拒绝理由（不摘工具，
//   模型仍可改代码后再验，或直接收尾）。

/** 开关：默认开，PURE_REPEAT_VERIFY=0 关闭（A/B 与回退用，同 PURE_GREEN_GATE 思路）。 */
export function repeatVerificationEnabled(): boolean {
  return hostEnv() === undefined || hostEnv()?.PURE_REPEAT_VERIFY !== '0';
}

/** 验证卫生开关：默认开，PURE_VERIFY_HYGIENE=0 关闭（验证脚本落点拒写 + 已通过复用）。 */
export function verificationHygieneEnabled(): boolean {
  return hostEnv() === undefined || hostEnv()?.PURE_VERIFY_HYGIENE !== '0';
}

/** 同一验证命令在无代码改动时最多真跑几次（第 3 次起开始拦）。 */
export const MAX_IDENTICAL_VERIFICATION_RUNS = 2;
/** 连续拒绝上限：到这个数后不再放行重跑（放行只会再烧一轮且结果不会变），
 *  引擎改为发 handover 并结束本回合（windDown）。 */
export const MAX_REFUSALS_BEFORE_RELEASE = 2;
/** 验证脚本本身被改写的次数上限：只改测试/stub 不改变产品行为，前几次允许
 *  修正脚本自身的错，超过后拒绝继续改脚本——要求改产品代码或收尾。
 *  创建新验证脚本不占配额（首次把 harness 写出来不是「反复改」）；
 *  2027-01-01 游戏复测：脚本有 mock 错需要多轮修正，5 次再扣掉创建只剩 4 次，
 *  仍会在修好前被拒；8 次够一轮 harness 调试，改产品文件仍会重置配额。 */
export const MAX_VERIFICATION_SCRIPT_EDITS = 8;
/** 同一产品状态下允许新建的验证脚本文件数：防止换个文件名绕开改写上限。 */
export const MAX_VERIFICATION_SCRIPT_FILES = 3;

/** 临时目录：/tmp、/private/tmp、/var/folders、/var/tmp，以及 Windows 的 Temp。 */
export function isTemporaryPath(path: string): boolean {
  const p = path.trim().replace(/\\/g, '/');
  if (!p) return false;
  // 临时目录的环境变量写法：macOS 的 $TMPDIR 落在 /var/folders，Windows 的
  // %TEMP% / $env:TEMP 没写绝对路径。模型常用变量名写脚本，也得认。
  if (/^(?:\$TMPDIR|\$\{TMPDIR\}|%TEMP%|%TMP%|\$env:TEMP|\$env:TMP)(?:\/|$)/i.test(p)) return true;
  if (/^(?:\/tmp\/|\/private\/tmp\/|\/var\/folders\/|\/var\/tmp\/)/.test(p)) return true;
  return /(?:^|\/)(?:appdata\/local\/temp|temp)\//i.test(p);
}

/** 验证脚本的固定落点：工作区 `tests/` 下的干净文件名（去掉目录与临时前缀）。 */
export function suggestVerificationScriptPath(name: string): string {
  const base = name.trim().replace(/\\/g, '/').split('/').pop() ?? '';
  const cleaned = base.replace(/^\.+/, '').replace(/[^A-Za-z0-9._-]/g, '-') || 'verify.mjs';
  return `tests/${cleaned}`;
}

/** FNV-1a 32 位哈希（十六进制）：纯 JS、无依赖，够用于「内容变没变」比较。 */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** 验证输入的文件指纹：按路径排序后把「路径 + 内容哈希」拼起来再哈希一次。 */
export function hashVerificationInputs(files: ReadonlyArray<{ path: string; content: string }>): string {
  const parts = [...files]
    .map((f) => ({ path: f.path.replace(/\\/g, '/'), content: f.content }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => `${f.path}\u0000${fnv1a(f.content)}`);
  return fnv1a(parts.join('\n'));
}

export interface VerificationOutcome {
  fingerprint: string;
  passed: boolean;
  /** 通过那次验证的输出正文：命中复用时回放给模型，免得它为了「看一眼结果」
   *  再真跑一遍。 */
  output?: string;
}

/** 输入没变且上次通过：直接用上次结论，不重跑（失败的不复用——要改完再验）。 */
export function shouldReuseVerification(previous: VerificationOutcome | undefined, currentFingerprint: string): boolean {
  return previous !== undefined && previous.passed && previous.fingerprint === currentFingerprint;
}

/** 自建验证脚本命令（含 /tmp 下的诊断脚本）：node/deno/tsx/bun 跑一个带
 *  verify/e2e/smoke/acceptance/check/diag/test 名字的脚本文件。 */
const SCRIPT_VERIFICATION = /(?:^|\/)(?:[\w.-]*[._-])?(?:verify|e2e|smoke|acceptance|check|diag|tests?)(?:[._-][\w.-]*)?\.(?:mjs|cjs|js|mts|cts|ts|py|sh|bash|zsh|ps1)$/i;
/** 验证脚本文件名（用于落点判定：只有验证脚本才管落点，普通临时文件不管）。
 *  2026-12-26 探针：旧表只认 `verify…` 这种前缀，`run_tests.mjs`、`my-verify.js`
 *  写进 /tmp 不拦。改为「文件名里作为独立段出现的验证词」：`checkout.js`、
 *  `module.test.js` 都算，`checkout.js` 不算（check 后没有分隔符）。 */
const VERIFICATION_SCRIPT_NAME = /^(?:[\w.-]*[._-])?(?:verify|e2e|smoke|acceptance|check|diag(?:nos\w*)?|tests?)(?:[._-][\w.-]*)?\.(?:mjs|cjs|js|mts|cts|ts|py|sh|bash|zsh|ps1)$/i;

/** shell 包装器：剥掉后才是真正的验证命令（`bash -c 'node verify.mjs'`）。 */
const SHELL_WRAPPER = /^(?:bash|sh|zsh|dash|ksh|fish|cmd|cmd\.exe|powershell|powershell\.exe|pwsh)$/i;
const SHELL_INLINE_FLAG = /^(?:-[A-Za-z]*c|-command|\/c)$/i;
/** 整串就是一个包装器调用：`bash -lc "cd x && node verify.mjs"`。
 *  不能先按 `&&` 切段再剥——引号里的 `&&` 会被当成分段符，
 *  内层命令就被拆成半截（2026-12-26 探针）。 */
const SHELL_WRAPPER_CALL = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:(?:time|nohup|sudo|env|command)\s+)*(?:bash|sh|zsh|dash|ksh|fish|cmd|cmd\.exe|powershell|powershell\.exe|pwsh)\s+(?:-[A-Za-z]*c|-command|\/c)\s+([\s\S]+)$/i;

function stripWrappingQuotes(text: string): string {
  const t = text.trim();
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
    return t.slice(1, -1).trim();
  }
  return t;
}

/** shell 循环包住的命令：`for i in 1 2 3; do node --test …; done`。
 *  2026-12-26 真机：模型把 3 次验证塞进一个 `for` 循环当一个工具调用，旧判据按
 *  段首词 `for` 当普通 shell —— 重复验证不计数，还在验证账里把已通过结论清空。 */
const SHELL_LOOP = /^(?:for|while)\b[\s\S]*?\bdo\b([\s\S]*?)\bdone\s*$/i;

function stripLoopBody(body: string): string {
  return body.replace(/^\s*;+/, '').replace(/;+\s*$/, '').trim();
}

/** 去掉最多两层 shell 包装器，返回真正要执行的命令文本。 */
function unwrapShellWrappers(command: string, depth = 0): string {
  if (depth >= 2) return command;
  const trimmed = command.trim();
  const loop = SHELL_LOOP.exec(trimmed);
  if (loop) return unwrapShellWrappers(stripLoopBody(loop[1]!), depth + 1);
  const m = SHELL_WRAPPER_CALL.exec(trimmed);
  if (!m) return command;
  return unwrapShellWrappers(stripWrappingQuotes(m[1]!), depth + 1);
}

/** 一个命令行段是不是「运行时跑验证脚本」——带一层 shell 包装器时看内层。
 *  2026-12-26 探针：`bash -c "node verify.mjs"` 与直接 `node verify.mjs` 是同一
 *  件事，但旧实现按段首词判成普通 shell 命令：重复验证不计数、已通过复用不生效，
 *  还在验证账里被当作「其它成功命令」把已通过结论作废。 */
function segmentIsVerification(segment: string, depth = 0): boolean {
  const text = segment.trim().split(/\s+/).map((t) => t.replace(/^['"]|['"]$/g, '')).filter(Boolean);
  let i = 0;
  while (i < text.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(text[i]!) || ['time', 'nohup', 'sudo', 'env', 'command'].includes(text[i]!))) i++;
  const rawRunner = (text[i] ?? '').replace(/\\/g, '/');
  const runner = rawRunner.split('/').pop() ?? '';
  if (SHELL_WRAPPER.test(runner) && depth < 2) {
    const flagIdx = text.findIndex((token, index) => index > i && SHELL_INLINE_FLAG.test(token));
    if (flagIdx > i) return segmentIsVerification(text.slice(flagIdx + 1).join(' '), depth + 1);
    // `bash tests/verify.sh` / `sh -e verify.sh`：不带 -c 的 shell 包装器
    // 跑的是脚本本身，按脚本文件参数判定（2026-12-30 复测：只认 node/python
    // 会让 shell 验证脚本绕开重复验证守卫与复用账本）。
    return text.slice(i + 1).some((arg) => !arg.startsWith('-') && SCRIPT_VERIFICATION.test(arg.replace(/\\/g, '/')));
  }
  // 直接执行带 shebang 的验证脚本：`./tests/verify.sh`、`scripts/verify.py`。
  if (SCRIPT_VERIFICATION.test(rawRunner)) return true;
  if (!/^(?:node|deno|tsx|ts-node|bun|python|python3|py)$/.test(runner)) return false;
  const args = text.slice(i + 1);
  // 测试运行器：`node --test …`、`bun test …` 选哪些文件都算验证命令。旧实现要
  // 求参数像个脚本路径，`node --test 'tests/*.test.mjs'` 的通配符不匹配，整条
  // 不算验证——复用与重复守卫都不管它（2026-12-26 真机：复用提示后模型换这种
  // 写法又真跑了一次）。
  if (runner === 'node' && args.includes('--test')) return true;
  if ((runner === 'bun' || runner === 'deno') && args[0] === 'test') return true;
  return args.some((arg) => !arg.startsWith('-') && SCRIPT_VERIFICATION.test(arg.replace(/\\/g, '/')));
}

/** 剥掉 shell 循环外壳（`for … do … done`），供绿门/引擎共用同一判据。 */
export function unwrapShellLoops(command: string): string {
  return unwrapShellWrappers(command);
}

export function isVerificationScriptCommand(command: string): boolean {
  // 先按命令分隔符切段（cd 前缀、管道、分号、&& 都可能包住真正的验证命令），
  // 任一段认出「运行时跑一个 verify/e2e/... 脚本」就算。2026-12-25 复测：旧实现
  // 把整串当 token 流，`cd /x && node verify.mjs` 的运行时被 cd 挡住，整条不算
  // 验证命令——守卫与绿门都不会认它，管道掩码也就漏网了。
  const segments = unwrapShellWrappers(command)
    .replace(/\r?\n/g, ' ')
    .split(/&&|\|\||;|\||\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  return segments.some((segment) => segmentIsVerification(segment));
}

/** 验证脚本常见目录：工作区 tests/ 或临时目录里的 test/check 名字才算校验脚本；
 *  src/ 下的 check.ts、test-util.ts 是产品源码，不能被这份判据吞掉（2026-12-25
 *  审计：宽文件名正则会把它当「只改校验脚本」，编辑后既不换代也不失效缓存）。 */
const VERIFICATION_SCRIPT_DIR = /^(?:tests?|__tests__|specs?|e2e|verify|verification|smoke|scripts?|tmp)$/i;
/** 非验证目录里只认明确的验证动词前缀：verify/e2e/smoke/acceptance/diag；
 *  不认裸 check/test（太容易撞上产品源码 check.ts / test-util.ts）。 */
const VERIFICATION_SCRIPT_STRICT_NAME = /^(?:verify|e2e|smoke|acceptance|diag)(?:[._-][\w.-]*)?\.(?:mjs|cjs|js|mts|cts|ts|py|sh|bash|zsh|ps1)$/i;

/* * 写入目标是不是验证脚本本身（与落点判据同一张表；2026-12-30 真机判例：
 * 砖块游戏 51 回合、2.7M prompt，模型对 brick-breaker/verify.py 连改 20 次
 * 未触发限额，因原表只认 JS/TS 后缀——Python/shell 验证脚本同样要计数）。
 *  只改校验脚本不算产品代码改动：守卫的计数/指纹不因它重置（2026-12-25 复测：
 *  模型反复改 verify.mjs 再重跑，同一脚本 8 次里 7 次在修测试自己）。 */
export function isVerificationScriptPath(path: string): boolean {
  const norm = path.trim().replace(/\\/g, '/');
  if (!norm) return false;
  const base = norm.split('/').pop() ?? '';
  if (!VERIFICATION_SCRIPT_NAME.test(base)) return false;
  if (isTemporaryPath(norm)) return true;
  const dirs = norm.split('/').slice(0, -1);
  if (dirs.some((seg) => VERIFICATION_SCRIPT_DIR.test(seg))) return true;
  return VERIFICATION_SCRIPT_STRICT_NAME.test(base);
}

function normalizeCommand(command: string): string {
  return command.replace(/\s+/g, ' ').trim();
}

/** 取第一条管道段（未加引号的单个 `|`；`||` 不算管道）。 */
function firstPipelineSegment(text: string): string {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '|') {
      if (text[i + 1] === '|') {
        i++;
        continue;
      }
      return text.slice(0, i);
    }
  }
  return text;
}

/** 词法单元：空白切分并去掉成对引号（只用于定位运行时与脚本参数）。 */
function commandTokens(segment: string): string[] {
  return segment.split(/\s+/).map((t) => t.replace(/^['"]|['"]$/g, '')).filter(Boolean);
}

/** 绝对路径：POSIX `/x` 与 Windows `C:/x`（归一化后已把 `\\` 换掉）。 */
function isAbsolutePath(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:\//.test(path);
}

/** 相对路径按目录前缀拼成归一化路径；`..` 与重复斜杠折叠。 */
function resolveRelative(dir: string, rel: string): string {
  if (!rel || isAbsolutePath(rel)) return rel;
  if (!dir) return rel;
  const parts: string[] = [];
  for (const piece of `${dir.replace(/\/+$/, '')}/${rel.replace(/^\/+/, '')}`.split('/')) {
    if (!piece || piece === '.') continue;
    if (piece === '..') parts.pop();
    else parts.push(piece);
  }
  // Windows 盘符路径拼完已是 `C:/x/...`，不能再加前导斜杠（否则同一脚本的
  // 绝对写法与 workdir 写法会拼成两条不同签名，守卫在 Windows 上失效）。
  const windows = /^[A-Za-z]:$/.test(parts[0] ?? '');
  return `${windows ? '' : '/'}${parts.join('/')}`;
}

/**
 * 测试运行器参数归一：保留所有范围/过滤参数（选文件、通配、`--test-name-pattern`
 * 的取值），只把相对路径按 cwd 展开成绝对路径，让 `cd /ws && bun test a` 与
 * `bun test /ws/a` 仍能复用同一结论。`foo` 这类 flag 取值不是路径，原样保留。
 */
function normalizeTestRunnerArgs(args: string[], dir: string): string[] {
  return args.map((arg) => {
    if (arg.startsWith('-')) return arg;
    const norm = arg.replace(/\\/g, '/');
    const pathLike = /[/\\*?]/.test(arg) || /\.(?:[cm]?[jt]sx?)$/i.test(norm);
    if (pathLike && !isAbsolutePath(norm)) return resolveRelative(dir, norm);
    return norm;
  });
}

/**
 * 验证命令签名（2026-12-25 复测）：同一份脚本换个写法就绕过了守卫——
 * `node game/verify.mjs`（workdir=工作区）与 `cd .../game && node verify.mjs 2>&1 | tail -40`
 * 在字面上完全不同，实际跑的是同一个文件。签名把 `cd` 前缀折叠进脚本路径、
 * 切掉管道右侧与 `2>&1` 这类重定向，只留下「哪个运行时跑哪个脚本」这个事实。
 */
export function normalizeVerificationCommand(command: string, workdir?: string, depth = 0): string {
  const stripped = stripHeredocBodies(command).replace(/\r/g, ' ').trim();
  if (!stripped) return '';
  if (depth < 2) {
    const loop = SHELL_LOOP.exec(stripped);
    if (loop) {
      const inner = normalizeVerificationCommand(stripLoopBody(loop[1]!), workdir, depth + 1);
      if (inner) return inner;
    }
    const wrapped = SHELL_WRAPPER_CALL.exec(stripped);
    if (wrapped) {
      const inner = normalizeVerificationCommand(stripWrappingQuotes(wrapped[1]!), workdir, depth + 1);
      if (inner) return inner;
    }
  }
  const raw = stripped;
  let dir = (workdir ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const normalizedSegments: string[] = [];
  for (const piece of raw.split(/\s*&&\s*|\s*;\s*/)) {
    const segment = piece.trim();
    if (!segment) continue;
    const cd = /^(?:cd|pushd)\s+(.+)$/.exec(segment);
    if (cd) {
      const target = cd[1]!.trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/').replace(/\/+$/, '');
      if (isAbsolutePath(target)) dir = target;
      else if (dir) dir = resolveRelative(dir, target);
      continue;
    }
    if (/^set\s+-o\s+pipefail$/.test(segment)) continue;
    const head = firstPipelineSegment(segment)
      .replace(/\s+\d?>&\d+/g, ' ')
      .replace(/\s+\d?>>?\s*[^\s;&|]+/g, ' ')
      .trim();
    const tokens = commandTokens(head);
    let i = 0;
    while (i < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!) || ['time', 'nohup', 'sudo', 'env', 'command'].includes(tokens[i]!))) i++;
    const commandWord = (tokens[i] ?? '').replace(/\\/g, '/').split('/').pop() ?? '';
    // 链中间又包了一层 shell（`cd x && bash -c 'node verify.mjs'`）。
    if (SHELL_WRAPPER.test(commandWord)) {
      const flagIdx = tokens.findIndex((token, index) => index > i && SHELL_INLINE_FLAG.test(token));
      if (flagIdx > i) {
        const inner = normalizeVerificationCommand(tokens.slice(flagIdx + 1).join(' '), dir, depth + 1);
        if (inner) normalizedSegments.push(inner);
        continue;
      }
      // 不带 -c 的 `bash verify.sh` 落到下面的脚本参数归一化，不能整段丢掉。
    }
    // 输出噪音尾巴（echo BOTH_PASSED / printf / true）不改验证结果，却曾改变
    // 签名绕开复用守卫（2026-12-25 复测第 7 轮判例）。保留验证链上的每一段
    // （多脚本 `node a && node b`），只丢掉这类无副作用尾巴。
    if (!commandWord || /^(?:echo|printf|true|:|exit)$/i.test(commandWord)) continue;
    const runner = commandWord;
    const rest = tokens.slice(i + 1);
    // 测试运行器必须保留「跑哪些测试」的范围 token：旧实现把选文件/过滤参数
    // 全折叠成 `node --test` / `bun test` 一条签名，结果只跑一个文件也被当成
    // 整套通过复用、不同范围还互相累加计数（2026-12-26 审计）。这里只把等价
    // 写法（相对/绝对路径、cd 前缀）归到同一路径，范围本身绝不丢弃。
    if (runner === 'node' && rest.includes('--test')) {
      normalizedSegments.push([commandWord, ...normalizeTestRunnerArgs(rest, dir)].join(' '));
      continue;
    }
    if ((runner === 'bun' || runner === 'deno') && rest[0] === 'test') {
      normalizedSegments.push([commandWord, 'test', ...normalizeTestRunnerArgs(rest.slice(1), dir)].join(' '));
      continue;
    }
    // Python 与 shell 脚本和 node/bun 同口径：`cd /ws && python3 verify.py` 与
    // `python3 /ws/verify.py` 必须归一成同一签名，否则换写法就能绕开复用与重复
    // 验证计数（2026-12-30 复测：Python 分支只加了识别没接路径归一化）。
    if (/^(?:node|deno|tsx|ts-node|bun|python|python3|py)$/.test(runner) || SHELL_WRAPPER.test(runner)) {
      for (let j = i + 1; j < tokens.length; j++) {
        const arg = tokens[j]!;
        if (arg.startsWith('-')) continue;
        if (SCRIPT_VERIFICATION.test(arg.replace(/\\/g, '/'))) {
          tokens[j] = resolveRelative(dir, arg.replace(/\\/g, '/'));
        }
        break;
      }
    } else if (SCRIPT_VERIFICATION.test(tokens[i]!.replace(/\\/g, '/'))) {
      // 直接执行 `./tests/verify.sh`：路径在命令词本身，同样按 dir 归一。
      tokens[i] = resolveRelative(dir, tokens[i]!.replace(/\\/g, '/'));
    }
    normalizedSegments.push(tokens.join(' '));
  }
  if (normalizedSegments.length === 0) return normalizeCommand(command);
  return normalizedSegments.join(' && ');
}

/** 循环头里的迭代次数（`for i in 1 2 3` = 3；`seq 1 3` / `{1..3}` 同样认）。
 *  while 不知道次数，保守按 2 处理，避免它被当一次普通调用绕过重复计数。 */
function shellLoopIterations(loopText: string): number {
  const forMatch = /^for\s+\w+\s+in\s+([^;]+?)\s*;?\s*do\b/i.exec(loopText);
  if (forMatch) {
    const tokens = commandTokens(forMatch[1]!);
    if (tokens.length > 1) return tokens.length;
    const token = tokens[0] ?? '';
    const brace = /^\{(\d+)\.\.(\d+)\}$/.exec(token);
    if (brace) return Math.abs(Number(brace[2]) - Number(brace[1])) + 1;
  }
  const seq = /\bseq\s+(-?\d+)\s+(-?\d+)/i.exec(loopText);
  if (seq) return Math.abs(Number(seq[2]) - Number(seq[1])) + 1;
  if (/^while\b/i.test(loopText)) return 2;
  return 1;
}

/** 一条验证命令里真正会跑几次验证。重复验证守卫按调用次数记账，不能把
 *  `echo RUN1; node verify; echo RUN2; node verify` 或 `for i in 1 2 3` 当成
 *  一次调用整体放行（2026-12-26 真机实测：单条命令串了三次都真跑了）。 */
export function verificationInvocationSignatures(
  command: string,
  workdir?: string,
  isProjectVerification: (command: string) => boolean = () => false,
): string[] {
  const visit = (raw: string, dir: string, depth: number): string[] => {
    const stripped = stripHeredocBodies(raw).replace(/\r/g, ' ').trim();
    if (!stripped) return [];
    if (depth < 2) {
      const loop = SHELL_LOOP.exec(stripped);
      if (loop) {
        const inner = visit(stripLoopBody(loop[1]!), dir, depth + 1);
        if (inner.length === 0) return [];
        const count = Math.max(1, shellLoopIterations(stripped));
        const repeated: string[] = [];
        for (let i = 0; i < count; i++) repeated.push(...inner);
        return repeated;
      }
      const wrapped = SHELL_WRAPPER_CALL.exec(stripped);
      if (wrapped) return visit(stripWrappingQuotes(wrapped[1]!), dir, depth + 1);
    }
    const results: string[] = [];
    let dirState = dir;
    for (const piece of stripped.split(/\s*&&\s*|\s*;\s*|\r?\n/)) {
      const segment = piece.trim();
      if (!segment) continue;
      const cd = /^(?:cd|pushd)\s+(.+)$/.exec(segment);
      if (cd) {
        const target = cd[1]!.trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/').replace(/\/+$/, '');
        if (isAbsolutePath(target)) dirState = target;
        else if (dirState) dirState = resolveRelative(dirState, target);
        continue;
      }
      if (/^set\s+-o\s+pipefail$/.test(segment)) continue;
      const normalized = normalizeCommand(segment);
      if (!isProjectVerification(normalized) && !isVerificationScriptCommand(normalized)) continue;
      const signature = normalizeVerificationCommand(segment, dirState);
      if (signature) results.push(signature);
    }
    return results;
  };
  return visit(command, (workdir ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, ''), 0);
}

/** 引号/转义之外的文本：引号里的 `>` 是字符串内容，不是重定向（
 *  `echo "a > b"` 曾被旧正则当成写文件）。 */
function stripQuotedShellContent(text: string): string {
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < text.length) { i++; continue; }
      if (ch === quote) { quote = null; out += ' '; }
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '\\' && i + 1 < text.length) { i++; out += ' '; continue; }
    out += ch;
  }
  return out;
}

/** 取出未被引号包住的重定向目标（`2>&1` 这类 fd 复制跳过），
 *  引号内的目标（`>"$f"`）仍要认出来。 */
function shellRedirectTargets(text: string): string[] {
  const targets: string[] = [];
  let i = 0;
  let quote: string | null = null;
  while (i < text.length) {
    const ch = text[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < text.length) { i += 2; continue; }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; i++; continue; }
    if (ch === '\\') { i += 2; continue; }
    if (ch !== '>') { i++; continue; }
    let j = i + 1;
    if (text[j] === '>') j++;
    while (j < text.length && /\s/.test(text[j]!)) j++;
    if (text[j] === '&') { i = j + 1; continue; }
    let target = '';
    let tq: string | null = null;
    while (j < text.length) {
      const c = text[j]!;
      if (tq) {
        if (c === '\\' && tq === '"' && j + 1 < text.length) { target += text[j + 1]!; j += 2; continue; }
        if (c === tq) { tq = null; j++; continue; }
        target += c; j++; continue;
      }
      if (c === '"' || c === "'") { tq = c; j++; continue; }
      if (/\s/.test(c) || ';|&<>()'.includes(c)) break;
      target += c; j++;
    }
    if (target) targets.push(target);
    i = j;
  }
  return targets;
}

const NULL_DEVICE = /^(?:\/dev\/null|\$null|nul)$/i;

/** sed/perl 的原地写：`-i`、`-i.bak`、`perl -pi` 这类短选项簇都要认。 */
function hasInPlaceFlag(args: string[]): boolean {
  return args.some((arg) => /^--in-place(?:=|$)/.test(arg) || /^-[A-Za-z]*i/.test(arg));
}

/** git 的改树子命令（checkout/reset --hard/restore/merge…）。 */
function gitSubcommandWrites(args: string[]): boolean {
  const valueFlags = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix', '--exec-path']);
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    if (valueFlags.has(arg)) { i += 2; continue; }
    if (arg.startsWith('-')) { i++; continue; }
    break;
  }
  const sub = (args[i] ?? '').toLowerCase();
  if (!sub) return false;
  if (['checkout', 'switch', 'restore', 'clean', 'merge', 'rebase', 'cherry-pick', 'revert', 'apply', 'am', 'reset'].includes(sub)) return true;
  if (sub === 'stash' && ['pop', 'apply', 'drop', 'clear', 'branch'].includes((args[i + 1] ?? '').toLowerCase())) return true;
  if (sub === 'branch') {
    return args.slice(i + 1).some((arg) => /^-[dDmMcCf]$/.test(arg) || /^--(?:delete|move|copy|force)/.test(arg));
  }
  return false;
}

const BUILD_SCRIPT_NAME = /^(?:build|bundle|compile|dist|prepare|prepack|prepublish(?:Only)?|postinstall)$/i;

/** npm/pnpm/yarn/bun 跑构建类脚本会产出文件（`npm run build`、`pnpm build`…）。 */
function packageScriptWrites(args: string[]): boolean {
  let i = 0;
  while (i < args.length && args[i]!.startsWith('-')) i++;
  const first = args[i] ?? '';
  if (!first) return false;
  if (['exec', 'dlx', 'x', 'create', 'init', 'install', 'i', 'add', 'remove', 'uninstall', 'link'].includes(first)) return false;
  const script = first === 'run' || first === 'run-script' ? (args[i + 1] ?? '') : first;
  return BUILD_SCRIPT_NAME.test(script);
}

function curlWrites(args: string[]): boolean {
  return args.some((arg) =>
    arg === '-o' || arg === '-O' || arg === '--output' || arg === '--remote-name' || arg === '--remote-name-all'
    || arg.startsWith('--output=')
    || (/^-[A-Za-z]+$/.test(arg) && /[oO]/.test(arg)));
}

/** `node -e` / `python -c` 内联脚本里出现写文件 API 才算写；`console.log` 仍只读。 */
function interpreterInlineWrites(word: string, piece: string, args: string[]): boolean {
  if (!/^(?:node|nodejs|bun|deno|python|python3|py)$/i.test(word)) return false;
  const hasEval = (word === 'deno' && args[0] === 'eval')
    || /(?:^|\s)(?:-e|--eval|-p|--print|-c)(?=\s|$)/.test(piece);
  if (!hasEval) return false;
  return /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|renameSync|rmSync|rmdirSync|unlinkSync|mkdirSync|copyFileSync|truncateSync|symlinkSync)\b|\.write\s*\(|\.writeFile\s*\(|open\s*\([^)]*['"][wax+]|write_text\s*\(|write_bytes\s*\(/i.test(piece);
}

/** shell 命令会不会改写工作区文件（重定向写、tee、sed -i、搬运/删除/创建、
 *  git 改树、构建脚本、curl 下载、内联解释器写）。重复验证守卫的计数只该被
 *  真实代码改动清零（2026-12-26 真机判例：模型交替跑 `node src/analytics.mjs`
 *  与 `node --test …`，每次跑程序都清计数，同一套测试跑了 4 次一次没拦）。
 *  heredoc 正文不算——它只是数据；引号里的 `>` / 命令名也不算。 */
export function commandWritesFiles(command: string, depth = 0): boolean {
  const head = stripHeredocBodies(command);
  if (shellRedirectTargets(head).some((target) => !NULL_DEVICE.test(target))) return true;
  if (depth < 2) {
    const wrapped = SHELL_WRAPPER_CALL.exec(head.trim());
    if (wrapped) return commandWritesFiles(stripWrappingQuotes(wrapped[1]!), depth + 1);
    const loop = SHELL_LOOP.exec(head.trim());
    if (loop) return commandWritesFiles(stripLoopBody(loop[1]!), depth + 1);
  }
  if (/\btee\b/.test(stripQuotedShellContent(head))) return true;
  for (const piece of head.split(/\s*(?:&&|\|\||;|\n)\s*/)) {
    const tokens = commandTokens(piece);
    let i = 0;
    while (i < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!) || ['time', 'nohup', 'sudo', 'env', 'command'].includes(tokens[i]!))) i++;
    const word = (tokens[i] ?? '').replace(/\\/g, '/').split('/').pop() ?? '';
    const args = tokens.slice(i + 1);
    if (!word) continue;
    if (/^(?:mv|cp|rm|rmdir|install|touch|mkdir|truncate|dd|ln|patch)$/i.test(word)) return true;
    if (/^(?:sed|perl)$/i.test(word) && hasInPlaceFlag(args)) return true;
    if (/^git$/i.test(word) && gitSubcommandWrites(args)) return true;
    if (/^(?:npm|pnpm|yarn|bun)$/i.test(word) && packageScriptWrites(args)) return true;
    if (/^cargo$/i.test(word) && /^(?:fix|fmt)$/.test(args.find((arg) => !arg.startsWith('-')) ?? '') && !args.includes('--check')) return true;
    if (/^curl$/i.test(word) && curlWrites(args)) return true;
    if (/^wget$/i.test(word)) return true;
    if (interpreterInlineWrites(word, piece, args)) return true;
  }
  return false;
}

/** shell 命令是否只改写了验证脚本本身（重定向/heredoc 写 verify 脚本，没有其它写操作）。
 *  2026-12-28 复测：`cat > game/verify.mjs <<'EOF'` 修 stub 曾把重复验证计数一起
 *  清空，和 write_file/edit_file 走同一口径——只改校验脚本不算产品代码改动，不清
 *  重复计数；但已通过结论要清掉（脚本换了断言，旧输出不再代表新脚本）。保守判据：
 *  所有重定向目标都必须是验证脚本，且把目标换成 /dev/null 后不再构成任何写文件
 *  操作（tee/sed -i/rm 等仍算写产品文件）。 */
export function commandWritesOnlyVerificationScripts(command: string): boolean {
  if (!commandWritesFiles(command)) return false;
  const head = stripHeredocBodies(command);
  const targets = shellRedirectTargets(head).filter((target) => !NULL_DEVICE.test(target));
  if (targets.length === 0) return false;
  if (targets.some((target) => !isVerificationScriptPath(target))) return false;
  let sanitized = command;
  for (const target of targets) {
    sanitized = sanitized.split(target).join('/dev/null');
  }
  return !commandWritesFiles(sanitized);
}

export interface RepeatVerificationDecision {
  refuse: boolean;
  message: string;
  /** 已通过复用：不真执行，把缓存输出原样回放（success:true 合成结果）。 */
  replay?: string;
  /** 连续拒绝达上限：引擎应发 handover 并立刻收尾，不再给下一次重试机会。 */
  windDown?: boolean;
}

function toolBaseName(toolName: string): string {
  return toolName.includes('__') ? toolName.slice(toolName.lastIndexOf('__') + 2) : toolName;
}

function verificationInvocationsOf(
  toolName: string,
  rawArgs: string | undefined,
  isProjectVerification: (command: string) => boolean,
): string[] {
  if (toolBaseName(toolName) !== 'execute_command' || !rawArgs) return [];
  let command = '';
  let workdir: string | undefined;
  try {
    const parsed = JSON.parse(rawArgs) as { command?: unknown; workdir?: unknown; cwd?: unknown };
    if (typeof parsed.command === 'string') command = parsed.command;
    if (typeof parsed.workdir === 'string') workdir = parsed.workdir;
    else if (typeof parsed.cwd === 'string') workdir = parsed.cwd;
  } catch {
    return [];
  }
  if (!command.trim()) return [];
  const normalized = normalizeCommand(command);
  if (!isProjectVerification(normalized) && !isVerificationScriptCommand(normalized)) return [];
  const invocations = verificationInvocationSignatures(command, workdir, isProjectVerification);
  if (invocations.length > 0) return invocations;
  const fallback = normalizeVerificationCommand(command, workdir);
  return fallback ? [fallback] : [];
}

/** 跨回合/复用账本的规范签名：同一脚本跑多次仍归到它自己的签名，换写法
 *  （echo 包裹、管道尾巴）不会把「已通过」拆成另一条账。 */
function verificationCommandOf(
  toolName: string,
  rawArgs: string | undefined,
  isProjectVerification: (command: string) => boolean,
): string {
  const invocations = verificationInvocationsOf(toolName, rawArgs, isProjectVerification);
  if (invocations.length === 0) return '';
  const unique = [...new Set(invocations)];
  return unique.length === 1 ? unique[0]! : unique.join(' && ');
}

/** 跨回合命令复用账本的 key（2026-12-26 继续优化）：验证命令按归一化签名
 *  归账，换 echo 包裹/管道尾巴/循环写法仍命中上一次成功结果；非验证命令返回
 *  undefined，调用方继续用 callKey。 */
export function verificationReuseKey(
  toolName: string,
  rawArgs: string | undefined,
  isProjectVerification: (command: string) => boolean,
): string | undefined {
  const signature = verificationCommandOf(toolName, rawArgs, isProjectVerification);
  return signature ? `verify::${signature}` : undefined;
}

/** 验证脚本自身失败（断言/ReferenceError 堆栈落在 verify/mjs 自己）时给模型
 *  一句定向提示：先分清是 stub/预期写错还是产品缺陷，改根因再跑一次，不要
 *  在脚本和产品都没改时重跑同一条命令（2026-12-26 真机：首轮 7 次里多数在修
 *  自写 DOM stub）。普通产品错误没有验证脚本堆栈，不触发。 */
export function verificationSelfFailureHint(
  toolName: string,
  rawArgs: string | undefined,
  resultText: string,
): string {
  if (toolBaseName(toolName) !== 'execute_command' || !rawArgs || !resultText) return '';
  let command = '';
  try {
    const parsed = JSON.parse(rawArgs) as { command?: unknown };
    if (typeof parsed.command === 'string') command = parsed.command;
  } catch {
    return '';
  }
  if (!command.trim() || !isVerificationScriptCommand(normalizeCommand(command))) return '';
  const scriptNames = [...new Set(
    commandTokens(stripHeredocBodies(command))
      .map((token) => token.replace(/^['"]|['"]$/g, '').replace(/\\/g, '/'))
      .filter((token) => SCRIPT_VERIFICATION.test(token))
      .map((token) => token.split('/').pop() ?? '')
      .filter(Boolean),
  )];
  if (scriptNames.length === 0) return '';
  const hasScriptFailure = /(?:AssertionError|ERR_ASSERTION|ReferenceError|TypeError|SyntaxError|Cannot access .* before initialization)/i.test(resultText);
  if (!hasScriptFailure) return '';
  const mentionsScript = scriptNames.some((name) => resultText.includes(name));
  if (!mentionsScript) return '';
  return `The failure stack points inside the verification script itself (${scriptNames.join(', ')}). First decide whether the stub/expectation is wrong or the product actually regressed, fix the root cause (script or product) first, then run the check once — do not rerun the unchanged command.`;
}

/**
 * 验证脚本落点判据（2026-12-24 复测新增问题 2）：`write_file`/`edit_file` 把
 * 验证脚本写进临时目录 → 拒绝，并给出工作区内的落点（`tests/`）。临时目录里的
 * 验证脚本不可复现、还会遗留；只判写/改文件这一种确定性动作，shell 里重定向
 * 写脚本的形态交回管线规则提醒，不在这里猜。
 */
/** macOS 的 `/tmp` 是 `/private/tmp` 的软链：比较包含关系前把两边归一。 */
function canonicalPath(p: string): string {
  const norm = p.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return norm.replace(/^\/private\/tmp(?=\/|$)/, '/tmp').replace(/^\/private\/var(?=\/|$)/, '/var');
}

/** 目标路径在给定目录之内（含相等）——工作区本身落在临时目录时（判例的
 *  `/private/tmp/we`）工作区内的验证脚本仍然可复现，不能当临时脚本拒。 */
function pathInsideDir(filePath: string, dir: string | undefined): boolean {
  if (!dir) return false;
  const file = canonicalPath(filePath);
  const root = canonicalPath(dir);
  if (!file || !root) return false;
  return file === root || file.startsWith(`${root}/`);
}

/** 去掉 heredoc 正文：正文是脚本内容，不是命令本身——只扫命令行上的重定向。 */
function stripHeredocBodies(command: string): string {
  const out: string[] = [];
  let delim: string | null = null;
  for (const line of command.split(/\r?\n/)) {
    if (delim !== null) {
      if (line.trim() === delim) delim = null;
      continue;
    }
    out.push(line);
    const m = line.match(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/);
    if (m) delim = m[1]!;
  }
  return out.join('\n');
}

/** shell 命令里往临时目录落的验证脚本目标（重定向 `>`/`>>`、`tee`）。 */
function shellTempVerificationRedirect(command: string): string[] {
  const hits: string[] = [];
  const head = stripHeredocBodies(command);
  const re = /(?:>>?|tee(?:\s+-a)?)\s*(?:"([^"]+)"|'([^']+)'|([^\s;&|<>()]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(head)) !== null) {
    // `2>&1` / `>&2` 是 fd 复制，不是文件路径。
    if (m[0].includes('&') && !m[1] && !m[2] && !m[3]) continue;
    const target = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (!target || !isTemporaryPath(target)) continue;
    const base = target.replace(/\\/g, '/').split('/').pop() ?? '';
    if (VERIFICATION_SCRIPT_NAME.test(base)) hits.push(target);
  }
  return hits;
}

/** 写类工具名（含自定义 / MCP 工具，按名字前缀认）。 */
const WRITE_LIKE_TOOL_NAME = /^(?:write|edit|create|save|patch|update|append|replace|insert|apply|move|copy|new)/i;
/** 参数里可能装文件路径的字段名。 */
const PATH_ARG_KEY = /^(?:path|file_?path|filepath|filename|target_?path|output_?path|dest(?:ination)?)$/i;

function judgeTempVerificationPath(path: string, workspaceDir?: string): RepeatVerificationDecision {
  if (!path || !isTemporaryPath(path)) return { refuse: false, message: '' };
  if (pathInsideDir(path, workspaceDir)) return { refuse: false, message: '' };
  const fileName = path.trim().replace(/\\/g, '/').split('/').pop() ?? '';
  if (!VERIFICATION_SCRIPT_NAME.test(fileName)) return { refuse: false, message: '' };
  const suggested = suggestVerificationScriptPath(fileName);
  return {
    refuse: true,
    message: `Refused: a verification script written to a temp path will not be reproducible and leaves debris behind. Write it to \`${suggested}\` (relative to the workspace) instead of \`${path}\`, then run it from there — the workspace is the only place a verification artifact counts as part of the work.`,
  };
}

/** shell 里把验证脚本搬进临时目录：`cp`/`mv`/`ln`/`install` 与 Windows
 *  `copy`/`move`/`Copy-Item`/`Move-Item` 的目标是最后一个位置参数（PowerShell
 *  的 `-Destination` 优先）。2026-12-26 探针：重定向能拦，
 *  `cp tests/verify.mjs /tmp/verify.mjs` 却能绕过。 */
function shellTempVerificationMoves(command: string): string[] {
  const hits: string[] = [];
  for (const piece of stripHeredocBodies(command).split(/\s*(?:&&|\|\||;|\n)\s*/)) {
    const tokens = commandTokens(piece);
    let i = 0;
    while (i < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!) || ['sudo', 'env', 'command'].includes(tokens[i]!))) i++;
    const commandWord = (tokens[i] ?? '').replace(/\\/g, '/').split('/').pop() ?? '';
    const args = tokens.slice(i + 1);
    const flagged = (names: string[]): string => {
      for (let j = 0; j < args.length; j++) {
        if (names.includes(args[j]!.toLowerCase()) && args[j + 1]) return args[j + 1]!;
      }
      return '';
    };
    const positionals = args.filter((token) => !token.startsWith('-') && !token.startsWith('>') && !token.startsWith('<') && token !== '|');
    let dest = '';
    if (/^(?:cp|mv|ln|install|copy|move)$/i.test(commandWord)) {
      dest = positionals[positionals.length - 1] ?? '';
    } else if (/^(?:copy-item|move-item|new-item|rename-item)$/i.test(commandWord)) {
      dest = flagged(['-destination', '-dest', '-newName']) || positionals[positionals.length - 1] || '';
    } else {
      continue;
    }
    if (dest && isTemporaryPath(dest)) hits.push(dest);
  }
  return hits;
}

export function judgeVerificationLocation(
  toolName: string,
  rawArgs: string | undefined,
  workspaceDir?: string,
): RepeatVerificationDecision {
  if (!rawArgs) return { refuse: false, message: '' };
  const base = toolBaseName(toolName);
  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(rawArgs) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { refuse: false, message: '' };
    parsed = value as Record<string, unknown>;
  } catch {
    return { refuse: false, message: '' };
  }
  if (base === 'execute_command') {
    if (typeof parsed.command !== 'string') return { refuse: false, message: '' };
    // 实机补洞（2026-12-25）：write_file 拒掉 /tmp 后，模型用
    // `cat > /tmp/verify.js <<'EOF'` 绕过——shell 重定向写验证脚本同样拒。
    for (const hit of [...shellTempVerificationRedirect(parsed.command), ...shellTempVerificationMoves(parsed.command)]) {
      const decision = judgeTempVerificationPath(hit, workspaceDir);
      if (decision.refuse) return decision;
    }
    return { refuse: false, message: '' };
  }
  // 写类工具（内置 write_file/edit_file 与自定义写工具，如实机里的
  // create_file_with_content）把验证脚本写进临时目录同样拒。
  if (base !== 'write_file' && base !== 'edit_file' && !WRITE_LIKE_TOOL_NAME.test(base)) {
    return { refuse: false, message: '' };
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (!PATH_ARG_KEY.test(key) || typeof value !== 'string') continue;
    const decision = judgeTempVerificationPath(value, workspaceDir);
    if (decision.refuse) return decision;
  }
  return { refuse: false, message: '' };
}

export interface VerificationReuseGuard {
  /** 执行前判定：同一条验证命令上次已通过且写入输入未变 → 首次回放缓存输出，
   *  后续重试累计连续拒绝，达上限时 `windDown:true`。 */
  judge(toolName: string, rawArgs: string | undefined): RepeatVerificationDecision;
  /** 执行前判定：验证脚本本身已被改写超过上限 → 拒绝继续改脚本，达连续拒绝
   *  上限时 `windDown:true`。 */
  judgeWrite(toolName: string, rawArgs: string | undefined): RepeatVerificationDecision;
  /** 成功写入/编辑：更新输入指纹（按文件路径记最后一次写入的参数原文）。 */
  noteWrite(toolName: string, rawArgs: string | undefined): void;
  /** 成功改写验证脚本（write_file/edit_file 或 shell 重定向）：单独计数，
   *  不动产品输入指纹与已通过结论。传 path 时：首次见到该路径算创建，
   *  不占改写配额；已有路径再次改写才计数。 */
  noteScriptEdit(path?: string): void;
  /** 执行后记账：可信地通过的验证命令记下「已通过」+ 当时输入指纹 + 输出正文；
   *  失败则清掉已通过。 */
  noteResult(toolName: string, rawArgs: string | undefined, passed: boolean, output?: string): void;
  /** 其它可能改树的操作（shell 非验证命令/写类工具）：作废所有「已通过」结论。 */
  invalidate(): void;
  /** 某条验证命令是否记着「已通过」（测试/观测用）。 */
  hasPassed(command: string): boolean;
}

/**
 * 回合级「验证通过结论复用」：把 hashVerificationInputs / shouldReuseVerification
 * 接到生产（2026-12-24 复测新增问题 2）。输入指纹 = 本回合成功写入/编辑过的
 * 文件（路径 + 最后一次写入的参数原文）。同一条验证命令上次已通过、指纹未变
 * → 首次请求不真跑，直接回放缓存的成功输出；模型仍坚持要跑就连续拒绝，达上限
 * 后 windDown 由引擎 handover 收尾（不再「放行一次」重烧整轮重跑）。
 * 验证脚本改写单独限额：修 stub 不是改产品，改超过次数拒绝继续写脚本；但脚本
 * 真改了会作废已通过结论，让新增/收紧的断言真跑一次（不能回放旧脚本的输出）。
 * 实例随一次 run 存活；跨回合命令复用由宿主 sessionReuse 账本负责。
 */
export function createVerificationReuseGuard(
  isProjectVerification: (command: string) => boolean,
): VerificationReuseGuard {
  const writes = new Map<string, string>();
  const passed = new Map<string, VerificationOutcome>();
  const refusals = new Map<string, number>();
  // 每个「命令 + 输入指纹」只回放一次：回放后模型再要跑同一验证就转为拒绝，
  // 累计到上限就 windDown 收尾。
  const replayed = new Map<string, string>();
  let scriptEdits = 0;
  let scriptRefusals = 0;
  const knownScriptPaths = new Set<string>();
  let scriptFiles = 0;

  const fingerprint = (): string =>
    hashVerificationInputs([...writes.entries()].map(([path, content]) => ({ path, content })));

  const writeKey = (toolName: string, rawArgs: string | undefined): { path: string; content: string } | null => {
    const base = toolBaseName(toolName);
    if ((base !== 'write_file' && base !== 'edit_file') || !rawArgs) return null;
    try {
      const parsed = JSON.parse(rawArgs) as { path?: unknown };
      if (typeof parsed.path !== 'string' || !parsed.path.trim()) return null;
      // 只改校验脚本不改变被测代码：不计入产品输入指纹；
      // 脚本自身变化由 noteWrite/noteScriptEdit 清掉「已通过」结论，避免回放旧检查的输出。
      if (isVerificationScriptPath(parsed.path)) return null;
      return { path: parsed.path.trim().replace(/\\/g, '/'), content: rawArgs };
    } catch {
      return null;
    }
  };

  const scriptWritePath = (toolName: string, rawArgs: string | undefined): string | undefined => {
    const base = toolBaseName(toolName);
    if ((base !== 'write_file' && base !== 'edit_file') || !rawArgs) return undefined;
    try {
      const parsed = JSON.parse(rawArgs) as { path?: unknown };
      if (typeof parsed.path !== 'string' || !isVerificationScriptPath(parsed.path)) return undefined;
      return parsed.path.trim().replace(/\\/g, '/');
    } catch {
      return undefined;
    }
  };

  const scriptWrite = (toolName: string, rawArgs: string | undefined): boolean => {
    const base = toolBaseName(toolName);
    if (!rawArgs) return false;
    if (base === 'write_file' || base === 'edit_file') {
      try {
        const parsed = JSON.parse(rawArgs) as { path?: unknown };
        return typeof parsed.path === 'string' && isVerificationScriptPath(parsed.path);
      } catch {
        return false;
      }
    }
    if (base === 'execute_command') {
      try {
        const parsed = JSON.parse(rawArgs) as { command?: unknown };
        return typeof parsed.command === 'string' && commandWritesOnlyVerificationScripts(parsed.command);
      } catch {
        return false;
      }
    }
    return false;
  };

  const refuseScriptEdit = (): RepeatVerificationDecision => {
    if (scriptRefusals + 1 >= MAX_REFUSALS_BEFORE_RELEASE) {
      scriptRefusals = MAX_REFUSALS_BEFORE_RELEASE;
      return {
        refuse: true,
        windDown: true,
        message: `Refused: the verification script was already edited ${scriptEdits} times this turn without a product-file change and the repeated script edits have been declined ${MAX_REFUSALS_BEFORE_RELEASE} times. The script is not the product — stop editing the test/stub and hand the turn over with what the product currently does, or change the product files instead.`,
      };
    }
    scriptRefusals += 1;
    return {
      refuse: true,
      message: `Refused: the verification script was already edited ${scriptEdits} times this turn without a product-file change (limit ${MAX_VERIFICATION_SCRIPT_EDITS}). Repeated script rewrites do not change product behavior — change the product file first (a successful product edit resets this limit), or simplify the check in one pass instead of iterating on the test stub, then stop and hand the work over.`,
    };
  };

  // 校验脚本本身改了（新增/收紧检查项），上次通过的结论就不再代表这次脚本会测什么：
  // 清掉「已通过/已回放」缓存，让新检查真跑一次。判例 session_1798629717766_1：
  // 给 verify.mjs 补「击落得分」断言后，守卫仍回放旧输出并连续拒绝，白耗两轮。
  // 不碰 repeatVerify 的计数：只修测试 stub 的循环仍由它拦住。
  const invalidatePassed = () => {
    passed.clear();
    refusals.clear();
    replayed.clear();
  };

  return {
    judge(toolName, rawArgs) {
      const command = verificationCommandOf(toolName, rawArgs, isProjectVerification);
      if (!command) return { refuse: false, message: '' };
      const previous = passed.get(command);
      const fp = fingerprint();
      if (!previous || !shouldReuseVerification(previous, fp)) return { refuse: false, message: '' };
      const shown = command.length > 160 ? `${command.slice(0, 157)}…` : command;
      if (replayed.get(command) !== fp) {
        // 首次命中：不重跑，把上次通过的输出原样回放（模型仍能「看到结果」）。
        replayed.set(command, fp);
        refusals.delete(command);
        const output = previous.output ?? '';
        return {
          refuse: true,
          replay: output,
          message: `Reused: \`${shown}\` already passed on this exact code and no product files changed since — it was NOT run again (same input, same result). This is the cached output from that passing run:\n\n${output || '(no output captured)'}`,
        };
      }
      const refused = refusals.get(command) ?? 0;
      if (refused + 1 >= MAX_REFUSALS_BEFORE_RELEASE) {
        refusals.set(command, MAX_REFUSALS_BEFORE_RELEASE);
        return {
          refuse: true,
          windDown: true,
          message: `Refused: \`${shown}\` already passed on this exact code and its cached passing output was already replayed — refusing to re-run it again (same input, same result). Handing the turn back now.`,
        };
      }
      refusals.set(command, refused + 1);
      return {
        refuse: true,
        message: `Refused: \`${shown}\` already passed on this exact code and no product files were written or edited since — it will produce the same result, and its cached passing output was already replayed above. Do not call it again; change the product files first, or stop calling tools and report what you have.`,
      };
    },
    judgeWrite(toolName, rawArgs) {
      if (!scriptWrite(toolName, rawArgs)) return { refuse: false, message: '' };
      const path = scriptWritePath(toolName, rawArgs);
      if (path && !knownScriptPaths.has(path)) {
        if (scriptFiles < MAX_VERIFICATION_SCRIPT_FILES) return { refuse: false, message: '' };
        return refuseScriptEdit();
      }
      if (scriptEdits < MAX_VERIFICATION_SCRIPT_EDITS) return { refuse: false, message: '' };
      return refuseScriptEdit();
    },
    noteWrite(toolName, rawArgs) {
      if (scriptWrite(toolName, rawArgs)) {
        invalidatePassed();
        return;
      }
      const key = writeKey(toolName, rawArgs);
      if (!key) return;
      writes.set(key.path, key.content);
      refusals.clear();
      // 产品文件真改了，下一轮断言同步是新需求，脚本改写配额从头计。
      // 2027-01-01 游戏实测：改产品 → 补断言 → 改产品 → 修断言本是正常循环，
      // 旧实现把全回合脚本编辑满 3 次就拒，把 v2 的修复路径堵死。
      scriptEdits = 0;
      scriptRefusals = 0;
      scriptFiles = 0;
    },
    noteScriptEdit(path?: string) {
      invalidatePassed();
      if (path) {
        const norm = path.trim().replace(/\\/g, '/');
        if (!knownScriptPaths.has(norm)) {
          knownScriptPaths.add(norm);
          scriptFiles += 1;
          return;
        }
      }
      scriptEdits += 1;
    },
    noteResult(toolName, rawArgs, passedEvidence, output) {
      const command = verificationCommandOf(toolName, rawArgs, isProjectVerification);
      if (!command) return;
      if (passedEvidence) {
        passed.set(command, {
          fingerprint: fingerprint(),
          passed: true,
          ...(output !== undefined ? { output } : {}),
        });
        refusals.delete(command);
        replayed.delete(command);
      } else {
        passed.delete(command);
        refusals.delete(command);
        replayed.delete(command);
      }
    },
    invalidate() {
      passed.clear();
      writes.clear();
      refusals.clear();
      replayed.clear();
    },
    hasPassed(command) {
      const invocations = verificationInvocationSignatures(command, '', () => false);
      const unique = [...new Set(invocations)];
      const key = unique.length === 1 ? unique[0]! : (invocations.length > 0 ? invocations.join(' && ') : normalizeVerificationCommand(command));
      return passed.has(key);
    },
  };
}

export interface RepeatVerificationGuard {
  /** 执行前判定：同命令在无代码改动时已跑满上限 → 拦下。 */
  judge(toolName: string, rawArgs: string | undefined): RepeatVerificationDecision;
  /** 执行后记账：被 guard 认作验证的命令（真执行过）计数加一。 */
  observe(toolName: string, rawArgs: string | undefined): void;
  /** 有真写入/编辑发生：代码变了，旧计数作废（下一次验证是「首次」）。 */
  invalidate(): void;
  /** 本回合已经真执行过的验证命令次数（观测/测试用）。 */
  runCount(command: string): number;
}

/**
 * 回合级重复验证守卫。实例随一次 run 存活，不跨回合、不跨子代理串账。
 * 只看「命令是不是验证」与「同命令跑了几次」两个确定性事实；拒绝时把理由
 * 喂回转录，模型仍可改代码后再验，或直接收尾。
 */
export function createRepeatVerificationGuard(
  isProjectVerification: (command: string) => boolean,
  maxRuns: number = MAX_IDENTICAL_VERIFICATION_RUNS,
): RepeatVerificationGuard {
  const runs = new Map<string, number>();
  const refusals = new Map<string, number>();

  const guardedInvocations = (toolName: string, rawArgs: string | undefined): string[] =>
    verificationInvocationsOf(toolName, rawArgs, isProjectVerification);

  const countBySignature = (invocations: readonly string[]): Map<string, number> => {
    const counts = new Map<string, number>();
    for (const sig of invocations) counts.set(sig, (counts.get(sig) ?? 0) + 1);
    return counts;
  };

  return {
    judge(toolName, rawArgs) {
      const invocations = guardedInvocations(toolName, rawArgs);
      if (invocations.length === 0) return { refuse: false, message: '' };
      const counts = countBySignature(invocations);
      const key = [...counts.keys()].sort().map((sig) => `${sig}*${counts.get(sig)}`).join(' && ');
      let over: { sig: string; count: number; batch: number } | null = null;
      for (const [sig, batch] of counts) {
        const count = runs.get(sig) ?? 0;
        if (count + batch > maxRuns) {
          over = { sig, count, batch };
          break;
        }
      }
      if (!over) return { refuse: false, message: '' };
      const shown = over.sig.length > 160 ? `${over.sig.slice(0, 157)}…` : over.sig;
      const refused = refusals.get(key) ?? 0;
      if (refused + 1 >= MAX_REFUSALS_BEFORE_RELEASE) {
        // 连续拒绝达上限：不再「放行一次」重烧整轮，engine 发 handover 收尾。
        refusals.set(key, MAX_REFUSALS_BEFORE_RELEASE);
        return {
          refuse: true,
          windDown: true,
          message: `Refused: \`${shown}\` already ran ${over.count} times this turn without any product file change and the repeated-run directive was declined ${MAX_REFUSALS_BEFORE_RELEASE} times — repeating it cannot produce a different result. Handing the turn back now.`,
        };
      }
      refusals.set(key, refused + 1);
      const batchNote = over.batch > 1
        ? `This single command asks to run it ${over.batch} times at once. `
        : '';
      return {
        refuse: true,
        message: `Refused: ${batchNote}\`${shown}\` already ran ${over.count} times this turn without any code change to product files in between (editing the verification script does not change product behavior) — it will not produce a different result. Run it once; if it already passes, stop and hand the work over with what you have; if the check itself is wrong, simplify or fix it in one pass instead of iterating on test output.`,
      };
    },
    observe(toolName, rawArgs) {
      for (const sig of guardedInvocations(toolName, rawArgs)) {
        runs.set(sig, (runs.get(sig) ?? 0) + 1);
      }
    },
    invalidate() {
      runs.clear();
      refusals.clear();
    },
    runCount(command) {
      const signatures = verificationInvocationSignatures(command, '', isProjectVerification);
      if (signatures.length === 0) return runs.get(normalizeVerificationCommand(command)) ?? 0;
      return signatures.reduce((sum, sig) => sum + (runs.get(sig) ?? 0), 0);
    },
  };
}
