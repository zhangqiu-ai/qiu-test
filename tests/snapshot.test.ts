import assert from 'node:assert/strict'
import { statSync as archiveStat } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createSnapshot, sourceDigest } from '../snapshot/index.ts'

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
  assert.equal(archiveStat(one.archive).mode & 0o222, 0)
  const two = await createSnapshot(root, output)
  assert.equal(git('status', '--porcelain'), before)
  assert.equal(one.sha256, two.sha256)
  assert.equal(one.sourceDigest, await sourceDigest(root))
  assert.equal(one.sourceDigest, two.sourceDigest)
  assert.equal('sourceProof' in one, false)
  assert.notEqual(one.id, two.id)
  assert.equal(one.files, 6)
  assert.equal(one.commit, git('rev-parse', 'HEAD').trim())
  await writeFile(join(root, 'keep'), 'after submission')
  assert.notEqual(one.sourceDigest, await sourceDigest(root))
  await mkdir(dest)
  const restored = JSON.parse(python(restoreFile, one.archive, dest, one.sha256))
  assert.deepEqual(restored, { files: 6, deleted: 2, commit: one.commit, sourceDigest: one.sourceDigest })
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

test('freshness hashes the exact snapshot manifest without producing archives or consulting other checkouts', async (t) => {
  const { base, root, output, git } = await fixture(t)
  const path = join(root, 'tests', 'shortcutAccelerator.test.ts')
  await mkdir(join(root, 'tests'))
  const proof = 'const scope = "session A"'
  await writeFile(path, proof, { mode: 0o600 })
  const before = await sourceDigest(root)
  assert.deepEqual(await readdir(base), ['repo'])
  const snapshot = await createSnapshot(root, output)
  assert.equal(snapshot.sourceDigest, before)
  assert.equal(snapshot.sourceProof, createHash('sha256').update(proof).digest('hex'))
  const actual = python(
    '-c',
    'import hashlib,sys,zipfile; print(hashlib.sha256(zipfile.ZipFile(sys.argv[1]).read("manifest.json")).hexdigest())',
    snapshot.archive,
  )
  assert.equal(before, actual.trim())
  await writeFile(join(root, '.env.prod'), 'excluded edit')
  await writeFile(join(root, 'ignored'), 'ignored edit')
  assert.equal(await sourceDigest(root), before)
  await writeFile(path, proof.replace('session A', 'session B'))
  assert.notEqual(await sourceDigest(root), before)
  await writeFile(path, proof)
  await chmod(path, 0o700)
  assert.notEqual(await sourceDigest(root), before)
  await chmod(path, 0o600)
  assert.equal(await sourceDigest(root), before)
  await rm(join(root, 'keep'))
  assert.notEqual(await sourceDigest(root), before)
  await writeFile(join(root, 'keep'), 'initial')
  assert.equal(await sourceDigest(root), before)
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
    '--allow-empty',
    '-qm',
    'new base',
  )
  assert.notEqual(await sourceDigest(root), before)
  assert.deepEqual(await readdir(output), [snapshot.id + '.zip'])
})

test('a directory replaced by a symlink cannot import another workspace into the digest', async (t) => {
  const { root, base, output, git } = await fixture(t)
  await mkdir(join(root, 'tests'))
  await writeFile(join(root, 'tests', 'shortcutAccelerator.test.ts'), 'local')
  git('add', 'tests')
  const before = await sourceDigest(root)
  await rm(join(root, 'tests'), { recursive: true })
  const removed = await sourceDigest(root)
  assert.notEqual(before, removed)
  await writeFile(join(base, 'shortcutAccelerator.test.ts'), 'unrelated')
  await symlink(base, join(root, 'tests'))
  await assert.rejects(sourceDigest(root), /collision/)
  // Hide only the symlink from Git's untracked list. The staged child still
  // remains in the index and must not be read through the symlink.
  await writeFile(join(root, '.git', 'info', 'exclude'), '/tests\n')
  assert.equal(await sourceDigest(root), removed)
  const snapshot = await createSnapshot(root, output)
  assert.equal(snapshot.sourceProof, undefined)
  assert.equal(snapshot.sourceDigest, removed)
})

test('an edit after a file was read invalidates both freshness checks and capture', async (t) => {
  const { base, root, output } = await fixture(t)
  const wrapper = join(base, 'edit-while-reading')
  await writeFile(
    wrapper,
    `#!/bin/sh
exec python3 -I -c '
import runpy,sys
def hook(event, args):
    if event=="open" and args[0]=="staged":
        with open("keep", "ab") as f:
            f.write(b"x")
sys.addaudithook(hook)
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
' "$2" "$3"
`,
    { mode: 0o700 },
  )
  const previous = process.env.QIUTEST_PYTHON
  process.env.QIUTEST_PYTHON = wrapper
  try {
    await assert.rejects(sourceDigest(root), /Worktree changed during capture/)
    await assert.rejects(createSnapshot(root, output), /Worktree changed during capture/)
    assert.deepEqual(await readdir(output), [])
  } finally {
    if (previous === undefined) delete process.env.QIUTEST_PYTHON
    else process.env.QIUTEST_PYTHON = previous
  }
})

test('refuses ambiguous Windows names, private key markers and recursive output', async (t) => {
  const { root, output } = await fixture(t)
  await assert.rejects(createSnapshot(root, join(root, 'snapshots')), /outside/)
  await writeFile(join(root, 'CON.txt'), 'invalid')
  await assert.rejects(createSnapshot(root, output), /Unsafe Windows/)
  await rm(join(root, 'CON.txt'))
  await writeFile(join(root, 'text'), ['-----BEGIN ', 'PRIVATE KEY-----'].join(''))
  await assert.rejects(createSnapshot(root, output), /Private key material/)
  await assert.rejects(sourceDigest(root), /Private key material/)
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
