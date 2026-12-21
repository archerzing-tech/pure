// src/ui/windowChrome.ts
// 自绘窗口壳（tauri.conf.json decorations:false）的 JS 侧：标题栏右侧三枚
// 窗口键——最小化 / 最大化·还原 / 关闭——在 Windows 与 macOS 上共用同一套
// 皮肤与几何（2026-10-11 用户定稿：都放最右侧）。关闭走 win.close()，Rust
// 侧 CloseRequested 的既有语义（有任务 → 藏进托盘并提示；空闲 → 退出）
// 原样生效，这里不复制那份判断。浏览器 / 测试环境没有窗口可管：控件整组
// 隐藏，data-tauri-drag-region 拖拽区保持惰性。
import { isTauriRuntime } from '../shared/tauri';
import { isWindowsPlatform } from '../shared/backgroundCommand';
import { t } from '../shared/i18n';
import { recordGuiLedgerEntry } from './errorLedger';

/** 拖动窗口的几何:逻辑坐标起点 + 屏幕坐标累计位移。用 screen 坐标而不是
 *  client 坐标——窗口自己一动 client 坐标就跟着跳,反过来把位移抵消掉。 */
export interface MoveGeometry {
  x: number;
  y: number;
}

export function computeMovePosition(start: MoveGeometry, dx: number, dy: number): MoveGeometry {
  return { x: start.x + dx, y: start.y + dy };
}

/** 松手后窗口是否真搬到了请求的位置。SetWindowPos 可能报成功却没搬窗口
 *  （WM_NCLBUTTONDOWN 那个模态循环当年就是静默失效的），而 invoke 的 resolve
 *  只说明消息递到了 Rust；真机「拖不动」必须留下这一条现场。 */
export function moveMismatchNote(requested: MoveGeometry, actual: MoveGeometry, tolerance = 3): string | null {
  if (Math.abs(actual.x - requested.x) <= tolerance && Math.abs(actual.y - requested.y) <= tolerance) return null;
  return `non-modal move did not take effect: requested (${Math.round(requested.x)},${Math.round(requested.y)}) actual (${Math.round(actual.x)},${Math.round(actual.y)})`;
}

export function setupWindowChrome(): void {
  const bar = document.getElementById('window-titlebar');
  if (!bar || bar.dataset.wired === '1') return;
  bar.dataset.wired = '1';

  const min = document.getElementById('win-min');
  const max = document.getElementById('win-max');
  const close = document.getElementById('win-close');
  const labels: ReadonlyArray<readonly [HTMLElement | null, string]> = [
    [min, 'win.minimize'],
    [max, 'win.maximize'],
    [close, 'win.close'],
  ];
  for (const [el, key] of labels) {
    if (!el) continue;
    el.title = t(key);
    el.setAttribute('aria-label', t(key));
  }

  if (!isTauriRuntime()) {
    bar.classList.add('browser-preview');
    return;
  }

  void (async () => {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      const win = getCurrentWindow();
      // 权限缺失等失败必须落日志：capabilities 漏授权时窗口键会「点了没
      // 反应」，静默吞掉就成了无头案（2026-10-11 真机踩过）。
      const safe = (p: Promise<void>): Promise<void> => p.catch((e) => console.warn('[window-chrome]', e));
      min?.addEventListener('click', () => void safe(win.minimize()));
      max?.addEventListener('click', () => void safe(win.toggleMaximize()));
      close?.addEventListener('click', () => void safe(win.close()));

      // 最大化态把 maximize 图标换成 restore，并去掉窗口圆角（铺满屏幕时
      // 圆角会在四角露出底色）。菜单/系统改变窗口尺寸时也会走到 onResized。
      // 拖动窗口时 resize 事件按帧连发：每事件一次 isMaximized() IPC + body
      // class 写入会把样式失效堆在系统 resize 的同一帧里。合帧到一帧一次，
      // 且值没变就不碰 class（2026-11-20 窗口卡顿 P0）。
      let lastMaximized: boolean | null = null;
      let maxSyncFrame = 0;
      let maxSyncing = false;
      let maxSyncAgain = false;
      const applyMax = (isMax: boolean): void => {
        if (lastMaximized === isMax) return;
        lastMaximized = isMax;
        max?.classList.toggle('is-max', isMax);
        document.body.classList.toggle('window-maximized', isMax);
      };
      const syncMax = async (): Promise<void> => {
        // IPC 在飞时再来一拍只记脏标记，不并发第二次；落地后补一拍取最新值。
        if (maxSyncing) { maxSyncAgain = true; return; }
        maxSyncing = true;
        try {
          applyMax(await win.isMaximized());
        } finally {
          maxSyncing = false;
          if (maxSyncAgain) { maxSyncAgain = false; void syncMax(); }
        }
      };
      await syncMax();
      const scheduleMaxSync = (): void => {
        if (maxSyncFrame) return;
        if (typeof requestAnimationFrame !== 'function') { void syncMax(); return; }
        maxSyncFrame = requestAnimationFrame(() => {
          maxSyncFrame = 0;
          void syncMax();
        });
      };
      void win.onResized(scheduleMaxSync);

      // Windows 标题栏拖动改走非模态 SetWindowPos(2026-12-07 用户判例):长时间
      // 使用后按住标题栏拖不动窗口,而输入、缩放、窗口键全正常——大概率是
      // tauri 的 start_dragging 走 WM_NCLBUTTONDOWN(HTCAPTION) 的模态移动
      // 循环静默失效了(与 11-09/11-24 两起 resize 卡死同一条链路)。resize
      // 侧早已换成逐帧 SetWindowPos,这里把拖拽也接上同一条路。
      if (isWindowsPlatform()) installNonModalDrag(bar, win, win.toggleMaximize.bind(win), safe);
    } catch {
      // 窗口 API 意外不可用（例如老版本 webview 注入缺失）：退回浏览器
      // 形态，别留三个点了没反应的按钮。
      bar.classList.add('browser-preview');
    }
  })();
}

/** installNonModalDrag 只用到窗口的几何读侧；单独列出便于单测替身。 */
export interface MoveWindowSource {
  outerPosition(): Promise<{ x: number; y: number }>;
  scaleFactor(): Promise<number>;
}

/** 标题栏非模态拖动（Windows）。搯掉 data-tauri-drag-region 后自己按帧算位置：
 *  只剩一条会改窗口位置的路径，不会再出现「模态循环静默失效」那一类状况。
 *  失败（老壳没有 move_window_nonmodal）把原生拖拽区还回去，宁可退回旧路。 */
function installNonModalDrag(
  bar: HTMLElement,
  win: MoveWindowSource,
  toggleMaximize: () => Promise<void>,
  safe: (p: Promise<void>) => Promise<void>,
): void {
  if (bar.dataset.nonModalDrag === '1') return;
  bar.dataset.nonModalDrag = '1';
  // 一行开机记录：真机回传时先确认「这台机器走的就是非模态路径」，否则
  // 后面所有失败台账都无从判断属于哪条链路。
  recordGuiLedgerEntry({ kind: 'info', message: '[window-chrome] windows non-modal drag installed' });
  // 原生拖拽区必须搯掉：留着就是两套同时在动手，模态入口仍会被触发。
  bar.removeAttribute('data-tauri-drag-region');
  bar.querySelectorAll('[data-tauri-drag-region]').forEach((el) => el.removeAttribute('data-tauri-drag-region'));

  const isControl = (target: EventTarget | null): boolean =>
    target instanceof Element && target.closest('.titlebar-controls, button, input, a, [contenteditable="true"]') !== null;

  let inFlight = false;
  let pending: MoveGeometry | null = null;
  let disabled = false;
  // 台账只记「第一次」：搬不动是持续故障，每拖一下就写一条只会淹没别的
  // 事故，而第一条已经带了请求/实际坐标。
  let failureLogged = false;
  // 等单飞队列排空：Rust 侧 move_window_nonmodal 要等主线程 flush_pending_moves
  // 真正执行完 SetWindowPos 才返回（2026-12-21），所以队列排空即已落位。
  // 保留下面的短间隔补采，兜住 DPI 换算/窗口系统延迟等余量。
  let drainWaiters: Array<() => void> = [];
  const waitForMoves = (): Promise<void> =>
    inFlight || pending ? new Promise<void>((resolve) => drainWaiters.push(resolve)) : Promise.resolve();

  // 单飞 + 最新帧胜利（与 resizeZones 同一口径）：主线程不排水时逐帧投递
  // 只会在它前面越积越深，恢复时要逐帧补做 SetWindowPos。
  const send = (pos: MoveGeometry): void => {
    pending = pos;
    if (inFlight || disabled) return;
    inFlight = true;
    void (async () => {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        while (pending) {
          const next = pending;
          pending = null;
          await invoke('move_window_nonmodal', { x: next.x, y: next.y });
        }
      } catch (err) {
        disabled = true;
        console.warn('[window-chrome] non-modal move failed, falling back to native drag:', err);
        // 退回原生拖拽后用户还能拖，但「走了旧路」本身就是被诊断对象：
        // 没有这一条，真机上新旧两条路成功与失败长得一模一样。
        recordGuiLedgerEntry({
          kind: 'error',
          message: `[window-chrome] non-modal move failed, falling back to native drag: ${err instanceof Error ? err.message : String(err)}`,
          stack: err instanceof Error ? err.stack : undefined,
        });
        bar.setAttribute('data-tauri-drag-region', '');
      } finally {
        inFlight = false;
        if (!pending) {
          const waiters = drainWaiters;
          drainWaiters = [];
          for (const resolve of waiters) resolve();
        }
      }
    })();
  };

  // 松手后先等单飞队列排空，再对实际位置；主线程忙时落位会慢几拍，
  // 未对上就短间隔补采几次，仍对不上才记台账（多窗忙时 200ms 单次采样误报）。
  const LANDING_RETRY_MS = 120;
  const LANDING_RETRY_COUNT = 4;
  const verifyLanding = (requested: MoveGeometry): void => {
    setTimeout(() => {
      void (async () => {
        try {
          await waitForMoves();
          let lastActual: MoveGeometry | null = null;
          for (let attempt = 0; ; attempt += 1) {
            const [pos, factor] = await Promise.all([win.outerPosition(), win.scaleFactor()]);
            lastActual = { x: pos.x / factor, y: pos.y / factor };
            const note = moveMismatchNote(requested, lastActual);
            if (!note) return;
            if (attempt >= LANDING_RETRY_COUNT) break;
            await new Promise<void>((resolve) => setTimeout(resolve, LANDING_RETRY_MS));
          }
          if (failureLogged || !lastActual) return;
          failureLogged = true;
          recordGuiLedgerEntry({
            kind: 'error',
            message: `[window-chrome] ${moveMismatchNote(requested, lastActual)}`,
          });
        } catch (err) {
          if (failureLogged) return;
          failureLogged = true;
          recordGuiLedgerEntry({
            kind: 'error',
            message: `[window-chrome] non-modal drag landing check failed: ${err instanceof Error ? err.message : String(err)}`,
            stack: err instanceof Error ? err.stack : undefined,
          });
        }
      })();
    }, 200);
  };

  bar.addEventListener('pointerdown', (down: PointerEvent) => {
    if (down.button !== 0 || disabled || isControl(down.target)) return;
    down.preventDefault();
    const x0 = down.screenX;
    const y0 = down.screenY;
    let start: MoveGeometry | null = null;
    let lastSent: MoveGeometry | null = null;
    let active = true;

    const finish = (): void => {
      if (!active) return;
      active = false;
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', finish, true);
      window.removeEventListener('pointercancel', finish, true);
      window.removeEventListener('blur', finish);
      try {
        if (bar.hasPointerCapture?.(down.pointerId)) bar.releasePointerCapture(down.pointerId);
      } catch { /* 指针已失效：收尾不能因此抛错 */ }
      // 已退回原生拖拽时不再查：用户拖动仍然有效，只是走了旧路，
      // invoke 失败那条台账已经记过原因。
      if (lastSent && !disabled) verifyLanding(lastSent);
    };

    const onMove = (mv: PointerEvent): void => {
      if (!active) return;
      // 松手事件丢了（切窗/系统接管）也要拆：没有左键按着就没有拖动可言。
      if ((mv.buttons & 1) === 0) { finish(); return; }
      if (!start) return;
      // 2px 阈值：纯点击/手抖不该把窗口抳走一点再弹回。
      if (Math.abs(mv.screenX - x0) <= 2 && Math.abs(mv.screenY - y0) <= 2) return;
      lastSent = computeMovePosition(start, mv.screenX - x0, mv.screenY - y0);
      send(lastSent);
    };

    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', finish, true);
    window.addEventListener('pointercancel', finish, true);
    window.addEventListener('blur', finish);
    try { bar.setPointerCapture(down.pointerId); } catch { /* 捕获失败仍可用窗口级事件 */ }

    // 起始位置只在按下时取一次。最大化时不拖：那会先退出最大化态，用户要的是
    // 双击切换（下面的 dblclick），不是「拖一下变窗口」。
    void (async () => {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        const win = getCurrentWindow();
        if (await win.isMaximized()) { finish(); return; }
        const [pos, factor] = await Promise.all([win.outerPosition(), win.scaleFactor()]);
        if (!active) return;
        start = { x: pos.x / factor, y: pos.y / factor };
      } catch (err) {
        console.warn('[window-chrome] non-modal drag init failed:', err);
        if (!failureLogged) {
          failureLogged = true;
          recordGuiLedgerEntry({
            kind: 'error',
            message: `[window-chrome] non-modal drag init failed: ${err instanceof Error ? err.message : String(err)}`,
            stack: err instanceof Error ? err.stack : undefined,
          });
        }
        finish();
      }
    })();
  });

  // 原生拖拽区摘掉后，双击=最大化切换也得自己接（原来由 tauri 的 drag region 做）。
  bar.addEventListener('dblclick', (ev) => {
    if (isControl(ev.target)) return;
    void safe(toggleMaximize());
  });
}
