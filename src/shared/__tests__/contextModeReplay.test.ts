// src/shared/__tests__/contextModeReplay.test.ts
// P1-1 上下文档位误判回放集：每条样本带期望档位与判据来源，改判据前先过这里。
// 样本来自 2026-12-27/28 真机误判（UI 关卡追加、天气/日期问答）与 2026-12-28
// 英文个人寒暄误升任务档的复查；后续从真机会话/观测 reason 新收集的样本只往
// 这里加，不删既有样本。

import { describe, expect, it } from 'bun:test';
import { WORK_CUE_RULES, matchWorkCueRule, resolveContextMode, type ContextMode, type ContextModeInput } from '../contextMode';

interface ReplayCase {
  id: string;
  text: string;
  context?: Omit<ContextModeInput, 'userText'>;
  expected: ContextMode;
  reason: string;
  /** 任务档工具面档位（缺省不校验；'full' 表示不得进 live）。 */
  toolProfile?: 'live' | 'full';
  note: string;
}

const REPLAY_CASES: readonly ReplayCase[] = [
  // ── 会话态信号：强制 work，优先于文本形态 ──
  { id: 'STATE_forced', text: 'hello', context: { forcedMode: 'build' }, expected: 'work', reason: 'forced-mode', note: '显式模式' },
  { id: 'STATE_active_plan', text: 'hello', context: { activePlan: true }, expected: 'work', reason: 'active-plan', note: '未完成计划续跑' },
  { id: 'STATE_continuing', text: 'hello', context: { continuing: true }, expected: 'work', reason: 'continuing', note: '插话重入承接' },
  { id: 'STATE_images', text: 'hello', context: { hasImages: true }, expected: 'work', reason: 'images', note: '带图请求' },
  { id: 'STATE_attachments', text: 'hello', context: { hasAttachments: true }, expected: 'work', reason: 'attachments', note: '带附件请求' },
  { id: 'STATE_empty', text: '   ', expected: 'chat', reason: 'empty', note: '空输入' },

  // ── 文本形态 / 延续 ──
  { id: 'FORM_continuation', text: '继续', context: { hasHistory: true }, expected: 'work', reason: 'continuation', note: '有历史时继续' },
  { id: 'FORM_continuation_first_turn', text: '继续', context: { hasHistory: false }, expected: 'chat', reason: 'light-chat', note: '首轮没有可继续的工作' },
  { id: 'FORM_code_block', text: '```ts\nconst a = 1\n```', expected: 'work', reason: 'code-block', note: '代码块' },
  { id: 'FORM_url', text: 'https://example.com/docs 这个页面讲什么', expected: 'work', reason: 'url', note: 'URL' },
  { id: 'FORM_path', text: '请看 src/ui/chat.ts 第 20 行', expected: 'work', reason: 'path', note: '文件路径' },
  { id: 'FORM_long', text: '这是一个很长很长的任务描述。'.repeat(30), expected: 'work', reason: 'long-form', note: '长描述' },

  // ── 工作线索：真机回归样本 ──
  { id: 'WORK_fix_login', text: '修复登录超时并补回归测试', expected: 'work', reason: 'work-cue', note: '工程动词' },
  { id: 'WORK_read_readme', text: '读一下 README.md', expected: 'work', reason: 'path', note: '读文件（路径先命中）' },
  { id: 'WORK_check_pkg', text: '看看 package.json 里写了什么', expected: 'work', reason: 'path', note: '查看文件（路径先命中）' },
  { id: 'WORK_make_site', text: '帮我做一个待办事项网站', expected: 'work', reason: 'work-cue', note: '创作形态 + 产物名词' },
  { id: 'WORK_search_react', text: '搜索一下最新的 React 版本', expected: 'work', reason: 'work-cue', note: '搜索/实时版本' },
  {
    id: 'WORK_level_append',
    text: '再加一个关卡系统：每吃 5 个食物升一关，共 3 关，每关配色不同且速度递增，界面上显示当前关卡。',
    expected: 'work',
    reason: 'work-cue',
    note: '2026-12-27 真机第 3 轮误判：不含“文件/项目”的界面追加',
  },
  { id: 'WORK_ui_colors', text: '界面配色再亮一点，按钮调大一些', expected: 'work', reason: 'work-cue', note: '2026-12-27 续测：只描述界面细节' },
  { id: 'WORK_add_rank', text: '帮我加一个排行榜功能', expected: 'work', reason: 'work-cue', note: '短追加动词' },
  { id: 'WORK_change_button_color', text: '把按钮颜色改成蓝色', expected: 'work', reason: 'work-cue', note: '只改 UI 属性' },
  { id: 'WORK_see_error', text: '帮我看看这个报错', expected: 'work', reason: 'work-cue', note: '口语化查看 + 工程对象' },
  { id: 'WORK_en_run_tests', text: 'run the tests', expected: 'work', reason: 'work-cue', note: '英文工作动词' },
  { id: 'WORK_en_fix_bug', text: 'fix the login bug', expected: 'work', reason: 'work-cue', note: '英文缺陷修复' },
  { id: 'WORK_topic_page', text: '这个页面打不开', expected: 'work', reason: 'work-cue', note: '产品对象线索（无显式动词）走兜底任务档' },
  { id: 'WORK_diagram_svg', text: '用 mermaid 画个时序图', expected: 'work', reason: 'work-cue', note: '图表形态线索' },

  // ── 实时事实查询：2026-12-28 用户反馈"没有联网能力"样本 ──
  { id: 'LIVE_weather_cn', text: '我想知道今天的天气如何', expected: 'work', reason: 'work-cue', note: '天气词 + 今天' },
  { id: 'LIVE_cold_cn', text: '今天冷不冷', expected: 'work', reason: 'work-cue', note: '不带“天气”二字的温度问法' },
  { id: 'LIVE_rain_cn', text: '明天会下雨吗', expected: 'work', reason: 'work-cue', note: '降雨词' },
  { id: 'LIVE_temp_cn', text: '今天多少度', expected: 'work', reason: 'work-cue', note: '温度问法' },
  { id: 'LIVE_air_cn', text: '西安今天空气质量怎么样', expected: 'work', reason: 'work-cue', note: '空气质量' },
  { id: 'LIVE_flight_cn', text: '帮我查一下明天去上海的航班', expected: 'work', reason: 'work-cue', toolProfile: 'live', note: '航班查询：查一下 + 实时词仍走 live' },
  { id: 'LIVE_weather_check', text: '帮我查一下西安天气', expected: 'work', reason: 'work-cue', toolProfile: 'live', note: '2026-12-30 GUI 复测：查一下天气曾被 action-read 抢走完整工具面' },
  { id: 'LIVE_weather_look', text: '看看今天天气怎么样', expected: 'work', reason: 'work-cue', toolProfile: 'live', note: '看看 + 天气仍走 live' },
  { id: 'LIVE_news_search', text: '搜一下今天的热点新闻', expected: 'work', reason: 'work-cue', toolProfile: 'live', note: '搜一下 + 新闻仍走 live' },
  { id: 'WORK_weather_code', text: '帮我查一下这个天气接口的报错', expected: 'work', reason: 'work-cue', toolProfile: 'full', note: '实时词 + 工程对象（接口/报错）仍走完整工具面' },
  { id: 'WORK_weather_write', text: '帮我查一下西安天气并写进文件', expected: 'work', reason: 'work-cue', toolProfile: 'full', note: '实时词 + 产物动作（写/文件）仍走完整工具面' },
  { id: 'LIVE_weather_en', text: 'will it rain tomorrow?', expected: 'work', reason: 'work-cue', note: '英文降雨' },
  { id: 'LIVE_temp_en', text: "what's the temperature today", expected: 'work', reason: 'work-cue', note: '英文温度' },
  { id: 'LIVE_outfit', text: '今天适合穿什么', expected: 'work', reason: 'live-question', note: '实时指代 + 疑问兜底' },
  { id: 'LIVE_hot_outside', text: '现在外面热吗', expected: 'work', reason: 'work-cue', note: '冷热词先命中（实时兜底同向）' },
  { id: 'LIVE_latest_model', text: '最新的模型是哪个', expected: 'work', reason: 'live-question', note: '实时指代 + 疑问兜底' },
  { id: 'LIVE_time', text: '现在几点', expected: 'work', reason: 'live-question', note: '时间问法' },
  { id: 'LIVE_weekday', text: '今天星期几', expected: 'work', reason: 'live-question', note: '星期问法' },
  { id: 'LIVE_date_cn', text: '今天几号', expected: 'work', reason: 'live-question', note: '日期问法' },
  { id: 'LIVE_lunar', text: '今天是农历几月几', expected: 'work', reason: 'live-question', note: '农历问法' },
  { id: 'LIVE_date_en', text: "what's the date today", expected: 'work', reason: 'live-question', note: '英文日期问法' },

  // ── 工作线程追问：2026-12-30 用户反馈合并文档后追问被误判轻聊 ──
  { id: 'WORK_followup_knowledge_cli', text: '这个 knowledge-cli 是什么？', context: { hasHistory: true, previousMode: 'work' }, expected: 'work', reason: 'work-follow-up', note: '任务回合后追问上一轮产物（指代 + 标识符）' },
  { id: 'WORK_followup_ident_def', text: 'knowledge-cli 在哪里定义的？', context: { hasHistory: true, previousMode: 'work' }, expected: 'work', reason: 'work-follow-up', note: '只点名标识符、不带指代词' },
  { id: 'WORK_followup_deictic', text: '刚才那个部分是什么意思', context: { hasHistory: true, previousMode: 'work' }, expected: 'work', reason: 'work-follow-up', note: '指代上一轮内容' },
  { id: 'WORK_followup_ordinal', text: '第二段讲的什么', context: { hasHistory: true, previousMode: 'work' }, expected: 'work', reason: 'work-follow-up', note: '用序号指代上一轮文档段落' },
  { id: 'WORK_followup_result_ref', text: '结果里还有哪些问题', context: { hasHistory: true, previousMode: 'work' }, expected: 'work', reason: 'work-follow-up', note: '指代上一轮产物结果' },
  { id: 'WORK_followup_ack_then_question', text: '好的，那这个怎么改', context: { hasHistory: true, previousMode: 'work' }, expected: 'work', reason: 'work-follow-up', note: '句首寒暄后仍在追问上一轮' },
  { id: 'WORK_followup_quoted_term', text: '「知识图谱」这一节是什么意思', context: { hasHistory: true, previousMode: 'work' }, expected: 'work', reason: 'work-follow-up', note: '引号点名上一轮术语' },
  { id: 'WORK_followup_en_pronoun', text: 'what does it mean?', context: { hasHistory: true, previousMode: 'work' }, expected: 'work', reason: 'work-follow-up', note: '英文代词追问' },
  { id: 'WORK_followup_ident_en', text: 'what is `knowledge-cli`?', context: { hasHistory: true, previousMode: 'work' }, expected: 'work', reason: 'work-follow-up', note: '英文点名具体标识符' },
  { id: 'CHAT_thanks_previous_work', text: '谢谢', context: { hasHistory: true, previousMode: 'work' }, expected: 'chat', reason: 'light-chat', note: '任务后纯致谢仍走轻聊' },
  { id: 'CHAT_thanks_after_work_deictic', text: '谢谢，这个太有用了', context: { hasHistory: true, previousMode: 'work' }, expected: 'chat', reason: 'light-chat', note: '带指代词的纯致谢仍走轻聊' },
  { id: 'CHAT_translate_en_after_work', text: 'help me translate this sentence', context: { hasHistory: true, previousMode: 'work' }, expected: 'chat', reason: 'light-chat', note: '英文翻译请求不因 this 被当追问' },
  { id: 'CHAT_bye_after_work', text: 'good-bye', context: { hasHistory: true, previousMode: 'work' }, expected: 'chat', reason: 'light-chat', note: '英文告别不因连字符被当标识符' },

  // ── 轻聊：寒暄/常识/纯文本创作 ──
  { id: 'CHAT_hello', text: 'hello', expected: 'chat', reason: 'light-chat', note: '问候' },
  { id: 'CHAT_hi_en', text: 'hi, how are you?', expected: 'chat', reason: 'light-chat', note: '英文寒暄' },
  { id: 'CHAT_joke', text: '讲个笑话', expected: 'chat', reason: 'light-chat', note: '闲聊' },
  { id: 'CHAT_math', text: '1+1等于几', expected: 'chat', reason: 'light-chat', note: '常识' },
  { id: 'CHAT_closure', text: '什么是闭包', expected: 'chat', reason: 'light-chat', note: '知识问答' },
  { id: 'CHAT_translate', text: '帮我翻译一下这句话', expected: 'chat', reason: 'light-chat', note: '纯文本改写' },
  { id: 'CHAT_poem', text: '帮我写一首诗', expected: 'chat', reason: 'light-chat', note: '纯文本创作' },
  { id: 'CHAT_en_now_boundary', text: 'do you know?', expected: 'chat', reason: 'light-chat', note: 'now 词边界' },
  { id: 'CHAT_feel_today', text: '你今天开心吗', expected: 'chat', reason: 'light-chat', note: '中文个人情绪问句不触发实时兜底' },
  { id: 'CHAT_day_greeting', text: '今天过得怎么样', expected: 'chat', reason: 'light-chat', note: '中文寒暄' },
  { id: 'CHAT_doing_now', text: '现在在做什么', expected: 'chat', reason: 'light-chat', note: '中文闲聊' },
  { id: 'CHAT_movie', text: '最近有什么好看的电影吗', expected: 'chat', reason: 'light-chat', note: '个人推荐类问句不触发实时兜底' },
  { id: 'CHAT_mood', text: '你现在心情怎么样', expected: 'chat', reason: 'light-chat', note: '中文情绪问句' },
  { id: 'CHAT_guitar', text: '最近在学吉他', expected: 'chat', reason: 'light-chat', note: '日常陈述' },
  { id: 'CHAT_thanks_history', text: '谢谢', context: { hasHistory: true }, expected: 'chat', reason: 'light-chat', note: '完成项目后回寒暄不背全量工程上下文' },
  { id: 'CHAT_en_personal_today', text: 'how are you doing today?', expected: 'chat', reason: 'light-chat', note: '2026-12-28 复查：英文个人寒暄带 today 不应升任务档' },
  { id: 'CHAT_en_personal_now', text: 'what are you doing now?', expected: 'chat', reason: 'light-chat', note: '英文“在干嘛”带 now 不应升任务档' },
  { id: 'CHAT_en_feeling_today', text: "how's your day today?", expected: 'chat', reason: 'light-chat', note: '英文问候日问句' },
  { id: 'CHAT_en_thanks', text: 'thanks, that helps a lot', expected: 'chat', reason: 'light-chat', note: '英文致谢' },
];

describe('上下文档位误判回放集（P1-1）', () => {
  for (const sample of REPLAY_CASES) {
    it(`${sample.id} → ${sample.expected}/${sample.reason}（${sample.note}）`, () => {
      const decision = resolveContextMode({ userText: sample.text, ...sample.context });
      expect(decision.mode).toBe(sample.expected);
      expect(decision.reason).toBe(sample.reason);
      if (sample.toolProfile) {
        expect(decision.toolProfile ?? 'full', sample.id).toBe(sample.toolProfile);
      }
    });
  }

  it('回放集 id 唯一，便于真机样本定位', () => {
    const ids = new Set<string>();
    for (const sample of REPLAY_CASES) {
      expect(ids.has(sample.id)).toBe(false);
      ids.add(sample.id);
    }
  });
});

// P1-3 纪律：正则词表只是兜底，按误判成本分层；新增词/分支必须绑定回放样本。
describe('上下文判据分层契约（P1-3）', () => {
  it('每条词表规则都绑定至少一条真实命中且判 work 的回放样本', () => {
    const byId = new Map(REPLAY_CASES.map((sample) => [sample.id, sample]));
    for (const rule of WORK_CUE_RULES) {
      expect(rule.replay.length, rule.id).toBeGreaterThan(0);
      // 规则必须无全局标志，避免 test() 的 lastIndex 在复用间漂移。
      expect(rule.pattern.global, rule.id).toBe(false);
      const samples = rule.replay.map((id) => {
        const sample = byId.get(id);
        expect(sample, `${rule.id} → ${id}`).toBeDefined();
        return sample!;
      });
      expect(
        samples.some((sample) => rule.pattern.test(sample.text)),
        `${rule.id} 没有任何绑定样本真正命中该规则`,
      ).toBe(true);
      for (const sample of samples) {
        const decision = resolveContextMode({ userText: sample.text, ...sample.context });
        expect(decision.mode, `${rule.id} → ${sample.id}`).toBe('work');
      }
    }
  });

  it('所有 work-cue 回放样本至少命中一条词表规则（reason 不会凭空出现）', () => {
    for (const sample of REPLAY_CASES) {
      const decision = resolveContextMode({ userText: sample.text, ...sample.context });
      if (decision.reason !== 'work-cue') continue;
      expect(
        WORK_CUE_RULES.some((rule) => rule.pattern.test(sample.text)),
        `${sample.id} 未命中任何词表规则`,
      ).toBe(true);
    }
  });

  it('按误判成本分层：显式动作优先于领域对象，实时领域词先于实时追问兜底', () => {
    expect(matchWorkCueRule('帮我修复界面按钮')?.tier).toBe('action');
    expect(matchWorkCueRule('这个页面打不开')?.tier).toBe('domain');
    expect(matchWorkCueRule('明天会下雨吗')?.tier).toBe('live-domain');
    expect(matchWorkCueRule('今天适合穿什么')).toBeUndefined();
    expect(resolveContextMode({ userText: '今天适合穿什么' }))
      .toEqual({ mode: 'work', reason: 'live-question', toolProfile: 'live' });
  });
});
