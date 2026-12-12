// src/shared/network/posture.ts
// 网络现状识别：把散在三处的证据面（netRoute 学习表、网络账本 ledger、
// 代理健康行）聚合成一份只读快照，给一切「先试哪条路」的决策面共用——
// GitHub 加速只是第一个消费者，web_fetch / LLM 选路 / 包管理源选择后续
// 都可以接同一份判断，而不是每个出口各判一遍、各判各的。判定只认实测
// 证据，不认时区/区域：人在哪里不决定走哪条路，测出来的死活/慢/代理
// 状态才决定，所以本模块不读 Intl 时区、不做任何地理先验。
//
// 分工边界（与 netRoute.ts 的既有分层对齐）：
//   · netRoute 仍是选路的唯一写侧与决策面（routeForKey / resolveNetRoute）；
//   · ledger 仍是样本账本（host/class 两层统计）；
//   · 本模块只读，只回答「现在这张网、这个目标、长什么样」，不回答
//     「走哪条」——选路仍归 netRoute，镜像链 / 回退顺序仍归各自出口。
//     这样多个消费者共享同一份现状判断，但各自保留自己的尝试顺序。
//
// 输出面刻意做薄：verdict（直连/代理各自的可用度档位 unknown/alive/
// dead/slow）+ reasons（命中的判据短语，供 UI 展示与日志溯源）。任何一面
// 无证据就如实标 unknown，绝不用分类或区域猜测冒充实测——「没测过」和
// 「测过且死」是两种状态，决策面必须能区分（证据驱动是大前提，见 pending
// 清单）。无证据时各决策面维持自己既有的默认顺序（如 GitHub 直连先行），
// 这是「试一次再学」的成本，不靠先验猜测省掉。

import {
  classifyHost,
  directRouteAlive,
  directRouteDead,
  proxyHealthInfo,
  normalizeRouteHost,
  type HostClass,
} from '../netRoute';
import { hostStat, classStat, ledgerSnapshot } from './ledger';
import type { DestClass } from './types';

/** 慢直连判据，与 netRoute 的 SLOW_HEADERS_MS 同量级：健康直连 ~0.1s，
 *  经本地代理 ~0.3s；响应头超过它说明连接层在爬，即使请求最终成功也不算
 *  可用性证据（2026-10-20 慢直连判例，netRoute 已在写侧执行同一条界，读侧
 *  与之对齐只会让两个面给出同一结论）。 */
export const SLOW_DIRECT_HEADERS_MS = 4000;

/** 可用度档位：unknown = 未测过（绝不当已死），alive = 近期成功过，
 *  dead = 死期内，slow = 通但响应头爬（只对直连路有意义）。 */
export type RoutePostureLevel = 'unknown' | 'alive' | 'dead' | 'slow';

export interface NetworkPosture {
  host: string | null;
  hostClass: HostClass;
  /**
   * 直连可用度。slow 档只来自直连响应头 EMA 超阈值（netRoute 双槽读侧），
   * 或账本 host 统计里 headersEwma 超阈值——都表示「连得上但慢」，与 dead
   * 严格分开：慢的路仍在链内作兜底，只是先行权让给别的路。
   */
  direct: RoutePostureLevel;
  /** 代理可用度（只在调用方提供了 proxyUrl 时有判断意义）。 */
  proxy: RoutePostureLevel;
  /** 直连慢路的响应头 EMA（毫秒），无样本时缺省。 */
  directLatencyEmaMs?: number;
  /** 账本里该 host 直连统计的 headersEwma（毫秒），无样本时缺省。 */
  ledgerDirectEmaMs?: number;
  /** 命中的判据短语（诊断/展示用；调用方不要拿它当机器可读的分支条件）。 */
  reasons: string[];
}

export interface PostureOptions {
  /** 调用方配置的代理地址；喂进来才判代理可用度，缺省整面 unknown。 */
  proxyUrl?: string;
  /** 目标类参与账本 class 层统计（无 host 样本时冷启动迁移的证据源）。 */
  destClass?: DestClass;
}

/**
 * 只读聚合一个目标的网络现状。纯读侧：不写学习表、不触发探测、不做 IO。
 * 证据优先级（冲突时只认更硬的证据，理由逐条进 reasons）：
 *   1. 直连死活：netRoute 学习表（directRouteDead / directRouteAlive）；
 *   2. 直连慢：netRoute 双路 EMA 读口（见 netRoute.directLatencyEmaOf）
 *      或账本 host 统计 headersEwma——任一超阈值即 slow，但 alive 证据
 *      压过 slow（「刚跑通」比「曾经慢」新）；
 *   3. 代理：proxyHealthInfo 死期判 dead，alive 判 alive。
 * 无任何一面有证据时直连保持 unknown——不降档、不猜测，交决策面按自有
 * 默认顺序试探，成败回写学习表后下一轮即有证据。
 */
export function networkPosture(
  hostOrUrl: string,
  opts: PostureOptions = {},
  now = Date.now(),
  /** netRoute 直连响应头 EMA 读口（由 netRoute 导出注入，避免本模块
   *  直接伸手进学习表私有结构；测试可注入假读口）。 */
  directLatencyEmaOf?: (host: string, now: number) => number | undefined,
): NetworkPosture {
  const host = normalizeRouteHost(hostOrUrl) ?? null;
  const hostClass: HostClass = host ? classifyHost(host) : 'direct-first';
  const reasons: string[] = [];

  // ── 直连面 ──
  let direct: RoutePostureLevel = 'unknown';
  let directLatencyEmaMs: number | undefined;
  const ledger = ledgerSnapshot();
  const ledgerDirect = host ? hostStat(ledger, host, 'direct', now) : undefined;
  const ledgerDirectEmaMs = ledgerDirect?.headersEwma;
  const classDirect = opts.destClass
    ? classStat(ledger, opts.destClass, 'direct', now)
    : undefined;

  if (host && directRouteDead(host, now)) {
    direct = 'dead';
    reasons.push('direct-dead');
  } else if (host && directRouteAlive(host, now)) {
    direct = 'alive';
    reasons.push('direct-alive');
  } else {
    // 无 netRoute 结局证据：账本是唯一可用的第二证据源（host 层优先，
    // class 层只作冷启动迁移，不冒充同站证据）。
    const ema = ledgerDirectEmaMs ?? classDirect?.headersEwma;
    if (ema !== undefined && ema > SLOW_DIRECT_HEADERS_MS) {
      direct = 'slow';
      directLatencyEmaMs = ema;
      reasons.push('direct-slow-ledger');
    } else if (ema !== undefined) {
      direct = 'alive';
      directLatencyEmaMs = ema;
      reasons.push('direct-alive-ledger');
    }
  }
  // netRoute 双路 EMA 读口：与账本互为独立证据源，任一超阈值即 slow，
  // 但不压过刚跑通的 alive（direct-alive 时不再翻面，与写侧同语义）。
  if (direct !== 'dead' && directLatencyEmaOf && host) {
    const ema = directLatencyEmaOf(host, now);
    if (ema !== undefined) {
      directLatencyEmaMs = ema;
      if (ema > SLOW_DIRECT_HEADERS_MS && direct !== 'alive') {
        direct = 'slow';
        reasons.push('direct-slow');
      } else if (direct === 'unknown') {
        direct = ema > SLOW_DIRECT_HEADERS_MS ? 'slow' : 'alive';
        reasons.push(ema > SLOW_DIRECT_HEADERS_MS ? 'direct-slow' : 'direct-alive-ema');
      }
    }
  }

  // ── 代理面 ──
  let proxy: RoutePostureLevel = 'unknown';
  if (opts.proxyUrl) {
    const info = proxyHealthInfo(opts.proxyUrl, now);
    if (info.state === 'dead') {
      proxy = 'dead';
      reasons.push('proxy-dead');
    } else if (info.state === 'alive') {
      proxy = 'alive';
      reasons.push('proxy-alive');
    }
  }

  return {
    host,
    hostClass,
    direct,
    proxy,
    ...(directLatencyEmaMs !== undefined ? { directLatencyEmaMs } : {}),
    ...(ledgerDirectEmaMs !== undefined ? { ledgerDirectEmaMs } : {}),
    reasons,
  };
}

/**
 * 把一份现状快照压成一行人眼可读的摘要，供诊断报告等展示面直接拼接。
 * 为什么单独做格式化而不是让每个消费面自己拼：诊断报告（GUI/CLI 两端）、
 * 设置面板、日志各自拼一份，措辞就会漂移成几套互相矛盾的现状说法——
 * 现状识别只有一个模块，出口也只该有一个。纯函数：只读快照、不发探测、
 * 不改判定；无样本时 reasons 为空就直说「无样本」，unknown 与 dead 的
 * 区别在这一行里也必须看得出来（没测过 ≠ 测过且死）。
 */
export function formatNetworkPostureLine(posture: NetworkPosture): string {
  const ema = posture.directLatencyEmaMs ?? posture.ledgerDirectEmaMs;
  const emaText = ema !== undefined ? ` 响应头EMA≈${Math.round(ema)}ms` : '';
  const reasons = posture.reasons.length > 0 ? posture.reasons.join(', ') : '无样本';
  return `网络现状（实测）: 直连=${posture.direct}${emaText} 代理=${posture.proxy}（判据：${reasons}）`;
}
