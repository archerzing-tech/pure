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
  return typeof process === 'undefined' || process.env?.PURE_REPEAT_VERIFY !== '0';
}

/** 同一验证命令在无代码改动时最多真跑几次（第 3 次起开始拦）。 */
export const MAX_IDENTICAL_VERIFICATION_RUNS = 2;
/** 连续拒绝上限：模型坚持时放行一次，避免死循环。 */
const MAX_REFUSALS_BEFORE_RELEASE = 2;

/** 临时目录：/tmp、/private/tmp、/var/folders、/var/tmp，以及 Windows 的 Temp。 */
export function isTemporaryPath(path: string): boolean {
  const p = path.trim().replace(/\\/g, '/');
  if (!p) return false;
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
}

/** 输入没变且上次通过：直接用上次结论，不重跑（失败的不复用——要改完再验）。 */
export function shouldReuseVerification(previous: VerificationOutcome | undefined, currentFingerprint: string): boolean {
  return previous !== undefined && previous.passed && previous.fingerprint === currentFingerprint;
}

/** 自建验证脚本命令（含 /tmp 下的诊断脚本）：node/deno/tsx/bun 跑一个带
 *  verify/e2e/smoke/acceptance/check/diag/test 名字的脚本文件。 */
const SCRIPT_VERIFICATION = /(?:^|\/)(?:verify|e2e|smoke|acceptance|check|diag|test)[\w.-]*\.(?:mjs|cjs|js|mts|cts|ts)$/i;

export function isVerificationScriptCommand(command: string): boolean {
  const text = command.split(/\s+/).map((t) => t.replace(/^['"]|['"]$/g, '')).filter(Boolean);
  // 跳过包装词/env 赋值，找运行时。
  let i = 0;
  while (i < text.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(text[i]!) || ['time', 'nohup', 'sudo', 'env', 'command'].includes(text[i]!))) i++;
  const runner = (text[i] ?? '').replace(/\\/g, '/').split('/').pop() ?? '';
  if (!/^(?:node|deno|tsx|ts-node|bun)$/.test(runner)) return false;
  return text.slice(i + 1).some((arg) => !arg.startsWith('-') && SCRIPT_VERIFICATION.test(arg.replace(/\\/g, '/')));
}

function normalizeCommand(command: string): string {
  return command.replace(/\s+/g, ' ').trim();
}

export interface RepeatVerificationDecision {
  refuse: boolean;
  message: string;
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

  const guardedCommand = (toolName: string, rawArgs: string | undefined): string => {
    const base = toolName.includes('__') ? toolName.slice(toolName.lastIndexOf('__') + 2) : toolName;
    if (base !== 'execute_command' || !rawArgs) return '';
    let command = '';
    try {
      const parsed = JSON.parse(rawArgs) as { command?: unknown };
      if (typeof parsed.command === 'string') command = normalizeCommand(parsed.command);
    } catch {
      return '';
    }
    if (!command) return '';
    return isProjectVerification(command) || isVerificationScriptCommand(command) ? command : '';
  };

  return {
    judge(toolName, rawArgs) {
      const command = guardedCommand(toolName, rawArgs);
      if (!command) return { refuse: false, message: '' };
      const count = runs.get(command) ?? 0;
      if (count < maxRuns) return { refuse: false, message: '' };
      const refused = refusals.get(command) ?? 0;
      if (refused >= MAX_REFUSALS_BEFORE_RELEASE) {
        // 模型坚持要跑：放行一次并清计数，避免把回合钉死在拒绝循环里。
        runs.set(command, 0);
        refusals.set(command, 0);
        return { refuse: false, message: '' };
      }
      refusals.set(command, refused + 1);
      const shown = command.length > 160 ? `${command.slice(0, 157)}…` : command;
      return {
        refuse: true,
        message: `Refused: \`${shown}\` already ran ${count} times this turn without any code change in between — it will not produce a different result. Fix the root cause (edit the code) first, then re-run once; if it already passes, stop and hand the work over with what you have.`,
      };
    },
    observe(toolName, rawArgs) {
      const command = guardedCommand(toolName, rawArgs);
      if (!command) return;
      runs.set(command, (runs.get(command) ?? 0) + 1);
    },
    invalidate() {
      runs.clear();
      refusals.clear();
    },
    runCount(command) {
      return runs.get(normalizeCommand(command)) ?? 0;
    },
  };
}
