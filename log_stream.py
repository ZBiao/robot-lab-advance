"""Read-only board log commands and per-request SSH stream lifecycle."""
import json
import codecs
import queue
import shlex
import subprocess
import threading


class PlainLogText:
    """Remove terminal escapes, retaining state across bounded SSH reads."""
    def __init__(self):
        self.state = 'text'

    def clean(self, text):
        out = []
        for char in text:
            if self.state == 'escape':
                self.state = 'csi' if char == '[' else 'osc' if char == ']' else 'text'
            elif self.state == 'csi':
                if '@' <= char <= '~':
                    self.state = 'text'
            elif self.state == 'osc':
                if char == '\x07':
                    self.state = 'text'
                elif char == '\x1b':
                    self.state = 'osc_escape'
            elif self.state == 'osc_escape':
                self.state = 'text' if char == '\\' else 'osc'
            elif char == '\x1b':
                self.state = 'escape'
            elif char in '\n\t' or (ord(char) >= 32 and char != '\x7f'):
                out.append(char)
        return ''.join(out)


def log_command(command):
    if not isinstance(command, str) or not 0 < len(command.strip()) <= 2048 or '\n' in command or '\x00' in command:
        raise ValueError('请输入单行日志命令（最多 2048 字符）')
    lexer = shlex.shlex(command, posix=True, punctuation_chars='|;&<>')
    lexer.whitespace_split = True
    lexer.commenters = ''
    stages = [[]]
    for token in lexer:
        if token == '|':
            stages.append([])
        elif token in (';', '&', '&&', '||', '>', '>>', '<', '<<'):
            raise ValueError('只支持 journalctl / tail 日志读取和 grep 管道过滤')
        else:
            stages[-1].append(token)
    if not stages[0] or stages[0][0] not in ('journalctl', 'tail') or any(not s or s[0] != 'grep' for s in stages[1:]):
        raise ValueError('使用 journalctl 或 tail，可通过 | grep 过滤')
    first = stages[0]
    if first[0] == 'journalctl':
        flags = {'-f', '--follow', '--no-pager', '-b', '--boot', '-r', '--reverse', '-k', '--dmesg', '--utc', '-q', '--quiet'}
        values = {'-u', '--unit', '-n', '--lines', '-o', '--output', '--since', '--until', '-S', '-U', '-p', '--priority', '--identifier', '-t', '--grep', '-g'}
        i = 1
        while i < len(first):
            arg = first[i]
            key, sep, value = arg.partition('=')
            if arg in flags:
                i += 1
            elif key in values:
                if not sep:
                    i += 1
                    if i >= len(first):
                        raise ValueError('日志选项缺少参数：' + key)
                i += 1
            else:
                raise ValueError('不支持的 journalctl 选项：' + arg)
        if '--no-pager' not in first:
            first.append('--no-pager')
    else:
        i = 1
        while i < len(first):
            arg = first[i]
            if arg in ('-n', '-c', '--lines', '--bytes'):
                i += 1
                if i >= len(first) or not first[i].lstrip('+-').isdigit():
                    raise ValueError('tail 行数 / 字节数必须为整数')
            elif arg.startswith('-') and arg not in ('-f', '-F', '--follow', '--retry', '--follow=name', '--follow=descriptor'):
                raise ValueError('不支持的 tail 选项：' + arg)
            i += 1
    for stage in stages[1:]:
        if '--line-buffered' not in stage:
            stage.insert(1, '--line-buffered')
    return ' | '.join(shlex.join(stage) for stage in stages)


# stdin EOF means that the browser/local SSH client has gone away. Kill the
# entire remote pipeline, including journalctl and grep, rather than orphaning it.
REMOTE = '''import os,signal,subprocess,sys,threading
p=subprocess.Popen(sys.argv[1],shell=True,stdin=subprocess.DEVNULL,start_new_session=True)
def close():
    sys.stdin.buffer.read()
    try: os.killpg(p.pid,signal.SIGTERM)
    except ProcessLookupError: pass
threading.Thread(target=close,daemon=True).start()
sys.exit(p.wait())
'''


def stream(handler, command, host):
    link = handler.server.link
    if isinstance(command, list):
        if not 1 <= len(command) <= 50:
            raise ValueError('请选择 1～50 个日志标签')
        tasks = []
        names = set()
        for item in command:
            if not isinstance(item, dict) or not isinstance(item.get('name'), str) or not 0 < len(item['name']) <= 40 or item['name'] in names:
                raise ValueError('日志标签名称无效或重复')
            names.add(item['name'])
            tasks.append((item['name'], log_command(item.get('command'))))
    else:
        tasks = [(None, log_command(command))]
    if not host or host != link.current:
        raise ValueError('主板已切换，请重新开始查看')
    link.ensure_master(host)
    lines = queue.Queue(maxsize=256)
    processes, threads = [], []
    headers_sent = False
    def read(proc, label):
        decoder = codecs.getincrementaldecoder('utf-8')('replace')
        plain = PlainLogText()
        try:
            while True:
                line = proc.stdout.readline(4096)
                if not line:
                    break
                record = {'line': plain.clean(decoder.decode(line)).rstrip('\n')}
                if label is not None:
                    record['label'] = label
                try:
                    lines.put(record, timeout=1)
                except queue.Full:
                    pass
        finally:
            proc.stdout.close()
    try:
        for label, remote in tasks:
            options = link.ssh_options(host) if hasattr(link, 'ssh_options') else {}
            proc = subprocess.Popen(link.ssh_args(host, 'exec python3 -u -c ' + shlex.quote(REMOTE) + ' ' + shlex.quote(remote)),
                                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, **options)
            processes.append(proc)
            thread = threading.Thread(target=read, args=(proc, label), daemon=True)
            threads.append(thread)
            thread.start()
        handler.send_response(200)
        handler.send_header('Content-Type', 'application/x-ndjson; charset=utf-8')
        handler.send_header('Cache-Control', 'no-store')
        handler.send_header('Connection', 'close')
        handler.end_headers()
        headers_sent = True
        handler.close_connection = True
        def send(obj):
            handler.wfile.write((json.dumps(obj, ensure_ascii=False) + '\n').encode())
            handler.wfile.flush()
        send({'state': 'running'})
        reported = set()
        while host == link.current:
            try:
                send(lines.get(timeout=1))
            except queue.Empty:
                if all(not thread.is_alive() for thread in threads):
                    codes = [proc.wait(timeout=5) for proc in processes]
                    send({'state': 'ended', 'exit_code': next((code for code in codes if code), 0)})
                    break
                send({'heartbeat': True})
            if len(tasks) > 1:
                for index, proc in enumerate(processes):
                    code = proc.poll()
                    if code is not None and index not in reported:
                        reported.add(index)
                        send({'line': '命令已结束 · 退出码 ' + str(code), 'label': tasks[index][0]})
    except subprocess.TimeoutExpired:
        pass
    except OSError:
        if not headers_sent:
            raise
    finally:
        # Close every stdin first so all remote pipelines start shutting down together.
        for proc in processes:
            proc.stdin.close()
        for proc in processes:
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.terminate()
                try:
                    proc.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
        for thread in threads:
            thread.join(timeout=2)
