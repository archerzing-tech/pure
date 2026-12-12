# GitHub 加速多途径与运行时自适应（2026-12-12）

> 状态：主体已落地代码并提交（`7302935` 多途径 + `685aab1` 去区域化），
> 第二消费面（diagnose 附行）随后跟进，未发布。锚点：西安·中国移动实测
> （本机即大陆网络）两轮。
> 关联：`docs/network-layer-design-2026-11.md` 第六节矩阵（updater / install_cli
> 路由外缺口）；`src/shared/githubAccel.ts`、`src/shared/netRoute.ts`、
> `src/shared/mirrorSources.ts`。

## 为什么做这件事

原链路只有「直连 → 失败后镜像」一条途径，且节点顺序是编译进二进制的声明
顺序。2026-12-12 大陆实测发现：原声明首位 ghfast.top 与 gh-proxy.com 已
全部超时不可用（15720B/12s 与 000），若仍按旧顺序排链头，每次下载先烧两跳
完整超时；更重要的是，公共节点寿命以周计生死轮换——编译期顺序注定在数周内
与大陆实测脱节，用户须等下一次发版才能用上正确顺序。因此顺序改为运行时
学习表决定，声明顺序降格为冷启动先验。

## 五条途径（每条失败自动落下一条，全灭列账）

| # | 途径 | 信任档 | 说明 |
|---|------|--------|------|
| 1 | 官方等价端点（codeload 归档 / jsDelivr / statically） | t0/t1 | 字节一致、零信任成本；`sourceRewrite` 已在链头（raw URL 第一跳 jsDelivr）。release 资产 jsDelivr 已官方关闭（404），不用于 release |
| 2 | 用户配置的代理（proxy-first 既有面） | — | 原生下载经 `download_file_stream` proxy 路由预算；shell 下载命令经 `execute_command_stream` 的 `proxyUrl` 环境变量注入 |
| 3 | 公共前缀代理链（健康排序 + 跨会话落盘） | t2 | 声明序仅为冷启动先验；运行时按延迟 EMA 排序、死节点沉底、复活自动回升；全灭时标注来源列账 |
| 4 | 直连兜底 | — | 链尾；只有显式 `direct` 才恒空链、永不改写 |
| 5 | 自动更新多端点（relay → GitHub 直连 → 镜像目录） | — | `tauri.conf.json` updater endpoints 第三条为镜像前缀目录端点；资产字节仍走 GitHub，签名校验不变；relay 资产重定向可经 `PURE_RELAY_ASSET_PREFIX` 环境变量切换前缀（默认关） |

判定只认实测网络现状，不认时区/区域：posture 聚合 netRoute 学习表、
ledger 账本与代理健康三处证据，无证据时直连保持 unknown，不用地理
先验猜测顺序。显式配置优先：用户显式选 `direct` 永不被自动策略
改写；显式节点/custom 恒排链头，不参与健康排序。

## 运行时自适应（已编译应用不需重编译）

- **健康落盘**：`pure.githubMirrorHealth.v1`（localStorage，与 netRoute
  学习表同一形态，尽力而为）。延迟 EMA（α=0.3）与死活记录跨会话保存 7 天，
  过期读档丢弃。
- **排序三类**：近期活节点按 EMA 升序（无样本者在后）→ 从未测过（声明序）
  → 近期死节点（声明序，仍在链内作最后兜底，不摘除）。
- **双路喂样本**：设置页测速与每一次真实下载跳的启停耗时都写入同一健康表
  （`recordMirrorOutcome(key, ok, error, latencyMs)`），不需要用户再开开关。
- **死期仍 5 分钟窗**：`mirrorIsDead` 跳过判定不变；节点恢复后 TTL 过期
  自动重探，不需要用户手动刷新。

## 实测数据（512KiB Range，12s 超时，西安·中国移动）

| 端点 | 结果 |
|------|------|
| cors.isteed.cc | 206 · 1.875s · ~280KB/s（最快） |
| gh.ddlc.top | 206 · 1.933s · ~271KB/s |
| ghproxy.net | 206 · 12.003s · ~42KB/s（临界截断） |
| ghfast.top | 206 · 12.005s · 15720B（不可用） |
| gh-proxy.com | 000 · 12.004s（不可用） |
| direct release | 206 · 3.177s · ~165KB/s |
| direct raw | 206 · 0.511s |
| jsDelivr raw | 206 · 0.744s |
| ghproxy.cc / ghproxy.com / mirror.ghproxy.com / gh.api.aa1.cc / ghps.cc / ghproxy.cyou | 全部不可用或 404，不收录 |
| update-relay.vercel.app 直连 | 000（vercel.app 域名大陆 DNS 污染 + SNI 阻断，与 2026-11-14 真机记录一致）；经 isteed/ddlc 前缀可达 206 |

固有限制：公共公益代理无 SLA、寿命不可控，代码内只能做到「任一途径可用
即成功 + 全灭列账」。真正长期稳定需要用户侧条件之一：自有域名中继 CNAME
到 Vercel、自建/自选 custom 镜像、或配置可用代理。

## 网络现状识别独立模块（2026-12-12 增补）

`src/shared/network/posture.ts` 把散在三处的证据聚合成一份只读快照
`NetworkPosture`（direct/proxy 可用度档位 unknown/alive/dead/slow、
reasons 判据短语），供一切「先试哪条路」的决策面共用——GitHub 加速
（`githubAutoMirrorFirst`）是第一个消费者，后续 web_fetch、LLM 选路、
包管理源选择都可接同一份判断，而不是每个出口各判一遍。

分工：netRoute 仍是选路的唯一写侧与决策面（`resolveNetRoute`），ledger
仍是样本账本，posture 只读、不写学习表、不发探测——只回答「现在这张网、
这个目标长什么样」，不回答「走哪条」；选路与回退顺序仍归各自出口。

证据优先级（冲突时只认更硬的证据）：直连死/活结局 > 代理健康 > 慢直连
（响应头 EMA 超 4000ms，netRoute 双槽或账本 headersEwma 任一超阈值）。
GitHub 判定顺序为：直连死→镜像先行、直连活→短路返回、代理活→直连
先行、慢直连→镜像先行、无证据→直连先行。`netRoute.ts` 新增只读读口
`directLatencyEmaOf` / `proxyLatencyEmaOf` 供 posture 消费双路 EMA。

第二个消费面已落地（2026-12-12）：双端 `diagnose_network` 在探测报告末尾
附一行 posture 格式化摘要（`formatNetworkPostureLine`，两端同一格式化器、
同一口径）——本次探测是「这一跳」的读数，那一行是学习表/账本里的历史读数，
互补而不互相覆盖；只读拼接，不改探测行为、不改任何结论。GUI 传宿主配置
的代理；CLI 侧没有集中代理字段（走 `cliFetch` 环境代理），代理面如实
unknown。LLM / web_fetch 选路脑（`resolveNetRoute` / `runRouted`）与 Rust
侧 `install_cli` 各有自己的选路，暂不强接——强接等于把现状判断塞进已有
决策面，收益未证、回归面大。

## 未做 / 待办

- `install_cli` 裸直连下载（`docs/network-layer-design-2026-11.md` 矩阵 P1）
  本轮未纳入，仍在 P1 清单。
- updater 第三端点为单个镜像（isteed）；如该节点生死，端点数组仍有两条
  既有端点兜底，但镜像目录端点的新增需发版——此为编译期配置的固有限制，
  已在此如实标注；运行时目录多端点需中继侧改造（另立项）。
