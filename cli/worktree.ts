import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { statfs, lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { api, integrate } from './index.ts'
import { isLatest, manualRef, registration, reservedTask, type Session } from '../controller/sessions.ts'

const run = promisify(execFile)
const target = 'refs/heads/feature/dev'
const idPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

async function git(cwd: string, ...args: string[]) {
  // A parent Git hook can export GIT_DIR, GIT_INDEX_FILE and other checkout overrides.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))
  env.GIT_TERMINAL_PROMPT = '0'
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

// Fetch only the requested ref. A unique destination, no refmap and no
// FETCH_HEAD keep simultaneous checks independent of each developer's pull.
async function developmentTip(project: string) {
  const ref = 'refs/qiutest/check/' + randomUUID()
  try {
    await git(
      project,
      'fetch',
      '--quiet',
      '--no-tags',
      '--no-prune',
      '--no-write-fetch-head',
      '--no-auto-maintenance',
      '--no-recurse-submodules',
      '--refmap=',
      'origin',
      target + ':' + ref,
    )
  } catch {
    throw Error('Cannot verify origin/feature/dev. Check the connection and repository access.')
  }
  const remote = await git(project, 'rev-parse', '--verify', ref)
  try {
    const local = await git(project, 'rev-parse', '--verify', target)
    if (local === remote) return local
    const base = await git(project, 'merge-base', local, remote).catch(() => null)
    if (base === local) return remote
    if (base === remote) return local
    throw Error('Local and remote feature/dev diverged. No version selected.')
  } finally {
    await git(project, 'update-ref', '-d', ref, remote)
  }
}

export async function latestCommit(): Promise<string> {
  return developmentTip((await projectInfo()).project)
}

// Preserve the exact source of the last verified handoff, independent of
// temporary checkout retention and the future position of feature/dev.
export const lastReadyRef = 'refs/qiutest/last-manual-ready'
export async function lastReadyCommit() {
  const { project } = await projectInfo()
  return git(project, 'rev-parse', '--verify', lastReadyRef + '^{commit}').catch(() => {
    throw Error('No verified manual version to recover')
  })
}
export async function startLatest(cwd = process.cwd(), recover = false): Promise<Session> {
  const id = randomUUID()
  return create('manual-' + id, 'integration', cwd, id, recover ? 'recover' : 'latest')
}

export async function startRehearsal(project: string): Promise<Session> {
  const id = randomUUID()
  return create('rehearsal-' + id, 'task', project, id, 'rehearsal')
}

export async function start(taskId: string, mode: 'task' | 'integration' = 'task', cwd = process.cwd()) {
  if (
    !registration.shape.taskId.safeParse(taskId).success ||
    !registration.shape.mode.safeParse(mode).success ||
    reservedTask.test(taskId)
  )
    throw new Error('Invalid task ID or mode')
  return create(taskId, mode, cwd, randomUUID(), 'local')
}

async function create(
  taskId: string,
  mode: Session['mode'],
  cwd: string,
  id: string,
  source: 'latest' | 'local' | 'rehearsal' | 'recover',
) {
  const { project, common, parent } = await projectInfo()
  if ((await commonDir(cwd)) !== common) throw new Error('Run from the registered Git repository')
  const disk = await statfs(dirname(parent))
  if (disk.bavail * disk.bsize < 2 * 1024 ** 3) throw Error('Insufficient worktree space')
  const latest = source === 'latest' || source === 'recover'
  const baseCommit =
    source === 'recover'
      ? await lastReadyCommit()
      : latest
        ? await developmentTip(project)
        : await git(project, 'rev-parse', '--verify', source === 'rehearsal' ? target + '^1' : target)
  const workspaceRoot = join(parent, id)
  const branch = 'qiutest/' + id
  await mkdir(parent, { recursive: true, mode: 0o700 })
  if ((await realpath(parent)) !== parent) throw new Error('Unexpected worktree parent')
  if (latest) await git(project, 'update-ref', manualRef(id), baseCommit, '')
  try {
    await git(project, 'worktree', 'add', '--quiet', '--no-track', '-b', branch, workspaceRoot, baseCommit)
  } catch (error) {
    if (latest) await git(project, 'update-ref', '-d', manualRef(id), baseCommit)
    throw error
  }
  try {
    const session = await api.open({ workspaceRoot, taskId, mode })
    const binding = { sessionId: id, workspaceRoot, taskId, branch, mode, baseCommit }
    checkBinding(session, binding)
    await writeFile(marker(common, workspaceRoot), JSON.stringify(binding), { flag: 'wx', mode: 0o600 })
    return session
  } catch (error) {
    // Never force rollback. A concurrent edit or commit makes this checkout non-disposable.
    try {
      await remove({ project, common, parent }, workspaceRoot, baseCommit, latest)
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

async function checkManaged({ project, common, parent }: Project, root: string, latest = false) {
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
  if (files.split('\0').some((file) => file && (latest || !caches.has(file))))
    throw new Error('Preserving dirty worktree at ' + root)
  const commit = await git(root, 'rev-parse', 'HEAD')
  if (latest) {
    // The remote may be ahead of the shared checkout. Only the exact
    // unmodified, privately pinned base is disposable in that case.
    if (commit !== (await git(project, 'rev-parse', '--verify', manualRef(id))))
      throw Error('Manual checkout changed')
    return commit
  }
  try {
    await git(root, 'merge-base', '--is-ancestor', commit, target)
  } catch {
    throw new Error('Preserving unmerged worktree at ' + root)
  }
  return commit
}

async function remove(info: Project, root: string, expectedCommit: string, latest = false) {
  if ((await checkManaged(info, root, latest)) !== expectedCommit) throw new Error('Worktree HEAD changed')
  await git(info.project, 'worktree', 'remove', '--', root)
  // Delete only the exact merged ref we just checked, never a later commit.
  const ref = 'refs/heads/qiutest/' + basename(root)
  const entries = await git(info.project, 'worktree', 'list', '--porcelain', '-z')
  if (entries.split('\0').includes('branch ' + ref)) throw new Error('Branch checked out elsewhere')
  await git(info.project, 'update-ref', '-d', ref, expectedCommit)
  if (latest) await git(info.project, 'update-ref', '-d', manualRef(basename(root)), expectedCommit)
}

export async function finish(workspaceRoot: string) {
  const info = await projectInfo()
  const root = resolve(workspaceRoot)
  if (!idPattern.test(basename(root)) || dirname(root) !== info.parent || (await realpath(root)) !== root)
    throw new Error('Not a managed worktree')
  const path = marker(info.common, root)
  if (!(await lstat(path)).isFile()) throw new Error('Missing worktree owner')
  const owner: Session = JSON.parse(await readFile(path, 'utf8'))
  if (
    owner.sessionId !== basename(root) ||
    owner.workspaceRoot !== root ||
    owner.branch !== 'qiutest/' + basename(root)
  )
    throw new Error('Worktree owner mismatch')
  const latest = isLatest(owner)
  const commit = await checkManaged(info, root, latest)
  if (latest && commit !== owner.baseCommit) throw Error('Manual checkout changed')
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
  await remove(info, root, commit, latest)
  return integration.length ? { ...closed, integration } : closed
}

// Only "manual latest" owns the whole checkout. A developer's task worktree
// must survive the window closing, even if it happens to be clean.
export async function disposeManual(session: Session, close: () => void) {
  if (!isLatest(session)) throw Error('Not a temporary manual checkout')
  const info = await projectInfo()
  const root = session.workspaceRoot
  if ((await checkManaged(info, root, true)) !== session.baseCommit)
    throw Error('Preserving changed manual checkout')
  const path = marker(info.common, root)
  if (!(await lstat(path)).isFile()) throw Error('Missing owner')
  checkBinding(JSON.parse(await readFile(path, 'utf8')), session)
  close()
  await remove(info, root, session.baseCommit, true)
}
