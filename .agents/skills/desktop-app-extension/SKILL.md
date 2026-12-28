---
name: desktop-app-extension
description: Explore, understand, and safely extend an installed desktop app (.app/.exe/install dir/process) — optional desktop-app toolkit produces an evidence-backed AppMap, then choose the least invasive extension seam (T0 external first); toolkit is opt-in (PURE_DESKTOP_APP_TOOLKIT=1).
---

# desktop-app-extension

Use this skill when the user asks to understand, analyze, modify, or add a capability to an installed desktop application (Electron/Tauri/WebView2/.NET/Java/Python/Unity/Flutter/Qt/native binary), especially "给这个应用加一个 xxx 能力".

## Scope and safety (non-negotiable)

- Only local apps the user owns or is authorized to modify. Do NOT bypass license/DRM/anti-cheat/login/auth checks or extract vendor credentials. If protection is detected, stop injection/patching and switch to official plugins, external automation, a companion app, or state the limitation.
- Read-only by default. Never modify `/Applications`, Program Files, or user data in place. Any change happens on a copy or an external wrapper layer, after recording hash/backup.
- T2 (runtime hook/injection/repack) and T3 (binary patch + re-sign) require explicit user confirmation before running. YOLO mode does not skip this product-level check.
- Keep large outputs out of context: call `app_probe` / `binary_query` (they return compact summaries + artifact paths under `~/.pure/appmap/<slug>/`), then read only the slices you need.

## Seven-step workflow

1. **Probe first**: activate tools via `discover_tools` ("desktop app probe binary") and call `app_probe` with the app path or process name/PID. Do NOT start with full `strings`, decompilers, or blind shell digging.
   - If `app_probe` returns `action: "reused"`, read the existing manifest summary; pass `refresh: true` after the app updated or if facts look stale.
2. **Use the AppMap**: results live in `~/.pure/appmap/<slug>/` (`manifest.json`, `inventory.json`, `probes/`). Treat manifest `form.primary`, `confidence`, `evidence` as facts; when `confidence` is low or `form` is `unknown`, say evidence is insufficient and run `next_probes` instead of guessing.
3. **Targeted static queries**: call `binary_query` per the form:
   - Electron: `asar` (if asar CLI is installed), `strings` filter, `plist`/`codesign`.
   - Tauri/WebView2: `strings` filter, `plist`, inspect resources/config dirs from the manifest.
   - .NET: `symbols` lists managed types when ilspycmd is installed; then `decompile` with `filter=<Namespace.Type>` decompiles one type via ilspycmd. Without ilspycmd these return `available:false` + hint — fall back to `imports`/`strings`/config dirs or mention the tool.
   - Java: `decompile` with `filter=<com.example.Class>` decompiles one class via jadx when installed (source saved under `probes/`); without jadx use `imports`/`strings` or `javap` via `execute_command`.
   - Native: `imports`, `symbols`, `strings` filter. For stripped binaries use `functions` (rizin/radare2 `afl`, or Ghidra headless when rizin is absent) to get addresses, then `xrefs` / `decompile` with `filter=<symbol|address>` (pseudo-C `pdc`, falling back to disassembly `pdf`; Ghidra headless decompiles to C on its own). When no deep tool is installed these return `available:false` + hint — do not pretend they ran; degrade to dynamic observation instead.
   - Every query writes raw output to `probes/`; use `filter` and `maxResults` to bound what you read.
4. **Dynamic / UI understanding (P1 tools)**: activate via `discover_tools` ("desktop ui map runtime") and call `desktop_ui_map` (target = process name/PID, or omit for frontmost; optional `screenshot:true`) to get windows, controls, bounds and interaction hints into `ui-map.md`; call `app_runtime_probe` on a running app (or `launch:true` — this triggers a permission confirmation card) to collect processes, listening ports, open files and config-file changes into `runtime.md`. `desktop_ui_map` reports missing macOS Accessibility permission with a fix hint. If these tools are unavailable, use the `agent-desktop` skill or bounded `execute_command` probes. Never attach a debugger or inject without confirmation.
5. **List extension candidates**: check `priorExperience` in `app_probe` (verified strategies from earlier runs on the same app). Write 2–3 options into `extension-plan.md` with: invasiveness, whether the original app changes, verifiability, update fragility, rollback, cross-platform. Prefer T0 → T1 → T2 → T3 (see below). Name the concrete seam (file/API/config/UI entry) with evidence.
6. **Implement on a copy**: activate `app_copy` via `discover_tools` ("app copy snapshot") and call `app_copy(source=<installed app>)` — it copies only to `~/.pure/appmap/<slug>/work/`, records source hash + snapshotId and writes a rollback script; never modify the installed app. Edit only `copyPath`. For T2/T3 ask the user explicitly first (impact: signature, entitlements, hardened runtime, Authenticode) and keep the copy as the only change target. For macOS re-sign only the copy (`codesign --force --deep --sign - <copyPath>`) and tell the user what changed. For dynamic trace, use the Frida script templates in `docs/desktop-app-extension-templates.md` only after T2 confirmation. Templates: `docs/desktop-app-extension-templates.md`.
7. **Verify and deliver**: call `app_verify(snapshot=<id>, smoke=[...], capabilities=[...])` — it runs original-behavior smoke checks plus new-capability assertions on the copy, writes `verify/report-*.md`, and auto-restores the copy if smoke fails. Use `app_rollback(snapshot=<id>, mode="remove")` to clean up. Report: app identity + form evidence, what changed (paths + hashes), verification results, unverified risks (signing/TCC/update), and rollback steps. Never report T2/T3 as done without a reliable verification path. If no reliable verification path exists, say so and do not claim success.

## Form → first extension seam

| Form | Quick evidence | Preferred seam |
|---|---|---|
| Electron | `Resources/app.asar`, `Electron Framework` | T0 external/CDP/config; T1 asar patch on a copy |
| Tauri / WebView2 | WebView runtime, `tauri` strings, small Rust binary | T0 config/params/automation; T1 web assets on a copy |
| .NET | `Mono/.Net assembly`, managed DLLs | T0 plugin/config/automation; T1 managed DLL patch on a copy |
| Java | jar/class/JVM runtime | T0 params/plugins; T1 jar patch; T2 `-javaagent` |
| Python packaged | PyInstaller/`_MEI`/python runtime | T0 config; T1 unpacked resources/scripts |
| Unity/Flutter/Qt | UnityPlayer/il2cpp, libflutter, Qt plugins | T0 automation/config; T1 managed DLL/assets |
| macOS native | Mach-O, frameworks, symbols | T0 AX/URL scheme/CLI/config; T2 dylib/Frida; T3 patch |
| Windows native | PE32, imports/exports | T0 UIA/config/CLI; T2 DLL/Frida; T3 patch |
| Unknown/protected | no markers, packer hints | Honest "evidence insufficient"; stop on protection |

## T0 → T4 decision tree

- **T0 External (default)**: UI automation (macOS AX / Windows UIA / agent-desktop), shortcuts, URL schemes, CLI, local API, config/data dirs, official plugins. Reversible, survives updates.
- **T1 Resource/script layer**: modify resources/asar/JS/managed DLL/bytecode/config **on a copy**. Prefer not to touch the installed app.
- **T2 Runtime hook**: startup wrapper, `DOTNET_STARTUP_HOOKS`, `-javaagent`, preload injection, Frida/dylib. Requires user confirmation; check hardened runtime/entitlements.
- **T3 Binary patch**: Mach-O/PE instruction or resource changes + re-sign, only when T0–T2 have no seam and the user confirms. Mandatory backup, checksum, rollback, verification.
- **T4 No feasible seam**: state limits and offer an external companion/proxy alternative. Do not force changes.

## Helper tools available (optional toolkit)

This toolkit is not in the default tool catalog. Enable it explicitly with `PURE_DESKTOP_APP_TOOLKIT=1` before calling its tools; when it is off, use ordinary `read_file` / `execute_command` inspection and keep large output on disk. After enabling, activate the tools via `discover_tools`.

P0: `app_probe` and `binary_query` are read-only toolkit tools (activate via `discover_tools`). P1: `desktop_ui_map` (read-only AX/UIA tree + optional screenshot path) and `app_runtime_probe` (observe a running app; `launch:true` asks for confirmation because it starts the process). P2: `app_copy` (working copy + snapshot + rollback script), `app_verify` (smoke + capability checks on the copy, auto-rollback on smoke failure), `app_rollback` (restore or remove the working copy). P3: `binary_query` adds `functions`/`xrefs`/`decompile` backed by rizin/radare2, with a Ghidra headless (`analyzeHeadless`) fallback when rizin is missing (helper script saved under `<appmap>/ghidra/`; bounded, selector sanitized, graceful fallback when neither is present); managed decompile routes `.dll`/`.exe` to ilspycmd (`symbols` lists types, `decompile filter=<type>`) and `.jar`/`.class`/`.apk`/`.dex` to jadx (`decompile filter=<class>`, output saved under `probes/`), with the same honest `available:false` hint when those tools are absent; `app_verify` pass records experience to `~/.pure/appmap/_experience/index.json`, surfaced as `priorExperience` by `app_probe`; Frida trace templates live in `docs/desktop-app-extension-templates.md`. External tools (asar CLI, rizin/radare2, Ghidra, Frida, ILSpy, jadx) are optional: the tools report which are present and never auto-install them; recommend installation to the user instead of installing silently.
