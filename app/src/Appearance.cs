using System.Collections.Generic;
using System.Linq;

namespace Claudia
{
    /// <summary>外观设置（颜色、透明度、白边）：设置页发来的值原样存进 settings.json，再整份交给桌宠网页和设置页。
    /// 外壳只认键和值的类型；颜色格式、透明度范围和默认值都在 web/appearance.js（resolve），缺项、不合法的项在那边补成默认</summary>
    static class Appearance
    {
        static readonly Dictionary<string, string> Keys = new Dictionary<string, string>   // 键 → 值的类型：string / number / bool
        {
            ["bubbleBg"] = "string", ["bubbleBgOpacity"] = "number",
            ["bubbleText"] = "string", ["bubbleTextOpacity"] = "number", ["nameText"] = "string", ["nameTextOpacity"] = "number",
            ["textHalo"] = "bool",
        };

        public static bool IsKey(string key) => Keys.ContainsKey(key);

        public static bool Accepts(string key, object value)
        {
            if (!Keys.TryGetValue(key, out var type)) return false;
            return type == "string" ? value is string : type == "bool" ? value is bool : value is int || value is double || value is decimal;
        }

        /// <summary>settings.json 里存着的外观项（只留键对、类型对的）</summary>
        public static Dictionary<string, object> Stored(Dictionary<string, object> settings) =>
            Keys.Keys.Where(k => settings.TryGetValue(k, out var v) && Accepts(k, v)).ToDictionary(k => k, k => settings[k]);
    }
}
