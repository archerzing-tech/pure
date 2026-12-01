// src/adapter/node/typeDiagnostics.ts
// 真实诊断：用 tsserver（TypeScript language server）做 TS/JS 的增量诊断，
// 用 pyright / go vet / cargo check 做其它语言的回退诊断。给 edit_file / write_file
// 的返回体追加「本文件当前的诊断列表」，让模型每次编辑后立刻看到错误，不必再
// 跑一遍 typecheck/typecheck 命令确认。所有实现都在 node 侧（node:* 动态 import）。

import { execSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join, resolve as pathResolve, sep } from 'node:path';

export interface TypeDiagnostic {
  file: string;
  line: number;
  column: number;
  endLine?: number;
  endColumn?: number;
  code: string;
  message: string;
  severity: 'error' | 'warning' | 'info' | 'hint';
}

export interface DiagnoseResult {
  provider: string;
  diagnostics: TypeDiagnostic[];
  /** 诊断运行失败/不可用时的说明（不影响 passed/failed 判定语义，仅信息）。 */
  note?: string;
  elapsedMs: number;
}

const TS_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs']);
const PY_EXTS = new Set(['.py']);
const GO_EXTS = new Set(['.go']);
const RUST_EXTS = new Set(['.rs']);

function findTsserverPath(workspace: string): string | null {
  // 优先工作区自己的 typescript，其次本进程能解析到的 typescript（开发态是
  // 本仓库的 devDependency，打包态是随应用分发的那份），最后全局。
  const candidates = [
    join(workspace, 'node_modules', 'typescript', 'lib', 'tsserver.js'),
    join(process.cwd(), 'node_modules', 'typescript', 'lib', 'tsserver.js'),
  ];
  for (const c of candidates) if (existsSync(c)) return c;
  try {
    const resolved = createRequire(import.meta.url).resolve('typescript/lib/tsserver.js');
    if (existsSync(resolved)) return resolved;
  } catch { /* ignore */ }
  try {
    const out = execSync('npm root -g', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const g = join(out, 'typescript', 'lib', 'tsserver.js');
    if (existsSync(g)) return g;
  } catch { /* ignore */ }
  return null;
}

function hasCommand(cmd: string): boolean {
  try {
    execSync(process.platform === 'win32' ? `where ${cmd}` : `command -v ${cmd}`, { stdio: 'ignore' });
    return true;
  } catch { return false; }
}

interface ProcessRun {
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** spawn 本身失败（ENOENT 等）。必须单独捕获：没有 error 监听的子进程会抛未捕获异常。 */
  spawnError?: string;
}

function runProcess(cmd: string, args: string[], cwd: string, timeoutMs: number): Promise<ProcessRun> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (run: ProcessRun): void => { if (!settled) { settled = true; resolve(run); } };
    let p: ReturnType<typeof spawn>;
    try {
      p = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      finish({ stdout: '', stderr: '', timedOut: false, spawnError: e instanceof Error ? e.message : String(e) });
      return;
    }
    p.stdout?.on('data', (c) => { stdout += c; });
    p.stderr?.on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => { try { p.kill(); } catch { /* ignore */ } finish({ stdout, stderr, timedOut: true }); }, timeoutMs);
    p.on('error', (e) => { clearTimeout(timer); finish({ stdout, stderr, timedOut: false, spawnError: e.message }); });
    p.on('close', () => { clearTimeout(timer); finish({ stdout, stderr, timedOut: false }); });
  });
}

// ---------- tsserver 客户端（单进程、按工作区复用） ----------

interface TsserverPending {
  resolve: (body: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class TsserverClient {
  private proc: ReturnType<typeof spawn> | null = null;
  private buffer = '';
  private seq = 0;
  private pending = new Map<number, TsserverPending>();
  private ready = false;
  private tsserverPath: string;
  private workspace: string;
  private eventListeners = new Set<(event: any) => void>();
  private lastEventAt = 0;
  private startedAt = 0;

  constructor(workspace: string) {
    this.workspace = workspace;
    this.tsserverPath = findTsserverPath(workspace) ?? '';
  }

  isAvailable(): boolean { return !!this.tsserverPath; }

  private ensureStarted(): Promise<void> {
    if (this.proc && this.ready) return Promise.resolve();
    if (!this.tsserverPath) return Promise.reject(new Error('tsserver not found'));
    return new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [this.tsserverPath], {
        cwd: this.workspace,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.proc = p;
      this.ready = false;
      p.stdout?.setEncoding('utf8');
      p.stdout?.on('data', (chunk: string) => this.handleData(chunk));
      p.stderr?.on('data', () => { /* ignore */ });
      // 没有 error 监听的子进程在 ENOENT/EACCES 时会抛未捕获异常，直接崩宿主。
      p.on('error', () => { this.proc = null; this.ready = false; });
      p.on('exit', () => { this.proc = null; this.ready = false; });
      // tsserver 启动后立即可用；发一个 noop-ish open? 直接标记 ready。
      setTimeout(() => { this.ready = true; resolve(); }, 200);
      // 首次启动超时保护
      setTimeout(() => { if (!this.ready) { this.ready = true; resolve(); } }, 2000);
    });
  }

  private handleData(chunk: string): void {
    this.buffer += chunk;
    // 解析 Content-Length 帧
    while (true) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) break;
      const header = this.buffer.slice(0, headerEnd);
      const m = header.match(/Content-Length:\s*(\d+)/i);
      if (!m) { this.buffer = this.buffer.slice(headerEnd + 4); continue; }
      const len = Number(m[1]);
      const bodyStart = headerEnd + 4;
      if (this.buffer.length < bodyStart + len) break;
      const body = this.buffer.slice(bodyStart, bodyStart + len);
      this.buffer = this.buffer.slice(bodyStart + len);
      let msg: any;
      try { msg = JSON.parse(body); } catch { continue; }
      if (msg && msg.type === 'response' && typeof msg.request_seq === 'number') {
        const pend = this.pending.get(msg.request_seq);
        if (pend) {
          clearTimeout(pend.timer);
          this.pending.delete(msg.request_seq);
          if (msg.success) pend.resolve(msg.body);
          else pend.reject(new Error(msg.message || 'tsserver request failed'));
        }
      }
      if (msg && msg.type === 'event') {
        this.lastEventAt = Date.now();
        for (const listener of this.eventListeners) {
          try { listener(msg); } catch { /* ignore */ }
        }
      }
    }
  }

  private request(command: string, args: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.proc || !this.proc.stdin) { reject(new Error('tsserver not running')); return; }
      const seq = ++this.seq;
      const timer = setTimeout(() => {
        this.pending.delete(seq);
        reject(new Error(`tsserver ${command} timeout`));
      }, timeoutMs);
      this.pending.set(seq, { resolve, reject, timer });
      const payload = JSON.stringify({ seq, type: 'request', command, arguments: args }) + '\n';
      // tsserver 期望 Content-Length 帧？从上面实验看，它接受裸 JSON + \n 并回复 Content-Length 帧。
      // 实验里我们发送裸 JSON + \n，得到回复。继续用裸帧。
      try { this.proc.stdin.write(payload); }
      catch (e) { this.pending.delete(seq); clearTimeout(timer); reject(e as Error); }
    });
  }

  async diagnoseFile(filePath: string, timeoutMs = 8000): Promise<TypeDiagnostic[]> {
    await this.ensureStarted();
    // 总预算而非每个请求各给 timeoutMs：open/syntactic/semantic/close 串行时
    // 最坏会叠加成 4×timeoutMs，把一次 edit_file 拖到几十秒。
    const deadline = Date.now() + timeoutMs;
    const remaining = () => Math.max(200, deadline - Date.now());
    const abs = pathResolve(filePath);
    // open 时必须带上刚刚落盘的 fileContent：tsserver 的 documentRegistry 会缓存
    // 同路径的旧快照，只发 open 可能拿到改坏之前的诊断（实测改回正确后仍报旧错）。
    let fileContent: string | undefined;
    try { fileContent = readFileSync(abs, 'utf8'); } catch { /* 读不到就退回磁盘快照 */ }
    try { await this.request('open', fileContent === undefined ? { file: abs } : { file: abs, fileContent }, remaining()); } catch { /* continue */ }
    const out: TypeDiagnostic[] = [];
    if (Date.now() < deadline) {
      // syntactic
      try {
        const body = await this.request('syntacticDiagnosticsSync', { file: abs }, remaining()) as any[];
        if (Array.isArray(body)) for (const d of body) out.push(this.mapDiag(abs, d));
      } catch { /* ignore */ }
    }
    if (Date.now() < deadline) {
      // semantic
      try {
        const body = await this.request('semanticDiagnosticsSync', { file: abs }, remaining()) as any[];
        if (Array.isArray(body)) for (const d of body) out.push(this.mapDiag(abs, d));
      } catch { /* ignore */ }
    }
    // close (best effort)
    try { await this.request('close', { file: abs }, 2000); } catch { /* ignore */ }
    return out;
  }

  /** 项目级诊断：open 一个代表文件让 tsserver 加载项目，再发 geterrForProject，
   *  收集 semanticDiag/syntaxDiag 事件直到安静。用于 VERIFY 循环的整体诊断。 */
  async diagnoseProject(projectFile: string, timeoutMs = 12000): Promise<TypeDiagnostic[]> {
    await this.ensureStarted();
    const abs = pathResolve(projectFile);
    const collected = new Map<string, TypeDiagnostic[]>();
    const onEvent = (event: any) => {
      const kind = event?.event;
      if (kind !== 'semanticDiag' && kind !== 'syntaxDiag' && kind !== 'suggestionDiag') return;
      const file = event?.body?.file;
      if (!file) return;
      const diags = Array.isArray(event.body.diagnostics) ? event.body.diagnostics.map((d: any) => this.mapDiag(file, d)) : [];
      const existing = collected.get(file) ?? [];
      collected.set(file, existing.concat(diags));
    };
    const off = this.onEvent(onEvent);
    this.startedAt = Date.now();
    this.lastEventAt = Date.now();
    try { await this.request('open', { file: abs }, timeoutMs); } catch { /* continue */ }
    try { await this.request('geterrForProject', { delay: 0, file: abs }, timeoutMs); } catch { /* continue */ }
    await this.waitForQuiet(700, timeoutMs);
    off();
    try { await this.request('close', { file: abs }, 2000); } catch { /* ignore */ }
    return [...collected.values()].flat();
  }

  private mapDiag(file: string, d: any): TypeDiagnostic {
    return {
      file,
      line: d?.start?.line ?? 1,
      column: d?.start?.offset ?? 1,
      endLine: d?.end?.line,
      endColumn: d?.end?.offset,
      code: `TS${d?.code ?? ''}`,
      message: String(d?.text ?? ''),
      severity: d?.category === 'warning' ? 'warning' : d?.category === 'suggestion' ? 'info' : 'error',
    };
  }

  onEvent(listener: (event: any) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  private waitForQuiet(quietMs: number, totalTimeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const check = () => {
        if (Date.now() - this.lastEventAt >= quietMs) {
          resolve();
        } else if (Date.now() - this.startedAt > totalTimeoutMs) {
          resolve();
        } else {
          setTimeout(check, 100);
        }
      };
      setTimeout(check, 100);
    });
  }

  dispose(): void {
    try { this.proc?.kill(); } catch { /* ignore */ }
    this.proc = null;
    this.ready = false;
    this.eventListeners.clear();
  }
}

// ---------- 通用诊断入口 ----------

export class TypeDiagnosticsService {
  private workspace: string;
  private tsserver: TsserverClient | null = null;

  constructor(workspace: string) {
    this.workspace = workspace;
  }

  async diagnoseFile(filePath: string, timeoutMs = 8000): Promise<DiagnoseResult> {
    const started = Date.now();
    const ext = extname(filePath).toLowerCase();
    if (TS_EXTS.has(ext)) {
      if (!this.tsserver) this.tsserver = new TsserverClient(this.workspace);
      if (!this.tsserver.isAvailable()) {
        this.tsserver.dispose();
        this.tsserver = null;
        return { provider: 'tsserver', diagnostics: [], note: 'tsserver 未安装（需要 typescript 包）', elapsedMs: Date.now() - started };
      }
      try {
        const diags = await this.tsserver.diagnoseFile(filePath, timeoutMs);
        return { provider: 'tsserver', diagnostics: diags, elapsedMs: Date.now() - started };
      } catch (e) {
        return { provider: 'tsserver', diagnostics: [], note: `tsserver 诊断失败：${e instanceof Error ? e.message : String(e)}`, elapsedMs: Date.now() - started };
      } finally {
        // 每次诊断完立即杀掉 tsserver 子进程：它会把 cwd/打开的文件句柄留在
        // 工作区目录里，Windows 上 afterAll 的 rmSync 会因 EBUSY/EPERM 失败。
        // 复用进程省下的 200ms 启动时间不值得这个环境不稳定。
        this.tsserver?.dispose();
        this.tsserver = null;
      }
    }
    if (PY_EXTS.has(ext)) return this.runPyright(filePath, started, timeoutMs);
    if (GO_EXTS.has(ext)) return this.runGoVet(filePath, started, timeoutMs);
    if (RUST_EXTS.has(ext)) return this.runCargoCheck(filePath, started, timeoutMs);
    return { provider: 'none', diagnostics: [], note: '该文件类型无对应诊断器', elapsedMs: Date.now() - started };
  }

  /** 项目级诊断：给 VERIFY 循环用。按清单判断语言，TS 走 tsserver 的
   *  geterrForProject（真正的增量诊断），其它语言跑整项目工具。 */
  async diagnoseProject(projectDir: string, timeoutMs = 15000): Promise<DiagnoseResult> {
    const started = Date.now();
    const dir = pathResolve(projectDir);
    const has = (name: string) => existsSync(join(dir, name));
    if (has('tsconfig.json')) {
      const entry = findFirstTsFile(dir);
      if (entry) {
        const client = new TsserverClient(dir);
        if (!client.isAvailable()) {
          return { provider: 'tsserver', diagnostics: [], note: 'tsserver 未安装（需要 typescript 包）', elapsedMs: Date.now() - started };
        }
        try {
          const diags = await client.diagnoseProject(entry, timeoutMs);
          // geterrForProject 会连同被 import 的工作区外文件一起上报；只保留目标项目内的
          // 诊断，避免把宿主项目/依赖文件的错误混进交付闸。
          const scoped = diags.filter((d) => pathResolve(d.file).startsWith(dir + sep));
          return { provider: 'tsserver', diagnostics: scoped, elapsedMs: Date.now() - started };
        } catch (e) {
          return { provider: 'tsserver', diagnostics: [], note: `tsserver 项目诊断失败：${e instanceof Error ? e.message : String(e)}`, elapsedMs: Date.now() - started };
        } finally {
          client.dispose();
        }
      }
    }
    if (has('pyproject.toml') || has('setup.py') || has('requirements.txt')) {
      return this.runPyrightProject(dir, started, timeoutMs);
    }
    if (has('go.mod')) return this.runGoVetProject(dir, started, timeoutMs);
    if (has('Cargo.toml')) return this.runCargoCheckProject(dir, started, timeoutMs);
    return { provider: 'none', diagnostics: [], note: '未识别的项目类型', elapsedMs: Date.now() - started };
  }

  private async runPyright(filePath: string, started: number, timeoutMs: number): Promise<DiagnoseResult> {
    if (!hasCommand('pyright') && !hasCommand('python') && !hasCommand('python3')) {
      return { provider: 'pyright', diagnostics: [], note: 'pyright 未安装', elapsedMs: Date.now() - started };
    }
    const usePyright = hasCommand('pyright');
    const cmd = usePyright ? 'pyright' : (hasCommand('python3') ? 'python3' : 'python');
    const args = usePyright ? ['--outputjson', filePath] : ['-m', 'pyright', '--outputjson', filePath];
    const run = await runProcess(cmd, args, this.workspace, timeoutMs);
    if (run.spawnError) return { provider: 'pyright', diagnostics: [], note: `pyright 无法启动：${run.spawnError}`, elapsedMs: Date.now() - started };
    if (run.timedOut) return { provider: 'pyright', diagnostics: [], note: 'pyright 超时', elapsedMs: Date.now() - started };
    const all = parsePyrightOutput(run.stdout);
    if (all.length === 0 && !run.stdout.trim() && run.stderr.trim()) {
      return { provider: 'pyright', diagnostics: [], note: `pyright 解析失败：${run.stderr.slice(0, 200)}`, elapsedMs: Date.now() - started };
    }
    // pyright 会连带报告被 import 的其它文件；编辑后的即时诊断只属于当前文件。
    return { provider: 'pyright', diagnostics: filterDiagnosticsForFile(all, filePath), elapsedMs: Date.now() - started };
  }

  private async runGoVet(filePath: string, started: number, timeoutMs: number): Promise<DiagnoseResult> {
    if (!hasCommand('go')) {
      return { provider: 'go vet', diagnostics: [], note: 'go 未安装', elapsedMs: Date.now() - started };
    }
    const run = await runProcess('go', ['vet', './...'], dirname(filePath), timeoutMs);
    if (run.spawnError) return { provider: 'go vet', diagnostics: [], note: `go vet 无法启动：${run.spawnError}`, elapsedMs: Date.now() - started };
    if (run.timedOut) return { provider: 'go vet', diagnostics: [], note: 'go vet 超时', elapsedMs: Date.now() - started };
    return { provider: 'go vet', diagnostics: parseGoVetOutput(run.stderr + '\n' + run.stdout, filePath), elapsedMs: Date.now() - started };
  }

  private async runCargoCheck(filePath: string, started: number, timeoutMs: number): Promise<DiagnoseResult> {
    if (!hasCommand('cargo')) {
      return { provider: 'cargo check', diagnostics: [], note: 'cargo 未安装', elapsedMs: Date.now() - started };
    }
    // 找到 crate 根
    let crateDir = dirname(filePath);
    for (let i = 0; i < 8; i++) {
      if (existsSync(join(crateDir, 'Cargo.toml'))) break;
      const parent = dirname(crateDir);
      if (parent === crateDir) break;
      crateDir = parent;
    }
    if (!existsSync(join(crateDir, 'Cargo.toml'))) {
      return { provider: 'cargo check', diagnostics: [], note: '未找到 Cargo.toml', elapsedMs: Date.now() - started };
    }
    const run = await runProcess('cargo', ['check', '--message-format=json', '--quiet'], crateDir, timeoutMs);
    if (run.spawnError) return { provider: 'cargo check', diagnostics: [], note: `cargo check 无法启动：${run.spawnError}`, elapsedMs: Date.now() - started };
    if (run.timedOut) return { provider: 'cargo check', diagnostics: [], note: 'cargo check 超时', elapsedMs: Date.now() - started };
    return { provider: 'cargo check', diagnostics: parseCargoCheckOutput(run.stdout, filePath), elapsedMs: Date.now() - started };
  }

  private async runPyrightProject(dir: string, started: number, timeoutMs: number): Promise<DiagnoseResult> {
    if (!hasCommand('pyright') && !hasCommand('python') && !hasCommand('python3')) {
      return { provider: 'pyright', diagnostics: [], note: 'pyright 未安装', elapsedMs: Date.now() - started };
    }
    const usePyright = hasCommand('pyright');
    const cmd = usePyright ? 'pyright' : (hasCommand('python3') ? 'python3' : 'python');
    const args = usePyright ? ['--outputjson'] : ['-m', 'pyright', '--outputjson'];
    const run = await runProcess(cmd, args, dir, timeoutMs);
    if (run.spawnError) return { provider: 'pyright', diagnostics: [], note: `pyright 无法启动：${run.spawnError}`, elapsedMs: Date.now() - started };
    if (run.timedOut) return { provider: 'pyright', diagnostics: [], note: 'pyright 超时', elapsedMs: Date.now() - started };
    return { provider: 'pyright', diagnostics: parsePyrightOutput(run.stdout), elapsedMs: Date.now() - started };
  }

  private async runGoVetProject(dir: string, started: number, timeoutMs: number): Promise<DiagnoseResult> {
    if (!hasCommand('go')) {
      return { provider: 'go vet', diagnostics: [], note: 'go 未安装', elapsedMs: Date.now() - started };
    }
    const run = await runProcess('go', ['vet', './...'], dir, timeoutMs);
    if (run.spawnError) return { provider: 'go vet', diagnostics: [], note: `go vet 无法启动：${run.spawnError}`, elapsedMs: Date.now() - started };
    if (run.timedOut) return { provider: 'go vet', diagnostics: [], note: 'go vet 超时', elapsedMs: Date.now() - started };
    return { provider: 'go vet', diagnostics: parseGoVetOutput(run.stderr + '\n' + run.stdout, ''), elapsedMs: Date.now() - started };
  }

  private async runCargoCheckProject(dir: string, started: number, timeoutMs: number): Promise<DiagnoseResult> {
    if (!hasCommand('cargo')) {
      return { provider: 'cargo check', diagnostics: [], note: 'cargo 未安装', elapsedMs: Date.now() - started };
    }
    const run = await runProcess('cargo', ['check', '--message-format=json', '--quiet'], dir, timeoutMs);
    if (run.spawnError) return { provider: 'cargo check', diagnostics: [], note: `cargo check 无法启动：${run.spawnError}`, elapsedMs: Date.now() - started };
    if (run.timedOut) return { provider: 'cargo check', diagnostics: [], note: 'cargo check 超时', elapsedMs: Date.now() - started };
    return { provider: 'cargo check', diagnostics: parseCargoCheckOutput(run.stdout, ''), elapsedMs: Date.now() - started };
  }

  dispose(): void {
    this.tsserver?.dispose();
    this.tsserver = null;
  }
}

function findFirstTsFile(dir: string, depth = 0): string | null {
  if (depth > 4) return null;
  let entries: import('node:fs').Dirent[];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  const skip = new Set(['node_modules', '.git', 'dist', 'build', 'target', '.next', 'coverage']);
  for (const entry of entries) {
    if (entry.isFile() && TS_EXTS.has(extname(entry.name).toLowerCase()) && !entry.name.endsWith('.d.ts')) {
      return join(dir, entry.name);
    }
  }
  // 优先源码目录：根目录的 .ts 常是 tsconfig include 之外的配置脚本，选到它
  // 会让 tsserver 建 inferred project 而不是加载项目本身。
  const preferred = ['src', 'app', 'lib', 'packages'];
  const dirs = entries.filter((entry) => entry.isDirectory() && !skip.has(entry.name) && !entry.name.startsWith('.'));
  const rank = (name: string): number => {
    const index = preferred.indexOf(name);
    return index < 0 ? preferred.length : index;
  };
  dirs.sort((a, b) => rank(a.name) - rank(b.name));
  for (const entry of dirs) {
    const found = findFirstTsFile(join(dir, entry.name), depth + 1);
    if (found) return found;
  }
  return null;
}

function filterDiagnosticsForFile(diags: TypeDiagnostic[], filePath: string): TypeDiagnostic[] {
  const abs = pathResolve(filePath);
  const base = filePath.split(/[\\/]/).pop() ?? '';
  return diags.filter((d) => {
    if (!d.file) return true;
    const resolved = pathResolve(d.file);
    return resolved === abs || resolved.endsWith(`${sep}${base}`) || d.file.endsWith(`/${base}`);
  });
}

function parsePyrightOutput(stdout: string): TypeDiagnostic[] {
  const diags: TypeDiagnostic[] = [];
  try {
    const json = JSON.parse(stdout);
    const arr = Array.isArray(json?.generalDiagnostics) ? json.generalDiagnostics : [];
    for (const d of arr) {
      diags.push({
        file: d.file ?? '',
        line: (d.range?.start?.line ?? 0) + 1,
        column: (d.range?.start?.character ?? 0) + 1,
        code: String(d.rule ?? d.code ?? ''),
        message: String(d.message ?? ''),
        severity: d.severity === 'warning' ? 'warning' : d.severity === 'information' ? 'info' : 'error',
      });
    }
  } catch { /* not JSON */ }
  return diags;
}

function parseGoVetOutput(output: string, filePath: string): TypeDiagnostic[] {
  const diags: TypeDiagnostic[] = [];
  // go vet 输出形如：./foo.go:12:3: message
  const re = /^(.+?):(\d+):(\d+):\s*(.+)$/;
  for (const raw of output.split(/\r?\n/)) {
    const m = raw.trim().match(re);
    if (!m) continue;
    if (!m[1].endsWith('.go')) continue;
    diags.push({
      file: m[1],
      line: Number(m[2]),
      column: Number(m[3]),
      code: 'govet',
      message: m[4].trim(),
      severity: 'error',
    });
  }
  return diags.filter((d) => !filePath || d.file === filePath || d.file.endsWith(filePath.split('/').pop() ?? ''));
}

function parseCargoCheckOutput(stdout: string, filePath: string): TypeDiagnostic[] {
  const diags: TypeDiagnostic[] = [];
  const baseName = filePath.split('/').pop() ?? '';
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let msg: any;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg?.reason !== 'compiler-message') continue;
    const m = msg.message;
    if (!m) continue;
    const spans = Array.isArray(m.spans) ? m.spans : [];
    const span = spans[0];
    if (!span) continue;
    const file = span.file_name ?? '';
    if (baseName && !file.endsWith(baseName)) continue;
    diags.push({
      file,
      line: span.line_start ?? 1,
      column: span.column_start ?? 1,
      endLine: span.line_end,
      endColumn: span.column_end,
      code: (m.code?.code ?? 'E0000'),
      message: String(m.message ?? ''),
      severity: m.level === 'warning' ? 'warning' : m.level === 'error' ? 'error' : 'info',
    });
  }
  return diags;
}

// ---------- 格式化 ----------

export function formatTypeDiagnostics(result: DiagnoseResult, max = 12): string {
  const { diagnostics, provider, note } = result;
  if (diagsEmpty(diagnostics) && !note) {
    return `[${provider}] 无诊断（${result.elapsedMs}ms）`;
  }
  if (note && diagnostics.length === 0) {
    return `[${provider}] ${note}`;
  }
  const shown = diagnostics.slice(0, max);
  const lines = shown.map((d) => `${d.file}:${d.line}:${d.column} ${d.code} ${d.message}`);
  if (diagnostics.length > max) lines.push(`…还有 ${diagnostics.length - max} 条诊断未展示`);
  const head = `[${provider}] ${diagnostics.length} 条诊断`;
  return `${head}\n${lines.join('\n')}`;
}

function diagsEmpty(d: TypeDiagnostic[]): boolean { return !d || d.length === 0; }