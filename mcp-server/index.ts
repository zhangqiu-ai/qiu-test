#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { planInput, seedInput } from '../controller/demo.ts'
import {
  api,
  currentManual,
  electronCases,
  previewDemo,
  seedDemo,
  manualLatest,
  jobPattern,
  platforms,
  runError,
  snapshotPattern,
  suites,
} from '../cli/index.ts'

function result(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }] }
}

export function createServer() {
  const server = new McpServer({ name: 'qiu-test', version: '0.1.0' })
  const workspaceRoot = z
    .string()
    .max(2048)
    .optional()
    .describe('Absolute path returned by start_session. Required outside that worktree for source tests.')
  const job = { workspaceRoot, jobId: z.string().regex(jobPattern) }

  server.registerTool(
    'start_session',
    {
      description:
        'Create a dedicated clean Qiuge worktree before coding. Provide the registered repository root.',
      inputSchema: {
        taskId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/),
        projectRoot: z.string().max(2048),
        mode: z.enum(['task', 'integration']).default('task'),
      },
    },
    async ({ taskId, mode, projectRoot }) =>
      result(await (await import('../cli/worktree.ts')).start(taskId, mode, projectRoot)),
  )
  server.registerTool(
    'finish_session',
    {
      description: 'Close and remove only your clean merged worktree after all jobs end.',
      inputSchema: { workspaceRoot: z.string().max(2048) },
    },
    async ({ workspaceRoot }) => result(await (await import('../cli/worktree.ts')).finish(workspaceRoot)),
  )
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
      description: 'Freeze only the session worktree.',
      inputSchema: { workspaceRoot },
    },
    async ({ workspaceRoot }) => result(await api.snapshot(workspaceRoot)),
  )

  server.registerTool(
    'get_current_manual',
    {
      description:
        'First step for Qiuge Windows manual testing or demo data. Find the existing desktop without starting, updating or interrupting it. Only ready permits a preview.',
      annotations: { readOnlyHint: true },
    },
    async () => result(await currentManual()),
  )
  server.registerTool(
    'plan_demo_data',
    {
      description:
        'Preview only. Use the current manual jobId and target. Specify 1-20 each for requested customers, molds, products, styles or tasks. Existing demo slots are preserved. Confirm the scope before writing.',
      inputSchema: planInput.shape,
    },
    async (input) => result(await previewDemo(input)),
  )
  server.registerTool(
    'seed_demo_data',
    {
      description:
        'Only after explicit user confirmation of this preview. Append missing demo rows via the active personal offline workspace, then verify. Never use for production, a temporary run or discovery.',
      inputSchema: seedInput.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (input) => result(await seedDemo(input)),
  )
  server.registerTool(
    'start_manual_latest',
    {
      description:
        'On explicit request, open the latest feature/dev version on Windows using the persistent manual profile. Poll get_job_status until READY.',
      inputSchema: { projectRoot: z.string().max(2048) },
    },
    async ({ projectRoot }) => result((await manualLatest(projectRoot)).data),
  )

  server.registerTool(
    'run_test',
    {
      description:
        'Queue probe, browser or shortcuts on either platform. Windows also supports native (FlaUI), electron (test build and mold restart), lan (two-device file sync) and manual (disposable task preview without persistent data, only on explicit request). Shortcuts, electron, lan and manual use a fresh snapshot unless snapshotId is provided. ' +
        electronCases,
      inputSchema: z.strictObject({
        workspaceRoot,
        platform: z.enum(platforms),
        suite: z.enum(suites),
        snapshotId: z.string().max(128).regex(snapshotPattern).optional(),
      }),
    },
    async ({ workspaceRoot, ...input }) => {
      const error = runError(input)
      if (error) throw new Error(error)
      return result(await api.run(input, workspaceRoot))
    },
  )

  server.registerTool(
    'get_job_status',
    {
      description:
        'Check job progress and manual desktop phase. READY allows interaction. CLOSED is not a test pass.',
      inputSchema: job,
    },
    async ({ jobId, workspaceRoot }) => {
      const { id, status, manual, heldBy } = await api.report(jobId, workspaceRoot)
      return result({ id, status, manual, heldBy })
    },
  )

  server.registerTool(
    'get_test_report',
    {
      description: 'Read a complete job report.',
      inputSchema: job,
    },
    async ({ jobId, workspaceRoot }) => result(await api.report(jobId, workspaceRoot)),
  )

  server.registerTool(
    'get_failure_evidence',
    {
      description: 'Read recorded evidence for a job.',
      inputSchema: job,
    },
    async ({ jobId, workspaceRoot }) => {
      const { id, status, evidence } = await api.report(jobId, workspaceRoot)
      return result({ id, status, evidence: evidence ?? null })
    },
  )

  server.registerTool(
    'extend_manual',
    {
      description: 'Extend the current session’s manual Windows desktop lease.',
      inputSchema: job,
    },
    async ({ jobId, workspaceRoot }) => result(await api.extendManual(jobId, workspaceRoot)),
  )

  server.registerTool(
    'stop_manual',
    {
      description: 'End the current session’s manual Windows desktop and release its resources.',
      inputSchema: job,
    },
    async ({ jobId, workspaceRoot }) => result(await api.stopManual(jobId, workspaceRoot)),
  )

  server.registerTool(
    'cancel_job',
    {
      description: 'Request cancellation of a job.',
      inputSchema: job,
    },
    async ({ jobId, workspaceRoot }) => result(await api.cancel(jobId, workspaceRoot)),
  )

  server.registerTool(
    'retry_test',
    {
      description: 'Request a retry of an existing job.',
      inputSchema: job,
    },
    async ({ jobId, workspaceRoot }) => result(await api.retry(jobId, workspaceRoot)),
  )

  return server
}

if (import.meta.main) {
  if (
    !(
      process.env.QIUTEST_SESSION_OWNER ||
      process.env.CODEX_THREAD_ID ||
      process.env.CLAUDE_CODE_SESSION_ID ||
      process.env.GEMINI_SESSION_ID
    )
  )
    process.env.QIUTEST_SESSION_OWNER = crypto.randomUUID()
  await createServer().connect(new StdioServerTransport())
}
