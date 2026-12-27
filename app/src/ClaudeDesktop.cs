using System;
using System.Linq;

namespace Claudia
{
    /// <summary>
    /// 认 Claude 桌面端。Windows 上见过两种装法：
    /// 商店版（MSIX）装在 WindowsApps\&lt;包名&gt;_&lt;版本&gt;_&lt;架构&gt;__&lt;发布者&gt;\app\Claude.exe，包名见过 Claude（Claude_19.9903.1.0_x64__pzs8sxrjxfjjc）
    /// 和 AnthropicPBC.Claude（issue #11，桌面端 18.19841.1.0）；
    /// 安装版（Squirrel，没有 Cowork 的那种，2026-12-15 本机）装在 %LOCALAPPDATA%\AnthropicClaude\app-&lt;版本&gt;\claude.exe，
    /// 上一级的 AnthropicClaude\claude.exe 只是启动器，配置在 %APPDATA%\Claude。
    /// 找进程（跟随窗口、--ensure 判断 Claude 什么时候开的）和找桌面端配置目录都从这里取，免得几处对不上。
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

        /// <summary>商店版的包系列名，如 Claude_pzs8sxrjxfjjc（包名 + 发布者，去掉版本和架构）：配置目录就叫这个名字。不是商店版返回 null</summary>
        public static string FamilyOf(string path)
        {
            if (!InPackage(path)) return null;
            const string root = @"\WindowsApps\";
            var folder = path.Substring(path.IndexOf(root, StringComparison.OrdinalIgnoreCase) + root.Length).Split('\\')[0];
            var publisher = folder.LastIndexOf("__", StringComparison.Ordinal);
            return publisher < 0 ? null : folder.Substring(0, folder.IndexOf('_')) + "_" + folder.Substring(publisher + 2);
        }

        /// <summary>安装版的本体：AnthropicClaude\app-&lt;版本&gt;\claude.exe（紧挨着，不往下找子目录）</summary>
        public static bool InSquirrelInstall(string path)
        {
            if (string.IsNullOrEmpty(path)) return false;
            const string root = @"\AnthropicClaude\app-";
            var i = path.IndexOf(root, StringComparison.OrdinalIgnoreCase);
            if (i < 0) return false;
            var rest = path.Substring(i + root.Length);
            var slash = rest.IndexOf('\\');
            return slash > 0 && string.Equals(rest.Substring(slash), @"\claude.exe", StringComparison.OrdinalIgnoreCase);
        }

        /// <summary>这个进程是不是桌面端的（商店版包里的，或安装版的本体）</summary>
        public static bool IsDesktopProcess(string path) => InPackage(path) || InSquirrelInstall(path);

        /// <summary>桌面端本体：商店版的 app\Claude.exe 或安装版的 app-&lt;版本&gt;\claude.exe；名字同样叫 claude.exe 的 Claude Code 命令行不算</summary>
        public static bool IsAppExe(string path) =>
            InPackage(path) && path.EndsWith(@"\app\claude.exe", StringComparison.OrdinalIgnoreCase) || InSquirrelInstall(path);
    }
}
