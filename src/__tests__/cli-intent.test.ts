// src/__tests__/cli-intent.test.ts
// Regression coverage for the CLI's proactive high-risk request path.

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { assessIntent } from '../coding-agent/Planner';
import { activeCharacterProfileId, setActiveCharacterProfile } from '../character';
import { defaultCliAutoApprove, resolveCharacterProfileId } from '../cliConfig';
import { formatCliIntentAssessment, resolveCliAutoApprove } from '../cliIntent';

const highRisk = assessIntent('用 rm -rf 清掉整个目录');
const deletionTask = assessIntent('删除整个项目');
// refactor/迁移词表已随 floor 退役（框架改革一期）：medium 档现在只有
// 任务级破坏词——「要求探针」的样本随之换成破坏词句。
const mediumRisk = assessIntent('把认证模块的旧实现清理掉');
const lowRisk = assessIntent('解释这个文件的作用');

describe('CLI proactive intent assessment', () => {
  it('prints a visible risk summary for a deletion task instead of silently treating it as ordinary work', () => {
    // 2026-11-01 分级：任务级删除走探查通道（medium），CLI 提示行照打但措辞
    // 变为「探查后直接动手」，不再出现 high risk / approval 字样。
    const output = formatCliIntentAssessment(deletionTask);
    expect(output).toContain('medium risk');
    expect(output).toContain('hard-to-reverse');
    expect(output).toContain(deletionTask.impact);
    expect(output).toContain(deletionTask.recommendation);
    expect(output).not.toContain('high risk');
  });

  it('空工作区不把任务级「删除」当成要探查的既有对象（2026-11-23 判例）', () => {
    const output = formatCliIntentAssessment(deletionTask, { bareWorkspace: true });
    expect(output).toContain('medium risk');
    expect(output).toContain('空工作区');
    expect(output).not.toContain(deletionTask.recommendation);
    // 操作级毁灭词（high）照旧给建议：那是真的要动磁盘。
    expect(formatCliIntentAssessment(highRisk, { bareWorkspace: true })).toContain(highRisk.recommendation);
  });

  it('does not print a risk banner for a low-risk question', () => {
    expect(formatCliIntentAssessment(lowRisk)).toBe('');
  });

  it('defaults to CLI auto-approval but switches to interactive tool confirmation', () => {
    expect(resolveCliAutoApprove(false)).toBe(true);
    expect(resolveCliAutoApprove(true)).toBe(false);
    expect(resolveCliAutoApprove(false, false)).toBe(false);
  });

  it('keeps auto-approve on risky turns: risk is surfaced as a prompt line, the gate moved to danger-level ops (2026-10-10)', () => {
    // 修「做着做着突然没权限」：风险评估不再翻转立场——高风险轮与普通轮
    // 同一立场；dangerLevel==='danger' 的操作在 createCliPermissionHandler
    // 里单独落交互门（见 cli-permission.test.ts）。
    expect(resolveCliAutoApprove(false, true)).toBe(true);
    expect(resolveCliAutoApprove(true, true)).toBe(false);
    expect(resolveCliAutoApprove(false, false)).toBe(false);
  });

  it('刀 5 — 终端默认立场来自活跃性格内核：工匠慢线在台上时默认逐步确认', () => {
    // 默认内核（老手快线）的确认倾向是 auto：上面的「默认自动放行」逐字不变。
    // 换上「工匠慢线」后它的确认倾向是 confirm，终端默认就该逐步问——那是那个
    // 内核的定义，不是全局默认被改（蓝图 §4 红线 4）。
    const original = activeCharacterProfileId();
    try {
      expect(defaultCliAutoApprove()).toBe(true);
      setActiveCharacterProfile('craftsman-slow');
      expect(defaultCliAutoApprove()).toBe(false);
    } finally {
      setActiveCharacterProfile(original);
    }
  });

  it('刀 5 — 入口真的把性格内核注入运行时（--character > config.json）', () => {
    const entry = readFileSync(new URL('../cli.ts', import.meta.url), 'utf8');
    expect(entry).toContain('setActiveCharacterProfile(resolveCharacterProfileId(flags.character, fileCfg?.characterProfileId))');
  });

  it('刀 5 — --character 单次覆盖赢过 config.json；不带值时当没给', () => {
    expect(resolveCharacterProfileId('craftsman-slow', 'veteran-fast')).toBe('craftsman-slow');
    expect(resolveCharacterProfileId(undefined, 'craftsman-slow')).toBe('craftsman-slow');
    // parseArgs 给不带值的 flag 补的是字面 'true'，那不是合法 id。
    expect(resolveCharacterProfileId('true', 'craftsman-slow')).toBe('craftsman-slow');
    expect(resolveCharacterProfileId(undefined, undefined)).toBeUndefined();
  });

  it('--auto-approve / --yes 压过内核默认（脚本化多回合不再被 y/n/a 拦住）', () => {
    // 真机判例（2026-12-07）：pty 驱动 REPL 跑灰度时，确认倾向的内核让每一条
    // 命令都弹 y/n/a，脚本输入与提示文字撞在一起，回合直接跑不完。
    const entry = readFileSync(new URL('../cli.ts', import.meta.url), 'utf8');
    expect(entry).toContain("flags['auto-approve'] !== undefined || flags.yes !== undefined");
    expect(entry).toContain('const autoApprove = forceAutoApprove');
  });

  it('keeps both CLI execution paths applying the permission stance', () => {
    // Both run loops live in cliRepl.ts since the cli.ts split (audit ①).
    const source = readFileSync(new URL('../cliRepl.ts', import.meta.url), 'utf8');
    expect((source.match(/applyCliIntentPermission\(tools, args\)/g) ?? []).length).toBe(2);
  });

  it('keeps both CLI execution paths wired to the shared assembler', () => {
    // Run loops (one-shot + REPL) call assembleCliPrompt in cliRepl.ts; the
    // parseArgs permission defaulting stays in cli.ts.
    const repl = readFileSync(new URL('../cliRepl.ts', import.meta.url), 'utf8');
    expect((repl.match(/const assembly = await? assembleCliPrompt\(/g) ?? []).length).toBe(2);
    expect(repl).toContain('toolDefinitions: toolsDefs');
    const entry = readFileSync(new URL('../cli.ts', import.meta.url), 'utf8');
    // 刀 5 起默认立场由活跃性格内核给出（defaultCliAutoApprove()），不再是常量。
    expect(entry).toContain("resolveCliAutoApprove(flags['prompt-on-tool'] !== undefined, defaultCliAutoApprove())");
  });

  it('routes both CLI paths through the one shared turn-route compiler', () => {
    // The CLI used to re-derive the route inline, which is exactly how the
    // two surfaces drifted apart. Both loops now call the shared mechanical
    // compiler, and neither reaches for the retired router any more
    // (2026-11-06 预判层退役).
    const source = readFileSync(new URL('../cliRepl.ts', import.meta.url), 'utf8');
    expect((source.match(/compileTurnRoute\(/g) ?? []).length).toBe(2);
    expect(source).not.toContain('decideTurnRoute');
    expect(source).not.toContain('inferSemanticRoute');
    expect(source).not.toContain('compileRequestWorkflow');
    expect(source).toContain('printWorkflowStage(workflow.stage)');
    expect(source).toContain('workflow.probeRequired && !workflow.probeAvailable');
  });
});
