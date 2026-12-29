using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Threading;

namespace Claudia
{
    // Test-only partial class: calls the real mouse-up handoff against an unshown DirectHost HWND.
    sealed partial class Pet
    {
        public static void TestHandoff()
        {
            var policy = new TaskNoticePolicy(100);
            Check(!policy.Accept("old", "complete", 99, 101, true, false, true), "Startup replay was not suppressed");
            Check(!policy.Accept("front", "waiting", 101, 101, true, true, true), "Foreground notification was not suppressed");
            Check(!policy.Accept("front", "waiting", 101, 102, true, false, true), "Suppressed event replayed later");
            Check(policy.Accept("one", "complete", 102, 102, true, false, true), "Fresh completion was suppressed");
            Check(!policy.Accept("one", "complete", 102, 112, true, false, true), "Duplicate event replayed");
            Check(!policy.Accept("burst", "complete", 103, 103, true, false, true), "Burst was not coalesced");
            Check(!policy.Accept("off", "error", 104, 104, false, false, true), "Disabled category notified");
            Check(policy.Accept("anywhere", "waiting", 113, 113, true, true, false), "Always-notify option failed");
            Console.WriteLine("PASS: notification freshness, foreground gating, duplicate/burst suppression and category switches");
            Store.Settings = new Dictionary<string, object>(); // Test process only; no user files touched.

            // Hit rectangles arrive in canvas pixels and must reach the window in physical pixels (window width / canvas width).
            var input = new Pet(null) { Host = new DirectHost("test", 380, 362), ready = true };   // 380 = default canvas width (Pet.BaseWidth)
            input.hitRects = new object[] { new object[] { 10, 15, 50, 30 } };
            input.UpdateHitRects();
            var applied = input.Host.HitRects;
            Check(applied.Count == 1 && applied[0] == new Rectangle(10, 15, 50, 30), "Reported hit rectangle was not applied");
            input.UpdateHitRects();
            Check(ReferenceEquals(input.Host.HitRects, applied), "Unchanged hit geometry was rebuilt");
            input.Host.Width = 760;   // twice the 380 canvas
            input.UpdateHitRects();
            Check(input.Host.HitRects.Count == 1 && input.Host.HitRects[0] == new Rectangle(20, 30, 100, 60), "Cached hit rectangle was not rescaled");
            input.Host.Dispose();
            Console.WriteLine("PASS: reported hit geometry is reused and rescaled on resize");

            foreach (var direction in new[] { -1, 1 })
            {
                var pet = new Pet(null);
                pet.Host = new DirectHost("test", 260, 362) { Bounds = new Rectangle(400, 300, 260, 362) };
                var moves = 0;
                pet.Host.MessageHook = (msg, wp) => { if (msg == 0x0046) moves++; return false; };   // WM_WINDOWPOSCHANGING
                pet.hwnd = pet.Host.Handle;   // creates the HWND without showing it
                Native.GetWindowRect(pet.hwnd, out var before);
                pet.motionId = 73;
                pet.dragging = true;
                pet.dragTick0 = Environment.TickCount;
                pet.EndDrag();
                Native.GetWindowRect(pet.hwnd, out var after);
                Check(before.Left == after.Left && before.Top == after.Top, "Mouse-up moved the actual HWND");
                Check(pet.flying && !pet.dragging, "Host failed to enter flight handoff");
                // A delayed pre-release browser frame must never pull the window backwards.
                pet.AcceptMotion(new Dictionary<string, object> { ["id"] = 73, ["phase"] = "drag", ["x"] = before.Left - 50, ["y"] = before.Top });
                Native.GetWindowRect(pet.hwnd, out after);
                Check(after.Left == before.Left, "Late drag frame was accepted after release");
                pet.AcceptMotion(new Dictionary<string, object> { ["id"] = 73, ["phase"] = "flight", ["x"] = before.Left + direction * 10, ["y"] = before.Top });
                Native.GetWindowRect(pet.hwnd, out after);
                Check(after.Left == before.Left + direction * 10, "Flight frame was not applied");
                Check(moves > 0, "The HWND did not report a position change");
                var appliedMoves = moves;
                pet.AcceptMotion(new Dictionary<string, object> { ["id"] = 73, ["phase"] = "flight", ["x"] = after.Left + 0.2, ["y"] = after.Top });
                Check(moves == appliedMoves, "Duplicate rounded flight position moved the HWND again");
                pet.AcceptMotion(new Dictionary<string, object> { ["id"] = 72, ["phase"] = "flight", ["x"] = before.Left - direction * 100, ["y"] = before.Top });
                Native.GetWindowRect(pet.hwnd, out after);
                Check(after.Left == before.Left + direction * 10, "Old gesture frame was accepted");
                pet.StopMotion(false);
                pet.Host.Dispose();
            }
            Console.WriteLine("PASS: real DirectHost handoff preserves position and skips stale and duplicate window moves");
        }
        // A saved desktop position is kept while the page has not reported the body yet (margins unknown), and clamped by the body once it has.
        public static void TestDeskPosition()
        {
            Native.RECT area;
            if (!FollowNative.WorkAreaAt(0, 0, out area, primary: true)) throw new Exception("No primary work area");
            const int windowWidth = 608, windowHeight = 579;   // 380 x 362 canvas at size 1.6
            Check(area.Right - area.Left >= windowWidth + 200 && area.Bottom - area.Top >= windowHeight, "Primary work area too small for the desk position test");
            var hits = new object[] { new object[] { 106, 15, 169, 300 } };   // body 106..275 in canvas px: margins left 170, top 24, right 168 at width 608

            Pet Create(int savedX, int savedY)
            {
                Store.Settings = new Dictionary<string, object> { ["desk"] = new Dictionary<string, object> { ["x"] = savedX, ["y"] = savedY } };
                var pet = new Pet(null) { Host = new DirectHost("test", windowWidth, windowHeight) { Bounds = new Rectangle(area.Left + 100, area.Top + 100, windowWidth, windowHeight) } };
                pet.hwnd = pet.Host.Handle;
                pet.desktopMode = true;
                return pet;
            }
            int Left(Pet pet) { Native.GetWindowRect(pet.hwnd, out var r); return r.Left; }
            int Top(Pet pet) { Native.GetWindowRect(pet.hwnd, out var r); return r.Top; }
            int SavedX() => Convert.ToInt32(((Dictionary<string, object>)Store.Settings["desk"])["x"]);

            var kept = Create(area.Left - 150, area.Top);
            kept.PlaceOnDesktop();
            Check(Left(kept) == area.Left - 150 && Top(kept) == area.Top, "Saved desk position was clamped by the window edge before the body was known");
            kept.DesktopPlace();
            Check(Left(kept) == area.Left - 150, "Periodic clamp moved the window before the body was known");
            kept.SaveDeskPosition();
            Check(SavedX() == area.Left - 150, "Desk position was rewritten before the body was known");
            kept.hitRects = hits;
            kept.ready = true;
            kept.UpdateHitRects();
            kept.DesktopPlace();
            Check(Left(kept) == area.Left - 150, "Body inside the work area was moved once the body was known");
            kept.SaveDeskPosition();
            Check(SavedX() == area.Left - 150, "Valid desk position changed after the body was known");
            kept.Host.Dispose();

            var off = Create(area.Left - 200, area.Top);   // body 30 px past the left edge; the window centre stays on the primary monitor whatever sits to its left
            off.PlaceOnDesktop();
            Check(Left(off) == area.Left - 200, "Off-screen saved position was clamped before the body was known");
            off.hitRects = hits;
            off.ready = true;
            off.UpdateHitRects();
            off.DesktopPlace();
            Check(Left(off) == area.Left - 170, "Off-screen saved position was not pulled back by the body bounds");
            off.Host.Dispose();
            Console.WriteLine("PASS: desk position survives startup before the body is reported, and an off-screen one is pulled back by the body");
        }
        // With the nameplate and the quota both hidden the page reports feetGap (feet to canvas bottom), and the feet may go down to the area's bottom edge:
        // ClampToArea, the drag/throw floor (MotionGeometry maxY) and the default desk spot use it. With either shown the page reports 0 and the window bottom is the floor.
        public static void TestFeetOnBottom()
        {
            if (!FollowNative.WorkAreaAt(0, 0, out var area, primary: true)) throw new Exception("No primary work area");
            const int windowWidth = 608, windowHeight = 579, gap = 71;   // 380 x 362 canvas at size 1.6; 71 canvas px from the feet to the canvas bottom
            var mb = (int)Math.Round(gap * (double)windowWidth / 380);
            var hits = new object[] { new object[] { 106, 15, 169, 300 } };
            var oldSettings = Store.Settings;
            try
            {
                Store.Settings = new Dictionary<string, object>();
                Pet Create()
                {
                    var pet = new Pet(null) { Host = new DirectHost("test", windowWidth, windowHeight) { Bounds = new Rectangle(area.Left + 100, area.Top + 100, windowWidth, windowHeight) } };
                    pet.hwnd = pet.Host.Handle;
                    pet.desktopMode = true;
                    pet.ready = true;
                    return pet;
                }
                void Report(Pet pet, object feet)
                {
                    var m = new Dictionary<string, object> { ["hitRects"] = hits };
                    if (feet != null) m["feetGap"] = feet;
                    pet.AcceptHitReport(hits, m);
                }
                int FloorY(Pet pet) { var x = area.Left; var y = area.Bottom + 5000; pet.ClampToArea(area, windowWidth, windowHeight, ref x, ref y); return y; }
                int MaxY(Pet pet) { pet.AreaRect(out var c); return Convert.ToInt32(((Dictionary<string, object>)pet.MotionGeometry())["maxY"]) - (c.Bottom - windowHeight); }
                int Top(Pet pet) { Native.GetWindowRect(pet.hwnd, out var r); return r.Top; }

                var hidden = Create();
                Report(hidden, gap);
                Check(hidden.BodyMargins().b == mb, "feetGap was not converted to window pixels: " + hidden.BodyMargins().b + " not " + mb);
                Check(FloorY(hidden) == area.Bottom - windowHeight + mb, "ClampToArea did not let the feet reach the bottom with the text hidden");
                Check(MaxY(hidden) == mb, "The drag and throw floor did not let the feet reach the bottom with the text hidden");
                hidden.PlaceOnDesktop();
                Check(Top(hidden) == area.Bottom - windowHeight + mb, "The default desk spot did not put the feet on the work area bottom with the text hidden");

                var shown = Create();
                Report(shown, 0);
                Check(shown.BodyMargins().b == 0 && FloorY(shown) == area.Bottom - windowHeight && MaxY(shown) == 0, "Text shown: the window bottom was not the floor");
                shown.PlaceOnDesktop();
                Check(Top(shown) == area.Bottom - windowHeight, "Text shown: the default desk spot moved off the window bottom");
                var plain = Create();
                Report(plain, null);
                Check(plain.BodyMargins().b == 0 && FloorY(plain) == area.Bottom - windowHeight, "A report without feetGap was not read as 0");
                var odd = Create();
                Report(odd, "x"); Check(odd.BodyMargins().b == 0, "A malformed feetGap was not read as 0");
                Report(odd, -5); Check(odd.BodyMargins().b == 0, "A negative feetGap was not read as 0");

                // the setting changes while the page keeps running: the report alone moves the pet (no tick, no resize), the way the live toggle reaches it
                int SavedDeskY() => Convert.ToInt32(((Dictionary<string, object>)Store.Settings["desk"])["y"]);
                hidden.DesktopPlace();
                Check(Top(hidden) == area.Bottom - windowHeight + mb, "Periodic clamp moved a pet that stands on the floor");
                Report(hidden, 0);
                Check(Top(hidden) == area.Bottom - windowHeight, "Showing the text did not lift the pet off the old floor when the report came");
                Check(SavedDeskY() == area.Bottom - windowHeight, "The lifted desk position was not saved");
                Report(hidden, gap);
                Check(Top(hidden) == area.Bottom - windowHeight + mb, "Hiding the text did not drop the pet standing on the floor when the report came");
                Check(SavedDeskY() == area.Bottom - windowHeight + mb, "The dropped desk position was not saved");
                Native.GetWindowRect(hidden.hwnd, out var parked);
                Native.MoveTo(hidden.hwnd, parked.Left, area.Top + 200);   // in the air: neither toggle may move it
                Report(hidden, 0); Report(hidden, gap);
                Check(Top(hidden) == area.Top + 200, "A pet in the air was moved by a text toggle");
                Native.MoveTo(hidden.hwnd, parked.Left, area.Bottom - windowHeight + mb - 1);   // one pixel above the floor still counts as standing
                Report(hidden, 0); Report(hidden, gap);
                Check(Top(hidden) == area.Bottom - windowHeight + mb, "A pet one pixel above the floor did not follow the floor down");
                hidden.dragging = true;
                Report(hidden, 0);
                Check(Top(hidden) == area.Bottom - windowHeight + mb, "A dragged pet was moved by a text toggle");
                hidden.dragging = false;
                // changing the pet size keeps the feet of a standing pet on the floor, and leaves one in the air at its height
                foreach (var feetGapNow in new[] { gap, 0 })
                {
                    var sized = Create(); Store.Settings.Remove("desk");   // not the spot the previous round left in the air
                    Report(sized, feetGapNow);
                    sized.PlaceOnDesktop();
                    foreach (var scale in new[] { 1.6, 0.6, 1.0 })
                    {
                        sized.ApplyScale(scale);
                        Native.GetWindowRect(sized.hwnd, out var r);
                        Check(Math.Abs(r.Bottom - sized.BodyMargins().b - area.Bottom) <= 1, "Size " + scale + " took the feet off the floor by " + (area.Bottom - r.Bottom + sized.BodyMargins().b) + " px (gap " + feetGapNow + ")");
                    }
                    Native.GetWindowRect(sized.hwnd, out var up); Native.MoveTo(sized.hwnd, up.Left, up.Top - 150);
                    sized.ApplyScale(1.2);
                    Native.GetWindowRect(sized.hwnd, out var now);
                    Check(now.Bottom == up.Bottom - 150, "Changing the size moved a pet in the air");
                    sized.Host.Dispose();
                }
                // the canvas changes first (another text size), the window follows: a standing pet stays on the floor, one in the air stays up
                foreach (var air in new[] { 0, 150 })
                {
                    var canvas = Create(); Store.Settings.Remove("desk");
                    canvas.SetCanvas(380, 410, 87); canvas.ApplyScale(1, Anchor.Feet); Report(canvas, 96); canvas.PlaceOnDesktop();
                    Native.GetWindowRect(canvas.hwnd, out var before); Native.MoveTo(canvas.hwnd, before.Left, before.Top - air);
                    canvas.SetCanvas(380, 362, 62); canvas.ApplyScale(1, Anchor.Feet); Report(canvas, 71);
                    Native.GetWindowRect(canvas.hwnd, out var after);
                    var gapNow = area.Bottom - (after.Bottom - canvas.BodyMargins().b);
                    Check(Math.Abs(gapNow - air) <= 2, "After a text size change the feet are " + gapNow + " px above the floor, not " + air);
                    canvas.Host.Dispose();
                }
                // first run: the pet is placed before the page reports where the feet are, and stands on the floor once it does; a spot the person chose is kept
                Store.Settings.Remove("desk");
                var first = Create(); first.PlaceOnDesktop(); Report(first, gap);
                Check(Top(first) == area.Bottom - windowHeight + mb, "First run: the feet were left above the floor");
                Store.Settings["desk"] = new Dictionary<string, object> { ["x"] = area.Left + 50, ["y"] = area.Top + 60 };
                var chosen = Create(); chosen.PlaceOnDesktop(); Report(chosen, gap);
                Check(Top(chosen) == area.Top + 60, "A saved spot was moved to the floor at startup");
                Store.Settings.Remove("desk");
                // a quota larger than the character: the character is what must stay on the screen
                var bigText = Create();
                var regions = new object[] { new object[] { 106, 100, 169, 189 }, new object[] { 0, 295, 396, 85 } };
                bigText.AcceptHitReport(regions, new Dictionary<string, object> { ["hitRects"] = regions, ["bodyRect"] = regions[0] });
                Check(bigText.BodyMargins().t == (int)Math.Round(100 * windowWidth / 380.0), "The quota was taken for the character: top margin " + bigText.BodyMargins().t);
                foreach (var wrong in new object[] { "x", new object[] { 1, 2 }, new object[] { 1, 2, "3", 4 }, null })
                {
                    bigText.AcceptHitReport(hits, new Dictionary<string, object> { ["hitRects"] = hits, ["bodyRect"] = wrong });
                    Check(bigText.BodyMargins().t == (int)Math.Round(15 * windowWidth / 380.0), "A malformed bodyRect was not ignored");
                }
                first.Host.Dispose(); chosen.Host.Dispose(); bigText.Host.Dispose();
                Check(!SlowDrag(1000, 60, 30) && !SlowDrag(200, 2, 150), "A normal or very short drag was reported as slow");
                Check(SlowDrag(1000, 12, 90) && SlowDrag(2000, 110, 400), "A slow drag was not reported");
                hidden.Host.Dispose(); shown.Host.Dispose(); plain.Host.Dispose(); odd.Host.Dispose();
            }
            finally { Store.Settings = oldSettings; }
            Console.WriteLine("PASS: feet reach the area bottom (clamp, drag/throw floor, default desk spot) only while the page reports no nameplate and no quota text; the window bottom is the floor otherwise; a text toggle moves a pet standing on the floor to the new floor when the report comes, leaves one in the air alone, and saves the desk position");
        }
        // The same toggle inside a Claude window: the pet is re-placed against the window once, the saved offset follows, and the next re-place from the offsets keeps the height.
        public static void TestFeetOnToggleFollow()
        {
            const int windowWidth = 608, windowHeight = 579, claudeWidth = 1200, claudeHeight = 800, gap = 71;
            var mb = (int)Math.Round(gap * (double)windowWidth / 380);
            var hits = new object[] { new object[] { 106, 15, 169, 300 } };
            if (!FollowNative.WorkAreaAt(0, 0, out var area, primary: true)) throw new Exception("No primary work area");
            var oldSettings = Store.Settings;
            try
            {
                using (var claude = new FakeClaude
                {
                    FormBorderStyle = System.Windows.Forms.FormBorderStyle.None, ShowInTaskbar = false, Opacity = 0,
                    StartPosition = System.Windows.Forms.FormStartPosition.Manual,
                    Bounds = new Rectangle(area.Left + 400, area.Top + 50, claudeWidth, claudeHeight),
                })
                {
                    claude.Show();
                    var probe = new Pet(null) { claudeHwnd = claude.Handle };
                    if (!probe.ClaudeRect(out var c)) throw new Exception("Fake Claude window is not visible");
                    Store.Settings = new Dictionary<string, object> { ["follow"] = new Dictionary<string, object> { ["right"] = 100, ["bottom"] = -mb } };   // feet on the Claude window bottom
                    var pet = new Pet(null) { Host = new DirectHost("test", windowWidth, windowHeight) { Bounds = new Rectangle(area.Left + 100, area.Top + 100, windowWidth, windowHeight) } };
                    pet.hwnd = pet.Host.Handle;
                    pet.claudeHwnd = claude.Handle;
                    pet.ready = true;
                    pet.LoadFollowOffsets();
                    int Top() { Native.GetWindowRect(pet.hwnd, out var r); return r.Top; }
                    int SavedBottom() => Convert.ToInt32(((Dictionary<string, object>)Store.Settings["follow"])["bottom"]);
                    void Report(double feet) => pet.AcceptHitReport(hits, new Dictionary<string, object> { ["hitRects"] = hits, ["feetGap"] = feet });
                    void Replace() { pet.lastClaude = null; pet.FollowPlace(); }

                    pet.PlaceAtOffsets();
                    Report(gap);   // the first report is the startup one
                    Check(Top() == c.Bottom - windowHeight + mb, "Startup: the feet were not on the Claude window bottom with the text hidden");
                    Report(0);
                    Check(Top() == c.Bottom - windowHeight, "Showing the text did not lift the pet in the Claude window when the report came");
                    Check(SavedBottom() == 0, "The lifted follow offset was not saved: " + SavedBottom());
                    Replace();
                    Check(Top() == c.Bottom - windowHeight, "Re-placing from the offsets lost the height after showing the text");
                    Report(gap);
                    Check(Top() == c.Bottom - windowHeight + mb, "Hiding the text did not drop the pet in the Claude window when the report came");
                    Check(SavedBottom() == -mb, "The dropped follow offset was not saved: " + SavedBottom());
                    Replace();
                    Check(Top() == c.Bottom - windowHeight + mb, "Re-placing from the offsets lost the height after hiding the text");
                    pet.Host.Dispose();
                }
            }
            finally { Store.Settings = oldSettings; }
            Console.WriteLine("PASS: toggling the text moves a pet in the Claude window to the new floor when the report comes, saves the follow offset, and re-placing from the offsets keeps the height");
        }
        public static void TestViewingTitle()
        {
            using (var claude = new FakeClaude { Text = "修登录页 — Claude", ShowInTaskbar = false })
            {
                var mine = new HashSet<uint> { FollowNative.MyPid }; var none = new HashSet<uint>();
                Check(FollowNative.ViewingTitle(claude.Handle, mine, 0, "") == "修登录页 — Claude", "The title of the Claude window in front was not read");
                Check(FollowNative.ViewingTitle(claude.Handle, none, 0, "x") == "", "Another program in front still counted as looking at a session");
                Check(FollowNative.ViewingTitle(claude.Handle, mine, FollowNative.MyPid, "before") == "before", "Her own menu or settings window changed what is being viewed");
                Check(FollowNative.ViewingTitle(IntPtr.Zero, mine, 0, "x") == "", "No window in front was not read as nothing");
            }
            Console.WriteLine("PASS: the title of the Claude window is read only while it is in front, and her own windows leave it as it was");
        }
        // Once the pet window has been clicked, WinForms makes it the owner of her right-click menu, and Windows may push it below the Claude window when the menu goes topmost
        public static void TestMenuOwner()
        {
            using (var host = new DirectHost("test", 200, 200))
            using (var menu = new System.Windows.Forms.ContextMenuStrip())
            {
                var sub = new System.Windows.Forms.ToolStripMenuItem("sub");
                sub.DropDownItems.Add("item"); menu.Items.Add(sub);
                host.Show();
                SetActiveWindow(host.Handle);   // what a click on her does
                OpenMenu(menu, new Point(-3000, -3000));
                sub.ShowDropDown();
                foreach (System.Windows.Forms.ToolStripDropDown d in new[] { menu, sub.DropDown })
                {
                    Check(d.Visible && (Native.GetWindowLong(d.Handle, Native.GWL_EXSTYLE) & 0x8) != 0, "The menu did not open topmost");
                    for (var o = OwnerOf(d.Handle, 4); o != IntPtr.Zero; o = OwnerOf(o, 4)) Check(o != host.Handle, "The pet window owns her " + (d == menu ? "menu" : "submenu"));
                }
                menu.Close();
            }
            Console.WriteLine("PASS: the right-click menu and its submenus are not owned by the pet window");
        }
        // While a pet's menu is open no pet may go above it. The right-click makes hers the active window of her thread, so with another program in front the click on the menu
        // makes Windows lift her above it, and the click lands on her instead of on the item: Settings never opens. Pets also go back on top when the window in front changes (2026-12-28)
        public static void TestMenuStaysOnTop()
        {
            var oldApp = Store.App;
            Store.App = new Dictionary<string, object> { ["deskLayer"] = "top" };   // whatever is in front while testing, do not make way for it
            try
            {
                using (var her = new DirectHost("test", 200, 200)) using (var other = new DirectHost("test", 200, 200))
                using (var menu = new System.Windows.Forms.ContextMenuStrip())
                {
                    void Raise(DirectHost pet) => new Pet(null) { Host = pet, hwnd = pet.Handle, desktopMode = true }.UpdateDeskLayer();
                    bool Topmost(DirectHost pet) => (Native.GetWindowLong(pet.Handle, Native.GWL_EXSTYLE) & 0x8) != 0;
                    bool Above(IntPtr a, IntPtr b) { while (b != IntPtr.Zero && b != a) b = OwnerOf(b, 3 /* GW_HWNDPREV: the one above */); return b == a; }
                    var wrong = new List<string>();
                    menu.Items.Add("item");
                    her.Show(); other.Show(); Raise(other); Raise(her);
                    SetActiveWindow(her.Handle);   // the right-click, before the menu opens
                    OpenMenu(menu, new Point(-3000, -3000));
                    BringWindowToTop(her.Handle);   // what Windows does at the click on the menu
                    if (!Above(menu.Handle, her.Handle)) wrong.Add("the click on her menu put her above it");
                    Native.SetWindowPos(her.Handle, Native.HWND_NOTOPMOST, 0, 0, 0, 0, Native.SWP_NOMOVE | Native.SWP_NOSIZE | Native.SWP_NOACTIVATE);
                    if (Topmost(her)) wrong.Add("she no longer makes way for a full-screen program");
                    Raise(her);
                    if (!Topmost(her)) wrong.Add("she did not go back on top");
                    if (!Above(menu.Handle, her.Handle)) wrong.Add("going back on top put her above her own menu");
                    Raise(other);
                    if (!Above(menu.Handle, other.Handle)) wrong.Add("another pet went above her menu");
                    menu.Close();
                    Raise(her); Raise(other);
                    if (!Above(other.Handle, her.Handle)) wrong.Add("with the menu closed a pet no longer gets back on top");
                    Check(wrong.Count == 0, string.Join("; ", wrong));
                }
            }
            finally { Store.App = oldApp; }
            Console.WriteLine("PASS: no pet goes above an open right-click menu, and they get back on top once it is closed");
        }
        [System.Runtime.InteropServices.DllImport("user32.dll")] static extern IntPtr SetActiveWindow(IntPtr h);
        [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
        [System.Runtime.InteropServices.DllImport("user32.dll", EntryPoint = "GetWindow")] static extern IntPtr OwnerOf(IntPtr h, uint cmd);
        sealed class FakeClaude : System.Windows.Forms.Form
        {
            protected override bool ShowWithoutActivation => true;
        }
        // A saved follow offset is kept while the page has not reported the body yet (margins unknown), and clamped by the body once it has.
        public static void TestFollowPosition()
        {
            const int windowWidth = 608, windowHeight = 579, claudeWidth = 1200, claudeHeight = 800;   // window: 380 x 362 canvas at size 1.6
            var hits = new object[] { new object[] { 106, 15, 169, 300 } };   // body margins left 170, top 24, right 168 at width 608
            Native.RECT area;
            if (!FollowNative.WorkAreaAt(0, 0, out area, primary: true)) throw new Exception("No primary work area");
            using (var claude = new FakeClaude
            {
                FormBorderStyle = System.Windows.Forms.FormBorderStyle.None, ShowInTaskbar = false, Opacity = 0,
                StartPosition = System.Windows.Forms.FormStartPosition.Manual,
                Bounds = new Rectangle(area.Left + 400, area.Top + 50, claudeWidth, claudeHeight),
            })
            {
                claude.Show();
                Native.RECT c;
                var probe = new Pet(null) { claudeHwnd = claude.Handle };
                if (!probe.ClaudeRect(out c)) throw new Exception("Fake Claude window is not visible");
                Check(c.Right - c.Left == claudeWidth, "Fake Claude window has the wrong width");

                Pet Create(Dictionary<string, object> follow)
                {
                    Store.Settings = new Dictionary<string, object> { ["follow"] = follow };
                    var pet = new Pet(null) { Host = new DirectHost("test", windowWidth, windowHeight) { Bounds = new Rectangle(area.Left + 100, area.Top + 100, windowWidth, windowHeight) } };
                    pet.hwnd = pet.Host.Handle;
                    pet.claudeHwnd = claude.Handle;
                    pet.LoadFollowOffsets();
                    return pet;
                }
                Dictionary<string, object> Saved(int pastLeft) => new Dictionary<string, object> { ["right"] = c.Right - windowWidth - (c.Left - pastLeft), ["bottom"] = 100 };
                int Left(Pet pet) { Native.GetWindowRect(pet.hwnd, out var r); return r.Left; }
                int SavedRight() => Convert.ToInt32(((Dictionary<string, object>)Store.Settings["follow"])["right"]);
                void Report(Pet pet) { pet.hitRects = hits; pet.ready = true; pet.UpdateHitRects(); }

                var keptFollow = Saved(150);   // window 150 px past Claude's left edge, body 20 px inside Claude's left edge
                var kept = Create(keptFollow);
                kept.PlaceAtOffsets();
                Check(Left(kept) == c.Left - 150, "Saved follow offset was clamped by the window edge when placed before the body was known");
                kept.FollowPlace();
                Check(Left(kept) == c.Left - 150, "Periodic follow clamped the window before the body was known");
                kept.lastClaude = null;
                kept.FollowPlace();
                Check(Left(kept) == c.Left - 150, "Re-placing from the offsets clamped the window before the body was known");
                kept.SaveFollowOffsets();
                Check(Left(kept) == c.Left - 150 && ReferenceEquals(Store.Settings["follow"], keptFollow), "Follow offsets were rewritten before the body was known");
                Report(kept);
                kept.FollowPlace();
                Check(Left(kept) == c.Left - 150, "Body inside Claude was moved once the body was known");
                kept.SaveFollowOffsets();
                Check(Left(kept) == c.Left - 150 && SavedRight() == (int)keptFollow["right"], "Valid follow offset changed after the body was known");
                kept.Host.Dispose();

                var offFollow = Saved(200);   // window 200 px past the left edge, body 30 px outside
                var off = Create(offFollow);
                off.PlaceAtOffsets();
                Check(Left(off) == c.Left - 200, "Off-screen saved offset was clamped before the body was known");
                off.FollowPlace();
                Check(Left(off) == c.Left - 200, "Periodic follow clamped an off-screen offset before the body was known");
                Report(off);
                off.FollowPlace();
                Check(Left(off) == c.Left - 170, "Saved offset with the body outside Claude was not pulled back by the body bounds");
                off.SaveFollowOffsets();
                Check(SavedRight() == c.Right - windowWidth - (c.Left - 170), "Pulled-back follow offset was not saved once the body was known");
                off.Host.Dispose();

                // Text unlocked and larger than the pet: the saved offset belongs to the larger window, which only gets its size once the page has loaded.
                foreach (var bodyKnown in new[] { false, true })
                {
                    var grownFollow = new Dictionary<string, object> { ["right"] = 300, ["bottom"] = 100 };
                    var grown = Create(grownFollow);
                    grown.ResizeHost(1);
                    grown.PlaceAtOffsets();
                    if (bodyKnown) Report(grown);
                    grown.pageW = 500; grown.pageH = 480;
                    grown.ApplyScale(1, Anchor.Corner);
                    Native.GetWindowRect(grown.hwnd, out var g);
                    Check(c.Right - g.Right == 300 && c.Bottom - g.Bottom == 100, "Larger text moved the window away from its saved offset at startup (body known: " + bodyKnown + ")");
                    grown.SaveFollowOffsets();
                    Check(Convert.ToInt32(((Dictionary<string, object>)Store.Settings["follow"])["right"]) == 300 && Convert.ToInt32(((Dictionary<string, object>)Store.Settings["follow"])["bottom"]) == 100, "Larger text changed the saved offset at startup (body known: " + bodyKnown + ")");
                    grown.Host.Dispose();
                }
            }
            Console.WriteLine("PASS: follow offset survives startup before the body is reported, one with the body outside Claude is pulled back by the body, and larger text does not shift it");
        }
        /// <summary>外观设置从设置页发来到存进 settings.json、再回到设置页和桌宠网页的整条路（不开界面）</summary>
        public static void TestAppearance()
        {
            Store.Settings = new Dictionary<string, object>();   // Test process only (CLAUDIA_DATA_DIR is a temp folder).
            var pet = new Pet(null);
            Action<string, object> set = (key, value) => pet.HandleSettings(new Dictionary<string, object> { ["cmd"] = "set", ["key"] = key, ["value"] = value });
            set("bubbleBg", "#102030"); set("bubbleBgOpacity", 0.5); set("nameText", "#204060"); set("nameTextOpacity", 1); set("textHalo", false);
            set("bubbleBg", 5); set("bubbleBgOpacity", "half"); set("bubbleBgOpacity", true); set("textHalo", "off"); set("notAnAppearanceKey", "x");   // wrong type or unknown key: ignored
            var expected = "{\"bubbleBg\":\"#102030\",\"bubbleBgOpacity\":0.5,\"nameText\":\"#204060\",\"nameTextOpacity\":1,\"textHalo\":false}";
            Check(Store.Json.Serialize(Appearance.Stored(Store.Settings)) == expected, "Appearance values were not kept as sent: " + Store.Json.Serialize(Appearance.Stored(Store.Settings)));
            Check(!Store.Settings.ContainsKey("notAnAppearanceKey"), "An unknown key was stored");
            Store.SaveSettings(); Store.Settings = new Dictionary<string, object>(); Store.LoadSettings();   // through the file
            Check(Store.Json.Serialize(Appearance.Stored(Store.Settings)) == expected, "Appearance values did not survive a save and load: " + Store.Json.Serialize(Appearance.Stored(Store.Settings)));
            var shown = pet.SettingsState()["appearance"] as Dictionary<string, object>;
            Check(shown != null && (string)shown["bubbleBg"] == "#102030" && Convert.ToDouble(shown["bubbleBgOpacity"]) == 0.5, "The settings page state lost the appearance values");
            Store.Settings = new Dictionary<string, object>();
            Check(Appearance.Stored(Store.Settings).Count == 0, "Missing appearance settings were not left to the page defaults");
            Console.WriteLine("PASS: appearance settings are accepted by key and type, saved, reloaded and handed to the settings page");
        }

        // ---- 界面语言（Loc.cs、web/i18n/*.json）----
        /// <summary>app.json 的 language：只收 auto / zh-CN / zh-TW / en，别的拒绝且不改；存了能读回来，设置页状态带上 language 和 locale</summary>
        public static void TestLanguageSetting()
        {
            Store.App = new Dictionary<string, object>();
            foreach (var ok in new[] { "zh-TW", "en", "auto", "zh-CN" })
            {
                Check(Store.SetApp("language", ok, out var error) && error == "", "Language " + ok + " was rejected: " + error);
                Check((string)Store.App["language"] == ok, "Language " + ok + " was not stored");
            }
            foreach (var bad in new[] { "fr", "", "EN", "zh-tw", "zh", "true", null })
            {
                Check(!Store.SetApp("language", bad, out var error) && error != "", "Language " + (bad ?? "null") + " was accepted");
                Check((string)Store.App["language"] == "zh-CN", "A rejected language changed the stored one");
            }
            Store.SetApp("language", "zh-TW", out _);
            Store.App = new Dictionary<string, object>(); Store.LoadApp();   // through the file
            Check((string)Store.App["language"] == "zh-TW", "Language did not survive a save and load");
            Loc.Reload();
            Check(Loc.Current == "zh-TW", "Reload did not pick the stored language: " + Loc.Current);
            var state = new Pet(null).SettingsState();
            Check((string)state["language"] == "zh-TW" && (string)state["locale"] == "zh-TW", "The settings page state lacks language / locale");
            Store.App = new Dictionary<string, object>();
            state = new Pet(null).SettingsState();
            Loc.Reload();
            Check((string)state["language"] == "zh-CN" && Loc.Current == "zh-CN", "Someone who used the pet before languages existed did not stay on zh-CN");
            string appFile = Path.Combine(Store.Data, "app.json"), settingsFile = Path.Combine(Store.Data, "settings.json");
            File.Delete(appFile); File.WriteAllText(settingsFile, "{}"); Store.LoadApp();   // before shared settings existed
            Check(Store.Language == "zh-CN", "An old settings.json without app.json did not stay on zh-CN");
            File.Delete(appFile); File.Delete(settingsFile);
            Store.PeekApp(); Check(Store.Language == "auto" && !File.Exists(appFile), "The first --ensure on a new install did not follow the system language");
            Store.LoadApp(); File.WriteAllText(settingsFile, "{}"); Store.App = new Dictionary<string, object>(); Store.LoadApp();   // second start
            Check(Store.Language == "auto", "A new install did not keep following the system language");
            File.Delete(settingsFile);
            Check(!Store.SetApp("noSuchKey", "x", out var unknown) && unknown == Loc.T("err.settingUnknown"), "An unknown key was not rejected with the locale text");
            Store.App = new Dictionary<string, object>(); Loc.Select("zh-CN");
            Console.WriteLine("PASS: language is accepted only as auto / zh-CN / zh-TW / en, saved, reloaded and handed to the settings page; new installs follow the system, earlier users stay on zh-CN");
        }

        public static void TestLocResolve()
        {
            var tags = new[] { ("zh-TW", "zh-TW"), ("zh-HK", "zh-TW"), ("zh-MO", "zh-TW"), ("zh-Hant-TW", "zh-TW"), ("zh-Hant", "zh-TW"), ("zh_TW", "zh-TW"), ("zh-CN", "zh-CN"), ("zh-SG", "zh-CN"),
                ("zh-Hans-CN", "zh-CN"), ("zh", "zh-CN"), ("en-US", "en"), ("ja-JP", "en"), ("de-DE", "en"), ("", "en"), (null, "en") };
            foreach (var (tag, want) in tags) Check(Loc.ResolveTag(tag) == want, "ResolveTag(" + (tag ?? "null") + ") gave " + Loc.ResolveTag(tag) + ", want " + want);
            foreach (var (name, want) in new[] { ("zh-TW", "zh-TW"), ("zh-HK", "zh-TW"), ("zh-MO", "zh-TW"), ("zh-CN", "zh-CN"), ("zh-SG", "zh-CN"), ("en-US", "en"), ("ja-JP", "en"), ("de-DE", "en") })
                Check(Loc.Resolve("auto", new System.Globalization.CultureInfo(name)) == want, "Resolve(auto, " + name + ") gave " + Loc.Resolve("auto", new System.Globalization.CultureInfo(name)));
            var tw = new System.Globalization.CultureInfo("zh-TW"); var de = new System.Globalization.CultureInfo("de-DE");
            Check(Loc.Resolve("en", tw) == "en" && Loc.Resolve("zh-CN", tw) == "zh-CN" && Loc.Resolve("zh-TW", de) == "zh-TW", "A valid setting did not win over the system language");
            foreach (var garbage in new[] { "fr", "", "EN", "zh", "ZH-TW", null }) Check(Loc.Resolve(garbage, tw) == "zh-TW" && Loc.Resolve(garbage, de) == "en", "A garbage setting " + (garbage ?? "null") + " did not fall to the system language");
            Check(Loc.Resolve("auto", null) == "en", "No culture was not en");
            Console.WriteLine("PASS: Loc.Resolve maps zh-TW / zh-HK / zh-MO / Hant to zh-TW, other zh to zh-CN, the rest to en; a valid setting wins and garbage falls to the system language");
        }

        public static void TestLocLookup()
        {
            Loc.Define("zh-CN", new Dictionary<string, string> { ["a"] = "甲", ["b"] = "乙 {n} 个 {n} {who}", ["only"] = "只有中文" });
            Loc.Define("en", new Dictionary<string, string> { ["a"] = "A" });
            Loc.Select("en");
            Check(Loc.T("a") == "A", "The chosen locale was not used");
            Check(Loc.T("only") == "只有中文" && Loc.Has("only"), "A missing key did not fall back to zh-CN");
            Check(Loc.T("nowhere") == "nowhere" && !Loc.Has("nowhere"), "A key in no table was not shown as the key");
            Check(Loc.T("b", ("n", 3), ("who", "她")) == "乙 3 个 3 她", "Placeholders were not filled: " + Loc.T("b", ("n", 3), ("who", "她")));
            Check(Loc.T("b", ("n", 3)) == "乙 3 个 3 {who}", "An unfilled placeholder was not kept");
            Check(Loc.T("b") == "乙 {n} 个 {n} {who}", "A text without values was changed");
            Loc.Select("not-a-locale");
            Check(Loc.Current == "zh-CN", "An unknown locale was not turned into zh-CN");
            var dir = Path.Combine(Store.Data, "loc-test"); Directory.CreateDirectory(dir);
            File.WriteAllText(Path.Combine(dir, "zh-CN.json"), "{\"_todo\": true, \"x\": \"文\", \"list\": [\"a\", \"b\"]}");
            File.WriteAllText(Path.Combine(dir, "en.json"), "\uFEFF{\"y\": \"Y {n}\"}");
            Loc.UseDirectory(dir); Loc.Select("en");
            Check(Loc.T("y", ("n", 2)) == "Y 2" && Loc.T("x") == "文", "Locale files were not read from the given folder");
            Check(Loc.T("list") == "list" && !Loc.Has("list") && !Loc.Has("_todo"), "A non-text value was taken as text");
            Loc.UseDirectory(Path.Combine(dir, "missing")); Loc.Select("en");
            Check(Loc.T("x") == "x", "A missing folder did not leave the key");
            Loc.UseDirectory(null); Loc.Select("zh-CN");
            Directory.Delete(dir, true);
            Check(Loc.T("settings.title", ("app", "x")) != "settings.title", "The installed zh-CN table was not read");
            Console.WriteLine("PASS: Loc.T falls back to zh-CN then to the key, fills placeholders, reads locale files and ignores non-text values");
        }

        /// <summary>把安装目录里的 zh-CN 每条文字前面加 ~：看菜单文字是不是真的从语言表来的</summary>
        static Dictionary<string, string> PseudoTable()
        {
            var table = new Dictionary<string, string>();
            foreach (var kv in Store.ReadJson(Path.Combine(Store.Install, "web", "i18n", "zh-CN.json"))) if (kv.Value is string s) table[kv.Key] = "~" + s;
            return table;
        }
        static List<string> MenuTexts(System.Windows.Forms.ToolStripItemCollection items, List<string> into = null)
        {
            into = into ?? new List<string>();
            foreach (var item in items.OfType<System.Windows.Forms.ToolStripMenuItem>()) { into.Add(item.Text); MenuTexts(item.DropDownItems, into); }
            return into;
        }

        /// <summary>右键菜单、托盘菜单、动作菜单的文字都来自语言表：换成伪语言后每一项都跟着变；没有文字的姿态显示它的名字</summary>
        public static void TestMenuFromLocale(string id)
        {
            var dir = Path.Combine(Store.Characters, id);
            Directory.CreateDirectory(Path.Combine(dir, "anim"));
            File.WriteAllText(Path.Combine(dir, "anim", "sheet.webm"), "x");
            File.WriteAllText(Path.Combine(dir, "character.json"), "{\"animations\":{\"busy\":{\"sheets\":[\"sheet\"]},\"delegating\":{\"sheets\":[\"sheet\"]},\"zzz_unknown\":{\"sheets\":[\"sheet\"]}}}");
            try
            {
                Func<List<string>> context = () => { var m = new System.Windows.Forms.ContextMenuStrip(); new Pet(null) { current = id }.FillMenu(m); return MenuTexts(m.Items); };
                Func<List<string>> tray = () => { var m = new System.Windows.Forms.ContextMenuStrip(); new Pet(null).FillTrayMenu(m); return MenuTexts(m.Items); };
                Loc.Select("zh-CN");
                var plain = context().Concat(tray()).ToList();
                Check(plain.Contains(Loc.T("menu.settings")) && plain.Contains(Loc.T("menu.actions")) && plain.Contains(Loc.T("tray.quitAll")) && plain.Contains(Loc.T("menu.action.busy")), "The zh-CN menu lacks the locale texts: " + string.Join(",", plain));
                Check(plain.Contains("zzz_unknown") && plain.Contains(Loc.T("menu.group.other")), "A pose without text was not listed under the other group by its id: " + string.Join(",", plain));
                Loc.Define("pseudo", PseudoTable()); Loc.Select("pseudo");
                Check(Loc.Current == "pseudo", "The pseudo table was not selected");
                var shown = context().Concat(tray()).ToList();
                Check(shown.Count == plain.Count, "The pseudo menu has another shape: " + string.Join(",", shown));
                foreach (var text in shown) Check(text.StartsWith("~") || text == "zzz_unknown", "A menu text did not come from the locale: " + text);
                Check(shown.Contains(Loc.T("menu.action.busy")) && shown.Contains(Loc.T("menu.group.work")) && !plain.Contains(Loc.T("menu.action.busy")), "The action and group labels did not change with the locale");
                Check(shown.Any(t => t.StartsWith("~") && t.Contains("Ctrl+Alt+")), "The hide entry lost its hotkey label");
            }
            finally { Loc.Select("zh-CN"); Directory.Delete(dir, true); }
            Console.WriteLine("PASS: right-click, tray and action menus take every label from the locale table; a pose without text shows its id");
        }

        /// <summary>代码里用到的每个键都在 zh-CN.json 里；动作分组里的组名、姿态名也都有文字</summary>
        public static void TestLocKeysExist()
        {
            var table = Store.ReadJson(Path.Combine(Store.Install, "web", "i18n", "zh-CN.json"));
            var root = Store.Install;
            while (root != null && !Directory.Exists(Path.Combine(root, "app", "src"))) root = Path.GetDirectoryName(root);
            Check(root != null, "The repository root was not found above " + Store.Install);
            var literal = new System.Text.RegularExpressions.Regex("Loc\\.T\\(\"([^\"]+)\"");
            var named = new System.Text.RegularExpressions.Regex("\"((?:menu|tray|notice|dialog|err|hub|integration|update|title|hotkey|cli)\\.\\w+(?:\\.\\w+)*)\"");   // also keys picked by a conditional inside Loc.T
            var found = new SortedSet<string>();
            Func<string, bool> isKey = k => !k.EndsWith(".") && !System.Text.RegularExpressions.Regex.IsMatch(k, "\\.(json|pid|log|exe|ico)$");   // "menu.action." is a prefix built up in code, "update.json" is a file name
            foreach (var file in Directory.GetFiles(Path.Combine(root, "app", "src"), "*.cs"))
            {
                var text = File.ReadAllText(file);
                foreach (System.Text.RegularExpressions.Match m in literal.Matches(text)) if (isKey(m.Groups[1].Value)) found.Add(m.Groups[1].Value);
                foreach (System.Text.RegularExpressions.Match m in named.Matches(text)) if (isKey(m.Groups[1].Value)) found.Add(m.Groups[1].Value);
            }
            Check(found.Count > 50, "Too few keys were found in app/src: " + found.Count);
            var missing = found.Where(k => !(table.TryGetValue(k, out var v) && v is string s && s != "")).ToList();
            Check(missing.Count == 0, "Keys used in app/src but not in zh-CN.json: " + string.Join(", ", missing));
            var groups = Store.Json.DeserializeObject(File.ReadAllText(Path.Combine(Store.Install, "web", "action-groups.json"))) as object[];
            Check(groups != null && groups.Length > 0, "web/action-groups.json was not read");
            var lacking = new List<string>();
            foreach (Dictionary<string, object> g in groups)
            {
                if (!table.ContainsKey("menu.group." + g["id"])) lacking.Add("menu.group." + g["id"]);
                foreach (string pose in (object[])g["actions"]) if (!table.ContainsKey("menu.action." + pose)) lacking.Add("menu.action." + pose);
            }
            Check(lacking.Count == 0 && table.ContainsKey("menu.group.other") && table.ContainsKey("menu.actions"), "Menu texts missing in zh-CN.json: " + string.Join(", ", lacking));
            Console.WriteLine("PASS: all " + found.Count + " keys used in app/src and every action group / pose have a zh-CN text");
        }

        /// <summary>角色清单带上每种语言的台词表（characters\<id>\lines.<语言>.json），缺哪种跳过哪种</summary>
        public static void TestLineTables(string id)
        {
            Store.LoadSettings();
            var dir = Path.Combine(Store.Characters, id);
            Directory.CreateDirectory(dir);
            try
            {
                File.WriteAllText(Path.Combine(dir, "character.json"), "{}");
                File.WriteAllText(Path.Combine(dir, "idle.png"), "x");
                File.WriteAllText(Path.Combine(dir, "lines.zh-CN.json"), "{\"a\": {\"b\": [\"甲\"]}}");
                File.WriteAllText(Path.Combine(dir, "lines.en.json"), "\uFEFF{\"a\": \"A\"}");
                var info = (Dictionary<string, object>)((Dictionary<string, object>)Store.Manifest()["characters"])[id];
                var tables = (Dictionary<string, object>)info["lineTables"];
                Check(tables.Count == 2 && tables.ContainsKey("zh-CN") && tables.ContainsKey("en") && !tables.ContainsKey("zh-TW"), "The line tables were not keyed by the files that exist: " + string.Join(",", tables.Keys));
                Check(((object[])((Dictionary<string, object>)((Dictionary<string, object>)tables["zh-CN"])["a"])["b"])[0] as string == "甲" && (string)((Dictionary<string, object>)tables["en"])["a"] == "A", "A line table was not parsed");
            }
            finally { Directory.Delete(dir, true); }
            Console.WriteLine("PASS: the character manifest carries the line table of each locale that has a file");
        }

        static void Check(bool condition, string message) { if (!condition) throw new Exception(message); }
    }
    static class MotionHandoffRunner
    {
        static void TestCharacterMigration(string id)
        {
            Store.LoadSettings();
            var source = Path.Combine(Store.BuiltinCharacters, id);
            var data = Path.Combine(Store.Characters, id);
            try
            {
                Directory.CreateDirectory(source);
                Directory.CreateDirectory(data);
                File.WriteAllText(Path.Combine(source, "character.json"), "{}");
                File.Copy(Path.Combine(source, "character.json"), Path.Combine(data, "character.json"));
                File.WriteAllText(Path.Combine(source, "idle.png"), "original");
                File.Copy(Path.Combine(source, "idle.png"), Path.Combine(data, "idle.png"));
                File.WriteAllText(Path.Combine(data, "idle.png"), "modified");
                File.SetLastWriteTimeUtc(Path.Combine(data, "idle.png"), File.GetLastWriteTimeUtc(Path.Combine(source, "idle.png")));
                Store.SyncResources();
                Store.Manifest();
                if (Store.CharacterDir(id) != data ||
                    Store.CharactersRootFor("/characters/" + id + "/idle.png") != Store.Characters)
                    throw new Exception("A same-size local edit was removed or hidden");

                File.Delete(Path.Combine(data, "idle.png"));
                Store.Manifest();
                if (Store.CharacterDir(id) != source) throw new Exception("An incomplete local role hid the built-in");
                File.Copy(Path.Combine(source, "idle.png"), Path.Combine(data, "idle.png"));
                Store.SyncResources();
                Store.SyncResources();
                Store.Manifest();
                if (Directory.Exists(data) || Store.CharacterDir(id) != source ||
                    Store.CharactersRootFor("/characters/" + id + "/idle.png") != Store.BuiltinCharacters)
                    throw new Exception("The verified mirror was not retired or the built-in route failed");
                Console.WriteLine("PASS: built-in asset routing, exact mirror cleanup and preservation of local edits");
            }
            finally { if (Directory.Exists(source)) Directory.Delete(source, true); }
        }

        static void TestLegacyMirrorMigration(string id)
        {
            var source = Path.Combine(Store.Data, "test-install");
            var installed = Path.Combine(source, id);
            var local = Path.Combine(Store.Characters, id);
            Directory.CreateDirectory(Path.Combine(installed, "anim"));
            Directory.CreateDirectory(Path.Combine(local, "anim"));
            const string character = "{\"animations\":{\"idle\":{\"sheets\":[\"待机\"]}}}";
            File.WriteAllText(Path.Combine(installed, "character.json"), character);
            File.WriteAllText(Path.Combine(local, "character.json"), character);
            var video = Path.Combine(installed, "anim", "待机.webm");
            var sheet = Path.Combine(local, "anim", "待机.webp");
            File.WriteAllText(sheet, "released");
            var files = new Dictionary<string, object>();
            using (var hash = System.Security.Cryptography.SHA256.Create())
            {
                object[] Fingerprint(string path)
                {
                    var bytes = File.ReadAllBytes(path);
                    return new object[] { bytes.Length, BitConverter.ToString(hash.ComputeHash(bytes)).Replace("-", "") };
                }
                files["character.json"] = Fingerprint(Path.Combine(local, "character.json"));
                files["anim"] = new Dictionary<string, object> { ["待机.webp"] = Fingerprint(sheet) };
            }
            Store.WriteJson(Path.Combine(source, "legacy-mirrors.json"), new Dictionary<string, object>
            {
                [id] = new Dictionary<string, object> { ["v0.4.2"] = files },
            });

            Store.SyncResources(source);
            if (!File.Exists(sheet)) throw new Exception("Legacy mirror moved without a usable installed replacement");
            File.WriteAllText(video, "new video");
            File.WriteAllText(sheet, "modified");
            Store.SyncResources(source);
            if (File.ReadAllText(sheet) != "modified") throw new Exception("Legacy mirror same-size edit was not preserved");
            File.WriteAllText(sheet, "released");
            var history = Path.Combine(Store.Data, "builtin-resource-sync", id);
            var previous = Path.Combine(history, "previous");
            Directory.CreateDirectory(previous);
            Store.SyncResources(source);
            Store.SyncResources(source);
            var backups = Directory.GetDirectories(history, "retired-*");
            if (backups.Length != 1 || File.ReadAllText(Path.Combine(backups[0], "anim", "待机.webp")) != "released" ||
                Directory.Exists(local) || !Directory.Exists(previous)) throw new Exception("Legacy mirror was not safely backed up");
            Console.WriteLine("PASS: legacy mirrors are backed up, same-size edits are preserved, and a usable replacement is required");
        }

        // 多开协调（PetHub，2026-11-27 起每只平级、负责人可以交接）：真的命名管道，一个进程里开几只；回调都排进队列，在测试线程上跑
        sealed class FakeFamily
        {
            public string Owner; public string Pipe;
            public readonly Dictionary<string, FakeHubHost> Pets = new Dictionary<string, FakeHubHost>();
            public readonly HashSet<string> Running = new HashSet<string>();   // 实例锁还被占着的编号
        }

        sealed class FakeHubHost : IPetHubHost
        {
            public readonly System.Collections.Concurrent.ConcurrentQueue<Action> Queue = new System.Collections.Concurrent.ConcurrentQueue<Action>();
            readonly List<Timer> timers = new List<Timer>();
            public readonly string Id; readonly FakeFamily family;
            public string Name = "", Mode = "claude";
            public IPetHub Hub;
            public readonly List<string> Applied = new List<string>(), Signals = new List<string>(), Launched = new List<string>();
            public bool Lost, Left, UserQuit;
            public int AppChanges;
            public FakeHubHost(string id, FakeFamily family) { Id = id; this.family = family; family.Pets[id] = this; }
            public void Lead() { family.Owner = Id; var s = new PetHubServer(this, family.Pipe, Id) { RelaunchMs = 100, AddWaitMs = 800 }; Hub = s; s.Start(); }
            public bool IsLeader => Hub is PetHubServer s && !s.Closed;
            public Dictionary<string, object> HubInfo() => new Dictionary<string, object> { ["name"] = Name, ["mode"] = Mode };
            public void HubApply(string action, string value)
            {
                Applied.Add(action + ":" + value);
                if (action == "rename") Name = value; else if (action == "mode") Mode = value;
                if (action == "dismiss") Left = true; else Hub.Report();
            }
            public void HubRosterChanged() { }
            public void HubNotice(string text) { }
            public void HubSignal(string what) { Signals.Add(what); if (what == "quit") Left = true; }
            public void HubAppChanged() => AppChanges++;
            public int UpdateChecks;
            public void HubCheckUpdate() => UpdateChecks++;
            public readonly List<List<string>> Sessions = new List<List<string>>();
            public void HubSessions(List<Dictionary<string, object>> states) => Sessions.Add(states.Select(x => (string)x["sid"]).ToList());
            public readonly Dictionary<string, string> Tokens = new Dictionary<string, string>();   // 编号 → 最近一次叫出来带的标记
            public bool HubLaunch(string id, string mode, string join) { Launched.Add(id + ":" + mode); Tokens[id] = join; return true; }
            public bool HubRunning(string id) => family.Running.Contains(id);
            public bool HubLeaving() => Left;
            public void HubToggle() => Signals.Add("toggle");
            public void HubUserQuit() => UserQuit = true;
            public void HubLeaveSelf() { family.Owner = null; Hub.Close(); Left = true; }
            public bool HubTryLead() { if (family.Owner != null) return false; Lead(); ((PetHubServer)Hub).Adopt(); return true; }
            public void HubMainLost() => Lost = true;
            public void Post(Action a) => Queue.Enqueue(a);
            public void Later(int ms, Action a) { lock (timers) timers.Add(new Timer(_ => Queue.Enqueue(a), null, ms, Timeout.Infinite)); }
        }

        static bool Pump(FakeFamily f, Func<bool> done, int ms = 6000)
        {
            for (var end = Environment.TickCount + ms; Environment.TickCount < end;)
            {
                if (done()) return true;
                var ran = false;
                foreach (var h in f.Pets.Values.ToList()) while (h.Queue.TryDequeue(out var a)) { a(); ran = true; }
                if (!ran) Thread.Sleep(5);
            }
            return done();
        }

        static string Order(IPetHub hub, string self) => string.Join(",", hub.Roster(self).Select(p => p["index"] + ":" + p["id"]));

        static FakeFamily NewFamily()
        {
            var f = new FakeFamily { Pipe = "Claudia-Pets-test-" + Guid.NewGuid().ToString("N") };
            Store.SaveRoster(new[] { "main", "2", "3" });
            new FakeHubHost("main", f).Lead();
            foreach (var id in new[] { "2", "3" })
            {
                var h = new FakeHubHost(id, f);
                h.Hub = new PetHubClient(h, id, f.Pipe) { StepMs = 400, LostWaitMs = 1500 };
                h.Hub.Start();
            }
            if (!Pump(f, () => ((PetHubServer)f.Pets["main"].Hub).Connected.Count() == 2 && Order(f.Pets["3"].Hub, "3") == "1:main,2:2,3:3"))
                throw new Exception("Pets did not join the hub");
            return f;
        }

        static void CloseFamily(FakeFamily f) { foreach (var h in f.Pets.Values) h.Hub?.Close(); }

        static FakeHubHost JoinLate(FakeFamily f, string id, string token = null)
        {
            var h = new FakeHubHost(id, f);
            h.Hub = new PetHubClient(h, id, f.Pipe, token) { StepMs = 400, LostWaitMs = 1500 };
            h.Hub.Start();
            return h;
        }

        static void TestPetHub()
        {
            var f = NewFamily();
            try
            {
                FakeHubHost main = f.Pets["main"], two = f.Pets["2"], three = f.Pets["3"];
                // Two commands back to back to the same pet: the old command file kept only the last one
                var replies = new List<bool>();
                two.Hub.Request("pet", "3", "rename", "小三", (ok, e) => replies.Add(ok));
                two.Hub.Request("pet", "3", "mode", "desktop", (ok, e) => replies.Add(ok));
                if (!Pump(f, () => replies.Count == 2) || !replies.All(r => r)) throw new Exception("Forwarded commands were not answered");
                if (!three.Applied.SequenceEqual(new[] { "rename:小三", "mode:desktop" })) throw new Exception("Forwarded commands were lost or reordered: " + string.Join(",", three.Applied));

                two.Hub.Request("hide"); two.Hub.Request("show");
                if (!Pump(f, () => f.Pets.Values.All(h => h.Signals.SequenceEqual(new[] { "hide", "show" })))) throw new Exception("Hide / show did not reach every pet including the leader");
                if (!PetHubNames.SendCli("toggle", f.Pipe) || !Pump(f, () => main.Signals.Contains("toggle"))) throw new Exception("Command line did not reach the leader");

                // 1 leaves: 2 takes over, 3 becomes number 2
                main.Hub.Request("leave");
                if (!Pump(f, () => f.Owner == "2" && two.IsLeader && ((PetHubServer)two.Hub).Connected.Contains("3"))) throw new Exception("Leader handoff did not go to the next pet");
                if (!Pump(f, () => Order(three.Hub, "3") == "1:2,2:3")) throw new Exception("Numbers did not shift after the leader left: " + Order(three.Hub, "3"));
                if (!main.Left || three.Lost) throw new Exception("Handoff left the wrong pets");
                // Session states: only the leader scans; changes reach everyone, a pet reporting in gets the full current list
                var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
                var leader = (PetHubServer)two.Hub;
                leader.ShareSessions(new List<Dictionary<string, object>> {
                    new Dictionary<string, object> { ["sid"] = "a", ["pose"] = "reading", ["ts"] = now },
                    new Dictionary<string, object> { ["sid"] = "old", ["pose"] = "thinking", ["ts"] = now - 900 },
                    new Dictionary<string, object> { ["sid"] = new object[] { "x" }, ["ts"] = now },   // 坏记录：只跳过这一条
                    new Dictionary<string, object> { ["sid"] = "bad-ts", ["ts"] = "soon" },
                    new Dictionary<string, object> { ["sid"] = "nan", ["ts"] = double.NaN },
                    new Dictionary<string, object> { ["sid"] = "inf", ["ts"] = double.PositiveInfinity } });
                if (!Pump(f, () => three.Sessions.Count == 1) || !three.Sessions[0].SequenceEqual(new[] { "a", "old" })) throw new Exception("Session changes did not reach the other pet");
                if (!leader.SessionIds.SequenceEqual(new[] { "a" })) throw new Exception("Expired sessions were kept for newcomers");
                Store.SaveRoster(Store.Roster().Concat(new[] { "5" }));
                leader.LoadRoster();   // 负责人以自己内存里的为准，文件只是下次用的
                var newcomer = JoinLate(f, "5");
                if (!Pump(f, () => newcomer.Sessions.Count >= 1) || !newcomer.Sessions[0].SequenceEqual(new[] { "a" })) throw new Exception("A pet reporting in did not get the full session list");
                Console.WriteLine("PASS: multi-pet hub forwards commands in order with replies, signals reach everyone, leader handoff goes to the next pet and numbers shift");
            }
            finally { CloseFamily(f); }

            f = NewFamily();
            try
            {
                FakeHubHost main = f.Pets["main"], two = f.Pets["2"], three = f.Pets["3"];
                // Two pets leaving at once: the old roster was rewritten by each, one could come back
                two.Hub.Request("leave"); three.Hub.Request("pet", "3", "dismiss");
                if (!Pump(f, () => two.Left && three.Left)) throw new Exception("Leaving pets were not told to go");
                if (!Store.Roster().SequenceEqual(new[] { "main" })) throw new Exception("Simultaneous leaves left the roster as " + string.Join(",", Store.Roster()));
                if (main.UserQuit) throw new Exception("User-quit was marked while a pet remained");
            }
            finally { CloseFamily(f); }

            f = NewFamily();
            try
            {
                FakeHubHost main = f.Pets["main"], two = f.Pets["2"], three = f.Pets["3"];
                // A pet that drops without saying bye is brought back; the leader crashing goes to the next in line
                ((PetHubClient)three.Hub).Drop();
                if (!Pump(f, () => main.Launched.Contains("3:"))) throw new Exception("A crashed pet was not brought back");
                f.Owner = null; main.Hub.Close();   // the leader is gone without a word
                if (!Pump(f, () => f.Owner != null)) throw new Exception("Nobody took over after the leader crashed");
                if (f.Owner != "2") throw new Exception("The next pet in the roster must take over first, got " + f.Owner);
                if (!Pump(f, () => two.Launched.Contains("main:"))) throw new Exception("The new leader did not bring back the crashed one");
                Console.WriteLine("PASS: two pets leave at once, crashed pets are brought back, and a crashed leader is replaced by the next in line");
            }
            finally { CloseFamily(f); }

            Store.App = new Dictionary<string, object>();
            PetHubNames.ClearStopping();
            f = NewFamily();
            try
            {
                FakeHubHost main = f.Pets["main"], two = f.Pets["2"], three = f.Pets["3"];
                // Shared settings go through the leader: two pets changing different keys at once both survive
                var replies = new List<bool>();
                two.Hub.Request("appSet", null, "clickThrough", "true", (ok, e) => replies.Add(ok));
                three.Hub.Request("appSet", null, "deskLayer", "top", (ok, e) => replies.Add(ok));
                three.Hub.Request("appSet", null, "hideHotkey", "nonsense", (ok, e) => replies.Add(ok));
                if (!Pump(f, () => replies.Count == 3) || replies.Count(r => r) != 2) throw new Exception("appSet replies were wrong");
                var saved = Store.ReadJson(Path.Combine(Store.Data, "app.json"));
                if (!(saved.TryGetValue("clickThrough", out var ct) && ct is bool b && b) || !(saved.TryGetValue("deskLayer", out var dl) && (string)dl == "top"))
                    throw new Exception("Concurrent shared-setting changes overwrote each other");
                if (!Pump(f, () => f.Pets.Values.All(h => h.AppChanges == 2))) throw new Exception("Shared-setting change did not reach every pet");

                // A number whose pet is still waving goodbye is not reused
                two.Hub.Request("pet", "3", "dismiss");
                if (!Pump(f, () => three.Left)) throw new Exception("Dismissed pet was not told to go");
                f.Running.Add("3");
                main.Hub.Request("add", value: "claude");
                if (!main.Launched.SequenceEqual(new[] { "4:claude" })) throw new Exception("Add reused a number still in use: " + string.Join(",", main.Launched));

                // Quit all: a pet still starting follows instead of taking over and bringing everyone back
                main.Hub.Request("quitAll");
                if (!Pump(f, () => two.Left)) throw new Exception("Quit all did not reach the pets");
                var late = JoinLate(f, "4");
                if (!Pump(f, () => late.Signals.Contains("quit"))) throw new Exception("A pet reporting in during quit all was not told to go");
                f.Owner = null; main.Hub.Close();
                var later = JoinLate(f, "2");
                if (!Pump(f, () => later.Lost) || f.Owner != null) throw new Exception("A pet still starting after quit all took over");
                Console.WriteLine("PASS: shared settings have one writer, busy numbers are not reused, and quit all is not undone by late starters");
            }
            finally { CloseFamily(f); PetHubNames.ClearStopping(); }

            f = NewFamily();
            try
            {
                FakeHubHost main = f.Pets["main"], two = f.Pets["2"];
                // Adding is confirmed only once the new pet reports in
                var added = new List<string>();
                two.Hub.Request("add", value: "desktop", reply: (ok, e) => added.Add(ok + ":" + e));
                if (!Pump(f, () => main.Launched.Count == 1)) throw new Exception("Add did not launch");
                Pump(f, () => false, 200);
                if (added.Count != 0) throw new Exception("Add was confirmed before the new pet reported in");
                JoinLate(f, "4", main.Tokens["4"]);
                if (!Pump(f, () => added.Count == 1) || added[0] != "True:") throw new Exception("Add was not confirmed when the new pet reported in: " + string.Join(",", added));

                // One that never reports in is taken off the roster and the slot is freed
                added.Clear();
                two.Hub.Request("add", value: "claude", reply: (ok, e) => added.Add(ok + ":" + e));
                if (!Pump(f, () => added.Count == 1) || added[0].StartsWith("True")) throw new Exception("A pet that never reported in was confirmed");
                if (Store.Roster().Contains("5")) throw new Exception("A pet that never reported in stayed on the roster");

                // Every spare number still held by a pet waving goodbye: ask to wait instead of launching one that cannot start
                added.Clear();
                f.Running.UnionWith(new[] { "5", "6" });
                main.Launched.Clear();
                two.Hub.Request("add", value: "claude", reply: (ok, e) => added.Add(ok + ":" + e));
                if (!Pump(f, () => added.Count == 1) || !added[0].Contains("等它走了再试") || main.Launched.Count != 0)
                    throw new Exception("Add with no free number did not ask to wait: " + string.Join(",", added));
                Console.WriteLine("PASS: adding waits for the new pet to report in, frees the slot when it never does, and asks to wait while numbers are still in use");
            }
            finally { CloseFamily(f); }

            f = NewFamily();
            try
            {
                FakeHubHost main = f.Pets["main"], two = f.Pets["2"];
                ((PetHubServer)main.Hub).AddWaitMs = 5000;   // 刚取消的编号多久内不再用（跟着它走），留足余量
                // Cancelled on its way, then added again: the old process reporting in late is not taken for the new add
                var replies = new List<string>();
                two.Hub.Request("add", value: "claude", reply: (ok, e) => replies.Add("first:" + ok));
                if (!Pump(f, () => main.Launched.Count == 1)) throw new Exception("Add did not launch");
                var oldToken = main.Tokens["4"];
                two.Hub.Request("pet", "4", "dismiss");
                if (!Pump(f, () => replies.Contains("first:False"))) throw new Exception("Cancelling an add on its way did not answer");
                two.Hub.Request("add", value: "desktop", reply: (ok, e) => replies.Add("second:" + ok));
                if (!Pump(f, () => main.Launched.Count == 2) || main.Launched[1] != "5:desktop") throw new Exception("A number just cancelled was reused: " + string.Join(",", main.Launched));
                var stale = JoinLate(f, "4", oldToken);
                if (!Pump(f, () => stale.Applied.Contains("dismiss:"))) throw new Exception("The late old process was not sent away");
                if (Store.Roster().Contains("4") || replies.Contains("second:True")) throw new Exception("The late old process was taken for the new add");
                JoinLate(f, "5", main.Tokens["5"]);
                if (!Pump(f, () => replies.Contains("second:True")) || !Store.Roster().Contains("5")) throw new Exception("Second add was not confirmed");

                // An add still on its way when everyone quits is not kept for next time
                two.Hub.Request("add", value: "claude");
                if (!Pump(f, () => main.Launched.Count == 3)) throw new Exception("Third add did not launch");
                var third = main.Launched[2].Split(':')[0];
                main.Hub.Request("quitAll");
                if (!Pump(f, () => two.Left)) throw new Exception("Quit all did not reach the pets");
                if (Store.Roster().Contains(third)) throw new Exception("An add that never reported in was kept in the roster");
                Console.WriteLine("PASS: a late process from a cancelled add is sent away, a cancelled number waits before reuse, and a pet is written to the roster only once it reports in");
            }
            finally { CloseFamily(f); PetHubNames.ClearStopping(); }
        }

        // 跟同一个 Claude 窗口的桌宠排成一组（ZOrderRule.InClaudeStack，2026-11-27）：只看从 Claude 往上的窗口序列，不碰真窗口
        /// <summary>协调中心拆出来的两个小类，不连管道直接测</summary>
        static void TestPetParts()
        {
            var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
            Dictionary<string, object> S(object sid, object ts, string pose = "") => new Dictionary<string, object> { ["sid"] = sid, ["ts"] = ts, ["pose"] = pose };
            var book = new SessionBook();
            var got = book.Merge(new[] { S("a", now - 5, "old"), S("a", now, "new"), S("b", now - 900), S("c", double.NaN), S("", now) });
            if (string.Join(",", got.Select(x => x["sid"])) != "a,a,b") throw new Exception("Session book kept bad records: " + string.Join(",", got.Select(x => x["sid"])));
            if (!book.Ids.SequenceEqual(new[] { "a" })) throw new Exception("Session book kept an expired session");
            book.Merge(new[] { S("a", now - 1, "late") });
            if ((string)book.Values[0]["pose"] != "new") throw new Exception("An older session state arriving late won");

            var adds = new PetAdds();
            var replies = new List<string>();
            var t1 = adds.Begin("2", (ok, e) => replies.Add("first:" + ok));
            if (!adds.Contains("2") || adds.Free("2", 0, 30000)) throw new Exception("A number waiting to report in was free");
            if (adds.End("2", "someone-else", true, 0) != null) throw new Exception("Another add's timeout touched this one");
            adds.End("2", t1, true, 100000)(false, "");
            if (adds.Free("2", 110000, 30000) || !adds.Free("2", 131000, 30000)) throw new Exception("A cancelled number was not held back for exactly the hold time");
            adds.Begin("3", null);
            adds.End("3", adds.Token("3"), false, 100000);
            if (!adds.Free("3", 100000, 30000)) throw new Exception("A launch that never started was held back");
            adds.Begin("4", (ok, e) => replies.Add("four:" + ok));
            adds.Confirm("4")(true, "");
            if (adds.Contains("4") || string.Join(",", replies) != "first:False,four:True") throw new Exception("Add replies went wrong: " + string.Join(",", replies));
            Console.WriteLine("PASS: session book keeps the newest valid state per session for 10 minutes; adds wait, confirm, end and hold numbers as they should");
        }

        /// <summary>检查更新的两条规则：版本号怎么比、GitHub 的回答怎么认（不连网）</summary>
        static void TestUpdateCheck()
        {
            var newer = new[] { ("v0.5.2", "0.5.1", true), ("0.10.0", "0.9.9", true), ("1.0", "0.9.9", true), ("0.5.1", "0.5.1", false),
                ("0.5.1-beta", "0.5.1", false), ("0.4.2", "0.5.1", false), ("latest", "0.5.1", false), ("0.5.2", "dev", false) };
            foreach (var (a, b, want) in newer) if (UpdateCheck.Newer(a, b) != want) throw new Exception($"Newer({a}, {b}) should be {want}");
            var ok = UpdateCheck.Parse("{\"tag_name\": \"v0.6.0\", \"html_url\": \"https://github.com/kirito1207/claudia-pet/releases/tag/v0.6.0\"}");
            if (ok?.version != "0.6.0" || ok?.url != "https://github.com/kirito1207/claudia-pet/releases/tag/v0.6.0") throw new Exception("Release not parsed");
            if (UpdateCheck.Parse("{\"tag_name\": \"0.6.0\", \"html_url\": \"https://evil.example/x\"}")?.url != UpdateCheck.ReleasesPage) throw new Exception("A non-GitHub page was kept");
            if (UpdateCheck.Parse("{\"message\": \"Not Found\"}") != null || UpdateCheck.Parse("not json") != null || UpdateCheck.Parse("{\"tag_name\": \"nightly\"}") != null)
                throw new Exception("An unreadable answer was taken as a release");
            Console.WriteLine("PASS: update check compares version numbers and only takes GitHub release pages");
        }

        /// <summary>认 Claude 桌面端的进程路径：商店版两种包名和安装版都算，Claude Code 命令行、启动器、名字相近的别的包不算（issue #11）</summary>
        static void TestClaudeDesktop()
        {
            var checks = new (string path, bool desktop, bool appExe)[]
            {
                (@"C:\Program Files\WindowsApps\Claude_19.9903.1.0_x64__pzs8sxrjxfjjc\app\Claude.exe", true, true),
                (@"C:\Program Files\WindowsApps\AnthropicPBC.Claude_18.19841.1.0_x64__abcdefghijklm\app\Claude.exe", true, true),
                (@"c:\program files\windowsapps\anthropicpbc.claude_18.19841.1.0_x64__abcdefghijklm\app\claude.exe", true, true),
                (@"C:\Program Files\WindowsApps\Claude_19.9903.1.0_x64__pzs8sxrjxfjjc\app\resources\claude.exe", true, false),
                (@"C:\Users\me\AppData\Local\Claude-Data\claude_pzs8sxrjxfjjc\claude-code\2.1.345\a93061786b48\claude.exe", false, false),
                (@"C:\Program Files\WindowsApps\SomeoneElse.Claude_1.0.0.0_x64__zzzz\app\Claude.exe", false, false),
                (@"C:\Program Files\WindowsApps\ClaudeHelper_1.0.0.0_x64__zzzz\app\Claude.exe", false, false),
                (@"C:\Program Files\WindowsApps\Other_1.0_x64__z\Claude_\app\Claude.exe", false, false),
                (@"C:\Users\me\AppData\Local\AnthropicClaude\app-19.9903.1\claude.exe", true, true),
                (@"C:\Users\me\AppData\Local\AnthropicClaude\app-1.0.0\Claude.exe", true, true),
                (@"C:\Users\me\AppData\Local\AnthropicClaude\claude.exe", false, false),
                (@"C:\Users\me\AppData\Local\AnthropicClaude\app-19.9903.1\resources\claude.exe", false, false),
                (@"C:\Users\me\AppData\Local\AnthropicClaude\app-\claude.exe", false, false),
                (@"C:\Users\me\AppData\Roaming\Claude\claude-code\2.1.345\a93061786b48\claude.exe", false, false),
                (null, false, false), ("", false, false),
            };
            foreach (var (path, desktop, appExe) in checks)
            {
                if (ClaudeDesktop.IsDesktopProcess(path) != desktop) throw new Exception($"IsDesktopProcess({path}) should be {desktop}");
                if (ClaudeDesktop.IsAppExe(path) != appExe) throw new Exception($"IsAppExe({path}) should be {appExe}");
            }
            Console.WriteLine("PASS: Claude desktop is found under both store package names and as the installer (AnthropicClaude) build; Claude Code, the launcher and look-alikes are not");
        }

        /// <summary>桌面端 MCP 写进正开着的那个 Claude 的配置；撤销时清掉每一份；从菜单退出后什么时候重新出来</summary>
        static void TestClaudeConfigAndQuit(string data)
        {
            void Check(bool ok, string what) { if (!ok) throw new Exception(what); }
            string local = Path.Combine(data, "cfg", "Local"), roaming = Path.Combine(data, "cfg", "Roaming");
            string Config(string dir, int hoursAgo)
            {
                Directory.CreateDirectory(dir); var f = Path.Combine(dir, "claude_desktop_config.json");
                File.WriteAllText(f, "{\"mcpServers\":{\"other\":{\"command\":\"x\"},\"" + Store.AppName + "\":{\"command\":\"C:\\\\gone\\\\claudia-pet.exe\",\"args\":[\"--mcp\"]}}}"); File.SetLastWriteTimeUtc(f, DateTime.UtcNow.AddHours(-hoursAgo)); return f;
            }
            const string storeApp = @"C:\Program Files\WindowsApps\Claude_19.9903.1.0_x64__pzs8sxrjxfjjc\app\Claude.exe", installed = @"C:\Users\me\AppData\Local\AnthropicClaude\app-19.9903.1\claude.exe";
            string Pick(params string[] running) => Pet.PickDesktopConfig(local, roaming, running.ToList(), out _);
            Check(ClaudeDesktop.FamilyOf(storeApp) == "Claude_pzs8sxrjxfjjc" && ClaudeDesktop.FamilyOf(installed) == null, "Package family: " + ClaudeDesktop.FamilyOf(storeApp));
            var fresh = Path.Combine(roaming, "Claude", "claude_desktop_config.json");
            Check(Pick() == fresh, "Nothing there yet: " + Pick());
            var ofStore = Config(Path.Combine(local, "Claude-Data", "claude_pzs8sxrjxfjjc"), 1);
            Directory.CreateDirectory(Path.GetDirectoryName(fresh));
            Check(Pick(installed) == fresh, "The installer build runs without a config yet, but the store build's was taken");
            var ofInstaller = Config(Path.GetDirectoryName(fresh), 5);
            Check(Pick(installed) == ofInstaller, "The installer build runs, but the newer config of the store build was taken");
            Check(Pick(storeApp) == ofStore && Pick() == ofStore, "The store build's config was not taken");
            File.SetLastWriteTimeUtc(ofInstaller, DateTime.UtcNow);
            Check(Pick(storeApp) == ofStore && Pick() == ofInstaller, "The running store build lost to a newer file");
            Check(Pet.HasMcpEntry(ofStore) && Pet.HasMcpEntry(ofInstaller), "Our entry was not seen");
            Pet.SetMcpIn(ofStore, false);
            Check(!Pet.HasMcpEntry(ofStore) && File.ReadAllText(ofStore).Contains("other"), "Removing our entry went wrong");

            // an entry that only shares the name, and one of another copy that is still there, are not ours to remove
            var copy = Path.Combine(data, "cfg", "copy", "claudia-pet.exe"); Directory.CreateDirectory(Path.GetDirectoryName(copy)); File.WriteAllText(copy, "");
            string self = System.Diagnostics.Process.GetCurrentProcess().MainModule.FileName;
            foreach (var (command, arg, ours) in new[] { (@"C:\tools\node.exe", "--mcp", false), (@"C:\gone\claudia-pet.exe", "--serve", false), (@"C:\gone\claudia-pet.exe", "--mcp", true), (@"C:\gone\Claudia.exe", "--mcp", true), (copy, "--mcp", false), (self, "--mcp", true) })
            {
                Store.WriteJson(ofStore, new Dictionary<string, object> { ["mcpServers"] = new Dictionary<string, object> { [Store.AppName] = new Dictionary<string, object> { ["command"] = command, ["args"] = new[] { arg } } } });
                Check(Pet.HasMcpEntry(ofStore) == ours, $"HasMcpEntry({command} {arg}) should be {ours}");
                Pet.SetMcpIn(ofStore, false);
                Check(File.ReadAllText(ofStore).Contains(Store.AppName) != ours, $"Removing with {command} {arg} there went wrong");
            }
            Store.WriteJson(ofStore, new Dictionary<string, object> { ["mcpServers"] = new Dictionary<string, object> { ["claudia"] = new Dictionary<string, object> { ["command"] = "python", ["args"] = new[] { "claudia.py" } } } });
            Pet.SetMcpIn(ofStore, true); Check(File.ReadAllText(ofStore).Contains("claudia.py") && Pet.HasMcpEntry(ofStore), "Connecting removed someone else's \"claudia\" entry");
            Pet.SetMcpIn(ofStore, false); Check(File.ReadAllText(ofStore).Contains("claudia.py") && !Pet.HasMcpEntry(ofStore), "Disconnecting removed someone else's \"claudia\" entry");
            // plugin folders: connecting replaces other copies of ours, disconnecting leaves a copy that is still there
            string PluginAt(string name, string dir) { var d = Path.Combine(data, "cfg", dir, "plugin"); Directory.CreateDirectory(Path.Combine(d, ".claude-plugin")); File.WriteAllText(Path.Combine(d, ".claude-plugin", "plugin.json"), "{\"name\":\"" + name + "\"}"); return d; }
            string another = PluginAt("claudia-pet", "somewhere"), foreign = PluginAt("other", "claudia-tools"), moved = Path.Combine(data, "cfg", "claudia-pet-0.5", "plugin"), unplugged = @"Q:\work\plugin";
            var before4 = new List<string> { another, foreign, moved, unplugged };
            var connected = Pet.PluginDirsAfter(before4, true);
            Check(connected.Count == 3 && connected[0] == foreign && connected[1] == unplugged, "Plugin folders after connecting: " + string.Join(";", connected));
            Check(string.Join(";", Pet.PluginDirsAfter(connected.Concat(new[] { another, moved }).ToList(), false)) == string.Join(";", foreign, unplugged, another), "Plugin folders after disconnecting");

            var quit = new DateTime(2026, 12, 27, 12, 0, 0, DateTimeKind.Utc); DateTime before = quit.AddHours(-1), after = quit.AddHours(1);
            foreach (var (desktop, caller, signedIn, still) in new (DateTime?, DateTime?, DateTime?, bool)[]
            {
                (before, before, before, true), (after, after, before, false),
                (before, after, before, true),    // the desktop app stayed open; a new session in it is not a reopened Claude
                (null, before, before, true), (null, after, before, false),   // terminal only: the old session, a new one
                (null, before, after, false), (null, null, after, false), (null, null, before, true), (null, null, null, true),
            })
                Check(Ensure.StillQuit(quit, desktop, caller, signedIn) == still, $"StillQuit(desktop {desktop}, caller {caller}, signed in {signedIn}) should be {still}");
            var signed = Ensure.SignedInAt();
            Check(signed != null && signed < DateTime.UtcNow && signed > DateTime.UtcNow.AddYears(-1), "Sign-in time could not be read: " + signed);
            var desktop0 = System.Diagnostics.Process.GetProcessesByName("explorer").Where(p => p.SessionId == System.Diagnostics.Process.GetCurrentProcess().SessionId).Select(p => p.StartTime.ToUniversalTime()).DefaultIfEmpty(DateTime.UtcNow).Min();
            Check(signed <= desktop0.AddSeconds(5), $"Signed in at {signed}, after the desktop came up at {desktop0}");

            var book = new SessionBook(); var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
            book.Merge(new[] { new Dictionary<string, object> { ["sid"] = "long", ["ts"] = now - 1200, ["alive"] = now - 30 }, new Dictionary<string, object> { ["sid"] = "gone", ["ts"] = now - 1200, ["alive"] = now - 900 },
                new Dictionary<string, object> { ["sid"] = "odd", ["ts"] = now - 1200, ["alive"] = "x" } });
            Check(string.Join(",", book.Ids) == "long", "Sessions kept: " + string.Join(",", book.Ids));
            Console.WriteLine($"PASS: MCP goes to the config of the Claude that is running and is removed from every one; after a menu quit she comes back once Claude or Windows was reopened (signed in {signed:u}); a session in a long step is kept");
        }

        static void TestZOrder()
        {
            IntPtr claude = (IntPtr)100, other = (IntPtr)200, a = (IntPtr)1, b = (IntPtr)2, hidden = (IntPtr)9, app = (IntPtr)50;
            (IntPtr, bool, IntPtr) P(IntPtr h, IntPtr following) => (h, true, following);   // 一只看得见的桌宠，跟着 following
            var checks = new (string what, (IntPtr, bool, IntPtr)[] above, IntPtr pet, bool expected)[]
            {
                ("A right above Claude", new[] { P(a, claude) }, a, true),
                ("A → B → Claude: both stay", new[] { P(b, claude), P(a, claude) }, a, true),
                ("A → B → Claude: B stays", new[] { P(b, claude), P(a, claude) }, b, true),
                ("invisible windows in between do not count", new[] { (hidden, false, IntPtr.Zero), P(a, claude) }, a, true),
                ("an app covering Claude below A: A fell out", new[] { (app, true, IntPtr.Zero), P(a, claude) }, a, false),
                ("B in place even if A fell out above an app", new[] { P(b, claude), (app, true, IntPtr.Zero), P(a, claude) }, b, true),
                ("a pet following another Claude is not in the group", new[] { P(b, other), P(a, claude) }, a, false),
                ("nothing above Claude", new (IntPtr, bool, IntPtr)[0], a, false),
            };
            foreach (var (what, above, pet, expected) in checks)
                if (ZOrderRule.InClaudeStack(above, pet, claude) != expected) throw new Exception("Z-order rule failed: " + what);
            Console.WriteLine("PASS: pets following the same Claude window form one group and stay put once stacked; a pet that fell out goes back");
        }

        [STAThread]
        static int Main()
        {
            var id = "test-" + Guid.NewGuid().ToString("N");
            var data = Path.Combine(Path.GetTempPath(), "claudia-" + id);
            Environment.SetEnvironmentVariable("CLAUDIA_DATA_DIR", data);
            Environment.SetEnvironmentVariable("CLAUDIA_STATE_DIR", Path.Combine(data, "state"));
            try { Pet.TestHandoff(); Pet.TestDeskPosition(); Pet.TestFeetOnBottom(); Pet.TestFeetOnToggleFollow(); Pet.TestFollowPosition(); Pet.TestMenuOwner(); Pet.TestMenuStaysOnTop(); Pet.TestViewingTitle(); Pet.TestAppearance(); Pet.TestLanguageSetting(); Pet.TestLocResolve(); Pet.TestLocLookup(); Pet.TestMenuFromLocale(id + "-i18n"); Pet.TestLocKeysExist(); Pet.TestLineTables(id + "-lines"); TestCharacterMigration(id); TestLegacyMirrorMigration(id + "-legacy"); TestZOrder(); TestClaudeDesktop(); TestClaudeConfigAndQuit(data); TestPetParts(); TestUpdateCheck(); TestPetHub(); return 0; }
            catch (Exception e) { Console.Error.WriteLine(e); return 1; }
            finally
            {
                // hub threads may still be writing their last log line into it
                for (var i = 0; Directory.Exists(data); i++)
                    try { Directory.Delete(data, true); }
                    catch (IOException) { if (i == 20) break; System.Threading.Thread.Sleep(100); }
            }
        }
    }
}
