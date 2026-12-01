// src/ui/__tests__/inlineAutocomplete.test.ts
// The composer autocomplete must never rewrite a draft on its own. Reported
// symptom: a Chinese sentence came out with a long shell command spliced into
// it — a command the user never typed, taken from the agent's own executed
// commands (session stats feed this popup). Two holes caused it: the popup
// claimed the Enter that belongs to the IME (拼音→汉字 commit), and it accepted
// a candidate on a bare Enter that the user meant as "send".

import { describe, expect, it, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { InlineAutocomplete, type AutocompleteCandidate } from '../inlineAutocomplete';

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

const COMMAND: AutocompleteCandidate = {
  label: "grep -iE '(ANTHROPIC|OPENAI)' ~/.zshrc",
  insert: "grep -iE '(ANTHROPIC|OPENAI)' ~/.zshrc",
  kind: 'command',
};

const SKILLS: AutocompleteCandidate[] = [
  { label: 'design-review — 检查界面细节', insert: '@design-review ', kind: 'skill' },
  { label: 'web-design — 网页视觉规范', insert: '@web-design ', kind: 'skill' },
];

const COMMANDS: AutocompleteCandidate[] = [
  { label: '/model — 切换模型', insert: '/model ', kind: 'slash' },
  { label: '/help — 查看帮助', insert: '/help ', kind: 'slash' },
];

function mount(value: string): { input: HTMLTextAreaElement; ac: InlineAutocomplete } {
  const input = document.createElement('textarea');
  input.value = value;
  document.body.appendChild(input);
  input.setSelectionRange(value.length, value.length);
  input.focus();
  const ac = new InlineAutocomplete(input, {
    extraCandidates: () => [COMMAND],
    skillCandidates: () => SKILLS,
    commandCandidates: () => COMMANDS,
  });
  return { input, ac };
}

/** Type text and wait past the 120ms query debounce. */
async function type(input: HTMLTextAreaElement, text: string): Promise<void> {
  input.value += text;
  input.setSelectionRange(input.value.length, input.value.length);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 180));
}

function key(name: string, extra: KeyboardEventInit = {}): KeyboardEvent {
  return new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...extra });
}

describe('InlineAutocomplete', () => {
  it('offers a stored command as a candidate for a typed prefix', async () => {
    const { input, ac } = mount('看一下 ');
    await type(input, 'ANTHROPIC');
    expect(document.querySelector('.ac-popup')).not.toBeNull();
    ac.destroy();
  });

  it('stays out of the way while the IME is composing', async () => {
    const { input, ac } = mount('同步调研当前 AI Agent 方向 ');
    input.dispatchEvent(new Event('compositionstart'));
    await type(input, 'ANTHROPIC');

    // No popup over the sentence being composed...
    expect(document.querySelector('.ac-popup')).toBeNull();
    // ...and no query either: the pinyin buffer is not a search prefix.
    const before = input.value;
    const enter = key('Enter');
    input.dispatchEvent(enter);
    expect(input.value).toBe(before);
    expect(enter.defaultPrevented).toBe(false);

    input.dispatchEvent(new Event('compositionend'));
    ac.destroy();
  });

  it('ignores the IME commit Enter even when no composition event arrived', async () => {
    const { input, ac } = mount('看一下 ');
    await type(input, 'ANTHROPIC');
    const enter = key('Enter', { isComposing: true });
    input.dispatchEvent(enter);
    expect(input.value).toBe('看一下 ANTHROPIC');
    expect(enter.defaultPrevented).toBe(false);
    ac.destroy();
  });

  it('leaves Enter meaning "send" until the user steps into the popup', async () => {
    const { input, ac } = mount('看一下 ');
    await type(input, 'ANTHROPIC');
    const enter = key('Enter');
    input.dispatchEvent(enter);
    // Untouched draft, and not swallowed: the composer's send handler still runs.
    expect(input.value).toBe('看一下 ANTHROPIC');
    expect(enter.defaultPrevented).toBe(false);
    ac.destroy();
  });

  it('accepts with Enter once the user has navigated the list', async () => {
    const { input, ac } = mount('看一下 ');
    await type(input, 'ANTHROPIC');
    input.dispatchEvent(key('ArrowDown'));
    const enter = key('Enter');
    input.dispatchEvent(enter);
    expect(input.value).toBe(`看一下 ${COMMAND.insert}`);
    expect(enter.defaultPrevented).toBe(true);
    ac.destroy();
  });

  it('keeps Tab as an explicit accept — it has no other meaning in a composer', async () => {
    const { input, ac } = mount('看一下 ');
    await type(input, 'ANTHROPIC');
    input.dispatchEvent(key('Tab'));
    expect(input.value).toBe(`看一下 ${COMMAND.insert}`);
    ac.destroy();
  });

  it('lists every skill on a bare @ so the list itself is the entry point', async () => {
    const { input, ac } = mount('做一个页面 ');
    await type(input, '@');
    const rows = [...document.querySelectorAll('.ac-item-text')].map((el) => el.textContent);
    expect(rows).toEqual(SKILLS.map((s) => s.label));
    ac.destroy();
  });

  it('filters skills after @ and inserts the picked name plus a trailing space', async () => {
    const { input, ac } = mount('做一个页面 ');
    await type(input, '@des');
    input.dispatchEvent(key('Tab'));
    expect(input.value).toBe('做一个页面 @design-review ');
    ac.destroy();
  });

  it('keeps the skill list out of ordinary prefix completion', async () => {
    const { input, ac } = mount('做一个页面 ');
    await type(input, 'design');
    expect(document.querySelector('.ac-popup')).toBeNull();
    ac.destroy();
  });

  it('lists every command on a bare / and accepts one with Enter', async () => {
    const { input, ac } = mount('看看 ');
    await type(input, '/');
    const rows = [...document.querySelectorAll('.ac-item-text')].map((el) => el.textContent);
    expect(rows).toEqual(COMMANDS.map((c) => c.label));
    const enter = key('Enter');
    input.dispatchEvent(enter);
    expect(input.value).toBe('看看 /model ');
    expect(enter.defaultPrevented).toBe(true);
    ac.destroy();
  });

  it('filters the command menu after / and only fills the draft', async () => {
    const { input, ac } = mount('看看 ');
    await type(input, '/he');
    const enter = key('Enter');
    input.dispatchEvent(enter);
    // 选中只插入：不执行命令、不重新弹出菜单；下一次 Enter 才是发送。
    expect(input.value).toBe('看看 /help ');
    expect(enter.defaultPrevented).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(document.querySelector('.ac-popup')).toBeNull();
    ac.destroy();
  });

  it('does not open the command menu from a path slash', async () => {
    const { input, ac } = mount('看看 ');
    await type(input, 'src/ui');
    expect(document.querySelector('.ac-popup')).toBeNull();
    ac.destroy();
  });

  it('keeps the selected command in the draft when Enter accepts it', async () => {
    const { input, ac } = mount('');
    await type(input, '/hel');
    input.dispatchEvent(key('Tab'));
    expect(input.value).toBe('/help ');
    ac.destroy();
  });
});
