#!/usr/bin/env node
import { start, startLatest, finish as release } from './worktree.ts'
import { headers, openClaim, clearClaim, type Open } from './claims.ts'
import type { Manual } from '../controller/manual.ts'
import type { Session } from '../controller/sessions.ts'
import { discover, planInput, seedInput, type Preview } from '../controller/demo.ts'
import { stat, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'

export const platforms = ['windows', 'macos'] as const
export const suites = ['probe', 'shortcuts', 'browser', 'electron', 'native', 'lan', 'manual'] as const
export const jobPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
export const snapshotPattern = /^[a-zA-Z0-9_-]+$/
type Device = { name: string; platform: string; online: boolean }
type Job = Partial<Session> & {
  id: string
  status: string
  suite?: Run['suite']
  commit?: string
  evidence?: unknown
  heldBy?: string
  manual?: Manual
}
type Run = {
  recover?: true
  platform: (typeof platforms)[number]
  suite: (typeof suites)[number]
  snapshotId?: string
}
export function usesSnapshot(suite: Run['suite']) {
  return suite === 'shortcuts' || suite === 'electron' || suite === 'lan' || suite === 'manual'
}

export function runError({ platform, suite, snapshotId }: Run) {
  if (platform !== 'windows' && ['electron', 'native', 'lan', 'manual'].includes(suite))
    return suite + ' requires Windows'
  if (snapshotId !== undefined && !usesSnapshot(suite))
    return 'Only shortcuts, electron, lan and manual use a snapshot'
}

const terminal = new Set(['PASSED', 'FAILED', 'CANCELLED', 'ERROR', 'STALE', 'ARCHIVED', 'CLOSED'])

async function request<T>(path: string, body?: object, root?: string, key?: string): Promise<T> {
  const home = process.env.QIUTEST_HOME || join(homedir(), '.local/share/qiu-test')
  if (
    body &&
    Date.now() -
      (await stat(join(home, 'activating')).then(
        (s) => s.mtimeMs,
        () => 0,
      )) <
      90000
  )
    throw Error('QiuTest activation in progress. Retry shortly.')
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

export async function currentManual(): Promise<ReturnType<typeof discover>> {
  try {
    return await request('/manual/current')
  } catch (error) {
    // Older controllers keep their active windows. Discovery is read-only until idle activation.
    if (!(error instanceof Error) || error.message !== 'QiuTest HTTP 404 Unknown endpoint') throw error
    const { jobs } = await request<{ jobs: Parameters<typeof discover>[0] }>('/jobs')
    const result = discover(jobs, Date.now(), true)
    if (result.state === 'none' && jobs.length === 50)
      throw Error('Older controller may have truncated the job list. Cannot confirm absence.')
    return result
  }
}

export function previewDemo(input: unknown) {
  const plan = planInput.safeParse(input)
  if (!plan.success) throw Error('Expected manual job, offline target and counts from 1 to 20')
  return request<Preview>('/manual/plan', plan.data)
}

export async function seedDemo(input: unknown) {
  const approval = seedInput.safeParse(input)
  if (!approval.success) throw Error('Confirm a specific preview with --confirm')
  const pending = await request<{ id: string; jobId: string }>('/manual/seed', approval.data)
  for (let i = 0; i < 50; i++) {
    const current = await currentManual()
    if (!('jobId' in current) || current.jobId !== pending.jobId || current.lastSeed?.id !== pending.id) break
    if (current.lastSeed.status === 'done') return current.lastSeed
    if (current.lastSeed.status === 'failed')
      throw Error(
        'Demo verification failed. Partial additions are possible. Check manual current before replanning.',
      )
    await delay(2000)
  }
  throw Error('Unconfirmed demo request ' + pending.id + '. Check manual current. Do not resubmit.')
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
  extendManual: (id: string, root?: string) => request<Job>(jobPath(id) + '/extend', {}, root),
  stopManual: (id: string, root?: string) => request<Job>(jobPath(id) + '/stop', {}, root),
  cancel: (id: string, root?: string) => request<unknown>(jobPath(id) + '/cancel', {}, root),
}

export const electronCases =
  'Windows electron automatically reuses verified caches and always runs the required smoke test. ' +
  'Add e2e/qiutest/<name>.spec.ts to your session snapshot for extra Playwright checks. ' +
  'Each file must default-export an async (desktop, testInfo) function for its own isolated Electron instance. ' +
  'Do not install dependencies or specify external scripts.'

const usage = `qiu-test start TASK | finish | integrate TASK [--suite electron|shortcuts|lan] | gc [--apply]
Source tests require a dedicated worktree. Run inside it or supply --workspace PATH.
qiu-test devices | snapshot | jobs
qiu-test run [--platform windows|macos] [--suite probe|shortcuts|browser|electron|native|lan|manual] [--source snapshot | --snapshot ID] [--wait]
qiu-test report ID | retry ID [--wait] | cancel ID
qiu-test manual current
qiu-test manual plan ID --target HASH --counts '{"customers":1,"molds":10,"products":10,"styles":10,"tasks":10}'
qiu-test manual seed PLAN_ID --confirm
Only after explicit approval: append missing demo rows in the verified persistent offline workspace.
qiu-test manual latest|recover [--wait] [--workspace PROJECT]
qiu-test manual status|extend|stop ID [--workspace PATH]
manual recover only reopens the last verified version with its matching profile.
manual latest uses the persistent offline profile and newest verified feature/dev commit.
run --suite manual is a disposable preview of session code.
For manual runs --wait returns when the Windows desktop is READY. CLOSED does not imply acceptance.
Jobs held by a manual session remain queued and pause the --wait timeout.
${electronCases}
Defaults to windows probe. A snapshot without --suite selects shortcuts.
Windows only: electron, native, lan, manual. Snapshots: shortcuts, electron, lan, manual. All commands accept --json.`

function choice<T extends string>(value: string, allowed: readonly T[]): T {
  const match = allowed.find((option) => option === value)
  if (!match) throw new Error('Expected one of ' + allowed.join(', '))
  return match
}

async function waitForJob(job: Job, wait: boolean, root?: string, manual = job.suite === 'manual') {
  let deadline = Date.now() + 20 * 60_000
  let announced: string | undefined
  while (wait && !terminal.has(job.status)) {
    if (manual && job.status === 'RUNNING' && job.manual?.phase === 'READY') return { data: job, code: 0 }
    const now = Date.now()
    const heldBy = job.status === 'QUEUED' ? job.heldBy : undefined
    if (heldBy && heldBy !== announced)
      console.error(JSON.stringify({ id: job.id, status: job.status, heldBy }))
    announced = heldBy
    if (!heldBy && now >= deadline) throw new Error('Timed out waiting for job ' + job.id)
    await delay(heldBy ? 5000 : 1000)
    job = await api.report(job.id, root)
    if (heldBy) deadline += Date.now() - now
  }
  return { data: job, code: terminal.has(job.status) && (manual || job.status !== 'PASSED') ? 1 : 0 }
}

export async function manualLatest(root: string | undefined, wait = false, recover = false) {
  const { workspaceRoot } = await startLatest(root, recover)
  let job: Job
  try {
    job = await api.run(
      { platform: 'windows', suite: 'manual', ...(recover ? { recover: true as const } : {}) },
      workspaceRoot,
    )
  } catch (error) {
    // A lost response can leave an active job. The controller protects its workspace.
    await release(workspaceRoot).catch(() => {})
    throw error
  }
  const { data, code } = await waitForJob(job, wait, workspaceRoot, true)
  return { data: { ...data, workspaceRoot }, code }
}

export async function integrate(id: string, suites: Run['suite'][], cwd: string, expected?: string) {
  if (suites.includes('manual')) throw new Error('Manual sessions cannot run as integration checks')
  const session = await start(id, 'integration', cwd)
  const results: Job[] = []
  try {
    if (expected && session.baseCommit !== expected) throw Error('feature/dev advanced before integration')
    const root = session.workspaceRoot
    const snapshot = await api.snapshot(root)
    for (const suite of suites) {
      const result = await waitForJob(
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
      counts: { type: 'string' },
      target: { type: 'string' },
      confirm: { type: 'boolean' },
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
  const latest = command === 'manual' && (id === 'latest' || id === 'recover')
  const needsId = ['start', 'integrate', 'report', 'retry', 'cancel', 'manual'].includes(command)
  const runOptions = [values.platform, values.suite, values.source, values.snapshot]
  if (
    extra.length !== (command === 'manual' && !latest && id !== 'current' ? 1 : 0) ||
    (values.confirm && !(command === 'manual' && id === 'seed')) ||
    ((values.counts !== undefined || values.target !== undefined) &&
      !(command === 'manual' && id === 'plan')) ||
    (command === 'manual' && ['current', 'plan', 'seed'].includes(id) && root !== undefined) ||
    needsId !== (id !== undefined) ||
    (values.apply && command !== 'gc') ||
    (command === 'integrate' && (values.platform || values.source || values.snapshot || root)) ||
    (!['integrate', 'run'].includes(command) && runOptions.some((value) => value !== undefined)) ||
    (values.wait && !latest && !['run', 'retry'].includes(command))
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
    case 'manual': {
      if (id === 'current') return { data: await currentManual(), code: 0 }
      if (id === 'plan') {
        let counts: unknown
        try {
          counts = JSON.parse(values.counts ?? '')
        } catch {
          throw Error('Expected --counts JSON object')
        }
        return { data: await previewDemo({ jobId: extra[0], target: values.target, counts }), code: 0 }
      }
      if (id === 'seed')
        return { data: await seedDemo({ planId: extra[0], confirm: values.confirm }), code: 0 }
      if (latest) return manualLatest(root, !!values.wait, id === 'recover')
      const action = choice(id, ['status', 'extend', 'stop'] as const)
      const jobId = extra[0]
      if (action === 'status') return waitForJob(await api.report(jobId, root), false, root, true)
      const control = action === 'extend' ? api.extendManual : api.stopManual
      return { data: await control(jobId, root), code: 0 }
    }
    case 'report':
      return waitForJob(await api.report(id, root), false)
    case 'retry':
      return waitForJob(await api.retry(id, root), !!values.wait, root)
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
      return waitForJob(
        await api.run({ platform, suite, snapshotId }, root),
        !!values.wait,
        root,
        suite === 'manual',
      )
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
