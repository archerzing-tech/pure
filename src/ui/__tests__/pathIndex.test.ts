// src/ui/__tests__/pathIndex.test.ts
// Roadmap 阶段 11.2 (P1): the pure half of workspace path repair. Every case
// here is a refusal as much as a fix — a wrong rewrite sends the agent to edit
// the wrong file, which is worse than not correcting anything.

import { describe, expect, it } from 'bun:test';
import { correctWorkspacePaths, findAmbiguousPaths, getPathIndex, resetPathIndex, warmPathIndex } from '../pathIndex';

const INDEX = [
  'README.md',
  'src/app.ts',
  'src/api.ts',
  'src/shared/types.ts',
  'src/ui/chat.ts',
  'src/ui/main.ts',
  'src/ui/panels/main.tsx',
  '改进进度记录.md',
];

const correct = (text: string, paths: readonly string[] = INDEX) => correctWorkspacePaths(text, paths);

describe('correctWorkspacePaths (pure)', () => {
  it('repairs a slipped filename and reports the pair', () => {
    const result = correct('看一下 src/ui/mian.ts 里的 sendMessage');
    expect(result.text).toBe('看一下 src/ui/main.ts 里的 sendMessage');
    expect(result.repairs).toEqual([{ from: 'src/ui/mian.ts', to: 'src/ui/main.ts' }]);
  });

  it('repairs a slipped directory or extension', () => {
    expect(correct('看看 sr/ui/main.ts').text).toBe('看看 src/ui/main.ts');
    expect(correct('打开 src/ui/main.lts').text).toBe('打开 src/ui/main.ts');
  });

  it('repairs Chinese-named files too', () => {
    expect(correct('更新 改进进度记彔.md').text).toBe('更新 改进进度记录.md');
  });

  it('leaves a path that exists exactly as it is', () => {
    const result = correct('把 src/ui/main.ts 里的重复逻辑抽出来');
    expect(result.text).toBe('把 src/ui/main.ts 里的重复逻辑抽出来');
    expect(result.repairs).toEqual([]);
  });

  it('refuses to guess when two candidates are equally close', () => {
    // src/app.ts and src/api.ts are both one slip away from src/ap.ts.
    const result = correct('改一下 src/ap.ts');
    expect(result.text).toBe('改一下 src/ap.ts');
    expect(result.repairs).toEqual([]);
  });

  it('never rewrites inside fenced code', () => {
    const draft = '这段代码\n```\nimport x from "src/ui/mian.ts"\n```\n有问题';
    expect(correct(draft).text).toBe(draft);
  });

  it('leaves a path the user is creating alone', () => {
    // A file that does not exist yet must never be replaced by its nearest
    // existing neighbour.
    expect(correct('新建 src/ui/main2.ts').text).toBe('新建 src/ui/main2.ts');
    expect(correct('create a new src/ui/mian.ts').text).toBe('create a new src/ui/mian.ts');
    // ...but the guard is clause-scoped: a second sentence still gets repaired.
    expect(correct('新建一个文件，另外看一下 src/ui/mian.ts').text)
      .toBe('新建一个文件，另外看一下 src/ui/main.ts');
  });

  it('skips absolute paths, URLs and globs', () => {
    const draft = '读 /etc/hosts.ts 和 https://x.test/src/ui/mian.ts 还有 src/**/*.lts';
    expect(correct(draft).text).toBe(draft);
  });

  it('skips Windows absolute paths (drive letter and UNC)', () => {
    // On Windows these point outside the workspace exactly like `/etc/hosts.ts`
    // does on POSIX — a slip in them must never be "repaired" into a local file.
    const draft = String.raw`看 D:\work\src\ui\mian.ts 和 C:/work/src/ui/mian.ts`;
    expect(correct(draft).text).toBe(draft);
    const unc = String.raw`\\nas\share\src\ui\mian.ts`;
    expect(correct(unc).text).toBe(unc);
  });

  it('keeps a file:line reference intact', () => {
    // `src/ui/main.ts:42` must not be rewritten to `src/ui/main.ts` — the line
    // number is the user's, and dropping it changes what they asked for.
    const draft = '看 src/ui/mian.ts:42 那行';
    expect(correct(draft).text).toBe('看 src/ui/main.ts:42 那行');
    const exact = '看 src/ui/main.ts:42 那行';
    expect(correct(exact).text).toBe(exact);
  });

  it('still repairs a path the user quoted', () => {
    // Quoting is how users point AT a path, not a reason to leave a slip in it.
    expect(correct('打开 "src/ui/mian.ts"').text).toBe('打开 "src/ui/main.ts"');
    expect(correct("import from 'src/ui/mian.ts'").text).toBe("import from 'src/ui/main.ts'");
  });

  it('leaves ordinary prose alone', () => {
    const draft = '这个方法在 v2.3.1 里还好用吗？';
    expect(correct(draft).repairs).toEqual([]);
  });

  it('repairs every occurrence but reports each slip once', () => {
    const result = correct('src/ui/mian.ts 和 src/ui/mian.ts 都要改');
    expect(result.text).toBe('src/ui/main.ts 和 src/ui/main.ts 都要改');
    expect(result.repairs).toEqual([{ from: 'src/ui/mian.ts', to: 'src/ui/main.ts' }]);
  });

  it('does nothing without a warm index', () => {
    const draft = '看一下 src/ui/mian.ts';
    expect(correctWorkspacePaths(draft, []).text).toBe(draft);
  });
});

describe('findAmbiguousPaths (pure, 11.3)', () => {
  it('reports the candidates when two files fit equally well', () => {
    // src/ap.ts is one slip from both src/app.ts and src/api.ts.
    expect(findAmbiguousPaths('改一下 src/ap.ts', INDEX)).toEqual([
      { token: 'src/ap.ts', candidates: ['src/app.ts', 'src/api.ts'] },
    ]);
  });

  it('stays silent when exactly one candidate fits (that one gets corrected instead)', () => {
    expect(findAmbiguousPaths('看一下 src/ui/mian.ts', INDEX)).toEqual([]);
  });

  it('stays silent when nothing is close enough', () => {
    expect(findAmbiguousPaths('看一下 src/ui/nowhere.ts', INDEX)).toEqual([]);
  });

  it('excludes exact paths, creation intents, fences, absolute paths and URLs', () => {
    expect(findAmbiguousPaths('改一下 src/app.ts', INDEX)).toEqual([]); // exists exactly
    expect(findAmbiguousPaths('新建 src/ap.ts', INDEX)).toEqual([]); // about to create it
    expect(findAmbiguousPaths('```\nimport x from "src/ap.ts"\n```', INDEX)).toEqual([]); // fenced
    expect(findAmbiguousPaths('看看 /src/ap.ts', INDEX)).toEqual([]); // absolute
    expect(findAmbiguousPaths('看看 https://x.test/src/ap.ts', INDEX)).toEqual([]); // URL
  });

  it('reports each distinct token once, in first-appearance order', () => {
    expect(findAmbiguousPaths('src/ap.ts 和 src/ap.ts 都是', INDEX)).toEqual([
      { token: 'src/ap.ts', candidates: ['src/app.ts', 'src/api.ts'] },
    ]);
  });

  it('does nothing without a warm index', () => {
    expect(findAmbiguousPaths('改一下 src/ap.ts', [])).toEqual([]);
  });
});

describe('warmPathIndex (async half)', () => {
  it('stays a no-op outside Tauri instead of failing the composer', async () => {
    resetPathIndex();
    await warmPathIndex('/tmp/does-not-exist');
    expect(getPathIndex()).toEqual([]);
    // A second call for the same cold workspace resolves and still reports none.
    await warmPathIndex('/tmp/does-not-exist');
    expect(getPathIndex()).toEqual([]);
    resetPathIndex();
  });

  it('drops the index when the workspace is cleared', async () => {
    resetPathIndex();
    await warmPathIndex('');
    expect(getPathIndex()).toEqual([]);
  });

  it('ignores a stale A build that resolves after switching A→B→A', async () => {
    resetPathIndex();
    const deferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => { resolve = r; });
      return { promise, resolve };
    };
    const firstA = deferred<string[]>();
    const buildB = deferred<string[]>();
    const secondA = deferred<string[]>();
    const firstAWork = warmPathIndex('A', { build: () => firstA.promise });
    const bWork = warmPathIndex('B', { build: () => buildB.promise });
    const secondAWork = warmPathIndex('A', { build: () => secondA.promise });

    secondA.resolve(['src/new.ts']);
    await secondAWork;
    expect(getPathIndex()).toEqual(['src/new.ts']);

    // 旧 A 构建此刻才回来：工作区名仍是 A，但不能覆盖新 A 的结果。
    firstA.resolve(['src/stale.ts']);
    await firstAWork;
    expect(getPathIndex()).toEqual(['src/new.ts']);

    buildB.resolve(['src/b.ts']);
    await bWork;
    expect(getPathIndex()).toEqual(['src/new.ts']);
    resetPathIndex();
  });

  it('starts a fresh build when force is set and the same workspace is already warming', async () => {
    resetPathIndex();
    let releaseOld!: (value: string[]) => void;
    const oldBuild = new Promise<string[]>((resolve) => { releaseOld = resolve; });
    let oldBuilds = 0;
    const firstWork = warmPathIndex('A', { build: () => { oldBuilds += 1; return oldBuild; } });
    let freshResolve!: (value: string[]) => void;
    const freshBuild = new Promise<string[]>((resolve) => { freshResolve = resolve; });
    const forcedWork = warmPathIndex('A', { force: true, build: () => freshBuild });
    expect(oldBuilds).toBe(1);

    freshResolve(['src/fresh.ts']);
    await forcedWork;
    expect(getPathIndex()).toEqual(['src/fresh.ts']);

    // 旧构建晚到不得覆盖强制刷新后的新索引。
    releaseOld(['src/old.ts']);
    await firstWork;
    expect(getPathIndex()).toEqual(['src/fresh.ts']);
    resetPathIndex();
  });
});
