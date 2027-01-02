import { expect, test, type Page } from '@playwright/test'
import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { demoTarget, seedDemo } from '../worker/electron/manual-demo.ts'

const renderer = 'http://127.0.0.1:4179'
const project = process.env.QIUTEST_DEMO_PROJECT

// Only the Electron profile lookup and the renderer shell are simulated. The
// application migrates a fresh database, issues its own offline session and
// handles every business request, including authorization and validation.
async function withBackend(source: string, run: (origin: string, db: string) => Promise<void>) {
  const reservation = createServer().listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const address = reservation.address()
  reservation.close()
  if (!address || typeof address === 'string') throw Error('Missing loopback port')
  const origin = 'http://127.0.0.1:' + address.port
  const runtime = randomUUID()
  const root = await mkdtemp(join(tmpdir(), 'qiutest-demo-'))
  const db = join(root, 'fixture.db')
  try {
    const server = fork(resolve(source, 'local_server/src/server.ts'), [], {
      execArgv: ['--import', resolve(source, 'node_modules/tsx/dist/loader.mjs')],
      cwd: root,
      silent: true,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        TMPDIR: root,
        LOG_DIR: root,
        APP_ROOT: resolve(source),
        APP_USER_DATA_PATH: root,
        NODE_ENV: 'test',
        QIUGE_ELECTRON_TEST_ROOT: root,
        DATABASE_URL: 'file:' + db,
        BIND_HOST: '127.0.0.1',
        BACKEND_PORT: String(address.port),
        QIUGE_WORKSPACE_RUNTIME_ID: runtime,
        QIUGE_LAN_DISCOVERY: 'off',
        JWT_SECRET: randomUUID(),
      },
    })
    const exit = once(server, 'exit')
    let tail = ''
    server.stdout!.on('data', (chunk) => {
      tail = (tail + chunk).slice(-4096)
    })
    server.stderr!.resume()
    try {
      // Only use this child’s listener. An occupied port is never a fallback.
      await expect
        .poll(
          () => {
            if (server.exitCode !== null) throw Error('Isolated local server exited before readiness')
            return tail.includes(origin + ' (runtime=' + runtime + ')')
          },
          { timeout: 60000 },
        )
        .toBe(true)
      await run(origin, db)
    } finally {
      if (server.exitCode === null && server.signalCode === null) server.kill('SIGTERM')
      const timer = setTimeout(() => server.kill('SIGKILL'), 12000)
      try {
        await exit
      } finally {
        clearTimeout(timer)
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function offline(page: Page, origin: string) {
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin === renderer && url.pathname === '/')
      return route.fulfill({ contentType: 'text/html', body: '<title>Offline fixture</title>' })
    return url.origin === origin ? route.continue() : route.abort()
  })
  await page.context().grantPermissions(['local-network-access'], { origin: renderer })
  page.on('response', (response) => {
    if (!response.ok())
      console.error(response.request().method(), new URL(response.url()).pathname, response.status())
  })
  await page.goto(renderer)
  await page.evaluate(async (base) => {
    const response = await fetch(base + '/api/v1/auth/offline-session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_key: crypto.randomUUID() }),
    })
    if (!response.ok) throw Error('Offline login ' + response.status)
    const { access_token: token } = await response.json()
    const me = await fetch(base + '/api/v1/users/me', { headers: { Authorization: 'Bearer ' + token } })
    if (!me.ok) throw Error('Offline identity ' + me.status)
    const userInfo = await me.json()
    const previous = await fetch(base + '/api/v1/customers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ customer_number: 'FIXTURE-01', name: '既有測試客戶' }),
    })
    if (!previous.ok) throw Error('Existing record fixture ' + previous.status)
    const identity = await fetch(base + '/api/v1/workspace/identity')
    if (!identity.ok) throw Error('Offline workspace ' + identity.status)
    const { workspaceInstanceId, fingerprint } = await identity.json()
    if (!fingerprint || workspaceInstanceId !== userInfo.workspace_id) throw Error('Workspace mismatch')
    const profile = {
      id: 'test',
      mode: 'local',
      kind: 'managed-local',
      host: '127.0.0.1',
      port: new URL(base).port,
      managedRuntimeId: 'runtime',
      enabled: true,
      workspaceMode: 'personal',
      workspaceInstanceId,
      workspaceFingerprint: fingerprint,
      runtimeState: 'running',
    }
    Object.assign(window, {
      ipcRenderer: {
        invoke: async (channel: string) => {
          if (channel !== 'getActiveServerProfile') throw Error('Unexpected IPC')
          return profile
        },
      },
    })
    localStorage.setItem(
      'backend-server-storage',
      JSON.stringify({
        state: { activeServerProfileId: profile.id, profiles: [profile] },
      }),
    )
    localStorage.setItem('auth-storage', JSON.stringify({ state: { isLoggedIn: true, token, userInfo } }))
  }, origin)
}

function records(file: string) {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const tables = ['customer', 'mold', 'product', 'product_style', 'product_style_item', 'job_task']
    const totals = tables.map((table) => db.prepare('SELECT count(*) AS n FROM ' + table).get()!.n)
    const linked = db
      .prepare(
        `
      SELECT c.id AS customer, m.id AS mold, p.id AS product, s.id AS style, t.id AS task
      FROM customer c
      JOIN mold m ON m.customer_id = c.id
      JOIN product p ON p.customer_id = c.id AND p.mold_id = m.id
      JOIN product_style_item i ON i.product_id = p.id
      JOIN product_style s ON s.id = i.style_id
      JOIN job_task t ON t.mold_id = m.id AND t.product_id = p.id AND t.customer_id = c.id
      ORDER BY c.id
    `,
      )
      .all()
    const previous = db
      .prepare("SELECT id, name, revision FROM customer WHERE customer_number = 'FIXTURE-01'")
      .get()
    return { totals, linked, previous }
  } finally {
    db.close()
  }
}

test.use({ trace: 'off', screenshot: 'off', video: 'off' })

if (project)
  test('manual demo fills only the active offline profile and preserves linked records on replay', async ({
    page,
  }) => {
    test.setTimeout(150000)
    await withBackend(project, async (origin, db) => {
      await offline(page, origin)
      const target = await demoTarget(page)
      expect(target).toMatch(/^[a-f0-9]{64}$/)
      const counts = { customers: 10, molds: 10, products: 10, styles: 10, tasks: 10 }
      await expect(seedDemo(page, '0'.repeat(64), counts)).rejects.toThrow()
      const before = records(db)
      expect(before.totals).toEqual([1, 0, 0, 0, 0, 0])
      expect(before.previous).toBeDefined()
      expect((await seedDemo(page, target!, { customers: 1 })).created).toEqual({ customers: 1 })
      expect(records(db).totals).toEqual([2, 0, 0, 0, 0, 0])
      const initial = await seedDemo(page, target!, counts)
      expect(initial.created).toEqual({ ...counts, customers: 9 })
      const fresh = records(db)
      expect(fresh.previous).toEqual(before.previous)
      expect(fresh.totals).toEqual([11, 10, 10, 10, 10, 10])
      expect(fresh.linked).toHaveLength(10)
      const replay = await seedDemo(page, target!, counts)
      expect(replay.existing).toEqual(counts)
      expect(records(db)).toEqual(fresh)
      // A different backend at the same port must not receive an authenticated write.
      await page.route(
        origin + '/api/v1/workspace/identity',
        async (route) => {
          const response = await route.fetch()
          await route.fulfill({ response, json: { ...(await response.json()), fingerprint: 'replaced' } })
        },
        { times: 1 },
      )
      await expect(seedDemo(page, target!, { tasks: 11 })).rejects.toThrow()
      expect(records(db)).toEqual(fresh)
      await page.evaluate(() => localStorage.removeItem('auth-storage'))
      expect(await demoTarget(page)).toBeUndefined()
      await expect(seedDemo(page, target!, { tasks: 11 })).rejects.toThrow()
      expect(records(db)).toEqual(fresh)
    })
  })

if (project)
  test('separate demo requests add only their own category and never adopt a real customer', async ({ page }) => {
    test.setTimeout(90000)
    await withBackend(project, async (origin, db) => {
      await offline(page, origin)
      const target = await demoTarget(page)
      expect(target).toBeTruthy()
      const before = records(db)
      await expect(seedDemo(page, target!, { products: 1 })).rejects.toThrow()
      expect(records(db)).toEqual(before)
      for (const kind of ['customers', 'products', 'molds', 'tasks', 'styles'] as const) {
        const input = { [kind]: 1 }
        expect((await seedDemo(page, target!, input)).created, kind).toEqual(input)
        expect((await seedDemo(page, target!, input)).existing, kind).toEqual(input)
      }
      const after = records(db)
      expect(after.previous).toEqual(before.previous)
      expect(after.totals).toEqual([2, 1, 1, 1, 0, 1])
    })
  })
