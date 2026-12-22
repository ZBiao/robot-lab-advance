"""Cross-platform coverage for Windows dispatch, SSH and discovery."""
import json
import subprocess
import sys
import unittest
from unittest.mock import patch
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT), str(ROOT / 'scripts')]
import board_link
import launch
import windows_runtime


class RuntimeTests(unittest.TestCase):
    def test_windows_interfaces(self):
        rows = [{'address': ip, 'mask': mask} for ip, mask in [
            ('192.168.1.22', '255.255.255.0'), ('192.168.1.23', '255.255.255.0'),
            ('10.8.0.1', '255.255.0.0'), ('127.0.0.1', '255.255.255.0'),
            ('192.168.9.8', '255.255.252.0')]]
        with patch.object(sys, 'platform', 'win32'), patch.object(subprocess, 'run') as run:
            run.return_value.stdout = json.dumps(rows)
            self.assertEqual([str(net) for net in board_link.local_subnets()], ['192.168.1.0/24', '192.168.8.0/22'])
            self.assertEqual(run.call_args.args[0][0], 'powershell.exe')
            run.return_value.stdout = '[]'
            self.assertEqual(board_link.local_subnets(), [])
            run.side_effect = FileNotFoundError()
            with self.assertRaisesRegex(board_link.BoardError, 'PowerShell'):
                board_link.local_subnets()

    def test_launch_dispatch(self):
        with patch.object(sys, 'argv', ['launch.py', '--no-board']):
            with patch.object(sys, 'platform', 'win32'), patch.object(windows_runtime, 'service') as service:
                launch.main()
                service.assert_called_once_with('start', True)
            with patch.object(sys, 'platform', 'darwin'), patch.object(subprocess, 'call') as call:
                launch.main()
                self.assertEqual(call.call_args.args[0][1:], ['scripts/local_service.py', 'start', '--no-board'])
            with patch.object(sys, 'platform', 'linux'), patch('os.execv') as execute:
                launch.main()
                self.assertEqual(execute.call_args.args[1][1:], [str(ROOT / 'server.py'), '--no-board'])

    def test_windows_ssh_auth_and_binary_data(self):
        host = '192.0.2.8'
        link = board_link.BoardLink(lambda event: None, initial=host)
        password = 'a b%&中文'
        with patch.object(sys, 'platform', 'win32'), patch.object(windows_runtime, 'git_ssh', return_value='C:/Git/usr/bin/ssh.exe'), patch.object(subprocess, 'run') as run:
            run.return_value = subprocess.CompletedProcess([], 0, b'OK', b'')
            args = link.ssh_args(host, 'true')
            self.assertIn('BatchMode=yes', args)
            self.assertNotIn('Control', ' '.join(args))
            link.passwords[host] = password
            link.run(host, 'cat', input=b'\x00\xff')
            for call in run.call_args_list:
                self.assertNotIn(password, ' '.join(call.args[0]))
                self.assertEqual(call.kwargs['env']['ROBOTLAB_SSH_PASSWORD'], password)
                self.assertEqual(call.kwargs['env']['SSH_ASKPASS_REQUIRE'], 'force')
            self.assertEqual(run.call_args.kwargs['input'], b'\x00\xff')
            run.return_value = subprocess.CompletedProcess([], 255, b'', b'Permission denied')
            with self.assertRaises(board_link.AuthRequired):
                link.ensure_master(host)
            self.assertNotIn(host, link.passwords)
        with patch.object(sys, 'platform', 'win32'), patch.object(windows_runtime, 'git_ssh', return_value=None), patch.object(windows_runtime.shutil, 'which', return_value='ssh.exe'):
            self.assertEqual(link.ssh_args(host, 'true')[0], 'ssh.exe')
            link.passwords[host] = password
            with self.assertRaisesRegex(board_link.BoardError, 'Git for Windows'):
                link.ensure_master(host)

    def test_unix_ssh_still_uses_control_path(self):
        link = board_link.BoardLink(lambda event: None, initial='192.0.2.8')
        for platform in ('darwin', 'linux'):
            with patch.object(sys, 'platform', platform):
                self.assertIn('ControlPath=/tmp/robotlab-%C', link.ssh_args(link.current, 'true'))
                self.assertEqual(link.ssh_options(link.current), {})

    @unittest.skipUnless(sys.platform == 'win32', 'Windows kernel event')
    def test_windows_native_stop_event(self):
        import threading
        import time
        thread = threading.Thread(target=windows_runtime.stop_event, args=(48769, True), daemon=True)
        thread.start()
        for _ in range(50):
            if windows_runtime.stop_event(48769):
                break
            time.sleep(.02)
        thread.join(2)
        self.assertFalse(thread.is_alive())
