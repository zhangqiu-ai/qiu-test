import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'qiu-test-peer-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const node = join(root, 'node')
  symlinkSync(process.execPath, node)
  // Stand in for the user's npm cache. No registry access or actual installation.
  writeFileSync(
    join(root, 'npm'),
    `#!/bin/sh
set -eu
test "$1" = "ci"
test "$2" = "--offline"
test "$3" = "--ignore-scripts"
mkdir node_modules
cp package-lock.json node_modules/selected.json
`,
    { mode: 0o700 },
  )
  const entry = {
    resolved: 'https://registry.npmjs.org/fixture',
    integrity: 'sha512-fixture',
    version: '1.0.0',
  }
  const lock = {
    packages: {
      'node_modules/tsx': { ...entry, dependencies: { nested: '1.0.0' } },
      'node_modules/tsx/node_modules/nested': entry,
      'node_modules/basic-ftp': entry,
      'node_modules/ssh2-sftp-client': entry,
      'node_modules/unrelated': entry,
    },
  }
  const python = (...args: string[]) =>
    execFileSync(process.env.QIUTEST_PYTHON || 'python3', ['-I', ...args], {
      env: { ...process.env, HOME: root },
      encoding: 'utf8',
      stdio: 'pipe',
    })
  return { root, node, lock, python }
}

test('LAN dependencies are limited to the snapshot lock and cannot leak across jobs', (t) => {
  const { root, node, lock, python } = fixture(t)
  const prepare = (source: string) =>
    python(
      '-c',
      `
from pathlib import Path
import sys
sys.path.insert(0, str(Path('deployment').resolve()))
from locked_deps import install
install(Path(sys.argv[1]), Path(sys.argv[2]), lan=True)`,
      source,
      node,
    )
  const first = join(root, 'first')
  const second = join(root, 'second')
  for (const source of [first, second]) {
    mkdirSync(source)
    writeFileSync(join(source, 'package-lock.json'), JSON.stringify(lock))
    prepare(source)
  }
  writeFileSync(join(first, 'node_modules/selected.json'), 'edited')
  const selected = JSON.parse(readFileSync(join(second, 'node_modules/selected.json'), 'utf8'))
  assert.deepEqual(Object.keys(selected.packages).sort(), [
    '',
    'node_modules/basic-ftp',
    'node_modules/ssh2-sftp-client',
    'node_modules/tsx',
    'node_modules/tsx/node_modules/nested',
  ])
  assert.throws(() => prepare(first), /Refusing to replace existing dependencies/)
  const third = join(root, 'third')
  mkdirSync(third)
  lock.packages['node_modules/basic-ftp'].resolved = 'file:../first'
  writeFileSync(join(third, 'package-lock.json'), JSON.stringify(lock))
  assert.throws(() => prepare(third), /Expected an integrity-pinned registry dependency/)
})

test('runtime cache miss uses the snapshot commit and cleans its clone without changing the checkout', (t) => {
  const { root, node, lock, python } = fixture(t)
  const home = join(root, '.local/share/qiu-test')
  const project = join(root, 'project')
  const job = randomUUID()
  for (const dir of ['input', 'runtime']) mkdirSync(join(home, dir), { recursive: true })
  for (const dir of ['config', 'scripts']) mkdirSync(join(project, dir), { recursive: true })
  writeFileSync(join(home, 'config.json'), JSON.stringify({ project, node }))
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        project,
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        ...args,
      ],
      { encoding: 'utf8' },
    ).trim()
  git('init', '-q')
  const pin = {
    officialArchive: { url: 'https://github.com/openai/codex/releases/download/test/fake.tar.gz' },
  }
  writeFileSync(join(home, 'runtime/fake.tar.gz'), 'fixture')
  writeFileSync(join(project, 'config/codex-runtime.json'), JSON.stringify(pin))
  writeFileSync(join(project, 'package-lock.json'), JSON.stringify(lock))
  writeFileSync(
    join(project, 'scripts/prepare-codex-runtime.mjs'),
    `
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
export function prepareCodexRuntime({ directory, qiugeCommit }) {
  if(execFileSync('git', ['rev-parse','HEAD'],{encoding:'utf8'}).trim() !== qiugeCommit) throw Error('wrong commit')
  mkdirSync(directory)
  writeFileSync(directory+'/sample', readFileSync('config/value'))
}
`,
  )
  const value = join(project, 'config/value')
  writeFileSync(value, 'snapshot')
  git('add', '.')
  git('commit', '-qm', 'first')
  const commit = git('rev-parse', 'HEAD')
  writeFileSync(value, 'other-commit')
  git('commit', '-qam', 'next')
  writeFileSync(value, 'uncommitted')
  const status = git('status', '--porcelain')
  const input = join(home, 'input', job)
  python(
    '-c',
    `import sys,json,zipfile
with zipfile.ZipFile(sys.argv[1],'x') as z:
    z.writestr('manifest.json',json.dumps({'commit':sys.argv[2]}))`,
    input + '.zip',
    commit,
  )
  python(resolve('deployment/runtime.py'), job)
  const result = python(
    '-c',
    "import sys,zipfile; print(zipfile.ZipFile(sys.argv[1]).read('sample').decode())",
    input + '.runtime.zip',
  )
  assert.equal(result.trim(), 'snapshot')
  assert.equal(git('status', '--porcelain'), status)
  assert.equal(readFileSync(value, 'utf8'), 'uncommitted')
  assert.deepEqual(readdirSync(join(home, 'runtime')).sort(), [commit + '.zip', 'fake.tar.gz'].sort())
})
