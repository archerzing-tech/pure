// src/shared/imageContext.ts
// P1-2（2026-11-13 性能审计）：历史截图在请求侧降级。
//
// 问题：`modelContext.messages[].images[].dataUrl` 永久保留原图 base64，两个
// 适配器组装请求时把它整份带上——一张 2.94MB 截图 → 3.74MB base64，每一轮
// 请求都重传一次，服务端也要重复计图像 token。
//
// 取舍：用户**最近**的 N 条带图消息保持原图（当前轮上传的截图永远原样发送），
// 更早的降级成 `thumbDataUrl`（≤0.5MP，气泡本来就渲染缩略图，视觉零变化）。
// 没有缩略图的老快照退化为「不含图 + 一句说明」，避免模型的引用悬空。
// 快照与磁盘一律不动：原图始终能从 ~/.pure/attachments/ 取回。
//
// 2026-12-01 补刀：工具截图（`read_file` 读图片走 ToolResult.images 通道）
// 原先被刻意排除，于是「截 10 页 → 逐张看」这类技能验收里，每张 PNG 都
// 永久留在上下文，后面几十轮重复重传。实测一次 dashi-ppt 会话 123 轮共
// 1617 万 prompt token，最初十张截图是最大单一成本。现在工具截图同样只
// 保留最近几张，更早的折成一句带路径的说明（原图仍在磁盘，模型需要时可
// 重新 read_file），视觉证据不会凭空消失。

import type { Message } from './types';

export interface HistoricalImagePolicy {
  /** 关掉后完全不裁剪（等价于旧行为）。 */
  enabled: boolean;
  /** 保留原图的最近「带图用户消息」条数。 */
  keepRecentUserImages: number;
  /** 保留原图的最近「带图工具结果」条数。工具截图没有缩略图，折叠后只留文字。 */
  keepRecentToolImages: number;
}

export const DEFAULT_HISTORICAL_IMAGE_POLICY: HistoricalImagePolicy = {
  enabled: true,
  keepRecentUserImages: 2,
  keepRecentToolImages: 3,
};

let policy: HistoricalImagePolicy = { ...DEFAULT_HISTORICAL_IMAGE_POLICY };

/** 宿主（GUI 配置 / 测试）调整策略；缺省字段保持不变。 */
export function setHistoricalImagePolicy(next: Partial<HistoricalImagePolicy>): void {
  policy = { ...policy, ...next };
}

export function getHistoricalImagePolicy(): HistoricalImagePolicy {
  return { ...policy };
}

export const FOLDED_IMAGE_NOTE = '（较早的截图已折叠；原图仍保留在本机附件目录）';

/** 工具截图折叠后的替代文案：给回路径，模型要复核时能自己重新读。 */
export const FOLDED_TOOL_IMAGE_NOTE = '（这张截图已折叠出上下文以省 token；原图仍在磁盘，需要复核时重新 read_file 同一路径）';

/**
 * 把较早的用户截图降级为缩略图、把较早的工具截图折成文字说明。
 * 返回新数组；无需改动时**返回原引用**（调用方可以拿它做零成本短路）。
 */
export function trimHistoricalImages(
  messages: Message[],
  overrides: Partial<HistoricalImagePolicy> = {},
): Message[] {
  const active: HistoricalImagePolicy = { ...policy, ...overrides };
  if (!active.enabled) return messages;

  const userImageIndices: number[] = [];
  const toolImageIndices: number[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (!message.images?.length) continue;
    if (message.role === 'user') userImageIndices.push(index);
    else if (message.role === 'tool') toolImageIndices.push(index);
  }

  const foldUserIndices = new Set(foldableIndices(userImageIndices, active.keepRecentUserImages));
  const foldToolIndices = new Set(foldableIndices(toolImageIndices, active.keepRecentToolImages));
  if (foldUserIndices.size === 0 && foldToolIndices.size === 0) return messages;

  return messages.map((message, index): Message => {
    if (foldToolIndices.has(index)) return foldToolScreenshot(message);
    if (!foldUserIndices.has(index)) return message;
    const folded = message.images
      ?.map((image) => (image.thumbDataUrl ? { ...image, dataUrl: image.thumbDataUrl } : null))
      .filter((image): image is NonNullable<typeof image> => image !== null) ?? [];
    if (folded.length > 0) return { ...message, images: folded };
    const content = (message.content ?? '').trim();
    return {
      ...message,
      images: undefined,
      content: content ? `${message.content}\n\n${FOLDED_IMAGE_NOTE}` : FOLDED_IMAGE_NOTE,
    };
  });
}

/** 负数沿用旧语义：关掉这类折叠，一张都不动。 */
function foldableIndices(indices: number[], keepRecent: number): number[] {
  if (keepRecent < 0) return [];
  return indices.slice(0, Math.max(0, indices.length - keepRecent));
}

/** 工具截图折叠：能拿到缩略图就降级（视觉证据还在），否则换成带路径的说明。 */
function foldToolScreenshot(message: Message): Message {
  const images = message.images ?? [];
  const thumbs = images
    .map((image) => (image.thumbDataUrl ? { ...image, dataUrl: image.thumbDataUrl } : null))
    .filter((image): image is NonNullable<typeof image> => image !== null);
  if (thumbs.length === images.length && thumbs.length > 0) return { ...message, images: thumbs };

  const paths = images
    .map((image) => image.path ?? image.name)
    .filter((path): path is string => Boolean(path));
  const note = paths.length > 0
    ? `${FOLDED_TOOL_IMAGE_NOTE}：${paths.join('、')}`
    : FOLDED_TOOL_IMAGE_NOTE;
  const content = (message.content ?? '').trim();
  return {
    ...message,
    images: undefined,
    content: content ? `${message.content}\n\n${note}` : note,
  };
}
