// src/ui/updater.ts
// Auto-update check using Tauri updater plugin.

// Injected by Vite (build time) as a fallback for non-Tauri / dev runs.
declare const __APP_VERSION__: string;
declare const __BUILD_INFO__: string;

import { showToast } from '../shared/toast';

let _checkedOnStartup = false;

export async function checkForUpdatesSilently(): Promise<void> {
  if (_checkedOnStartup) return;
  _checkedOnStartup = true;

  try {
    const { check } = await import('@tauri-apps/plugin-updater');
    const update = await check();
    if (!update) return;

    const status = document.getElementById('updater-status');
    if (status) {
      status.textContent = `Update available: v${update.version}`;
      status.className = 'update-available';
    }
    // 静默检查原来只写进设置页里那个默认不可见的节点——用户不开设置就永远
    // 不知道有新版，于是「应用内更新」在实际使用中等于不存在。这里补一条
    // toast，只报版本，不在后台擅自下载安装。
    showToast(`发现新版本 v${update.version} — 设置 › 更新可安装`, 6000);
  } catch {
    // Silently ignore — likely not running in Tauri or no network
  }
}

export async function checkForUpdatesManual(): Promise<void> {
  const statusEl = document.getElementById('updater-status');
  const btn = document.getElementById('cfg-check-updates') as HTMLButtonElement | null;

  const setStatus = (text: string, cls: string) => {
    if (statusEl) {
      statusEl.textContent = text;
      statusEl.className = cls;
    }
  };

  try {
    setStatus('Checking for updates…', 'update-checking');
    if (btn) btn.disabled = true;

    const { check } = await import('@tauri-apps/plugin-updater');
    const update = await check();

    if (!update) {
      // 预发布版比稳定通道里最新的一版还新时，updater 会判定「已是最新」——
      // 说清楚，否则用户会以为检查功能坏了。
      const current = await fetchAppVersion();
      setStatus(
        current.includes('-')
          ? `You are up to date ✓（当前是预发布版 ${current}，稳定通道里没有比它更新的版本）`
          : 'You are up to date ✓',
        'update-up-to-date',
      );
      if (btn) btn.disabled = false;
      return;
    }

    setStatus(`Found v${update.version} — downloading…`, 'update-downloading');

    let downloaded = 0;
    let total = 0;
    await update.downloadAndInstall((event) => {
      switch (event.event) {
        case 'Started':
          total = event.data.contentLength ?? 0;
          break;
        case 'Progress':
          downloaded += event.data.chunkLength;
          if (total > 0) {
            const pct = Math.round((downloaded / total) * 100);
            setStatus(`Downloading… ${pct}%`, 'update-downloading');
          }
          break;
        case 'Finished':
          setStatus('Installing…', 'update-downloading');
          break;
      }
    });

    setStatus('Update installed! Restarting…', 'update-up-to-date');

    const { relaunch } = await import('@tauri-apps/plugin-process');
    await relaunch();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setStatus(`Update failed: ${msg}`, 'update-error');
    if (btn) btn.disabled = false;
  }
}

export function setCurrentVersion(version: string): void {
  const el = document.getElementById('update-current-version');
  if (el) el.textContent = version;
}

/**
 * Current app version: the real bundle version inside Tauri, otherwise the
 * version baked in at build time (vite.config.ts define).
 */
export async function fetchAppVersion(): Promise<string> {
  try {
    const { getVersion } = await import('@tauri-apps/api/app');
    return await getVersion();
  } catch {
    return __APP_VERSION__;
  }
}

export async function fetchAndDisplayVersion(): Promise<void> {
  const version = await fetchAppVersion();
  // 版本行带上构建戳（git 短哈希 · 构建时间）——装机验证就看它。
  setCurrentVersion(`${version} · ${__BUILD_INFO__}`);
}
