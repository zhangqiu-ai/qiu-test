"""Reuse only generated files. A job always tests its own private copies."""
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import stat
from uuid import uuid4

LIMIT = 512 * 1024**2
FILE_LIMIT = 128 * 1024**2
SLOT = b'qt-________'  # Match the length of a disposable qt-<8 hex> directory.
OUTPUTS = {
    'node_modules/.prisma/client': {'index.js', 'schema.prisma', 'package.json',
                                    'query_engine-windows.dll.node'},
    'test-results/electron-build': {'main.js', 'index.mjs', 'package.json', 'icon.png'},
}
# Only flat files produced by the two pinned generators. Never cache DBs, logs or test evidence.
LEAF = re.compile(r'[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,140}\.(?:js|mjs|cjs|ts|json|map|wasm|node|png|prisma)')
RESERVED = re.compile(r'(?:con|prn|aux|nul|com[0-9]|lpt[0-9])\.', re.I)
OWNED = re.compile(r'(?:[0-9]{4}\.data|manifest\.json|seal\.sha256|size\.bytes)')
FAILURES = (OSError, ValueError, KeyError, TypeError, RecursionError, OverflowError)


def _sha(data):
    return hashlib.sha256(data).hexdigest()


def _inspect(path, folder=False):
    attrs = path.lstat()
    if (getattr(attrs, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT or
            not (stat.S_ISDIR(attrs.st_mode) if folder else
                 stat.S_ISREG(attrs.st_mode) and attrs.st_nlink == 1)):
        raise ValueError('Unexpected link or special file')
    return attrs.st_size


def _directory(path, create=False):
    if create and not path.exists():
        _directory(path.parent, True)
        path.mkdir()
    _inspect(path, True)
    if path.resolve(strict=True) != path.absolute():
        raise ValueError('Linked parent')


def _digest(path):
    _inspect(path)
    with path.open('rb') as handle:
        digest = hashlib.sha256()
        for chunk in iter(lambda: handle.read(1024**2), b''):
            digest.update(chunk)
        return digest.hexdigest()


def _read(path, limit):
    if _inspect(path) > limit:
        raise ValueError('Oversized build artifact')
    with path.open('rb') as handle:
        data = handle.read(limit + 1)
    if len(data) > limit:
        raise ValueError('Growing build artifact')
    return data


def _validate(names):
    if len(names) > 512 or len({name.lower() for name in names}) != len(names):
        raise ValueError('Unexpected artifact count or name collision')
    for name in names:
        directory, _, leaf = name.rpartition('/')
        if directory not in OUTPUTS or not LEAF.fullmatch(leaf) or RESERVED.match(leaf):
            raise ValueError('Unexpected artifact path')
    for directory, required in OUTPUTS.items():
        if not all(directory + '/' + leaf in names for leaf in required):
            raise ValueError('Incomplete build')


def _relocate(data, name, before, after):
    # Prisma embeds the generator and schema paths in JS. Replacing only the run
    # directory works for JSON escapes, file: URLs and native/slash-separated paths.
    if after in data or before.decode().encode('utf-16le') in data:
        raise ValueError('Ambiguous build path')
    if before in data:
        if not name.endswith(('.js', '.mjs', '.cjs', '.ts', '.json', '.map')):
            raise ValueError('Binary contains an absolute job path')
        data = data.replace(before, after)
    return data


class BuildCache:
    """The worker holds the cache lease through restore and publication."""

    def __init__(self, root, dest, source_digest, commit, electron_sha, node, env):
        self.root, self.dest = Path(root), Path(dest)
        self.key = None
        try:
            run = self.dest.parent.name
            if (not re.fullmatch(r'qt-[a-f0-9]{8}', run) or
                    not re.fullmatch(r'[a-f0-9]{64}', source_digest) or
                    not re.fullmatch(r'[a-f0-9]{64}', electron_sha) or
                    not re.fullmatch(r'[a-f0-9]{40}', commit)):
                return
            self.run = run.encode()
            # The snapshot covers uncommitted files too. Pin the actual binaries,
            # worker commands and sanitized build environment, not just the Git tip.
            inputs = [source_digest, commit, electron_sha, str(self.dest.parent.parent),
                      self.dest.name, platform.system(), platform.version(), platform.machine(),
                      str(node), _digest(Path(node)), _digest(Path('runtime.zip')),
                      _digest(Path(__file__)), _digest(Path(__file__).with_name('desktop.py')),
                      {k: v.replace(run, SLOT.decode()) for k, v in env.items()}]
            for name in ('package.json', 'package-lock.json', 'local_server/prisma/schema.prisma',
                         'prisma.config.ts', 'scripts/build-electron-test.mjs',
                         'scripts/patch-heroui-popover.mjs'):
                inputs.append(_digest(self.dest / name))
            self.key = _sha(json.dumps(inputs, sort_keys=True).encode())
        except FAILURES:
            pass

    def _owned(self, entry):
        _directory(entry)
        size = 0
        for item in entry.iterdir():
            if not OWNED.fullmatch(item.name):
                raise ValueError('Foreign cache entry')
            size += _inspect(item)
            if size > LIMIT:
                raise ValueError('Oversized build')
        return size

    def restore(self):
        if not self.key:
            return False
        stage = self.dest / ('.build-' + uuid4().hex)
        installed = []
        try:
            entry = self.root / self.key
            size = self._owned(entry)
            manifest = _read(entry / 'manifest.json', 256 * 1024)
            if (_read(entry / 'seal.sha256', 64) != _sha(manifest).encode() or
                    _read(entry / 'size.bytes', 20) != str(size).encode()):
                return False
            record = json.loads(manifest)
            files = record['files']
            if record['key'] != self.key or not isinstance(files, dict):
                return False
            _validate(files)
            _directory(self.dest)
            stage.mkdir()
            for dirname in OUTPUTS:
                output = self.dest / dirname
                _directory(output.parent, True)
                if os.path.lexists(output):
                    return False
                (stage / dirname).mkdir(parents=True)
            for index, (name, digest) in enumerate(files.items()):
                data = _read(entry / f'{index:04d}.data', FILE_LIMIT)
                if _sha(data) != digest:
                    return False
                (stage / name).write_bytes(_relocate(data, name, SLOT, self.run))
            # Validate every artifact before making either directory visible.
            entry.touch()
            for dirname in OUTPUTS:
                (stage / dirname).rename(self.dest / dirname)
                installed.append(dirname)
            return True
        except FAILURES:
            for dirname in reversed(installed):
                (self.dest / dirname).rename(stage / dirname)
            return False
        finally:
            shutil.rmtree(stage, ignore_errors=True)

    def save(self):
        if not self.key:
            return
        temp = self.root / ('.stage-' + uuid4().hex)
        try:
            _directory(self.root, True)
            names = []
            for dirname in OUTPUTS:
                directory = self.dest / dirname
                _directory(directory)
                names.extend(dirname + '/' + item.name for item in directory.iterdir())
            _validate(names)
            temp.mkdir()
            files = {}
            size = 0
            for index, name in enumerate(sorted(names)):
                data = _read(self.dest / name, FILE_LIMIT)
                size += len(data)
                if size > LIMIT - 256 * 1024:
                    return
                data = _relocate(data, name, self.run, SLOT)
                files[name] = _sha(data)
                (temp / f'{index:04d}.data').write_bytes(data)
            manifest = json.dumps({'key': self.key, 'files': files}).encode()
            if size + len(manifest) + 84 > LIMIT:
                return
            (temp / 'manifest.json').write_bytes(manifest)
            (temp / 'seal.sha256').write_bytes(_sha(manifest).encode())
            size += len(manifest) + 64
            total = size
            while size + len(str(total)) != total:
                total = size + len(str(total))
            (temp / 'size.bytes').write_bytes(str(total).encode())
            entry = self.root / self.key
            if os.path.lexists(entry):
                self._owned(entry)
                old = self.root / ('.stage-' + uuid4().hex)
                entry.rename(old)
                shutil.rmtree(old, ignore_errors=True)
            temp.rename(entry)
        except FAILURES as exc:
            print('Build cache not saved: ' + type(exc).__name__, flush=True)
        finally:
            shutil.rmtree(temp, ignore_errors=True)
