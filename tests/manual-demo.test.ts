import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import type { Page } from '@playwright/test'
import { demoTarget, seedDemo, type Counts } from '../worker/electron/manual-demo.ts'

type Row = Record<string, unknown>

function renderer() {
  const profile: Row = {
    workspaceInstanceId: 'work',
    workspaceFingerprint: 'registered',
    runtimeState: 'running',
    id: 'device',
    host: '127.0.0.1',
    port: '9012',
    mode: 'local',
    enabled: true,
    kind: 'managed-local',
    managedRuntimeId: 'local-runtime',
    workspaceMode: 'personal',
  }
  const user = {
    id: 'local',
    workspace_id: 'work',
    identity_source: 'offline',
    workspace_mode: 'personal',
    is_active: true,
  }
  const auth = { isLoggedIn: true, token: 'fictional', userInfo: user }
  const backend = { activeServerProfileId: profile.id, profiles: [profile] }
  const rows: Record<string, Row[]> = {
    customers: [],
    molds: [],
    products: [],
    'product-styles': [],
    'job-tasks': [],
  }
  const calls: string[] = []
  const controls = {
    serverUser: { ...user },
    identity: { workspaceInstanceId: 'work', fingerprint: 'registered', mode: 'personal' },
    afterWrite: () => {},
    omit: false,
    partial: false,
  }
  const sandbox = {
    window: {
      ipcRenderer: {
        invoke: async (channel: string) => {
          assert.equal(channel, 'getActiveServerProfile')
          return profile
        },
      },
    },
    location: { origin: 'http://127.0.0.1:4179' },
    localStorage: {
      getItem: (key: string) => JSON.stringify({ state: key === 'auth-storage' ? auth : backend }),
    },
    crypto,
    TextEncoder,
    URLSearchParams,
    AbortSignal,
    fetch: async (url: string, init: RequestInit) => {
      const dest = new URL(url)
      assert.equal(dest.origin, 'http://127.0.0.1:9012')
      assert.equal(init.redirect, 'error')
      assert.equal(init.credentials, 'omit')
      const kind = dest.pathname.slice('/api/v1/'.length)
      calls.push(init.method + ' ' + kind)
      if (kind === 'workspace/identity') {
        assert.equal(new Headers(init.headers).has('Authorization'), false)
        return Response.json(controls.identity)
      }
      if (kind === 'users/me') return Response.json(controls.serverUser)
      if (kind === 'molds/batch') {
        assert.equal(init.method, 'POST')
        return Response.json(rows.molds)
      }
      const table = rows[kind === 'molds/index' ? 'molds' : kind]
      assert.ok(table)
      if (init.method === 'POST') {
        const row = { id: kind + table.length, ...JSON.parse(String(init.body)) }
        if (kind === 'product-styles' && row.items.length)
          row.primary_product = { id: row.items[0].product_id }
        if (!controls.omit) table.push(row)
        controls.afterWrite()
        return Response.json(row, { status: 201 })
      }
      assert.equal(init.method, 'GET')
      return Response.json({ data: table, count: table.length + Number(controls.partial) })
    },
  }
  // Exercise the serialized renderer function, without ambient Node globals.
  const page = {
    evaluate: async (fn: Function, arg: unknown) =>
      structuredClone(await runInNewContext('(' + fn.toString() + ')(arg)', { ...sandbox, arg })),
  } as unknown as Page
  return { page, profile, auth, user, backend, rows, calls, controls, location: sandbox.location }
}

test('manual discovery is local, stable, and refuses remote, linked and mismatched identities', async () => {
  const r = renderer()
  const target = await demoTarget(r.page)
  assert.match(target!, /^[0-9a-f]{64}$/)
  assert.equal(await demoTarget(r.page), target)
  r.user.workspace_id = 'other'
  assert.notEqual(await demoTarget(r.page), target)
  await assert.rejects(seedDemo(r.page, target!, { tasks: 1 }))
  assert.equal(r.calls.length, 0)
  for (const changes of [
    { host: 'localhost' },
    { host: '10.0.0.1' },
    { port: '8080@elsewhere' },
    { kind: 'remote' },
    { mode: 'remote' },
    { workspaceMode: 'team' },
    { enabled: false },
    { ownerAccountId: 'cloud' },
    { workspaceInstanceId: 'different' },
    { managedRuntimeId: null },
    { cloudPersonalWorkspaceId: 'cloud' },
  ]) {
    const other = renderer()
    Object.assign(other.profile, changes)
    assert.equal(await demoTarget(other.page), undefined)
    assert.deepEqual(other.calls, [])
  }
  for (const change of [
    (v: typeof r) => {
      v.auth.isLoggedIn = false
    },
    (v: typeof r) => {
      v.user.identity_source = 'cloud'
    },
    (v: typeof r) => {
      v.backend.activeServerProfileId = 'other'
    },
    (v: typeof r) => {
      v.location.origin = 'https://example.invalid'
    },
  ]) {
    const other = renderer()
    change(other)
    assert.equal(await demoTarget(other.page), undefined)
  }
})

test('reject unexpected input, missing dependencies and a changed server identity before writes', async () => {
  const r = renderer()
  const target = (await demoTarget(r.page))!
  for (const counts of [{}, { other: 1 }, { tasks: 0 }, { tasks: 21 }, { tasks: 1.1 }, { tasks: '1' }]) {
    await assert.rejects(seedDemo(r.page, target, counts as Counts))
  }
  assert.equal(r.calls.length, 0)
  r.controls.identity.fingerprint = 'reused port'
  await assert.rejects(seedDemo(r.page, target, { customers: 1 }))
  assert.deepEqual(r.calls.slice(), ['GET workspace/identity'])
  r.controls.identity.fingerprint = 'registered'
  await assert.rejects(seedDemo(r.page, target, { products: 1 }))
  r.controls.serverUser.workspace_id = 'other'
  await assert.rejects(seedDemo(r.page, target, { customers: 1 }))
  assert.ok(r.calls.every((call) => call.startsWith('GET')))
})

test('reconcile per category, reuse generated customers, and never replace edited fields', async () => {
  const r = renderer()
  const target = (await demoTarget(r.page))!
  const counts = { customers: 1, molds: 2, products: 2, styles: 2, tasks: 2 }
  const zero = { customers: 0, molds: 0, products: 0, styles: 0, tasks: 0 }
  assert.deepEqual(await seedDemo(r.page, target, counts), { created: counts, existing: zero })
  assert.equal(r.rows.products[1].mold_id, r.rows.molds[1].id)
  assert.equal(r.rows.products[1].customer_id, r.rows.customers[0].id)
  assert.equal(r.rows['job-tasks'][0].product_id, r.rows.products[0].id)
  r.rows.customers[0].name = 'Edited in the app'
  assert.deepEqual(await seedDemo(r.page, target, counts), { created: zero, existing: counts })
  assert.deepEqual(await seedDemo(r.page, target, { products: 3 }), {
    created: { products: 1 },
    existing: { products: 2 },
  })
  assert.equal(r.rows.products[2].customer_id, r.rows.customers[0].id)
  assert.equal(r.rows.customers[0].name, 'Edited in the app')
  assert.equal(r.rows.customers.length, 1)
  assert.equal(r.rows.molds.length, 2)
})

test('stop at ambiguous identifiers, incomplete lists, missing readback or workspace change', async () => {
  const r = renderer()
  const target = (await demoTarget(r.page))!
  r.rows.customers.push({ id: 'unrelated', customer_number: 'QTDEMO-C01' })
  await assert.rejects(seedDemo(r.page, target, { customers: 2 }))
  r.rows.customers.length = 0
  r.controls.partial = true
  await assert.rejects(seedDemo(r.page, target, { customers: 2 }))
  assert.ok(r.calls.every((c) => c.startsWith('GET')))
  r.controls.partial = false
  r.controls.omit = true
  await assert.rejects(seedDemo(r.page, target, { customers: 1 }))
  r.controls.omit = false
  r.controls.afterWrite = () => {
    r.auth.token = 'changed'
  }
  await assert.rejects(seedDemo(r.page, target, { customers: 3 }))
  assert.equal(r.rows.customers.length, 1)
})

test('different counts keep task, product, mold and customer in the same chain', async () => {
  const r = renderer()
  const target = (await demoTarget(r.page))!
  await seedDemo(r.page, target, { customers: 2, molds: 3, products: 5, tasks: 9 })
  for (const task of r.rows['job-tasks']) {
    const product = r.rows.products.find((p) => p.id === task.product_id)!
    const mold = r.rows.molds.find((m) => m.id === task.mold_id)!
    assert.equal(task.customer_id, product.customer_id)
    assert.equal(task.customer_id, mold.customer_id)
    assert.equal(product.mold_id, mold.id)
  }
})

test('parallel requests cannot create duplicates and isolated task requests add no other rows', async () => {
  const r = renderer()
  const target = (await demoTarget(r.page))!
  const first = seedDemo(r.page, target, { tasks: 1 })
  await assert.rejects(seedDemo(r.page, target, { tasks: 1 }), /in progress/)
  assert.deepEqual(await first, { created: { tasks: 1 }, existing: { tasks: 0 } })
  assert.deepEqual(Object.values(r.rows).map(rows => rows.length), [0, 0, 0, 0, 1])
  r.rows['job-tasks'][0].title = 'Edited'
  await assert.rejects(seedDemo(r.page, target, { tasks: 2 }))
  assert.equal(r.rows['job-tasks'].length, 1)
})
