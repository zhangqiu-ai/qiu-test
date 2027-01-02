import { demoPlans, discover } from './demo.ts'
import { connectManual, control, deadline, display, receive, type Manual } from './manual.ts'
import { execFileSync } from 'node:child_process'
import { disposeManual, latestCommit, lastReadyCommit, lastReadyRef } from '../cli/worktree.ts'
import { clearClaim } from '../cli/claims.ts'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import {
  lstatSync,
  realpathSync,
  existsSync,
  statSync,
  statfsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { jobPattern, platforms, runError, snapshotPattern, suites, usesSnapshot } from '../cli/index.ts'
import { HttpError, isLatest, sessionStore, type Session } from './sessions.ts'
import { beginCapture, deduplicate, retain } from './retention.ts'
import { sourceDigest, createSnapshot, type Snapshot } from '../snapshot/index.ts'

const runSchema = z
  .object({
    platform: z.enum(platforms),
    suite: z.enum(suites),
    recover: z.literal(true).optional(),
    snapshotId: z.string().max(128).regex(snapshotPattern).optional(),
  })
  .strict()
  .refine((input) => !runError(input))
type Run = z.infer<typeof runSchema>
type Result = {
  status: 'QUEUED' | 'RUNNING' | 'PASSED' | 'FAILED' | 'CANCELLED' | 'ERROR' | 'CLOSED'
  evidence?: unknown
}
type Bound = Snapshot & Session
type Job = Partial<Session> & { commit?: string; sourceDigest?: string; sourceProof?: string } & Run &
  Result & {
    id: string
    sha256: string
    manual?: Manual
    heldBy?: string
    releasedAt?: string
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
  dispatch(job: Pick<Job, 'id' | 'platform' | 'suite' | 'sha256'> & { profile?: string }): Promise<number>
  poll(requestId: number, job: Job): Promise<Result & { retryReason?: string }>
  cancel(requestId: number): Promise<void>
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
    digest = sourceDigest,
    now = Date.now,
    manualLink = connectManual,
    developmentTip = latestCommit,
  } = {},
) {
  const token = readFileSync(join(home, 'api.token'), 'utf8').trim()
  const { project } = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))
  if (!token || typeof project !== 'string' || !isAbsolute(project))
    throw new Error('Invalid QiuTest configuration')
  const bindings = sessionStore(home, project)
  const authorization = Buffer.from('Bearer ' + token)
  const jobs = new Map<string, Job>()
  const jobDir = join(home, 'jobs')
  const snapshots = join(home, 'snapshots')
  const input = (id: string) => join(home, 'input', id + '.zip')
  const timestamp = () => new Date(now()).toISOString()
  for (const dir of [jobDir, snapshots, join(home, 'input')]) mkdirSync(dir, { recursive: true, mode: 0o700 })

  // Serialize filesystem crawls. Never run multiple compressors or queue unbounded closures.
  let tail = Promise.resolve()
  let waiting = 0
  const busy = new Set<string>()
  function serialized<T>(fn: () => Promise<T>): Promise<T> {
    if (waiting >= 12) return Promise.reject(new HttpError(429, 'Controller busy, retry later'))
    waiting++
    const result = tail.then(fn).finally(() => {
      waiting--
    })
    tail = result.then(
      () => {},
      () => {},
    )
    return result
  }
  function protectedIds() {
    const activeIds = new Set(busy)
    for (const job of jobs.values())
      if ((active(job) || job.cancelRequested) && job.snapshotId) activeIds.add(job.snapshotId)
    return activeIds
  }
  function pruneHistory() {
    // The JSON report remains addressable on disk.
    if (jobs.size <= 128) return
    for (const [id, job] of jobs) {
      if (jobs.size <= 96) break
      if (!active(job) && !job.cancelRequested) jobs.delete(id)
    }
  }
  let channel: { id: string; close: () => void } | undefined
  const inFlight = (job: Job) => active(job) || job.cancelRequested
  const windowsBusy = () => [...jobs.values()].find((j) => j.platform === 'windows' && inFlight(j))
  const plans = demoPlans()
  const liveManual = () => [...jobs.values()].find((j) => j.manual && inFlight(j))
  function visible(job: Job) {
    return job.manual ? { ...job, manual: display(job.manual, now()) } : job
  }
  async function listenForWindow(id: string) {
    if (channel?.id === id) return
    if (channel) throw new Error('Manual channel busy')
    const close = await manualLink(home, (data) => {
      const job = jobs.get(id)
      if (!job?.manual || !active(job) || job.cancelRequested)
        throw new HttpError(409, 'Manual session expired')
      const { state, reply } = receive(job, data, now())
      if (!job.manual.readyAt && !state.stopAt && state.storage === 'persistent' && !job.recover) {
        execFileSync(
          'git',
          [
            '--no-optional-locks',
            '-c',
            'core.hooksPath=/dev/null',
            '-C',
            project,
            'update-ref',
            lastReadyRef,
            job.commit!,
          ],
          {
            stdio: 'ignore',
            timeout: 2000,
            env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
          },
        )
      }
      store({ ...job, status: 'RUNNING', manual: state })
      return reply
    })
    channel = { id, close }
  }
  async function reap(job: Job) {
    if (
      !isLatest(job) ||
      !job.taskId ||
      job.mode !== 'integration' ||
      !job.sessionId ||
      !job.workspaceRoot ||
      !job.baseCommit ||
      !job.branch ||
      !existsSync(join(home, 'sessions', job.sessionId + '.json'))
    )
      return
    const session: Session = {
      sessionId: job.sessionId,
      taskId: job.taskId,
      workspaceRoot: job.workspaceRoot,
      baseCommit: job.baseCommit,
      branch: job.branch,
      mode: job.mode,
    }
    await disposeManual(session, () => {
      idle(session)
      bindings.close(session)
    })
    await clearClaim(session.workspaceRoot)
    collect()
  }
  function store(job: Job) {
    if (job.manual && !inFlight(job)) {
      job = { ...job, manual: { ...job.manual, phase: 'CLOSED' } }
      if (channel?.id === job.id) {
        channel.close()
        channel = undefined
      }
      void serialized(() => reap(job)).catch(() =>
        console.error('Preserved manual workspace for review', job.id),
      )
    }
    job.updatedAt = timestamp()
    save(join(jobDir, job.id + '.json'), job)
    jobs.set(job.id, job)
    pruneHistory()
    if (!active(job) && !job.cancelRequested) {
      rmSync(input(job.id), { force: true })
      for (const suffix of ['.runtime.zip', '.electron.zip', '.electron.sha256'])
        rmSync(join(home, 'input', job.id + suffix), { force: true })
    }
    return job
  }

  for (const name of readdirSync(jobDir).sort(
    (a, b) => statSync(join(jobDir, a)).mtimeMs - statSync(join(jobDir, b)).mtimeMs,
  )) {
    if (!name.endsWith('.json') || !jobPattern.test(name.slice(0, -5))) continue
    const job: Job = JSON.parse(readFileSync(join(jobDir, name), 'utf8'))
    if (name !== job.id + '.json') throw new Error('Job metadata mismatch')
    jobs.set(job.id, job)
    pruneHistory()
  }

  function collect(dryRun = false) {
    return retain(home, protectedIds(), now(), dryRun)
  }
  async function capture(session: Session): Promise<Bound> {
    const commit = bindings.verify(session)
    collect()
    const disk = statfsSync(home)
    if (disk.bavail * disk.bsize < 2 * 1024 ** 3) throw new HttpError(507, 'Insufficient snapshot space')
    const dir = join(snapshots, randomUUID())
    beginCapture(home, dir)
    busy.add(dir)
    try {
      const data = { ...(await snapshot(session.workspaceRoot, dir)), ...session }
      if (bindings.verify(session) !== commit || data.commit !== commit)
        throw new HttpError(409, 'Worktree changed during snapshot')
      deduplicate(home, data)
      save(join(snapshots, data.id + '.json'), data)
      return data
    } catch (error) {
      rmSync(dir, { recursive: true, force: true })
      if (error instanceof HttpError) throw error
      throw new HttpError(409, 'Snapshot rejected. Check source stability and file exclusions')
    } finally {
      busy.delete(dir)
    }
  }

  async function current(session: Session, source: Partial<Bound>) {
    try {
      if (
        session.sessionId !== source.sessionId ||
        session.workspaceRoot !== source.workspaceRoot ||
        session.branch !== source.branch ||
        session.taskId !== source.taskId ||
        session.baseCommit !== source.baseCommit ||
        session.mode !== source.mode ||
        bindings.verify(session) !== source.commit
      )
        return false
      return (
        (await digest(session.workspaceRoot)) === source.sourceDigest &&
        bindings.verify(session) === source.commit
      )
    } catch {
      return false
    }
  }
  async function report(job: Job, session?: Session) {
    if (!job.snapshotId || active(job)) return visible(job)
    const valid = session && (await serialized(() => current(session, job)))
    return {
      ...job,
      executionStatus: job.status,
      freshness: !session ? 'ARCHIVED' : valid ? 'CURRENT' : 'STALE',
      status: job.status === 'PASSED' && !valid ? (session ? 'STALE' : 'ARCHIVED') : job.status,
    }
  }

  function lookup(id: string): Bound {
    try {
      const data = JSON.parse(readFileSync(join(snapshots, id + '.json'), 'utf8'))
      if (data.id !== id || !existsSync(data.archive)) throw new HttpError(410, 'Snapshot expired')
      if (
        dirname(dirname(data.archive)) !== snapshots ||
        join(dirname(data.archive), id + '.zip') !== data.archive ||
        realpathSync(data.archive) !== data.archive ||
        !lstatSync(data.archive).isFile()
      )
        throw new HttpError(410, 'Invalid snapshot path')
      return data
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new HttpError(404, 'Unknown snapshot')
      throw error
    }
  }

  async function dispatch(job: Job, data?: Snapshot) {
    const { id, platform, suite, sha256 } = job
    let requestId: number
    try {
      if (job.manual) await listenForWindow(job.id)
      if (data) linkSync(data.archive, input(id))
      const storage = job.manual?.storage
      const profile = job.recover
        ? 'recover'
        : storage === 'seed' || storage === 'verify'
          ? storage + '-' + job.sessionId
          : storage
      requestId = await adapter.dispatch({ id, platform, suite, sha256, ...(profile ? { profile } : {}) })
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

  // Independent of the bounded report cache. Only remember suites this task actually used.
  const suitePath = (session: Session) => join(home, 'sessions', session.sessionId + '.suites.json')
  function remembered(session: Session): Run['suite'][] {
    const path = suitePath(session)
    return existsSync(path)
      ? z
          .array(z.enum(suites))
          .parse(JSON.parse(readFileSync(path, 'utf8')))
          .filter((s) => s !== 'manual' && usesSnapshot(s))
      : []
  }
  function idle(session: Session) {
    if ([...jobs.values()].some((j) => j.sessionId === session.sessionId && (active(j) || j.cancelRequested)))
      throw new HttpError(409, 'Session still has active tests')
  }
  async function submit(run: Run, session?: Session, retryOf?: string) {
    const needsSource = usesSnapshot(run.suite)
    const persistent = session && isLatest(session)
    if (run.recover && !persistent) throw new HttpError(403, 'Recovery requires a dedicated manual checkout')
    if (persistent && (run.suite !== 'manual' || run.snapshotId))
      throw new HttpError(409, 'Start a fresh latest manual session')
    const rehearsal = session?.mode === 'task' && session.taskId === 'rehearsal-' + session.sessionId
    if (run.suite === 'manual' && windowsBusy())
      throw new HttpError(409, 'Windows busy. Wait for the current jobs to finish.')
    if (
      session &&
      [...jobs.values()].some(
        (j) => j.manual && j.sessionId === session.sessionId && j.mode === 'integration' && inFlight(j),
      )
    )
      throw new HttpError(409, 'Dedicated manual session already in use')
    if (needsSource && !session) throw new HttpError(403, 'Source tests require a session worktree')
    if (session) bindings.verify(session)
    let data: Bound | undefined
    if (run.snapshotId) {
      data = lookup(run.snapshotId)
      if (!session || session.sessionId !== data.sessionId) throw new HttpError(403, 'Foreign snapshot')
      if (!(await current(session, data)))
        throw new HttpError(409, 'Stale snapshot, capture changed source again')
    } else if (needsSource && session) data = await capture(session)
    if (persistent) {
      const currentTip = await (run.recover ? lastReadyCommit() : developmentTip()).catch(() => null)
      if (!currentTip) throw new HttpError(503, 'Could not confirm latest development version')
      if (data?.commit !== currentTip)
        throw new HttpError(409, 'Development branch advanced. Start latest again.')
    }
    if (needsSource && run.suite !== 'manual' && session?.mode === 'task' && run.platform === 'windows')
      save(suitePath(session), [...new Set([...remembered(session), run.suite])])
    const id = randomUUID()
    const heldBy =
      run.platform === 'windows'
        ? (liveManual()?.id ?? [...jobs.values()].find((j) => j.heldBy && active(j))?.heldBy)
        : undefined
    const job = store({
      ...run,
      heldBy,
      manual:
        run.suite === 'manual'
          ? {
              phase: 'PREPARING',
              storage: persistent
                ? 'persistent'
                : rehearsal
                  ? session.baseCommit === data?.commit
                    ? 'seed'
                    : 'verify'
                  : 'temporary',
            }
          : undefined,
      ...session,
      commit: data?.commit,
      sourceDigest: data?.sourceDigest,
      sourceProof: data?.sourceProof,
      id,
      retryOf,
      status: 'QUEUED',
      snapshotId: data?.id,
      sha256: data?.sha256 ?? 'none',
      createdAt: timestamp(),
      updatedAt: timestamp(),
    })
    return heldBy ? job : dispatch(job, data)
  }

  // Polling and cancellation must not overwrite each other's terminal results.
  const polling = new Map<string, Promise<Job>>()
  async function refresh(job: Job, cancel = false) {
    const requestId = job.requestId
    if (requestId === undefined || (!active(job) && !job.cancelRequested)) return job
    if (cancel && !job.cancelRequested) job = store({ ...job, cancelRequested: true })
    const due = job.manual
      ? deadline(job.manual, job.createdAt)
      : Date.parse(job.releasedAt ?? job.createdAt) + timeout
    if (!job.timedOut && now() >= due) {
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
      !job.manual &&
      result.retryReason &&
      result.evidence &&
      (result.status === 'ERROR' || result.status === 'FAILED') &&
      !job.infrastructureRetry &&
      !job.cancelRequested &&
      !job.timedOut &&
      now() - Date.parse(job.releasedAt ?? job.createdAt) < timeout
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
    let status = job.timedOut ? ('ERROR' as const) : result.status
    if (job.manual && status === 'PASSED') status = 'ERROR'
    if (
      status === 'CLOSED' &&
      (!job.manual?.readyAt ||
        (result.evidence as { records?: { pid?: number }[] })?.records?.at(-1)?.pid !== job.manual.pid)
    )
      status = 'ERROR'
    return store({
      ...job,
      status,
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

  // Held requests never occupy Buildbot queue slots or spend their execution
  // deadline while a human owns the desktop. Release the frozen inputs FIFO.
  function resume() {
    if (waiting || liveManual()) return
    const windows = [...jobs.values()].filter((j) => j.platform === 'windows' && inFlight(j))
    if (windows.some((j) => !j.heldBy)) return
    const first = windows.sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0]
    if (!first) return
    void serialized(async () => {
      const current = jobs.get(first.id)
      if (!current?.heldBy || !active(current)) return
      const released = store({ ...current, heldBy: undefined, releasedAt: timestamp() })
      try {
        return await dispatch(released, released.snapshotId ? lookup(released.snapshotId) : undefined)
      } catch {
        return store({ ...released, status: 'ERROR', error: 'Frozen input unavailable' })
      }
    }).catch(() => console.error('Could not resume Windows queue'))
  }
  let checking = false
  async function checkUpdates(job: Job) {
    checking = true
    try {
      const tip = await developmentTip().catch(() => undefined)
      const latest = jobs.get(job.id)
      if (!latest?.manual || !active(latest) || latest.manual.phase !== 'READY') return
      store({
        ...latest,
        manual: {
          ...latest.manual,
          updateCheckedAt: timestamp(),
          updateCheckFailed: !tip,
          availableCommit: tip ? (tip !== latest.commit ? tip : undefined) : latest.manual.availableCommit,
        },
      })
    } finally {
      checking = false
    }
  }
  function monitor() {
    resume()
    const manual = liveManual()
    if (
      !checking &&
      manual?.manual?.storage === 'persistent' &&
      manual.manual.phase === 'READY' &&
      (!manual.manual.updateCheckedAt || now() - Date.parse(manual.manual.updateCheckedAt) >= 300_000)
    )
      void checkUpdates(manual).catch(() => console.error('Manual version check failed'))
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
      if (path === '/sessions/suites') {
        const session = bindings.resolve(req, true)!
        idle(session)
        return { suites: remembered(session) }
      }
      if (path === '/devices') {
        try {
          return { devices: await adapter.devices() }
        } catch {
          throw new HttpError(502, 'Buildbot unavailable')
        }
      }
      if (path === '/manual/current') return discover([...jobs.values()].map(visible), now())
      if (path === '/jobs') {
        return {
          jobs: [...jobs.values()]
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
            .slice(0, 50)
            .map((job) =>
              job.snapshotId && !active(job)
                ? {
                    ...job,
                    executionStatus: job.status,
                    status: job.status === 'PASSED' ? 'UNCHECKED' : job.status,
                    freshness: 'UNCHECKED',
                  }
                : visible(job),
            ),
        }
      }
    } else if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed')

    if (req.method === 'POST') {
      const body = await readBody(req)
      if (path === '/manual/plan') return plans.preview(body, [...jobs.values()], now())
      if (path === '/manual/seed') {
        const { jobId, seed } = plans.confirm(body, [...jobs.values()], now())
        const live = jobs.get(jobId)!
        store({ ...live, manual: { ...live.manual!, seed } })
        return { jobId, id: seed.id, status: 'pending' }
      }
      if (path === '/sessions') return bindings.open(req, body)
      if (path === '/jobs') {
        const run = runSchema.safeParse(body)
        if (!run.success) throw new HttpError(400, 'Invalid job parameters')
        const session = bindings.resolve(req, usesSnapshot(run.data.suite))
        return serialized(() => submit(run.data, session))
      }
      if (!z.object({}).strict().safeParse(body).success) throw new HttpError(400, 'Expected an empty object')
      if (path === '/gc' || path === '/gc/preview')
        return serialized(async () => collect(path.endsWith('preview')))
      if (path === '/sessions/close')
        return serialized(async () => {
          const session = bindings.resolve(req, true)!
          idle(session)
          const closed = bindings.close(session)
          rmSync(suitePath(closed), { force: true })
          try {
            collect()
          } catch {
            console.error('Cleanup deferred until next retention sweep')
          }
          return closed
        })
      if (path === '/snapshots') {
        const session = bindings.resolve(req, true)!
        const { archive: _, ...data } = await serialized(() => capture(session))
        return data
      }
    }
    const match = /^\/jobs\/([^/]+)(?:\/(cancel|retry|stop|extend))?$/.exec(path)
    if (!match || !jobPattern.test(match[1]) || (req.method === 'POST') !== Boolean(match[2])) {
      throw new HttpError(404, 'Unknown endpoint')
    }
    const historical = join(jobDir, match[1] + '.json')
    const job: Job | undefined =
      jobs.get(match[1]) ??
      (existsSync(historical) ? JSON.parse(readFileSync(historical, 'utf8')) : undefined)
    if (!job) throw new HttpError(404, 'Unknown job')
    const session = bindings.resolve(req, Boolean(job.sessionId && match[2]))
    if (job.sessionId && session && job.sessionId !== session.sessionId)
      throw new HttpError(403, 'Job belongs to another session')
    if (
      match[2] === 'extend' ||
      match[2] === 'stop' ||
      (match[2] === 'cancel' && job.manual && active(job) && job.manual.readyAt)
    ) {
      const latest = jobs.get(job.id)
      if (!latest?.manual || !active(latest) || latest.cancelRequested)
        throw new HttpError(409, 'No active manual job')
      return store({
        ...latest,
        manual: control(latest.manual, match[2] === 'extend' ? 'extend' : 'stop', now()),
      })
    }
    if (match[2] === 'retry') {
      if (active(job) || job.cancelRequested) throw new HttpError(409, 'Job is still active')
      const { platform, suite, snapshotId } = job
      return serialized(() => submit({ platform, suite, snapshotId }, session, job.id))
    }
    if (match[2] === 'cancel') {
      if (!active(job)) return report(job, session)
      if (job.heldBy) return store({ ...job, status: 'CANCELLED', heldBy: undefined })
      if (job.requestId === undefined && !polling.has(job.id))
        throw new HttpError(409, 'Dispatch still in progress')
      try {
        return report(await check(job.id, true), session)
      } catch {
        throw new HttpError(502, 'Could not confirm cancellation')
      }
    }
    return report(job, session)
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
      if (job.heldBy) continue
      if (active(job) && job.requestId === undefined)
        store({ ...job, status: 'ERROR', cancelRequested: false, error: 'Dispatch interrupted' })
      else if (!active(job) && !job.cancelRequested) {
        rmSync(input(job.id), { force: true })
        for (const suffix of ['.runtime.zip', '.electron.zip', '.electron.sha256'])
          rmSync(join(home, 'input', job.id + suffix), { force: true })
        if (job.manual && job.sessionId && existsSync(join(home, 'sessions', job.sessionId + '.json')))
          void serialized(() => reap(job)).catch(() => console.error('Manual checkout retained', job.id))
      } else if (job.manual)
        void listenForWindow(job.id).catch(() => console.error('Manual heartbeat unavailable'))
    }
    monitor()
    const timer = setInterval(monitor, 1500)
    const cleanup = setInterval(() => {
      if (!waiting) {
        try {
          collect()
        } catch {
          console.error('Retention unavailable')
        }
      }
    }, 3600000)
    server.once('close', () => {
      channel?.close()
      clearInterval(timer)
      clearInterval(cleanup)
    })
  })
  return server
}

if (import.meta.main) {
  const { devices, dispatch, poll, cancel } = await import('./buildbot.ts')
  createApi({ devices, dispatch, poll, cancel }).listen(7422, '127.0.0.1')
}
