import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync } from 'node:fs'
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { manualBridge } from '../worker/electron/manual-bridge.ts'
import { manualProfileRoot, migrateManualProfile } from '../worker/electron/manual-profile.ts'

const profile = 'qiuge-electron-e2e-qiutest1'

async function workspace(t: TestContext) {
  const worker = await realpath(await mkdtemp(join(tmpdir(), 'qiu-desktop-')))
  const root = join(worker, 'manual', 'qiuge-helper', profile)
  const data = join(root, 'userData')
  await mkdir(data, { recursive: true })
  t.after(() => rm(worker, { recursive: true, force: true }))
  return { worker, root, data }
}

test('only the private manual profile and isolated rehearsals are persistent', async (t) => {
  const { worker, root } = await workspace(t)
  const environment = process.env
  t.after(() => {
    process.env = environment
  })
  process.env = { ...environment, QIUTEST_PYTHON: join(worker, 'python.exe') }
  delete process.env.QIUTEST_PROFILE_ROOT
  assert.equal(await manualProfileRoot(), undefined)
  process.env.QIUTEST_PROFILE_ROOT = root
  assert.equal(await manualProfileRoot(), root)
  const rehearsal = join(worker, 'manual', 'rehearsal-' + randomUUID(), 'qiuge-helper', profile)
  await mkdir(join(rehearsal, 'userData'), { recursive: true })
  process.env.QIUTEST_PROFILE_ROOT = rehearsal
  assert.equal(await manualProfileRoot(), rehearsal)
  for (const invalid of [
    '',
    join(worker, 'runs', 'qiuge-helper', profile),
    join(worker, 'manual', 'rehearsal-invalid', 'qiuge-helper', profile),
    join(root, 'userData'),
    root + '-other',
  ]) {
    process.env.QIUTEST_PROFILE_ROOT = invalid
    await assert.rejects(manualProfileRoot)
  }
  const alias = join(worker, 'manual', 'rehearsal-' + randomUUID(), 'qiuge-helper', profile)
  await mkdir(join(alias, '..'), { recursive: true })
  await symlink(root, alias, 'dir')
  process.env.QIUTEST_PROFILE_ROOT = alias
  await assert.rejects(manualProfileRoot, /Invalid manual profile/)
})

test('migration visits only the template, personal database and existing managed databases', async (t) => {
  const { root, data } = await workspace(t)
  const personal = join(data, 'qiuge_helper.db')
  const managed = join(data, 'workspaces', randomUUID(), 'qiuge_helper.db')
  const missing = join(data, 'workspaces', randomUUID(), 'qiuge_helper.db')
  const uploaded = join(data, 'data', 'uploads', 'qiuge_helper.db')
  const settings = join(data, 'settings.json')
  for (const file of [personal, managed, missing, uploaded, settings]) {
    await mkdir(join(file, '..'), { recursive: true })
    if (file !== missing) await writeFile(file, 'old data')
  }
  const visited: string[] = []
  await migrateManualProfile(root, (file) => {
    visited.push(file)
    appendFileSync(file, ' migrated')
  })
  assert.deepEqual(visited, [join(root, 'template.db'), personal, managed])
  assert.equal(await readFile(personal, 'utf8'), 'old data migrated')
  assert.equal(await readFile(managed, 'utf8'), 'old data migrated')
  assert.equal(await readFile(uploaded, 'utf8'), 'old data')
  assert.equal(await readFile(settings, 'utf8'), 'old data')
  assert(!existsSync(missing))
})

test('failures propagate before handoff, linked or empty files cannot be migrated', async (t) => {
  const { worker, root, data } = await workspace(t)
  const personal = join(data, 'qiuge_helper.db')
  const unrelated = join(worker, 'personal.db')
  await writeFile(unrelated, 'untouched')
  await link(unrelated, personal)
  const deploy = (file: string) => appendFileSync(file, ' migrated')
  await assert.rejects(migrateManualProfile(root, deploy), /Invalid manual database/)
  assert.equal(await readFile(unrelated, 'utf8'), 'untouched')
  await rm(personal)
  await writeFile(personal, '')
  await assert.rejects(migrateManualProfile(root, deploy), /Invalid manual database/)
  await writeFile(personal, 'original')
  await assert.rejects(
    migrateManualProfile(root, () => {
      throw new Error('migration failed')
    }),
    /migration failed/,
  )
  assert.equal(await readFile(personal, 'utf8'), 'original')
})

test('the Python supervisor and Electron fixture share a single-use, workspace-bound channel', async (t) => {
  const { worker } = await workspace(t)
  const inbox = join(worker, 'demo-request')
  const result = join(worker, 'demo-result.json')
  const target = 'a'.repeat(64)
  const counts = { tasks: 2 }
  let current: string | undefined = target
  let writes = 0
  const poll = manualBridge(
    worker,
    'fixture-key',
    async () => current,
    async (expected, requested) => {
      writes++
      assert.equal(expected, target)
      assert.deepEqual(requested, counts)
      if (writes > 1) throw Error('private application detail')
      return { created: { tasks: 1 }, existing: { tasks: 1 } }
    },
    () => false,
  )
  await poll()
  const send = (id: string) => {
    execFileSync(
      process.env.QIUTEST_PYTHON || 'python3',
      [
        '-I',
        '-c',
        `
import sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from manual import DemoBridge
bridge = DemoBridge(Path.cwd(), 'fixture-key')
target = bridge.report()['demoTarget']
bridge.dispatch(dict(id=sys.argv[2], target=target, counts={'tasks':2}))
`,
        fileURLToPath(new URL('../worker', import.meta.url)),
        id,
      ],
      { cwd: worker },
    )
  }
  const first = randomUUID()
  send(first)
  const signed = await readFile(inbox, 'utf8')
  await writeFile(inbox, signed.replace('"tasks":2', '"tasks":9'))
  await poll()
  assert.equal(writes, 0)
  await writeFile(inbox, signed)
  await Promise.all([poll(), poll()])
  await poll()
  assert.deepEqual(JSON.parse(await readFile(result, 'utf8')), {
    id: first,
    status: 'done',
    created: { tasks: 1 },
    existing: { tasks: 1 },
  })
  await writeFile(inbox, signed)
  await poll()
  assert.equal(writes, 1)
  const changed = randomUUID()
  send(changed)
  current = undefined
  await poll()
  await poll()
  assert.equal(writes, 1)
  assert.deepEqual(JSON.parse(await readFile(result, 'utf8')), { id: changed, status: 'failed' })
  current = target
  const failed = randomUUID()
  send(failed)
  await poll()
  await poll()
  assert.equal(writes, 2)
  assert.deepEqual(JSON.parse(await readFile(result, 'utf8')), { id: failed, status: 'failed' })
})
