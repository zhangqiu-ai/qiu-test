import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { execute } from '../cli/index.ts'
import { createServer } from '../mcp-server/index.ts'

const id = '03b55503-9472-4313-b50d-c3eb175c4451'
const device = { name: 'mac-01', platform: 'macos', online: true }
const report = { id, status: 'FAILED', evidence: { failed: 1 } }

async function mockApi(t: TestContext) {
  const previous = process.env.QIUTEST_HOME
  const home = await mkdtemp(join(tmpdir(), 'qiu-test-client-'))
  t.after(async () => {
    if (previous === undefined) delete process.env.QIUTEST_HOME
    else process.env.QIUTEST_HOME = previous
    await rm(home, { recursive: true, force: true })
  })
  process.env.QIUTEST_HOME = home
  await writeFile(join(home, 'api.token'), 'fixture\n', { mode: 0o600 })
  const calls: unknown[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const { origin, pathname } = new URL(url)
    assert.equal(origin, 'http://127.0.0.1:7422')
    assert.equal(init.redirect, 'error')
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer fixture')
    calls.push([init.method, pathname, init.body ? JSON.parse(String(init.body)) : null])
    if (pathname === '/devices') return Response.json({ devices: [device] })
    if (pathname === '/jobs/' + id) return Response.json(report)
    if (pathname === '/snapshots') return Response.json({ error: 'fixture denied' }, { status: 403 })
    return Response.json({ id, status: 'QUEUED' })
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
    ['run', '--suite', 'browser', '--snapshot', 'SNAP_1'],
    ['run', '--platform', 'macos', '--suite', 'electron'],
    ['run', '--suite', 'native', '--source', 'snapshot'],
    ['run', '--platform', 'other'],
    ['run', '--source', 'github'],
    ['run', '--snapshot', '../x'],
  ]) {
    await assert.rejects(execute(args))
  }
  assert.deepEqual(calls, [])
  await assert.rejects(execute(['snapshot']), /HTTP 403 \[redacted\] denied/)
})

test('MCP exposes only registered actions and uses the same REST client', async (t) => {
  const calls = await mockApi(t)
  const client = new Client({ name: 'qiu-test-check', version: '1.0' })
  const server = createServer()
  const [a, b] = InMemoryTransport.createLinkedPair()
  t.after(async () => {
    await client.close()
    await server.close()
  })
  await server.connect(b)
  await client.connect(a)
  assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(), [
    'cancel_job',
    'create_snapshot',
    'finish_session',
    'get_device_status',
    'get_failure_evidence',
    'get_job_status',
    'get_test_report',
    'list_devices',
    'retry_test',
    'run_test',
    'start_session',
  ])
  const status = await client.callTool({ name: 'get_device_status', arguments: { name: 'mac-01' } })
  assert.deepEqual(status.content, [{ type: 'text', text: JSON.stringify(device) }])
  const failure = await client.callTool({ name: 'get_failure_evidence', arguments: { jobId: id } })
  assert.deepEqual(failure.content, [{ type: 'text', text: JSON.stringify(report) }])
  const forbidden = await client.callTool({
    name: 'run_test',
    arguments: { suite: 'exec', platform: 'windows' },
  })
  assert.equal(forbidden.isError, true)
  for (const suite of ['native', 'electron', 'lan']) {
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
    ...Array(2).fill(['POST', '/jobs', { platform: 'windows', suite: 'native' }]),
    ...Array(2).fill(['POST', '/jobs', { platform: 'windows', suite: 'electron', snapshotId: 'SNAP-1' }]),
    ...Array(2).fill(['POST', '/jobs', { platform: 'windows', suite: 'lan', snapshotId: 'SNAP-1' }]),
  ])
})
