// src/ui/__tests__/windowChrome.test.ts
// Windows 标题栏拖动换成非模态 SetWindowPos 之后的行为锁（2026-12-07 判例：
// 长时间使用后按标题栏拖不动，其余输入全正常）。纯几何可测；接线按仓库既有
// 做法用源码文本断言（真拖动要窗口与指针，无头环境测不了）。

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { computeMovePosition, moveMismatchNote } from '../windowChrome';

const chromeSource = () => readFileSync(new URL('../windowChrome.ts', import.meta.url), 'utf8');
const rustSource = () =>
  readFileSync(new URL('../../../src-tauri/src/window_ops.rs', import.meta.url), 'utf8') +
  '\n' +
  readFileSync(new URL('../../../src-tauri/src/lib.rs', import.meta.url), 'utf8');

describe('computeMovePosition（非模态拖动几何）', () => {
  it('按屏幕位移平移起始位置', () => {
    expect(computeMovePosition({ x: 100, y: 80 }, 40, -25)).toEqual({ x: 140, y: 55 });
  });

  it('零位移原样返回（点击不该挪窗口）', () => {
    expect(computeMovePosition({ x: 0, y: 0 }, 0, 0)).toEqual({ x: 0, y: 0 });
  });
});

describe('moveMismatchNote（落点校验）', () => {
  it('2px 内的取整/DPI 误差不算失败', () => {
    expect(moveMismatchNote({ x: 100, y: 200 }, { x: 101, y: 198 })).toBeNull();
  });

  it('窗口没动就报出请求与实际坐标', () => {
    expect(moveMismatchNote({ x: 140, y: 260 }, { x: 100, y: 200 })).toContain(
      'requested (140,260) actual (100,200)',
    );
  });
});

describe('Windows 拖动接线（源级锁）', () => {
  it('Windows 上装非模态拖动，并把原生拖拽区摘掉', () => {
    const src = chromeSource();
    expect(src).toContain('if (isWindowsPlatform()) installNonModalDrag(');
    expect(src).toContain("bar.removeAttribute('data-tauri-drag-region')");
    // 只有一条会改窗口位置的路径：不能同时留着 tauri 的模态入口。
    expect(src).toContain('bar.querySelectorAll(\'[data-tauri-drag-region]\')');
  });

  it('失败时还给原生拖拽区，不让窗口彻底拖不动', () => {
    const src = chromeSource();
    expect(src).toContain("bar.setAttribute('data-tauri-drag-region', '')");
    expect(src).toContain('falling back to native drag');
  });

  it('Rust 侧提供 move_window_nonmodal 并注册进 invoke_handler', () => {
    const rust = rustSource();
    expect(rust).toContain('async fn move_window_nonmodal(');
    expect(rust).toContain('            move_window_nonmodal,');
    // 非模态路径：只改位置，绝不发 NC 消息。
    expect(rust).toContain('SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE');
  });

  it('invoke 返回前等主线程真正执行 SetWindowPos', () => {
    const rust = rustSource();
    expect(rust).toContain('queue_move(&window, [x, y], Some(tx))?');
    expect(rust).toContain('rx.await');
    expect(rust).toContain('for waiter in slot.waiters');
  });

  it('拖动失败落 gui_errors.log，不只停在 console', () => {
    const src = chromeSource();
    expect(src).toContain('recordGuiLedgerEntry({');
    expect(src).toContain('non-modal drag landing check failed');
    const rust = rustSource();
    // Rust 侧看得到 SetWindowPos 的真实结果，前端拿不到。
    expect(rust).toContain('kind\": \"window_drag\"');
    expect(rust).toContain('non-modal move failed: SetWindowPos(');
  });

  it('双击标题栏仍然切换最大化（原生拖拽区摘掉后由自己接）', () => {
    const src = chromeSource();
    expect(src).toContain("bar.addEventListener('dblclick'");
    expect(src).toContain('void safe(toggleMaximize());');
  });
});

describe('Windows 禁用 WebView2 原生拖拽区（2026-12-21 主线程卡死判例）', () => {
  const styles = () => readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const critical = () => readFileSync(new URL('../critical.css', import.meta.url), 'utf8');
  const wryWebview2 = () =>
    readFileSync(new URL('../../../src-tauri/vendor/wry/src/webview2/mod.rs', import.meta.url), 'utf8');

  it('侧栏原生拖拽声明在 Windows 被更高优先级覆盖为 no-drag', () => {
    expect(styles()).toMatch(/#sidebar\s*\{[^}]*-webkit-app-region:\s*drag;/s);
    expect(critical()).toMatch(
      /\[data-platform="win"\] #sidebar\s*\{[^}]*-webkit-app-region:\s*no-drag;/s,
    );
  });

  it('wry 在 Windows 关闭 WebView2 non-client region 支持', () => {
    const src = wryWebview2();
    expect(src).toContain('SetIsNonClientRegionSupportEnabled(false)');
    expect(src).not.toContain('SetIsNonClientRegionSupportEnabled(true)');
  });
});
