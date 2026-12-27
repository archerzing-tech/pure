# 桌面应用智能：已编译应用的探索、理解与能力扩展设计（2026-12-27）

> 状态：**P0–P3 核心已落地（2026-12-27，按 §八 建议默认开工：先 macOS、只读探索优先、外部工具不自动安装、AppMap 落 `~/.pure/appmap/`）；depth 查询新增 Ghidra headless 回退；.NET/Java 反编译新增 ilspycmd/jadx 只读适配** | 设计锚：`19f6d68`
>
> 目标场景：用户说「帮我在当前 xxx 应用的基础上增加一个 xxx 能力」，即使该应用是已编译的桌面二进制（`.app` / `.exe` / 安装目录 / 正在运行的进程），pure 也能先探索清楚它是什么、怎么工作、有哪些可扩展缝，再选择最小侵入的方式实现、验证并可回滚。
>
> 本文先定方案；平台优先级、处理范围与外部工具策略待用户拍板后再拆施工任务。

## 一、目标与边界

### 1.1 要解决的三个问题

1. **探索（Understand what it is）**：在不知道目标应用技术栈的情况下，快速判断它是 Electron / Tauri / WebView2 / .NET / Java / Python 打包 / Unity / Flutter / Qt / 原生 Swift/ObjC/C++/Rust/Go，以及带不带符号、有没有壳、资源在哪、配置和数据写在哪。
2. **理解（Understand how it works）**：把静态结构（资源/符号/字符串/导入导出/配置）与动态事实（启动参数、进程、日志、文件、端口、IPC、UI 树）对起来，形成可引用的 AppMap，而不是一堆散落的 shell 输出。
3. **处理（Extend it safely）**：在用户授权与安全边界内，从「外部自动化/插件 → 资源脚本改动 → 运行时 Hook → 二进制补丁」里选最小侵入方案，修改副本、验证原功能与新能力、提供回滚。

### 1.2 能力拆解

| 阶段 | pure 需要输出的东西 | 不做什么 |
|---|---|---|
| 侦察 | 应用身份、形态判断（带证据与置信度）、版本/架构/签名、关键资源与入口 | 不上来就对大二进制全量 `strings` / 反编译 |
| 静态理解 | inventory、关键符号/导入导出/字符串命中、配置/协议/扩展点 | 不把几万行输出塞进上下文 |
| 动态理解 | 进程树、日志、打开文件、监听端口、UI 元素树/快捷键、IPC 线索 | 不在未授权时注入或改原应用 |
| 方案选择 | 2–3 个扩展候选（风险/成本/可验证性/推荐项），明确扩展缝 | 不把「反编译成功」当成「已经理解/可以改」 |
| 实施验证 | 工作区内的副本/包装器/补丁 + 冒烟用例 + 回滚脚本 | 不覆盖 `/Applications`、Program Files 或用户数据 |

### 1.3 安全、合规与产品边界

- 仅面向用户**本地拥有或明确授权**的应用；不帮助绕过 License / DRM / 反作弊 / 登录鉴权 / 安全检查，也不提取或滥用厂商内部凭据。检测到这类保护时停止注入/补丁，改走官方插件、外部自动化、代理/伴侣程序或说明限制。
- 修改类操作默认在**副本或外部包装层**上进行：先复制/记录哈希/备份，不原地覆盖已安装应用；需要改签名时明确提示 macOS 重签名 / Windows Authenticode 影响，并提供回滚。
- 工具只提供事实与受控执行面，最后一层（是否注入、是否接受签名变化、选哪个方案）由模型给出方案后经用户确认，符合 `docs/decision-boundary-2026-11.md`：系统手脚 vs 模型决策。

## 二、业界参考与 pure 现有基础

### 2.1 外部参考案例（2026-12-27 查证，GitHub）

- **Ghidra / GhidraMCP**：`LaurieWired/GhidraMCP`（约 12.4k stars）、`bethington/ghidra-mcp`（约 6.6k）、`mrphrazer/ghidra-headless-mcp`。共性：把反编译、函数/类/导入导出列表、交叉引用、重命名暴露给 LLM；headless 模式适合 agent。但 Ghidra 体积与启动成本高，适合作为**可选增强**而非内置依赖。
- **Frida / frida-mcp**：`dnakov/frida-mcp`（约 500 stars）。动态 attach/spawn、Hook 函数、脚本注入、观察 ObjC/Swift/native 调用，适合验证静态猜测与定位真正入口。
- **Detect It Easy**：`horsicq/Detect-It-Easy`（约 12k stars）。快速判定 PE/Mach-O/ELF/安装包/脚本/壳/编译器/语言，是「先分流」思路的代表。
- **rizin / radare2**：命令行优先、可脚本化，适合批量符号/调用图/反汇编查询；比 Ghidra 轻。
- **按运行时专用工具**：Electron `electron/asar`（解包/重打包 `app.asar`）、`.NET` `icsharpcode/ILSpy`、Java/Android `skylot/jadx`、macOS `otool/nm/plutil/codesign/lipo`、`class-dump`/`swift-demangle`、`lldb`；Windows `dumpbin`/UIAutomation/`DOTNET_STARTUP_HOOKS`、Java `-javaagent`。
- **桌面 UI 自动化**：macOS Accessibility（AXUIElement）与 Windows UI Automation（UIA）；黑盒场景往往能在不改二进制的前提下完成「加一个能力」（菜单/快捷键/辅助窗口/剪贴板/文件联动/本地 API/配置/插件目录）。

### 2.2 pure 当前已有可复用基础

- **工具执行面**：`src/shared/toolDefs.ts` 是单源 schema；`src/coding-agent/ToolRegistry.ts` 做标签/风险/延迟发现（`discover_tools` 长尾工具）；GUI `src/ui/TauriToolAdapter.ts` 与 CLI `src/adapter/node/NodeToolAdapter.ts` 双端执行；`src/tools/runtime.ts` 是共享工具的宿主原语面（`runArgv` / `writeArtifact` / `launchHeadlessChrome`）。
- **桌面与外部能力**：
  - `src/shared/desktopToolkit.ts` 的 macOS `install_desktop_control` 预设（`cliclick` 点击/输入/按键，需手动给辅助功能权限），Windows 目前只提示接第三方 MCP。
  - `.agents/skills/agent-desktop/SKILL.md` 与 `agent-desktop-windows` 是 vendored 技能文本，描述 native AX/UIA 树操作，但未内置二进制/未校验依赖。
  - 外部脚本工具 `~/.pure/tools/<name>/TOOL.json`（`src/harness/externalTools.ts`）、MCP 客户端（`src/harness/mcp/MCPClient.ts`）、`~/.pure/skills` / `.agents/skills` 技能注入（`src/shared/PromptAssembler.ts`）。
  - 测试期 GUI 能力：`scripts/lib/axDump.swift`（直连 macOS AX，约 100ms 导出）与 `scripts/lib/guiDriver.ts` 可参考/提升为产品化能力。
- **现有调研提示词**：`src/shared/promptLayers.ts` 的 `INVESTIGATION_PROMPT` 已教模型优先判断 Electron/Tauri/native、查 `Resources/app.asar`、安装目录与 `~/Library/Application Support/<app>`，但它只是**提示词方法论**，没有结构化工具、产物和权限护栏。
- **底层能力**：`src-tauri/src/` 有 Rust 命令面、进程/沙箱（`sandbox.rs`）、Windows/POSIX shell 包装（`win_shell.rs`）、MCP 管理（`mcp.rs`）、纯 self 窗口控制与栈采样，但**没有** Mach-O/PE/ELF 解析、`otool/nm/strings/lldb/frida/ghidra/rizin` 集成、asar/plist/codesign 辅助、第三方应用 AX/UIA 结构化树或桌面截图原生工具。

### 2.3 结论

现状是「模型能通过 shell 自己乱试 + 一段调研提示词」，缺的是：**确定性的侦察工具、结构化 AppMap、动态/UI 观测面、可选深层分析器适配、安全改动模板**。方案重点放在这些系统手脚上，而不是把提示词写得更长。

## 三、总体方案：Desktop App Intelligence + AppMap 流水线

### 3.1 五阶段流水线

1. **A. 应用侦察 `app_probe`**（只读）
   - 输入：应用路径（`.app` / `.exe` / 安装目录 / 可执行文件）或运行进程（名称/PID）。
   - 输出：应用身份（路径、bundle id/名称、版本、架构、哈希）；签名/公证/entitlements/hardened 状态；形态判断（带证据和置信度）；资源与依赖清单；URL scheme/文件关联/配置与数据目录；关键特征摘要；推荐下一步。
2. **B. 结构化 AppMap**
   - 写入 `.pure/appmap/<slug>/`（路径可配置，最终与用户确认），作为跨回合可复用的探索产物：
   ```text
   .pure/appmap/<app-slug>/
     manifest.json         # 身份、哈希、平台/架构、形态判断、证据、置信度
     inventory.json        # bundle/resources/frameworks/配置/插件目录
     symbols.md            # 按需生成的符号/字符串/导入导出/热点摘要
     ui-map.md             # 窗口、控件、菜单、快捷键、状态变化
     runtime.md            # 启动参数、进程、日志、文件/端口/IPC 观测
     extension-plan.md     # 候选扩展方案、风险评估、推荐项、回滚计划
     probes/               # 原始探测脚本与输出（不进模型上下文）
     verify/               # 冒烟测试与回滚脚本
   ```
   - 模型默认读摘要与按需切片，原始大输出只落盘；AppMap 让下一次「继续改造这个应用」不必重启探索。
3. **C. 静态 + 运行时 + UI 观测**
   - 静态：按形态分流（见 3.3），只提取当前需求相关问题，支持定向查询（符号/字符串/导入导出/反编译片段）而不是全量倾倒。
   - 动态：启动应用并采集进程树、stdout/stderr、日志、打开文件、监听端口、配置写入、子进程；必要时 attach 调试器/Frida。
   - UI：macOS AX / Windows UIAutomation 输出结构化 `ui-map.md`（窗口、roles、titles、actions、快捷键、菜单/对话框）。
4. **D. 扩展缝决策**
   - 对需求列出 2–3 个候选方案，统一维度：侵入性、是否改原应用、可验证性、更新后是否失效、可回滚性、跨平台性。按 T0→T4 优先选择（见 3.4）。
5. **E. 实施、验证与回滚**
   - 先写 `extension-plan.md`；侵入性动作（注入/补丁/重打包）请求用户确认。
   - 在副本/外部包装层实现；记录原始哈希与备份；生成回滚脚本。
   - 自动执行：原核心功能冒烟 + 新能力验收 + 失败恢复副本，结果写入 `verify/`。

### 3.2 AppMap 作为上下文预算闸门

- `app_probe` 与定向查询的结果都是结构化 JSON/Markdown 摘要（带 `confidence`、`evidence`、`next_probes`），预计单次返回控制在千 token 级。
- 原始 `otool/nm/strings/asar/UI dump` 落盘到 `probes/`，由 `binary_query`/`read_file` 按范围读；避免之前「长任务里盲目全量扫描把上下文烧光」的同类问题。
- AppMap 复用也减少重复探索；skill 规定 `app_probe` 已存在 `manifest.json` 时先增量更新。

### 3.3 按应用形态的探测/扩展分流

| 形态 | 快速识别证据 | 优先扩展缝 |
|---|---|---|
| Electron | `Resources/app.asar`、`Electron Framework`、`Info.plist`/资源 | JS/asar 资源补丁、preload/main 注入、外部 UI 自动化、本地 API/CDP |
| Tauri / WebView2 / CEF | 应用小体积 Rust 入口 + WebView 资源、`WebView2`/`libcef`、Tauri 配置痕迹 | 前端资源/配置、启动参数、外部 UI 自动化、Rust/原生 Hook |
| .NET | CLR metadata、`*.dll` 托管程序集、ILSpy/`dotnet` 痕迹 | DLL 反编译/补丁、`DOTNET_STARTUP_HOOKS` 外部 Hook、插件目录 |
| Java | jar/class/jmod/JVM 运行时、`javaagent` 支持 | 字节码/资源改动、`-javaagent`、外部插件 |
| Python/打包脚本 | PyInstaller/PEX/zipapp 痕迹、资源归档 | 解包资源/脚本、启动 wrapper、配置 |
| Unity/Flutter/Qt | UnityPlayer/il2cpp、`libflutter`/`libapp.so`、Qt 插件 | 托管 DLL/插件、UI 自动化、外部包装（原生改动门槛高） |
| macOS 原生 Swift/ObjC/C++ | Mach-O universal/thin、ObjC/Swift 元数据、frameworks、符号表 | 资源/配置、启动参数、AX 自动化、Frida/dylib Hook、`lldb`/Ghidra 辅助二进制补丁 |
| Windows 原生 C/C++/Rust/Go | PE headers/imports/exports、PDB/符号、资源段 | 资源/配置、UIA 自动化、Frida/dll Hook、调试器/rizin/Ghidra 辅助补丁 |
| 黑盒/加壳/无文件缝 | 无可用插件/资源/API，或保护较强 | 外部 UI 自动化、配置/文件/协议代理、伴侣程序；保护相关直接止损 |

### 3.4 扩展缝优先级（决策树）

| 层级 | 做法 | 示例 | 默认策略 |
|---|---|---|---|
| **T0 外部扩展** | 不改应用；系统自动化/AX/UIA、快捷键、URL scheme、CLI、本地 API、配置/数据目录、官方插件 | 给应用加一个外部快捷动作/托盘伴侣/菜单联动 | 首选；可逆、更新不失效 |
| **T1 资源/脚本层** | 在副本上修改资源、JS/asar、Web 资源、托管 DLL/字节码、Python 打包脚本、配置 | Electron asar 重打包、.NET DLL 补丁、语言包/主题/菜单扩展 | 次选；优先不改原安装 |
| **T2 运行时 Hook** | 启动包装器、`DOTNET_STARTUP_HOOKS`、`javaagent`、preload、Frida、dylib 注入、环境变量/代理代理 | 给 Electron 注入 preload、.NET 启动 Hook、Frida trace 定位后 Hook | 需确认；注意签名/权限/更新 |
| **T3 二进制补丁** | Mach-O/PE 指令或资源修改、重签名 | 仅在无 T0–T2 缝且用户确认时，Ghidra/rizin 定位 + 补丁 + 验证 | 最后手段；强制备份/校验/回滚 |
| **T4 无可行缝** | 说明限制、给外部伴侣/代理方案或需求替代方案 | 强保护/无公开接口/无法稳定验证 | 止损，不硬改 |

每一层都要求：先写 `extension-plan.md`（候选+风险+验证方法+更新影响），再实施；**T2/T3 必须用户明确确认**。

## 四、pure 内的落地设计

### 4.1 能力载体：长尾内置工具 + 技能 + AppMap

- **技能/流程层**：新增内置技能（或默认规则）`desktop-app-extension`，固定七步：
  1. `app_probe`（不先全量 strings）；
  2. 建立/更新 AppMap；
  3. 静态分流发现 → 动态验证 → UI map；
  4. 汇总扩展缝候选与风险；
  5. 选 T0 起最小侵入方案（T2/T3 请用户确认）；
  6. 在副本上实现并跑 `app_verify`；
  7. 交付：结构摘要、改了什么、验证结果、未验证风险、回滚方式。
- **为什么不只靠提示词**：现有 `INVESTIGATION_PROMPT` 只覆盖调研/分析，且 `detectInvestigationTask` 未覆盖「给已编译应用加能力」；没有结构化产物、权限标签、工具面与回滚，模型会在 shell 层反复试错。

### 4.2 工具面（系统手脚，先事实后动作）

全部作为 `discover_tools` 长尾工具（不挤日常提示词），命名与职责如下（P0/P1 分期实现）：

| 工具 | 输入 | 输出 | 风险/权限 | 阶段 |
|---|---|---|---|---|
| `app_probe` | 路径 / 进程名/PID / 可选 `refresh` | `manifest.json` 摘要 + `next_probes` + 落盘路径 | READ / low（只读本地文件与进程元数据） | P0 |
| `binary_query` | 目标、查询类型（symbols/strings/imports/exports/functions/xrefs/decompile/asar/plist/codesign）、过滤条件、范围/字节上限 | 命中摘要 + 原始输出文件路径 | READ / low；调用外部反编译工具需受控超时 | P0–P3 |
| `app_runtime_probe` | 目标/启动命令、观察时长、采集项（logs/files/ports/processes/config） | 运行时摘要 + 证据落盘；不自动改应用 | EXTERNAL / medium；启动前确认（可配置白名单） | P1 |
| `desktop_ui_map` | 目标 PID/窗口/进程名、深度/最大节点 | 结构化 UI 树摘要（roles/titles/actions/bounds）、交互点线索 | READ / low；需系统辅助功能/屏幕录制权限状态提示 | P1 |
| `app_verify` | AppMap/副本路径、原功能冒烟清单、新能力断言 | 通过/失败报告 + 证据；可自动回滚 | EXTERNAL / medium | P2 |
| `app_rollback` | 备份/快照标识 | 恢复副本、清理输出、返回校验 | WRITE / medium | P2 |

工具约定：
- 所有路径参数允许工作区/用户指定绝对路径；写入类只在工作区/`.pure/appmap` 或明确输出目录，**不改已安装应用原位**。
- 输出必须有 `summary`（模型读）+ `artifactPaths`（原始证据落盘）+ `confidence`/`evidence`；大输出截断并提示查询范围。
- 外部工具（Ghidra/rizin/Frida/lldb/ILSpy/JADX/DIE）不可用时返回明确 `available: false` + 安装建议，**不失败整个侦察流程**。

### 4.3 平台实现位置

- Schema 与元数据：`src/shared/toolDefs.ts`（名称/描述/参数）、`src/shared/toolDefs.ts` 的 `TOOL_METADATA_TABLE` / `CORE_TOOL_NAMES`（保持长尾延迟激活）。
- 权限/标签：`src/coding-agent/ToolRegistry.ts` 的 `TOOL_TAGS`（新增工具必须编译期映射；启动应用/注入类标 EXTERNAL/WRITE/风险 medium-high）。
- 共享执行层：`src/tools/runtime.ts`（`runArgv`、`writeArtifact` 等原语）+ `src/tools/impl/` 新增 `appProbe.ts` / `desktopUiMap.ts` / `binaryQuery.ts` 等单源实现，Node/CLI 与 Tauri 双端复用。
- 桌面原生探测：`src-tauri/src/` 新增模块（如 `app_probe.rs` / `desktop_ui.rs`）：
  - macOS：bundle/plist/签名/entitlements/架构/Mach-O 摘要，AXUIElement 树（可参考 `scripts/lib/axDump.swift` 逻辑移植到 Rust 或保留 Swift 助手但产品化权限检查/超时）、必要时的 `codesign`/`plutil`/`lipo`/`otool` 调用。
  - Windows：PE headers/imports/metadata/签名状态、UIAutomation 树、进程/窗口信息；PowerShell/WMI 仅作兜底并走现有 `win_shell.rs` 编码/退出码包装。
  - 新增系统权限状态查询/请求：macOS Accessibility/Screen Recording（目前 Rust 仅 location/camera/mic），Windows 对应能力提示。
- GUI/CLI 适配：`TauriToolAdapter.ts` / `NodeToolAdapter.ts` 暴露工具元数据与执行路由；设置页 `toolInventory` 增加总开关/按工具开关；调试/日志进既有错误台账与事件流。
- 产物目录：`~/.pure/appmap/<slug>/` 或工作区 `.pure/appmap/<slug>/`（待定，见 §八）；`writeArtifact` 风格落盘 + 路径返回。

### 4.4 可选深度分析器与 MCP

不把重型工具打进安装包，采用「发现—适配—可选安装」：

| 能力 | 命令/工具 | 用途 | 接入 |
|---|---|---|---|
| 反编译/函数图 | Ghidra `analyzeHeadless` / `GhidraMCP` | 原生二进制深度理解 | 已接入 `binary_query` 的 `functions`/`xrefs`/`decompile` 回退（rizin/radare2 缺席时走 `analyzeHeadless` + AppMap 内脚本）；MCP 按需 |
| 轻量反汇编 | `rizin`/`radare2` | 符号/引用/反汇编/字符串快速查询 | 本地 CLI 适配 |
| 动态 Hook/trace | `frida`/`frida-trace`/`lldb` | 定位运行时入口、验证扩展点 | 本地 CLI；注入动作确认 |
| 托管运行时 | `ilspycmd`、`jadx`、`java`/`javap` | .NET/Java 反编译与补丁 | 已接入 `binary_query`：`.dll`/`.exe` 的 `symbols`/`decompile` 走 `ilspycmd`（`-l cisde` / `-t <type>`），`.jar`/`.class`/`.apk`/`.dex` 的 `decompile` 走 `jadx --single-class`（源码落 `probes/`）；缺席时 `available:false` + 安装提示 |
| 类型识别 | Detect-It-Easy / 内置启发式 | 先判形态/壳/编译器 | 内置基本 + 可选外部 |
| UI 自动化 | `agent-desktop` 技能/CLI、macOS AX/UIA | UI map 与外部扩展 | 优先内置 `desktop_ui_map`；CLI 作兜底 |

- 复用现有 MCP 架构（`MCPClient` + `register_mcp_server`/`connect_mcp_server`）和设置页连接管理；可在设置里提供「桌面逆向工具包」说明/一键检测，但**默认不自动安装**第三方依赖。
- 外部工具结果同样落 AppMap，不因 MCP/CLI 而绕过证据落盘与上下文预算。

### 4.5 技能、提示词与默认规则

- 新增内置 `desktop-app-extension` 技能（走现有技能装载/注入管线；或在 `templates/default-agents.md` 增加一节受控规则并同步生成物）：
  - 触发：用户要求分析/理解/修改/增强/给已编译桌面应用加功能；尤其弥补现有 `detectInvestigationTask` 对「给 app 加能力」覆盖不足。
  - 内容：七步流程、形态分流表、T0→T4 决策树、AppMap 模板、安全红线、验收清单。
  - 内置技能若保持 prompt-only，需要在技能文本里写清 `requirements` 的检查方式（现有 `skillFiles.ts` 只读 `name/description`，不校验依赖）；依赖发现由 `app_probe` 报告可用工具。
- `INVESTIGATION_PROMPT` 保留调研用途并接入 `app_probe` 引用；避免把长技能全文常驻提醒词，采用 Progressive disclosure（索引行 + 需要时读技能）。
- 请求闸门已接入 `PromptAssembler`：`detectDesktopAppExtensionTask` 命中「给已安装/已编译应用加能力」类请求时注入 `DESKTOP_APP_EXTENSION_PROMPT`（技能优先、无技能时也给出同序七步与安全红线）。

## 五、安全、权限、备份与回滚

1. **读多写少、副本优先**：`app_probe`/`binary_query`/`desktop_ui_map` 只读；任何写/启动/注入工具走显式风险标签；对已安装应用禁止原位修改，默认复制到工作区 `.pure/appmap/<slug>/work/` 或用户指定目录。
2. **确认门**：T2/T3（注入、重打包、重签名、二进制补丁）前必须用户确认；`ask_user`/普通回复说明影响与回滚；不因 `YOLO` 权限模式跳过产品级安全确认（具体由 PermissionManager 与应用层双重把关，T2/T3 工具实现内置二次确认参数）。
3. **完整性与可恢复**：创建副本前计算 SHA-256、保存原路径/版本/签名信息；修改后产出 patch 文件与 `rollback.sh`；macOS 提示 ad-hoc/Developer ID 重签与版权/许可影响；Windows 提示 Authenticode 签名失效。
4. **验证闸门**：`app_verify` 必须跑「原功能冒烟 + 新能力断言」；原功能回归失败则自动回滚并报告。无可靠验证路径时不直接交付 T2/T3 结果。
5. **保护止损**：检测到反调试/完整性校验/DRM/授权保护（如多次失败、加固壳、`ptrace`/调试检测、证书校验）时报告并停止注入/补丁，转 T0/T4 或让用户确认授权范围。
6. **隐私**：不读取/外泄目标应用的密钥、令牌、聊天内容或用户数据；如需访问配置仅用于理解扩展点，摘要中脱敏（同 `netGuard`/诊断口径）。

## 六、分期计划与验收

### P0：可用的探索与方案（先落地）
- 内容：`desktop-app-extension` 技能 + `app_probe` + `binary_query`（内置静态摘要：路径/bundle/plist/PE/Mach-O 元数据、签名、架构、依赖/框架线索、Electron asar/Tauri/WebView2/托管运行时启发式）+ AppMap 落盘 + 工具开关/权限标签。
- 验收：
  - 对一个未告知技术栈的已编译应用，pure 先在较少回合内给出带证据的形态判断、入口/资源/配置摘要、2–3 个扩展候选与风险，不倾倒大输出。
  - 能区分 Electron、Tauri、.NET/Java、原生二进制；对保护/未知形态诚实说「证据不足」而非乱猜。
  - 不修改目标应用、不写目标安装目录。

### P1：动态行为与 UI 理解
- 内容：`app_runtime_probe`（启动/附着的日志、进程、文件、端口、配置观测）+ `desktop_ui_map`（macOS AX / Windows UIAutomation）+ 权限状态检查/提示 + 截图读取闭环（复用 `screencapture`/图像读取，后续可原生）。
- 验收：
  - 对一个未知应用能列出主要页面/窗口/控件/快捷键，解释启动后写了哪些配置文件、连了哪些本地端口。
  - 能回答「这个应用怎么实现 xxx / 加 xxx 应该挂在哪个界面或入口」并给出证据位置。

### P2：安全扩展闭环
- 内容：`app_verify`/`app_rollback`、副本管理、T0 外部自动化模板（AX/UIA/URL scheme/CLI/配置）、T1 资源/asar/托管 DLL 模板、T2 Hook 方案模板与确认闸、macOS 重签辅助；可选外部工具适配（rizin/Ghidra/Frida/ILSpy/JADX）。
- 验收：
  - 用测试 fixture 完成端到端「给已编译应用增加一个真实小能力」：原功能冒烟通过、新能力断言通过、原安装未被修改、可一键回滚。
  - 至少覆盖 macOS 的 Electron/Tauri/原生（选二）+ Windows 的 .NET/PE 或 UIA 外部扩展（按平台优先级）。

### P3：深层分析与自进化
- 内容：Ghidra headless / rizin 深度查询、Frida 动态脚本模板、函数/符号/调用图摘要、从成功 AppMap/策略沉淀经验（复用技能/记忆）。
- 验收：对 stripped 原生二进制也能结合动态 trace/反编译给出可定位证据与补丁/Hook 方案；所有外部工具缺席时有降级路径。

### 测试样本与指标
- 样本：自建小型 Electron 应用、Tauri 应用（可用 pure 副本只读分析）、macOS 原生 Swift/ObjC 小应用、剥离符号的 Go/Rust 二进制；Windows 侧 .NET WinForms/WPF 或原生 PE 样本。
- 指标：形态判断准确率/置信度校准、首次有效方案耗时与轮数、上下文 token 预算、是否覆盖原功能回归、回滚成功率、是否误读用户数据。

## 七、风险与缓解

| 风险 | 缓解 |
|---|---|
| 反编译/导出输出巨大烧上下文 | 全部落 AppMap/probes，工具返回摘要+路径；`binary_query` 分页/上限 |
| 外部工具缺失/环境差异 | 工具探测 + 明确 `available:false` + 降级到内置启发式/外部自动化；不阻塞侦察 |
| macOS 权限/签名/加固导致注入失败 | P0/P1 优先外部 UI/配置方案；T2/T3 前检查 hardened/entitlements/TCC，提示重签与回滚，失败不改原位 |
| 误改/破坏用户应用 | 副本优先、哈希、备份、原功能冒烟、自动回滚；T2/T3 必须确认 |
| 保护/合规冲突 | 安全边界与止损规则；只服务本机授权应用 |
| 技能/工具被模型滥用 | 工具风险标签与权限模式门控；默认长尾 `discover_tools` 激活；产品层二次确认不依赖模型自述 |

## 八、待用户拍板的决策

1. **平台优先级**：先 macOS 完整闭环（P0–P2）再 Windows，还是首版双平台同步？建议：**先 macOS 打穿，工具契约与探测表按双平台设计**，P0 即覆盖双平台静态 `app_probe` 的基础部分。
2. **「处理」范围**：是否接受 P2 才开放注入/补丁/重打包且每次确认，P0/P1 只做只读理解与外部自动化/配置扩展？建议：**接受**，先把理解和外部扩展做稳。
3. **外部工具策略**：核心零额外依赖；Ghidra/Frida/rizin/ILSpy/JADX/Detect-It-Easy 作为可选「发现到才调用」，是否允许设置页引导安装但不自动打包？建议：**允许引导/适配，不自动安装也不打进安装包**。
4. **AppMap 位置**：默认放工作区 `.pure/appmap/<slug>/`（便于用户查看/纳入版本）还是 `~/.pure/appmap/`（跨工作区复用）？建议：**默认 `~/.pure/appmap/<slug>/` 作缓存，工作区导出 `app-map.md`/补丁副本**；也可按用户偏好切换。

## 附：参考链接

- Ghidra：https://github.com/NationalSecurityAgency/ghidra
- GhidraMCP：https://github.com/LaurieWired/GhidraMCP ；https://github.com/bethington/ghidra-mcp ；https://github.com/mrphrazer/ghidra-headless-mcp
- Frida：https://github.com/frida/frida ；frida-mcp：https://github.com/dnakov/frida-mcp
- Detect It Easy：https://github.com/horsicq/Detect-It-Easy
- rizin：https://github.com/rizinorg/rizin ；radare2：https://github.com/radareorg/radare2
- Electron ASAR：https://github.com/electron/asar
- ILSpy：https://github.com/icsharpcode/ILSpy ；jadx：https://github.com/skylot/jadx
- macOS AX / Windows UI Automation / pure 现有测试驱动：`scripts/lib/axDump.swift`、`scripts/lib/guiDriver.ts`
