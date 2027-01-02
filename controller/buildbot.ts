import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const base = 'http://127.0.0.1:8010/'
const home = process.env.QIUTEST_HOME || join(homedir(), '.local/share/qiu-test')
const timeout = () => AbortSignal.timeout(8000)
async function get<T>(path: string): Promise<T> {
  const r = await fetch(base + 'api/v2/' + path, { redirect: 'error', signal: timeout() })
  if (!r.ok) throw new Error('Buildbot read failed ' + r.status)
  return r.json() as Promise<T>
}

async function control<T>(path: string, method: string, params: object): Promise<T> {
  const basic = Buffer.from(
    'controller:' + readFileSync(join(home, 'buildbot.token'), 'utf8').trim(),
  ).toString('base64')
  const login = await fetch(base + 'auth/login', {
    headers: { Authorization: 'Basic ' + basic },
    redirect: 'manual',
    signal: timeout(),
  })
  const cookie = login.headers
    .getSetCookie()
    .map((v) => v.split(';')[0])
    .join('; ')
  if (login.status !== 302 || !cookie) throw new Error('Buildbot login failed')
  const r = await fetch(base + 'api/v2/' + path, {
    method: 'POST',
    redirect: 'error',
    signal: timeout(),
    headers: { cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
  })
  const response = (await r.json()) as { error?: unknown; result: T }
  if (!r.ok || response.error) throw new Error('Buildbot rejected ' + method)
  return response.result
}

export async function devices() {
  const { workers } = await get<{ workers: { name: string; connected_to: unknown[] }[] }>('workers')
  return ['win-01', 'mac-01'].map((name) => ({
    name,
    platform: name === 'win-01' ? 'windows' : 'macos',
    online: Boolean(workers.find((w) => w.name === name)?.connected_to.length),
  }))
}

export async function dispatch({
  id,
  platform,
  suite,
  sha256,
  profile = 'temporary',
}: {
  profile?: string
  id: string
  platform: string
  suite: string
  sha256: string
}) {
  const [, ids] = await control<[number, Record<string, number>]>(
    'forceschedulers/test-' + platform,
    'force',
    { job: id, reason: id, suite, sha256, profile },
  )
  const [request] = Object.values(ids)
  if (Object.keys(ids).length !== 1 || !Number.isSafeInteger(request)) throw new Error('Invalid request ID')
  return request
}

type Build = {
  buildid: number
  number: number
  builderid: number
  complete: boolean
  results: number
  started_at: number
  complete_at: number
}
async function latest(id: number) {
  const { builds, meta } = await get<{ builds: Build[]; meta?: { total: number } }>(
    `buildrequests/${id}/builds`,
  )
  return {
    build: builds.sort((a, b) => b.buildid - a.buildid)[0],
    single: builds.length === 1 && meta?.total === 1,
  }
}
export async function cancel(id: number) {
  const { build } = await latest(id)
  if (build && !build.complete) await control('builds/' + build.buildid, 'stop', { reason: 'QiuTest cancel' })
  else await control('buildrequests/' + id, 'cancel', { reason: 'QiuTest cancel' })
}

export async function poll(
  id: number,
  job: {
    id: string
    platform: string
    suite: string
    sha256: string
    sourceProof?: string
    sourceDigest?: string
    commit?: string
  },
) {
  const {
    buildrequests: [request],
  } = await get<{ buildrequests: { complete: boolean; claimed: boolean; results: number }[] }>(
    'buildrequests/' + id,
  )
  if (!request.complete) return { status: request.claimed ? ('RUNNING' as const) : ('QUEUED' as const) }
  const { build, single } = await latest(id)
  if (!build) return { status: request.results === 6 ? ('CANCELLED' as const) : ('ERROR' as const) }
  const root = 'builds/' + build.buildid + '/steps'
  const { steps, meta } = await get<{ steps: Step[]; meta?: { total: number } }>(root)
  const verify = steps.find((s) => s.name === 'verify')
  let resources: Record<string, unknown> | undefined
  const records: Record<string, unknown>[] = []
  if (verify && verify.results !== 3) {
    const path = root + '/' + verify.number + '/logs'
    const { logs } = await get<{ logs: { name: string }[] }>(path)
    if (logs.some((log) => log.name === 'stdio')) {
      const { logchunks } = await get<{ logchunks: { content: string }[] }>(path + '/stdio/contents')
      for (const line of logchunks
        .map((c) => c.content)
        .join('')
        .split(/\r?\n/)) {
        if (line.startsWith('oQIURESOURCE ')) resources = JSON.parse(line.slice('oQIURESOURCE '.length))
        if (line.startsWith('oQIUTEST ')) records.push(JSON.parse(line.slice(9)))
      }
    }
  }
  const archivePath = join(home, 'evidence', job.id + '.zip')
  const archive =
    ['browser', 'electron', 'native', 'manual'].includes(job.suite) &&
    steps.some((s) => s.name === 'evidence' && s.results === 0) &&
    statSync(archivePath, { throwIfNoEntry: false })?.size
      ? archivePath
      : undefined
  const evidence = {
    archive,
    resources,
    buildId: build.buildid,
    url: base + '#/builders/' + build.builderid + '/builds/' + build.number,
    seconds: build.complete_at - build.started_at,
    steps: steps.map(({ name, results }) => ({ name, results })),
    records,
  }
  const confirmed =
    verify?.results === 0 &&
    (!job.commit || records[1]?.commit === job.commit) &&
    (!job.sourceDigest || records[1]?.sourceDigest === job.sourceDigest) &&
    (!job.sourceProof || records[1]?.sourceProof === job.sourceProof) &&
    (job.platform !== 'windows' ||
      (resources?.job === job.id &&
        resources.workspaceRemoved === true &&
        resources.activeProcesses === 0)) &&
    (job.suite !== 'lan' || steps.some((s) => s.name === 'lan-result' && s.results === 0)) &&
    confirmedEvidence(job, records, archive)
  const status =
    request.results === 6
      ? ('CANCELLED' as const)
      : request.results === 2
        ? ('FAILED' as const)
        : request.results === 0 && confirmed
          ? job.suite === 'manual'
            ? ('CLOSED' as const)
            : ('PASSED' as const)
          : ('ERROR' as const)
  // A worker disconnect normally unclaims the original Buildbot request (RETRY).
  // Never compete with Buildbot or add another attempt after it already requeued one.
  const retryReason =
    single &&
    request.complete === true &&
    build.complete === true &&
    request.results === build.results &&
    [2, 4].includes(build.results) &&
    meta?.total === steps.length &&
    !verify
      ? await infrastructureFault(root, steps).catch(() => undefined)
      : undefined
  return { status, evidence, retryReason }
}

type Step = {
  name: string
  number: number
  results: number
  complete: boolean
  state_string: string
}

const downloads = new Set([
  'run.py',
  'restore.py',
  'browser_check.py',
  'tools.py',
  'tools',
  'deps.py',
  'isolation.py',
  'dependencies',
  'runtime',
  'snapshot',
  'desktop.py',
  'transition-electron-qiutest.spec.ts',
  'windows.ts',
  'flaui',
  'browser',
])

async function infrastructureFault(root: string, steps: Step[]) {
  if (steps.some((step) => !step.complete || [5, 6].includes(step.results))) return
  const failed = steps.find((step) => [2, 4].includes(step.results))
  if (!failed) return
  const preparation =
    failed.name === 'worker_preparation' && failed.state_string === 'error while worker_prepare'
  if (!preparation && !downloads.has(failed.name)) return

  // A FileDownload failure alone may be a missing input on the controller.
  // Require a positive worker-side diagnostic and never persist raw logs.
  const path = root + '/' + failed.number + '/logs'
  const { logs } = await get<{ logs: { name: string; complete: boolean }[] }>(path)
  if (logs.some((log) => !log.complete || ['interrupt', 'stderr'].includes(log.name))) return
  let workerFault = false
  for (const { name } of logs) {
    if (name !== 'stdio' && name !== 'err.text') continue
    const { logchunks } = await get<{ logchunks: { content: string }[] }>(path + '/' + name + '/contents')
    const text = logchunks.map((chunk) => chunk.content).join('')
    if (/time[ -]?out|timed out|cancelled|interrupted/i.test(text)) return
    if (
      /Cannot open file '[^\r\n]+' for download|ConnectionResetError|BrokenPipeError|ConnectionLost|WinError 32\]/i.test(
        text,
      )
    )
      workerFault = true
  }
  if (preparation) return 'worker preparation failed'
  if (workerFault) return 'worker transfer failed: ' + failed.name
}

function digest(value: unknown) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function confirmedEvidence(
  job: { platform: string; suite: string; sha256: string },
  records: Record<string, unknown>[],
  archive?: string,
) {
  const [host, snapshot] = records
  if (host?.platform !== job.platform || host.suite !== job.suite) return false
  const result = records.at(-1)
  if (job.suite === 'probe') return true
  if (!result || records.length < 2) return false
  if (job.suite === 'browser') return archive && result.passed === true
  if (job.suite === 'native')
    return job.platform === 'windows' && archive && result.native === 'FlaUI.UIA3' && result.passed === true
  if (records.length < 3 || !digest(job.sha256) || snapshot.sha256 !== job.sha256) return false
  if (job.suite === 'shortcuts') return result.exitCode === 0
  if (job.platform !== 'windows') return false
  if (job.suite === 'manual')
    return (
      archive &&
      result.manualClosed === true &&
      result.native === 'FlaUI.UIA3' &&
      ['stopped', 'expired', 'window-closed'].includes(String(result.reason)) &&
      Number.isSafeInteger(result.pid) &&
      typeof result.version === 'string'
    )
  if (job.suite === 'electron')
    return archive && result.native === 'FlaUI.UIA3' && result.moldRestarted === true
  return (
    job.suite === 'lan' &&
    result.ok === true &&
    result.uploaded === 1 &&
    result.downloaded === 1 &&
    digest(result.uploadSha256) &&
    digest(result.downloadSha256)
  )
}
