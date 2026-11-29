// src/channels/rasterize/__tests__/chromeCandidates.test.ts
// Windows/Linux 的 Chrome 定位回归（2026-11-29 平台盘点）：
//   1. Windows 上「装在前台却找不到」的两个常见落点必须进候选——非管理员的
//      %LOCALAPPDATA% 安装、以及默认在场的 Edge；
//   2. 裸名必须带 .exe 写法，进程内拼路径不会套 PATHEXT。

import { describe, expect, it } from 'bun:test';
import { allChromeCandidates, expandEnvTokens } from '../chromeCandidates';

describe('allChromeCandidates', () => {
  it('covers the Windows user-level Chrome install and Edge', () => {
    const { paths } = allChromeCandidates();
    expect(paths.some((p) => p.includes('%LOCALAPPDATA%') && p.endsWith('chrome.exe'))).toBe(true);
    expect(paths.some((p) => /Microsoft\\Edge\\Application\\msedge\.exe$/.test(p))).toBe(true);
  });

  it('keeps the Linux launcher paths', () => {
    const { paths } = allChromeCandidates();
    expect(paths).toContain('/usr/bin/google-chrome');
    expect(paths).toContain('/usr/bin/chromium');
    expect(paths).toContain('/snap/bin/chromium');
  });

  it('offers bare names in a form Windows can resolve', () => {
    const { whichNames } = allChromeCandidates();
    expect(whichNames).toContain('chrome.exe');
    expect(whichNames).toContain('msedge.exe');
    // 不带扩展名的写法留给 macOS/Linux 的 PATH 查找。
    expect(whichNames).toContain('google-chrome');
  });

  it('honours PURE_CHROME_PATH / CHROME_PATH ahead of the literals', () => {
    const previous = process.env.PURE_CHROME_PATH;
    process.env.PURE_CHROME_PATH = '/opt/custom/chrome';
    try {
      const { paths } = allChromeCandidates();
      expect(paths[0]).toBe('/opt/custom/chrome');
    } finally {
      if (previous === undefined) delete process.env.PURE_CHROME_PATH;
      else process.env.PURE_CHROME_PATH = previous;
    }
  });
});

describe('expandEnvTokens', () => {
  it('expands a known variable', () => {
    const previous = process.env.PURE_TEST_CHROME_DIR;
    process.env.PURE_TEST_CHROME_DIR = 'C:\\Users\\me\\AppData\\Local';
    try {
      expect(expandEnvTokens('%PURE_TEST_CHROME_DIR%\\Google\\Chrome\\Application\\chrome.exe'))
        .toBe('C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe');
    } finally {
      if (previous === undefined) delete process.env.PURE_TEST_CHROME_DIR;
      else process.env.PURE_TEST_CHROME_DIR = previous;
    }
  });

  it('leaves unknown variables and plain paths untouched', () => {
    expect(expandEnvTokens('%PURE_NO_SUCH_VAR%\\x.exe')).toBe('%PURE_NO_SUCH_VAR%\\x.exe');
    expect(expandEnvTokens('/usr/bin/chromium')).toBe('/usr/bin/chromium');
  });
});
