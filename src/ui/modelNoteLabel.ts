// src/ui/modelNoteLabel.ts
// 模型侧通知的界面译文。
//
// 引擎写进工具结果的通知是给模型看的方言（见 shared/modelVoice）：一行键值，
// 没有称呼与解释。界面上不能原样展示那串字段——读者是人，要的是「这条结果
// 为什么和上次一样」。所以这里按 tag + reason 把它翻回一句人话，翻不出来就
// 用一句最泛的，绝不把模型方言漏到卡片上。

import { t } from '../shared/i18n';
import { modelNoteField } from '../shared/modelVoice';

/** 一条通知对应的一句界面文案；不认识的通知返回空串（不占位）。 */
export function describeModelNote(note: string): string {
  if (!note.startsWith('[reuse]')) return '';
  const reason = modelNoteField(note, 'reason');
  if (reason === 'identical-call') {
    return t('toolNote.reuse.identical', '⟳ 同参复用：与上一条调用完全相同，没有真执行');
  }
  if (reason === 'ran-this-turn') {
    return t('toolNote.reuse.turn', '⟳ 同参复用：本回合已成功跑过、工作区没再变，直接沿用结果');
  }
  if (reason === 'ran-earlier-turn') {
    return t('toolNote.reuse.session', '⟳ 同参复用：上一回合跑过、工作区没再变，直接沿用结果');
  }
  if (reason === 'read-this-turn') {
    return t('toolNote.reuse.read', '⟳ 同参复用：这份内容本回合刚读过、工作区没再变，没有重读');
  }
  return t('toolNote.reuse.other', '⟳ 复用：这条结果沿用了之前的输出，没有真执行');
}
