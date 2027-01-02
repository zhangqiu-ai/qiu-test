import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { statfs, lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { api, integrate } from './index.ts'
import { registration, type Session } from '../controller/sessions.ts'

const run = promisify(execFile)
const target = 'refs/heads/feature/dev'
const idPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

async function git(cwd: string, ...args: string[]) {
  // A parent Git hook can export GIT_DIR, GIT_INDEX_FILE and other checkout overrides.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))
  const { stdout } = await run('git', ['--no-optional-locks', ...args], { cwd, env, timeout: 120_000 })
  return stdout.trimEnd()
}

async function commonDir(cwd: string) {
  return realpath(await git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'))
}

async function projectInfo() {
  const home = await realpath(process.env.QIUTEST_HOME || join(homedir(), '.local/share/qiu-test'))
  const cfg = JSON.parse(await readFile(join(home, 'config.json'), 'utf8'))
  const project = await realpath(cfg.project)
  if ((await realpath(await git(project, 'rev-parse', '--show-toplevel'))) !== project)
    throw new Error('Expected the registered project root')
  const common = await commonDir(project)
  const parent = join(home, 'worktrees')
  return { project, common, parent }
}

function marker(common: string, root: string) {
  return join(common, 'worktrees', basename(root), 'qiutest-owner.json')
}

export async function start(taskId: string, mode: 'task' | 'integration' = 'task', cwd = process.cwd()) {
  if (
    !registration.shape.taskId.safeParse(taskId).success ||
    !registration.shape.mode.safeParse(mode).success
  )
    throw new Error('Invalid task ID or mode')
  const { project, common, parent } = await projectInfo()
  if ((await commonDir(cwd)) !== common) throw new Error('Run from the registered Git repository')
  const disk = await statfs(dirname(parent))
  if (disk.bavail * disk.bsize < 2 * 1024 ** 3) throw Error('Insufficient worktree space')
  const baseCommit = await git(project, 'rev-parse', '--verify', target)
  const id = randomUUID()
  const workspaceRoot = join(parent, id)
  const branch = 'qiutest/' + id
  await mkdir(parent, { recursive: true, mode: 0o700 })
  if ((await realpath(parent)) !== parent) throw new Error('Unexpected worktree parent')
  await git(project, 'worktree', 'add', '--quiet', '--no-track', '-b', branch, workspaceRoot, baseCommit)
  try {
    const session = await api.open({ workspaceRoot, taskId, mode })
    const binding = { sessionId: id, workspaceRoot, taskId, branch, mode, baseCommit }
    checkBinding(session, binding)
    await writeFile(marker(common, workspaceRoot), JSON.stringify(binding), { flag: 'wx', mode: 0o600 })
    return session
  } catch (error) {
    // Never force rollback. A concurrent edit or commit makes this checkout non-disposable.
    try {
      await remove({ project, common, parent }, workspaceRoot, baseCommit)
    } catch {
      throw new Error('Registration failed. Preserved checkout at ' + workspaceRoot, { cause: error })
    }
    throw error
  }
}

function checkBinding(actual: Session, expected: Session) {
  const fields = ['sessionId', 'workspaceRoot', 'taskId', 'branch', 'mode', 'baseCommit'] as const
  if (!fields.every((key) => actual[key] && actual[key] === expected[key]))
    throw new Error('Session does not own this worktree')
}

type Project = Awaited<ReturnType<typeof projectInfo>>

async function checkManaged({ project, common, parent }: Project, root: string) {
  const id = basename(root)
  if (!idPattern.test(id) || dirname(root) !== parent || (await realpath(root)) !== root)
    throw new Error('Not a managed worktree')
  const dir = join(common, 'worktrees', id)
  const checkouts = (await git(project, 'worktree', 'list', '--porcelain', '-z')).split('\0\0')
  const owned = checkouts
    .map((entry) => entry.split('\0'))
    .filter((entry) => entry.includes('branch refs/heads/qiutest/' + id))
  if (owned.length !== 1 || owned[0][0] !== 'worktree ' + root)
    throw new Error('Worktree branch ownership changed')
  if (
    (await commonDir(root)) !== common ||
    (await realpath(await git(root, 'rev-parse', '--absolute-git-dir'))) !== dir ||
    (await realpath(await git(root, 'rev-parse', '--show-toplevel'))) !== root ||
    (await readFile(join(dir, 'gitdir'), 'utf8')).trimEnd() !== join(root, '.git') ||
    (await git(root, 'symbolic-ref', 'HEAD')) !== 'refs/heads/qiutest/' + id
  )
    throw new Error('Worktree registration changed')
  const busy = [
    'locked',
    'index.lock',
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'rebase-apply',
    'rebase-merge',
    'sequencer',
    'BISECT_LOG',
  ]
  if ((await readdir(dir)).some((name) => busy.includes(name))) throw new Error('Worktree is busy or locked')
  const files = await git(
    root,
    'status',
    '--porcelain',
    '-z',
    '--untracked-files=normal',
    '--ignored=matching',
  )
  // Block ignored user data as well. Only QiuTest-owned tool output is disposable.
  const caches = new Set([
    '!! node_modules/',
    '!! test-results/',
    '!! playwright-report/',
    '!! .e2e-vite-cache/',
  ])
  if (files.split('\0').some((file) => file && !caches.has(file)))
    throw new Error('Preserving dirty worktree at ' + root)
  const commit = await git(root, 'rev-parse', 'HEAD')
  try {
    await git(root, 'merge-base', '--is-ancestor', commit, target)
  } catch {
    throw new Error('Preserving unmerged worktree at ' + root)
  }
  return commit
}

async function remove(info: Project, root: string, expectedCommit: string) {
  if ((await checkManaged(info, root)) !== expectedCommit) throw new Error('Worktree HEAD changed')
  await git(info.project, 'worktree', 'remove', '--', root)
  // Delete only the exact merged ref we just checked, never a later commit.
  const ref = 'refs/heads/qiutest/' + basename(root)
  const entries = await git(info.project, 'worktree', 'list', '--porcelain', '-z')
  if (entries.split('\0').includes('branch ' + ref)) throw new Error('Branch checked out elsewhere')
  await git(info.project, 'update-ref', '-d', ref, expectedCommit)
}

export async function finish(workspaceRoot: string) {
  const info = await projectInfo()
  const root = resolve(workspaceRoot)
  const commit = await checkManaged(info, root)
  const path = marker(info.common, root)
  if (!(await lstat(path)).isFile()) throw new Error('Missing worktree owner')
  const owner: Session = JSON.parse(await readFile(path, 'utf8'))
  if (
    owner.sessionId !== basename(root) ||
    owner.workspaceRoot !== root ||
    owner.branch !== 'qiutest/' + basename(root)
  )
    throw new Error('Worktree owner mismatch')
  let integration: Awaited<ReturnType<typeof integrate>> = []
  if (owner.mode === 'task' && commit !== owner.baseCommit) {
    const { suites } = await api.plan(root)
    if (suites.length) {
      const head = await git(info.project, 'rev-parse', target)
      integration = await integrate(owner.taskId, suites, info.project, head)
      const failed = integration.find((j) => j.status !== 'PASSED')
      if (failed)
        throw Error('Integration ' + failed.status + ' for job ' + failed.id + '. Preserved ' + root)
      if (
        (await git(info.project, 'rev-parse', target)) !== head ||
        (await checkManaged(info, root)) !== commit
      )
        throw Error('Source changed after integration. Preserved ' + root)
    }
  }
  const closed = await api.close(root)
  checkBinding(closed, owner)
  await remove(info, root, commit)
  return integration.length ? { ...closed, integration } : closed
}

// Only "manual latest" owns the whole checkout. A developer's task worktree
// must survive the window closing, even if it happens to be clean.
export async function disposeManual(session: Session, close: () => void) {
  if (session.mode !== 'integration' || !/^manual-[0-9a-f-]{36}$/.test(session.taskId))
    throw Error('Not a temporary manual checkout')
  const info = await projectInfo()
  const root = session.workspaceRoot
  if ((await checkManaged(info, root)) !== session.baseCommit)
    throw Error('Preserving changed manual checkout')
  const path = marker(info.common, root)
  if (!(await lstat(path)).isFile()) throw Error('Missing owner')
  checkBinding(JSON.parse(await readFile(path, 'utf8')), session)
  close()
  await remove(info, root, session.baseCommit)
}
