// src/ui/interactionCard.ts
// ask_user 的对话内交互卡（2026-11-30）：单选 / 多选 / 文本 / 日历。
// 它是对话流里的一整行工具式卡片——有边框与阴影、明暗主题同变量、题目区
// 固定高度可滚动，既不浮在其他文字上，也不折叠。卡片内只渲染上游请求指定
// 的题型，不是四种控件一起摆出来。
//
// 三种收场分开回给模型：确认=作答，取消=按默认值，关闭=这些配置不需要。
// 卡片只活在当前回合：收场后整卡移除，对话里只留文字（见 toolRow.finalizeToolRow）。
// 安全口径：来自模型/文件的文字一律 textContent，绝不拼 innerHTML。

import { scrollChatToBottomIfPinned } from './scrollPin';
import {
  missingRequiredQuestions,
  type InteractionAnswers,
  type InteractionOutcome,
  type InteractionQuestion,
  type InteractionRequest,
} from '../shared/interactionRequest';

export interface InteractionCardOptions {
  /** 当前会话的转录列；缺省退回 #chat。 */
  host?: HTMLElement;
  /** 本轮工具行：卡片插到它前面并在卡片存活期间隐藏，避免两行卡片并存。 */
  anchor?: HTMLElement | null;
  /** 用户按 Stop / 回合被取消时关闭卡片。 */
  signal?: AbortSignal;
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  return el;
}

export function askUserCard(
  request: InteractionRequest,
  options: InteractionCardOptions = {},
): Promise<InteractionOutcome> {
  return new Promise((resolve) => {
    const chatEl = options.host ?? document.getElementById('chat');
    if (!chatEl || options.signal?.aborted) {
      resolve({ kind: 'closed' });
      return;
    }

    const anchor = options.anchor;
    const anchorDisplay = anchor?.style.display;
    // 卡片不能当工具网格的单元格：作为网格项它会跨满一列但留下一张卡掉进
    // 1/3 轨（2026-12-22 真机）。卡片挂到网格外面，网格在卡片存活期退成
    // 单列，其余工具各占一整行。
    const grid = anchor?.parentElement?.classList.contains('tool-grid')
      ? anchor.parentElement
      : null;

    const row = node('div', 'bubble-row inline-card ask-user');
    const card = node('div', 'inline-card-box');

    const head = node('div', 'inline-card-head');
    const title = node('span', 'inline-card-title');
    title.textContent = request.title;
    head.appendChild(title);
    if (request.questions.length > 1) {
      const count = node('span', 'ask-user-count');
      count.textContent = `${request.questions.length} 项`;
      head.appendChild(count);
    }
    const close = node('button', 'ask-user-close');
    close.type = 'button';
    close.setAttribute('aria-label', '关闭卡片');
    close.textContent = '×';
    head.appendChild(close);
    card.appendChild(head);

    if (request.description) {
      const desc = node('div', 'ask-user-desc');
      desc.textContent = request.description;
      card.appendChild(desc);
    }

    const body = node('div', 'ask-user-body');
    const form = node('form', 'ask-user-form');
    const answers: InteractionAnswers = {};

    request.questions.forEach((question, questionIndex) => {
      const fieldset = node('fieldset', 'ask-user-question');
      const legend = node('legend', 'ask-user-legend');
      const index = node('span', 'ask-user-index');
      index.textContent = String(questionIndex + 1);
      const legendText = node('span', 'ask-user-legend-text');
      legendText.textContent = question.label;
      legend.append(index, legendText);
      if (question.required) {
        const required = node('span', 'ask-user-required');
        required.textContent = '*';
        required.setAttribute('aria-label', '必填');
        legend.appendChild(required);
      }
      // 多选实时露出已选数量：选项多、题目长时，用户不用逐条回看。
      const selectedCount = question.type === 'multi' ? node('span', 'ask-user-selected') : null;
      if (selectedCount) legend.appendChild(selectedCount);
      fieldset.appendChild(legend);

      if (question.type === 'single' || question.type === 'multi') {
        answers[question.id] = question.type === 'multi' ? [...(question.default ?? [])] : '';
        for (const option of question.options ?? []) {
          const label = node('label', 'ask-user-option');
          const input = node('input');
          input.type = question.type === 'single' ? 'radio' : 'checkbox';
          input.name = `ask_user_${question.id}`;
          input.value = option.label;
          input.checked = question.type === 'multi'
            ? Array.isArray(question.default) && question.default.includes(option.label)
            : question.default === option.label;
          input.addEventListener('change', () => {
            if (question.type === 'multi') {
              answers[question.id] = Array.from(fieldset.querySelectorAll<HTMLInputElement>('input:checked'))
                .map((el) => el.value);
            } else {
              answers[question.id] = input.value;
            }
            error.hidden = true;
          });
          label.appendChild(input);
          const optionBody = node('span', 'ask-user-option-body');
          const labelRow = node('span', 'ask-user-option-label-row');
          const labelText = node('span', 'ask-user-option-label');
          labelText.textContent = option.label;
          labelRow.appendChild(labelText);
          if (option.recommended) {
            const rec = node('span', 'ask-user-option-rec');
            rec.textContent = '推荐';
            rec.title = 'pure 推荐方案';
            labelRow.appendChild(rec);
          }
          optionBody.appendChild(labelRow);
          if (option.description) {
            const note = node('span', 'ask-user-option-desc');
            note.textContent = option.description;
            optionBody.appendChild(note);
          }
          label.appendChild(optionBody);
          fieldset.appendChild(label);
        }
        if (selectedCount) {
          const renderSelected = (): void => {
            const count = Array.isArray(answers[question.id]) ? (answers[question.id] as string[]).length : 0;
            selectedCount.textContent = count > 0 ? `已选 ${count}` : '';
          };
          renderSelected();
          fieldset.addEventListener('change', renderSelected);
        }
      } else if (question.type === 'date') {
        const input = node('input', 'ask-user-input');
        input.type = 'date';
        if (typeof question.default === 'string') input.value = question.default;
        answers[question.id] = input.value;
        input.addEventListener('input', () => {
          answers[question.id] = input.value.trim();
          error.hidden = true;
        });
        fieldset.appendChild(input);
      } else {
        const input = question.multiline ? node('textarea', 'ask-user-input') : node('input', 'ask-user-input');
        if (input instanceof HTMLTextAreaElement) input.rows = 3;
        else input.type = 'text';
        if (question.placeholder) input.placeholder = question.placeholder;
        if (typeof question.default === 'string') input.value = question.default;
        answers[question.id] = input.value.trim();
        input.addEventListener('input', () => {
          answers[question.id] = input.value.trim();
          error.hidden = true;
        });
        fieldset.appendChild(input);
      }
      form.appendChild(fieldset);
    });

    const error = node('div', 'ask-user-error');
    error.hidden = true;
    error.setAttribute('role', 'alert');
    form.appendChild(error);

    const actions = node('div', 'ask-user-actions');
    const hint = node('span', 'ask-user-hint');
    const shortcut = (text: string): HTMLElement => {
      const key = node('kbd', 'ask-user-kbd');
      key.textContent = text;
      return key;
    };
    hint.append(
      shortcut('⌘/Ctrl + Enter'),
      document.createTextNode(' 确认 · '),
      shortcut('Esc'),
      document.createTextNode(' 关闭'),
    );
    const buttons = node('div', 'ask-user-buttons');
    const cancel = node('button', 'setting-btn secondary');
    cancel.type = 'button';
    cancel.textContent = '取消（用默认值）';
    const submit = node('button', 'setting-btn primary');
    submit.type = 'button';
    submit.textContent = request.submitLabel;
    submit.addEventListener('click', () => submitForm());
    buttons.append(cancel, submit);
    actions.append(hint, buttons);
    body.appendChild(form);
    card.appendChild(body);
    // 操作区在滚动区之外：题目再多也无需滚动才能确认 / 取消 / 关闭。
    card.appendChild(actions);
    row.appendChild(card);

    // 占一整行：插在本轮工具网格前面；工具行在卡片存活期隐藏，收场后恢复。
    if (grid && grid.parentElement) {
      grid.parentElement.insertBefore(row, grid);
      grid.classList.add('ask-active');
    } else if (anchor && anchor.parentElement) {
      anchor.parentElement.insertBefore(row, anchor);
    } else {
      chatEl.appendChild(row);
    }
    if (anchor) anchor.style.display = 'none';

    let settled = false;
    let observer: MutationObserver | null = null;

    function cleanup(): void {
      row.remove();
      if (grid) grid.classList.remove('ask-active');
      if (anchor) anchor.style.display = anchorDisplay ?? '';
      observer?.disconnect();
      document.removeEventListener('keydown', onKeydown);
      options.signal?.removeEventListener('abort', onAbort);
    }

    function finish(outcome: InteractionOutcome): void {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    }

    function onAbort(): void {
      finish({ kind: 'closed' });
    }

    function onKeydown(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        event.preventDefault();
        finish({ kind: 'closed' });
        return;
      }
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        form.requestSubmit();
      }
    }

    function submitForm(): void {
      const missing = missingRequiredQuestions(request, answers);
      if (missing.length > 0) {
        error.textContent = `请先完成：${missing.map((question) => question.label).join('、')}`;
        error.hidden = false;
        return;
      }
      finish({ kind: 'answers', answers });
    }

    options.signal?.addEventListener('abort', onAbort, { once: true });
    // 转录被清空（新回合 / 会话切换）时卡已不在文档里：按关闭落定，不让工具调用永远挂着。
    observer = new MutationObserver(() => {
      if (!row.isConnected) finish({ kind: 'closed' });
    });
    observer.observe(chatEl, { childList: true });
    document.addEventListener('keydown', onKeydown);

    close.addEventListener('click', () => finish({ kind: 'closed' }));
    cancel.addEventListener('click', () => finish({ kind: 'defaults' }));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      submitForm();
    });

    scrollChatToBottomIfPinned(chatEl);
    form.querySelector<HTMLElement>('input, textarea, button')?.focus();
  });
}
