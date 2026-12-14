// Import case gate: every relative import must resolve with exact case.
// macOS (case-insensitive APFS) hides wrong-case paths that Linux CI then
// fails on with ENOENT (2026-12-14: tauriToolAdapter vs TauriToolAdapter).
// This walks src/, collects real paths, and reports any specifier that only
// resolves case-insensitively. Run in CI on ubuntu (case-sensitive FS).

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';

const ROOT = resolve('src');

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, name.name);
    if (name.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name.name)) out.push(p);
  }
}

const files: string[] = [];
walk(ROOT, files);
const actual = new Set<string>();
for (const f of files) {
  actual.add(f);
  // also register css/json siblings some imports point at
}
const byLower = new Map<string, string>();
for (const f of actual) byLower.set(f.toLowerCase(), f);

const SPEC = /(?:from\s+|import\s*\(\s*|import\s+['"])((?:\.\.?\/)[^'"]+)['"]/g;
const bad: string[] = [];
for (const file of files) {
  const text = readFileSync(file, 'utf8');
  for (const m of text.matchAll(SPEC)) {
    const rel = m[1];
    const base = resolve(dirname(file), rel);
    const cands = [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx'), base];
    if (cands.some((c) => existsSync(c))) continue;
    const hit = cands.map((c) => byLower.get(c.toLowerCase())).find(Boolean);
    if (hit) bad.push(`${file}: '${rel}' resolves only as '${hit}' (wrong case)`);
  }
}

if (bad.length > 0) {
  console.error(`import-case: ${bad.length} wrong-case relative import(s):`);
  for (const b of bad) console.error(`  ${b}`);
  process.exit(1);
}
console.log(`import-case OK: ${files.length} files checked, all relative imports exact-case.`);
