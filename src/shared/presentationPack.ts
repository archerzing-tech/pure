import { hostEnv } from './hostEnv';
// src/shared/presentationPack.ts
// 富呈现能力（Mermaid/PlantUML 图、chart DSL、map DSL、HTML 逃生舱、svg/paint、
// LaTeX、Lottie/WebP 富预览）的显式开关。
//
// P3-2 初版把这些能力默认关闭（PURE_RICH_PRESENTATION=1 才开），为了省默认
// 提示词体积；2026-12-29 真机判例「画一个折线图」显示这造成默认体验退化：
// 模型只输出 ASCII 文本图或用 HTML+截图绕路，而用户明确更喜欢直接在对话里
// 看到图表。现改为默认开启（富文本展示优先级高），需要省 token/退回纯文本
// 时显式设 PURE_RICH_PRESENTATION=0/false/off 关闭；非法值按默认（开启）。
// 富文本呈现是 pure 作为 agent 与人交互的一大特色，默认开启是长期基线，
// 不得为省 token 再把它默认关掉。渲染实现与旧会话回放始终保留，不随开关删除。

/** 富呈现表现包开关：默认开启，显式 0/false/off 关闭。 */
export const RICH_PRESENTATION_SWITCH = 'PURE_RICH_PRESENTATION';
export const RICH_PRESENTATION_PACK_ID = 'rich-presentation';

/** 核心基础形式：始终可用（含富包关闭时）。 */
export const CORE_PRESENTATION_CARD_IDS: readonly string[] = [
  'image_gen',
  'table',
  'image',
  'fold',
  'ascii',
];

/** 富呈现形式：随富包开关一起进入目录与常驻提示词（默认进入）。 */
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

/** GUI 设置页写入的运行时偏好；undefined 表示未设置，回落到环境变量/默认值。 */
let richPresentationPreference: boolean | undefined;

/** GUI 通用设置开关写入当前进程的偏好；传 undefined 清除（测试/CLI 回落环境变量）。 */
export function setRichPresentationPreference(enabled: boolean | undefined): void {
  richPresentationPreference = enabled;
}

/** 富呈现是否开启：默认开启。GUI 显式设置优先，其次环境变量 0/false/off 关闭。 */
export function richPresentationEnabled(): boolean {
  if (richPresentationPreference !== undefined) return richPresentationPreference;
  const raw = hostEnv()?.[RICH_PRESENTATION_SWITCH];
  if (raw === undefined) return true;
  const value = String(raw).trim().toLowerCase();
  if (value === '0' || value === 'false' || value === 'off') return false;
  return true;
}

export function isRichPresentationCard(id: string): boolean {
  return RICH_CARD_SET.has(id);
}

export function enableHint(): string {
  return `${RICH_PRESENTATION_SWITCH}=1`;
}

/** 表现包目录（未来可扩展为多包清单；当前只有一个默认开启、可显式关闭的包）。 */
export const PRESENTATION_PACKS = [
  {
    id: RICH_PRESENTATION_PACK_ID,
    switch: RICH_PRESENTATION_SWITCH,
    cards: RICH_PRESENTATION_CARD_IDS,
    capabilities: RICH_PRESENTATION_CAPABILITIES,
    installHint: `Rich presentation is ON by default; set ${RICH_PRESENTATION_SWITCH}=0 before launching pure to turn it off.`,
  },
] as const;
