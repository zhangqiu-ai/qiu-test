"""Stage locked Windows dependencies only. No app build or npm scripts on the controller."""
import base64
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
        subprocess.run(['/usr/bin/curl', '-q', '--proto', '=https', '--proto-redir', '=https',
                        '-fsSL', '--retry', '2', '--max-time', '180', '-o', part, url], check=True,
                       env=dict(PATH='/usr/bin:/bin', HOME=str(root)))
        if sha(part) != expected:
            raise ValueError('Digest mismatch: ' + name)
        part.replace(target)
    return target


NAME = r'(?:@[A-Za-z0-9][A-Za-z0-9_.-]*/)?[A-Za-z0-9][A-Za-z0-9_.-]*'
RANGE = rf'(?:npm:{NAME}@)?(?=.*[0-9*])[A-Za-z0-9 |~^*<>=+.\-]+'
DEPS = ('dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies')
GYP = '@electron/node-gyp'
GYP_REV = '06b29aafb7708acef8b3669835c8a7857ebc92d2'
GYP_SOURCE = 'git+ssh://git@github.com/electron/node-gyp.git#' + GYP_REV
GYP_SRI = 'sha512-CrYo6TntjpoMO1SHjl5Pa/JoUsECNqNdB7Kx49WLQpWzPw53eEITJ2Hs9fh/ryUYDn4pxZz11StaBYBrLFJdqg=='


def manifests(files, stage=None):
    # Check both manifests even on a hit. Never pass arbitrary project metadata,
    # npm configuration, workspaces, local paths or git transports to npm.
    project, lock = (json.loads(files[f]) for f in FILES)
    packages = lock['packages']
    root = packages['']
    if (lock['lockfileVersion'] != 3 or 'workspaces' in project or 'workspaces' in root
            or any(project.get(field, {}) != root.get(field, {}) for field in DEPS)):
        raise ValueError('Expected a matching standalone npm lockfile v3')
    for field in ('dependencies', 'devDependencies', 'optionalDependencies'):
        if any('node_modules/' + dep not in packages for dep in root.get(field, {})):
            raise ValueError('Missing direct dependency from npm lock')
    for name, override in project.get('overrides', {}).items():
        specs = override if isinstance(override, dict) else {name: override}
        if not re.fullmatch(NAME, name) or any(not re.fullmatch(NAME, key) or
                not re.fullmatch(RANGE, spec) for key, spec in specs.items()):
            raise ValueError('Unsupported npm override')
    for path, entry in packages.items():
        if ((path and not re.fullmatch(rf'node_modules/{NAME}(?:/node_modules/{NAME})*', path))
                or 'link' in entry or not re.fullmatch(r'\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.+-]+)?', entry['version'])):
            raise ValueError('Invalid npm package path or version')
        name = entry.get('name', path.split('node_modules/')[-1])
        if not re.fullmatch(NAME, name):
            raise ValueError('Invalid npm package name')
        for field in DEPS:
            for dep, spec in entry.get(field, {}).items():
                if (path == 'node_modules/@electron/rebuild' and field == 'dependencies' and dep == GYP
                        and spec == 'git+https://github.com/electron/node-gyp.git#' + GYP_REV
                        and packages['node_modules/' + GYP].get('integrity') == GYP_SRI):
                    if stage:
                        entry[field][dep] = 'file:' + str(stage / 'node-gyp.tgz')
                elif not re.fullmatch(NAME, dep) or not re.fullmatch(RANGE, spec):
                    raise ValueError('Unsupported npm dependency specification')
        if not path:
            continue
        if entry.get('inBundle') is True:
            parent, _, child = path.rpartition('/node_modules/')
            bundled = packages[parent].get('bundleDependencies', [])
            if (not parent or not isinstance(bundled, list) or child not in bundled
                    or 'resolved' in entry or 'integrity' in entry):
                raise ValueError('Expected a dependency embedded in a pinned parent')
            continue
        resolved = entry.get('resolved')
        integrity = entry.get('integrity', '')
        if path == 'node_modules/' + GYP and integrity == GYP_SRI and resolved == GYP_SOURCE:
            # This lock has a single historical git dependency. Never let npm clone
            # or prepare it. Only the already verified npm tarball is acceptable.
            if stage:
                key = base64.b64decode(GYP_SRI[7:]).hex()
                cached = Path.home() / '.npm/_cacache/content-v2/sha512' / key[:2] / key[2:4] / key[4:]
                if not cached.is_file() or cached.is_symlink():
                    raise ValueError('Missing pinned Electron node-gyp tarball in npm cache')
                data = cached.read_bytes()
                if hashlib.sha512(data).hexdigest() != key:
                    raise ValueError('Invalid Electron node-gyp tarball')
                (stage / 'node-gyp.tgz').write_bytes(data)
                entry['resolved'] = 'file:' + str(stage / 'node-gyp.tgz')
            continue
        filename = name.split('/')[-1] + '-' + entry['version'] + '.tgz'
        if (resolved != f'https://registry.npmjs.org/{name}/-/{filename}'
                or not re.fullmatch(r'sha512-[A-Za-z0-9+/]{86}==', integrity)):
            raise ValueError('Expected a SHA512-pinned npm registry tarball')
    safe = {k: root[k] for k in ('name', 'version', *DEPS) if k in root}
    safe['overrides'] = project.get('overrides', {})
    packages[''] = dict(safe)
    return safe, dict(lockfileVersion=3, packages=packages)


def install(pkg, node, files):
    for name, data in zip(FILES, manifests(files, pkg.parent)):
        (pkg / name).write_text(json.dumps(data), encoding='utf8')
    args = ['ci', '--ignore-scripts', '--os=win32', '--cpu=x64', '--include=optional',
            '--include=dev', '--no-audit', '--no-fund']
    stage = str(pkg.parent)
    env = dict(PATH=str(node.parent) + ':/usr/bin:/bin', HOME=stage, TMPDIR=stage,
               GIT_TERMINAL_PROMPT='0', GIT_CONFIG_NOSYSTEM='1', GIT_ALLOW_PROTOCOL='')
    subprocess.run([node.with_name('npm'), *args, '--prefer-offline', '--no-bin-links',
                    '--userconfig', '/dev/null', '--globalconfig', pkg.parent / 'empty.npmrc',
                    '--registry=https://registry.npmjs.org/', '--logs-dir', pkg.parent / 'logs',
                    '--cache', Path.home() / '.npm'],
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
    root.mkdir(parents=True, exist_ok=True)
    files = {name: (project / name).read_bytes() for name in FILES}
    lock = hashlib.sha256(files['package-lock.json']).hexdigest()
    manifests(files)
    if matches(home / 'electron.zip', lock):
        print('Staged', lock, sha(home / 'electron.zip'))
        return
    node = Path(json.loads((home / 'config.json').read_text())['node'])
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        pkg = Path(tmp) / 'pkg'
        pkg.mkdir()
        install(pkg, node, files)
        bundle(pkg, root, home / 'electron.part', lock)
    (home / 'electron.part').replace(home / 'electron.zip')
    print('Staged', lock, sha(home / 'electron.zip'))


def frozen(home, job):
    if str(UUID(job)) != job:
        raise ValueError('Invalid job ID')
    record = json.loads((home / 'jobs' / (job + '.json')).read_text())
    session = str(UUID(record['sessionId']))
    manual = (record['suite'] == 'manual' and record['mode'] == 'integration'
              and record['manual']['storage'] == 'persistent' and record['taskId'] == 'manual-' + session)
    automated = (record['suite'] == 'electron' and 'manual' not in record and not record.get('recover')
                 and record['mode'] in ('task', 'integration') and record['branch'] == 'qiutest/' + session
                 and re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}', record['taskId'])
                 and record['taskId'] != 'manual-' + session)
    if (record['id'] != job or record['platform'] != 'windows' or not (manual or automated)
            or not re.fullmatch('[0-9a-f]{40}', record['baseCommit'])
            or (record['mode'] == 'integration' and record['baseCommit'] != record['commit'])
            or record.get('cancelRequested') or record['status'] not in ('QUEUED', 'RUNNING')):
        raise ValueError('Expected an active Windows Electron or persistent manual job')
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
    manifests(files)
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
                node = Path(json.loads((home / 'config.json').read_text())['node'])
                install(pkg, node, files)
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
