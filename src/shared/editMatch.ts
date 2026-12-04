// 编辑匹配的单源（2026-12-04，从 adapter/node/NodeToolAdapter 上移）。
//
// 为什么上移：B-P3a-2b 的 overlay 包装要在账本一侧「按支版本做同样的
// edit_file」，如果它自己再写一份匹配逻辑，两处对 CRLF / 容错的判定迟早会
// 分叉——一边说找到了、一边说没找到，模型看到的错误就会随执行面变。
// 这里是纯字符串逻辑，没有 node:* 依赖，CLI 与 GUI 共用。

export interface EditMatch {
  text: string;
  old: string;
  normalizedText: string;
  normalizedOld: string;
  index: number;
  lineEnding: 'lf' | 'crlf';
}

/** Match an exact edit first, then retry only for a line-ending difference.
 * The fallback never changes whitespace or chooses an approximate snippet: it
 * maps the normalized match back to the exact bytes currently on disk. */
export function findEditMatch(text: string, oldString: string): EditMatch | null {
  const lineEnding = text.includes('\r\n') ? 'crlf' : 'lf';
  const exactIndex = lineEnding === 'crlf' && oldString.includes('\n') && !oldString.includes('\r\n')
    ? -1
    : text.indexOf(oldString);
  if (exactIndex >= 0) {
    return {
      text,
      old: oldString,
      normalizedText: text.replace(/\r\n/g, '\n'),
      normalizedOld: oldString.replace(/\r\n/g, '\n'),
      index: exactIndex,
      lineEnding,
    };
  }

  if (!oldString.includes('\n') && !oldString.includes('\r\n')) return null;
  const normalizedText = text.replace(/\r\n/g, '\n');
  const normalizedOld = oldString.replace(/\r\n/g, '\n');
  const normalizedIndex = normalizedText.indexOf(normalizedOld);
  if (normalizedIndex < 0) return null;

  let normalizedOffset = 0;
  let originalIndex = 0;
  while (normalizedOffset < normalizedIndex) {
    if (text.startsWith('\r\n', originalIndex)) {
      originalIndex += 2;
    } else {
      originalIndex += 1;
    }
    normalizedOffset += 1;
  }
  const old = normalizedText.slice(normalizedIndex, normalizedIndex + normalizedOld.length)
    .replace(/\n/g, lineEnding === 'crlf' ? '\r\n' : '\n');
  return {
    text,
    old,
    normalizedText,
    normalizedOld,
    index: originalIndex,
    lineEnding,
  };
}

export function editStringNotFoundError(path: string, oldString: string): string {
  const preview = oldString.replace(/\r?\n/g, '\\n').slice(0, 160);
  return `String not found in file: ${preview}. The file may have changed since it was read. Re-read ${path}, do not retry this identical edit, then use a shorter exact context from the current file.`;
}
