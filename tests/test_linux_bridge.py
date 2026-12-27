"""What the Linux shell gets back from the page, and the menu text with a shortcut. PySide6 is replaced by stand-ins.
Run with python -B tests/test_linux_bridge.py (or pytest)."""

import json
import sys
import tempfile
import time
import types
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "linux"))


class _Qt(types.ModuleType):
    """Any name is a class that can be subclassed and called."""

    def __getattr__(self, name):
        if name.startswith("__"):
            raise AttributeError(name)
        value = type(name, (MagicMock,), {})
        setattr(self, name, value)
        return value


STAND_INS = {n: _Qt(n) for n in ("PySide6", "PySide6.QtCore", "PySide6.QtGui", "PySide6.QtWidgets", "PySide6.QtWebEngineCore",
                                 "PySide6.QtWebEngineWidgets")}
for _name in ("gi", "gi.repository"):
    STAND_INS[_name] = _Qt(_name)
if sys.platform == "win32":   # only there on Linux; nothing tested here locks files
    STAND_INS["fcntl"] = _Qt("fcntl")
with patch.dict(sys.modules, STAND_INS):
    from claudia import claude, i18n, pet, pethub, web  # noqa: E402


class FakeView:
    """Answers like the page does: the wrapped script returns JSON.stringify of the value."""

    def __init__(self, value):
        self.value = value

    def page(self):
        return self

    def runJavaScript(self, code, world, done):
        done(json.dumps(self.value))


def through_eval_js(value):
    got = []
    web.eval_js(FakeView(value), "setSizes(…)", got.append)
    return got[0]


class CanvasSizeTests(unittest.TestCase):
    def test_page_answer_reaches_the_window_size(self):
        # web/index.html: return JSON.stringify({ w: L.w, h: L.h, foot: L.foot })
        page = (ROOT / "web" / "index.html").read_text(encoding="utf-8")
        self.assertIn("return JSON.stringify({ w: L.w, h: L.h, foot: L.foot })", page)
        answer = through_eval_js(json.dumps({"w": 660, "h": 564, "foot": 165}))
        self.assertEqual(web.canvas_size(answer), (660.0, 564.0, 165.0))
        self.assertEqual(web.canvas_size(through_eval_js({"w": 380, "h": 362, "foot": 62})), (380.0, 362.0, 62.0))

    def test_odd_answers_keep_the_old_size_and_are_logged(self):
        for odd in (None, "", "x", "[]", [], 5, "5", {"w": 1}, '{"w": 0, "h": 1, "foot": 1}'):
            with self.subTest(odd=odd), patch.object(web.store, "log") as log:
                self.assertIsNone(web.canvas_size(odd))
                log.assert_called_once()


class StandingTests(unittest.TestCase):
    AREA = (0, 0, 1920, 1000)

    def make(self, settings=None):
        p = pet.Pet.__new__(pet.Pet)
        p.x, p.y, p.w, p.h = 500, 300, 380, 362
        p.page_w, p.page_h, p.page_foot = 380, 362, 62
        p.motion_id = 0
        p.drag_timer = p.scale_timer = None
        p.hit_rects = p.body_hit = p.stood_before = p.shown_foot = p.applied_hit = None
        p.feet_gap, p.shown_scale = 0, 1
        p.dragging = p.flying = p.walking = False
        p.shown = p.desktop_mode = p.revealed = p.ready = True
        p.window, p.view, p.hit, p.hub, p.menu = MagicMock(), MagicMock(), MagicMock(), None, None
        for name in ("update_hit_rects", "keep_on_top", "set_shown", "layout_children"):
            setattr(p, name, MagicMock())
        p.area_rect = lambda: self.AREA
        p.zoom = lambda: p.w / p.page_w
        p.move_to = lambda x, y: (setattr(p, "x", x), setattr(p, "y", y))
        p.home_off_right = lambda: 40
        self.settings = settings if settings is not None else {}
        for target, value in ((pet.store, {"settings": self.settings, "save_settings": MagicMock(), "save_settings_soon": MagicMock()}),
                              (pet, {"_workarea": lambda s: (0, 0, 1920, 1000), "_screen_at": lambda x, y: None, "QGuiApplication": MagicMock()})):
            for name, v in value.items():
                patcher = patch.object(target, name, v, create=True)
                patcher.start()
                self.addCleanup(patcher.stop)
        return p

    def report(self, p, gap, rects=None, **more):
        p.on_web_message({"hitRects": rects or [[106, 15, 169, 276]], "feetGap": gap, **more})

    def feet_above_floor(self, p):
        return self.AREA[3] - (p.y + p.h - p.body_margins()[3])

    def test_the_character_is_the_body_even_if_the_quota_is_larger(self):
        p = self.make()
        rects = [[106, 100, 169, 189], [0, 295, 396, 85]]
        self.settings["desk"] = {"x": 500, "y": 300}
        self.report(p, 0, rects, bodyRect=rects[0])
        self.assertEqual(p.body_margins()[:2], (106, 100))
        self.assertEqual(p.body_rect()[:2], (606, 400))
        for wrong in ("x", [1, 2], [1, 2, "3", 4], None):   # an older page, a malformed one: the largest region, as before
            self.report(p, 0, bodyRect=wrong)
            self.assertEqual(p.body_margins()[1], 15)

    def test_first_run_stands_on_the_floor_once_the_feet_are_known(self):
        p = self.make()
        p.place_on_desktop(initial=True)
        self.assertEqual(p.y + p.h, 1000)
        self.report(p, 71)
        self.assertEqual(self.feet_above_floor(p), 0)
        p = self.make({"desk": {"x": 50, "y": 60}})   # a spot the person chose stays
        p.place_on_desktop(initial=True)
        self.report(p, 71)
        self.assertEqual((p.x, p.y), (50, 60))

    def test_a_new_canvas_keeps_her_standing_or_in_the_air(self):
        for air in (0, 150):
            with self.subTest(air=air):
                p = self.make()
                p.page_h, p.page_foot, p.h = 410, 87, 410
                self.report(p, 96)
                p.y = 1000 - 410 + 96 - air
                p.shown_foot = 87
                answer = '{"w": 380, "h": 362, "foot": 62}'
                with patch.object(pet.web, "eval_js", lambda view, code, done: done(answer)):
                    p.apply_sizes(anchor="feet")
                self.report(p, 71)
                self.assertEqual(p.h, 362)
                self.assertLessEqual(abs(self.feet_above_floor(p) - air), 2)


class ComesBackAfterQuitTests(unittest.TestCase):
    def test_still_quit(self):
        before, quit_at, after = 100, 200, 300
        for desktop, caller, boot, still in ((before, before, before, True), (after, after, before, False),
                                             (before, after, before, True),   # a new session in the desktop app that stayed open
                                             (None, before, before, True), (None, after, before, False),
                                             (None, before, after, False), (None, None, after, False), (None, None, 0.0, True)):
            with self.subTest(desktop=desktop, caller=caller, boot=boot):
                self.assertIs(claude.still_quit(quit_at, desktop, caller, boot), still)


class IntegrationTests(unittest.TestCase):
    def test_only_our_own_entries_are_touched(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)

            def plugin(folder, name):
                (tmp / folder / "plugin" / ".claude-plugin").mkdir(parents=True)
                (tmp / folder / "plugin" / ".claude-plugin" / "plugin.json").write_text(json.dumps({"name": name}))
                return str(tmp / folder / "plugin")

            mine, another, foreign = plugin("mine", "claudia-pet"), plugin("somewhere", "claudia-pet"), plugin("claudia-tools", "other")
            moved = str(tmp / "claudia-pet-0.5" / "plugin")
            settings, desktop = tmp / "settings.json", tmp / "desktop.json"
            read = lambda f: json.loads(f.read_text(encoding="utf-8"))  # noqa: E731
            dirs = lambda: read(settings)["env"]["CLAUDE_CODE_PLUGIN_DIRS"].split(claude.PLUGIN_SEP)  # noqa: E731
            settings.write_text(json.dumps({"env": {"CLAUDE_CODE_PLUGIN_DIRS": ";".join([another, foreign, moved])}}))
            with patch.object(claude, "PLUGIN_SEP", ";"), patch.object(claude, "plugin_dir", lambda: Path(mine)), patch.object(claude, "claude_settings", lambda: settings), \
                    patch.object(claude, "desktop_config", lambda: desktop):
                claude.set_plugin(True)
                self.assertEqual(dirs(), [foreign, mine])
                settings.write_text(json.dumps({"env": {"CLAUDE_CODE_PLUGIN_DIRS": claude.PLUGIN_SEP.join([another, foreign, moved, mine])}}))
                claude.set_plugin(False)
                self.assertEqual(dirs(), [another, foreign])

                other = {"mcpServers": {"claudia-pet": {"command": "node", "args": ["server.js"]}}}
                desktop.write_text(json.dumps(other))
                self.assertFalse(claude.mcp_installed())
                claude.set_mcp(False)
                self.assertEqual(read(desktop), other)
                desktop.write_text("{}")
                claude.set_mcp(True)
                self.assertTrue(claude.mcp_installed())
                claude.set_mcp(False)
                self.assertEqual(read(desktop), {})


class SessionBookTests(unittest.TestCase):
    def test_a_session_in_a_long_step_is_kept(self):
        book, now = pethub.SessionBook(), time.time()
        book.merge([{"sid": "long", "ts": now - 1200, "alive": now - 30}, {"sid": "gone", "ts": now - 1200, "alive": now - 900},
                    {"sid": "odd", "ts": now - 1200, "alive": "x"}])
        self.assertEqual(list(book), ["long"])


class ShortcutMenuTests(unittest.TestCase):
    def test_every_language_shows_the_shortcut(self):
        self.addCleanup(i18n.select, i18n.FALLBACK)
        for language in ("zh-CN", "zh-TW", "en"):
            i18n.select(language)
            for label in ("Ctrl+Alt+P", "Ctrl+Alt+H"):
                with self.subTest(language=language, label=label):
                    self.assertIn(label, i18n.t("menu.hideWithKey", key=label))


if __name__ == "__main__":
    unittest.main()
