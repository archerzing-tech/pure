// src/shared/presentationPack.ts
// P3-2：富呈现能力从默认目录与常驻提示词移出，改为显式可选表现包。
//
// 为什么外置：富呈现（Mermaid/PlantUML 图、chart DSL、map DSL、HTML 逃生舱、
// svg/paint、LaTeX、Lottie/WebP 富预览）每个会话都在常驻指针、presentation_guide
// 目录和按请求 DSL 里占位，但多数工作回合交付的是代码、文件或普通回答。核心
// 只保留基础 Markdown、表格、图片与文件卡；重渲染器实现不删除，旧会话里的
// 富围栏仍可回放显示，避免破坏转录。默认不向模型推荐富形式，设置
// PURE_RICH_PRESENTATION=1 后才恢复完整卡片目录与提示词细则。

/** 富呈现表现包的显式开关；与 P3-1 的 PURE_DESKTOP_APP_TOOLKIT 同形。 */
export const RICH_PRESENTATION_SWITCH = 'PURE_RICH_PRESENTATION';
export const RICH_PRESENTATION_PACK_ID = 'rich-presentation';

/** 核心保留的表现形式：基础 Markdown / 表格 / 图片 / 文件卡 / 纯文本围栏。 */
export const CORE_PRESENTATION_CARD_IDS: readonly string[] = [
  'image_gen',
  'table',
  'image',
  'fold',
  'ascii',
];

/** 富呈现形式：默认不进入目录与常驻提示词，开启表现包后全部回来。 */
export const RICH_PRESENTATION_CARD_IDS: readonly string[] = [
  'routing',
  'mermaid',
  'puml',
  'chart',
  'map',
  'html',
  'svg',
  'paint',
  'math',
];

const RICH_CARD_SET = new Set(RICH_PRESENTATION_CARD_IDS);

/** 表现包包含的能力清单（给人/文档看的审计口径，不参与常驻提示）。 */
export const RICH_PRESENTATION_CAPABILITIES: readonly string[] = [
  'mermaid-diagrams',
  'plantuml-diagrams',
  'chart-dsl',
  'map-dsl',
  'html-card',
  'svg-illustration',
  'paint-dsl',
  'latex-math',
  'lottie-animation-preview',
  'webp-inline-preview',
];

/** 富呈现表现包是否开启；非法值一律按关闭处理。 */
export function richPresentationEnabled(): boolean {
  return typeof process !== 'undefined' && process.env?.[RICH_PRESENTATION_SWITCH] === '1';
}

export function isRichPresentationCard(id: string): boolean {
  return RICH_CARD_SET.has(id);
}

export function enableHint(): string {
  return `${RICH_PRESENTATION_SWITCH}=1`;
}

/** 表现包目录（未来可扩展为多包清单；当前只有一个显式开关包）。 */
export const PRESENTATION_PACKS = [
  {
    id: RICH_PRESENTATION_PACK_ID,
    switch: RICH_PRESENTATION_SWITCH,
    cards: RICH_PRESENTATION_CARD_IDS,
    capabilities: RICH_PRESENTATION_CAPABILITIES,
    installHint: `Set ${RICH_PRESENTATION_SWITCH}=1 before launching pure.`,
  },
] as const;
