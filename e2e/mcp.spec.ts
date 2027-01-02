import { test, expect } from '@playwright/test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { resolve } from 'node:path'
import { statSync } from 'node:fs'

test('MCP dispatches an offline browser job and receives its own evidence', async ({ page }) => {
  const client = new Client({ name: 'qiu-test-e2e', version: '1.0.0' })
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [resolve('mcp-server/index.ts')] }),
  )
  try {
    const call = async (name: string, args: Record<string, string>) => {
      const result = await client.callTool({ name, arguments: args })
      expect(result.isError).not.toBe(true)
      return JSON.parse((result.content as { text: string }[])[0].text)
    }
    const platform = process.env.QIUTEST_WINDOWS === '1' ? 'windows' : 'macos'
    const job = await call('run_test', { platform, suite: 'browser' })
    await expect
      .poll(async () => (await call('get_job_status', { jobId: job.id })).status, { timeout: 45000 })
      .toEqual('PASSED')
    const { evidence } = await call('get_test_report', { jobId: job.id })
    expect(evidence.records).toMatchObject([
      { platform, suite: 'browser' },
      { browser: 'chrome', offline: true, passed: true },
    ])
    expect(evidence.archive).toContain(job.id + '.zip')
    expect(statSync(evidence.archive).size).toBeGreaterThan(0)
    expect(new URL(evidence.url).origin).toEqual('http://127.0.0.1:8010')
    await page.goto(evidence.url)
    await expect(page.getByRole('tabpanel')).toContainText('uploading', { timeout: 10000 })
    await expect(page.getByRole('tabpanel')).toContainText('build successful')
  } finally {
    await client.close()
  }
})

test('MCP lists the Windows suites and rejects unsupported targets before dispatch', async () => {
  const client = new Client({ name: 'qiu-test-e2e', version: '1.0.0' })
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [resolve('mcp-server/index.ts')] }),
  )
  try {
    const run = (await client.listTools()).tools.find((tool) => tool.name === 'run_test')
    expect(run?.description).toContain('reuses verified caches')
    expect(run?.description).toContain('e2e/qiutest/<name>.spec.ts')
    expect(run?.inputSchema.additionalProperties).toBe(false)
    const suites = ['native', 'electron', 'lan', 'manual']
    expect(run?.inputSchema.properties?.suite).toMatchObject({ enum: expect.arrayContaining(suites) })
    for (const suite of suites) {
      const denied = await client.callTool({ name: 'run_test', arguments: { platform: 'macos', suite } })
      expect(denied.isError).toBe(true)
      expect(denied.content).toMatchObject([{ text: expect.stringContaining('requires Windows') }])
    }
  } finally {
    await client.close()
  }
})
