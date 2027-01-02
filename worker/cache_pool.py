"""A single Windows builder leases the derived cache for one process tree at a time."""
from contextlib import contextmanager
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import time

GIB = 1024 ** 3
KEEP_FREE = 20 * GIB
BUDGET = 15 * GIB
LIMITS = {'deps': 3, 'builds': 5}
KEY = re.compile('[a-f0-9]{64}')


def plain(path, directory):
    s = path.lstat()
    return (not getattr(s, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
            and (stat.S_ISDIR(s.st_mode) if directory else stat.S_ISREG(s.st_mode) and s.st_nlink == 1))


def folder(path):
    path.mkdir(exist_ok=True)
    if not plain(path, True):
        raise ValueError('Unsafe cache directory')


def prune(root):
    """Run only while holding the exclusive pool lock. Unknown names are never collected."""
    from isolation import remove_tree
    entries = []
    removed = 0
    for name in LIMITS:
        parent = root/name
        folder(parent)
        for path in parent.iterdir():
            if not plain(path, True):
                continue
            if name == 'builds' and re.fullmatch(r'\.stage-[a-f0-9]{32}', path.name):
                # No other publisher is live under this lock.
                remove_tree(path)
                removed += 1
                continue
            if not KEY.fullmatch(path.name):
                continue
            marker = path/'size.bytes'
            if not marker.exists():
                if not any(path.iterdir()):
                    path.rmdir()
                continue
            if not plain(marker, False) or marker.stat().st_size > 20:
                continue
            raw = marker.read_bytes()
            if raw.isdigit():
                entries.append((path.stat().st_mtime_ns, path, int(raw)))
    entries.sort(reverse=True)
    keep = dict.fromkeys(LIMITS, 0)
    size = 0
    retained = []
    for _, path, length in entries:
        kind = path.parent.name
        if keep[kind] >= LIMITS[kind] or size + length > BUDGET:
            remove_tree(path)
            removed += 1
        else:
            retained.append((path, length))
            size += length
            keep[kind] += 1
    while retained and shutil.disk_usage(root).free < KEEP_FREE:
        path, length = retained.pop()
        remove_tree(path)
        size -= length
        keep[path.parent.name] -= 1
        removed += 1
    return dict(bytes=size, evicted=removed, **keep)


@contextmanager
def lease(enabled, metrics):
    os.environ.pop('QIUTEST_DERIVED_CACHE', None)
    if not enabled:
        yield None
        return
    import msvcrt
    handle = None
    root = Path(sys.executable).parent/'cache-v1'
    try:
        folder(root)
        lock = root/'.lease'
        if os.path.lexists(lock) and not plain(lock, False):
            raise ValueError('Unsafe cache lock')
        handle = lock.open('a+b')
        handle.seek(0)
        msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        metrics['cacheBefore'] = prune(root)
        # Leave space for a fresh tree, a build and temporary renderer/runtime files.
        if shutil.disk_usage(root).free < KEEP_FREE + 6 * GIB:
            raise OSError('Low cache headroom')
    except (OSError, ValueError) as exc:
        if handle:
            handle.close()
        metrics['cacheBypass'] = type(exc).__name__
        yield None
        return
    try:
        os.environ['QIUTEST_DERIVED_CACHE'] = str(root)
        yield root
    finally:
        os.environ.pop('QIUTEST_DERIVED_CACHE', None)
        try:
            metrics['cacheAfter'] = prune(root)
        except (OSError, ValueError) as exc:
            metrics['cacheSweepError'] = type(exc).__name__
        finally:
            handle.close()


def give_back(root, workspace, sha, metrics):
    # Never publish from an interrupted run or with a live browser process.
    if not root or metrics.get('activeProcesses') != 0:
        return
    from deps import return_dependencies
    started = time.monotonic()
    try:
        metrics['dependencyReturn'] = return_dependencies(workspace/'s', root/'deps', sha)
    except Exception as exc:
        metrics['dependencyReturn'] = dict(returned=False, error=type(exc).__name__)
    metrics['returnSeconds'] = round(time.monotonic()-started, 3)
