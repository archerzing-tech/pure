// src/shared/network/testSupport.ts
// 测试支撑：把进程级网络状态一次归零。
//
// 为什么需要它：`bun test` 在同一进程里跑完所有文件，下面这四份状态都是模块
// 级单例，跨文件真共享——
//   · netRoute 学习表（谁被实测打死/跑通，30 分钟 TTL）
//   · 网络账本（host/class 的样本统计，posture 拿它当第二证据源）
//   · netGuard 熔断表（host 连续失败后即时拒绝）
//   · GitHub 镜像健康缓存（死节点沉底）
// 任何一份残留都会翻面「无证据 = 直连先行」这类断言，而文件顺序在不同平台/不同
// runner 上并不一致（2026-12-12 CI windows job 红了三个版本，根因就是账本里
// 别的用例留下的 github.com 慢直连样本）。清理必须成套做：只清学习表而留着
// 账本，等于把同一份证据面清了一半。
//
// 用法：会读这些状态的 describe 在 beforeEach 里调一次
// `resetNetworkStateForTests()`，不要各清各的——漏一份就是下一颗地雷。
// 被测代码不应 import 本模块（它只在测试里用，不是运行时能力）。
import { resetLearnedRoutes } from '../netRoute';
import { resetNetGuardForTests } from '../netGuard';
import { resetMirrorHealth } from '../githubAccel';
import { resetNetLedgerForTests } from './ledger';

export function resetNetworkStateForTests(): void {
  resetLearnedRoutes();
  resetNetLedgerForTests();
  resetNetGuardForTests();
  resetMirrorHealth();
}
