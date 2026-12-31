// src/shared/__tests__/contextMode.test.ts
// 智能上下文切换的纯判据：轻聊 vs 任务、有效窗口封顶、轻聊历史投影。

import { describe, expect, it } from 'bun:test';
import {
  CHAT_CONTEXT_BUDGET_TOKENS,
  CHAT_HISTORY_BUDGET_TOKENS,
  CHAT_TASK_ESCALATION_MARKER,
  ChatTaskEscalationFilter,
  LIVE_TURN_TOOL_NAMES,
  WORK_CONTEXT_BUDGET_TOKENS,
  contextBudgetForMode,
  detectChatTaskEscalation,
  filterToolsForProfile,
  projectHistoryForChat,
  resolveContextMode,
} from '../contextMode';
import type { Message } from '../types';
import { mergeTranscriptWithTurn } from '../conversation';

describe('resolveContextMode — 轻聊/任务动态切换', () => {
  it('简单问候、闲聊、常识问答与纯文本创作走轻聊档', () => {
    for (const text of [
      'hello',
      '你好',
      'hi, how are you?',
      '讲个笑话',
      '1+1等于几',
      '什么是闭包',
      '帮我翻译一下这句话',
      '帮我写一首诗',
      // 英文实时词加词边界：know 里的 now 不能把普通闲聊误升成任务档。
      'do you know?',
      // 带「今天/现在/最近」+ 疑问词但主体是对话/情绪的问句，不是实时事实查询。
      '你今天开心吗',
      '今天过得怎么样',
      '现在在做什么',
      '最近有什么好看的电影吗',
      '你现在心情怎么样',
      '今天心情不好',
      '最近在学吉他',
    ]) {
      expect(resolveContextMode({ userText: text }).mode).toBe('chat');
    }
  });

  it('工程请求、读取/搜索文件、代码块、URL、路径与长描述走任务档', () => {
    for (const text of [
      '修复登录超时并补回归测试',
      '读一下 README.md',
      '看看 package.json 里写了什么',
      '帮我做一个待办事项网站',
      '搜索一下最新的 React 版本',
      '```ts\nconsole.log(1)\n```',
      'https://example.com/docs 这个页面讲什么',
      '请看 src/ui/chat.ts 第 20 行',
      '这是一个很长很长的任务描述。'.repeat(30),
      // 2026-12-27 四轮复测第 3 轮真机判例：工作会话里的 UI/关卡追加请求被误判轻聊。
      '再加一个关卡系统：每吃 5 个食物升一关，共 3 关，每关配色不同且速度递增，界面上显示当前关卡。',
      '界面配色再亮一点，按钮调大一些',
      // 2026-12-28 用户反馈 hello 后问天气被答「没有联网能力」：真实问法不一定
      // 带「天气」二字，但都需要联网工具，必须进任务档。
      '我想知道今天的天气如何',
      '今天冷不冷',
      '明天会下雨吗',
      '今天多少度',
      '西安今天空气质量怎么样',
      '帮我查一下明天去上海的航班',
      'will it rain tomorrow?',
      "what's the temperature today",
      // 实时疑问兜底：不带具体领域词、但带实时指代 + 疑问句式，弱模型在轻聊档里
      // 没有工具，只能拒答；这些问法必须进任务档。
      '今天适合穿什么',
      '现在外面热吗',
      '最新的模型是哪个',
      '现在几点',
      // 2026-12-28 审查补漏：日期/星期问法不带领域词，但同样属于实时事实查询。
      '今天星期几',
      '今天几号',
      '明天礼拜几',
      '现在几号',
      '今天周几',
      '今天是农历几月几',
      'date today',
      "what's the date today",
    ]) {
      expect(resolveContextMode({ userText: text }).mode).toBe('work');
    }
  });

  it('实时问答档只给联网/交互/呈现工具面，工程请求保持完整工具面', () => {
    // 2026-12-30 天气会话：hello → 天气 → 西安 → 抓取/出图 6 次请求重复携带
    // 35 个工具 schema（约 1.2 万 token），总输入约 15–16 万 token。
    for (const text of [
      '今天天气如何',
      '西安今天空气质量怎么样',
      '明天会下雨吗',
      '今天星期几',
      '今天适合穿什么',
      // 2026-12-30 GUI 复测：带「查一下/看看/搜一下」的实时问法不能先被 action-read 抢走。
      '帮我查一下西安天气',
      '看看今天天气怎么样',
      '搜一下今天的热点新闻',
      '帮我查一下明天去上海的航班',
    ]) {
      const decision = resolveContextMode({ userText: text });
      expect(decision.mode).toBe('work');
      expect(decision.toolProfile, text).toBe('live');
    }
    for (const text of [
      '修复登录超时并补回归测试',
      '读一下 README.md',
      '帮我做一个待办事项网站',
      '搜索一下最新的 React 版本',
      // 实时词与工程对象/产物动作同时出现：仍必须拿完整工具面。
      '帮我查一下这个天气接口的报错',
      '帮我查一下西安天气并写进文件',
    ]) {
      const decision = resolveContextMode({ userText: text });
      expect(decision.mode).toBe('work');
      expect(decision.toolProfile, text).toBeUndefined();
    }
    expect(resolveContextMode({ userText: 'hello' }).toolProfile).toBeUndefined();
    // 实时问答白名单：保留联网、追问与呈现指南，去掉编码/文件/子代理工具。
    for (const name of ['web_search', 'web_fetch', 'researcher_web', 'researcher_docs', 'ask_user', 'presentation_guide']) {
      expect(LIVE_TURN_TOOL_NAMES.has(name), name).toBe(true);
    }
    for (const name of ['read_file', 'write_file', 'edit_file', 'execute_command', 'task_planner', 'task_list']) {
      expect(LIVE_TURN_TOOL_NAMES.has(name), name).toBe(false);
    }
    const defs = [
      { name: 'web_search' },
      { name: 'web_fetch' },
      { name: 'ask_user' },
      { name: 'presentation_guide' },
      { name: 'read_file' },
      { name: 'write_file' },
      { name: 'execute_command' },
      { name: 'task_planner' },
    ];
    // live 档必须把 deferred 的 web_public_api / researcher_* 补回来：只按
    // 常驻清单 filter 会让白名单变成死配置（2026-12-30 审计）。
    expect(filterToolsForProfile(defs, 'live').map((tool) => tool.name))
      .toEqual(['web_search', 'web_fetch', 'ask_user', 'presentation_guide', 'researcher_web', 'researcher_docs', 'web_public_api']);
    expect(filterToolsForProfile([{ name: 'web_search' }], 'live').map((tool) => tool.name))
      .toContain('web_public_api');
    expect(filterToolsForProfile(defs, undefined)).toHaveLength(defs.length);
    expect(filterToolsForProfile(defs, 'full')).toHaveLength(defs.length);
  });

  it('会话态信号（活动计划/继续/附件/图片/显式模式）强制任务档', () => {
    expect(resolveContextMode({ userText: 'hello', activePlan: true }).mode).toBe('work');
    expect(resolveContextMode({ userText: '继续', hasHistory: true }).mode).toBe('work');
    expect(resolveContextMode({ userText: 'continue', hasHistory: true }).mode).toBe('work');
    expect(resolveContextMode({ userText: 'hello', hasImages: true }).mode).toBe('work');
    expect(resolveContextMode({ userText: 'hello', hasAttachments: true }).mode).toBe('work');
    expect(resolveContextMode({ userText: 'hello', forcedMode: 'build' }).mode).toBe('work');
  });

  it('同一会话先 hello 后做项目：判据随请求动态切换', () => {
    expect(resolveContextMode({ userText: 'hello', hasHistory: false }).mode).toBe('chat');
    expect(resolveContextMode({ userText: '帮我做一个记账应用', hasHistory: true }).mode).toBe('work');
    // 项目做完后回到寒暄不因历史用过工具就强制背全量编码上下文。
    expect(resolveContextMode({ userText: '谢谢', hasHistory: true }).mode).toBe('chat');
  });

  it('任务回合后的追问留在任务档：指代上一轮内容或点名标识符', () => {
    // 2026-12-30 真机误判：合并文档后追问「这个 knowledge-cli 是什么？」
    // 被判轻聊，工具结果被裁掉，模型看不懂上一轮文档在说什么。
    const workCtx = { hasHistory: true, previousMode: 'work' as const };
    expect(resolveContextMode({ userText: '这个 knowledge-cli 是什么？', ...workCtx }))
      .toEqual({ mode: 'work', reason: 'work-follow-up' });
    expect(resolveContextMode({ userText: '刚才那个部分是什么意思', ...workCtx }).mode).toBe('work');
    expect(resolveContextMode({ userText: 'what is `knowledge-cli`?', ...workCtx }).mode).toBe('work');
    expect(resolveContextMode({ userText: 'knowledge-cli 在哪里定义的？', ...workCtx }).mode).toBe('work');
    expect(resolveContextMode({ userText: '第二段讲的什么', ...workCtx }).mode).toBe('work');
    expect(resolveContextMode({ userText: '结果里还有哪些问题', ...workCtx }).mode).toBe('work');
    expect(resolveContextMode({ userText: '好的，那这个怎么改', ...workCtx }).mode).toBe('work');
    expect(resolveContextMode({ userText: '「知识图谱」这一节是什么意思', ...workCtx }).mode).toBe('work');
    expect(resolveContextMode({ userText: 'what does it mean?', ...workCtx }).mode).toBe('work');
    // 纯寒暄/致谢/通用知识问答仍回轻聊，不因上一轮是任务档就背全量上下文。
    expect(resolveContextMode({ userText: '谢谢', ...workCtx }).mode).toBe('chat');
    expect(resolveContextMode({ userText: '谢谢，这个太有用了', ...workCtx }).mode).toBe('chat');
    expect(resolveContextMode({ userText: 'hello', ...workCtx }).mode).toBe('chat');
    expect(resolveContextMode({ userText: 'good-bye', ...workCtx }).mode).toBe('chat');
    expect(resolveContextMode({ userText: 'help me translate this sentence', ...workCtx }).mode).toBe('chat');
    expect(resolveContextMode({ userText: '什么是闭包', ...workCtx }).mode).toBe('chat');
    // 会话中从未有过任务档时不触发追问规则；首轮没有历史也不触发。
    expect(resolveContextMode({ userText: '这个 knowledge-cli 是什么？', hasHistory: true, previousMode: 'chat' }).mode).toBe('chat');
    expect(resolveContextMode({ userText: '这个 knowledge-cli 是什么？', hasHistory: false, previousMode: 'work' }).mode).toBe('chat');
  });

  it('用户会话回放：hello → 合并文档 → 追问 knowledge-cli → 致谢，档位随回合切换', () => {
    let lastWorkMode: 'chat' | 'work' | undefined;
    const decide = (userText: string, hasHistory: boolean) => {
      const decision = resolveContextMode({ userText, hasHistory, previousMode: lastWorkMode });
      if (decision.mode === 'work') lastWorkMode = 'work';
      return decision;
    };
    expect(decide('hello', false)).toEqual({ mode: 'chat', reason: 'light-chat' });
    expect(decide('帮我把 a.md 和 b.md 两个文档合并、组织成一份', true).mode).toBe('work');
    expect(decide('这个 knowledge-cli 是什么？', true)).toEqual({ mode: 'work', reason: 'work-follow-up' });
    expect(decide('谢谢', true)).toEqual({ mode: 'chat', reason: 'light-chat' });
    // 寒暄夹在任务与追问之间也不能把工作线程路由清掉（2026-12-30 复测补口）。
    expect(decide('这个 knowledge-cli 是什么？', true)).toEqual({ mode: 'work', reason: 'work-follow-up' });
  });
});

describe('chat 档中间态出口标记（P1-4）', () => {
  it('识别升级标记并容忍空白/大小写变体', () => {
    expect(detectChatTaskEscalation(CHAT_TASK_ESCALATION_MARKER)).toBe(true);
    expect(detectChatTaskEscalation('  <switch_to_task />  ')).toBe(true);
    expect(detectChatTaskEscalation('<SWITCH_TO_TASK/>')).toBe(true);
    expect(detectChatTaskEscalation('普通回答里提到 switch_to_task 但没有标记')).toBe(false);
  });

  it('流式过滤器扣住可能是标记的前缀，分片到达也能识别且不吐标记文本', () => {
    const filter = new ChatTaskEscalationFilter();
    expect(filter.feed('<swit')).toEqual({ visible: '', escalated: false });
    expect(filter.feed('ch_to_task')).toEqual({ visible: '', escalated: false });
    expect(filter.feed('/>')).toEqual({ visible: '', escalated: true });
    expect(filter.isEscalated()).toBe(true);
    expect(filter.flush()).toBe('');
  });

  it('普通文本即使以 < 开头也会在确定不是标记后原样放行', () => {
    const filter = new ChatTaskEscalationFilter();
    expect(filter.feed('<')).toEqual({ visible: '', escalated: false });
    expect(filter.feed('div>你好')).toEqual({ visible: '<div>你好', escalated: false });
    expect(filter.flush()).toBe('');
    const plain = new ChatTaskEscalationFilter();
    expect(plain.feed('hello')).toEqual({ visible: 'hello', escalated: false });
    expect(plain.isEscalated()).toBe(false);
    expect(plain.flush()).toBe('');
  });

  it('流结束时残留的普通前缀可经 flush 放行，不会被误吞', () => {
    const filter = new ChatTaskEscalationFilter();
    expect(filter.feed('<sw')).toEqual({ visible: '', escalated: false });
    expect(filter.flush()).toBe('<sw');
    expect(filter.isEscalated()).toBe(false);
  });
});

describe('contextBudgetForMode — 有效窗口封顶', () => {
  it('1M 窗口：轻聊夹到 8k，任务夹到 96k', () => {
    expect(contextBudgetForMode('chat', 1_000_000)).toBe(CHAT_CONTEXT_BUDGET_TOKENS);
    expect(contextBudgetForMode('work', 1_000_000)).toBe(WORK_CONTEXT_BUDGET_TOKENS);
  });

  it('小窗口保持 provider 原值，不被抬高', () => {
    expect(contextBudgetForMode('chat', 4_000)).toBe(4_000);
    expect(contextBudgetForMode('work', 16_000)).toBe(16_000);
  });

  it('水位旋钮：环境变量显式覆盖有效窗口封顶，非法值回退 96k/8k', () => {
    const prevWork = process.env.PURE_WORK_CONTEXT_BUDGET_TOKENS;
    const prevChat = process.env.PURE_CHAT_CONTEXT_BUDGET_TOKENS;
    try {
      process.env.PURE_WORK_CONTEXT_BUDGET_TOKENS = '160000';
      process.env.PURE_CHAT_CONTEXT_BUDGET_TOKENS = '12000';
      expect(contextBudgetForMode('work', 1_000_000)).toBe(160_000);
      expect(contextBudgetForMode('chat', 1_000_000)).toBe(12_000);
      process.env.PURE_WORK_CONTEXT_BUDGET_TOKENS = 'not-a-number';
      delete process.env.PURE_CHAT_CONTEXT_BUDGET_TOKENS;
      expect(contextBudgetForMode('work', 1_000_000)).toBe(WORK_CONTEXT_BUDGET_TOKENS);
      expect(contextBudgetForMode('chat', 1_000_000)).toBe(CHAT_CONTEXT_BUDGET_TOKENS);
    } finally {
      if (prevWork === undefined) delete process.env.PURE_WORK_CONTEXT_BUDGET_TOKENS;
      else process.env.PURE_WORK_CONTEXT_BUDGET_TOKENS = prevWork;
      if (prevChat === undefined) delete process.env.PURE_CHAT_CONTEXT_BUDGET_TOKENS;
      else process.env.PURE_CHAT_CONTEXT_BUDGET_TOKENS = prevChat;
    }
  });
});

describe('projectHistoryForChat — 轻聊回合只投影最近文本 + 既有摘要', () => {
  const messages: Message[] = [
    { role: 'system', content: 'Earlier conversation summary: 已搭好记账应用，入口 src/main.ts。' },
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: '你好！' },
    { role: 'user', content: '帮我做一个记账应用' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'c1', index: 0, function: { name: 'write_file', arguments: '{"path":"src/main.ts","content":"..."}' } }] },
    { role: 'tool', toolCallId: 'c1', toolName: 'write_file', content: 'wrote 12 lines' },
    { role: 'assistant', content: '记账应用已经做好，入口是 src/main.ts。' },
    { role: 'user', content: '谢谢', internal: true },
  ];

  it('丢掉工具调用/结果与内部提示，保留摘要与最近文本答复', () => {
    const projected = projectHistoryForChat(messages, 4_000);
    expect(projected[0]?.content).toContain('Earlier conversation summary');
    expect(projected.every(m => m.role === 'system' || m.role === 'user' || m.role === 'assistant')).toBe(true);
    expect(projected.some(m => m.toolCalls?.length)).toBe(false);
    expect(projected.some(m => m.role === 'tool')).toBe(false);
    expect(projected.some(m => m.content?.includes('谢谢'))).toBe(false);
    expect(projected.some(m => m.content?.includes('记账应用已经做好'))).toBe(true);
  });

  it('按 token 预算从最新往回裁剪，不超预算', () => {
    const longHistory: Message[] = Array.from({ length: 20 }, (_, i) => ([
      { role: 'user' as const, content: `问题 ${i} ${'细节 '.repeat(80)}` },
      { role: 'assistant' as const, content: `回答 ${i} ${'内容 '.repeat(80)}` },
    ])).flat();
    const projected = projectHistoryForChat(longHistory, 600);
    expect(projected.length).toBeGreaterThan(0);
    const total = projected.reduce((sum, m) => sum + Math.ceil((m.content ?? '').length / 4), 0);
    expect(total).toBeLessThanOrEqual(2_000);
    expect(projected[projected.length - 1].content).toContain('回答 19');
  });

  it('预算为 0 或空历史返回空数组', () => {
    expect(projectHistoryForChat(messages, 0)).toEqual([]);
    expect(projectHistoryForChat([], CHAT_HISTORY_BUDGET_TOKENS)).toEqual([]);
  });

  it('轻聊投影剥离工作档完整 <session_memory> 块，不把长记忆搬进轻聊档', () => {
    const withMemory: Message[] = [
      { role: 'user', content: '<session_memory>\n' + '- 很长的偏好 '.repeat(200) + '\n</session_memory>\n\n帮我修个 bug' },
      { role: 'assistant', content: '修好了' },
    ];
    const projected = projectHistoryForChat(withMemory, 4_000);
    expect(projected.some(m => m.content?.includes('<session_memory>'))).toBe(false);
    expect(projected.some(m => m.content?.includes('帮我修个 bug'))).toBe(true);
  });

  it('轻聊档发送投影不截断宿主完整转录：mergeTranscriptWithTurn 保留工作账', () => {
    const transcript: Message[] = [
      { role: 'user', content: '帮我做一个记账应用' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', index: 0, function: { name: 'write_file', arguments: '{}' } }] },
      { role: 'tool', toolCallId: 'c1', toolName: 'write_file', content: 'ok' },
      { role: 'assistant', content: '记账应用已做好。' },
    ];
    const projected = projectHistoryForChat(transcript, CHAT_HISTORY_BUDGET_TOKENS);
    const modelMessages: Message[] = [
      ...projected,
      { role: 'user', content: '谢谢' },
      { role: 'assistant', content: '不客气！' },
    ];
    const merged = mergeTranscriptWithTurn(transcript, modelMessages, '谢谢');
    expect(merged).toEqual([
      ...transcript,
      { role: 'user', content: '谢谢' },
      { role: 'assistant', content: '不客气！' },
    ]);
  });
});
