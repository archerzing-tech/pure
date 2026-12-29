#!/bin/sh
# launchd 的 PATH 只有 /usr/bin:/bin，看不到 nvm 里的 node；而 zsh -i 又依赖
# ~/.zshrc 的交互初始化。这里显式找 node，避免 shell 配置变动或 nvm 升级后
# 开机自启失效。
set -eu

case "$(printf '%s' "${PURE_ENV_WORKBUDDY_BRIDGE:-}" | tr '[:upper:]' '[:lower:]')" in
  0|false|off)
    echo '[workbuddy-hy4-bridge] PURE_ENV_WORKBUDDY_BRIDGE 已关闭，桥不启动' >&2
    exit 0
    ;;
esac

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
NODE=

if command -v node >/dev/null 2>&1; then
  NODE=$(command -v node)
elif [ -n "${NVM_DIR:-}" ] && [ -d "$NVM_DIR/versions/node" ]; then
  NODE=$(ls -1 "$NVM_DIR"/versions/node/*/bin/node 2>/dev/null | sort -V | tail -1 || true)
elif [ -d "$HOME/.nvm/versions/node" ]; then
  NODE=$(ls -1 "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -1 || true)
fi

if [ -z "$NODE" ]; then
  for candidate in /usr/local/bin/node /opt/homebrew/bin/node /usr/bin/node; do
    if [ -x "$candidate" ]; then
      NODE=$candidate
      break
    fi
  done
fi

if [ -z "$NODE" ] || [ ! -x "$NODE" ]; then
  echo '[workbuddy-hy4-bridge] 找不到可用的 node' >&2
  exit 127
fi

exec "$NODE" "$SCRIPT_DIR/workbuddy-hy4-bridge.mjs"
