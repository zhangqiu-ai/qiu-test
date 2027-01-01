import { randomBytes, createHash } from 'node:crypto'
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, join, relative, resolve } from 'node:path'
import { homedir } from 'node:os'
import type { Session } from '../controller/sessions.ts'

const home = () => process.env.QIUTEST_HOME || join(homedir(), '.local/share/qiu-test')
const claim = (id: string) => join(home(), 'claims', id + '.json')
// A stdio server without a client-provided ID owns only its own process's claims.
const nestedIntegrations = new Set<string>()
function owner() {
  const caller =
    process.env.QIUTEST_SESSION_OWNER ||
    process.env.CODEX_THREAD_ID ||
    process.env.CLAUDE_CODE_SESSION_ID ||
    process.env.GEMINI_SESSION_ID
  if (!caller?.trim()) throw Error('Assign a unique QIUTEST_SESSION_OWNER to this AI session before starting')
  return createHash('sha256').update(caller).digest('hex')
}
function current(cwd: string) {
  const path = relative(join(home(), 'worktrees'), resolve(cwd))
  return !path || path.startsWith('..') ? undefined : path.split('/')[0]
}
export async function headers(root?: string): Promise<Record<string, string>> {
  const local = current(process.cwd())
  const id = root ? current(root) : local
  if (!id && !root) return {}
  if (
    !id ||
    (local && id !== local && !nestedIntegrations.has(id)) ||
    (root && resolve(root) !== join(home(), 'worktrees', id))
  )
    throw Error('Workspace does not match calling session')
  const data = JSON.parse(
    await readFile(claim(id), 'utf8').catch(() => {
      throw Error('Missing QiuTest session claim')
    }),
  )
  if (data.owner !== owner() || data.sessionId !== id) throw Error('Session belongs to a different caller')
  return { 'x-qiutest-session': id, 'x-qiutest-key': data.key } as Record<string, string>
}
export type Open = Pick<Session, 'workspaceRoot' | 'taskId' | 'mode'>
export async function openClaim(input: Open, send: (key: string) => Promise<Session>) {
  const root = await realpath(input.workspaceRoot)
  const id = basename(root)
  if (root !== join(home(), 'worktrees', id) || root !== input.workspaceRoot) throw Error('Invalid workspace')
  await mkdir(join(home(), 'claims'), { recursive: true, mode: 0o700 })
  const key = randomBytes(32).toString('hex')
  await writeFile(claim(id), JSON.stringify({ key, sessionId: id, owner: owner() }), {
    flag: 'wx',
    mode: 0o600,
  })
  try {
    const result = await send(key)
    if (
      result.workspaceRoot !== root ||
      result.sessionId !== id ||
      result.taskId !== input.taskId ||
      result.mode !== input.mode
    )
      throw Error('Registration mismatch')
    if (result.mode === 'integration') nestedIntegrations.add(id)
    return result
  } catch (error) {
    await rm(claim(id), { force: true })
    throw error
  }
}
export async function clearClaim(root: string) {
  nestedIntegrations.delete(basename(root))
  await rm(claim(basename(root)), { force: true })
}
