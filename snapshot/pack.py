"""Mac controller-side packer. Only regular files opened beneath the Git root are read."""
from contextlib import nullcontext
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


def entries(names):
    # Git paths are sorted. Retain just the directory chain of the current file.
    # A new pass reopens it from the root to catch replaced files or directories.
    dirs = [("", os.open(".", os.O_RDONLY | os.O_DIRECTORY))]
    try:
        for name in names:
            parts = name.split("/")
            depth = 1
            while depth < min(len(parts), len(dirs)) and dirs[depth][0] == parts[depth - 1]:
                depth += 1
            while len(dirs) > depth:
                os.close(dirs.pop()[1])
            try:
                for part in parts[depth - 1:-1]:
                    child = os.open(part, os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY, dir_fd=dirs[-1][1])
                    dirs.append((part, child))
            except OSError as error:
                if error.errno not in (errno.ENOENT, errno.ENOTDIR, errno.ELOOP):
                    raise
                yield name, None, parts[-1]
                continue
            yield name, dirs[-1][1], parts[-1]
    finally:
        for _, fd in dirs:
            os.close(fd)


def fingerprint(info):
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns, info.st_mode)


def inventory(names):
    result = {}
    for name, parent, leaf in entries(names):
        if parent is None:
            continue
        try:
            info = os.stat(leaf, dir_fd=parent, follow_symlinks=False)
        except FileNotFoundError:
            continue
        if stat.S_ISREG(info.st_mode):
            result[name] = fingerprint(info)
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
    with (zipfile.ZipFile(path, "x") if path else nullcontext()) as archive:
        for name, parent, leaf in entries(original):
            if parent is None:
                raise ValueError("Worktree changed during capture")
            metadata = original[name]
            h = hashlib.sha256()
            fd = os.open(leaf, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
            with os.fdopen(fd, "rb") as stream, (archive.open(member("files/" + name), "w") if archive else nullcontext()) as output:
                if fingerprint(os.fstat(stream.fileno())) != metadata:
                    raise ValueError("Worktree changed during capture")
                tail = b""
                for block in iter(lambda: stream.read(1024 * 1024), b""):
                    window = tail + block
                    if b"-----BEGIN " in window and KEY_MARKER.search(window):
                        raise ValueError("Private key material in snapshot source")
                    tail = window[-128:]
                    if output:
                        output.write(block)
                    h.update(block)
            files.append({"path": name, "sha256": h.hexdigest(), "size": metadata[2],
                          "executable": bool(metadata[5] & stat.S_IXUSR)})
        manifest = json.dumps({"version": 1, "commit": source["commit"], "files": files,
                               "deleted": deleted}, ensure_ascii=False).encode("utf-8")
        if len(manifest) > MAX_MANIFEST:
            raise ValueError("Snapshot manifest limit exceeded")
        if archive:
            archive.writestr(member(MANIFEST), manifest)
    if original != inventory(names):
        raise ValueError("Worktree changed during capture")
    result = {"files": len(files), "sourceDigest": hashlib.sha256(manifest).hexdigest()}
    for item in files:
        if item["path"] == "tests/shortcutAccelerator.test.ts":
            result["sourceProof"] = item["sha256"]
    if path:
        with open(path, "rb") as archive:
            result["sha256"] = digest(archive)
    return result


if __name__ == "__main__":
    os.umask(0o077)
    print(json.dumps(pack(None if sys.argv[1] == "--digest" else sys.argv[1], json.load(sys.stdin))))
