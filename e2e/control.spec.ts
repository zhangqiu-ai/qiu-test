import { test, expect } from '@playwright/test'
import { api } from '../cli/index.ts'

test('registered worker completes a probe visible in the Buildbot console', async ({ page }) => {
  const platform = process.env.QIUTEST_WINDOWS === '1' ? 'windows' : 'macos'
  const device = (await api.devices()).devices.find((d) => d.platform === platform)
  expect(device?.online).toBe(true)
  const job = await api.run({ platform, suite: 'probe' })
  await expect.poll(async () => (await api.report(job.id)).status, { timeout: 30000 }).toBe('PASSED')
  const { evidence } = await api.report(job.id)
  expect(evidence).toMatchObject({ records: [{ platform, suite: 'probe' }] })
  const url = (evidence as { url: string }).url
  expect(new URL(url).origin).toEqual('http://127.0.0.1:8010')
  await page.goto(url)
  const panel = page.getByRole('tabpanel')
  await expect(panel).toContainText('verify', { timeout: 15000 })
  await expect(page.getByRole('tab', { name: 'Worker: ' + device!.name })).toBeVisible()
  await expect(panel).toContainText('build successful')
})
