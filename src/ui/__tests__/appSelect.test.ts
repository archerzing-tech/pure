// src/ui/__tests__/appSelect.test.ts
// 统一下拉（AppSelect）的接线覆盖：原生 select 保留为值与 change 事件来源，
// 触发器与 .cs-popup 弹层接管展示与选择；现有 value 赋值与 change 监听兼容。

import { describe, expect, it, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { enhanceAppSelect } from '../appSelect';

beforeAll(() => {
  GlobalRegistrator.register();
});
afterAll(() => {
  GlobalRegistrator.unregister();
});
beforeEach(() => {
  document.body.innerHTML = '';
});
afterEach(() => {
  document.body.innerHTML = '';
});

function makeSelect(values: string[], selected = 0): HTMLSelectElement {
  const select = document.createElement('select');
  select.id = 'cfg-test';
  select.className = 'setting-select';
  values.forEach((value, i) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = `label-${value}`;
    if (i === selected) option.selected = true;
    select.appendChild(option);
  });
  document.body.appendChild(select);
  return select;
}

describe('AppSelect', () => {
  it('hides the native select, inserts a trigger with the same classes and selected label', () => {
    const select = makeSelect(['a', 'b'], 1);
    enhanceAppSelect(select);
    expect(select.hidden).toBe(true);
    const trigger = document.querySelector<HTMLButtonElement>('.app-select')!;
    expect(trigger).not.toBeNull();
    expect(trigger.classList.contains('setting-select')).toBe(true);
    expect(trigger.querySelector('.app-select-label')?.textContent).toBe('label-b');
    expect(document.querySelector('select[data-app-select-native]')).toBe(select);
  });

  it('opens the unified popup, updates the select value and dispatches a bubbling change', () => {
    const select = makeSelect(['a', 'b']);
    let changes = 0;
    let last = '';
    select.addEventListener('change', () => {
      changes++;
      last = select.value;
    });
    document.body.addEventListener('change', () => { changes += 100; });
    enhanceAppSelect(select);
    const trigger = document.querySelector<HTMLButtonElement>('.app-select')!;
    trigger.click();
    const popup = document.querySelector<HTMLElement>('.cs-popup')!;
    expect(popup).not.toBeNull();
    expect(popup.getAttribute('role')).toBe('listbox');
    const items = document.querySelectorAll<HTMLElement>('.cs-item');
    expect(items.length).toBe(2);
    items[1].click();
    expect(select.value).toBe('b');
    expect(last).toBe('b');
    expect(changes).toBe(101);
    expect(trigger.querySelector('.app-select-label')?.textContent).toBe('label-b');
    expect(document.querySelector('.cs-popup')).toBeNull();
  });

  it('does not dispatch change when the current option is picked again', () => {
    const select = makeSelect(['a', 'b']);
    let changes = 0;
    select.addEventListener('change', () => { changes++; });
    enhanceAppSelect(select);
    const trigger = document.querySelector<HTMLButtonElement>('.app-select')!;
    trigger.click();
    document.querySelectorAll<HTMLElement>('.cs-item')[0].click();
    expect(changes).toBe(0);
    expect(document.querySelector('.cs-popup')).toBeNull();
  });

  it('syncs the trigger label when code assigns select.value programmatically', () => {
    const select = makeSelect(['a', 'b']);
    enhanceAppSelect(select);
    const trigger = document.querySelector<HTMLButtonElement>('.app-select')!;
    select.value = 'b';
    expect(trigger.querySelector('.app-select-label')?.textContent).toBe('label-b');
  });

  it('resyncs after i18n rewrites option text', () => {
    const select = makeSelect(['a', 'b']);
    enhanceAppSelect(select);
    const trigger = document.querySelector<HTMLButtonElement>('.app-select')!;
    select.options[0].textContent = '标签-甲';
    document.dispatchEvent(new CustomEvent('pure:i18n-applied'));
    expect(trigger.querySelector('.app-select-label')?.textContent).toBe('标签-甲');
  });

  it('supports keyboard open, next, choose and Escape close', () => {
    const select = makeSelect(['a', 'b']);
    enhanceAppSelect(select);
    const trigger = document.querySelector<HTMLButtonElement>('.app-select')!;
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.querySelector('.cs-popup')).not.toBeNull();
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(select.value).toBe('b');
    expect(document.querySelector('.cs-popup')).toBeNull();
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.querySelector('.cs-popup')).toBeNull();
  });

  it('keeps the row variant class for schedule selects', () => {
    const select = makeSelect(['daily', 'interval']);
    select.className = 'schedule-kind';
    enhanceAppSelect(select, 'row');
    const trigger = document.querySelector<HTMLButtonElement>('.app-select')!;
    expect(trigger.classList.contains('app-select-row')).toBe(true);
    expect(trigger.classList.contains('schedule-kind')).toBe(true);
  });
});
