import { test, expect } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { api } from '../cli/index.ts'
import { startRehearsal, finish } from '../cli/worktree.ts'

// Each stage is a separate full Windows job. This runner can never issue a
// stop to the human's desktop, including when resuming an interrupted run.
if (process.env.QIUTEST_UPGRADE === '1')
  test('keep offline records, preferences and imported media through a Windows upgrade', async ({}, info) => {
    test.setTimeout(2_400_000)
    const home = process.env.QIUTEST_HOME || join(homedir(), '.local/share/qiu-test')
    const { project } = JSON.parse(await readFile(join(home, 'config.json'), 'utf8'))
    const resume = process.env.QIUTEST_SEED_JOB
    const session = resume
      ? await api.report(resume, process.env.QIUTEST_WORKSPACE)
      : await startRehearsal(project)
    const root = session.workspaceRoot!
    expect(session.mode).toBe('task')
    expect(session.taskId).toBe('rehearsal-' + session.sessionId)
    const git = (...args: string[]) =>
      execFileSync('git', ['--no-optional-locks', '-C', root, '-c', 'core.hooksPath=/dev/null', ...args], {
        encoding: 'utf8',
        stdio: 'pipe',
      }).trim()
    const record = async (name: string, value: unknown) => {
      const body = JSON.stringify(value)
      await info.attach(name, { body, contentType: 'application/json' })
      if (process.env.QIUTEST_EVIDENCE)
        await writeFile(join(process.env.QIUTEST_EVIDENCE, name + '.json'), body, { mode: 0o600 })
    }
    const run = async (stage: 'seed' | 'verify', existing?: string) => {
      const job = existing
        ? await api.report(existing, root)
        : await api.run({ platform: 'windows', suite: 'manual' }, root)
      const id = job.id
      console.log(stage, id, job.commit)
      expect(job).toMatchObject({
        sessionId: session.sessionId,
        suite: 'manual',
        manual: { storage: stage },
        workspaceRoot: root,
        commit: git('rev-parse', 'HEAD'),
      })
      await record(stage + '-queued', job)
      const read = () => api.report(id, root)
      await expect
        .poll(
          async () => {
            const current = await read()
            if (!['QUEUED', 'RUNNING'].includes(current.status))
              throw Error('Windows ' + stage + ' failed: ' + current.status + ' ' + id)
            return current.manual?.phase
          },
          { timeout: 930_000, intervals: [2000, 4000] },
        )
        .toBe('READY')
      const ready = await read()
      await record(stage + '-ready', ready)
      try {
        expect(ready.manual).toMatchObject({
          interactive: true,
          handleVerified: true,
          storage: stage,
          profile:
            stage === 'seed'
              ? { resumed: false, previousCommit: null, backupCount: 0 }
              : { resumed: true, previousCommit: session.baseCommit, rollbackVerified: true },
        })
        if (stage === 'verify') expect(ready.manual!.profile!.backupCount).toBeGreaterThanOrEqual(1)
      } finally {
        await api.stopManual(id, root)
      }
      await expect
        .poll(async () => (await read()).status, { timeout: 160_000, intervals: [3000] })
        .not.toMatch(/^(RUNNING|QUEUED)$/)
      const closed = await read()
      await record(stage + '-closed', closed)
      expect(closed).toMatchObject({
        status: 'CLOSED',
        freshness: 'CURRENT',
        evidence: { resources: { activeProcesses: 0, workspaceRemoved: true } },
      })
      return closed
    }
    const seed = await run('seed', resume)
    expect(git('status', '--porcelain', '--ignored')).toBe('')
    git('merge', '--ff-only', 'refs/heads/feature/dev')
    expect(git('rev-parse', 'HEAD')).not.toBe(seed.commit)
    const upgraded = await run('verify')
    expect(upgraded.id).not.toBe(seed.id)
    expect(upgraded.commit).not.toBe(seed.commit)
    await finish(root)
  })
