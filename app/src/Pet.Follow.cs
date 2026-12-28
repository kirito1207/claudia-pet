using System;
using System.Collections.Generic;
using System.Linq;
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
        const int DefaultOffRight = 40, DefaultOffBottom = 100;
        static int HomeOffRight => DefaultOffRight + PetIndex * StaggerX;   // 多开的几只默认往左错开
        int offRight = HomeOffRight, offBottom = DefaultOffBottom;
        Native.RECT? lastClaude;
        bool shownInClaude, dragging;
        IntPtr claudeHwnd = IntPtr.Zero;
        HashSet<uint> claudePids = new HashSet<uint>();
        DateTime pidsAt = DateTime.MinValue, claudeSeenAt = DateTime.MinValue;
        DateTime followSince = DateTime.UtcNow;
        bool wasStandalone;

        /// <summary>现在看不到 Claude 窗口：没开，或者开着但收进了托盘（最小化不算：最小化时她照旧跟着藏起来）</summary>
        bool ClaudeAway() => claudePids.Count == 0 || claudeHwnd == IntPtr.Zero
            || !Native.IsWindowVisible(claudeHwnd) && !FollowNative.IsIconic(claudeHwnd);

        /// <summary>该待在哪：选了桌面就桌面；独立运行时，选了 Claude 窗口但现在看不到 Claude，先待在桌面上（不改存着的设置）</summary>
        bool WantDesktop() => OnDesktop || Store.Standalone && ClaudeAway();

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
            var desk = WantDesktop();
            if (desk != desktopMode) SwitchArea(desk);
        }

        void StartFollow()
        {
            Every(TimeSpan.FromMilliseconds(100), FollowTick);
            // 切换窗口时 Claude 被激活，系统会把它提到最上面、压住桌宠，等下一次 FollowTick（最多 0.1 秒）才摆回来：
            // 别的窗口盖过又移开、点回 Claude 时她会消失一下再出现（2026-11-07 用户说「窗口覆盖的时候会闪」，实测压在下面约 60 ms）。
            // 前台换了不一定马上提：Claude 是在激活之后才把自己提到最上面的（实测前台事件到时它还没动）。
            // 所以前台一换，接下来 0.5 秒由后台线程每 1 毫秒查一次，被压住就摆回去：按界面线程每帧查（16 毫秒一次）实测仍压住 10–30 毫秒。
            // 后台线程只调 Windows 的窗口函数，摆位置用 SWP_ASYNCWINDOWPOS（不等界面线程处理完）；平时不跑，只在切换窗口后跑 0.5 秒
            foregroundHook = FollowNative.OnForeground(() =>
            {
                // 桌面模式：前台换了就重摆层级（被别的置顶窗口挤下去时钉回来、不置顶时让到新前台窗口后面、刚进独占全屏时让开）。
                // 回调在界面线程上（WINEVENT_OUTOFCONTEXT）；新窗口有时激活后才把自己提上来，0.3 秒后再摆一次
                if (desktopMode) { UpdateDeskLayer(); After(300, UpdateDeskLayer); }
                guardUntil = Environment.TickCount + 500;
                if (System.Threading.Interlocked.Exchange(ref guarding, 1) == 1) return;   // 已经在查了，延长时间就行
                new System.Threading.Thread(GuardLayer) { IsBackground = true, Name = "layer-guard" }.Start();
            });
        }
        IntPtr foregroundHook;
        volatile int guardUntil;
        int guarding;
        void GuardLayer()
        {
            FollowNative.timeBeginPeriod(1);   // Sleep(1) 真的睡 1 毫秒左右（默认可能 15 毫秒）
            try
            {
                while (unchecked(Environment.TickCount - guardUntil) <= 0)
                {
                    IntPtr pet = hwnd, claude = claudeHwnd;
                    if (shownInClaude && !concealed && !desktopMode && pet != IntPtr.Zero && claude != IntPtr.Zero) FollowNative.PlaceAbove(pet, claude, true);
                    System.Threading.Thread.Sleep(1);
                }
            }
            catch (Exception e) { Store.Log("层级守护出错: " + e.Message); }
            finally { FollowNative.timeEndPeriod(1); System.Threading.Interlocked.Exchange(ref guarding, 0); }
        }

        /// <summary>读上次拖到的位置（离 Claude 右下角多远）。窗口第一次摆进 Claude（PlaceInClaude）之前就要读，不然启动时按默认位置摆</summary>
        bool offsetsLoaded;
        void LoadFollowOffsets()
        {
            if (offsetsLoaded) return;
            offsetsLoaded = true;
            if (Store.Settings.TryGetValue("follow", out var f) && f is Dictionary<string, object> d)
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
                claudePids = FollowNative.ClaudeAppPids();
                claudeHwnd = claudePids.Count > 0 ? FollowNative.FindClaudeMain(claudePids) : IntPtr.Zero;
                CheckRunMode();
            }
            ReportViewing();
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

            WatchClaudeMoves();
            FollowPlace();
            UpdateFollowMark();
        }

        /// <summary>告诉网页你正在看哪个会话：Claude 窗口在前台时报它的标题（标题就是打开着的那个会话的名字），别的程序在前台时报空。
        /// 前台是她自己的窗口（右键菜单、设置）时不变。只在变了的时候报；网页重新加载后重报（见 Pet.cs）</summary>
        string viewingSent;
        void ReportViewing()
        {
            if (!ready) return;
            var title = FollowNative.ViewingTitle(FullscreenNative.GetForegroundWindow(), claudePids, FollowNative.MyPid, viewingSent ?? "");
            if (title == viewingSent) return;
            viewingSent = title;
            Js($"setViewing({Q(title)})");
        }

        /// <summary>窗口上贴「我跟着哪个 Claude 窗口」：跟同一个 Claude 的桌宠认得彼此，排成一组（见 ZOrderRule.InClaudeStack）。
        /// 藏起来、不在 Claude 里（挪到屏幕外、切到桌面上）就撕掉，换了 Claude 窗口就换。只在变了的时候动</summary>
        IntPtr markedFor;
        void UpdateFollowMark()
        {
            if (hwnd == IntPtr.Zero) return;
            var want = shownInClaude && !concealed && !desktopMode ? claudeHwnd : IntPtr.Zero;
            if (want == markedFor) return;
            markedFor = want;
            FollowNative.Mark(hwnd, want);
        }

        // Claude 窗口被拖动、改大小时，系统每挪一下就发一次「位置变了」。原来只靠每 0.1 秒查一次，
        // 她是一格一格跳着跟的（2026-11-10 用户说窗口跟随「一卡一卡」）。现在一收到通知就摆。
        // 只挂在 Claude 主窗口所在的进程上：挂全系统的话连鼠标移动都会报。0.1 秒一次的检查照旧，兜住漏掉的情况
        IntPtr moveHook;
        uint moveHookPid;
        void WatchClaudeMoves()
        {
            uint pid = 0;
            if (claudeHwnd != IntPtr.Zero) Native.GetWindowThreadProcessId(claudeHwnd, out pid);
            if (pid == moveHookPid) return;
            if (moveHook != IntPtr.Zero) { FollowNative.Unhook(moveHook); moveHook = IntPtr.Zero; }
            moveHookPid = pid;
            if (pid == 0) return;
            moveHook = FollowNative.OnLocation(pid, h => { if (h == claudeHwnd && !desktopMode) FollowPlace(); });
            if (moveHook == IntPtr.Zero) Store.Log("没能挂上 Claude 窗口的移动通知，仍按 0.1 秒一次跟随");
        }

        /// <summary>按 Claude 窗口现在的位置把她摆好：定时检查和 Claude 窗口挪动时都走这里</summary>
        void FollowPlace()
        {
            if (hwnd == IntPtr.Zero) return;
            if (desktopMode) { DesktopPlace(); return; }
            Native.GetWindowRect(hwnd, out var pr);
            int w = pr.Right - pr.Left, h = pr.Bottom - pr.Top;
            if (!ClaudeRect(out var c))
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
            if (!concealed) FollowNative.PlaceAbove(hwnd, claudeHwnd);
        }

        static bool Same(Native.RECT a, Native.RECT b) => a.Left == b.Left && a.Top == b.Top && a.Right == b.Right && a.Bottom == b.Bottom;

        /// <summary>Claude 主窗口在屏幕上、没最小化时给出它的范围（不含系统画的阴影）</summary>
        bool ClaudeRect(out Native.RECT r)
        {
            r = default;
            if (claudeHwnd == IntPtr.Zero || !Native.IsWindowVisible(claudeHwnd) || FollowNative.IsIconic(claudeHwnd)) return false;
            if (FollowNative.DwmGetWindowAttribute(claudeHwnd, 9, out r, Marshal.SizeOf(typeof(Native.RECT))) == 0) return r.Right > r.Left;
            return Native.GetWindowRect(claudeHwnd, out r) && r.Right > r.Left;
        }

        /// <summary>启动时 / 回到默认位置：窗口一出来就直接摆进 Claude 窗口（找不到 Claude 就先放屏幕外），不先在别处闪一下</summary>
        void PlaceInClaude()
        {
            LoadFollowOffsets();
            pidsAt = DateTime.UtcNow;
            claudePids = FollowNative.ClaudeAppPids();
            claudeHwnd = claudePids.Count > 0 ? FollowNative.FindClaudeMain(claudePids) : IntPtr.Zero;
            PlaceAtOffsets();
        }

        /// <summary>按存着的离右下角多远摆进 claudeHwnd 的窗口（找不到就放屏幕外）</summary>
        void PlaceAtOffsets()
        {
            Native.GetWindowRect(hwnd, out var pr);
            int w = pr.Right - pr.Left, h = pr.Bottom - pr.Top;
            if (!ClaudeRect(out var c)) { Native.MoveTo(hwnd, -10000, -10000); shownInClaude = false; return; }
            int x = c.Right - w - offRight, y = c.Bottom - h - offBottom;
            if (KnownBodyMargins() != null) ClampToArea(c, w, h, ref x, ref y);   // 存下的位置：本体范围未知时先原样摆，网页报来后由 FollowPlace 夹
            Native.MoveTo(hwnd, x, y);
            lastClaude = c; shownInClaude = true;
            if (!concealed) FollowNative.PlaceAbove(hwnd, claudeHwnd);
        }

        /// <summary>拖完松手：拖出 Claude 窗口就推回来，并记下离右下角多远（下次启动、Claude 窗口挪了都按这个位置）</summary>
        void SaveFollowOffsets()
        {
            if (KnownBodyMargins() == null || !ClaudeRect(out var c)) return;   // 本体范围未知时不存：这时的位置是启动时原样摆的，不是拖出来的
            Native.GetWindowRect(hwnd, out var pr);
            int w = pr.Right - pr.Left, h = pr.Bottom - pr.Top;
            int x = pr.Left, y = pr.Top;
            ClampToArea(c, w, h, ref x, ref y);
            if (x != pr.Left || y != pr.Top) Native.MoveTo(hwnd, x, y);
            offRight = c.Right - (x + w); offBottom = c.Bottom - (y + h);
            lastClaude = c;
            Store.Settings["follow"] = new Dictionary<string, object> { ["right"] = offRight, ["bottom"] = offBottom };
            Store.SaveSettingsSoon();   // 缩放动画每一帧都会来，停下再写
        }

        void ResetFollowOffsets()
        {
            if (desktopMode) { Store.Settings.Remove("desk"); Store.SaveSettings(); PlaceOnDesktop(); return; }
            offRight = HomeOffRight; offBottom = DefaultOffBottom;
            Store.Settings.Remove("follow"); Store.SaveSettings();
            PlaceInClaude();
        }

        // ---------------- 待在桌面上 ----------------
        // 照 dsh-pet 的桌面模式：始终置顶；活动范围是她所在那块显示器的工作区（不含任务栏），拖着她时按鼠标所在的显示器算，
        // 这样能拖到另一块屏幕上，松手后就在那块屏幕里飞和落地。位置按屏幕上的绝对像素记（settings 的 desk）。
        // 置顶会被别的置顶窗口挤掉（dsh-pet 的 topmost-watchdog.js 记过这个现场），所以每 5 秒重新钉一次：不挪、不抢焦点
        volatile bool desktopMode;
        DateTime deskLayerAt = DateTime.MinValue;
        int deskLayerChecks;
        string lastCoveredBy;

        /// <summary>她能活动的范围：窗口模式是 Claude 窗口，桌面模式是显示器工作区</summary>
        bool AreaRect(out Native.RECT r) => desktopMode ? FollowNative.WorkArea(hwnd, dragging, out r) : ClaudeRect(out r);

        // 窗口比人物大（头顶留着气泡，左右给动作留空：派活的小布偶会跑到人物两边，2026-11-24 窗口从 260 加宽到 330，11-26 再加到 380）。
        // 碰边、走到边、夹回看得见的地方都按人物本体算，不按窗口边，不然人离屏幕边还空着一截就被弹回来（同 Linux 版 body_margins）。
        // 本体 = 网页报来的 bodyRect；拖动、飞行时用开始那一刻的，免得边界跟着气泡变来变去。
        // b = 脚底到窗口底边的空位：窗口底下留给名牌、额度的那块，网页报 feetGap = 这块里没被文字占用的那段：名牌和额度都不显示时脚就能贴到底边，显示时只留文字实际占的高度
        (int l, int t, int r, int b)? motionMargins;
        double feetGap;   // 网页报来的脚底到画布底边多远（画布像素），随 hitRects 一起来（见 AcceptHitReport）
        // 网页还没报过能点到的区域（刚启动、刚换页）时本体范围未知：返回 null；碰边的地方按 (0, 0, 0) 算，要保存的位置、读回来的位置不能按这个夹
        (int l, int t, int r, int b)? KnownBodyMargins()
        {
            if ((dragging || flying) && motionMargins.HasValue) return motionMargins.Value;
            if (Host == null || hitRects == null || pageW <= 0) return null;
            double[] best = null;
            foreach (var o in bodyRect != null ? new object[] { bodyRect } : hitRects)   // 旧网页不报本体：退回最大的那块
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
        /// <summary>窗口在 r 时脚是不是站在底边上（b = 脚下的空位）。差 2 像素内都算：取整、改窗口大小时有误差。没在摆着或本体范围未知时不算</summary>
        bool OnFloor(Native.RECT r, int b) => shownInClaude && KnownBodyMargins() != null && AreaRect(out var a)
            && Math.Abs(r.Top - FeetFloor(a, r.Bottom - r.Top, BodyMargins().t, b)) <= 2;

        /// <summary>网页报来的脚底空位变了（名牌、额度开关，文字大小）：站在旧地板上的她落到新地板，别处的只按新地板夹；
        /// 位置是存下的离右下角多远，不跟着改的话下次 Claude 窗口一动她又跳回旧的高度。横向不动。没在摆着（藏着、拖着、飞着）或本体范围未知时不管</summary>
        void ReplaceForFeetGap(int oldB)
        {
            if (dragging || flying || !shownInClaude || KnownBodyMargins() == null || !AreaRect(out var a) || !Native.GetWindowRect(hwnd, out var pr)) return;
            var (_, mt, _, mb) = BodyMargins();
            int w = pr.Right - pr.Left, h = pr.Bottom - pr.Top, x = pr.Left, y = pr.Top;
            if (OnFloor(pr, oldB)) y = FeetFloor(a, h, mt, mb);
            ClampToArea(a, w, h, ref x, ref y);
            if (x == pr.Left && y == pr.Top) return;
            Native.MoveTo(hwnd, x, y);
            if (desktopMode) SaveDeskPosition(); else SaveFollowOffsets();
        }

        void PlaceHome() { if (desktopMode) PlaceOnDesktop(); else PlaceInClaude(); }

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
            /// <summary>前台窗口换了就调 a（EVENT_SYSTEM_FOREGROUND；WINEVENT_OUTOFCONTEXT，自己进程的不算）</summary>
            public static IntPtr OnForeground(Action a)
            {
                foregroundProc = (_, __, ___, ____, _____, ______, _______) => { try { a(); } catch (Exception e) { Store.Log("前台切换处理出错: " + e.Message); } };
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
            [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
            public static void Unhook(IntPtr hook) { try { UnhookWinEvent(hook); } catch { } }
            [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
            // 窗口标记：贴在自己窗口上的「我跟着哪个 Claude 窗口」，别的进程（同组的桌宠）也读得到
            [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool SetProp(IntPtr h, string name, IntPtr data);
            [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetProp(IntPtr h, string name);
            [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr RemoveProp(IntPtr h, string name);
            const string FollowMark = "ClaudiaFollowing";
            public static void Mark(IntPtr pet, IntPtr claude) { if (claude == IntPtr.Zero) RemoveProp(pet, FollowMark); else SetProp(pet, FollowMark, claude); }

            const string MenuMark = "ClaudiaMenu";
            /// <summary>给右键菜单、托盘菜单贴标记，别的进程的桌宠也认得出来</summary>
            public static void MarkMenu(IntPtr menu) => SetProp(menu, MenuMark, new IntPtr(1));
            /// <summary>开着的桌宠菜单（含子菜单，哪只桌宠的都算）里排在最下面的窗口，没开是 0。还没置顶的不算：插到它下面会丢掉自己的置顶</summary>
            public static IntPtr OpenMenu()
            {
                var menu = IntPtr.Zero;
                Native.EnumWindows((w, _) =>   // 从最上面往下数
                {
                    if (Native.IsWindowVisible(w) && GetProp(w, MenuMark) != IntPtr.Zero && (Native.GetWindowLong(w, Native.GWL_EXSTYLE) & 0x8 /* WS_EX_TOPMOST */) != 0) menu = w;
                    return true;
                }, IntPtr.Zero);
                return menu;
            }

            /// <summary>从紧挨 Claude 的那个窗口往上，依次给出 (窗口, 看不看得见, 标记)；最多看 64 个，够用了</summary>
            static IEnumerable<(IntPtr, bool, IntPtr)> Above(IntPtr claude)
            {
                var h = GetWindow(claude, 3);   // GW_HWNDPREV：紧挨在上面的那个
                for (var n = 0; h != IntPtr.Zero && n < 64; n++, h = GetWindow(h, 3))
                    yield return (h, Native.IsWindowVisible(h), GetProp(h, FollowMark));
            }
            [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
            [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextLength(IntPtr h);
            [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int max);
            public static readonly uint MyPid = (uint)System.Diagnostics.Process.GetCurrentProcess().Id;
            /// <summary>前台窗口是 Claude 桌面端的就返回它的标题，是自己的就返回 before（不变），别的程序返回空</summary>
            public static string ViewingTitle(IntPtr front, HashSet<uint> claude, uint me, string before)
            {
                if (front == IntPtr.Zero) return "";
                Native.GetWindowThreadProcessId(front, out var pid);
                if (pid == me) return before;
                if (!claude.Contains(pid)) return "";
                var s = new StringBuilder(512);
                GetWindowText(front, s, s.Capacity);
                return s.ToString();
            }
            [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out Native.RECT r, int size);
            [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
            [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
            [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool QueryFullProcessImageName(IntPtr h, int flags, StringBuilder name, ref int size);
            const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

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

            /// <summary>正开着的桌面端本体的路径</summary>
            public static List<string> ClaudeAppPaths() => ClaudeAppPids().Select(PathOf).Where(p => !string.IsNullOrEmpty(p)).Distinct(StringComparer.OrdinalIgnoreCase).ToList();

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
                // NOOWNERZORDER：右键菜单算她窗口的附属窗口，菜单开着时不带这个，系统说成功、其实不挪她（2026-12-27 实测）
                Native.SetWindowPos(pet, after, 0, 0, 0, 0, 0x1 | 0x2 | 0x10 | 0x200 | (async ? 0x4000u : 0));   // NOSIZE | NOMOVE | NOACTIVATE | NOOWNERZORDER (| ASYNCWINDOWPOS)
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
