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
        // ---------------- 菜单 ----------------
        static string HideLabel => HotkeyLabel != null ? Loc.T("menu.hideWithKey", ("key", HotkeyLabel)) : Loc.T("menu.hide");

        void FillMenu(Forms.ContextMenuStrip menu)
        {
            menu.Items.Clear();
            Forms.ToolStripMenuItem Item(string text, Action click, bool? check = null)
            {
                var i = new Forms.ToolStripMenuItem(text);
                if (check.HasValue) i.Checked = check.Value;
                i.Click += (_, __) => { try { click(); } catch (Exception e) { Store.Log("菜单出错: " + e); } };
                return i;
            }
            void Sep() => menu.Items.Add(new Forms.ToolStripSeparator());

            menu.Items.Add(Item(Loc.T("menu.pat"), () => Js("handleClick('pat')")));
            menu.Items.Add(Item(Loc.T("menu.poke"), () => Js("handleClick('poke')")));
            var actions = BuildActionMenu(Item);
            if (actions != null) menu.Items.Add(actions);
            Sep();
            // 待在哪（Claude 窗口里 / 桌面上）、再来一只、改名、送走都在设置的「多开」页里一次管（2026-11-10 用户定）
            menu.Items.Add(Item(Loc.T("menu.petsAndPosition"), () => OpenSettings("pets")));
            menu.Items.Add(Item(Loc.T("menu.settings"), () => OpenSettings()));
            menu.Items.Add(Item(Loc.T("menu.recenter"), Recenter));
            menu.Items.Add(Item(HideLabel, () => SetUserHidden(true)));
            // 鼠标穿透所有桌宠一起开关：开了以后点不到她们、右键不出菜单，要从托盘图标关
            menu.Items.Add(Item(Loc.T("menu.clickThrough"), () => SetClickThrough(!ClickThrough), ClickThrough));
            Sep();
            menu.Items.Add(Item(Loc.T("menu.quit"), QuitSelf));   // 只走这一只（2026-11-27 用户定：每只平级，菜单一样）
            SoftMenu.Apply(menu);
        }

        /// <summary>托盘（负责人才有）是整个程序的入口：管的是所有桌宠</summary>
        void FillTrayMenu(Forms.ContextMenuStrip menu)
        {
            menu.Items.Clear();
            Forms.ToolStripMenuItem Item(string text, Action click, bool? check = null)
            {
                var i = new Forms.ToolStripMenuItem(text);
                if (check.HasValue) i.Checked = check.Value;
                i.Click += (_, __) => { try { click(); } catch (Exception e) { Store.Log("托盘菜单出错: " + e); } };
                return i;
            }
            menu.Items.Add(Item(Loc.T("tray.showAgain"), ShowAgain));
            menu.Items.Add(Item(HideLabel, () => SetUserHidden(true)));
            menu.Items.Add(Item(Loc.T("menu.clickThrough"), () => SetClickThrough(!ClickThrough), ClickThrough));
            menu.Items.Add(Item(Loc.T("menu.settings"), () => OpenSettings()));
            menu.Items.Add(new Forms.ToolStripSeparator());
            menu.Items.Add(Item(Loc.T("tray.quitAll"), () => hub?.Request("quitAll")));
            SoftMenu.Apply(menu);
        }

        // ---------------- 右键「动作」（本地加的，仿 dsh-pet：动作 → 分组 → 具体动作） ----------------
        // 动作列表从当前角色文件夹里的立绘读（和 Store.Sprites 同一套规则：文件名去掉 -2/-3 是姿态名），
        // 认得的姿态按分组配名字，不认得的放「其他」。点一下演 6 秒，然后回到待机。
        // 分组和每组的动作在 web/action-groups.json（网页和 Linux 外壳共用，菜单里放哪只是排版，闲置随机按 character.json 的 idle 分组抽）；
        // 组名是 menu.group.<id>，动作名是 menu.action.<姿态>，没有文字的姿态显示它的名字
        static List<(string id, string[] poses)> actionGroups;
        static List<(string id, string[] poses)> ActionGroups => actionGroups ?? (actionGroups = LoadActionGroups());
        static List<(string id, string[] poses)> LoadActionGroups()
        {
            var groups = new List<(string id, string[] poses)>();
            try
            {
                var text = Store.ReadText(Path.Combine(Store.Install, "web", "action-groups.json"));
                if (text != null && Store.Json.DeserializeObject(text.TrimStart('\uFEFF')) is object[] list)
                    foreach (var item in list.OfType<Dictionary<string, object>>())
                        if (item.TryGetValue("id", out var id) && id is string gid && item.TryGetValue("actions", out var acts) && acts is object[] poses)
                            groups.Add((gid, poses.OfType<string>().ToArray()));
            }
            catch (Exception e) { Store.Log("读动作分组失败: " + e.Message); }
            return groups;
        }
        static string ActionLabel(string pose) => Loc.Has("menu.action." + pose) ? Loc.T("menu.action." + pose) : pose;

        Forms.ToolStripMenuItem BuildActionMenu(Func<string, Action, bool?, Forms.ToolStripMenuItem> item)
        {
            if (string.IsNullOrEmpty(current)) return null;
            var dir = Store.CharacterDir(current);
            if (!Directory.Exists(dir)) return null;
            var have = new HashSet<string>(StringComparer.Ordinal);
            foreach (var f in Directory.GetFiles(dir))
            {
                var ext = Path.GetExtension(f);
                if (!ext.Equals(".webp", StringComparison.OrdinalIgnoreCase) && !ext.Equals(".png", StringComparison.OrdinalIgnoreCase)) continue;
                var stem = Path.GetFileNameWithoutExtension(f);
                if (!SpritePath.IsSprite(stem) || stem == "idle-blink") continue;
                var p = stem.Split('-')[0];
                have.Add(p);
            }
            // 只有动画、没有静态立绘的姿态（被动画替换的那些、东张西望、余额钱袋……）：视频或精灵图在 anim\ 里才列出来；hidden 的不进菜单
            if (Store.ReadJson(Path.Combine(dir, "character.json"))?.TryGetValue("animations", out var a) == true && a is Dictionary<string, object> anims)
                foreach (var kv in anims)
                {
                    if (!(kv.Value is Dictionary<string, object> cfg) || (cfg.TryGetValue("hidden", out var h) && h is bool hb && hb)) continue;
                    if (cfg.TryGetValue("sheets", out var s) && s is object[] names &&
                        names.OfType<string>().Any(n => File.Exists(Path.Combine(dir, SpritePath.AnimDir, n + ".webm")) || File.Exists(Path.Combine(dir, SpritePath.AnimDir, n + ".webp")))) have.Add(kv.Key);
                }
            if (have.Count == 0) return null;

            var root = new Forms.ToolStripMenuItem(Loc.T("menu.actions"));
            var used = new HashSet<string>(StringComparer.Ordinal);
            foreach (var (group, poses) in ActionGroups)
            {
                var sub = new Forms.ToolStripMenuItem(Loc.T("menu.group." + group));
                foreach (var p in poses)
                {
                    if (!have.Contains(p)) continue;
                    used.Add(p);
                    var pose = p;
                    sub.DropDownItems.Add(item(ActionLabel(p), () => PlayAction(pose), null));
                }
                if (sub.DropDownItems.Count > 0) root.DropDownItems.Add(sub);
            }
            // busy_left / busy_right 只在关掉动画时给「忙碌」当后备（2026-11-24 忙碌换成一整段动画），不进菜单
            var others = have.Where(p => !used.Contains(p) && p != "busy_left" && p != "busy_right" && p != "swamped_left" && p != "swamped_right").OrderBy(p => p, StringComparer.Ordinal).ToList();
            if (others.Count > 0)
            {
                var sub = new Forms.ToolStripMenuItem(Loc.T("menu.group.other"));
                foreach (var p in others) { var pose = p; sub.DropDownItems.Add(item(p, () => PlayAction(pose), null)); }
                root.DropDownItems.Add(sub);
            }
            return root.DropDownItems.Count > 0 ? root : null;
        }

        void PlayAction(string pose)
        {
            // 姿态名只来自文件名，这里再挡一次引号/反斜杠，免得拼进脚本出问题
            if (pose.IndexOfAny(new[] { '\'', '"', '\\', '\n', '\r' }) >= 0) return;
            // 动画动作按片长自己回到待机，不再 6 秒后被切掉
            Js("(function(p){ if (typeof show !== 'function') return; if (typeof showNow === 'function') showNow(p); else show(p, true);" +
               " clearTimeout(window.__claudiaMenuTimer);" +
               " if (typeof playThrough === 'function' && playThrough(p)) return;" +   // 派活这类循环动作：整段播一遍再回待机（character.json 的 menu: full）
               " if (typeof anim === 'function' && anim(p) && anim(p).walk && typeof startWalk === 'function' && startWalk(p)) return;" +
               " if (typeof anim === 'function' && anim(p) && transientMs(p)) return;" +
               " window.__claudiaMenuTimer = setTimeout(function(){ if (pose === p) show('idle', true); }, 6000); })('" + pose + "')");
        }
    }
}
