// src/shared/__tests__/presentationPack.test.ts
// P3-2 富呈现表现包契约：默认核心只开放基础 Markdown/表格/图片/文件卡；
// PURE_RICH_PRESENTATION=1 恢复完整卡片目录、富视觉指针与按请求 DSL。
// 渲染实现保留兼容（旧会话回放不破），这里锁的是模型可见面与交付引导。

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  CORE_VISUAL_POINTER,
  INFORMATION_VALUE_PRINCIPLE,
  CORE_INFORMATION_VALUE_PRINCIPLE,
  VISUAL_BLOCK_POINTER,
} from '../promptLayers';
import {
  PRESENTATION_CARDS,
  allPresentationCards,
  matchPresentationCards,
  registerCustomCards,
  renderPresentationCatalog,
  resetCustomCards,
} from '../presentationLibrary';
import {
  CORE_PRESENTATION_CARD_IDS,
  PRESENTATION_PACKS,
  RICH_PRESENTATION_CAPABILITIES,
  RICH_PRESENTATION_CARD_IDS,
  RICH_PRESENTATION_SWITCH,
  richPresentationEnabled,
} from '../presentationPack';
import { PromptAssembler, buildCliCapabilities, buildGuiCapabilities } from '../PromptAssembler';
import { BUILT_IN_TOOL_DEFS, CORE_TOOL_NAMES } from '../toolDefs';

let savedRichFlag: string | undefined;
beforeEach(() => {
  savedRichFlag = process.env[RICH_PRESENTATION_SWITCH];
  delete process.env[RICH_PRESENTATION_SWITCH];
});
afterEach(() => {
  if (savedRichFlag === undefined) delete process.env[RICH_PRESENTATION_SWITCH];
  else process.env[RICH_PRESENTATION_SWITCH] = savedRichFlag;
  resetCustomCards();
});

const assembler = new PromptAssembler();

function prompt(surface: 'gui' | 'cli', userText?: string, imageGeneration = false): string {
  return assembler.buildSystemPrompt({
    surface,
    capabilities: surface === 'gui' ? buildGuiCapabilities(true, false, { imageGeneration }) : buildCliCapabilities(),
    imageGeneration,
  }, userText);
}

describe('rich presentation pack (P3-2)', () => {
  it('is off by default, so only core cards enter the catalog', () => {
    expect(richPresentationEnabled()).toBe(false);
    const cards = allPresentationCards();
    expect(cards.map((card) => card.id).sort()).toEqual([...CORE_PRESENTATION_CARD_IDS].sort());
    for (const id of RICH_PRESENTATION_CARD_IDS) {
      expect(cards.some((card) => card.id === id), `${id} must be hidden by default`).toBe(false);
    }
    const catalog = renderPresentationCatalog();
    expect(catalog).toContain('- table (document)');
    expect(catalog).toContain('- image (media)');
    expect(catalog).not.toContain('- chart (data-viz)');
    expect(catalog).not.toContain('- routing (meta)');
    expect(catalog).toContain(`${RICH_PRESENTATION_SWITCH}=1`);
  });

  it('PURE_RICH_PRESENTATION=1 restores every built-in card and matching', () => {
    process.env[RICH_PRESENTATION_SWITCH] = '1';
    expect(richPresentationEnabled()).toBe(true);
    expect(allPresentationCards().map((card) => card.id)).toEqual(PRESENTATION_CARDS.map((card) => card.id));
    expect(matchPresentationCards('chart').map((card) => card.id)).toEqual(['chart']);
    expect(matchPresentationCards('plantuml').map((card) => card.id)).toEqual(['puml']);
    expect(renderPresentationCatalog()).toContain('- routing (meta)');
    expect(renderPresentationCatalog()).not.toContain('Rich presentation pack is OFF');
  });

  it('rich form lookups miss in core mode instead of leaking hidden cards', () => {
    expect(matchPresentationCards('chart')).toEqual([]);
    expect(matchPresentationCards('plantuml')).toEqual([]);
    expect(matchPresentationCards('table').map((card) => card.id)).toEqual(['table']);
    expect(matchPresentationCards('ascii').map((card) => card.id)).toEqual(['ascii']);
  });

  it('custom user cards stay visible even with the pack off (explicit user config)', () => {
    registerCustomCards([{ id: 'myarch', base: 'paint', whenToUse: '内部三层架构' }]);
    const cards = allPresentationCards();
    expect(cards.some((card) => card.id === 'myarch')).toBe(true);
    expect(renderPresentationCatalog()).toContain('- myarch (illustration)');
    expect(matchPresentationCards('myarch')).toHaveLength(1);
  });

  it('default prompt carries the core visual pointer and no rich DSL', () => {
    const chat = prompt('gui', '这个函数是干什么的？');
    expect(chat).toContain('Rich presentation forms');
    expect(chat).toContain(`${RICH_PRESENTATION_SWITCH}=1`);
    expect(chat).toContain('Markdown tables');
    expect(chat).not.toContain('Fence tags: svg');
    expect(chat).not.toContain('一定要落成对应的图表');
    expect(chat).toContain('信息价值优先原则');
    expect(CORE_INFORMATION_VALUE_PRINCIPLE).not.toContain('```chart');
    expect(CORE_INFORMATION_VALUE_PRINCIPLE).not.toContain('mermaid');
    expect(CORE_VISUAL_POINTER.length).toBeLessThan(VISUAL_BLOCK_POINTER.length);
    expect(INFORMATION_VALUE_PRINCIPLE).toContain('```chart');

    const chart = prompt('gui', '把这些数据做成柱状图');
    expect(chart).not.toContain('Supported types:'); // chart DSL 不随附
    expect(chart).not.toContain('A JSON payload');
    const map = prompt('gui', '给我一条西安到上海的骑行路线');
    expect(map).not.toContain('A MAP IS NEVER SVG');
    const dest = prompt('gui', '把这张架构图放进 docs/README 长期维护');
    expect(dest).not.toContain('DOUBLE DELIVERY');
    expect(dest).not.toContain('presentation_guide form:"routing"');
  });

  it('default CLI and channel prompts drop rich diagram instructions', () => {
    expect(buildCliCapabilities()).toBe('');
    const cli = prompt('cli', '这个函数是干什么的？');
    expect(cli).not.toContain('Diagram rendering:');
    expect(cli).not.toContain('mermaid graph/flowchart');
    const channel = assembler.buildSystemPrompt({ surface: 'channel', capabilities: '' });
    expect(channel).not.toContain('tagged mermaid (graph/flowchart');
  });

  it('rich pack on restores the full pointer, DSL injection and CLI capability', () => {
    process.env[RICH_PRESENTATION_SWITCH] = '1';
    expect(buildCliCapabilities()).toContain('Diagram rendering:');
    const chat = prompt('gui', '这个函数是干什么的？');
    expect(chat).toContain('Fence tags: svg');
    expect(chat).not.toContain('Rich presentation pack is OFF');
    expect(prompt('gui', '把这些数据做成柱状图')).toContain('Supported types:');
    expect(prompt('gui', '给我一条西安到上海的骑行路线')).toContain('A MAP IS NEVER SVG');
    expect(prompt('gui', '画一张架构示意图')).toContain('A PAINT BLOCK IS NEVER SVG');
    expect(prompt('gui', '把这张图放进 README 长期维护')).toContain('DOUBLE DELIVERY');
    const channel = assembler.buildSystemPrompt({ surface: 'channel', capabilities: '' });
    expect(channel).toContain('tagged mermaid (graph/flowchart');
  });

  it('tool catalog keeps presentation_guide resident while shrinking its description to core + switch', () => {
    expect(CORE_TOOL_NAMES).toContain('presentation_guide');
    const def = BUILT_IN_TOOL_DEFS.find((d) => d.name === 'presentation_guide');
    expect(def).toBeDefined();
    expect(def!.description).toContain('Core cards: table, image, fold, image_gen, ascii');
    expect(def!.description).toContain(`${RICH_PRESENTATION_SWITCH}=1`);
    expect(def!.description).not.toContain('mermaid/puml diagrams, chart data visuals, map, svg & paint illustrations');
  });

  it('pack manifest lists the externalized rich capabilities including Lottie and WebP', () => {
    expect(PRESENTATION_PACKS[0]?.switch).toBe(RICH_PRESENTATION_SWITCH);
    expect(RICH_PRESENTATION_CAPABILITIES).toContain('lottie-animation-preview');
    expect(RICH_PRESENTATION_CAPABILITIES).toContain('webp-inline-preview');
    expect(RICH_PRESENTATION_CAPABILITIES).toContain('chart-dsl');
    expect(RICH_PRESENTATION_CAPABILITIES).toContain('map-dsl');
    expect(RICH_PRESENTATION_CAPABILITIES).toContain('plantuml-diagrams');
    expect(RICH_PRESENTATION_CAPABILITIES).toContain('html-card');
  });
});
