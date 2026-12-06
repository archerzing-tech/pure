// Build the standalone CLI binary (`pure`), baking the current package.json
// version in at compile time via `--define process.env.PURE_CLI_VERSION` so the
// CLI banner always reports the released version — the constant in cli.ts is
// only a fallback and can no longer drift from package.json.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8')) as { version: string };
const version = pkg.version;

// PURE_CLI_TARGET lets CI cross-compile the CLI for a different arch than the
// host (e.g. build a bun-darwin-x64 binary on an Apple Silicon runner so the
// published macOS CLI stays x86_64-compatible). Falls back to the host arch.
const cliTarget = process.env.PURE_CLI_TARGET?.trim();

// Windows 上 `spawnSync('bun')` 解析到 bun.cmd 垫片，Bun 拒绝把 `--define`
// 那串带 `="…"` 的参数交给 .cmd（args[9] contains a cmd.exe special
// character），整个 build 死在 cli:build。跑在 Bun 下时 execPath 就是 bun 本体，
// 直连即可跳过垫片（与 scripts/build-gui.ts 同一个判例）。
const bunBin = typeof Bun !== 'undefined' ? process.execPath : 'bun';

const bunArgs = [
  'build',
  '--compile',
  'src/cli.ts',
  '--outfile',
  'pure',
  '--external',
  '@huggingface/transformers',
  '--define',
  `process.env.PURE_CLI_VERSION="${version}"`,
];
if (cliTarget) bunArgs.push('--target', cliTarget);

const result = spawnSync(
  bunBin,
  bunArgs,
  { stdio: 'inherit' },
);

if (result.error) {
  console.error(`Failed to run bun build: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
