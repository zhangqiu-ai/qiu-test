import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createSnapshot } from '../snapshot/index.ts'

const restoreFile = fileURLToPath(new URL('../snapshot/restore.py', import.meta.url))

function python(...args: string[]) {
  return execFileSync(process.env.QIUTEST_PYTHON || 'python3', ['-I', ...args], {
    encoding: 'utf8',
    stdio: 'pipe',
  })
}

async function fixture(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), 'qt-snapshot-'))
  t.after(() => rm(base, { force: true, recursive: true }))
  const root = join(base, 'repo')
  const output = join(base, 'archives')
  const dest = join(base, 'new checkout')
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' })
  await mkdir(root)
  git('init', '-q')
  for (const file of ['keep', 'staged', 'removed', 'removed2', 'old.png', '.env.prod', 'auth.json']) {
    await writeFile(join(root, file), 'initial')
  }
  await writeFile(join(root, '.gitignore'), 'ignored\n')
  git('add', '-f', '.')
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'commit.gpgsign=false',
    '-c',
    'core.hooksPath=/dev/null',
    'commit',
    '-qm',
    'init',
  )
  return { base, root, output, dest, git }
}

test('captures tracked, dirty, staged, new, deleted, binary and Unicode paths reproducibly', async (t) => {
  const { root, output, dest, git } = await fixture(t)
  const binary = Buffer.from([0, 255, 0, 1])
  await writeFile(join(root, 'staged'), 'staged')
  git('add', 'staged')
  await writeFile(join(root, 'keep'), 'dirty')
  await writeFile(join(root, 'old.png'), binary)
  await mkdir(join(root, '中文 路径'))
  await writeFile(join(root, '中文 路径', '新.png'), binary)
  await writeFile(join(root, 'tokens.css'), 'body {}')
  git('rm', '-q', 'removed')
  await rm(join(root, 'removed2'))
  for (const file of [
    '.env',
    'ignored',
    'private.key',
    'id_rsa',
    'settings.db-wal',
    'api-token.json',
    '.workspace-authority-private.jwk.json',
    '.npmrc',
    '.dev.vars',
  ]) {
    await writeFile(join(root, file), 'excluded')
  }
  for (const dir of ['.codex', '.aws', 'dist', 'node_modules', 'test-results']) {
    await mkdir(join(root, dir))
    await writeFile(join(root, dir, 'file'), 'excluded')
  }
  await symlink('/etc/hosts', join(root, 'linked'))
  const before = git('status', '--porcelain')
  const one = await createSnapshot(root, output)
  const two = await createSnapshot(root, output)
  assert.equal(git('status', '--porcelain'), before)
  assert.equal(one.sha256, two.sha256)
  assert.notEqual(one.id, two.id)
  assert.equal(one.files, 6)
  assert.equal(one.commit, git('rev-parse', 'HEAD').trim())
  await writeFile(join(root, 'keep'), 'after submission')
  await mkdir(dest)
  const restored = JSON.parse(python(restoreFile, one.archive, dest, one.sha256))
  assert.deepEqual(restored, { files: 6, deleted: 2, commit: one.commit })
  assert.equal(await readFile(join(dest, 'keep'), 'utf8'), 'dirty')
  assert.equal(await readFile(join(dest, 'staged'), 'utf8'), 'staged')
  assert.deepEqual(await readFile(join(dest, 'old.png')), binary)
  assert.deepEqual(await readFile(join(dest, '中文 路径', '新.png')), binary)
  assert.deepEqual((await readdir(dest)).sort(), [
    '.gitignore',
    'keep',
    'old.png',
    'staged',
    'tokens.css',
    '中文 路径',
  ])
  assert.throws(() => python(restoreFile, one.archive, dest, one.sha256), /new or empty/)
  assert.throws(() => python(restoreFile, one.archive, dest + '-2', '0'.repeat(64)), /SHA-256 mismatch/)
})

test('refuses ambiguous Windows names, private key markers and recursive output', async (t) => {
  const { root, output } = await fixture(t)
  await assert.rejects(createSnapshot(root, join(root, 'snapshots')), /outside/)
  await writeFile(join(root, 'CON.txt'), 'invalid')
  await assert.rejects(createSnapshot(root, output), /Unsafe Windows/)
  await rm(join(root, 'CON.txt'))
  await writeFile(join(root, 'text'), ['-----BEGIN ', 'PRIVATE KEY-----'].join(''))
  await assert.rejects(createSnapshot(root, output), /Private key material/)
  assert.deepEqual(await readdir(output), [])
})

test('rejects unsafe manifests even with a matching archive digest', async (t) => {
  const { base, dest } = await fixture(t)
  const path = join(base, 'bad.zip')
  for (const [names, error] of [
    [['../escape'], /Unsafe Windows/],
    [['C:/escape'], /Unsafe Windows/],
    [['a', 'A'], /collision/],
    [['dir/a', 'DIR/b'], /collision/],
    [['a', 'a/b'], /collision/],
    [['é', 'e\u0301'], /collision/],
    [['.env'], /Excluded/],
    [['safe'], /Restored file SHA-256 mismatch/],
  ] as const) {
    python(
      '-c',
      `
import json,sys,zipfile
with zipfile.ZipFile(sys.argv[1], "w") as z:
    files = []
    for path in sys.argv[2:]:
        z.writestr("files/" + path, b"x")
        files.append(dict(path=path, sha256="0"*64, size=1, executable=False))
    z.writestr("manifest.json", json.dumps(dict(version=1, commit="f"*40, files=files, deleted=[])))
`,
      path,
      ...names,
    )
    const hash = createHash('sha256')
      .update(await readFile(path))
      .digest('hex')
    assert.throws(() => python(restoreFile, path, dest, hash), error)
    assert.deepEqual((await readdir(base)).sort(), ['bad.zip', 'repo'])
  }
})
