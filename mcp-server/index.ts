#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { api, jobPattern, platforms, runError, snapshotPattern, suites } from '../cli/index.ts'

function result(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }] }
}

export function createServer() {
  const server = new McpServer({ name: 'qiu-test', version: '0.1.0' })
  const job = { jobId: z.string().regex(jobPattern) }

  server.registerTool(
    'list_devices',
    {
      description: 'List registered QiuTest workers and their connectivity.',
    },
    async () => result(await api.devices()),
  )

  server.registerTool(
    'get_device_status',
    {
      description: 'Read one worker by name from list_devices.',
      inputSchema: { name: z.string().min(1) },
    },
    async ({ name }) => {
      const device = (await api.devices()).devices.find((item) => item.name === name)
      if (!device) throw new Error('Unknown QiuTest device')
      return result(device)
    },
  )

  server.registerTool(
    'create_snapshot',
    {
      description: 'Freeze the current registered project workspace for testing.',
    },
    async () => result(await api.snapshot()),
  )

  server.registerTool(
    'run_test',
    {
      description:
        'Queue probe, browser or shortcuts on either platform. Windows also supports native (FlaUI), electron (test build and mold restart), and lan (two-device file sync). Shortcuts, electron and lan use a fresh snapshot unless snapshotId is provided.',
      inputSchema: {
        platform: z.enum(platforms),
        suite: z.enum(suites),
        snapshotId: z.string().max(128).regex(snapshotPattern).optional(),
      },
    },
    async (input) => {
      const error = runError(input)
      if (error) throw new Error(error)
      return result(await api.run(input))
    },
  )

  server.registerTool(
    'get_job_status',
    {
      description: 'Check job progress by ID.',
      inputSchema: job,
    },
    async ({ jobId }) => {
      const { id, status } = await api.report(jobId)
      return result({ id, status })
    },
  )

  server.registerTool(
    'get_test_report',
    {
      description: 'Read a complete job report.',
      inputSchema: job,
    },
    async ({ jobId }) => result(await api.report(jobId)),
  )

  server.registerTool(
    'get_failure_evidence',
    {
      description: 'Read recorded evidence for a job.',
      inputSchema: job,
    },
    async ({ jobId }) => {
      const { id, status, evidence } = await api.report(jobId)
      return result({ id, status, evidence: evidence ?? null })
    },
  )

  server.registerTool(
    'cancel_job',
    {
      description: 'Request cancellation of a job.',
      inputSchema: job,
    },
    async ({ jobId }) => result(await api.cancel(jobId)),
  )

  server.registerTool(
    'retry_test',
    {
      description: 'Request a retry of an existing job.',
      inputSchema: job,
    },
    async ({ jobId }) => result(await api.retry(jobId)),
  )

  return server
}

if (import.meta.main) await createServer().connect(new StdioServerTransport())
