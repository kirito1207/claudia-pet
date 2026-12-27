"""Linux interface language (linux/claudia/i18n.py, actions.py) and its wiring, no Qt needed.
Run with python -B tests/test_linux_i18n.py (or pytest)."""

import ast
import json
import py_compile
import re
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "linux"))
from claudia import actions, i18n, store  # noqa: E402

PACKAGE = ROOT / "linux" / "claudia"
ZH_CN = json.loads((ROOT / "web" / "i18n" / "zh-CN.json").read_text(encoding="utf-8"))


class IsolatedLocale(unittest.TestCase):
    def setUp(self):
        i18n.use_directory(None)
        i18n.select(i18n.FALLBACK)
        self.addCleanup(i18n.use_directory, None)
        self.addCleanup(i18n.select, i18n.FALLBACK)

    def locale_dir(self, **tables):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        for name, table in tables.items():
            (Path(tmp.name) / (name.replace("_", "-") + ".json")).write_text(json.dumps(table, ensure_ascii=False), encoding="utf-8")
        i18n.use_directory(tmp.name)


class ResolveTests(unittest.TestCase):
    def test_table(self):
        table = {
            "zh-TW": "zh-TW", "zh_TW.UTF-8": "zh-TW", "zh-HK": "zh-TW", "zh_HK.UTF-8": "zh-TW", "zh-MO": "zh-TW",
            "zh-Hant-TW": "zh-TW", "zh-Hant": "zh-TW", "zh_Hant_TW": "zh-TW", "zh_TW@modifier": "zh-TW",
            "zh_Hans_CN": "zh-CN", "zh-CN": "zh-CN", "zh_CN.UTF-8": "zh-CN", "zh-SG": "zh-CN", "zh": "zh-CN",
            "en_US.UTF-8": "en", "en": "en", "ja_JP": "en", "de_DE": "en", "C": "en", "POSIX": "en", "": "en", None: "en",
        }
        for tag, expected in table.items():
            self.assertEqual(i18n.resolve(tag), expected, tag)

    def test_system_locale_precedence(self):
        self.assertEqual(i18n.system_locale({"LC_ALL": "zh_TW.UTF-8", "LC_MESSAGES": "en_US", "LANG": "zh_CN"}), "zh-TW")
        self.assertEqual(i18n.system_locale({"LC_ALL": "", "LC_MESSAGES": "zh_CN.UTF-8", "LANG": "en_US"}), "zh-CN")
        self.assertEqual(i18n.system_locale({"LANG": "zh_HK.UTF-8", "LANGUAGE": "en"}), "zh-TW")
        self.assertEqual(i18n.system_locale({"LANGUAGE": "zh_TW:en"}), "zh-TW")
        self.assertEqual(i18n.system_locale({"LC_ALL": "C", "LANG": "zh_CN.UTF-8"}), "en")
        self.assertEqual(i18n.system_locale({"LANG": "POSIX"}), "en")
        self.assertEqual(i18n.system_locale({}), "en")

    def test_pick(self):
        for setting in i18n.LOCALES:
            self.assertEqual(i18n.pick(setting, "en"), setting)
        for setting in ("auto", None, "", "fr", "zh", 5):
            self.assertEqual(i18n.pick(setting, "zh-TW"), "zh-TW", setting)
        with patch.dict("os.environ", {"LC_ALL": "zh_CN.UTF-8"}):
            self.assertEqual(i18n.pick("garbage"), "zh-CN")


class LookupTests(IsolatedLocale):
    def test_fallback_order_and_placeholders(self):
        self.locale_dir(zh_CN={"a": "甲 {x} 和 {y}", "b": "乙", "list": ["x"]}, en={"a": "A {x}", "list": ["y"]})
        i18n.select("en")
        self.assertEqual(i18n.t("a", x=1), "A 1")   # the chosen locale wins; an unknown placeholder stays as written
        self.assertEqual(i18n.t("b"), "乙")   # missing in en: zh-CN
        self.assertEqual(i18n.t("nothing"), "nothing")   # missing everywhere: the key
        self.assertEqual(i18n.t("list"), "list")   # arrays are for the page only
        self.assertTrue(i18n.has("b"))
        self.assertFalse(i18n.has("nothing"))
        i18n.select("zh-CN")
        self.assertEqual(i18n.t("a", x="1", y=2), "甲 1 和 2")
        self.assertEqual(i18n.t("a"), "甲 {x} 和 {y}")

    def test_unknown_locale_falls_back(self):
        i18n.select("fr")
        self.assertEqual(i18n.current(), "zh-CN")

    def test_reload_follows_the_app_setting(self):
        with patch.object(store, "app", {"language": "en"}):
            self.assertEqual(i18n.reload(), "en")
        with patch.object(store, "app", {"language": "auto"}), patch.dict("os.environ", {"LC_ALL": "zh_TW.UTF-8"}):
            self.assertEqual(i18n.reload(), "zh-TW")

    def test_shipped_files_cover_the_fallback(self):
        for locale in i18n.LOCALES:
            table = json.loads((ROOT / "web" / "i18n" / f"{locale}.json").read_text(encoding="utf-8"))
            self.assertTrue(set(ZH_CN) <= set(table), locale)


class SetAppLanguageTests(IsolatedLocale):
    def setUp(self):
        super().setUp()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        override = patch.multiple(store, DATA=Path(tmp.name), APP_FILE=Path(tmp.name) / "app.json", app={})
        override.start()
        self.addCleanup(override.stop)

    def test_accepts_the_four_values(self):
        for value in ("auto", "zh-CN", "zh-TW", "en"):
            self.assertEqual(store.set_app("language", value), (True, ""))
            self.assertEqual(store.app["language"], value)
            self.assertEqual(json.loads(store.APP_FILE.read_text(encoding="utf-8"))["language"], value)

    def test_only_new_installs_follow_the_system(self):
        with patch.dict("os.environ", {"LC_ALL": "en_US.UTF-8"}):
            self.assertEqual(store.language(), "auto")
            store.load_app()
            (store.DATA / "settings.json").write_text("{}", encoding="utf-8")
            store.load_app()   # second start
            self.assertEqual((store.language(), i18n.current()), ("auto", "en"))
            store.APP_FILE.write_text('{"deskLayer": "top"}', encoding="utf-8")   # used before languages existed
            store.load_app()
            self.assertEqual((store.language(), i18n.current()), ("zh-CN", "zh-CN"))
            store.APP_FILE.unlink()   # before shared settings existed
            store.load_app()
            self.assertEqual((store.language(), i18n.current()), ("zh-CN", "zh-CN"))

    def test_rejects_anything_else(self):
        store.set_app("language", "en")
        for value in ("fr", "zh", "", "EN", "true"):
            ok, error = store.set_app("language", value)
            self.assertFalse(ok, value)
            self.assertEqual(error, i18n.t("err.settingUnknown"))
            self.assertEqual(store.app["language"], "en")


class ActionMenuTests(IsolatedLocale):
    def test_no_hand_copied_tables(self):
        self.assertFalse(hasattr(actions, "NAMES") or hasattr(actions, "GROUPS"))
        text = (PACKAGE / "actions.py").read_text(encoding="utf-8")
        self.assertNotRegex(text, r"(?m)^(NAMES|GROUPS)\b")
        self.assertIsNone(re.search(r"[\u3400-\u9fff]", re.sub(r'""".*?"""|#.*', "", text, flags=re.S)))

    def test_groups_come_from_the_shared_file(self):
        shared = json.loads((ROOT / "web" / "action-groups.json").read_text(encoding="utf-8"))
        with patch.object(store, "INSTALL", ROOT):
            self.assertEqual(actions.groups(), [(g["id"], g["actions"]) for g in shared])

    def test_menu_data(self):
        have = {"idle", "hum", "happy", "mystery", "busy_left", "zzz"}
        with patch.object(store, "INSTALL", ROOT):
            self.locale_dir(zh_CN={"menu.group.daily": "日常", "menu.group.mood": "心情", "menu.group.other": "其他",
                                   "menu.action.idle": "待机", "menu.action.hum": "哼歌", "menu.action.happy": "开心"})
            self.assertEqual(actions.menu_data(have), [
                ("日常", [("idle", "待机"), ("hum", "哼歌")]),
                ("心情", [("happy", "开心")]),
                ("其他", [("mystery", "mystery"), ("zzz", "zzz")]),   # unknown poses show their id; HIDDEN poses stay out
            ])
            self.assertEqual(actions.menu_data(set()), [])

    def test_every_listed_pose_and_group_has_a_name(self):
        with patch.object(store, "INSTALL", ROOT):
            for group_id, poses in actions.groups():
                self.assertIn("menu.group." + group_id, ZH_CN)
                for pose in poses:
                    self.assertIn("menu.action." + pose, ZH_CN)
        self.assertIn("menu.group.other", ZH_CN)
        self.assertIn("menu.actions", ZH_CN)


def _patterns(node):
    """Regexes for the key an i18n.t( argument can build: a literal, an f-string, a + join, a conditional; None for a bare variable"""
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return [re.escape(node.value)]
    if isinstance(node, ast.JoinedStr):
        return ["".join(re.escape(v.value) if isinstance(v, ast.Constant) else r"[^.]+" for v in node.values)]
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        left, right = _patterns(node.left), _patterns(node.right)
        return [a + b for a in left for b in right] if left and right else []
    if isinstance(node, ast.IfExp):
        return _patterns(node.body) + _patterns(node.orelse)
    return [r"[^.]+"] if not isinstance(node, ast.Name) else []


def _t_keys(tree):
    """(line, regex) for every i18n.t( call in a module"""
    return [(node.lineno, rx) for node in ast.walk(tree)
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "t"
            and isinstance(node.func.value, ast.Name) and node.func.value.id == "i18n" and node.args
            for rx in _patterns(node.args[0])]


class SourceTests(unittest.TestCase):
    def test_every_key_passed_to_t_exists(self):
        checked = 0
        for path in sorted(PACKAGE.glob("*.py")):
            for line, rx in _t_keys(ast.parse(path.read_text(encoding="utf-8"))):
                self.assertTrue(any(re.fullmatch(rx, k) for k in ZH_CN), f"{path.name}:{line} {rx}")
                checked += 1
        self.assertGreater(checked, 60)

    def test_every_module_compiles(self):
        files = sorted(PACKAGE.glob("*.py"))
        self.assertIn("i18n.py", [f.name for f in files])
        with tempfile.TemporaryDirectory() as tmp:
            for f in files:
                py_compile.compile(str(f), cfile=str(Path(tmp) / (f.name + "c")), doraise=True)

    def test_no_comparison_depends_on_visible_text(self):
        for path in sorted(PACKAGE.glob("*.py")):
            for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
                self.assertIsNone(re.search(r"startswith\(\s*[\"'][^\"']*[\u3400-\u9fff]", line), f"{path.name}:{number}")


if __name__ == "__main__":
    unittest.main()
