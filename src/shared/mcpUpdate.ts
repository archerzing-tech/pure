// src/shared/mcpUpdate.ts
// MCP 服务器「更新到最新」的启动命令改写（2026-12-26 用户要求第 6 条）。
//
// 判例：内置 web-search 用 `bunx -y @sthbryan/web-search-mcp`、Scrapling 用
// `uvx --from "scrapling[ai]" scrapling mcp`——包管理器按包名缓存，装一次后
// 启动命令不变，后续一直是那一版。这里只做确定性改写，让下次启动去取最新：
//   - npx / bunx / pnpx：给包名加 `@latest` 标签（已有版本号就替换成 @latest）；
//   - uvx / uv：去掉 `==版本` 这类精确 pin，再加 `--refresh`（pip 规格不支持
//     @latest，uv 用 --refresh 强制重新解析并拉取最新；只加 --refresh 而不去
//     pin 的话固定版本仍是那一版）。
// 不负责运行命令：宿主写完配置后重新探测（probe）一次，启动即触发拉取。

export interface McpRefreshPlan {
  command: string[];
  /** 命令真被改写了（false = 已经是取最新的写法，重连即可）。 */
  changed: boolean;
}

const NPM_RUNNERS = new Set(['npx', 'bunx', 'pnpx']);
const UV_RUNNERS = new Set(['uvx', 'uv']);

function baseName(token: string): string {
  return token.replace(/\\/g, '/').split('/').pop()?.toLowerCase() ?? '';
}

/** npm 规格加/改 `@latest`：`@scope/pkg@1.2.3` → `@scope/pkg@latest`，
 *  `pkg` → `pkg@latest`。非 npm 规格返回原样。 */
export function pinNpmSpecToLatest(spec: string): string {
  if (!spec || spec.startsWith('-')) return spec;
  if (spec.startsWith('@')) {
    const slash = spec.indexOf('/');
    if (slash < 0) return spec;
    const at = spec.indexOf('@', slash);
    return at >= 0 ? `${spec.slice(0, at)}@latest` : `${spec}@latest`;
  }
  // 路径/本地目录（./x、/abs/x）不是注册表包名，不动。
  if (spec.startsWith('.') || spec.startsWith('/') || /^[A-Za-z]:/.test(spec)) return spec;
  const at = spec.indexOf('@');
  return at >= 0 ? `${spec.slice(0, at)}@latest` : `${spec}@latest`;
}

/** 去掉 uv 规格里的精确版本 pin：`scrapling[ai]==0.2.99` → `scrapling[ai]`。
 *  只认 PEP 508 的 `==` / `===`；范围约束（>=、~=）保留。 */
function stripUvPin(spec: string): string {
  const m = /^([A-Za-z0-9][A-Za-z0-9._-]*(?:\[[A-Za-z0-9._,-]+\])?)\s*===?[^\s;]+(\s*;.*)?$/.exec(spec);
  return m ? `${m[1]}${m[2] ?? ''}` : spec;
}

function stripUvPinFromArg(arg: string): string {
  for (const prefix of ['--from=', '--with=']) {
    if (arg.startsWith(prefix)) return `${prefix}${stripUvPin(arg.slice(prefix.length))}`;
  }
  return stripUvPin(arg);
}

export function planMcpCommandRefresh(command: readonly string[]): McpRefreshPlan | null {
  if (!Array.isArray(command) || command.length === 0) return null;
  const runnerIndex = command.findIndex((token) => token.trim().length > 0);
  if (runnerIndex < 0) return null;
  const runner = baseName(command[runnerIndex]!);
  const args = command.slice(runnerIndex + 1);

  if (NPM_RUNNERS.has(runner)) {
    // 找包规格：-p/--package 的值优先，否则第一个非选项参数。
    let specIndex = -1;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === '-p' || arg === '--package') {
        if (args[i + 1]) { specIndex = i + 1; break; }
        continue;
      }
      if (arg.startsWith('--package=') || arg.startsWith('-p=')) { specIndex = i; break; }
      if (arg.startsWith('-')) continue;
      specIndex = i;
      break;
    }
    if (specIndex < 0) return null;
    const current = args[specIndex]!;
    const prefix = current.startsWith('--package=') ? '--package=' : current.startsWith('-p=') ? '-p=' : '';
    const rawSpec = prefix ? current.slice(prefix.length) : current;
    if (rawSpec.startsWith('.') || rawSpec.startsWith('/') || /^[A-Za-z]:/.test(rawSpec)
      || rawSpec.includes('://') || rawSpec.startsWith('git+') || rawSpec.startsWith('file:')) return null;
    const nextSpec = pinNpmSpecToLatest(rawSpec);
    if (nextSpec === rawSpec) return { command: [...command], changed: false };
    const nextArgs = [...args];
    nextArgs[specIndex] = `${prefix}${nextSpec}`;
    return {
      command: [...command.slice(0, runnerIndex + 1), ...nextArgs],
      changed: true,
    };
  }

  if (UV_RUNNERS.has(runner)) {
    const hasRefresh = args.includes('--refresh');
    let changed = !hasRefresh;
    const nextArgs = args.map((arg) => {
      const next = stripUvPinFromArg(arg);
      if (next !== arg) changed = true;
      return next;
    });
    if (!changed) return { command: [...command], changed: false };
    const finalArgs = hasRefresh ? nextArgs : ['--refresh', ...nextArgs];
    return {
      command: [...command.slice(0, runnerIndex + 1), ...finalArgs],
      changed: true,
    };
  }

  return null;
}
