// src/shared/posixShell.ts
// POSIX 执行面的退出码保真：`cmd | tail` 会把左侧失败码换成 tail 的 0，
// 重复验证守卫与 stats.json 就会把失败当成功。Rust 侧 sh_with_pipefail 同刀。
// `sh` 在 Linux 可能是 dash（不支持 pipefail），此时退回 bash 执行同一命令。

export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function shWithPipefail(command: string): string {
  const bashCommand = shQuote(`set -o pipefail; ${command}`);
  return `if set -o pipefail 2>/dev/null; then { ${command}\n}; else if command -v bash >/dev/null 2>&1; then bash -c ${bashCommand}; else { ${command}\n}; fi; fi`;
}
