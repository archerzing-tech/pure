// src/adapter/node/commandTools.ts
// 命令类工具处理器：execute_command（含后台任务）、task_list/task_kill 与换源。
// 从 NodeToolAdapter.ts 拆出（P4-1），行为不变；首位多接 ctx 上下文。

import { basename, dirname, isAbsolute, join, normalize, resolve as pathResolve, relative as pathRelative, sep } from 'node:path';
import { createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { spawn } from 'node:child_process';
import type { ToolAdapter, ToolCall, ToolResult, ToolDefinition } from '../../shared/types';
import { shWithPipefail } from '../../shared/posixShell';
import { formatCommandError, isBenignNoMatchExit, safeParseArgs } from '../../shared/format';
import { appendCommandFailureHint } from '../../shared/commandFailureHints';
import { stripAnsi } from '../../shared/ansi';
import { stripPowerShellStartupProgress } from '../../shared/powershellOutput';
import { BACKGROUND_LOG_MISS_HINT, buildBackgroundLaunchPlan, buildBackgroundResult, buildWrapperScript, isBackgroundLogPath } from '../../shared/backgroundCommand';
import { listTasks, registerTask, unregisterTask } from '../../shared/taskRegistry';
import { switchPackageSource } from '../../shared/node/sourceSwitcher';
import type { TrustTier } from '../../shared/mirrorSources';
import type { NodeToolContext } from './toolContext';
import { IS_WINDOWS, windowsSystemShell, powershellWrappedCommand, encodePowerShellCommand, powershellNeedsFileLaunch, powershellFileLaunchArgs, collectStreamText } from './shared';
import { extendedProbePath, clampCommandTimeoutMs, resolveCommandCwd, spillOversizeOutput, createAbortController } from './runtime';

/** 子进程环境：系统环境 + 本会话换源映射；Unix 仍补 probe PATH。 */
export function commandEnv(ctx: NodeToolContext): NodeJS.ProcessEnv | undefined {
  const hasSourceEnv = Object.keys(ctx.sessionSourceEnv).length > 0;
  if (!hasSourceEnv && IS_WINDOWS) return undefined;
  return {
    ...process.env,
    ...(IS_WINDOWS ? {} : { PATH: extendedProbePath() }),
    ...ctx.sessionSourceEnv,
  };
}

export async function handleExecuteCommand(ctx: NodeToolContext, args: Record<string, unknown>, signal: AbortSignal | undefined, start: number): Promise<ToolResult> {
  const command = String(args.command);
  // Per-call cwd (absolute, or relative to the workspace) and timeout —
  // both default to the resident behavior (workspace / commandTimeout).
  const cwd = resolveCommandCwd(args.cwd, ctx.workspace);
  if (typeof cwd === 'string') return ctx.fail(null, start, cwd); // validation error message
  const timeoutMs = clampCommandTimeoutMs(args.timeoutMs);
  // background:true → long-lived process (dev/static server, watcher).
  // Spawns detached and returns immediately with the PID + log file instead
  // of blocking until the timeout kills the server.
  if (args.background === true) {
    return handleBackgroundCommand(ctx, command, cwd.value, start);
  }
  const abort = createAbortController(signal, timeoutMs);

  try {
    // Windows commands run through powershell.exe -EncodedCommand: the
    // base64-UTF-16LE form bypasses the command-line quoting mangling a
    // plain -Command argument is subject to. The encoding also carries the
    // exit-code wrapper — PowerShell 5.1 exits 0 after a plain -Command
    // unless the script calls `exit` itself, and `$?` is false for both a
    // failing native command and a failing cmdlet, so either reports as
    // non-zero (mirrors Rust powershell_encoded_command).
    let shellArgs = IS_WINDOWS
      ? [windowsSystemShell('powershell.exe'), '-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellCommand(command)]
      : ['sh', '-c', shWithPipefail(command)];
    // 超长命令（base64 后撞 Windows 32K 命令行上限）落盘 .ps1 走 -File：
    // wrapper 明文与 -EncodedCommand 路径同一份（powershellWrappedCommand），
    // 写盘带 BOM 的 UTF-8（PS 5.1 对无 BOM 文件按 ANSI 解码——中文命令
    // 整段乱码，backgroundCommand 同判例），尾部自删失败无害。
    let scriptFile: string | null = null;
    if (IS_WINDOWS && powershellNeedsFileLaunch(command)) {
      scriptFile = join(tmpdir(), `pure-cmd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.ps1`);
      // 显式 BOM（U+FEFF，PS 5.1 对无 BOM 的 .ps1 按 ANSI 解码）——不用
      // 字面 BOM 字符，避免转义层吃掉后静默变成无 BOM 写盘。
      writeFileSync(scriptFile, String.fromCharCode(0xfeff) + powershellWrappedCommand(command), 'utf8');
      shellArgs = powershellFileLaunchArgs(scriptFile);
    }
    // Inject the extended probe PATH on Unix so `node` / `bun` / nvm /
    // Homebrew commands resolve even when this process inherited a minimal
    // PATH (IDE integrated terminal, GUI-spawned launcher) — mirrors Rust
    // execute_command. Windows inherits the full system PATH.
    const spawnEnv = commandEnv(ctx);
    // node:child_process 而不是 Bun.spawn：后者在 Windows 不做 PATH 搜索、
    // 不补 .exe，连系统目录绝对路径都报 ENOENT（2026-10-14 CI 两轮实锤，
    // bun 的 spawn 层自身问题）；node 这条路在本仓库有 Windows CI 在跑的
    // 先例（tauriToolAdapter.test.ts 的 sh 展开探针）。语义对齐旧形态：
    // stdin 不喂（PowerShell -NonInteractive / sh -c 都不读），stdout/
    // stderr 全量收管，abort.signal 保留超时取消。
    let stdoutRaw = '';
    let stderrRaw = '';
    let exitCode = -1;
    let proc: ReturnType<typeof spawn> | null = null;
    let outP: Promise<string> = Promise.resolve('');
    let errP: Promise<string> = Promise.resolve('');
    try {
      proc = spawn(shellArgs[0]!, shellArgs.slice(1), {
        cwd: cwd.value,
        env: spawnEnv ?? undefined,
        signal: abort.signal,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        // posix 下子进程自成进程组：超时/中止时的组杀不伤及自身进程组，
        // 且孙进程（npm test 的 sleep/子测试）一并被收走——只杀直接子进程
        // 时管道写端被孙进程攥着，部分输出捞不回（与 Rust
        // kill_process_group 同一物理）。
        detached: !IS_WINDOWS,
      });
      // 流 promise 提到 try 外持引用：超时中止时 node 杀掉子进程、管道立即
      // 关闭、promise 以「已产出的部分输出」resolve——catch 里据此捞回，
      // 不再把测试跑到 120s 的进度全部丢掉（2026-11-17 大项目测试超时判例）。
      outP = collectStreamText(proc.stdout);
      errP = collectStreamText(proc.stderr);
      [stdoutRaw, stderrRaw, exitCode] = await Promise.all([
        outP,
        errP,
        new Promise<number>((resolve, reject) => {
          proc!.on('error', reject);
          proc!.on('exit', (code) => resolve(code ?? -1));
        }),
      ]);
    } catch (err: any) {
      if (err?.name === 'AbortError' && proc) {
        // 超时/中止 salvage：先组杀（见 detached 注释——孙进程攥着管道写端
        // 时只杀直接子进程，管道迟迟不关），再给部分输出一个短窗口落袋，
        // 随结果一起回给模型——大项目的测试/构建跑到一半被杀时，「哪些
        // 用例已过、卡在哪一步」比一句 timed out 值钱得多。同时把两条机制
        // 出路（background:true / 提高上限）写在错误里。
        const callerCancelled = signal?.aborted === true;
        if (proc.pid) {
          if (!IS_WINDOWS) {
            try { process.kill(-proc.pid, 'SIGKILL'); } catch { /* 已退出 */ }
          } else {
            try {
              const tk = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
              tk.unref?.();
            } catch { /* best effort */ }
          }
        }
        const partial = await Promise.race([
          Promise.all([outP, errP]).catch(() => ['', ''] as const),
          new Promise<readonly [string, string]>((r) => setTimeout(() => r(['', '']), 2000)),
        ]);
        const stdout = stripAnsi(partial[0].trim());
        const stderr = stripAnsi(stripPowerShellStartupProgress(partial[1].trim()));
        const stdoutView = spillOversizeOutput(stdout, 'stdout');
        const stderrView = spillOversizeOutput(stderr, 'stderr');
        const result: Record<string, unknown> = { stdout: stdoutView.text, stderr: stderrView.text, exitCode: 124 };
        if (stdoutView.spillFile || stderrView.spillFile) {
          result.outputFiles = [stdoutView.spillFile, stderrView.spillFile].filter(Boolean);
        }
        const note = callerCancelled
          ? 'Command cancelled before completion — partial output above (full text in outputFiles when present).'
          : `Command timed out after ${timeoutMs}ms and was terminated — partial output above (full text in outputFiles when present). For long builds/tests: rerun with background:true (returns pid + logFile immediately, poll with task_list), or pass timeoutMs up to 600000.`;
        result.note = note;
        return {
          id: `tool_${Date.now()}`,
          toolName: 'execute_command',
          result,
          error: note,
          success: false,
          duration: Date.now() - start,
        };
      }
      throw err;
    } finally {
      if (scriptFile) {
        try { rmSync(scriptFile, { force: true }); } catch { /* best effort */ }
      }
    }

    // Strip ANSI color codes from captured output so logs / colored command
    // output render as plain text instead of mojibake.
    const stdout = stripAnsi(stdoutRaw.trim());
    const stderr = stripAnsi(stripPowerShellStartupProgress(stderrRaw.trim()));
    // 超量输出落盘不硬截：>30k 的 stdout/stderr 全文进 tmp 文件，返回体只
    // 带头尾预览+文件路径（模型要全文用 read_file）。烧穿上下文的命令输出
    // 不该让模型看不见全貌——CC 同款形态。
    const stdoutView = spillOversizeOutput(stdout, 'stdout');
    const stderrView = spillOversizeOutput(stderr, 'stderr');

    const result: Record<string, unknown> = { stdout: stdoutView.text, stderr: stderrView.text, exitCode };
    if (stdoutView.spillFile || stderrView.spillFile) {
      result.outputFiles = [stdoutView.spillFile, stderrView.spillFile].filter(Boolean);
    }

    // Exit code is the single source of truth for success: a command that
    // printed output but exited non-zero FAILED (a failed `npm install` or
    // `cargo build`). Report it as such so the LLM and the failure policy
    // can react instead of treating the run as successful. stderr stays in
    // the result (and the error message) so the model sees what went wrong.
    // 良性例外（CC 同款白名单）：grep/rg/find/diff/test/[ 与 `git diff|grep`
    // 的 exit 1 语义是「无匹配/有差异」，不是执行失败——按失败报会把
    // 「没找到」烧进失败策略。只有 exit 1 豁免，exit ≥2 仍是真失败。
    if (exitCode !== 0 && !isBenignNoMatchExit(command, exitCode)) {
      return {
        id: `tool_${Date.now()}`,
        toolName: 'execute_command',
        result,
        error: formatCommandError(exitCode, [stdoutView.text, stderrView.text ? `[stderr]\n${stderrView.text}` : ''].filter(Boolean).join('\n')),
        success: false,
        duration: Date.now() - start,
      };
    }
    if (exitCode !== 0) {
      result.note = `exit ${exitCode} treated as success (no-match / difference semantics for this command family)`;
    }
    return {
      id: `tool_${Date.now()}`,
      toolName: 'execute_command',
      result,
      success: true,
      duration: Date.now() - start,
    };
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      return ctx.fail(null, start, appendCommandFailureHint(`Command timed out after ${timeoutMs}ms`));
    }
    return ctx.fail(null, start, appendCommandFailureHint(err?.message ?? 'Command execution failed'));
  } finally {
    abort.cleanup();
  }
}

/**
 * background:true — start a long-lived process detached and return at once.
 * The wrapper script redirects all output into a temp log file, so the
 * spawned child holds no pipes back to us: it survives this process exiting
 * AND survives turn aborts (a server must keep serving after the task ends).
 * Deliberately NOT wired to `signal` for the same reason.
 */
export async function handleBackgroundCommand(ctx: NodeToolContext, command: string, cwd: string, start: number): Promise<ToolResult> {
  const plan = buildBackgroundLaunchPlan(command, { isWindows: IS_WINDOWS });
  // The plan's Windows paths are %TEMP% literals — placeholders for the
  // Tauri/PowerShell channel where $env:TEMP resolves ON the target machine
  // at launch time. This adapter runs in a real Node/Bun process and writes
  // + reports those files DIRECTLY, so it must expand them here (writing to
  // a literal `%TEMP%\...` path fails with ENOENT).
  const winTemp = IS_WINDOWS ? tmpdir() : '';
  let scriptFile = plan.scriptFile;
  let logFile = plan.logFile;
  if (!IS_WINDOWS) {
    writeFileSync(scriptFile, buildWrapperScript(command, logFile), { mode: 0o755 });
  } else {
    // Node path runs cmd.exe (the plan's .ps1 file is only for the Tauri
    // incantation), so generate the cmd wrapper under its own name.
    scriptFile = scriptFile.replace(/^%TEMP%/, winTemp).replace(/\.ps1$/, '.cmd');
    logFile = logFile.replace(/^%TEMP%/, winTemp);
    writeFileSync(scriptFile, buildWrapperScript(command, logFile, { isWindows: true }));
  }
  const shellArgs = IS_WINDOWS ? [windowsSystemShell('cmd.exe'), '/c', scriptFile] : ['sh', scriptFile];
  // 与上面的主路同因：Bun.spawn 在 Windows 无法启动进程，走 node 的 spawn
  // （detached + stdio ignore + unref，子进程脱离本进程存活，语义不变）。
  try {
    const child = spawn(shellArgs[0]!, shellArgs.slice(1), {
      cwd,
      env: commandEnv(ctx),
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    // 会话任务登记：pid 入表（task_list/task_kill 的数据源）。指引已由
    // buildBackgroundResult 的 hint 单源携带（两侧适配器同文）。
    const pid = child.pid ?? null;
    if (pid !== null) registerTask(pid, command, logFile);
    return {
      id: `tool_${Date.now()}`,
      toolName: 'execute_command',
      result: buildBackgroundResult(pid, logFile),
      success: true,
      duration: Date.now() - start,
    };
  } catch (err: any) {
    return ctx.fail(null, start, `background launch failed: ${err?.message ?? err}`, 'execute_command');
  }
}

/** 会话后台任务列表（task_list）：registry 逐 pid 探活，死任务顺手清账。 */
export async function handleTaskList(ctx: NodeToolContext, start: number): Promise<ToolResult> {
  const tasks = await listTasks((pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err: any) {
      return err?.code === 'EPERM'; // EPERM=进程在但无权信号，也算活着
    }
  });
  return {
    id: `tool_${Date.now()}`,
    toolName: 'task_list',
    result: { tasks, count: tasks.length },
    success: true,
    duration: Date.now() - start,
  };
}

/** 停掉一个本会话起的后台任务（task_kill）。Unix 优先杀进程组（负 pid——
 * detached spawn 自成组，wrapper 里的 dev server 是孙进程，单杀 wrapper 会
 * 留孤儿），失败退化为单进程；Windows 走 taskkill /T /F（tree kill，等价
 * 组杀）。进程已不在时不算失败：清理掉登记项即达成目的。 */
export async function handleTaskKill(ctx: NodeToolContext, args: Record<string, unknown>, start: number): Promise<ToolResult> {
  const pid = Number(args.pid);
  if (!Number.isInteger(pid) || pid <= 0) {
    return ctx.fail(null, start, 'task_kill requires a positive integer pid — call task_list first');
  }
  try {
    if (IS_WINDOWS) {
      const code = await new Promise<number>((resolve) => {
        const tk = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        tk.on('exit', (c) => resolve(c ?? -1));
        tk.on('error', () => resolve(-1));
      });
      if (code !== 0) {
        // taskkill 找不到进程时 exit 128——同样按「已不在」收账。
        unregisterTask(pid);
        return {
          id: `tool_${Date.now()}`,
          toolName: 'task_kill',
          result: { pid, killed: false, note: 'process not running (removed from task list)' },
          success: true,
          duration: Date.now() - start,
        };
      }
    } else {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        process.kill(pid, 'SIGTERM');
      }
    }
    unregisterTask(pid);
    return {
      id: `tool_${Date.now()}`,
      toolName: 'task_kill',
      result: { pid, killed: true, note: 'SIGTERM sent' },
      success: true,
      duration: Date.now() - start,
    };
  } catch (err: any) {
    if (err?.code === 'ESRCH') {
      unregisterTask(pid);
      return {
        id: `tool_${Date.now()}`,
        toolName: 'task_kill',
        result: { pid, killed: false, note: 'process not running (removed from task list)' },
        success: true,
        duration: Date.now() - start,
      };
    }
    return ctx.fail(null, start, `task_kill failed: ${err?.message ?? err}`);
  }
}

export async function handleSwitchPackageSource(ctx: NodeToolContext, args: Record<string, unknown>, start: number): Promise<ToolResult> {
  const tiers = Array.isArray(args.enabledTrustTiers)
    ? (args.enabledTrustTiers.map(String).filter((t): t is TrustTier => t === 't0' || t === 't1' || t === 't2' || t === 't3'))
    : undefined;
  const scope = args.scope === 'file' ? 'file' : args.scope === 'session' ? 'session' : undefined;
  // schema 声明的参数名是 dry_run（snake_case），旧调用方/测试传的是 dryRun——两个
  // 拼法都认；只读 dryRun 会让按 schema 传 dry_run:false 的文件级换源永远被拒。
  const dryRunRaw = args.dry_run ?? args.dryRun;
  // 会话档不落盘：默认直接生效；只有显式 dry_run:true 才是只预览不注入。
  // 文件档保持默认 true（写盘必须显式 dry_run:false + confirm:true）。
  const previewOnly = dryRunRaw === true;
  const dryRun = scope === 'file' ? dryRunRaw !== false : previewOnly;
  try {
    const result = await switchPackageSource({
      ecosystem: String(args.ecosystem ?? ''),
      ...(typeof args.source === 'string' ? { source: args.source } : {}),
      ...(scope ? { scope } : {}),
      dryRun,
      confirm: args.confirm === true,
      ...(tiers ? { enabledTiers: tiers } : {}),
    });
    // 会话档换源直接写进适配器状态：之后本会话的 execute_command 自动带上
    // 这些变量，模型不必每次手拼 env 前缀（手拼漏一次就等于没换源）。
    // 显式预览（dry_run:true）不写入。
    const appliedEnvKeys = result.ok && result.scope === 'session' && result.sessionEnv && !previewOnly
      ? Object.keys(result.sessionEnv)
      : [];
    if (appliedEnvKeys.length > 0 && result.sessionEnv) {
      Object.assign(ctx.sessionSourceEnv, result.sessionEnv);
    }
    // 报告给人，也给模型：先结论，再 warnings，再细节。
    const lines = [
      result.summary ?? (result.ok ? `${result.ecosystem} → ${result.source?.url}` : '换源未成功'),
      ...(result.warnings.length > 0 ? ['', '注意：', ...result.warnings.map((w) => `- ${w}`)] : []),
      ...(result.sessionEnv && Object.keys(result.sessionEnv).length > 0
        ? ['', '要生效，请把这些变量注入子进程（进程退出即失效）：', ...Object.entries(result.sessionEnv).map(([k, v]) => `  ${k}=${v}`)]
        : []),
      ...(appliedEnvKeys.length > 0
        ? ['', `已自动应用到本会话后续 execute_command：${appliedEnvKeys.join(', ')}（未落盘，进程退出即失效）`]
        : []),
      ...(result.benchmark && result.benchmark.length > 0
        ? ['', '测速明细：', ...result.benchmark.map((b) => `  ${b.ok ? 'OK  ' : b.skipped ? 'SKIP' : 'FAIL'} ${String(b.status ?? '-').padEnd(4)} ${String(b.ms).padStart(5)}ms  ${b.url}${b.skipped ? `  （${b.skipped}）` : ''}`)]
        : []),
      ...(result.files && result.files.length > 0
        ? ['', '涉及文件：', ...result.files.map((f) => `  ${f.path}（${f.fileExisted ? '已存在' : '将新建'}，旧值 ${f.previousValue ?? '（未配置）'} → 新值 ${f.newValue}，回滚 ${f.undo.kind}）`)]
        : []),
      ...(result.undoCommand ? ['', `回滚命令：${result.undoCommand}`] : []),
    ];
    return result.ok
      ? ctx.okResult('switch_package_source', lines.join('\n'), start)
      : ctx.fail(null, start, `switch_package_source: ${result.error ?? '失败'}\n${result.warnings.join('\n')}`, 'switch_package_source');
  } catch (err: unknown) {
    return ctx.fail(null, start, `switch_package_source failed: ${err instanceof Error ? err.message : String(err)}`, 'switch_package_source');
  }
}
