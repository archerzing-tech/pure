// src-tauri/src/main_thread_sampler.rs
// Windows 双窗冻结的第一因取证：主线程栈采样（2026-11-30）。
//
// 已有判例（docs/engine-worker-migration-plan.md）把 M1 上界压到 2.7%、把 M2 的
// `Channel::send` 阻塞变体排除，剩下的事实是：`main_thread_stall` 全
// `answered:false`，`run_on_main_thread` 的空闭包连续 540s 没执行，而 `window_count`
// 每 5s 照常——原生消息泵停了，且不自愈。计时探针在这一格上是同形的（JS 忙、投递
// 洪水、泵死都只表现为「没应答」），能分辨的只有「当时卡在哪个等待上」，也就是栈。
//
// 形态：看门狗线程每 2s 往主线程投一个空闭包（一次原子写），1.5s 内没执行就判停泵，
// 用 dbghelp 走一遍主线程调用栈，按 JSONL 落 `~/.pure/gui_errors.log`。正常运行时
// 零写盘；采样配额用完就只等恢复，不会每 3 秒刷一行。
//
// 安全取舍：`SuspendThread` 只在 `GetThreadContext` 前后很短一段，走栈放在恢复之后。
// dbghelp 的 `StackWalk64` 会分配内存，而主线程若正握着进程堆锁被长时间挂起，看门狗
// 自己就会锁死——那正好是复现现场最不能出的问题。代价是走栈期间栈可能变，但停泵时
// 主线程本来就不动，这个风险远小于把自己钉死。
//
// 符号：日志只保证「模块名+偏移」（文件旁边有 PDB 时顺带带函数名）。离线用同版本归档
// PDB 交给 llvm-symbolizer 还原 `pure.exe+偏移`，Rust 名字再 rustfilt；系统 DLL 用
// 微软符号服务器。不依赖发版时随包带 PDB。

use std::time::Duration;

// 纯调度/格式化只在 Windows 看门狗里用；非 Windows 的非测试构建里它们是空转的，
// 但测试要在 macOS 上跑这几条，所以这里只关告警不改 cfg。
/// 快速阶段：停泵后每 250ms 一张，覆盖住「泵卡住的那一刻」的形态。
#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
const FAST_SAMPLES: usize = 10;
#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
const FAST_INTERVAL: Duration = Duration::from_millis(250);
/// 慢速阶段：长时间冻结每隔 3s 补一张，证明「一直卡在同一个等待上」而不是换了位置。
#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
const SLOW_SAMPLES: usize = 8;
#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
const SLOW_INTERVAL: Duration = Duration::from_secs(3);

/// 每进程写盘预算（字节）。满额 episode 是 18 张栈 × 最多 40 帧，带符号的单行可达
/// 数 KB；抖动恢复约 3.5s 就能起一个新 episode。没有上限时，几分钟的抖动足以把 1MB
/// 轮转线刷掉，先写入台账的那次长冻结（含其他 JS 错误）会被推进 `.old` 再删除。
/// 预算取轮转线的一半：够容纳第一次长冻结 + 数次复发，又给非采样日志留出空间。
const LOG_BYTES_BUDGET: usize = 512 * 1024;

/// 采样器台账的写盘记账（纯计数，跨平台可测）。超预算后只记一行消耗说明，
/// 此后本进程不再写采样行——抖动不能把取证台账变成自己的日志垃圾场。
#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
struct LogQuota {
    used: usize,
    stacks: u64,
    episodes: u64,
    exhausted: bool,
}

#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
impl LogQuota {
    fn new() -> Self {
        Self {
            used: 0,
            stacks: 0,
            episodes: 0,
            exhausted: false,
        }
    }

    /// 记一笔写盘；返回 true 只在「这一笔刚好花超」时发生一次，调用方据此补耗尽说明。
    fn charge(&mut self, bytes: usize) -> bool {
        if self.exhausted {
            return false;
        }
        self.used += bytes;
        if self.used > LOG_BYTES_BUDGET {
            self.exhausted = true;
            return true;
        }
        false
    }

    fn count_stack(&mut self) {
        self.stacks += 1;
    }

    fn count_episode(&mut self) {
        self.episodes += 1;
    }

    fn exhausted(&self) -> bool {
        self.exhausted
    }

    fn used(&self) -> usize {
        self.used
    }

    fn stacks(&self) -> u64 {
        self.stacks
    }

    fn episodes(&self) -> u64 {
        self.episodes
    }
}

/// 第 `taken` 张采样之后隔多久采下一张；None = 配额用完（只剩等恢复）。
/// 纯函数，与平台无关，测试在 macOS 上也跑。
#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
pub(crate) fn next_sample_delay(taken: usize) -> Option<Duration> {
    if taken < FAST_SAMPLES {
        Some(FAST_INTERVAL)
    } else if taken < FAST_SAMPLES + SLOW_SAMPLES {
        Some(SLOW_INTERVAL)
    } else {
        None
    }
}

/// 真机自测开关：`PURE_SAMPLER_SELFTEST=1` 启动 GUI，约 5s 后采一张主线程栈并落
/// `main_thread_sampler_selftest`。不制造冻结——空闲时栈顶本来就在 `NtUserGetMessage`
/// 上，能出栈就说明 OpenThread → 挂起 → 取现场 → StackWalk64 整条链在本机可用。
/// 纯解析函数，测试在 macOS 上也跑。
#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
pub(crate) fn selftest_requested(raw: Option<&str>) -> bool {
    matches!(raw, Some(v) if !v.is_empty() && v != "0")
}

/// 栈帧的落盘形态：`模块名+偏移`，有符号时附在括号里。
#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
pub(crate) fn format_frame(module: &str, offset: u64, symbol: Option<&str>) -> String {
    match symbol {
        Some(name) if !name.is_empty() => format!("{module}+0x{offset:x} ({name})"),
        _ => format!("{module}+0x{offset:x}"),
    }
}

pub fn start(app: &tauri::AppHandle) {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        // setup 跑在主线程上，这里拿到的就是消息泵线程。
        let main_thread_id = unsafe { windows_sys::Win32::System::Threading::GetCurrentThreadId() };
        let app = app.clone();
        if std::thread::Builder::new()
            .name("pure-main-thread-sampler".to_string())
            .spawn(move || watchdog_loop(app, main_thread_id))
            .is_err()
        {
            log_event(
                "main_thread_sampler_unavailable",
                serde_json::json!({ "message": "watchdog thread spawn failed" }),
            );
        }
    }
    #[cfg(not(all(target_os = "windows", target_arch = "x86_64")))]
    {
        let _ = app;
    }
}

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
const PING_INTERVAL: Duration = Duration::from_secs(2);
/// 空闭包投出去多久没执行算停泵。真机判例里延迟爬升从 1.3s 起，取 1.5s 既避开
/// 正常的长任务，又能赶上第一波。
#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
const ANSWER_TIMEOUT: Duration = Duration::from_millis(1500);
/// 看门狗轮询粒度（也是快采的响应上限）。
#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
const TICK: Duration = Duration::from_millis(250);
/// 自测等主线程真的进事件循环再挂起：窗口与 WebView 刚创建时栈上没有价值，
/// 5s 后消息泵空闲，栈顶就是 `NtUserGetMessage`。
#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
const SELFTEST_DELAY: Duration = Duration::from_secs(5);
/// 自测最多等这么久；事件循环一直不应答时记失败，别让自测本身变成无声的等待。
#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
const SELFTEST_TIMEOUT: Duration = Duration::from_secs(20);

/// 主线程每次执行投递闭包时抬高它。用 fetch_max：停泵期间积压的旧闭包在恢复后
/// 连续执行，不会把序号往回拨，看门狗据此判断「泵活了」。
#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
static PONG_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
struct Episode {
    id: u64,
    since: std::time::Instant,
    samples: usize,
    next_sample_at: std::time::Instant,
}

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
fn watchdog_loop(app: tauri::AppHandle, main_thread_id: u32) {
    use std::sync::atomic::Ordering;
    use std::time::Instant;

    let mut sampler = win::Sampler::new(main_thread_id);
    let mut sampler_log = SamplerLog::new();
    let mut ping_seq: u64 = 0;
    let mut posted_at: Option<Instant> = None;
    let mut next_ping_at = Instant::now();
    let mut episode: Option<Episode> = None;
    let mut episode_id: u64 = 0;
    let mut post_failed = false;
    // 第一拍没应答之前不算停泵：setup 收尾、首帧之前主线程本来就忙，把启动
    // 耗时当成冻结会白烧采样配额、污染台账。至少有一次闭环才算链路可用。
    let mut verified = false;

    // 真机自测只跑一次，且要求先有过一次闭环：连空闭包都没执行就说明事件循环没起来，
    // 此时挂起主线程只能采到启动代码，证明不了采样链。
    let selftest_raw = std::env::var("PURE_SAMPLER_SELFTEST").ok();
    let selftest = selftest_requested(selftest_raw.as_deref());
    let started_at = Instant::now();
    let mut selftest_done = !selftest;
    if selftest {
        sampler_log.log(
            "main_thread_sampler_selftest_scheduled",
            serde_json::json!({ "delayMs": SELFTEST_DELAY.as_millis() as u64 }),
        );
    }

    loop {
        let now = Instant::now();
        if now >= next_ping_at {
            let seq = ping_seq + 1;
            let posted = app.run_on_main_thread(move || {
                PONG_SEQ.fetch_max(seq, Ordering::Relaxed);
            });
            if posted.is_ok() {
                ping_seq = seq;
                posted_at = Some(now);
            } else if !post_failed {
                // 事件循环已关（退出中）或代理不可用：没有证据就不要谎报停泵。
                post_failed = true;
                posted_at = None;
                sampler_log.log(
                    "main_thread_sampler_unavailable",
                    serde_json::json!({ "message": "run_on_main_thread rejected the ping" }),
                );
            }
            next_ping_at = now + PING_INTERVAL;
        }

        let answered = ping_seq > 0 && PONG_SEQ.load(Ordering::Relaxed) >= ping_seq;
        if answered {
            verified = true;
        }

        if !selftest_done && episode.is_none() {
            let waited = now.duration_since(started_at);
            if verified && waited >= SELFTEST_DELAY && !sampler_log.exhausted() {
                // 自测与真实采样共用同一条链路，只是不制造冻结、不出 episode 行。
                let attempt = sampler.sample();
                sampler_log.count_stack();
                let ok = attempt.frames.len() >= 3;
                sampler_log.log(
                    "main_thread_sampler_selftest",
                    serde_json::json!({
                        "ok": ok,
                        "threadId": main_thread_id,
                        "pingsAnswered": ping_seq,
                        "frames": attempt.frames,
                        // 失败阶段 + Win32 错误码 + 寄存器：自测在别人的机器上失败时，
                        // 这组字段能把「挂不起 / 取不到现场 / 展不开」分开，不用再猜。
                        "failedAt": attempt.failed_at,
                        "lastError": attempt.last_error,
                        "contextFlags": format!("0x{:x}", attempt.context_flags),
                        "rip": format!("0x{:x}", attempt.rip),
                        "rsp": format!("0x{:x}", attempt.rsp),
                        "rbp": format!("0x{:x}", attempt.rbp),
                        "ripModuleBase": format!("0x{:x}", attempt.rip_module_base),
                    }),
                );
                selftest_done = true;
            } else if waited >= SELFTEST_TIMEOUT {
                sampler_log.log(
                    "main_thread_sampler_selftest",
                    serde_json::json!({
                        "ok": false,
                        "reason": "main thread never answered a ping",
                        "pingsAnswered": 0,
                        "frames": [],
                    }),
                );
                selftest_done = true;
            }
        }

        if let Some(ep) = episode.as_mut() {
            if answered {
                sampler_log.log(
                    "main_thread_stall_end",
                    serde_json::json!({
                        "episode": ep.id,
                        "samples": ep.samples,
                        "durationMs": now.duration_since(ep.since).as_millis() as u64,
                    }),
                );
                episode = None;
            } else if !sampler_log.exhausted()
                && next_sample_delay(ep.samples).is_some()
                && now >= ep.next_sample_at
            {
                // 配额用完（next_sample_delay 为 None）就不再采，只等恢复；否则会
                // 每 250ms 一直采下去，配额形同虚设。
                let stalled_ms = now.duration_since(ep.since).as_millis() as u64;
                let attempt = sampler.sample();
                sampler_log.count_stack();
                let mut line = serde_json::json!({
                    "episode": ep.id,
                    "sample": ep.samples,
                    "stalledMs": stalled_ms,
                    "frames": attempt.frames,
                });
                if let Some(stage) = attempt.failed_at {
                    line["failedAt"] = serde_json::json!(stage);
                    line["lastError"] = serde_json::json!(attempt.last_error);
                    line["rip"] = serde_json::json!(format!("0x{:x}", attempt.rip));
                }
                sampler_log.log("main_thread_stack", line);
                ep.samples += 1;
                // 间隔按「已采张数」算：第 10 张之后转 3s 慢采，正好 10 快 + 8 慢。
                ep.next_sample_at = now + next_sample_delay(ep.samples).unwrap_or(SLOW_INTERVAL);
            }
        } else if verified && !answered && !sampler_log.exhausted() {
            if let Some(posted) = posted_at {
                if now.duration_since(posted) >= ANSWER_TIMEOUT {
                    episode_id += 1;
                    sampler_log.count_episode();
                    sampler_log.log(
                        "main_thread_stall_begin",
                        serde_json::json!({
                            "episode": episode_id,
                            "postDelayMs": now.duration_since(posted).as_millis() as u64,
                        }),
                    );
                    episode = Some(Episode {
                        id: episode_id,
                        since: posted,
                        samples: 0,
                        next_sample_at: now,
                    });
                }
            }
        }

        std::thread::sleep(TICK);
    }
}

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
/// 落一行采样台账，返回这一行的字节数（看门狗按它记账）。
fn log_event(kind: &str, extra: serde_json::Value) -> usize {
    let mut obj = match extra {
        serde_json::Value::Object(map) => map,
        _ => serde_json::Map::new(),
    };
    obj.insert("ts".to_string(), serde_json::json!(now_ms()));
    obj.insert("source".to_string(), serde_json::json!("rust"));
    obj.insert("kind".to_string(), serde_json::json!(kind));
    let path = format!("{}/.pure/gui_errors.log", crate::pure_home_dir());
    let line = serde_json::Value::Object(obj).to_string();
    crate::append_error_log_line(&line, &path);
    line.len()
}

/// 看门狗唯一的写盘入口：预算耗尽后连 begin/end 标记也不再写，只留一次说明。
#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
struct SamplerLog {
    quota: LogQuota,
}

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
impl SamplerLog {
    fn new() -> Self {
        Self {
            quota: LogQuota::new(),
        }
    }

    fn exhausted(&self) -> bool {
        self.quota.exhausted()
    }

    fn log(&mut self, kind: &str, extra: serde_json::Value) {
        if self.quota.exhausted() {
            return;
        }
        let bytes = log_event(kind, extra);
        if self.quota.charge(bytes) {
            log_event(
                "main_thread_sampler_quota_exhausted",
                serde_json::json!({
                    "budgetBytes": LOG_BYTES_BUDGET,
                    "usedBytes": self.quota.used(),
                    "stackSamples": self.quota.stacks(),
                    "episodes": self.quota.episodes(),
                }),
            );
        }
    }

    fn count_stack(&mut self) {
        self.quota.count_stack();
    }

    fn count_episode(&mut self) {
        self.quota.count_episode();
    }
}

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
mod win {
    use super::{format_frame, log_event};
    use std::collections::HashMap;
    use std::ffi::c_void;
    use windows_sys::Win32::Foundation::{GetLastError, HANDLE};
    use windows_sys::Win32::System::Diagnostics::Debug::{
        GetThreadContext, ReadProcessMemory, CONTEXT,
    };
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, OpenThread, ResumeThread, SuspendThread, THREAD_GET_CONTEXT,
        THREAD_QUERY_INFORMATION, THREAD_SUSPEND_RESUME,
    };

    /// 单张栈的帧数上限：足够看到「泵 → DispatchMessage → 窗口过程 → 同步等待」，
    /// 又不至于把递归/深调用写成几十 KB 一行。
    const MAX_FRAMES: usize = 40;
    const IMAGE_FILE_MACHINE_AMD64: u32 = 0x8664;
    const ADDR_MODE_FLAT: u32 = 3;
    const SYMOPT_UNDNAME: u32 = 0x0000_0002;
    const SYMOPT_DEFERRED_LOADS: u32 = 0x0000_0004;
    // windows-sys 0.59 没有导出 x64 的 CONTEXT_CONTROL/CONTEXT_INTEGER（只有 WOW64
    // 那套），按 winnt.h 的定义自己拼：CONTEXT_AMD64 | 位。
    const CONTEXT_AMD64: u32 = 0x0010_0000;
    const CONTEXT_CONTROL: u32 = CONTEXT_AMD64 | 0x1;
    const CONTEXT_INTEGER: u32 = CONTEXT_AMD64 | 0x2;
    const CONTEXT_FLOATING_POINT: u32 = CONTEXT_AMD64 | 0x8;
    // 取全量：CONTROL|INTEGER 已够 Rip/Rsp/Rbp，但 dbghelp 文档的调用示例都用
    // CONTEXT_FULL；真机自测在 4.11.6-beta 上取到空栈，先把这一格排除掉。
    const CONTEXT_FULL: u32 = CONTEXT_CONTROL | CONTEXT_INTEGER | CONTEXT_FLOATING_POINT;

    /// `CONTEXT` 必须 16 字节对齐。windows-sys 0.59 在 x64 上把它的对齐
    /// 声明成 8（win32metadata #1412），而 `GetThreadContext` 拿到未 16 字节
    /// 对齐的缓冲区会直接返回 ERROR_NOACCESS(998)——4.11.7-beta 真机自测的
    /// `failedAt:"context" / lastError:998` 就是这一格。局部变量是否碰巧对齐
    /// 取决于当时的栈布局，不能靠运气，所以用显式 `align(16)` 的包装把约束
    /// 交给编译器。
    #[repr(C, align(16))]
    struct AlignedContext(CONTEXT);

    const _: () = assert!(std::mem::align_of::<AlignedContext>() == 16);

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct Address64 {
        offset: u64,
        segment: u16,
        mode: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct KdHelp64 {
        thread: u64,
        th_callback_stack: u32,
        th_callback_b_store: u32,
        next_callback: u32,
        frame_pointer: u32,
        ki_call_user_mode: u64,
        ke_user_callback_dispatcher: u64,
        system_range_start: u64,
        ki_user_exception_dispatcher: u64,
        stack_base: u64,
        stack_limit: u64,
        build_version: u64,
        reserved: [u64; 5],
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct StackFrame64 {
        addr_pc: Address64,
        addr_return: Address64,
        addr_frame: Address64,
        addr_stack: Address64,
        addr_b_store: Address64,
        func_table_entry: *mut c_void,
        params: [u64; 4],
        far: i32,
        virtual_frame: i32,
        reserved: [u64; 3],
        kd_help: KdHelp64,
    }

    impl Default for StackFrame64 {
        fn default() -> Self {
            unsafe { std::mem::zeroed() }
        }
    }

    /// dbghelp 的 `SYMBOL_INFOW` 头部（`Name` 是跟在结构后面的变长数组）。
    /// 只在有同版本 PDB 时才有内容；布局按 dbghelp.h 固定，`SizeOfStruct` 必须等于
    /// 88（含 `Name[1]` 在内的头部大小），否则 SymFromAddrW 直接拒绝。
    #[repr(C)]
    struct SymbolInfoW {
        size_of_struct: u32,
        type_index: u32,
        reserved: [u64; 2],
        index: u32,
        size: u32,
        mod_base: u64,
        flags: u32,
        value: u64,
        address: u64,
        register: u32,
        scope: u32,
        tag: u32,
        name_len: u32,
        max_name_len: u32,
        name: [u16; 1],
    }

    #[link(name = "dbghelp")]
    extern "system" {
        fn SymInitializeW(hprocess: HANDLE, user_search_path: *const u16, invade: i32) -> i32;
        fn SymSetOptions(options: u32) -> u32;
        fn SymEnumerateModulesW64(
            hprocess: HANDLE,
            callback: Option<unsafe extern "system" fn(*const u16, u64, *mut c_void) -> i32>,
            context: *mut c_void,
        ) -> i32;
        fn SymGetModuleBase64(hprocess: HANDLE, addr: u64) -> u64;
        fn SymFunctionTableAccess64(hprocess: HANDLE, addr: u64) -> *mut c_void;
        fn SymFromAddrW(
            hprocess: HANDLE,
            addr: u64,
            displacement: *mut u64,
            symbol: *mut SymbolInfoW,
        ) -> i32;
        fn StackWalk64(
            machine: u32,
            hprocess: HANDLE,
            hthread: HANDLE,
            frame: *mut StackFrame64,
            context: *mut c_void,
            read_memory: Option<
                unsafe extern "system" fn(HANDLE, u64, *mut c_void, u32, *mut u32) -> i32,
            >,
            function_table_access: Option<unsafe extern "system" fn(HANDLE, u64) -> *mut c_void>,
            get_module_base: Option<unsafe extern "system" fn(HANDLE, u64) -> u64>,
            translate_address: *mut c_void,
        ) -> i32;
    }

    /// 一次采样的结果。`failed_at` 只在链路断掉时有值：把「挂不起来 / 取不到
    /// 现场 / 取到了但展不开」分开记，否则真机自测只能看到 frames 为空。
    #[derive(Default)]
    pub(super) struct SampleOutcome {
        pub frames: Vec<String>,
        pub failed_at: Option<&'static str>,
        pub last_error: u32,
        pub context_flags: u32,
        pub rip: u64,
        pub rsp: u64,
        pub rbp: u64,
        pub rip_module_base: u64,
    }

    pub(super) struct Sampler {
        process: HANDLE,
        thread: HANDLE,
        /// 模块基址 → 短名。启动时从 dbghelp 自己的模块表枚举一次，采样期间不再碰
        /// 加载器锁——停泵现场很可能正卡在加载器/窗口消息上，那时去枚举模块会把
        /// 看门狗一起堵住。
        modules: HashMap<u64, String>,
        /// 地址 → 符号名（无 PDB 时是 None）。停泵时同一批 PC 会反复出现，缓存
        /// 让符号查询只发生一次，也避免 `_NT_SYMBOL_PATH` 指到符号服务器时每张
        /// 栈都去拉网络。
        symbols: HashMap<u64, Option<String>>,
        ready: bool,
    }

    impl Sampler {
        pub(super) fn new(main_thread_id: u32) -> Self {
            let process = unsafe { GetCurrentProcess() };
            let thread = unsafe {
                OpenThread(
                    THREAD_SUSPEND_RESUME | THREAD_GET_CONTEXT | THREAD_QUERY_INFORMATION,
                    0,
                    main_thread_id,
                )
            };
            let mut sampler = Self {
                process,
                thread,
                modules: HashMap::new(),
                symbols: HashMap::new(),
                ready: false,
            };
            if thread.is_null() {
                log_event(
                    "main_thread_sampler_unavailable",
                    serde_json::json!({ "message": "OpenThread failed", "threadId": main_thread_id }),
                );
                return sampler;
            }
            unsafe {
                SymSetOptions(SYMOPT_UNDNAME | SYMOPT_DEFERRED_LOADS);
                if SymInitializeW(process, std::ptr::null(), 1) == 0 {
                    log_event(
                        "main_thread_sampler_unavailable",
                        serde_json::json!({ "message": "SymInitializeW failed" }),
                    );
                    return sampler;
                }
                let map = &mut sampler.modules as *mut HashMap<u64, String> as *mut c_void;
                SymEnumerateModulesW64(process, Some(collect_module), map);
            }
            sampler.ready = true;
            sampler
        }

        pub(super) fn sample(&mut self) -> SampleOutcome {
            let mut outcome = SampleOutcome::default();
            if !self.ready {
                outcome.failed_at = Some("not-ready");
                return outcome;
            }
            let mut holder = AlignedContext(unsafe { std::mem::zeroed() });
            let context = &mut holder.0;
            context.ContextFlags = CONTEXT_FULL;
            // 失败分支也带上请求的 flags，下次读日志能分清「没请求」与「取失败」。
            outcome.context_flags = CONTEXT_FULL;

            // 挂起只包住 GetThreadContext：取一份一致的寄存器现场就恢复，走栈放到
            // 恢复之后（见文件头「安全取舍」）。
            if unsafe { SuspendThread(self.thread) } == u32::MAX {
                outcome.failed_at = Some("suspend");
                outcome.last_error = unsafe { GetLastError() };
                return outcome;
            }
            let got_context = unsafe { GetThreadContext(self.thread, context) };
            // 错误码必须紧跟失败调用取：ResumeThread 会把它冲掉。
            let context_error = if got_context == 0 {
                unsafe { GetLastError() }
            } else {
                0
            };
            unsafe { ResumeThread(self.thread) };
            if got_context == 0 {
                outcome.failed_at = Some("context");
                outcome.last_error = context_error;
                return outcome;
            }

            outcome.context_flags = context.ContextFlags;
            outcome.rip = context.Rip as u64;
            outcome.rsp = context.Rsp as u64;
            outcome.rbp = context.Rbp as u64;
            outcome.rip_module_base = unsafe { SymGetModuleBase64(self.process, outcome.rip) };

            let mut frame = StackFrame64::default();
            frame.addr_pc.offset = outcome.rip;
            frame.addr_pc.mode = ADDR_MODE_FLAT;
            frame.addr_frame.offset = outcome.rbp;
            frame.addr_frame.mode = ADDR_MODE_FLAT;
            frame.addr_stack.offset = outcome.rsp;
            frame.addr_stack.mode = ADDR_MODE_FLAT;

            for _ in 0..MAX_FRAMES {
                let walked = unsafe {
                    StackWalk64(
                        IMAGE_FILE_MACHINE_AMD64,
                        self.process,
                        self.thread,
                        &mut frame,
                        context as *mut CONTEXT as *mut c_void,
                        Some(read_process_memory),
                        Some(SymFunctionTableAccess64),
                        Some(SymGetModuleBase64),
                        std::ptr::null_mut(),
                    )
                };
                if walked == 0 {
                    outcome.failed_at = Some("walk");
                    outcome.last_error = unsafe { GetLastError() };
                    break;
                }
                let pc = frame.addr_pc.offset;
                if pc == 0 {
                    outcome.failed_at = Some("walk-pc");
                    break;
                }
                outcome.frames.push(self.frame_text(pc));
                if frame.addr_return.offset == 0 {
                    break;
                }
            }
            // 展不开时至少留下 RIP：「主线程停在哪个模块」本身就够判读，也让自测
            // 能区分「取不到现场」（frames 为空、failedAt=context/suspend）和
            // 「取到了但 dbghelp 展不开」（frames 只有一张、failedAt=walk）。
            if outcome.frames.is_empty() {
                outcome.frames.push(self.frame_text(outcome.rip));
            }
            outcome
        }

        fn frame_text(&mut self, pc: u64) -> String {
            let base = unsafe { SymGetModuleBase64(self.process, pc) };
            let module = self.modules.get(&base).map(String::as_str).unwrap_or("?");
            let offset = if base != 0 { pc - base } else { pc };
            if !self.symbols.contains_key(&pc) {
                let symbol = self.lookup_symbol(pc);
                self.symbols.insert(pc, symbol);
            }
            let symbol = self.symbols.get(&pc).and_then(|s| s.as_deref());
            format_frame(module, offset, symbol)
        }

        fn lookup_symbol(&self, pc: u64) -> Option<String> {
            // 88 字节头部 + 256 个 WCHAR 名字；缓冲区按 u64 对齐。
            let mut buffer = [0u64; 192];
            let info = buffer.as_mut_ptr() as *mut SymbolInfoW;
            unsafe {
                (*info).size_of_struct = std::mem::size_of::<SymbolInfoW>() as u32;
                (*info).max_name_len = 256;
                let mut displacement: u64 = 0;
                if SymFromAddrW(self.process, pc, &mut displacement, info) == 0 {
                    return None;
                }
                let len = ((*info).name_len as usize).min(256);
                Some(String::from_utf16_lossy(std::slice::from_raw_parts(
                    (*info).name.as_ptr(),
                    len,
                )))
            }
        }
    }

    unsafe extern "system" fn read_process_memory(
        process: HANDLE,
        base: u64,
        buffer: *mut c_void,
        size: u32,
        read: *mut u32,
    ) -> i32 {
        let mut bytes = 0usize;
        let ok = ReadProcessMemory(
            process,
            base as *const c_void,
            buffer,
            size as usize,
            &mut bytes,
        );
        if !read.is_null() {
            *read = bytes as u32;
        }
        ok
    }

    /// `SymEnumerateModulesW64` 回调：只要短名（dbghelp 给的是完整路径）。
    unsafe extern "system" fn collect_module(
        name: *const u16,
        base: u64,
        context: *mut c_void,
    ) -> i32 {
        if name.is_null() || context.is_null() {
            return 1;
        }
        let mut len = 0usize;
        while len < 512 && *name.add(len) != 0 {
            len += 1;
        }
        let raw = String::from_utf16_lossy(std::slice::from_raw_parts(name, len));
        let short = raw.rsplit(['\\', '/']).next().unwrap_or(&raw).to_string();
        let map = &mut *(context as *mut HashMap<u64, String>);
        map.insert(base, short);
        1
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn symbol_info_header_is_88_bytes() {
            // SizeOfStruct 写错时 dbghelp 静默返回 0，符号永远不会出现——这条锁死布局。
            assert_eq!(std::mem::size_of::<SymbolInfoW>(), 88);
        }

        #[test]
        fn address_and_stack_frame_layout_matches_dbghelp() {
            assert_eq!(std::mem::size_of::<Address64>(), 16);
            assert_eq!(std::mem::size_of::<KdHelp64>(), 120);
            // StackWalk64 就地写这个结构；布局短一截就是踩内存，长一截就是读错帧。
            assert_eq!(std::mem::size_of::<StackFrame64>(), 272);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sample_schedule_runs_fast_then_slow_then_stops() {
        assert_eq!(next_sample_delay(0), Some(FAST_INTERVAL));
        assert_eq!(next_sample_delay(FAST_SAMPLES - 1), Some(FAST_INTERVAL));
        assert_eq!(next_sample_delay(FAST_SAMPLES), Some(SLOW_INTERVAL));
        assert_eq!(
            next_sample_delay(FAST_SAMPLES + SLOW_SAMPLES - 1),
            Some(SLOW_INTERVAL)
        );
        assert_eq!(next_sample_delay(FAST_SAMPLES + SLOW_SAMPLES), None);
        assert_eq!(next_sample_delay(usize::MAX), None);
    }

    #[test]
    fn log_quota_trips_once_and_then_stops() {
        let mut quota = LogQuota::new();
        assert!(!quota.charge(LOG_BYTES_BUDGET / 2));
        assert!(!quota.exhausted());
        assert!(quota.charge(LOG_BYTES_BUDGET / 2 + 1));
        assert!(quota.exhausted());
        assert_eq!(quota.used(), LOG_BYTES_BUDGET + 1);
        // 耗尽后不再记账，也不会重复触发耗尽行。
        assert!(!quota.charge(1024));
        assert_eq!(quota.used(), LOG_BYTES_BUDGET + 1);
        quota.count_stack();
        quota.count_episode();
        assert_eq!(quota.stacks(), 1);
        assert_eq!(quota.episodes(), 1);
    }

    #[test]
    fn selftest_triggers_on_non_empty_non_zero_env() {
        assert!(!selftest_requested(None));
        assert!(!selftest_requested(Some("")));
        assert!(!selftest_requested(Some("0")));
        assert!(selftest_requested(Some("1")));
        assert!(selftest_requested(Some("true")));
    }

    #[test]
    fn frame_text_keeps_module_offset_even_without_symbols() {
        assert_eq!(format_frame("pure.exe", 0x1a2b, None), "pure.exe+0x1a2b");
    }

    #[test]
    fn frame_text_appends_symbol_when_present() {
        assert_eq!(
            format_frame("user32.dll", 0x6f2a, Some("NtUserMessageCall")),
            "user32.dll+0x6f2a (NtUserMessageCall)"
        );
    }

    #[test]
    fn frame_text_ignores_empty_symbol() {
        assert_eq!(format_frame("ntdll.dll", 0x10, Some("")), "ntdll.dll+0x10");
    }
}
