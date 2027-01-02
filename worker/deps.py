"""Trusted archive, plus an exclusively leased, verified dependency tree."""
import ctypes
import hashlib
import json
import os
import re
import shutil
import stat
import sys
import time
import zipfile
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path


def digest(path):
    h = hashlib.sha256()
    with path.open('rb') as stream:
        for part in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(part)
    return h.hexdigest()


CACHE = Path('verified-electron.zip')


def cache_ready(sha):
    return (CACHE.is_file() and not CACHE.is_symlink() and
            not CACHE.stat().st_mode & stat.S_IWUSR and digest(CACHE) == sha)


def install(sha):
    incoming = Path('electron.zip')
    if incoming.is_symlink() or CACHE.is_symlink() or digest(incoming) != sha:
        raise ValueError('Dependency archive mismatch')
    # Keep just one verified, read-only dependency bundle across jobs.
    if CACHE.exists():
        CACHE.chmod(0o600)
    try:
        incoming.replace(CACHE)
    finally:
        if CACHE.exists():
            CACHE.chmod(0o400)
    # Migrate the old writable tree only after replacement is verified.
    from isolation import remove_tree
    legacy = Path(sys.executable).parent / ('deps-' + sha[:16])
    if legacy.is_dir() and not legacy.is_symlink() and not getattr(legacy, 'is_junction', lambda: False)():
        if ({entry.name for entry in legacy.iterdir()} == {'bundle', 'lock.sha256', 'node_modules'}
                and (legacy/'bundle').read_text() == sha):
            remove_tree(legacy)


def _extract(dest):
    from isolation import extended
    with zipfile.ZipFile(CACHE) as archive:
        if digest(dest/'package-lock.json') != archive.read('lock.sha256').decode('ascii'):
            raise ValueError('Refresh the Windows dependencies for this lockfile')
        # Preserve free space for the runtime, renderer cache, Chromium and logs.
        required = sum(i.file_size for i in archive.infolist()) + 3 * 1024**3
        if shutil.disk_usage(dest).free < required:
            raise RuntimeError('Insufficient space for isolated dependencies')
        print('Extracting private dependencies', flush=True)
        for entry in archive.infolist():
            if entry.filename.startswith('node_modules/'):
                archive.extract(entry, extended(dest))
        electron = extended(dest) / 'node_modules/electron'
        with archive.open('runtime.zip') as source, zipfile.ZipFile(source) as runtime:
            runtime.extractall(electron/'dist')
        (electron/'path.txt').write_text('electron.exe')


LIMIT = 4 * 1024**3


def _volume(dest):
    # FILE_SUPPORTS_BLOCK_REFCOUNTING. The same-volume directory handoff
    # works on both NTFS and ReFS without creating a single file link.
    result = dict(volume='unknown', blockClone=False)
    if os.name == 'nt':
        name = ctypes.create_unicode_buffer(64)
        flags = ctypes.c_ulong()
        if ctypes.windll.kernel32.GetVolumeInformationW(
                str(dest.absolute().anchor), None, 0, None, None, ctypes.byref(flags), name, len(name)):
            result.update(volume=name.value, blockClone=bool(flags.value & 0x08000000))
    return result


def _plain(info, directory):
    if (getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
            or not (stat.S_ISDIR if directory else stat.S_ISREG)(info.st_mode)):
        raise ValueError('Refusing linked or special dependency entry')


def _slot(base, sha):
    if not re.fullmatch('[a-f0-9]{64}', sha):
        raise ValueError('Invalid dependency key')
    base.mkdir(exist_ok=True)
    _plain(base.lstat(), True)
    slot = base / sha
    slot.mkdir(exist_ok=True)
    _plain(slot.lstat(), True)
    return slot


@contextmanager
def _reference(dest):
    # Only paths from the authenticated ZIP can supply missing files.
    with zipfile.ZipFile(CACHE) as archive:
        if digest(dest/'package-lock.json') != archive.read('lock.sha256').decode('ascii'):
            raise ValueError('Refresh the Windows dependencies for this lockfile')
        with archive.open('runtime.zip') as stream, zipfile.ZipFile(stream) as runtime:
            files = {}
            for source, prefix in [(archive, ''), (runtime, 'electron/dist/')]:
                for entry in source.infolist():
                    if source is archive and not entry.filename.startswith('node_modules/'):
                        continue
                    if entry.is_dir():
                        continue
                    name = prefix + (entry.filename.removeprefix('node_modules/') if source is archive else entry.filename)
                    if ('\\' in name or ':' in name or any(x in ('', '.', '..') for x in name.split('/'))):
                        raise ValueError('Invalid dependency archive path')
                    files[name] = entry
            files['electron/path.txt'] = None
            yield files, archive, runtime


def _inventory(root, files):
    # DirEntry.stat uses directory metadata on Windows, avoiding per-file opens.
    _plain(root.lstat(), True)
    dirs = set()
    for name in files:
        parent = name.rpartition('/')[0]
        while parent and parent not in dirs:
            dirs.add(parent)
            parent = parent.rpartition('/')[0]
    pending = [(str(root), '')]
    actual = {}
    extras = []
    while pending:
        path, prefix = pending.pop()
        with os.scandir(path) as entries:
            for item in entries:
                name = prefix + item.name
                is_dir = item.is_dir(follow_symlinks=False)
                info = item.stat(follow_symlinks=False)
                _plain(info, is_dir)
                if not is_dir and info.st_nlink > 1:
                    raise ValueError('Refusing multiply linked dependencies')
                if is_dir:
                    pending.append((item.path, name + '/'))
                    if name not in dirs:
                        extras.append(item.path)
                elif name in files:
                    actual[name] = (info.st_size, info.st_mtime_ns)
                else:
                    os.unlink(item.path)
    for folder in reversed(extras):
        os.rmdir(folder)
    return actual


def _hash(stream):
    # Most package files are tiny. Keep reads bounded for the large binaries.
    data = stream.read(65536)
    result = hashlib.sha256(data)
    if len(data) == 65536:
        while part := stream.read(1024 * 1024):
            result.update(part)
    return result.digest()


def _read_group(root, group):
    result = []
    for name in group:
        path = os.path.join(root, name.replace('/', os.sep))
        with open(path, 'rb', buffering=0) as f:
            if os.fstat(f.fileno()).st_nlink != 1:
                raise ValueError('Refusing multiply linked dependencies')
            result.append((name, _hash(f)))
    return result


def _restore(dest, strict, borrowed=0, template=None):
    # On return discard generated files and repair obvious edits. On checkout
    # trust neither timestamps nor any worker-created manifest: compare every
    # file with the verified archive, even same-size backdated mutations.
    from isolation import extended
    root = extended(dest) / 'node_modules'
    with _reference(dest) as (files, archive, runtime):
        expected = {name: info.file_size if info else len(b'electron.exe')
                    for name, info in files.items()}
        size = sum(expected.values())
        if size > LIMIT:
            raise ValueError('Oversize template')
        if template is not None:
            template.rename(dest/'node_modules')
        actual = _inventory(root, files)
        repair = {name for name, n in expected.items()
                  if name not in actual or actual[name][0] != n
                  or (not strict and actual[name][1] >= borrowed)}
        def source(name):
            return runtime if name.startswith('electron/dist/') else archive

        if strict:
            # Bound both the number of in-flight reads and memory per thread.
            names = [name for name in files if name not in repair]
            with ThreadPoolExecutor(max_workers=4) as pool:
                batches = (names[i:i+256] for i in range(0, len(names), 256))
                for group in pool.map(lambda group: _read_group(str(root), group), batches):
                    for name, value in group:
                        if files[name] is None:
                            check = hashlib.sha256(b'electron.exe').digest()
                        else:
                            with source(name).open(files[name]) as f:
                                check = _hash(f)
                        if check != value:
                            repair.add(name)
        for name in repair:
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            # Never write through a link. Remove the job's name first.
            path.unlink(missing_ok=True)
            with path.open('xb') as out:
                if files[name] is None:
                    out.write(b'electron.exe')
                else:
                    with source(name).open(files[name]) as f:
                        shutil.copyfileobj(f, out)
        return size, len(repair)


def extract_dependencies(sha, dest, cache_root=None):
    start = time.monotonic()
    info = dict(strategy='archive', hit=False, **_volume(dest))
    if not cache_ready(sha):
        raise ValueError('Dependency archive mismatch')
    _plain(dest.lstat(), True)
    _plain((dest/'package-lock.json').lstat(), False)
    if os.path.lexists(dest/'node_modules'):
        raise ValueError('Expected a fresh workspace')
    if cache_root is not None:
        slot = _slot(cache_root, sha)
        template = slot / 'node_modules'
        if os.path.lexists(template):
            _plain(template.lstat(), True)
            if shutil.disk_usage(dest).free < 3 * 1024**3:
                raise RuntimeError('Insufficient space for isolated dependencies')
            size, repaired = _restore(dest, True, template=template)
            info.update(strategy='exclusive', hit=True, bytes=size, repaired=repaired)
    if not info['hit']:
        _extract(dest)
    if cache_root is not None:
        # The stamp is only a hint for eager cleanup, never proof of integrity.
        (dest.parent/'.deps-checkout').write_text(str(time.time_ns()), encoding='ascii')
    info.update(seconds=round(time.monotonic()-start, 3))
    return info


def return_dependencies(dest, cache_root, sha):
    """Called by the supervisor only after all descendants have exited."""
    start = time.monotonic()
    result = dict(returned=False)
    try:
        stamp = dest.parent/'.deps-checkout'
        if cache_root is None or not stamp.exists():
            return result
        _plain(dest.lstat(), True)
        _plain(stamp.lstat(), False)
        _plain((dest/'package-lock.json').lstat(), False)
        if stamp.stat().st_size > 24 or not cache_ready(sha):
            raise ValueError('Invalid dependency lease')
        slot = _slot(cache_root, sha)
        if os.path.lexists(slot/'node_modules'):
            raise ValueError('Template already exists')
        size, repaired = _restore(dest, False, int(stamp.read_text('ascii')))
        marker = slot/'size.bytes'
        marker.unlink(missing_ok=True)
        with marker.open('x', encoding='ascii') as f:
            f.write(str(size + len(str(size))))
        (dest/'node_modules').rename(slot/'node_modules')
        result.update(returned=True, bytes=size, repaired=repaired)
    except Exception as error:
        # Failure is a cache miss. Normal workspace cleanup owns any leftovers.
        result.update(reason=type(error).__name__)
    finally:
        result.update(seconds=round(time.monotonic()-start, 3))
    return result


def uploaded(job):
    from uuid import UUID
    if str(UUID(job)) != job:
        raise ValueError('Invalid job id')
    archive = Path(job + '.zip')
    if archive.is_symlink():
        raise ValueError('Refusing linked evidence')
    size = archive.stat().st_size
    archive.unlink()
    print('QiuTest uploaded evidence removed, bytes:', size, flush=True)


if __name__ == '__main__':
    if sys.platform != 'win32' or ctypes.windll.shell32.IsUserAnAdmin():
        sys.exit('Non-elevated Windows only')
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    action, sha = sys.argv[1:]
    if action == 'check':
        print('ready' if cache_ready(sha) else 'missing')
    elif action == 'install':
        install(sha)
    elif action == 'uploaded':
        uploaded(sha)
    elif action == 'source':
        path = Path('source.zip')
        print('ready' if path.exists() and digest(path) == sha else 'missing')
    elif action == 'runtime':
        try:
            with zipfile.ZipFile('source.zip') as source, zipfile.ZipFile('runtime.zip') as bundle:
                ready = (json.loads(source.read('manifest.json'))['commit'] ==
                         json.loads(bundle.read('runtime-manifest.json'))['qiugeCommit'])
        except (OSError, KeyError, ValueError, zipfile.BadZipFile):
            ready = False
        print('ready' if ready else 'missing')
    else:
        raise ValueError('Unknown dependency operation')
