// src/ui/__tests__/plan.test.ts
// Covers the pure helper that turns an approved plan into a system-prompt
// fragment. (The dialog controller itself is DOM-bound and exercised manually.)

import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createPlanCard, createRestoredPlanCard, dedupePlanAnnouncements, evaluatePlanContinuation, formatConfirmationPauseMessage, formatPlanForPrompt, formatPlanContinuation, formatPlanPauseMessage, matchPlanPhaseMarker, matchPlanProgressMarkers, matchPlanSubstepMarker, matchPlanSubstepMarkers } from '../plan';
import { expectNoDefaultParams } from '../../shared/__tests__/arityLock';
import { t } from '../../shared/i18n';
import type { Plan } from '../../coding-agent/types';
import { PlanProgressModel } from '../planProgress';

describe('evaluatePlanContinuation (engine continueGuard decision)', () => {
  const plan: Plan = {
    reasoning: 'complex',
    steps: [
      { id: '1', action: '搭建骨架', description: '建目录与入口', expectedOutcome: '骨架可用', substeps: [{ id: '1', action: '初始化', description: 'npm init', expectedOutcome: 'package.json' }] },
      { id: '2', action: '实现功能', description: '核心逻辑', expectedOutcome: '功能可用' },
    ],
  };

  it('nudges when plan stages remain and the model stopped with text', () => {
    const verdict = evaluatePlanContinuation({
      content: '第一阶段已经完成。',
      plan,
      snapshot: { currentPlan: 1, currentTodo: 1, status: 'active' },
      paused: false,
    });
    expect(typeof verdict).toBe('string');
    expect(verdict).toContain('NOT finished');
    expect(verdict).toContain('stage 1/2');
  });

  it('does not nudge on legitimate endings', () => {
    const base = { plan, paused: false };
    // Plan complete.
    expect(evaluatePlanContinuation({ ...base, content: 'done', snapshot: { currentPlan: 2, currentTodo: 1, status: 'complete' } })).toBe(false);
    // Last stage reached with its todos done.
    expect(evaluatePlanContinuation({ ...base, content: 'done', snapshot: { currentPlan: 2, currentTodo: 1, status: 'active' } })).toBe(false);
    // Paused flow (plan card waiting / assessment pending).
    expect(evaluatePlanContinuation({ ...base, content: 'done', snapshot: { currentPlan: 1, currentTodo: 1, status: 'active' }, paused: true })).toBe(false);
    // The model asked the user a question.
    expect(evaluatePlanContinuation({ ...base, content: '要不要加上音效？', snapshot: { currentPlan: 1, currentTodo: 1, status: 'active' } })).toBe(false);
    // 2026-11-18 设计先行退役：设计稿标记不再拦自动续跑——要不要停下来等
    // 用户确认，归模型自己的编排（提问句出口已覆盖）。
    expect(evaluatePlanContinuation({ ...base, content: '## 设计稿已就绪：design.html', snapshot: { currentPlan: 1, currentTodo: 1, status: 'active' } })).not.toBe(false);
    // No plan at all.
    expect(evaluatePlanContinuation({ ...base, plan: null, snapshot: null, content: 'x' })).toBe(false);
  });
});

function createProgressCard(plan: Plan): { handle: ReturnType<typeof createPlanCard>; progress: PlanProgressModel } {
  const progress = new PlanProgressModel(plan);
  return { handle: createPlanCard(plan, false, progress), progress };
}

describe('formatPlanForPrompt', () => {
  it('renders ordered steps into a prompt fragment', () => {
    const plan: Plan = {
      reasoning: 'complex task',
      steps: [
        { id: '1', action: 'Understand', description: 'Read relevant files.', expectedOutcome: 'Context' },
        { id: '2', action: 'Implement', description: 'Write the changes.', expectedOutcome: 'Working code' },
      ],
    };
    const out = formatPlanForPrompt(plan, false, false);
    const projectOut = formatPlanForPrompt(plan, true, false);
    expect(out).toContain('整体安排');
    expect(out).toContain('1. Understand: Read relevant files.');
    expect(out).toContain('2. Implement: Write the changes.');
    expect(out).toContain('Use this plan as a flexible guide');
    expect(out).toContain('show a Todo list only when it helps clarify the work');
    // 2026-09-26 拆仪式：提示词不再强制「复述请求/完整打印计划清单/Todo 清单」
    // ——计划卡就是那份清单，聊天里再抄一遍是用户点名的固定腔。
    expect(projectOut).not.toContain('top-level plan list');
    expect(projectOut).not.toContain('separate Todo list below the plan list');
    expect(projectOut).not.toContain('restate the user request');
    expect(projectOut).toContain('not a script to read back');
    expect(projectOut).toContain('todosRequired');
    expect(projectOut).toContain('machine-readable progress marks');
    expect(projectOut).toContain('do not dictate execution granularity');
    expect(projectOut).toContain('## 计划 n 已完成');
    expect(projectOut).toContain('plain language');
    expect(projectOut).toContain('strict stage protocol');
    // 期 3a：标记降级为「准而不要的辅助」，不再强制发出。第一锁=旧强制口吻消失，
    // 第二锁=放开后的免责话术在场（否则降级只是删掉约束，模型会误以为标记没用）。
    expect(projectOut).not.toContain('Do not call tools before that line');
    expect(projectOut).not.toContain('Do not start the next stage');
    expect(projectOut).toContain('skipping them is acceptable and never blocks the work');
    expect(projectOut).toContain('an accuracy aid rather than a precondition');
    expect(projectOut).toContain('never hold work back or refuse to proceed because a mark is missing');
    // 字面量/顺序约束零改动：解析器 matchPlanProgressMarkers 只认这些形态。
    expect(projectOut).toContain('The interface advances the Todo list only in numeric order');
    expect(projectOut).toContain('## 计划 n：<阶段名称>');
    expect(projectOut).toContain('### 子步骤 k 已完成');
    expect(projectOut).toContain('子步骤 k：<子步骤名称>');
    expect(projectOut).not.toContain('TWO INDEPENDENT progress lists');
    expect(projectOut).not.toContain('at most ONE Todo');
  });

  // 期 3b：阶段完成行周围的话必须是「交付了什么 + 怎么验的」，且失败直说。
  // 同时钉住两条纪律——不得读回阶段名、不得复用上一阶段的句子（防八股），
  // 以及控制行字面量本期零改动（期 3a 单独立项评审前不许动）。
  it('阶段完成要求实质交代：交付了什么、怎么验证的、失败怎么直说', () => {
    const plan: Plan = {
      reasoning: 'complex task',
      steps: [{ id: '1', action: 'Understand', description: 'Read relevant files.', expectedOutcome: 'Context' }],
    };
    const out = formatPlanForPrompt(plan, false, false);
    expect(out).toContain('say with your own words what this stage now delivers and how you verified it');
    expect(out).toContain('the check you actually ran and what it reported');
    expect(out).toContain('say that plainly in the same breath');
    expect(out).toContain('a stage is not done because you tried');
    expect(out).toContain('do not read the stage name back');
    expect(out).toContain('do not reuse the sentence you wrote for the previous stage');
    // 防八股：本期只规定实质，不给可原样复用的收尾模板。
    expect(out).not.toMatch(/say (exactly|verbatim)[: ]/i);
    expect(out).not.toMatch(/##\s*(完成总结|完成报告)/);
  });

  it('控制行字面量与顺序约束不随措辞改动而漂移（期 3a 只降级强度，不动解析）', () => {
    const plan: Plan = {
      reasoning: 'complex task',
      steps: [{ id: '1', action: 'Understand', description: 'Read relevant files.', expectedOutcome: 'Context' }],
    };
    const out = formatPlanForPrompt(plan, false, false);
    expect(out).toContain('## 计划 n：<阶段名称>');
    expect(out).toContain('## 计划 n 已完成');
    expect(out).toContain('### 子步骤 k：<子步骤名称>');
    expect(out).toContain('### 子步骤 k 已完成');
    expect(out).toContain('The interface advances the Todo list only in numeric order');
  });

  it('approved plans start executing immediately instead of pausing for a go-ahead', () => {
    const plan: Plan = {
      reasoning: 'complex',
      steps: [{ id: '1', action: '调研', description: '读文件', expectedOutcome: '范围清楚' }],
    };
    const approved = formatPlanForPrompt(plan, true, true);
    const pending = formatPlanForPrompt(plan, true, false);
    // 已批准（确认卡上点了“按计划执行”）：第一轮必须立即执行第一个 Todo，
    // 不能再要求“等用户下一条消息才开工”——否则模型第一轮不调用工具，
    // 引擎会空转完成，界面直接从计划跳到交付测试。
    expect(approved).toContain('already approved this plan, so start executing immediately');
    expect(approved).toContain('begin the most appropriate next action with real tool calls');
    expect(approved).not.toContain('show the complete top-level plan list');
    expect(approved).toContain('never re-print the full plan list in prose');
    expect(approved).not.toContain('at most ONE Todo');
    expect(approved).not.toContain('Never batch');
    // 未批准（自动检测复杂任务）：保留“计划就绪 → 等待用户回复开工”的安全暂停点，
    // 但不再把之后的执行粒度写死成一个 Todo。
    expect(pending).toContain('this first planning response is a pause point');
    expect(pending).toContain('Only after the user sends the next message may you begin execution');
  });

describe('dedupePlanAnnouncements', () => {
  it('collapses consecutive repeats of the same announcement line', () => {
    const input = '## 计划 5：交付验证与质量修复\n## 计划 5：交付验证与质量修复\n## 计划 5：交付验证与质量修复\n接下来重跑机械检查。';
    const out = dedupePlanAnnouncements(input);
    expect(out).toBe('## 计划 5：交付验证与质量修复\n接下来重跑机械检查。');
  });

  it('keeps different announcement lines and non-consecutive repeats', () => {
    const input = '## 计划 1：搭建骨架\n## 计划 2：实现核心\n## 计划 1：搭建骨架';
    expect(dedupePlanAnnouncements(input)).toBe(input);
  });

  it('never folds plain repeated body copy or code lines', () => {
    const code = '```shell\nps aux\nps aux\n```';
    expect(dedupePlanAnnouncements(code)).toBe(code);
    const prose = '计划 计划 计划——正文里的重复不是协议行';
    expect(dedupePlanAnnouncements(prose)).toBe(prose);
  });

  it('collapses repeated substep control lines too', () => {
    const input = '### 子步骤 2：接入数据层\n### 子步骤 2：接入数据层\n开始工作';
    expect(dedupePlanAnnouncements(input)).toBe('### 子步骤 2：接入数据层\n开始工作');
  });

  it('handles empty input', () => {
    expect(dedupePlanAnnouncements('')).toBe('');
  });
});

  it('keeps first-turn planning separate from later continuation context', () => {
    const plan: Plan = {
      reasoning: 'complex',
      steps: [{ id: '1', action: '需求深挖', description: '先确认范围', expectedOutcome: '范围清楚', substeps: [{ id: '1', action: '确认用户画像', description: '明确对象', expectedOutcome: '画像明确' }] }],
    };
    const pause = formatPlanPauseMessage(plan);
    const continuation = formatPlanContinuation(plan, 1, 1, false);
    expect(pause).toContain('安排先放这儿');
    // 高风险停在执行前等确认时用另一条：它不复述判断（那是评估卡的事），
    // 只回答两件事——动过东西没有，以及现在能拿什么回。
    const confirmationPause = formatConfirmationPauseMessage(plan);
    expect(confirmationPause).toContain('什么都还没动');
    expect(confirmationPause).toContain('说一声确认');
    expect(confirmationPause).toContain('需求深挖');
    expect(confirmationPause).not.toContain('□ 1.');
    expect(pause).toContain('□ 1. 确认用户画像');
    expect(continuation).toContain('<plan_continuation>');
    expect(continuation).toContain('当前阶段 Todos');
    expect(continuation).toContain('根据实际依赖选择下一步工作');
    // 续跑回合必须同样指示模型发出 `## 计划 n：` / `## 计划 n 已完成` 标记，
    // 否则执行期聊天计划卡会停在第一步（只有首轮 formatPlanForPrompt 有该指令）。
    expect(continuation).toContain('## 计划 n：');
    expect(continuation).toContain('## 计划 n 已完成');
    // 期 3a 双锁：续跑框架同样不再把标记当执行前置条件，但控制行字面量与
    // 「同一计划只标一次」的去重纪律一字不动。
    expect(continuation).not.toContain('开始行没写就不要执行，完成行没写就不要进入下一计划');
    expect(continuation).toContain('不发也照样往下干');
    expect(continuation).toContain('不要因为漏了标记就停下或重头再来');
    expect(continuation).toContain('同一计划只标记一次开始、一次完成');
    expect(continuation).toContain('### 子步骤 k 已完成');
  });
});

// footgun 回归锁：plan 格式化函数的场景开关都不能有默认值。approved 曾经默认
// false，新的批准执行调用点忘传就会静默滑回「等用户下一条消息才开工」的规划
// 暂停；projectBuild 忘传则让构建任务丢掉交付验证段。JS 的 Function.length 只
// 数「首个默认参数之前」的形参，所以 length 等于形参总数就是「每个形参都必须
// 显式给」的运行时证据——谁把默认值加回来，length 掉下来，这条立刻红。
describe('plan 格式化函数的默认值回归锁', () => {
  it('formatPlanForPrompt / formatPlanContinuation 都无默认形参', () => {
    expectNoDefaultParams([
      ['formatPlanForPrompt（projectBuild + approved 场景必填）', 3, formatPlanForPrompt],
      ['formatPlanContinuation（projectBuild 场景必填）', 4, formatPlanContinuation],
    ]);
  });
});

describe('matchPlanPhaseMarker', () => {
  it('matches Chinese phase markers at line start', () => {
    expect(matchPlanPhaseMarker('## 阶段 2/4')).toBe(2);
    expect(matchPlanPhaseMarker('步骤 1/3\n开始工作')).toBe(1);
    expect(matchPlanPhaseMarker('\n阶段 3/4 完成')).toBe(3);
  });

  it('matches English step/phase markers', () => {
    expect(matchPlanPhaseMarker('## Step 3 of 5')).toBe(3);
    expect(matchPlanPhaseMarker('## Step 2/4')).toBe(2);
    expect(matchPlanPhaseMarker('> Phase 4/6')).toBe(4);
  });

  it('returns the highest phase mentioned in a chunk', () => {
    expect(matchPlanPhaseMarker('## 阶段 1/4 调研\n## 阶段 2/4 实现')).toBe(2);
  });

  it('matches humanized 第 n 步 step headings', () => {
    expect(matchPlanPhaseMarker('## 第 1 步：搭建大屏页面骨架')).toBe(1);
    expect(matchPlanPhaseMarker('## 第 2 步：接入数据层\n开始工作')).toBe(2);
    expect(matchPlanPhaseMarker('\n第 3 步：联调接口')).toBe(3);
    // Mid-line mentions stay ignored.
    expect(matchPlanPhaseMarker('按第 2 步的说法来')).toBe(null);
  });

  it('matches only explicit substep markers and ignores ordinary numbered prose', () => {
    expect(matchPlanSubstepMarker('### 子步骤 1/3：读取文件')).toBe(1);
    expect(matchPlanSubstepMarker('## 子步骤 2/3：开始改动')).toBe(2);
    expect(matchPlanSubstepMarker('(2) 示例说明')).toBe(null);
    expect(matchPlanSubstepMarker('普通文本')).toBe(null);
  });

  it('ignores mid-line mentions and plain text', () => {
    expect(matchPlanPhaseMarker('请按阶段 1/4 执行')).toBe(null);
    expect(matchPlanPhaseMarker('README 里写了一个"阶段 1/4"的示例')).toBe(null);
    expect(matchPlanPhaseMarker('普通文本')).toBe(null);
  });
});

describe('delivery pipeline replaces the old quality-gate checklist card', () => {
  it('keeps plan.ts free of the removed gate card implementation', () => {
    const src = readFileSync(new URL('../plan.ts', import.meta.url), 'utf8');
    expect(src.indexOf('createQualityGateCard')).toBe(-1);
    expect(src.indexOf('quality-gate-live')).toBe(-1);
    expect(src.indexOf('quality-gate-evidence')).toBe(-1);
  });
});

describe('right-sidebar command history layout', () => {
  it('keeps command rows readable inside their own scroll window', () => {
    const html = readFileSync(new URL('../../../index.html', import.meta.url), 'utf8');
    const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
    expect(html).toContain('id="stat-turns"');
    expect(html).toContain('class="stats-list-section stats-command-section"');
    expect(html).toContain('class="stats-list-section stats-write-section"');
    expect(html).toContain('id="stat-search-list" class="stats-list" role="region" data-i18n-aria-label="stats.searches" aria-label="搜索历史" aria-live="polite" tabindex="0"');
    expect(html).toContain('id="stat-write-list" class="stats-list" role="region" data-i18n-aria-label="stats.fileWrites" aria-label="文件写入" aria-live="polite" tabindex="0"');
    expect(html).toContain('id="stat-cmd-list" class="stats-list" role="region" data-i18n-aria-label="stats.commands" aria-label="命令执行" aria-live="polite" tabindex="0"');
    expect(html).toContain('id="stat-read-list" class="stats-list" role="region" data-i18n-aria-label="stats.fileReads" aria-label="文件读取" aria-live="polite" tabindex="0"');
    expect(css).toContain('.stats-turns {');
    expect(css).toContain('#stat-write-list {');
    expect(css).toContain('#context-panel #stat-search-list {');
    expect(css).toContain('max-height: min(28vh, 220px);');
    expect(css).toContain('#context-panel #stat-search-list::-webkit-scrollbar-thumb');
    expect(css).toContain('#context-panel #stat-search-list .stats-list-item {');
    expect(css).toContain('#context-panel #stat-write-list {');
    expect(css).toContain('max-height: min(28vh, 260px);');
    expect(css).toContain('#context-panel #stat-write-list::-webkit-scrollbar-thumb');
    expect(css).toContain('#context-panel #stat-write-list .stats-file-group {');
    expect(css).toContain('flex: 0 0 auto;');
    expect(css).toContain('min-height: 54px;');
    expect(css).toContain('#stat-read-list {');
    expect(css).toContain('max-height: min(32vh, 300px);');
    expect(css).toContain('#context-panel #stat-read-list::-webkit-scrollbar-thumb');
    expect(css).toContain('#context-panel #stat-read-list .stats-list-item {');
    expect(css).toContain('white-space: normal;');
    expect(css).toContain('#stat-cmd-list {');
    expect(css).toContain('max-height: min(38vh, 360px);');
    expect(css).toContain('scrollbar-gutter: stable;');
    expect(css).toContain('#stat-cmd-list .stats-list-item {');
    expect(css).toContain('padding-top: var(--sp-34);');
    expect(css).toContain('min-height: 42px;');
    expect(css).toContain('gap: var(--sp-8);');
    expect(css).toContain('overflow-wrap: anywhere;');
    expect(css).toContain('#context-panel #stat-cmd-list::-webkit-scrollbar-thumb');
    // Hover-revealed copy button on each command row.
    expect(css).toContain('#context-panel #stat-cmd-list .stats-cmd-copy');
    expect(css).toContain('top: 6px;');
    expect(css).toContain('right: 6px;');
    expect(css).toContain('transform: none;');
    expect(css).toContain('outline: 2px solid color-mix(in srgb, var(--term-accent) 65%, transparent);');
    expect(css).toContain('.stats-list-item:hover .stats-cmd-copy');
    expect(css).toContain('opacity: 1;');
  });
});

describe('nested execution plan progression', () => {
  it('requires explicit sequential substeps before a verification can complete a plan', () => {
    const oldDocument = (globalThis as any).document;
    const fakeDocument = {
      createElement: (tag: string) => {
        const children: any[] = [];
        const classes = new Set<string>();
        const element: any = {
          tagName: tag.toUpperCase(),
          children,
          childNodes: children,
          className: '',
          classList: {
            add: (...names: string[]) => names.forEach((name) => classes.add(name)),
            remove: (...names: string[]) => names.forEach((name) => classes.delete(name)),
            contains: (name: string) => classes.has(name),
          },
          append: (...items: any[]) => items.forEach((item) => children.push(item)),
          appendChild: (item: any) => { children.push(item); return item; },
          querySelector: () => null,
          setAttribute: () => {},
          textContent: '',
          isConnected: true,
        };
        return element;
      },
    };
    (globalThis as any).document = fakeDocument;
    try {
      const plan: Plan = {
        reasoning: 'nested',
        steps: [
          { id: '1', action: '计划一', description: '先做第一部分', expectedOutcome: '完成一', todosRequired: true, substeps: [
            { id: '1', action: '小步骤一', description: '读取', expectedOutcome: '已读' },
            { id: '2', action: '小步骤二', description: '修改', expectedOutcome: '已改' },
            { id: '3', action: '小步骤三', description: '检查', expectedOutcome: '已查' },
          ] },
          { id: '2', action: '计划二', description: '再做第二部分', expectedOutcome: '完成二', todosRequired: true, substeps: [
            { id: '1', action: '小步骤甲', description: '接入', expectedOutcome: '已接入' },
          ] },
        ],
      };
      const { handle, progress } = createProgressCard(plan);
      expect(progress.getSnapshot().currentPlan).toBe(1);
      expect(progress.getSnapshot().currentTodo).toBe(1);
      expect(progress.canCompleteCurrentTodos()).toBe(false);
      progress.dispatch({ type: 'phaseStarted', planNumber: 3 });
      expect(progress.getSnapshot().currentPlan).toBe(1);
      progress.dispatch({ type: 'phaseStarted', planNumber: 2 });
      expect(progress.getSnapshot().currentPlan).toBe(1);
      progress.dispatch({ type: 'todoStarted', todoNumber: 3 });
      expect(progress.getSnapshot().currentTodo).toBe(1);
      progress.dispatch({ type: 'todoStarted', todoNumber: 1 });
      expect(progress.getSnapshot().currentTodo).toBe(1);
      progress.dispatch({ type: 'todoCompleted', todoNumber: 1 });
      expect(progress.getSnapshot().currentTodo).toBe(2);
      progress.dispatch({ type: 'todoStarted', todoNumber: 2 });
      progress.dispatch({ type: 'todoCompleted', todoNumber: 2 });
      expect(progress.getSnapshot().currentTodo).toBe(3);
      progress.dispatch({ type: 'todoStarted', todoNumber: 3 });
      progress.dispatch({ type: 'todoCompleted', todoNumber: 3 });
      expect(progress.getSnapshot().currentTodo).toBe(4);
      expect(progress.canCompleteCurrentTodos()).toBe(true);
      progress.dispatch({ type: 'todosCompleted' });
      progress.dispatch({ type: 'phaseStarted', planNumber: 2 });
      expect(progress.getSnapshot().currentPlan).toBe(2);
    } finally {
      if (oldDocument === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = oldDocument;
    }
  });

  it('completes the card from the LAST plan\'s own completion marker (total + 1)', () => {
    const oldDocument = (globalThis as any).document;
    const fakeDocument = {
      createElement: (tag: string) => {
        const children: any[] = [];
        const classes = new Set<string>();
        return {
          tagName: tag.toUpperCase(), children, childNodes: children, className: '', dataset: {},
          classList: { add: (...names: string[]) => names.forEach((name) => classes.add(name)), remove: (...names: string[]) => names.forEach((name) => classes.delete(name)), contains: (name: string) => classes.has(name) },
          append: (...items: any[]) => items.forEach((item) => children.push(item)), appendChild: (item: any) => { children.push(item); return item; },
          querySelector: () => null, setAttribute: () => {}, textContent: '', isConnected: true,
        } as any;
      },
    };
    (globalThis as any).document = fakeDocument;
    try {
      const { handle, progress } = createProgressCard({ reasoning: 'last', steps: [
        { id: '1', action: '一', description: '一', expectedOutcome: '一', todosRequired: false },
        { id: '2', action: '二', description: '二', expectedOutcome: '二', todosRequired: true, substeps: [
          { id: '1', action: '二·一', description: '', expectedOutcome: '' },
        ] },
      ] });
      // Plan 1 is atomic: its own completion marker advances to plan 2.
      progress.dispatch({ type: 'phaseStarted', planNumber: 2 });
      expect(progress.getSnapshot().currentPlan).toBe(2);
      // The last plan's substep is never explicitly reported as done — the
      // model just emits `## 计划 2 已完成`. finishPlan force-completes the
      // substeps, then updatePlanCardPhase(3) must reach total + 1 (the
      // completed state) instead of being clamped to total.
      progress.dispatch({ type: 'todosCompleted', force: true });
      expect(progress.getSnapshot().currentTodo).toBe(2);
      expect(progress.canCompleteCurrentTodos()).toBe(true);
      progress.dispatch({ type: 'phaseStarted', planNumber: 3 });
      expect(progress.getSnapshot().currentPlan).toBe(3);
      expect(progress.getSnapshot().currentPlan).toBe(handle.plan.steps.length + 1);
      // Every top-level row is done like finalizePlanCard.
      handle.stepEls.forEach((el) => expect(el.classList.contains('done')).toBe(true));
      expect(handle.checkEls[0].textContent).toBe('✓');
      expect(handle.checkEls[1].textContent).toBe('✓');
    } finally {
      if (oldDocument === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = oldDocument;
    }
  });

  it('force-completes substeps even when they were never explicitly entered', () => {
    const oldDocument = (globalThis as any).document;
    const fakeDocument = {
      createElement: (tag: string) => {
        const children: any[] = [];
        const classes = new Set<string>();
        return {
          tagName: tag.toUpperCase(), children, childNodes: children, className: '', dataset: {},
          classList: { add: (...names: string[]) => names.forEach((name) => classes.add(name)), remove: (...names: string[]) => names.forEach((name) => classes.delete(name)), contains: (name: string) => classes.has(name) },
          append: (...items: any[]) => items.forEach((item) => children.push(item)), appendChild: (item: any) => { children.push(item); return item; },
          querySelector: () => null, setAttribute: () => {}, textContent: '', isConnected: true,
        } as any;
      },
    };
    (globalThis as any).document = fakeDocument;
    try {
      const { handle, progress } = createProgressCard({ reasoning: 'force', steps: [
        { id: '1', action: '一', description: '', expectedOutcome: '', todosRequired: true, substeps: [
          { id: '1', action: '子一', description: '', expectedOutcome: '' },
          { id: '2', action: '子二', description: '', expectedOutcome: '' },
        ] },
      ] });
      // Nothing was ever started: the guarded call is a no-op, the forced one
      // completes every substep and moves the cursor past the last one.
      progress.dispatch({ type: 'todosCompleted' });
      expect(progress.getSnapshot().currentTodo).toBe(1);
      progress.dispatch({ type: 'todosCompleted', force: true });
      expect(progress.getSnapshot().currentTodo).toBe(3);
      expect(progress.canCompleteCurrentTodos()).toBe(true);
      handle.substepEls[0].forEach((row) => expect(row.classList.contains('done')).toBe(true));
    } finally {
      if (oldDocument === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = oldDocument;
    }
  });

  it('supports optional Todos for atomic plans and explicit Todo completion markers', () => {
    const oldDocument = (globalThis as any).document;
    const fakeDocument = {
      createElement: (tag: string) => {
        const children: any[] = [];
        const classes = new Set<string>();
        return {
          tagName: tag.toUpperCase(), children, childNodes: children, className: '', dataset: {},
          classList: { add: (...names: string[]) => names.forEach((name) => classes.add(name)), remove: (...names: string[]) => names.forEach((name) => classes.delete(name)), contains: (name: string) => classes.has(name) },
          append: (...items: any[]) => items.forEach((item) => children.push(item)), appendChild: (item: any) => { children.push(item); return item; },
          querySelector: () => null, setAttribute: () => {}, textContent: '', isConnected: true,
        } as any;
      },
    };
    (globalThis as any).document = fakeDocument;
    try {
      const { handle, progress } = createProgressCard({ reasoning: 'mixed', steps: [
        { id: '1', action: '原子改动', description: '一次完成', expectedOutcome: '完成', todosRequired: false },
        { id: '2', action: '复杂改动', description: '拆开执行', expectedOutcome: '完成', todosRequired: true, substeps: [
          { id: '1', action: '第一项', description: '做一', expectedOutcome: '完成一' },
          { id: '2', action: '第二项', description: '做二', expectedOutcome: '完成二' },
        ] },
      ] });
      expect(progress.getSnapshot().plan.steps[progress.getSnapshot().currentPlan - 1]?.todosRequired !== false).toBe(false);
      expect(progress.canCompleteCurrentTodos()).toBe(true);
      progress.dispatch({ type: 'phaseStarted', planNumber: 2 });
      expect(progress.getSnapshot().currentPlan).toBe(2);
      expect(progress.getSnapshot().plan.steps[progress.getSnapshot().currentPlan - 1]?.todosRequired !== false).toBe(true);
      progress.dispatch({ type: 'todoStarted', todoNumber: 1 });
      progress.dispatch({ type: 'todoCompleted', todoNumber: 1 });
      expect(handle.substepEls[1][0].classList.contains('done')).toBe(true);
      expect(handle.substepNumEls[1][0].textContent).toBe('(1)');
      expect(srcForPlanPresentation()).toContain('plan-progress-substep-check');
      expect(handle.substepEls[1][1].classList.contains('active')).toBe(true);
      expect(progress.getSnapshot().currentTodo).toBe(2);
      progress.dispatch({ type: 'todoCompleted', todoNumber: 2 });
      expect(progress.getSnapshot().currentTodo).toBe(3);
      expect(progress.canCompleteCurrentTodos()).toBe(true);
    } finally {
      if (oldDocument === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = oldDocument;
    }
    const markers = matchPlanProgressMarkers('## 计划 1：准备\n### 子步骤 1/2：第一项\n### 子步骤 1/2 已完成\n## 计划 1 已完成');
    const markerKinds = markers.map(({ kind, number }) => ({ kind, number }));
    expect(markerKinds).toContainEqual({ kind: 'phase', number: 1 });
    expect(markerKinds).toContainEqual({ kind: 'substepDone', number: 1 });
    expect(markerKinds).toContainEqual({ kind: 'phaseDone', number: 1 });
  });

  it('does not let verification text or ordinary numbering act as substep progress', () => {
    expect(matchPlanSubstepMarker('验证通过，进入下一步')).toBe(null);
    expect(matchPlanSubstepMarker('1. 读取文件\\n2. 修改文件')).toBe(null);
    expect(matchPlanSubstepMarker('### 子步骤 3/3：检查')).toBe(3);
    expect(matchPlanSubstepMarkers('### 子步骤 1/3：读取\n### 子步骤 2/3：修改\n### 子步骤 3/3：检查')).toEqual([1, 2, 3]);
  });
});

describe('live execution plan presentation', () => {
  it('renders two sibling plain-language lists instead of a nested card tree', () => {
    const src = readFileSync(new URL('../plan.ts', import.meta.url), 'utf8');
    const css = readFileSync(new URL('../plain-text-plan.css', import.meta.url), 'utf8');
    expect(src).toContain('接下来的安排：');
    expect(src).toContain('先从「${firstAction}」开始：');
    expect(src).toContain('plan-progress-text-plan');
    expect(src).toContain('plan-progress-text-todos');
    expect(src).toContain('el.appendChild(card)');
    expect(src).toContain('for (const todoList of todoLists) el.appendChild(todoList);');
    expect(src).toContain("plan-text-progress-row");
    expect(src).toContain('plan-progress-todo-hidden');
    expect(css).toContain('.plan-text-progress-row {');
    expect(css).not.toMatch(/^\.plan-progress-row\s*\{/m);
    expect(src).not.toContain('nested.appendChild(subRow)');
    expect(css).toContain('background: transparent;');
    expect(css).toContain('border: 0;');
    expect(css).toContain('.plan-progress-todo-title');
    expect(css).toContain('.plan-progress-todo-hidden');
    expect(css).toContain('text-decoration: line-through');
  });
});

function srcForPlanPresentation(): string {
  return readFileSync(new URL('../plan.ts', import.meta.url), 'utf8');
}

describe('completed plan step presentation', () => {
  it('keeps progress cursors out of the card rendering handle', () => {
    const src = readFileSync(new URL('../plan.ts', import.meta.url), 'utf8');
    const start = src.indexOf('export interface PlanCardHandle');
    const end = src.indexOf('// Refining-badge', start);
    const contract = src.slice(start, end);
    expect(contract).not.toContain('progressSource');
    expect(contract).not.toContain('progressUnsubscribe');
    expect(contract).not.toContain('currentPlan');
    expect(contract).not.toContain('currentTodo');
    expect(contract).not.toContain('currentSubstep');
    expect(contract).not.toContain('substepStarted');
    expect(contract).not.toContain('currentTodosRequired');
  });

  it('uses the done state and strike-through styling for completed step text', () => {
    const src = readFileSync(new URL('../plan.ts', import.meta.url), 'utf8');
    const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
    const plainCss = readFileSync(new URL('../plain-text-plan.css', import.meta.url), 'utf8');
    expect(src).toContain("el.classList.add('done')");
    expect(src).toContain('renderPlanCardProgress');
    expect(src).not.toContain('export function updatePlanCardPhase');
    expect(src).not.toContain('export function completePlanCardSubsteps');
    expect(css).toContain('.plan-progress-step.done .plan-progress-step-action');
    expect(css).toContain('text-decoration: line-through');
    expect(css).toContain('.plan-progress-step-check');
    expect(plainCss).toContain('.plan-progress-steps > .plan-progress-step');
    expect(plainCss).toContain('.plan-progress-substep-check');
    expect(src).toContain("h.checkEls[i].textContent = '✓'");
    expect(src).toContain('row.append(check, num, body)');
    expect(src).not.toContain("h.numEls[i].textContent = '✓'");
  });

  it('finalizes every plan step through the same done-state path', () => {
    const src = readFileSync(new URL('../plan.ts', import.meta.url), 'utf8');
    expect(src).toContain('source: PlanProgressModel');
    expect(src).not.toContain('PlanCardSnapshot');
    expect(src).toContain("if (checks[i]) checks[i]!.textContent = '✓'");
  });
});

describe('createRestoredPlanCard (session restore)', () => {
  function installFakeDocument(): () => void {
    const previous = (globalThis as any).document;
    (globalThis as any).document = {
      createElement: (tag: string) => {
        const children: any[] = [];
        const classes = new Set<string>();
        const element: any = {
          tagName: tag.toUpperCase(),
          children,
          childNodes: children,
          className: '',
          dataset: {},
          isConnected: true,
          classList: {
            add: (...names: string[]) => names.forEach((name) => classes.add(name)),
            remove: (...names: string[]) => names.forEach((name) => classes.delete(name)),
            contains: (name: string) => classes.has(name),
          },
          append: (...items: any[]) => items.forEach((item) => children.push(item)),
          appendChild: (item: any) => { children.push(item); return item; },
          querySelector: () => null,
          setAttribute: () => {},
          textContent: '',
        };
        return element;
      },
    };
    return () => { (globalThis as any).document = previous; };
  }

  const plan: Plan = {
    reasoning: 'r',
    steps: [
      { id: '1', action: '计划一', description: 'd', expectedOutcome: 'o', todosRequired: true, substeps: [
        { id: '1', action: '小步骤一', description: 'd', expectedOutcome: 'o' },
        { id: '2', action: '小步骤二', description: 'd', expectedOutcome: 'o' },
      ] },
      { id: '2', action: '计划二', description: 'd', expectedOutcome: 'o' },
    ],
  };

  it('rebuilds the card with its saved top-level progress', () => {
    const restore = installFakeDocument();
    try {
      const card = createRestoredPlanCard(new PlanProgressModel(plan, 'active', 2, 1));
      expect(card.plan).toBe(plan);
      expect(card.plan.steps.length).toBe(2);
      expect(card.stepEls[0].classList.contains('done')).toBe(true);
      expect(card.stepEls[1].classList.contains('active')).toBe(true);
    } finally {
      restore();
    }
  });

  it('restores an advanced substep cursor inside the active plan', () => {
    const restore = installFakeDocument();
    try {
      const card = createRestoredPlanCard(new PlanProgressModel(plan, 'active', 1, 2));
      expect(card.plan.steps.length).toBe(2);
      expect(card.substepEls[0][0].classList.contains('done')).toBe(true);
      expect(card.substepEls[0][1].classList.contains('active')).toBe(true);
    } finally {
      restore();
    }
  });

  it('re-renders a completed snapshot with every step checked off', () => {
    const restore = installFakeDocument();
    try {
      const card = createRestoredPlanCard(new PlanProgressModel(plan, 'complete', 3, 3));
      expect(card.plan.steps.length).toBe(2);
      expect(card.stepEls.every((el) => el.classList.contains('done'))).toBe(true);
      expect(card.checkEls.every((el) => el.textContent === '✓')).toBe(true);
      expect(card.substepEls[0].every((el) => el.classList.contains('done'))).toBe(true);
    } finally {
      restore();
    }
  });
});

describe('plan refining badge (3s hint rotation)', () => {
  it('rotates the hint every 3 seconds and self-cleans when the badge leaves the DOM', () => {
    const src = readFileSync(new URL('../plan.ts', import.meta.url), 'utf8');
    // P2-4 后轮换跑在共享心跳上（startHeartbeat），不再有独立 setInterval；
    // 锁改为：3s 周期 + isConnected 自清理 + cancel 进 refiningTimers。
    expect(src).toMatch(/startHeartbeat\(3000, tick\)/);
    expect(src).toMatch(/!badge\.isConnected/);
    expect(src).toMatch(/refiningTimers\.set\(badge, cancel\)/);
  });

  it('provides localized rotating hints', () => {
    for (const key of ['plan.refining.files', 'plan.refining.analyzing', 'plan.refining.planning'] as const) {
      const text = t(key);
      expect(text).not.toBe(key);
      expect(text.length).toBeGreaterThan(4);
    }
  });
});

describe('plan auto-continue badge', () => {
  function installFakeDocument(): () => void {
    const previous = (globalThis as any).document;
    (globalThis as any).document = {
      createElement: (tag: string) => {
        const children: any[] = [];
        const classes = new Set<string>();
        const element: any = {
          tagName: tag.toUpperCase(),
          children,
          childNodes: children,
          className: '',
          dataset: {},
          isConnected: true,
          hidden: false,
          classList: {
            add: (...names: string[]) => names.forEach((name) => classes.add(name)),
            remove: (...names: string[]) => names.forEach((name) => classes.delete(name)),
            contains: (name: string) => classes.has(name),
          },
          append: (...items: any[]) => items.forEach((item) => children.push(item)),
          appendChild: (item: any) => { children.push(item); return item; },
          querySelector: () => null,
          setAttribute: () => {},
          textContent: '',
        };
        return element;
      },
    };
    return () => { (globalThis as any).document = previous; };
  }

  const plan: Plan = {
    reasoning: 'r',
    steps: [
      { id: '1', action: '计划一', description: 'd', expectedOutcome: 'o' },
      { id: '2', action: '计划二', description: 'd', expectedOutcome: 'o' },
    ],
  };

  it('starts hidden and shows the round/max text on setAutoContinue', () => {
    const restore = installFakeDocument();
    try {
      const card = createPlanCard(plan, false, new PlanProgressModel(plan));
      expect(card.autoContinueState).toBeNull();
      expect(card.autoContinueEl.hidden).toBe(true);
      card.setAutoContinue(2, 8);
      expect(card.autoContinueState).toEqual({ round: 2, max: 8 });
      expect(card.autoContinueEl.hidden).toBe(false);
      expect(card.autoContinueEl.textContent).toBe(`${t('plan.autoContinue.badge')} 2/8`);
    } finally {
      restore();
    }
  });

  it('clearAutoContinue hides the badge and resets the state', () => {
    const restore = installFakeDocument();
    try {
      const card = createPlanCard(plan, false, new PlanProgressModel(plan));
      card.setAutoContinue(1, 8);
      card.clearAutoContinue();
      expect(card.autoContinueState).toBeNull();
      expect(card.autoContinueEl.hidden).toBe(true);
    } finally {
      restore();
    }
  });

  it('updatePlanCard swaps the badge element and re-applies the persisted state', () => {
    const restore = installFakeDocument();
    try {
      const card = createPlanCard(plan, false, new PlanProgressModel(plan));
      card.setAutoContinue(3, 8);
      const src = readFileSync(new URL('../plan.ts', import.meta.url), 'utf8');
      expect(src).toContain('h.autoContinueEl = fresh.autoContinueEl;');
      expect(src).toContain('h.setAutoContinue(h.autoContinueState.round, h.autoContinueState.max)');
    } finally {
      restore();
    }
  });

  it('chat.ts drives the badge on auto rounds and clears it on takeover', () => {
    const src = readFileSync(new URL('../chat.ts', import.meta.url), 'utf8');
    expect(src).toContain('this.activePlanCardHandle?.setAutoContinue(round, max);');
    expect(src).toContain('this.activePlanCardHandle?.clearAutoContinue();');
    expect(src).toContain('if (scheduled) this.activePlanCardHandle?.setAutoContinue(this.autoContinue.roundCount + 1, max);');
  });
});

describe('plan parallel marks (E2.3)', () => {
  const parallelPlan: Plan = {
    reasoning: 'fixture',
    steps: [
      { id: '1', action: '理解需求', description: '拆解目标', expectedOutcome: '一致' },
      { id: '2', action: '调研竞品', description: '搜集资料', expectedOutcome: '笔记', parallel: true },
      { id: '3', action: '调研技术方案', description: '搜索现状', expectedOutcome: '选型', parallel: true },
    ],
  };

  it('formats parallel steps with the ⫲ mark and the batching rule', () => {
    const out = formatPlanForPrompt(parallelPlan, false, true);
    expect(out).toContain('2. 调研竞品: 搜集资料 ⫲ ');
    expect(out).toContain('3. 调研技术方案: 搜索现状 ⫲ ');
    // 2026-11-16 bug3：去掉 read-only 限制——委派永远并发跑，写不同文件的
    // 委派（实现与测试）共享同批是这次修复要教的核心。
    expect(out).toContain('Steps marked ⫲ are mutually independent work');
    expect(out).toContain('Delegations always run concurrently at the runtime');
    expect(out).toContain('Keep emitting the stage markers in numeric order');
  });

  it('adds nothing for plans without parallel steps', () => {
    const plain: Plan = { reasoning: 'x', steps: [{ id: '1', action: 'a', description: 'b', expectedOutcome: 'c' }] };
    const out = formatPlanForPrompt(plain, false, true);
    expect(out).not.toContain('⫲');
  });

  it('renders a parallel badge on the plan card step row', () => {
    const oldDocument = (globalThis as any).document;
    const fakeDocument = {
      createElement: (tag: string) => {
        const children: any[] = [];
        const classes = new Set<string>();
        return {
          tagName: tag.toUpperCase(), children, childNodes: children, className: '', dataset: {},
          classList: { add: (...names: string[]) => names.forEach((name) => classes.add(name)), remove: (...names: string[]) => names.forEach((name) => classes.delete(name)), contains: (name: string) => classes.has(name) },
          append: (...items: any[]) => items.forEach((item) => children.push(item)), appendChild: (item: any) => { children.push(item); return item; },
          querySelector: () => null, setAttribute: () => {}, textContent: '', isConnected: true,
        } as any;
      },
    };
    (globalThis as any).document = fakeDocument;
    try {
      const { handle } = createProgressCard(parallelPlan);
      const badgeOf = (row: any): any => {
        const body = row.children.find((c: any) => c.className === 'plan-progress-step-body');
        return body?.children.find((c: any) => c.className === 'plan-progress-step-parallel') ?? null;
      };
      expect(badgeOf(handle.stepEls[0])).toBeNull();
      expect(badgeOf(handle.stepEls[1])?.textContent).toBe(t('plan.step.parallel', '⫲ 可并行'));
      expect(badgeOf(handle.stepEls[2])?.textContent).toBe(t('plan.step.parallel', '⫲ 可并行'));
    } finally {
      if (oldDocument === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = oldDocument;
    }
  });
});
