import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { HttpError, isLatest, type Session } from './sessions.ts'
import type { Manual } from './manual.ts'

const categories = ['customers', 'molds', 'products', 'styles', 'tasks'] as const
const counts = (minimum: number) => z.record(z.enum(categories), z.number().int().min(minimum).max(20))
export const target = z.string().regex(/^[a-f0-9]{64}$/)
export const planInput = z
  .object({
    jobId: z.string().uuid(),
    target,
    counts: counts(1).refine((v) => Object.keys(v).length > 0),
  })
  .strict()
export const seedInput = z.object({ planId: z.string().uuid(), confirm: z.literal(true) }).strict()
export const demoResult = z.discriminatedUnion('status', [
  z.object({ id: z.string().uuid(), status: z.literal('failed') }).strict(),
  z
    .object({ id: z.string().uuid(), status: z.literal('done'), created: counts(0), existing: counts(0) })
    .strict(),
])
type Plan = z.infer<typeof planInput>
export type Preview = Plan & { planId: string; expiresAt: string; mode: 'append-missing' }
type Outcome = z.infer<typeof demoResult>
export type DemoCommand = Omit<Plan, 'jobId'> & { id: string }
export type Seed = DemoCommand & { requestedAt: number; sentAt?: number; result?: Outcome }
type Candidate = Partial<Session> & {
  id: string
  status: string
  suite?: string
  platform?: string
  manual?: Manual
  recover?: boolean
  cancelRequested?: boolean
  commit?: string
}

// Read-only discovery is shared by clients. Never expose claims, workspace paths or page data.
export function discover(jobs: Candidate[], now: number, legacy = false) {
  const live = jobs.filter(
    (j) =>
      j.suite === 'manual' &&
      j.platform === 'windows' &&
      (j.status === 'RUNNING' || j.status === 'QUEUED' || j.cancelRequested),
  )
  if (!live.length) return { state: 'none' as const }
  if (live.length !== 1) return { state: 'ambiguous' as const }
  const job = live[0]
  const m = job.manual
  const seed = m?.seed
  const summary = {
    jobId: job.id,
    commit: job.commit,
    storage: m?.storage,
    phase: m?.phase,
    expiresAt: m?.expiresAt,
    lastSeen: m?.lastSeen,
    lastSeed: seed && (seed.result ?? { id: seed.id, status: 'pending' as const }),
  }
  const blocked = (reason: string) => ({ ...summary, state: 'blocked' as const, reason })
  if (!isLatest(job) || job.recover || m?.storage !== 'persistent') return blocked('not-persistent-latest')
  if (
    job.status !== 'RUNNING' ||
    job.cancelRequested ||
    m.stopAt ||
    m.phase !== 'READY' ||
    !m.handleVerified ||
    !m.interactive ||
    !m.profile ||
    !m.pid ||
    !(Date.parse(m.lastSeen!) <= now && now - Date.parse(m.lastSeen!) <= 35000)
  )
    return blocked('not-live')
  if (!(Date.parse(m.expiresAt!) > now + 120000)) return blocked('expiring')
  if (legacy) return blocked('controller-upgrade-pending')
  if (seed && !seed.result) return blocked('seed-pending')
  if (!m.demoTarget) return blocked('offline-workspace-unverified')
  return { ...summary, state: 'ready' as const, target: m.demoTarget }
}

// Plans are short-lived, single-use and local to this process. Restart invalidates them.
export function demoPlans() {
  const plans = new Map<string, Plan & { expires: number }>()
  function check(input: Plan, jobs: Candidate[], now: number) {
    const active = discover(jobs, now)
    if (active.state !== 'ready' || input.jobId !== active.jobId || input.target !== active.target)
      throw new HttpError(409, 'Recheck the current persistent manual workspace')
  }
  return {
    preview(body: unknown, jobs: Candidate[], now: number): Preview {
      const input = planInput.safeParse(body)
      if (!input.success) throw new HttpError(400, 'Expected a manual target and 1-20 per requested category')
      check(input.data, jobs, now)
      for (const [id, plan] of plans) if (plan.expires <= now) plans.delete(id)
      if (plans.size >= 16) throw new HttpError(429, 'Too many pending previews')
      const planId = randomUUID()
      const expires = now + 300000
      plans.set(planId, { ...input.data, expires })
      return { ...input.data, planId, expiresAt: new Date(expires).toISOString(), mode: 'append-missing' }
    },
    confirm(body: unknown, jobs: Candidate[], now: number) {
      const input = seedInput.safeParse(body)
      if (!input.success) throw new HttpError(400, 'Explicit confirmation required')
      const plan = plans.get(input.data.planId)
      plans.delete(input.data.planId)
      if (!plan || plan.expires <= now) throw new HttpError(409, 'Preview expired or consumed')
      check(plan, jobs, now)
      plans.clear()
      const seed: Seed = { id: randomUUID(), target: plan.target, counts: plan.counts, requestedAt: now }
      return { jobId: plan.jobId, seed }
    },
  }
}

// Persist sentAt before replying. An uncertain delivery is never dispatched a second time.
export function advanceSeed(
  seed: Seed,
  active: string | undefined,
  result: Outcome | undefined,
  now: number,
) {
  if (seed.result) return
  if (seed.sentAt !== undefined) {
    if (result?.id !== seed.id) return
    const complete =
      result.status === 'done' &&
      categories.every((key) => {
        const n = seed.counts[key]
        const created = result.created[key],
          existing = result.existing[key]
        return n === undefined
          ? created === undefined && existing === undefined
          : created !== undefined && existing !== undefined && created + existing === n
      })
    seed.result = complete ? result : { id: seed.id, status: 'failed' }
    return
  }
  if (active !== seed.target || now - seed.requestedAt > 35000) {
    seed.result = { id: seed.id, status: 'failed' }
    return
  }
  seed.sentAt = now
  return { id: seed.id, target: seed.target, counts: seed.counts }
}
