// DhcProcessKeeper — 让 DSH 的后台/托盘 renderer 不被 Windows 降成“可有可无”（2026-12-22）
// 编译：tools/build-process-keeper.ps1（Windows 自带 .NET Framework csc，无需 SDK）。
// 为什么：Electron 藏到托盘后 Chromium 会把 renderer 设为 IDLE_PRIORITY_CLASS 并打开
//        PROCESS_POWER_THROTTLING_EXECUTION_SPEED（EcoQoS）。实测本机 renderer 在后台
//        正是 Idle + state=1；切回前台时恢复优先级/调度、解冻页面会产生数秒卡顿。
// 做法：只在 DSH 主进程树里找 DeepSeek Harness.exe，把被降到 Idle/BelowNormal 的进程
//        提回 Normal，并清掉 EcoQoS 的 EXECUTION_SPEED 位（不动 GPU 的 AboveNormal，不动亲和性）。
// 失败一律放行：拿不到权限就跳过该 pid；绝不影响正常对话。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

static class DhcProcessKeeper
{
    const uint PROCESS_QUERY_LIMITED = 0x1000;
    const uint PROCESS_SET_INFORMATION = 0x0200;
    const uint PROCESS_ACCESS = PROCESS_QUERY_LIMITED | PROCESS_SET_INFORMATION;
    const uint TH32CS_SNAPPROCESS = 0x00000002;
    const uint IDLE_PRIORITY_CLASS = 0x00000040;
    const uint BELOW_NORMAL_PRIORITY_CLASS = 0x00004000;
    const uint NORMAL_PRIORITY_CLASS = 0x00000020;
    const int ProcessPowerThrottling = 4;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct PROCESSENTRY32
    {
        public uint dwSize; public uint cntUsage; public uint th32ProcessID; public IntPtr th32DefaultHeapID;
        public uint th32ModuleID; public uint cntThreads; public uint th32ParentProcessID; public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct POWER_THROTTLING_STATE
    {
        public uint Version; public uint ControlMask; public uint StateMask;
    }

    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint GetPriorityClass(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetPriorityClass(IntPtr h, uint priorityClass);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetProcessInformation(IntPtr h, int infoClass, ref POWER_THROTTLING_STATE info, int size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetProcessInformation(IntPtr h, int infoClass, ref POWER_THROTTLING_STATE info, int size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool Process32FirstW(IntPtr snap, ref PROCESSENTRY32 entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool Process32NextW(IntPtr snap, ref PROCESSENTRY32 entry);

    static bool Alive(int pid)
    {
        if (pid <= 0) return false;
        try { using (var p = Process.GetProcessById(pid)) return !p.HasExited; } catch { return false; }
    }

    static void Collect(uint root, out Dictionary<uint, uint> parents, out List<uint> order)
    {
        parents = new Dictionary<uint, uint>();
        order = new List<uint>();
        IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return;
        try
        {
            var e = new PROCESSENTRY32();
            e.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
            if (!Process32FirstW(snap, ref e)) return;
            do { parents[e.th32ProcessID] = e.th32ParentProcessID; } while (Process32NextW(snap, ref e));
        }
        finally { CloseHandle(snap); }
        var children = new Dictionary<uint, List<uint>>();
        foreach (var kv in parents)
        {
            List<uint> list;
            if (!children.TryGetValue(kv.Value, out list)) { list = new List<uint>(); children[kv.Value] = list; }
            list.Add(kv.Key);
        }
        var queue = new Queue<uint>();
        var seen = new HashSet<uint>();
        queue.Enqueue(root);
        while (queue.Count > 0)
        {
            var pid = queue.Dequeue();
            if (!seen.Add(pid)) continue;
            order.Add(pid);
            List<uint> list;
            if (children.TryGetValue(pid, out list)) foreach (var child in list) queue.Enqueue(child);
        }
    }

    static bool IsDshProcess(uint pid, out string name)
    {
        name = "";
        try
        {
            using (var p = Process.GetProcessById((int)pid))
            {
                name = p.ProcessName ?? "";
                return name.IndexOf("DeepSeek Harness", StringComparison.OrdinalIgnoreCase) >= 0;
            }
        }
        catch { return false; }
    }

    static string PriName(uint pri)
    {
        if (pri == IDLE_PRIORITY_CLASS) return "idle";
        if (pri == BELOW_NORMAL_PRIORITY_CLASS) return "below-normal";
        if (pri == NORMAL_PRIORITY_CLASS) return "normal";
        return "0x" + pri.ToString("x");
    }

    static int Main(string[] args)
    {
        int root = 0, anchor = 0, interval = 1200;
        bool once = false, dryRun = false;
        for (int i = 0; i < args.Length; i++)
        {
            var a = args[i];
            if (a == "--root" && i + 1 < args.Length) root = int.Parse(args[++i]);
            else if (a == "--anchor" && i + 1 < args.Length) anchor = int.Parse(args[++i]);
            else if (a == "--interval" && i + 1 < args.Length) interval = Math.Max(250, int.Parse(args[++i]));
            else if (a == "--once") once = true;
            else if (a == "--dry-run") dryRun = true;
        }
        if (root <= 0) root = Process.GetCurrentProcess().Id;
        if (anchor <= 0) anchor = root;
        if (interval < 250) interval = 250;
        Console.WriteLine("event=start root=" + root + " anchor=" + anchor + " intervalMs=" + interval + " dryRun=" + (dryRun ? 1 : 0));
        Console.Out.Flush();
        var lastChange = new Dictionary<uint, string>();
        while (true)
        {
            if (!Alive(anchor) || (root != anchor && !Alive(root)))
            {
                Console.WriteLine("event=exit reason=anchor-gone anchor=" + anchor);
                Console.Out.Flush();
                return 0;
            }
            Dictionary<uint, uint> parents;
            List<uint> order;
            Collect((uint)root, out parents, out order);
            foreach (var pid in order)
            {
                string name;
                if (!IsDshProcess(pid, out name)) continue;
                IntPtr h = OpenProcess(PROCESS_ACCESS, false, (int)pid);
                if (h == IntPtr.Zero)
                {
                    if (dryRun) Console.WriteLine("pid=" + pid + " openfail=" + Marshal.GetLastWin32Error());
                    continue;
                }
                try
                {
                    uint pri = GetPriorityClass(h);
                    var state = new POWER_THROTTLING_STATE();
                    state.Version = 1;
                    bool hasPower = GetProcessInformation(h, ProcessPowerThrottling, ref state, Marshal.SizeOf(typeof(POWER_THROTTLING_STATE)));
                    if (dryRun)
                    {
                        Console.WriteLine("pid=" + pid + " name=" + name.Replace(" ", "_") + " pri=" + PriName(pri) +
                            " control=0x" + state.ControlMask.ToString("x") + " state=0x" + state.StateMask.ToString("x"));
                        continue;
                    }
                    bool changed = false;
                    uint oldPri = pri;
                    if (pri == IDLE_PRIORITY_CLASS || pri == BELOW_NORMAL_PRIORITY_CLASS)
                    {
                        if (SetPriorityClass(h, NORMAL_PRIORITY_CLASS)) { pri = NORMAL_PRIORITY_CLASS; changed = true; }
                    }
                    bool hadEco = hasPower && (state.ControlMask & 1u) != 0 && (state.StateMask & 1u) != 0;
                    if (hadEco)
                    {
                        state.StateMask &= ~1u;
                        if (SetProcessInformation(h, ProcessPowerThrottling, ref state, Marshal.SizeOf(typeof(POWER_THROTTLING_STATE)))) changed = true;
                    }
                    if (changed)
                    {
                        var key = PriName(oldPri) + "|" + (hadEco ? "ecoqos" : "no-eco");
                        Console.WriteLine("event=unthrottle pid=" + pid + " name=" + name.Replace(" ", "_") +
                            " pri=" + PriName(oldPri) + "->" + PriName(pri) + " ecoqos=" + (hadEco ? "1->0" : "0") +
                            " control=0x" + state.ControlMask.ToString("x") + " state=0x" + state.StateMask.ToString("x"));
                        Console.Out.Flush();
                    }
                    else if (!lastChange.ContainsKey(pid))
                    {
                        lastChange[pid] = "seen";
                    }
                }
                catch { }
                finally { CloseHandle(h); }
            }
            if (once) return 0;
            Thread.Sleep(interval);
        }
    }
}
