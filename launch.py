"""Unified entry point for Robot Lab on Windows, macOS and Ubuntu."""
from pathlib import Path
import argparse
import subprocess
import sys

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / 'scripts'))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', nargs='?', default='start', choices=['start', 'stop', 'restart', 'status', 'update'])
    parser.add_argument('--no-board', action='store_true')
    args = parser.parse_args()
    flags = ['--no-board'] if args.no_board else []
    if sys.version_info < (3, 10):
        parser.error('需要 Python 3.10 或更高版本')
    if sys.platform == 'win32':
        import windows_runtime
        if args.command == 'update':
            import update
            return update.main()
        return windows_runtime.service(args.command, args.no_board)
    if sys.platform == 'darwin':
        script = ['scripts/update.py'] if args.command == 'update' else ['scripts/local_service.py', args.command, *flags]
        return subprocess.call([sys.executable, *script], cwd=ROOT)
    if args.command != 'start':
        parser.error('Linux 保留前台运行方式，使用 Ctrl+C 停止，使用 git pull --ff-only 更新')
    import os
    os.execv(sys.executable, [sys.executable, str(ROOT / 'server.py'), *flags])


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except (OSError, RuntimeError, ValueError) as exc:
        print(exc, file=sys.stderr)
        raise SystemExit(1)
