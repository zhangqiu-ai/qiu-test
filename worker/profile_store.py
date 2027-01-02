"""Single-writer storage for the Windows manual desktop, outside disposable runs."""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import stat
import tempfile
import time
from uuid import uuid4

from isolation import extended, remove_tree

COMMIT = re.compile('[0-9a-f]{40}')
KEY = re.compile('[0-9a-f]{40}-[0-9a-f]{32}')
DB = Path('userData') / 'qiuge_helper.db'
RESERVE = 3 * 1024**3


def inspect(path):
    attrs = path.lstat()
    if (getattr(attrs, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT or
            not (stat.S_ISDIR(attrs.st_mode) or
                 (stat.S_ISREG(attrs.st_mode) and attrs.st_nlink == 1))):
        raise ValueError('Linked or special manual profile entry')
    return attrs


def tree_size(path):
    attrs = inspect(path)
    if stat.S_ISDIR(attrs.st_mode):
        return sum(tree_size(child) for child in path.iterdir())
    return attrs.st_size


def validate_db(root):
    inspect(root)
    inspect(root / 'userData')
    path = root / DB
    if inspect(path).st_size < 512:
        raise ValueError('Manual database empty')
    with path.open('rb') as stream:
        if stream.read(16) != b'SQLite format 3\0':
            raise ValueError('Invalid manual database')


def exclusive(handle):
    if os.name == 'nt':
        import msvcrt
        handle.seek(0)
        msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
    else:
        import fcntl
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)


class Profile:
    """Persist only validated launches. A pending migration is undone on next open."""

    def __init__(self, base, commit, job, recover=False):
        self.recover = recover
        if not COMMIT.fullmatch(commit):
            raise ValueError('Invalid source commit')
        self.base = Path(base).absolute()
        self.root = self.base / 'qiuge-electron-e2e-qiutest1'
        self.backups = self.base / 'backups'
        self.logs = self.base / 'logs'
        self.state = self.base / 'profile.json'
        self.commit = commit
        self.job = str(job)[:36]
        self.accepted = False

    def _save(self, pending=None, commit=None):
        payload = dict(version=1, commit=commit or self.previous,
                       backups=self.keys, pending=pending)
        temp = self.base / ('.profile-' + uuid4().hex)
        with temp.open('x', encoding='utf8') as out:
            json.dump(payload, out)
            out.flush()
            os.fsync(out.fileno())
        temp.replace(self.state)
        self.pending = pending

    def _load(self):
        if not self.state.exists():
            if self.root.exists() or any(self.backups.iterdir()):
                raise ValueError('Manual profile metadata missing')
            self.previous, self.keys, self.pending = None, [], None
            self._save('initial')
            return
        saved = json.loads(self.state.read_text(encoding='utf8'))
        self.previous, self.keys, self.pending = saved['commit'], saved['backups'], saved['pending']
        if (saved['version'] != 1 or not isinstance(self.keys, list) or
                any(not KEY.fullmatch(k) for k in self.keys) or
                (self.previous is None and (self.pending != 'initial' or self.keys)) or
                (self.previous is not None and (not COMMIT.fullmatch(self.previous) or
                 (self.pending is not None and self.pending not in self.keys and
                  not re.fullmatch('copy-' + KEY.pattern, self.pending))))):
            raise ValueError('Invalid manual profile metadata')
        if self.pending:
            self._recover()
        self._trim()

    def _remove(self, path):
        if path.exists():
            tree_size(extended(path))
            remove_tree(path)

    def _recover(self):
        if self.pending == 'initial':
            # No desktop has ever been handed off for this new profile.
            self._remove(self.root)
            return
        if self.pending.startswith('copy-'):
            self._remove(self.backups / self.pending[5:])
        elif self.pending:
            backup = self.backups / self.pending
            tree_size(extended(backup))
            validate_db(backup)
            self._remove(self.root)
            shutil.copytree(extended(backup), extended(self.root))
            validate_db(self.root)
        self._save()

    def _backup(self):
        key = self.previous + '-' + uuid4().hex
        stage = self.backups / key
        self._save('copy-' + key)
        shutil.copytree(extended(self.root), extended(stage))
        validate_db(stage)
        with (stage / DB).open('r+b') as stream:
            os.fsync(stream.fileno())
        self.keys.append(key)
        self._save(key)
        self._trim()

    def _trim(self):
        if len(self.keys) > 5:
            for key in self.keys[:-5]:
                self._remove(self.backups / key)
            self.keys = self.keys[-5:]
            self._save(self.pending)

    def _clear_ephemeral(self):
        # Bootstrap gives Chromium its own sessionData. Keep Local Storage,
        # IndexedDB, cookies, documents, uploads and the entire settings tree.
        for name in ['temp', 'sessionData/Cache', 'sessionData/Code Cache',
                     'sessionData/GPUCache']:
            self._remove(self.root / name)
        for path in (self.root / 'logs').glob('*.log'):
            attrs = inspect(path)
            if stat.S_ISREG(attrs.st_mode) and attrs.st_mtime < time.time() - 14 * 86400:
                path.unlink()

    def _log(self, event):
        now = datetime.now(timezone.utc)
        for entry in self.logs.iterdir():
            attrs = inspect(entry)
            if (re.fullmatch(r'\d{4}-\d\d-\d\d.jsonl', entry.name)
                    and attrs.st_mtime < time.time() - 14 * 86400):
                entry.unlink()
        target = self.logs / (now.date().isoformat() + '.jsonl')
        if not target.exists() or inspect(target).st_size < 128 * 1024:
            with target.open('a', encoding='utf8') as out:
                out.write(json.dumps(dict(time=now.isoformat(), event=event,
                                          commit=self.commit, job=self.job)) + '\n')

    def __enter__(self):
        for part in (*reversed(self.base.parents), self.base):
            if part.exists() or part.is_symlink():
                inspect(part)
            else:
                part.mkdir()
        lock = self.base / '.profile.lock'
        if lock.exists() or lock.is_symlink():
            inspect(lock)
        self.handle = lock.open('a+b')
        try:
            exclusive(self.handle)
            for entry in self.base.iterdir():
                inspect(entry)
            self.backups.mkdir(exist_ok=True)
            self.logs.mkdir(exist_ok=True)
            self._load()
            if self.recover and self.previous != self.commit:
                raise RuntimeError('No matching manual profile for recovery')
            size = 0
            if self.previous:
                tree_size(extended(self.root))
                validate_db(self.root)
                self._clear_ephemeral()
                if self.previous != self.commit:
                    size = tree_size(extended(self.root))
            upgrade = self.previous and self.previous != self.commit
            if shutil.disk_usage(self.base).free < RESERVE + (size if upgrade else 0):
                raise RuntimeError('Insufficient manual profile disk space')
            if upgrade:
                self._backup()
            elif not self.previous:
                (self.root / 'userData').mkdir(parents=True)
            self._log('open')
            return self
        except BaseException:
            self.handle.close()
            raise

    def info(self):
        return dict(previousCommit=self.previous, backupCount=len(self.keys),
                    resumed=bool(self.previous))

    def accept(self):
        if not self.accepted:
            validate_db(self.root)
            self._save(commit=self.commit)
            self.accepted = True
            self._log('ready')

    def __exit__(self, *_):
        try:
            if not self.accepted and self.pending:
                self._recover()
            self._log('close' if self.accepted else 'aborted')
        finally:
            self.handle.close()


def verify_rollback(parent):
    """Exercise the same storage path with a disposable SQLite database only."""
    with tempfile.TemporaryDirectory(dir=parent) as temp:
        base = Path(temp).resolve() / 'fixture'
        with Profile(base, 'a'*40, 'setup') as store:
            db = sqlite3.connect(store.root / DB)
            try:
                db.execute('CREATE TABLE fixture(value TEXT)')
                db.execute("INSERT INTO fixture VALUES ('preserved')")
                db.commit()
            finally:
                db.close()
            (store.root / 'attachment').write_bytes(b'fixture')
            store.accept()
        with Profile(base, 'b'*40, 'failed-upgrade') as store:
            (store.root / DB).write_bytes(b'invalid')
            (store.root / 'attachment').unlink()
            # No accept: simulate failure before application startup.
        with Profile(base, 'a'*40, 'verify') as store:
            db = sqlite3.connect(store.root / DB)
            try:
                row = db.execute('SELECT value FROM fixture').fetchone()
            finally:
                db.close()
            if row != ('preserved',) or (store.root / 'attachment').read_bytes() != b'fixture':
                raise RuntimeError('Profile rollback failed')
            store.accept()
    return True
