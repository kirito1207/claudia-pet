using System;
using System.Windows.Automation;

namespace Claudia
{
    /// <summary>
    /// VS Code 窗口里终端区域的屏幕范围，用 UI Automation 读（VS Code 是 Chromium，网页里的元素会作为 UIA 元素报出来，类名就是网页元素的 class）。
    /// 2026-12-20 在 VS Code 1.151.1 上量过：
    /// 终端面板是类名 terminal-groups-container 的元素（面板收起、切到别的标签时不存在），范围正好是面板内部；
    /// 编辑区里的终端：类名 editor-instance 的元素（当前标签页的内容，别的标签页不在树里）底下有类名 "terminal xterm" 的元素，才算终端；范围取 editor-instance 的；
    /// 焦点不能用 AutomationElement.FocusedElement（全系统的，VS Code 在后台时给的是别的程序）：在 VS Code 里找类名 xterm-helper-textarea 且 HasKeyboardFocus 的元素，
    /// VS Code 在后台时它也保持着最后一次焦点。一次查询 5–11 毫秒（找不到元素要扫整棵树，最慢），只能放在后台线程上调（见 TerminalArea）；不依赖别的类，方便单独探测
    /// </summary>
    static class VsCodeUia
    {
        public const string PanelClass = "terminal-groups-container", EditorClass = "editor-instance", XtermClass = "terminal xterm", TextareaClass = "xterm-helper-textarea";
        enum Kind { None, Panel, Editor }

        // 上一次焦点所在的终端区域种类（只有后台线程读写）：焦点不在任何终端里时，接着用最后点过的那种
        static IntPtr lastHwnd;
        static Kind lastKind;

        static (int, int, int, int)? RectOf(System.Windows.Rect r) =>
            r.IsEmpty || r.Width <= 0 || r.Height <= 0 ? ((int, int, int, int)?)null
            : ((int)Math.Round(r.Left), (int)Math.Round(r.Top), (int)Math.Round(r.Right), (int)Math.Round(r.Bottom));

        static PropertyCondition Class(string name) => new PropertyCondition(AutomationElement.ClassNameProperty, name);

        /// <summary>
        /// hwnd（VS Code 顶层窗口）里该跟的终端区域的屏幕范围（物理像素，和窗口位置同一套坐标）；没有终端可见就是 null。
        /// 有好几处终端时：键盘焦点所在的那处；焦点不在终端里就是最后一次焦点所在的那种；再不然终端面板；再不然编辑区里的终端
        /// </summary>
        public static (int, int, int, int)? TerminalRect(IntPtr hwnd)
        {
            var cache = new CacheRequest { TreeScope = TreeScope.Element };
            cache.Add(AutomationElement.ClassNameProperty);
            cache.Add(AutomationElement.BoundingRectangleProperty);
            using (cache.Activate())
            {
                var root = AutomationElement.FromHandle(hwnd);
                var focused = root.FindFirst(TreeScope.Descendants, new AndCondition(Class(TextareaClass), new PropertyCondition(AutomationElement.HasKeyboardFocusProperty, true)));
                if (focused != null)
                {
                    var area = AreaAbove(focused, cache, out var kind);
                    if (area != null) { lastHwnd = hwnd; lastKind = kind; return RectOf(area.Cached.BoundingRectangle); }
                }
                AutomationElement editor = null;
                if (lastHwnd == hwnd && lastKind == Kind.Editor && (editor = EditorTerminal(root)) != null) return RectOf(editor.Cached.BoundingRectangle);
                var panel = root.FindFirst(TreeScope.Descendants, Class(PanelClass));
                if (panel != null) return RectOf(panel.Cached.BoundingRectangle);
                editor = EditorTerminal(root);
                return editor == null ? null : RectOf(editor.Cached.BoundingRectangle);
            }
        }

        /// <summary>当前标签页是终端时给出 editor-instance 元素（范围用它的），不是终端或没有编辑区就是 null</summary>
        static AutomationElement EditorTerminal(AutomationElement root)
        {
            var instance = root.FindFirst(TreeScope.Descendants, Class(EditorClass));
            return instance != null && instance.FindFirst(TreeScope.Descendants, Class(XtermClass)) != null ? instance : null;
        }

        /// <summary>从输入框往上走，遇到的第一个终端面板 / editor-instance 元素；走了 30 层还没有就是 null</summary>
        static AutomationElement AreaAbove(AutomationElement e, CacheRequest cache, out Kind kind)
        {
            kind = Kind.None;
            try
            {
                var walker = TreeWalker.ControlViewWalker;
                for (var n = 0; e != null && n < 30; n++, e = walker.GetParent(e, cache))
                {
                    var cls = e.Cached.ClassName;
                    if (cls == PanelClass) { kind = Kind.Panel; return e; }
                    if (cls == EditorClass) { kind = Kind.Editor; return e; }
                }
            }
            catch (ElementNotAvailableException) { }
            return null;
        }
    }
}
