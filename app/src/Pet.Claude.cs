using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Windows;

namespace Claudia
{
    sealed partial class Pet
    {
        // ---------------- 接入 Claude（设置页「接入 Claude」） ----------------
        // 两项，Claudia 自己改配置，不跑任何脚本；改之前先备份（<文件>.bak-claudia-<时间>）：
        //   plugin  Claude Code 插件：把安装目录里的 plugin 文件夹加进 ~/.claude/settings.json 的 env.CLAUDE_CODE_PLUGIN_DIRS
        //           （多个目录用分号隔开，别人的照留）。新开的 Code 会话生效：传工作状态和额度，会话开始时叫她出来
        //   mcp     桌面端 MCP：在 claude_desktop_config.json 的 mcpServers 里加 claudia-pet → claudia-pet.exe --mcp。
        //           重开 Claude 生效：Claude 一打开就把她叫出来，只用对话时也在
        // 0.1.0 叫 Claudia：装在 Programs\Claudia、MCP 配置项叫 claudia。接入 / 撤销时把这两个旧条目一起清掉
        static string PluginDir => Path.Combine(Store.Install, "plugin");
        static string OldPluginDir => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "Claudia", "plugin");
        const string OldMcpKey = "claudia";
        static string ClaudeSettings => Path.Combine(Environment.GetEnvironmentVariable("CLAUDE_CONFIG_DIR") is string d && d != "" ? d
            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".claude"), "settings.json");

        /// <summary>桌面端的配置文件：商店版在 %LOCALAPPDATA%\Claude-Data\claude_*（或 Packages\Claude_*\LocalCache）下，安装版在 %APPDATA%\Claude。
        /// 包名是 AnthropicPBC.Claude 时（issue #11）按同样的规律找 anthropicpbc.claude_* / AnthropicPBC.Claude_*：这两个目录名是照包名推的，没在真机上见过。
        /// 先认正开着的那个 Claude 用的；没开着才在已经有的里面挑最近改过的（换装过另一种桌面端的，旧的那份还留着，光看时间会写进旧的）</summary>
        static string DesktopConfig => PickDesktopConfig(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), FollowNative.ClaudeAppPaths(), out _);
        /// <param name="found">所有可能的位置（文件不一定在）：撤销时每一份都要清</param>
        internal static string PickDesktopConfig(string local, string roaming, List<string> running, out List<string> found)
        {
            var families = running.Select(ClaudeDesktop.FamilyOf).Where(f => f != null).ToList();
            var all = found = new List<string>(); var inUse = new List<string>();
            void Add(string dir, string pattern, string sub)
            {
                try
                {
                    if (!Directory.Exists(dir)) return;
                    foreach (var x in Directory.GetDirectories(dir, pattern))
                    {
                        var file = Path.Combine(x, sub, "claude_desktop_config.json");
                        all.Add(file);
                        if (families.Contains(Path.GetFileName(x), StringComparer.OrdinalIgnoreCase)) inUse.Add(file);
                    }
                }
                catch { }
            }
            foreach (var name in ClaudeDesktop.PackageNames) Add(Path.Combine(local, "Claude-Data"), name.ToLowerInvariant() + "_*", "");
            foreach (var name in ClaudeDesktop.PackageNames) Add(Path.Combine(local, "Packages"), name + "_*", Path.Combine("LocalCache", "Roaming", "Claude"));
            found.Add(Path.Combine(roaming, "Claude", "claude_desktop_config.json"));
            if (running.Any(ClaudeDesktop.InSquirrelInstall)) inUse.Add(found.Last());
            string Newest(List<string> files) => files.Where(File.Exists).OrderByDescending(File.GetLastWriteTimeUtc).FirstOrDefault()
                ?? files.FirstOrDefault(f => Directory.Exists(Path.GetDirectoryName(f)));
            return Newest(inUse) ?? Newest(found) ?? found.Last();
        }

        static List<string> PluginDirs(Dictionary<string, object> settings) =>
            settings != null && settings.TryGetValue("env", out var e) && e is Dictionary<string, object> env && env.TryGetValue("CLAUDE_CODE_PLUGIN_DIRS", out var v) && v is string s
                ? s.Split(';').Where(x => x.Trim() != "").ToList() : new List<string>();
        static bool SamePath(string a, string b)
        {
            try { return string.Equals(Path.GetFullPath(Environment.ExpandEnvironmentVariables(a)).TrimEnd('\\'), Path.GetFullPath(b).TrimEnd('\\'), StringComparison.OrdinalIgnoreCase); }
            catch { return false; }
        }
        /// <summary>这个目录是不是我们的插件（别处解压的一份、搬走以前的路径）：里面的 plugin.json 写着名字；目录已经不在了的看路径</summary>
        internal static bool IsOurPlugin(string dir, out bool gone)
        {
            gone = false;
            try
            {
                var full = Path.GetFullPath(Environment.ExpandEnvironmentVariables(dir.Trim())).TrimEnd('\\');
                gone = !Directory.Exists(full);
                if (gone) return Path.GetFileName(full).Equals("plugin", StringComparison.OrdinalIgnoreCase) && Path.GetFileName(Path.GetDirectoryName(full) ?? "").StartsWith("claudia", StringComparison.OrdinalIgnoreCase);
                return Store.ReadJson(Path.Combine(full, ".claude-plugin", "plugin.json")) is Dictionary<string, object> p && p.TryGetValue("name", out var n) && (n as string == Store.AppName || n as string == OldMcpKey);
            }
            catch { return false; }
        }
        /// <summary>接入：别处的旧插件换成这一份（同名插件先写的生效，留着旧的会叫出旧程序）。撤销：清掉这一份和已经不在了的，别处还在用的那份不动</summary>
        internal static List<string> PluginDirsAfter(List<string> dirs, bool install)
        {
            var kept = dirs.Where(d => !SamePath(d, PluginDir) && !SamePath(d, OldPluginDir) && !(IsOurPlugin(d, out var gone) && (install || gone))).ToList();
            if (install) kept.Add(PluginDir);
            return kept;
        }
        static bool PluginInstalled() => PluginDirs(Store.ReadJson(ClaudeSettings)).Any(d => SamePath(d, PluginDir));
        static bool McpInstalled()
        {
            var cfg = Store.ReadJson(DesktopConfig);
            return cfg != null && cfg.TryGetValue("mcpServers", out var m) && m is Dictionary<string, object> servers
                && servers.TryGetValue(Store.AppName, out var s) && s is Dictionary<string, object> server && server.TryGetValue("command", out var c) && c is string command
                && SamePath(command, Process.GetCurrentProcess().MainModule.FileName);   // 指着别处的旧程序：算没接上，再接一次就改过来
        }
        /// <summary>接入过 Claude 没有（插件或桌面端 MCP 任一个）：第一次运行选运行方式时用</summary>
        public static bool ClaudeConnected() => PluginInstalled() || McpInstalled();

        static string SeenText()
        {
            try
            {
                var f = Path.Combine(Store.State, "seen-plugin");
                if (!File.Exists(f) || !double.TryParse(File.ReadAllText(f).Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out var ts)) return Loc.T("integration.seenNever");
                var ago = DateTimeOffset.UtcNow.ToUnixTimeSeconds() - ts;
                return Loc.T("integration.seenAgo", ("ago", ago < 60 ? Loc.T("integration.agoNow") : ago < 3600 ? Loc.T("integration.agoMinutes", ("n", (int)(ago / 60))) : ago < 86400 ? Loc.T("integration.agoHours", ("n", (int)(ago / 3600))) : Loc.T("integration.agoDays", ("n", (int)(ago / 86400)))));
            }
            catch { return null; }
        }

        List<Dictionary<string, object>> ClaudeIntegrations()
        {
            var plugin = PluginInstalled();
            var mcp = McpInstalled();
            return new List<Dictionary<string, object>>
            {
                new Dictionary<string, object> { ["id"] = "plugin", ["label"] = Loc.T("integration.plugin.label"), ["installed"] = plugin,
                    ["note"] = Loc.T("integration.plugin.note"),
                    ["detail"] = plugin ? SeenText() : null },
                new Dictionary<string, object> { ["id"] = "mcp", ["label"] = Loc.T("integration.mcp.label"), ["installed"] = mcp,
                    ["note"] = Loc.T("integration.mcp.note") },
            };
        }

        void ClaudeIntegrate(string target, bool install)
        {
            string message;
            try
            {
                if (target == "plugin") message = SetPlugin(install);
                else if (target == "mcp") message = SetMcp(install);
                else return;
            }
            catch (Exception e) { message = Loc.T("integration.failed", ("error", e.Message)); Store.Log($"接入 {target} 失败: {e}"); }
            Store.Log($"接入 {target} {(install ? "install" : "uninstall")}：{message}");
            MessageBox.Show(message, Loc.T("title.integration", ("app", Store.AppName)), MessageBoxButton.OK, MessageBoxImage.Information);
            PushSettings();
        }

        internal static string SetPlugin(bool install)
        {
            if (install && !File.Exists(Path.Combine(PluginDir, ".claude-plugin", "plugin.json")))
                throw new InvalidOperationException(Loc.T("integration.pluginDirMissing", ("path", PluginDir), ("app", Store.AppName)));
            var file = ClaudeSettings;
            var settings = Store.ReadJson(file);
            if (settings == null && File.Exists(file)) throw new InvalidDataException(Loc.T("integration.unreadable", ("file", file)));
            settings = settings ?? new Dictionary<string, object>();
            var dirs = PluginDirsAfter(PluginDirs(settings), install);
            if (!(settings.TryGetValue("env", out var e) && e is Dictionary<string, object> env)) settings["env"] = env = new Dictionary<string, object>();
            if (dirs.Count > 0) env["CLAUDE_CODE_PLUGIN_DIRS"] = string.Join(";", dirs); else env.Remove("CLAUDE_CODE_PLUGIN_DIRS");
            if (env.Count == 0) settings.Remove("env");
            var backup = Backup(file);
            Store.WriteJson(file, settings);
            return Loc.T(install ? "integration.pluginInstalled" : "integration.pluginRemoved") + ChangedNote(file, backup);
        }

        internal static string SetMcp(bool install)
        {
            if (install) return SetMcpIn(DesktopConfig, true);
            // 撤销：接入以后可能换装过另一种桌面端，写着我们的每一份都清掉，不留下指向已经删掉的程序的条目
            PickDesktopConfig(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), new List<string>(), out var found);
            var ours = found.Where(HasMcpEntry).ToList();
            return string.Join("\n\n", (ours.Count > 0 ? ours : new List<string> { DesktopConfig }).Select(f => SetMcpIn(f, false)));
        }
        internal static bool HasMcpEntry(string file) =>
            File.Exists(file) && Store.ReadJson(file) is Dictionary<string, object> cfg && cfg.TryGetValue("mcpServers", out var m) && m is Dictionary<string, object> servers
            && (IsOurMcp(servers, Store.AppName) || IsOurMcp(servers, OldMcpKey));
        /// <summary>这一项是不是我们写的：叫这个名字，而且是 claudia-pet.exe / Claudia.exe --mcp。别的程序可能也叫这个名字，不能只看名字；
        /// 指着别处还在的另一份 claudia-pet 也不算，那是那一份接入的</summary>
        internal static bool IsOurMcp(Dictionary<string, object> servers, string key)
        {
            if (!servers.TryGetValue(key, out var s) || !(s is Dictionary<string, object> server) || !server.TryGetValue("command", out var c) || !(c is string command)) return false;
            if (!server.TryGetValue("args", out var a) || !(a is System.Collections.IEnumerable args) || !args.OfType<string>().Contains("--mcp")) return false;
            var name = command.Substring(command.LastIndexOfAny(new[] { '\\', '/' }) + 1);
            if (!name.Equals(Store.AppName + ".exe", StringComparison.OrdinalIgnoreCase) && !name.Equals(OldMcpKey + ".exe", StringComparison.OrdinalIgnoreCase)) return false;
            return key == OldMcpKey || SamePath(command, Process.GetCurrentProcess().MainModule.FileName) || !File.Exists(Environment.ExpandEnvironmentVariables(command));
        }
        internal static string SetMcpIn(string file, bool install)
        {
            var cfg = Store.ReadJson(file);
            if (cfg == null && File.Exists(file)) throw new InvalidDataException(Loc.T("integration.unreadable", ("file", file)));
            cfg = cfg ?? new Dictionary<string, object>();
            if (!(cfg.TryGetValue("mcpServers", out var m) && m is Dictionary<string, object> servers)) cfg["mcpServers"] = servers = new Dictionary<string, object>();
            if (IsOurMcp(servers, OldMcpKey)) servers.Remove(OldMcpKey);
            if (install) servers[Store.AppName] = new Dictionary<string, object> { ["command"] = Process.GetCurrentProcess().MainModule.FileName, ["args"] = new[] { "--mcp" } };
            else if (IsOurMcp(servers, Store.AppName)) servers.Remove(Store.AppName);
            if (servers.Count == 0) cfg.Remove("mcpServers");
            var backup = Backup(file);
            Store.WriteJson(file, cfg);
            return Loc.T(install ? "integration.mcpInstalled" : "integration.mcpRemoved") + ChangedNote(file, backup);
        }

        static string ChangedNote(string file, string backup) =>
            "\n\n" + Loc.T("integration.changed", ("file", file)) + (backup != null ? "\n" + Loc.T("integration.backup", ("file", backup)) : "");

        /// <summary>改之前留一份：&lt;文件&gt;.bak-claudia-时间；只留最近 3 份</summary>
        static string Backup(string file)
        {
            if (!File.Exists(file)) return null;
            var copy = file + ".bak-claudia-" + DateTime.Now.ToString("yyyyMMdd-HHmmss");
            File.Copy(file, copy, true);
            try
            {
                foreach (var old in Directory.GetFiles(Path.GetDirectoryName(file), Path.GetFileName(file) + ".bak-claudia-*").OrderByDescending(x => x).Skip(3))
                    File.Delete(old);
            }
            catch { }
            return copy;
        }
    }
}
