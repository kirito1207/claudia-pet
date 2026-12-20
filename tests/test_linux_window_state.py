"""Linux follow target (linux/claudia/window_state.py) and the three-way stay-in mode (store.normalize_mode).
Run with python -B tests/test_linux_window_state.py."""

import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "linux"))
from claudia import store, window_state


def view(rect=(100, 50, 900, 700), visible=True, found=True, covers=None):
    return {"found": found, "rect": list(rect), "visible": visible, "covers": covers or []}


class TargetViewTests(unittest.TestCase):
    def setUp(self):
        self.state = dict(view(rect=(10, 20, 300, 200)), terminal=view(rect=(500, 40, 800, 600)))

    def test_claude_reads_the_top_level_and_terminal_reads_the_nested_state(self):
        self.assertEqual(window_state.visible_rect(window_state.target_view(self.state, False)), (10, 20, 310, 220))
        self.assertEqual(window_state.visible_rect(window_state.target_view(self.state, True)), (500, 40, 1300, 640))

    def test_terminal_without_report_or_state_has_no_view(self):
        self.assertIsNone(window_state.target_view({"found": True}, True))
        self.assertIsNone(window_state.target_view({"terminal": "x"}, True))
        self.assertIsNone(window_state.target_view(None, True))
        self.assertIsNone(window_state.target_view(None, False))

    def test_no_rect_when_not_found_not_visible_or_malformed(self):
        self.assertIsNone(window_state.visible_rect(None))
        self.assertIsNone(window_state.visible_rect({"found": False}))
        self.assertIsNone(window_state.visible_rect(view(visible=False)))   # minimized or on another workspace
        self.assertIsNone(window_state.visible_rect(view(found=False)))
        self.assertIsNone(window_state.visible_rect(view(rect=(0, 0, 0, 10))))
        self.assertIsNone(window_state.visible_rect({"found": True, "visible": True, "rect": [1, 2, "x", 4]}))
        self.assertIsNone(window_state.visible_rect({"found": True, "visible": True}))

    def test_vscode_setting_decides_whether_the_last_vscode_counts_as_the_terminal(self):
        state = dict(view(), terminal=dict(view(rect=(500, 40, 800, 600)), isCode=True), terminalNoCode=view(rect=(10, 10, 300, 200)))
        rect = lambda mode: window_state.visible_rect(window_state.target_view(state, True, mode))
        self.assertEqual(rect("window"), (500, 40, 1300, 640))   # whole window: VS Code is the terminal
        self.assertEqual(rect("off"), (10, 10, 310, 210))   # not a terminal: the last other terminal
        self.assertEqual(rect("panel"), (10, 10, 310, 210))   # Linux cannot measure the panel: same as off
        self.assertEqual(rect("garbage"), (10, 10, 310, 210))
        self.assertEqual(window_state.visible_rect(window_state.target_view(state, True)), (10, 10, 310, 210), "the default is panel")
        self.assertEqual(window_state.visible_rect(window_state.target_view(state, False, "off")), (100, 50, 1000, 750), "Claude mode ignores the setting")
        state["terminalNoCode"] = {"found": False}
        self.assertIsNone(rect("off"), "no other terminal was ever focused: hidden")
        state.pop("terminalNoCode")
        self.assertIsNone(window_state.target_view(state, True, "off"))
        # another terminal, or an old extension that does not report isCode, is used as before under every setting
        state["terminal"] = view(rect=(500, 40, 800, 600))
        for mode in ("panel", "window", "off"):
            self.assertEqual(rect(mode), (500, 40, 1300, 640))

    def test_covers_hide_only_when_they_touch_the_body(self):
        v = view(covers=[[0, 0, 50, 50], [400, 400, 100, 100]])
        self.assertFalse(window_state.overlaps_any(v, (60, 60, 200, 200)))
        self.assertTrue(window_state.overlaps_any(v, (450, 450, 600, 600)))   # touches the second cover
        self.assertFalse(window_state.overlaps_any(v, (50, 50, 60, 60)))   # edges only
        self.assertFalse(window_state.overlaps_any(None, (0, 0, 10, 10)))
        self.assertFalse(window_state.overlaps_any({"covers": [["a"]]}, (0, 0, 10, 10)))


class VsCodeSettingTests(unittest.TestCase):
    def test_shared_setting_accepts_the_three_values_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            with patch.object(store, "APP_FILE", Path(tmp) / "app.json"), patch.object(store, "app", {}):
                for value in ("panel", "window", "off"):
                    self.assertEqual(store.set_app("vscodeFollow", value), (True, ""))
                    self.assertEqual(store.app["vscodeFollow"], value)
                    self.assertEqual(store.read_json(store.APP_FILE)["vscodeFollow"], value)
                for bad in ("", "Panel", "all", "true", "None"):
                    self.assertFalse(store.set_app("vscodeFollow", bad)[0])
                    self.assertEqual(store.app["vscodeFollow"], "off")
        self.assertEqual(store.VSCODE_FOLLOWS, ("panel", "window", "off"))


class ModeTests(unittest.TestCase):
    def test_every_mode_is_kept_and_anything_else_is_the_claude_window(self):
        for mode in ("claude", "desktop", "terminal"):
            self.assertEqual(store.normalize_mode(mode), mode)
        for bad in (None, "", "Terminal", "window", 3, ["terminal"]):
            self.assertEqual(store.normalize_mode(bad), "claude")

    def test_new_pet_copies_settings_without_its_own_position_keys(self):
        with tempfile.TemporaryDirectory() as tmp:
            data = Path(tmp)
            main = {"size": 1.2, "follow": {"right": 1}, "followTerminal": {"right": 2}, "desk": {"x": 3}, "mode": "terminal", "names": {"claude": "A"}}
            with patch.object(store, "DATA", data), patch.object(store, "pet_id", "2"):
                store.write_json(data / "settings.json", main)
                store.load_settings()
                self.assertEqual(store.settings.get("size"), 1.2)
                for key in ("follow", "followTerminal", "desk", "mode"):
                    self.assertNotIn(key, store.settings)


if __name__ == "__main__":
    unittest.main()
