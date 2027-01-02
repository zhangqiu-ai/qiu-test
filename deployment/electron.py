"""Stage locked Windows dependencies only. No app build or npm scripts on the controller."""
import fcntl
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from uuid import UUID
import zipfile

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'snapshot'))
from restore import MANIFEST, MAX_MANIFEST, MAX_BYTES, MAX_FILES, digest, validate_paths

FILES = ('package.json', 'package-lock.json')
ENGINE = '2ba551f319ab1df4bc874a89965d8b3641056773'
ENGINES = [
    ('query_engine.dll.node.gz', '818f03cb354f0d487f89dd82c5c3698ee5efc484d01eeb1153a031f3604091b4', 'query_engine-windows.dll.node'),
    ('schema-engine.exe.gz', '26694ecd43d78ced81a75b488f7b9283693ec06fd2229857c921be46d391bd5d', 'schema-engine-windows.exe'),
]


def sha(file):
    with file.open('rb') as stream:
        return digest(stream)


def fetch(root, name, url, expected):
    target = root / name
    if not target.exists() or sha(target) != expected:
        part = target.with_suffix('.part')
        subprocess.run(['curl', '-q', '--proto', '=https', '--proto-redir', '=https',
                        '-fsSL', '--retry', '2', '--max-time', '180', '-o', part, url], check=True)
        if sha(part) != expected:
            raise ValueError('Digest mismatch: ' + name)
        part.replace(target)
    return target


def install(pkg, node=None):
    args = ['ci', '--ignore-scripts', '--os=win32', '--cpu=x64', '--include=optional',
            '--include=dev', '--no-audit', '--no-fund']
    if node is None:
        subprocess.run(['npm', *args], cwd=pkg, check=True)
        return
    stage = str(pkg.parent)
    env = dict(PATH=str(node.parent) + ':/usr/bin:/bin', HOME=stage, TMPDIR=stage,
               GIT_TERMINAL_PROMPT='0', GIT_CONFIG_NOSYSTEM='1')
    subprocess.run([node.with_name('npm'), *args, '--prefer-offline', '--no-bin-links',
                    '--logs-dir', pkg.parent / 'logs', '--cache', Path.home() / '.npm'],
                   cwd=pkg, env=env, check=True, stdout=subprocess.DEVNULL,
                   stderr=subprocess.DEVNULL, timeout=420)


def bundle(pkg, root, output, lock):
    modules = pkg / 'node_modules'
    ver = json.loads((modules / 'electron/package.json').read_text())['version']
    if not re.fullmatch(r'[0-9]+[.][0-9]+[.][0-9]+(?:-[a-zA-Z0-9.-]+)?', ver):
        raise ValueError('Invalid Electron version')
    binary = f'electron-v{ver}-win32-x64.zip'
    runtime = fetch(root, 'electron.zip', f'https://github.com/electron/electron/releases/download/v{ver}/{binary}',
                    json.loads((modules / 'electron/checksums.json').read_text())[binary])
    if json.loads((modules / '@prisma/engines-version/package.json').read_text())['prisma']['enginesVersion'] != ENGINE:
        raise ValueError('Update pinned Windows Prisma engines and their digests')
    with zipfile.ZipFile(output, 'w', zipfile.ZIP_DEFLATED, compresslevel=1) as out:
        out.writestr('lock.sha256', lock)
        out.write(runtime, 'runtime.zip', compress_type=zipfile.ZIP_STORED)
        for name, expected, dest in ENGINES:
            source = fetch(root, name, f'https://binaries.prisma.sh/all_commits/{ENGINE}/windows/{name}', expected)
            out.writestr('node_modules/@prisma/engines/' + dest, gzip.decompress(source.read_bytes()))
        for folder, dirs, files in os.walk(modules):
            dirs[:] = [d for d in dirs if d != '.bin']
            for name in files:
                path = Path(folder) / name
                if not path.is_symlink() and name != '.DS_Store':
                    out.write(path, path.relative_to(pkg))


def provision(home, project):
    root = home / 'electron'
    pkg = root / 'pkg'
    pkg.mkdir(parents=True, exist_ok=True)
    lock = sha(project / 'package-lock.json')
    if not (pkg / 'node_modules').exists() or any(
            not (pkg / f).exists() or sha(pkg / f) != sha(project / f) for f in FILES):
        for name in FILES:
            shutil.copyfile(project / name, pkg / name)
        install(pkg)
    bundle(pkg, root, home / 'electron.part', lock)
    (home / 'electron.part').replace(home / 'electron.zip')
    print('Staged', lock, sha(home / 'electron.zip'))


def frozen(home, job):
    if str(UUID(job)) != job:
        raise ValueError('Invalid job ID')
    record = json.loads((home / 'jobs' / (job + '.json')).read_text())
    if (record['id'] != job or record['suite'] != 'manual' or record['platform'] != 'windows'
            or record['mode'] != 'integration' or record['manual']['storage'] != 'persistent'
            or record['taskId'] != 'manual-' + str(UUID(record['sessionId']))
            or record['baseCommit'] != record['commit'] or record.get('cancelRequested')
            or record['status'] not in ('QUEUED', 'RUNNING')):
        raise ValueError('Expected a persistent manual job')
    path = home / 'input' / (job + '.zip')
    if path.is_symlink() or not path.is_file():
        raise ValueError('Invalid frozen input')
    with path.open('rb') as stream:
        if digest(stream) != record['sha256']:
            raise ValueError('Snapshot digest mismatch')
        stream.seek(0)
        with zipfile.ZipFile(stream) as archive:
            entries = archive.infolist()
            if len(entries) > MAX_FILES + 1 or archive.getinfo(MANIFEST).file_size > MAX_MANIFEST:
                raise ValueError('Snapshot entry limit exceeded')
            raw = archive.read(MANIFEST)
            manifest = json.loads(raw)
            files = manifest['files']
            if (hashlib.sha256(raw).hexdigest() != record['sourceDigest']
                    or manifest['version'] != 1 or manifest['commit'] != record['commit']
                    or not re.fullmatch('[0-9a-f]{40}', manifest['commit'])
                    or len(entries) != len(files) + 1
                    or {e.filename for e in entries} != {MANIFEST, *('files/' + f['path'] for f in files)}
                    or sum(e.file_size for e in entries) > MAX_BYTES + MAX_MANIFEST):
                raise ValueError('Invalid snapshot manifest')
            validate_paths(f['path'] for f in files)
            validate_paths(manifest['deleted'])
            index = {f['path']: f for f in files}
            result = {}
            for name in FILES:
                info = archive.getinfo('files/' + name)
                if (info.file_size > MAX_MANIFEST or info.file_size != index[name]['size']
                        or stat.S_ISLNK(info.external_attr >> 16)):
                    raise ValueError('Invalid package manifest member')
                data = archive.read(info)
                if hashlib.sha256(data).hexdigest() != index[name]['sha256']:
                    raise ValueError('Package manifest digest mismatch')
                result[name] = data
            return result


def matches(path, lock):
    if not path.is_file() or path.is_symlink():
        return False
    with zipfile.ZipFile(path) as archive:
        return archive.getinfo('lock.sha256').file_size == 64 and archive.read('lock.sha256') == lock.encode()


def prepare(home, job):
    files = frozen(home, job)
    lock = hashlib.sha256(files['package-lock.json']).hexdigest()
    default = home / 'electron.zip'
    cache = home / 'electron-manual'
    cache.mkdir(exist_ok=True)
    if cache.is_symlink():
        raise ValueError('Invalid dependency cache')
    # Buildbot serializes Windows jobs. Also protect direct retries and atomic cache replacement.
    with (cache / '.lock').open('a') as guard:
        fcntl.flock(guard, fcntl.LOCK_EX)
        for old in cache.glob('stage-*'):
            if old.is_dir() and not old.is_symlink() and (old / '.owned').is_file():
                shutil.rmtree(old)
        with tempfile.TemporaryDirectory(dir=cache, prefix='stage-') as tmp:
            stage = Path(tmp)
            (stage / '.owned').touch()
            alternate = cache / 'bundle.zip'
            if matches(default, lock):
                source = default
            elif matches(alternate, lock):
                source = alternate
            else:
                if shutil.disk_usage(cache).free < 3 * 1024**3:
                    raise RuntimeError('Insufficient staging space')
                pkg = stage / 'pkg'
                pkg.mkdir()
                for name, data in files.items():
                    (pkg / name).write_bytes(data)
                node = Path(json.loads((home / 'config.json').read_text())['node'])
                install(pkg, node)
                # Reuse only binary downloads. fetch() checks the current pins and writes
                # replacements in stage, never in the provisioned dependency directory.
                for name in ['electron.zip', *(entry[0] for entry in ENGINES)]:
                    cached = home / 'electron' / name
                    if cached.is_file() and not cached.is_symlink():
                        os.link(cached, stage / name, follow_symlinks=False)
                bundle(pkg, stage, stage / 'bundle.zip', lock)
                (stage / 'bundle.zip').chmod(0o400)
                (stage / 'bundle.zip').replace(alternate)
                source = alternate
            # A link to the selected inode remains valid when a later job refreshes the cache.
            link = stage / 'input.zip'
            os.link(source, link, follow_symlinks=False)
            if not matches(link, lock):
                raise ValueError('Dependency archive changed while selecting')
            value = sha(link)
            sidecar = stage / 'digest'
            sidecar.write_text(value, encoding='ascii')
            target = home / 'input' / (job + '.electron.zip')
            if target.is_symlink() or target.with_suffix('.sha256').is_symlink():
                raise ValueError('Invalid dependency input')
            link.replace(target)
            sidecar.replace(target.with_suffix('.sha256'))
            return value


if __name__ == '__main__':
    os.umask(0o077)
    home = Path.home() / '.local/share/qiu-test'
    if len(sys.argv) == 1:
        provision(home, Path(json.loads((home / 'config.json').read_text())['project']))
    elif len(sys.argv) == 2:
        print(prepare(home, sys.argv[1]))
    else:
        sys.exit('Usage: electron.py [JOB_UUID]')
