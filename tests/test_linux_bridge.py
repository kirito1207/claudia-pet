"""What the Linux shell gets back from the page, and the menu text with a shortcut. PySide6 is replaced by stand-ins.
Run with python -B tests/test_linux_bridge.py (or pytest)."""

import json
import sys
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
with patch.dict(sys.modules, STAND_INS):
    from claudia import i18n, web  # noqa: E402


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
