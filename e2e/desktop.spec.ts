import { test, expect } from '@playwright/test'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { api } from '../cli/index.ts'

// Keep test-build authorization separate from the ordinary browser smoke suite.
if (process.env.QIUTEST_DESKTOP === '1') {
  const root = process.env.QIUTEST_WORKSPACE
  if (!root) throw Error('Set QIUTEST_WORKSPACE to your registered session root')
  const snapshotId = process.env.QIUTEST_SNAPSHOT
  for (const suite of ['native', 'lan', 'electron'] as const) {
    test('Windows acceptance via controller – ' + suite, async ({ page }, info) => {
      test.setTimeout(960_000)
      const job = await api.run(
        { platform: 'windows', suite, snapshotId: suite === 'native' ? undefined : snapshotId },
        root,
      )
      console.log(suite, job.id)
      await expect
        .poll(async () => (await api.report(job.id, root)).status, {
          timeout: 930_000,
          intervals: [500, 1000, 3000],
        })
        .not.toMatch(/^(QUEUED|RUNNING)$/)
      const report = await api.report(job.id, root)
      await info.attach('report', { body: JSON.stringify(report), contentType: 'application/json' })
      expect(report.status).toBe('PASSED')
      const { url, archive, records } = report.evidence as {
        url: string
        archive?: string
        records: Record<string, unknown>[]
      }
      expect(records[0]).toMatchObject({ platform: 'windows', suite, elevated: false })
      const result = records.at(-1)!
      if (suite === 'lan') {
        const path = join(homedir(), '.local/share/qiu-test/evidence', job.id + '.lan.json')
        expect(result).toEqual(JSON.parse(readFileSync(path, 'utf8')))
        expect(result).toMatchObject({
          ok: true,
          uploaded: 1,
          downloaded: 1,
          uploadBytes: 4097,
          downloadBytes: 8193,
        })
        expect(result.uploadSha256).not.toBe(result.downloadSha256)
      } else {
        expect(archive).toContain(job.id + '.zip')
        expect(statSync(archive!).size).toBeGreaterThan(0)
        expect(result).toMatchObject({ native: 'FlaUI.UIA3', passed: true })
        if (suite === 'native') {
          expect(result).toMatchObject({ valueVerified: true, invokeVerified: true })
        } else {
          expect(result).toMatchObject({
            moldRestarted: true,
            initial: { platform: 'win32' },
            restarted: { platform: 'win32' },
          })
          expect(report).toMatchObject({
            freshness: 'CURRENT',
            evidence: { resources: { workspaceRemoved: true, activeProcesses: 0 } },
          })
          const cases = join(root!, 'e2e', 'qiutest')
          const files = statSync(cases, { throwIfNoEntry: false }) ? readdirSync(cases).sort() : []
          expect(result.customCases).toEqual(files.map((file) => ({
            file, sha256: createHash('sha256').update(readFileSync(join(cases, file))).digest('hex'),
          })))
          expect(result).toMatchObject({
            cache: { dependencies: { hit: expect.any(Boolean) }, buildHit: expect.any(Boolean) },
            timings: { playwright: expect.any(Number) },
          })
          if (process.env.QIUTEST_EXPECT_CACHE === 'warm') {
            expect(result).toMatchObject({
              cache: { dependencies: { hit: true }, buildHit: true },
              timings: { generate: 0, 'test-build': 0 },
            })
          } else if (process.env.QIUTEST_EXPECT_CACHE === 'deps') {
            expect(result.cache).toMatchObject({ dependencies: { hit: true }, buildHit: false })
          }
          expect(result.dragImport).toMatch(/模具樣圖 .+\.png$/)
          expect([200, 201]).toContain(result.saveStatus)
        }
      }
      expect(new URL(url).origin).toBe('http://127.0.0.1:8010')
      await page.goto(url)
      await expect(page.getByRole('tabpanel')).toContainText('build successful', { timeout: 15000 })
    })
  }
}
