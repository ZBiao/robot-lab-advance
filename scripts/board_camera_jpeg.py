"""Temporary RK3576 self-path capture with Rockchip MPP JPEG encoding.

Sent over SSH, never installed. Requires the board's existing Python GI/GStreamer
and mppjpegenc plugin. Uses only /dev/video12; never changes services or sensor
controls. stdout uses the legacy <4sHHI> framing, with JPEG instead of NV12.
Closing stdin, a missing heartbeat, or a signal releases the pipeline.
"""
import argparse
from fractions import Fraction
import os
import select
import signal
import struct
import sys
import threading
import time

WIDTH, HEIGHT = 1920, 1080
HEARTBEAT_S = 10.0


def pipeline_description(scale, fps, quality):
    rate = Fraction(str(fps)).limit_denominator(1000)
    return (
        'v4l2src device=/dev/video12 io-mode=mmap ! '
        f'video/x-raw,format=NV12,width={WIDTH},height={HEIGHT} ! '
        'videorate drop-only=true ! '
        f'video/x-raw,framerate={rate.numerator}/{rate.denominator} ! '
        'queue max-size-buffers=1 max-size-bytes=0 max-size-time=0 leaky=downstream ! '
        f'mppjpegenc q-factor={quality} max-pending=2 width={WIDTH // scale} height={HEIGHT // scale} ! '
        'appsink name=frames sync=false max-buffers=1 drop=true'
    )


def record(output, kind, payload, width=0, height=0):
    output.write(kind + struct.pack('<HHI', width, height, len(payload)) + payload)
    output.flush()


def capture(output, scale, fps, quality, alive):
    # Import lazily: the desktop needs no GI/GStreamer installation.
    import gi
    gi.require_version('Gst', '1.0')
    from gi.repository import Gst
    Gst.init(None)
    pipeline = Gst.parse_launch(pipeline_description(scale, fps, quality))
    sink, bus = pipeline.get_by_name('frames'), pipeline.get_bus()
    try:
        if pipeline.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
            raise RuntimeError('硬件 JPEG 管线启动失败')
        last_frame = time.monotonic()
        while alive.is_set():
            message = bus.pop_filtered(Gst.MessageType.ERROR | Gst.MessageType.EOS)
            if message:
                if message.type == Gst.MessageType.ERROR:
                    error, debug = message.parse_error()
                    raise RuntimeError(f'{error.message} ({debug})')
                raise RuntimeError('硬件 JPEG 管线已结束')
            sample = sink.emit('try-pull-sample', 100 * Gst.MSECOND)
            if sample is None:
                if time.monotonic() - last_frame > 8:
                    raise RuntimeError('硬件 JPEG 管线 8 秒未出帧')
                continue
            buf = sample.get_buffer()
            payload = buf.extract_dup(0, buf.get_size())
            caps = sample.get_caps().get_structure(0)
            width, height = caps.get_value('width'), caps.get_value('height')
            if not payload.startswith(b'\xff\xd8') or not payload.endswith(b'\xff\xd9'):
                raise RuntimeError('编码器未输出完整 JPEG')
            record(output, b'JPEG', payload, width, height)
            last_frame = time.monotonic()
    finally:
        pipeline.set_state(Gst.State.NULL)
        pipeline.get_state(3 * Gst.SECOND)


def heartbeat(alive):
    last = time.monotonic()
    while alive.is_set():
        ready, _, _ = select.select([sys.stdin.buffer], [], [], 0.5)
        if ready:
            if not os.read(sys.stdin.fileno(), 1024):
                break
            last = time.monotonic()
        if time.monotonic() - last > HEARTBEAT_S:
            break
    alive.clear()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--scale', type=int, choices=(1, 2, 4), default=1)
    parser.add_argument('--fps', type=float, default=10)
    parser.add_argument('--quality', type=int, choices=range(1, 100), default=80)
    args = parser.parse_args()
    if not 0.5 <= args.fps <= 30:
        parser.error('fps must be between 0.5 and 30')
    # MPP may print native diagnostics to fd 1. Keep those off the binary stream.
    output = os.fdopen(os.dup(sys.stdout.fileno()), 'wb', buffering=0)
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    alive = threading.Event()
    alive.set()
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, lambda *_: alive.clear())
    threading.Thread(target=heartbeat, args=(alive,), daemon=True).start()
    try:
        record(output, b'NOTE', f'硬件 JPEG：/dev/video12，{args.fps:g} fps，quality={args.quality}，pid={os.getpid()}'.encode())
        capture(output, args.scale, args.fps, args.quality, alive)
        return 0
    except (BrokenPipeError, ConnectionResetError):
        return 0
    except Exception as exc:
        try:
            record(output, b'NOTE', f'采集失败：{type(exc).__name__}: {exc}'.encode())
        except OSError:
            pass
        return 1
    finally:
        alive.clear()
        output.close()


if __name__ == '__main__':
    sys.exit(main())
