import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { IncomingMessage } from 'node:http'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { api } from '../cli/index.ts'
import { disposeManual, finish, latestCommit, start, startLatest, startRehearsal } from '../cli/worktree.ts'
import { isLatest, manualRef, sessionStore } from '../controller/sessions.ts'

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'user.name=Test',
      '-c',
      'user.email=fixture@example.invalid',
      ...args,
    ],
    { cwd, stdio: 'pipe', encoding: 'utf8' },
  ).trimEnd()
}

async function setup(t: TestContext) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'qt-development-')))
  const previous = process.env.QIUTEST_HOME
  process.env.QIUTEST_HOME = home
  t.after(async () => {
    if (previous === undefined) delete process.env.QIUTEST_HOME
    else process.env.QIUTEST_HOME = previous
    await rm(home, { recursive: true, force: true })
  })
  const origin = join(home, 'origin')
  const project = join(home, 'project')
  await mkdir(origin)
  git(origin, 'init', '-q', '-b', 'feature/dev')
  await writeFile(join(origin, '.gitignore'), '.env\n')
  async function advance(dir: string, name: string) {
    await writeFile(join(dir, 'version'), name)
    git(dir, 'add', '.')
    git(dir, 'commit', '-qm', name)
    return git(dir, 'rev-parse', 'HEAD')
  }
  const initial = await advance(origin, 'initial')
  git(home, 'clone', '--quiet', origin, project)
  await writeFile(join(home, 'config.json'), JSON.stringify({ project }))
  const store = sessionStore(home, project)
  const req = new IncomingMessage(new Socket())
  req.headers['x-qiutest-key'] = 'a'.repeat(64)
  const opened = new Map<string, ReturnType<typeof store.open>>()
  const open = t.mock.method(api, 'open', async (input: Parameters<typeof api.open>[0]) => {
    const session = store.open(req, input)
    opened.set(input.workspaceRoot, session)
    return session
  })
  t.mock.method(api, 'close', async (root: string) => store.close(opened.get(root)!))
  t.mock.method(api, 'plan', async () => ({ suites: [] }))
  return { home, origin, project, initial, store, open, advance }
}

test('manual selects the latest remote SHA, pins it independently and leaves shared Git state intact', async (t) => {
  const { project, origin, initial, advance, store } = await setup(t)
  const fetched = join(project, '.git', 'FETCH_HEAD')
  await writeFile(fetched, 'another session\n')
  await writeFile(join(project, 'version'), 'local work')
  git(project, 'add', 'version')
  await writeFile(join(project, 'version'), 'more work')
  const newer = await advance(origin, 'remote')
  const [session, check] = await Promise.all([startLatest(project), latestCommit()])
  assert(isLatest(session))
  assert.equal(session.baseCommit, newer)
  assert.equal(check, newer)
  assert.equal(await readFile(join(session.workspaceRoot, 'version'), 'utf8'), 'remote')
  const next = await advance(origin, 'next')
  assert.equal(await latestCommit(), next)
  assert.equal(store.verify(session), newer)
  for (const file of ['.env', 'untracked', 'version']) {
    const path = join(session.workspaceRoot, file)
    await writeFile(path, 'keep')
    assert.throws(() => store.verify(session), /dirty/)
    await assert.rejects(
      disposeManual(session, () => assert.fail()),
      /dirty/,
    )
    if (file === 'version') await writeFile(path, 'remote')
    else await rm(path)
  }
  await disposeManual(session, () => store.close(session))
  assert(!existsSync(session.workspaceRoot))
  assert.equal(git(project, 'rev-parse', 'feature/dev'), initial)
  assert.equal(git(project, 'rev-parse', 'origin/feature/dev'), initial)
  assert.equal(git(project, 'show', ':version'), 'local work')
  assert.equal(await readFile(join(project, 'version'), 'utf8'), 'more work')
  assert.equal(await readFile(fetched, 'utf8'), 'another session\n')
  assert.equal(git(project, 'for-each-ref', 'refs/qiutest', 'refs/heads/qiutest'), '')
})

test('local ahead is selected, divergent history and unavailable origin fail before opening a session', async (t) => {
  const { project, origin, advance, open } = await setup(t)
  const local = await advance(project, 'local')
  assert.equal(await latestCommit(), local)
  await advance(origin, 'remote')
  await assert.rejects(startLatest(project), /diverged/)
  git(project, 'remote', 'remove', 'origin')
  await assert.rejects(startLatest(project), /Cannot verify/)
  assert.equal(open.mock.callCount(), 0)
  assert.equal(git(project, 'for-each-ref', 'refs/qiutest', 'refs/heads/qiutest'), '')
})

test('registration failure removes a clean remote-ahead checkout and an altered pin prevents removal', async (t) => {
  const { project, origin, initial, advance, open, store } = await setup(t)
  const remote = await advance(origin, 'newer')
  open.mock.mockImplementationOnce(async () => {
    throw Error('rejected')
  })
  await assert.rejects(startLatest(project), /rejected/)
  assert.equal(git(project, 'for-each-ref', 'refs/qiutest', 'refs/heads/qiutest'), '')
  const session = await startLatest(project)
  git(project, 'update-ref', manualRef(session.sessionId), initial, remote)
  assert.throws(() => store.verify(session), /incorrect/)
  await assert.rejects(
    disposeManual(session, () => assert.fail()),
    /changed/,
  )
  assert(existsSync(session.workspaceRoot))
})

test('only the dedicated upgrade rehearsal starts one commit behind without accessing the manual profile', async (t) => {
  const { project, initial, advance, store } = await setup(t)
  const tip = await advance(project, 'newer')
  for (const prefix of ['rehearsal-', 'manual-'])
    await assert.rejects(start(prefix + randomUUID(), 'task', project), /Invalid task/)
  const session = await startRehearsal(project)
  assert(!isLatest(session))
  assert.equal(session.taskId, 'rehearsal-' + session.sessionId)
  assert.equal(session.baseCommit, initial)
  git(session.workspaceRoot, 'merge', '--ff-only', 'feature/dev')
  assert.equal(store.verify(session), tip)
  await finish(session.workspaceRoot)
  assert(!existsSync(session.workspaceRoot))
  assert.equal(git(project, 'rev-parse', 'feature/dev'), tip)
})

test('manual recovery opens only the last confirmed Git version without fetching a replacement', async (t) => {
  const { project, initial, advance } = await setup(t)
  await assert.rejects(startLatest(project, true), /No verified/)
  git(project, 'update-ref', 'refs/qiutest/last-manual-ready', initial)
  await advance(project, 'newer')
  git(project, 'remote', 'remove', 'origin')
  const session = await startLatest(project, true)
  assert.equal(session.baseCommit, initial)
  await finish(session.workspaceRoot)
  assert.equal(git(project, 'rev-parse', 'refs/qiutest/last-manual-ready'), initial)
})
