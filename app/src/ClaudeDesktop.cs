using System;
using System.Linq;

namespace Claudia
{
    /// <summary>
    /// 认 Claude 桌面端（商店版 / MSIX）：装在 WindowsApps\&lt;包名&gt;_&lt;版本&gt;_&lt;架构&gt;__&lt;发布者&gt;\app\Claude.exe。
    /// 包名见过两种：Claude（Claude_19.9903.1.0_x64__pzs8sxrjxfjjc）和 AnthropicPBC.Claude（issue #11，桌面端 18.19841.1.0）。
    /// 找进程（跟随窗口、--ensure 判断 Claude 什么时候开的）和找桌面端配置目录都从这里取包名，免得几处对不上。
    /// </summary>
    static class ClaudeDesktop
    {
        public static readonly string[] PackageNames = { "Claude", "AnthropicPBC.Claude" };

        /// <summary>这个路径在不在 Claude 桌面端的安装包里（WindowsApps 下紧跟着的那一级是「包名_」开头）</summary>
        public static bool InPackage(string path)
        {
            if (string.IsNullOrEmpty(path)) return false;
            const string root = @"\WindowsApps\";
            var i = path.IndexOf(root, StringComparison.OrdinalIgnoreCase);
            if (i < 0) return false;
            var start = i + root.Length;
            var end = path.IndexOf('\\', start);
            var folder = end < 0 ? path.Substring(start) : path.Substring(start, end - start);
            return PackageNames.Any(n => folder.StartsWith(n + "_", StringComparison.OrdinalIgnoreCase));
        }

        /// <summary>桌面端本体 app\Claude.exe；名字同样叫 claude.exe 的 Claude Code 命令行不算</summary>
        public static bool IsAppExe(string path) =>
            InPackage(path) && path.EndsWith(@"\app\claude.exe", StringComparison.OrdinalIgnoreCase);
    }
}
