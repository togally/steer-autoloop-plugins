"""只回收与已登记原件相同的构建副本，不执行依赖，不递归删除目录。"""
from contextlib import contextmanager
import gzip
import hashlib
import io
import json
import os
import re
import stat
import sys
import tarfile


def identity(fd):
    info = os.fstat(fd)
    return f'{info.st_dev}-{info.st_ino}'


workspace, base, sha = sys.argv[1:]
plan = json.load(sys.stdin)
ids = plan['ids']
flags = os.O_RDONLY | os.O_NOFOLLOW
directory = flags | os.O_DIRECTORY
root = os.open(workspace, directory)
build = os.open('.steer-build', directory, dir_fd=root)
if (identity(root) != ids['root'] or identity(build) != ids['build']
        or os.path.realpath(workspace) != workspace or os.path.realpath(base) != base):
    sys.exit(1)


@contextmanager
def descend(parent, parts):
    fd = os.dup(parent)
    try:
        for part in parts:
            if part in ('', '.', '..') or '/' in part or '\\' in part:
                raise ValueError()
            child = os.open(part, directory, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def regular(parent, name):
    stream = os.fdopen(os.open(name, flags | os.O_NONBLOCK, dir_fd=parent), 'rb')
    info = os.fstat(stream.fileno())
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        stream.close()
        raise ValueError()
    return stream


def unchanged(parent, name, info):
    current = os.stat(name, dir_fd=parent, follow_symlinks=False)
    return os.path.samestat(info, current) and info.st_ctime_ns == current.st_ctime_ns


def discard(parent, name, expected, limit, original=None):
    # 逐块比较，避免同时展开多份 Node 或整个依赖目录。
    try:
        with regular(parent, name) as stream:
            info = os.fstat(stream.fileno())
            if info.st_size > limit:
                return
            for _ in range(info.st_size // 131072 + 1):
                if stream.read(131072) != expected.read(131072):
                    return
            if original and not original(info):
                return
            if unchanged(parent, name, info):
                os.unlink(name, dir_fd=parent)
                if parent == root:
                    print(name, flush=True)
    except (OSError, ValueError):
        pass


def discard_copies(web, copies):
    prefix = copies['prefix'].split('/')
    if len(prefix) != 3 or prefix[0] != 'code':
        return
    sensitive = re.compile(copies['sensitive'] + r'|ghp_\w{20}|github_pat_\w{20}'
                           r'|(?:token|password|secret|api[_-]?key)["\x27]?\s*[=:]', re.I)
    with descend(root, prefix) as repo:
        if identity(repo) != copies['repo']:
            return
        for relative, digest in copies['files']:
            *parts, name = relative.split('/')
            if name in ('', '.', '..') or '\\' in name:
                continue
            try:
                with descend(repo, parts) as source, descend(web, parts) as target, regular(source, name) as src:
                    info = os.fstat(src.fileno())
                    if info.st_size > 8 << 20:
                        continue
                    data = src.read(info.st_size + 1)
                    if len(data) != info.st_size or hashlib.sha256(data).hexdigest() != digest:
                        continue
                    if b'\0' in data or sensitive.search(data.decode('utf-8')):
                        continue
                    # 删除前重查两端的目录与原件，任何替换、链接或消失都保留副本。
                    def original(copy):
                        if (info.st_dev != copy.st_dev or info.st_mode != copy.st_mode
                                or info.st_uid != copy.st_uid or os.path.samestat(info, copy)):
                            return False
                        with descend(root, prefix + parts) as current, descend(root, ['.steer-build', 'web'] + parts) as dest:
                            return (identity(current) == identity(source) and identity(dest) == identity(target)
                                    and unchanged(current, name, info))

                    discard(target, name, io.BytesIO(data), info.st_size, original)
            except (OSError, ValueError):
                continue


with regular(None, base+'.tgz') as src:
    deps = src.read((60 << 20)+1)
with regular(None, base+'.node.gz') as src:
    runtime = src.read((60 << 20)+1)
digest = hashlib.sha256(deps)
digest.update(runtime)
if digest.hexdigest() != sha:
    sys.exit(1)
discard(root, '.steer-node.gz', io.BytesIO(runtime), len(runtime))
discard(root, '.steer-web-'+os.path.basename(base)+'.tgz', io.BytesIO(deps), len(deps))
with gzip.GzipFile(fileobj=io.BytesIO(runtime)) as gz:
    discard(build, 'node', gz, 256 << 20)
del runtime
try:
    web = os.open('web', directory, dir_fd=build)
    if identity(web) != ids['web']:
        sys.exit(0)
except OSError:
    sys.exit(0)
# 仅使用经核验的归档成员名，逐段打开目录且禁止穿过符号链接。
with tarfile.open(fileobj=io.BytesIO(deps), mode='r|gz') as tgz:
    for member in tgz:
        parts = member.name.split('/')
        if parts[0] != 'node_modules' or len(parts) < 2 or any(p in ('', '.', '..') for p in parts):
            continue
        if not (member.isfile() or member.issym()) or member.size > 64 << 20:
            continue
        try:
            with descend(web, parts[:-1]) as parent:
                name = parts[-1]
                if member.isfile():
                    discard(parent, name, tgz.extractfile(member), member.size)
                elif os.readlink(name, dir_fd=parent) == member.linkname:
                    os.unlink(name, dir_fd=parent)
        except (OSError, ValueError):
            pass
if plan['copies']:
    try:
        discard_copies(web, plan['copies'])
    except (OSError, ValueError):
        pass
