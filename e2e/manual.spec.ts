import { test, expect } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isLatest } from '../controller/sessions.ts'
import { api } from '../cli/index.ts'

// Explicit handoff only. The Windows Playwright runner owns the native window.
// Observing the session must not refocus it, capture personal activity or stop it.
const id = process.env.QIUTEST_MANUAL_JOB
const root = process.env.QIUTEST_WORKSPACE
if (id && root) {
  test('hand off a verified Windows desktop with a renewable lease', async ({}, info) => {
    test.setTimeout(1_120_000)
    const commit = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
    const initial = await api.report(id, root)
    expect(initial).toMatchObject({ id, commit, workspaceRoot: root, suite: 'manual', platform: 'windows' })
    const read = async () => {
      const job = await api.report(id, root)
      if (!['RUNNING', 'QUEUED'].includes(job.status) || job.manual?.phase === 'STOPPING')
        throw Error('Manual startup failed: ' + job.status + ' ' + id)
      return job
    }
    await expect
      .poll(async () => (await read()).manual?.phase, { timeout: 930000, intervals: [2000, 5000] })
      .toBe('READY')
    const job = await read()
    expect(job).toMatchObject({
      id,
      status: 'RUNNING',
      commit,
      sessionId: initial.sessionId,
      manual: { phase: 'READY', version, interactive: true, native: 'FlaUI.UIA3', handleVerified: true },
    })
    const state = job.manual!
    expect(state.pid).toBeGreaterThan(0)
    expect(Date.parse(state.expiresAt!) - Date.parse(state.readyAt!)).toBeGreaterThanOrEqual(2 * 3600000)
    await expect
      .poll(async () => Date.parse((await read()).manual!.lastSeen!), { timeout: 30000, intervals: [2000] })
      .toBeGreaterThan(Date.parse(state.lastSeen!))
    if (isLatest(initial)) {
      expect(state.storage).toBe('persistent')
      expect(state.profile).toMatchObject({ resumed: expect.any(Boolean), backupCount: expect.any(Number) })
      if (state.profile?.resumed && state.profile.previousCommit !== commit)
        expect(state.profile.backupCount).toBeGreaterThan(0)
      await expect
        .poll(async () => (await read()).manual?.updateCheckedAt, { timeout: 135000, intervals: [2000] })
        .toBeTruthy()
    }
    const current = await read()
    expect(current.manual).toMatchObject({ phase: 'READY', pid: state.pid, readyAt: state.readyAt, version })
    await info.attach('ready', { body: JSON.stringify(current), contentType: 'application/json' })
  })
}
