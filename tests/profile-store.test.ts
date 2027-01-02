import { execFileSync } from 'node:child_process'
import { realpath, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const worker = fileURLToPath(new URL('../worker', import.meta.url))

async function fixture(t: TestContext, body: string) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'qt profile-')))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  execFileSync(
    process.env.QIUTEST_PYTHON || 'python3',
    [
      '-I',
      '-c',
      `import os, sys, sqlite3, time
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,sys.argv[1])
from profile_store import DB, Profile, verify_rollback
base = Path.cwd() / 'manual' / 'qiuge-helper'
def launch(commit='a'):
    return Profile(base, commit*40, 'fixture')
def initialize():
    with launch() as p:
        assert p.info() == dict(previousCommit=None, backupCount=0, resumed=False)
        conn = sqlite3.connect(p.root / DB)
        conn.execute('CREATE TABLE tests(value TEXT)')
        conn.close()
        p.accept()
        return p.root
def reject():
    try:
        with launch('b'): pass
    except (OSError,ValueError,RuntimeError): return
    raise AssertionError('Expected profile rejection')
${body}`,
      worker,
    ],
    { cwd, timeout: 15000, stdio: 'pipe' },
  )
}

test('manual desktop keeps settings and uploads, collecting only disposable cache and old logs', async (t) => {
  await fixture(
    t,
    `
root = initialize()
keep = ['sessionData/Local Storage/data','userData/preferences','documents/test',
        'downloads/test','desktop/file','userData/data/uploads/file.png','logs/latest.log']
remove = ['sessionData/Cache/file','sessionData/Code Cache/file','sessionData/GPUCache/file','temp/file']
for name in keep + remove:
    path = root / name
    path.parent.mkdir(exist_ok=True, parents=True)
    path.write_text(name)
old = [root/'logs/old.log', base/'logs/2001-01-01.jsonl']
for name in old:
    name.write_text('old')
    os.utime(name,(1,1))
with launch() as p:
    assert p.info() == dict(previousCommit='a'*40,backupCount=0,resumed=True)
    assert root == p.root
    assert all((root/name).read_text() == name for name in keep)
    assert all(not (root/name).exists() for name in remove)
    assert all(not path.exists() for path in old)
    p.accept()
`,
  )
})

test('manual upgrades retain five independent backups and roll back unaccepted launches', async (t) => {
  await fixture(
    t,
    `
assert verify_rollback(Path.cwd())
root = initialize()
for i, revision in enumerate('bcdef123'):
    (root/'attachment').write_text(revision)
    with launch(revision) as p:
        assert p.info()['backupCount'] == min(i+1,5)
        p.accept()
assert len(list((base/'backups').iterdir())) == 5
with launch('3') as p:
    assert [(p.backups / key / 'attachment').read_text() for key in p.keys] == list('ef123')
    p.accept()
# Simulate a hard kill between migration and the native window check.
p = launch('4').__enter__()
(root / DB).unlink()
(root/'attachment').write_text('unfinished')
p.handle.close()
with launch('3') as p:
    assert p.info()['previousCommit'] == '3'*40
    assert (root / DB).is_file()
    assert (root/'attachment').read_text() == '3'
    p.accept()
`,
  )
})

test('manual recovery after failed backup copies preserves the untouched original', async (t) => {
  await fixture(
    t,
    `
root = initialize()
def partial(src,dst):
    dst.mkdir()
    (dst/'marker').touch()
    raise OSError('copy interrupted')
with patch('profile_store.shutil.copytree',partial): reject()
with launch() as p:
    assert p.info()['backupCount'] == 0
    assert not list(p.backups.iterdir())
    p.accept()
`,
  )
})

test('manual startup refuses concurrent access, linked data, depleted disk and missing databases', async (t) => {
  await fixture(
    t,
    `
root = initialize()
with launch() as p:
    reject()
    p.accept()
with patch('profile_store.shutil.disk_usage') as usage:
    usage.return_value.free = 0
    reject()
external = Path.cwd() / 'keep'
external.write_bytes(b'keep')
(root/'temp').mkdir()
link = root/'temp/link'
os.link(external,link)
reject()
link.unlink()
if os.name != 'nt':
    link.symlink_to(external)
    reject()
    link.unlink()
assert external.read_bytes() == b'keep'
(root/DB).unlink()
reject()
assert not (root/DB).exists()
(base/'profile.json').unlink()
reject()
`,
  )
})

test('recovery requires the exact previously accepted version and never migrates newer data', async (t) => {
  await fixture(
    t,
    `
root = initialize()
try:
    with Profile(base, 'b'*40, 'recovery', recover=True):
        raise AssertionError('unexpected rollback')
except RuntimeError as exc:
    assert 'No matching' in str(exc)
with Profile(base, 'a'*40, 'recovery', recover=True) as p:
    assert p.info() == dict(previousCommit='a'*40, backupCount=0, resumed=True)
    p.accept()
`,
  )
})
