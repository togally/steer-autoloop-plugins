"""仅在执行器启动前，用同任务、同仓库、同路径的相同内容节省新检出的物理占用。"""
import contextlib
import ctypes
import errno
import os
from pathlib import Path
import re
import stat
import struct
import sys
import time


lib = ctypes.CDLL(None, use_errno=True)
lib.acl_get_fd.restype = ctypes.c_void_p
flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
round_name = re.compile(r'round-[A-Za-z0-9]{6}')
uid = os.getuid()
# macOS sys/attr.h 中的创建、修改和访问时间。保留本轮检出的纳秒精度。
times = struct.pack('=HHIIIII', 5, 0, 0x1600, 0, 0, 0, 0)


@contextlib.contextmanager
def directory(parent, name):
    fd = os.open(name, flags | os.O_DIRECTORY, dir_fd=parent)
    try:
        s = os.fstat(fd)
        if s.st_uid != uid or s.st_mode & 0o022 or s.st_dev != device:
            raise PermissionError()
        yield fd
    finally:
        os.close(fd)


def attributes(fd):
    # 不改带 ACL、资源叉、隔离标记或其他扩展属性的文件。
    acl = lib.acl_get_fd(fd)
    if acl:
        lib.acl_free(ctypes.c_void_p(acl))
        return None
    if ctypes.get_errno() != errno.ENOENT:
        return None
    buf = ctypes.create_string_buffer(512)
    size = lib.flistxattr(fd, buf, 512, 0)
    if size == 0:
        return b''
    if size < 0 or buf.raw[:size] != b'com.apple.provenance\0':
        return None
    size = lib.fgetxattr(fd, b'com.apple.provenance', buf, 512, 0, 0)
    return buf.raw[:size] if size > 0 else None


def plain(s):
    return (stat.S_ISREG(s.st_mode) and s.st_uid == uid and s.st_dev == device
            and s.st_nlink == 1 and not s.st_flags and not s.st_mode & 0o7022
            and 65536 <= s.st_size <= 64 << 20)


def properties(s):
    return s.st_mode, s.st_uid, s.st_gid, s.st_size


def unchanged(before, after):
    return (os.path.samestat(before, after) and before.st_ctime_ns == after.st_ctime_ns
            and before.st_mtime_ns == after.st_mtime_ns and plain(after))


def identical(a, b):
    while True:
        block = a.read(131072)
        if block != b.read(131072):
            return False
        if not block:
            return True


def share(old, new, name, scratch, prefix):
    current = os.stat(name, dir_fd=new, follow_symlinks=False)
    if not plain(current):
        return False
    source = os.stat(name, dir_fd=old, follow_symlinks=False)
    if not plain(source) or properties(source) != properties(current):
        return False
    with os.fdopen(os.open(name, flags, dir_fd=old), 'rb') as origin, \
            os.fdopen(os.open(name, flags, dir_fd=new), 'rb') as target:
        a, b = origin.fileno(), target.fileno()
        if not unchanged(source, os.fstat(a)) or not unchanged(current, os.fstat(b)):
            return False
        meta = attributes(b)
        stamp = ctypes.create_string_buffer(52)
        if meta is None or attributes(a) != meta or lib.fgetattrlist(b, times, stamp, 52, 0):
            return False
        # 在工作区外建立独立的写时复制文件。系统不支持克隆时不退化成全量复制或硬链接。
        tmp = temporary
        if lib.fclonefileat(a, scratch, tmp, 0):
            return False
        try:
            with os.fdopen(os.open(tmp, flags, dir_fd=scratch), 'rb') as clone:
                fd = clone.fileno()
                info = os.fstat(fd)
                if (not plain(info) or properties(info) != properties(current)
                        or attributes(fd) != meta or not identical(clone, target)
                        or lib.fsetattrlist(fd, times, stamp.raw[4:], 48, 0)
                        or os.fstat(fd).st_mtime_ns != current.st_mtime_ns):
                    return False
                if (not unchanged(source, os.fstat(a)) or
                        not unchanged(current, os.stat(name, dir_fd=new, follow_symlinks=False))):
                    return False
                if prefix not in announced:
                    # 首次替换前通知父进程。即使本轮被中止，也只需刷新对应 Git 索引。
                    print(prefix, flush=True)
                    announced.add(prefix)
                # 仅替换当前进程新检出的文件，不写旧轮次。替换失败时原件仍在。
                os.replace(tmp, name, src_dir_fd=scratch, dst_dir_fd=new)
                tmp = None
                return True
        finally:
            if tmp is not None:
                os.unlink(tmp, dir_fd=scratch)


def visit(old, new, scratch, prefix, depth=0):
    global remaining
    if depth > 64:
        return
    with os.scandir(new) as entries:
        for entry in entries:
            remaining -= 1
            if remaining < 0 or time.monotonic() >= deadline:
                return
            if entry.name.startswith('.') or entry.name == 'node_modules':
                continue
            try:
                if entry.is_dir(follow_symlinks=False):
                    with directory(old, entry.name) as a, directory(new, entry.name) as b:
                        visit(a, b, scratch, prefix, depth+1)
                elif entry.is_file(follow_symlinks=False):
                    share(old, new, entry.name, scratch, prefix)
            except OSError:
                continue


def main(root, inode, name, prefixes):
    global device, deadline, remaining, temporary, announced
    if (sys.platform != 'darwin' or not uid or not root.is_absolute() or root.resolve() != root
            or not re.fullmatch(r'\.steer-clone-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', name)
            or not round_name.fullmatch(root.name) or root.parent.parent.name != '.steer-tasks'
            or not re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', root.parent.name)):
        return
    device = root.stat().st_dev
    temporary, announced = name.encode(), set()
    deadline, remaining = time.monotonic()+8, 50000
    with directory(None, root.parent) as task, directory(task, root.name) as scratch:
        if str(os.fstat(scratch).st_ino) != inode:
            return
        # 只读最近的同任务兄弟目录。前轮缺失、正在替换或含链接时跳过。
        prior = []
        with os.scandir(task) as entries:
            for entry in entries:
                if (entry.name != root.name and round_name.fullmatch(entry.name)
                        and entry.is_dir(follow_symlinks=False)):
                    prior.append((entry.stat(follow_symlinks=False).st_mtime_ns, entry.name))
        if not prior:
            return
        with directory(task, max(prior)[1]) as old:
            for prefix in prefixes:
                if not re.fullmatch(r'(?:code|docs)/[\w-]+/[\w.-]+', prefix) or prefix.split('/')[-1] in ('.', '..'):
                    continue
                try:
                    with contextlib.ExitStack() as stack:
                        a, b = old, scratch
                        for part in ['workspace', *prefix.split('/')]:
                            a = stack.enter_context(directory(a, part))
                            b = stack.enter_context(directory(b, part))
                        visit(a, b, scratch, prefix)
                except OSError:
                    continue


if __name__ == '__main__':
    main(Path(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4:])
