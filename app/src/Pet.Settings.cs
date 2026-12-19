using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Text;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Threading;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;
using Microsoft.Win32;
using Forms = System.Windows.Forms;

namespace Claudia
{
    sealed partial class Pet
    {
        // ---------------- 设置窗口（web/settings.html） ----------------
        static double Scale => Store.Settings.TryGetValue("size", out var v) && (v is double || v is int || v is decimal) &&
                               Convert.ToDouble(v) >= 0.6 && Convert.ToDouble(v) <= 1.6 ? Convert.ToDouble(v) : 1;
        static bool ShowName => !(Store.Settings.TryGetValue("showName", out var v) && v is bool b && !b);
        /// <summary>文字大小显示 100% 实际是 TextBase 倍（同 web/text-size.js 的 TEXT_BASE）；textSize 存的是显示值，范围 0.6–1.6（同人物大小）</summary>
        const double TextBase = 1.4;
        /// <summary>文字大小的显示值（只在解锁时用）和锁：没存过 = 锁着，文字跟着人物。
        /// 没有 textScaleV 的 settings.json 是旧版写的，textSize 存的是实际倍数（0.6–1.6）：除以 TextBase 取两位小数、夹进 0.6–1.6（1.4 → 1.0）；这个值下次存文字大小时随 textScaleV 一起换成新的</summary>
        static double TextScale
        {
            get
            {
                if (!(Store.Settings.TryGetValue("textSize", out var v) && (v is double || v is int || v is decimal))) return 1;
                var n = Convert.ToDouble(v);
                var current = Store.Settings.TryGetValue("textScaleV", out var ver) && (ver is double || ver is int || ver is decimal) && Convert.ToDouble(ver) >= 2;
                if (current) return n >= 0.6 && n <= 1.6 ? n : 1;
                return n >= 0.6 && n <= 1.6 ? Math.Min(1.6, Math.Max(0.6, Math.Round(n / TextBase, 2))) : 1;
            }
        }
        /// <summary>设置页拖文字大小：存显示值（夹进 0.6–1.6），记为新版格式和解锁</summary>
        static void StoreTextScale(object value)
        {
            Store.Settings["textSize"] = Math.Min(1.6, Math.Max(0.6, Math.Round(Convert.ToDouble(value) * 100) / 100));
            Store.Settings["textScaleV"] = 2; Store.Settings["textLinked"] = false;
        }
        static bool TextLinked => !(Store.Settings.TryGetValue("textLinked", out var v) && v is bool b && !b);
        static string Num(double d) => d.ToString(System.Globalization.CultureInfo.InvariantCulture);

        /// <summary>调整大小时的窗口锚点：
        /// Corner = 启动 / 网页重载，存下的位置本来就是这个画布的窗口，左上角不动只换大小（不然解锁的人每次启动都往旁边漂）；
        /// Bottom = 改人物大小，底边中点不动，和以前一样（屏幕上的底栏高 = 62 × 文字大小，没变）；
        /// Feet = 改文字大小，底栏在屏幕上变高 / 变矮多少，窗口底边就往下 / 往上挪多少，人物不动</summary>
        enum Anchor { Corner, Bottom, Feet }

        /// <summary>纯计算，物理像素、y 向下。oldFoot / newFoot：底栏在屏幕上的高</summary>
        static (int, int) PlaceWindow(Native.RECT old, int w, int h, double oldFoot, double newFoot, Anchor anchor)
        {
            if (anchor == Anchor.Corner) return (old.Left, old.Top);
            int x = (old.Left + old.Right) / 2 - w / 2;
            if (anchor == Anchor.Feet) return (x, old.Bottom + (int)Math.Round(newFoot - oldFoot) - h);
            return (x, old.Bottom - h);
        }

        // ---- 网页大小核对：记日志；系统缩放被算了两遍时自动修正（见 ZoomCheck.Fix）----
        double shownZoom;   // 窗口现在按的人物大小
        double zoomFix = 1;   // 给网页的缩放 = 人物大小 × 这个系数；只有 ZoomCheck.Fix 认出「系统缩放算了两遍」时才不是 1
        int zoomFixes;   // 这次运行修正过几次：最多 3 次，免得来回改
        DispatcherTimer zoomCheckTimer;
        /// <summary>调完大小 / 换完缩放停 1 秒再量（拖滑块时每一帧都在变，别每帧都量）</summary>
        void CheckZoomSoon()
        {
            if (zoomCheckTimer == null)
            {
                zoomCheckTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(1) };
                zoomCheckTimer.Tick += (_, __) => { zoomCheckTimer.Stop(); _ = CheckZoom(); };
            }
            zoomCheckTimer.Stop(); zoomCheckTimer.Start();
        }
        async Task<(double, double)?> PageSize()
        {
            var json = await Eval("JSON.stringify([innerWidth, innerHeight])");
            if (!(Store.Json.DeserializeObject(Store.Json.Deserialize<string>(json)) is object[] a) || a.Length != 2) return null;
            return (Convert.ToDouble(a[0]), Convert.ToDouble(a[1]));
        }
        /// <summary>隔 0.5 秒量两次网页实际排出来的大小，两次一样又和应有的画布对不上，记一行日志</summary>
        async Task CheckZoom()
        {
            if (!ready || web?.CoreWebView2 == null || shownZoom <= 0) return;
            try
            {
                var first = await PageSize();
                await Task.Delay(500);
                var second = await PageSize();
                if (first == null || second == null) return;
                var (w1, h1) = first.Value; var (w2, h2) = second.Value;
                if (!ZoomCheck.Off(pageW, pageH, w1, h1, w2, h2)) return;
                var dpi = Host.DpiScale;
                // 以前（WPF 窗口 + WebView2CompositionControl）这里还要认「换缩放后网页区域停在旧缩放上」、逼控件重算；
                // 换成 DirectHost 后普通 WebView2 子窗口自己跟着显示器缩放走，那一套删了（2026-11-22）。剩下的照旧：对不上记日志，
                // 只有「系统缩放算了两遍」那一种指纹会改缩放；网页那边还有 refit 兜底，再怎么对不上也不会被挤出窗口
                var fix = zoomFixes < 3 ? ZoomCheck.Fix(pageW, pageH, w2, h2, dpi, zoomFix) : null;
                Store.Log($"网页大小和画布对不上{(fix == null ? "（只记录）" : "")}：网页 {Math.Round(w2)}×{Math.Round(h2)}，应为 {Math.Round(pageW)}×{Math.Round(pageH)}，缩放 {Num(Math.Round(web.ZoomFactor, 3))}，DPI {Math.Round(dpi * 100)}%");
                if (fix == null) return;
                zoomFixes++; zoomFix = fix.Value;
                web.ZoomFactor = shownZoom * zoomFix;
                Store.Log($"系统缩放像是被算了两遍：网页缩放自动改成 {Num(Math.Round(web.ZoomFactor, 3))}（人物大小 {Num(shownZoom)} × {Num(Math.Round(zoomFix, 3))}），再量一次");
                CheckZoomSoon();
            }
            catch (Exception e) { Store.Log("检查网页大小出错: " + e.Message); }
        }

        /// <summary>窗口大小（物理像素）= 画布 × 人物大小 × 所在屏幕的系统缩放；网页按人物大小缩放（系统缩放 WebView2 自己乘）</summary>
        void ResizeHost(double scale)
        {
            var dpi = Host.DpiScale;
            Host.Size = new System.Drawing.Size((int)Math.Round(pageW * scale * dpi), (int)Math.Round(pageH * scale * dpi));
            if (web != null) web.ZoomFactor = scale * zoomFix;
        }

        /// <summary>改大小：窗口 = 画布 × 人物大小，网页按人物大小缩放；放在哪见 Anchor</summary>
        void ApplyScale(double scale, Anchor anchor = Anchor.Bottom)
        {
            Native.GetWindowRect(hwnd, out var old);
            ResizeHost(scale);
            UpdateHitRects();
            shownZoom = scale;
            CheckZoomSoon();
            Native.GetWindowRect(hwnd, out var now);
            int w = now.Right - now.Left, h = now.Bottom - now.Top;
            double footPx = pageFoot * w / pageW;   // 网页像素 → 物理像素（含系统缩放）
            var (x, y) = PlaceWindow(old, w, h, shownFootPx > 0 ? shownFootPx : footPx, footPx, anchor);
            shownFootPx = footPx;
            Native.MoveTo(hwnd, x, y);
            SavePosition();   // 会把她夹回 Claude 窗口里，并记下新的相对位置
        }

        /// <summary>人物大小 / 文字大小变了：交给网页算画布（规则在 app/web/text-size.js），按回来的尺寸设窗口。
        /// target：人物大小要动画到哪（底边不动）；null = 文字变了（Feet）或网页刚加载完（Corner），按现在的人物大小重设一次</summary>
        int sizeRequest;   // 拖滑块时好几次在路上：只按最后一次的结果设窗口（2026-11-27）
        // 被后来的请求作废时，它要去的人物大小不能跟着丢：「还原」先发大小 100%、紧接着发锁上文字，
        // 后一条作废前一条，原来就停在旧大小上（2026-11-27 Codex 复审）。目标留到真正设窗口的那一次
        double? pendingTarget;
        async void ApplySizes(double? target = null, Anchor anchor = Anchor.Feet)
        {
            StopMotion();
            var request = ++sizeRequest;
            if (target != null) pendingTarget = target;
            if (ready && web?.CoreWebView2 != null)   // 网页还没加载完：先按旧画布，加载完（NavigationCompleted）会再调一次
            {
                try
                {
                    var json = await Eval($"setSizes({Num(pendingTarget ?? Scale)}, {Num(TextScale)}, {(TextLinked ? "true" : "false")})");
                    if (request != sizeRequest) return;   // 后面又来了新的，这次的结果作废
                    if (Store.Json.DeserializeObject(Store.Json.Deserialize<string>(json)) is Dictionary<string, object> o)
                    {
                        double w = Convert.ToDouble(o["w"]), h = Convert.ToDouble(o["h"]), foot = Convert.ToDouble(o["foot"]);
                        pageW = w; pageH = h; pageFoot = foot;
                    }
                }
                catch (Exception e) { Store.Log("文字大小：算画布失败 " + e.Message); }
            }
            var goal = pendingTarget; pendingTarget = null;
            if (goal is double t) { AnimateScale(t); return; }
            ApplyScale(shownScale > 0 ? shownScale : Scale, anchor);
        }

        /// <summary>拖滑块时每次只变一点，直接跟手；一下子变很多（点「还原」）时用 0.2 秒过渡过去</summary>
        DispatcherTimer scaleTimer;
        double shownScale;
        void AnimateScale(double target)
        {
            scaleTimer?.Stop();
            var from = shownScale > 0 ? shownScale : Scale;
            if (Math.Abs(target - from) <= 0.06) { shownScale = target; ApplyScale(target); return; }
            var start = DateTime.Now;
            scaleTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(16) };
            scaleTimer.Tick += (_, __) =>
            {
                var k = Math.Min(1, (DateTime.Now - start).TotalSeconds / 0.2);
                shownScale = from + (target - from) * (1 - Math.Pow(1 - k, 3));
                ApplyScale(shownScale);
                if (k >= 1) scaleTimer.Stop();
            };
            scaleTimer.Start();
        }

        /// <summary>tab：停在哪个标签页（null = 上次看的那页）；窗口已经开着就切过去</summary>
        void OpenSettings(string tab = null)
        {
            if (settings == null) { settings = new SettingsWindow(this, env); settings.Closed += () => settings = null; }
            settings.Show();
            if (tab != null) settings.ShowTab(tab);
        }

        void PushSettings() => settings?.Push();
    }
}
