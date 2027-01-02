import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync } from 'node:fs'
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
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
