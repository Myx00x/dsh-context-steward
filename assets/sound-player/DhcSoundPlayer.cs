// DSH 托盘/最小化提醒音的原生播放器（2026-12-21）。
// 宿主进程启动这个隐藏子进程；winmm PlaySoundW 立即排队到系统默认音频输出，
// 进程保持到随包 WAV 播完再退出（PlaySound 的异步播放随进程退出停止）。
// 不用 PowerShell / .NET SoundPlayer.PlaySync：实测宿主隐藏时后者 15 秒未返回。
using System;
using System.Runtime.InteropServices;
using System.Threading;

internal static class Program
{
    [DllImport("winmm.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool PlaySoundW(string pszSound, IntPtr hmod, uint fdwSound);

    private const uint SND_ASYNC = 0x0001;
    private const uint SND_NODEFAULT = 0x0002;
    private const uint SND_FILENAME = 0x00020000;

    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length != 1 || String.IsNullOrWhiteSpace(args[0]))
        {
            Console.Error.WriteLine("stage=args");
            return 2;
        }
        Console.Error.WriteLine("stage=begin");
        bool queued = PlaySoundW(args[0], IntPtr.Zero, SND_FILENAME | SND_ASYNC | SND_NODEFAULT);
        if (!queued)
        {
            Console.Error.WriteLine("stage=failed win32=" + Marshal.GetLastWin32Error());
            return 3;
        }
        Console.Error.WriteLine("stage=queued");
        // 两条随包提醒音：task-end 248876 字节≈1.296s，ask-user 276524 字节≈1.440s（48kHz/16bit/双声道）。
        // 留足余量，保持进程存活；宿主播放器串行启动下一条，不会叠音。
        Thread.Sleep(2500);
        Console.Error.WriteLine("stage=done");
        return 0;
    }
}
