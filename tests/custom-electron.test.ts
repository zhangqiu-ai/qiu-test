import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'

// Run the real Windows test registration code in Playwright's ESM loader.
// Only the desktop lifecycle is replaced; the regular smoke stays registered.
async function playground(t: TestContext) {
  const parent = resolve('test-results')
  await mkdir(parent, { recursive: true })
  const cwd = await mkdtemp(join(parent, 'case-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const dir = join(cwd, 'e2e')
  const cases = join(dir, 'qiutest')
  const output = join(cwd, 'results')
  const spec = 'transition-electron-qiutest.spec.ts'
  await mkdir(join(dir, 'fixtures'), { recursive: true })
  await mkdir(cases)
  await copyFile(resolve('worker/electron', spec), join(dir, spec))
  await writeFile(join(cwd, 'package.json'), '{"type":"module"}')
  await writeFile(
    join(dir, 'fixtures/transition-electron.ts'),
    `
    import { appendFile } from 'node:fs/promises'
    export async function launchNormalElectron({ outputDir }) {
      await appendFile('lifecycle', 'open\\n')
      return { root: outputDir, close: () => appendFile('lifecycle', 'close\\n') }
    }
  `,
  )
  await writeFile(
    join(cwd, 'playwright.config.ts'),
    `
    export default {
      testDir: 'e2e', testMatch: 'transition-electron*.spec.ts',
      outputDir: 'results', workers: 1, retries: 0, reporter: 'list',
    }
  `,
  )
  return {
    cwd,
    cases,
    run(...args: string[]) {
      const result = spawnSync(
        process.execPath,
        [resolve('node_modules/playwright/cli.js'), 'test', '--forbid-only', spec, ...args],
        { cwd, encoding: 'utf8', timeout: 30000 },
      )
      if (result.error) throw result.error
      return { status: result.status, text: result.stdout + result.stderr }
    },
    async reports() {
      const names = await readdir(output, { recursive: true })
      return Promise.all(
        names
          .filter((f) => f.endsWith('qiutest-case.json'))
          .sort()
          .map(async (f) => JSON.parse(await readFile(join(output, f), 'utf8'))),
      )
    },
  }
}

test('snapshot add-ons run alongside the mandatory smoke with separate fixtures and content receipts', async (t) => {
  const { cwd, cases, run, reports } = await playground(t)
  const code = `
    import { expect, type TestInfo } from '@playwright/test'
    export default async function run(desktop: {root:string}, info: TestInfo) {
      expect(desktop.root).toBe(info.outputPath('desktop'))
    }
  `
  const files = ['alpha.spec.ts', 'beta.spec.ts']
  for (const file of files) await writeFile(join(cases, file), code)
  const listed = run('--list')
  assert.equal(listed.status, 0, listed.text)
  assert.match(listed.text, /QiuTest personal offline mold survives an Electron restart/)
  assert.match(listed.text, /Total: 3 tests/)
  const result = run('--grep', 'QiuTest additional case')
  assert.equal(result.status, 0, result.text)
  assert.equal(await readFile(join(cwd, 'lifecycle'), 'utf8'), 'open\nclose\nopen\nclose\n')
  const sha256 = createHash('sha256').update(code).digest('hex')
  assert.deepEqual(
    (await reports()).sort((a, b) => a.file.localeCompare(b.file)),
    files.map((file) => ({ file, sha256 })),
  )
})

test('failed checks close the desktop and never emit a successful receipt', async (t) => {
  const { cwd, cases, run, reports } = await playground(t)
  await writeFile(
    join(cases, 'fail.spec.ts'),
    'export default async function run() { throw Error("check failed") }',
  )
  const result = run('--grep', 'QiuTest additional case')
  assert.equal(result.status, 1, result.text)
  assert.match(result.text, /check failed/)
  assert.equal(await readFile(join(cwd, 'lifecycle'), 'utf8'), 'open\nclose\n')
  assert.deepEqual(await reports(), [])
  await writeFile(
    join(cases, 'fail.spec.ts'),
    `
    import { test } from '@playwright/test'
    export default async function run() { test.skip() }
  `,
  )
  const skipped = run('--grep', 'QiuTest additional case')
  assert.match(skipped.text, /1 skipped/)
  // Even if Playwright exits with success, the supervisor requires all receipts.
  assert.deepEqual(await reports(), [])
})

test('unexpected names and symlinks in the case directory fail discovery', async (t) => {
  const { cwd, cases, run } = await playground(t)
  await writeFile(join(cases, 'bad.spec.js'), '')
  assert.match(run('--list').text, /Expected a single regular/)
  await rm(join(cases, 'bad.spec.js'))
  await symlink(join(cwd, 'package.json'), join(cases, 'linked.spec.ts'))
  assert.match(run('--list').text, /Expected a single regular/)
})
