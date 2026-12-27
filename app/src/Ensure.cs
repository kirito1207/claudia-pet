using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;

namespace Claudia
{
    /// <summary>
    /// claudia-pet.exe --ensure：Claude Code 插件、桌面端 MCP 用它把桌宠叫出来。
    /// 已经在跑就什么都不做；你从菜单退出过、而 Claude 是在那之前就开着的，也不开（等 Claude 重开或重启电脑）。
    /// 用 CREATE_BREAKAWAY_FROM_JOB 起一个独立的进程：插件和 MCP 都是 Claude 的子进程，Claude 重启 / 更新时会连带清掉它们的整棵进程树，
    /// 桌宠不能跟着被清掉（她自己会在 Claude 关掉后退出，见 Pet.Follow.cs）。
    /// </summary>
    static class Ensure
    {
        public static string MutexName => @"Local\Claudia-" + Environment.UserName;
        /// <summary>由 Claude 叫出来的带这个参数，自己双击打开的没有：第一次运行时据此选运行方式（见 Program）</summary>
        public const string ByClaudeArg = "--by-claude";

        public static bool PetRunning()
        {
            try { using (Mutex.OpenExisting(MutexName)) return true; }
            catch (WaitHandleCannotBeOpenedException) { return false; }
            catch (UnauthorizedAccessException) { return true; }
        }

        /// <summary>返回这次的结果（写进日志，排查「为什么没出来」用）</summary>
        public static string Run()
        {
            if (PetRunning()) return Loc.T("cli.ensure.running");
            var quit = Pet.UserQuitFlag;
            if (File.Exists(quit))
            {
                var quitAt = File.GetLastWriteTimeUtc(quit);
                if (StillQuit(quitAt, ClaudeStartedAt(), CallerStartedAt(), SignedInAt())) return Loc.T("cli.ensure.skippedAfterQuit");
            }
            return Launch(Process.GetCurrentProcess().MainModule.FileName, ByClaudeArg);
        }

        /// <summary>从菜单退出过以后，这次还要不要接着不出来（时间都是 UTC）。退出之后重新登录过 Windows（重启、关机再开）就算过去了；
        /// 不然看 Claude 是什么时候开的：桌面端开着就看桌面端（它每开一个会话都会起一个新的 Claude Code，不能算重开），
        /// 没开着就是只用终端，看叫她出来的这个 Claude Code</summary>
        internal static bool StillQuit(DateTime quitAt, DateTime? desktopAt, DateTime? callerAt, DateTime? signedInAt) =>
            !(signedInAt > quitAt) && !((desktopAt ?? callerAt) > quitAt);

        /// <summary>叫她出来的那个 Claude Code 是什么时候开的：往上找最近的 claude（npm 装的是 node、bun）进程；找不到返回 null</summary>
        static DateTime? CallerStartedAt()
        {
            try
            {
                var child = Process.GetCurrentProcess();
                for (var i = 0; i < 5; i++)
                {
                    var info = new PROCESS_BASIC_INFORMATION();
                    if (NtQueryInformationProcess(child.Handle, 0, ref info, Marshal.SizeOf(info), out _) != 0) return null;
                    var parent = Process.GetProcessById(info.parentPid.ToInt32());
                    if (parent.StartTime > child.StartTime) return null;   // 真正的父进程已经没了，编号给了别人
                    if (new[] { "claude", "node", "bun" }.Contains(parent.ProcessName, StringComparer.OrdinalIgnoreCase)) return parent.StartTime.ToUniversalTime();
                    child = parent;
                }
            }
            catch { }
            return null;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct PROCESS_BASIC_INFORMATION { public IntPtr exitStatus, peb, affinity, priority, pid, parentPid; }
        [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, ref PROCESS_BASIC_INFORMATION info, int size, out int used);

        /// <summary>这次登录 Windows 是什么时候；问不到返回 null。不用开机时间：开着「快速启动」时关机再开，系统的开机计时不清零</summary>
        internal static DateTime? SignedInAt()
        {
            if (!WTSQuerySessionInformationW(IntPtr.Zero, -1 /* 当前会话 */, 24 /* WTSSessionInfo */, out var p, out var size)) return null;
            try
            {
                const int logonTime = 200;   // WTSINFOW.LogonTime 的偏移：8 个 4 字节、三段定长文字（32 + 17 + 21 个字符）补齐到 176，再过 3 个时间
                var t = size >= logonTime + 8 ? Marshal.ReadInt64(p, logonTime) : 0;
                return t > 0 ? DateTime.FromFileTimeUtc(t) : (DateTime?)null;
            }
            finally { WTSFreeMemory(p); }
        }
        [DllImport("wtsapi32.dll", SetLastError = true)] static extern bool WTSQuerySessionInformationW(IntPtr server, int session, int kind, out IntPtr buffer, out int size);
        [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr buffer);

        /// <summary>Claude 桌面端最早的那个进程是什么时候开的（UTC）；没开返回 null</summary>
        static DateTime? ClaudeStartedAt()
        {
            DateTime? first = null;
            foreach (var p in Process.GetProcessesByName("claude"))
            {
                try
                {
                    var path = p.MainModule?.FileName ?? "";
                    if (!ClaudeDesktop.IsDesktopProcess(path)) continue;
                    var t = p.StartTime.ToUniversalTime();
                    if (first == null || t < first) first = t;
                }
                catch { }
                finally { p.Dispose(); }
            }
            return first;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct STARTUPINFO { public int cb; public string lpReserved, lpDesktop, lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags; public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }
        [StructLayout(LayoutKind.Sequential)]
        struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool CreateProcessW(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
        [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
        const uint CREATE_BREAKAWAY_FROM_JOB = 0x01000000, CREATE_NEW_PROCESS_GROUP = 0x00000200;

        static string Launch(string exe, string args)
        {
            var cmd = $"\"{exe}\"" + (args == "" ? "" : " " + args);
            var dir = Path.GetDirectoryName(exe);
            foreach (var flags in new[] { CREATE_BREAKAWAY_FROM_JOB | CREATE_NEW_PROCESS_GROUP, CREATE_NEW_PROCESS_GROUP })   // 进程组不许脱离时退回普通启动
            {
                var si = new STARTUPINFO { cb = Marshal.SizeOf(typeof(STARTUPINFO)) };
                if (CreateProcessW(null, cmd, IntPtr.Zero, IntPtr.Zero, false, flags, IntPtr.Zero, dir, ref si, out var pi))
                {
                    CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
                    return Loc.T((flags & CREATE_BREAKAWAY_FROM_JOB) != 0 ? "cli.ensure.launched" : "cli.ensure.launchedAttached", ("pid", pi.dwProcessId));
                }
            }
            return Loc.T("cli.ensure.failed", ("code", Marshal.GetLastWin32Error()));
        }
    }
}
