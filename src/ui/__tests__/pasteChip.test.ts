// src/ui/__tests__/pasteChip.test.ts

import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import {
  PASTE_FILE_THRESHOLD,
  COLLAPSED_VISIBLE_CHIPS,
  PasteChipManager,
  purePasteName,
  pureStamp,
  imageExtOf,
  fileIconOf,
  composeMessageWithAttachments,
  classifyUploadFile,
  isDocFileName,
  UPLOAD_LIMITS,
  renderAttachmentCard,
  type PasteAttachment,
} from '../pasteChip';

beforeAll(() => {
  if (typeof document === 'undefined') GlobalRegistrator.register();
});

afterAll(() => {
  if (typeof document !== 'undefined') GlobalRegistrator.unregister();
});

function att(name: string, content: string): PasteAttachment {
  return { id: 'a1', name, size: content.length, content, path: '/tmp/x/' + name, kind: 'text', dataUrl: '' };
}

function imgAtt(name: string, path: string): PasteAttachment {
  return { id: 'i1', name, size: 1024 * 1024, content: '', path, kind: 'image', dataUrl: 'data:image/png;base64,AAAA' };
}

describe('classifyUploadFile (upload limits)', () => {
  it('accepts text files', () => {
    expect(classifyUploadFile('readme.md', 'text/markdown', 100)).toBe('text');
    expect(classifyUploadFile('main.py', 'text/x-python', 100)).toBe('text');
  });

  it('accepts images within the cap and rejects oversized ones', () => {
    expect(classifyUploadFile('shot.png', 'image/png', 1024)).toBe('image');
    expect(classifyUploadFile('big.png', 'image/png', UPLOAD_LIMITS.MAX_IMAGE_BYTES + 1)).toBeNull();
  });

  it('accepts document files by extension or mime', () => {
    expect(classifyUploadFile('report.pdf', 'application/pdf', 1024)).toBe('doc');
    expect(classifyUploadFile('plan.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 1024)).toBe('doc');
    expect(isDocFileName('表格.xlsx')).toBe(true);
    expect(isDocFileName('notes.txt')).toBe(false);
  });

  it('rejects archives, executables, and unknown binaries', () => {
    expect(classifyUploadFile('archive.zip', 'application/zip', 1024)).toBeNull();
    expect(classifyUploadFile('setup.exe', 'application/octet-stream', 1024)).toBeNull();
    expect(classifyUploadFile('data.bin', 'application/octet-stream', 1024)).toBeNull();
  });

  it('rejects any file over the size cap regardless of type', () => {
    expect(classifyUploadFile('big.txt', 'text/plain', UPLOAD_LIMITS.MAX_UPLOAD_BYTES + 1)).toBeNull();
    expect(classifyUploadFile('big.pdf', 'application/pdf', UPLOAD_LIMITS.MAX_UPLOAD_BYTES + 1)).toBeNull();
  });
});
describe('purePasteName', () => {
  it('uses the 800 code-point boundary consistently', () => {
    expect(PASTE_FILE_THRESHOLD).toBe(800);
    expect([...('😀'.repeat(800))].length).toBe(800);
  });

  it('produces the pure-<timestamp>.txt naming scheme', () => {
    // Suffix runs 4–10 chars: toString(36) occasionally yields a shorter
    // shortest-roundtrip mantissa, so the ceiling is bounded but the floor is not 8.
    expect(purePasteName()).toMatch(/^pure-\d{8}-\d{6}-[a-z0-9]{4,10}\.txt$/);
  });

  it('stamps names with the local time and avoids same-second collisions', () => {
    expect(pureStamp()).toMatch(/^\d{8}-\d{6}$/);
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) seen.add(purePasteName());
    expect(seen.size).toBe(50);
  });
});

describe('PasteChipManager 多个附件折叠（输入框高度上限）', () => {
  it('默认只显示前 COLLAPSED_VISIBLE_CHIPS 个 + 「+N」开关，点击展开/收起，附件数不变', () => {
    const host = document.createElement('div');
    const mgr = new PasteChipManager(() => 'session-fold');
    mgr.mount(host);
    const row = host.querySelector<HTMLElement>('.paste-chips')!;
    expect(row.hidden).toBe(true);
    for (let i = 0; i < 5; i++) mgr.addLongText(`doc-${i}-` + 'x'.repeat(PASTE_FILE_THRESHOLD + 1));
    expect(row.hidden).toBe(false);
    expect(row.querySelectorAll('.paste-chip').length).toBe(COLLAPSED_VISIBLE_CHIPS);
    const toggle = row.querySelector<HTMLButtonElement>('.paste-chips-toggle')!;
    expect(toggle.hidden).toBe(false);
    expect(toggle.textContent).toContain(`+${5 - COLLAPSED_VISIBLE_CHIPS}`);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(mgr.getAttachments().length).toBe(5);

    toggle.click();
    expect(row.classList.contains('expanded')).toBe(true);
    expect(row.querySelectorAll('.paste-chip').length).toBe(5);
    expect(toggle.textContent).toBe('收起附件');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    toggle.click();
    expect(row.querySelectorAll('.paste-chip').length).toBe(COLLAPSED_VISIBLE_CHIPS);

    // 删除到上限内后折叠开关消失，重新添加多个时仍从折叠态开始。
    toggle.click();
    const ids = mgr.getAttachments().map(a => a.id);
    for (const id of ids.slice(0, 3)) mgr.remove(id);
    expect(row.querySelectorAll('.paste-chip').length).toBe(2);
    expect(toggle.hidden).toBe(true);
    mgr.addLongText('again-' + 'y'.repeat(PASTE_FILE_THRESHOLD + 1));
    mgr.addLongText('again2-' + 'y'.repeat(PASTE_FILE_THRESHOLD + 1));
    expect(row.classList.contains('expanded')).toBe(false);
    expect(row.querySelectorAll('.paste-chip').length).toBe(COLLAPSED_VISIBLE_CHIPS);
    mgr.clear();
    expect(row.hidden).toBe(true);
  });

  it('CSS 给 chip 区域设了高度上限与展开滚动兜底', () => {
    const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.paste-chips-list \{[\s\S]{0,500}max-height: calc\(var\(--sp-42\) \* 2 \+ var\(--sp-8\) \+ var\(--sp-2\)\);/);
    expect(css).toMatch(/\.paste-chips\.expanded \.paste-chips-list \{[\s\S]{0,200}max-height: calc\(var\(--sp-42\) \* 4 \+ var\(--sp-8\) \* 3 \+ var\(--sp-2\)\);[\s\S]{0,80}overflow-y: auto;/);
    expect(css).toContain('.paste-chips[hidden]');
    expect(css).toContain('.paste-chips-toggle {');
  });
});

describe('renderAttachmentCard', () => {
  it('builds a clickable card with icon, name, and kind/size meta', () => {
    const card = renderAttachmentCard(
      { name: 'pure-20260824-120000-ab12.txt', path: '/tmp/pure-20260824-120000-ab12.txt', size: 2048, kind: 'text' },
      () => {},
    );
    expect(card.className).toContain('attachment-card');
    expect(card.className).toContain('attachment-card-text');
    expect(card.querySelector('.attachment-card-name')?.textContent).toBe('pure-20260824-120000-ab12.txt');
    expect(card.querySelector('.attachment-card-meta')?.textContent).toContain('2.0 KB');
    const icon = card.querySelector<HTMLElement>('.attachment-card-icon');
    expect(icon?.textContent?.length).toBeGreaterThan(0);
    expect(card.querySelector('.attachment-card-eye')).not.toBeNull();
  });

  it('fires the open handler on click', () => {
    let opened = false;
    const card = renderAttachmentCard(
      { name: 'notes.md', path: '/tmp/notes.md', size: 10, kind: 'text' },
      () => { opened = true; },
    );
    card.click();
    expect(opened).toBe(true);
  });
});

describe('composeMessageWithAttachments', () => {
  it('passes text through unchanged when there are no attachments', () => {
    expect(composeMessageWithAttachments('hello', [])).toBe('hello');
    expect(composeMessageWithAttachments('', [])).toBe('');
  });

  it('references saved text files without inlining their body', () => {
    const a = att('long.txt', 'SECRET LONG BODY');
    const out = composeMessageWithAttachments('review this', [a]);
    expect(out).toContain('/tmp/x/long.txt');
    expect(out).toContain('read_file');
    expect(out).not.toContain('SECRET LONG BODY');
  });

  it('uses an explicit memory fallback when a text file has no path', () => {
    const a = { ...att('long.txt', 'FALLBACK BODY'), path: '' };
    const out = composeMessageWithAttachments('', [a]);
    expect(out).toContain('浏览器开发模式内存回退');
    expect(out).toContain('FALLBACK BODY');
  });
  it('appends each attachment after a marker with name and size', () => {
    const a = att('pasted-x.txt', 'file body');
    const out = composeMessageWithAttachments('please review', [a]);
    expect(out).toContain('please review');
    expect(out).toContain('[粘贴文件: pasted-x.txt');
    expect(out).not.toContain('file body');
    expect(out.indexOf('[粘贴文件')).toBeGreaterThan(-1);
  });

  it('joins multiple attachment references in order', () => {
    const a1 = att('one.txt', 'ONE');
    const a2 = att('two.csv', 'TWO');
    const out = composeMessageWithAttachments('hi', [a1, a2]);
    expect(out.indexOf('/tmp/x/one.txt')).toBeLessThan(out.indexOf('/tmp/x/two.csv'));
    expect(out).not.toContain('ONE');
    expect(out).not.toContain('TWO');
  });

  it('skips empty parts so a bare attachment message still composes', () => {
    const a = att('x.log', 'log data');
    const out = composeMessageWithAttachments('   ', [a]);
    expect(out).not.toContain('log data');
    expect(out).toContain('/tmp/x/x.log');
  });

  it('references images by path instead of inlining binary', () => {
    const a = imgAtt('shot.png', '/tmp/sess/shot.png');
    const out = composeMessageWithAttachments('look at this', [a]);
    expect(out).toContain('look at this');
    expect(out).toContain('[粘贴图片/截图: shot.png');
    expect(out).toContain('/tmp/sess/shot.png');
    expect(out).not.toContain('base64,AAAA');
  });

  it('images without a saved path still get the marker', () => {
    const a = imgAtt('shot.png', '');
    const out = composeMessageWithAttachments('', [a]);
    expect(out).toContain('[粘贴图片/截图: shot.png');
  });

  it('references dropped binary files by path without inlining bytes', () => {
    const a: PasteAttachment = {
      id: 'b1', name: 'archive.zip', size: 2048, content: '',
      path: '/tmp/sess/archive.zip', kind: 'binary', dataUrl: '', mime: 'application/zip', openOnClick: true,
    };
    const out = composeMessageWithAttachments('inspect this', [a]);
    expect(out).toContain('[粘贴文件: archive.zip');
    expect(out).toContain('/tmp/sess/archive.zip');
  });
});

describe('fileIconOf', () => {
  it('chooses recognizable icons by file type', () => {
    expect(fileIconOf('photo.png', 'image')).toBe('🖼️');
    expect(fileIconOf('report.pdf', 'binary')).toBe('📕');
    expect(fileIconOf('app.ts', 'text')).toBe('💻');
    expect(fileIconOf('archive.bin', 'binary')).toBe('📦');
  });
});

describe('imageExtOf', () => {
  it('maps common MIME types to extensions', () => {
    expect(imageExtOf('image/png')).toBe('png');
    expect(imageExtOf('image/jpeg')).toBe('jpg');
    expect(imageExtOf('image/gif')).toBe('gif');
    expect(imageExtOf('image/webp')).toBe('webp');
    expect(imageExtOf('image/svg+xml')).toBe('svg');
  });

  it('defaults to png for unknown or missing MIME', () => {
    expect(imageExtOf('')).toBe('png');
    expect(imageExtOf('application/pdf')).toBe('png');
    expect(imageExtOf('image/')).toBe('png');
  });
});

describe('attachment presentation metadata', () => {
  it('keeps distinct file kinds available for visual styling', () => {
    const text = att('notes.md', 'hello');
    const image = imgAtt('screen.png', '/tmp/screen.png');
    const binary: PasteAttachment = {
      id: 'b1', name: 'archive.zip', size: 2048, content: '', path: '/tmp/archive.zip',
      kind: 'binary', dataUrl: '', mime: 'application/zip', openOnClick: true,
    };
    expect(text.kind).toBe('text');
    expect(image.kind).toBe('image');
    expect(binary.kind).toBe('binary');
    expect(fileIconOf(text.name, text.kind)).toBe('📝');
    expect(fileIconOf(image.name, image.kind)).toBe('🖼️');
    expect(fileIconOf(binary.name, binary.kind)).toBe('🗜️');
  });
});

describe('paste threshold', () => {
  it('exposes the 800 code-point cutoff the manager compares against', () => {
    expect(PASTE_FILE_THRESHOLD).toBe(800);
  });
});

describe('PasteChipManager.consumePaste 文本优先（Word/PPT 附带图片预览）', () => {
  function makeEvent(text: string, withImage: boolean) {
    const file = new File(['fake-png'], 'preview.png', { type: 'image/png' });
    const items = withImage ? [{ kind: 'file', type: 'image/png', getAsFile: () => file }] : [];
    let prevented = false;
    const cd = {
      items,
      files: withImage ? [file] : [],
      getData: (type: string) => (type === 'text' || type === 'text/plain' ? text : ''),
    };
    const event = {
      clipboardData: cd,
      preventDefault: () => { prevented = true; },
    } as unknown as ClipboardEvent;
    return { event, isPrevented: () => prevented };
  }

  it('短文本即使夹带图片项也按文本粘贴，不生成临时文件', () => {
    const mgr = new PasteChipManager(() => 'session-paste');
    const { event, isPrevented } = makeEvent('项目周报要点', true);
    expect(mgr.consumePaste(event)).toBe(false);
    expect(isPrevented()).toBe(false);
    expect(mgr.getAttachments().length).toBe(0);
  });

  it('纯文本为空（截图/复制图片）时仍按图片处理', () => {
    const mgr = new PasteChipManager(() => 'session-paste');
    const { event, isPrevented } = makeEvent('  \n ', true);
    expect(mgr.consumePaste(event)).toBe(true);
    expect(isPrevented()).toBe(true);
    expect(mgr.getAttachments()[0]?.kind).toBe('image');
  });

  it('长文本同样优先于附带图片，保存为文本 chip', () => {
    const mgr = new PasteChipManager(() => 'session-paste');
    const long = '文'.repeat(PASTE_FILE_THRESHOLD + 1);
    const { event, isPrevented } = makeEvent(long, true);
    expect(mgr.consumePaste(event)).toBe(true);
    expect(isPrevented()).toBe(true);
    const att = mgr.getAttachments()[0];
    expect(att?.kind).toBe('text');
    expect(att?.content).toBe(long);
  });
});
