"""Windows-only adapters. Imported lazily so Unix hosts keep their native tools."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

# Return only ASCII addresses and prefix lengths, regardless of the UI language.
NETWORKS = r"""
$ErrorActionPreference = 'Stop'
$rows = foreach ($nic in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
    if ($nic.OperationalStatus -ne 'Up' -or $nic.NetworkInterfaceType -in 'Loopback','Tunnel','Ppp') {continue}
    foreach ($ip in $nic.GetIPProperties().UnicastAddresses) {
        if ($ip.Address.AddressFamily -eq 'InterNetwork' -and $ip.IPv4Mask) {
            [pscustomobject]@{address=$ip.Address.ToString(); mask=$ip.IPv4Mask.ToString()}
        }
    }
}
ConvertTo-Json -InputObject @($rows) -Compress
"""


def addresses():
    result = subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', NETWORKS],
                            capture_output=True, check=True, timeout=12, text=True, encoding='ascii',
                            errors='replace', creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    rows = json.loads(result.stdout)
    if not isinstance(rows, list):
        raise ValueError('Invalid network list')
    return [(row['address'], row['mask']) for row in rows if isinstance(row, dict) and 'address' in row and 'mask' in row]


def git_ssh():
    git = shutil.which('git.exe')
    roots = [Path(git).resolve().parents[1]] if git else []
    for key, folder in [('ProgramFiles', 'Git'), ('LOCALAPPDATA', 'Programs/Git')]:
        if os.environ.get(key):
            roots.append(Path(os.environ[key]) / folder)
    for root in roots:
        client = root / 'usr/bin/ssh.exe'
        if client.is_file():
            return str(client)
    return None


def ssh_client(password=False):
    # Git's MSYS OpenSSH runs the bundled POSIX askpass helper without cmd.exe
    # expanding password characters. Native OpenSSH is sufficient for key auth.
    bundled = git_ssh()
    if password and not bundled:
        raise OSError('使用网页密码登录需要安装 Git for Windows（含 OpenSSH），也可用 SSH 密钥连接')
    client = bundled or shutil.which('ssh.exe')
    if not client:
        raise OSError('未找到 SSH，请安装 Git for Windows 或 Windows OpenSSH 客户端')
    return client


def options(password):
    opts = {'creationflags': getattr(subprocess, 'CREATE_NO_WINDOW', 0)}
    if password is not None:
        helper = Path(__file__).with_name('windows_askpass.sh').resolve()
        opts['env'] = dict(os.environ, SSH_ASKPASS=helper.as_posix(), SSH_ASKPASS_REQUIRE='force',
                           DISPLAY='robotlab:0', ROBOTLAB_SSH_PASSWORD=password)
    return opts


def stop_event(port, create=False):
    """Per-session Windows event. Never terminate a process by port or PID."""
    import ctypes
    from ctypes import wintypes
    import hashlib
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.CreateEventW.argtypes = [wintypes.LPVOID, wintypes.BOOL, wintypes.BOOL, wintypes.LPCWSTR]
    kernel.CreateEventW.restype = wintypes.HANDLE
    kernel.OpenEventW.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR]
    kernel.OpenEventW.restype = wintypes.HANDLE
    kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel.WaitForSingleObject.restype = wintypes.DWORD
    kernel.SetEvent.argtypes = kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    root = str(Path(__file__).resolve().parents[1]).casefold()
    key = hashlib.sha256(root.encode()).hexdigest()[:16]
    name = f'Local\\RobotLab-{key}-{port}'
    handle = kernel.CreateEventW(None, True, False, name) if create else kernel.OpenEventW(2, False, name)
    if not handle:
        if not create and ctypes.get_last_error() == 2:
            return False
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if create:
            if kernel.WaitForSingleObject(handle, 0xffffffff) != 0:
                raise ctypes.WinError(ctypes.get_last_error())
        elif not kernel.SetEvent(handle):
            raise ctypes.WinError(ctypes.get_last_error())
        return True
    finally:
        kernel.CloseHandle(handle)


def watch_stop(server):
    stop_event(server.server_address[1], create=True)
    server.shutdown()


def service(command, no_board=False):
    import time
    import urllib.request
    import webbrowser
    import preflight
    url = 'http://127.0.0.1:8769/'
    root = Path(__file__).resolve().parents[1]
    def ready():
        try:
            with urllib.request.urlopen(url + 'api/health', timeout=1) as response:
                return json.load(response).get('transport') == 'local_http_sse'
        except (OSError, ValueError, AttributeError):
            return False

    if command == 'status':
        print('运行中' if ready() else '未运行')
        return 0
    if command in ('start', 'restart'):
        preflight.check()
    if command in ('restart', 'stop'):
        if stop_event(8769):
            for _ in range(60):
                if not ready():
                    break
                time.sleep(.2)
            else:
                raise RuntimeError('服务尚未退出，请稍后重试')
        elif ready():
            raise RuntimeError('端口上运行的是另一个目录或旧版服务，请从原目录停止')
        if command == 'stop':
            return 0
    if not ready():
        logs = Path(os.environ.get('LOCALAPPDATA', Path.home())) / 'RobotLab'
        logs.mkdir(parents=True, exist_ok=True)
        path = logs / 'server.log'
        args = [sys.executable, '-X', 'utf8', '-u', str(root / 'server.py')]
        if no_board:
            args.append('--no-board')
        with path.open('ab') as log:
            proc = subprocess.Popen(args, cwd=root, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                                    creationflags=subprocess.CREATE_NO_WINDOW)
        for _ in range(75):
            if proc.poll() is not None:
                raise RuntimeError(f'服务启动失败，请检查端口 8769 和日志 {path}')
            if ready():
                break
            time.sleep(.2)
        else:
            raise RuntimeError(f'服务未响应，请查看 {path}')
    print(url)
    webbrowser.open(url)
    return 0
