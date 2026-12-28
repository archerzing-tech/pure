// src/adapter/node/__tests__/artifactPaths.test.ts
// writeArtifact 的路径净化：允许 appmap 多段嵌套，但任何 kind 都不得用
// `.` / `..` 段把落盘路径带出 ~/.pure/{appmap,cache}。

import { describe, expect, it } from 'bun:test';
import { artifactRelativeSegments } from '../NodeToolAdapter';

describe('artifactRelativeSegments', () => {
  it('keeps nested appmap segments and sanitizes unsafe characters', () => {
    expect(artifactRelativeSegments('appmap', 'com.foo.bar/probes/summary.json')).toEqual([
      'com.foo.bar',
      'probes',
      'summary.json',
    ]);
    expect(artifactRelativeSegments('appmap', 'slug/a b?c.txt')).toEqual(['slug', 'a-b-c.txt']);
  });

  it('drops dot segments so traversal cannot escape the artifact base directory', () => {
    expect(artifactRelativeSegments('appmap', '../outside.txt')).toEqual(['outside.txt']);
    expect(artifactRelativeSegments('appmap', 'slug/../../outside.txt')).toEqual(['slug', 'outside.txt']);
    expect(artifactRelativeSegments('appmap', 'slug/./file.json')).toEqual(['slug', 'file.json']);
    expect(artifactRelativeSegments('appmap', './..')).toEqual([]);
  });

  it('rejects dot basenames for flat artifacts', () => {
    expect(artifactRelativeSegments('screenshot', '..')).toEqual([]);
    expect(artifactRelativeSegments('card', '.')).toEqual([]);
    expect(artifactRelativeSegments('card', '')).toEqual([]);
    expect(artifactRelativeSegments('screenshot', 'shot 1.png')).toEqual(['shot-1.png']);
  });
});
