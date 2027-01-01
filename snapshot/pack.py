"""Mac controller-side packer. Only regular files opened beneath the Git root are read."""
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import zipfile

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from restore import MANIFEST, MAX_BYTES, MAX_FILES, MAX_MANIFEST, digest, excluded, validate_paths

KEY_MARKER = re.compile(rb"(?m)^-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----")


def open_source(name):
    # Directory descriptors prevent dereferencing a symlink swapped in during capture.
    parent = os.open(".", os.O_RDONLY | os.O_DIRECTORY)
    try:
        parts = name.split("/")
        for part in parts[:-1]:
            child = os.open(part, os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY, dir_fd=parent)
            os.close(parent)
            parent = child
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        if stat.S_ISREG(os.fstat(fd).st_mode):
            return os.fdopen(fd, "rb")
        os.close(fd)
    except OSError as error:
        if error.errno not in (errno.ENOENT, errno.ENOTDIR, errno.ELOOP):
            raise
    finally:
        os.close(parent)
    return None


def fingerprint(source):
    info = os.fstat(source.fileno())
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns, info.st_mode)


def inventory(names):
    result = {}
    for name in names:
        source = open_source(name)
        if source is not None:
            with source:
                result[name] = fingerprint(source)
    return result


def member(name):
    # Fixed timestamps and attributes make the archive reproducible across repeated runs.
    info = zipfile.ZipInfo(name)
    info.compress_type = zipfile.ZIP_DEFLATED
    info.external_attr = (stat.S_IFREG | 0o600) << 16
    return info


def pack(path, source):
    names = [name for name in source["current"] if not excluded(name)]
    validate_paths(names)
    original = inventory(names)
    if len(original) > MAX_FILES or sum(s[2] for s in original.values()) > MAX_BYTES:
        raise ValueError("Snapshot size limit exceeded")
    deleted = [name for name in source["head"] if name not in original and not excluded(name)]
    validate_paths(deleted)
    files = []
    with zipfile.ZipFile(path, "x") as archive:
        for name, metadata in original.items():
            stream = open_source(name)
            if stream is None:
                raise ValueError("Worktree changed during capture")
            h = hashlib.sha256()
            with stream, archive.open(member("files/" + name), "w") as output:
                if fingerprint(stream) != metadata:
                    raise ValueError("Worktree changed during capture")
                tail = b""
                for block in iter(lambda: stream.read(1024 * 1024), b""):
                    if KEY_MARKER.search(tail + block):
                        raise ValueError("Private key material in snapshot source")
                    tail = block[-128:]
                    output.write(block)
                    h.update(block)
            files.append({"path": name, "sha256": h.hexdigest(), "size": metadata[2],
                          "executable": bool(metadata[5] & stat.S_IXUSR)})
        manifest = json.dumps({"version": 1, "commit": source["commit"], "files": files,
                               "deleted": deleted}, ensure_ascii=False).encode("utf-8")
        if len(manifest) > MAX_MANIFEST:
            raise ValueError("Snapshot manifest limit exceeded")
        archive.writestr(member(MANIFEST), manifest)
    if original != inventory(names):
        raise ValueError("Worktree changed during capture")
    with open(path, "rb") as archive:
        return {"files": len(files), "sha256": digest(archive)}


if __name__ == "__main__":
    os.umask(0o077)
    print(json.dumps(pack(sys.argv[1], json.load(sys.stdin))))
