import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('Buildbot success requires suite-specific Windows evidence and matching snapshot', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'qiu-build-'))
  const previous = process.env.QIUTEST_HOME
  process.env.QIUTEST_HOME = home
  t.after(() => {
    if (previous === undefined) delete process.env.QIUTEST_HOME
    else process.env.QIUTEST_HOME = previous
    rmSync(home, { recursive: true, force: true })
  })
  const { poll } = await import('../controller/buildbot.ts')
  mkdirSync(join(home, 'evidence'))
  const id = '03b55503-9472-4313-b50d-c3eb175c4451'
  const sha256 = 'a'.repeat(64)
  const path = join(home, 'evidence', id + '.zip')
  const platform = 'windows'
  let content = ''
  const peer = { name: 'lan-result', number: 6, results: 0 }
  const replies: Record<string, unknown> = {
    'buildrequests/1': { buildrequests: [{ complete: true, results: 0 }] },
    'buildrequests/1/builds': { builds: [{ buildid: 3, builderid: 2, number: 1 }] },
    'builds/3/steps': {
      steps: [{ name: 'verify', number: 4, results: 0 }, { name: 'evidence', number: 5, results: 0 }, peer],
    },
    'builds/3/steps/4/logs': { logs: [{ name: 'stdio' }] },
  }
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const key = new URL(url).pathname.slice('/api/v2/'.length)
    if (key.endsWith('/stdio/contents')) return Response.json({ logchunks: [{ content }] })
    return Response.json(replies[key])
  })
  const resources = { job: id, workspaceRemoved: true, activeProcesses: 0 }
  async function status(suite: string, result: object, source = sha256) {
    const records = [{ platform, suite }, ...(suite === 'native' ? [] : [{ sha256: source }]), result]
    content = records.map((record) => 'oQIUTEST ' + JSON.stringify(record)).join('\n')
    content += '\noQIURESOURCE ' + JSON.stringify(resources)
    return (await poll(1, { id, suite, platform, sha256: suite === 'native' ? 'none' : sha256 })).status
  }
  const native = { native: 'FlaUI.UIA3', passed: true }
  const electron = { native: 'FlaUI.UIA3', moldRestarted: true }
  const lan = {
    ok: true,
    uploaded: 1,
    downloaded: 1,
    uploadSha256: 'b'.repeat(64),
    downloadSha256: 'c'.repeat(64),
  }
  assert.equal(await status('native', native), 'ERROR')
  writeFileSync(path, '')
  assert.equal(await status('electron', electron), 'ERROR')
  writeFileSync(path, 'evidence')
  assert.equal(await status('native', native), 'PASSED')
  resources.activeProcesses = 1
  assert.equal(await status('native', native), 'ERROR')
  resources.activeProcesses = 0
  resources.workspaceRemoved = false
  assert.equal(await status('native', native), 'ERROR')
  resources.workspaceRemoved = true
  resources.job = 'other-job'
  assert.equal(await status('native', native), 'ERROR')
  resources.job = id
  assert.equal(await status('native', { ...native, passed: false }), 'ERROR')
  assert.equal(await status('electron', electron), 'PASSED')
  const manual = {
    native: 'FlaUI.UIA3',
    manualClosed: true,
    reason: 'window-closed',
    version: '0.4.69',
    pid: 101,
  }
  assert.equal(await status('manual', manual), 'CLOSED')
  assert.equal(await status('manual', { ...manual, reason: 'crashed' }), 'ERROR')
  assert.equal(await status('manual', electron), 'ERROR')
  assert.equal(await status('electron', { ...electron, moldRestarted: false }), 'ERROR')
  assert.equal(await status('electron', electron, 'b'.repeat(64)), 'ERROR')
  assert.equal(await status('lan', lan), 'PASSED')
  const sourceDigest = 'd'.repeat(64)
  const expected = { id, suite: 'lan', platform, sha256, sourceDigest }
  assert.equal((await poll(1, expected)).status, 'ERROR')
  content = content.replace(JSON.stringify({ sha256 }), JSON.stringify({ sha256, sourceDigest }))
  assert.equal((await poll(1, expected)).status, 'PASSED')
  assert.equal((await poll(1, { ...expected, sourceProof: 'e'.repeat(64) })).status, 'ERROR')
  peer.results = 2
  assert.equal(await status('lan', lan), 'ERROR')
  peer.results = 0
  assert.equal(await status('lan', { ...lan, ok: false }), 'ERROR')
  assert.equal(await status('lan', { ...lan, downloaded: 0 }), 'ERROR')
  assert.equal(await status('lan', { ...lan, uploadSha256: 'missing' }), 'ERROR')
  assert.equal(await status('lan', lan, 'b'.repeat(64)), 'ERROR')
})

test('only a terminal single build with a confirmed pre-verify infrastructure failure can retry', async (t) => {
  const { poll } = await import('../controller/buildbot.ts')
  const job = { id: 'fixture', suite: 'shortcuts', platform: 'windows', sha256: 'a'.repeat(64) }
  const request = { complete: true, results: 2 }
  const build = { buildid: 4, complete: true, results: 2 }
  const failure = {
    name: 'snapshot',
    number: 3,
    results: 2,
    complete: true,
    state_string: 'downloading to source.zip (failure)',
  }
  const steps = [failure]
  const builds = [build]
  let text = "eCannot open file 'source.zip' for download"
  let unavailable = false
  const replies: Record<string, unknown> = {
    'buildrequests/2': { buildrequests: [request] },
    'buildrequests/2/builds': { builds, meta: { total: 1 } },
    'builds/4/steps': { steps, meta: { total: 1 } },
    'builds/4/steps/3/logs': { logs: [{ name: 'stdio', complete: true }] },
  }
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const key = new URL(url).pathname.slice('/api/v2/'.length)
    if (unavailable && key.endsWith('/logs')) throw new Error('unknown transfer outcome')
    if (key.endsWith('/stdio/contents')) return Response.json({ logchunks: [{ content: text }] })
    return Response.json(replies[key])
  })
  const retry = async () => (await poll(2, job)).retryReason
  assert.equal(await retry(), 'worker transfer failed: snapshot')
  unavailable = true
  assert.equal(await retry(), undefined)
  unavailable = false
  request.complete = false
  assert.equal(await retry(), undefined)
  request.complete = true
  build.complete = false
  assert.equal(await retry(), undefined)
  build.complete = true
  builds.push({ ...build, buildid: 3, results: 5 })
  assert.equal(await retry(), undefined)
  builds.pop()
  for (const results of [0, 5, 6]) {
    request.results = build.results = results
    assert.equal(await retry(), undefined)
  }
  request.results = build.results = 2
  failure.name = 'verify'
  assert.equal(await retry(), undefined)
  failure.name = 'install-dependencies'
  assert.equal(await retry(), undefined)
  failure.name = 'snapshot'
  for (const unconfirmed of ['', 'File not available at master', 'ConnectionLost due to timeout']) {
    text = unconfirmed
    assert.equal(await retry(), undefined)
  }
  request.results = build.results = failure.results = 4
  failure.name = 'worker_preparation'
  failure.state_string = 'error while setupBuild'
  assert.equal(await retry(), undefined)
  failure.state_string = 'error while worker_prepare'
  assert.equal(await retry(), undefined)
  text = 'Worker unavailable'
  assert.equal(await retry(), 'worker preparation failed')
})
