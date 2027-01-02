import { execFileSync } from 'node:child_process'
import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { basename, join } from 'node:path'
import { z } from 'zod'

export class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}
export const registration = z
  .object({
    workspaceRoot: z.string().max(2048),
    taskId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/),
    mode: z.enum(['task', 'integration']),
  })
  .strict()
export type Session = z.infer<typeof registration> & {
  sessionId: string
  baseCommit: string
  branch: string
}
// A persistent manual checkout and an isolated upgrade rehearsal have distinct
// origins. Never infer either role from the task name prefix alone.
export const reservedTask = /^(?:manual|rehearsal)-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
export function isLatest(session: Partial<Session>) {
  return (
    session.mode === 'integration' &&
    !!session.sessionId &&
    session.taskId === 'manual-' + session.sessionId &&
    reservedTask.test(session.taskId)
  )
}
export const manualRef = (id: string) => 'refs/qiutest/manual/' + z.string().uuid().parse(id)

const keyDigest = (key: string) => createHash('sha256').update(key).digest()
function credential(req: IncomingMessage) {
  const key = req.headers['x-qiutest-key']
  if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) throw new HttpError(403, 'Session key required')
  return keyDigest(key)
}

export function sessionStore(home: string, project: string) {
  const dir = join(home, 'sessions')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  const git = (root: string, ...args: string[]) =>
    execFileSync('git', ['--no-optional-locks', '-C', root, ...args], {
      env,
      encoding: 'utf8',
      timeout: 15000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trimEnd()
  const pathFor = (id: string) => join(dir, z.string().uuid().parse(id) + '.json')
  function inspect(root: string, mode: Session['mode'], taskId: string, initial = false) {
    const id = basename(root)
    try {
      if (
        !z.string().uuid().safeParse(id).success ||
        root !== join(home, 'worktrees', id) ||
        realpathSync(root) !== root ||
        root === realpathSync(project)
      )
        throw Error()
      const branch = 'qiutest/' + id
      const entries = git(project, 'worktree', 'list', '--porcelain', '-z').split('\0\0')
      const entry = entries.find((r) => r.startsWith('worktree ' + root + '\0'))?.split('\0')
      if (!entry?.includes('branch refs/heads/' + branch) || entry.some((s) => /^locked|^prunable/.test(s)))
        throw Error()
      const common = (r: string) =>
        realpathSync(git(r, 'rev-parse', '--path-format=absolute', '--git-common-dir'))
      if (
        common(project) !== common(root) ||
        git(root, 'rev-parse', '--show-toplevel') !== root ||
        git(root, 'symbolic-ref', '--short', 'HEAD') !== branch
      )
        throw Error()
      const commit = git(root, 'rev-parse', '--verify', 'HEAD')
      const manual = isLatest({ mode, taskId, sessionId: id })
      const rehearsal = mode === 'task' && taskId === 'rehearsal-' + id
      if (initial && reservedTask.test(taskId) && !manual && !rehearsal) throw Error()
      if (initial || mode === 'integration') {
        const ref = manual ? manualRef(id) : rehearsal ? 'refs/heads/feature/dev^1' : 'refs/heads/feature/dev'
        const ignored = manual || rehearsal ? ['--ignored=matching'] : []
        if (
          commit !== git(project, 'rev-parse', '--verify', ref) ||
          git(root, 'status', '--porcelain', '--untracked-files=normal', ...ignored)
        )
          throw Error()
      }
      return { sessionId: id, branch, commit }
    } catch {
      throw new HttpError(409, 'Unregistered, dirty initial worktree or incorrect branch/base')
    }
  }
  function open(req: IncomingMessage, body: unknown) {
    const parsed = registration.safeParse(body)
    if (!parsed.success) throw new HttpError(400, 'Invalid worktree registration')
    const { workspaceRoot, mode } = parsed.data
    const { sessionId, branch, commit: baseCommit } = inspect(workspaceRoot, mode, parsed.data.taskId, true)
    const session = { ...parsed.data, sessionId, branch, baseCommit }
    const keyHash = credential(req).toString('hex')
    try {
      writeFileSync(pathFor(sessionId), JSON.stringify({ ...session, keyHash }), {
        flag: 'wx',
        mode: 0o600,
        flush: true,
      })
    } catch {
      throw new HttpError(409, 'Worktree already claimed')
    }
    return session
  }
  function resolve(req: IncomingMessage, required: boolean): Session | undefined {
    const id = req.headers['x-qiutest-session']
    if (!id && !required) return
    if (typeof id !== 'string' || !z.string().uuid().safeParse(id).success)
      throw new HttpError(403, 'Start a dedicated QiuTest worktree before testing source')
    let record: Session & { keyHash: string }
    try {
      record = JSON.parse(readFileSync(pathFor(id), 'utf8'))
    } catch {
      throw new HttpError(403, 'Session unavailable')
    }
    const { keyHash, ...session } = record
    if (session.sessionId !== id || !timingSafeEqual(credential(req), Buffer.from(keyHash, 'hex')))
      throw new HttpError(403, 'Invalid session binding')
    return session
  }
  function verify(session: Session) {
    if (!existsSync(pathFor(session.sessionId))) throw new HttpError(403, 'Session closed')
    const { sessionId, branch, commit } = inspect(session.workspaceRoot, session.mode, session.taskId)
    if (
      sessionId !== session.sessionId ||
      branch !== session.branch ||
      (session.mode === 'integration' && commit !== session.baseCommit)
    )
      throw new HttpError(409, 'Worktree identity changed')
    return commit
  }
  return {
    open,
    resolve,
    verify,
    close(session: Session) {
      inspect(session.workspaceRoot, 'task', session.taskId)
      const path = pathFor(session.sessionId)
      renameSync(path, path + '.closed')
      return session
    },
  }
}
