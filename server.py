#!/usr/bin/env python3
"""Robot Lab server: assets, the event hub, and the link to the selected RK3576 board.

Run: python3 server.py --port 8769 [--board-ip 192.168.0.7]
POST /api/events accepts one documented event. GET /api/events is SSE.
GET /api/boards[/scan] lists (or finds) boards; POST /api/board/select switches, with an optional
password when key auth is refused. Board writes: stop/restart of listed Robot daemons, start of voiced, the
backlight, the fan's PWM duty, the amplifier's attenuation, and — only while the camera window is open —
a read of the ISP's self path beside visiond (read-only). The action test explicitly runs one
allowlisted preset via `robotctl robot action <label>` or an explicitly entered base rotation
via `robotctl robot base-rotate <angle> --speed <speed> [--reverse]` on the selected board.
POST /api/camera {"cmd":"start"|"stop"} opens or closes it; GET /api/camera/frame?after=N long-polls
for the next JPEG (or legacy NV12) frame; Content-Type / X-Frame-Format identify
the encoding, with dimensions in X-Frame-Width / X-Frame-Height.
The source label is supplied by the producer, not proof of a board connection.
"""
import argparse
import datetime as dt
import json
import math
import mimetypes
from pathlib import Path
import queue
import re
import shlex
import shutil
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlsplit

ROOT = Path(__file__).resolve().parent
sys.path[:0] = [str(ROOT), str(ROOT / "scripts")]
import board_link  # noqa: E402
import log_stream  # noqa: E402
import board_agent  # noqa: E402
MEDIA = ROOT / "media"
PROTOCOL = ROOT / "data" / "ServoActionList.json"
MAX_BODY = 1024 * 1024
BOARD_SERVICES = board_agent.SERVICES
import board_bridge  # noqa: E402  (scripts/ is on the path above)
BOARD_ACTION_LABELS = frozenset(board_bridge.EMOTION_FACES)
# Both amplifier instances (5-0034, 5-0037) carry the same setting.
VOLUME_SET = "amixer -q -c 0 cset name=aw_dev_0_rx_volume {raw}; amixer -q -c 0 cset name=aw_dev_1_rx_volume {raw}"
# The pwm-fan's hwmon index (hwmon6 on .8) depends on probe order, so it is globbed. pwm1 is
# inverted on this board (pwm-active-low): see board_bridge.fan_pwm.
FAN_PWM = "/sys/devices/platform/pwm-fan/hwmon/hwmon*/pwm1"
FAN_SET = f"f=$(ls {FAN_PWM} 2>/dev/null | head -1); [ -n \"$f\" ] && echo {{pwm}} > $f"
# One `key=value` per line, so a missing figure never shifts the others.
STATUS = (shlex.join(board_agent.SERVICE_STATUS_COMMAND) + "; "
          "echo up=$(cut -d. -f1 /proc/uptime); echo load=$(cut -d' ' -f1 /proc/loadavg); "
          # CPU busy share over 0.5 s, all cores: /proc/stat's cpu line twice; idle + iowait are idle.
          # (STATUS goes through str.format, hence the doubled braces.)
          "echo cpu=$({{ head -1 /proc/stat; sleep 0.5; head -1 /proc/stat; }} | awk '{{t=0; for (i = 2; i <= 9; i++) t += $i; "
          "d = $5 + $6; if (NR == 1) {{ t0 = t; d0 = d }} else if (t > t0) printf \"%d\", 100 * (1 - (d - d0) / (t - t0)) + 0.5 }}'); "
          "echo mem=$(awk '/^MemTotal:/ {{t = $2}} /^MemAvailable:/ {{a = $2}} END {{if (t) printf \"%d\", 100 * (t - a) / t + 0.5}}' /proc/meminfo); "
          "echo temp=$(cat /sys/class/thermal/thermal_zone*/temp 2>/dev/null | sort -n | tail -1); "
          "echo vol=$(amixer -c 0 cget name=aw_dev_0_rx_volume | sed -n 's/.*: values=//p'); "
          "b=$(ls -d /sys/class/backlight/* | head -1); echo bl=$(cat $b/brightness) bl_max=$(cat $b/max_brightness); "
          f"echo fan=$(cat {FAN_PWM} 2>/dev/null | head -1)")
BRIGHTNESS_SET = "b=$(ls -d /sys/class/backlight/* | head -1); echo $(( $(cat $b/max_brightness) * {percent} / 100 )) > $b/brightness"
POSE_AXES = {"head_yaw", "head_pitch_down", "head_roll", "arm_l_out", "arm_l_forward", "arm_r_out", "arm_r_forward"}
SOURCES = {"injected", "replay", "board", "cloud", "pc"}
COMMON = {"type", "source", "timestamp", "emotion", "turn_id", "detail"}
FIELDS = {
    "action": {"action_id"}, "expression": {"expression_id", "mode"},
    "state": {"state_id"}, "doa": {"angle_deg", "frame"},
    "reset": set(), "stop": set(),
    "caption": {"kind", "text"},
    "board_status": set(),
    "board_log": {"message"},
    "pose": {"joints"},
    "faces": {"faces"},
    "metric": {"turn_id", "metrics"},
    "action_submitted": {"label", "service"},
    "emotion_observed": {"label", "service"},
    "doa_observed": {"src_global_deg"},
}
METRIC_KEYS = {"e2e_ms", "end_ms", "server_first_ms", "play_ms", "intent_ms", "reply_s", "doa_ms"}
OPTIONAL_FIELDS = {
    "caption": {"is_final", "action_id"},
    "expression": {"action_id"},
    "board_status": {
        "board_online", "board_ip", "services", "voice_active", "uptime_s", "turn_phase",
        "cpu_temp_c", "cpu_pct", "mem_pct", "npu_pct", "cpu_mhz", "cpu_mhz_full", "load_1m", "people", "service_cpu",
        "auth_required", "board_error", "volume_raw", "volume_pct", "brightness_pct", "fan_pct",
    },
    "board_log": {"level", "logger", "service"},
    "metric": {"note", "woken"},
    "action_submitted": {"task_id", "action_id"},
}


def validate_event(event):
    if not isinstance(event, dict):
        raise ValueError("Event must be a JSON object")
    kind = event.get("type")
    if not isinstance(kind, str) or kind not in FIELDS:
        raise ValueError("Unsupported event type")
    source = event.get("source")
    if not isinstance(source, str) or source not in SOURCES:
        raise ValueError("source must be injected, replay, board, cloud, or pc")
    allowed = COMMON | FIELDS[kind] | OPTIONAL_FIELDS.get(kind, set())
    if set(event) - allowed:
        raise ValueError("Unknown event fields")
    if FIELDS[kind] - set(event):
        raise ValueError("Missing event fields")
    if "timestamp" in event:
        value = event["timestamp"]
        if not isinstance(value, str) or len(value) > 64:
            raise ValueError("timestamp must be an ISO 8601 string with a timezone")
        try:
            stamp = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
            if stamp.tzinfo is None:
                raise ValueError()
        except ValueError:
            raise ValueError("timestamp must be an ISO 8601 string with a timezone") from None
    if kind == "action" and event["action_id"] not in {f"A{i:02}" for i in range(1, 22)}:
        raise ValueError("Unknown action_id")
    if kind == "expression":
        if event["expression_id"] not in {f"F{i:02}" for i in range(1, 22)} | {"D01", "D02"}:
            raise ValueError("Unknown expression_id")
        if event["mode"] not in ("full", "loop", "once"):
            raise ValueError("mode must be full, loop or once")
        if "action_id" in event and (not event["expression_id"].startswith("F")
                                     or event["action_id"] != "A" + event["expression_id"][1:]):
            raise ValueError("action_id must be the expression's paired action")
    if kind == "state" and event["state_id"] not in {f"R{i:02}" for i in range(8)} | {f"T{i:02}" for i in range(1, 9)}:
        raise ValueError("Unknown state_id")
    if kind == "doa_observed":
        angle = event["src_global_deg"]
        if type(angle) not in (int, float) or not math.isfinite(angle) or not 0 <= angle <= 360:
            raise ValueError("src_global_deg must be finite and in [0, 360]")
    if kind == "doa":
        angle = event["angle_deg"]
        if type(angle) not in (int, float) or not math.isfinite(angle) or not 0 <= angle < 360:
            raise ValueError("angle_deg must be finite and in [0, 360)")
        if event["frame"] != "world":
            raise ValueError("frame must be world; adapt board coordinates before publishing")
    if kind == "metric":
        metrics = event["metrics"]
        if not isinstance(event["turn_id"], str) or not 0 < len(event["turn_id"]) <= 32:
            raise ValueError("turn_id must be a short string")
        if not isinstance(metrics, dict) or set(metrics) - METRIC_KEYS:
            raise ValueError("metrics must use known keys")
        if any(type(v) not in (int, float) or not math.isfinite(v) for v in metrics.values()):
            raise ValueError("metric values must be finite numbers")
        if "note" in event and (not isinstance(event["note"], str) or len(event["note"]) > 60):
            raise ValueError("note must be a short string")
        if "woken" in event and not isinstance(event["woken"], bool):
            raise ValueError("woken must be a boolean")
    if kind == "faces":
        validate_faces(event["faces"])
    if kind in ("action_submitted", "emotion_observed"):
        if not isinstance(event["label"], str) or not event["label"].strip() or len(event["label"]) > 64:
            raise ValueError("label must be a nonempty string up to 64 characters")
        services = ("mediad",) if kind == "emotion_observed" else ("robotd", "mediad")
        if event["service"] not in services:
            raise ValueError("Unsupported label observation service")
    if kind == "action_submitted":
        if "task_id" in event and (not isinstance(event["task_id"], str) or not 0 < len(event["task_id"]) <= 64):
            raise ValueError("task_id must be a short string")
        if "action_id" in event and event["action_id"] not in {f"A{i:02}" for i in range(1, 22)}:
            raise ValueError("Unknown action_id")
    if kind == "board_log" and "service" in event:
        if not isinstance(event["service"], str) or event["service"] not in BOARD_SERVICES:
            raise ValueError("service must be a listed Robot daemon")
    if kind == "pose":
        joints = event["joints"]
        if not isinstance(joints, dict) or not joints or set(joints) - POSE_AXES:
            raise ValueError("joints must map known axes to angles")
        if any(type(v) not in (int, float) or not math.isfinite(v) for v in joints.values()):
            raise ValueError("joint angles must be finite numbers")
    return dict(event)


class EventHub:
    def __init__(self, queue_size=256):
        self.lock = threading.Lock()
        self.clients = set()
        self.seq = 0
        self.queue_size = queue_size
        self.dropped_clients = 0
        self.last_event_at = None

    def subscribe(self):
        channel = queue.Queue(maxsize=self.queue_size)
        with self.lock:
            self.clients.add(channel)
        return channel

    def unsubscribe(self, channel):
        with self.lock:
            self.clients.discard(channel)

    def publish(self, event):
        with self.lock:
            self.seq += 1
            event = dict(event, seq=self.seq,
                         received_at=dt.datetime.now(dt.timezone.utc).isoformat())
            self.last_event_at = event["received_at"]
            for channel in tuple(self.clients):
                try:
                    channel.put_nowait(event)
                except queue.Full:
                    self.clients.discard(channel)
                    self.dropped_clients += 1
                    # Never silently continue after losing control events.
                    while not channel.empty():
                        try:
                            channel.get_nowait()
                        except queue.Empty:
                            break
                    channel.put_nowait(None)
            return event

    def health(self):
        with self.lock:
            return {"ok": True, "transport": "local_http_sse", "hardware_verified": False,
                    "subscribers": len(self.clients), "event_count": self.seq,
                    "last_event_at": self.last_event_at, "dropped_clients": self.dropped_clients}


class SimulatorServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address, root=ROOT, media=MEDIA, protocol=PROTOCOL, link=None):
        self.root, self.media, self.protocol = Path(root).resolve(), Path(media).resolve(), Path(protocol).resolve()
        self.hub = EventHub()
        self.link = link
        super().__init__(address, Handler)


def validate_faces(faces) -> None:
    if not isinstance(faces, list) or len(faces) > 32:
        raise ValueError("faces must be a short list")

    def fractions(values, count) -> bool:
        return (isinstance(values, list) and len(values) == count
                and all(type(v) in (int, float) and math.isfinite(v) for v in values))

    for face in faces:
        if not isinstance(face, dict) or set(face) - {"id", "name", "talking", "bbox", "landmarks"}:
            raise ValueError("a face uses known keys")
        if "bbox" in face and not fractions(face["bbox"], 4):
            raise ValueError("bbox must be four numbers")
        points = face.get("landmarks", [])
        if not isinstance(points, list) or len(points) > 98 or not all(fractions(p, 2) for p in points):
            raise ValueError("landmarks must be up to 98 number pairs")


def query_board_heading(link):
    """Read an initial pose without replaying any board commands."""
    host = link.current
    missing = {"board_ip": host, "angle_deg": None, "source": None}
    if not host:
        return missing
    try:
        result = link.run(host, "robotctl robot action-status --json", timeout=4)
        if result.returncode == 0:
            try:
                status = json.loads(result.stdout)
            except ValueError:
                status = None
            base = status.get("base") if isinstance(status, dict) else None
            if isinstance(base, dict):
                pos, age = base.get("loc_pos"), base.get("age_ms")
                if (type(pos) in (int, float) and 1 <= pos <= 360
                        and type(age) in (int, float) and 0 <= age <= 1000
                        and base.get("error_flag") == 0 and base.get("state") in (0, 1, 2)):
                    return {"board_ip": host, "angle_deg": pos, "source": "base",
                            "moving": base["state"] == 1 or status.get("base_moving") is True}
        if link.current != host:
            return missing
        result = link.run(host, "journalctl -b -u voiced --no-pager -o cat -r -n 1 "
                                "-g 'DOA base turn submitted'", timeout=4)
        if result.returncode == 0:
            record = board_agent.parse_tracing(result.stdout.decode("utf-8", errors="replace"))
            if record and record["msg"] == "DOA base turn submitted":
                angle = float(record["fields"].get("src_global_deg", "nan"))
                if 0 <= angle <= 360:
                    return {"board_ip": host, "angle_deg": angle, "source": "doa"}
    except (board_link.BoardError, OSError, subprocess.TimeoutExpired, ValueError):
        pass
    return missing


def query_board_status(link):
    host = link.current
    if not host:
        return {"ok": True, "board_online": False, "board_ip": "", "services": {}, "voice_active": False}
    try:
        # systemctl show distinguishes uninstalled units from stopped services.
        done = link.run(host, STATUS.format(services=" ".join(BOARD_SERVICES)), timeout=4)
        kv = dict(pair.split("=", 1) for pair in done.stdout.decode("utf-8", errors="replace").split() if "=" in pair)
        if "up" not in kv:
            raise board_link.BoardError("unexpected status output")
        services = board_agent.parse_service_states(done.stdout.decode("utf-8", errors="replace"))
        status = {"ok": True, "board_online": True, "board_ip": host, "services": services,
                  "voice_active": services["voiced"] == "active", "uptime_s": int(kv["up"])}
        if kv.get("temp", "").isdigit():
            status["cpu_temp_c"] = round(int(kv["temp"]) / 1000, 1)
        if kv.get("cpu", "").isdigit():
            status["cpu_pct"] = min(100, int(kv["cpu"]))
        if kv.get("mem", "").isdigit():
            status["mem_pct"] = min(100, int(kv["mem"]))
        try:
            status["load_1m"] = float(kv["load"])
        except (KeyError, ValueError):
            pass
        if kv.get("vol", "").isdigit():
            status["volume_raw"] = int(kv["vol"])
            status["volume_pct"] = board_bridge.volume_percent(int(kv["vol"]))
        if kv.get("fan", "").isdigit():
            status["fan_pct"] = board_bridge.fan_percent(int(kv["fan"]))
        if kv.get("bl", "").isdigit() and kv.get("bl_max", "").isdigit():
            status["brightness_pct"] = board_bridge.brightness_percent(int(kv["bl"]), int(kv["bl_max"]))
        return status
    except board_link.AuthRequired as exc:
        return {"ok": True, "board_online": True, "board_ip": host, "services": {}, "voice_active": False,
                "auth_required": True, "board_error": str(exc)}
    except (board_link.BoardError, subprocess.TimeoutExpired, ValueError) as exc:
        return {"ok": True, "board_online": False, "board_ip": host, "services": {}, "voice_active": False,
                "board_error": str(exc)[:200]}


def query_board_slot(link):
    host = link.current
    result = {"board_ip": host, "slot": None, "partlabel": None}
    if not host:
        return result
    try:
        done = link.run(host, 'lsblk -no PARTLABEL "$(findmnt -no SOURCE /)"', timeout=5)
        if done.returncode == 0:
            label = done.stdout.decode("utf-8", errors="replace").strip()
            if label and len(label) <= 72 and label.isprintable():
                result["partlabel"] = label
                result["slot"] = {"system_a": "A", "system_b": "B"}.get(label.lower())
    except (board_link.BoardError, subprocess.TimeoutExpired, OSError):
        pass
    return result


def query_fallback(link):
    host = link.current
    if not host:
        return {"board_ip": host, "enabled": None}
    result = run_board_command(link, host, "robotctl fallback status --json", "展会模式")
    if result["ok"]:
        try:
            state = json.loads(result["stdout"])
            if isinstance(state, dict) and type(state.get("enabled")) is bool:
                return {"board_ip": host, "enabled": state["enabled"]}
        except ValueError:
            pass
    return {"board_ip": host, "enabled": None, "error": result.get("error", "无法识别展会模式状态")}


NETWORK_LOCK = threading.Lock()


def adb_network(payload):
    """Read or set NetworkManager networking on one explicitly identified ADB device."""
    if payload and (type(payload.get("enabled")) is not bool or not payload.get("serial")):
        raise ValueError("请先确认 ADB 设备和网络开关状态")
    if not NETWORK_LOCK.acquire(blocking=False):
        return {"ok": False, "error": "正在处理 ADB 网络操作，请稍后重试"}
    try:
        def run(*args):
            proc = subprocess.run(["adb", *args], capture_output=True, timeout=12)
            if proc.returncode:
                detail = (proc.stderr or proc.stdout).decode(errors="replace").strip()[:200]
                raise OSError(detail or "ADB 命令失败")
            return proc.stdout.decode(errors="replace")

        rows = [line.split() for line in run("devices").splitlines()]
        serials = [row[0] for row in rows if len(row) == 2 and row[1] == "device"]
        if not serials:
            return {"ok": False, "error": "未找到在线 ADB 设备，请检查 USB 连接和调试授权"}
        if len(serials) != 1:
            return {"ok": False, "error": "请只连接一台在线 ADB 设备，再打开网络开关"}
        serial = serials[0]
        command = ["-s", serial, "shell", "nmcli", "networking"]
        if payload:
            if payload["serial"] != serial:
                return {"ok": False, "error": "ADB 设备已变化，请重新确认"}
            run(*command, "on" if payload["enabled"] else "off")
        state = board_agent.ANSI.sub("", run(*command)).strip()
        if state not in ("enabled", "disabled"):
            return {"ok": False, "error": "无法确认 NetworkManager 网络状态"}
        enabled = state == "enabled"
        if payload and enabled != payload["enabled"]:
            return {"ok": False, "error": "网络状态未按预期变化，请重新查询"}
        return {"ok": True, "serial": serial, "enabled": enabled}
    except FileNotFoundError:
        return {"ok": False, "error": "未找到 adb，请安装 Android Platform Tools 并加入 PATH"}
    except (OSError, subprocess.TimeoutExpired) as exc:
        return {"ok": False, "error": f"无法确认网络状态，请检查 ADB 连接：{exc}"}
    finally:
        NETWORK_LOCK.release()


SLOT_LOCK = threading.Lock()


def open_ssh_terminal(host):
    """Launch an interactive local SSH client, never a browser-supplied command."""
    if not board_link.valid_host(host):
        raise ValueError("无效的主板地址")
    target = f"{board_link.USER}@{host}"
    if sys.platform == "win32":
        import windows_runtime
        client = shutil.which("ssh.exe") or windows_runtime.ssh_client()
        subprocess.Popen([client, "-t", target], creationflags=subprocess.CREATE_NEW_CONSOLE)
        return

    ssh = ["ssh", "-t", "-S", board_link.CONTROL_PATH, target]
    if sys.platform == "darwin":
        script = ('on run argv\ntell application "Terminal"\n'
                  'activate\ndo script (item 1 of argv)\nend tell\nend run')
        args = ["osascript", "-e", script, shlex.join(ssh)]
    elif shutil.which("gnome-terminal"):
        args = ["gnome-terminal", "--window", "--", *ssh]
    elif shutil.which("x-terminal-emulator"):
        subprocess.Popen(["x-terminal-emulator", "-e", *ssh], start_new_session=True)
        return
    else:
        raise OSError("未找到桌面终端，请安装 gnome-terminal 或 x-terminal-emulator")
    # Only wait for the desktop launcher, not the interactive SSH session.
    result = subprocess.run(args, capture_output=True, timeout=10)
    if result.returncode:
        detail = result.stderr.decode(errors="replace").strip()[:200]
        raise OSError(detail or "请检查桌面会话及终端权限")


def run_board_control(link, payload):
    action = payload.get("cmd")
    host = link.current
    if not host:
        raise ValueError("请先选择主板")
    if "board_ip" in payload and payload["board_ip"] != host:
        raise ValueError("主板已切换，请刷新服务状态后重试")
    if action == "ssh_terminal":
        if payload.get("board_ip") != host:
            raise ValueError("打开控制台必须指定当前主板")
        try:
            open_ssh_terminal(host)
        except (OSError, subprocess.TimeoutExpired) as exc:
            return {"ok": False, "http_status": 502, "error": f"无法打开 SSH 控制台：{exc}"}
        return {"ok": True, "board_ip": host}
    if action == "switch_slot":
        if payload.get("board_ip") != host or payload.get("confirmed") is not True:
            raise ValueError("请确认当前主板 IP 和切换槽位操作")
        if not SLOT_LOCK.acquire(blocking=False):
            return {"ok": False, "http_status": 409, "error": "正在切换槽位，请勿重复提交"}
        try:
            result = run_board_command(link, host, "/usr/bin/updateEngine --misc=other && reboot", "切换槽位")
            if result.get("exit_code") == 255 or result.get("http_status") == 504:
                result["error"] = "SSH 已断开或超时，切换结果未知。请等主板重新上线并核对槽位，勿重复提交。"
            return result
        finally:
            SLOT_LOCK.release()
    if action == "fallback":
        if payload.get("board_ip") != host or type(payload.get("enabled")) is not bool:
            raise ValueError("展会模式必须指定当前主板和布尔值 enabled")
        remote = "robotctl fallback on" if payload["enabled"] else "robotctl fallback off"
        return run_board_command(link, host, remote, "展会模式")
    if action == "action":
        if payload.get("board_ip") != host:
            raise ValueError("动作测试必须指定当前主板")
        label = payload.get("label")
        if not isinstance(label, str) or label not in BOARD_ACTION_LABELS:
            raise ValueError("Unsupported action label")
        return run_board_action(link, host, label)
    if action == "base_rotate":
        if payload.get("board_ip") != host:
            raise ValueError("基座测试必须指定当前主板")
        angle, speed, direction = payload.get("angle"), payload.get("speed"), payload.get("direction")
        if type(angle) not in (int, float) or not 0 <= angle <= 360 or not math.isfinite(angle):
            raise ValueError("角度必须为 0～360 之间的数值")
        if type(speed) is not int or not 0 <= speed <= 300:
            raise ValueError("速度必须为 0～300 之间的整数")
        if type(direction) is not int or direction not in (0, 1):
            raise ValueError("方向必须为 0 或 1")
        remote = f"robotctl robot base-rotate {angle} --speed {speed}" + (" --reverse" if direction == 1 else "")
        return dict(run_board_command(link, host, remote, "基座"), angle=angle, speed=speed, direction=direction)
    if action in ("start", "stop", "restart"):
        service = payload.get("service", "voiced")
        if not isinstance(service, str) or service not in BOARD_SERVICES:
            raise ValueError("Unsupported Robot service")
        if action == "start" and service != "voiced":
            raise ValueError("Only voiced supports start; use restart for other services")
        # Stopping and immediately starting visiond can miss the ISP/3A stream event.
        remote = ("systemctl stop visiond && sleep 6 && systemctl start visiond"
                  if action == "restart" and service == "visiond" else f"systemctl {action} {service}")
    elif action in ("brightness", "fan", "volume"):
        percent = payload.get("percent")
        if type(percent) is not int or not 0 <= percent <= 100:
            raise ValueError("percent must be an integer 0..100")
        if action == "volume":
            remote = VOLUME_SET.format(raw=board_bridge.volume_raw(percent))
        elif action == "fan":
            remote = FAN_SET.format(pwm=board_bridge.fan_pwm(percent))
        else:
            remote = BRIGHTNESS_SET.format(percent=max(percent, 5))  # never fully dark from here
    else:
        raise ValueError("Unsupported control cmd")
    try:
        done = link.run(host, remote)
        if done.returncode:
            detail = (done.stderr or b"").decode("utf-8", errors="replace").strip()[:300]
            return dict(query_board_status(link), ok=False, http_status=502,
                        error=f"板端命令 {action} 失败（退出码 {done.returncode}）" + (f"：{detail}" if detail else ""))
    except subprocess.TimeoutExpired:
        # The remote command may still finish; report fresh status plus the timeout.
        return dict(query_board_status(link), ok=False, error=f"板端命令 {action} 超时（25s）")
    except board_link.BoardError as exc:
        return dict(query_board_status(link), ok=False, error=str(exc))
    return query_board_status(link)


def run_board_action(link, host, label):
    # The label was checked against the preset allowlist; no arbitrary shell input is accepted.
    remote = f"robotctl robot action {label}"
    return dict(run_board_command(link, host, remote, "动作"), label=label)


def run_board_command(link, host, remote, name):
    result = {"board_ip": host, "command": remote}
    try:
        done = link.run(host, remote)
    except subprocess.TimeoutExpired:
        return dict(result, ok=False, http_status=504, error=f"{name}命令超时（25s），提交结果未知")
    except board_link.AuthRequired as exc:
        return dict(result, ok=False, http_status=401, error=str(exc))
    except board_link.BoardError as exc:
        return dict(result, ok=False, http_status=502, error=str(exc))
    result.update(exit_code=done.returncode,
                  stdout=(done.stdout or b"").decode("utf-8", errors="replace")[:8192].strip(),
                  stderr=(done.stderr or b"").decode("utf-8", errors="replace")[:8192].strip())
    if done.returncode:
        return dict(result, ok=False, http_status=502,
                    error=f"{name}命令失败（退出码 {done.returncode}）")
    return dict(result, ok=True)


class Handler(BaseHTTPRequestHandler):
    server_version = "RobotSimulator/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        # GET /api/health polling and camera frames should not dominate a terminal session.
        if self.path not in ("/api/health", "/api/board/status") and not self.path.startswith("/api/camera/frame"):
            super().log_message(format, *args)

    def allowed_host(self):
        port = self.server.server_address[1]
        return self.headers.get("Host", "") in {f"localhost:{port}", f"127.0.0.1:{port}"}

    def reply(self, status, obj, head=False):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if not head:
            self.wfile.write(body)

    def do_POST(self):
        if not self.allowed_host():
            self.close_connection = True
            return self.reply(403, {"ok": False, "error": "Local host only"})
        req_path = urlsplit(self.path).path
        if req_path not in ("/api/events", "/api/board/control", "/api/board/select", "/api/camera", "/api/board/log-stream", "/api/adb/network"):
            self.close_connection = True
            return self.reply(404, {"ok": False, "error": "Unknown endpoint"})
        origin = self.headers.get("Origin")
        if origin and origin not in {f"http://127.0.0.1:{self.server.server_address[1]}",
                                     f"http://localhost:{self.server.server_address[1]}"}:
            self.close_connection = True
            return self.reply(403, {"ok": False, "error": "Cross-origin event writes are disabled"})
        if self.headers.get("Content-Type", "").split(";")[0].strip() != "application/json":
            self.close_connection = True
            return self.reply(415, {"ok": False, "error": "Use application/json"})
        try:
            length = int(self.headers.get("Content-Length", "-1"))
        except ValueError:
            length = -1
        if not 0 < length <= MAX_BODY or self.headers.get("Transfer-Encoding"):
            self.close_connection = True
            return self.reply(413, {"ok": False, "error": "Send a body with Content-Length between 1 and 1048576"})
        self.connection.settimeout(10)
        try:
            raw = self.rfile.read(length)
            if len(raw) != length:
                raise ValueError("Incomplete request body")
            payload = json.loads(raw)
            if req_path != "/api/events" and not isinstance(payload, dict):
                raise ValueError("Board payload must be a JSON object")
            if req_path == "/api/adb/network":
                result = adb_network(payload)
                return self.reply(200 if result["ok"] else 502, result)
            if req_path == "/api/board/log-stream":
                try:
                    return log_stream.stream(self, payload.get("commands", payload.get("command")), payload.get("board_ip"))
                except board_link.AuthRequired as exc:
                    return self.reply(401, {"ok": False, "error": str(exc)})
                except board_link.BoardError as exc:
                    return self.reply(502, {"ok": False, "error": str(exc)})
                except OSError as exc:
                    return self.reply(502, {"ok": False, "error": str(exc)})
            if req_path == "/api/board/select":
                password = payload.get("password")
                if password is not None and (not isinstance(password, str) or not 0 < len(password) <= 256):
                    raise ValueError("password must be a non-empty string")
                try:
                    unreachable = self.server.link.select(str(payload.get("host", "")).strip(), password)
                except board_link.AuthRequired as exc:
                    return self.reply(401, {"ok": False, "auth_required": True, "board_ip": payload.get("host"),
                                            "error": str(exc)})
                status_obj = query_board_status(self.server.link) if unreachable is None else {
                    "ok": True, "board_online": False, "board_ip": self.server.link.current, "services": {},
                    "voice_active": False, "board_error": unreachable}
                return self.reply(200, dict(status_obj, board=self.server.link.listing()))
            if req_path == "/api/camera":
                return self.camera_control(payload)
            if req_path == "/api/board/control":
                status_obj = run_board_control(self.server.link, payload)
                http_status = 200 if status_obj["ok"] else status_obj.pop("http_status", 504)
                if "board_online" in status_obj:
                    self.server.hub.publish(dict(
                        {k: v for k, v in status_obj.items() if k in OPTIONAL_FIELDS["board_status"]},
                        type="board_status", source="board"))
                return self.reply(http_status, status_obj)
            event = validate_event(payload)
        except (ValueError, TypeError, UnicodeDecodeError) as exc:
            return self.reply(400, {"ok": False, "error": str(exc)})
        except TimeoutError:
            self.close_connection = True
            return self.reply(408, {"ok": False, "error": "Request body timeout"})
        finally:
            self.connection.settimeout(None)
        event = self.server.hub.publish(event)
        self.reply(200, {"ok": True, "event": event})

    def do_HEAD(self):
        self.do_GET(head=True)

    def do_GET(self, head=False):
        if not self.allowed_host():
            return self.reply(403, {"ok": False, "error": "Local host only"}, head)
        path = unquote(urlsplit(self.path).path)
        if sys.platform == "win32" and ("\\" in path or ":" in path or path.startswith("//")):
            return self.reply(400, {"ok": False, "error": "Invalid Windows asset path"}, head)
        if "\x00" in path:
            return self.reply(400, {"ok": False, "error": "Invalid path"}, head)
        if path == "/api/health":
            return self.reply(200, self.server.hub.health(), head)
        if path == "/api/board/status":
            return self.reply(200, query_board_status(self.server.link), head)
        if path == "/api/board/heading":
            return self.reply(200, query_board_heading(self.server.link), head)
        if path == "/api/board/slot":
            return self.reply(200, query_board_slot(self.server.link), head)
        if path == "/api/board/fallback":
            return self.reply(200, query_fallback(self.server.link), head)
        if path == "/api/boards":
            return self.reply(200, self.server.link.listing(), head)
        if path == "/api/boards/scan":
            try:
                return self.reply(200, self.server.link.scan(), head)
            except board_link.BoardError as exc:
                return self.reply(503, {"ok": False, "error": str(exc)}, head)
        if path == "/api/camera/status":
            return self.reply(200, self.server.link.camera.status(), head)
        if path == "/api/camera/frame":
            return self.camera_frame(head)
        if path == "/api/events":
            if head:
                return self.reply(405, {"ok": False, "error": "Use GET for SSE"}, head)
            return self.stream_events()
        if path.startswith("/api/"):
            return self.reply(404, {"ok": False, "error": "Unknown endpoint"}, head)
        if path.startswith("/media/"):
            name = path[len("/media/"):]
            file = (self.server.media / name).resolve()
            allowed = file.parent == self.server.media and file.suffix.lower() == ".mp4"
        elif path == "/data/ServoActionList.json":
            file, allowed = self.server.protocol, True
        else:
            file = (self.server.root / (path.lstrip("/") or "index.html")).resolve()
            allowed = (file.is_relative_to(self.server.root)
                       and not any(part.startswith(".") for part in Path(path).parts if part != "/"))
        if not allowed:
            return self.reply(403, {"ok": False, "error": "Path outside asset directory"}, head)
        if not file.is_file():
            return self.reply(404, {"ok": False, "error": "Asset not found"}, head)
        self.serve_file(file, head)

    def camera_control(self, payload):
        cmd, camera = payload.get("cmd"), self.server.link.camera
        if cmd == "stop":
            return self.reply(200, camera.stop())
        if cmd != "start":
            raise ValueError("cmd must be start or stop")
        format = payload.get("format", board_link.DEFAULT_CAMERA_FORMAT)
        if format not in ("jpeg", "nv12"):
            raise ValueError("format must be jpeg or nv12")
        scale, fps = payload.get("scale", 1), payload.get("fps", 10 if format == "jpeg" else 4)
        if scale not in (1, 2, 4) or type(scale) is not int:
            raise ValueError("scale must be 1, 2 or 4")
        max_fps = 30 if format == "jpeg" else 15
        if type(fps) not in (int, float) or not 0.5 <= fps <= max_fps:
            raise ValueError(f"fps must be between 0.5 and {max_fps}")
        try:
            return self.reply(200, camera.start(scale, float(fps), format))
        except board_link.AuthRequired as exc:
            return self.reply(401, {"ok": False, "auth_required": True, "board_ip": self.server.link.current,
                                    "error": str(exc)})
        except board_link.BoardError as exc:
            return self.reply(502, dict(camera.status(), ok=False, error=str(exc)[:200]))

    def camera_frame(self, head):
        query = parse_qs(urlsplit(self.path).query)
        try:
            after = int(query.get("after", ["0"])[0])
        except ValueError:
            return self.reply(400, {"ok": False, "error": "after must be an integer"}, head)
        frame = None if head else self.server.link.camera.wait_frame(after)
        if frame is None:
            self.send_response(204)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        seq, width, height, body, format = frame
        self.send_response(200)
        self.send_header("Content-Type", "image/jpeg" if format == "jpeg" else "application/octet-stream")
        self.send_header("X-Frame-Format", format)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Seq", str(seq))
        self.send_header("X-Frame-Width", str(width))
        self.send_header("X-Frame-Height", str(height))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def serve_file(self, file, head):
        size = file.stat().st_size
        start, end, status = 0, size - 1, 200
        requested = self.headers.get("Range")
        if requested:
            match = re.fullmatch(r"bytes=(\d*)-(\d*)", requested)
            valid = bool(match and any(match.groups()))
            if valid:
                left, right = match.groups()
                if left:
                    start = int(left)
                    end = min(int(right), size - 1) if right else size - 1
                else:
                    start = max(0, size - int(right))
                valid = size > 0 and start <= end and start < size
            if not valid:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            status = 206
        self.send_response(status)
        content_type = mimetypes.guess_type(str(file))[0] or "application/octet-stream"
        if sys.platform == "win32" and file.suffix.lower() in (".js", ".mjs"):
            content_type = "text/javascript"
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(max(0, end - start + 1)))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        if head:
            return
        try:
            with file.open("rb") as stream:
                stream.seek(start)
                remaining = end - start + 1
                while remaining > 0:
                    chunk = stream.read(min(65536, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def stream_events(self):
        channel = self.server.hub.subscribe()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()
        self.close_connection = True
        try:
            self.wfile.write(b'event: ready\ndata: {"replay":false}\n\n')
            self.wfile.flush()
            while True:
                try:
                    event = channel.get(timeout=10)
                except queue.Empty:
                    self.wfile.write(b": heartbeat\n\n")
                    self.wfile.flush()
                    continue
                if event is None:
                    self.wfile.write(b'event: gap\ndata: {"error":"subscriber_overflow","resume":"resend current state"}\n\n')
                    self.wfile.flush()
                    return
                payload = json.dumps(event, ensure_ascii=False)
                self.wfile.write(f"id: {event['seq']}\ndata: {payload}\n\n".encode())
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            pass
        finally:
            self.server.hub.unsubscribe(channel)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8769)
    parser.add_argument("--board-ip", help="启动时连接的主板；省略则用上次选中的（页面左上角可切换）")
    parser.add_argument("--no-board", action="store_true", help="启动时不自动连接主板；之后可在页面选择")
    args = parser.parse_args()
    if args.no_board and args.board_ip:
        parser.error("--no-board 不能与 --board-ip 同时使用")
    server = SimulatorServer(("127.0.0.1", args.port))
    server.link = board_link.BoardLink(server.hub.publish, initial=args.board_ip)
    if args.no_board:
        server.link.current = None  # keep the saved selection on disk intact
    server.link.start_bridge()
    if sys.platform == "win32":
        import windows_runtime
        threading.Thread(target=windows_runtime.watch_stop, args=(server,), daemon=True).start()
    print(f"Robot simulator: http://127.0.0.1:{args.port}  board={server.link.current or '未选择'}", flush=True)
    print("Board events come over ssh; source labels do not verify hardware. Ctrl-C to stop.", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.link.stop()
        server.server_close()


if __name__ == "__main__":
    main()
