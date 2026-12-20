using System;
using System.Threading;

namespace Claudia
{
    /// <summary>
    /// 「VS Code 只要终端机」（vscodeFollow = panel）时她要待的范围：VS Code 窗口里终端区域的屏幕范围。
    /// 量一次约 6 毫秒（VsCodeUia），不能每 0.1 秒在界面线程上量：由一条后台线程每 0.25 秒量一次、前台换了（Wake）马上量，结果存着，界面线程只读缓存。
    /// 缓存记着量的那一刻窗口的外框：窗口挪动、改大小时，读的时候按外框的变化把终端区域挪过去（左右边跟着窗口左右边，上下边跟着窗口底边），
    /// 她就像跟窗口一样顺滑，后台线程隔一会儿量出准的再换上。没量到过、或终端区域不存在（面板收起、切到别的标签）都是 null，她藏起来
    /// </summary>
    static class TerminalArea
    {
        /// <summary>量终端区域的函数（测试里换成假的）：窗口 → (左, 上, 右, 下) 或 null</summary>
        public static Func<IntPtr, (int, int, int, int)?> Query = h => VsCodeUia.TerminalRect(h);
        /// <summary>false = 不开后台线程，由 MeasureNow 手动量（测试用）</summary>
        public static bool Background = true;
        /// <summary>终端区域变了（后台线程量出了新的范围）：界面那边照着重摆</summary>
        public static Action Changed;

        const int RefreshMs = 250, KeepMs = 3000;
        static readonly object gate = new object();
        static readonly AutoResetEvent wake = new AutoResetEvent(false);
        static Thread worker;
        static IntPtr wanted;
        static int wantedUntil;
        static IntPtr cachedHwnd;
        static Native.RECT cachedFrame;
        static (int l, int t, int r, int b)? cachedArea;
        static int cachedAt;

        /// <summary>hwnd 这个 VS Code 窗口（外框 frame）里终端区域现在的范围。缓存里没有这个窗口、或终端区域不存在就是 false</summary>
        public static bool TryGet(IntPtr hwnd, Native.RECT frame, out Native.RECT area)
        {
            area = default;
            lock (gate)
            {
                wanted = hwnd; wantedUntil = Environment.TickCount + KeepMs;
                var stale = cachedHwnd != hwnd || unchecked(Environment.TickCount - cachedAt) >= RefreshMs;
                if (stale && Background) { Start(); wake.Set(); }
                if (cachedHwnd != hwnd || cachedArea == null) return false;
                var a = cachedArea.Value;
                area = new Native.RECT
                {
                    Left = a.l + frame.Left - cachedFrame.Left, Right = a.r + frame.Right - cachedFrame.Right,
                    Top = a.t + frame.Bottom - cachedFrame.Bottom, Bottom = a.b + frame.Bottom - cachedFrame.Bottom,
                };
                return area.Right > area.Left && area.Bottom > area.Top;
            }
        }

        /// <summary>前台换了、焦点可能从面板挪到编辑区里的终端：不等下一轮，马上量</summary>
        public static void Wake() { if (Background && worker != null) wake.Set(); }

        /// <summary>量一次并存进缓存（后台线程和测试调）；范围变了给出 true。量的当中窗口动了就作废这次，给出 false</summary>
        public static bool MeasureNow(IntPtr hwnd)
        {
            if (!Pet.WindowFrame(hwnd, out var before)) return Save(hwnd, before, null);
            (int, int, int, int)? area = null;
            try { area = Query(hwnd); }
            catch (Exception e) { Store.Log("量 VS Code 终端区域出错: " + e.Message); }
            if (!Pet.WindowFrame(hwnd, out var after) || !Same(before, after)) { wake.Set(); return false; }
            return Save(hwnd, before, area);
        }

        static bool Save(IntPtr hwnd, Native.RECT frame, (int, int, int, int)? area)
        {
            lock (gate)
            {
                var old = cachedHwnd == hwnd ? cachedArea : null;
                cachedArea = area;
                var moved = cachedHwnd != hwnd || !Equals(old, cachedArea) || !Same(cachedFrame, frame);
                cachedHwnd = hwnd; cachedFrame = frame; cachedAt = Environment.TickCount;
                return moved;
            }
        }

        static bool Same(Native.RECT a, Native.RECT b) => a.Left == b.Left && a.Top == b.Top && a.Right == b.Right && a.Bottom == b.Bottom;

        static void Start()
        {
            if (worker != null) return;
            worker = new Thread(Run) { IsBackground = true, Name = "terminal-area" };
            worker.SetApartmentState(ApartmentState.MTA);
            worker.Start();
        }

        static void Run()
        {
            while (true)
            {
                wake.WaitOne(RefreshMs);
                IntPtr h; bool want;
                lock (gate) { h = wanted; want = h != IntPtr.Zero && unchecked(Environment.TickCount - wantedUntil) <= 0; }
                if (!want) continue;   // 没人在看：不量，VS Code 那边也不用为 UIA 白忙
                try { if (MeasureNow(h)) Changed?.Invoke(); }
                catch (Exception e) { Store.Log("VS Code 终端区域线程出错: " + e.Message); }
            }
        }
    }
}
