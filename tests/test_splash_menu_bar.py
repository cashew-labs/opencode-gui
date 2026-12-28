import importlib.util
import subprocess
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "splash_menu_bar", Path(__file__).resolve().parents[1] / "scripts" / "splash_menu_bar.py"
)
menu = importlib.util.module_from_spec(spec)
spec.loader.exec_module(menu)


class SocketHealthTests(unittest.TestCase):
    def test_thresholds(self):
        for count, expected in [(50, "normal"), (51, "warning"), (100, "warning"),
                                (101, "very high"), (500, "very high"), (501, "investigate")]:
            with self.subTest(count=count):
                self.assertEqual(menu._socket_severity(count), expected)

    def test_deduplicates_both_ends_and_ignores_listeners(self):
        data = (
            "p1\nf1\nn127.0.0.1:8000\nTST=LISTEN\n"
            "f2\nn127.0.0.1:8000->127.0.0.1:1234\nTST=ESTABLISHED\n"
            "p2\nf4\nn127.0.0.1:1234->127.0.0.1:8000\nTST=ESTABLISHED\n"
            "f5\nn127.0.0.1:8004->127.0.0.1:5678\nTST=CLOSE_WAIT\n"
            "f6\nn127.0.0.1:8004->127.0.0.1:6789\nTST=CLOSED\n"
        )
        self.assertEqual(menu._count_socket_records(data), 2)

    def test_lsof_failure_is_not_reported_as_zero(self):
        with patch.object(menu.subprocess, "run", return_value=subprocess.CompletedProcess([], 1, "", "permission denied")):
            with self.assertRaises(RuntimeError):
                menu._ecosystem_socket_count()

    def test_lsof_does_not_depend_on_launch_agent_path(self):
        with patch.object(menu.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "", "")) as run:
            self.assertEqual(menu._ecosystem_socket_count(), 0)
            self.assertEqual(run.call_args.args[0][0], "/usr/sbin/lsof")

    def test_investigation_blinks_only_the_socket_segment(self):
        app = SimpleNamespace(
            _glyph_ready=True, _qg_healthy=True, _socket_count=501,
            _blink=False, _icon_colors=None,
        )
        with patch.object(menu, "_health_icon", side_effect=lambda colors: colors):
            menu.SplashController._render_icon(app)
            self.assertEqual(app._icon_nsimage, ("green", "green", "yellow"))
            app._blink = True
            menu.SplashController._render_icon(app)
            self.assertEqual(app._icon_nsimage, ("green", "green", "red"))


if __name__ == "__main__":
    unittest.main()
