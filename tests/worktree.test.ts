import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { api } from '../cli/index.ts'
import { createApi } from '../controller/api.ts'
import { start, finish, startLatest } from '../cli/worktree.ts'

const git = (root: string, ...args: string[]) =>
  execFileSync(
    'git',
    [
      '-C',
      root,
      '-c',
      'user.email=git@example.invalid',
      '-c',
      'user.name=QiuTest',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.hooksPath=/dev/null',
      ...args,
    ],
    {
      encoding: 'utf8',
      stdio: 'pipe',
    },
  ).trim()

async function fixture(t: TestContext) {
  const original = process.env.QIUTEST_HOME
  const home = await realpath(await mkdtemp(join(tmpdir(), 'qt worktree-')))
  t.after(async () => {
    if (original === undefined) delete process.env.QIUTEST_HOME
    else process.env.QIUTEST_HOME = original
    await rm(home, { recursive: true, force: true })
  })
  const project = join(home, 'repo')
  process.env.QIUTEST_HOME = home
  await writeFile(join(home, 'config.json'), JSON.stringify({ project }))
  await mkdir(project)
  git(project, 'init', '-q', '-b', 'feature/dev')
  await writeFile(join(project, 'file'), 'base')
  await writeFile(join(project, '.gitignore'), 'node_modules\n.env\n')
  git(project, 'add', '.')
  git(project, 'commit', '-qm', 'initial')
  const head = git(project, 'rev-parse', 'HEAD')
  const opened = new Map<string, Awaited<ReturnType<typeof api.open>>>()
  const open = t.mock.method(api, 'open', async (params: Parameters<typeof api.open>[0]) => {
    const session = {
      ...params,
      sessionId: basename(params.workspaceRoot),
      baseCommit: head,
      branch: git(params.workspaceRoot, 'branch', '--show-current'),
    }
    opened.set(params.workspaceRoot, session)
    return session
  })
  const plan = t.mock.method(api, 'plan', async () => ({ suites: [] }))
  const close = t.mock.method(api, 'close', async (root: string) => opened.get(root)!)
  return { project, home, head, open, close, plan }
}

test('concurrent sessions isolate dirty primary and peer files and reclaim their own merged roots', async (t) => {
  const { project, head } = await fixture(t)
  await writeFile(join(project, 'file'), 'in progress')
  git(project, 'add', 'file')
  await writeFile(join(project, 'file'), 'another edit')
  const before = git(project, 'status', '--porcelain')
  const [a, b] = await Promise.all(['a', 'b'].map((name) => start(name, 'task', project)))
  assert.notEqual(a.sessionId, b.sessionId)
  assert.notEqual(a.workspaceRoot, b.workspaceRoot)
  for (const session of [a, b]) {
    assert.equal(session.baseCommit, head)
    assert.equal(session.branch, 'qiutest/' + basename(session.workspaceRoot))
    assert.equal(await readFile(join(session.workspaceRoot, 'file'), 'utf8'), 'base')
  }
  await writeFile(join(b.workspaceRoot, 'file'), 'peer change')
  await mkdir(join(a.workspaceRoot, 'node_modules'))
  await writeFile(join(a.workspaceRoot, 'node_modules/cache'), 'fixture')
  assert.deepEqual(await finish(a.workspaceRoot), a)
  assert(!existsSync(a.workspaceRoot))
  assert.equal(git(project, 'branch', '--list', a.branch), '')
  assert.equal(await readFile(join(b.workspaceRoot, 'file'), 'utf8'), 'peer change')
  assert.equal(git(project, 'status', '--porcelain'), before)
  assert.equal(git(project, 'show', ':file'), 'in progress')
  assert.equal(await readFile(join(project, 'file'), 'utf8'), 'another edit')
})

test('rejects an unrelated repository, symlink aliases, primary and unmanaged worktrees before close', async (t) => {
  const { home, project, close, open } = await fixture(t)
  const other = join(home, 'other')
  await mkdir(other)
  git(other, 'init', '-q')
  await assert.rejects(start('a', 'task', other), /registered Git/)
  assert.equal(open.mock.callCount(), 0)
  await assert.rejects(start('../task', 'task', project), /Invalid task/)
  const session = await start('integration', 'integration', project)
  assert.equal(session.mode, 'integration')
  const alias = join(home, 'worktrees', randomUUID())
  await symlink(session.workspaceRoot, alias)
  await assert.rejects(finish(alias), /managed worktree/)
  await assert.rejects(finish(project), /managed worktree/)
  const id = randomUUID()
  const foreign = join(home, 'worktrees', id)
  git(project, 'worktree', 'add', '-b', 'qiutest/' + id, foreign, 'HEAD')
  await assert.rejects(finish(foreign))
  assert(existsSync(foreign))
  const duplicate = join(home, 'peer')
  git(project, 'worktree', 'add', '--detach', duplicate, session.branch)
  git(duplicate, 'symbolic-ref', 'HEAD', 'refs/heads/' + session.branch)
  await assert.rejects(finish(session.workspaceRoot), /ownership changed/)
  assert.equal(close.mock.callCount(), 0)
  git(project, 'worktree', 'remove', duplicate)
  await finish(session.workspaceRoot)
})

test('protects untracked, ignored user data, tracked edits and commits outside feature/dev', async (t) => {
  const { project, close } = await fixture(t)
  const { workspaceRoot: root, branch } = await start('owned', 'task', project)
  git(project, 'worktree', 'lock', root)
  await assert.rejects(finish(root), /busy or locked/)
  git(project, 'worktree', 'unlock', root)
  for (const file of ['.env', 'untracked']) {
    await writeFile(join(root, file), 'keep')
    await assert.rejects(finish(root), /dirty/)
    assert.equal(await readFile(join(root, file), 'utf8'), 'keep')
    await rm(join(root, file))
  }
  await writeFile(join(root, 'file'), 'new work')
  await assert.rejects(finish(root), /dirty/)
  git(root, 'commit', '-qam', 'task')
  await assert.rejects(finish(root), /unmerged/)
  assert.equal(close.mock.callCount(), 0)
  git(project, 'merge', '--ff-only', branch)
  await finish(root)
  assert(!existsSync(root))
  assert.equal(await readFile(join(project, 'file'), 'utf8'), 'new work')
})

test('failed registration reclaims only the clean new checkout', async (t) => {
  const { project, open } = await fixture(t)
  const before = git(project, 'worktree', 'list', '--porcelain')
  open.mock.mockImplementation(async () => {
    throw new Error('offline')
  })
  await assert.rejects(start('task', 'task', project), /offline/)
  assert.equal(git(project, 'branch', '--list', 'qiutest/*'), '')
  assert.equal(git(project, 'worktree', 'list', '--porcelain'), before)
})

test('rechecks ownership and clean state after controller responds', async (t) => {
  const { project, close } = await fixture(t)
  const session = await start('pending', 'task', project)
  const root = session.workspaceRoot
  close.mock.mockImplementation(async () => {
    throw new Error('busy')
  })
  await assert.rejects(finish(root), /busy/)
  close.mock.mockImplementation(async () => ({ ...session, sessionId: randomUUID() }))
  await assert.rejects(finish(root), /does not own/)
  close.mock.mockImplementation(async () => {
    await writeFile(join(root, 'file'), 'late edit')
    return session
  })
  await assert.rejects(finish(root), /dirty/)
  assert.equal(await readFile(join(root, 'file'), 'utf8'), 'late edit')
})

test('the CLI process resolves its worktree commands without getting stuck in an import cycle', () => {
  const cli = fileURLToPath(new URL('../cli/index.ts', import.meta.url))
  const child = spawnSync(process.execPath, [cli, 'start', '../invalid', '--json'], {
    encoding: 'utf8',
    timeout: 10000,
    env: { ...process.env, QIUTEST_HOME: '/dev/null' },
  })
  assert.equal(child.status, 1, child.stderr)
  assert.match(JSON.parse(child.stderr).error, /Invalid task/)
})

test('the real controller rejects another caller and releases only the verified session', async (t) => {
  const { home, project, open, close } = await fixture(t)
  open.mock.restore()
  close.mock.restore()
  const previous = process.env.QIUTEST_SESSION_OWNER
  t.after(() => {
    if (previous === undefined) delete process.env.QIUTEST_SESSION_OWNER
    else process.env.QIUTEST_SESSION_OWNER = previous
  })
  await writeFile(join(home, 'api.token'), 'fixture', { mode: 0o600 })
  const unused = async (): Promise<never> => {
    throw new Error('No dispatch allowed')
  }
  const server = createApi({ devices: unused, dispatch: unused, poll: unused, cancel: unused }, { home })
  server.listen(0, '127.0.0.1')
  t.after(() => {
    server.close()
  })
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  const fetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (url: string, options: RequestInit) =>
    fetch('http://127.0.0.1:' + address.port + new URL(url).pathname, options),
  )
  process.env.QIUTEST_SESSION_OWNER = 'owner-A'
  const a = await start('task-A', 'task', project)
  process.env.QIUTEST_SESSION_OWNER = 'owner-B'
  await assert.rejects(finish(a.workspaceRoot), /different caller/)
  assert(existsSync(a.workspaceRoot))
  process.env.QIUTEST_SESSION_OWNER = 'owner-A'
  await finish(a.workspaceRoot)
  assert(!existsSync(a.workspaceRoot))
  assert(!existsSync(join(home, 'claims', a.sessionId + '.json')))
})

test('finish repeats task suites once on the clean merged commit and preserves a failed task', async (t) => {
  const { project, home, open, close, plan } = await fixture(t)
  open.mock.restore()
  close.mock.restore()
  plan.mock.restore()
  const previous = process.env.QIUTEST_SESSION_OWNER
  process.env.QIUTEST_SESSION_OWNER = 'merge-test'
  t.after(() => {
    if (previous === undefined) delete process.env.QIUTEST_SESSION_OWNER
    else process.env.QIUTEST_SESSION_OWNER = previous
  })
  await writeFile(join(home, 'api.token'), 'fixture', { mode: 0o600 })
  const seen: string[] = []
  let running = true
  let fail = false
  const server = createApi(
    {
      devices: async () => [],
      dispatch: async (job) => seen.push(job.suite),
      cancel: async () => {},
      poll: async () => ({ status: running ? 'RUNNING' : fail ? 'FAILED' : 'PASSED' }),
    },
    { home },
  )
  server.listen(0, '127.0.0.1')
  t.after(() => {
    server.close()
  })
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  const fetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (url: string, opts: RequestInit) =>
    fetch('http://127.0.0.1:' + address.port + new URL(url).pathname, opts),
  )
  const a = await start('task-merge', 'task', project)
  await writeFile(join(a.workspaceRoot, 'file'), 'task')
  const run = await api.run({ platform: 'windows', suite: 'shortcuts' }, a.workspaceRoot)
  await assert.rejects(api.plan(a.workspaceRoot), /409/)
  running = false
  git(a.workspaceRoot, 'commit', '-qam', 'task')
  git(project, 'merge', '--ff-only', a.branch)
  await writeFile(join(project, 'peer'), 'merged peer')
  git(project, 'add', 'peer')
  git(project, 'commit', '-qm', 'other work')
  const merged = git(project, 'rev-parse', 'HEAD')
  await writeFile(join(project, 'file'), 'dirty main')
  for (let i = 0; i < 60; i++) {
    if ((await api.report(run.id, a.workspaceRoot)).status === 'STALE') break
    await new Promise((r) => setTimeout(r, 100))
  }
  assert.equal((await api.report(run.id, a.workspaceRoot)).status, 'STALE')
  fail = true
  await assert.rejects(finish(a.workspaceRoot), /Integration FAILED/)
  assert(existsSync(a.workspaceRoot))
  fail = false
  const result = await finish(a.workspaceRoot)
  assert.deepEqual(seen, ['shortcuts', 'shortcuts', 'shortcuts'])
  assert('integration' in result)
  const jobs = result.integration
  assert.equal(jobs[0].mode, 'integration')
  assert.equal(jobs[0].commit, merged)
  assert.notEqual(jobs[0].sessionId, a.sessionId)
  assert.equal(jobs[0].status, 'PASSED')
  assert.equal(await readFile(join(project, 'file'), 'utf8'), 'dirty main')
  assert.equal(git(project, 'branch', '--list', 'qiutest/*'), '')
})

test('manual latest releases its own integration tree, credentials and branch after verified closure', async (t) => {
  const { project, home, open, close } = await fixture(t)
  open.mock.restore()
  close.mock.restore()
  const previous = process.env.QIUTEST_SESSION_OWNER
  process.env.QIUTEST_SESSION_OWNER = randomUUID()
  t.after(() => {
    if (previous === undefined) delete process.env.QIUTEST_SESSION_OWNER
    else process.env.QIUTEST_SESSION_OWNER = previous
  })
  await writeFile(join(home, 'api.token'), 'fixture', { mode: 0o600 })
  let pulse: import('../controller/manual.ts').Pulse | undefined
  let stopped = false
  let tip = git(project, 'rev-parse', 'HEAD')
  const server = createApi(
    {
      devices: async () => [],
      dispatch: async () => 1,
      cancel: async () => {},
      poll: async () =>
        stopped ? { status: 'CLOSED', evidence: { records: [{ pid: 42 }] } } : { status: 'RUNNING' },
    },
    {
      home,
      developmentTip: async () => tip,
      manualLink: async (_, beat) => {
        pulse = beat
        return () => {
          pulse = undefined
        }
      },
    },
  )
  server.listen(0, '127.0.0.1')
  t.after(() => {
    server.close()
  })
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  const fetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (url: string, opts: RequestInit) =>
    fetch('http://127.0.0.1:' + address.port + new URL(url).pathname, opts),
  )
  const peer = await start('peer', 'task', project)
  await writeFile(join(peer.workspaceRoot, 'file'), 'peer edits')
  git(project, 'remote', 'add', 'origin', project)
  const session = await startLatest(project)
  const root = session.workspaceRoot
  const startManual = () => api.run({ platform: 'windows', suite: 'manual' }, root)
  const current = tip
  tip = '0'.repeat(40)
  await assert.rejects(startManual(), /409/)
  tip = current
  await assert.rejects(api.run({ platform: 'windows', suite: 'electron' }, root), /409/)
  const job = await startManual()
  assert.equal(job.manual?.storage, 'persistent')
  tip = 'b'.repeat(40)
  const ready = {
    job: job.id,
    commit: job.commit,
    sha256: Reflect.get(job, 'sha256'),
    sourceDigest: Reflect.get(job, 'sourceDigest'),
    pid: 42,
    native: 'FlaUI.UIA3',
    version: '0.4',
    interactive: true,
    handleVerified: true,
    profile: { resumed: false, previousCommit: null, backupCount: 0 },
  }
  assert.throws(() => pulse!({ ...ready, profile: undefined }), /mismatch/)
  assert.equal(pulse!(ready).action, 'hold')
  assert.equal(git(project, 'rev-parse', 'refs/qiutest/last-manual-ready'), current)
  for (let i = 0; i < 90 && !(await api.report(job.id, root)).manual?.availableCommit; i++)
    await new Promise((r) => setTimeout(r, 50))
  assert.equal((await api.report(job.id, root)).manual?.availableCommit, tip)
  assert.equal(pulse!(ready).updateAvailable, true)
  assert.equal(pulse!(ready).action, 'hold')
  await assert.rejects(api.stopManual(job.id, peer.workspaceRoot), /403/)
  await api.stopManual(job.id, root)
  assert.equal(pulse!(ready).action, 'stop')
  stopped = true
  for (let i = 0; i < 100 && existsSync(join(home, 'claims', session.sessionId + '.json')); i++)
    await new Promise((r) => setTimeout(r, 60))
  assert.equal((await api.report(job.id)).status, 'CLOSED')
  assert.equal(pulse, undefined)
  assert(!existsSync(root))
  assert(!existsSync(join(home, 'claims', session.sessionId + '.json')))
  assert.equal(git(project, 'branch', '--list', session.branch), '')
  assert.equal(await readFile(join(peer.workspaceRoot, 'file'), 'utf8'), 'peer edits')
})
