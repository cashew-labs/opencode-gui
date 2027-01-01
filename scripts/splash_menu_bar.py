#!/usr/bin/env python3
"""Splash, QuestionGate, and ecosystem socket status for the macOS menu bar."""

import json
import math
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request

import rumps
from AppKit import NSBezierPath, NSColor, NSImage

SPLASH_SERVICE = "com.incoai.splash"
SPLASH_PLIST = os.path.expanduser("~/Library/LaunchAgents/com.incoai.splash.plist")
SPLASH_ROUTER_SERVICE = "com.user.splash-router"
SPLASH_ROUTER_PLIST = os.path.expanduser("~/Library/LaunchAgents/com.user.splash-router.plist")
QUESTIONGATE_SERVICE = "com.incoai.questiongate.daemon"
QUESTIONGATE_PLIST = os.path.expanduser("~/Library/LaunchAgents/com.incoai.questiongate.daemon.plist")
QUESTIONGATE_API = "http://127.0.0.1:8004"

SENTINEL_ROOT = os.path.expanduser("~/code/oc-sentinel")
SENTINEL_API = "http://127.0.0.1:8787"
SENTINEL_WINDOW = os.path.join(SENTINEL_ROOT, "splash-window", "splash_window.py")
PY315 = "/Library/Frameworks/Python.framework/Versions/3.15/bin/python3"
if not os.path.exists(PY315):
    PY315 = sys.executable

SENTINEL_FILTERS = [
    ("Last 1 hour", "1h"),
    ("Last 4 hours", "4h"),
    ("Last 8 hours", "8h"),
    ("Last 1 day", "1d"),
    ("Last 3 days", "3d"),
]

# Consecutive model-poll failures required before the glyph flips red.
RED_AFTER_FAILS = 3
ECOSYSTEM_PORTS = "8000,8001,8002,8003,8004,4196"


def _socket_severity(count):
    if count > 500:
        return "investigate"
    if count > 100:
        return "very high"
    if count > 50:
        return "warning"
    return "normal"


def _count_socket_records(output):
    connections = set()
    name = None
    for line in output.splitlines():
        if line.startswith("n"):
            name = line[1:]
        elif line.startswith("TST=") and name:
            if line[4:] not in ("LISTEN", "CLOSED") and "->" in name:
                endpoints = name.split("->", 1)
                connections.add(tuple(sorted(endpoints)))
            name = None
    return len(connections)


def _listener_ports(output):
    ports = {}
    pid = None
    name = None
    for line in output.splitlines():
        if line.startswith("p"):
            pid = int(line[1:]) if line[1:].isdigit() else None
            name = None
        elif line.startswith("f"):
            name = None
        elif line.startswith("n"):
            name = line[1:]
        elif line == "TST=LISTEN" and pid is not None:
            match = re.search(r":(\d+)$", name or "")
            if not match:
                raise RuntimeError("unrecognized lsof listener address")
            ports.setdefault(int(match.group(1)), set()).add(pid)
    return ports


def _ecosystem_sockets():
    result = subprocess.run(
        ["/usr/sbin/lsof", "-nP", "-iTCP:" + ECOSYSTEM_PORTS, "-F", "nT"],
        capture_output=True, text=True, timeout=5,
    )
    if result.stderr.strip() or result.returncode not in (0, 1):
        raise RuntimeError(result.stderr.strip() or "lsof failed with exit %d" % result.returncode)
    if result.returncode == 1 and result.stdout:
        raise RuntimeError("lsof returned incomplete socket data")
    return _count_socket_records(result.stdout), _listener_ports(result.stdout)


def _sample_processes(pids):
    if not pids:
        return 0, 0, 0.0, 0, 0
    result = subprocess.run(
        ["/bin/ps", "-p", ",".join(str(pid) for pid in sorted(pids)), "-o", "pid=,pcpu=,rss=,stat="],
        capture_output=True, text=True, timeout=3,
    )
    if result.returncode != 0 or result.stderr.strip():
        raise RuntimeError(result.stderr.strip() or "ps failed with exit %d" % result.returncode)
    processes = {}
    for line in result.stdout.splitlines():
        fields = line.split()
        if len(fields) != 4:
            raise RuntimeError("unexpected ps output")
        try:
            pid = int(fields[0])
            cpu = float(fields[1])
            rss = int(fields[2])
        except ValueError as error:
            raise RuntimeError("invalid ps output") from error
        if pid in pids:
            processes[pid] = (cpu, rss, fields[3])
    return (
        len(processes), len(pids),
        sum(process[0] for process in processes.values()),
        sum(process[1] for process in processes.values()),
        sum(1 for process in processes.values() if process[2].startswith(("T", "Z"))),
    )


def _splash_stats():
    ok, body = _get(QUESTIONGATE_API + "/connections", timeout=2)
    if not ok:
        raise RuntimeError("QuestionGate connections endpoint unavailable")
    data = json.loads(body)
    if not isinstance(data, dict) or not isinstance(data.get("health"), dict):
        raise RuntimeError("invalid QuestionGate connections response")
    health = data["health"]
    status = health.get("status")
    if not isinstance(status, dict):
        raise RuntimeError("Splash status unavailable")
    router_url = data.get("routerUrl")
    return health, status, router_url if isinstance(router_url, str) else None


def _request_duration(router_url):
    if not router_url:
        raise RuntimeError("Splash router URL unavailable")
    ok, body = _get(router_url.rstrip("/") + "/metrics", timeout=2)
    if not ok:
        raise RuntimeError("Splash metrics endpoint unavailable")
    metrics = {}
    for line in body.decode("utf-8").splitlines():
        match = re.fullmatch(r"splash_http_request_seconds_(count|sum)\s+([0-9.eE+-]+)", line.strip())
        if match:
            metrics[match.group(1)] = float(match.group(2))
    count, total = metrics.get("count"), metrics.get("sum")
    if count is None or total is None or not math.isfinite(count) or not math.isfinite(total):
        raise RuntimeError("Splash request duration metrics unavailable")
    if count < 0 or count != int(count) or total < 0 or (count == 0 and total != 0):
        raise RuntimeError("invalid Splash request duration metrics")
    return int(count), total


def _number(value):
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) else None


def _health_tooltip(model_ready, qg_up, qg_healthy, socket_count, listeners, processes, splash, duration):
    qg = "healthy" if qg_healthy else "unhealthy" if qg_up else "unavailable"
    sockets = "unavailable" if socket_count is None else "%d (%s)" % (
        socket_count, _socket_severity(socket_count)
    )
    lines = [
        "Model: %s" % ("ready" if model_ready else "unavailable"),
        "QuestionGate: %s" % qg,
        "Ecosystem TCP connections: %s" % sockets,
    ]
    port_summary = "unavailable" if listeners is None else "%d (%s)" % (
        len(listeners), ", ".join(str(port) for port in sorted(listeners)) or "none"
    )
    lines.append("Listening ecosystem ports: %s" % port_summary)
    if processes is None:
        lines.append("Listener processes / CPU / RSS: unavailable")
    else:
        sampled, total, cpu, rss, stopped = processes
        lines.append("Listener processes: %d/%d sampled; %d stopped/zombie" % (sampled, total, stopped))
        lines.append("Listener CPU: %.1f%% (100%% = one core); RSS sum: %.0f MiB" % (cpu, rss / 1024))

    if splash is None:
        lines.extend((
            "Model engine: unavailable",
            "Active tasks / queue: unavailable",
            "Request duration / first-token latency: unavailable",
        ))
        return "\n".join(lines)

    health, status, _ = splash
    engine_ready = status.get("ready")
    lines.append("Model engine: %s" % (
        "ready" if engine_ready is True else "not ready" if engine_ready is False else "unavailable"
    ))
    queue = status.get("queue") if isinstance(status.get("queue"), dict) else {}
    latency = status.get("latency") if isinstance(status.get("latency"), dict) else {}
    memory = status.get("memory") if isinstance(status.get("memory"), dict) else {}
    transport = status.get("transport") if isinstance(status.get("transport"), dict) else {}
    active = _number(status.get("activeRequests"))
    queued = _number(queue.get("queued"))
    prefill = _number(queue.get("prefilling"))
    decode = _number(queue.get("decoding"))
    def show(value):
        return str(value) if value is not None else "unavailable"
    lines.append("Active tasks: %s; queued: %s; prefilling: %s; decoding: %s" % (
        show(active), show(queued), show(prefill), show(decode)
    ))
    p50, p95, samples = (_number(latency.get(key)) for key in ("ttftP50", "ttftP95", "samples"))
    if p50 is not None and samples is not None and samples > 0:
        p95_text = "%.0f ms" % p95 if p95 is not None else "unavailable"
        lines.append("First-token latency: p50 %.0f ms; p95 %s (%s samples)" % (p50, p95_text, samples))
    else:
        lines.append("First-token latency: no samples" if samples == 0 else "First-token latency: unavailable")
    if duration is None:
        lines.append("Request duration (including queue): unavailable")
    elif duration[0] == 0:
        lines.append("Request duration: no samples")
    else:
        lines.append("Request duration (including queue): avg %.2fs (%d samples)" % (
            duration[1] / duration[0], duration[0]
        ))
    lines.append("Memory pressure: %s; thermal: %s" % (
        memory.get("pressure", "unavailable"), memory.get("thermalState", "unavailable")
    ))
    fetched = _number(status.get("fetchedAt"))
    if fetched is not None:
        age = max(0, int(time.time() - fetched / 1000))
        lines.append("Splash status age: %ds%s" % (
            age, " (stale)" if age > 90 or transport.get("statusStale") is True else ""
        ))
    probe = _number(health.get("lastProbeMs"))
    if probe is not None:
        lines.append("QuestionGate Splash probe: %.0f ms" % probe)
    return "\n".join(lines)


def _health_icon(colors):
    image = NSImage.alloc().initWithSize_((20, 20))
    image.lockFocus()
    try:
        palette = {
            "green": (0.18, 0.72, 0.35),
            "yellow": (1.0, 0.72, 0.12),
            "red": (0.9, 0.22, 0.22),
            "gray": (0.55, 0.55, 0.55),
        }
        for color, angle in zip(colors, (30, 150, 270)):
            NSColor.colorWithCalibratedRed_green_blue_alpha_(*palette[color], 1.0).setFill()
            segment = NSBezierPath.bezierPath()
            segment.moveToPoint_((10, 10))
            segment.appendBezierPathWithArcWithCenter_radius_startAngle_endAngle_(
                (10, 10), 8, angle + 2, angle + 118
            )
            segment.closePath()
            segment.fill()
    finally:
        image.unlockFocus()
    image.setTemplate_(False)
    return image


def _get(url, timeout=2.0):
    req = urllib.request.Request(url, method="GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.status == 200, (resp.read() if resp.status == 200 else b"")


class SplashController(rumps.App):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.model_item = self.menu["🧠 Model"]
        self.start_item = self.menu["▶ Start Model"]
        self.stop_item = self.menu["⏹ Stop Model"]
        self.restart_item = self.menu["🔄 Restart"]
        self.router_restart_item = self.menu["🔀 Restart Router"]
        # QuestionGate section
        self.qg_item = self.menu["🚧 QuestionGate"]
        self.qg_start_item = self.menu["▶ Start QuestionGate"]
        self.qg_stop_item = self.menu["⏹ Stop QuestionGate"]
        self.qg_restart_item = self.menu["🔄 Restart QuestionGate"]
        self.socket_item = self.menu["🔌 Ecosystem sockets"]
        # Sentinel section
        self.sentinel_item = self.menu["🛰 Sentinel"]
        self.open_item = self.menu["Open Sentinel Window"]
        self.reports_item = self.menu["Open Reports"]
        self.anomalies_item = self.menu["View Anomalies"]
        self.quit_sentinel_item = self.menu["Quit Sentinel"]
        self._filter = "1h"
        self._filter_by_id = {}
        last_active = self.menu.get("Last Active:")
        if last_active is not None:
            for _lbl, _code in SENTINEL_FILTERS:
                it = rumps.MenuItem(_lbl, callback=self._on_filter)
                self._filter_by_id[id(it)] = _code
                last_active.add(it)
        self.filter_items = {lbl: last_active.get(lbl) for lbl, _ in SENTINEL_FILTERS} if last_active else {}
        self._sentinel_url = None
        self._window_proc = None
        self._mark_filter()
        self._fail_count = 0
        self._glyph_ready = None
        self._qg_up = False
        self._qg_healthy = False
        self._socket_count = None
        self._socket_error = None
        self._process_error = None
        self._splash_error = None
        self._duration_error = None
        self._blink = False
        self._icon_colors = None
        self._tooltip_applied = False
        self._update_status()
        self._start_timer()

    # ---------- model status (existing behavior) ----------

    def _is_model_ready(self):
        try:
            ok, _ = _get("http://127.0.0.1:8000/v1/models", timeout=5)
            return ok
        except Exception:
            return False

    def _log(self, message):
        print(time.strftime("%Y-%m-%dT%H:%M:%S ") + message, flush=True)

    # ---------- QuestionGate status ----------

    def _questiongate_health(self):
        try:
            ok, body = _get(QUESTIONGATE_API + "/health", timeout=2)
            health = json.loads(body)
            return ok, health.get("ok") is True
        except (OSError, ValueError, AttributeError) as error:
            self._log("QuestionGate health unavailable: %s" % error)
            return False, False

    def _qg_launchctl(self, action):
        """Run a launchctl action for the QuestionGate daemon service."""
        uid = os.getuid()
        if action == "load":
            subprocess.run(["launchctl", "load", QUESTIONGATE_PLIST], timeout=10)
        elif action == "bootout":
            subprocess.run(
                ["launchctl", "bootout", "gui/%d/%s" % (uid, QUESTIONGATE_SERVICE)],
                timeout=10,
            )

    # ---------- sentinel status ----------

    def _sentinel_state(self):
        """(healthy: bool, detail: str)"""
        # Prefer /api/state (has real counts).
        try:
            ok, body = _get(SENTINEL_API + "/api/state?filter=3d", timeout=2.5)
            if ok:
                j = json.loads(body)
                c = j.get("counts", {})
                self._sentinel_url = SENTINEL_API + "/"
                # Fetch anomaly count
                anomaly_count = 0
                try:
                    ok2, body2 = _get(SENTINEL_API + "/api/anomalies", timeout=1.5)
                    if ok2:
                        aj = json.loads(body2)
                        anomaly_count = aj.get("count", 0)
                except Exception:
                    pass
                self._anomaly_count = anomaly_count
                if not j.get("ok", True):
                    return True, "opencode offline"
                bits = []
                if c.get("busy"):
                    bits.append("%d working" % c["busy"])
                if c.get("waiting"):
                    bits.append("%d waiting" % c["waiting"])
                if c.get("erroring") or c.get("stuck"):
                    bits.append("%d problem%s" % (c.get("erroring", 0) + c.get("stuck", 0), "s" if c.get("erroring", 0) + c.get("stuck", 0) != 1 else ""))
                if anomaly_count:
                    bits.append("%d anomal%s" % (anomaly_count, "y" if anomaly_count == 1 else "ies"))
                return True, " · ".join(bits) if bits else "all quiet"
        except Exception:
            pass
        # Daemon up but state not ready yet?
        try:
            ok, body = _get(SENTINEL_API + "/api/health", timeout=1.5)
            if ok:
                self._sentinel_url = SENTINEL_API + "/"
                return True, "warming up…"
        except Exception:
            pass
        self._sentinel_url = None
        return False, "not running"

    def _ensure_daemon(self):
        """Spawn the sentinel daemon if it is not running. Returns url of the UI."""
        healthy, _ = self._sentinel_state()
        if healthy:
            return self._sentinel_url or SENTINEL_API + "/"
        if not os.path.exists(os.path.join(SENTINEL_ROOT, "daemon", "dist", "index.js")):
            rumps.alert(
                "OpenCode Sentinel",
                "The sentinel daemon is not built yet.\nRun: cd ~/code/oc-sentinel && npm install && npm run build"
            )
            return None
        try:
            logf = open(os.path.join(SENTINEL_ROOT, "state", "daemon.log"), "ab")
            subprocess.Popen(
                ["node", os.path.join(SENTINEL_ROOT, "daemon", "dist", "index.js")],
                cwd=SENTINEL_ROOT,
                stdout=logf,
                stderr=logf,
                start_new_session=True,
            )
        except Exception as e:
            rumps.alert("OpenCode Sentinel", "Could not start the daemon: %s" % e)
            return None
        for _ in range(20):
            time.sleep(0.5)
            healthy, _ = self._sentinel_state()
            if healthy:
                return self._sentinel_url or SENTINEL_API + "/"
        rumps.alert("OpenCode Sentinel", "The daemon did not come up. Check ~/code/oc-sentinel/state/daemon.log")
        return None

    def _mark_filter(self):
        for label, code in SENTINEL_FILTERS:
            it = self.filter_items.get(label)
            if it is not None:
                it.state = 1 if code == self._filter else 0

    # ---------- timers ----------

    def _start_timer(self):
        self.timer = rumps.Timer(self._update_status, 3)
        self.timer.start()
        self.blink_timer = rumps.Timer(self._blink_status, 0.75)
        self.blink_timer.start()

    def _blink_status(self, sender=None):
        self._blink = not self._blink
        self._render_icon()

    def _render_icon(self):
        model = "green" if self._glyph_ready else "red"
        questiongate = "green" if self._qg_healthy else "red"
        if self._socket_count is None:
            sockets = "gray"
        else:
            severity = _socket_severity(self._socket_count)
            sockets = {
                "normal": "green", "warning": "yellow", "very high": "red",
                "investigate": "red" if self._blink else "yellow",
            }[severity]
        colors = (model, questiongate, sockets)
        if colors == self._icon_colors:
            return
        self._icon_colors = colors
        # rumps only accepts image paths publicly; its status item uses this in-memory image.
        self._icon_nsimage = _health_icon(colors)
        if hasattr(self, "_nsapp"):
            self._nsapp.setStatusBarIcon()

    def _set_tooltip(self, text):
        if hasattr(self, "_nsapp") and hasattr(self._nsapp, "nsstatusitem"):
            button = self._nsapp.nsstatusitem.button()
            if button is not None:
                button.setToolTip_(text)
                if not self._tooltip_applied:
                    self._log("Health tooltip enabled")
                    self._tooltip_applied = True

    def _update_status(self, sender=None):
        try:
            ready = self._is_model_ready()
            if ready:
                self._fail_count = 0
                glyph_ready = True
            else:
                self._fail_count += 1
                if self._glyph_ready is None:
                    glyph_ready = False
                else:
                    glyph_ready = self._glyph_ready and self._fail_count < RED_AFTER_FAILS
                if self._fail_count <= RED_AFTER_FAILS:
                    self._log("model poll failed (%d consecutive; glyph stays %s)" % (
                        self._fail_count, "green" if glyph_ready else "red"))
            if glyph_ready != self._glyph_ready:
                self._log("glyph change: %s -> %s" % (
                    "green" if self._glyph_ready else "red/none",
                    "green" if glyph_ready else "red"))
            self._glyph_ready = glyph_ready
            self.model_item.title = "🧠 Model · %s" % ("ready" if glyph_ready else "unavailable")
            self.start_item.enabled = not glyph_ready
            self.stop_item.enabled = glyph_ready
            self.restart_item.enabled = glyph_ready

            # QuestionGate status
            qg_up, qg_healthy = self._questiongate_health()
            self._qg_up, self._qg_healthy = qg_up, qg_healthy
            self.qg_item.title = "🚧 QuestionGate · %s" % (
                "healthy" if qg_healthy else "unhealthy" if qg_up else "unavailable"
            )
            self.qg_start_item.enabled = not qg_up
            self.qg_stop_item.enabled = qg_up
            self.qg_restart_item.enabled = True

            listeners = None
            processes = None
            try:
                self._socket_count, listeners = _ecosystem_sockets()
                self._socket_error = None
                severity = _socket_severity(self._socket_count)
                self.socket_item.title = "🔌 Ecosystem sockets · %d (%s)" % (self._socket_count, severity)
            except (OSError, subprocess.SubprocessError, RuntimeError) as error:
                self._socket_count = None
                self.socket_item.title = "🔌 Ecosystem sockets · unavailable"
                if str(error) != self._socket_error:
                    self._log("Socket count unavailable: %s" % error)
                self._socket_error = str(error)
            if listeners is not None:
                try:
                    pids = {pid for port_pids in listeners.values() for pid in port_pids}
                    processes = _sample_processes(pids)
                    self._process_error = None
                except (OSError, subprocess.SubprocessError, RuntimeError) as error:
                    if str(error) != self._process_error:
                        self._log("Process stats unavailable: %s" % error)
                    self._process_error = str(error)

            splash = None
            duration = None
            if qg_up:
                try:
                    splash = _splash_stats()
                    self._splash_error = None
                except (OSError, ValueError, RuntimeError) as error:
                    if str(error) != self._splash_error:
                        self._log("Splash stats unavailable: %s" % error)
                    self._splash_error = str(error)
            if splash is not None:
                try:
                    duration = _request_duration(splash[2])
                    self._duration_error = None
                except (OSError, ValueError, RuntimeError) as error:
                    if str(error) != self._duration_error:
                        self._log("Request duration unavailable: %s" % error)
                    self._duration_error = str(error)
            self._render_icon()
            self._set_tooltip(_health_tooltip(
                glyph_ready, qg_up, qg_healthy, self._socket_count, listeners, processes, splash, duration
            ))

            healthy, detail = self._sentinel_state()
            self._sentinel_url = SENTINEL_API + "/" if healthy else None
            self.sentinel_item.title = ("🛰 Sentinel · " + detail) if detail else "🛰 Sentinel"
            self.open_item.enabled = True
        except Exception as e:
            print("Error updating status: " + str(e), flush=True)

    # ---------- model actions (existing behavior) ----------

    @rumps.clicked("▶ Start Model")
    def _start_model(self, sender=None):
        try:
            subprocess.run(["launchctl", "load", SPLASH_PLIST], timeout=10)
            self._update_status(sender)
        except Exception as e:
            print("Error starting model: " + str(e))

    @rumps.clicked("⏹ Stop Model")
    def _stop_model(self, sender=None):
        try:
            subprocess.run(
                ["launchctl", "bootout", "gui/" + str(os.getuid()) + "/com.incoai.splash"],
                timeout=10,
            )
            if self._is_model_ready():
                subprocess.run(["launchctl", "remove", "com.incoai.splash"], timeout=10)
            self._update_status(sender)
        except Exception as e:
            print("Error stopping model: " + str(e))

    @rumps.clicked("🔄 Restart")
    def _restart_model(self, sender=None):
        try:
            subprocess.run(
                ["launchctl", "bootout", "gui/" + str(os.getuid()) + "/com.incoai.splash"],
                timeout=10,
            )
            time.sleep(2)
            subprocess.run(["launchctl", "load", SPLASH_PLIST], timeout=10)
            self._update_status(sender)
        except Exception as e:
            print("Error restarting model: " + str(e))

    @rumps.clicked("🔀 Restart Router")
    def _restart_router(self, sender=None):
        try:
            subprocess.run(
                ["launchctl", "bootout", "gui/" + str(os.getuid()) + "/" + SPLASH_ROUTER_SERVICE],
                timeout=10,
            )
            time.sleep(1)
            subprocess.run(["launchctl", "load", SPLASH_ROUTER_PLIST], timeout=10)
            self._update_status(sender)
        except Exception as e:
            print("Error restarting router: " + str(e))

    @rumps.clicked("📋 Open Logs")
    def _open_logs(self, sender=None):
        try:
            subprocess.run(["open", "/tmp/splash-serve.log"], timeout=5)
        except Exception as e:
            print("Error opening logs: " + str(e))

    # ---------- QuestionGate actions ----------

    @rumps.clicked("▶ Start QuestionGate")
    def _start_questiongate(self, sender=None):
        try:
            self._qg_launchctl("load")
            self._update_status(sender)
        except Exception as e:
            print("Error starting QuestionGate: " + str(e))

    @rumps.clicked("⏹ Stop QuestionGate")
    def _stop_questiongate(self, sender=None):
        try:
            self._qg_launchctl("bootout")
            self._update_status(sender)
        except Exception as e:
            print("Error stopping QuestionGate: " + str(e))

    @rumps.clicked("🔄 Restart QuestionGate")
    def _restart_questiongate(self, sender=None):
        try:
            self._qg_launchctl("bootout")
            time.sleep(2)
            self._qg_launchctl("load")
            self._update_status(sender)
        except Exception as e:
            print("Error restarting QuestionGate: " + str(e))

    # ---------- sentinel actions ----------

    @rumps.clicked("Open Sentinel Window")
    def _open_sentinel(self, sender=None):
        url = self._ensure_daemon()
        if not url:
            return
        # one window at a time: refocus by re-spawning if already running
        if self._window_proc and self._window_proc.poll() is None:
            try:
                self._window_proc.terminate()
            except Exception:
                pass
        self._window_proc = subprocess.Popen(
            [PY315, SENTINEL_WINDOW, url + ("&" if "?" in url else "?") + "filter=" + self._filter],
            start_new_session=True,
        )

    @rumps.clicked("Open Reports")
    def _open_reports(self, sender=None):
        reports = os.path.join(SENTINEL_ROOT, "reports")
        if os.path.isdir(reports) and os.listdir(reports):
            subprocess.run(["open", reports])
        else:
            rumps.notification("OpenCode Sentinel", "No reports yet", "Nothing has failed — all quiet.")

    @rumps.clicked("View Anomalies")
    def _view_anomalies(self, sender=None):
        url = self._ensure_daemon()
        if not url:
            return
        # Open the anomalies view in the sentinel window
        anom_url = url.rstrip("/") + "/?view=anomalies"
        if self._window_proc and self._window_proc.poll() is None:
            try:
                self._window_proc.terminate()
            except Exception:
                pass
        self._window_proc = subprocess.Popen(
            [PY315, SENTINEL_WINDOW, anom_url],
            start_new_session=True,
        )

    @rumps.clicked("Quit Sentinel")
    def _quit_sentinel(self, sender=None):
        """Stop the window + daemon (not the Splash model)."""
        if self._window_proc:
            try:
                self._window_proc.terminate()
            except Exception:
                pass
        for pid in self._sentinel_pids():
            try:
                os.kill(pid, 15)
            except Exception:
                pass
        self._update_status()

    def _sentinel_pids(self):
        try:
            out = subprocess.check_output(
                ["pgrep", "-f", "oc-sentinel/daemon/dist/index.js"], text=True
            )
            return [int(x) for x in out.split() if x.strip()]
        except Exception:
            return []

    @rumps.clicked("❌ Quit")
    def _quit(self, sender=None):
        self._quit_sentinel(None)
        self.quit()

    # ---------- filter radios ----------

    def _on_filter(self, sender):
        code = self._filter_by_id.get(id(sender))
        if not code:
            return
        self._filter = code
        self._mark_filter()
        # Live-update an open window, else remember for next open.
        if self._window_proc and self._window_proc.poll() is None:
            base = self._sentinel_url or SENTINEL_API + "/"
            sep = "&" if "?" in base else "?"
            url = base + sep + "filter=" + code
            try:
                self._window_proc.terminate()
            except Exception:
                pass
            self._window_proc = subprocess.Popen(
                [PY315, SENTINEL_WINDOW, url], start_new_session=True
            )


    def _filter_submenu_items(self):
        return list(SENTINEL_FILTERS)


if __name__ == "__main__":
    print("Starting Splash menu bar app...")
    app = SplashController(
        "Splash Controller",
        menu=[
            "🧠 Model",
            "▶ Start Model",
            "⏹ Stop Model",
            "🔄 Restart",
            "🔀 Restart Router",
            "📋 Open Logs",
            "-",
            "🚧 QuestionGate",
            "▶ Start QuestionGate",
            "⏹ Stop QuestionGate",
            "🔄 Restart QuestionGate",
            "-",
            "🔌 Ecosystem sockets",
            "-",
            "🛰 Sentinel",
            "Open Sentinel Window",
            "Open Reports",
            "View Anomalies",
            rumps.MenuItem("Last Active:"),
            "Quit Sentinel",
            "-",
            "❌ Quit",
        ],
    )
    print("Splash menu bar app started")
    app.run()
