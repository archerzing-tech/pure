// src/shared/network/posture.ts
// 网络现状识别：把散在四处的证据面（netRoute 学习表、网络账本 ledger、
// 代理健康行、区域先验）聚合成一份只读快照，给一切「先试哪条路」的决策面
// 共用——GitHub 加速只是第一个消费者，web_fetch / LLM 选路 / 包管理源
// 选择后续都可以接同一份判断，而不是每个出口各判一遍、各判各的。
//
// 分工边界（与 netRoute.ts 的既有分层对齐）：
//   · netRoute 仍是选路的唯一写侧与决策面（routeForKey / resolveNetRoute）；
//   · ledger 仍是样本账本（host/class 两层统计）；
//   · 本模块只读，只回答「现在这张网、这个目标、长什么样」，不回答
//     「走哪条」——选路仍归 netRoute，镜像链 / 回退顺序仍归各自出口。
//     这样多个消费者共享同一份现状判断，但各自保留自己的尝试顺序。
//
// 输出面刻意做薄：verdict（直连/代理/镜像各自的可用度档位 unknown/alive/
// dead/slow）+ reasons（命中的判据短语，供 UI 展示与日志溯源）。任何一面
// 无证据就如实标 unknown，绝不用分类猜测冒充实测——「没测过」和「测过且
// 死」是两种状态，决策面必须能区分（证据驱动是大前提，见 pending 清单）。
//
// 区域先验只改「没证据时先试谁」的顺序，不引入新信任类别：大陆常用时区
// 且从未有直连成功证据时，直连可用度只能降档不判死——它表达的是「这个
// 地区直连大概率慢/不稳，先验上该让别的路先行」，不是「直连已死」。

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
  /** 是否命中大陆区域先验：时区 ∈ 大陆常用时区且无近期直连成功证据。 */
  mainlandPrior: boolean;
  /** 命中的判据短语（诊断/展示用；调用方不要拿它当机器可读的分支条件）。 */
  reasons: string[];
}

const MAINLAND_TIME_ZONES = new Set([
  'Asia/Shanghai',
  'Asia/Chongqing',
  'Asia/Urumqi',
  'Asia/Harbin',
  'Asia/Chungking',
  'Asia/Kashgar',
]);

/** 纯函数：时区是否属于大陆常用时区。区域归属只认时区不认 IP 地理库——
 *  时区是系统原生信号、零依赖零隐私成本；误判（人在大陆但系统时区另设）
 *  只改尝试顺序，成败由回退链兜底，不碰信任边界。 */
export function isMainlandTimeZone(timeZone: string | null | undefined): boolean {
  return !!timeZone && MAINLAND_TIME_ZONES.has(timeZone);
}

export interface PostureOptions {
  /** 本机时区；缺省读 Intl（解析失败按非大陆处理）。 */
  timeZone?: string;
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
 *   3. 代理：proxyHealthInfo 死期判 dead，alive 判 alive；
 *   4. 区域先验：最后算，只在直连无任何证据（unknown）时降档建议
 *      ——有直连活证据就让位，有死证据也不重复计入。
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

  // ── 区域先验 ──
  // 只在直连面没有任何实测证据（unknown）时生效：有 alive 让位、有 dead
  // 不重复计入。这保证非大陆用户（时区不匹配）与「直连刚跑通」的大陆用户
  // 行为和从前逐字节一致。
  let tz = opts.timeZone;
  if (tz === undefined) {
    try {
      tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch {
      tz = undefined;
    }
  }
  const mainlandPrior = direct === 'unknown' && isMainlandTimeZone(tz);
  if (mainlandPrior) reasons.push('mainland-no-evidence');

  return {
    host,
    hostClass,
    direct,
    proxy,
    ...(directLatencyEmaMs !== undefined ? { directLatencyEmaMs } : {}),
    ...(ledgerDirectEmaMs !== undefined ? { ledgerDirectEmaMs } : {}),
    mainlandPrior,
    reasons,
  };
}
