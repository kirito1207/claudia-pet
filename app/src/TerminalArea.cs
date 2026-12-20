using System;
using System.Collections.Generic;
using System.Threading;

namespace Claudia
{
    /// <summary>
    /// 「VS Code 只要终端机」（vscodeFollow = panel）时她要待的范围：VS Code 窗口里终端区域的屏幕范围。
    /// 量一次约 6 毫秒（VsCodeUia），不能每 0.1 秒在界面线程上量：由一条后台线程每 0.25 秒量一次、前台换了（Wake）马上量，结果存着，界面线程只读缓存。
    /// 每个 VS Code 窗口各存一份缓存：她退到另一个 VS Code 窗口之前，要先知道那个窗口里有没有终端区域（候选窗口也交给后台线程量，不在界面线程上量）。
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
        /// <summary>候选窗口（她不在里面、正考虑退过去）的缓存最多这么旧才算数：再旧的可能是面板收起之前量的</summary>
        public static int CandidateMaxAgeMs = 1000;   // 测试里改小
        sealed class Entry { public Native.RECT Frame; public (int l, int t, int r, int b)? Area; public int At; }
        static readonly object gate = new object();
        static readonly AutoResetEvent wake = new AutoResetEvent(false);
        static Thread worker;
        static readonly Dictionary<IntPtr, int> wanted = new Dictionary<IntPtr, int>();   // 窗口 → 到什么时候还有人在看
        static readonly Dictionary<IntPtr, Entry> cache = new Dictionary<IntPtr, Entry>();

        /// <summary>hwnd 这个 VS Code 窗口（外框 frame）里终端区域现在的范围。缓存里没有这个窗口、缓存比 maxAgeMs 旧、或终端区域不存在就是 false</summary>
        public static bool TryGet(IntPtr hwnd, Native.RECT frame, out Native.RECT area, int maxAgeMs = int.MaxValue)
        {
            area = default;
            lock (gate)
            {
                wanted[hwnd] = Environment.TickCount + KeepMs;
                cache.TryGetValue(hwnd, out var e);
                var age = e == null ? int.MaxValue : unchecked(Environment.TickCount - e.At);
                if ((e == null || age >= RefreshMs) && Background) { Start(); wake.Set(); }
                if (e == null || e.Area == null || age > maxAgeMs) return false;
                var a = e.Area.Value;
                area = new Native.RECT
                {
                    Left = a.l + frame.Left - e.Frame.Left, Right = a.r + frame.Right - e.Frame.Right,
                    Top = a.t + frame.Bottom - e.Frame.Bottom, Bottom = a.b + frame.Bottom - e.Frame.Bottom,
                };
                return area.Right > area.Left && area.Bottom > area.Top;
            }
        }

        /// <summary>这个窗口不用跟了（关了、不再算终端机）：丢掉它的缓存</summary>
        public static void Forget(IntPtr hwnd) { lock (gate) { wanted.Remove(hwnd); cache.Remove(hwnd); } }

        /// <summary>前台换了、焦点可能从面板挪到编辑区里的终端：不等下一轮，马上量</summary>
        public static void Wake() { if (Background && worker != null) wake.Set(); }

        /// <summary>量一次并存进缓存（后台线程和测试调）；范围变了给出 true。量的当中窗口动了就作废这次，给出 false。
        /// onlyIfWanted（后台线程用）：存之前它已经被 Forget（或没人在看了）就不存，免得给关掉的窗口留下没人清的缓存</summary>
        public static bool MeasureNow(IntPtr hwnd, bool onlyIfWanted = false)
        {
            if (!Pet.WindowFrame(hwnd, out var before)) return Save(hwnd, before, null, onlyIfWanted);
            (int, int, int, int)? area = null;
            try { area = Query(hwnd); }
            catch (Exception e) { Store.Log("量 VS Code 终端区域出错: " + e.Message); }
            if (!Pet.WindowFrame(hwnd, out var after) || !Same(before, after)) { wake.Set(); return false; }
            return Save(hwnd, before, area, onlyIfWanted);
        }

        static bool Save(IntPtr hwnd, Native.RECT frame, (int, int, int, int)? area, bool onlyIfWanted)
        {
            lock (gate)
            {
                if (onlyIfWanted && !wanted.ContainsKey(hwnd)) return false;
                cache.TryGetValue(hwnd, out var old);
                var moved = old == null || !Equals(old.Area, area) || !Same(old.Frame, frame);
                cache[hwnd] = new Entry { Frame = frame, Area = area, At = Environment.TickCount };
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
                var todo = new List<IntPtr>();
                lock (gate)
                {
                    var now = Environment.TickCount;
                    foreach (var kv in new List<KeyValuePair<IntPtr, int>>(wanted))
                        if (unchecked(now - kv.Value) <= 0) todo.Add(kv.Key); else wanted.Remove(kv.Key);
                }
                // 没人在看的窗口不量，VS Code 那边也不用为 UIA 白忙
                foreach (var h in todo)
                {
                    try { if (MeasureNow(h, true)) Changed?.Invoke(); }
                    catch (Exception e) { Store.Log("VS Code 终端区域线程出错: " + e.Message); }
                }
            }
        }
    }
}
