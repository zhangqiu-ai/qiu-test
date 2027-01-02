import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { execute, integrate } from '../cli/index.ts'
import { createServer } from '../mcp-server/index.ts'

const id = '03b55503-9472-4313-b50d-c3eb175c4451'
const device = { name: 'mac-01', platform: 'macos', online: true }
const report = { id, status: 'FAILED', evidence: { failed: 1 } }

const ready = { id, status: 'RUNNING', suite: 'manual', manual: { phase: 'READY' } }

async function mockApi(
  t: TestContext,
  options: { read?: () => object; response?: object; claim?: boolean } = {},
) {
  const previous = process.env.QIUTEST_HOME
  const home = await mkdtemp(join(tmpdir(), 'qiu-test-client-'))
  t.after(async () => {
    if (previous === undefined) delete process.env.QIUTEST_HOME
    else process.env.QIUTEST_HOME = previous
    await rm(home, { recursive: true, force: true })
  })
  process.env.QIUTEST_HOME = home
  await writeFile(join(home, 'api.token'), 'fixture\n', { mode: 0o600 })
  if (options.claim) {
    const originalOwner = process.env.QIUTEST_SESSION_OWNER
    process.env.QIUTEST_SESSION_OWNER = 'manual-client-test'
    t.after(() => {
      if (originalOwner === undefined) delete process.env.QIUTEST_SESSION_OWNER
      else process.env.QIUTEST_SESSION_OWNER = originalOwner
    })
    const owner = createHash('sha256').update('manual-client-test').digest('hex')
    await mkdir(join(home, 'claims'))
    await writeFile(
      join(home, 'claims', id + '.json'),
      JSON.stringify({ sessionId: id, owner, key: 'test-key' }),
    )
  }
  const calls: unknown[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const { origin, pathname } = new URL(url)
    assert.equal(origin, 'http://127.0.0.1:7422')
    assert.equal(init.redirect, 'error')
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer fixture')
    if (options.claim) {
      assert.equal(new Headers(init.headers).get('x-qiutest-session'), id)
      assert.equal(new Headers(init.headers).get('x-qiutest-key'), 'test-key')
    }
    calls.push([init.method, pathname, init.body ? JSON.parse(String(init.body)) : null])
    if (pathname === '/devices') return Response.json({ devices: [device] })
    if (pathname === '/jobs/' + id) return Response.json(options.read?.() ?? report)
    if (pathname === '/snapshots') return Response.json({ error: 'fixture denied' }, { status: 403 })
    return Response.json(options.response ?? { id, status: 'QUEUED' })
  })
  return calls
}

test('CLI uses authenticated fixed endpoints and returns a failing exit code after waiting', async (t) => {
  const calls = await mockApi(t)
  const final = await execute(['run', '--platform', 'macos', '--source', 'snapshot', '--wait', '--json'])
  assert.deepEqual(final, { data: report, code: 1 })
  await execute(['run', '--suite', 'probe'])
  await execute(['run', '--snapshot', 'SNAP_1'])
  await execute(['retry', id])
  await execute(['cancel', id])
  await execute(['jobs'])
  assert.deepEqual(calls, [
    ['POST', '/jobs', { platform: 'macos', suite: 'shortcuts' }],
    ['GET', '/jobs/' + id, null],
    ['POST', '/jobs', { platform: 'windows', suite: 'probe' }],
    ['POST', '/jobs', { platform: 'windows', suite: 'shortcuts', snapshotId: 'SNAP_1' }],
    ['POST', '/jobs/' + id + '/retry', {}],
    ['POST', '/jobs/' + id + '/cancel', {}],
    ['GET', '/jobs', null],
  ])
})

test('CLI rejects invalid input before dispatch and sanitizes HTTP errors', async (t) => {
  const calls = await mockApi(t)
  for (const args of [
    ['report', '../devices'],
    ['cancel'],
    ['run', '--suite', 'shell'],
    ['run', '--suite', 'electron', '--spec', '../external.spec.ts'],
    ['run', '--suite', 'electron', '--command', 'npm ci'],
    ['run', '--platform', 'macos', '--suite', 'manual'],
    ['integrate', 'task', '--suite', 'manual'],
    ['manual', 'status'],
    ['manual', 'stop', '../jobs'],
    ['manual', 'extend', id, '--wait'],
    ['manual', 'release', id],
    ['manual', 'latest', id],
    ['manual', 'latest', '--snapshot', 'SNAP_1'],
    ['run', '--suite', 'browser', '--snapshot', 'SNAP_1'],
    ['run', '--platform', 'macos', '--suite', 'electron'],
    ['run', '--suite', 'native', '--source', 'snapshot'],
    ['run', '--platform', 'other'],
    ['run', '--source', 'github'],
    ['run', '--snapshot', '../x'],
  ]) {
    await assert.rejects(execute(args))
  }
  await assert.rejects(integrate('task', ['manual'], process.cwd()), /integration checks/)
  await assert.rejects(
    execute(['manual', 'latest', '--workspace', process.cwd(), '--wait', '--json']),
    /config.json/,
  )
  assert.deepEqual(calls, [])
  await assert.rejects(execute(['snapshot']), /HTTP 403 \[redacted\] denied/)
})

test('manual commands use the same claim and wait for a ready Windows desktop', async (t) => {
  const calls = await mockApi(t, { read: () => ready, claim: true })
  const workspace = ['--workspace', join(process.env.QIUTEST_HOME!, 'worktrees', id), '--json']
  const sent = await execute(['run', '--suite', 'manual', '--wait', ...workspace])
  assert.deepEqual(sent, { data: ready, code: 0 })
  assert.deepEqual(await execute(['manual', 'status', id, ...workspace]), sent)
  for (const action of ['extend', 'stop']) await execute(['manual', action, id, ...workspace])
  process.env.QIUTEST_SESSION_OWNER = 'another-caller'
  await assert.rejects(execute(['manual', 'stop', id, ...workspace]), /different caller/)
  assert.deepEqual(calls, [
    ['POST', '/jobs', { platform: 'windows', suite: 'manual' }],
    ['GET', '/jobs/' + id, null],
    ['GET', '/jobs/' + id, null],
    ['POST', '/jobs/' + id + '/extend', {}],
    ['POST', '/jobs/' + id + '/stop', {}],
  ])
})

test('closed manual runs do not count as test passes', async (t) => {
  const closed = { ...ready, status: 'CLOSED', manual: { phase: 'CLOSED' } }
  await mockApi(t, { read: () => closed, response: closed })
  assert.deepEqual(await execute(['run', '--suite', 'manual', '--wait']), { data: closed, code: 1 })
  assert.deepEqual(await execute(['manual', 'status', id]), { data: closed, code: 1 })
})

test('wait announces a held Windows job and excludes the hold from its deadline', async (t) => {
  const held = { id, status: 'QUEUED', heldBy: 'a6b1c853-bed3-4cdc-acae-63c72464d367' }
  const passed = { id, status: 'PASSED' }
  let now = Date.now()
  let reads = 0
  const notices: unknown[] = []
  await mockApi(t, { response: held, read: () => (++reads === 1 ? { id, status: 'RUNNING' } : passed) })
  t.mock.method(Date, 'now', () => now)
  t.mock.method(console, 'error', (message: string) => {
    notices.push(JSON.parse(message))
    now += 25 * 60_000
  })
  assert.deepEqual(await execute(['run', '--suite', 'electron', '--wait']), { data: passed, code: 0 })
  assert.deepEqual(notices, [held])
})

test('MCP exposes only registered actions and uses the same REST client', async (t) => {
  let current: object = report
  const calls = await mockApi(t, { read: () => current })
  const client = new Client({ name: 'qiu-test-check', version: '1.0' })
  const server = createServer()
  const [a, b] = InMemoryTransport.createLinkedPair()
  t.after(async () => {
    await client.close()
    await server.close()
  })
  await server.connect(b)
  await client.connect(a)
  const tools = (await client.listTools()).tools
  const runTool = tools.find((tool) => tool.name === 'run_test')!
  const help = String((await execute(['--help'])).data)
  for (const text of [help, runTool.description!]) {
    assert.match(text, /e2e\/qiutest\/<name>\.spec\.ts/)
    assert.match(text, /automatically reuses verified caches/)
  }
  assert.deepEqual(Object.keys(runTool.inputSchema.properties!).sort(), [
    'platform',
    'snapshotId',
    'suite',
    'workspaceRoot',
  ])
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    'cancel_job',
    'create_snapshot',
    'extend_manual',
    'finish_session',
    'get_current_manual',
    'get_device_status',
    'get_failure_evidence',
    'get_job_status',
    'get_test_report',
    'list_devices',
    'plan_demo_data',
    'retry_test',
    'run_test',
    'seed_demo_data',
    'start_manual_latest',
    'start_session',
    'stop_manual',
  ])
  const status = await client.callTool({ name: 'get_device_status', arguments: { name: 'mac-01' } })
  assert.deepEqual(status.content, [{ type: 'text', text: JSON.stringify(device) }])
  const failure = await client.callTool({ name: 'get_failure_evidence', arguments: { jobId: id } })
  assert.deepEqual(failure.content, [{ type: 'text', text: JSON.stringify(report) }])
  current = ready
  const jobStatus = await client.callTool({ name: 'get_job_status', arguments: { jobId: id } })
  assert.deepEqual(jobStatus.content, [
    { type: 'text', text: JSON.stringify({ id, status: ready.status, manual: ready.manual }) },
  ])
  const forbidden = await client.callTool({
    name: 'run_test',
    arguments: { suite: 'exec', platform: 'windows' },
  })
  assert.equal(forbidden.isError, true)
  for (const extra of [{ spec: '../external.spec.ts' }, { command: 'npm ci' }]) {
    const rejected = await client.callTool({
      name: 'run_test',
      arguments: { platform: 'windows', suite: 'electron', snapshotId: 'SNAP-1', ...extra },
    })
    assert.equal(rejected.isError, true)
  }
  for (const name of ['extend_manual', 'stop_manual']) {
    const response = await client.callTool({ name, arguments: { jobId: id } })
    assert(!response.isError)
  }
  for (const suite of ['native', 'electron', 'lan', 'manual']) {
    const invalid = await client.callTool({ name: 'run_test', arguments: { platform: 'macos', suite } })
    assert.equal(invalid.isError, true)
    const snapshotId = suite === 'native' ? undefined : 'SNAP-1'
    const run = await client.callTool({
      name: 'run_test',
      arguments: { platform: 'windows', suite, snapshotId },
    })
    assert(!run.isError)
    await execute(['run', '--suite', suite, ...(snapshotId ? ['--snapshot', snapshotId] : [])])
  }
  assert.deepEqual(calls, [
    ['GET', '/devices', null],
    ['GET', '/jobs/' + id, null],
    ['GET', '/jobs/' + id, null],
    ['POST', '/jobs/' + id + '/extend', {}],
    ['POST', '/jobs/' + id + '/stop', {}],
    ...Array(2).fill(['POST', '/jobs', { platform: 'windows', suite: 'native' }]),
    ...Array(2).fill(['POST', '/jobs', { platform: 'windows', suite: 'electron', snapshotId: 'SNAP-1' }]),
    ...Array(2).fill(['POST', '/jobs', { platform: 'windows', suite: 'lan', snapshotId: 'SNAP-1' }]),
    ...Array(2).fill(['POST', '/jobs', { platform: 'windows', suite: 'manual', snapshotId: 'SNAP-1' }]),
  ])
})

test('CLI and MCP separate discovery, preview and explicit confirmation', async (t) => {
  const target = '1'.repeat(64)
  const counts = { tasks: 10 }
  const preview = { jobId: id, target, counts }
  const calls = await mockApi(t, { response: { state: 'ready', ...preview } })
  assert.equal((await execute(['manual', 'current'])).code, 0)
  await execute(['manual', 'plan', id, '--target', target, '--counts', JSON.stringify(counts)])
  await assert.rejects(execute(['manual', 'seed', id]))
  await assert.rejects(execute(['manual', 'plan', id, '--target', target, '--counts', '{"tasks":100}']))
  await assert.rejects(execute(['manual', 'current', '--confirm']))
  const client = new Client({ name: 'demo', version: '1' })
  const server = createServer()
  const [a, b] = InMemoryTransport.createLinkedPair()
  t.after(async () => {
    await client.close()
    await server.close()
  })
  await server.connect(b)
  await client.connect(a)
  await client.callTool({ name: 'get_current_manual', arguments: {} })
  await client.callTool({ name: 'plan_demo_data', arguments: preview })
  assert.equal(
    (await client.callTool({ name: 'seed_demo_data', arguments: { planId: id, confirm: false } })).isError,
    true,
  )
  assert.deepEqual(calls, [
    ['GET', '/manual/current', null],
    ['POST', '/manual/plan', preview],
    ['GET', '/manual/current', null],
    ['POST', '/manual/plan', preview],
  ])
})

test('manual seed waits for its own verified result and rejects a missing acknowledgement', async (t) => {
  const done = { id, status: 'done', created: { tasks: 1 }, existing: { tasks: 2 } }
  const response = { jobId: id, id, lastSeed: done }
  const calls = await mockApi(t, { response })
  const command = ['manual', 'seed', id, '--confirm']
  assert.deepEqual(await execute(command), { data: done, code: 0 })
  assert.deepEqual(calls, [
    ['POST', '/manual/seed', { planId: id, confirm: true }],
    ['GET', '/manual/current', null],
  ])
  response.lastSeed = { ...done, id: 'other' }
  await assert.rejects(execute(command), /Do not resubmit/)
  response.lastSeed = { ...done, status: 'failed' }
  await assert.rejects(execute(command), /Partial additions/)
  await writeFile(join(process.env.QIUTEST_HOME!, 'activating'), '')
  await assert.rejects(execute(command), /activation in progress/)
  await execute(['manual', 'current'])
})
