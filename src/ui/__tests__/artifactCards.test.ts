// src/ui/__tests__/artifactCards.test.ts
import { describe, it, expect, beforeEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { planArtifactDisplay, reconcileTurnArtifacts, isIntermediateArtifact, isDataDumpPair, artifactKindLabel, fileIconMeta, MAX_FILE_CARDS, isCardFriendlyArtifact, computeProjectDir, hasInlineArtifactPreview, type ArtifactItem } from '../artifactCards';
import { setPathLinkWorkspace } from '../pathLink';

describe('planArtifactDisplay', () => {
  beforeEach(() => setPathLinkWorkspace(''));

  const file = (path: string): ArtifactItem => ({ path });

  it('returns none for an empty turn', () => {
    expect(planArtifactDisplay([])).toEqual({ mode: 'none' });
  });

  it('hides a lone implementation file when there is no final deliverable context', () => {
    const items = [file('src/main.ts')];
    expect(planArtifactDisplay(items)).toEqual({ mode: 'none' });
  });

  it('shows an explicitly requested script as a file card', () => {
    const items = [file('tools/report.py')];
    expect(planArtifactDisplay(items, { userRequest: '请写一个 Python 脚本' })).toEqual({ mode: 'files', items });
  });

  it('recognizes an explicitly requested English script as a deliverable', () => {
    const items = [file('tools/report.py')];
    expect(planArtifactDisplay(items, { userRequest: 'Write a Python script to build the report' })).toEqual({ mode: 'files', items });
  });

  it('deduplicates repeated writes of the same path before applying the card limit', () => {
    const items = [file('README.md'), file('./README.md'), file('README.MD')];
    expect(planArtifactDisplay(items)).toEqual({ mode: 'files', items: [file('README.md')] });
  });

  it('shows up to ten office/text documents as cards', () => {
    const items = ['brief.md', 'notes.txt', 'proposal.docx', 'slides.pptx', 'budget.xlsx', 'table.csv', 'page.html', 'readme.pdf', 'memo.rtf', 'summary.odt'].map(file);
    expect(items).toHaveLength(MAX_FILE_CARDS);
    expect(planArtifactDisplay(items)).toEqual({ mode: 'files', items });
  });

  it('uses one project-directory link for a multi-file coding project', () => {
    const items = [file('src/main.ts'), file('src/app.ts'), file('package.json'), file('src/app.css')];
    expect(planArtifactDisplay(items, { userRequest: '生成一个 coding 项目' })).toEqual({ mode: 'project', items });
  });

  it('hides helper scripts when the final purpose is an image', () => {
    const items = [file('tools/draw.py'), file('output.png')];
    expect(planArtifactDisplay(items, { userRequest: '画一幅风景画' })).toEqual({
      mode: 'files',
      items: [file('output.png')],
    });
  });

  it('hides helper scripts when the final purpose is a document', () => {
    const items = [file('tools/build_report.py'), file('report.docx')];
    expect(planArtifactDisplay(items, { userRequest: '写一份项目报告' })).toEqual({
      mode: 'files',
      items: [file('report.docx')],
    });
  });

  it('shows nothing when an image/document task only leaves helper scripts', () => {
    expect(planArtifactDisplay([file('tools/render.js')], { userRequest: '制作一张海报' })).toEqual({ mode: 'none' });
  });

  it('uses the project-directory link when card-friendly files exceed ten', () => {
    const items = Array.from({ length: MAX_FILE_CARDS + 1 }, (_, i) => file(`notes-${i}.md`));
    expect(planArtifactDisplay(items)).toEqual({ mode: 'project', items });
  });

  it('uses the project-directory link for mixed documents and project files', () => {
    const items = [file('README.md'), file('index.html'), file('src/main.ts')];
    expect(planArtifactDisplay(items, { userRequest: '生成一个网页项目' })).toEqual({ mode: 'project', items });
  });

  it('shows nothing when no files were generated', () => {
    expect(planArtifactDisplay([])).toEqual({ mode: 'none' });
  });

  it('drops intermediate data dumps (weather_raw + weather pair) from the result cards', () => {
    // The model stashed fetched weather data mid-answer as weather_raw.js +
    // weather.js; only the real artifact the user asked for survives.
    const items = [
      file('weather_raw.js'),
      file('weather.js'),
      file('game.html'),
    ];
    expect(planArtifactDisplay(items)).toEqual({
      mode: 'files',
      items: [file('game.html')],
    });
  });

  it('hides a turn whose only writes were intermediate dumps', () => {
    expect(planArtifactDisplay([file('weather_raw.js'), file('weather.js')])).toEqual({ mode: 'none' });
    expect(planArtifactDisplay([file('raw_data.json')])).toEqual({ mode: 'none' });
    expect(planArtifactDisplay([file('config.tmp')])).toEqual({ mode: 'none' });
  });

  it('hides stashed data files for an informational/planning request', () => {
    const items = [file('weather.json'), file('flights.json'), file('hotels.json')];
    expect(planArtifactDisplay(items, { userRequest: '帮我制定一个从西安到上海的旅游规划' })).toEqual({ mode: 'none' });
  });

  it('keeps the project-directory link for a multi-file build without a project noun', () => {
    const items = [file('crawler.py'), file('crawler/utils.py')];
    expect(planArtifactDisplay(items, { userRequest: '帮我开发一个爬虫' })).toEqual({ mode: 'project', items });
  });

  // ── Human rule: when a turn edits the user's own file, the card MUST name
  // where it ended up — whatever the extension, whatever the phrasing. ──

  it('always shows a file the agent edited in place, even a source/data file', () => {
    const items: ArtifactItem[] = [{ path: 'config.json', op: 'edit' }];
    expect(planArtifactDisplay(items, { userRequest: '帮我把 config.json 改成支持多环境的格式' })).toEqual({ mode: 'files', items });
  });

  it('always shows edited files even when the request reads like a document task', () => {
    const items: ArtifactItem[] = [{ path: 'tools/render.js', op: 'edit' }];
    expect(planArtifactDisplay(items, { userRequest: '修改渲染脚本让海报更清晰' })).toEqual({ mode: 'files', items });
  });

  it('shows several edited files as cards up to the ceiling', () => {
    const items: ArtifactItem[] = ['env1.yaml', 'env2.yaml', 'env3.yaml'].map((path) => ({ path, op: 'edit' as const }));
    expect(planArtifactDisplay(items, { userRequest: '把这三个配置都改成生产环境的' })).toEqual({ mode: 'files', items });
  });

  it('falls back to the project link when edited files exceed the ceiling', () => {
    const items: ArtifactItem[] = Array.from({ length: MAX_FILE_CARDS + 1 }, (_, i) => ({ path: `src/f${i}.ts`, op: 'edit' as const }));
    expect(planArtifactDisplay(items, { userRequest: '批量重构这些模块' })).toEqual({ mode: 'project', items });
  });

  // ── Human rule: the lone file of a build/persist/modify request IS the
  // deliverable — a source/data extension must not make it vanish. ──

  it('shows the single file of an overwrite request phrased with a modify verb', () => {
    // write_file overwrite (op 'create'/absent) of a file the user named.
    expect(planArtifactDisplay([file('config.json')], { userRequest: '帮我把 config.json 改成支持多环境的格式' })).toEqual({
      mode: 'files',
      items: [file('config.json')],
    });
  });

  it('shows the single file of a save-as request regardless of extension', () => {
    expect(planArtifactDisplay([file('weather.json')], { userRequest: '帮我查一下今天天气，把结果保存成文件' })).toEqual({
      mode: 'files',
      items: [file('weather.json')],
    });
  });

  it('shows the single file of a refactor/build request regardless of extension', () => {
    expect(planArtifactDisplay([file('utils.py')], { userRequest: '重构 utils.py，拆清楚一点' })).toEqual({
      mode: 'files',
      items: [file('utils.py')],
    });
  });

  it('still hides a lone helper script when a visual task produced no image', () => {
    // "制作一张海报" asks for a POSTER; a leftover script was the means, not
    // the point — surfacing it would read as "here is your poster".
    expect(planArtifactDisplay([file('tools/render.js')], { userRequest: '制作一张海报' })).toEqual({ mode: 'none' });
  });

  it('hides a single stashed file when a lookup request never asked for one', () => {
    // The inverse of the save-as rule: "帮我分析一下这份数据" asks for an
    // ANSWER, not a file. Whatever the model parked on disk mid-analysis is
    // implementation detail — no card, or every lookup turn would advertise
    // its scratch files.
    expect(planArtifactDisplay([file('analysis.py')], { userRequest: '帮我分析一下这份数据' })).toEqual({ mode: 'none' });
  });
});

describe('reconcileTurnArtifacts — 修订回合的产物卡校正（2026-12-26）', () => {
  const file = (path: string, op?: 'edit' | 'create'): ArtifactItem => op ? { path, op } : { path };

  it('网站改版只改了 html/js 时不显示源码文件卡（用户刷新页面即可）', () => {
    const prior = [file('my-site/index.html'), file('my-site/app.js'), file('my-site/style.css')];
    const current = [file('my-site/index.html', 'edit'), file('my-site/app.js', 'edit')];
    expect(reconcileTurnArtifacts(current, { userRequest: '把首页标题和按钮颜色改掉', priorArtifacts: prior })).toEqual([]);
    // 只改了一个 js（没有 html 落在本轮工具面里）也能凭会话里的网页上下文识别。
    expect(reconcileTurnArtifacts([file('my-site/app.js', 'edit')], {
      userRequest: '把导航栏的字体调大一点',
      priorArtifacts: prior,
    })).toEqual([]);
    // 新建网站的第一轮不误伤（无修订动词，产物照常交给计划器）。
    const fresh = [file('my-site/index.html', 'create'), file('my-site/app.js', 'create')];
    expect(reconcileTurnArtifacts(fresh, { userRequest: '帮我做一个网站', priorArtifacts: [] })).toEqual(fresh);
    // 「做一个网站并加上登录」是首次构建，不能因为口语里的「加上」被当改版藏掉。
    expect(reconcileTurnArtifacts(fresh, { userRequest: '帮我做一个网站并加上登录功能', priorArtifacts: [] })).toEqual(fresh);
  });

  it('网站改版同时改了文档交付物时保留文档卡', () => {
    const prior = [file('site/index.html')];
    const current = [file('site/index.html', 'edit'), file('docs/readme.md', 'edit')];
    expect(reconcileTurnArtifacts(current, { userRequest: '改一下网站并同步说明文档', priorArtifacts: prior })).toEqual([
      file('docs/readme.md', 'edit'),
    ]);
  });

  it('PPT/文档修订回合经脚本重生成：找回上一版文档路径作为本轮产物', () => {
    const prior = [file('output/deck.pptx')];
    const current = [file('build_deck.py', 'edit')];
    expect(reconcileTurnArtifacts(current, { userRequest: '第 3 页内容改一下，精简一点', priorArtifacts: prior })).toEqual([
      file('output/deck.pptx'),
    ]);
    // 用 create_document 等工具写出新文档时：保留文档卡、丢掉 helper 脚本卡。
    const withNewDoc = [file('build_deck.py', 'edit'), file('output/deck.pptx', 'create')];
    expect(reconcileTurnArtifacts(withNewDoc, { userRequest: '第二页标题改成新版', priorArtifacts: prior })).toEqual([
      file('output/deck.pptx', 'create'),
    ]);
  });

  it('给 Markdown 文档追加架构图：保留新图 + 上一版文档，丢掉生成脚本', () => {
    const prior = [file('docs/design.md')];
    const current = [file('scripts/gen_svg.py', 'edit'), file('docs/architecture.svg', 'create')];
    const result = reconcileTurnArtifacts(current, { userRequest: '在文档里加一副架构图', priorArtifacts: prior });
    expect(result).toEqual([file('docs/architecture.svg', 'create'), file('docs/design.md')]);
  });

  it('无关的代码修订不会误把历史文档卡捞出来', () => {
    const prior = [file('output/deck.pptx')];
    const current = [file('src/auth.py', 'edit')];
    expect(reconcileTurnArtifacts(current, { userRequest: '修复登录接口的 bug', priorArtifacts: prior })).toEqual(current);
  });
});

describe('artifact card 布局：SVG 预览不撑高同排其他卡片', () => {
  it('网格按自身高度对齐（align-items:start），预览高度有上限', () => {
    const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.artifact-cards \{[\s\S]{0,180}align-items: start;/);
    expect(css).toMatch(/\.artifact-card-preview img \{[\s\S]{0,160}max-height: 140px;/);
  });
});

describe('isCardFriendlyArtifact', () => {
  it('accepts office/text/script documents but not general project files', () => {
    expect(isCardFriendlyArtifact('README.md')).toBe(true);
    expect(isCardFriendlyArtifact('deploy.sh')).toBe(true);
    expect(isCardFriendlyArtifact('slides.pptx')).toBe(true);
    expect(isCardFriendlyArtifact('src/main.ts')).toBe(false);
    expect(isCardFriendlyArtifact('package.json')).toBe(false);
  });
});

describe('artifact media previews', () => {
  it('previews Lottie and WebP deliverables inline by default; PURE_RICH_PRESENTATION=0 falls back to file cards', () => {
    const prev = process.env.PURE_RICH_PRESENTATION;
    try {
      process.env.PURE_RICH_PRESENTATION = '0';
      // 显式关闭富呈现：基础图片与 svg 仍有文件卡预览；Lottie/WebP 富预览归表现包。
      expect(hasInlineArtifactPreview('anim.lot')).toBe(false);
      expect(hasInlineArtifactPreview('anim.LOTTIE')).toBe(false);
      expect(hasInlineArtifactPreview('pic.webp')).toBe(false);
      expect(hasInlineArtifactPreview('pic.svg')).toBe(true);
      expect(hasInlineArtifactPreview('pic.png')).toBe(true);
      expect(hasInlineArtifactPreview('notes.txt')).toBe(false);
      delete process.env.PURE_RICH_PRESENTATION;
      expect(hasInlineArtifactPreview('anim.lot')).toBe(true);
      expect(hasInlineArtifactPreview('anim.LOTTIE')).toBe(true);
      expect(hasInlineArtifactPreview('pic.webp')).toBe(true);
      const items = [{ path: 'anim.lot' }];
      expect(planArtifactDisplay(items)).toEqual({ mode: 'files', items });
    } finally {
      if (prev === undefined) delete process.env.PURE_RICH_PRESENTATION;
      else process.env.PURE_RICH_PRESENTATION = prev;
    }
  });
});

describe('isIntermediateArtifact', () => {
  it('flags raw-data dump names', () => {
    expect(isIntermediateArtifact('weather_raw.js')).toBe(true);
    expect(isIntermediateArtifact('raw_data.json')).toBe(true);
    expect(isIntermediateArtifact('notes.raw')).toBe(true);
    expect(isIntermediateArtifact('src/result_raw.sql')).toBe(true);
  });

  it('flags scratch / temp suffixes', () => {
    expect(isIntermediateArtifact('config.tmp')).toBe(true);
    expect(isIntermediateArtifact('config.bak')).toBe(true);
    expect(isIntermediateArtifact('index.html~')).toBe(true);
    expect(isIntermediateArtifact('report.orig')).toBe(true);
  });

  it('keeps real deliverables', () => {
    expect(isIntermediateArtifact('game.html')).toBe(false);
    expect(isIntermediateArtifact('weather.html')).toBe(false);
    expect(isIntermediateArtifact('src/app.ts')).toBe(false);
  });
});

describe('isDataDumpPair', () => {
  it('matches a tidy data file next to its raw sibling', () => {
    const all = ['weather_raw.js', 'weather.js'];
    expect(isDataDumpPair('weather.js', all)).toBe(true);
    expect(isDataDumpPair('weather.json', ['weather_raw.js', 'weather.json'])).toBe(true);
    expect(isDataDumpPair('report.md', ['report_raw.md', 'report.md'])).toBe(true);
  });

  it('never matches html/py/etc deliverables even with a raw sibling', () => {
    const all = ['weather_raw.js', 'weather.html'];
    expect(isDataDumpPair('weather.html', all)).toBe(false);
    const code = ['data_raw.json', 'app.py'];
    expect(isDataDumpPair('app.py', code)).toBe(false);
  });

  it('is false without a raw sibling', () => {
    expect(isDataDumpPair('weather.js', ['weather.js'])).toBe(false);
    expect(isDataDumpPair('data.json', ['data.json', 'chart.ts'])).toBe(false);
  });
});

describe('artifactKindLabel', () => {
  it('labels folders and extension-based file types', () => {
    expect(artifactKindLabel('src')).toBe('文件');
    expect(artifactKindLabel('src/app.ts')).toBe('TS');
    expect(artifactKindLabel('README')).toBe('文件');
  });
});

describe('fileIconMeta', () => {
  it('keeps a format-specific fallback for browser/dev mode', () => {
    expect(fileIconMeta('src/app.ts').cls).toBe('artifact-icon-code');
    expect(fileIconMeta('docs/readme.md').cls).toBe('artifact-icon-doc');
    expect(fileIconMeta('assets/photo.png').cls).toBe('artifact-icon-img');
    expect(artifactKindLabel('archive.zip')).toBe('ZIP');
  });
});

describe('computeProjectDir', () => {
  beforeEach(() => setPathLinkWorkspace(''));

  const file = (path: string): ArtifactItem => ({ path });

  it('returns the shared top-level subdirectory when every artifact lives under it', () => {
    expect(computeProjectDir([file('my-app/index.html'), file('my-app/app.js'), file('my-app/src/style.css')])).toBe('my-app');
  });

  it('returns the top-level directory even when files nest deeper inside it', () => {
    expect(computeProjectDir([file('my-app/src/App.tsx'), file('my-app/src/main.tsx')])).toBe('my-app');
  });

  it('returns null when files are spread across the workspace root', () => {
    expect(computeProjectDir([file('index.html'), file('styles.css')])).toBeNull();
  });

  it('returns null when artifacts span multiple top-level folders', () => {
    expect(computeProjectDir([file('one/a.js'), file('two/b.js')])).toBeNull();
  });

  it('returns null for an empty or fully-intermediate artifact set', () => {
    expect(computeProjectDir([])).toBeNull();
    // Raw-data dumps / scratch files are not the project; nothing meaningful remains.
    expect(computeProjectDir([file('weather_raw.js'), file('data.raw')])).toBeNull();
  });

  it('ignores intermediate artifacts when locating the project directory', () => {
    expect(computeProjectDir([file('my-app/README.md'), file('my-app/notes_raw.txt')])).toBe('my-app');
  });

  it('relativizes absolute artifact paths before taking the top-level folder', () => {
    // 真机 2026-12-06 判例：模型把项目文件写成绝对路径后，盘符 D: 被当成
    // 项目子目录，卡片显示 D:\tmp\walltest/D:。
    const ws = 'D:\\tmp\\walltest';
    expect(computeProjectDir([file('D:\\tmp\\walltest\\my-app\\index.html'), file('D:\\tmp\\walltest\\my-app\\app.js')], ws)).toBe('my-app');
    expect(computeProjectDir([file('/tmp/proj/src/a.ts'), file('/tmp/proj/src/b.ts')], '/tmp/proj')).toBe('src');
    // 文件直接在工作区根上：不是子目录项目。
    expect(computeProjectDir([file('D:\\tmp\\walltest\\a.ts'), file('D:\\tmp\\walltest\\b.ts')], ws)).toBeNull();
    // 工作区之外：不构成项目目录，退回工作区卡。
    expect(computeProjectDir([file('D:\\elsewhere\\x\\a.ts'), file('D:\\elsewhere\\x\\b.ts')], ws)).toBeNull();
  });
});
