"""Cache only a trusted archive. Every job expands its own dependency tree."""
import ctypes
import hashlib
import json
from pathlib import Path
import shutil
import sys
import stat
import zipfile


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


def extract_dependencies(sha, dest):
    from isolation import extended
    if not cache_ready(sha):
        raise ValueError('Dependency archive mismatch')
    if (dest/'node_modules').exists():
        raise ValueError('Expected a fresh workspace')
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
