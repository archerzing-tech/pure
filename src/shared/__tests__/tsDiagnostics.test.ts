import { describe, expect, it } from 'bun:test';
import { parseTsDiagnostics, formatTsDiagnostics } from '../tsDiagnostics';

describe('parseTsDiagnostics', () => {
  it('parses standard tsc output', () => {
    const out = `src/foo.ts(12,3): error TS2322: Type 'number' is not assignable to type 'string'.\nsrc/bar.ts(5,1): warning TS6133: 'x' is declared but its value is never read.`;
    const res = parseTsDiagnostics(out);
    expect(res.length).toBe(2);
    expect(res[0]).toMatchObject({ file: 'src/foo.ts', line: 12, column: 3, code: 'TS2322', severity: 'error' });
    expect(res[1].severity).toBe('warning');
  });
  it('returns empty for no diagnostics', () => {
    expect(parseTsDiagnostics('')).toEqual([]);
    expect(parseTsDiagnostics('All good.')).toEqual([]);
  });
  it('formats with truncation', () => {
    const ds = Array.from({ length: 25 }, (_, i) => ({ file: 'a.ts', line: i + 1, column: 1, code: 'TS1', message: 'm', severity: 'error' as const }));
    const text = formatTsDiagnostics(ds, 3);
    expect(text).toContain('还有 22 条');
  });
});
