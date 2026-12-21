// DhcCpuGuard — DSH 后台避让器（2026-12-20）
// 编译：tools/build-cpu-guard.ps1（Windows 自带 .NET Framework csc，无需 SDK）。
// 设计：只在 DSH 不在前台、且确有其他负载时，把 DSH 进程树放到当前最空的物理核；
//       DSH 回前台或他人负载消失就恢复原亲和性。每次采样重新选，不永久记上次的核。
// 安全：目标只限 --root 的子孙；启动于其子孙的普通命令继承亲和性；注释只入内存/标准输出。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;

static class DhcCpuGuard
{
    const uint PROCESS_SET_QUERY = 0x0200 | 0x0400 | 0x1000; // SET_INFORMATION | QUERY_INFORMATION | QUERY_LIMITED
    const uint SYNCHRONIZE = 0x00100000;
    const uint TH32CS_SNAPPROCESS = 0x00000002;
    const int ERROR_INSUFFICIENT_BUFFER = 122;
    const int SystemProcessorPerformanceInformation = 8;
    const int RelationProcessorCore = 0;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct PROCESSENTRY32
    {
        public uint dwSize; public uint cntUsage; public uint th32ProcessID; public IntPtr th32DefaultHeapID;
        public uint th32ModuleID; public uint cntThreads; public uint th32ParentProcessID; public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESSOR_PERFORMANCE_INFORMATION
    {
        // x64 实测返回 48 字节/核：5×LARGE_INTEGER + 2×ULONG（没有 AvailableTime 字段）。
        public long IdleTime; public long KernelTime; public long UserTime; public long DpcTime; public long InterruptTime;
        public uint DpcCount; public uint Reserved;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct SYSTEM_LOGICAL_PROCESSOR_INFORMATION
    {
        public UIntPtr ProcessorMask;
        public int Relationship;
        public ulong Union0;
        public ulong Union1;
    }

    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetProcessAffinityMask(IntPtr h, UIntPtr mask);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetProcessAffinityMask(IntPtr h, out UIntPtr processMask, out UIntPtr systemMask);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool Process32FirstW(IntPtr snap, ref PROCESSENTRY32 entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool Process32NextW(IntPtr snap, ref PROCESSENTRY32 entry);
    [DllImport("kernel32.dll")] static extern bool GetLogicalProcessorInformation(IntPtr buffer, ref uint length);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetLogicalProcessorInformationEx(int relationship, IntPtr buffer, ref uint length);
    [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int cls, IntPtr buffer, int length, out int returned);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("kernel32.dll")] static extern uint GetCurrentProcessId();
    static int dbgStatus = 0, dbgReturned = 0, dbgSize = 0;

    class Topology
    {
        public int Logical;
        public List<ulong> Cores = new List<ulong>();
    }

    static Topology ReadTopology()
    {
        var topo = new Topology();
        uint len = 0;
        GetLogicalProcessorInformation(IntPtr.Zero, ref len);
        int err = Marshal.GetLastWin32Error();
        if (len > 0)
        {
            IntPtr p = Marshal.AllocHGlobal((int)len);
            try
            {
                if (GetLogicalProcessorInformation(p, ref len))
                {
                    int size = Marshal.SizeOf(typeof(SYSTEM_LOGICAL_PROCESSOR_INFORMATION));
                    int count = (int)len / size;
                    for (int i = 0; i < count; i++)
                    {
                        IntPtr q = new IntPtr(p.ToInt64() + (long)i * size);
                        var e = (SYSTEM_LOGICAL_PROCESSOR_INFORMATION)Marshal.PtrToStructure(q, typeof(SYSTEM_LOGICAL_PROCESSOR_INFORMATION));
                        if (e.Relationship == RelationProcessorCore)
                        {
                            ulong m = e.ProcessorMask.ToUInt64();
                            if (m != 0) topo.Cores.Add(m);
                        }
                    }
                }
            }
            finally { Marshal.FreeHGlobal(p); }
        }
        if (topo.Cores.Count == 0)
        {
            // 极端兜底：不假装知道 SMT 映射；逻辑核各自当一核仍比乱配物理核安全。
            for (int i = 0; i < Environment.ProcessorCount; i++) topo.Cores.Add(1UL << i);
        }
        ulong all = 0;
        foreach (ulong c in topo.Cores) all |= c;
        topo.Logical = Environment.ProcessorCount;
        if (topo.Logical > 0 && topo.Logical < 64)
        {
            // 拓扑报告可能少于当前进程可用集；只保留可用逻辑核，别把不可用的核算作空核。
            UIntPtr pm, sm;
            IntPtr h = OpenProcess(PROCESS_SET_QUERY, false, Process.GetCurrentProcess().Id);
            ulong allowed = 0;
            if (h != IntPtr.Zero)
            {
                try { if (GetProcessAffinityMask(h, out pm, out sm)) allowed = pm.ToUInt64(); } finally { CloseHandle(h); }
            }
            if (allowed != 0)
            {
                topo.Cores = topo.Cores.Select(m => m & allowed).Where(m => m != 0).ToList();
                topo.Logical = BitCount(allowed);
            }
        }
        return topo;
    }

    static int BitCount(ulong v) { int n = 0; while (v != 0) { n += (int)(v & 1); v >>= 1; } return n; }
    static string Hex(ulong v) { return "0x" + v.ToString("x", CultureInfo.InvariantCulture); }
    static string Num(double v) { return v.ToString("0.###", CultureInfo.InvariantCulture); }
    static void Emit(string s) { Console.WriteLine(DateTime.Now.ToString("o", CultureInfo.InvariantCulture) + " " + s); Console.Out.Flush(); }

    static Dictionary<int, int> ProcessTable(out Dictionary<int, string> names)
    {
        var map = new Dictionary<int, int>();
        names = new Dictionary<int, string>();
        IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return map;
        try
        {
            var e = new PROCESSENTRY32(); e.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
            if (Process32FirstW(snap, ref e))
            {
                do { map[(int)e.th32ProcessID] = (int)e.th32ParentProcessID; names[(int)e.th32ProcessID] = e.szExeFile ?? ""; }
                while (Process32NextW(snap, ref e));
            }
        }
        finally { CloseHandle(snap); }
        return map;
    }

    static bool IsUnder(int pid, int root, Dictionary<int, int> parents)
    {
        int p = pid;
        for (int i = 0; i < 64 && p > 0; i++)
        {
            if (p == root) return true;
            int up;
            if (!parents.TryGetValue(p, out up) || up == p) break;
            p = up;
        }
        return false;
    }

    static List<int> Targets(int root, Dictionary<int, int> parents, Dictionary<int, string> names)
    {
        var list = new List<int>();
        foreach (int pid in parents.Keys)
            if (IsUnder(pid, root, parents)) list.Add(pid);
        list.Sort();
        return list;
    }

    static bool SetMask(int pid, ulong mask)
    {
        IntPtr h = OpenProcess(PROCESS_SET_QUERY, false, pid);
        if (h == IntPtr.Zero) return false;
        try { return SetProcessAffinityMask(h, new UIntPtr(mask)); }
        finally { CloseHandle(h); }
    }

    // 上一实例若被强杀，Node 拉起的替代者会继承父进程当时被收窄的亲和性。若直接按当前可用集
    // 建拓扑，它会把“只剩2个逻辑核”误当整台机器，从此永远恢复不到全核（2026-12-20 实机踩中）。
    // 所以辅助程序在当前进程里先把自己的亲和性恢复到系统允许集，再读取整机拓扑；根进程的基线
    // 仍从 GetProcessAffinityMask 的 systemMask 取，随后第一拍会把收窄的旧树放开。
    static void RestoreOwnSystemAffinity()
    {
        IntPtr h = OpenProcess(PROCESS_SET_QUERY, false, (int)GetCurrentProcessId());
        if (h == IntPtr.Zero) return;
        try
        {
            UIntPtr pm, sm;
            if (GetProcessAffinityMask(h, out pm, out sm) && pm != sm) SetProcessAffinityMask(h, sm);
        }
        finally { CloseHandle(h); }
    }

    static ulong GetMask(int pid)
    {
        IntPtr h = OpenProcess(PROCESS_SET_QUERY, false, pid);
        if (h == IntPtr.Zero) return 0;
        try
        {
            UIntPtr p, s;
            if (!GetProcessAffinityMask(h, out p, out s)) return 0;
            return p.ToUInt64();
        }
        finally { CloseHandle(h); }
    }

    static bool ReadCpuTimes(out long[] idle, out long[] total)
    {
        int n = Environment.ProcessorCount;
        idle = new long[n]; total = new long[n];
        int size = Marshal.SizeOf(typeof(PROCESSOR_PERFORMANCE_INFORMATION));
        int bytes = checked(size * n);
        IntPtr buf = Marshal.AllocHGlobal(bytes);
        try
        {
            int returned;
            dbgSize = size;
            int st = NtQuerySystemInformation(SystemProcessorPerformanceInformation, buf, bytes, out returned);
            dbgStatus = st; dbgReturned = returned;
            if (st != 0) return false;
            int got = Math.Min(n, returned / size);
            if (got < n) return false;
            for (int i = 0; i < n; i++)
            {
                var p = (PROCESSOR_PERFORMANCE_INFORMATION)Marshal.PtrToStructure(
                    new IntPtr(buf.ToInt64() + (long)i * size), typeof(PROCESSOR_PERFORMANCE_INFORMATION));
                idle[i] = p.IdleTime; total[i] = p.KernelTime + p.UserTime;
            }
            return true;
        }
        finally { Marshal.FreeHGlobal(buf); }
    }

    static Dictionary<int, double> ReadProcessCpu(IEnumerable<int> pids)
    {
        var d = new Dictionary<int, double>();
        foreach (int pid in pids)
        {
            try { using (var p = Process.GetProcessById(pid)) d[pid] = p.TotalProcessorTime.TotalSeconds; }
            catch { }
        }
        return d;
    }

    static uint ForegroundPid()
    {
        IntPtr h = GetForegroundWindow();
        uint pid = 0;
        if (h != IntPtr.Zero) GetWindowThreadProcessId(h, out pid);
        return pid;
    }

    // 回归/诊断短暂暂停：同用户临时目录里存在未过期的截止毫秒数时，立即恢复全核并保持。
    // 没有文件、内容非法、读取失败或已过期都当作“不暂停”（fail-open）；崩溃遗留最多到截止时间。
    static bool PauseRequested(string file)
    {
        if (string.IsNullOrEmpty(file)) return false;
        try
        {
            if (!System.IO.File.Exists(file)) return false;
            long until;
            if (!long.TryParse(System.IO.File.ReadAllText(file).Trim(), out until)) return false;
            double now = (DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
            return until > now;
        }
        catch { return false; }
    }

    static bool ArgBool(string[] args, string key)
    {
        for (int i = 0; i < args.Length; i++) if (args[i] == key) return true;
        return false;
    }

    static string Arg(string[] args, string key, string fallback)
    {
        for (int i = 0; i + 1 < args.Length; i++) if (args[i] == key) return args[i + 1];
        return fallback;
    }

    static int ArgInt(string[] args, string key, int fallback)
    {
        int v; return int.TryParse(Arg(args, key, ""), out v) ? v : fallback;
    }

    static int Main(string[] args)
    {
        try
        {
            if (ArgBool(args, "--version")) { Console.WriteLine("dhc-cpu-guard 1"); return 0; }
            if (ArgBool(args, "--foreground")) { Console.WriteLine(ForegroundPid().ToString(CultureInfo.InvariantCulture)); return 0; }
            if (ArgBool(args, "--burn-worker"))
            {
                // 只给回归造“外人占着某些核”的受控负载；不写文件、不连网络。
                int ms = Math.Max(10, Math.Min(30000, ArgInt(args, "--ms", 3000)));
                ulong bm;
                if (!ulong.TryParse(Arg(args, "--mask", "1"), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out bm) || bm == 0) return 2;
                if (!SetMask((int)GetCurrentProcessId(), bm)) return 3;
                var sw = Stopwatch.StartNew();
                double sink = 0;
                while (sw.ElapsedMilliseconds < ms) { for (int k = 0; k < 20000; k++) sink += Math.Sqrt(k + sw.ElapsedMilliseconds); }
                if (sink < 0) Console.WriteLine(sink); // 防优化消除循环；正常永不打印
                return 0;
            }
            if (ArgBool(args, "--inspect"))
            {
                int pid = ArgInt(args, "--inspect", 0);
                Console.WriteLine("pid=" + pid + " affinity=" + Hex(GetMask(pid)));
                return GetMask(pid) == 0 ? 3 : 0;
            }
            RestoreOwnSystemAffinity();
            var topo = ReadTopology();
            if (ArgBool(args, "--topology"))
            {
                Console.WriteLine("logical=" + topo.Logical + " physical=" + topo.Cores.Count + " groups=" + string.Join(",", topo.Cores.Select(Hex).ToArray()));
                return 0;
            }
            if (ArgBool(args, "--sample"))
            {
                long[] i1, t1, i2, t2;
                if (!ReadCpuTimes(out i1, out t1)) { Console.WriteLine("ntquery-failed status=" + dbgStatus + " returned=" + dbgReturned + " size=" + dbgSize); return 4; }
                System.Threading.Thread.Sleep(250);
                if (!ReadCpuTimes(out i2, out t2)) { Console.WriteLine("ntquery-failed"); return 4; }
                var vals = new List<string>();
                for (int i = 0; i < i1.Length; i++)
                {
                    long dt = t2[i] - t1[i], di = i2[i] - i1[i];
                    vals.Add(dt > 0 ? Num(Math.Max(0, Math.Min(1, 1.0 - (double)di / dt))) : "0");
                }
                Console.WriteLine("logical=" + topo.Logical + " physical=" + topo.Cores.Count + " busy=" + string.Join(",", vals.ToArray()));
                return 0;
            }

            int root = ArgInt(args, "--root", 0);
            int anchor = ArgInt(args, "--anchor", 0);
            int interval = Math.Max(100, ArgInt(args, "--interval", 400));
            int maxTicks = ArgInt(args, "--max-ticks", 0);
            int warmTicks = Math.Max(1, ArgInt(args, "--warm-ticks", 1));
            int force = ArgInt(args, "--force", 0); // 只供测试：1=强制按后台；0=真实前台
            // 2026-12-20 实机复核发现：低阈值+逐拍取值会在外部负载抖动时每几百毫秒 select/restore。
            // 外部占用先做 EWMA 平滑，进入/离开/换核各要连续若干拍；离开时多等几拍，宁可暂留在
            // 已经空闲的核上，也不要在两次负载之间反复改整棵进程树的亲和性。
            double alpha = Math.Min(1.0, Math.Max(0.05, ArgInt(args, "--ewma-permille", 300) / 1000.0));
            int enterNeed = Math.Max(1, ArgInt(args, "--enter-ticks", 2));
            int leaveNeed = Math.Max(2, ArgInt(args, "--leave-ticks", 8));
            int moveNeed = Math.Max(2, ArgInt(args, "--move-ticks", 4));
            string pauseFile = Arg(args, "--pause-file", System.IO.Path.Combine(System.IO.Path.GetTempPath(), "dhc-cpu-governor-pause.json"));
            if (root <= 0) { Console.Error.WriteLine("missing --root"); return 2; }
            IntPtr ah = anchor > 0 ? OpenProcess(SYNCHRONIZE, false, anchor) : IntPtr.Zero;
            ulong baseline = 0;
            IntPtr rh = OpenProcess(PROCESS_SET_QUERY, false, root);
            if (rh != IntPtr.Zero)
            {
                try
                {
                    UIntPtr rootNow, systemAllowed;
                    // 用系统允许集做恢复基线；即使上一实例曾被强杀留下子集，也能恢复全核，不会把旧限制继承下来。
                    if (GetProcessAffinityMask(rh, out rootNow, out systemAllowed)) baseline = systemAllowed.ToUInt64();
                }
                finally { CloseHandle(rh); }
            }
            if (baseline == 0) { Console.Error.WriteLine("cannot query root affinity pid=" + root); return 3; }
            // 排除不属于当前逻辑核的位（极小概率系统亲和性受限）。
            ulong allMask = topo.Cores.Aggregate(0UL, (a, b) => a | b);
            baseline &= allMask;
            if (baseline == 0) { Console.Error.WriteLine("empty baseline mask"); return 3; }
            bool restored = true;
            ulong applied = baseline;
            List<int> lastTargets = new List<int>();
            Dictionary<int, double> prevCpu = new Dictionary<int, double>();
            int self = (int)GetCurrentProcessId();
            int lastLogMask = -1;
            bool haveSmooth = false;
            double[] smooth = new double[topo.Logical];
            int enterCount = 0, leaveCount = 0, hotCount = 0, cooldown = 0, lastFailed = 0;
            Emit("event=started anchor=" + anchor + " root=" + root + " logical=" + topo.Logical + " physical=" + topo.Cores.Count
                + " baseline=" + Hex(baseline) + " intervalMs=" + interval + " self=" + self
                + " ewmaAlpha=" + Num(alpha) + " enterTicks=" + enterNeed + " leaveTicks=" + leaveNeed + " moveTicks=" + moveNeed);
            try
            {
                for (int tick = 1; maxTicks <= 0 || tick <= maxTicks; tick++)
                {
                    long[] i1, t1, i2, t2;
                    if (!ReadCpuTimes(out i1, out t1)) { Emit("event=error code=ntquery1"); continue; }
                    Dictionary<int, string> names;
                    var parents = ProcessTable(out names);
                    if (!parents.ContainsKey(root))
                    {
                        if (ArgBool(args, "--once-visibility")) Emit("event=root-missing root=" + root);
                        break;
                    }
                    List<int> targets = Targets(root, parents, names);
                    Dictionary<int, double> nowCpu = ReadProcessCpu(targets);
                    uint w = 0x00000102;
                    if (ah != IntPtr.Zero) w = WaitForSingleObject(ah, (uint)interval);
                    else System.Threading.Thread.Sleep(interval);
                    if (ah != IntPtr.Zero && w != 0x00000102) break; // WAIT_OBJECT_0=anchor 已退出；其他失败也退出并恢复
                    if (!ReadCpuTimes(out i2, out t2)) { Emit("event=error code=ntquery2"); continue; }
                    double elapsed = interval / 1000.0;
                    bool paused = PauseRequested(pauseFile);
                    double[] loads = new double[topo.Logical];
                    for (int i = 0; i < topo.Logical; i++)
                    {
                        long dt = t2[i] - t1[i], di = i2[i] - i1[i];
                        loads[i] = dt > 0 ? Math.Min(1.0, Math.Max(0.0, 1.0 - (double)di / dt)) : 0;
                    }
                    bool sampleValid = prevCpu.Count > 0; // 第一拍只有当前值、没有进程 CPU 基线，先不判断占用
                    double dshCores = 0;
                    foreach (var kv in nowCpu)
                    {
                        if (kv.Key == self) continue; // 观测器自身的开销不是 DSH 作业，不参与扣除
                        double before;
                        if (prevCpu.TryGetValue(kv.Key, out before)) dshCores += Math.Max(0, kv.Value - before);
                    }
                    dshCores = Math.Max(0, Math.Min(topo.Logical, dshCores / elapsed));
                    prevCpu = nowCpu;
                    // 从总占用中扣除 DSH 自己的用量：优先扣在观测到占用最高的逻辑核上（单线程热点不再被误判为外人）。
                    double[] adjusted = (double[])loads.Clone();
                    double remain = dshCores;
                    // 已限到某些核后，DSH 自己的账只从这些核上扣；非选中核上的负载全是外人的。
                    var ownIdx = Enumerable.Range(0, topo.Logical)
                        .Where(k => applied == baseline || (applied & (1UL << k)) != 0)
                        .OrderByDescending(k => loads[k]).ToArray();
                    foreach (int idx in ownIdx)
                    {
                        if (remain <= 0.0001) break;
                        if (adjusted[idx] <= 0) continue;
                        double take = Math.Min(remain, adjusted[idx]);
                        adjusted[idx] -= take; remain -= take;
                    }
                    // adjusted 是“扣掉自己以后、其他程序造成的逻辑核占用”。平滑它，不把瞬时调度抖动当持续争用。
                    // 没有进程 CPU 基线的第一拍不能扣自己，整拍不纳入平滑，避免把 DSH 启动/推理误当外人。
                    if (sampleValid && !paused)
                    {
                        for (int i = 0; i < topo.Logical; i++)
                        {
                            double v = Math.Max(0, Math.Min(1, adjusted[i]));
                            smooth[i] = haveSmooth ? smooth[i] * (1.0 - alpha) + v * alpha : v;
                        }
                        haveSmooth = true;
                    }
                    if (paused) { haveSmooth = false; Array.Clear(smooth, 0, smooth.Length); }
                    var smoothCore = new List<double>();
                    foreach (ulong cm in topo.Cores)
                    {
                        double mx = 0;
                        for (int j = 0; j < topo.Logical; j++) if ((cm & (1UL << j)) != 0) mx = Math.Max(mx, smooth[j]);
                        smoothCore.Add(mx);
                    }
                    bool fgDsh = false;
                    uint fg = ForegroundPid();
                    if (force == 0) fgDsh = fg != 0 && IsUnder((int)fg, root, parents);
                    bool eligible = force == 1 || tick > warmTicks;
                    ulong target = applied;
                    string reason = "warming-up";
                    var coreLoads = new List<double>();
                    foreach (ulong cm in topo.Cores)
                    {
                        double mx = 0;
                        for (int j = 0; j < topo.Logical; j++) if ((cm & (1UL << j)) != 0) mx = Math.Max(mx, adjusted[j]);
                        coreLoads.Add(mx);
                    }
                    if (paused)
                    {
                        reason = "paused"; target = baseline; enterCount = 0; hotCount = 0; leaveCount = 0; cooldown = 0;
                    }
                    else if (fgDsh)
                    {
                        reason = "foreground"; target = baseline; enterCount = 0; hotCount = 0; leaveCount = 0; cooldown = 0;
                    }
                    else if (eligible)
                    {
                        double maxSmooth = smoothCore.Count > 0 ? smoothCore.Max() : 0;
                        double sumSmooth = smooth.Sum();
                        bool sustained = maxSmooth >= 0.35 && sumSmooth >= 0.25;
                        if (applied == baseline)
                        {
                            // 宽基线：持续看到别人的负载才收拢；单拍尖峰只观察。
                            // 刚从子集恢复后先冷却几拍：阈值附近来回波动时，不能刚放开又立刻收拢。
                            if (cooldown > 0) { cooldown--; enterCount = 0; reason = "cooldown"; }
                            else if (sustained) enterCount++; else enterCount = 0;
                            if (cooldown == 0 && sustained && enterCount >= enterNeed)
                            {
                                ulong picked = PickIdleCores(smoothCore, topo.Cores);
                                if (picked != baseline && picked != 0) { target = picked; reason = "contention"; }
                                else reason = "no-idle-subset";
                                enterCount = 0; hotCount = 0; leaveCount = 0;
                            }
                            else if (cooldown > 0) { /* 冷却原因已记，保持宽基线 */ }
                            else reason = sustained ? "confirming-contention" : "watching";
                        }
                        else
                        {
                            // 已收拢：外部争用确实退去也要连续 calm 足够多拍才放回全核；短暂回落不放开。
                            leaveCount = sustained ? 0 : leaveCount + 1;
                            double currentSmoothMax = -1;
                            for (int c = 0; c < topo.Cores.Count; c++)
                                if ((topo.Cores[c] & ~applied) == 0) currentSmoothMax = Math.Max(currentSmoothMax, smoothCore[c]);
                            if (leaveCount >= leaveNeed)
                            {
                                target = baseline; reason = "no-contention";
                                enterCount = 0; hotCount = 0; leaveCount = 0;
                                cooldown = leaveNeed;
                            }
                            else if (currentSmoothMax >= 0 && currentSmoothMax <= 0.35)
                            {
                                // 选中的核仍然闲：只要全局还有别人抢 CPU，就留在这里，不因别处抖动搬家。
                                target = applied; reason = "keep-current-idle"; hotCount = 0;
                            }
                            else
                            {
                                // 自己所在的核被别人占了：也要连续几拍才搬，不在两边来回弹。
                                hotCount++;
                                if (hotCount >= moveNeed)
                                {
                                    ulong picked = PickIdleCores(smoothCore, topo.Cores);
                                    hotCount = 0;
                                    if (picked != applied && picked != baseline && picked != 0) { target = picked; reason = "reselect"; }
                                    else { target = applied; reason = "keep-current-busy"; }
                                }
                                else reason = "confirming-move";
                            }
                        }
                    }
                    bool announce = target != applied || tick == warmTicks + 1;
                    // 上一拍有子进程没设置成功（常见于正退出或瞬间拒绝访问）：下一拍重试整树，
                    // 不能因为目标掩码没变就永远跳过它。新子进程通常继承已限父进程的掩码。
                    if (announce || lastFailed > 0)
                    {
                        int ok = 0, fail = 0;
                        foreach (int pid in targets)
                        {
                            if (pid == self) continue;
                            if (SetMask(pid, target)) ok++; else fail++;
                        }
                        applied = target;
                        lastFailed = fail;
                        if (announce)
                        {
                            bool rootApplied = (GetMask(root) & ~target) == 0 && GetMask(root) != 0;
                            // 也把“只限制了部分进程”的情况写出来，不能只报 ok 就宣称整树生效。
                            Emit("event=" + (target == baseline ? "restore" : "select") + " tick=" + tick + " reason=" + reason
                                + " fgPid=" + fg + " fgDsh=" + (fgDsh ? 1 : 0) + " dshCores=" + Num(dshCores)
                                + " loads=" + string.Join(",", loads.Select(v => Num(v)).ToArray())
                                + " adjusted=" + string.Join(",", adjusted.Select(v => Num(v)).ToArray())
                                + " ext=" + string.Join(",", smoothCore.Select(v => Num(v)).ToArray())
                                + " mask=" + Hex(target) + " ok=" + ok + " failed=" + fail + " rootApplied=" + (rootApplied ? 1 : 0)
                                + (storeReason(reason, loads, adjusted, coreLoads)));
                            lastLogMask = (int)(target & 0xffffffff);
                        }
                    }
                    if (!announce && (tick == warmTicks || tick % 25 == 1))
                    {
                        Emit("event=hold tick=" + tick + " reason=" + reason + " mask=" + Hex(applied)
                            + " dshCores=" + Num(dshCores) + " failed=" + lastFailed
                            + " ext=" + string.Join(",", smoothCore.Select(v => Num(v)).ToArray()));
                    }
                    lastTargets = targets;
                }
            }
            finally
            {
                // 无论哪个 tick 退出，只要有足够时间执行 finally，就恢复 baseline。
                Dictionary<int, string> names2;
                var parents2 = ProcessTable(out names2);
                var nowTargets = parents2.ContainsKey(root) ? Targets(root, parents2, names2) : lastTargets;
                int ok = 0;
                foreach (int pid in nowTargets) { if (pid != self && SetMask(pid, baseline)) ok++; }
                restored = GetMask(root) == baseline;
                Emit("event=restored ok=" + ok + " rootBaseline=" + (restored ? 1 : 0));
                if (ah != IntPtr.Zero) CloseHandle(ah);
            }
            return restored ? 0 : 5;
        }
        catch (Exception ex)
        {
            Emit("event=fatal error=" + ex.GetType().Name + " msg=" + (ex.Message ?? "").Replace(' ', '_'));
            return 1;
        }
    }

    // 用平滑后的外部占用选物理核；<=20% 视为相对空闲。若全机都忙，只占相对最空的一个物理核，
    // 不把 DSH 摊到所有忙核上。返回物理核组的并集（同核超线程兄弟始终一起选）。
    static ulong PickIdleCores(List<double> smoothCore, List<ulong> cores)
    {
        var candidates = new List<int>();
        for (int c = 0; c < cores.Count; c++) if (smoothCore[c] <= 0.20) candidates.Add(c);
        candidates = candidates.OrderBy(c => smoothCore[c]).ThenBy(c => c).ToList();
        if (candidates.Count == 0 && cores.Count > 0)
            candidates.Add(Enumerable.Range(0, cores.Count).OrderBy(c => smoothCore[c]).ThenBy(c => c).First());
        ulong picked = 0;
        foreach (int c in candidates) picked |= cores[c];
        return picked;
    }

    // 诊断字段：候选核结论/核心负载，只写短 token，便于测试与排障。
    static string storeReason(string reason, double[] loads, double[] adjusted, List<double> coreLoads)
    {
        return " coreLoads=" + string.Join(",", coreLoads.Select(v => Num(v)).ToArray()) + " state=" + reason;
    }
}
