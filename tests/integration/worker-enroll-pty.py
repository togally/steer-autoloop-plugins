import errno
import fcntl
import os
import pty
import select
import subprocess
import sys
import termios
import time


node, entry, mode = sys.argv[1:]
code = os.environ.pop("STEER_FIXTURE_CODE").encode()
master, slave = pty.openpty()


def controlling_terminal():
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)


child = subprocess.Popen(
    [node, entry],
    stdin=slave if mode == "terminal" else subprocess.PIPE,
    stdout=slave,
    stderr=slave,
    preexec_fn=controlling_terminal,
)
os.close(slave)
if mode == "pipe":
    child.stdin.write(code + b"\n")
    child.stdin.close()

buffer = b""
sent_code = mode == "pipe"
selected = False
deadline = time.monotonic() + 15
try:
    while child.poll() is None and time.monotonic() < deadline:
        ready, _, _ = select.select([master], [], [], 0.1)
        if not ready:
            continue
        try:
            chunk = os.read(master, 4096)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            break
        buffer += chunk
        if not sent_code and "输入隐藏".encode() in buffer:
            os.write(master, code + b"\r")
            sent_code = True
        if not selected and "请选择一台引擎".encode() in buffer:
            os.write(master, b"1\r")
            selected = True
    exit_code = child.wait(timeout=1)
    if exit_code or not selected:
        raise RuntimeError(buffer.replace(code, b"<fixture>").decode(errors="replace"))
finally:
    if child.poll() is None:
        child.kill()
        child.wait()
    os.close(master)
