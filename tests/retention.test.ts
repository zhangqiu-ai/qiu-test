import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { beginCapture, deduplicate, discardSnapshot, retain } from '../controller/retention.ts'

const day = 24 * 3600_000
function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'qt-retain-'))
  t.after(() => rmSync(home, { force: true, recursive: true }))
  const root = join(home, 'snapshots')
  const runtime = join(home, 'runtime')
  mkdirSync(root)
  mkdirSync(runtime)
  function pending() {
    const dir = join(root, randomUUID())
    beginCapture(home, dir)
    return dir
  }
  function snapshot(content = 'one', write = true) {
    const dir = pending()
    const id = 'SNAP-' + randomUUID()
    const path = join(root, id + '.json')
    const archive = join(dir, id + '.zip')
    const sha256 = createHash('sha256').update(content).digest('hex')
    writeFileSync(archive, content)
    const data = { sessionId: randomUUID(), commit: 'a'.repeat(40), id, archive, sha256 }
    if (write) writeFileSync(path, JSON.stringify(data))
    return { dir, path, data }
  }
  return { home, root, runtime, pending, snapshot }
}

test('coalesces identical bytes across sessions while preserving distinct IDs and metadata', (t) => {
  const { snapshot, home } = fixture(t)
  const a = snapshot()
  const b = snapshot('one', false)
  deduplicate(home, b.data)
  writeFileSync(b.path, JSON.stringify(b.data))
  assert.equal(statSync(a.data.archive).ino, statSync(b.data.archive).ino)
  assert.equal(statSync(a.data.archive).nlink, 2)
  assert.notEqual(a.data.sessionId, b.data.sessionId)
  const future = Date.now() + 8 * day
  const dry = retain(home, new Set(), future, true)
  assert.equal(dry.snapshots, 2)
  assert.equal(dry.bytes, 3)
  assert.equal(statSync(a.data.archive).nlink, 2)
  const partial = retain(home, new Set([b.data.id]), future)
  assert.equal(partial.snapshots, 1)
  assert.equal(partial.bytes, 0)
  assert.equal(existsSync(a.dir), false)
  assert.equal(readFileSync(b.data.archive, 'utf8'), 'one')
  assert.equal(discardSnapshot(home, b.data.id), true)
  assert.equal(discardSnapshot(home, b.data.id), false)
  assert.equal(existsSync(b.dir), false)
  assert.equal(existsSync(a.path) && existsSync(b.path), true)
})

test('pinning and a live job input protect pending and running snapshots, even across retries', (t) => {
  const { home, snapshot } = fixture(t)
  const { data } = snapshot()
  const input = join(home, 'running.zip')
  linkSync(data.archive, input)
  const future = Date.now() + 8 * day
  assert.equal(discardSnapshot(home, data.id), false)
  assert.equal(retain(home, new Set(), future, true).snapshots, 0)
  assert.equal(retain(home, new Set(), future).snapshots, 0)
  unlinkSync(input)
  assert.equal(retain(home, new Set([data.id]), future).snapshots, 0)
  assert.equal(retain(home, new Set(), future).snapshots, 1)
})

test('never follows symlinks, consumes a tampered archive, or deletes legacy and foreign paths', (t) => {
  const { home, snapshot, runtime, root } = fixture(t)
  const victim = join(home, 'evidence')
  writeFileSync(victim, 'private')
  const old = snapshot()
  writeFileSync(old.path, JSON.stringify({ ...old.data, sessionId: undefined }))
  const unmarked = snapshot()
  unlinkSync(join(unmarked.dir, '.qiutest-capture'))
  const forged = snapshot()
  writeFileSync(forged.path, JSON.stringify({ ...forged.data, archive: victim }))
  const symlink = snapshot()
  unlinkSync(symlink.data.archive)
  symlinkSync(victim, symlink.data.archive)
  symlinkSync(home, join(root, randomUUID()))
  symlinkSync(victim, join(runtime, 'f'.repeat(40) + '.zip'))
  assert.throws(() => beginCapture(home, join(home, randomUUID())))
  assert.equal(discardSnapshot(home, '../../evidence'), false)
  const changed = snapshot()
  writeFileSync(changed.data.archive, 'two')
  const fresh = snapshot('one', false)
  deduplicate(home, fresh.data)
  assert.equal(readFileSync(fresh.data.archive, 'utf8'), 'one')
  assert.equal(statSync(fresh.data.archive).nlink, 1)
  const report = retain(home, new Set(), Date.now() + 35 * day)
  assert.equal(report.snapshots, 1)
  assert.equal(report.runtimes, 0)
  assert.equal(existsSync(old.data.archive), true)
  assert.equal(existsSync(forged.data.archive), true)
  assert.equal(existsSync(unmarked.data.archive), true)
  assert.equal(readFileSync(victim, 'utf8'), 'private')
})

test('only marked stale capture remnants are swept, preserving active and unknown contents', (t) => {
  const { home, pending, root } = fixture(t)
  const active = pending()
  const empty = pending()
  const partial = pending()
  const name = 'SNAP-' + randomUUID() + '.zip.partial'
  writeFileSync(join(partial, name), 'tmp')
  const unmarked = join(root, randomUUID())
  mkdirSync(unmarked)
  writeFileSync(join(unmarked, name), 'other')
  const foreign = pending()
  writeFileSync(join(foreign, 'readme'), 'owner')
  assert.equal(retain(home, new Set(), Date.now()).temporary, 0)
  const result = retain(home, new Set([active]), Date.now() + 2 * day)
  assert.equal(result.temporary, 2)
  assert.equal(result.bytes, 3)
  assert.equal(existsSync(empty) || existsSync(partial), false)
  assert.ok([active, unmarked, foreign].every((dir) => existsSync(dir)))
})

test('runtime retention keeps referenced commits, in-flight archives, non-bundles and evidence', (t) => {
  const { home, runtime, snapshot } = fixture(t)
  const s = snapshot()
  const files = ['a', 'b', 'c'].map((letter) => join(runtime, letter.repeat(40) + '.zip'))
  for (const file of files) writeFileSync(file, 'bundle')
  const future = Date.now() + 31 * day
  utimesSync(s.path, new Date(future), new Date(future))
  linkSync(files[1], join(home, 'active.zip'))
  const unmanaged = [join(runtime, 'manual.zip'), join(home, 'jobs'), join(home, 'evidence')]
  for (const file of unmanaged) writeFileSync(file, 'untouched')
  const dry = retain(home, new Set(), future, true)
  assert.equal(dry.runtimes, 1)
  assert.equal(dry.bytes, 6)
  assert.ok(files.every((file) => existsSync(file)))
  assert.equal(retain(home, new Set(), future).runtimes, 1)
  assert.deepEqual(
    files.map((file) => existsSync(file)),
    [true, true, false],
  )
  assert.ok(unmanaged.every((file) => readFileSync(file, 'utf8') === 'untouched'))
})

test('over-budget retention reclaims old archives first and respects the minimum grace period', (t) => {
  const { home, snapshot, runtime } = fixture(t)
  const old = snapshot()
  const fresh = snapshot()
  const cached = join(runtime, 'f'.repeat(40) + '.zip')
  writeFileSync(cached, '')
  // Sparse files exercise byte accounting without allocating gigabytes.
  truncateSync(old.data.archive, 3 * 1024 ** 3)
  truncateSync(fresh.data.archive, 2 * 1024 ** 3)
  truncateSync(cached, 3 * 1024 ** 3)
  assert.equal(retain(home, new Set(), Date.now()).bytes, 0)
  const before = new Date(Date.now() - 2 * day)
  utimesSync(old.path, before, before)
  utimesSync(cached, before, before)
  const report = retain(home, new Set(), Date.now())
  assert.equal(report.snapshots, 1)
  assert.equal(report.runtimes, 1)
  assert.equal(existsSync(fresh.data.archive), true)
  assert.equal(existsSync(old.data.archive), false)
})

test('closed captures sharing an in-flight input become eligible immediately after release', (t) => {
  const { snapshot, home } = fixture(t)
  const a = snapshot()
  const b = snapshot('one', false)
  deduplicate(home, b.data)
  writeFileSync(b.path, JSON.stringify(b.data))
  const sessions = join(home, 'sessions')
  mkdirSync(sessions)
  writeFileSync(join(sessions, a.data.sessionId + '.json.closed'), '{}')
  const input = join(home, 'job.zip')
  linkSync(b.data.archive, input)
  assert.equal(retain(home, new Set([b.data.id]), Date.now()).snapshots, 0)
  unlinkSync(input)
  assert.equal(retain(home, new Set(), Date.now()).snapshots, 1)
  assert(!existsSync(a.dir))
  assert.equal(readFileSync(b.data.archive, 'utf8'), 'one')
})
