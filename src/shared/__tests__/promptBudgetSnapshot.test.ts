// prompt 装配的按段 token 预算与实测快照（2026-12-10）。
//
// 为什么要有这份快照：system prompt 是每回合都要付的固定成本，膨胀通常不是
// 一次大改，而是十几刀「顺手加两行」叠出来的——2026-10-20 的技能全文常驻
// ≈14k、2026-12-10 小窗口 hello 仍背 5.3k，都是这么长出来的。这里把每个
// fragment 的实测 token 与上限钉住：任何人想加体积，必须先改这张表并在提交
// 信息里说明，而不是让它悄悄进 prompt。
//
// 口径：estimatePromptTokens（src/shared/providers.ts）估算的是 provider 侧
// 的 token 数（与预算分配同一把尺），不是精确分词器。上限给实测值约 8% 的
// 余量，吸收措辞微调；超出就是一次需要评审的膨胀。
import { describe, expect, it } from 'bun:test';
import { PromptAssembler, buildSkills, type PromptAssemblyContext } from '../PromptAssembler';
import { BUILT_IN_TOOL_DEFS } from '../toolDefs';
import { DYNAMIC_CAPABILITY_TOOL_DEFS } from '../dynamicCapabilityTools';
import { filterToolsForProfile } from '../contextMode';
import { estimatePromptTokens, estimateToolDefinitionTokens } from '../providers';

const assembler = new PromptAssembler();
const modelIdentity = { provider: 'deepseek-openai', model: 'deepseek-v4-flash' };

// 三真机技能只取描述做索引（正文不再进 system，见下方索引体积用例）。
const skillFixtures = [
  { name: 'agent-desktop', description: 'Operate desktop apps through native accessibility trees', body: 'desktop body', enabled: true },
  { name: 'agent-desktop-windows', description: 'Windows setup and troubleshooting for agent-desktop', body: 'windows body', enabled: true },
  { name: 'find-skills', description: 'Discover and install agent skills', body: 'skills body', enabled: true },
];

const helloContext: PromptAssemblyContext = {
  surface: 'gui',
  capabilities: 'Workspace: none',
  modelIdentity,
  environment: 'Environment: macOS 14.5 · workspace: none',
  toolDefinitions: [...DYNAMIC_CAPABILITY_TOOL_DEFS],
  skills: skillFixtures,
};

const codingContext: PromptAssemblyContext = {
  surface: 'gui',
  capabilities: 'Workspace: /repo (git)',
  modelIdentity,
  environment: 'Environment: macOS 14.5 · workspace: /repo (git)',
  toolDefinitions: [...BUILT_IN_TOOL_DEFS, ...DYNAMIC_CAPABILITY_TOOL_DEFS],
  buildTurn: true,
  mode: 'build',
  skills: skillFixtures,
};

/** 实测（2026-12-10）单段 token 与上限；两个上下文的同名段取较大者。 */
const FRAGMENT_BUDGETS: Record<string, number> = {
  desktop_app_extension: 420,    // 实测 380（仅桌面应用扩展请求闸门命中时注入）
  workflow: 700,                 // 实测 645
  output_style: 700,             // 实测 643（无 workspace 时带完整输出纪律）
  system_core: 650,              // 实测 590
  character_expression: 530,     // 实测 496（人格内核红线，只防膨胀）
  human_tone: 500,               // 实测 479
  character_core: 490,           // 实测 460（人格内核红线，只防膨胀）
  completion: 430,               // 实测 402
  // 2026-12-29：富呈现改回默认开启（用户偏好直接看到图表，优先级最高），并补
  // 「PRIORITY: rich inline visuals …」与「直观（最高优先级）」措辞：实测
  // information_value=438、visual_pointer=379，按 +8% 余量重定上限。
  information_value: 480,        // 实测 438（富包默认开启）；显式关闭时更低
  visual_pointer: 415,           // 实测 379（富包默认开启）；显式关闭时更低
  tool_calling: 300,             // 实测 279
  skills: 260,                   // 实测 240（三条索引行）
  work_invariant: 215,           // 实测 194
  ledger_protocol: 200,          // 实测 182
  build_deliverable: 170,        // 实测 150
  insertion_protocol: 165,       // 实测 148
  task_mode: 90,                 // 实测 76
  model_identity: 115,           // 实测 101
  capabilities: 30,              // 实测 12–14
  environment: 30,               // 实测 11–12
};

function fragmentTokens(context: PromptAssemblyContext, userText: string): Map<string, number> {
  return new Map(
    assembler.buildSystemFragments(context, userText).map((f) => [f.id, estimatePromptTokens(f.content)]),
  );
}

function expectWithinBudgets(context: PromptAssemblyContext, userText: string, totalCap: number, toolCap: number): void {
  const measured = fragmentTokens(context, userText);
  const unknown = [...measured.keys()].filter((id) => !(id in FRAGMENT_BUDGETS));
  // 新 fragment 必须进表评审：不认识的 id 直接失败，而不是让新段落免费常驻。
  expect(unknown).toEqual([]);
  const over = [...measured.entries()]
    .filter(([id, tokens]) => tokens > FRAGMENT_BUDGETS[id]!)
    .map(([id, tokens]) => `${id}=${tokens}>${FRAGMENT_BUDGETS[id]}`);
  expect(over).toEqual([]);
  const systemTotal = [...measured.values()].reduce((n, t) => n + t, 0);
  expect(systemTotal).toBeLessThanOrEqual(totalCap);
  expect(estimateToolDefinitionTokens(context.toolDefinitions)).toBeLessThanOrEqual(toolCap);
}

describe('prompt 按段 token 预算快照（2026-12-10 实测）', () => {
  it('GUI 无 workspace hello：system ≤ 5850 tok，工具 schema ≤ 2650 tok', () => {
    // 实测 system=5599（18 段，含三条 hub 索引行）。
    // 工具 schema 预算 2026-12-20 正式重估：2026-12-10 的 1950 对应 8 个动态能力
    // 工具（实测 1812）；此后 4.13.17 新增 list_pure_instances / control_pure_instance
    // 两个多窗工具（+≈530 tok）、4.13.8 的 configure_channel 扩充 WeCom 与去配对
    // 说明（+≈100 tok）。本次先精简各描述（实测从 2428 降到 2230），再按实测 +7.6%
    // 余量定为 2400，不直接放宽旧上限。再加工具先瘦身或走 deferred。
    // 2026-12-22：估算器改为分字符类后，同一份 schema 从 2230 估成 2463——JSON
    // 结构字符（引号/括号/冒号）本来就比散文贵，旧 /4 低估了它。上限随尺子重定
    // 为 2463 + 7.6% ≈ 2650；内容没增，只是原先量少了。
    expectWithinBudgets(helloContext, 'hello', 5850, 2650);
  });

  it('GUI workspace 编码回合：system ≤ 4800 tok，工具 schema ≤ 15800 tok', () => {
    // 实测 system=4369（17 段）；工具 schema 2026-12-22 分字符类重估后为 13389
    // （旧 /4 口径 11587 低估了 JSON 结构字符），上限按 +7.5% 余量定为 14400。
    // 2026-12-27：桌面应用智能 P0–P2 新增 7 个长尾内置工具（app_probe / binary_query /
    // desktop_ui_map / app_runtime_probe / app_copy / app_verify / app_rollback），
    // 这份上下文按 BUILT_IN_TOOL_DEFS 全量估算，实测 14776；这些工具经 discover_tools
    // 延迟激活、不占常驻清单，但仍计入目录体积，故按实测 +7% 余量重定上限 15800。
    // P3-1（2026-12-28）把这 7 个工具移出默认目录、改为显式可选工具包，默认估算会
    // 进一步下降；上限保留不抬高，锁住「只降不升」。
    // 工具 schema 是首轮真正的大头，所以它单独有上限。
    expectWithinBudgets(codingContext, '修复 src/ui/chat.ts 里的空指针', 4800, 15800);
  });

  it('实时问答档（toolProfile=live）工具 schema 只保留联网/交互/呈现工具', () => {
    // 2026-12-30 天气会话实测：完整 35 工具 schema ≈ 1.2 万 provider token，
    // 6 次请求重复重发；live 工具面必须显著更小，且不含文件/命令/子代理工具。
    const liveDefs = filterToolsForProfile(BUILT_IN_TOOL_DEFS, 'live');
    const names = liveDefs.map((def) => def.name);
    expect(names).toContain('web_search');
    expect(names).toContain('web_fetch');
    expect(names).not.toContain('read_file');
    expect(names).not.toContain('write_file');
    expect(names).not.toContain('execute_command');
    // 实测 1806（含 researcher_web/docs 与 web_public_api；常驻清单实际只命中
    // web_search/web_fetch/presentation_guide/ask_user，约 1.5k）；上限按 +5% 锁 1900。
    const schemaTokens = estimateToolDefinitionTokens(liveDefs);
    expect(schemaTokens).toBeLessThanOrEqual(1900);
  });

  it('技能索引段体积只随技能条数增长，不随正文长度增长（2026-12-10 hub 索引化）', () => {
    const huge = Array.from({ length: 3 }, (_, i) => ({
      name: `skill-${i}`,
      description: `Description for skill ${i}`,
      body: 'Detailed instructions that must not be inlined. '.repeat(1_500),
      enabled: true,
    }));
    const section = buildSkills(huge);
    // 三段索引 ≈ 每段 1 行 name+description；正文一个字都不进。
    expect(section).not.toContain('Detailed instructions');
    expect(estimatePromptTokens(section)).toBeLessThanOrEqual(400);
    expect(section.length).toBeLessThan(1_200);
    // 索引行必须带读取通道，否则模型知道有技能却读不到正文。
    expect(section).toContain('source="hub"');
    expect(section).toContain('read_agent_skill(name)');
  });

  it('索引化省下的就是正文体积：三份真实大小技能（30,481 字符）≈5.5k tok/回合', () => {
    // 2026-12-10 实测（.agents/skills 三份 SKILL.md）：
    //   旧全文内联段 7,998 tok → 索引段 240 tok，差 7,758；
    //   新增 read_agent_skill schema 151 tok，净省 ≈7,607 tok/回合。
    // 2026-12-22 分字符类重估后同一批正文 ≈5,500 tok（散文按 5.5 字符/token），
    // 索引段仍是两百出头——「索引段远小于正文」这条不变量不变。
    // 这里用同量级合成正文锁住这条不变量。
    const bodies = ['x'.repeat(10_000), 'y'.repeat(10_000), 'z'.repeat(10_000)].join('');
    const skills = [
      { name: 'a', description: 'A skill', body: bodies.slice(0, 10_000), enabled: true },
      { name: 'b', description: 'B skill', body: bodies.slice(10_000, 20_000), enabled: true },
      { name: 'c', description: 'C skill', body: bodies.slice(20_000), enabled: true },
    ];
    const section = buildSkills(skills);
    expect(estimatePromptTokens(bodies)).toBeGreaterThan(5_000);
    expect(estimatePromptTokens(section)).toBeLessThan(300);
    const readTool = DYNAMIC_CAPABILITY_TOOL_DEFS.find((d) => d.name === 'read_agent_skill');
    expect(readTool).toBeTruthy();
    expect(estimatePromptTokens(JSON.stringify(readTool))).toBeLessThanOrEqual(200);
  });
});
