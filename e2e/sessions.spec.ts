import { test, expect } from '@playwright/test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, writeFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { Session } from '../controller/sessions.ts'

const exec = promisify(execFile)
const home = process.env.QIUTEST_HOME || join(homedir(), '.local/share/qiu-test')
const cli = resolve('cli/index.ts')
async function call(owner: string, cwd: string, ...args: string[]) {
  const { stdout } = await exec(process.execPath, [cli, ...args, '--json'], {
    cwd,
    env: { ...process.env, QIUTEST_SESSION_OWNER: owner },
  })
  return JSON.parse(stdout)
}

if (process.env.QIUTEST_CONCURRENCY === '1')
  test('two owners edit the same test and Windows runs only each frozen version', async ({}, info) => {
    test.setTimeout(1200000)
    const { project } = JSON.parse(await readFile(join(home, 'config.json'), 'utf8'))
    const output = process.env.QIUTEST_EVIDENCE || info.outputDir
    const record = async (key: string, data: unknown) => {
      const body = JSON.stringify(data, null, 2)
      await info.attach(key, { body, contentType: 'application/json' })
      if (process.env.QIUTEST_EVIDENCE) await writeFile(join(output, key + '.json'), body)
    }
    const id = randomUUID()
    const client = new Client({ name: 'qiu-test-B', version: '1' })
    const owned: { session: Session; file: string; original: string; written: string }[] = []
    try {
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [resolve('mcp-server/index.ts')],
          cwd: project,
          env: { QIUTEST_SESSION_OWNER: 'sim-b-' + id, QIUTEST_HOME: home },
        }),
      )
      const invoke = async (name: string, args: Record<string, string> = {}) => {
        const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 180000 })
        const message = (result.content as { text: string }[])[0].text
        if (result.isError) throw Error(message)
        return JSON.parse(message)
      }
      const [a, b] = await Promise.all(
        ['a', 'b'].map(async (label, i) => {
          const owner = 'sim-' + label + '-' + id
          const session: Session =
            i === 0
              ? await call(owner, project, 'start', owner)
              : await invoke('start_session', { projectRoot: project, taskId: owner })
          const root = session.workspaceRoot
          const file = join(root, 'tests/shortcutAccelerator.test.ts')
          const original = await readFile(file, 'utf8')
          const written =
            original +
            '\n' +
            Array.from(
              { length: i + 1 },
              (_, n) => 'test("' + owner + n + '",()=>assert.equal(process.platform,"win32"));\n',
            ).join('')
          const state = { session, file, original, written }
          owned.push(state)
          const run = (...args: string[]) => call(owner, root, ...args)
          return { owner, root, state, run, proof: createHash('sha256').update(written).digest('hex') }
        }),
      )
      await record('owners', [a.state.session, b.state.session])
      expect(a.state.session.baseCommit).toBe(b.state.session.baseCommit)
      expect(a.root).not.toBe(b.root)
      await Promise.all(owned.map(({ file, written }) => writeFile(file, written)))
      await expect(call(a.owner, project, 'snapshot')).rejects.toThrow(/403/)
      await expect(call(b.owner, a.root, 'snapshot')).rejects.toThrow(/different caller/)
      const mcp = (name: string, args: Record<string, string> = {}) =>
        invoke(name, { workspaceRoot: b.root, ...args })
      const [sa, sb] = await Promise.all([a.run('snapshot'), mcp('create_snapshot')])
      await record('snapshots', [sa, sb])
      expect(sa.sha256).not.toBe(sb.sha256)
      expect(sa.sourceProof).toBe(a.proof)
      expect(sb.sourceProof).toBe(b.proof)
      await expect(b.run('run', '--snapshot', sa.id)).rejects.toThrow(/403/)
      const [ja, jb] = await Promise.all([
        a.run('run', '--snapshot', sa.id),
        mcp('run_test', { platform: 'windows', suite: 'shortcuts', snapshotId: sb.id }),
      ])
      await record('queued', [ja, jb])
      await expect(a.run('cancel', jb.id)).rejects.toThrow(/403/)
      await expect(mcp('get_test_report', { jobId: ja.id })).rejects.toThrow(/403/)
      const frozen = a.state.written
      expect(await readFile(a.state.file, 'utf8')).toBe(frozen)
      a.state.written += 'test("must not run after freeze",()=>assert.fail());\n'
      await writeFile(a.state.file, a.state.written)
      const currentA = () =>
        a.run('report', ja.id).catch((error) => {
          if (!error.stdout) throw error
          return JSON.parse(error.stdout)
        })
      const currentB = () => mcp('get_test_report', { jobId: jb.id })
      const reports = await Promise.all(
        [currentA, currentB].map(async (read) => {
          await expect
            .poll(async () => (await read()).status, { timeout: 1050000, intervals: [2000, 5000, 8000] })
            .not.toMatch(/^(QUEUED|RUNNING)$/)
          return read()
        }),
      )
      await record('after-edit', reports)
      expect(reports[0]).toMatchObject({ status: 'STALE', executionStatus: 'PASSED' })
      expect(reports[1].status).toBe('PASSED')
      await expect(a.run('retry', ja.id)).rejects.toThrow(/409/)
      expect(await readFile(a.state.file, 'utf8')).toBe(a.state.written)
      a.state.written = frozen
      await writeFile(a.state.file, frozen)
      reports[0] = await currentA()
      await record('reports', reports)
      for (const [i, report] of reports.entries()) {
        const { proof, state } = i === 0 ? a : b
        expect(report).toMatchObject({
          sessionId: state.session.sessionId,
          status: 'PASSED',
          freshness: 'CURRENT',
          sourceProof: proof,
        })
        expect(report.evidence.records[1].sourceProof).toBe(proof)
        expect(report.evidence.records[1].sourceDigest).toBe(i === 0 ? sa.sourceDigest : sb.sourceDigest)
        expect(report.evidence.records.at(-1).counts).toMatchObject({ tests: 6 + i, pass: 6 + i, fail: 0 })
        expect(report.evidence.resources).toMatchObject({ workspaceRemoved: true, activeProcesses: 0 })
      }
    } finally {
      try {
        await Promise.all(
          owned.map(async ({ session, file, written, original }) => {
            if ((await readFile(file, 'utf8')) === written) await writeFile(file, original)
            if (session.taskId === 'sim-b-' + id) {
              const result = await client.callTool({
                name: 'finish_session',
                arguments: { workspaceRoot: session.workspaceRoot },
              })
              expect(result.isError).not.toBe(true)
            } else await call(session.taskId, project, 'finish', '--workspace', session.workspaceRoot)
            await expect(stat(session.workspaceRoot)).rejects.toMatchObject({ code: 'ENOENT' })
          }),
        )
      } finally {
        await client.close()
      }
    }
  })
