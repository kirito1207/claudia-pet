using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

namespace Claudia
{
    sealed partial class Pet
    {
        // ---------------- 跟着 Claude 窗口 ----------------
        // 她待在 Claude 桌面端的窗口里：紧贴在它上方一层、但不置顶，别的程序盖住 Claude 时也盖住她；
        // Claude 最小化 / 收进托盘时移到屏幕外；Claude 关了就退出（由 Claude Code 插件或桌面端 MCP 拉起，下次打开 Claude 会再出来）。
        // 「独立运行」（Store.Standalone）时不退出：看不到 Claude 窗口就先待在桌面上，Claude 窗口出来了再回去（CheckRunMode）。
        // 位置按「离 Claude 窗口右下角多远」记：Claude 窗口挪动、改大小，她跟着走；拖到窗口外松手会被推回窗口里。
        // 找 Claude 主窗口时只认有标题的 Chrome_WidgetWin_1：Process.MainWindowHandle 有时会拿到 Claude 留下的空白阴影窗口（SysShadow）。
        // 「终端机窗口里」（mode = "terminal"）照同一套摆法，只是跟的窗口换成最后点过的终端机（常见终端机和 VS Code，见 FollowNative.TerminalExes）：
        // 点哪个终端机就搬进哪个；终端机按「最近点过」排成一队（terminals，新的在前，窗口关了就从队里去掉）；启动时、切进终端机窗口里时，前台是终端机就先排队头，再把其余这一刻开着的终端机从上到下的窗口顺序接在后面（SeedTerminals），她马上进队里第一个看得见的（前台不是终端机时就是最上面看得见的那个）：
        // 她待的那个看不见了（关了、最小化、在别的虚拟桌面、VS Code 的终端面板收起或切到别的标签），就退到队里下一个看得见的；队里一个看得见的都没有（或一个终端机都没开），才像 Claude 最小化时一样藏起来；
        // 更近点过的那个自己又看得见了（还原、面板重新打开）不会自己跳回去，要等你再点它（点的时候它就是前台）；
        // 「最近点过的终端机」在任何模式下都记（前台换了就看一眼），从别的模式切进来也是搬进真正最后点的那个；记着的窗口每次用之前先核对还是不是原来那个（见 DropStaleTerminal）；
        // 不看 Claude 在不在，Claude 没开也不退出。所有终端机共用一组离右下角的距离，单独记在 settings 的 followTerminal，和 follow 分开。
        // 下面注释和 shownInClaude、lastClaude、PlaceAbove 的 claude 参数说的「Claude 窗口」，终端机窗口里时指最后点过的终端机
        const int DefaultOffRight = 40, DefaultOffBottom = 100;
        static int HomeOffRight => DefaultOffRight + PetIndex * StaggerX;   // 多开的几只默认往左错开
        int offRight = HomeOffRight, offBottom = DefaultOffBottom;
        Native.RECT? lastClaude;
        bool shownInClaude, dragging;
        IntPtr claudeHwnd = IntPtr.Zero;
        volatile bool terminalMode;      // 待在终端机窗口里（desktopMode 为假时才有意义）
        IntPtr terminalHwnd = IntPtr.Zero;   // 现在跟的终端机窗口：刚点过的那个，或它看不见时退到的队里下一个（任何模式下都记）；队里一个都没有就是 Zero
        uint terminalPid;                    // 记下它时它所属的进程：窗口关了、句柄被别的窗口拿去用，进程号就对不上
        bool terminalIsCode;                 // 记着的这个终端机是 VS Code：待在它里面时按「VS Code」设置（vscodeFollow）取范围，见 TargetRect
        /// <summary>点过的终端机里的一项：窗口、记下它时所属的进程、是不是 VS Code</summary>
        sealed class TermEntry { public IntPtr Hwnd; public uint Pid; public bool IsCode; }
        readonly List<TermEntry> terminals = new List<TermEntry>();   // 最近点过的终端机，新的在前，每个窗口一项
        /// <summary>现在跟的窗口：终端机窗口里是最后点过的终端机，不然是 Claude</summary>
        IntPtr FollowHwnd => terminalMode ? terminalHwnd : claudeHwnd;
        HashSet<uint> claudePids = new HashSet<uint>();
        DateTime pidsAt = DateTime.MinValue, claudeSeenAt = DateTime.MinValue;
        DateTime followSince = DateTime.UtcNow;
        bool wasStandalone;

        /// <summary>现在看不到 Claude 窗口：没开，或者开着但收进了托盘（最小化不算：最小化时她照旧跟着藏起来）</summary>
        bool ClaudeAway() => claudePids.Count == 0 || claudeHwnd == IntPtr.Zero
            || !Native.IsWindowVisible(claudeHwnd) && !FollowNative.IsIconic(claudeHwnd);

        /// <summary>该待在哪：选了桌面就桌面；独立运行时，选了 Claude 窗口但现在看不到 Claude，先待在桌面上（不改存着的设置）</summary>
        bool WantDesktop() => OnDesktop || !OnTerminal && Store.Standalone && ClaudeAway();

        /// <summary>每秒一次：运行方式被别的那只或设置页改了、Claude 开了或关了，就换地方</summary>
        void CheckRunMode()
        {
            var standalone = Store.Standalone;
            if (standalone != wasStandalone)
            {
                wasStandalone = standalone;
                // 改回「跟着 Claude」时从现在起重新计时：Claude 没开的话 30 秒后再走，不是马上就走
                if (!standalone) { followSince = DateTime.UtcNow; claudeSeenAt = DateTime.MinValue; }
                Store.Log(standalone ? "运行方式：独立运行" : "运行方式：跟着 Claude");
                PushSettings();
            }
            SwitchArea(WantArea());
        }

        void StartFollow()
        {
            Every(TimeSpan.FromMilliseconds(100), FollowTick);
            TerminalArea.Changed = () => Post(() => { if (terminalMode && !desktopMode) FollowPlace(); });   // 后台线程量出了新的终端区域：照着重摆
            // 切换窗口时 Claude 被激活，系统会把它提到最上面、压住桌宠，等下一次 FollowTick（最多 0.1 秒）才摆回来：
            // 别的窗口盖过又移开、点回 Claude 时她会消失一下再出现（2026-11-07 用户说「窗口覆盖的时候会闪」，实测压在下面约 60 ms）。
            // 前台换了不一定马上提：Claude 是在激活之后才把自己提到最上面的（实测前台事件到时它还没动）。
            // 所以前台一换，接下来 0.5 秒由后台线程每 1 毫秒查一次，被压住就摆回去：按界面线程每帧查（16 毫秒一次）实测仍压住 10–30 毫秒。
            // 后台线程只调 Windows 的窗口函数，摆位置用 SWP_ASYNCWINDOWPOS（不等界面线程处理完）；平时不跑，只在切换窗口后跑 0.5 秒
            foregroundHook = FollowNative.OnForeground(front =>
            {
                TrackTerminal(front);   // 点了终端机：记下来；终端机窗口里她还搬进它的窗口，再按下面的守护摆层级
                handledFront = FollowNative.Presented(front) ? front : IntPtr.Zero;   // 新窗口的前台事件比显示事件早：还没显示出来的不算处理过，FollowTick 接着查（PollForeground）
                // 桌面模式：前台换了就重摆层级（被别的置顶窗口挤下去时钉回来、不置顶时让到新前台窗口后面、刚进独占全屏时让开）。
                // 回调在界面线程上（WINEVENT_OUTOFCONTEXT）；新窗口有时激活后才把自己提上来，0.3 秒后再摆一次
                if (desktopMode) { UpdateDeskLayer(); After(300, UpdateDeskLayer); }
                StartGuard();
            });
        }
        IntPtr foregroundHook;
        volatile int guardUntil;
        int guarding;
        void StartGuard()
        {
            guardUntil = Environment.TickCount + 500;
            if (System.Threading.Interlocked.Exchange(ref guarding, 1) == 1) return;   // 已经在查了，延长时间就行
            new System.Threading.Thread(GuardLayer) { IsBackground = true, Name = "layer-guard" }.Start();
        }
        void GuardLayer()
        {
            FollowNative.timeBeginPeriod(1);   // Sleep(1) 真的睡 1 毫秒左右（默认可能 15 毫秒）
            try
            {
                while (unchecked(Environment.TickCount - guardUntil) <= 0)
                {
                    IntPtr pet = hwnd, claude = FollowHwnd;
                    if (shownInClaude && !concealed && !desktopMode && pet != IntPtr.Zero && claude != IntPtr.Zero) FollowNative.PlaceAbove(pet, claude, true);
                    System.Threading.Thread.Sleep(1);
                }
            }
            catch (Exception e) { Store.Log("层级守护出错: " + e.Message); }
            finally { FollowNative.timeEndPeriod(1); System.Threading.Interlocked.Exchange(ref guarding, 0); }
        }

        /// <summary>读上次拖到的位置（离 Claude 或终端机右下角多远）。窗口第一次摆进去（PlaceInTarget）之前就要读，不然启动时按默认位置摆；换了地方（Claude / 终端机）就按那边的重读</summary>
        string FollowKey => terminalMode ? "followTerminal" : "follow";
        string offsetsFor;
        void LoadFollowOffsets()
        {
            if (offsetsFor == FollowKey) return;
            offsetsFor = FollowKey;
            offRight = HomeOffRight; offBottom = DefaultOffBottom;
            if (Store.Settings.TryGetValue(FollowKey, out var f) && f is Dictionary<string, object> d)
            {
                if (d.TryGetValue("right", out var r)) offRight = Convert.ToInt32(r);
                if (d.TryGetValue("bottom", out var b)) offBottom = Convert.ToInt32(b);
            }
        }

        void FollowTick()
        {
            if (hwnd == IntPtr.Zero) return;
            var now = DateTime.UtcNow;
            // 拖着、飞着的时候先不找 Claude 进程：要列一遍所有进程，界面线程会卡一下，拖动时就是忽快忽慢、松手判断晚（2026-11-27）。
            // 放下后马上补上；Claude 关了要退出的判断最多晚这么一会儿
            if ((now - pidsAt).TotalSeconds >= 1 && !dragging && !flying)
            {
                pidsAt = now;
                if (!terminalMode)   // 终端机窗口里不看 Claude
                {
                    claudePids = FollowNative.ClaudeAppPids();
                    claudeHwnd = claudePids.Count > 0 ? FollowNative.FindClaudeMain(claudePids) : IntPtr.Zero;
                }
                CheckRunMode();
            }
            if (!terminalMode)   // 终端机窗口里 Claude 没开也不退出
            {
                if (claudePids.Count > 0) claudeSeenAt = now;
                else if (!Store.Standalone)   // 独立运行：Claude 关了也不走
                {
                    // 开着时看不到 Claude 了：等 2 秒确认是真的关了（更新重启也算关），再退出；从一开始就没看到 Claude，等 30 秒
                    var never = claudeSeenAt == DateTime.MinValue;
                    if ((now - (never ? followSince : claudeSeenAt)).TotalSeconds > (never ? 30 : 2))
                    {
                        Store.Log(never ? "没找到 Claude 桌面端，" + Store.AppName + " 退出" : "Claude 关了，" + Store.AppName + " 跟着退出");
                        Quit();
                        return;
                    }
                }
            }

            PollForeground();
            if (terminalMode) ResolveTerminal();   // 先定下跟哪个终端机，再按它挂移动通知
            WatchTargetMoves();
            FollowPlace();
            UpdateFollowMark();
        }

        /// <summary>最后一次处理过的前台窗口（Zero = 没有，或前台事件到时它还没显示出来）</summary>
        IntPtr handledFront;
        /// <summary>每 0.1 秒看一眼前台：换了就走 TrackTerminal。新开的终端机窗口，前台事件到时还没显示出来（TerminalOf 不认），点它也不再有事件，只能靠这里补上。
        /// 只在换了才分类（要开进程查文件名）；还没显示出来的只重查可见和标题，通过了才分类</summary>
        void PollForeground()
        {
            var front = FollowNative.ForegroundWindow();
            if (front == handledFront || !FollowNative.Presented(front)) return;
            handledFront = front;
            TrackTerminal(front);
        }

        /// <summary>窗口上贴「我跟着哪个 Claude 窗口」：跟同一个 Claude 的桌宠认得彼此，排成一组（见 ZOrderRule.InClaudeStack）。
        /// 藏起来、不在 Claude 里（挪到屏幕外、切到桌面上）就撕掉，换了 Claude 窗口就换。只在变了的时候动</summary>
        IntPtr markedFor;
        void UpdateFollowMark()
        {
            if (hwnd == IntPtr.Zero) return;
            var want = shownInClaude && !concealed && !desktopMode ? FollowHwnd : IntPtr.Zero;
            if (want == markedFor) return;
            markedFor = want;
            FollowNative.Mark(hwnd, want);
        }

        // Claude 窗口被拖动、改大小时，系统每挪一下就发一次「位置变了」。原来只靠每 0.1 秒查一次，
        // 她是一格一格跳着跟的（2026-11-10 用户说窗口跟随「一卡一卡」）。现在一收到通知就摆。
        // 只挂在 Claude 主窗口（终端机窗口里是最后点过的终端机）所在的进程上：挂全系统的话连鼠标移动都会报。0.1 秒一次的检查照旧，兜住漏掉的情况
        IntPtr moveHook;
        uint moveHookPid;
        void WatchTargetMoves()
        {
            uint pid = 0;
            if (FollowHwnd != IntPtr.Zero) Native.GetWindowThreadProcessId(FollowHwnd, out pid);
            if (pid == moveHookPid) return;
            if (moveHook != IntPtr.Zero) { FollowNative.Unhook(moveHook); moveHook = IntPtr.Zero; }
            if (captureHook != IntPtr.Zero) { FollowNative.Unhook(captureHook); captureHook = IntPtr.Zero; }
            moveHookPid = pid;
            if (pid == 0) return;
            moveHook = FollowNative.OnLocation(pid, h => { if (h == FollowHwnd && !desktopMode) FollowPlace(); });
            if (moveHook == IntPtr.Zero) Store.Log("没能挂上 Claude 窗口的移动通知，仍按 0.1 秒一次跟随");
            captureHook = FollowNative.OnCaptureEnd(pid, GuardAfterCapture);
        }

        // 点窗口标题栏的空白处（拖动区）不换前台、不挪窗口：只有鼠标捕获的开始和结束；松手时窗口被提到她上面，等下一次 FollowTick（最多 0.1 秒）才摆回来，
        // 她会闪一下（2026-12-20 实测 15 次都压住 10–119 毫秒）。所以松手（EVENT_SYSTEM_CAPTUREEND）时也像前台换了那样启动层级守护。
        // 捕获发生在窗口的子窗口上也算（Claude 是 Chrome 的子窗口），按顶层窗口认
        IntPtr captureHook;
        void GuardAfterCapture(IntPtr h)
        {
            if (!desktopMode && FollowNative.RootOf(h) == FollowHwnd) StartGuard();
        }

        /// <summary>按 Claude 窗口（终端机窗口里是最后点过的终端机）现在的位置把她摆好：定时检查和窗口挪动时都走这里</summary>
        void FollowPlace()
        {
            if (hwnd == IntPtr.Zero) return;
            if (desktopMode) { DesktopPlace(); return; }
            Native.GetWindowRect(hwnd, out var pr);
            int w = pr.Right - pr.Left, h = pr.Bottom - pr.Top;
            if (!TargetRect(out var c))
            {
                StopMotion(false);
                if (shownInClaude || pr.Left > -5000) { Native.MoveTo(hwnd, -10000, -10000); shownInClaude = false; UpdatePageHidden(); }
                return;
            }
            if (dragging || flying) { UpdateMotionGeometry(); return; }   // 你在拖：随你

            var changed = lastClaude == null || !Same(lastClaude.Value, c);
            int x, y;
            if (!shownInClaude || changed) { x = c.Right - w - offRight; y = c.Bottom - h - offBottom; }
            else { x = pr.Left; y = pr.Top; }
            if (KnownBodyMargins() != null) ClampToArea(c, w, h, ref x, ref y);   // 本体范围未知时原样摆，网页报来后下一次再按本体夹
            if (x != pr.Left || y != pr.Top) Native.MoveTo(hwnd, x, y);
            lastClaude = c;
            var wasShown = shownInClaude;
            shownInClaude = true;
            if (!wasShown) UpdatePageHidden();
            // 藏起来时不排层级：窗口只是全透明，系统仍当它看得见，几只一起藏着时会互相当成「别的窗口」来回插队
            // （2026-11-27 Codex 复审）。藏着时看不见也点不到，不用排；出来后下一次照常排
            if (!concealed) FollowNative.PlaceAbove(hwnd, FollowHwnd);
        }

        static bool Same(Native.RECT a, Native.RECT b) => a.Left == b.Left && a.Top == b.Top && a.Right == b.Right && a.Bottom == b.Bottom;

        /// <summary>Claude 主窗口（终端机窗口里是最后点过的终端机）在屏幕上、没最小化时给出它的范围（不含系统画的阴影）；
        /// 终端机在别的虚拟桌面（被 DWM 藏起来了）也算看不见</summary>
        bool TargetRect(out Native.RECT r)
        {
            r = default;
            if (terminalMode) ResolveTerminal();
            var h = FollowHwnd;
            if (h == IntPtr.Zero || !Native.IsWindowVisible(h) || FollowNative.IsIconic(h) || terminalMode && FullscreenNative.Cloaked(h)) return false;
            if (!WindowFrame(h, out r)) return false;
            // VS Code 只要终端机：范围换成窗口里终端区域的（后台线程量的缓存，见 TerminalArea）；终端区域不存在（面板收起、切到别的标签）就和窗口最小化一样藏起来
            if (terminalMode && terminalIsCode && FollowNative.VsCodeMode() == "panel") return TerminalArea.TryGet(h, r, out r);
            return true;
        }

        /// <summary>窗口的外框（不含系统画的阴影），物理像素</summary>
        internal static bool WindowFrame(IntPtr h, out Native.RECT r)
        {
            if (FollowNative.DwmGetWindowAttribute(h, 9, out r, Marshal.SizeOf(typeof(Native.RECT))) == 0) return r.Right > r.Left;
            return Native.GetWindowRect(h, out r) && r.Right > r.Left;
        }

        /// <summary>启动时 / 回到默认位置：窗口一出来就直接摆进 Claude 窗口（找不到 Claude 就先放屏幕外），不先在别处闪一下。
        /// 终端机窗口里：进最后点过的终端机（PlaceHome 已把这一刻的前台终端机记下），一个都没有就先放屏幕外</summary>
        void PlaceInTarget()
        {
            LoadFollowOffsets();
            pidsAt = DateTime.UtcNow;
            if (!terminalMode)
            {
                claudePids = FollowNative.ClaudeAppPids();
                claudeHwnd = claudePids.Count > 0 ? FollowNative.FindClaudeMain(claudePids) : IntPtr.Zero;
            }
            PlaceAtOffsets();
        }

        /// <summary>队里的终端机窗口已经不是原来那个了（关了，或者句柄被别的进程的窗口拿去用）就从队里去掉；「VS Code」改成「不算」后，队里的 VS Code 也去掉。
        /// 现在跟的那个被去掉了就忘掉它：等 ResolveTerminal 挑下一个，队里没有看得见的就藏起来，等你点终端机才出来</summary>
        void DropStaleTerminal()
        {
            if (terminals.Count == 0 && terminalHwnd == IntPtr.Zero) return;
            var off = FollowNative.VsCodeMode() == "off";
            terminals.RemoveAll(e =>
            {
                var gone = !FollowNative.IsSameProcessWindow(e.Hwnd, e.Pid) || e.IsCode && off;
                if (gone) TerminalArea.Forget(e.Hwnd);
                return gone;
            });
            if (terminalHwnd == IntPtr.Zero || terminals.Exists(e => e.Hwnd == terminalHwnd)) return;
            terminalHwnd = IntPtr.Zero; terminalPid = 0; terminalIsCode = false;
            if (terminalMode) lastClaude = null;   // Claude 窗口里 lastClaude 记的是 Claude 的位置，不能清
        }

        /// <summary>现在跟 e：换了窗口就清掉摆位置的缓存，下一次按存着的离右下角多远摆（和点终端机切过去走同一条路）</summary>
        void SetCurrentTerminal(TermEntry e)
        {
            terminalIsCode = e.IsCode; terminalPid = e.Pid;
            if (e.Hwnd == terminalHwnd) return;
            terminalHwnd = e.Hwnd;
            if (terminalMode) lastClaude = null;   // Claude 窗口里 lastClaude 记的是 Claude 的位置，不能清
        }

        /// <summary>终端机 e 现在能让她待：窗口看得见、没最小化、不在别的虚拟桌面；VS Code 在「只要终端机」设置下，终端区域还得存在（读后台线程量的缓存，不在界面线程上量）。
        /// 不是现在跟的那个（候选）要求缓存是新量的：旧缓存可能是面板收起之前的</summary>
        bool TerminalAvailable(TermEntry e)
        {
            var h = e.Hwnd;
            if (!Native.IsWindowVisible(h) || FollowNative.IsIconic(h) || FullscreenNative.Cloaked(h) || !WindowFrame(h, out var frame)) return false;
            if (!e.IsCode || FollowNative.VsCodeMode() != "panel") return true;
            return TerminalArea.TryGet(h, frame, out _, e.Hwnd == terminalHwnd ? int.MaxValue : TerminalArea.CandidateMaxAgeMs);
        }

        /// <summary>定下现在跟队里哪个终端机（每次摆位置之前走一遍）：
        /// 点过的那个（队头）又是前台、看得见，就跟它；不然现在跟的那个还看得见就不动；不然退到队里最近的、看得见的；一个都没有就留着现在这个（它回来了自己再出现），它也没了就是 Zero</summary>
        void ResolveTerminal()
        {
            DropStaleTerminal();
            if (terminals.Count == 0) return;
            var head = terminals[0];
            if (head.Hwnd != terminalHwnd && head.Hwnd == FollowNative.RootOf(FollowNative.ForegroundWindow()) && TerminalAvailable(head)) { SetCurrentTerminal(head); return; }   // 你正在它里面（VS Code 里重新打开终端面板时前台没换，只能这样认）
            var cur = terminals.Find(e => e.Hwnd == terminalHwnd);
            if (cur != null && TerminalAvailable(cur)) return;
            var next = terminals.Find(e => e != cur && TerminalAvailable(e));
            if (next != null) SetCurrentTerminal(next);
        }

        /// <summary>把这一刻开着的终端机按窗口从上到下的顺序接在队尾（队里已有的不动、不重复）；跟哪个由随后的 ResolveTerminal 挑：队头看得见就是它，不然队里下一个看得见的，都看不见就藏起来（有一个看得见了自己会出来）。
        /// 分类和点终端机时走同一条路（TerminalOf：VS Code 选「不算」时不收）。只在启动、切进终端机窗口里时枚举一次（每次 PlaceHome 一次），不在每个 tick 里做</summary>
        void SeedTerminals()
        {
            foreach (var h in FollowNative.TopLevelWindows())
            {
                var t = FollowNative.TerminalOf(h, out var isCode);
                if (t == IntPtr.Zero || terminals.Exists(e => e.Hwnd == t)) continue;
                var entry = new TermEntry { Hwnd = t, IsCode = isCode };
                Native.GetWindowThreadProcessId(t, out entry.Pid);
                terminals.Add(entry);
            }
        }

        /// <summary>前台换成了 front：它（的顶层窗口）是终端机就排到队头、成了现在跟的，给出 true；不是就给出 false，什么也不动。任何模式下都记，只有终端机窗口里才搬（FollowTerminal）</summary>
        bool RememberTerminal(IntPtr front)
        {
            DropStaleTerminal();
            var t = FollowNative.TerminalOf(front, out var isCode);
            if (t == IntPtr.Zero) return false;
            var i = terminals.FindIndex(e => e.Hwnd == t);
            var entry = i >= 0 ? terminals[i] : new TermEntry { Hwnd = t };
            Native.GetWindowThreadProcessId(t, out entry.Pid);
            entry.IsCode = isCode;
            if (i != 0) { if (i > 0) terminals.RemoveAt(i); terminals.Insert(0, entry); }
            SetCurrentTerminal(entry);
            return true;
        }

        /// <summary>前台换成了 front：任何模式下都记下最后点的终端机，只有终端机窗口里才搬</summary>
        void TrackTerminal(IntPtr front)
        {
            TerminalArea.Wake();   // 前台换了：VS Code 里的焦点可能挪了，终端区域马上重量
            if (terminalMode) FollowTerminal(front); else RememberTerminal(front);
        }

        /// <summary>前台换成了 front：它是终端机就成了她要待的那个，马上搬过去；不是终端机就不动，接着待在最后点过的那个里</summary>
        void FollowTerminal(IntPtr front)
        {
            if (!RememberTerminal(front)) return;
            WatchTargetMoves();
            FollowPlace();
            UpdateFollowMark();
        }

        /// <summary>按存着的离右下角多远摆进 FollowHwnd 的窗口（找不到就放屏幕外）</summary>
        void PlaceAtOffsets()
        {
            Native.GetWindowRect(hwnd, out var pr);
            int w = pr.Right - pr.Left, h = pr.Bottom - pr.Top;
            if (!TargetRect(out var c)) { Native.MoveTo(hwnd, -10000, -10000); shownInClaude = false; return; }
            int x = c.Right - w - offRight, y = c.Bottom - h - offBottom;
            if (KnownBodyMargins() != null) ClampToArea(c, w, h, ref x, ref y);   // 存下的位置：本体范围未知时先原样摆，网页报来后由 FollowPlace 夹
            Native.MoveTo(hwnd, x, y);
            lastClaude = c; shownInClaude = true;
            if (!concealed) FollowNative.PlaceAbove(hwnd, FollowHwnd);
        }

        /// <summary>拖完松手：拖出 Claude 窗口就推回来，并记下离右下角多远（下次启动、Claude 窗口挪了都按这个位置）</summary>
        void SaveFollowOffsets()
        {
            if (KnownBodyMargins() == null || !TargetRect(out var c)) return;   // 本体范围未知时不存：这时的位置是启动时原样摆的，不是拖出来的
            Native.GetWindowRect(hwnd, out var pr);
            int w = pr.Right - pr.Left, h = pr.Bottom - pr.Top;
            int x = pr.Left, y = pr.Top;
            ClampToArea(c, w, h, ref x, ref y);
            if (x != pr.Left || y != pr.Top) Native.MoveTo(hwnd, x, y);
            offRight = c.Right - (x + w); offBottom = c.Bottom - (y + h);
            lastClaude = c;
            Store.Settings[FollowKey] = new Dictionary<string, object> { ["right"] = offRight, ["bottom"] = offBottom };
            Store.SaveSettingsSoon();   // 缩放动画每一帧都会来，停下再写
        }

        void ResetFollowOffsets()
        {
            if (desktopMode) { Store.Settings.Remove("desk"); Store.SaveSettings(); PlaceOnDesktop(); return; }
            offRight = HomeOffRight; offBottom = DefaultOffBottom;
            Store.Settings.Remove(FollowKey); Store.SaveSettings();
            PlaceInTarget();
        }

        // ---------------- 待在桌面上 ----------------
        // 照 dsh-pet 的桌面模式：始终置顶；活动范围是她所在那块显示器的工作区（不含任务栏），拖着她时按鼠标所在的显示器算，
        // 这样能拖到另一块屏幕上，松手后就在那块屏幕里飞和落地。位置按屏幕上的绝对像素记（settings 的 desk）。
        // 置顶会被别的置顶窗口挤掉（dsh-pet 的 topmost-watchdog.js 记过这个现场），所以每 5 秒重新钉一次：不挪、不抢焦点
        volatile bool desktopMode;
        DateTime deskLayerAt = DateTime.MinValue;
        int deskLayerChecks;
        string lastCoveredBy;

        /// <summary>她能活动的范围：窗口模式是 Claude 窗口（终端机窗口里是终端机），桌面模式是显示器工作区</summary>
        bool AreaRect(out Native.RECT r) => desktopMode ? FollowNative.WorkArea(hwnd, dragging, out r) : TargetRect(out r);

        // 窗口比人物大（头顶留着气泡，左右给动作留空：子代理小角色会站到人物两边，窗口宽 582）。
        // 碰边、走到边、夹回看得见的地方都按人物本体算，不按窗口边，不然人离屏幕边还空着一截就被弹回来（同 Linux 版 body_margins）。
        // 本体 = 网页报来的能点到的区域里最大的那块；拖动、飞行时用开始那一刻的，免得边界跟着气泡变来变去。
        // b = 脚底到窗口底边的空位：窗口底下留给名牌、额度的那块，网页报 feetGap = 这块里没被文字占用的那段：名牌和额度都不显示时脚就能贴到底边，显示时只留文字实际占的高度
        (int l, int t, int r, int b)? motionMargins;
        double feetGap;   // 网页报来的脚底到画布底边多远（画布像素），随 hitRects 一起来（见 AcceptHitReport）
        // 网页还没报过能点到的区域（刚启动、刚换页）时本体范围未知：返回 null；碰边的地方按 (0, 0, 0) 算，要保存的位置、读回来的位置不能按这个夹
        (int l, int t, int r, int b)? KnownBodyMargins()
        {
            if ((dragging || flying) && motionMargins.HasValue) return motionMargins.Value;
            if (Host == null || hitRects == null || pageW <= 0) return null;
            double[] best = null;
            foreach (var o in hitRects)
            {
                if (!(o is object[] a) || a.Length != 4) continue;
                double[] v;
                try { v = new[] { Convert.ToDouble(a[0]), Convert.ToDouble(a[1]), Convert.ToDouble(a[2]), Convert.ToDouble(a[3]) }; } catch { continue; }
                if (best == null || v[2] * v[3] > best[2] * best[3]) best = v;
            }
            if (best == null) return null;
            var z = Host.Width / pageW;   // 画布像素 → 窗口物理像素（同 UpdateHitRects）
            return (Math.Max(0, (int)Math.Round(best[0] * z)), Math.Max(0, (int)Math.Round(best[1] * z)),
                    Math.Max(0, (int)Math.Round(Host.Width - (best[0] + best[2]) * z)), Math.Max(0, (int)Math.Round(feetGap * z)));
        }
        (int l, int t, int r, int b) BodyMargins() => KnownBodyMargins() ?? (0, 0, 0, 0);
        /// <summary>把窗口左上角夹进 a：人物本体不出 a 的左、上、右边；脚底最低到 a 的底边（名牌或额度显示时 b 只扣掉文字下面的空位，文字底边最低到 a 的底边，文字才看得见）</summary>
        void ClampToArea(Native.RECT a, int w, int h, ref int x, ref int y)
        {
            var (ml, mt, mr, mb) = BodyMargins();
            x = Math.Max(a.Left - ml, Math.Min(x, Math.Max(a.Left - ml, a.Right - w + mr)));
            y = Math.Max(a.Top - mt, Math.Min(y, FeetFloor(a, h, mt, mb)));
        }
        /// <summary>窗口左上角能到的最低的 y：脚底最低到 a 的底边（mb = 脚底到窗口底边的空位）</summary>
        static int FeetFloor(Native.RECT a, int h, int mt, int mb) => Math.Max(a.Top - mt, a.Bottom - h + mb);

        /// <summary>网页报来的脚底空位变了（名牌、额度开关，文字大小，额度行数）：站在旧地板上的她落到新地板，别处的只按新地板夹；
        /// 位置是存下的离右下角多远，不跟着改的话下次 Claude 窗口一动她又跳回旧的高度。横向不动。没在摆着（藏着、拖着、飞着）或本体范围未知时不管</summary>
        void ReplaceForFeetGap(int oldB)
        {
            if (dragging || flying || !shownInClaude || KnownBodyMargins() == null || !AreaRect(out var a) || !Native.GetWindowRect(hwnd, out var pr)) return;
            var (_, mt, _, mb) = BodyMargins();
            int w = pr.Right - pr.Left, h = pr.Bottom - pr.Top, x = pr.Left, y = pr.Top;
            if (Math.Abs(y - FeetFloor(a, h, mt, oldB)) <= 2) y = FeetFloor(a, h, mt, mb);   // 差 2 像素内算站在地板上（取整、文字大小改窗口时的误差）
            ClampToArea(a, w, h, ref x, ref y);
            if (x == pr.Left && y == pr.Top) return;
            Native.MoveTo(hwnd, x, y);
            if (desktopMode) SaveDeskPosition(); else SaveFollowOffsets();
        }

        /// <summary>启动时、换了地方时：先把这一刻的前台终端机记下来（前台通知只在换的时候来，启动前点的终端机它没见过）；
        /// 终端机窗口里再把其余开着的终端机按窗口从上到下的顺序接在队尾（SeedTerminals）：前台终端机留在队头，队里已有的不动。
        /// 前台那个这一刻待不了（VS Code 终端面板收起、最小化）时 ResolveTerminal 就退到队里下一个看得见的，不然要等你点一下别的终端机她才出来</summary>
        void PlaceHome()
        {
            RememberTerminal(FollowNative.ForegroundWindow());
            if (terminalMode) SeedTerminals();
            if (desktopMode) PlaceOnDesktop(); else PlaceInTarget();
        }

        /// <summary>分辨率、任务栏位置变了，或者那块屏幕拔掉了：夹回看得见的地方。本体范围未知时不夹（启动时存下的位置等网页报来再夹）</summary>
        void ClampDesktopWindow()
        {
            if (KnownBodyMargins() == null || !AreaRect(out var a) || !Native.GetWindowRect(hwnd, out var pr)) return;
            int w = pr.Right - pr.Left, h = pr.Bottom - pr.Top, x = pr.Left, y = pr.Top;
            ClampToArea(a, w, h, ref x, ref y);
            if (x != pr.Left || y != pr.Top) Native.MoveTo(hwnd, x, y);
        }

        void DesktopPlace()
        {
            if (dragging || flying) { UpdateMotionGeometry(); return; }
            if (!shownInClaude) { PlaceOnDesktop(); UpdatePageHidden(); }
            else if (!walking) ClampDesktopWindow();
            // 层级由全屏通知和前台切换来摆（Pet.Fullscreen）；另外每秒看一眼该不该让开：网页里点视频全屏、F11 时前台窗口没换，
            // 系统任务栏不在（MyDockFinder 之类）时全屏通知也不一定来。只量一下前台窗口，变了才动层级
            // 拖着、飞着时先不查（要从她往上翻一遍窗口，界面线程会顿一下，拖动就忽快忽慢；放下后马上补上，2026-11-27）
            if ((DateTime.UtcNow - deskLayerAt).TotalSeconds >= 1 && !dragging && !flying)
            {
                deskLayerAt = DateTime.UtcNow;
                if (ShouldYield() != yielding || !appBarOn && ++deskLayerChecks % 5 == 0) UpdateDeskLayer();   // 全屏通知登记失败：每 5 秒再钉一次置顶
                else if (!yielding && !concealed && DeskLayer != "normal" && (Native.GetWindowLong(hwnd, Native.GWL_EXSTYLE) & 0x8 /* WS_EX_TOPMOST */) == 0)
                {
                    // 该在最上面却不是置顶了（11-26 用户：退出 PPT 放映后她被盖住）：记下当时前台是谁，再钉回去
                    Store.Log($"该置顶却没置顶（前台 {FullscreenNative.Describe(FullscreenNative.GetForegroundWindow())}），重新置顶");
                    UpdateDeskLayer();
                }
                // 排查（11-26 退出放映后被盖住）：该在最上面时，有别人的窗口压在她上面就记一笔，换了窗口才再记
                var over = !yielding && !concealed && DeskLayer != "normal" ? FullscreenNative.CoveredBy(hwnd) : null;
                if (over != lastCoveredBy) { lastCoveredBy = over; if (over != null) Store.Log("她被盖住了：" + over); }
            }
        }

        /// <summary>启动时 / 回到默认位置 / 刚改成桌面模式：摆到上次的位置；没记过就放主屏幕右下角，站在任务栏上面</summary>
        void PlaceOnDesktop()
        {
            if (hwnd == IntPtr.Zero) return;
            Native.GetWindowRect(hwnd, out var pr);
            int w = pr.Right - pr.Left, h = pr.Bottom - pr.Top, x, y;
            Native.RECT a;
            var saved = false;
            if (Store.Settings.TryGetValue("desk", out var dv) && dv is Dictionary<string, object> d && d.ContainsKey("x") && d.ContainsKey("y"))
            {
                saved = true;
                x = Convert.ToInt32(d["x"]); y = Convert.ToInt32(d["y"]);
                if (!FollowNative.WorkAreaAt(x + w / 2, y + h / 2, out a)) return;
            }
            else
            {
                if (!FollowNative.WorkAreaAt(0, 0, out a, primary: true)) return;
                x = a.Right - w - HomeOffRight; y = a.Bottom - h + BodyMargins().b;
            }
            // 存下的位置按人物本体夹；本体范围未知时先原样摆，网页报来后由 ClampDesktopWindow 夹
            if (!saved || KnownBodyMargins() != null) ClampToArea(a, w, h, ref x, ref y);
            Native.MoveTo(hwnd, x, y);
            shownInClaude = true;
            UpdateDeskLayer();
        }

        /// <summary>拖完松手、走完路、改完大小：夹回工作区里，记下位置</summary>
        void SaveDeskPosition()
        {
            if (KnownBodyMargins() == null || !AreaRect(out var a) || !Native.GetWindowRect(hwnd, out var pr)) return;
            int w = pr.Right - pr.Left, h = pr.Bottom - pr.Top, x = pr.Left, y = pr.Top;
            ClampToArea(a, w, h, ref x, ref y);
            if (x != pr.Left || y != pr.Top) Native.MoveTo(hwnd, x, y);
            Store.Settings["desk"] = new Dictionary<string, object> { ["x"] = x, ["y"] = y };
            Store.SaveSettingsSoon();   // 缩放动画每一帧都会来，停下再写
        }

        static class FollowNative
        {
            [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
            delegate void WinEventProc(IntPtr hook, uint ev, IntPtr hwnd, int obj, int child, uint thread, uint time);
            [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module, WinEventProc proc, uint pid, uint thread, uint flags);
            static WinEventProc foregroundProc;   // 留着引用：委托被回收后系统再回调会崩
            /// <summary>前台窗口换了就调 a(换成的那个窗口)（EVENT_SYSTEM_FOREGROUND；WINEVENT_OUTOFCONTEXT，自己进程的不算）</summary>
            public static IntPtr OnForeground(Action<IntPtr> a)
            {
                foregroundProc = (_, __, h, ____, _____, ______, _______) => { try { a(h); } catch (Exception e) { Store.Log("前台切换处理出错: " + e.Message); } };
                return SetWinEventHook(0x0003, 0x0003, IntPtr.Zero, foregroundProc, 0, 0, 0x0000 | 0x0002);
            }
            static WinEventProc locationProc;     // 同上，留着引用；同一时间只挂一个
            /// <summary>进程 pid 里有窗口挪动 / 改大小就调 a（EVENT_OBJECT_LOCATIONCHANGE，只要窗口本身的：光标、滚动条这些子对象不算）</summary>
            public static IntPtr OnLocation(uint pid, Action<IntPtr> a)
            {
                locationProc = (_, __, h, obj, child, ______, _______) =>
                {
                    if (obj != 0 || child != 0) return;   // OBJID_WINDOW、CHILDID_SELF
                    try { a(h); } catch (Exception e) { Store.Log("跟随 Claude 窗口移动出错: " + e.Message); }
                };
                return SetWinEventHook(0x800B, 0x800B, IntPtr.Zero, locationProc, pid, 0, 0x0000 | 0x0002);
            }
            static WinEventProc captureProc;      // 同上
            /// <summary>进程 pid 里有窗口松开了鼠标捕获就调 a(那个窗口)（EVENT_SYSTEM_CAPTUREEND）</summary>
            public static IntPtr OnCaptureEnd(uint pid, Action<IntPtr> a)
            {
                captureProc = (_, __, h, ___, ____, _____, ______) => { try { a(h); } catch (Exception e) { Store.Log("鼠标捕获结束处理出错: " + e.Message); } };
                return SetWinEventHook(0x0009, 0x0009, IntPtr.Zero, captureProc, pid, 0, 0x0000 | 0x0002);
            }
            [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
            public static void Unhook(IntPtr hook) { try { UnhookWinEvent(hook); } catch { } }
            [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
            // 窗口标记：贴在自己窗口上的「我跟着哪个 Claude 窗口」，别的进程（同组的桌宠）也读得到
            [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool SetProp(IntPtr h, string name, IntPtr data);
            [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetProp(IntPtr h, string name);
            [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr RemoveProp(IntPtr h, string name);
            const string FollowMark = "ClaudiaFollowing";
            public static void Mark(IntPtr pet, IntPtr claude) { if (claude == IntPtr.Zero) RemoveProp(pet, FollowMark); else SetProp(pet, FollowMark, claude); }

            /// <summary>从紧挨 Claude 的那个窗口往上，依次给出 (窗口, 看不看得见, 标记)；最多看 64 个，够用了</summary>
            static IEnumerable<(IntPtr, bool, IntPtr)> Above(IntPtr claude)
            {
                var h = GetWindow(claude, 3);   // GW_HWNDPREV：紧挨在上面的那个
                for (var n = 0; h != IntPtr.Zero && n < 64; n++, h = GetWindow(h, 3))
                    yield return (h, Native.IsWindowVisible(h), GetProp(h, FollowMark));
            }
            [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
            [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextLength(IntPtr h);
            [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out Native.RECT r, int size);
            [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
            [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
            [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool QueryFullProcessImageName(IntPtr h, int flags, StringBuilder name, ref int size);
            const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

            // ---- 终端机：常见终端机加 VS Code，按进程的可执行文件名认（不是只看窗口类：Code 是 Chrome_WidgetWin_1，和 Claude 同类） ----
            public static readonly HashSet<string> TerminalExes = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
            {
                "WindowsTerminal.exe", "WindowsTerminalPreview.exe", "conhost.exe", "OpenConsole.exe", "wezterm-gui.exe",
                "alacritty.exe", "mintty.exe", "ConEmu.exe", "ConEmu64.exe", "Code.exe",
            };
            /// <summary>此刻的前台窗口（测试里换成假的：测试窗口不一定拿得到前台）</summary>
            public static Func<IntPtr> ForegroundWindow = FullscreenNative.GetForegroundWindow;
            /// <summary>屏幕上的顶层窗口，从最上面的往下（EnumWindows 的顺序）。只枚举，不分类：分类要开进程，在回调外做</summary>
            public static List<IntPtr> TopLevelWindows()
            {
                var list = new List<IntPtr>();
                Native.EnumWindows((h, _) => { list.Add(h); return true; }, IntPtr.Zero);
                return list;
            }
            /// <summary>窗口所属进程的可执行文件名（测试里换成假的）</summary>
            public static Func<IntPtr, string> ExeOfWindow = h =>
            {
                Native.GetWindowThreadProcessId(h, out var pid);
                var path = PathOf(pid);
                return path == null ? null : System.IO.Path.GetFileName(path);
            };
            [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
            [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
            /// <summary>h 还是个窗口、而且还属于记下它时的那个进程（pid）：窗口关了、或句柄被别的进程的窗口拿去用就不是</summary>
            public static bool IsSameProcessWindow(IntPtr h, uint pid)
            {
                if (!IsWindow(h)) return false;
                Native.GetWindowThreadProcessId(h, out var now);
                return now == pid;
            }
            /// <summary>h 的顶层窗口（h 为空给 IntPtr.Zero）</summary>
            public static IntPtr RootOf(IntPtr h)
            {
                if (h == IntPtr.Zero) return IntPtr.Zero;
                var top = GetAncestor(h, 2);   // GA_ROOT
                return top == IntPtr.Zero ? h : top;
            }
            /// <summary>h 的顶层窗口已经显示出来、有标题了（新窗口先成为前台、过一会儿才显示）</summary>
            public static bool Presented(IntPtr h)
            {
                var top = RootOf(h);
                return top != IntPtr.Zero && Native.IsWindowVisible(top) && GetWindowTextLength(top) != 0;
            }
            /// <summary>h 的顶层窗口是终端机就给出它，不是就 IntPtr.Zero。要看得见、有标题、不是工具窗口（同 FindClaudeMain：挡掉空白的阴影窗口和弹出的小窗）</summary>
            public static IntPtr TerminalOf(IntPtr h) => TerminalOf(h, out _);
            /// <summary>isCode：它是 VS Code。设置里「VS Code」选了「不算」时 VS Code 不是终端机</summary>
            public static IntPtr TerminalOf(IntPtr h, out bool isCode)
            {
                isCode = false;
                var top = RootOf(h);
                if (top == IntPtr.Zero || !Presented(top) || (Native.GetWindowLong(top, -20) & 0x80) != 0) return IntPtr.Zero;   // 0x80 = WS_EX_TOOLWINDOW
                var exe = ExeOfWindow(top);
                if (exe == null || !TerminalExes.Contains(exe)) return IntPtr.Zero;
                isCode = string.Equals(exe, "Code.exe", StringComparison.OrdinalIgnoreCase);
                if (isCode && VsCodeMode() == "off") { isCode = false; return IntPtr.Zero; }
                return top;
            }
            /// <summary>设置里「VS Code」怎么算：panel 只要终端区域 / window 整个窗口 / off 不算终端机（测试里换成假的）</summary>
            public static Func<string> VsCodeMode = () => Store.VsCodeFollow;

            static string PathOf(uint pid)
            {
                var h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
                if (h == IntPtr.Zero) return null;
                try { var sb = new StringBuilder(1024); int n = sb.Capacity; return QueryFullProcessImageName(h, 0, sb, ref n) ? sb.ToString() : null; }
                finally { CloseHandle(h); }
            }

            /// <summary>Claude 桌面端的进程（商店版 WindowsApps\Claude_*\app\Claude.exe 或安装版 AnthropicClaude\app-*\claude.exe，见 ClaudeDesktop）；名字同样叫 claude.exe 的 Claude Code 命令行不算</summary>
            public static HashSet<uint> ClaudeAppPids()
            {
                var set = new HashSet<uint>();
                foreach (var p in System.Diagnostics.Process.GetProcessesByName("claude"))
                {
                    try
                    {
                        var path = PathOf((uint)p.Id);
                        if (ClaudeDesktop.IsAppExe(path)) set.Add((uint)p.Id);
                    }
                    catch { }
                    finally { p.Dispose(); }
                }
                return set;
            }

            /// <summary>Claude 的主窗口：Chrome_WidgetWin_1、有标题、不是工具窗口，挑最大的</summary>
            public static IntPtr FindClaudeMain(HashSet<uint> pids)
            {
                IntPtr best = IntPtr.Zero; long bestArea = 0;
                Native.EnumWindows((h, _) =>
                {
                    Native.GetWindowThreadProcessId(h, out var pid);
                    if (!pids.Contains(pid) || !Native.IsWindowVisible(h)) return true;
                    var sb = new StringBuilder(64); GetClassName(h, sb, 64);
                    if (sb.ToString() != "Chrome_WidgetWin_1" || GetWindowTextLength(h) == 0) return true;
                    if ((Native.GetWindowLong(h, -20) & 0x80) != 0) return true;   // WS_EX_TOOLWINDOW
                    if (!Native.GetWindowRect(h, out var r)) return true;
                    long a = (long)(r.Right - r.Left) * (r.Bottom - r.Top);
                    if (a > bestArea) { bestArea = a; best = h; }
                    return true;
                }, IntPtr.Zero);
                return best;
            }

            /// <summary>把她放在 Claude 窗口上方（不置顶）：已经在 Claude 上面连着的那一段里（中间只隔着看不见的窗口、同组的桌宠）就不动，
            /// 免得每 0.1 秒都重排一次；掉出队伍了才插回 Claude 正上方。规则见 ZOrderRule.InClaudeStack</summary>
            /// <param name="async">从后台线程调时用 SWP_ASYNCWINDOWPOS：交给窗口所在线程去处理，不在这里等</param>
            public static void PlaceAbove(IntPtr pet, IntPtr claude, bool async = false)
            {
                if (claude == IntPtr.Zero) return;
                // 看不见的窗口不算：WPF 给她配的隐形属主窗口总夹在她和 Claude 之间，只比紧挨着的那个就永远不成立，
                // 右键菜单（同一个界面线程）的三级盖住一级时会一闪一闪露出一级。同组的另一只也不算：不然两只来回插队
                if (ZOrderRule.InClaudeStack(Above(claude), pet, claude)) return;
                var prev = GetWindow(claude, 3);   // GW_HWNDPREV：紧挨在 Claude 上面的那个窗口
                var after = IntPtr.Zero;           // HWND_TOP：普通窗口里的最上面
                if (prev != IntPtr.Zero && (Native.GetWindowLong(prev, -20) & 0x8) == 0) after = prev;   // 0x8 = WS_EX_TOPMOST
                Native.SetWindowPos(pet, after, 0, 0, 0, 0, 0x1 | 0x2 | 0x10 | (async ? 0x4000u : 0));   // NOSIZE | NOMOVE | NOACTIVATE (| ASYNCWINDOWPOS)
            }
            // ---- 显示器工作区（桌面模式用）：按物理像素，和窗口位置同一套坐标 ----
            [StructLayout(LayoutKind.Sequential)] struct POINT { public int x, y; }
            [StructLayout(LayoutKind.Sequential)] struct MONITORINFO { public int cbSize; public Native.RECT rcMonitor, rcWork; public uint dwFlags; }
            [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);
            [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(POINT p, uint flags);
            [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr monitor, ref MONITORINFO info);
            [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
            static bool WorkOf(IntPtr monitor, out Native.RECT r)
            {
                r = default;
                if (monitor == IntPtr.Zero) return false;
                var mi = new MONITORINFO { cbSize = Marshal.SizeOf(typeof(MONITORINFO)) };
                if (!GetMonitorInfo(monitor, ref mi)) return false;
                r = mi.rcWork;
                return r.Right > r.Left && r.Bottom > r.Top;
            }
            /// <summary>窗口所在显示器的工作区；atCursor = 按鼠标所在的显示器（拖着她的时候）</summary>
            public static bool WorkArea(IntPtr hwnd, bool atCursor, out Native.RECT r)
            {
                if (atCursor && GetCursorPos(out var p)) return WorkOf(MonitorFromPoint(p, 2), out r);   // MONITOR_DEFAULTTONEAREST
                return WorkOf(MonitorFromWindow(hwnd, 2), out r);
            }
            /// <summary>某个点所在（最近）的显示器的工作区；primary = 主显示器</summary>
            public static bool WorkAreaAt(int x, int y, out Native.RECT r, bool primary = false) =>
                WorkOf(MonitorFromPoint(new POINT { x = x, y = y }, primary ? 1u : 2u), out r);   // 1 = MONITOR_DEFAULTTOPRIMARY

            [DllImport("winmm.dll")] public static extern uint timeBeginPeriod(uint ms);
            [DllImport("winmm.dll")] public static extern uint timeEndPeriod(uint ms);
        }
    }
}
