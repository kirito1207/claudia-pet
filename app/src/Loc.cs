using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;

namespace Claudia
{
    /// <summary>界面文字：web/i18n/&lt;语言&gt;.json（扁平的键，{名字} 是占位符），和网页、Linux 外壳读同一份。
    /// 缺的键先用 zh-CN 的，再缺就显示键名本身。设置 language（app.json）：没写或 auto 跟随系统，或者直接写某种语言（规则同 web/i18n.js）</summary>
    static class Loc
    {
        public const string Fallback = "zh-CN";
        public static readonly string[] Locales = { "zh-CN", "zh-TW", "en" };
        /// <summary>设置里能写的值：auto 或三种语言</summary>
        public static bool IsSetting(string value) => value == "auto" || Locales.Contains(value);

        static readonly object gate = new object();
        static readonly Dictionary<string, Dictionary<string, string>> tables = new Dictionary<string, Dictionary<string, string>>();
        static string directory;   // 测试用：指到别的语言文件夹

        public static string Current { get; private set; } = Fallback;

        /// <summary>系统 / 设置值的语言标签 → 支持的语言：繁体（台湾、香港、澳门、Hant）→ zh-TW，其他中文 → zh-CN，剩下都是 en</summary>
        public static string ResolveTag(string tag)
        {
            var s = (tag ?? "").ToLowerInvariant().Replace('_', '-');
            if (s == "zh" || s.StartsWith("zh-", StringComparison.Ordinal)) return Regex.IsMatch(s, "(^|-)(tw|hk|mo|hant)(-|$)") ? "zh-TW" : "zh-CN";
            return "en";
        }

        /// <summary>设置值 → 实际用的语言；auto、缺项、不认识的值按系统语言</summary>
        public static string Resolve(string setting, CultureInfo systemUi) =>
            Locales.Contains(setting) ? setting : ResolveTag(systemUi?.Name);

        /// <summary>重读设置里的 language（Store.App）：LoadApp 之后、共用设置变了之后调</summary>
        public static void Reload()
        {
            var setting = Store.App.TryGetValue("language", out var v) ? v as string : null;
            Select(Resolve(setting, CultureInfo.CurrentUICulture));
        }

        /// <summary>直接指定语言（测试用，也是 Reload 的落点）</summary>
        public static void Select(string locale)
        {
            lock (gate) { Current = Locales.Contains(locale) || tables.ContainsKey(locale) ? locale : Fallback; }
        }

        /// <summary>测试用：直接给一张表（也可以是伪语言）</summary>
        public static void Define(string locale, Dictionary<string, string> table) { lock (gate) tables[locale] = table; }

        /// <summary>测试用：从别的文件夹读语言文件，并丢掉已读的表；null = 回到安装目录的 web\i18n</summary>
        public static void UseDirectory(string dir) { lock (gate) { directory = dir; tables.Clear(); } }

        static Dictionary<string, string> Table(string locale)
        {
            lock (gate)
            {
                if (tables.TryGetValue(locale, out var t)) return t;
                t = new Dictionary<string, string>();
                try
                {
                    var file = Path.Combine(directory ?? Path.Combine(Store.Install, "web", "i18n"), locale + ".json");
                    // 值是一组句子（pet.localLines.*）或 _todo 标记的不是字符串，网页用，这里不要
                    var raw = Store.ReadJson(file);
                    if (raw != null) foreach (var kv in raw) if (kv.Value is string s) t[kv.Key] = s;
                }
                catch { }
                return tables[locale] = t;
            }
        }

        static string Find(string key) =>
            Table(Current).TryGetValue(key, out var v) ? v : Table(Fallback).TryGetValue(key, out v) ? v : null;

        /// <summary>这个键有文字（当前语言或 zh-CN）</summary>
        public static bool Has(string key) => Find(key) != null;

        /// <summary>取文字并把 {名字} 换成 vars 里的值；键找不到就返回键名本身。不会抛异常（出问题的进程也要能弹框）</summary>
        public static string T(string key, params (string name, object value)[] vars)
        {
            var text = Find(key) ?? key;
            if (vars == null || vars.Length == 0) return text;
            return Regex.Replace(text, @"\{(\w+)\}", m =>
            {
                foreach (var (name, value) in vars) if (name == m.Groups[1].Value) return Convert.ToString(value, CultureInfo.InvariantCulture);
                return m.Value;
            });
        }
    }
}
