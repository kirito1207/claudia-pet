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
            var input = new Pet(null) { Host = new DirectHost("test", 582, 382), ready = true };   // 582 x 382 = default canvas (Pet.BaseWidth x Pet.BaseHeight)
            input.hitRects = new object[] { new object[] { 10, 15, 50, 30 } };
            input.UpdateHitRects();
            var applied = input.Host.HitRects;
            Check(applied.Count == 1 && applied[0] == new Rectangle(10, 15, 50, 30), "Reported hit rectangle was not applied");
            input.UpdateHitRects();
            Check(ReferenceEquals(input.Host.HitRects, applied), "Unchanged hit geometry was rebuilt");
            input.Host.Width = 1164;   // twice the 582 canvas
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
            const int windowWidth = 931, windowHeight = 611;   // 582 x 382 canvas at size 1.6
            Check(area.Right - area.Left >= windowWidth + 200 && area.Bottom - area.Top >= windowHeight, "Primary work area too small for the desk position test");
            var hits = new object[] { new object[] { 207, 15, 169, 300 } };   // body 207..376 in canvas px: margins left 331, top 24, right 330 at width 931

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

            var kept = Create(area.Left - 254, area.Top);
            kept.PlaceOnDesktop();
            Check(Left(kept) == area.Left - 254 && Top(kept) == area.Top, "Saved desk position was clamped by the window edge before the body was known");
            kept.DesktopPlace();
            Check(Left(kept) == area.Left - 254, "Periodic clamp moved the window before the body was known");
            kept.SaveDeskPosition();
            Check(SavedX() == area.Left - 254, "Desk position was rewritten before the body was known");
            kept.hitRects = hits;
            kept.ready = true;
            kept.UpdateHitRects();
            kept.DesktopPlace();
            Check(Left(kept) == area.Left - 254, "Body inside the work area was moved once the body was known");
            kept.SaveDeskPosition();
            Check(SavedX() == area.Left - 254, "Valid desk position changed after the body was known");
            kept.Host.Dispose();

            var off = Create(area.Left - 400, area.Top);   // body 69 px past the left edge; the window centre stays on the primary monitor whatever sits to its left
            off.PlaceOnDesktop();
            Check(Left(off) == area.Left - 400, "Off-screen saved position was clamped before the body was known");
            off.hitRects = hits;
            off.ready = true;
            off.UpdateHitRects();
            off.DesktopPlace();
            Check(Left(off) == area.Left - 331, "Off-screen saved position was not pulled back by the body bounds");
            off.Host.Dispose();
            Console.WriteLine("PASS: desk position survives startup before the body is reported, and an off-screen one is pulled back by the body");
        }
        // With the nameplate and the quota both hidden the page reports feetGap (feet to canvas bottom), and the feet may go down to the area's bottom edge:
        // ClampToArea, the drag/throw floor (MotionGeometry maxY) and the default desk spot use it. With either shown the page reports the space below the lowest visible label, re-sent when a label is toggled, the text size changes or the quota row count changes.
        public static void TestFeetOnBottom()
        {
            if (!FollowNative.WorkAreaAt(0, 0, out var area, primary: true)) throw new Exception("No primary work area");
            const int windowWidth = 931, windowHeight = 611, gap = 96;   // 582 x 382 canvas at size 1.6; 96 canvas px from the feet to the canvas bottom
            var mb = (int)Math.Round(gap * (double)windowWidth / 582);
            var hits = new object[] { new object[] { 207, 15, 169, 300 } };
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
                hidden.Host.Dispose(); shown.Host.Dispose(); plain.Host.Dispose(); odd.Host.Dispose();
            }
            finally { Store.Settings = oldSettings; }
            Console.WriteLine("PASS: feet reach the area bottom (clamp, drag/throw floor, default desk spot) only while the page reports no nameplate and no quota text; the window bottom is the floor otherwise; a text toggle moves a pet standing on the floor to the new floor when the report comes, leaves one in the air alone, and saves the desk position");
        }
        // The same toggle inside a Claude window: the pet is re-placed against the window once, the saved offset follows, and the next re-place from the offsets keeps the height.
        public static void TestFeetOnToggleFollow()
        {
            const int windowWidth = 931, windowHeight = 611, claudeWidth = 1200, claudeHeight = 800, gap = 96;
            var mb = (int)Math.Round(gap * (double)windowWidth / 582);
            var hits = new object[] { new object[] { 207, 15, 169, 300 } };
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
                    if (!probe.TargetRect(out var c)) throw new Exception("Fake Claude window is not visible");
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
        sealed class FakeClaude : System.Windows.Forms.Form
        {
            protected override bool ShowWithoutActivation => true;
        }
        // A saved follow offset is kept while the page has not reported the body yet (margins unknown), and clamped by the body once it has.
        public static void TestFollowPosition()
        {
            const int windowWidth = 931, windowHeight = 611, claudeWidth = 1200, claudeHeight = 800;   // window: 582 x 382 canvas at size 1.6
            var hits = new object[] { new object[] { 207, 15, 169, 300 } };   // body margins left 331, top 24, right 330 at width 931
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
                if (!probe.TargetRect(out c)) throw new Exception("Fake Claude window is not visible");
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

                var keptFollow = Saved(300);   // window 300 px past Claude's left edge, body 31 px inside Claude's left edge
                var kept = Create(keptFollow);
                kept.PlaceAtOffsets();
                Check(Left(kept) == c.Left - 300, "Saved follow offset was clamped by the window edge when placed before the body was known");
                kept.FollowPlace();
                Check(Left(kept) == c.Left - 300, "Periodic follow clamped the window before the body was known");
                kept.lastClaude = null;
                kept.FollowPlace();
                Check(Left(kept) == c.Left - 300, "Re-placing from the offsets clamped the window before the body was known");
                kept.SaveFollowOffsets();
                Check(Left(kept) == c.Left - 300 && ReferenceEquals(Store.Settings["follow"], keptFollow), "Follow offsets were rewritten before the body was known");
                Report(kept);
                kept.FollowPlace();
                Check(Left(kept) == c.Left - 300, "Body inside Claude was moved once the body was known");
                kept.SaveFollowOffsets();
                Check(Left(kept) == c.Left - 300 && SavedRight() == (int)keptFollow["right"], "Valid follow offset changed after the body was known");
                kept.Host.Dispose();

                var offFollow = Saved(400);   // window 400 px past the left edge, body 69 px outside
                var off = Create(offFollow);
                off.PlaceAtOffsets();
                Check(Left(off) == c.Left - 400, "Off-screen saved offset was clamped before the body was known");
                off.FollowPlace();
                Check(Left(off) == c.Left - 400, "Periodic follow clamped an off-screen offset before the body was known");
                Report(off);
                off.FollowPlace();
                Check(Left(off) == c.Left - 331, "Saved offset with the body outside Claude was not pulled back by the body bounds");
                off.SaveFollowOffsets();
                Check(SavedRight() == c.Right - windowWidth - (c.Left - 331), "Pulled-back follow offset was not saved once the body was known");
                off.Host.Dispose();
            }
            Console.WriteLine("PASS: follow offset survives startup before the body is reported, and one with the body outside Claude is pulled back by the body");
        }
        // Stay-in "terminal": the pet follows the last focused terminal window (exe name decides), hides when there is none, keeps its own shared offsets.
        public static void TestFollowTerminal()
        {
            const int windowWidth = 931, windowHeight = 611, termWidth = 900, termHeight = 700;   // window: 582 x 382 canvas at size 1.6
            var hits = new object[] { new object[] { 207, 15, 169, 300 } };   // body margins left 331, top 24, right 330 at width 931
            Native.RECT area;
            if (!FollowNative.WorkAreaAt(0, 0, out area, primary: true)) throw new Exception("No primary work area");
            var exes = new Dictionary<IntPtr, string>();
            var oldExeOf = FollowNative.ExeOfWindow;
            FollowNative.ExeOfWindow = h => exes.TryGetValue(h, out var e) ? e : null;   // fake windows belong to this test process: name them by hand
            var oldForeground = FollowNative.ForegroundWindow;
            FollowNative.ForegroundWindow = () => IntPtr.Zero;   // PlaceHome and SwitchArea read the foreground window: with the real one a fake window that holds focus is recorded as the terminal, so no real window decides the result until a section sets its own
            var forms = new List<FakeClaude>();
            try
            {
                FakeClaude Fake(string title, string exe, int x, int y)
                {
                    var f = new FakeClaude
                    {
                        FormBorderStyle = System.Windows.Forms.FormBorderStyle.None, ShowInTaskbar = false, Opacity = 0, Text = title,
                        StartPosition = System.Windows.Forms.FormStartPosition.Manual, Bounds = new Rectangle(area.Left + x, area.Top + y, termWidth, termHeight),
                    };
                    f.Show();
                    exes[f.Handle] = exe;
                    forms.Add(f);
                    return f;
                }
                var left = Fake("left", "wezterm-gui.exe", 100, 50);
                var right = Fake("right", "WindowsTerminal.exe", 700, 250);
                var other = Fake("other", "notepad.exe", 400, 150);
                var untitled = Fake("", "alacritty.exe", 300, 100);

                // classifier: every listed exe (any case) is a terminal; look-alikes, untitled and non-top-level-visible windows are not
                foreach (var exe in new[] { "WindowsTerminal.exe", "WindowsTerminalPreview.exe", "conhost.exe", "OpenConsole.exe", "wezterm-gui.exe", "alacritty.exe", "mintty.exe", "ConEmu.exe", "ConEmu64.exe", "Code.exe", "code.exe" })
                {
                    exes[left.Handle] = exe;
                    Check(FollowNative.TerminalOf(left.Handle) == left.Handle, exe + " was not taken as a terminal");
                }
                foreach (var exe in new[] { "notepad.exe", "claude.exe", "explorer.exe", "wezterm.exe", "Code - Insiders.exe", "", null })
                {
                    exes[left.Handle] = exe;
                    Check(FollowNative.TerminalOf(left.Handle) == IntPtr.Zero, (exe ?? "unknown exe") + " was taken as a terminal");
                }
                exes[left.Handle] = "wezterm-gui.exe";
                Check(FollowNative.TerminalOf(untitled.Handle) == IntPtr.Zero, "A window without a title was taken as a terminal");
                Check(FollowNative.TerminalOf(IntPtr.Zero) == IntPtr.Zero, "No window was taken as a terminal");
                Native.RECT lc, rc;
                Pet Tracking(IntPtr h)   // a bare pet whose last focused terminal is h (pid recorded as the real hook does)
                {
                    var p = new Pet(null) { terminalMode = true };
                    Check(p.RememberTerminal(h), "Fake terminal was not remembered");
                    return p;
                }
                Check(Tracking(left.Handle).TargetRect(out lc) && lc.Right - lc.Left == termWidth, "Fake terminal is not visible");
                Check(Tracking(right.Handle).TargetRect(out rc) && rc.Left != lc.Left, "Fake terminals share a position");

                Pet Create(Dictionary<string, object> terminalOffsets, Dictionary<string, object> follow)
                {
                    Store.Settings = new Dictionary<string, object> { ["mode"] = "terminal" };
                    if (terminalOffsets != null) Store.Settings["followTerminal"] = terminalOffsets;
                    if (follow != null) Store.Settings["follow"] = follow;
                    var pet = new Pet(null) { Host = new DirectHost("test", windowWidth, windowHeight) { Bounds = new Rectangle(area.Left + 100, area.Top + 100, windowWidth, windowHeight) } };
                    pet.hwnd = pet.Host.Handle;
                    pet.terminalMode = true;
                    pet.LoadFollowOffsets();
                    return pet;
                }
                int Left(Pet pet) { Native.GetWindowRect(pet.hwnd, out var r); return r.Left; }
                int Top(Pet pet) { Native.GetWindowRect(pet.hwnd, out var r); return r.Top; }
                void ReusedHandle(Pet pet) { foreach (var e in pet.terminals) e.Pid++; }
                bool Hidden(Pet pet) => Left(pet) <= -5000 && !pet.shownInClaude;
                bool InTerminal(Pet pet, Native.RECT t) => pet.shownInClaude && Left(pet) == t.Right - windowWidth - pet.offRight && Top(pet) == t.Bottom - windowHeight - pet.offBottom;
                void Report(Pet pet) { pet.hitRects = hits; pet.ready = true; pet.UpdateHitRects(); }
                void Done(Pet pet) { if (pet.moveHook != IntPtr.Zero) FollowNative.Unhook(pet.moveHook); pet.Host.Dispose(); }

                var followUntouched = new Dictionary<string, object> { ["right"] = 777, ["bottom"] = 55 };
                var pet1 = Create(null, followUntouched);
                Check(pet1.WantArea() == Area.Terminal, "Mode terminal did not choose the terminal area");
                Check(pet1.offRight == Pet.HomeOffRight && pet1.offBottom == Pet.DefaultOffBottom, "Terminal offsets did not start from the defaults (follow must not leak in)");
                pet1.PlaceAtOffsets();
                Check(Hidden(pet1), "Pet showed before any terminal was focused");
                pet1.FollowPlace();
                Check(Hidden(pet1), "Pet showed with no terminal focused");
                pet1.FollowTerminal(other.Handle);
                Check(Hidden(pet1) && pet1.terminalHwnd == IntPtr.Zero, "Focusing a non-terminal picked a terminal");

                pet1.FollowTerminal(left.Handle);
                Check(pet1.terminalHwnd == left.Handle && InTerminal(pet1, lc), "Focusing the left terminal did not move the pet into it");
                pet1.FollowTerminal(right.Handle);
                Check(pet1.terminalHwnd == right.Handle && InTerminal(pet1, rc), "Focusing the right terminal did not move the pet into it");
                pet1.FollowTerminal(left.Handle);
                Check(pet1.terminalHwnd == left.Handle && InTerminal(pet1, lc), "Focusing the left terminal again did not move the pet back");
                pet1.FollowTerminal(right.Handle);
                var rightLeft = Left(pet1);
                pet1.FollowTerminal(other.Handle);
                pet1.FollowPlace();
                Check(pet1.terminalHwnd == right.Handle && Left(pet1) == rightLeft && InTerminal(pet1, rc), "Focusing a non-terminal moved the pet away from the last terminal");

                // offsets: one shared set, saved under its own key, "follow" untouched
                Check(ReferenceEquals(Store.Settings["follow"], followUntouched), "Switching terminals rewrote follow");
                Report(pet1);
                pet1.FollowPlace();
                Native.MoveTo(pet1.hwnd, Left(pet1) - 60, Top(pet1) - 30);   // a drag
                pet1.SaveFollowOffsets();
                var saved = (Dictionary<string, object>)Store.Settings["followTerminal"];
                Native.GetWindowRect(pet1.hwnd, out var pr);
                Check(Convert.ToInt32(saved["right"]) == rc.Right - pr.Right && Convert.ToInt32(saved["bottom"]) == rc.Bottom - pr.Bottom && Convert.ToInt32(saved["right"]) == Pet.DefaultOffRight + 60, "Dragged terminal offsets were not saved to followTerminal");
                Check(ReferenceEquals(Store.Settings["follow"], followUntouched) && (int)followUntouched["right"] == 777, "Saving terminal offsets touched follow");
                pet1.FollowTerminal(left.Handle);
                Check(InTerminal(pet1, lc) && pet1.offRight == Pet.DefaultOffRight + 60, "The other terminal did not get the same offsets");
                pet1.terminalMode = false;   // back to the Claude window: its own offsets are read again
                pet1.LoadFollowOffsets();
                Check(pet1.offRight == 777 && pet1.offBottom == 55, "Leaving the terminal did not read the follow offsets");
                pet1.terminalMode = true;
                pet1.LoadFollowOffsets();
                Check(pet1.offRight == Pet.DefaultOffRight + 60, "Returning to the terminal did not read followTerminal");

                // hide rule: with no other terminal to go to, a minimized / hidden / closed target hides the pet (the fallback to another terminal is TestTerminalFallback)
                pet1.FollowTerminal(right.Handle);
                Check(InTerminal(pet1, rc), "Pet did not follow the right terminal before it was minimized");
                right.WindowState = System.Windows.Forms.FormWindowState.Minimized;
                pet1.FollowPlace();
                Check(pet1.terminalHwnd == left.Handle && InTerminal(pet1, lc), "Pet did not fall back to the other terminal when its terminal was minimized");
                pet1.FollowTerminal(other.Handle);
                Check(InTerminal(pet1, lc), "A non-terminal moved the pet away from the fallback terminal");
                left.Hide();
                pet1.FollowPlace();
                Check(Hidden(pet1), "Pet stayed visible after its terminal was hidden and the other one was minimized");
                left.Show();
                pet1.FollowPlace();
                Check(InTerminal(pet1, lc), "Pet did not come back when its terminal showed again");
                left.Close();
                pet1.FollowPlace();
                Check(Hidden(pet1) && pet1.terminalHwnd == IntPtr.Zero, "Pet stayed visible after its terminal was closed, or kept its handle");
                Done(pet1);

                // startup guard: a saved terminal offset is kept while the body is unknown, then pulled back by the body
                exes[other.Handle] = "wezterm-gui.exe";
                Native.RECT oc; Tracking(other.Handle).TargetRect(out oc);
                var offSaved = new Dictionary<string, object> { ["right"] = oc.Right - windowWidth - (oc.Left - 400), ["bottom"] = 100 };   // window 400 px past the left edge, body 69 px outside
                var pet2 = Create(offSaved, followUntouched);
                pet2.FollowTerminal(other.Handle);
                Check(Left(pet2) == oc.Left - 400, "Saved terminal offset was clamped before the body was known");
                pet2.FollowPlace();
                Check(Left(pet2) == oc.Left - 400, "Periodic follow clamped the terminal offset before the body was known");
                pet2.SaveFollowOffsets();
                Check(ReferenceEquals(Store.Settings["followTerminal"], offSaved), "Terminal offsets were rewritten before the body was known");
                Report(pet2);
                pet2.FollowPlace();
                Check(Left(pet2) == oc.Left - 331, "Terminal offset with the body outside was not pulled back by the body bounds");
                pet2.SaveFollowOffsets();
                Check(Convert.ToInt32(((Dictionary<string, object>)Store.Settings["followTerminal"])["right"]) == oc.Right - windowWidth - (oc.Left - 331) && ReferenceEquals(Store.Settings["follow"], followUntouched), "Pulled-back terminal offset was not saved to followTerminal alone");
                Done(pet2);

                // last focused terminal is tracked in every mode: A in terminal mode -> desktop -> focus B -> terminal = B (not the stale A)
                right.WindowState = System.Windows.Forms.FormWindowState.Normal;
                var petA = Create(null, null);
                Check(Tracking(right.Handle).TargetRect(out rc), "Restored fake terminal is not visible");
                petA.TrackTerminal(other.Handle);
                Check(petA.terminalHwnd == other.Handle && InTerminal(petA, oc), "Terminal A did not take the pet before the mode switch");
                petA.SwitchArea(Area.Desktop);
                Check(petA.desktopMode && !petA.terminalMode && petA.terminalHwnd == other.Handle, "Switching to the desktop lost terminal A");
                petA.TrackTerminal(right.Handle);   // click terminal B while on the desktop: remembered, the pet stays where it is
                Check(petA.terminalHwnd == right.Handle && petA.desktopMode, "Focusing terminal B in desktop mode was not remembered");
                petA.TrackTerminal(other.Handle); petA.TrackTerminal(right.Handle);
                petA.TrackTerminal(IntPtr.Zero);   // a non-terminal focus never forgets the last terminal
                Check(petA.terminalHwnd == right.Handle, "Focusing a non-terminal in desktop mode changed the remembered terminal");
                petA.SwitchArea(Area.Terminal);
                Check(petA.terminalHwnd == right.Handle && InTerminal(petA, rc), "Switching into terminal mode did not go to the last focused terminal B");
                Done(petA);

                // a remembered window that is gone or reused by another process is dropped on use: the pet hides until a terminal is focused (entering terminal mode with the queue emptied seeds it from the open terminals again)
                var petB = Create(null, null);
                petB.TrackTerminal(other.Handle);
                Check(InTerminal(petB, oc), "Pet did not go into the terminal before the stale check");
                ReusedHandle(petB);   // the handle now belongs to another process, as a reused handle would
                petB.FollowPlace();
                Check(Hidden(petB) && petB.terminalHwnd == IntPtr.Zero, "A terminal handle reused by another process was still followed");
                petB.TrackTerminal(other.Handle);   // really focused again: remembered fresh
                Check(InTerminal(petB, oc), "Focusing the terminal again did not bring the pet back after the stale drop");
                petB.SwitchArea(Area.Desktop);
                ReusedHandle(petB);
                petB.SwitchArea(Area.Terminal);
                Check(!Hidden(petB) && petB.terminalHwnd != IntPtr.Zero && petB.terminals.Count > 0 && petB.terminals.TrueForAll(e => FollowNative.IsSameProcessWindow(e.Hwnd, e.Pid)), "A stale terminal remembered in another mode was followed after switching into terminal mode (the queue is seeded again from the open terminals)");
                Done(petB);

                // dropping a stale terminal clears the followed-window cache only in terminal mode: in Claude mode lastClaude is the Claude position
                var gone = Fake("gone", "wezterm-gui.exe", 500, 300);
                var goneHwnd = gone.Handle;
                uint gonePid; Native.GetWindowThreadProcessId(goneHwnd, out gonePid);
                gone.Close();
                var cache = new Native.RECT { Left = 10, Top = 20, Right = 1210, Bottom = 820 };
                var petC = new Pet(null) { terminalMode = false, terminalHwnd = goneHwnd, terminalPid = gonePid };
                petC.terminals.Add(new TermEntry { Hwnd = goneHwnd, Pid = gonePid });
                petC.lastClaude = cache;
                Check(!petC.RememberTerminal(IntPtr.Zero), "A null focus was taken as a terminal");
                Check(petC.terminalHwnd == IntPtr.Zero && petC.terminalPid == 0, "A closed terminal was not dropped outside terminal mode");
                Check(petC.lastClaude.HasValue && Same(petC.lastClaude.Value, cache), "Dropping a stale terminal in Claude mode cleared the Claude position cache");
                var petD = new Pet(null) { terminalMode = true, terminalHwnd = goneHwnd, terminalPid = gonePid };
                petD.terminals.Add(new TermEntry { Hwnd = goneHwnd, Pid = gonePid });
                petD.lastClaude = cache;
                petD.RememberTerminal(IntPtr.Zero);
                Check(petD.terminalHwnd == IntPtr.Zero && petD.lastClaude == null, "Dropping a stale terminal in terminal mode kept the followed-window cache");

                // startup and area switches record the terminal that is in front right now (the foreground notification never saw it)
                var petE = Create(null, null);
                FollowNative.ForegroundWindow = () => other.Handle;
                petE.PlaceHome();
                Check(petE.terminalHwnd == other.Handle && InTerminal(petE, oc), "Startup did not go into the terminal that was already in front");
                Done(petE);
                var petF = Create(null, null);
                FollowNative.ForegroundWindow = () => IntPtr.Zero;
                petF.SwitchArea(Area.Desktop);
                Check(petF.terminalHwnd == IntPtr.Zero, "A non-terminal in front was remembered when switching to the desktop");
                FollowNative.ForegroundWindow = () => right.Handle;
                petF.SwitchArea(Area.Terminal);
                Check(petF.terminalHwnd == right.Handle && InTerminal(petF, rc), "Switching into terminal mode did not go into the terminal in front");
                Done(petF);

                // modes: terminal is accepted everywhere a mode is read; the Claude area never picks it
                Check(Store.NormalizeMode("terminal") == "terminal" && Store.NormalizeMode("desktop") == "desktop" && Store.NormalizeMode("claude") == "claude" && Store.NormalizeMode("x") == "claude" && Store.NormalizeMode(null) == "claude", "Mode normalizer");
                Check(PetHubNames.Info("n", "terminal")["mode"] as string == "terminal" && PetHubNames.InfoFromSettings(new Dictionary<string, object> { ["mode"] = "terminal" })["mode"] as string == "terminal", "Hub did not keep mode terminal");
                Store.Settings = new Dictionary<string, object> { ["mode"] = "claude" };
                Check(new Pet(null).WantArea() == Area.Claude, "Mode claude chose the terminal area");
            }
            finally
            {
                FollowNative.ExeOfWindow = oldExeOf;
                FollowNative.ForegroundWindow = oldForeground;
                foreach (var f in forms) if (!f.IsDisposed) f.Dispose();
            }
            Console.WriteLine("PASS: terminal mode follows the last focused terminal (by exe name, tracked in every mode), hides only when no other terminal is available (its window is minimized, closed, reused by another process, or none was focused), keeps one shared offset set in followTerminal and applies the startup guard");
        }
        // Setting "VS Code" (app.json vscodeFollow): panel = only the terminal area measured by UI Automation counts (default), window = the whole window, off = not a terminal.
        public static void TestVsCodeFollow()
        {
            const int windowWidth = 931, windowHeight = 611, termWidth = 900, termHeight = 700;
            Native.RECT area;
            if (!FollowNative.WorkAreaAt(0, 0, out area, primary: true)) throw new Exception("No primary work area");
            var exes = new Dictionary<IntPtr, string>();
            var oldExeOf = FollowNative.ExeOfWindow; var oldForeground = FollowNative.ForegroundWindow;
            var oldMode = FollowNative.VsCodeMode; var oldQuery = TerminalArea.Query; var oldBackground = TerminalArea.Background;
            FollowNative.ExeOfWindow = h => exes.TryGetValue(h, out var e) ? e : null;
            FollowNative.ForegroundWindow = () => IntPtr.Zero;
            TerminalArea.Background = false;   // no worker thread: MeasureNow stands in for it
            var mode = "panel";
            FollowNative.VsCodeMode = () => mode;
            (int, int, int, int)? fakeArea = null;
            TerminalArea.Query = h => fakeArea;
            var forms = new List<FakeClaude>();
            var pets = new List<Pet>();
            try
            {
                FakeClaude Fake(string title, string exe, int x, int y)
                {
                    var f = new FakeClaude
                    {
                        FormBorderStyle = System.Windows.Forms.FormBorderStyle.None, ShowInTaskbar = false, Opacity = 0, Text = title,
                        StartPosition = System.Windows.Forms.FormStartPosition.Manual, Bounds = new Rectangle(area.Left + x, area.Top + y, termWidth, termHeight),
                    };
                    f.Show();
                    exes[f.Handle] = exe;
                    forms.Add(f);
                    return f;
                }
                var code = Fake("code", "Code.exe", 100, 50);
                var wez = Fake("wez", "wezterm-gui.exe", 700, 250);
                Check(Pet.WindowFrame(code.Handle, out var frame), "Fake Code window has no frame");
                Check(Pet.WindowFrame(wez.Handle, out var wezFrame), "Fake terminal has no frame");
                var panel = (frame.Left + 20, frame.Bottom - 300, frame.Right - 20, frame.Bottom - 10);   // a panel along the bottom of the Code window
                var panelRect = new Native.RECT { Left = panel.Item1, Top = panel.Item2, Right = panel.Item3, Bottom = panel.Item4 };

                // classifier: off drops Code.exe only
                foreach (var m in new[] { "panel", "window" })
                {
                    mode = m;
                    Check(FollowNative.TerminalOf(code.Handle, out var isCode) == code.Handle && isCode, "Code.exe was not a terminal with the setting " + m);
                }
                mode = "off";
                Check(FollowNative.TerminalOf(code.Handle, out var offIsCode) == IntPtr.Zero && !offIsCode, "Code.exe was a terminal with the setting off");
                Check(FollowNative.TerminalOf(wez.Handle, out var wezIsCode) == wez.Handle && !wezIsCode, "Another terminal stopped being one with VS Code off");
                mode = "panel";

                Pet Create()
                {
                    Store.Settings = new Dictionary<string, object> { ["mode"] = "terminal" };
                    var pet = new Pet(null) { Host = new DirectHost("test", windowWidth, windowHeight) { Bounds = new Rectangle(area.Left + 100, area.Top + 100, windowWidth, windowHeight) } };
                    pet.hwnd = pet.Host.Handle;
                    pet.terminalMode = true;
                    pet.LoadFollowOffsets();
                    pets.Add(pet);
                    return pet;
                }
                int Left(Pet pet) { Native.GetWindowRect(pet.hwnd, out var r); return r.Left; }
                int Top(Pet pet) { Native.GetWindowRect(pet.hwnd, out var r); return r.Top; }
                bool Hidden(Pet pet) => Left(pet) <= -5000 && !pet.shownInClaude;
                bool InArea(Pet pet, Native.RECT t) => pet.shownInClaude && Left(pet) == t.Right - windowWidth - pet.offRight && Top(pet) == t.Bottom - windowHeight - pet.offBottom;
                Native.RECT got;

                // panel: hidden until the worker has measured, then placed against the panel, not the window
                fakeArea = panel;
                var pet1 = Create();
                pet1.TrackTerminal(code.Handle);
                Check(pet1.terminalIsCode && pet1.terminalHwnd == code.Handle, "Code was not remembered as VS Code");
                Check(Hidden(pet1), "The pet showed before the terminal area was measured");
                Check(TerminalArea.MeasureNow(code.Handle), "The first measurement did not report a change");
                pet1.FollowPlace();
                Check(InArea(pet1, panelRect), "The pet was not placed against the terminal area");
                Check(pet1.TargetRect(out got) && Same(got, panelRect) && got.Bottom < frame.Bottom, "The panel setting did not give the terminal area as the target");
                // the window moves: the cached area moves with it before the next measurement
                code.Left += 50; code.Top += 30;
                Check(pet1.TargetRect(out got) && got.Left == panelRect.Left + 50 && got.Top == panelRect.Top + 30 && got.Right == panelRect.Right + 50 && got.Bottom == panelRect.Bottom + 30, "The cached terminal area did not follow a window move");
                pet1.FollowPlace();
                Check(InArea(pet1, got), "The pet did not follow the window move inside the terminal area");
                code.Left -= 50; code.Top -= 30;
                // the window grows to the right and down: left stays, right and bottom edges move with the window edges
                code.Width += 40; code.Height += 25;
                Check(pet1.TargetRect(out got) && got.Left == panelRect.Left && got.Right == panelRect.Right + 40 && got.Bottom == panelRect.Bottom + 25, "The cached terminal area did not follow a window resize");
                code.Width -= 40; code.Height -= 25;
                // the area disappears (panel closed or another panel tab): hidden like a minimized window; it comes back with the next measurement
                fakeArea = null;
                TerminalArea.MeasureNow(code.Handle);
                pet1.FollowPlace();
                Check(Hidden(pet1) && !pet1.TargetRect(out _), "The pet stayed visible with no terminal area");
                fakeArea = panel;
                TerminalArea.MeasureNow(code.Handle);
                pet1.FollowPlace();
                Check(InArea(pet1, panelRect), "The pet did not come back when the terminal area came back");
                // a measurement for another window is not used for this one (a pet that knows only the never-measured window stays hidden)
                var other = Fake("other code", "Code.exe", 300, 150);
                var petNew = Create();
                petNew.TrackTerminal(other.Handle);
                Check(petNew.terminalHwnd == other.Handle && Hidden(petNew), "A window that was never measured borrowed the cache of another");
                // with another measured VS Code behind it, the pet falls back there (the unmeasured one has no terminal area)
                TerminalArea.MeasureNow(code.Handle);
                pet1.TrackTerminal(other.Handle);
                pet1.FollowPlace();
                Check(pet1.terminalHwnd == code.Handle && InArea(pet1, panelRect), "The pet did not fall back to the measured VS Code window");
                pet1.TrackTerminal(code.Handle);
                TerminalArea.MeasureNow(code.Handle);
                pet1.FollowPlace();

                // window: the whole window, whatever the area says
                mode = "window";
                pet1.lastClaude = null; pet1.FollowPlace();
                Check(pet1.TargetRect(out got) && Same(got, frame) && InArea(pet1, frame), "The window setting did not give the whole window");
                // another terminal is the whole window under every setting
                mode = "panel";
                var pet2 = Create();
                pet2.TrackTerminal(wez.Handle);
                Check(!pet2.terminalIsCode && pet2.TargetRect(out got) && Same(got, wezFrame), "A non-VS Code terminal did not keep its whole window under the panel setting");

                // off: the remembered VS Code is forgotten, and focusing it again does not take the pet away from another terminal
                mode = "panel";
                pet1.lastClaude = null; pet1.FollowPlace();
                Check(InArea(pet1, panelRect), "The pet left the terminal area before the off check");
                mode = "off";
                pet1.FollowPlace();
                Check(Hidden(pet1) && pet1.terminalHwnd == IntPtr.Zero && !pet1.terminalIsCode, "Turning VS Code off kept the pet in VS Code");
                pet1.TrackTerminal(code.Handle);
                Check(pet1.terminalHwnd == IntPtr.Zero && Hidden(pet1), "Focusing VS Code with the setting off was taken as a terminal");
                pet1.TrackTerminal(wez.Handle);
                Check(pet1.terminalHwnd == wez.Handle && InArea(pet1, wezFrame), "Another terminal did not take the pet with VS Code off");
                pet2.TrackTerminal(wez.Handle);
                pet2.TrackTerminal(code.Handle);
                Check(pet2.terminalHwnd == wez.Handle, "Focusing VS Code with the setting off replaced the remembered terminal");
                // off in Claude mode: a remembered Code is dropped by the next focus change too
                var pet3 = Create();
                mode = "window"; pet3.terminalMode = false; pet3.TrackTerminal(code.Handle);
                Check(pet3.terminalHwnd == code.Handle, "Code was not remembered outside terminal mode");
                mode = "off"; pet3.TrackTerminal(IntPtr.Zero);
                Check(pet3.terminalHwnd == IntPtr.Zero, "A remembered VS Code survived the off setting outside terminal mode");

                // the setting itself: default panel, three values, shared (app.json), shown to the page, changed from the page
                Store.App = new Dictionary<string, object>();
                Check(Store.VsCodeFollow == "panel", "The default was not panel");
                foreach (var v in new[] { "window", "off", "panel" })
                {
                    Check(Store.SetApp("vscodeFollow", v, out var error) && error == "" && Store.VsCodeFollow == v, "vscodeFollow " + v + " was not stored");
                    Check((string)new Pet(null).SettingsState()["vscodeFollow"] == v, "The settings page state lacks vscodeFollow " + v);
                }
                Store.SetApp("vscodeFollow", "off", out _);
                foreach (var bad in new[] { "", "Panel", "all", "true", null })
                {
                    Check(!Store.SetApp("vscodeFollow", bad, out var error) && error != "" && Store.VsCodeFollow == "off", "vscodeFollow " + (bad ?? "null") + " was accepted");
                }
                Store.App = new Dictionary<string, object> { ["vscodeFollow"] = "garbage" };
                Check(Store.VsCodeFollow == "panel", "A garbage stored value was not read as panel");
                Store.App = new Dictionary<string, object>();
                var page = new Pet(null);
                page.HandleSettings(new Dictionary<string, object> { ["cmd"] = "set", ["key"] = "vscodeFollow", ["value"] = "window" });
                Check(Store.VsCodeFollow == "window", "The page command did not change vscodeFollow");
                page.HandleSettings(new Dictionary<string, object> { ["cmd"] = "set", ["key"] = "vscodeFollow", ["value"] = "nonsense" });
                Check(Store.VsCodeFollow == "window", "A bad page value changed vscodeFollow");
                Store.App = new Dictionary<string, object>();
            }
            finally
            {
                foreach (var p in pets) { if (p.moveHook != IntPtr.Zero) FollowNative.Unhook(p.moveHook); p.Host?.Dispose(); }
                FollowNative.ExeOfWindow = oldExeOf; FollowNative.ForegroundWindow = oldForeground;
                FollowNative.VsCodeMode = oldMode; TerminalArea.Query = oldQuery; TerminalArea.Background = oldBackground;
                foreach (var f in forms) if (!f.IsDisposed) f.Dispose();
            }
            Console.WriteLine("PASS: the VS Code setting counts only the measured terminal area (panel, default; hidden until measured or when absent; moves and resizes with the window), the whole window (window) or not a terminal at all (off), leaves other terminals alone, is shared and rejects bad values");
        }
        // Terminals form a most-recently-used queue: when the followed terminal is closed, minimized or has no VS Code terminal area, the pet moves to the next one that is available
        // (same placement as a focus switch) and hides only when none is; a more recent terminal that becomes available again does not take the pet back until it is focused.
        public static void TestTerminalFallback()
        {
            const int windowWidth = 931, windowHeight = 611, termWidth = 900, termHeight = 700;
            Native.RECT area;
            if (!FollowNative.WorkAreaAt(0, 0, out area, primary: true)) throw new Exception("No primary work area");
            var exes = new Dictionary<IntPtr, string>();
            var oldExeOf = FollowNative.ExeOfWindow; var oldForeground = FollowNative.ForegroundWindow;
            var oldMode = FollowNative.VsCodeMode; var oldQuery = TerminalArea.Query; var oldBackground = TerminalArea.Background;
            var oldAge = TerminalArea.CandidateMaxAgeMs; var oldSettings = Store.Settings;
            FollowNative.ExeOfWindow = h => exes.TryGetValue(h, out var e) ? e : null;
            var front = IntPtr.Zero;
            FollowNative.ForegroundWindow = () => front;
            TerminalArea.Background = false;   // no worker thread: MeasureNow stands in for it
            FollowNative.VsCodeMode = () => "panel";
            (int, int, int, int)? fakeArea = null;
            TerminalArea.Query = h => fakeArea;
            var forms = new List<FakeClaude>();
            var pets = new List<Pet>();
            try
            {
                FakeClaude Fake(string title, string exe, int x, int y)
                {
                    var f = new FakeClaude
                    {
                        FormBorderStyle = System.Windows.Forms.FormBorderStyle.None, ShowInTaskbar = false, Opacity = 0, Text = title,
                        StartPosition = System.Windows.Forms.FormStartPosition.Manual, Bounds = new Rectangle(area.Left + x, area.Top + y, termWidth, termHeight),
                    };
                    f.Show();
                    exes[f.Handle] = exe;
                    forms.Add(f);
                    return f;
                }
                Pet Create()
                {
                    Store.Settings = new Dictionary<string, object> { ["mode"] = "terminal" };
                    var pet = new Pet(null) { Host = new DirectHost("test", windowWidth, windowHeight) { Bounds = new Rectangle(area.Left + 100, area.Top + 100, windowWidth, windowHeight) } };
                    pet.hwnd = pet.Host.Handle;
                    pet.terminalMode = true;
                    pet.LoadFollowOffsets();
                    pets.Add(pet);
                    return pet;
                }
                bool Hidden(Pet pet) { Native.GetWindowRect(pet.hwnd, out var r); return r.Left <= -5000 && !pet.shownInClaude; }
                bool In(Pet pet, FakeClaude t)   // the pet follows t and stands where the saved offsets put it inside t's target rect
                {
                    Native.GetWindowRect(pet.hwnd, out var r);
                    return pet.terminalHwnd == t.Handle && pet.TargetRect(out var c) && pet.shownInClaude && r.Left == c.Right - windowWidth - pet.offRight && r.Top == c.Bottom - windowHeight - pet.offBottom;
                }
                void Minimize(FakeClaude f) => f.WindowState = System.Windows.Forms.FormWindowState.Minimized;
                void Restore(FakeClaude f) => f.WindowState = System.Windows.Forms.FormWindowState.Normal;

                // a closed terminal: the pet moves to the one used before it, and the closed one leaves the queue
                var a = Fake("a", "wezterm-gui.exe", 100, 50);
                var b = Fake("b", "WindowsTerminal.exe", 700, 250);
                var pet1 = Create();
                pet1.FollowTerminal(a.Handle); pet1.FollowTerminal(b.Handle);
                Check(In(pet1, b) && pet1.terminals.Count == 2 && pet1.terminals[0].Hwnd == b.Handle, "Focusing two terminals did not queue the newer first");
                b.Close();
                pet1.FollowPlace();
                Check(In(pet1, a) && !Hidden(pet1), "The pet did not move to the other terminal when its terminal was closed");
                Check(pet1.terminals.Count == 1 && pet1.terminals[0].Hwnd == a.Handle, "The closed terminal stayed in the queue");
                pet1.FollowTerminal(a.Handle);
                Check(pet1.terminals.Count == 1, "Focusing a queued terminal added a second entry");
                a.Close();
                pet1.FollowPlace();
                Check(Hidden(pet1) && pet1.terminals.Count == 0 && pet1.terminalHwnd == IntPtr.Zero, "The pet stayed visible with every terminal closed, or the queue kept a closed window");

                // a minimized terminal: fall back; restoring it does not take the pet back; focusing it does
                var c = Fake("c", "wezterm-gui.exe", 100, 50);
                var d = Fake("d", "WindowsTerminal.exe", 700, 250);
                var pet2 = Create();
                pet2.FollowTerminal(c.Handle); pet2.FollowTerminal(d.Handle);
                Check(In(pet2, d), "The pet did not follow the focused terminal");
                Minimize(d);
                pet2.FollowPlace();
                Check(In(pet2, c) && !Hidden(pet2), "The pet did not move to the other terminal when its terminal was minimized");
                Restore(d);
                pet2.FollowPlace();
                Check(In(pet2, c), "A terminal restored without focus took the pet back");
                pet2.FollowTerminal(d.Handle);
                Check(In(pet2, d), "Focusing the restored terminal did not bring the pet back");
                Minimize(c);   // a terminal the pet is not in going away changes nothing
                pet2.FollowPlace();
                Check(In(pet2, d), "Minimizing the terminal the pet was not in moved it");
                Minimize(d);
                pet2.FollowPlace();
                Check(Hidden(pet2), "The pet stayed visible with every terminal minimized");
                Restore(c);   // nothing is followed that is available: the first one back is taken without a focus
                pet2.FollowPlace();
                Check(In(pet2, c), "The pet did not come back when the only available terminal was restored");

                // VS Code without a terminal area (panel closed, another tab) is unavailable; it is taken back once the area is there and the window is in front
                var e = Fake("e", "wezterm-gui.exe", 100, 50);
                var code = Fake("code", "Code.exe", 400, 150);
                Check(Pet.WindowFrame(code.Handle, out var frame), "Fake Code window has no frame");
                var panel = (frame.Left + 20, frame.Bottom - 300, frame.Right - 20, frame.Bottom - 10);
                fakeArea = panel;
                TerminalArea.MeasureNow(code.Handle);
                var pet3 = Create();
                pet3.FollowTerminal(e.Handle); pet3.FollowTerminal(code.Handle);
                Check(In(pet3, code) && pet3.TargetRect(out var got) && got.Bottom < frame.Bottom, "The pet did not go into the VS Code terminal area");
                fakeArea = null;
                TerminalArea.MeasureNow(code.Handle);
                pet3.FollowPlace();
                Check(In(pet3, e) && !Hidden(pet3), "The pet did not fall back to the other terminal when the VS Code terminal area went away");
                fakeArea = panel;
                TerminalArea.MeasureNow(code.Handle);
                pet3.FollowPlace();
                Check(In(pet3, e), "The VS Code area coming back took the pet back without a focus");
                front = code.Handle;   // the user is in that window (clicking inside the foreground window sends no foreground event)
                pet3.FollowPlace();
                Check(In(pet3, code), "The pet did not return to VS Code that is in front and has its terminal area again");
                front = IntPtr.Zero;

                // a candidate without a terminal area is skipped; a candidate whose cache is too old is not trusted
                var h1 = Fake("f", "wezterm-gui.exe", 100, 50);
                var h2 = Fake("g", "WindowsTerminal.exe", 700, 250);
                var code2 = Fake("code2", "Code.exe", 300, 100);
                fakeArea = null;
                TerminalArea.MeasureNow(code2.Handle);
                var pet4 = Create();
                pet4.FollowTerminal(h2.Handle); pet4.FollowTerminal(code2.Handle); pet4.FollowTerminal(h1.Handle);
                Check(In(pet4, h1), "The pet did not follow the focused terminal");
                Minimize(h1);
                pet4.FollowPlace();
                Check(In(pet4, h2), "The pet did not skip the VS Code window without a terminal area");
                fakeArea = panel;
                TerminalArea.MeasureNow(code2.Handle);
                TerminalArea.CandidateMaxAgeMs = 10;
                Thread.Sleep(60);
                Minimize(h2);
                pet4.FollowPlace();
                Check(Hidden(pet4), "A VS Code measurement older than the limit was trusted as a candidate");
                TerminalArea.CandidateMaxAgeMs = oldAge;
                pet4.FollowPlace();
                Check(In(pet4, code2), "A fresh measurement did not make the VS Code window the fallback");

                // a measurement the worker finishes after the window was forgotten (closed) is dropped, not cached for good
                var late = Fake("late", "Code.exe", 200, 80);
                Check(Pet.WindowFrame(late.Handle, out var lateFrame), "Fake Code window has no frame");
                fakeArea = panel;
                TerminalArea.TryGet(late.Handle, lateFrame, out _);   // the pet asked for it: the worker would measure it
                TerminalArea.Forget(late.Handle);                     // closed between the worker's snapshot and its measurement
                Check(!TerminalArea.MeasureNow(late.Handle, true) && !TerminalArea.TryGet(late.Handle, lateFrame, out _), "A measurement after Forget was cached");
                TerminalArea.TryGet(late.Handle, lateFrame, out _);
                TerminalArea.Query = h => { TerminalArea.Forget(h); return fakeArea; };   // closed while the area was being measured
                Check(!TerminalArea.MeasureNow(late.Handle, true), "A measurement that overlapped Forget was cached");
                TerminalArea.Query = h => fakeArea;
                Check(!TerminalArea.TryGet(late.Handle, lateFrame, out _), "The forgotten window kept a cache entry");
                Check(TerminalArea.MeasureNow(late.Handle) && TerminalArea.TryGet(late.Handle, lateFrame, out _), "A window that is wanted again was not measured");
            }
            finally
            {
                foreach (var p in pets) { if (p.moveHook != IntPtr.Zero) FollowNative.Unhook(p.moveHook); if (p.captureHook != IntPtr.Zero) FollowNative.Unhook(p.captureHook); p.Host?.Dispose(); }
                FollowNative.ExeOfWindow = oldExeOf; FollowNative.ForegroundWindow = oldForeground;
                FollowNative.VsCodeMode = oldMode; TerminalArea.Query = oldQuery; TerminalArea.Background = oldBackground; TerminalArea.CandidateMaxAgeMs = oldAge;
                Store.Settings = oldSettings;
                foreach (var f in forms) if (!f.IsDisposed) f.Dispose();
            }
            Console.WriteLine("PASS: a terminal that is closed, minimized or (VS Code) has no terminal area hands the pet to the next available most-recently-used terminal, the pet hides only when none is available, and a terminal that becomes available again takes it back only when it is focused or in front");
        }
        // A pet that starts in terminal mode (or enters it) remembers the terminal in front (if any) as the queue head, then appends the other open terminals once, top of the Z-order first (entries already queued stay put),
        // with the same classification as a focus switch (VS Code setting included), so the pet goes to the first available one at once and hides only when none is available (a front VS Code with no terminal area included).
        public static void TestTerminalSeed()
        {
            const int windowWidth = 931, windowHeight = 611, termWidth = 900, termHeight = 700;
            Native.RECT area;
            if (!FollowNative.WorkAreaAt(0, 0, out area, primary: true)) throw new Exception("No primary work area");
            var exes = new Dictionary<IntPtr, string>();
            var exeCalls = 0;
            var oldExeOf = FollowNative.ExeOfWindow; var oldForeground = FollowNative.ForegroundWindow;
            var oldMode = FollowNative.VsCodeMode; var oldQuery = TerminalArea.Query; var oldBackground = TerminalArea.Background;
            var oldSettings = Store.Settings;
            FollowNative.ExeOfWindow = h => { exeCalls++; return exes.TryGetValue(h, out var e) ? e : null; };
            var front = IntPtr.Zero;
            FollowNative.ForegroundWindow = () => front;
            TerminalArea.Background = false;   // no worker thread: MeasureNow stands in for it
            var vscode = "panel";
            FollowNative.VsCodeMode = () => vscode;
            (int, int, int, int)? fakeArea = null;
            TerminalArea.Query = h => fakeArea;
            var forms = new List<FakeClaude>();
            var pets = new List<Pet>();
            try
            {
                FakeClaude Fake(string title, string exe, int x, int y)   // each new window opens above the earlier ones
                {
                    var f = new FakeClaude
                    {
                        FormBorderStyle = System.Windows.Forms.FormBorderStyle.None, ShowInTaskbar = false, Opacity = 0, Text = title,
                        StartPosition = System.Windows.Forms.FormStartPosition.Manual, Bounds = new Rectangle(area.Left + x, area.Top + y, termWidth, termHeight),
                    };
                    f.Show();
                    exes[f.Handle] = exe;
                    forms.Add(f);
                    return f;
                }
                Pet Create(bool terminal = true)   // a pet that has not seen any focus change: an empty queue
                {
                    Store.Settings = new Dictionary<string, object> { ["mode"] = terminal ? "terminal" : "claude" };
                    var pet = new Pet(null) { Host = new DirectHost("test", windowWidth, windowHeight) { Bounds = new Rectangle(area.Left + 100, area.Top + 100, windowWidth, windowHeight) } };
                    pet.hwnd = pet.Host.Handle;
                    pet.terminalMode = terminal;
                    pet.LoadFollowOffsets();
                    pets.Add(pet);
                    return pet;
                }
                bool Hidden(Pet pet) { Native.GetWindowRect(pet.hwnd, out var r); return r.Left <= -5000 && !pet.shownInClaude; }
                bool In(Pet pet, FakeClaude t)
                {
                    Native.GetWindowRect(pet.hwnd, out var r);
                    return pet.terminalHwnd == t.Handle && pet.TargetRect(out var c) && pet.shownInClaude && r.Left == c.Right - windowWidth - pet.offRight && r.Top == c.Bottom - windowHeight - pet.offBottom;
                }
                bool Above(FakeClaude upper, FakeClaude lower) { var z = FollowNative.TopLevelWindows(); return z.IndexOf(upper.Handle) >= 0 && z.IndexOf(upper.Handle) < z.IndexOf(lower.Handle); }
                void CloseAll() { foreach (var f in forms) f.Close(); forms.Clear(); exes.Clear(); }

                // no terminal is open: the pet hides, and the empty queue is not searched again on every tick
                var none = Create();
                none.PlaceHome();
                Check(Hidden(none) && none.terminals.Count == 0 && none.terminalHwnd == IntPtr.Zero, "The pet was not hidden with no terminal open");
                var before = exeCalls;
                for (var i = 0; i < 3; i++) { none.ResolveTerminal(); none.FollowPlace(); }
                Check(exeCalls == before, "An empty queue was searched again on every tick");

                // two terminals open, none in front: the pet enters the topmost one that is available, the queue holds both topmost first
                var low = Fake("low", "wezterm-gui.exe", 100, 50);
                var top = Fake("top", "WindowsTerminal.exe", 700, 250);
                Check(Above(top, low), "The fake windows are not in the expected Z-order");
                var pet1 = Create();
                pet1.PlaceHome();
                Check(In(pet1, top) && pet1.terminals.Count == 2 && pet1.terminals[0].Hwnd == top.Handle && pet1.terminals[1].Hwnd == low.Handle, "The pet did not enter the topmost terminal at start with no terminal in front");
                var seeded = exeCalls;
                for (var i = 0; i < 3; i++) { pet1.ResolveTerminal(); pet1.FollowPlace(); }
                Check(exeCalls == seeded && pet1.terminals.Count == 2, "A seeded queue was searched again on every tick");
                pet1.FollowTerminal(low.Handle);   // later focus changes keep updating the queue as before
                Check(In(pet1, low) && pet1.terminals[0].Hwnd == low.Handle && pet1.terminals.Count == 2, "A focus change after the seed did not move the pet");

                // a minimized terminal sinks in the Z-order and is unavailable: the pet takes the other one, and the minimized one stays queued
                top.WindowState = System.Windows.Forms.FormWindowState.Minimized;
                var pet2 = Create();
                pet2.PlaceHome();
                Check(In(pet2, low) && pet2.terminals.Count == 2, "The pet did not take the available terminal when the other was minimized");
                top.WindowState = System.Windows.Forms.FormWindowState.Normal;
                pet2.FollowPlace();
                Check(In(pet2, low), "A seeded terminal that became available took the pet without a focus");

                // a terminal in front stays the head of the queue, the other open terminals follow it in Z-order (top is above low, yet low is in front)
                front = low.Handle;
                var pet3 = Create();
                pet3.PlaceHome();
                Check(In(pet3, low) && pet3.terminals.Count == 2 && pet3.terminals[0].Hwnd == low.Handle && pet3.terminals[1].Hwnd == top.Handle, "A terminal in front was not the queue head with the other open terminals appended after it");
                var inFront = exeCalls;
                for (var i = 0; i < 3; i++) { pet3.ResolveTerminal(); pet3.FollowPlace(); }
                Check(exeCalls == inFront && pet3.terminals.Count == 2, "A queue seeded behind a terminal in front was searched again on every tick");
                front = IntPtr.Zero;

                // entering terminal mode with an empty queue seeds it too
                var pet4 = Create(terminal: false);
                pet4.PlaceHome();
                Check(pet4.terminals.Count == 0, "A pet outside terminal mode seeded the queue");
                pet4.SwitchArea(Area.Terminal);
                Check(In(pet4, top) && pet4.terminals.Count == 2, "Entering terminal mode with an empty queue did not seed it");
                CloseAll();

                // the VS Code setting: off skips Code, window counts the whole window, panel needs the measured terminal area
                var plain = Fake("plain", "wezterm-gui.exe", 100, 50);
                var code = Fake("code", "Code.exe", 400, 150);
                Check(Above(code, plain), "The fake Code window is not above the other one");
                Check(Pet.WindowFrame(code.Handle, out var frame), "Fake Code window has no frame");
                vscode = "off";
                var pet5 = Create();
                pet5.PlaceHome();
                Check(In(pet5, plain) && pet5.terminals.Count == 1 && pet5.terminals[0].Hwnd == plain.Handle, "VS Code was seeded with the setting off");
                vscode = "window";
                var pet6 = Create();
                pet6.PlaceHome();
                Check(In(pet6, code) && pet6.terminals.Count == 2 && pet6.terminals[0].IsCode, "VS Code was not seeded with the setting window");
                vscode = "panel";
                fakeArea = null;
                TerminalArea.MeasureNow(code.Handle);
                var pet7 = Create();
                pet7.PlaceHome();
                Check(In(pet7, plain) && pet7.terminals.Count == 2, "The pet entered a VS Code window without a terminal area when seeding");
                fakeArea = (frame.Left + 20, frame.Bottom - 300, frame.Right - 20, frame.Bottom - 10);
                TerminalArea.MeasureNow(code.Handle);
                var pet8 = Create();
                pet8.PlaceHome();
                Check(In(pet8, code), "The pet did not enter the VS Code terminal area when seeding");
                CloseAll();

                // VS Code in front in panel mode with no measured terminal area (panel closed): remembering it must not skip the seed, the pet enters the other terminal at once
                var other = Fake("other", "wezterm-gui.exe", 100, 50);
                var code2 = Fake("code2", "Code.exe", 400, 150);
                Check(Above(code2, other), "The second fake Code window is not above the other terminal");
                Check(Pet.WindowFrame(code2.Handle, out var frame2), "The second fake Code window has no frame");
                fakeArea = null;
                TerminalArea.MeasureNow(code2.Handle);
                front = code2.Handle;
                var pet9 = Create();
                pet9.PlaceHome();
                Check(In(pet9, other) && pet9.terminals.Count == 2 && pet9.terminals[0].Hwnd == code2.Handle && pet9.terminals[0].IsCode && pet9.terminals[1].Hwnd == other.Handle,
                    "A VS Code window in front with no terminal area left the pet hidden instead of entering the other terminal (queue [Code, other])");
                fakeArea = (frame2.Left + 20, frame2.Bottom - 300, frame2.Right - 20, frame2.Bottom - 10);
                TerminalArea.MeasureNow(code2.Handle);
                pet9.ResolveTerminal(); pet9.FollowPlace();
                Check(In(pet9, code2) && pet9.terminals[0].Hwnd == code2.Handle && pet9.terminals.Count == 2, "VS Code in front did not take the pet back once its terminal area was measured");
                front = IntPtr.Zero;
            }
            finally
            {
                foreach (var p in pets) { if (p.moveHook != IntPtr.Zero) FollowNative.Unhook(p.moveHook); if (p.captureHook != IntPtr.Zero) FollowNative.Unhook(p.captureHook); p.Host?.Dispose(); }
                FollowNative.ExeOfWindow = oldExeOf; FollowNative.ForegroundWindow = oldForeground;
                FollowNative.VsCodeMode = oldMode; TerminalArea.Query = oldQuery; TerminalArea.Background = oldBackground;
                Store.Settings = oldSettings;
                foreach (var f in forms) if (!f.IsDisposed) f.Dispose();
            }
            Console.WriteLine("PASS: a pet that starts or enters terminal mode keeps the terminal in front as the queue head and appends the other open terminals once (topmost first, same VS Code rules), enters the first available one at once (a front VS Code with no terminal area hands over to the other terminal and takes the pet back when its area is measured) and hides only when none is available");
        }
        // The pet reads the foreground window itself every tick (a new terminal window is foreground before it is visible and clicking it fires no event),
        // and a mouse-capture end on the followed window starts the layer guard (clicking its title bar raises it above the pet with no foreground event).
        public static void TestFollowForeground()
        {
            const int windowWidth = 931, windowHeight = 611, termWidth = 900, termHeight = 700;
            Native.RECT area;
            if (!FollowNative.WorkAreaAt(0, 0, out area, primary: true)) throw new Exception("No primary work area");
            var exes = new Dictionary<IntPtr, string>();
            var exeCalls = new Dictionary<IntPtr, int>();
            var oldExeOf = FollowNative.ExeOfWindow;
            FollowNative.ExeOfWindow = h => { exeCalls[h] = (exeCalls.TryGetValue(h, out var n) ? n : 0) + 1; return exes.TryGetValue(h, out var e) ? e : null; };
            var oldForeground = FollowNative.ForegroundWindow;
            var front = IntPtr.Zero;
            FollowNative.ForegroundWindow = () => front;
            var forms = new List<FakeClaude>();
            var oldSettings = Store.Settings;
            try
            {
                FakeClaude Fake(string title, string exe, int x, int y, bool show)
                {
                    var f = new FakeClaude
                    {
                        FormBorderStyle = System.Windows.Forms.FormBorderStyle.None, ShowInTaskbar = false, Opacity = 0, Text = title,
                        StartPosition = System.Windows.Forms.FormStartPosition.Manual, Bounds = new Rectangle(area.Left + x, area.Top + y, termWidth, termHeight),
                    };
                    var _ = f.Handle;   // a window that exists but is not shown yet, as a new terminal is when the foreground event arrives
                    if (show) f.Show();
                    exes[f.Handle] = exe;
                    forms.Add(f);
                    return f;
                }
                Pet Create()
                {
                    Store.Settings = new Dictionary<string, object> { ["mode"] = "terminal" };
                    var pet = new Pet(null) { Host = new DirectHost("test", windowWidth, windowHeight) { Bounds = new Rectangle(area.Left + 100, area.Top + 100, windowWidth, windowHeight) } };
                    pet.hwnd = pet.Host.Handle;
                    pet.terminalMode = true;
                    pet.LoadFollowOffsets();
                    pet.pidsAt = DateTime.UtcNow;   // skip the once-a-second Claude process scan: it is not under test
                    return pet;
                }
                bool Hidden(Pet pet) { Native.GetWindowRect(pet.hwnd, out var r); return r.Left <= -5000 && !pet.shownInClaude; }
                bool InTerminal(Pet pet, IntPtr t)
                {
                    Native.GetWindowRect(pet.hwnd, out var r);
                    return pet.terminalHwnd == t && pet.TargetRect(out var c) && pet.shownInClaude && r.Left == c.Right - windowWidth - pet.offRight && r.Top == c.Bottom - windowHeight - pet.offBottom;
                }
                void Done(Pet pet)
                {
                    if (pet.moveHook != IntPtr.Zero) FollowNative.Unhook(pet.moveHook);
                    if (pet.captureHook != IntPtr.Zero) FollowNative.Unhook(pet.captureHook);
                    pet.Host.Dispose();
                }

                // a terminal that is in front but not shown at the first tick comes in on a later tick, with no new foreground event
                var late = Fake("late", "WindowsTerminal.exe", 300, 100, show: false);
                var petLate = Create();
                front = late.Handle;
                petLate.FollowTick();
                Check(Hidden(petLate) && petLate.terminalHwnd == IntPtr.Zero, "A terminal that was not shown yet was taken");
                Check(!exeCalls.ContainsKey(late.Handle), "A window that is not shown yet was classified by its exe");
                petLate.FollowTick();
                Check(Hidden(petLate), "The pet moved into a window that is still not shown");
                late.Show();
                petLate.FollowTick();
                Check(InTerminal(petLate, late.Handle), "The pet did not enter the foreground terminal once it was shown");
                Check(petLate.captureHook != IntPtr.Zero && petLate.moveHook != IntPtr.Zero, "The follow hooks were not set for the terminal's process");

                // a foreground window rejected as not a terminal is classified once, not on every tick
                var plain = Fake("plain", "notepad.exe", 400, 150, show: true);
                front = plain.Handle;
                for (var i = 0; i < 5; i++) petLate.FollowTick();
                Check(exeCalls.TryGetValue(plain.Handle, out var plainCalls) && plainCalls == 1, "A rejected foreground window was classified " + (exeCalls.TryGetValue(plain.Handle, out var c2) ? c2 : 0) + " times in 5 ticks, not once");
                Check(InTerminal(petLate, late.Handle), "A non-terminal foreground moved the pet away from the last terminal");
                // a new terminal in front takes the pet; going back to the first one is noticed as a change too
                var second = Fake("second", "wezterm-gui.exe", 500, 250, show: true);
                front = second.Handle;
                petLate.FollowTick();
                Check(InTerminal(petLate, second.Handle), "A new foreground terminal did not take the pet");
                front = late.Handle;
                petLate.FollowTick();
                Check(InTerminal(petLate, late.Handle), "Going back to the first terminal did not take the pet back");

                // a non-terminal that is shown only later: not classified while hidden, classified exactly once after it is shown
                var slowPlain = Fake("slow", "notepad.exe", 450, 180, show: false);
                front = slowPlain.Handle;
                for (var i = 0; i < 3; i++) petLate.FollowTick();
                Check(!exeCalls.ContainsKey(slowPlain.Handle), "A window that is not shown was classified");
                slowPlain.Show();
                for (var i = 0; i < 3; i++) petLate.FollowTick();
                Check(exeCalls.TryGetValue(slowPlain.Handle, out var slowCalls) && slowCalls == 1, "A window shown later was not classified exactly once");

                // capture end: only the followed window starts the guard (guarding = 1 stands for a guard thread already running, so none is started here)
                const int idle = 12345;
                void Arm(Pet pet) { pet.guarding = 1; pet.guardUntil = idle; }
                Arm(petLate);
                petLate.GuardAfterCapture(plain.Handle);
                Check(petLate.guardUntil == idle, "A capture end on another window started the guard");
                petLate.GuardAfterCapture(IntPtr.Zero);
                Check(petLate.guardUntil == idle, "A capture end with no window started the guard");
                petLate.GuardAfterCapture(late.Handle);
                Check(petLate.guardUntil != idle, "A capture end on the followed window did not start the guard");
                Arm(petLate);
                petLate.desktopMode = true;
                petLate.GuardAfterCapture(late.Handle);
                Check(petLate.guardUntil == idle, "A capture end started the guard on the desktop");
                petLate.desktopMode = false;
                Done(petLate);
            }
            finally
            {
                FollowNative.ExeOfWindow = oldExeOf;
                FollowNative.ForegroundWindow = oldForeground;
                Store.Settings = oldSettings;
                foreach (var f in forms) if (!f.IsDisposed) f.Dispose();
            }
            Console.WriteLine("PASS: the pet enters a foreground terminal that was not shown yet once it is, classifies a rejected foreground window once, and starts the layer guard on a capture end of the followed window only");
        }
        // The right-click action menu is built from the character folder: an animation marked "hidden": true must not be listed, the same entry without it must be.
        public static void TestActionMenu(string id)
        {
            var dir = Path.Combine(Store.Characters, id);
            Directory.CreateDirectory(Path.Combine(dir, "anim"));
            File.WriteAllText(Path.Combine(dir, "anim", "sheet.webm"), "x");
            Func<bool, List<string>> labels = hidden =>
            {
                var delegating = hidden ? "{\"sheets\":[\"sheet\"],\"hidden\":true}" : "{\"sheets\":[\"sheet\"]}";
                File.WriteAllText(Path.Combine(dir, "character.json"), "{\"animations\":{\"delegating\":" + delegating + ",\"busy\":{\"sheets\":[\"sheet\"]}}}");
                var menu = new Pet(null) { current = id }.BuildActionMenu((text, click, check) => new System.Windows.Forms.ToolStripMenuItem(text));
                var found = new List<string>();
                Action<System.Windows.Forms.ToolStripItemCollection> walk = null;
                walk = items => { foreach (System.Windows.Forms.ToolStripMenuItem m in items) { found.Add(m.Text); walk(m.DropDownItems); } };
                if (menu != null) walk(menu.DropDownItems);
                return found;
            };
            var withHidden = labels(true);
            Check(withHidden.Contains(Loc.T("menu.action.busy")) && !withHidden.Contains(Loc.T("menu.action.delegating")), "A hidden animation was listed in the action menu: " + string.Join(",", withHidden));
            var withoutHidden = labels(false);
            Check(withoutHidden.Contains(Loc.T("menu.action.busy")) && withoutHidden.Contains(Loc.T("menu.action.delegating")), "The control entry without hidden was not listed: " + string.Join(",", withoutHidden));
            Directory.Delete(dir, true);
            Console.WriteLine("PASS: an animation marked hidden is left out of the right-click action menu, the same entry without it is listed");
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

        /// <summary>文字大小显示 100% = 实际 1.4 倍：旧版 settings.json（没有 textScaleV）存的是实际倍数，读的时候换成显示值；新存的夹在 0.6–1.6</summary>
        public static void TestTextScale()
        {
            Func<string, object, double> read = (version, size) =>
            {
                Store.Settings = new Dictionary<string, object> { ["textSize"] = size };
                if (version != null) Store.Settings["textScaleV"] = int.Parse(version);
                return TextScale;
            };
            Check(read(null, 1.4) == 1.0, "A legacy 140% did not become 100%: " + read(null, 1.4));
            Check(read(null, 1.0) == 0.71, "A legacy 100% did not become 71%: " + read(null, 1.0));
            Check(read(null, 1.6) == 1.14 && read(null, 0.6) == 0.6, "Legacy range ends were not converted and clamped: " + read(null, 1.6) + ", " + read(null, 0.6));
            Check(read(null, 3.0) == 1 && read(null, "x") == 1, "A bad legacy value was not 100%");
            Check(read("2", 1.6) == 1.6 && read("2", 0.6) == 0.6 && read("2", 1.0) == 1.0, "A new-format value was changed");
            Check(read("2", 1.7) == 1 && read("2", 0.5) == 1, "An out-of-range new-format value was not 100%");
            Store.Settings = new Dictionary<string, object>();
            Check(TextScale == 1, "No stored text size was not 100%");
            foreach (var (sent, kept) in new[] { (9.0, 1.6), (0.1, 0.6), (1.0, 1.0), (1.5, 1.5), (0.837, 0.84) })
            {
                StoreTextScale(sent);
                Check((double)Store.Settings["textSize"] == kept && TextScale == kept, "Sent text size " + sent + " was stored as " + Store.Settings["textSize"]);
                Check(Store.Settings["textScaleV"] is int version && version == 2 && !TextLinked, "A stored text size was not marked new-format and unlocked");
            }
            Store.Settings = new Dictionary<string, object>();
            Console.WriteLine("PASS: text size shows 60%-160% (1.4x actual): legacy files convert 1.4 to 100%, new values are clamped and marked");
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
            Check((string)state["language"] == "auto", "A missing language was not reported as auto");
            Check(!Store.SetApp("noSuchKey", "x", out var unknown) && unknown == Loc.T("err.settingUnknown"), "An unknown key was not rejected with the locale text");
            Store.App = new Dictionary<string, object>(); Loc.Select("zh-CN");
            Console.WriteLine("PASS: language is accepted only as auto / zh-CN / zh-TW / en, saved, reloaded and handed to the settings page");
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
            try { Pet.TestHandoff(); Pet.TestDeskPosition(); Pet.TestFeetOnBottom(); Pet.TestFeetOnToggleFollow(); Pet.TestFollowPosition(); Pet.TestFollowTerminal(); Pet.TestVsCodeFollow(); Pet.TestTerminalFallback(); Pet.TestTerminalSeed(); Pet.TestFollowForeground(); Pet.TestActionMenu(id + "-menu"); Pet.TestAppearance(); Pet.TestTextScale(); Pet.TestLanguageSetting(); Pet.TestLocResolve(); Pet.TestLocLookup(); Pet.TestMenuFromLocale(id + "-i18n"); Pet.TestLocKeysExist(); Pet.TestLineTables(id + "-lines"); TestCharacterMigration(id); TestLegacyMirrorMigration(id + "-legacy"); TestZOrder(); TestClaudeDesktop(); TestPetParts(); TestUpdateCheck(); TestPetHub(); return 0; }
            catch (Exception e) { Console.Error.WriteLine(e); return 1; }
            finally { if (Directory.Exists(data)) Directory.Delete(data, true); }
        }
    }
}
