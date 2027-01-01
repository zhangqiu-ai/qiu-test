#!/usr/bin/env node
import { start, finish as release } from './worktree.ts'
import { headers, openClaim, clearClaim, type Open } from './claims.ts'
import type { Session } from '../controller/sessions.ts'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'

export const platforms = ['windows', 'macos'] as const
export const suites = ['probe', 'shortcuts', 'browser', 'electron', 'native', 'lan'] as const
export const jobPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
export const snapshotPattern = /^[a-zA-Z0-9_-]+$/
type Device = { name: string; platform: string; online: boolean }
type Job = Partial<Session> & { id: string; status: string; commit?: string; evidence?: unknown }
type Run = { platform: (typeof platforms)[number]; suite: (typeof suites)[number]; snapshotId?: string }
export function usesSnapshot(suite: Run['suite']) {
  return suite === 'shortcuts' || suite === 'electron' || suite === 'lan'
}

export function runError({ platform, suite, snapshotId }: Run) {
  if (platform !== 'windows' && ['electron', 'native', 'lan'].includes(suite))
    return suite + ' requires Windows'
  if (snapshotId !== undefined && !usesSnapshot(suite))
    return 'Only shortcuts, electron and lan use a snapshot'
}

const terminal = new Set(['PASSED', 'FAILED', 'CANCELLED', 'ERROR', 'STALE', 'ARCHIVED'])

async function request<T>(path: string, body?: object, root?: string, key?: string): Promise<T> {
  const home = process.env.QIUTEST_HOME || join(homedir(), '.local/share/qiu-test')
  const token = (await readFile(join(home, 'api.token'), 'utf8')).trim()
  if (!token) throw new Error('Missing QiuTest API token')
  const response = await fetch('http://127.0.0.1:7422' + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      ...(key ? { 'x-qiutest-key': key } : await headers(root)),
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180_000),
    redirect: 'error',
  })
  if (!response.ok) {
    const result = await response.json().catch(() => null)
    const message = typeof result?.error === 'string' ? result.error.replaceAll(token, '[redacted]') : ''
    throw new Error(`QiuTest HTTP ${response.status} ${message}`.trim())
  }
  return response.json() as Promise<T>
}

function jobPath(id: string) {
  if (!jobPattern.test(id)) throw new Error('Expected a job UUID')
  return '/jobs/' + id
}

// The CLI and MCP server share one fixed local endpoint and the same allowed actions.
export const api = {
  devices: () => request<{ devices: Device[] }>('/devices'),
  open: (input: Open) => openClaim(input, (key) => request<Session>('/sessions', input, undefined, key)),
  close: async (root: string) => {
    const session = await request<Session>('/sessions/close', {}, root)
    await clearClaim(root)
    return session
  },
  plan: (root: string) => request<{ suites: Run['suite'][] }>('/sessions/suites', undefined, root),
  gc: (apply = false) => request<unknown>(apply ? '/gc' : '/gc/preview', {}),
  snapshot: (root?: string) => request<{ id: string; sha256: string } & Session>('/snapshots', {}, root),
  jobs: () => request<unknown>('/jobs'),
  run: (input: Run, root?: string) => request<Job>('/jobs', input, root),
  report: (id: string, root?: string) => request<Job>(jobPath(id), undefined, root),
  retry: (id: string, root?: string) => request<Job>(jobPath(id) + '/retry', {}, root),
  cancel: (id: string, root?: string) => request<unknown>(jobPath(id) + '/cancel', {}, root),
}

const usage = `qiu-test start TASK | finish | integrate TASK [--suite electron|shortcuts|lan] | gc [--apply]
Source tests require a dedicated worktree. Run inside it or supply --workspace PATH.
qiu-test devices | snapshot | jobs
qiu-test run [--platform windows|macos] [--suite probe|shortcuts|browser|electron|native|lan] [--source snapshot | --snapshot ID] [--wait]
qiu-test report ID | retry ID [--wait] | cancel ID
Defaults to windows probe. A snapshot without --suite selects shortcuts.
Windows only: electron, native, lan. Snapshots: shortcuts, electron, lan. All commands accept --json.`

function choice<T extends string>(value: string, allowed: readonly T[]): T {
  const match = allowed.find((option) => option === value)
  if (!match) throw new Error('Expected one of ' + allowed.join(', '))
  return match
}

async function finish(job: Job, wait: boolean, root?: string) {
  const deadline = Date.now() + 20 * 60_000
  while (wait && !terminal.has(job.status)) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for job ' + job.id)
    await delay(1000)
    job = await api.report(job.id, root)
  }
  return { data: job, code: terminal.has(job.status) && job.status !== 'PASSED' ? 1 : 0 }
}

export async function integrate(id: string, suites: Run['suite'][], cwd: string, expected?: string) {
  const session = await start(id, 'integration', cwd)
  const results: Job[] = []
  try {
    if (expected && session.baseCommit !== expected) throw Error('feature/dev advanced before integration')
    const root = session.workspaceRoot
    const snapshot = await api.snapshot(root)
    for (const suite of suites) {
      const result = await finish(
        await api.run({ platform: 'windows', suite, snapshotId: snapshot.id }, root),
        true,
        root,
      )
      results.push(result.data)
      if (result.code) break
    }
    return results
  } finally {
    await release(session.workspaceRoot)
  }
}

export async function execute(args: string[]) {
  const {
    values,
    positionals: [command, id, ...extra],
  } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      workspace: { type: 'string' },
      apply: { type: 'boolean' },
      platform: { type: 'string' },
      suite: { type: 'string' },
      source: { type: 'string' },
      snapshot: { type: 'string' },
      wait: { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help || !args.length) return { data: usage, code: 0 }
  const root = values.workspace
  const needsId = ['start', 'integrate', 'report', 'retry', 'cancel'].includes(command)
  const runOptions = [values.platform, values.suite, values.source, values.snapshot]
  if (
    extra.length ||
    needsId !== (id !== undefined) ||
    (values.apply && command !== 'gc') ||
    (command === 'integrate' && (values.platform || values.source || values.snapshot || root)) ||
    (!['integrate', 'run'].includes(command) && runOptions.some((value) => value !== undefined)) ||
    (values.wait && !['run', 'retry'].includes(command))
  )
    throw new Error(usage)
  switch (command) {
    case 'start': {
      return { data: await start(id, 'task', root), code: 0 }
    }
    case 'finish': {
      return { data: await release(root || process.cwd()), code: 0 }
    }
    case 'gc':
      return { data: await api.gc(values.apply), code: 0 }
    case 'integrate': {
      const suite = choice(values.suite || 'electron', ['electron', 'shortcuts', 'lan'] as const)
      const [data] = await integrate(id, [suite], process.cwd())
      return { data, code: data.status === 'PASSED' ? 0 : 1 }
    }
    case 'devices':
      return { data: await api.devices(), code: 0 }
    case 'snapshot':
      return { data: await api.snapshot(root), code: 0 }
    case 'jobs':
      return { data: await api.jobs(), code: 0 }
    case 'report':
      return finish(await api.report(id, root), false)
    case 'retry':
      return finish(await api.retry(id, root), !!values.wait, root)
    case 'cancel':
      return { data: await api.cancel(id, root), code: 0 }
    case 'run': {
      const snapshotId = values.snapshot
      if (values.source !== undefined && (values.source !== 'snapshot' || snapshotId !== undefined)) {
        throw new Error('Use --source snapshot or --snapshot ID')
      }
      if (snapshotId !== undefined && !snapshotPattern.test(snapshotId))
        throw new Error('Invalid snapshot ID')
      const platform = choice(values.platform ?? 'windows', platforms)
      const suite = choice(values.suite ?? (values.source || snapshotId ? 'shortcuts' : 'probe'), suites)
      const error = runError({ platform, suite, snapshotId: snapshotId ?? values.source })
      if (error) throw new Error(error)
      return finish(await api.run({ platform, suite, snapshotId }, root), !!values.wait, root)
    }
    default:
      throw new Error(usage)
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const json = args.includes('--json')
  try {
    const { data, code } = await execute(args)
    console.log(!json && typeof data === 'string' ? data : JSON.stringify(data, null, json ? 0 : 2))
    process.exitCode = code
  } catch (error) {
    const message = error instanceof Error ? error.message : 'QiuTest request failed'
    console.error(json ? JSON.stringify({ error: message }) : message)
    process.exitCode = 1
  }
}
