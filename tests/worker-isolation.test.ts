import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createSnapshot } from '../snapshot/index.ts'

const worker = fileURLToPath(new URL('../worker', import.meta.url))
const python = process.env.QIUTEST_PYTHON || 'python3'

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'qt-private-worker-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

async function fixture(t: TestContext, code: string) {
  const cwd = await workspace(t)
  return execFileSync(
    python,
    [
      '-I',
      '-c',
      `
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4
import io, os, sys, time, zipfile
sys.path.insert(0,sys.argv[1])
import deps, isolation
deps.sys=SimpleNamespace(executable=str(Path.cwd()/'python.exe'))
${code}`,
      worker,
    ],
    { cwd, encoding: 'utf8', stdio: 'pipe' },
  )
}

test('a verified archive yields independent writable modules and rejects an altered cache', async (t) => {
  await fixture(
    t,
    `
runtime = io.BytesIO()
with zipfile.ZipFile(runtime, 'w') as z:
    z.writestr('electron.exe', 'runtime')
lock = Path('lock')
lock.write_text('valid')
incoming = Path('electron.zip')
with zipfile.ZipFile(incoming, 'w') as z:
    z.writestr('lock.sha256', deps.digest(lock))
    z.writestr('runtime.zip', runtime.getvalue())
    z.writestr('node_modules/electron/index.js', 'base')
sha = deps.digest(incoming)
legacy = Path('deps-' + sha[:16])
(legacy/'node_modules').mkdir(parents=True)
(legacy/'lock.sha256').write_text(deps.digest(lock))
(legacy/'bundle').write_text(sha)
deps.install(sha)
assert not legacy.exists()
assert deps.cache_ready(sha)
for name in ('first', 'second'):
    dest = Path(name)
    dest.mkdir()
    (dest/'package-lock.json').write_text('valid')
    deps.extract_dependencies(sha,dest)
    module = dest/'node_modules/electron'
    assert (module/'dist/electron.exe').read_text()=='runtime'
    assert (module/'index.js').read_text()=='base'
    assert (module/'index.js').stat().st_nlink==1
    (module/'index.js').write_text(name)
assert deps.cache_ready(sha)
incoming.write_text('corrupt download')
try:
    deps.install(sha)
    raise AssertionError('Accepted invalid replacement')
except ValueError:
    pass
assert deps.cache_ready(sha)
deps.CACHE.chmod(0o600)
deps.CACHE.write_text('tampered')
deps.CACHE.chmod(0o400)
assert not deps.cache_ready(sha)
`,
  )
})

test('cleanup reaps only abandoned marked workspaces and acknowledged evidence', async (t) => {
  await fixture(
    t,
    `
def make(age):
    job = str(uuid4())
    root = Path('qt-' + job[:8])
    root.mkdir()
    marker = root/'.owner'
    marker.write_text(job)
    ts = time.time()-age
    os.utime(marker,(ts,ts))
    return root
expired = make(7200)
recent = make(5)
active = make(7200)
alien = make(7200)
(alien/'.owner').unlink()
linked = Path('qt-00000000')
linked.symlink_to(active)
def lock(fd,mode,size):
    if os.fstat(fd).st_ino==(active/'.owner').stat().st_ino:
        raise OSError('in use')
sys.modules['msvcrt'] = SimpleNamespace(locking=lock,LK_NBLCK=1)
isolation.reap_abandoned(Path.cwd())
assert not expired.exists()
assert all(p.exists() for p in [active, recent, alien, linked])
a,b=str(uuid4()),str(uuid4())
for job in [a,b]: Path(job+'.zip').write_text('zip')
deps.uploaded(a)
assert not Path(a+'.zip').exists()
for bad in ['../'+b,'./'+b,'']:
    try:
        deps.uploaded(bad)
        raise AssertionError('Unexpected evidence name')
    except ValueError:
        pass
assert Path(b+'.zip').read_text()=='zip'
`,
  )
})

test(
  'worker reports the actual restored bytes after the source worktree changes',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const root = await workspace(t)
    const repo = join(root, 'repo')
    const cwd = join(root, 'worker')
    await mkdir(cwd)
    await mkdir(join(repo, 'tests'), { recursive: true })
    const source = join(repo, 'tests/shortcutAccelerator.test.ts')
    await writeFile(source, "import test from 'node:test'\nfor(let i=0;i<5;i++) test(String(i),()=>{})\n")
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        [
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.invalid',
          '-c',
          'commit.gpgsign=false',
          ...args,
        ],
        { cwd: repo, stdio: 'pipe' },
      )
    git('init', '-q')
    git('add', '.')
    git('commit', '-qm', 'fixture')
    const snapshot = await createSnapshot(repo, join(root, 'snapshots'))
    await writeFile(source, "throw Error('source changed after capture')")
    await copyFile(snapshot.archive, join(cwd, 'source.zip'))
    await copyFile(join(worker, 'run.py'), join(cwd, 'run.py'))
    await copyFile(join(worker, '../snapshot/restore.py'), join(cwd, 'restore.py'))
    const output = execFileSync(
      python,
      [
        '-I',
        'run.py',
        'macos',
        process.execPath,
        'shortcuts',
        snapshot.sha256,
        'none',
        randomUUID(),
        'none',
        'none',
      ],
      { cwd, stdio: 'pipe', encoding: 'utf8' },
    )
    const records = output
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line.slice('QIUTEST '.length)))
    assert.match(snapshot.sourceProof!, /^[a-f0-9]{64}$/)
    assert.equal(records[1].sourceProof, snapshot.sourceProof)
    assert.equal(records[2].counts.pass, 5)
    assert.deepEqual((await readdir(cwd)).filter((file) => file !== '__pycache__').sort(), [
      'restore.py',
      'run.py',
    ])
  },
)

test('failed worker cleanup releases only the supervised tree and records resource metrics', async (t) => {
  const result = await fixture(
    t,
    `
from unittest.mock import Mock
job = str(uuid4())
space = Path('runs') / ('qt-' + job[:8])
peer = Path('runs') / 'someone-else'
peer.mkdir(parents=True)
mock = Mock()
mock.JobObjectExtendedLimitInformation = 1
mock.JobObjectBasicAccountingInformation = 2
mock.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 8192
def query(group, code):
    if code == 1:
        return {'BasicLimitInformation': {'LimitFlags': 0}, 'PeakJobMemoryUsed': 1234567}
    return {'ActiveProcesses': 0 if mock.TerminateJobObject.called else 1, 'TotalProcesses': 2}
mock.QueryInformationJobObject.side_effect = query
sys.modules['msvcrt'] = SimpleNamespace(locking=lambda *args: None, LK_NBLCK=1)
sys.modules['win32job'] = mock
sys.modules['win32api'] = Mock()
isolation.sys=SimpleNamespace(platform=sys.platform, executable=str(Path.cwd()/'python.exe'), argv=['run.py'])
process = Mock()
process.poll.return_value=1
def fail(timeout):
    assert mock.AssignProcessToJobObject.called
    process.stdin.write.assert_called_once_with(b'1')
    (space/'scratch').write_text('disposable')
    return 1
process.wait.side_effect=fail
isolation.subprocess=SimpleNamespace(Popen=Mock(return_value=process), PIPE=-1, TimeoutExpired=TimeoutError)
assert isolation.supervise(job)==1
assert not space.exists() and peer.is_dir()
assert mock.CreateJobObject.call_args[0][1].startswith('QiuTest-')
assert mock.SetInformationJobObject.call_args[0][2]['BasicLimitInformation']['LimitFlags']==8192
mock.TerminateJobObject.assert_called_once_with(mock.CreateJobObject.return_value, 1)
mock.CreateJobObject.return_value.Close.assert_called_once()
`,
  )
  const line = result.split('\n').find((item) => item.startsWith('QIURESOURCE '))
  assert(line)
  const resources = JSON.parse(line.slice('QIURESOURCE '.length))
  assert.equal(resources.workspaceRemoved, true)
  assert.equal(resources.activeProcesses, 0)
  assert.equal(resources.peakJobMemoryBytes, 1234567)
})
