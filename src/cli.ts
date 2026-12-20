// src/cli.ts
// CLI entrypoint (v1.1.0 — one-shot + interactive REPL with self-evolving memory).
// Split into cliConfig / cliAdapter / cliHarness / cliRepl (audit ①); this file
// stays the thin orchestrator: arg parsing, the `pure config` wizard, and the
// main() dispatch to one-shot / REPL.
// Usage: pure "question"              → one-shot
//        pure --resume abc123          → resume session
//        pure --workspace .            → REPL
//        pure config                   → set up provider + API key (persisted to ~/.pure/config.json)
import * as readline from 'node:readline';
import { resolveCliAutoApprove } from './cliIntent';
import { CUSTOM_PRESETS, customProviderFor, customProviderLabel, isCustomProviderId, nextCustomProviderId, providerOverrideFor } from './shared/providers';
import { bold, cyan, dim, green, red } from './termcolors';
import type { MCPServerConfig } from './adapter/mcp/MCPTransport';
import { autoDetectProvider, defaultCliAutoApprove, envKeyForProvider, hasAnyApiKeyEnv, loadConfig, mergeWizardConfig, parseCliFlags, resolveDefaultModel, resolveOverrideSecretKey, saveConfig, resolveCharacterProfileId, CONFIG_PATH, PURE_DIR } from './cliConfig';
import { setActiveCharacterProfile } from './character';
import { applySoulOverridesFromDisk } from './character/soulOverrideIO';
import type { CliArgs } from './cliConfig';
import { mergePhaseModelConfig } from './shared/phaseModels';
import { PROVIDER_ENV_HINT, PROVIDER_LABELS } from './cliAdapter';
import { renderLogo, runOneShot, runRepl } from './cliRepl';
import { runGateway, runChannelsCommand } from './cliChannels';
import { runErrorLogCommand } from './cliErrorLog';
import { runSalvageCommand } from './cliSalvage';
import { runSourceCommand } from './cliSource';
import { reapCliMcp } from './cliHarness';

type SubCommand = 'config' | 'gateway' | 'channels' | 'errors' | 'salvage' | 'source' | '';

// ── Arg parsing ──
// Precedence for provider/apiKey/model: --flag > env var > ~/.pure/config.json > defaults.
// This lets you `pure config` once and never worry about env vars again, while still
// allowing one-off overrides per invocation.

/** Collect repeatable `--flag <value>` occurrences (generic flags overwrite;
 * repeatable ones accumulate — e.g. multiple --mcp-server entries). */
function repeatableFlag(raw: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === `--${name}` && raw[i + 1] && !raw[i + 1].startsWith('--')) {
      out.push(raw[i + 1]);
      i += 1;
    }
  }
  return out;
}

/** Parse one `--mcp-server "<name>:<command-or-url>"` value: values containing
 * `://` are http (SSE) endpoints, everything else is a stdio command. */
function parseMcpServerFlag(value: string): MCPServerConfig {
  const sep = value.indexOf(':');
  const name = sep === -1 ? value : value.slice(0, sep).trim();
  const rest = sep === -1 ? '' : value.slice(sep + 1).trim();
  if (rest.includes('://')) {
    return { name: name || 'mcp', transport: 'http', url: rest };
  }
  return { name: name || 'mcp', transport: 'stdio', command: rest.split(/\s+/).filter(Boolean) };
}

/** 会话努力档取值级次：--effort > config.json sessionEffort。不认识的值
 * 当没给（不报错）——手改配置不该炸启动，与 resolveCharacterProfileId 同口径。 */
export function resolveSessionEffort(
  flagValue: string | undefined,
  configured: string | undefined,
): 'off' | 'low' | 'medium' | 'high' | undefined {
  const pick = (v: string | undefined) => (v === 'off' || v === 'low' || v === 'medium' || v === 'high' ? v : undefined);
  return pick(flagValue) ?? pick(configured);
}

function parseArgs(): { args: CliArgs; command: SubCommand } {
  const raw = Bun.argv.slice(2);
  const { flags, positional } = parseCliFlags(raw);

  // Subcommand: `pure config` opens interactive setup. Only treat it as a
  // command when `config` is the SOLE positional (so `pure config my app` is
  // still treated as a prompt, not the wizard).
  let command: SubCommand = '';
  let promptParts = positional;
  if (positional.length === 1 && positional[0] === 'config') {
    command = 'config';
    promptParts = [];
  } else if (positional[0] === 'gateway') {
    command = 'gateway';
    promptParts = positional.slice(1);
  } else if (positional[0] === 'channels') {
    command = 'channels';
    promptParts = positional.slice(1);
  } else if (positional[0] === 'errors') {
    command = 'errors';
    // `--json` / `--clear` 是 errors 子命令自己的开关，必须从原始 argv 取：
    // 统一 flag 解析会把它们当全局 flag 收走，而 runErrorLogCommand 只看
    // args.prompt，于是 `pure errors --clear` 静默无效（2026-12-08 判例）。
    promptParts = raw.slice(raw.indexOf(positional[0]) + 1);
  } else if (positional[0] === 'salvage') {
    command = 'salvage';
    // 与 errors 同一判例：`--out <file>` / `--keep-thinking` 是子命令自己的开关，
    // 走位置参数会被全局 flag 解析吃掉，runSalvageCommand 只会拿到 sessionId。
    promptParts = raw.slice(raw.indexOf(positional[0]) + 1);
  } else if (positional[0] === 'source') {
    // 换源子命令自带 --source/--scope/--confirm，全部从原始 argv 重解析，
    // 避免全局 flag 解析吃掉这些开关后子命令拿不到。
    command = 'source';
    promptParts = raw.slice(raw.indexOf(positional[0]) + 1);
  }

  const fileCfg = loadConfig();
  // SOUL.md 覆盖层（2026-11-06）：人格用户可编辑。两层（~/.pure/SOUL.md 先铺、
  // <workspace>/SOUL.md 覆盖）在注入活跃内核之前应用，之后 activeCharacterProfile()
  // 的三个读取面（两张投影+子代理继承）自然吃到。校验失败的内核回退内置并落
  // trace；stderr 一行真话，不拦启动。
  const soulReport = applySoulOverridesFromDisk({
    globalUserRoot: PURE_DIR,
    workspaceRoot: process.cwd(),
  });
  for (const rejection of soulReport.rejected) {
    console.error(dim(`[soul] ${rejection.id}/${rejection.face} 覆盖被拒：${rejection.reason}`));
  }
  // 人格轨道 刀 5：活跃性格内核由配置（--character > config.json）注入运行时。
  // 必须在下面读 defaultCliAutoApprove() 之前完成——那个默认值就来自内核的
  // 确认倾向。认不出的 id 不生效（保持默认内核）且不报错：手改配置不该炸启动。
  setActiveCharacterProfile(resolveCharacterProfileId(flags.character, fileCfg?.characterProfileId));

  // Precedence for provider: --flag > env (auto-detect) > config > default.
  const envProvider = autoDetectProvider();
  const provider = (flags.provider && flags.provider !== 'auto')
    ? flags.provider
    : (hasAnyApiKeyEnv() ? envProvider : (fileCfg?.provider ?? envProvider));

  // Custom providers own their key inside the custom entry (or none at all for
  // keyless locals) — cloud-key env vars must never leak into their requests.
  const isCustom = isCustomProviderId(fileCfg?.customProviders, provider);
  // Built-ins may carry a per-provider key override: plain `apiKey` in the
  // config (browser mode) or the Rust secrets slot (desktop). It wins over
  // the legacy global file key but loses to --api-key and provider env vars.
  const override = isCustom ? undefined : providerOverrideFor(fileCfg?.providerOverrides, provider);
  // 自定义 provider 的 key 以前在这里直接给空串，只认 config.json 里的明文 apiKey
  // ——GUI 存在密钥库（secrets.json 的 `llm.apiKey.<id>`）的自定义 key，CLI 一律
  // 看不到，真机表现为 401「key 格式错误」。密钥库是同一份文件，直接回退到它；
  // config 明文仍优先（人在 CLI 里显式填的以那个为准）。
  const overrideKey = override?.apiKey || resolveOverrideSecretKey(provider);
  const apiKey = flags['api-key'] ??
    (isCustom
      ? (overrideKey || '')
      : (envKeyForProvider(provider) ?? (overrideKey || fileCfg?.apiKey || '')));

  const model = flags.model ?? fileCfg?.model ?? resolveDefaultModel(provider, fileCfg?.customProviders);
  const workspace =
    (flags.workspace && flags.workspace !== 'true') ? flags.workspace : (fileCfg?.workspace || '.');
  const resume = flags.resume && flags.resume !== 'true' ? flags.resume : '';
  const stateDb = flags['state-db'] ?? '';
  // CLI default: trust the operator — approve every tool call. The flag is
  // a one-way opt-out (`--prompt-on-tool`) so users who want the original
  // interactive confirmation flow can still get it. No positive opt-in
  // flag is needed because the default already matches the common case.
  //
  // 例外（2026-12-07）：默认立场现在来自活跃性格内核（defaultCliAutoApprove），
  // 把「工匠慢线」一类确认倾向的内核放在台上时终端默认逐步问——脚本化多回合
  // 灰度（pty 驱动 REPL、CI 探针）没有人在键盘前，一问就卡死整轮。`--auto-approve`
  // （别名 `--yes`）显式压过内核默认；danger 档仍走交互门，与 --prompt-on-tool
  // 的护栏口径一致：开关只改「普通调用要不要问」，不改「破坏性操作用不用问」。
  const forceAutoApprove = flags['auto-approve'] !== undefined || flags.yes !== undefined;
  const autoApprove = forceAutoApprove
    ? true
    : resolveCliAutoApprove(flags['prompt-on-tool'] !== undefined, defaultCliAutoApprove());

  // MCP servers: GUI-written ~/.pure/config.json entries first, then any
  // repeatable --mcp-server flags (a flag with the same name replaces the
  // config entry so one-off overrides work). Prefix exclusions merge.
  const mcpServers: MCPServerConfig[] = [...(fileCfg?.mcpServers ?? [])];
  for (const entry of repeatableFlag(raw, 'mcp-server')) {
    const server = parseMcpServerFlag(entry);
    const idx = mcpServers.findIndex((s) => s.name === server.name);
    if (idx >= 0) mcpServers[idx] = server;
    else mcpServers.push(server);
  }
  const mcpExcludedPrefixes = [
    ...(fileCfg?.mcpExcludedPrefixes ?? []),
    ...repeatableFlag(raw, 'mcp-exclude-prefix'),
  ];

  // 9.2 — per-phase model routing (experimental): config.json phaseModels
  // first, one-off --think-model / --handover-model / --reflect-model /
  // --judge-model (刀 4.2 判例轻档) flags win per field (same precedence as
  // provider/model).
  const phaseModels = mergePhaseModelConfig(fileCfg?.phaseModels, {
    think: flags['think-model'],
    handover: flags['handover-model'],
    reflect: flags['reflect-model'],
    judge: flags['judge-model'],
  });

  return {
    args: {
      prompt: promptParts.join(' '),
      provider, model, apiKey, workspace, resume, stateDb, autoApprove, autoApproveForced: forceAutoApprove,
      customProviders: fileCfg?.customProviders,
      providerOverrides: fileCfg?.providerOverrides,
      capabilityProbes: fileCfg?.capabilityProbes,
      probeCapabilities: fileCfg?.probeCapabilities,
      mcpServers,
      mcpExcludedPrefixes,
      phaseModels,
      // --effort > config.json sessionEffort > auto（未知值当 auto，不炸启动）。
      effort: resolveSessionEffort(flags.effort, fileCfg?.sessionEffort),
    },
    command,
  };
}

// ── `pure config` — interactive one-time setup ──
// Writes ~/.pure/config.json so future `pure` invocations work without env vars.

async function runConfig(): Promise<void> {
  renderLogo();
  process.stdout.write(`  ${bold('pure config')} ${dim('— set up your provider and API key')}\n`);
  process.stdout.write(`  ${dim('Saved to')} ${CONFIG_PATH}${dim('. You only need to do this once.')}\n`);
  console.log('');

  const existing = loadConfig();

  // Each non-secret question gets its own short-lived readline handle so the
  // raw-mode `askMasked` below can take over stdin without contention.
  const ask = (q: string): Promise<string> => {
    const rlQ = readline.createInterface({ input: process.stdin, output: process.stdout });
    return new Promise(resolve => {
      rlQ.question(q, a => { rlQ.close(); resolve((a ?? '').trim()); });
    });
  };

  // Raw-mode TTY mask for secrets. Each typed OR pasted character writes one `*`
  // so the user has visible confirmation that their paste landed. Falls back to
  // the unmasked `ask` when stdin is not a TTY (CI scripts, `pure config <
  // keys.txt`). Resolves on Enter, exits on Ctrl+C / Ctrl+D, handles Backspace
  // + Ctrl+U. Strips bracketed-paste boundary escapes so they neither reach
  // the secret buffer nor render as `*` junk.
  const askMasked = (q: string): Promise<string> => {
    if (!process.stdin.isTTY) return ask(q);
    return new Promise(resolve => {
      process.stdout.write(q);
      const wasRaw = !!process.stdin.isRaw;
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.setEncoding('utf8');

      let buf = '';
      const cleanup = () => {
        try { process.stdin.setRawMode(wasRaw); } catch {}
        process.stdin.pause();
        process.stdin.removeListener('data', onData);
      };
      const onData = (chunk: string) => {
        // Bracketed-paste wrap: \x1b[200~ … \x1b[201~ — strip the boundary
        // markers so they don't reach the key buffer or get echoed as `*`.
        chunk = chunk.replace(/\x1b\[200~|\x1b\[201~/g, '');
        for (const c of chunk) {
          const code = c.charCodeAt(0);
          if (code === 0x03 || code === 0x04) {           // Ctrl+C / Ctrl+D
            cleanup();
            process.stdout.write('\n');
            process.exit(code === 0x03 ? 130 : 1);
            return;
          }
          if (code === 0x0d || code === 0x0a) {           // Enter / LF
            cleanup();
            process.stdout.write('\n');
            resolve(buf);
            return;
          }
          if (code === 0x08 || code === 0x7f) {           // Backspace
            if (buf.length > 0) { buf = buf.slice(0, -1); process.stdout.write('\b \b'); }
            continue;
          }
          if (code === 0x15) {                            // Ctrl+U (clear line)
            if (buf.length > 0) { process.stdout.write('\b \b'.repeat(buf.length)); buf = ''; }
            continue;
          }
          if (code < 0x20) continue;                      // ignore other ctrl codes
          buf += c;
          process.stdout.write('*');
        }
      };
      process.stdin.on('data', onData);
    });
  };

  try {
    // Provider list: built-ins + user-defined customs + an "add new" option.
    const existingCustoms = existing?.customProviders ?? [];
    const builtInKeys = Object.keys(PROVIDER_LABELS) as Array<Exclude<CliArgs['provider'], 'mock'>>;
    const providerKeys: string[] = [...builtInKeys, ...existingCustoms.map(c => c.id), 'add-custom'];
    process.stdout.write(`  ${dim('Available providers:')}\n`);
    providerKeys.forEach((k, i) => {
      const custom = customProviderFor(existingCustoms, k);
      const label = k === 'add-custom'
        ? 'Add custom provider (OpenAI-compatible, e.g. Ollama)'
        : custom
          ? `${custom.name}${custom.apiKey ? '' : ' (no key)'}`
          : customProviderLabel(existingCustoms, k, existing?.providerOverrides);
      const marker = existing?.provider === k ? green(' ← current') : '';
      process.stdout.write(`    ${cyan(String(i + 1))}) ${label}${marker}\n`);
    });
    const currentIdx = existing && existing.provider !== 'mock' ? providerKeys.indexOf(existing.provider) : -1;
    const defaultHint = currentIdx >= 0 ? String(currentIdx + 1) : '1';
    const providerIdxRaw = await ask(`\n  ${bold('Choose provider')} ${dim(`[1-${providerKeys.length}]`)} ${dim(`(default ${defaultHint})`)}: `);
    let providerIdx = providerIdxRaw ? parseInt(providerIdxRaw, 10) - 1 : (currentIdx >= 0 ? currentIdx : 0);
    if (Number.isNaN(providerIdx) || providerIdx < 0 || providerIdx >= providerKeys.length) providerIdx = 0;

    // Custom-provider add flow: Ollama one-click preset or manual entry.
    let finalCustoms = existingCustoms;
    let provider: string;
    if (providerKeys[providerIdx] === 'add-custom') {
      // Quick presets: 1-Ollama 2-OpenAI 3-OpenRouter 4-NVIDIA, then Manual.
      const presetChoices = CUSTOM_PRESETS.map((p, i) => `[${i + 1}] ${p.name}${p.local ? ' (local)' : ''}`).join('  ');
      const presetRaw = await ask(`\n  ${bold('Preset')} ${dim(`${presetChoices}  [${CUSTOM_PRESETS.length + 1}] Manual`)} ${dim('(default 1)')}: `);
      const presetIdx = parseInt(presetRaw, 10) - 1;
      const preset = presetRaw.trim() === '' || Number.isNaN(presetIdx) ? 0 : presetIdx;
      if (preset >= 0 && preset < CUSTOM_PRESETS.length) {
        const chosen = CUSTOM_PRESETS[preset];
        if (!finalCustoms.some(p => p.id === chosen.id)) {
          finalCustoms = [...finalCustoms, { ...chosen }];
        }
        provider = chosen.id;
        process.stdout.write(`  ${green('✓')} ${chosen.name} preset: ${dim(chosen.baseURL)} ${dim(`(default model ${chosen.defaultModel})`)}\n`);
        if (!chosen.local) process.stdout.write(`  ${dim('API key: paste it when prompted below, or set later with')} ${bold('pure config')}${dim('.')}\n`);
      } else {
        const name = (await ask(`\n  ${bold('Provider name')}: `)).trim();
        if (!name) { process.stdout.write(`\n  ${red('❌ Name is required. Aborting.')}\n`); process.exit(1); }
        const baseURL = (await ask(`  ${bold('Base URL')} ${dim('(OpenAI-compatible, e.g. http://localhost:11434/v1)')}: `)).trim();
        if (!baseURL) { process.stdout.write(`\n  ${red('❌ Base URL is required. Aborting.')}\n`); process.exit(1); }
        const modelsRaw = (await ask(`  ${bold('Models')} ${dim('(comma-separated, e.g. qwen2.5-coder:7b, llama3.1:8b)')}: `)).trim();
        const models = modelsRaw.split(',').map(s => s.trim()).filter(Boolean);
        if (models.length === 0) { process.stdout.write(`\n  ${red('❌ At least one model is required. Aborting.')}\n`); process.exit(1); }
        process.stdout.write(`  ${dim('API key is optional — press Enter to skip for local endpoints.')}\n`);
        const apiKeyRaw = await askMasked(`  ${bold('API key')} ${dim('(optional)')}: `);
        const apiKey = apiKeyRaw.trim();
        const id = nextCustomProviderId(finalCustoms);
        finalCustoms = [...finalCustoms, { id, name, baseURL, models, defaultModel: models[0], apiKey, hasApiKey: false }];
        provider = id;
      }
    } else {
      provider = providerKeys[providerIdx];
    }

    const chosenCustom = customProviderFor(finalCustoms, provider);
    let finalKey = chosenCustom?.apiKey ?? '';
    if (!chosenCustom) {
      // Built-in providers require a key — raw-mode masked read so the user
      // sees `*` per character and gets a post-paste confirmation like
      // `✓ Captured 51 chars (sk-…XX)`. The key never appears in scrollback.
      process.stdout.write(`\n  ${dim(`Get your key from the provider, then paste it below. Env var: ${PROVIDER_ENV_HINT[provider as keyof typeof PROVIDER_ENV_HINT]}`)}\n`);
      const apiKeyRaw = await askMasked(`  ${bold('API key')}${existing?.apiKey ? dim(' (Enter to keep current)') : ''}: `);
      const apiKey = apiKeyRaw.trim();
      if (apiKey && process.stdin.isTTY) {
        // First 3 + last 2 chars (e.g. `sk-…XX`) so the user can verify they
        // pasted the right key without seeing the whole secret.
        const preview = apiKey.length > 5 ? `${apiKey.slice(0, 3)}…${apiKey.slice(-2)}` : '***';
        process.stdout.write(`  ${green('✓')} Captured ${apiKey.length} chars (${preview})\n`);
      }
      finalKey = apiKey || existing?.apiKey || '';
      if (!finalKey) {
        process.stdout.write(`\n  ${red('❌ An API key is required for this provider. Aborting.')}\n`);
        process.exit(1);
      }
    } else if (!finalKey) {
      if (chosenCustom && !chosenCustom.local) {
        // Cloud presets (OpenAI / OpenRouter / NVIDIA) still need a key.
        const apiKeyRaw = await askMasked(`  ${bold('API key')} ${dim('(required for this provider)')}: `);
        const apiKey = apiKeyRaw.trim();
        if (apiKey && process.stdin.isTTY) {
          const preview = apiKey.length > 5 ? `${apiKey.slice(0, 3)}…${apiKey.slice(-2)}` : '***';
          process.stdout.write(`  ${green('✓')} Captured ${apiKey.length} chars (${preview})\n`);
        }
        finalKey = apiKey;
        if (!finalKey) {
          process.stdout.write(`\n  ${red('❌ An API key is required for this provider. Aborting.')}\n`);
          process.exit(1);
        }
        const entryIdx = finalCustoms.findIndex(p => p.id === chosenCustom.id);
        if (entryIdx >= 0) finalCustoms[entryIdx] = { ...finalCustoms[entryIdx], apiKey: finalKey };
      } else {
        process.stdout.write(`\n  ${dim('No API key — sending without Authorization (local endpoint).')}\n`);
      }
    }

    // Model
    const defaultModel = resolveDefaultModel(provider, finalCustoms);
    const modelRaw = await ask(`\n  ${bold('Model')} ${dim(`(Enter for default: ${defaultModel})`)}: `);
    const model = modelRaw || existing?.model || defaultModel;

    // Workspace (optional)
    const workspaceRaw = await ask(`  ${bold('Workspace')} ${dim('(Enter for current dir ".")')}: `);
    const workspace = workspaceRaw || existing?.workspace || '.';

    // Wizard answers only overwrite the fields it asks about; everything else
    // in the shared file (mcpServers / mcpExcludedPrefixes / hubSkills /
    // providerOverrides) survives the re-run. Rebuilding the object here used
    // to erase every section the wizard does not know about.
    const cfg = mergeWizardConfig(existing, {
      provider,
      apiKey: finalKey,
      model,
      workspace,
      customProviders: finalCustoms,
    });
    saveConfig(cfg);

    const providerLabelOut = customProviderLabel(finalCustoms, provider, existing?.providerOverrides)
      ?? PROVIDER_LABELS[provider as keyof typeof PROVIDER_LABELS];
    console.log('');
    process.stdout.write(`  ${green('✅ Saved.')} ${dim('Config written to')} ${CONFIG_PATH}\n`);
    process.stdout.write(`     ${dim('Provider:')} ${cyan(providerLabelOut)}\n`);
    process.stdout.write(`     ${dim('Model:')}    ${cyan(model)}\n`);
    process.stdout.write(`     ${dim('Workspace:')}${cyan(workspace)}\n`);
    process.stdout.write(`\n  ${dim('You can now run')} ${bold('pure')} ${dim('or')} ${bold('pure "your question"')} ${dim('.')}\n`);
    process.stdout.write(`  ${dim('Re-run')} ${bold('pure config')} ${dim('to change anything later.')}\n`);
  } finally {
    // ask() and askMasked() each manage their own stdin handles; nothing to close here.
  }
}

// ── Entry ──

async function main() {
  const { args, command } = parseArgs();

  if (command === 'config') {
    await runConfig();
    return;
  }

  if (command === 'gateway') {
    await runGateway(args);
    return;
  }

  if (command === 'channels') {
    await runChannelsCommand(args);
    return;
  }

  if (command === 'errors') {
    // 错误台账调测入口（~/.pure/gui_errors.log 四源 JSONL）：pure errors [N] [--json|--clear]
    process.exit(runErrorLogCommand((args.prompt ?? '').split(/\s+/).filter(Boolean)));
  }

  if (command === 'salvage') {
    // 崩溃打捞（~/.pure/sessions/<id>/turn.journal.jsonl）：
    // pure salvage <sessionId> [--out <file>] [--keep-thinking]
    process.exit(runSalvageCommand((args.prompt ?? '').split(/\s+/).filter(Boolean)));
  }

  if (command === 'source') {
    // CLI 换源入口：GUI 的 file 级降级提示指向这里。
    process.exit(await runSourceCommand((args.prompt ?? '').split(/\s+/).filter(Boolean)));
  }

  if (args.prompt) {
    await runOneShot(args);
  } else {
    await runRepl(args);
  }
}

// 审计批 6③：`main().catch(console.error)` 有两个洞——抛错路径退出码仍是 0
// （脚本/CI 看到「成功」），且 throw 跳过了成功路径之后的 MCP 收尾，stdio
// server 进程变孤儿。两条路径都 reap（尽力而为、不再抛）；用 exitCode 而不是
// process.exit，让 stdout 自然冲刷。
main().then(
  () => reapCliMcp(),
  (err) => {
    console.error(err);
    reapCliMcp();
    process.exitCode = 1;
  },
);
