import importlib.util
import subprocess
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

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
        self.assertEqual(menu._listener_ports(data), {8000: {1}})

    def test_lsof_failure_is_not_reported_as_zero(self):
        with patch.object(menu.subprocess, "run", return_value=subprocess.CompletedProcess([], 1, "", "permission denied")):
            with self.assertRaises(RuntimeError):
                menu._ecosystem_sockets()

    def test_lsof_does_not_depend_on_launch_agent_path(self):
        with patch.object(menu.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "", "")) as run:
            self.assertEqual(menu._ecosystem_sockets(), (0, {}))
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

    def test_listener_process_sampling_deduplicates_and_reports_missing_processes(self):
        response = subprocess.CompletedProcess([], 0, "10 25.5 1024 S\n20 2.0 2048 T\n", "")
        with patch.object(menu.subprocess, "run", return_value=response):
            self.assertEqual(menu._sample_processes({10, 20, 30}), (2, 3, 27.5, 3072, 1))

    def test_tooltip_reports_live_stats_and_labels_first_token_latency(self):
        health = {"lastProbeMs": 7}
        status = {
            "ready": True,
            "activeRequests": 2,
            "queue": {"queued": 3, "prefilling": 1, "decoding": 1},
            "latency": {"ttftP50": 121.4, "ttftP95": 271.8, "samples": 35},
            "memory": {"pressure": "normal", "thermalState": "nominal"},
            "transport": {"statusStale": True},
            "fetchedAt": 100000,
        }
        with patch.object(menu.time, "time", return_value=200):
            text = menu._health_tooltip(
                True, True, True, 51, {8000: {10}, 8004: {20}},
                (2, 2, 27.5, 3072, 0), (health, status, "http://localhost:8000"), (35, 70),
            )
        self.assertIn("Model: ready\nQuestionGate: healthy", text)
        self.assertIn("Ecosystem TCP connections: 51 (warning)", text)
        self.assertIn("Listening ecosystem ports: 2 (8000, 8004)", text)
        self.assertIn("Listener CPU: 27.5%", text)
        self.assertIn("RSS sum: 3 MiB", text)
        self.assertIn("Model engine: ready", text)
        self.assertIn("Active tasks: 2; queued: 3; prefilling: 1; decoding: 1", text)
        self.assertIn("First-token latency: p50 121 ms; p95 272 ms (35 samples)", text)
        self.assertIn("Request duration (including queue): avg 2.00s (35 samples)", text)
        self.assertIn("Splash status age: 100s (stale)", text)

    def test_tooltip_surfaces_missing_data_without_fabricating_values(self):
        text = menu._health_tooltip(False, False, False, None, None, None, None, None)
        self.assertIn("QuestionGate: unavailable", text)
        self.assertIn("Ecosystem TCP connections: unavailable", text)
        self.assertIn("Listening ecosystem ports: unavailable", text)
        self.assertIn("Listener processes / CPU / RSS: unavailable", text)
        self.assertIn("Model engine: unavailable", text)
        self.assertIn("Active tasks / queue: unavailable", text)
        no_samples = menu._health_tooltip(True, True, True, 0, {}, (0, 0, 0, 0, 0), (
            {}, {"latency": {"ttftP50": 0, "samples": 0}}, "http://localhost:8000",
        ), (0, 0))
        self.assertIn("Listening ecosystem ports: 0 (none)", no_samples)
        self.assertIn("First-token latency: no samples", no_samples)
        self.assertIn("Request duration: no samples", no_samples)

    def test_request_duration_metrics_and_unavailable_data(self):
        metrics = b"# TYPE splash_http_request_seconds histogram\nsplash_http_request_seconds_count 2\nsplash_http_request_seconds_sum 3.5\n"
        with patch.object(menu, "_get", return_value=(True, metrics)) as get:
            self.assertEqual(menu._request_duration("http://127.0.0.1:8000/"), (2, 3.5))
            get.assert_called_once_with("http://127.0.0.1:8000/metrics", timeout=2)
        with patch.object(menu, "_get", return_value=(True, b"splash_http_request_seconds_count 2\n")):
            with self.assertRaises(RuntimeError):
                menu._request_duration("http://127.0.0.1:8000")

    def test_sets_and_updates_native_tooltip(self):
        button = SimpleNamespace(setToolTip_=Mock())
        item = SimpleNamespace(button=lambda: button)
        app = SimpleNamespace(_nsapp=SimpleNamespace(nsstatusitem=item), _tooltip_applied=False, _log=Mock())
        menu.SplashController._set_tooltip(app, "Model: ready")
        menu.SplashController._set_tooltip(app, "Model: unavailable")
        self.assertEqual(button.setToolTip_.call_args_list[0].args, ("Model: ready",))
        self.assertEqual(button.setToolTip_.call_args_list[1].args, ("Model: unavailable",))
        app._log.assert_called_once_with("Health tooltip enabled")


if __name__ == "__main__":
    unittest.main()
