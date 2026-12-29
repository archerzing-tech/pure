#!/bin/sh
# 幂等固化 WorkBuddy Hy4 / Hy4.1 Flash 免费模型给 Pure 使用：
#   1. 安装 launchd LaunchAgent（登录自启 + KeepAlive，开机/重启应用无需重接）
#   2. 在 ~/.pure/config.json 注册并选中自定义 provider（保留其余设置）
# 用法：scripts/install-workbuddy-hy4-bridge.sh [--no-activate]
set -eu

case "$(printf '%s' "${PURE_ENV_WORKBUDDY_BRIDGE:-}" | tr '[:upper:]' '[:lower:]')" in
  0|false|off)
    echo '[workbuddy-hy4-bridge] PURE_ENV_WORKBUDDY_BRIDGE 已关闭，跳过安装（如需启用请去掉该环境变量或设为 1）' >&2
    exit 0
    ;;
esac

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
LABEL=com.pure.workbuddy-hy4-bridge
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
PURE_CONFIG="$HOME/.pure/config.json"
ACTIVATE=1
[ "${1:-}" = "--no-activate" ] && ACTIVATE=0

mkdir -p "$HOME/Library/LaunchAgents" "$HOME/.pure"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>$SCRIPT_DIR/workbuddy-hy4-bridge.sh</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>LowPriorityIO</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$HOME/.pure/workbuddy-bridge.log</string>
  <key>StandardErrorPath</key>
  <string>$HOME/.pure/workbuddy-bridge.log</string>
</dict>
</plist>
EOF

UID_NUM=$(id -u)
launchctl bootout "gui/$UID_NUM/$LABEL" >/dev/null 2>&1 || launchctl unload -w "$PLIST" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$UID_NUM" "$PLIST" >/dev/null 2>&1 || launchctl load -w "$PLIST"
launchctl enable "gui/$UID_NUM/$LABEL" >/dev/null 2>&1 || true

# 等桥就绪；WorkBuddy 未登录时 health 仍应返回 ok（ticket 在每次请求时现读）。
i=0
while [ "$i" -lt 30 ]; do
  if curl -fsS http://127.0.0.1:18491/health >/dev/null 2>&1; then break; fi
  i=$((i + 1))
  sleep 0.2
done
if ! curl -fsS http://127.0.0.1:18491/health >/dev/null 2>&1; then
  echo "桥未就绪，查看 $HOME/.pure/workbuddy-bridge.log" >&2
  exit 1
fi

NODE=
if command -v node >/dev/null 2>&1; then
  NODE=$(command -v node)
elif [ -d "$HOME/.nvm/versions/node" ]; then
  NODE=$(ls -1 "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -1 || true)
fi
if [ -z "$NODE" ]; then
  echo '找不到 node，无法更新 ~/.pure/config.json' >&2
  exit 1
fi

ACTIVATE="$ACTIVATE" "$NODE" - "$PURE_CONFIG" <<'EOF'
const fs = require('node:fs');
const file = process.argv[2];
const activate = process.env.ACTIVATE === '1';
const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
const cfg = before ? JSON.parse(before) : {};
const knownModels = [
  { id: 'hy4-flash-free', name: 'Hy4 Flash (免费)' },
  { id: 'hy4.1-flash-free', name: 'Hy4.1 Flash (免费)' },
];
const knownIds = knownModels.map((m) => m.id);
const budget = {
  contextWindowTokens: 600000,
  outputReserveTokens: 32768,
  safetyMarginTokens: 2048,
};
const customs = Array.isArray(cfg.customProviders) ? cfg.customProviders : [];
const prev = customs.find((p) => p && p.id === 'WorkBuddy') || {};
const prevModels = Array.isArray(prev.models)
  ? prev.models.filter((m) => typeof m === 'string' && m.trim())
  : [];
const models = [...new Set([...knownIds, ...prevModels])];
const modelNames = {
  ...Object.fromEntries(knownModels.map((m) => [m.id, m.name])),
  ...(prev.modelNames && typeof prev.modelNames === 'object' ? prev.modelNames : {}),
};
const modelBudgets = {
  ...Object.fromEntries(knownIds.map((id) => [id, { ...budget }])),
  ...(prev.modelBudgets && typeof prev.modelBudgets === 'object' ? prev.modelBudgets : {}),
};
const defaultModel = typeof prev.defaultModel === 'string' && models.includes(prev.defaultModel)
  ? prev.defaultModel
  : 'hy4.1-flash-free';
const entry = {
  ...prev,
  apiKey: prev.apiKey || '',
  baseURL: 'http://127.0.0.1:18491/v1',
  contextWindowTokens: 600000,
  defaultModel,
  hasApiKey: false,
  id: 'WorkBuddy',
  imageGen: false,
  keyRequired: false,
  modelBudgets,
  modelNames,
  models,
  name: typeof prev.name === 'string' && prev.name.trim() ? prev.name : 'WorkBuddy Hy4 Flash (免费)',
  outputReserveTokens: 32768,
  safetyMarginTokens: 2048,
};
const nextCustoms = [...customs.filter((p) => p && p.id !== entry.id), entry];
const changed = !before || JSON.stringify(customs) !== JSON.stringify(nextCustoms)
  || (activate && (cfg.provider !== entry.id || cfg.model !== entry.defaultModel));
if (changed && before) {
  fs.writeFileSync(`${file}.bak-workbuddy-hy4-${Date.now()}`, before, { mode: 0o600 });
}
cfg.customProviders = nextCustoms;
if (activate) {
  cfg.provider = entry.id;
  cfg.model = entry.defaultModel;
}
const sorted = Object.fromEntries(Object.keys(cfg).sort().map((k) => [k, cfg[k]]));
fs.writeFileSync(file, JSON.stringify(sorted, null, 2) + '\n', { mode: 0o600 });
console.log(`Pure 配置已固化：provider=${cfg.provider} model=${cfg.model}`);
EOF

echo "LaunchAgent 已固化：${PLIST}（开机自启 + 崩溃拉起）"
echo "桥健康：$(curl -fsS http://127.0.0.1:18491/health)"
