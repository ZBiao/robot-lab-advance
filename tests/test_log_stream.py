import io
import json
import subprocess
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import log_stream


class LogStreamTests(unittest.TestCase):
    def test_terminal_styles_are_removed_even_across_read_boundaries(self):
        text = ('\x1b[2m2026-11-27T11:59:10.755821Z\x1b[0m '
                '\x1b[32m INFO\x1b[0m voiced::robot: DOA base turn submitted '
                '\x1b[3msrc_global_deg\x1b[0m\x1b[2m=\x1b[0m90.29037475585938 中文')
        expected = '2026-11-27T11:59:10.755821Z  INFO voiced::robot: DOA base turn submitted src_global_deg=90.29037475585938 中文'
        for split in range(len(text) + 1):
            plain = log_stream.PlainLogText()
            self.assertEqual(plain.clean(text[:split]) + plain.clean(text[split:]), expected)
        plain = log_stream.PlainLogText()
        self.assertEqual(plain.clean('\x1b]8;;https://example.com\x07链接\x1b]8;;\x1b\\\r\x00'), '链接')

    def test_commands_preserve_quoted_filter_and_allow_only_log_reads(self):
        command = log_stream.log_command("journalctl -u voiced -f -n 0 -o cat | grep 'DOA base turn submitted'")
        self.assertIn("--no-pager", command)
        self.assertIn("grep --line-buffered 'DOA base turn submitted'", command)
        self.assertEqual(log_stream.log_command('tail -F -n 100 /tmp/robot.log'), 'tail -F -n 100 /tmp/robot.log')
        for bad in ('', 'reboot', 'journalctl --rotate', 'journalctl --vacuum-time=1s', 'tail -f x; reboot', 'journalctl | sh', 'journalctl > /tmp/x', 'journalctl -u', 'tail -n nope x', 'journalctl\nreboot'):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                log_stream.log_command(bad)
        # Shell syntax inside a quoted argument remains literal data.
        self.assertIn("'$(reboot)'", log_stream.log_command("journalctl | grep '$(reboot)'"))

    def test_stream_emits_lines_end_status_and_rejects_stale_board(self):
        class Link:
            current = '192.0.2.8'
            def ensure_master(self, host): pass
            def ssh_args(self, host, remote):
                return [sys.executable, '-u', '-c', "print('\\x1b[32m中文日志\\x1b[0m');print('<script>text</script>')"]
        class Handler:
            server = SimpleNamespace(link=Link())
            wfile = io.BytesIO()
            def send_response(self, status): self.status = status
            def send_header(self, *args): pass
            def end_headers(self): pass
        handler = Handler()
        log_stream.stream(handler, 'journalctl -f', '192.0.2.8')
        records = [json.loads(line) for line in handler.wfile.getvalue().splitlines()]
        self.assertEqual(records[0], {'state': 'running'})
        self.assertEqual([r['line'] for r in records if 'line' in r], ['中文日志', '<script>text</script>'])
        self.assertEqual(records[-1], {'state': 'ended', 'exit_code': 0})
        with self.assertRaises(ValueError):
            log_stream.stream(handler, 'journalctl -f', '192.0.2.9')

    def test_remote_pipeline_exits_on_stdin_close(self):
        command = "exec " + sys.executable + " -u -c 'import time; print(\"ready\",flush=True); time.sleep(60)'"
        proc = subprocess.Popen([sys.executable, '-u', '-c', log_stream.REMOTE, command], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        try:
            self.assertEqual(proc.stdout.readline(), b'ready\n')
            proc.stdin.close()
            self.assertEqual(proc.wait(timeout=3), 241)  # sys.exit(-SIGTERM), shell status
        finally:
            if proc.poll() is None: proc.kill();proc.wait()
            proc.stdout.close()

    def test_multiple_commands_are_multiplexed_with_labels_and_nonzero_exit(self):
        class Link:
            current = '192.0.2.8'
            calls = []
            def ensure_master(self, host): pass
            def ssh_args(self, host, remote):
                self.calls.append(remote)
                text = 'voice' if 'voiced' in remote else 'robot'
                return [sys.executable, '-u', '-c', f"print('{text}');raise SystemExit({3 if text == 'voice' else 0})"]
        class Handler:
            server = SimpleNamespace(link=Link())
            wfile = io.BytesIO()
            def send_response(self, status): pass
            def send_header(self, *args): pass
            def end_headers(self): pass
        handler = Handler()
        tasks = [{'name': '语音', 'command': 'journalctl -u voiced -f'}, {'name': '动作', 'command': 'journalctl -u robotd -f'}]
        log_stream.stream(handler, tasks, '192.0.2.8')
        records = [json.loads(line) for line in handler.wfile.getvalue().splitlines()]
        self.assertIn({'line': 'voice', 'label': '语音'}, records)
        self.assertIn({'line': 'robot', 'label': '动作'}, records)
        self.assertEqual(records[-1], {'state': 'ended', 'exit_code': 3})
        self.assertEqual(len(handler.server.link.calls), 2)
        for bad in ([], [{'name': 'bad', 'command': 'reboot'}], [tasks[0], tasks[0]], [tasks[0], {'name': 'bad', 'command': 'reboot'}]):
            with self.assertRaises(ValueError):
                log_stream.stream(handler, bad, '192.0.2.8')
        self.assertEqual(len(handler.server.link.calls), 2, 'validate the entire selection before starting any command')
