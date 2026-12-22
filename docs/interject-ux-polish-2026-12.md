# 插话提交的即时手感补丁（2026-12-22）

> 状态：已定稿并落地（2026-12-22，基线 `2d47661`）。
> 关系：插话语义与呈现时序的权威仍是 [`interjection-inline-sideline.md`](interjection-inline-sideline.md)。本文**不改**裁决、分流、回显时机、接收闸门与呼吸点生命周期——只补提交到上屏之间的输入框手感。

## 一、问题

用户对现有插话处理本身满意，不需要重做流程。缺的只是两处「提交之后、气泡出现之前」的手感：

1. 插话提交后输入框立刻清空，裁决要等秒级 LLM 调用，期间只有 placeholder 变化；placeholder 用的还是 `input.queued`（「已排队，生成完成后自动处理…」），对插话是错的描述。
2. 附件装配窗口（`interjectPreparing`）里再按回车会被静默挡下：文字留在框里，但没有任何反馈，像按键失灵。

## 二、设计约束

- 不改 `InterjectOrchestrator` 的裁决链、三臂分流与回显时机；
- 不改 `main.ts` 的 `interjectPreparing` 接收闸门与串行语义；
- 不新增对话流里的状态行、机制气泡、队列卡（呈现层契约 2026-10-28 仍生效）；
- 不新增状态机：反馈只存在于输入框自身，随一次提交的生命周期自然消失。

## 三、改动

### D1 placeholder 说真话

插话提交时用新文案 `input.interjectSent`（「已收到，正在理解…」）替代 `input.queued`。`chat.interject()` 返回后按当前流态恢复 `input.streaming` / `input.placeholder`。

### D2 接收成功：输入框轻亮一下

`#composer-box` 加一次性 `interject-sent` 类（0.5s 外扩光环，纯 CSS，不改布局），到点自动摘除。非文字确认，不冒充「处理中」状态行。

### D3 接收窗口内的第二次回车：轻推一下，文字不丢

`interjectPreparing` 为真时按回车，保留输入框文字，给 `#composer-box` 加一次性 `interject-busy` 类（0.3s 轻微横移）。不排队、不吞文字、不改闸门——只是把「现在还不能接」从无反馈变成有反馈。

### D4 无障碍

两段动画都在 `prefers-reduced-motion: reduce` 下关闭。

## 四、施工落点

| 文件 | 改动 |
|---|---|
| `src/shared/i18n.ts` | 新增 `input.interjectSent` 中英文案 |
| `src/ui/main.ts` | 提交时换 placeholder + `pulseComposer('sent')`；闸门内回车 `pulseComposer('busy')`；`finally` 恢复 placeholder |
| `src/ui/styles.css` | `#composer-box.interject-sent` / `.interject-busy` 动画与 reduced-motion 关闭 |
| `src/ui/__tests__/interjectUxPolish.test.ts` | 锁定「只加手感、不改闸门/裁决」与文案/动画契约 |

## 五、验收

1. `bun run typecheck` 通过。
2. `bun test src/ui/__tests__/interjectUxPolish.test.ts` 通过。
3. 真机：流式中提交一条插话，输入框出现「已收到，正在理解…」且边框轻亮；气泡按原节奏出现后 placeholder 回到「随时插话…」。
4. 真机：附件装配窗口内再按回车，文字留在框里、输入框轻推一下，不再像失灵。
