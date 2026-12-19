// src/ui/appSelect.ts
// 统一下拉：把原生 <select> 增强为「隐藏原生控件 + 应用风格触发器 + 页内弹层」。
// 原生 select 仍留在 DOM 里作为值与 change 事件的来源，现有 value 读写与
// change 监听保持不变；触发器接管点击区域与展示。
//
// WHY 不直接用原生 <select> 的弹层：macOS WKWebView 下 <select> 弹出的是系统
// NSMenu，跟随系统主题而不是应用主题；Tauri 的拖放处理器还会让它闪退（见
// composerSelect.ts）。设置页与定时任务里的下拉统一走这一层，弹层复用
// .cs-popup / .cs-item，全应用只有一种下拉视觉。

const CHEVRON_SVG =
  '<svg width="10" height="6" viewBox="0 0 10 6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 1l4 4 4-4"/></svg>';

const CHECK_SVG =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';

type AppSelectVariant = 'field' | 'row';

interface AppSelectEntry {
  select: HTMLSelectElement;
  trigger: HTMLButtonElement;
  sync: () => void;
}

const registry = new Set<AppSelectEntry>();
let closeActive: (() => void) | null = null;
let i18nBoundDocument: Document | null = null;

function ensureI18nListener(): void {
  if (typeof document === 'undefined' || i18nBoundDocument === document) return;
  // 记实际绑定的 document 对象：测试里 happy-dom 会重新注册并换掉全局 document。
  i18nBoundDocument = document;
  // option 文本由 applyTranslations 按当前语言改写；触发器标签取自 option 文本，
  // 所以每次翻译落地后要重读一遍。
  document.addEventListener('pure:i18n-applied', () => {
    for (const entry of [...registry]) {
      if (!entry.select.isConnected) {
        registry.delete(entry);
        continue;
      }
      try {
        entry.sync();
      } catch {
        // 已卸载或正在销毁的 select 不阻塞其余触发器的同步。
      }
    }
  });
}

/** 把单个原生 select 升级为统一下拉。重复调用是幂等的。 */
export function enhanceAppSelect(select: HTMLSelectElement, variant: AppSelectVariant = 'field'): void {
  if (select.dataset.appSelectEnhanced === '1') return;
  ensureI18nListener();
  select.dataset.appSelectEnhanced = '1';
  select.dataset.appSelectVariant = variant;

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = `${select.className} app-select app-select-${variant}`.trim();
  if (select.id) trigger.dataset.appSelectFor = select.id;
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');

  const labelEl = document.createElement('span');
  labelEl.className = 'app-select-label';
  const chevron = document.createElement('span');
  chevron.className = 'app-select-chevron';
  chevron.setAttribute('aria-hidden', 'true');
  chevron.innerHTML = CHEVRON_SVG;
  trigger.append(labelEl, chevron);

  const accessibleName = resolveAccessibleName(select);
  if (accessibleName) trigger.setAttribute('aria-label', accessibleName);
  if (select.title) trigger.title = select.title;
  else if (accessibleName) trigger.title = accessibleName;

  // 原生控件退到幕后：保留 id / value / options / change 监听，只让触发器接管布局。
  select.hidden = true;
  select.dataset.appSelectNative = '1';
  select.tabIndex = -1;
  select.setAttribute('aria-hidden', 'true');
  if (select.parentNode) select.insertAdjacentElement('afterend', trigger);

  const sync = (): void => {
    const options = Array.from(select.options);
    const current = options.find((option) => option.value === select.value);
    const text = (current?.textContent ?? '').trim() || select.value || '';
    labelEl.textContent = text;
  };
  sync();

  // 现有代码大量直接给 select.value 赋值（loadToForm / 探测回填等）：
  // 拦住实例上的 value，落值后同步触发器标签。
  const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
  if (desc?.get && desc?.set) {
    const nativeGet = desc.get;
    const nativeSet = desc.set;
    try {
      Object.defineProperty(select, 'value', {
        configurable: true,
        enumerable: false,
        get() {
          return nativeGet.call(select) as string;
        },
        set(next: string) {
          nativeSet.call(select, String(next));
          sync();
        },
      });
    } catch {
      // 极端环境禁止覆盖实例属性时退化为原生行为；选项变化仍靠 MutationObserver 同步。
    }
  }

  if (typeof MutationObserver !== 'undefined') {
    const observer = new MutationObserver(() => sync());
    observer.observe(select, { childList: true, subtree: true, characterData: true });
  }

  let popup: HTMLDivElement | null = null;
  let currentOptions: HTMLOptionElement[] = [];
  let activeIndex = -1;
  let isOpen = false;

  function highlightActive(): void {
    if (!popup) return;
    popup.querySelectorAll<HTMLElement>('.cs-item').forEach((el) => {
      el.classList.toggle('active', Number(el.dataset.index) === activeIndex);
    });
    const active = popup.querySelector<HTMLElement>(`.cs-item[data-index="${activeIndex}"]`);
    active?.scrollIntoView?.({ block: 'nearest' });
  }

  function close(): void {
    if (!isOpen) return;
    isOpen = false;
    popup?.remove();
    popup = null;
    if (closeActive === close) closeActive = null;
    trigger.classList.remove('open');
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('mousedown', onDocumentMouseDown, true);
    window.removeEventListener('resize', onDismiss);
    window.removeEventListener('scroll', onDismiss);
  }

  function onDocumentMouseDown(event: MouseEvent): void {
    if (!isOpen) return;
    const target = event.target as Node;
    if (popup?.contains(target) || trigger.contains(target)) return;
    close();
  }

  function onDismiss(): void {
    close();
  }

  function choose(index: number): void {
    const option = currentOptions[index];
    if (!option) return;
    const next = option.value;
    const changed = next !== select.value;
    close();
    if (!changed) return;
    select.value = next;
    sync();
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function renderItems(): void {
    if (!popup) return;
    popup.replaceChildren();
    currentOptions.forEach((option, index) => {
      const item = document.createElement('div');
      item.className = 'cs-item';
      item.setAttribute('role', 'option');
      item.dataset.index = String(index);
      const selected = option.value === select.value;
      item.setAttribute('aria-selected', selected ? 'true' : 'false');
      const check = document.createElement('span');
      check.className = 'cs-item-check-slot';
      check.innerHTML = selected ? CHECK_SVG : '';
      const text = document.createElement('span');
      text.className = 'cs-item-text';
      text.textContent = (option.textContent ?? '').trim() || option.value;
      item.append(check, text);
      item.addEventListener('mouseenter', () => {
        activeIndex = index;
        highlightActive();
      });
      item.addEventListener('click', () => choose(index));
      popup!.appendChild(item);
    });
    activeIndex = Math.max(0, currentOptions.findIndex((option) => option.value === select.value));
    highlightActive();
  }

  function openPopup(): void {
    if (isOpen || select.disabled) return;
    currentOptions = Array.from(select.options).filter((option) => !option.disabled);
    if (currentOptions.length === 0) return;
    closeActive?.();
    popup = document.createElement('div');
    popup.className = 'cs-popup';
    popup.setAttribute('role', 'listbox');
    document.body.appendChild(popup);
    renderItems();
    // 与 ComposerSelect 同款 fixed 定位：贴在触发器下方，空间不足先压缩高度。
    const rect = trigger.getBoundingClientRect();
    const popupRect = popup.getBoundingClientRect();
    const margin = 8;
    const spaceBelow = window.innerHeight - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    let top: number;
    let maxHeight: number | null = null;
    if (spaceBelow >= 120 || spaceBelow >= spaceAbove) {
      top = Math.max(margin, rect.bottom + 6);
      if (popupRect.height > spaceBelow) maxHeight = Math.max(120, spaceBelow - 6);
    } else {
      const h = Math.min(popupRect.height, spaceAbove);
      top = Math.max(margin, rect.top - h - 6);
      if (popupRect.height > spaceAbove) maxHeight = Math.max(120, spaceAbove - 6);
    }
    popup.style.left = `${Math.max(margin, Math.min(rect.left, window.innerWidth - popupRect.width - margin))}px`;
    popup.style.top = `${top}px`;
    popup.style.minWidth = `${Math.min(340, Math.max(200, rect.width))}px`;
    if (maxHeight !== null) popup.style.maxHeight = `${maxHeight}px`;
    isOpen = true;
    trigger.classList.add('open');
    trigger.setAttribute('aria-expanded', 'true');
    closeActive = close;
    document.addEventListener('mousedown', onDocumentMouseDown, true);
    window.addEventListener('resize', onDismiss);
    window.addEventListener('scroll', onDismiss, { passive: true });
  }

  trigger.addEventListener('click', () => (isOpen ? close() : openPopup()));
  trigger.addEventListener('keydown', (event) => {
    if (!isOpen) {
      if (event.key === 'Enter' || event.key === ' ' || event.key === 'ArrowDown') {
        event.preventDefault();
        openPopup();
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      trigger.focus();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (currentOptions.length === 0) return;
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      activeIndex = (activeIndex + delta + currentOptions.length) % currentOptions.length;
      highlightActive();
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (activeIndex >= 0) choose(activeIndex);
    } else if (event.key === 'Tab') {
      close();
    }
  });

  registry.add({ select, trigger, sync });
}

/** 扫描并升级一个容器内的所有设置下拉。 */
export function enhanceAppSelects(root: ParentNode = document): void {
  root.querySelectorAll<HTMLSelectElement>('select.setting-select, select.schedule-kind').forEach((select) => {
    enhanceAppSelect(select, select.classList.contains('schedule-kind') ? 'row' : 'field');
  });
}

function resolveAccessibleName(select: HTMLSelectElement): string {
  const explicit = select.getAttribute('aria-label') || select.getAttribute('title');
  if (explicit) return explicit;
  const rowLabel = select.closest('.setting-row')?.querySelector('.setting-label')?.textContent?.trim();
  if (rowLabel) return rowLabel;
  if (select.id) {
    const label = document.querySelector(`label[for="${select.id}"]`);
    return label?.textContent?.trim() ?? '';
  }
  return '';
}
