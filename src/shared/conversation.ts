import type { Message } from './types';
import { stripUserTurnContext } from './promptLayers';

export function mergeTranscriptWithTurn(
  transcript: Message[],
  modelMessages: Message[],
  userText?: string,
  /** 规划叙述（2026-09-27 时序修正）：模型当着用户想出来的那段思考，发生在
   * 用户请求之后。它由 preflight 押在控制器上，等本回合的用户消息落进转录时
   * 在这里插到请求后面——canonical 时序从此是「先请求，后思考，再执行」。
   * 此前直接 push 进转录会让它排在请求前面，回放就成了“先思考后提问”。 */
  preflightNarration?: Message,
): Message[] {
  const turnStart = locateTurnStart(transcript, modelMessages, userText);
  if (turnStart < 0) return transcript;

  const transcriptSystem = transcript.filter(message => message.role === 'system');
  const modelSystem = modelMessages.filter(message => message.role === 'system');
  const system = transcriptSystem.length > 0 ? transcriptSystem : modelSystem;
  const turnMessages = modelMessages.slice(turnStart).filter(message => message.role !== 'system');
  return composeTranscript(transcript, system, turnMessages, preflightNarration);
}

function locateTurnStart(transcript: Message[], modelMessages: Message[], userText?: string): number {
  const normalizedUserText = userText?.trim();
  const transcriptUsers = new Set(
    transcript
      .filter(message => message.role === 'user')
      .map(message => stripUserTurnContext(message.content ?? '').trim()),
  );
  for (let index = modelMessages.length - 1; index >= 0; index--) {
    const message = modelMessages[index];
    if (message.role !== 'user') continue;
    const normalized = stripUserTurnContext(message.content ?? '').trim();
    if ((normalizedUserText !== undefined && normalized === normalizedUserText)
      || (normalizedUserText === undefined && !transcriptUsers.has(normalized))) {
      return index;
    }
  }
  return -1;
}

function composeTranscript(
  transcript: Message[],
  system: Message[],
  turnMessages: Message[],
  preflightNarration?: Message,
): Message[] {
  const priorConversation = transcript.filter(message => message.role !== 'system');
  // 叙述紧跟本回合用户消息（首条就是它），先于回合内其余消息。
  const newTurn = preflightNarration && turnMessages.length > 0
    ? [turnMessages[0], preflightNarration, ...turnMessages.slice(1)]
    : turnMessages;
  return [...system, ...priorConversation, ...collapseDuplicateAssistantReplies(newTurn)];
}

/** 把「本回合累计消息」挂到既有转录后面（不重新推断回合边界）。
 *  供压缩后回合内进度合并复用，避免把已捕获的本回合步骤丢掉。 */
export function joinTranscriptWithTurn(
  transcript: Message[],
  turnMessages: Message[],
  preflightNarration?: Message,
  fallbackSystem: readonly Message[] = [],
): Message[] {
  const transcriptSystem = transcript.filter(message => message.role === 'system');
  // 首回合转录尚空时模型窗口的 system 就是唯一前缀；丢掉它会让持久化历史缺 system。
  const system = transcriptSystem.length > 0
    ? transcriptSystem
    : fallbackSystem.filter(message => message.role === 'system');
  return composeTranscript(transcript, [...system], turnMessages.filter(message => message.role !== 'system'), preflightNarration);
}

/** 消息重叠比对的身份键：压缩会改写工具结果正文/写入参数，但 toolCallId 与
 *  工具调用对保持稳定，因此按结构化身份对齐，不按正文逐字比。 */
function turnMessageIdentity(message: Message): string {
  if (message.role === 'assistant') {
    if (message.toolCalls?.length) {
      return `assistant:tools:${message.toolCalls.map(tc => `${tc.id}:${tc.function.name}`).join(',')}`;
    }
    return `assistant:${(message.content ?? '').trim()}`;
  }
  if (message.role === 'tool') return `tool:${message.toolCallId ?? ''}`;
  if (message.role === 'user') return `user:${stripUserTurnContext(message.content ?? '').trim()}`;
  return `${message.role}:${(message.content ?? '').trim()}`;
}

function reconcileTurnProgress(previous: Message[], incoming: Message[], anchorPresent: boolean): Message[] {
  if (previous.length === 0) return anchorPresent ? incoming : [];
  if (incoming.length === 0) return previous;
  const prevKeys = previous.map(turnMessageIdentity);
  const inKeys = incoming.map(turnMessageIdentity);
  // 压缩保留的通常是本回合最近的连续尾段：找 previous 最长后缀在 incoming
  // 里的连续匹配，只把匹配段之后的新消息追加进来。全文未压缩时会匹配整段
  // previous，结果等同于直接采用 incoming。
  let bestK = 0;
  let bestIdx = -1;
  const maxK = Math.min(prevKeys.length, inKeys.length);
  for (let k = maxK; k >= 1; k--) {
    const target = prevKeys.slice(prevKeys.length - k);
    for (let idx = 0; idx + k <= inKeys.length; idx++) {
      let matched = true;
      for (let i = 0; i < k; i++) {
        if (inKeys[idx + i] !== target[i]) { matched = false; break; }
      }
      if (matched) { bestK = k; bestIdx = idx; break; }
    }
    if (bestK > 0) break;
  }
  if (bestK > 0) {
    if (bestIdx === 0 && bestK === previous.length && incoming.length >= previous.length) {
      return incoming;
    }
    return [...previous, ...incoming.slice(bestIdx + bestK)];
  }
  if (anchorPresent) {
    if (prevKeys[0] === inKeys[0]) return [...previous, ...incoming.slice(1)];
    return [...previous, ...incoming];
  }
  return previous;
}

/** 回合内压缩（2026-12-27 四轮复测判例）：引擎在 THINK 前把 messages 就地换成
 *  压缩窗口，最初那几条用户请求可能被丢进摘要，`mergeTranscriptWithTurn` 因此
 *  找不到回合锚点、整回合对话从持久化转录里消失。这里按 checkpoint / Completed
 *  逐拍累计本回合消息：锚点在时直接对齐，锚点被压缩掉时靠上一拍尾段与新窗口
 *  的重叠续写，保留用户实际看到的本回合步骤。 */
export function mergeTurnProgress(
  previous: Message[],
  modelMessages: Message[],
  userText?: string,
): Message[] {
  const turnStart = locateTurnStart([], modelMessages, userText);
  if (turnStart >= 0) {
    const incoming = modelMessages.slice(turnStart).filter(message => message.role !== 'system');
    return reconcileTurnProgress(previous, incoming, true);
  }
  const nonSystem = modelMessages.filter(message => message.role !== 'system');
  return reconcileTurnProgress(previous, nonSystem, false);
}

/**
 * 同一回合里模型对内部提醒的多次终态回复折叠（2026-12-25/26 复测判例）：
 * completion_audit 等 internal user 提醒后模型会再答一次；旧规则只折叠逐字
 * 相同的回复，措辞一变仍会在 UI 与存档留下多份终态答复。规则收紧为：
 * 两个无工具的 assistant 文本之间只隔着 internal user 提醒（没有工具消息或
 * 新的真实用户请求）时，只保留最新一份——旧回复连同中间提醒一起丢掉。
 * 相邻且逐字相同的重复仍按原语义跳过（连内部提醒也不需要保留）。
 */
export function collapseDuplicateAssistantReplies(messages: Message[]): Message[] {
  const out: Message[] = [];
  let lastAssistantText = '';
  let lastPlainIndex = -1;
  let barrierSinceAssistant = false;
  let internalSinceLastPlain = 0;
  for (const message of messages) {
    if (message.role === 'assistant') {
      const text = (message.content ?? '').trim();
      const isPlainText = text.length > 0 && !(message.toolCalls?.length);
      if (isPlainText && lastPlainIndex >= 0 && !barrierSinceAssistant
        && (text === lastAssistantText || internalSinceLastPlain > 0)) {
        if (text === lastAssistantText && internalSinceLastPlain === 0) {
          continue;
        }
        // 删掉上一份终态回复及夹在中间的 internal 提醒，保留最新这份。
        out.splice(lastPlainIndex);
      }
      out.push(message);
      if (isPlainText) {
        lastPlainIndex = out.length - 1;
        lastAssistantText = text;
        internalSinceLastPlain = 0;
      } else {
        lastPlainIndex = -1;
        lastAssistantText = '';
        internalSinceLastPlain = 0;
      }
      barrierSinceAssistant = false;
      continue;
    }
    if (message.role === 'user') {
      if (!message.internal) {
        barrierSinceAssistant = true;
        lastAssistantText = '';
        lastPlainIndex = -1;
        internalSinceLastPlain = 0;
      } else if (lastPlainIndex >= 0 && !barrierSinceAssistant) {
        internalSinceLastPlain += 1;
      }
    } else if (message.role === 'tool' || message.role === 'system') {
      barrierSinceAssistant = true;
      lastAssistantText = '';
      lastPlainIndex = -1;
      internalSinceLastPlain = 0;
    }
    out.push(message);
  }
  return out;
}

/**
 * 2a7c950 的旧账修复（2026-09-27）：规划叙述曾被直接 push 进转录，排在用户
 * 请求之前，持久化成 [system, 思考, 用户请求, …]。真实时序是先请求后思考，
 * 回放与后续模型上下文都应按真实时序走。这里把「首个用户消息之前的
 * assistant 连段」搬回用户消息之后；只在命中这个已知倒置形状时动数据，
 * 正常会话（首条即用户）原样返回。含 tool 的头部不是叙述形状，不动。
 *
 * 已知边界：只治会话开头的倒置（用户报的正是“第一句话就反了”）。后续回合
 * 的同类倒置无形状判据（回合以 assistant 收尾是常态），交给源头修复——
 * 新回合的叙述已改为押账待插，不再先进 canonical。
 */
export function relocatePreflightNarration(messages: Message[]): Message[] {
  const firstUser = messages.findIndex(message => message.role === 'user');
  if (firstUser <= 0) return messages;
  const head = messages.slice(0, firstUser);
  if (!head.some(message => message.role === 'assistant')) return messages;
  if (head.some(message => message.role === 'tool')) return messages;
  const system = head.filter(message => message.role === 'system');
  const narrators = head.filter(message => message.role !== 'system');
  return [...system, messages[firstUser], ...narrators, ...messages.slice(firstUser + 1)];
}
