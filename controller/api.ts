import { randomUUID, timingSafeEqual } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { jobPattern, platforms, runError, snapshotPattern, suites, usesSnapshot } from '../cli/index.ts'
import { createSnapshot, type Snapshot } from '../snapshot/index.ts'

const runSchema = z
  .object({
    platform: z.enum(platforms),
    suite: z.enum(suites),
    snapshotId: z.string().max(128).regex(snapshotPattern).optional(),
  })
  .strict()
  .refine((input) => !runError(input))
type Run = z.infer<typeof runSchema>
type Result = {
  status: 'QUEUED' | 'RUNNING' | 'PASSED' | 'FAILED' | 'CANCELLED' | 'ERROR'
  evidence?: unknown
}
type Job = Run &
  Result & {
    id: string
    sha256: string
    requestId?: number
    createdAt: string
    updatedAt: string
    retryOf?: string
    infrastructureRetry?: Result & { requestId: number; reason: string }
    cancelRequested?: boolean
    cancellationSent?: boolean
    pollUnavailable?: boolean
    timedOut?: boolean
    error?: string
  }
interface Adapter {
  devices(): Promise<Array<{ name: string; platform: string; online: boolean }>>
  dispatch(job: Pick<Job, 'id' | 'platform' | 'suite' | 'sha256'>): Promise<number>
  poll(requestId: number, job: Job): Promise<Result & { retryReason?: string }>
  cancel(requestId: number): Promise<void>
}

class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function save(path: string, data: unknown) {
  const temp = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flag: 'wx', flush: true })
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
}

async function readBody(req: IncomingMessage) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new HttpError(415, 'Expected application/json')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 4096) throw new HttpError(413, 'Request too large')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString()) as unknown
  } catch {
    throw new HttpError(400, 'Invalid JSON')
  }
}

const active = (job: Job) => job.status === 'QUEUED' || job.status === 'RUNNING'
const timeout = 15 * 60_000

export function createApi(
  adapter: Adapter,
  {
    home = process.env.QIUTEST_HOME || join(homedir(), '.local/share/qiu-test'),
    snapshot = createSnapshot,
    now = Date.now,
  } = {},
) {
  const token = readFileSync(join(home, 'api.token'), 'utf8').trim()
  const { project } = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))
  if (!token || typeof project !== 'string' || !isAbsolute(project))
    throw new Error('Invalid QiuTest configuration')
  const authorization = Buffer.from('Bearer ' + token)
  const jobs = new Map<string, Job>()
  const jobDir = join(home, 'jobs')
  const snapshots = join(home, 'snapshots')
  const input = (id: string) => join(home, 'input', id + '.zip')
  const timestamp = () => new Date(now()).toISOString()
  for (const dir of [jobDir, snapshots, join(home, 'input')]) mkdirSync(dir, { recursive: true, mode: 0o700 })

  function store(job: Job) {
    job.updatedAt = timestamp()
    save(join(jobDir, job.id + '.json'), job)
    jobs.set(job.id, job)
    if (!active(job)) {
      rmSync(input(job.id), { force: true })
      rmSync(join(home, 'input', job.id + '.runtime.zip'), { force: true })
    }
    return job
  }

  for (const name of readdirSync(jobDir)) {
    if (!name.endsWith('.json') || !jobPattern.test(name.slice(0, -5))) continue
    const job: Job = JSON.parse(readFileSync(join(jobDir, name), 'utf8'))
    if (name !== job.id + '.json') throw new Error('Job metadata mismatch')
    jobs.set(job.id, job)
  }

  async function capture() {
    try {
      const data = await snapshot(project, join(snapshots, randomUUID()))
      save(join(snapshots, data.id + '.json'), data)
      return data
    } catch {
      throw new HttpError(500, 'Unable to create project snapshot')
    }
  }

  function lookup(id: string): Snapshot {
    try {
      return JSON.parse(readFileSync(join(snapshots, id + '.json'), 'utf8'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new HttpError(404, 'Unknown snapshot')
      throw error
    }
  }

  async function dispatch(job: Job, data?: Snapshot) {
    const { id, platform, suite, sha256 } = job
    let requestId: number
    try {
      if (data) linkSync(data.archive, input(id))
      requestId = await adapter.dispatch({ id, platform, suite, sha256 })
    } catch {
      return store({
        ...job,
        status: 'ERROR',
        cancelRequested: false,
        error: 'Could not stage or dispatch job',
      })
    }
    return store({ ...jobs.get(id)!, requestId })
  }

  async function submit(run: Run, retryOf?: string) {
    const data = run.snapshotId
      ? lookup(run.snapshotId)
      : usesSnapshot(run.suite)
        ? await capture()
        : undefined
    const id = randomUUID()
    const job = store({
      ...run,
      id,
      retryOf,
      status: 'QUEUED',
      snapshotId: data?.id,
      sha256: data?.sha256 ?? 'none',
      createdAt: timestamp(),
      updatedAt: timestamp(),
    })
    return dispatch(job, data)
  }

  // Polling and cancellation must not overwrite each other's terminal results.
  const polling = new Map<string, Promise<Job>>()
  async function refresh(job: Job, cancel = false) {
    const requestId = job.requestId
    if (requestId === undefined || (!active(job) && !job.cancelRequested)) return job
    if (cancel && !job.cancelRequested) job = store({ ...job, cancelRequested: true })
    if (!job.timedOut && now() - Date.parse(job.createdAt) >= timeout) {
      job = store({
        ...job,
        status: 'ERROR',
        error: 'Job timed out',
        timedOut: true,
        cancelRequested: true,
      })
    }
    if (job.cancelRequested && !job.cancellationSent) {
      // A cancellation can race a completed build. Only the observed result confirms it.
      const sent = await adapter.cancel(requestId).then(
        () => true,
        () => false,
      )
      if (sent) job = store({ ...job, cancellationSent: true })
    }
    let result: Awaited<ReturnType<Adapter['poll']>>
    try {
      result = await adapter.poll(requestId, job)
    } catch (error) {
      if (!job.pollUnavailable) store({ ...jobs.get(job.id)!, pollUnavailable: true })
      throw error
    }
    // A user may request cancellation while the terminal poll is in flight.
    job = jobs.get(job.id)!
    if (
      result.retryReason &&
      result.evidence &&
      (result.status === 'ERROR' || result.status === 'FAILED') &&
      !job.infrastructureRetry &&
      !job.cancelRequested &&
      !job.timedOut &&
      now() - Date.parse(job.createdAt) < timeout
    ) {
      // Persist the spent attempt before dispatch. A crash in this gap is ambiguous,
      // so startup marks it interrupted instead of repeating the request.
      const retry = store({
        ...job,
        status: 'QUEUED',
        requestId: undefined,
        pollUnavailable: false,
        evidence: undefined,
        infrastructureRetry: {
          requestId,
          status: result.status,
          reason: result.retryReason,
          evidence: result.evidence,
        },
      })
      return dispatch(retry)
    }
    const pending = result.status === 'QUEUED' || result.status === 'RUNNING'
    if (
      !job.pollUnavailable &&
      pending &&
      (job.timedOut || (job.status === result.status && !result.evidence))
    )
      return job
    return store({
      ...job,
      status: job.timedOut ? 'ERROR' : result.status,
      pollUnavailable: false,
      evidence: result.evidence,
      cancelRequested: pending ? job.cancelRequested : false,
    })
  }

  async function check(id: string, cancel = false): Promise<Job> {
    const previous = polling.get(id)
    if (previous) {
      if (!cancel) return previous
      const job = jobs.get(id)!
      if (active(job) && !job.cancelRequested) store({ ...job, cancelRequested: true })
      await previous.catch(() => {})
      return check(id, true)
    }
    const pending = refresh(jobs.get(id)!, cancel).finally(() => polling.delete(id))
    polling.set(id, pending)
    return pending
  }

  function monitor() {
    for (const job of jobs.values()) {
      if (job.requestId !== undefined && (active(job) || job.cancelRequested) && !polling.has(job.id)) {
        // A temporary Buildbot outage must not manufacture a passing or failing result.
        void check(job.id).catch(() => {})
      }
    }
  }

  async function handle(req: IncomingMessage) {
    const addr = server.address()
    if (
      !addr ||
      typeof addr === 'string' ||
      req.headers.host !== '127.0.0.1:' + addr.port ||
      req.headers.origin
    ) {
      throw new HttpError(403, 'Local clients only')
    }
    const provided = Buffer.from(req.headers.authorization ?? '')
    if (provided.length !== authorization.length || !timingSafeEqual(provided, authorization)) {
      throw new HttpError(401, 'Unauthorized')
    }
    const path = req.url || ''
    if (req.method === 'GET') {
      if (path === '/devices') {
        try {
          return { devices: await adapter.devices() }
        } catch {
          throw new HttpError(502, 'Buildbot unavailable')
        }
      }
      if (path === '/jobs') {
        return {
          jobs: [...jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 50),
        }
      }
    } else if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed')

    if (req.method === 'POST') {
      const body = await readBody(req)
      if (path === '/jobs') {
        const run = runSchema.safeParse(body)
        if (!run.success) throw new HttpError(400, 'Invalid job parameters')
        return submit(run.data)
      }
      if (!z.object({}).strict().safeParse(body).success) throw new HttpError(400, 'Expected an empty object')
      if (path === '/snapshots') {
        const { archive: _, ...data } = await capture()
        return data
      }
    }
    const match = /^\/jobs\/([^/]+)(?:\/(cancel|retry))?$/.exec(path)
    if (!match || !jobPattern.test(match[1]) || (req.method === 'POST') !== Boolean(match[2])) {
      throw new HttpError(404, 'Unknown endpoint')
    }
    const job = jobs.get(match[1])
    if (!job) throw new HttpError(404, 'Unknown job')
    if (match[2] === 'retry') {
      if (active(job) || job.cancelRequested) throw new HttpError(409, 'Job is still active')
      const { platform, suite, snapshotId } = job
      return submit({ platform, suite, snapshotId }, job.id)
    }
    if (match[2] === 'cancel') {
      if (!active(job)) return job
      if (job.requestId === undefined && !polling.has(job.id))
        throw new HttpError(409, 'Dispatch still in progress')
      try {
        return await check(job.id, true)
      } catch {
        throw new HttpError(502, 'Could not confirm cancellation')
      }
    }
    return job
  }

  const server = createServer({ requestTimeout: 15_000 }, async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    try {
      res.end(JSON.stringify(await handle(req)))
    } catch (error) {
      res.statusCode = error instanceof HttpError ? error.status : 500
      res.end(JSON.stringify({ error: error instanceof HttpError ? error.message : 'QiuTest API error' }))
    }
  })
  server.once('listening', () => {
    // Never redispatch an ambiguous job after a controller restart.
    for (const job of jobs.values()) {
      if (active(job) && job.requestId === undefined)
        store({ ...job, status: 'ERROR', cancelRequested: false, error: 'Dispatch interrupted' })
      else if (!active(job)) rmSync(input(job.id), { force: true })
    }
    monitor()
    const timer = setInterval(monitor, 1500)
    server.once('close', () => clearInterval(timer))
  })
  return server
}

if (import.meta.main) {
  const { devices, dispatch, poll, cancel } = await import('./buildbot.ts')
  createApi({ devices, dispatch, poll, cancel }).listen(7422, '127.0.0.1')
}
