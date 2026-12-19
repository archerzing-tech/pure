# Pure

**Pure** is a local-first, **multi-agent, self-evolving general agent runtime**: everything you need to get, see, and use — files, commands, search results, charts, and decisions — lives inside one continuous conversation, through a fast terminal CLI or a native desktop app (macOS / Windows). In one sentence: **Pure does not teach the model how to work; it makes sure the model can get the work done.**

Its shape is a set of **open capability surfaces** — tools, plugins, skills, channels, memory — with no prescribed workflow: how a task is done, split, sequenced, or presented is decided by the model at runtime. Pure holds only two things — **the input/output contract**, and **the floor** (permissions, reversibility, auditability, honesty). Its design principle is **"no preaching, but mechanism"**: it never tells the model how to think; it guarantees that work stays executable, observable, verifiable, and revertible. A written decision boundary assigns every piece of runtime and prompt logic to one of four owners — model decisions, system mechanics, physical invariants, and interaction contracts — and system logic that answers "when to act" on the model's behalf is treated as overreach and dismantled.

Positioning rests on **three layers, not two**. The **capability layer** keeps getting thicker: lower integration cost, stronger primitives, truer feedback. The **model layer** keeps up with the frontier: any SOTA generation plugs in at near-zero cost, and evaluations answer what it is good at. The **mechanism layer** — the foundation under both — stays stable: permissions, reversibility, audit, context budgets, cache ordering, verification loops, failure-fact injection. The result is an agent that is **parallel-first** (subagents and tool calls run concurrently inside a visible THINK → ACT → OBSERVE → VERIFY loop that refuses to stop at the first plausible answer), **self-evolving** (experience is written down → retrieved next time → measurably improves the task → attributable and rollback-able; evolution without that closed loop is a liability, not an asset), **open-surfaced** (capability variety is unbounded, but one capability has exactly one authoritative entry and one implementation), **not a yes-man** (it states its own position instead of executing blindly), **visual by default** (charts, diagrams, maps, and cards render directly in the conversation window), and **a human conversation** (interrupt it mid-turn at any moment — your original words reach the model intact and it resumes in place). Its Agent Loop borrows the event-driven, phase-advancing idea of the JavaScript Event Loop; its conversation window is a projection of session state, not a dump of long-term memory — retrieved memory stays in the model context unless the UI explicitly represents it.

<p align="center">
  <img src="https://img.shields.io/badge/version-4.13.19-blue" alt="version">
  <img src="https://img.shields.io/badge/platform-macOS%20|%20Windows-lightgrey" alt="platform">
  <img src="https://img.shields.io/badge/license-MIT-green" alt="license">
</p>

## Five original innovations

1. **An Agent Loop built on the Event Loop idea** — transfers the event-driven, phase-advancing scheduling of the JavaScript event loop into agent execution: a five-state THINK → ACT → OBSERVE → VERIFY → TERMINATE loop consumes tool-result events and advances only on evidence. Failures escalate along `retry → reflect → degrade → stop`; budgets, hooks, locks, and parallel scheduling are built into the loop. It does not stop just because an answer looks plausible.
2. **Internal dialect + external natural language** — the model and runtime exchange runtime facts in a compact, unambiguous internal dialect (for example `[tag] k=v · k=v`), and the GUI, CLI, and IM channels translate the same structure into human natural language. The interface never shows raw dialect; outward interaction stays natural, interruptible language.
3. **Visual, full-scope self-evolution — not just prompts** — a closed loop of observation → attribution → improvement assets goes beyond prompt edits: lessons and error patterns enter a maintained memory store, while skills, subagent roles, role prompt overlays, and solidified tools can be generated, trialed, promoted, or rolled back; health scores, supersession, and decay apply at runtime. Settings → Evolution dashboard shows run trends, strategy effects, team roster, experience contributions, evaluation trends per version, and regression alerts — attributable and revertible.
4. **Conversation you can join at any moment — no waiting for the turn to end** — talk to the agent mid-turn: your original words reach the model intact, without waiting for it to finish or losing context. Each interjection is routed three ways: inline (fold into the current run), sideline (park for later), or new_task (start a separate task). The agent can truly pause and resume in place, and running branches can be paused or stopped on the model's own call.
5. **Rich rendering and consumption — what you need and what was produced, shown right in the chat** — the model emits fenced forms directly (charts, Mermaid/PlantUML diagrams, maps, SVG/paint, formulas, tables, foldable blocks), and the GUI renders them in place as readable, visual rich text; artifact cards surface the files written in the turn. A presentation library picks the right form for the purpose and can be extended, while render-validation results (repaired or not, failure reason) flow back to the model — a produce → render → validate → fix loop in which the model also consumes the outcome. CLI and IM channels degrade automatically to text or ASCII wireframes.

---

## Product visuals & architecture

<p align="center">
  <img src="docs/screenshots/pure-ui-default.png" alt="Pure GUI default surface (landing view)" width="720" />
  <br />
  <em>Pure GUI — the calm default surface: session rail, hero prompt, and status bar (real screenshot, dark theme)</em>
  <img src="docs/screenshots/tu1.png" alt="Pure GUI at work — three parallel tool cards (two Edit, one Bash) beside the reasoning text that explains a verifier bug (real screenshot, dark theme)" width="720" />
  <br /><br />
  <img src="docs/screenshots/tu2.png" alt="Pure GUI rendering an eight-day cycling plan — route map with per-day markers above a day-by-day table (real screenshot, dark theme)" width="720" />
  <br /><br />
  <img src="docs/screenshots/tu3.png" alt="Pure GUI rendering inline charts — per-day mileage bars above a daily temperature line chart (real screenshot, dark theme)" width="720" />
  <br />
  <br /><br />
  <img src="docs/screenshots/event-loop-agentloop-comparison.svg" alt="Classic JavaScript Event Loop compared with Pure AgentLoop" width="720" />
  <br />
  <em>Conceptual comparison: classic JavaScript Event Loop scheduling beside Pure's evidence-driven AgentLoop (with its request preflight); based on the <a href="https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Execution_model">MDN execution model</a> and <a href="https://nodejs.org/learn/asynchronous-work/event-loop-timers-and-nexttick">Node.js Event Loop overview</a></em>
  <br /><br />
  <img src="docs/screenshots/pure-loop-memory.svg" alt="Pure layered architecture — GUI/CLI surfaces, shared control plane, agent core, Rust IPC, and evolving memory" width="720" />
  <br />
  <em>Architecture diagram — GUI and CLI share one control plane and prompt compiler, driving a layered agent core (Coding Agent → Harness → Engine → Adapter) over a Rust/Tauri IPC layer, with project-scoped evolving memory alongside</em>
</p>

The visuals above are intentionally part of the documentation: the UI keeps configuration progressive and predictable; the preflight turns every request into an assessed, probed, and confirmed decision; and the runtime turns every tool result into evidence and every verified outcome into a candidate lesson.

---

## What makes Pure different

Pure is not just a chat window with shell access. Its unique design is the combination of **evidence-driven execution**, **separated presentation and model context**, and **memory that is maintained rather than accumulated**.

### 0. Advantages, uniqueness, and differences at a glance

**优点 / Advantages**

- **证据驱动，而不是“看起来合理就停”** — THINK → ACT → OBSERVE → VERIFY 循环只在验证证据支持时才终止；验证失败会带着证据回环重试，绝不静默交出一个未经证实的答案。失败按 `retry → reflect → degrade → stop` 逐级升级，并识别“重复调用同一条死胡同”。
- **主动预检，不是全盘接受** — 请求进入前先做意图 / 风险 / 可逆性分析 + 逻辑陷阱检测；高风险操作必须显式确认（GUI 硬门控、CLI 关闭自动批准），破坏性动作永远无法未经批准发生。
- **会进化、可维护的记忆** — 不是第二个聊天记录：成功会话压成可复用的 lesson，按多维健康分（时间 × 可信度 × 使用频率 × 取代状态）走 `active → degraded → dormant → delete`，新策略取代旧策略，闲置的衰减。
- **上下文管理独立于任务复杂度** — 自动 / 手动压缩、可检查、可逆；tool-call 组原子保留，provider 请求永远合法；展示层转录与模型上下文分离，不会被展示内容污染下一次请求。
- **GUI 与 CLI 共享同一套决策** — `requestWorkflow` / `PromptAssembler` / `adaptiveControl` 一次编译、两个表面一致，不会 GUI 一套判断、CLI 另一套判断。
- **本地优先 + 隐私** — 提示词可观测性只记 hash / 长度、不存原文；API key 走 Rust 中转，不进 JS 上下文；web 结果缓存到本地并在 CLI / GUI 间共享。
- **可复现的评测基线** — 15 个确定性 fixture（bugfix / feature / refactor / multi-step / recovery / guardrail / long-context / repo-scale / performance，含 4 个困难组 + 2 个极端组）+ 真实 Bun 验证命令，作为每次发布的回归门；真实 provider 的成绩与成本记在 `evals/BASELINE.md`，并由 `eval:snapshot` 同步到设置页的进化仪表盘。

**独特之处 / What's unique**

- 把 JavaScript 事件循环的“阶段推进、事件驱动”思想移植到 agent：责任从“跑回调”变成“跑工具、验证结果、维护项目记忆”。
- **会话记忆 ≠ UI 转录**：V2 快照分三层（`modelContext` / `transcript` / `uiState`），历史恢复时展示层无法反向污染下一次 LLM 请求。
- **能力缺口诚实协议**：模型不做它没有的能力——需要 OCR / PDF / 音频 / 视觉时会自己查找并安装 skill 或工具、验证可用后再用，并告诉你装了什么。
- **逻辑陷阱逃生**：失败后提示“重读原始请求”，识别自相矛盾 / 不可能的前提，换一个解释而不是死磕同一条路径。
- **失败记忆**：**每一次**失败的执行都会在后续思路中降级——同会话内下一次思考前被显式告知“不要重复完全相同的调用”；会话结束时未恢复的失败（包括被放弃的单一失败）一律沉淀为 `error_pattern`（带原始请求作检索锚点），未来会话在 `<session_memory>` 里被告知“别重复这个调用”；已验证的成功经验以更高优先级注入并排在错误教训之前。

**与其他 coding agent 的差异 / How it differs**

大多数 agent 用“它能调用什么工具”来定义自己；Pure 用“工具调用之后发生什么”来定义自己（见下表）：执行是状态机、经验是受维护的库、完成以验证证据为准，而不是以“生成了回答”为准。

Most coding agents are described by the tools they can call. Pure is defined by **what happens after a tool call**:

| | A basic tool-calling assistant | Pure |
|---|---|---|
| **Execution** | Prompt → tool → answer | A visible `THINK → ACT → OBSERVE → VERIFY` loop that can continue until the evidence supports completion |
| **Failure** | Retry the same path or stop with an error | Escalating recovery: `retry → reflect → degrade → stop`, with repeated-error and logical-trap detection |
| **Context** | Conversation history grows or is manually reset | Checkpoints, context trimming, and project-scoped memory keep the next turn focused |
| **Learning** | Preferences are usually re-explained by the user | Compact lessons from successful work, failed tools, and harvested preferences are retrieved on similar tasks; explicit project conventions can also be stored or imported |
| **Memory hygiene** | Old context accumulates indefinitely | Health scores, usage signals, superseding, and decay move stale lessons through `active → degraded → dormant → delete` |

This is not a claim that every other agent behaves identically; it is Pure's design choice: **execution is a state machine, and experience is a maintained library**.

### 1. The Agent Loop: evidence before completion

Pure's engine is a streaming five-state event loop inspired by the Event Loop model used by JavaScript engines. It is not a JavaScript runtime loop; it adapts the same phase-oriented, event-driven way of thinking to agent execution, so each tool result becomes an observable event that drives the next phase:

<p align="center">
  <img src="docs/screenshots/event-loop-agentloop-comparison.svg" alt="JavaScript Event Loop and Pure AgentLoop comparison" width="720" />
</p>

```text
THINK → ACT → OBSERVE ──┐
  ↑                     │
  └────────── VERIFY ←──┘
              │
          TERMINATE
```

The analogy is deliberately limited: JavaScript's runtime schedules callbacks and microtasks; Pure schedules reasoning, tools, observations, verification, and recovery. The borrowed idea is the continuously advancing, event-driven phase model — the agent-specific addition is that Pure refuses to terminate on plausibility alone.

- **THINK** — plan the next move with the current request, tools, budget, and relevant memory.
- **ACT** — execute tool calls with permissions, file locks, parallel read-only work, and serialized writes.
- **OBSERVE** — put tool results back into the working context as evidence, not as an invisible side effect.
- **VERIFY** — when a verifier is configured, run it before calling the task complete. The built-in CodingAgent/CLI path includes rule-based checks; integrations can supply a custom verifier. A failed verification loops back to THINK with a reflection note.
- **TERMINATE** — complete after configured verification passes, or stop safely when no verifier is configured or the budget, policy, or user signal requires it.

The loop has explicit budget tracking (turns, tokens, tool calls, and time), lifecycle hooks, and failure recovery. Repeated identical failures are recognized as a dead end; the agent is told to change approach instead of grinding the same call.

### 1.5 Proactive preflight: think before changing

Before a coding request reaches the execution loop, `Planner` performs a lightweight intent and risk assessment. It considers what the user is asking, the likely blast radius, reversibility, and whether a read-only probe can reduce uncertainty:

| Assessment | Default behavior |
|---|---|
| **Low risk** | Read the relevant content, execute directly, and verify the result. Small single-file artifacts stay on this path. |
| **Medium risk** | Explore the workspace read-only first, then make a narrow change and verify it before expanding scope. |
| **High risk** | Explain impact, reversibility, and a safer/narrower alternative; both GUI and CLI require explicit interactive approval before any write or destructive command. The CLI remains auto-approved by default for ordinary turns, while `--prompt-on-tool` adds interactive confirmation for every tool call. |

Both surfaces also run a **character kernel** whose decision face feeds these thresholds (see the Character kernels note in the CLI section): the default kernel keeps every value above byte-for-byte, while the opt-in 工匠慢线 plans simple jobs and confirms each step.

This is a strategy layer, not a replacement for per-tool permissions. CLI and GUI may present the assessment differently, but both receive the same functional contract in the request context. A new high-risk follow-up also reopens the safety review instead of silently continuing an earlier plan.

### 1.55 Unified request workflow: evidence before action

The request lifecycle is compiled once by `src/shared/requestWorkflow.ts` and consumed by both GUI and CLI. The compiler combines the request, Planner assessment, explicit mode, active plan state, and available tools into a small dynamic decision: `direct`, `probe`, `plan`, or `confirm`. It also produces the request-scoped Prompt fragments instead of making each surface reconstruct them independently.

```text
intake → assess → [read-only probe when required and available]
       → [task-specific plan when useful] → [approval when required]
       → execute → verify → deliver
```

The workflow is deliberately a compiler, not a fixed task script: the LLM still chooses the concrete files, steps, delegation, and verification from workspace evidence. `probeRequired` and `probeAvailable` remain separate, so a missing workspace or disabled tool is reported as a capability limitation rather than silently pretending that discovery happened. After the GUI's task-specific LLM analysis, the final risk assessment is recompiled into the user-turn context before execution. The GUI may show this extra streamed analysis as a user-facing thinking card; the CLI intentionally skips a second preflight model round and lets the main execution LLM plan from the same compiled evidence, keeping latency and cost lower. Both surfaces retain the same conservative rule-based safety floor and per-tool permission gate.

### 1.56 Adaptive runtime control: change the strategy, not the safety boundary

The first-stage adaptive control plane lives in `src/shared/adaptiveControl.ts` and runs inside the shared Harness path used by CLI and GUI. Each turn compiles a strategy from live signals — workspace capability, available tools, verifier availability, local time, retrieved procedures, and recent failure/verification evidence — then injects it into a separate `<adaptive_context>` fragment.

The strategy can change exploration depth, verification strength, delegation preference, recovery posture, and unattended-local autonomy. It is a recommendation, not a fixed task script: the model must revise it when new evidence disagrees. Permissions, path boundaries, destructive-operation confirmation, execution budgets, and verifier evidence remain programmatic invariants and cannot be weakened by adaptive context.

A completed run records the selected strategy alongside its outcome. Only runs with real verification evidence promote the strategy note into reusable `procedure` memory; unverified output is retained as session information but cannot teach future runs to trust an unproven path. This makes the same request capable of taking different paths as the workspace, time, tools, memory, and evidence change without allowing self-improvement to bypass safety controls.

### 1.6 Context compaction: automatic, inspectable, reversible

Context management is independent of task complexity. `ContextEngine` keeps the current system messages, folds older compaction summaries, retains complete assistant/tool-call groups, removes invalid dangling tool fragments, and trims older conversational groups by message and estimated-token budgets. LLM summarization is best-effort: if it fails, the bounded recent window still reaches the model and the UI reports that older messages were trimmed without a summary.

Compaction does not encode a fixed number of plan steps, Todo items, or verification stages. Those remain model- and task-dependent. The CLI REPL exposes `/compact`; the GUI composer exposes `⌁`. Both actions prepare the next execution context without deleting the visible transcript. Automatic GUI pre-compaction uses the same engine during idle time, while the CLI and Harness invoke it before a continuation when needed.

### 1.65 Session memory and UI transcript are separate

The GUI does not treat everything visible on screen as LLM memory, and the conversation window is not a direct view of long-term memory. It is a projection of session state: V2 session snapshots have three explicit layers: `modelContext.messages` contains the canonical messages sent to the next LLM request; `transcript` stores UI-only analysis, reasoning phases, tool parameters/results, rich Markdown, and artifact cards; `uiState` stores UI runtime state such as the plan cursor and paused-plan status.

History restore first loads `modelContext.messages` back into the agent, then `src/ui/transcriptProjection.ts` maps `transcript` into user messages, analysis cards, thinking phases, tool rows, assistant replies, assessment cards, and artifact cards for the UI renderer. This mapping is the source of the visible conversation; long-term memories are not copied directly into it. Retrieved memories are instead injected into the model's dedicated `<session_memory>` context, while legacy `displayContent`-style fields never backfill an empty model message. Presentation data therefore cannot contaminate the next LLM request, and context compaction changes only the model window without deleting the visible transcript.

Legacy `StoredMessage[]` data is migrated to V2 on read. Tool calls are paired by `toolCallId`; unreturned calls replay as stopped rows; older sessions without `toolExec` recover tool metadata from the tool message and its preceding call. See [`docs/session-persistence-and-transcript.md`](docs/session-persistence-and-transcript.md) for the field contract, save/restore flow, compatibility rules, and optimization roadmap.

### 1.7 Prompt observability: inspect the agent without storing secrets

Pure includes a local-first observability path for prompt assembly and agent runs. The compiler records fragment selection, provider/model budget, tool-schema cost, and trace correlation; the Harness records event counts, tool durations, usage, verification status, and terminal outcome. By default, observations retain lengths, hashes, and structured metadata — not raw prompts, tool arguments, command output, or final answers. An explicit JSONL sink is available for evaluation and debugging runs.

### 1.8 Real coding-task evaluation baseline

The repository includes 15 deterministic fixtures (bugfix / feature / refactor / multi-step / recovery / guardrail / long-context / repo-scale / performance, four of them a hard tier plus two extreme ones), isolated per task in disposable workspaces and checked by real Bun verification commands. Run without `--agent` for the `0/15` control sanity baseline, or run the real CodingAgent executor against a provider:

```bash
bun run eval:baseline
PURE_EVAL_API_KEY=... bun run eval:baseline -- --agent deepseek-openai --strict --report evals/model.latest.json
PURE_EVAL_TRACE=evals/traces.jsonl bun run eval:baseline -- --agent deepseek-openai
```

Reports separate agent completion from verification success and include fixture hash, runtime, provider/model, prompt version, usage, duration, and cost metadata. The baseline is a reproducible regression gate, not a replacement for SWE-bench or Terminal-Bench.

### 2. Memory that evolves with the project

Pure's memory is not a second chat transcript. The Harness turns a completed session into compact, reusable entries such as:

- **User preferences** — language, framework, tooling, or style choices extracted from what the user explicitly states.
- **Procedures and successful patterns** — what worked, why it worked, and how it was verified; successful sessions write both a reusable lesson and a shorter procedure.
- **Project conventions** — workspace rules that are explicitly captured or imported, stored with the project path rather than mixed into a global memory pool.
- **Error patterns** — dead ends and recovery paths, including calls that should not be repeated.

At the start of a similar task, Pure retrieves only the top relevant memories and injects them into a dedicated `<session_memory>` prompt section. GUI/CLI project isolation prevents one repository's conventions from silently leaking into another.

Retrieval uses local WASM embeddings when available, with a keyword-search fallback when the model, network, or runtime is unavailable. Memory stays useful over time through a multi-dimensional health score (recency, credibility, usage, and superseded state): new lessons can supersede outdated ones, while idle entries decay from active to degraded to dormant and eventually disappear. The GUI exposes diagnostics, forgetting-speed controls, and JSON/Markdown export/import.

> **The practical difference:** Pure can remember *"this project prefers X"* and *"that exact failed call is a dead end"* without replaying the entire previous session.

### Features

- **Terminal CLI** — One-shot prompts or interactive REPL with streaming output
- **Desktop GUI** — Native macOS / Windows app (Tauri) with Notion-style sidebar and settings
- **Multi-provider** — DeepSeek, Qwen, GLM, OpenAI, OpenRouter, NVIDIA, Moonshot, MiniMax, Ollama, plus custom OpenAI-compatible endpoints; per-phase model routing (a strong model for THINK, cheaper ones for wrap-ups)
- **IM channel gateway** — Reach the agent from Feishu / DingTalk / QQ / built-in WebChat over outbound WebSocket long connections — no public IP or callback URL needed. Includes a pairing gate, per-peer rate limits, permission-bound session bindings, and a read-only **session dashboard** served on the WebChat page (see which sessions are running or done from your phone). See [docs/channel-setup.md](docs/channel-setup.md)
- **Self-correcting Agent Loop** — THINK → ACT → OBSERVE → VERIFY → TERMINATE with budgets, hooks, locks, and recovery policy
- **Interjection while running (插话)** — talk to the agent mid-turn instead of waiting for it to finish: your original words reach the model intact, each interruption is judged inline (fold into the current run), sideline (park for later), or new-task, and the agent can be truly paused and resume in place; mid-run branches can be paused or stopped on the model's own call via `stop_branch`
- **Network intelligence (路由脑)** — route health learning with exponential dead-route backoff, warm-up pool with fastest-path arbitration, GitHub acceleration on evidence-driven auto mode, and gateway/proxy interception reported in plain language (who blocked it, what you can do) instead of a cryptic "interrupted after repeated failures"
- **Character kernels (人格轨道)** — choose how the agent works, not just how it talks: veteran-fast by default (land it now, bad news first), craftsman-slow as the opt-in careful line (see CLI usage below)
- **Evolving project memory** — Semantic retrieval, keyword fallback, decay, superseding, diagnostics, and export/import
- **Subagent Orchestration** — Spawn file-pickers, code-searchers, web researchers in parallel
- **MCP Protocol** — Connect Model Context Protocol servers for extensible tooling
- **Proactive preflight** — Classify intent, impact, reversibility, and risk before acting; probe medium-risk work and require explicit confirmation for high-risk changes in both GUI and CLI (or use CLI `--prompt-on-tool` for every tool call)
- **Unified request workflow** — Shared GUI/CLI intake, probe, plan, confirmation, execution, and verification decisions with dynamic request-scoped Prompt context
- **Adaptive runtime control** — Environment- and evidence-aware exploration, delegation, recovery, verification, and unattended-local strategy selection shared by CLI, GUI, and Harness
- **Permission System** — Four modes: YOLO (auto-approve), NORMAL (prompt per write), PLAN (read-only), DONT_ASK (silent block)
- **Session Persistence** — Checkpoint-based state with resume support (`pure --resume`)
- **Current-session undo** — CLI `/undo` and GUI ↶ restore the latest successful write batch; restores only when the workspace has not been changed afterward
- **Context compaction** — automatic bounded history plus CLI `/compact` and GUI `⌁`; tool-call pairs stay valid, provider/model-aware prompt budgets count message + tool/MCP schema tokens, omit low-priority fragments first, support custom model metadata, and emit diagnostics when content is omitted
- **Prompt observability** — local trace correlation across PromptAssembler and Harness, privacy-preserving hashes, bounded memory storage, and opt-in versioned JSONL export
- **Coding-task evaluation** — isolated real fixtures, control baseline, provider-backed CodingAgent runner, verification-only scoring, usage/cost metadata, and strict CI-friendly exit codes
- **Fault-tolerant parsing** — Repair malformed JSON, Mermaid, and SVG before surfacing an error
- **Auto-updater** — GUI checks for updates via signed `.app.tar.gz` artifacts
- **Deferred tool discovery** — the resident tool table carries only the daily loop; long-tail and MCP tools surface on demand via `discover_tools`, keeping per-request token cost small
- **Agent-operable settings** — every settings switch is semantically operable by the agent itself; the on-disk `~/.pure/config.json` is the source of truth and the GUI is just a view
- **Multi-language UI** — English / Chinese interface

> 📖 中文文档 → [README_zh.md](README_zh.md)

---

## Quick Start

### 1. Download

On the [Releases](https://github.com/archerzing-tech/pure/releases) page, pick the file for your system:

| System | Download | Install |
|---|---|---|
| macOS (desktop app) | `pure_<version>_x64.dmg` | Double-click to mount it, then drag `pure.app` into `/Applications` |
| Windows (desktop app) | `pure_<version>_x64-setup.exe` | Double-click and follow the installer |
| macOS (terminal CLI) | `pure_x86_64` | Rename the file to `pure`, put it in your PATH (for example `/usr/local/bin/pure`), then `chmod +x pure` |
| Windows (terminal CLI) | `pure.exe` | Put the file in a folder that is in your PATH (for example add `C:\Tools\pure.exe`'s folder to PATH) |

> Replace `<version>` with the version you download, for example `pure_4.13.19_x64.dmg`. The files `pure_x64.app.tar.gz`, `.sig`, and `latest.json` are for auto-update. You do not need to download them by hand.

You can also build from source (both the desktop app and the CLI need [Bun](https://bun.sh) installed first):

```bash
curl -fsSL https://bun.sh/install | bash   # install Bun
git clone https://github.com/archerzing-tech/pure.git
cd pure
bun install
bun run gui:build                            # desktop app → src-tauri/target/release/bundle/
bun run cli:build                            # CLI → ./pure
```

### 2. Configure the LLM (required first)

Pure has no built-in model. Before you can ask anything, paste in an API key for a model provider. Get a key from the provider, then paste it into Pure.

**Desktop app:** open the app, click the gear at the bottom left to open **Settings → LLM**:

1. Click **Choose provider** and pick a provider you have a key for (DeepSeek, Qwen, GLM, Moonshot, MiniMax, OpenAI, OpenRouter, NVIDIA);
2. Paste your key into **API Key** (known providers already have their endpoint set — you do not need to enter an address);
3. Open **Manage model library** and confirm the default model (the default is fine for most people);
4. Click **Test connection**. When it says "Connected", you are done.

**Terminal CLI:** run

```bash
pure config        # pick a provider, paste the API key, saved to ~/.pure/config.json
```

Or use an environment variable instead (no config file; good for scripts):

| Provider | Environment variable |
|---|---|
| DeepSeek | `DEEPSEEK_API_KEY` |
| Qwen / DashScope | `DASHSCOPE_API_KEY` |
| GLM / Zhipu | `ZHIPU_API_KEY` |
| Moonshot | `MOONSHOT_API_KEY` |
| MiniMax | `MINIMAX_API_KEY` |
| OpenAI | `OPENAI_API_KEY` |
| OpenRouter | `OPENROUTER_API_KEY` |
| NVIDIA | `NVIDIA_API_KEY` |

```bash
export DEEPSEEK_API_KEY=your-key
pure "Explain the architecture of this project"
```

### 3. Start using it

Desktop app: open the app and type your question or task in the box (for example "add a rate limiter to this project and run the tests").

Terminal CLI:

```bash
pure "Implement a rate limiter in TypeScript"   # one-shot question
pure --workspace /path/to/project               # interactive session in a project (REPL with file and command tools)
pure --resume abc123                            # resume a previous session
```

### 4. Search key (optional, but strongly recommended)

You can search with no key at all: Pure ships free backends (DuckDuckGo, Wikipedia, Google News RSS, Sogou, cn.bing.com, and similar) and free public APIs (weather, exchange rates, stocks, wiki) — **no application needed**.

But free backends are weaker and less stable. For better, faster, and more reliable search results, apply for a free search key and paste it in (one provider's free tier is enough for daily use, usually at no cost):

**Desktop app:** open **Settings → Tools → Web Tools**, click the "Free key" link on the Serper or Tavily row to get a key from the provider site, then paste it back and save.

**Terminal CLI:** after you get the key, set it as an environment variable (in the same place as the LLM key above):

```bash
export SERPER_API_KEY=your-key    # from serper.dev — 2,500 free queries (one-time)
# or
export TAVILY_API_KEY=your-key    # from tavily.com — 1,000 free searches per month
```

The full table of providers, free tiers, and sign-up links is in [Configuration](#web-search-and-scraping-keys-optional-but-recommended). Without a key everything still works — search just uses the free backends.

### Real-browser plan/session regression

The GUI includes a real Chromium/WebView-equivalent smoke test for plan progress. It starts Vite and an isolated headless Chrome profile when needed, seeds sessions through the browser store, then exercises the actual sidebar restore path across a page reload and a session switch:

```bash
bun run verify:plan-restore   # restored plan-card states (complete / active / waiting)
bun run verify:plan-session   # refresh + session-switch projection
bun run verify:plan-progress  # multi-Todo + phase jump + completion states
bun run verify:gates          # review-pause gate + plan-continuation delivery gate
```

The test requires Google Chrome at `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` (override with `--chrome=...`) and does not touch the normal browser profile. Every scenario also asserts that the removed floating execution outline never comes back.

Pasted/dropped images are downscaled to at most ~2 megapixels before they ride into the model context and the persisted session snapshot (SVG/GIF/BMP stay untouched, small images pass through). To measure the actual payload and snapshot sizes for a given source image in a real browser, run:

```bash
bun run scripts/measure-paste-image.ts                # 4000×3000 PNG (default)
bun run scripts/measure-paste-image.ts --type=jpeg    # photo-style JPEG source
bun run scripts/measure-paste-image.ts --w=800 --h=600 # small image (no-op path)
```

---

## Architecture

```
┌─────────────────────────────────────────────────┐
│                   Desktop Shell                  │
│          (Tauri 2 · WebView · Vanilla TS)         │
├─────────────────────────────────────────────────┤
│  Coding Agent                                    │
│  Planner · Intent · Permission · Verifier        │
├─────────────────────────────────────────────────┤
│  Harness (stateful session manager)              │
│  StateManager · ContextEngine · StreamManager     │
├─────────────────────────────────────────────────┤
│  Agent-Event-Loop Engine (stateless ReAct loop)  │
│  THINK → ACT → OBSERVE → VERIFY → TERMINATE      │
├─────────────────────────────────────────────────┤
│  Adapter Layer (all I/O)                         │
│  LLM (DeepSeek/Qwen/GLM) · Tools · Storage · MCP │
├─────────────────────────────────────────────────┤
│  Rust / Tauri IPC (OS capabilities)              │
│  Shell PTY · File Watcher · Keyring · HTTP/2     │
└─────────────────────────────────────────────────┘
```

The agent core runs in TypeScript inside the WebView. Rust (Tauri) provides OS-level capabilities — shell PTY streaming, file watching, keyring access, and LLM API relay (keeping API keys out of the JS context).

---

## Project Structure

```
pure/
├── src/
│   ├── cli.ts                    # CLI entry point (one-shot + REPL); cliRepl.ts / cliHarness.ts wire interactive mode
│   ├── engine/                   # Stateless ReAct event loop
│   │   ├── AgentLoopEngine.ts    # 5-state loop with budget + hooks
│   │   ├── BudgetManager.ts      # Token/turn/time budget tracking
│   │   ├── FailurePolicy.ts      # Escalating recovery: retry → reflect → degrade → stop
│   │   ├── ToolExecutionCoordinator.ts  # Tool dispatch, concurrency, file locks
│   │   └── LlmTurnRunner.ts      # Single LLM turn request + stream consumption
│   ├── harness/                  # Stateful session management
│   │   ├── Harness.ts            # Session lifecycle + checkpoint persistence
│   │   ├── ContextEngine.ts      # Automatic/manual context compaction
│   │   ├── StateManager.ts       # Checkpoint save/restore
│   │   ├── StreamManager.ts      # Token streaming + UI rendering
│   │   └── LessonReflector.ts    # Lesson extraction, review, persistence
│   ├── coding-agent/             # Application layer
│   │   ├── CodingAgent.ts        # Main agent assembler
│   │   ├── Planner.ts            # Intent/risk analysis + plan generation
│   │   ├── ToolRegistry.ts       # Tool dispatch + permission gating
│   │   ├── PermissionManager.ts  # YOLO / NORMAL / PLAN modes
│   │   ├── Verifier.ts           # Output verification
│   │   └── SubagentOrchestrator.ts  # Parallel subagent spawning
│   ├── tools/                    # Built-in tool implementations (browser, git, web search, public APIs) + tool runtime
│   ├── channels/                 # IM gateway (Feishu / DingTalk / QQ / Telegram / WeCom / WebChat), rendering, remote control
│   ├── evolution/                # Self-evolution orchestration (sleep-time cycles, trace, host glue)
│   ├── character/                # Personality system (Character Core → behavior/speech projections)
│   ├── adapter/                  # I/O adapters (LLM, tools, storage, MCP, channels, memory)
│   │   ├── openai/               # OpenAI-compatible API adapter
│   │   ├── deepseek/             # DeepSeek Anthropic-style adapter
│   │   ├── rust/                 # Rust relay LLM adapter (API keys stay out of JS)
│   │   ├── node/                 # File system + shell tool adapter
│   │   ├── channels/             # Per-platform IM adapters (feishu / dingtalk / qq / telegram / wecom / webchat)
│   │   ├── mcp/                  # MCP transport (stdio, HTTP)
│   │   ├── memory/               # Memory stores, vector search, evolution
│   │   └── storage/              # FSStore + SQLiteStore
│   ├── ui/                       # WebView UI (chat.ts, settings.ts, markdown.ts, artifactCards.ts, evolutionDashboard.ts, engineHost.ts, …)
│   └── shared/                   # Shared types, prompt assembly, observability, i18n, memory
│       ├── PromptAssembler.ts    # Unified GUI / CLI / Harness prompt compiler
│       ├── adaptiveControl.ts     # Runtime strategy selection from environment/evidence
│       ├── requestWorkflow.ts     # Shared dynamic intake/probe/plan/confirm compiler
│       ├── promptObservability.ts # Privacy-preserving trace model + collector
│       ├── netRoute.ts           # Route health learning + dead-route exponential backoff
│       ├── netGuard.ts           # Failure classification: network / auth / context / gateway
│       └── FilePromptObservationStore.ts # Node-only JSONL trace sink
│   ├── evaluation/               # Deterministic coding-task fixtures + real runner
│   │   ├── codingTaskBaseline.ts  # Fixtures, verification, reports
│   │   └── codingAgentExecutor.ts # Provider-backed CodingAgent executor
├── evals/                        # Evaluation protocol and baseline documentation
├── src-tauri/                    # Rust / Tauri backend
│   ├── src/                      # IPC commands, session manager, sandbox and path policy
│   └── tauri.conf.json           # App config + updater signing public key
├── services/update-relay/        # Update relay service (Vercel)
├── templates/                    # Built-in default AGENTS.md template (agents:sync generates defaults)
├── scripts/                      # Build, sign, deploy scripts and convention checks
├── docs/                         # Design docs & blueprints — index at docs/README.md; superseded docs in docs/archive/
└── CHANGELOG.md                  # Release notes by product line
```

---

## Documentation

Design docs and blueprints live in [`docs/`](docs/README.md). The index marks every document as an active blueprint, a living reference, or archived history; superseded designs are kept under `docs/archive/` for the record only. When a document and the code disagree, the code wins.

---

## Configuration

### Provider & API Key

For the shortest path see [Quick Start step 2](#2-configure-the-llm-required-first) above; this section is the full reference. Set up once with `pure config` (CLI) or the Settings panel (GUI). The config is persisted to `~/.pure/config.json`. Priority: command-line flags > environment variables > `~/.pure/config.json` > defaults.

Eight providers are built in (DeepSeek uses the OpenAI-compatible API):

| Provider | CLI flag | Env var | Built-in default model |
|---|---|---|---|
| DeepSeek | `--provider deepseek-openai` | `DEEPSEEK_API_KEY` | deepseek-flash |
| Qwen / DashScope | `--provider qwen` | `DASHSCOPE_API_KEY` | qwen3-coder-next |
| GLM / Zhipu | `--provider glm` | `ZHIPU_API_KEY` | glm-5.3-flash |
| Moonshot | `--provider moonshot` | `MOONSHOT_API_KEY` | kimi-k3 |
| MiniMax | `--provider minimax` | `MINIMAX_API_KEY` | MiniMax-M2.7 |
| OpenAI | `--provider openai` | `OPENAI_API_KEY` | gpt-5.2 |
| OpenRouter | `--provider openrouter` | `OPENROUTER_API_KEY` | openai/gpt-4o-mini |
| NVIDIA | `--provider nvidia` | `NVIDIA_API_KEY` | meta/llama-3.1-8b-instruct |

Ollama or any other OpenAI-compatible endpoint goes in as a custom provider with a base URL, model ID, and key. The GUI Settings → LLM page supports multiple models per provider. The compact default view shows the active provider and model; use **Choose provider** to expand or collapse the provider list, **Manage model library** to add/remove models or set the default, and **Test connection** to probe the selected endpoint. Known providers use their built-in endpoint/model defaults and only ask for an API key; Base URL and provider-name fields appear only for custom endpoints.

### Web search and scraping keys (optional, but recommended)

Without any key you can still search: Pure ships free backends (DuckDuckGo Instant Answer / Wikipedia / Google News RSS structured lookups, Sogou / cn.bing.com / 360 / Baidu for Chinese queries, Bing / Brave / Mojeek for English, plus a last-resort Bing→Google→DuckDuckGo-via-Jina chain, r.jina.ai, no key needed) and no-key public APIs (weather, air quality, geocode, news, wiki, IP, FX, stock, GitHub, World Bank economic indicators, flight status). Requests share a cookie session (fewer captchas), complex queries are normalized and retried automatically, and an intranet SearXNG instance can be plugged in for networks where public engines are unreachable.

Free backends work, but they are weaker and less stable. **Apply for a search key** to raise quality and reliability — one provider's free tier is usually enough. In the desktop app, Settings → Tools → Web Tools has a "Free key" link that takes you straight to the sign-up page; on the CLI, set the key as an environment variable. The first configured backend that answers wins, and failed/rate-limited backends enter a short cooldown instead of being retried:

| Env var | Purpose | Free tier | Get key |
|---|---|---|---|
| `SERPER_API_KEY` | Google SERP backend (best CN+EN index) | 2,500 queries (one-time) | [serper.dev](https://serper.dev) |
| `TAVILY_API_KEY` | Tavily search backend | 1,000 searches/month | [tavily.com](https://tavily.com) |
| `EXA_API_KEY` | Exa neural search backend (CLI only — not on the GUI settings page) | $20 on signup + $10/month recurring | [exa.ai](https://exa.ai) |
| `PURE_JINA_API_KEY` | `web_scrape`/`web_fetch` fallback (r.jina.ai) | works without a key; key raises limits | [jina.ai](https://jina.ai) |
| `FIRECRAWL_API_KEY` | `web_scrape`/`web_fetch` fallback for the hardest anti-bot / JS-heavy pages | limited free tier | [firecrawl.dev](https://firecrawl.dev) |
| `SEARXNG_URL` | Intranet/self-hosted SearXNG instance (JSON format), tried before the public backends | — | [docs.searxng.org](https://docs.searxng.org) |
| `PURE_LOCATION` | Default city for weather without one | — | — |

The GUI Settings → Tools → Web Tools page shows the same Serper / Tavily / SearXNG fields with one-click signup links; the CLI-only keys are set as environment variables.

Results are cached so repeated queries don't burn free-tier quota: `web_search` (15 min), `web_public_api` (per intent — weather/news/stock are minutes-fresh, geocode/wiki are weeks-fresh), and `web_scrape`/`web_fetch` (1 hour) all read and write `~/.pure/cache/web-cache.json`, shared between CLI and GUI with the same key scheme. The file is bounded (200 entries, oldest-first eviction, 30 KB per value) and tolerates corruption. `PURE_WEB_CACHE=off` disables the cache; `PURE_CACHE_DIR` overrides its directory.

`web_fetch` and `web_scrape` fetch known URLs through a multi-tier fallback chain so a page is obtained even when the direct fetch is blocked, removed, or requires rendering: direct fetch (browser headers, transient-error retry, meta-refresh redirect follow, direct text extraction for text-based PDFs on the CLI) → Jina Reader → Wayback Machine (closest archived snapshot) → Firecrawl (opt-in key). `download_file` carries a same-origin Referer + browser UA, prefers the server's Content-Disposition file name, and falls back across the native multi-threaded downloader → curl → aria2c → wget → plain fetch.

#### Capability-gap auto-install (vision, OCR, PDF, audio, …)

Pure's agent refuses to fake capabilities it doesn't have. When a request needs something outside the current toolset — reading what's in an image/screenshot with a text-only model, parsing PDF/Office files, transcribing audio — the agent follows the **capability-gap protocol** in its system prompt: check locally installed skills first, then find and install a community skill or tool itself, verify it actually works, and tell you what it installed and where.

Install targets are shared by CLI and GUI and auto-load into the system prompt (no restart, ≤30s on desktop):

| Target | Purpose | Example |
|---|---|---|
| `~/.pure/skills/<name>/SKILL.md` | Skill instructions (auto-injected) | OCR procedure, PDF parsing workflow |
| `.agents/skills/<name>/SKILL.md` (project) | Project-local skills (auto-injected) | Repo-specific conventions |
| `~/.pure/tools/` | Real programs via pip/npm | `pip install --target ~/.pure/tools` OCR engine, `npm install --prefix ~/.pure/tools` |

Community skills come from the `npx skills` ecosystem (`npx skills find <query>` / `npx skills add <owner/repo> --skill <name> --yes`) or any GitHub repo (download + unzip into `~/.pure/skills/`). Installing downloads third-party code, so it obeys the same permission mode as every other command execution.

The GUI also supports dynamic capability recovery during a task:

- `search_agent_skills(query)` searches public Skill Hubs and returns candidates with their source and install id;
- `install_agent_skill(source, name)` downloads the candidate into `~/.pure/skills/<name>/SKILL.md`, exposes the instructions in the current tool round, and indexes them (body on demand) on later turns;
- `read_agent_skill(name)` returns the full body of a Skill Hub skill — hub skills keep only an index line in the prompt, so the body costs context only when used;
- `search_mcp_servers(query)` aggregates the official MCP Registry with community search results from Smithery / mcp.so;
- `connect_mcp_server(candidateId)` accepts only a candidate returned by the preceding search, requires high-risk permission approval before launching or opening the service, and registers its tools for the next reasoning iteration in the same turn.

Community MCP results without a trusted launch recipe remain informational, and credentialed services must be configured before they can connect.

#### Scrapling MCP server (optional)

For the hardest anti-bot targets (Cloudflare-grade, JS-heavy pages), Scrapling's own [MCP server](https://scrapling.readthedocs.io/en/latest/ai/mcp-server.html) brings adaptive stealth scraping into Pure as regular MCP tools — opt-in because it needs Python + uv (Pure itself does not bundle a browser). Verified 2026-08: the launch command must be `uvx --from "scrapling[ai]" scrapling mcp` — bare `uvx scrapling mcp` ships the empty base package and dies with `ModuleNotFoundError: click`.

```bash
pip install "scrapling[ai]"   # one-time install
```

Then either:
- **GUI**: Settings → MCP → **＋ Scrapling 抓取** registers the server (120s request timeout for browser tools).
- **CLI**: pass it per run, or add `mcpServers` to `~/.pure/config.json` (the GUI writes it there too):

```bash
pure --workspace . --mcp-server "scrapling:uvx --from scrapling[ai] scrapling mcp" "scrape this site"
```

The next session's tool list then includes Scrapling's fetch/scrape tools (server prefix `scrapling__…`), permission-gated like any other MCP tool.

#### MCP tool filtering (GUI + CLI)

MCP servers can expose many tools at once; to keep third-party lists from crowding out the built-in selection, tools whose full name (`serverName__tool`) starts with an excluded prefix are never registered. Set **Settings → MCP → 排除 MCP 工具前缀** (`scrapling__bulk_, …`), or repeat `--mcp-exclude-prefix <prefix>` on the CLI. The server stays connected; only its matching tools are hidden from the model.

### Permission Modes

| Mode | Reads | Writes & Shell Commands |
|---|---|---|
| **YOLO** | Auto-approved | Auto-approved |
| **NORMAL** (default) | Auto-approved | Prompt per operation |
| **PLAN** | Allowed | Blocked |
| **DONT_ASK** | Auto-approved | Silently blocked |

---

## User Hooks

`~/.pure/hooks.json` lets you run your own shell commands around pure's tool calls — inspect what the model is about to do, react to what it just did, or get pinged when a turn finishes. Hooks run through your shell (`bash -c` on macOS/Linux, PowerShell on Windows) with the project workspace as cwd. Only the global layer (`~/.pure/hooks.json`) loads today; a project-level layer is planned behind the same permission gate.

### Events

| Event | Fires | Effect |
|---|---|---|
| `on_pre_tool` | before a tool call runs | exit code `2` vetoes the call — your stderr/stdout (first 500 chars) becomes the reason the model sees; any other exit is advisory |
| `on_post_tool` | after a tool call, success or failure | stdout (up to 4,000 chars) is appended to the tool result the model reads next |
| `on_turn_complete` | once per finished turn | side effects only (notification, CI ping); output is not fed back to the model |

Each hook receives one JSON line on stdin:

```json
{"event":"on_post_tool","tool":"write_file","args":{"path":"src/x.ts"},"success":true}
```

| Field | Meaning |
|---|---|
| `command` | shell command to run (required) |
| `matcher` | tool-name filter: omitted = every tool, trailing `*` = prefix wildcard, otherwise exact match (`on_turn_complete` ignores it) |
| `timeoutMs` | per-hook timeout, default 10s, clamped to [1s, 60s]; a timed-out hook is killed |

### Permission gate

The first time a hook is about to run, the CLI asks: `y` allows it for this session, `a` always allows it, `n` denies. "Always" is cached per exact command text in `~/.pure/hooks-approved.json` — editing a hook's command invalidates its approval and re-prompts, so an approval never transfers to different code. Non-interactive runs (pipes, CI) can never confirm a first enable: unapproved hooks are skipped there, and every skip is logged to stderr rather than passing silently in either direction.

### Official examples

Three copyable hooks live in [`examples/hooks/`](examples/hooks/): auto-run the test suite after source edits, block `git commit` while lint fails, and a desktop notification per finished turn.

```bash
mkdir -p ~/.pure/hooks
cp examples/hooks/*.sh ~/.pure/hooks/
```

Then merge [`examples/hooks/hooks.json`](examples/hooks/hooks.json) into your `~/.pure/hooks.json` (create the file if you don't have one). The next session asks once per hook, and your answers stick.

---

## CLI Usage

```bash
# One-shot: ask a question or perform a task
pure "Refactor the auth module to use JWT"
pure "What does AgentLoopEngine.ts do?"

# REPL: interactive session in current directory
pure --workspace .

# Resume a previous session
pure --resume session_1712345678901

# Override provider/model per invocation
pure --provider qwen --model qwen3-coder-next "Write a React hook for form validation"

# Per-phase model routing (experimental): give individual phases their own
# model on the SAME provider — the classic money saver is a strong model for
# THINK and cheaper ones for wrap-ups and reflection. Flags win over the
# phaseModels field in ~/.pure/config.json (the GUI's Settings → LLM section
# writes the same field).
pure --think-model deepseek-reasoner --reflect-model deepseek-v4-flash "Refactor the auth module"

# REPL commands
/exit       # leave
/clear      # reset conversation context
/compact    # compact the next execution context without deleting visible history
Ctrl+C      # cancel current generation (press twice to force quit)
/undo       # restore the latest successful write batch in this session
```

The GUI exposes the same current-session undo action as ↶ beside the composer and a `⌁` context-compaction action. Compaction changes only the next execution window; it does not delete the visible transcript. Undo remains intentionally memory-only for the active process: it does not replace cross-session checkpoints or delete files outside the workspace.

To add interactive confirmation before individual tool calls:

```bash
pure --prompt-on-tool "Run the migration"

# Pick a character kernel (how the agent works, not just how it talks)
pure --character craftsman-slow "Refactor the auth module"
```

Character kernels (人格轨道) — Settings → General → Character, or CLI `--character <id>`.
The default is 老手快线 (veteran-fast): land a small correct change now, say the bad news
first, don't ask leave for each step. 工匠慢线 (craftsman-slow) is the opt-in opposite:
understand before acting, plan the simple jobs too, verify every step, and confirm each one
(it only changes the approval *defaults* — permissions you set yourself always win). A
kernel decides the two injected prompt projections and the structural knobs (planning
thresholds, verification-capped checklists, plan step size, parallel role cap, insertion
confidence gate). Changes to kernel text are behaviour changes: `bun run eval:character`
is the gate, and a long-session drift probe (one short call per 8 turns at most) watches
whether the answer is still inside the kernel's red lines.

### Coding-task evaluation

```bash
bun run eval:baseline                                      # control baseline (expected 0/15)
PURE_EVAL_API_KEY=... bun run eval:baseline -- --agent deepseek-openai --strict
PURE_EVAL_TRACE=evals/traces.jsonl bun run eval:baseline -- --agent deepseek-openai
```

Supported executor providers are `deepseek-openai`, `deepseek-anthropic`, `qwen`, `glm`, `mock`, and custom OpenAI-compatible endpoints via `PURE_EVAL_BASE_URL`. Evaluation workspaces are isolated per task; reports contain hashes and metadata rather than source or command output.

---

## Development

```bash
# Install dependencies
bun install

# Type-check
bun run typecheck

# Run tests
bun test

# CLI (development)
bun run cli

# GUI (development, with hot reload)
bun run gui

# Build binaries
bun run cli:build          # → ./pure (standalone CLI binary)
bun run gui:build          # → .app + .dmg + .tar.gz for auto-updater
```

### Build Release (macOS)

```bash
# Full build with Tauri updater signing + macOS code signing
bun run build:gui:mac
```

For CI/CD, the project includes a GitHub Actions workflow (`.github/workflows/release.yml`) that builds both CLI and GUI on every `v*` tag push.

---

## Chart DSL

In chat replies, a ```` ```chart ```` code block renders as a chart (bar, horizontal bar, line, pie, scatter, kline, radar, tree, treemap, sunburst) using a tiny DSL:

````markdown
```chart
type: line
title: 北京 vs 上海气温
unit: ℃
周一 25 27
周二 26 28
周三 24 26
```
````

Each non-`type:`/`title:`/`unit:` line is one data row: `label value` for single-series charts, or `label v1 v2 …` for multi-series.

### Multi-series (header + multiple columns)

Adding a header row with two or more numeric columns renders **one series per column** — first column is the x-axis label, the rest are series names. Hovering a category shows all series side-by-side in the tooltip (axis-linked).

````markdown
```chart
type: line
title: 三地气温对比
unit: ℃
日期 北京 上海 广州
周一 25 27 30
周二 26 28 31
周三 24 29 32
```
````

The same shape works as a **markdown table** (with optional `---` separator row), **CSV**, or **tab-separated** rows:

````markdown
```chart
type: line
| 月份 | 电商 | 门店 | 批发 |
| --- | --- | --- | --- |
| 一月 | 120 | 80 | 60 |
| 二月 | 150 | 90 | 55 |
```
````

Multi-series also works for `bar` and `hbar`; a `pie` chart always uses the first column as values (multiple series would overlap as donuts).

### Other chart families

```chart blocks cover more of ECharts' chart library, each with its own data shape:

- **scatter** — one point per line: `name x y`.

````markdown
```chart
type: scatter
title: 身高体重分布
小明 170 65
小红 160 50
```
````

- **kline** — a header `日期 开盘 收盘 最低 最高` then `date open close low high` rows (that OHLC order is required).

````markdown
```chart
type: kline
日期 开盘 收盘 最低 最高
2026-08-01 10 12 9 13
2026-08-02 12 11 10 12
```
````

- **radar** — `indicators: 维度1 维度2 …` (or a header row of axis names), then one series per line: `名称 v1 v2 …`.

````markdown
```chart
type: radar
title: 团队技能
indicators: 速度 攻击 防御
团队A 80 90 70
团队B 60 70 80
```
````

- **tree / treemap / sunburst** — indentation defines the hierarchy (2 spaces per level), the first line is the root; for treemap/sunburst end a line with a number to set its value.

````markdown
```chart
type: treemap
销售
  电子 500
    手机 300
    电脑 200
  家电 300
```
````

### Rules & tips

- **Types**: `bar`, `hbar`, `line`, `pie`, `scatter`, `kline`, `radar`, `tree`, `treemap`, `sunburst` — `type:` line or a bare first word (Chinese shorthands like `散点图` / `雷达图` work too); default `bar`.
- **Series names**: taken from the header row; without a header they fall back to `系列1` / `系列2` / ….
- **Numeric first column**: a leading numeric token is always kept as the x-axis label — `2024 10 20` means the year is the label, not a data value.
- **Units**: `25℃`, `50%`, `1.2mm` are parsed and the unit is shown in tooltips/axis labels.
- **JSON**: `{ "type": "pie", "data": [["a", 1], ["b", 2]] }` is also accepted; hierarchy charts take `{ "type": "tree", "data": { "name": "root", "children": [...] } }`.
- **Interactions**: double-click any chart to open the fullscreen pan/zoom viewer; the floating download button exports PNG.
- Charts render via a lazy-loaded echarts build (tree-shaken, SVG renderer) and follow the app's light/dark theme automatically.
- To draw a chart or picture, emit the ```chart / ```svg block directly — never a Python/matplotlib script or other intermediate code in place of the final image.

---

## Updater

The GUI ships with Tauri's auto-updater. When a new version is published:

1. CI builds produce `pure.app.tar.gz` + `.sig` (minisign signature)
2. Host them at your update endpoint (`https://releases.pure.app/latest.json`)
3. The app polls the endpoint and prompts users to install the update

See [SIGNING.md](SIGNING.md) for key generation and update server setup.

---

## License

MIT — see [LICENSE](LICENSE)
