import { advanceSeed, demoResult, target, type DemoCommand, type Seed } from './demo.ts'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { join } from 'node:path'
import { z } from 'zod'
import { HttpError } from './sessions.ts'

const hour = 3600000
const iso = (ms: number) => new Date(ms).toISOString()
const profile = z
  .object({
    previousCommit: z
      .string()
      .regex(/^[a-f0-9]{40}$/)
      .nullable(),
    backupCount: z.number().int().min(0).max(5),
    resumed: z.boolean(),
    rollbackVerified: z.literal(true).optional(),
  })
  .strict()
  .refine((p) => p.resumed === Boolean(p.previousCommit))
const heartbeat = z
  .object({
    demoTarget: target.optional(),
    demoResult: demoResult.optional(),
    profile: profile.optional(),
    job: z.string().uuid(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    commit: z.string().regex(/^[a-f0-9]{40}$/),
    sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
    pid: z.number().int().positive(),
    version: z.string().min(1).max(80),
    native: z.literal('FlaUI.UIA3'),
    interactive: z.literal(true),
    handleVerified: z.literal(true),
  })
  .strict()
export type Manual = {
  demoTarget?: string
  seed?: Seed
  storage?: 'persistent' | 'temporary' | 'seed' | 'verify'
  profile?: z.infer<typeof profile>
  availableCommit?: string
  updateCheckedAt?: string
  updateCheckFailed?: boolean
  phase: 'PREPARING' | 'READY' | 'STOPPING' | 'DISCONNECTED' | 'CLOSED'
  readyAt?: string
  expiresAt?: string
  lastSeen?: string
  stopAt?: string
  pid?: number
  version?: string
  native?: string
  interactive?: boolean
  handleVerified?: boolean
}
type Identity = { id: string; sha256: string; commit?: string; sourceDigest?: string; manual?: Manual }
type Reply = {
  demo?: DemoCommand
  updateAvailable?: boolean
  action: 'hold' | 'stop'
  remainingSeconds: number
  expiresAt: string
}
export type Pulse = (data: unknown) => Reply

export function receive(job: Identity, data: unknown, now: number): { state: Manual; reply: Reply } {
  const result = heartbeat.safeParse(data)
  if (!result.success) throw new HttpError(400, 'Invalid manual heartbeat')
  const { job: id, sha256, commit, sourceDigest, demoTarget, demoResult: outcome, ...details } = result.data
  const before = job.manual
  if (
    !before ||
    Boolean(details.profile) !== Boolean(before.storage && before.storage !== 'temporary') ||
    (before.storage === 'seed' && details.profile?.resumed) ||
    (before.storage === 'verify' &&
      (!details.profile?.resumed ||
        details.profile.previousCommit === commit ||
        !details.profile.backupCount ||
        !details.profile.rollbackVerified)) ||
    (before.profile && JSON.stringify(before.profile) !== JSON.stringify(details.profile)) ||
    before.phase === 'CLOSED' ||
    job.id !== id ||
    job.sha256 !== sha256 ||
    job.commit !== commit ||
    job.sourceDigest !== sourceDigest ||
    (before.pid !== undefined && (details.pid !== before.pid || details.version !== before.version))
  )
    throw new HttpError(409, 'Window or source mismatch')
  const expiresAt = before.expiresAt ?? iso(now + 2 * hour)
  const stop = Boolean(before.stopAt) || Date.parse(expiresAt) <= now
  const state: Manual = {
    ...before,
    ...details,
    demoTarget: before.storage === 'persistent' && !stop ? demoTarget : undefined,
    phase: stop ? 'STOPPING' : 'READY',
    readyAt: before.readyAt ?? iso(now),
    expiresAt,
    lastSeen: iso(now),
  }
  let demo: DemoCommand | undefined
  if (before.seed) {
    state.seed = { ...before.seed }
    demo = advanceSeed(
      state.seed,
      Date.parse(expiresAt) > now + 120000 ? state.demoTarget : undefined,
      outcome,
      now,
    )
  }
  return {
    state,
    reply: {
      ...(demo ? { demo } : {}),
      ...(before.availableCommit ? { updateAvailable: true } : {}),
      action: stop ? 'stop' : 'hold',
      remainingSeconds: Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / 1000)),
      expiresAt,
    },
  }
}
export function display(state: Manual, now: number): Manual {
  if (state.phase !== 'READY') return state
  if (Date.parse(state.expiresAt!) <= now) return { ...state, phase: 'STOPPING' }
  return now - Date.parse(state.lastSeen!) > 35000 ? { ...state, phase: 'DISCONNECTED' } : state
}
export function control(state: Manual, action: 'stop' | 'extend', now: number): Manual {
  if (state.phase === 'CLOSED') throw new HttpError(409, 'Manual window closed')
  if (action === 'stop') return { ...state, phase: 'STOPPING', stopAt: state.stopAt ?? iso(now) }
  if (display(state, now).phase !== 'READY' || !state.readyAt || !state.expiresAt)
    throw new HttpError(409, 'No live manual window')
  const next = Math.min(Date.parse(state.expiresAt) + hour, Date.parse(state.readyAt) + 8 * hour)
  if (next <= Date.parse(state.expiresAt)) throw new HttpError(409, 'Eight hour limit reached')
  return { ...state, expiresAt: iso(next) }
}
export function deadline(state: Manual, createdAt: string) {
  if (state.stopAt) return Date.parse(state.stopAt) + 120000
  if (state.expiresAt) return Date.parse(state.expiresAt) + 120000
  return Date.parse(createdAt) + 15 * 60000
}

// Same worker identity and mutually exclusive port as the two-machine LAN suite.
// No project data, command text or credentials are returned to the worker.
export async function connectManual(home: string, pulse: Pulse): Promise<() => void> {
  const read = (name: string) => readFileSync(join(home, name))
  const cfg = JSON.parse(read('config.json').toString())
  if (!cfg.mac || !cfg.windows) throw Error('Missing controller addresses')
  const server = createServer(
    {
      key: read('controller.key'),
      cert: read('controller.pem'),
      ca: read('ca.pem'),
      requestCert: true,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      requestTimeout: 10000,
      headersTimeout: 10000,
      maxHeaderSize: 4096,
    },
    async (req, res) => {
      res.setHeader('Connection', 'close')
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Content-Type', 'application/json')
      try {
        if (
          req.socket.remoteAddress !== cfg.windows ||
          !('getPeerCertificate' in req.socket) ||
          (req.socket as import('node:tls').TLSSocket).getPeerCertificate().subject.CN !== 'win-01' ||
          req.method !== 'POST' ||
          req.url !== '/manual' ||
          req.headers['content-type']?.split(';')[0] !== 'application/json'
        )
          throw new HttpError(403, 'Invalid source')
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of req) {
          size += chunk.length
          if (size > 2048) throw new HttpError(413, 'Too large')
          chunks.push(chunk)
        }
        res.end(JSON.stringify(pulse(JSON.parse(Buffer.concat(chunks).toString()))))
      } catch (err) {
        res.statusCode = err instanceof HttpError ? err.status : 400
        res.end('{}')
      }
    },
  )
  server.maxConnections = 4
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(7444, cfg.mac, () => {
      server.off('error', reject)
      resolve()
    })
  })
  return () => {
    server.close()
    server.closeAllConnections()
  }
}
