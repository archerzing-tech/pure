// src/ui/interactionCard.ts
// ask_user 的内联交互卡（2026-11-30）：单选 / 多选 / 文本 / 日历。
// 卡片只活在当前回合的 DOM 里——提交、取消、Stop 都会把它移除；会话回放
// 只读工具结果文字（见 toolRow.finalizeToolRow），不会重建任何控件。
//
// 视觉沿用内联卡的「白纸 + 细边框」语言（见 styles.css .ask-user-*）：
// 题号、选中态、聚焦环与底部操作区都在 CSS 里，DOM 只负责语义结构。
// 安全口径：所有来自模型/文件的文字只走 textContent，绝不拼 innerHTML。

import { scrollChatToBottomIfPinned } from './scrollPin';
import { missingRequiredQuestions, type InteractionAnswers, type InteractionRequest } from '../shared/interactionRequest';

export interface InteractionCardOptions {
  /** 当前会话的转录列；缺省退回 #chat。 */
  host?: HTMLElement;
  /** 用户按 Stop / 回合被取消时关闭卡片并返回 null。 */
  signal?: AbortSignal;
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  return el;
}

const fieldName = (id: string): string => `ask_user_${id}`;

export function askUserCard(
  request: InteractionRequest,
  options: InteractionCardOptions = {},
): Promise<InteractionAnswers | null> {
  return new Promise((resolve) => {
    const chatEl = options.host ?? document.getElementById('chat');
    if (!chatEl || options.signal?.aborted) {
      resolve(null);
      return;
    }

    const row = node('div', 'bubble-row inline-card ask-user');
    const card = node('div', 'inline-card-box');
    const head = node('div', 'inline-card-head');
    const title = node('span', 'inline-card-title');
    title.textContent = request.title;
    head.appendChild(title);
    if (request.questions.length > 1) {
      const count = node('span', 'ask-user-count');
      count.textContent = `${request.questions.length} 个问题`;
      head.appendChild(count);
    }
    card.appendChild(head);

    if (request.description) {
      const desc = node('div', 'ask-user-desc');
      desc.textContent = request.description;
      card.appendChild(desc);
    }

    const form = node('form', 'ask-user-form');
    const readAnswer = new Map<string, () => string | string[]>();

    request.questions.forEach((question, questionIndex) => {
      const fieldset = node('fieldset', 'ask-user-question');
      const legend = node('legend', 'ask-user-legend');
      const index = node('span', 'ask-user-index');
      index.textContent = String(questionIndex + 1);
      const legendText = node('span', 'ask-user-legend-text');
      legendText.textContent = question.required ? `${question.label} *` : question.label;
      legend.append(index, legendText);
      fieldset.appendChild(legend);

      if (question.type === 'single' || question.type === 'multi') {
        for (const option of question.options ?? []) {
          const label = node('label', 'ask-user-option');
          const input = node('input');
          input.type = question.type === 'single' ? 'radio' : 'checkbox';
          input.name = fieldName(question.id);
          input.value = option.label;
          label.appendChild(input);
          const body = node('span', 'ask-user-option-body');
          const text = node('span', 'ask-user-option-label');
          text.textContent = option.label;
          body.appendChild(text);
          if (option.description) {
            const note = node('span', 'ask-user-option-desc');
            note.textContent = option.description;
            body.appendChild(note);
          }
          label.appendChild(body);
          fieldset.appendChild(label);
        }
        readAnswer.set(question.id, () => {
          const checked = Array.from(fieldset.querySelectorAll<HTMLInputElement>('input:checked'))
            .map((input) => input.value);
          // 单选只取一个；多选返回数组（空数组 = 一题没勾）。
          return question.type === 'single' ? checked[0] ?? '' : checked;
        });
      } else if (question.type === 'date') {
        const input = node('input', 'ask-user-input');
        input.type = 'date';
        input.name = fieldName(question.id);
        fieldset.appendChild(input);
        readAnswer.set(question.id, () => input.value.trim());
      } else {
        const input = question.multiline
          ? node('textarea', 'ask-user-input')
          : node('input', 'ask-user-input');
        input.name = fieldName(question.id);
        if (input instanceof HTMLTextAreaElement) input.rows = 3;
        else input.type = 'text';
        if (question.placeholder) input.placeholder = question.placeholder;
        fieldset.appendChild(input);
        readAnswer.set(question.id, () => input.value.trim());
      }
      form.appendChild(fieldset);
    });

    const error = node('div', 'ask-user-error');
    error.hidden = true;
    error.setAttribute('role', 'alert');
    form.appendChild(error);

    const actions = node('div', 'ask-user-actions');
    const hint = node('span', 'ask-user-hint');
    hint.textContent = '⌘/Ctrl + Enter 提交 · Esc 取消';
    const buttons = node('div', 'ask-user-buttons');
    const cancel = node('button', 'setting-btn secondary');
    cancel.type = 'button';
    cancel.textContent = '取消';
    const submit = node('button', 'setting-btn primary');
    submit.type = 'submit';
    submit.textContent = request.submitLabel;
    buttons.append(cancel, submit);
    actions.append(hint, buttons);
    form.appendChild(actions);
    card.appendChild(form);
    row.appendChild(card);
    chatEl.appendChild(row);

    let settled = false;
    let observer: MutationObserver | null = null;

    function cleanup(): void {
      row.remove();
      observer?.disconnect();
      document.removeEventListener('keydown', onKeydown);
      options.signal?.removeEventListener('abort', onAbort);
    }

    function finish(value: InteractionAnswers | null): void {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    }

    function onAbort(): void {
      finish(null);
    }

    function onKeydown(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        event.preventDefault();
        finish(null);
        return;
      }
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        form.requestSubmit();
      }
    }

    function submitForm(): void {
      const answers: InteractionAnswers = {};
      for (const question of request.questions) {
        const read = readAnswer.get(question.id);
        answers[question.id] = read ? read() : question.type === 'multi' ? [] : '';
      }
      const missing = missingRequiredQuestions(request, answers);
      if (missing.length > 0) {
        error.textContent = `请先完成：${missing.map((question) => question.label).join('、')}`;
        error.hidden = false;
        return;
      }
      finish(answers);
    }

    options.signal?.addEventListener('abort', onAbort, { once: true });
    // 转录被清空（新回合 / 会话切换）时卡已不在文档里：按取消落定，避免
    // 工具调用永远挂着。
    observer = new MutationObserver(() => {
      if (!row.isConnected) finish(null);
    });
    observer.observe(chatEl, { childList: true });
    document.addEventListener('keydown', onKeydown);

    cancel.addEventListener('click', () => finish(null));
    form.addEventListener('input', () => {
      error.hidden = true;
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      submitForm();
    });

    scrollChatToBottomIfPinned(chatEl);
    form.querySelector<HTMLElement>('input, textarea, button')?.focus();
  });
}
