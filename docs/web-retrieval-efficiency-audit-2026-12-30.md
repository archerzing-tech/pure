# 联网检索效率审计与改造计划（2026-12-30）

> 状态：**批次 1 已实施，批次 2/3 待实施** | 锚：基线提交 `2b835c95`（v4.15.9）；实测会话 `session_1798639897239_1`；同模型对照会话 `session_1798629717766_1`；对照实跑子会话 `ses_d38ac5100ffeGFYjiZXCA5XCpS` | 范围：以一次「hello → 今天天气如何 → 未来 7 天走势」真机会话为主线，审计 pure 的联网工具面、重复检索、失败噪音与上下文固定成本，给出分批改造计划与验收指标。

## 一、实测数据

用户输入序列（默认城市西安，来自记忆注入）：`hello` → `今天天气如何` → `我想知道未来7天的天气走势`。

| 轮次 | 请求数 | 工具调用 | prompt tokens | completion | 耗时 | 缓存命中 |
|---|---:|---:|---:|---:|---:|---:|
| `hello` | 1 | 0 | 284 | 148 | 2.1s | 0 |
| `今天天气如何` | 5 | 7（5 search + 2 fetch） | 46,085 | 1,271 | 71.7s | 0 |
| `我想知道未来7天的天气走势` | 5 | 8（5 search + 3 fetch） | 96,125 | 2,212 | 95.5s | 0 |
| **合计** | **11** | **15** | **142,494** | **3,631** | **190.0s** | **0** |

`stats.json` 实测：

- 每请求固定成本：`systemTokens` 5,458（第二轮 5,857）+ `toolSchemaTokens` 1,451 = **6,909 tokens/请求**；11 次请求固定前缀合计约 **76k tokens（占 142,494 的 53%）**。`hello` 走轻聊档仅 218 system tokens，天气两问走 `toolProfile: 'live'` 却背 5.5k system。
- 工具结果累积：`toolResultTokens` 422 → 5,227（第一问），5,227 → 16,175（第二问），因为无缓存命中，每轮重发完整历史。
- 明显无效/失败/重复注入内容共 **12,648 字符（≈4,200 token）**，占全部 tool result（27,319 字符）的 46%，在 0 缓存下被后续每个请求反复计费。
- 两轮都撞到宿主研究预算提示（messages 16、31）：`You have spent 4 consecutive web research rounds…`，且都是在第 4 轮结束才出现。

### 1.1 工具调用明细

第一问（7 次）：

| # | 调用 | 结果 |
|---|---|---|
| 1 | `web_search("西安 2026年12月30日 今天天气 实时 气温")` | 返回西安旅游攻略 / 百度地图 / 长安百科 / 市情简介 / 政务网，**5 条全无关** |
| 2 | `web_search("西安天气预报 今天 12月30日 气温")` | 30 天/一个月天气预报聚合页 |
| 3 | `web_fetch("http://www.weather.com.cn/weather/101110101.shtml")` | HTTP 403，四级降级全败 |
| 4 | `web_fetch("https://www.sina.cn/news/article/comos_nkfwiwu1431088.html")` | 命中当日天气文章（有用） |
| 5 | `web_search("\"12月30日\" 西安 天气 -2 7 多云")` | 百度跳转链接列表 |
| 6 | `web_search("\"2026年12月30日早间天气预报\" 西安 气象台")` | 相关 snippet |
| 7 | `web_search("西安 12月30日 午后气温回升至8℃ 空气相对干燥")` | 追同一 snippet，边际收益极低 |

第二问（8 次）：

| # | 调用 | 结果 |
|---|---|---|
| 8 | `web_search("西安市气象台 2026年12月30日16时 未来一周 天气预报 1月3日 1月4日")` | 百度跳转链接列表 |
| 9 | `web_search("西安 未来7天天气预报 2026年12月30日 1月5日 气温")` | 百度跳转链接列表 |
| 10 | `web_search("\"未来一周西安以多云到晴为主\" \"元旦期间迎来明显降温\" 西安新闻网")` | 命中决定性新浪文章标题与链接 |
| 11 | `web_fetch("https://m.tianqi.com/xian/7/")` | 7 天页，数值与气象台略有差异 |
| 12 | `web_search("… 气温 1月1日 1月2日")` | 与 #10 同义重搜 |
| 13 | `web_fetch("https://www.xiancn.com/")` | 5,728 字符站点导航首页，**零天气信息** |
| 14 | `web_search("site:sina.cn \"未来一周西安市以多云到晴天气为主\" …")` | 全后端 No results found（3,038 字符后端错误清单） |
| 15 | `web_fetch("http://www.baidu.com/link?url=…")` | 跳转命中 #10 已指向的新浪文章，拿到逐日预报（决定性） |

15 次中至少 4 次完全无效（#1、#3、#13、#14），#6/#7、#12/#14 是对同一事实的重复追查；#15 的链接在第 3 轮（#10）已出现，却因跳转链接未展开而多绕一轮。

## 二、同模型对照

| | 本会话（pure WorkBuddy hy4.1-flash-free） | `session_1798629717766_1` 天气轮（同模型/同宿主） | OpenCode 子 agent 实跑（hy4-flash-free） |
|---|---|---|---|
| 输入 | hello → 今天天气 → 未来 7 天 | hello → 今天天气如何（默认西安） | 同本会话三条消息 |
| 请求数 | 11 | 3（仅天气轮） | 8 |
| 工具调用 | 15 | 3（2 search + 1 fetch） | 9（含 3 次失败） |
| prompt tokens | 142,494（cacheHit 0） | 22,952（仅天气轮） | 输入 17,065 非缓存 + 82,432 缓存读=99,497 |
| 输出 | 3,631 | 456 | 2,624 + 推理 3,877 |
| 耗时 | 190.0s | 27.3s（天气轮） | 98.2s |

说明：sub-agent 工具集不同（可用 `shell + curl` 直连 Open-Meteo/wttr.in，pure 只有网页 search/fetch），且 OpenCode 侧命中前缀缓存；其第一问也非一次命中（8 次调用含 3 次失败），但第二问复用落盘 JSON，**零联网**。同一模型在 pure 自己的前一会话可用 3 请求 / 23k prompt 答好天气第一问，证明主要差距在策略与工具可达性，而非模型能力。

## 三、问题清单（按代码定位）

### A. 工具面与结构化快路（最高优先级）

1. **`live` 档声明了不可达的工具（死配置）**
   - `src/shared/contextMode.ts:67-75` 的 `LIVE_TURN_TOOL_NAMES` 包含 `web_public_api`、`researcher_web`、`researcher_docs`。
   - `src/coding-agent/ToolRegistry.ts:280-290,307-336` 只常驻 `CORE_TOOL_NAMES`（`src/shared/toolDefs.ts:581`），其中 web 工具只有 `web_search`/`web_fetch`；`web_public_api`（`toolDefs.ts:284`）、`researcher_*` 属 deferred。
   - `discover_tools` 不在 `LIVE_TURN_TOOL_NAMES` 中，live 档也没有激活 deferred 的入口。
   - 实测两次 `toolCount=4`，`web_public_api` 从未暴露；天气类请求只能退回网页搜索。

2. **`extractLocation` 解析不了自然语言天气查询，结构化快路永不命中**
   - `src/tools/impl/publicApi.ts:78-82`（`WEATHER_WORDS`/`TIME_WORDS`/`PUNCT`）与 `:122-128` 实现只剥「今天/明天/如何/温度」等。
   - 实测：
     - `extractLocation('西安 2026年12月30日 今天天气 实时 气温')` → `'西安 2026年12月30日 实时 气温'`
     - `extractLocation('西安天气预报 今天 12月30日 气温')` → `'西安 预报 12月30日 气温'`
     - `extractLocation('西安 未来7天天气预报 2026年12月30日 1月5日 气温')` → 混入日期与「未来7天/气温」
     - `classifyIntent` 判成 `weather` 且长度 ≤40 → 进入 `resolveWeather` → `geocode` 失败返回 null → 调用方回退网页搜索。
   - GUI 的 `web_search` 本来先走 `directPublicApi`（`src/ui/TauriToolAdapter.ts:2551-2561`），因此这些 query 全部错过 Open-Meteo 直查。

3. **默认城市兜底失效**
   - 本机配置 `city = "xian，china"`。
   - `publicApi.ts:347-357` 仅在 `extractLocation` 为空时用 `opts.location`，而上述提取几乎不为空；即使走到兜底，实测 Open-Meteo geocoding：`xian，china` 无结果、`xian` 首位命中湘潭市、`Xi'an`/`西安` 正确命中西安。缺少标点/国家后缀归一与候选消歧。

4. **结构化天气只给 3 天，缓存键绑死 query 原文**
   - `publicApi.ts:364` 请求 `forecast_days=3`，`:374-386` 仅格式化 3 天，无法覆盖「未来 7 天走势」。
   - `publicApi.ts:68-71` `publicApiCacheKey` 含原始 query；`weather` TTL 20 分钟（`:53`），同一城市换问法即 miss，后续追问无法 `[cached]` 复用。

### B. 重复检索、结果质量与失败噪音

5. **CJK 相关性门过松，垃圾结果放行**
   - `src/tools/impl/webSearch.ts:955-968` `resultsRelevant`：覆盖 ≥2 个 bigram 或覆盖率 ≥50% 即放行；`:934-946` `significantCJKBigrams` 会把「今天天气」切成 `今天/天天/天气`（重叠过计）。
   - 首条 query 的 bigram `[西安, 今天, 天天, 天气, 实时, 气温]`，5 条无关结果覆盖 `西安` + 百度地图的「实时路况」=2 → 放行（会话 msg 5），实际主题词「天气/气温」零覆盖。
   - Rust 侧存在镜像实现（`src-tauri/src/lib.rs` `results_relevant`），须同步修改。

6. **只有精确缓存，没有会话级语义去重/检索账本**
   - `webSearch.ts:89,104-117,1573-1579`：`normalizeQuery` 精确归一 + 15 分钟 TTL；`pageCacheKey` 仅精确 URL/selector/maxChars。
   - 第二问 4 轮搜索本质在找同一篇气象台预报（加引号、加日期尾巴、换 `site:`），字符串不同全部 miss；百度/Sogou 跳转链接未还原真实 URL，同一目标页换写法即换缓存键。
   - 没有对「相似 query 已执行」「该 URL 已抓过」「这些事实已在上下文」做会话级判断。

7. **抓取页无「首页/导航页」质量门槛**
   - `https://www.xiancn.com/` 返回 5,728 字符全站导航（msg 27），0 条天气事实；`web_fetch` 仅在 >8k 字符时走 LLM 压缩（`TauriToolAdapter.ts:1192-1196`），5.7k 垃圾原样进上下文。

8. **失败文案过长且重复注入**
   - `webSearch.ts:1860-1910`：全后端无结果时输出所有后端名（8 个）与逐个错误原文，msg 29 达 3,038 字符。
   - `web_fetch` 403：错误正文（`src-tauri/src/web_scrape.rs:1467`，334 字符）经 `src/shared/netGuard.ts:553` 追加中文降级指令；随后 `AgentLoopEngine.ts:3139-3150` `degradationNote` 再把同一错误摘要（上限 `:430` 300 字符）+ 指令作为 internal user 消息注入（msg 9，966 字符）。同一失败在历史里存两份，后续每请求重付。

9. **研究预算提示太晚且可循环**
   - `AgentLoopEngine.ts:90` `RESEARCH_ROUND_LIMIT = 4`：第 4 轮结束才提示（msg 16、31）。
   - `bumpResearchStreak`（`:3161-3169`）触发后 `streak` 归零，模型无视可再跑 4 轮；无「连续无新事实」的提前收敛判据。

### C. 上下文固定成本与提示

10. **提示词/工具描述缺少「跨追问复用」与「结构化优先」**
    - `src/shared/PromptAssembler.ts:298` 只教 `web_search/web_fetch`，未提结构化直查与复用已抓数据；`:224-226` 称 deferred 工具的存在线索由 `discover_tools` 描述承载，但 live 档看不到 `discover_tools`。
    - `src/shared/toolDefs.ts:224-246` 的 `web_search`/`web_fetch` 描述只讲失败时换词，未讲不要对已取得的事实重复检索、天气/趋势优先抓宽窗口权威页。

11. **旧 web 工具结果永久原样重发**
    - `toolResultTokens` 422→16,175；失败文案、导航首页、无关结果无滚动压缩/摘除，直到上下文压缩才处理。

## 四、改造计划

### 批次 1：让结构化快路真正通（低风险，预计砍掉 ≥70% token）

1. **修 `extractLocation` 与日期/范围清洗**（`src/tools/impl/publicApi.ts:78-82,122-128`）
   - 清洗 `\d{4}年\d{1,2}月\d{1,2}日`、`\d{1,2}月\d{1,2}日`、`未来\s*\d+\s*天`、`一周`、`实时`、`走势`、`预报` 等；地点取清洗后的首个有效 token。
   - geocode 失败时回退 `config.city`；规范化全角标点/国家后缀，英文城市名用 `Xi'an` 形态并对候选做消歧（避免 `xian` 命中湘潭）。
   - 回归用例覆盖本会话 5 条真实 query 与默认城市。
2. **天气结构化结果扩到 7 天，缓存按城市**（`publicApi.ts:361-387,68-71`）
   - `forecast_days=7`（可含 wind_gusts 字段），逐日输出最高/最低/天气/降水概率；缓存键改为 `weather + normalized location + days`，同城追问 `[cached]` 零网络。
3. **让 live 档真正可达 `web_public_api` / `researcher_*`**（`contextMode.ts:67-75`、`ToolRegistry.ts:307-336`、`src/ui/chat.ts:6661-6674`）
   - live 档直接带出这些工具（作为常驻前缀之后追加，避免破坏前缀缓存），或把 `web_public_api` 加入 live 常驻；单测断言 live 工具表包含 `web_public_api`。
4. **收紧相关性门并同步 Rust 镜像**（`webSearch.ts:955-968` + `src-tauri/src/lib.rs`）
   - 条件改为 `covered >= 2 && covered/sig.length >= 0.5` 或要求主题 bigram 命中；避免「今天天气」重叠 bigram 过计；添加本会话垃圾结果回归用例。
5. **压缩错误输出、去掉重复注入**
   - `webSearch.ts:1860-1910` 失败文案压到 ≤300 字，不列全部后端名/错误原文；`web_fetch` 403 文案压短；`AgentLoopEngine.ts:3139-3150` 若 tool result 已含 do-not-retry 指令，不再重抄错误摘要。

**批次 1 验收基线**（重放 `session_1798639897239_1`）：第一问 ≤2 请求 / ≤2 工具调用；第二问 ≤1 请求 / 0–1 工具调用；prompt tokens ≤35k；0 次研究预算告警；答案保留今日实况、7 天逐日、数据时间与来源。

### 批次 2：收口与防重复（中等改动）

6. **研究预算提前 + 硬收口**（`AgentLoopEngine.ts:90,3161-3169`）
   - 第 2 轮软提醒、第 3 轮 wrap-up、第 4 轮起本回合拒绝继续 web 检索或 handover；不再触发后清零重计。
   - 增加「结果域名/snippet 与已见过重合 → 无新事实」判据，提前收敛；wrap-up 明示复用已抓数据回答后续追问。
7. **会话级检索账本**（`webSearch.ts` + 适配层）
   - 近期 query token/bigram 相似度去重，相似 query 直接提示复用或换核心词；URL 归一（去 utm、展开百度/Sogou 跳转）扩展页缓存；缓存命中带 `[cached]` 标记。
8. **首页/导航页质量门**（`web_fetch` 抽取层）
   - 链接密度高/句子密度低时返回短提示「像首页/导航页，改用具体文章 URL」，不灌入长导航文本；搜索聚合页/30 天预报页降权。
9. **live 档系统提示瘦身**（`PromptAssembler.ts`/`Harness`）
   - 为 `toolProfile: 'live'` 单独装配精简 system（身份 + 语言 + 事实/可视化/工具规则），不背 work 档契约，预计每请求省 2–3k tokens。

### 批次 3：结构性降本（较大改动）

10. **旧 web 工具结果滚动压缩**：保留最近 2 轮原文，更早的搜索/抓取结果压成一行摘要（来源 + 结论 + 时间），把 `toolResultTokens` 控制在 ~4k；细节经 `recall_history` 回取。
11. **结果源权威加权**：气象局/政府/官方媒体优先进结果并展示域名；解析百度跳转展示真实来源。
12. **评测固化**：把本会话与 `session_1798629717766_1` 做成 replay 回归，指标固定为请求数、工具调用数、非缓存 prompt token、重复 query 数、首页抓取数、答案事实准确率。

## 五、实施顺序建议

优先落批次 1 的 **1 → 2 → 4 → 5 → 3**：仅 1+2 两项即可让同类天气会话从 11 请求 / 142k prompt 降到个位数请求与约 1/4 token；3 使结构化入口对模型可见；4+5 降低兜底时的垃圾与失败成本。每批完成跑 `bun run typecheck`、`bun run lint:conventions`、相关单测与重放验收，并回填本文件状态行与 CHANGELOG。

## 六、批次 1 实施记录（2026-12-31）

- **结构化天气快路**：`extractLocation` 清洗日期、范围、走势/实时与口语问法噪声，英文保留多词地名；`normalizeWeatherLocation` 归一全角标点、国家后缀并把 `xian` 映射到 `Xi'an`；geocode 取 5 个候选，按名称精确匹配后取人口最大者，提取地点失败时回退默认位置。预报扩为 7 天逐日，天气缓存键改为「归一城市 + 天数」，真机会话第二问命中默认城市缓存。
- **live 工具面**：`filterToolsForProfile(..., 'live')` 在常驻工具之后补齐 deferred 的 `researcher_web` / `researcher_docs` / `web_public_api`，白名单不再落在空集上；追加位置稳定，不改写常驻前缀。
- **相关性门**：`significantCJKBigrams` 去掉叠字 bigram（如「天气」切出的「天天」）；`resultsRelevant` 改为同时要求覆盖 ≥2 且覆盖率 ≥0.5。Rust 侧已不存在镜像函数 `results_relevant`，未改 Rust。
- **失败噪音**：`web_search` 无结果/全后端失败文案压到 ≤300 字符并截断 query；`netFailureHint` 与 `degradationNote` 遇到结果正文已含 do-not-retry 指令时只保留必要信息，不再叠加同义中文变通说明或重抄错误摘要。
- **验证**：`bun run typecheck`、`bun run lint:conventions`、相关定向测试、全量 `bun test`（7011 pass / 4 skip / 0 fail）。真机会话重放验收待后续复测。
