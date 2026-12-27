// src/ui/__tests__/settingsAuditWiring.test.ts
// 2026-12-26 审计 P2 的接线锚定：设置页 extraBody 草稿校验/保留 + MCP 更新入口
// 与实际行为一致。settings.ts 依赖 DOM 且体积大，按既有先例读源码锁结构事实。

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

const settings = readFileSync(new URL('../settings.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const i18n = readFileSync(new URL('../../shared/i18n.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');

describe('extraBody 设置面板草稿校验与保留（P2-6）', () => {
  it('保存/收起统一走 commitAndValidateProviderPanel', () => {
    expect(settings).toContain('private commitAndValidateProviderPanel(): boolean');
    expect(settings).toMatch(/private saveAndCollapsePanel\(\): void \{\s*if \(!this\.commitAndValidateProviderPanel\(\)\) return;/);
    expect(settings).toMatch(/private collapseProviderPanel\(\): boolean \{\s*if \(!this\.commitAndValidateProviderPanel\(\)\) return false;/);
    expect(settings).toMatch(/private toggleProviderPanel\(provider: string\): void \{[\s\S]{0,400}if \(!this\.commitAndValidateProviderPanel\(\)\) return;/);
  });

  it('autoSave 校验失败时直接返回，不落盘也不重绘掉非法草稿与错误', () => {
    expect(settings).toMatch(/private autoSave\(\) \{\s*\/\/[\s\S]{0,200}\n\s*if \(!this\.validateProviderExtraBodyDraft\(\)\) return;\s*\n\s*const prev = loadConfig\(\)/);
    expect(settings).toContain('private validateProviderExtraBodyDraft(): boolean');
    expect(settings).toContain("errorEl.hidden = false;\n    errorEl.textContent = t('llm.custom.extraBody.err');");
  });

  it('额外请求体编辑器有独立卡片/格式化动作，错误态与 aria 同步', () => {
    expect(settings).toContain('id="cfg-extra-body-editor"');
    expect(settings).toContain('id="cfg-extra-body-format"');
    expect(settings).toContain('private formatExtraBodyDraft(): void');
    expect(settings).toContain("editor?.classList.add('is-invalid')");
    expect(settings).toContain("field?.setAttribute('aria-invalid', 'true')");
  });

  it('收起/切页/关设置页都不会静默丢弃非法草稿', () => {
    expect(settings).toMatch(/if \(category !== 'llm' && this\.editingProvider\) \{[\s\S]{0,180}if \(!this\.collapseProviderPanel\(\)\) return;/);
    expect(settings).toMatch(/if \(this\.editingProvider && !this\.commitAndValidateProviderPanel\(\)\) return;/);
  });
});

describe('MCP「更新到最新」接线（P2-5）', () => {
  it('changed=false 不显示更新按钮，点击处理也直接忽略', () => {
    expect(settings).toMatch(/private mcpUpdateButtonHtml\([\s\S]{0,260}const plan = planMcpCommandRefresh\(s\.command\);\s*if \(!plan\?\.changed\) return '';/);
    expect(settings).toMatch(/private updateMcpServerCommand\([\s\S]{0,300}const plan = planMcpCommandRefresh\(server\.command\);\s*if \(!plan\?\.changed\) return;/);
  });

  it('按 name 对齐已保存配置；缺项提示；内存列表只在落盘后同步', () => {
    expect(settings).toMatch(/const cfgIdx = servers\.findIndex\(\(x\) => x\.name === server\.name\);\s*if \(cfgIdx < 0\) \{[\s\S]{0,160}this\.toast\(t\('mcp\.updateMissing'\)/);
    expect(settings).toMatch(/persistConfig\(\{ \.\.\.cfg, mcpServers: servers \}\);\s*invalidateConfigCache\(\);\s*this\.mcpServers = this\.mcpServers\.map/);
  });

  it('toast/hint 文案与「重新探测工具」的实际行为一致，不再宣称正在重连', () => {
    expect(i18n).toContain("'mcp.updateHint': '把启动命令改成始终取最新版（npm 系包加 @latest，uvx 去固定版本并加 --refresh），并立即重新探测工具'");
    expect(i18n).toContain("'mcp.updated': 'MCP 服务器 {name} 的启动命令已更新，正在重新探测工具…'");
    expect(i18n).toContain("'mcp.updated': 'Launch command for MCP server {name} updated; re-probing its tools…'");
    expect(i18n).not.toContain("'mcp.updated': 'MCP 服务器 {name} 已切到最新版本，正在重新连接…'");
  });
});
