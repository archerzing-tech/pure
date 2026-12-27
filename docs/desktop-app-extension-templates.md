# 桌面应用扩展模板（P2，2026-12-27）

> 状态：**模板文档（配合 `desktop-app-extension` 技能与 `app_copy` / `app_verify` / `app_rollback` 使用）**
> 原则：先只读理解（`app_probe` / `binary_query` / `desktop_ui_map` / `app_runtime_probe`），再选最小侵入扩展缝；只改副本，不改已安装应用。

## T0 外部扩展（默认首选，不改应用）

适用：菜单/快捷键/辅助窗口/剪贴板/文件联动/本地 API/配置目录/官方插件。

1. 用 `desktop_ui_map`（可选 `screenshot:true`）记录入口控件与快捷键。
2. 用 `app_runtime_probe` 记录启动后写入的配置/数据目录与监听端口，确定外部联动点。
3. 实现方式任选：
   - macOS：`agent-desktop` 技能 / `cliclick`（已有 `install_desktop_control` 预设）/ URL scheme / 配置目录。
   - Windows：UIAutomation / `agent-desktop` / CLI / 配置目录。
4. 验证：不修改应用即可验收；用 `app_verify` 的 `command` / `fileExists` / `fileContains` 检查外部产物与配置。

风险点：辅助功能/屏幕录制权限；窗口遮挡导致 AX 为空；系统更新导致的快捷键/菜单变化。

## T1 资源/脚本层（副本优先）

适用：Electron `app.asar` / 前端资源、配置文件、语言包、托管 DLL/jar/字节码、Python 打包资源。

1. `app_copy source=<已安装应用>` → 得到 `snapshotId` 与 `copyPath`（在 `~/.pure/appmap/<slug>/work/`）。
2. 只改 `copyPath` 下的内容：
   - Electron：解包/重打包 `app.asar`（`asar` CLI 可选，未安装不自动装）。
   - Tauri/WebView2：改副本里的前端资源或配置。
   - .NET/Java：在副本上改 DLL/jar 或资源；保留原始备份。
3. `app_verify snapshot=<id> smoke=[...] capabilities=[...]`：
   - `smoke`：原功能冒烟（例如启动命令输出关键字、关键资源文件存在）。
   - `capabilities`：新能力断言（新增文件/配置/资源包含新标记）。
   - 冒烟失败会按快照自动恢复副本并报告。
4. 交付：给出 `snapshotId`、改动路径、验证报告路径（`verify/report-*.md`）与回滚命令（`sh <appmap>/verify/rollback-<id>.sh` 或 `app_rollback`）。
5. 若需要把副本放回外部位置，由用户确认后手动操作；工具不覆盖原安装目录。

## T2 运行时 Hook（必须用户确认）

适用：Electron preload/main 注入、`.NET` `DOTNET_STARTUP_HOOKS`、Java `-javaagent`、启动包装器、Frida/dylib。

确认前必须说明：
- 是否修改签名/entitlements（macOS hardened runtime、TCC 权限、ad-hoc/Developer ID 重签影响）。
- Windows Authenticode 签名将失效；分发/合规影响。
- 更新应用后 Hook 可能失效；回滚方式。

实施步骤（仅在副本/外部包装器上）：
1. 先写 `extension-plan.md`：扩展缝、候选方案、风险、验证方法、回滚计划。
2. `app_copy` 建副本并记录源哈希。
3. 在副本上放置 Hook/包装器，不写回原应用。
4. macOS 若改过 bundle 内容，对副本重签名（示例，仅在副本上）：
   ```sh
   codesign --force --deep --sign - "<copyPath>"
   codesign --verify --deep --strict "<copyPath>"
   ```
   注意：ad-hoc 签名会改变 Gatekeeper/公证状态；需向用户说明。
5. `app_verify` 跑原功能冒烟 + 新能力断言；无可靠验证路径时不得宣告完成。
6. 失败时 `app_rollback snapshot=<id>` 恢复副本；需要让用户拒绝则保留原安装不动。

## T3 二进制补丁（最后手段，必须确认 + 备份）

- 仅在 T0–T2 无可行缝且用户明确确认时使用。
- 只能在副本上补丁；必须保留源哈希、补丁文件、`rollback.sh` 与验证报告。
- 若检测到壳/反调试/完整性校验/DRM/授权保护：停止并转 T0/T4 或说明限制。

## P3 深度分析与动态 Trace 模板

### rizin / radare2 深度查询（`binary_query`）

已安装 rizin 或 radare2 时，`binary_query` 会直接跑：

```json
{"target": "MyApp", "query": "functions", "filter": "main", "maxResults": 40}
{"target": "MyApp", "query": "xrefs", "filter": "sym.imp.objc_msgSend", "maxResults": 40}
{"target": "MyApp", "query": "decompile", "filter": "0x100003f20", "maxResults": 80}
```

- `filter` 只允许地址/符号名字符（字母、数字、`_ . $ @ : + -`）；其它字符会被拒绝，防 rizin 命令注入。
- `decompile` 优先 `pdc`（伪 C），不可用或空输出时退回 `pdf`（反汇编），结果标明 `engine`。
- rizin/radare2 缺席但检测到 Ghidra headless（`analyzeHeadless`）时，同一 `functions` / `xrefs` / `decompile` 查询回退到 Ghidra：工具把只读脚本写到 `~/.pure/appmap/<slug>/ghidra/PureBinaryQuery.java`，在临时项目上运行并解析 `PURE_GHIDRA_BEGIN/END` 之间的结果；原始日志仍落 `probes/`。
- 两种深度工具都缺席时返回 `available:false` 与安装/降级提示，**不会失败掉整次探查**：退回 `symbols/imports/strings` + 动态观测（`desktop_ui_map` / `app_runtime_probe`）。
- 只读，不自动安装工具；大输出落 `probes/`，只回摘要与匹配行。

对 stripped 原生二进制：`symbols` 可能为空 → 用 `functions` 找地址 → 对关键调用 `xrefs` / `decompile` → 结合动态 trace（日志/UI/端口）定位扩展点；证据不足时不要提出 T2/T3 改动。

### .NET / Java 只读反编译（`binary_query`，可选 ilspycmd / jadx）

已安装 `ilspycmd` 时：

```json
{"target": "<app>/Foo.dll", "query": "symbols", "filter": "Main"}
{"target": "<app>/Foo.dll", "query": "decompile", "filter": "Namespace.MainWindow"}
```

- `symbols` 在 `.dll` 上改用 `ilspycmd -l cisde` 列出托管类型（`.exe` 且 nm 读不出符号时同样退回）。
- `decompile` 用 `ilspycmd -t <type> <assembly>` 只反编译一个类型（嵌套类型用 `+`，泛型用反引号）。

已安装 `jadx` 时（`.jar` / `.class` / `.apk` / `.dex` / `.aar`）：

```json
{"target": "<app>/app.jar", "query": "decompile", "filter": "com.example.MainActivity"}
```

- `jadx --single-class <class>` 只反编译一个类，源码写到 `~/.pure/appmap/<slug>/probes/java-decompile-<hash>.java`，只回摘要与匹配行；大型归档不会被整包倾倒。
- 工具缺席时返回 `available:false` 与安装提示（`dotnet tool install -g ilspycmd` / 安装 jadx），不失败整次探查；selector 拒绝空白与 shell 元字符。

### Frida 动态 trace 模板（T2，必须用户确认）

仅在副本/外部包装器上使用；先说明签名失效与崩溃风险，并保留 `app_rollback` 路径。

macOS / Windows 通用 C 函数追踪（`frida-trace` 已安装时）：

```sh
frida-trace -f "<copyPath>/Contents/MacOS/<Exe>" -I "*<Keyword>*"
# Windows: frida-trace -f "<copyPath>\\<Exe>.exe" -I "*<Keyword>*"
```

自定义脚本模板（`hook-template.js`，保存到 AppMap 的 `verify/`，不进上下文）：

```javascript
// 只读观测模板：打印命中参数与返回，不修改业务数据。
const target = Module.findExportByName(null, '<SymbolOrImport>');
if (target) {
  Interceptor.attach(target, {
    onEnter(args) {
      this.arg0 = args[0];
      send({ event: 'enter', symbol: '<SymbolOrImport>', arg0: ptr(this.arg0).toString() });
    },
    onLeave(retval) {
      send({ event: 'leave', symbol: '<SymbolOrImport>', retval: retval.toString() });
    },
  });
} else {
  send({ event: 'not-found', symbol: '<SymbolOrImport>' });
}
```

调用方式（需用户已装 frida；脚本放 `~/.pure/appmap/<slug>/verify/`）：

```sh
frida -f "<copyPath>/Contents/MacOS/<Exe>" -l "$HOME/.pure/appmap/<slug>/verify/hook-template.js" --no-pause
# 附加到已启动进程：frida "<ProcessName>" -l "$HOME/.pure/appmap/<slug>/verify/hook-template.js"
```

macOS 上如应用启用 hardened runtime，Frida 注入会被拒；此时不要绕过保护，改走 T0 外部自动化或说明限制。Windows 可用 `frida-trace` 对 `kernel32.dll` / 托管程序集做类似观测。

### 经验沉淀

- `app_verify` 通过后自动把摘要写入 `~/.pure/appmap/_experience/index.json`（最多 50 条，按 snapshot 去重）。
- 下次 `app_probe` 对同一应用会返回 `priorExperience`（最多 3 条），直接复用上次的验证/回滚方式。
- 需要干净环境时可传 `recordExperience:false`。

## 交付清单模板

```markdown
## App 身份与形态
- path / version / bundleId / form / confidence / evidence

## 扩展方案
- 选择层级（T0–T4）与理由
- 改动路径（仅副本）与快照 ID
- 风险：签名 / 权限 / 更新失效 / 合规

## 验证结果
- 原功能冒烟：pass/fail（报告路径）
- 新能力断言：pass/fail（报告路径）
- 是否自动回滚：是/否 + 回滚命令

## 未验证风险与回滚
- 未验证项
- 回滚方式：app_rollback snapshot=<id> 或 sh <rollback脚本>
```
