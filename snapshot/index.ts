import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, realpath, rename, rm } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface Snapshot {
  id: string
  archive: string
  sha256: string
  sourceDigest: string
  sourceProof?: string
  files: number
  commit: string
}

function execute(cwd: string, command: string, args: string[], input = ''): Promise<string> {
  return new Promise((resolve, reject) => {
    // A calling Git hook may export another worktree's index or gitdir.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
    const child = execFile(command, args, { cwd, env, maxBuffer: 32 * 1024 ** 2 }, (error, stdout, stderr) =>
      error ? reject(new Error(stderr.trim() || error.message)) : resolve(stdout),
    )
    child.stdin!.on('error', (error) => {
      if ((error as NodeJS.ErrnoException).code !== 'EPIPE') reject(error)
    })
    child.stdin!.end(input)
  })
}

async function inventory(root: string) {
  const git = (...args: string[]) => execute(root, 'git', ['--no-optional-locks', ...args])
  if ((await git('rev-parse', '--show-prefix')).trimEnd()) {
    throw new Error('Snapshot source must be the Git worktree root')
  }
  const commit = (await git('rev-parse', '--verify', 'HEAD')).trim()
  const paths = (output: string) => {
    if (output.includes('\uFFFD')) throw new Error('Invalid UTF-8 path')
    return [...new Set(output.split('\0').filter(Boolean))].sort()
  }
  const head = paths(await git('ls-tree', '-rz', commit))
    .filter((entry) => entry.startsWith('100'))
    .map((entry) => entry.slice(entry.indexOf('\t') + 1))
  const current = paths(await git('ls-files', '-z', '--cached', '--others', '--exclude-standard'))
  return { commit, head, current }
}

async function scan(root: string, source: Awaited<ReturnType<typeof inventory>>, output?: string) {
  const packer = fileURLToPath(new URL('./pack.py', import.meta.url))
  const initial = JSON.stringify(source)
  const result = await execute(
    root,
    process.env.QIUTEST_PYTHON || 'python3',
    ['-I', packer, output ?? '--digest'],
    initial,
  )
  if (initial !== JSON.stringify(await inventory(root))) {
    throw new Error('Git worktree changed while taking snapshot')
  }
  return JSON.parse(result) as Pick<Snapshot, 'sourceDigest' | 'sourceProof' | 'files'> & { sha256?: string }
}

/** Hash exactly the same manifest as capture, without writing or compressing a ZIP. */
export async function sourceDigest(root: string): Promise<string> {
  root = await realpath(root)
  return (await scan(root, await inventory(root))).sourceDigest
}

/** The archive is independent of subsequent working-tree edits and never touches the Git index. */
export async function createSnapshot(root: string, outputDir: string): Promise<Snapshot> {
  root = await realpath(root)
  const source = await inventory(root)
  function requireExternal(path: string) {
    const prefix = relative(root, path)
    if (prefix !== '..' && !prefix.startsWith('..' + sep)) {
      throw new Error('Snapshot output must be outside the worktree')
    }
  }
  requireExternal(resolve(outputDir))
  await mkdir(outputDir, { recursive: true, mode: 0o700 })
  const output = await realpath(outputDir)
  requireExternal(output)
  const id = 'SNAP-' + randomUUID()
  const archive = join(output, id + '.zip')
  const temp = archive + '.partial'
  try {
    const { sha256, ...metadata } = await scan(root, source, temp)
    if (!sha256) throw new Error('Missing snapshot archive digest')
    await chmod(temp, 0o400)
    await rename(temp, archive)
    return { id, archive, sha256, ...metadata, commit: source.commit }
  } finally {
    await rm(temp, { force: true })
  }
}
