"""SSH to the selected RK3576 board, and the bridge that streams it into the event hub.

Boards are found by scanning the computer's IPv4 subnets on macOS or Linux: an SSH banner is a
candidate, and a candidate that key auth reaches is a robot when it runs or has installed robotd. One ssh
ControlMaster per board carries every call (status, control, the agent stream), so a board is
authenticated once. Key auth is tried first; when the board refuses it, the caller gets
AuthRequired and the page asks for root's password. A password lives only in this process's
memory and reaches ssh through SSH_ASKPASS; it is never written to disk.

The camera window rides the same master: CameraFeed runs scripts/board_camera_jpeg.py on the board, which
reads the ISP's self path beside visiond while a page is watching; visiond keeps running.
"""
from __future__ import annotations

import base64
import ipaddress
import json
import os
import re
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import zlib
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import board_bridge

USER = "root"
CONFIG = Path.home() / ".config" / "robot-lab" / "boards.json"
# Unix socket paths are capped near 104 bytes on macOS, so not under $TMPDIR.
CONTROL_PATH = "/tmp/robotlab-%C"
HOST = re.compile(r"^(?:\d{1,3}(?:\.\d{1,3}){3}|[A-Za-z0-9](?:[A-Za-z0-9.-]{0,62}[A-Za-z0-9])?)$")
# ssh keeps the first value of a repeated -o, so ConnectTimeout is given per call, not here.
COMMON = ["-o", f"ControlPath={CONTROL_PATH}", "-o", "StrictHostKeyChecking=no",
          "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=3"]


class BoardError(Exception):
    """The board could not be reached (offline, refused, timed out)."""


class AuthRequired(BoardError):
    """The board answered but refused key auth (or the password given)."""


def valid_host(host: str) -> bool:
    return isinstance(host, str) and bool(HOST.fullmatch(host)) and not host.startswith("-")


def local_subnets(max_hosts: int = 1024) -> list[ipaddress.IPv4Network]:
    """Read macOS/Linux IPv4 LANs; skip down, loopback, point-to-point and oversized networks."""
    addresses = []
    if sys.platform == "win32":
        import windows_runtime
        try:
            addresses = windows_runtime.addresses()
        except (OSError, subprocess.SubprocessError, ValueError, TypeError) as exc:
            raise BoardError("无法读取 Windows 网卡，请检查 PowerShell 或手动输入主板 IP") from exc
    elif sys.platform.startswith("linux"):
        try:
            result = subprocess.run(["ip", "-j", "-4", "addr", "show"], capture_output=True,
                                    text=True, check=True, timeout=5)
            interfaces = json.loads(result.stdout)
            if not isinstance(interfaces, list):
                raise ValueError("Invalid ip address output")
            for interface in interfaces:
                flags = set(interface.get("flags", []))
                if "UP" not in flags or flags & {"LOOPBACK", "POINTOPOINT"}:
                    continue
                for address in interface.get("addr_info", []):
                    if address.get("family") == "inet":
                        addresses.append((address.get("local"), address.get("prefixlen")))
        except (OSError, subprocess.SubprocessError, ValueError, TypeError, AttributeError):
            addresses = _ifconfig_addresses()
    else:
        addresses = _ifconfig_addresses()
    nets = []
    for addr, mask in addresses:
        try:
            address = ipaddress.IPv4Address(addr)
            net = ipaddress.IPv4Network((address, mask), strict=False)
        except (ValueError, TypeError):
            continue
        if address.is_loopback or address.is_unspecified or address.is_multicast or net.num_addresses < 4 or net.num_addresses > max_hosts:
            continue
        if net not in nets:
            nets.append(net)
    return nets


def _ifconfig_addresses():
    """macOS hexadecimal masks and Linux net-tools dotted masks (fallback when ip is absent)."""
    try:
        result = subprocess.run(["ifconfig"], capture_output=True, text=True, check=True, timeout=5)
    except (OSError, subprocess.SubprocessError) as exc:
        raise BoardError("无法读取本机 IPv4 网卡；Ubuntu 请安装 iproute2，macOS 请检查 ifconfig") from exc
    addresses, enabled = [], False
    for line in result.stdout.splitlines():
        if line and not line[0].isspace():
            flags = re.search(r"<([^>]+)>", line)
            flags = set(flags.group(1).split(",")) if flags else set()
            enabled = "UP" in flags and not flags & {"LOOPBACK", "POINTOPOINT"}
        if not enabled or "-->" in line:
            continue
        match = re.search(r"\binet (\d+\.\d+\.\d+\.\d+)\s+netmask (0x[0-9a-fA-F]{8}|\d+\.\d+\.\d+\.\d+)", line)
        if match:
            addr, mask = match.groups()
            if mask.startswith("0x"):
                mask = str(ipaddress.IPv4Address(int(mask, 16)))
            addresses.append((addr, mask))
    return addresses


def ssh_banner(host: str, timeout: float = 0.7) -> str | None:
    try:
        with socket.create_connection((host, 22), timeout=timeout) as s:
            s.settimeout(timeout)
            return s.recv(128).decode("ascii", "replace").strip()
    except OSError:
        return None


def _askpass() -> str:
    path = Path(tempfile.gettempdir()) / "robotlab-askpass.sh"
    if not path.exists():
        path.write_text('#!/bin/sh\nprintf "%s\\n" "$ROBOTLAB_SSH_PASSWORD"\n')
        path.chmod(0o700)
    return str(path)


class BoardLink:
    def __init__(self, publish, initial: str | None = None, config: Path = CONFIG):
        self.publish = publish
        self.config = config
        self.lock = threading.Lock()
        self.master_locks: dict[str, threading.Lock] = {}
        self.passwords: dict[str, str] = {}
        self.current = initial if valid_host(initial or "") else self._load()
        self.last_scan: list[dict] = []
        self.scanned_at: float | None = None
        self.scan_lock = threading.Lock()
        self.generation = 0
        self.proc: subprocess.Popen | None = None
        self.camera = CameraFeed(self)

    # ---- the last selected board survives a restart; nothing else is kept ----
    def _load(self):
        try:
            current = json.loads(self.config.read_text()).get("current", "")
            return current if valid_host(current) else None
        except (OSError, ValueError, AttributeError):
            return None

    def _save(self):
        try:
            self.config.parent.mkdir(parents=True, exist_ok=True)
            self.config.write_text(json.dumps({"current": self.current}))
        except OSError:
            pass

    def listing(self) -> dict:
        return {"current": self.current, "boards": self.last_scan, "scanned_at": self.scanned_at}

    # ---- discovery ----
    def probe(self, host: str) -> dict | None:
        """Classify one ssh host: a robot (key or stored password reaches it), one that needs a
        password, or None for anything else."""
        remote = "hostname; tr -d '\\0' </proc/device-tree/model 2>/dev/null; echo; { test -S /run/robotd.sock || test -x /opt/robot/daemon/current/bin/robotd; } && echo ROBOTD"
        try:
            done = subprocess.run(self.ssh_args(host, remote, connect_timeout=3), stdin=subprocess.DEVNULL,
                                  capture_output=True, timeout=8, **self.ssh_options(host))
        except subprocess.TimeoutExpired:
            return None
        if done.returncode == 0:
            lines = [ln.strip() for ln in done.stdout.decode("utf-8", "replace").splitlines() if ln.strip()]
            if "ROBOTD" not in lines:
                return None
            return {"host": host, "state": "robot", "name": lines[0] if lines else "",
                    "model": lines[1] if len(lines) > 2 else ""}
        if b"Permission denied" in done.stderr:
            return {"host": host, "state": "auth", "name": "", "model": ""}
        return None

    def scan(self) -> dict:
        """Sweep local subnets for SSH, then check robotd or report that authentication is needed."""
        with self.scan_lock:
            hosts = list(dict.fromkeys(str(h) for net in local_subnets() for h in net.hosts()))
            with ThreadPoolExecutor(max_workers=128) as pool:
                banners = dict(zip(hosts, pool.map(ssh_banner, hosts)))
            candidates = [h for h, b in banners.items() if b and b.startswith("SSH-")]
            if self.current and self.current not in candidates and banners.get(self.current, "x") is not None:
                candidates.append(self.current)  # a board on another subnet, typed in by hand
            with ThreadPoolExecutor(max_workers=16) as pool:
                found = [r for r in pool.map(self.probe, candidates) if r]
            def sort_key(row):
                try:
                    return (0, int(ipaddress.ip_address(row["host"])))
                except ValueError:
                    return (1, row["host"])
            found.sort(key=sort_key)
            self.last_scan, self.scanned_at = found, time.time()
        return self.listing()

    # ---- ssh ----
    def _master_ready(self, host: str) -> bool:
        if sys.platform == "win32":
            return False  # select() restarts the bridge after authentication.
        try:
            return subprocess.run(["ssh", "-O", "check", *COMMON, f"{USER}@{host}"],
                                  stdin=subprocess.DEVNULL, capture_output=True, timeout=5).returncode == 0
        except subprocess.TimeoutExpired:
            return False

    def ensure_master(self, host: str) -> None:
        """Open (or reuse) the ControlMaster for host; raise AuthRequired or BoardError."""
        lock = self.master_locks.setdefault(host, threading.Lock())
        with lock:
            if sys.platform == "win32":
                # Windows OpenSSH has no Unix ControlMaster socket. Verify the
                # credentials before starting a long-lived stream.
                try:
                    check = subprocess.run(self.ssh_args(host, "true"), stdin=subprocess.DEVNULL,
                                           capture_output=True, timeout=15, **self.ssh_options(host))
                except (OSError, subprocess.TimeoutExpired) as exc:
                    raise BoardError(f"无法连接 {host}，请检查 SSH 客户端和网络") from exc
                if check.returncode == 0:
                    return
                message = check.stderr.decode("utf-8", "replace").strip()
                if "Permission denied" in message or "Too many authentication failures" in message:
                    self.passwords.pop(host, None)
                    raise AuthRequired(f"{USER}@{host} 认证失败")
                raise BoardError(message.splitlines()[-1] if message else f"无法连接 {host}")
            if self._master_ready(host):
                return
            env = dict(os.environ)
            cmd = ["ssh", "-fNM", "-o", "ControlPersist=600", "-o", "ConnectTimeout=4", *COMMON]
            password = self.passwords.get(host)
            if password is None:
                cmd += ["-o", "BatchMode=yes"]
            else:
                cmd += ["-o", "NumberOfPasswordPrompts=1"]
                env.update(SSH_ASKPASS=_askpass(), SSH_ASKPASS_REQUIRE="force", DISPLAY=env.get("DISPLAY", ":0"),
                           ROBOTLAB_SSH_PASSWORD=password)
            # -f leaves a daemon holding stderr, so stderr goes to a file rather than a pipe.
            with tempfile.TemporaryFile() as err:
                try:
                    rc = subprocess.run([*cmd, f"{USER}@{host}"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                        stderr=err, env=env, timeout=15).returncode
                except subprocess.TimeoutExpired:
                    raise BoardError(f"连接 {host} 超时") from None
                err.seek(0)
                message = err.read().decode("utf-8", "replace").strip()
            if rc == 0:
                return
            if "Permission denied" in message or "Too many authentication failures" in message:
                self.passwords.pop(host, None)
                raise AuthRequired(f"{USER}@{host} 认证失败")
            raise BoardError(message.splitlines()[-1] if message else f"无法连接 {host}")

    def ssh_args(self, host: str, remote: str, connect_timeout: int = 4) -> list[str]:
        if sys.platform == "win32":
            import windows_runtime
            password = host in self.passwords
            try:
                client = windows_runtime.ssh_client(password)
            except OSError as exc:
                raise BoardError(str(exc)) from exc
            auth = "NumberOfPasswordPrompts=1" if password else "BatchMode=yes"
            return [client, "-T", "-o", "StrictHostKeyChecking=accept-new",
                    "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=3",
                    "-o", f"ConnectTimeout={connect_timeout}", "-o", auth, f"{USER}@{host}", remote]
        # Rides the board's master when there is one; otherwise a plain key-only attempt.
        return ["ssh", *COMMON, "-o", f"ConnectTimeout={connect_timeout}", "-o", "BatchMode=yes", f"{USER}@{host}", remote]

    def ssh_options(self, host: str) -> dict:
        if sys.platform == "win32":
            import windows_runtime
            return windows_runtime.options(self.passwords.get(host))
        return {}

    def run(self, host: str, remote: str, timeout: float = 25, input: bytes | None = None) -> subprocess.CompletedProcess:
        self.ensure_master(host)
        return subprocess.run(self.ssh_args(host, remote), input=input, capture_output=True, timeout=timeout,
                              **self.ssh_options(host), **({} if input is not None else {"stdin": subprocess.DEVNULL}))

    # ---- selection and the streaming bridge ----
    def select(self, host: str, password: str | None = None) -> str | None:
        """Make host current. Auth is checked first; an unreachable board is still selected, and
        why it is unreachable is returned so the caller need not ask again."""
        if not valid_host(host):
            raise ValueError("不是有效的 IP 或主机名")
        if password is not None:
            self.passwords[host] = password
        unreachable = None
        try:
            self.ensure_master(host)
        except AuthRequired:
            raise
        except BoardError as exc:
            unreachable = str(exc)[:200]  # offline boards are selectable; the bridge keeps retrying
        with self.lock:
            changed = host != self.current
            self.current = host
            self._save()
        if changed:
            self.camera.stop("已切换主板，画面已关闭")
        if changed or self.proc is None:
            self.start_bridge()
        return unreachable

    def start_bridge(self) -> None:
        with self.lock:
            self.generation += 1
            generation, host = self.generation, self.current
            proc, self.proc = self.proc, None
        if proc and proc.poll() is None:
            proc.terminate()
        if host:
            threading.Thread(target=self._bridge, args=(generation, host), daemon=True).start()

    def stop(self) -> None:
        self.camera.stop()
        with self.lock:
            self.generation += 1
            proc, self.proc = self.proc, None
        if proc and proc.poll() is None:
            proc.terminate()

    def _live(self, generation: int) -> bool:
        return generation == self.generation

    def _bridge(self, generation: int, host: str) -> None:
        send = lambda event: self._live(generation) and self.publish(event)  # noqa: E731
        while self._live(generation):
            try:
                self.ensure_master(host)
            except AuthRequired as exc:
                send({"type": "board_status", "source": "board", "board_ip": host, "board_online": True,
                      "auth_required": True, "board_error": str(exc)})
                # Status or camera requests can restore the shared master independently.
                # Wait for that master (or a new selection) without retrying credentials.
                while self._live(generation) and not self._master_ready(host):
                    time.sleep(3)
                continue
            except BoardError as exc:
                send({"type": "board_status", "source": "board", "board_ip": host, "board_online": False,
                      "turn_phase": "离线", "board_error": str(exc)[:200]})
                time.sleep(3)
                continue
            with board_bridge.AGENT.open("rb") as script:
                proc = subprocess.Popen(self.ssh_args(host, "exec python3 -u -"), stdin=script,
                                        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
                                        encoding="utf-8", errors="replace", bufsize=1, **self.ssh_options(host))
            with self.lock:
                if not self._live(generation):
                    proc.terminate()
                    return
                self.proc = proc
            try:
                board_bridge.pump(proc.stdout, board_bridge.Translator(host), send)
            finally:
                with self.lock:
                    if self.proc is proc:
                        self.proc = None
                if proc.poll() is None:
                    proc.terminate()
                proc.wait()
            if self._live(generation):
                send({"type": "board_status", "source": "board", "board_ip": host, "board_online": False,
                      "turn_phase": "离线"})
                time.sleep(3)


CAMERA_SCRIPT = board_bridge.AGENT.with_name("board_camera.py")
CAMERA_JPEG_SCRIPT = board_bridge.AGENT.with_name("board_camera_jpeg.py")
DEFAULT_CAMERA_FORMAT = os.environ.get("ROBOTLAB_CAMERA_FORMAT", "nv12")


def camera_command(scale: int, fps: float, format: str = DEFAULT_CAMERA_FORMAT) -> str:
    """The script goes as an argument, not on stdin, so stdin can carry the heartbeat."""
    scripts = {"jpeg": CAMERA_JPEG_SCRIPT, "nv12": CAMERA_SCRIPT}
    code = base64.b64encode(scripts[format].read_bytes()).decode("ascii")
    return f"exec python3 -u -c \"import base64;exec(base64.b64decode('{code}'))\" --scale {int(scale)} --fps {fps:g}"


def _read_exact(stream, n: int) -> bytes | None:
    data = b""
    while len(data) < n:
        chunk = stream.read(n - len(data))
        if not chunk:
            return None
        data += chunk
    return data


class CameraFeed:
    """The selected board's camera, on demand for the page's camera window.

    While it runs, visiond keeps running: both scripts read the ISP's self path, /dev/video12.
    It ends when the page stops it, when no page has asked for a frame for VIEWER_IDLE_S,
    when the board is switched, or when this process goes: the board side leaves as soon as the
    heartbeat on its stdin stops. Only the newest frame is kept."""

    VIEWER_IDLE_S = 15.0
    BEAT_S = 2.0
    MAX_RECORD = 8 * 1024 * 1024

    def __init__(self, link: BoardLink):
        self.link = link
        self.cond = threading.Condition()
        self.start_lock = threading.Lock()
        self.release_done = threading.Event()
        self.release_done.set()
        self.proc: subprocess.Popen | None = None
        self.generation = 0
        self.state, self.message, self.host = "off", "", None
        self.frame: tuple[int, int, int, bytes, str] | None = None  # seq, width, height, body, format
        self.format = DEFAULT_CAMERA_FORMAT
        self.seq = 0
        self.viewed_at = 0.0
        self.arrivals: deque[float] = deque(maxlen=12)

    def status(self) -> dict:
        with self.cond:
            fps = 0.0
            if len(self.arrivals) >= 2 and self.arrivals[-1] > self.arrivals[0]:
                fps = round((len(self.arrivals) - 1) / (self.arrivals[-1] - self.arrivals[0]), 1)
            out = {"ok": True, "state": self.state, "message": self.message, "board_ip": self.host,
                   "frames": self.seq, "fps": fps, "format": self.format}
            if self.frame:
                out["width"], out["height"] = self.frame[1], self.frame[2]
            return out

    def start(self, scale: int = 1, fps: float | None = None, format: str = DEFAULT_CAMERA_FORMAT) -> dict:
        # A quick close/reopen must let the previous V4L2 reader release video12 first.
        with self.start_lock:
            if fps is None:
                fps = 4.0 if format == "nv12" else 10.0
            return self._start(scale, fps, format)

    def _start(self, scale: int, fps: float, format: str) -> dict:
        if format not in ("jpeg", "nv12"):
            raise ValueError("format must be jpeg or nv12")
        host = self.link.current
        if not host:
            raise BoardError("未选择主板")
        self.link.ensure_master(host)  # AuthRequired / BoardError go to the caller
        with self.cond:
            if self.proc and self.proc.poll() is None and self.host == host:
                if self.format != format:
                    raise BoardError("请先关闭摄像头再切换采集格式")
                self.viewed_at = time.monotonic()
                return self.status()
            self._stop_locked("")
            self.generation += 1
            generation = self.generation
        if not self.release_done.wait(timeout=10):
            raise BoardError("上一次摄像头采集尚未退出，请稍后重试")
        with self.cond:
            if not self._current(generation):
                return self.status()  # closed or board switched while waiting for release
            proc = subprocess.Popen(self.link.ssh_args(host, camera_command(scale, fps, format)), stdin=subprocess.PIPE,
                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, **self.link.ssh_options(host))
            self.proc, self.host = proc, host
            self.format = format
            self.state, self.message = "starting", "正在打开摄像头…"
            self.viewed_at = time.monotonic()
            self.arrivals.clear()
        threading.Thread(target=self._read, args=(generation, proc), daemon=True).start()
        threading.Thread(target=self._beat, args=(generation, proc), daemon=True).start()
        return self.status()

    def stop(self, message: str = "已关闭") -> dict:
        with self.cond:
            self._stop_locked(message)
        return self.status()

    def _stop_locked(self, message: str) -> None:
        self.generation += 1
        proc, self.proc = self.proc, None
        if proc and proc.poll() is None:
            self.release_done.clear()
            threading.Thread(target=self._release, args=(proc,), daemon=True).start()
        if self.state != "off" or message:
            self.state, self.message = "off", message
        self.frame = None
        self.cond.notify_all()

    def _release(self, proc: subprocess.Popen) -> None:
        try:
            self._let_go(proc)
        finally:
            self.release_done.set()

    @staticmethod
    def _let_go(proc: subprocess.Popen) -> None:
        """Closing stdin is the board's cue to stop streaming; force it only if it hangs."""
        try:
            proc.stdin.close()
        except OSError:
            pass
        try:
            proc.wait(timeout=8)
        except subprocess.TimeoutExpired:
            proc.terminate()
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=2)

    def wait_frame(self, after: int, timeout: float = 3.0) -> tuple[int, int, int, bytes, str] | None:
        """The newest frame past `after`, waiting up to `timeout`. Asking counts as watching."""
        deadline = time.monotonic() + timeout
        with self.cond:
            self.viewed_at = time.monotonic()
            while not (self.frame and self.frame[0] > after) and self.state in ("starting", "live"):
                left = deadline - time.monotonic()
                if left <= 0:
                    break
                self.cond.wait(left)
            self.viewed_at = time.monotonic()
            return self.frame if self.frame and self.frame[0] > after else None

    def _current(self, generation: int) -> bool:
        return generation == self.generation

    def _note(self, generation: int, text: str, failed: bool = False) -> None:
        with self.cond:
            if not self._current(generation):
                return
            if failed:
                self.state = "error"
            if failed or self.state != "live":
                self.message = text
            self.cond.notify_all()
        self.link.publish({"type": "board_log", "source": "board", "level": "error" if failed else "info",
                           "logger": "camera", "message": text[:260]})

    def _read(self, generation: int, proc: subprocess.Popen) -> None:
        try:
            while True:
                head = _read_exact(proc.stdout, 12)
                if head is None:
                    break
                kind, (width, height, length) = head[:4], struct.unpack("<HHI", head[4:])
                if length > self.MAX_RECORD:
                    raise ValueError("摄像头帧超过长度上限")
                payload = _read_exact(proc.stdout, length)
                if payload is None:
                    break
                if kind == b"NOTE":
                    text = payload.decode("utf-8", "replace")
                    self._note(generation, text, failed=text.startswith("采集失败"))
                elif kind in (b"NV12", b"JPEG"):
                    if not width or not height or width % 2 or height % 2 or width * height > 1920 * 1080:
                        raise ValueError("摄像头帧尺寸不符")
                    frame = zlib.decompress(payload) if kind == b"NV12" else payload
                    if kind == b"NV12" and len(frame) != width * height * 3 // 2:
                        raise ValueError("摄像头帧尺寸或长度不符")
                    if kind == b"JPEG" and not (frame.startswith(b"\xff\xd8") and frame.endswith(b"\xff\xd9")):
                        raise ValueError("摄像头 JPEG 不完整")
                    with self.cond:
                        if not self._current(generation):
                            break
                        self.seq += 1
                        self.format = "jpeg" if kind == b"JPEG" else "nv12"
                        self.frame = (self.seq, width, height, frame, self.format)
                        self.state, self.message = "live", ""
                        self.arrivals.append(time.monotonic())
                        self.cond.notify_all()
                else:
                    raise ValueError("未知摄像头记录类型")
        except (OSError, ValueError, zlib.error) as exc:
            self._note(generation, f"采集失败：{exc}", failed=True)
            # A producer can keep writing after a bad record. Do not wait forever on a pipe
            # nobody drains while the heartbeat still tells that producer the viewer is alive.
            proc.terminate()
        rc = proc.wait()
        with self.cond:
            if not self._current(generation):
                return
            self.proc = None
            if self.state != "error":
                self.state = "error"
                self.message = "板端摄像头连接已断开" + (f"（code={rc}）" if rc else "")
            self.frame = None
            self.cond.notify_all()

    def _beat(self, generation: int, proc: subprocess.Popen) -> None:
        while True:
            time.sleep(self.BEAT_S)
            with self.cond:
                if not self._current(generation) or proc.poll() is not None:
                    return
                idle = time.monotonic() - self.viewed_at > self.VIEWER_IDLE_S
            if idle:
                self.stop("没有页面在看，画面已自动关闭")
                return
            try:
                proc.stdin.write(b"\n")
                proc.stdin.flush()
            except (OSError, ValueError):
                return
