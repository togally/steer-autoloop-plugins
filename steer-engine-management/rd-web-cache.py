"""只比对预置包中的原始字节，不解包、不执行依赖，不递归删除构建目录。"""
import gzip
import hashlib
import io
import os
import stat
import sys
import tarfile

workspace, base, sha, inode = sys.argv[1:]
flags = os.O_RDONLY | os.O_NOFOLLOW
directory = flags | os.O_DIRECTORY
root = os.open(workspace, directory)
build = os.open('.steer-build', directory, dir_fd=root)
if str(os.fstat(build).st_ino) != inode or os.path.realpath(base) != base:
    sys.exit(1)


def regular(parent, name):
    stream = os.fdopen(os.open(name, flags | os.O_NONBLOCK, dir_fd=parent), 'rb')
    info = os.fstat(stream.fileno())
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        stream.close()
        raise ValueError()
    return stream


def discard(parent, name, expected, limit):
    # 逐块比较，避免同时展开多份 Node 或整个依赖目录。
    try:
        with regular(parent, name) as stream:
            info = os.fstat(stream.fileno())
            if info.st_size > limit:
                return
            for _ in range(info.st_size // 131072 + 1):
                if stream.read(131072) != expected.read(131072):
                    return
            current = os.stat(name, dir_fd=parent, follow_symlinks=False)
            if os.path.samestat(info, current) and info.st_ctime_ns == current.st_ctime_ns:
                os.unlink(name, dir_fd=parent)
                if parent == root:
                    print(name, flush=True)
    except (OSError, ValueError):
        pass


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
        parent = os.dup(web)
        try:
            for part in parts[:-1]:
                child = os.open(part, directory, dir_fd=parent)
                os.close(parent)
                parent = child
            name = parts[-1]
            if member.isfile():
                discard(parent, name, tgz.extractfile(member), member.size)
            elif os.readlink(name, dir_fd=parent) == member.linkname:
                os.unlink(name, dir_fd=parent)
        except OSError:
            pass
        finally:
            os.close(parent)
