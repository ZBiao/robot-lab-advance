"""End-to-end checks of the local inbound bridge and real media responses."""
import http.client
import importlib.util
import json
from pathlib import Path
import queue
import threading
import unittest
from unittest import mock

SPEC = importlib.util.spec_from_file_location("robot_simulator_server", Path(__file__).resolve().parents[1] / "server.py")
server = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(server)


class FakeCamera:
    def __init__(self):
        self.started, self.frame, self.error = [], None, None

    def status(self):
        return {"ok": True, "state": "live" if self.started else "off", "message": ""}

    def start(self, scale, fps, format):
        if self.error:
            raise self.error
        self.started.append((scale, fps, format))
        return self.status()

    def stop(self, message="已关闭"):
        self.started.clear()
        return self.status()

    def wait_frame(self, after, timeout=3.0):
        return self.frame if self.frame and self.frame[0] > after else None


class FakeLink:
    """Stands in for board_link.BoardLink: records ssh commands and plays back canned results."""

    def __init__(self, result=None, error=None):
        self.current, self.calls, self.result, self.error = "192.0.2.7", [], result, error
        self.selected, self.inputs = [], []
        self.camera = FakeCamera()

    def run(self, host, remote, timeout=25, input=None):
        self.calls.append(remote)
        self.inputs.append(input)
        if self.error:
            raise self.error
        return self.result(remote) if callable(self.result) else self.result

    def select(self, host, password=None):
        if not server.board_link.valid_host(host):
            raise ValueError("bad host")
        if password == "wrong":
            raise server.board_link.AuthRequired("root@x 认证失败")
        self.selected.append((host, password))
        self.current = host
        return "Host is down" if host == "192.0.2.99" else None

    def listing(self):
        return {"current": self.current, "boards": [], "scanned_at": None}


def board(voiced="active", up=90, extra=""):
    """systemctl show blocks followed by the status command's system readings."""
    missing = {"pairingd", "vlmd"}
    services = "".join(f"Id={name}.service\nLoadState={'not-found' if name in missing else 'loaded'}\n"
                       f"ActiveState={voiced if name == 'voiced' else 'inactive' if name in missing or name == 'mediad' else 'active'}\n\n"
                       for name in server.BOARD_SERVICES)
    return (services + f"up={up}\nload=2.09\ncpu=6\nmem=41\n"
            f"temp=73500\n{extra}").encode()


def done(stdout, rc=0):
    return server.subprocess.CompletedProcess([], rc, stdout=stdout)


class AdbNetworkTests(unittest.TestCase):
    @mock.patch.object(server.subprocess, "run")
    def test_read_and_switch_network(self, run):
        device = done(b"List of devices attached\nABC\tdevice\n")
        run.side_effect = [device, done(b"\x1b[32menabled\x1b[0m\r\n")]
        self.assertEqual(server.adb_network({}), {"ok": True, "serial": "ABC", "enabled": True})
        prefix = ["adb", "-s", "ABC", "shell", "nmcli", "networking"]
        self.assertEqual(run.call_args.args[0], prefix)
        for enabled, command, state in [(False, "off", b"disabled"), (True, "on", b"enabled")]:
            run.reset_mock()
            run.side_effect = [device, done(b""), done(state)]
            result = server.adb_network({"serial": "ABC", "enabled": enabled})
            self.assertEqual(result["enabled"], enabled)
            self.assertEqual([c.args[0] for c in run.call_args_list], [["adb", "devices"], prefix+[command], prefix])

    @mock.patch.object(server.subprocess, "run")
    def test_no_network_write_for_changed_or_ambiguous_device(self, run):
        with self.assertRaises(ValueError):
            server.adb_network({"serial": "ABC", "enabled": "off"})
        run.assert_not_called()
        for rows in [b"", b"ABC\tunauthorized", b"DEF\tdevice", b"ABC\tdevice\nDEF\tdevice"]:
            run.reset_mock()
            run.return_value = done(rows)
            self.assertFalse(server.adb_network({"serial": "ABC", "enabled": False})["ok"])
            self.assertEqual(run.call_count, 1)


class TerminalTests(unittest.TestCase):
    @mock.patch.object(server, "open_ssh_terminal")
    def test_selected_host_only(self, launch):
        link = FakeLink()
        for host in (None, "192.0.2.9"):
            with self.assertRaises(ValueError):
                server.run_board_control(link, {"cmd": "ssh_terminal", "board_ip": host})
        launch.assert_not_called()
        payload = {"cmd": "ssh_terminal", "board_ip": link.current, "command": "ignored"}
        self.assertTrue(server.run_board_control(link, payload)["ok"])
        launch.assert_called_once_with(link.current)
        launch.side_effect = OSError("no display")
        self.assertIn("no display", server.run_board_control(link, payload)["error"])

    @mock.patch.object(server.shutil, "which", return_value="gnome-terminal")
    @mock.patch.object(server.subprocess, "run", return_value=done(b""))
    def test_desktop_terminal_commands(self, run, which):
        with self.assertRaises(ValueError):
            server.open_ssh_terminal("host; echo bad")
        run.assert_not_called()
        with mock.patch.object(server.sys, "platform", "linux"):
            server.open_ssh_terminal("192.0.2.7")
            self.assertEqual(run.call_args.args[0], ["gnome-terminal", "--window", "--", "ssh", "-t",
                                                      "-S", server.board_link.CONTROL_PATH, "root@192.0.2.7"])
        with mock.patch.object(server.sys, "platform", "darwin"):
            server.open_ssh_terminal("192.0.2.7")
            self.assertEqual(run.call_args.args[0][0], "osascript")
            self.assertTrue(run.call_args.args[0][-1].endswith("root@192.0.2.7"))
        with mock.patch.object(server.sys, "platform", "win32"), mock.patch.object(
                server.subprocess, "CREATE_NEW_CONSOLE", 16, create=True), mock.patch.object(
                server.subprocess, "Popen") as spawn:
            which.return_value = "ssh.exe"
            server.open_ssh_terminal("192.0.2.7")
            spawn.assert_called_once_with(["ssh.exe", "-t", "root@192.0.2.7"], creationflags=16)


class SlotTests(unittest.TestCase):
    def test_slot_switch_requires_current_host_and_explicit_confirmation(self):
        link = FakeLink(done(b""))
        for host, confirmed in [(None, True), ("192.0.2.9", True), (link.current, False), (link.current, 1)]:
            with self.assertRaises(ValueError):
                server.run_board_control(link, {"cmd": "switch_slot", "board_ip": host, "confirmed": confirmed})
        self.assertFalse(link.calls)
        request = {"cmd": "switch_slot", "board_ip": link.current, "confirmed": True}
        self.assertTrue(server.run_board_control(link, request)["ok"])
        self.assertEqual(link.calls, ["/usr/bin/updateEngine --misc=other && reboot"])
        link.result = done(b"", 255)
        self.assertIn("结果未知", server.run_board_control(link, request)["error"])
        self.assertEqual(len(link.calls), 2)
        with server.SLOT_LOCK:
            self.assertEqual(server.run_board_control(link, request)["http_status"], 409)
        self.assertEqual(len(link.calls), 2)


class BoardLinkTests(unittest.TestCase):
    def test_fallback_on_off_and_status(self):
        link = FakeLink(done(b'{"enabled":true}'))
        self.assertTrue(server.query_fallback(link)["enabled"])
        for enabled in (True, False):
            result = server.run_board_control(link, {"cmd": "fallback", "board_ip": link.current, "enabled": enabled})
            self.assertTrue(result["ok"])
        self.assertEqual(link.calls, ["robotctl fallback status --json", "robotctl fallback on", "robotctl fallback off"])
        link.result = done(b'{"enabled":"false"}')
        self.assertIsNone(server.query_fallback(link)["enabled"])
        link.calls.clear()
        for host, value in [(None, True), ("192.0.2.99", False), (link.current, 1), (link.current, "off")]:
            with self.assertRaises(ValueError):
                server.run_board_control(link, {"cmd": "fallback", "board_ip": host, "enabled": value})
        self.assertFalse(link.calls)

    def test_log_stream_recovers_when_shared_ssh_master_returns(self):
        host = "192.0.2.7"
        events = []
        link = server.board_link.BoardLink(events.append, initial=host)
        first = mock.Mock(stdout=iter(()))
        second = mock.Mock(stdout=iter(()))
        first.poll.return_value = 255
        second.poll.return_value = 0

        def recover_master():
            self.assertIsNone(link.proc)

        def pump(*args):
            if link.proc is second:
                link.generation += 1

        with (mock.patch.object(link, "ensure_master", side_effect=[
                  None, server.board_link.AuthRequired("需要密码"), None]) as ensure,
              mock.patch.object(link, "_master_ready", side_effect=[False, True]) as ready,
              mock.patch.object(server.board_link.subprocess, "Popen", side_effect=[first, second]),
              mock.patch.object(server.board_link.board_bridge, "pump", side_effect=pump),
              mock.patch.object(server.board_link.time, "sleep", side_effect=lambda _: recover_master())):
            link._bridge(0, host)

        self.assertIsNone(link.proc)
        self.assertEqual(ensure.call_count, 3)
        self.assertEqual(ready.call_count, 2)
        self.assertFalse(events[0]["board_online"])
        self.assertTrue(events[1]["auth_required"])


class ServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.logs = mock.patch.object(server.Handler, "log_message")
        cls.logs.start()
        cls.server = server.SimulatorServer(("127.0.0.1", 0), link=FakeLink(done(board())))
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.port = cls.server.server_address[1]

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=2)
        cls.logs.stop()

    def request(self, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)
        conn.request(method, path, body=body, headers=headers or {})
        response = conn.getresponse()
        result = response.status, dict(response.getheaders()), response.read()
        conn.close()
        return result

    def post(self, value, extra_headers=None):
        headers = {"Content-Type": "application/json", **(extra_headers or {})}
        return self.request("POST", "/api/events", json.dumps(value), headers)

    def test_running_slot_uses_root_partition_label_only(self):
        for label, slot in [(b"system_a\n", "A"), (b"system_b\r\n", "B"), (b"data", None),
                            (b"", None), (b"system_a\nsystem_b", None)]:
            link = FakeLink(done(label))
            with mock.patch.object(self.server, "link", link):
                code, _, body = self.request("GET", "/api/board/slot")
            self.assertEqual(code, 200)
            self.assertEqual(json.loads(body)["slot"], slot)
            self.assertEqual(link.calls, ['lsblk -no PARTLABEL "$(findmnt -no SOURCE /)"'])
        link = FakeLink(error=server.board_link.BoardError("offline"))
        self.assertIsNone(server.query_board_slot(link)["slot"])
        link.current = None
        self.assertIsNone(server.query_board_slot(link)["slot"])
        self.assertEqual(len(link.calls), 1)

    def test_heading_reads_encoder_before_target_or_journal(self):
        link = FakeLink(done(b'{"base":{"loc_pos":20,"age_ms":56,"error_flag":0,"state":1},'
                             b'"last_base_target":{"angle_deg":12}}'))
        with mock.patch.object(self.server, "link", link):
            status, _, body = self.request("GET", "/api/board/heading")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"board_ip": link.current, "angle_deg": 20,
                                           "source": "base", "moving": True})
        self.assertEqual(link.calls, ["robotctl robot action-status --json"])

    def test_heading_fallback_only_uses_global_doa_from_current_boot(self):
        for change in (dict(age_ms=1001), dict(error_flag=1), dict(loc_pos=0), dict(state=6)):
            base = dict(loc_pos=20, age_ms=1, error_flag=0, state=0)
            base.update(change)
            results = iter([done(json.dumps({"base": base}).encode()),
                            done(b"2026-11-27T11:59:11Z INFO voiced::robot: DOA base turn submitted "
                                 b"\x1b[3msrc_global_deg\x1b[0m=74.58 angle=78.0\n")])
            link = FakeLink(lambda _: next(results))
            self.assertEqual(server.query_board_heading(link),
                             {"board_ip": link.current, "angle_deg": 74.58, "source": "doa"})
            self.assertIn("journalctl -b -u voiced", link.calls[1])

    def test_heading_unavailable(self):
        link = FakeLink(done(b"", 1))
        self.assertIsNone(server.query_board_heading(link)["angle_deg"])
        link.current = None
        link.calls.clear()
        self.assertIsNone(server.query_board_heading(link)["angle_deg"])
        self.assertFalse(link.calls)

    def test_scan_failure_returns_an_actionable_json_error(self):
        with mock.patch.object(self.server.link, "scan", create=True,
                               side_effect=server.board_link.BoardError("请安装 iproute2")):
            status, _, body = self.request("GET", "/api/boards/scan")
        self.assertEqual(status, 503)
        self.assertEqual(json.loads(body), {"ok": False, "error": "请安装 iproute2"})

    def test_fixed_log_endpoint_rejects_writes_and_returns_auth_errors(self):
        def post(command, headers=None):
            return self.request('POST', '/api/board/log-stream',
                                json.dumps({'command': command, 'board_ip': self.server.link.current}),
                                {'Content-Type': 'application/json', **(headers or {})})
        for command in ('reboot', 'journalctl --rotate', 'journalctl | sh'):
            status, _, body = post(command)
            self.assertEqual(status, 400)
            self.assertFalse(json.loads(body)['ok'])
        status, _, _ = post('journalctl -f', {'Origin': 'https://example.com'})
        self.assertEqual(status, 403)
        with mock.patch.object(self.server.link, 'ensure_master', create=True,
                               side_effect=server.board_link.AuthRequired('需要主板密码')):
            status, _, body = post('journalctl -f')
        self.assertEqual(status, 401)
        self.assertEqual(json.loads(body)['error'], '需要主板密码')

    def test_health_does_not_claim_connected_hardware(self):
        status, _, body = self.request("GET", "/api/health")
        self.assertEqual(status, 200)
        data = json.loads(body)
        self.assertFalse(data["hardware_verified"])
        self.assertEqual(data["transport"], "local_http_sse")

    def test_repository_metadata_is_not_served(self):
        for path in ("/.git/config", "/%2egit/HEAD", "/.env", "/data/../.git/HEAD"):
            self.assertEqual(self.request("GET", path)[0], 403, path)

    def test_catalog_contains_only_current_expression_assets(self):
        status, _, body = self.request("GET", "/data/catalog.json")
        self.assertEqual(status, 200)
        catalog = json.loads(body)
        self.assertEqual([len(catalog[k]) for k in ("actions", "expressions", "states")], [21, 23, 16])
        self.assertEqual(sum(len(a["stages"]) for a in catalog["actions"]), 49)
        for face in catalog["expressions"] + catalog["states"]:
            for mode in ("full", "loop"):
                status, headers, _ = self.request("HEAD", face[mode])
                self.assertEqual(status, 200, face[mode])
                self.assertEqual(headers["Content-Type"], "video/mp4")

    def test_protocol_is_served_without_runtime_conversion(self):
        status, _, body = self.request("GET", "/data/ServoActionList.json")
        self.assertEqual(status, 200)
        self.assertEqual(body, server.PROTOCOL.read_bytes())

    def test_validation_rejects_invalid_events(self):
        events = [
            [], {}, {"type": "unknown", "source": "board"},
            {"type": "action", "source": "board", "action_id": "A22"},
            {"type": "action", "source": "board", "action_id": []},
            {"type": "action", "source": "board", "action_id": "A01", "angle": 5},
            {"type": "expression", "source": "injected", "expression_id": "F02", "mode": "random"},
            {"type": "expression", "source": "board", "expression_id": "F02", "mode": "loop", "action_id": "A03"},
            {"type": "expression", "source": "board", "expression_id": "D01", "mode": "loop", "action_id": "A01"},
            {"type": "state", "source": "cloud", "state_id": "T00"},
            {"type": "doa", "source": "board", "angle_deg": True, "frame": "world"},
            {"type": "doa", "source": "board", "angle_deg": float("nan"), "frame": "world"},
            {"type": "doa", "source": "board", "angle_deg": 360, "frame": "world"},
            {"type": "doa", "source": "board", "angle_deg": -1, "frame": "world"},
            {"type": "doa", "source": "board", "angle_deg": 50, "frame": "robot"},
            {"type": "stop", "source": "pc", "timestamp": "2026-10-29T10:00:00"},
        ]
        before = self.server.hub.seq
        for event in events:
            with self.subTest(event=event):
                status, _, _ = self.post(event)
                self.assertEqual(status, 400)
        self.assertEqual(self.server.hub.seq, before)

    def test_emotion_observation_validates_raw_labels_and_service(self):
        event = {"type": "emotion_observed", "source": "board", "service": "mediad", "label": "hope"}
        self.assertEqual(self.post(event)[0], 200)
        for patch in ({"label": ""}, {"label": []}, {"label": "x" * 65}, {"service": "robotd"}, {"service": []}):
            with self.subTest(patch=patch):
                self.assertEqual(self.post(dict(event, **patch))[0], 400)

    def test_action_submission_observation_validates_raw_labels_and_task_ids(self):
        event = {"type": "action_submitted", "source": "board", "service": "robotd", "label": "joy", "task_id": "8"}
        self.assertEqual(self.post(event)[0], 200)
        for patch in ({"label": ""}, {"label": " "}, {"label": []}, {"label": "x" * 65},
                      {"service": "voiced"}, {"service": []}, {"task_id": 8}, {"task_id": ""}):
            with self.subTest(patch=patch):
                self.assertEqual(self.post(dict(event, **patch))[0], 400)

    def test_board_log_accepts_known_service_provenance_and_rejects_other_names(self):
        event = {"type": "board_log", "source": "board", "service": "configd", "logger": "shared::module", "message": "ready"}
        self.assertEqual(self.post(event)[0], 200)
        for name in ("sshd", "tofd", [], None):
            with self.subTest(service=name):
                self.assertEqual(self.post(dict(event, service=name))[0], 400)

    def test_board_status_and_pose_from_bridge_are_accepted(self):
        for event in ({"type": "board_status", "source": "board", "services": {"voiced": "active"},
                       "turn_phase": "聆听", "people": 1, "cpu_temp_c": 73.5, "load_1m": 2.09, "cpu_pct": 6},
                      {"type": "pose", "source": "board", "joints": {"head_yaw": 12.5, "head_roll": -3}}):
            with self.subTest(event=event):
                self.assertEqual(self.post(event)[0], 200)
        for joints in ({}, {"neck": 1}, {"head_yaw": float("nan")}, {"head_yaw": "1"}, [1]):
            with self.subTest(joints=joints):
                self.assertEqual(self.post({"type": "pose", "source": "board", "joints": joints})[0], 400)

    def test_board_control_defaults_to_voiced_and_refuses_unknown_commands(self):
        link = FakeLink(done(board(voiced="inactive", up=5)))
        server.run_board_control(link, {"cmd": "stop"})
        self.assertEqual(link.calls[0], "systemctl stop voiced")
        for cmd in ({"cmd": "send_text", "text": "x"}, {"cmd": "switch_mode", "mode": "1"}, {"cmd": "stop; reboot"}):
            with self.subTest(cmd=cmd), self.assertRaises(ValueError):
                server.run_board_control(link, cmd)

    def test_listed_services_can_be_stopped_or_restarted(self):
        for name in server.BOARD_SERVICES:
            for cmd in ("stop", "restart"):
                with self.subTest(service=name, cmd=cmd):
                    link = FakeLink(done(board()))
                    result = server.run_board_control(link, {"cmd": cmd, "service": name, "board_ip": link.current})
                    expected = ("systemctl stop visiond && sleep 6 && systemctl start visiond"
                                if name == "visiond" and cmd == "restart" else f"systemctl {cmd} {name}")
                    self.assertEqual(link.calls[0], expected)
                    self.assertTrue(result["ok"])

    def test_service_controls_reject_other_units_injection_and_changed_board(self):
        for service in ("ssh", "tofd", "nfcd", "padd", "netpadd", "voiced; reboot", "../voiced", "voiced.service", [], None):
            link = FakeLink(done(board()))
            with self.subTest(service=service), self.assertRaises(ValueError):
                server.run_board_control(link, {"cmd": "stop", "service": service})
            self.assertEqual(link.calls, [])
        link = FakeLink(done(board()))
        with self.assertRaises(ValueError):
            server.run_board_control(link, {"cmd": "restart", "service": "robotd", "board_ip": "192.0.2.99"})
        self.assertEqual(link.calls, [])
        with self.assertRaises(ValueError):
            server.run_board_control(link, {"cmd": "start", "service": "robotd"})

    def test_failed_systemctl_returns_error_and_fresh_service_state(self):
        def result(remote):
            if remote == "systemctl restart taskd":
                return server.subprocess.CompletedProcess([], 1, b"", b"Job for taskd.service failed")
            return done(board())
        with mock.patch.object(self.server.link, "result", result):
            status, _, body = self.request("POST", "/api/board/control", json.dumps({"cmd": "restart", "service": "taskd"}),
                                           {"Content-Type": "application/json"})
        self.assertEqual(status, 502)
        data = json.loads(body)
        self.assertFalse(data["ok"])
        self.assertIn("taskd.service failed", data["error"])
        self.assertIn("taskd", data["services"])
        self.assertNotIn("http_status", data)

    def test_volume_only_attenuates_and_brightness_is_bounded(self):
        link = FakeLink(done(board(up=5, extra="vol=160\nbl=128 bl_max=255\n")))
        status = server.run_board_control(link, {"cmd": "volume", "percent": 50})  # calls[-1] is the status read
        self.assertIn("aw_dev_0_rx_volume 160;", link.calls[-2])
        self.assertIn("aw_dev_1_rx_volume 160", link.calls[-2])
        self.assertEqual((status["volume_raw"], status["volume_pct"], status["brightness_pct"]), (160, 50, 50))
        server.run_board_control(link, {"cmd": "volume", "percent": 100})
        self.assertIn("rx_volume 0;", link.calls[-2])  # 100 % is the normal level: never louder
        server.run_board_control(link, {"cmd": "brightness", "percent": 0})
        self.assertIn("* 5 / 100", link.calls[-2])  # floor so the screen never goes black
        for cmd in ("volume", "brightness"):
            for bad in (-1, 101, 50.5, "50", None, True):
                with self.subTest(cmd=cmd, percent=bad), self.assertRaises(ValueError):
                    server.run_board_control(link, {"cmd": cmd, "percent": bad})

    def test_fan_sets_pwm_duty_on_the_globbed_hwmon_node(self):
        link = FakeLink(done(board(extra="fan=191\n")))
        status = server.run_board_control(link, {"cmd": "fan", "percent": 50})
        self.assertIn("echo 127 > $f", link.calls[-2])
        self.assertIn("pwm-fan/hwmon/hwmon*/pwm1", link.calls[-2])
        self.assertEqual(status["fan_pct"], 25)  # boot level 64 reads back as 191: active-low
        server.run_board_control(link, {"cmd": "fan", "percent": 100})
        self.assertIn("echo 0 > $f", link.calls[-2])   # full speed
        server.run_board_control(link, {"cmd": "fan", "percent": 0})
        self.assertIn("echo 255 > $f", link.calls[-2])  # stopped
        with self.assertRaises(ValueError):
            server.run_board_control(link, {"cmd": "fan", "percent": 101})

    def test_action_test_runs_only_allowlisted_presets_and_returns_command_output(self):
        protocol = json.loads(server.PROTOCOL.read_text())["ServoActionList"]
        self.assertEqual(server.BOARD_ACTION_LABELS, {a["action"] for a in protocol})
        for label in server.BOARD_ACTION_LABELS:
            with self.subTest(label=label):
                link = FakeLink(server.subprocess.CompletedProcess([], 0, b"queued task 55\n", b""))
                result = server.run_board_control(link, {"cmd": "action", "label": label, "board_ip": link.current})
                self.assertEqual(link.calls, [f"robotctl robot action {label}"])
                self.assertTrue(result["ok"])
                self.assertEqual((result["stdout"], result["exit_code"]), ("queued task 55", 0))
                self.assertNotIn("board_online", result)
        for label in ("joy; reboot", "$(id)", "../joy", "awake", "idle", "", None, [], "unknown"):
            link = FakeLink()
            with self.subTest(label=label), self.assertRaises(ValueError):
                server.run_board_control(link, {"cmd": "action", "label": label, "board_ip": link.current})
            self.assertEqual(link.calls, [])
        for host in (None, "192.0.2.99"):
            link = FakeLink()
            with self.subTest(board_ip=host), self.assertRaises(ValueError):
                server.run_board_control(link, {"cmd": "action", "label": "joy", "board_ip": host})
            self.assertEqual(link.calls, [])

    def test_action_test_http_returns_busy_timeout_and_connection_failures_without_fake_events(self):
        post = lambda: self.request("POST", "/api/board/control",
                                   json.dumps({"cmd": "action", "label": "joy", "board_ip": self.server.link.current}),
                                   {"Content-Type": "application/json"})
        with mock.patch.object(self.server.link, "result", server.subprocess.CompletedProcess([], 1, b"", b"MCU action is busy")):
            status, _, body = post()
        self.assertEqual(status, 502)
        self.assertEqual(json.loads(body)["stderr"], "MCU action is busy")
        for error, expected in ((server.subprocess.TimeoutExpired("ssh", 25), 504),
                                (server.board_link.BoardError("Host is down"), 502),
                                (server.board_link.AuthRequired("需要认证"), 401)):
            with self.subTest(error=error), mock.patch.object(self.server.link, "error", error):
                status, _, body = post()
            self.assertEqual(status, expected)
            self.assertFalse(json.loads(body)["ok"])
        with mock.patch.object(self.server.link, "result", done(b"queued")), mock.patch.object(self.server.hub, "publish") as publish:
            status, _, body = post()
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["command"], "robotctl robot action joy")
        publish.assert_not_called()

    def test_base_test_formats_both_directions_and_validates_every_parameter_before_ssh(self):
        for angle, speed, direction, command in (
            (100, 200, 0, "robotctl robot base-rotate 100 --speed 200"),
            (100, 200, 1, "robotctl robot base-rotate 100 --speed 200 --reverse"),
            (45.5, 0, 0, "robotctl robot base-rotate 45.5 --speed 0"),
            (360, 300, 1, "robotctl robot base-rotate 360 --speed 300 --reverse"),
        ):
            link = FakeLink(done(b"accepted"))
            result = server.run_board_control(link, {"cmd": "base_rotate", "angle": angle, "speed": speed,
                                                     "direction": direction, "board_ip": link.current})
            self.assertEqual(link.calls, [command]); self.assertTrue(result["ok"])
            self.assertEqual(result["command"], command)
        invalid = [("angle", x) for x in (None, "100; reboot", -1, 361, float("nan"), float("inf"), True, 10**1000)]
        invalid += [("speed", x) for x in (None, "200", -1, 301, 1.5, False)]
        invalid += [("direction", x) for x in (None, "1", -1, 2, 1.0, True)]
        invalid += [("board_ip", x) for x in (None, "192.0.2.99")]
        for key, value in invalid:
            link = FakeLink()
            payload = {"cmd": "base_rotate", "angle": 100, "speed": 200, "direction": 0, "board_ip": link.current, key: value}
            with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                server.run_board_control(link, payload)
            self.assertEqual(link.calls, [])

    def test_base_test_http_returns_cli_output_and_failure_without_publishing_simulated_pose(self):
        post = lambda: self.request("POST", "/api/board/control",
                                   json.dumps({"cmd": "base_rotate", "angle": 100, "speed": 200, "direction": 1,
                                               "board_ip": self.server.link.current}), {"Content-Type": "application/json"})
        with mock.patch.object(self.server.link, "result", done(b"accepted")), mock.patch.object(self.server.hub, "publish") as publish:
            status, _, body = post()
        self.assertEqual(status, 200); self.assertEqual(json.loads(body)["stdout"], "accepted")
        self.assertEqual(json.loads(body)["command"], "robotctl robot base-rotate 100 --speed 200 --reverse")
        publish.assert_not_called()
        with mock.patch.object(self.server.link, "result", server.subprocess.CompletedProcess([], 1, b"", b"MCU is not ready")):
            status, _, body = post()
        self.assertEqual(status, 502); self.assertEqual(json.loads(body)["stderr"], "MCU is not ready")
        self.assertIn("基座命令失败", json.loads(body)["error"])

    def test_arbitrary_servo_commands_are_refused(self):
        with self.assertRaises(ValueError):
            server.run_board_control(FakeLink(), {"cmd": "reset_pose"})

    def test_board_control_timeout_returns_error_reply(self):
        self.server.link.error = server.subprocess.TimeoutExpired("ssh", 25)
        try:
            status, _, body = self.request("POST", "/api/board/control", json.dumps({"cmd": "start"}),
                                           {"Content-Type": "application/json"})
        finally:
            self.server.link.error = None
        self.assertEqual(status, 504)
        data = json.loads(body)
        self.assertFalse(data["ok"])
        self.assertIn("超时", data["error"])

    def test_status_reads_each_service_and_reports_auth_and_offline(self):
        status = server.query_board_status(FakeLink(done(board(voiced="inactive", up=412), rc=3)))
        self.assertTrue(status["board_online"])
        self.assertEqual(len(status["services"]), 14)
        for name in ("robotd", "visiond", "waked", "translated", "configd", "taskd", "meetingd", "btd", "updaterd", "localviewd"):
            self.assertEqual(status["services"][name], "active")
        for name in ("voiced", "mediad"):
            self.assertEqual(status["services"][name], "inactive")
        for name in ("pairingd", "vlmd"):
            self.assertEqual(status["services"][name], "not-found")
        self.assertFalse(status["voice_active"])
        self.assertEqual(status["uptime_s"], 412)
        self.assertEqual((status["cpu_temp_c"], status["load_1m"], status["cpu_pct"]), (73.5, 2.09, 6))
        self.assertEqual(status["mem_pct"], 41)
        self.assertNotIn("volume_pct", status)  # a missing figure is left out, not misread
        auth = server.query_board_status(FakeLink(error=server.board_link.AuthRequired("denied")))
        self.assertTrue(auth["auth_required"])
        offline = server.query_board_status(FakeLink(error=server.board_link.BoardError("Host is down")))
        self.assertFalse(offline["board_online"])
        self.assertEqual(offline["board_error"], "Host is down")

    def test_select_switches_board_or_asks_for_a_password(self):
        post = lambda body: self.request("POST", "/api/board/select", json.dumps(body), {"Content-Type": "application/json"})
        status, _, body = post({"host": "192.0.2.8"})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["board"]["current"], "192.0.2.8")
        status, _, body = post({"host": "192.0.2.9", "password": "wrong"})
        self.assertEqual(status, 401)
        self.assertTrue(json.loads(body)["auth_required"])
        self.assertEqual(self.server.link.current, "192.0.2.8")
        status, _, body = post({"host": "192.0.2.99"})
        self.assertEqual((status, json.loads(body)["board_online"], json.loads(body)["board_error"]), (200, False, "Host is down"))
        for bad in ({"host": "-oProxyCommand=x"}, {"host": "192.0.2.9", "password": ""}, {"host": "a b"}):
            with self.subTest(bad=bad):
                self.assertEqual(post(bad)[0], 400)

    def test_camera_window_opens_streams_raw_frames_and_closes(self):
        camera = self.server.link.camera
        post = lambda body: self.request("POST", "/api/camera", json.dumps(body), {"Content-Type": "application/json"})
        status, _, body = post({"cmd": "start", "scale": 2, "fps": 4, "format": "nv12"})
        self.assertEqual((status, json.loads(body)["state"]), (200, "live"))
        self.assertEqual(camera.started, [(2, 4.0, "nv12")])
        self.assertEqual(post({"cmd": "start"})[0], 200)
        self.assertEqual(camera.started[-1], (1, 4.0, "nv12"))
        self.assertEqual(self.request("GET", "/api/camera/frame?after=0")[0], 204)
        camera.frame = (3, 4, 2, bytes(12), "nv12")
        status, headers, body = self.request("GET", "/api/camera/frame?after=0")
        self.assertEqual((status, headers["X-Frame-Seq"], headers["X-Frame-Width"], headers["X-Frame-Height"], len(body)),
                         (200, "3", "4", "2", 12))
        self.assertEqual((headers["Content-Type"], headers["X-Frame-Format"]), ("application/octet-stream", "nv12"))
        self.assertEqual(self.request("GET", "/api/camera/frame?after=3")[0], 204)
        self.assertEqual(self.request("GET", "/api/camera/frame?after=x")[0], 400)
        self.assertEqual(json.loads(post({"cmd": "stop"})[2])["state"], "off")
        for bad in ({"cmd": "start", "scale": 3}, {"cmd": "start", "fps": 31}, {"cmd": "start", "fps": 0}, {"cmd": "reboot"}, {"cmd": "start", "scale": True}, {"cmd": "start", "format": "h264"}):
            with self.subTest(bad=bad):
                self.assertEqual(post(bad)[0], 400)
        camera.error = server.board_link.BoardError("Host is down")
        status, _, body = post({"cmd": "start"})
        self.assertEqual((status, json.loads(body)["error"]), (502, "Host is down"))
        camera.error = server.board_link.AuthRequired("root@x 认证失败")
        self.assertEqual(post({"cmd": "start"})[0], 401)
        camera.error, camera.frame = None, None

    def test_camera_jpeg_response_and_legacy_default_rate(self):
        self.assertEqual(self.request("POST", "/api/camera", json.dumps({"cmd": "start", "format": "nv12"}),
                                      {"Content-Type": "application/json"})[0], 200)
        self.assertEqual(self.server.link.camera.started[-1], (1, 4.0, "nv12"))
        jpeg = b"\xff\xd8opaque encoded data\xff\xd9"
        self.server.link.camera.frame = (5, 1920, 1080, jpeg, "jpeg")
        status, headers, body = self.request("GET", "/api/camera/frame?after=0")
        self.assertEqual(status, 200)
        self.assertEqual((headers["Content-Type"], headers["X-Frame-Format"]), ("image/jpeg", "jpeg"))
        self.assertEqual(body, jpeg)
        self.server.link.camera.stop()
        self.server.link.camera.frame = None

    def test_board_expression_may_play_once(self):
        self.assertEqual(self.post({"type": "expression", "source": "board", "expression_id": "F02", "mode": "once",
                                    "emotion": "joy"})[0], 200)
        self.assertEqual(self.post({"type": "expression", "source": "board", "expression_id": "F02", "mode": "twice"})[0], 400)

    def test_local_origin_guard_and_size_bound(self):
        self.assertEqual(self.post({"type": "reset", "source": "injected"}, {"Origin": "https://outside.example"})[0], 403)
        self.assertEqual(self.request("GET", "/api/health", headers={"Host": "outside.example"})[0], 403)
        self.assertEqual(self.request("POST", "/api/events", b"{}", {"Content-Type": "text/plain"})[0], 415)
        # The server rejects an oversized declared body before reading it.
        self.assertEqual(self.request("POST", "/api/events", b"", {"Content-Type": "application/json", "Content-Length": str(server.MAX_BODY + 1)})[0], 413)

    def test_path_traversal_is_blocked(self):
        for path in ["/../AGENTS.md", "/%2E%2E/AGENTS.md", "/media/../%E5%B1%95%E7%A4%BA.html", "/media/%2e%2e/%2e%2e/AGENTS.md", "/%00"]:
            with self.subTest(path=path):
                self.assertIn(self.request("GET", path)[0], (400, 403))

    def test_media_range_supports_seeking(self):
        catalog = json.loads((server.ROOT / "data/catalog.json").read_text())
        path = catalog["expressions"][0]["full"]
        status, _, full = self.request("GET", path)
        self.assertEqual(status, 200)
        status, headers, body = self.request("GET", path, headers={"Range": "bytes=10-31"})
        self.assertEqual((status, body), (206, full[10:32]))
        self.assertEqual(headers["Content-Range"], f"bytes 10-31/{len(full)}")
        status, _, body = self.request("GET", path, headers={"Range": "bytes=-20"})
        self.assertEqual((status, body), (206, full[-20:]))
        for value in [f"bytes={len(full)}-", "bytes=20-10", "bytes=-0", "bytes=0-1,5-6"]:
            self.assertEqual(self.request("GET", path, headers={"Range": value})[0], 416)

    def test_sse_fanout_matches_posted_event_and_order(self):
        connections = [http.client.HTTPConnection("127.0.0.1", self.port, timeout=3) for _ in range(2)]
        responses = []
        try:
            for conn in connections:
                conn.request("GET", "/api/events")
                response = conn.getresponse()
                self.assertEqual(response.status, 200)
                self.assertEqual(response.readline(), b"event: ready\n")
                response.readline()
                self.assertEqual(response.readline(), b"\n")
                responses.append(response)
            for angle in (0, 90):
                status, _, body = self.post({"type": "doa", "source": "board", "angle_deg": angle, "frame": "world"})
                self.assertEqual(status, 200)
                sent = json.loads(body)["event"]
                for response in responses:
                    self.assertEqual(response.readline().decode(), f"id: {sent['seq']}\n")
                    received = json.loads(response.readline().decode().removeprefix("data: "))
                    self.assertEqual(received, sent)
                    self.assertEqual(response.readline(), b"\n")
        finally:
            for response in responses:
                response.close()
            for conn in connections:
                conn.close()

    def test_slow_subscriber_gets_explicit_gap_instead_of_silent_loss(self):
        hub = server.EventHub(queue_size=1)
        channel = hub.subscribe()
        hub.publish({"type": "stop", "source": "injected"})
        hub.publish({"type": "reset", "source": "injected"})
        self.assertIsNone(channel.get_nowait())
        self.assertEqual(hub.health()["dropped_clients"], 1)
        self.assertEqual(hub.health()["subscribers"], 0)
        with self.assertRaises(queue.Empty):
            channel.get_nowait()


if __name__ == "__main__":
    unittest.main()
