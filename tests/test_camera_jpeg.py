"""Hardware producer lifecycle checked without requiring board libraries locally."""
import io
from pathlib import Path
import struct
import sys
from types import SimpleNamespace
import threading
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import board_camera_jpeg as camera


class JpegCaptureTests(unittest.TestCase):
    def fake_gst(self, payload=b'\xff\xd8image\xff\xd9', error=None):
        buffer = Mock()
        buffer.get_size.return_value = len(payload)
        buffer.extract_dup.return_value = payload
        sample = Mock()
        sample.get_buffer.return_value = buffer
        sample.get_caps.return_value.get_structure.return_value.get_value.side_effect = lambda key: {'width': 1920, 'height': 1080}[key]
        sink = Mock()
        sink.emit.return_value = sample
        pipeline = Mock()
        pipeline.get_by_name.return_value = sink
        pipeline.get_bus.return_value.pop_filtered.return_value = error
        gst = SimpleNamespace(init=Mock(), parse_launch=Mock(return_value=pipeline),
                              State=SimpleNamespace(PLAYING=1, NULL=0),
                              StateChangeReturn=SimpleNamespace(FAILURE=-1),
                              MessageType=SimpleNamespace(ERROR=1, EOS=2), MSECOND=1000000, SECOND=1000000000)
        return gst, pipeline

    def run_capture(self, gst, output, alive):
        modules = {'gi': SimpleNamespace(require_version=Mock()), 'gi.repository': SimpleNamespace(Gst=gst)}
        with patch.dict(sys.modules, modules):
            camera.capture(output, 1, 10, 80, alive)

    def test_hardware_frames_use_the_binary_protocol_and_always_release_camera(self):
        gst, pipeline = self.fake_gst()
        output, alive = io.BytesIO(), threading.Event()
        alive.set()
        original = camera.record
        def received(*args):
            original(*args)
            alive.clear()
        with patch.object(camera, 'record', side_effect=received):
            self.run_capture(gst, output, alive)
        kind, width, height, length = struct.unpack('<4sHHI', output.getvalue()[:12])
        self.assertEqual((kind, width, height), (b'JPEG', 1920, 1080))
        self.assertEqual(output.getvalue()[12:], b'\xff\xd8image\xff\xd9')
        self.assertEqual(length, len(output.getvalue()) - 12)
        description = gst.parse_launch.call_args.args[0]
        self.assertIn('device=/dev/video12', description)
        self.assertIn('mppjpegenc', description)
        self.assertIn('max-size-buffers=1', description)
        self.assertIn('drop=true', description)
        self.assertEqual(pipeline.set_state.call_args.args, (gst.State.NULL,))

    def test_mpp_error_and_incomplete_frame_both_release_camera(self):
        error = Mock(type=1)
        error.parse_error.return_value = (SimpleNamespace(message='encoder busy'), 'MPP')
        for kwargs, expected in (({'error': error}, 'encoder busy'), ({'payload': b'truncated'}, '完整 JPEG')):
            with self.subTest(kwargs=kwargs):
                gst, pipeline = self.fake_gst(**kwargs)
                alive = threading.Event()
                alive.set()
                with self.assertRaisesRegex(RuntimeError, expected):
                    self.run_capture(gst, io.BytesIO(), alive)
                self.assertEqual(pipeline.set_state.call_args.args, (gst.State.NULL,))

    def test_closing_ssh_stdin_releases_the_capture_loop(self):
        alive = threading.Event()
        alive.set()
        with patch.object(camera.select, 'select', return_value=([sys.stdin.buffer], [], [])), \
                patch.object(camera.os, 'read', return_value=b''):
            camera.heartbeat(alive)
        self.assertFalse(alive.is_set())

    def test_lost_heartbeat_expires_even_if_ssh_stays_open(self):
        alive = threading.Event()
        alive.set()
        with patch.object(camera.select, 'select', return_value=([], [], [])), \
                patch.object(camera.time, 'monotonic', side_effect=[0, 11]):
            camera.heartbeat(alive)
        self.assertFalse(alive.is_set())


if __name__ == '__main__':
    unittest.main()
