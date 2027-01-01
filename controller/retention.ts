import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const snapshotName = /^SNAP-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.zip$/
const marker = '.qiutest-capture'
const hour = 3_600_000
const day = 24 * hour
const GiB = 1024 ** 3

type Archive = { id: string; archive: string; sha256: string }
type Entry = Archive & { sessionId: string; commit: string; file: Stats; timestamp: number }
type Result = {
  dryRun: boolean
  snapshots: number
  runtimes: number
  temporary: number
  bytes: number
  skipped: number
}

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })
const inode = (s: Stats) => s.dev + ':' + s.ino
function unchanged(path: string, original: Stats, links: number) {
  const s = stat(path)
  return (
    s?.isFile() &&
    inode(s) === inode(original) &&
    s.size === original.size &&
    s.mtimeMs === original.mtimeMs &&
    s.nlink === links
  )
}

// Never accept a path from a stored record as a deletion target. Construct each
// target from a single validated component below the controller-owned directory.
function directory(home: string, name: string) {
  const dir = join(home, name)
  return stat(home)?.isDirectory() && stat(dir)?.isDirectory() ? dir : undefined
}

function isCapture(root: string, dir: string) {
  return uuid.test(basename(dir)) && join(root, basename(dir)) === dir && stat(dir)?.isDirectory()
}

function owned(dir: string) {
  const file = join(dir, marker)
  const s = stat(file)
  return s?.isFile() && s.nlink === 1 && s.size === 36 && readFileSync(file, 'utf8') === basename(dir)
}

export function beginCapture(home: string, dir: string) {
  const root = directory(resolve(home), 'snapshots')
  if (!root || !uuid.test(basename(dir)) || join(root, basename(dir)) !== dir)
    throw new Error('Invalid QiuTest capture directory')
  mkdirSync(dir, { mode: 0o700 })
  writeFileSync(join(dir, marker), basename(dir), { flag: 'wx', mode: 0o600 })
}

function finishDirectory(dir: string) {
  // A concurrent writer or unknown file leaves the directory intact.
  if (readdirSync(dir).some((name) => name !== marker)) return
  if (owned(dir)) unlinkSync(join(dir, marker))
  rmdirSync(dir)
}

function metadata(root: string, id: string) {
  const path = join(root, id + '.json')
  const s = stat(path)
  if (!s?.isFile() || s.size > 64 * 1024 || s.nlink !== 1) return
  const data = JSON.parse(readFileSync(path, 'utf8'))
  if (data?.id !== id || typeof data.commit !== 'string' || !/^[a-f0-9]{40}$/.test(data.commit)) return
  return { data, timestamp: s.mtimeMs }
}

// Walk only live archive directories. Historical indexes and evidence remain
// available for audit without keeping a growing metadata cache in the API.
function inventory(root: string) {
  const entries: Entry[] = []
  const temporary: string[] = []
  const legacy = new Set<string>()
  let skipped = 0
  for (const name of readdirSync(root)) {
    if (!uuid.test(name)) continue
    const dir = join(root, name)
    try {
      if (!isCapture(root, dir)) {
        skipped++
        continue
      }
      const files = readdirSync(dir).filter((f) => f !== marker)
      if (files.length !== 1 || !snapshotName.test(files[0])) {
        if (
          files.length === 0 ||
          (files.length === 1 && files[0].endsWith('.partial') && snapshotName.test(files[0].slice(0, -8)))
        )
          temporary.push(dir)
        else skipped++
        continue
      }
      const id = files[0].slice(0, -4)
      const archive = join(dir, files[0])
      const file = stat(archive)
      const index = metadata(root, id)
      if (!index || !file?.isFile()) {
        if (!stat(join(root, id + '.json')) && file?.isFile()) temporary.push(dir)
        else skipped++
        continue
      }
      const { data, timestamp } = index
      if (
        !owned(dir) ||
        data.archive !== archive ||
        typeof data.sessionId !== 'string' ||
        !data.sessionId ||
        typeof data.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(data.sha256)
      ) {
        legacy.add(data.commit)
        skipped++
        continue
      }
      entries.push({
        id,
        archive,
        file,
        sessionId: data.sessionId,
        timestamp,
        commit: data.commit,
        sha256: data.sha256,
      })
    } catch {
      skipped++
    }
  }
  return { entries, temporary, legacy, skipped }
}

function hash(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    if (!fstatSync(fd).isFile()) return
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    const digest = createHash('sha256')
    for (;;) {
      const count = readSync(fd, buffer, 0, buffer.length, null)
      if (!count) return digest.digest('hex')
      digest.update(buffer.subarray(0, count))
    }
  } finally {
    closeSync(fd)
  }
}

// Call before publishing the new index. Hard-link only verified, identical
// bytes. A failed optimization must leave the freshly packed archive usable.
export function deduplicate(home: string, snapshot: Archive): void {
  const root = directory(resolve(home), 'snapshots')
  const dir = dirname(snapshot.archive)
  if (
    !root ||
    !isCapture(root, dir) ||
    !snapshotName.test(snapshot.id + '.zip') ||
    join(dir, snapshot.id + '.zip') !== snapshot.archive ||
    !owned(dir) ||
    stat(join(root, snapshot.id + '.json'))
  )
    return
  const current = stat(snapshot.archive)
  if (!current?.isFile() || current.nlink !== 1) return
  const other = inventory(root).entries.find(
    (e) => e.sha256 === snapshot.sha256 && e.file.size === current.size,
  )
  if (!other) return
  const temp = join(dir, '.shared-' + randomUUID())
  let linked = false
  try {
    if (hash(other.archive) !== snapshot.sha256 || hash(snapshot.archive) !== snapshot.sha256) return
    linkSync(other.archive, temp)
    linked = true
    if (
      isCapture(root, dir) &&
      unchanged(temp, other.file, other.file.nlink + 1) &&
      unchanged(snapshot.archive, current, 1)
    )
      renameSync(temp, snapshot.archive)
  } catch {
    // Cross-device links, concurrent cleanup, or read-only caches are benign.
  } finally {
    if (linked && isCapture(root, dir) && stat(temp)?.isFile()) unlinkSync(temp)
  }
}

function collect(home: string, protectedSnapshots: Set<string>, now: number, dryRun: boolean, only?: string) {
  const result: Result = { dryRun, snapshots: 0, runtimes: 0, temporary: 0, bytes: 0, skipped: 0 }
  const root = directory(resolve(home), 'snapshots')
  if (!root || !Number.isFinite(now)) return result
  const { entries, temporary, legacy, skipped } = inventory(root)
  result.skipped = skipped
  const commits = legacy
  const sessions = directory(resolve(home), 'sessions')
  // A second session can pin the same inode. Retry closed captures after that input is released.
  function closed(id: string) {
    return (
      sessions &&
      uuid.test(id) &&
      stat(join(sessions, id + '.json.closed'))?.isFile() &&
      !stat(join(sessions, id + '.json'))
    )
  }
  const links = new Map<string, number>()
  let total = 0
  for (const e of entries) {
    const key = inode(e.file)
    if (!links.has(key)) total += e.file.size
    links.set(key, (links.get(key) ?? 0) + 1)
  }
  const remaining = dryRun ? new Map(links) : links
  for (const e of entries.sort((a, b) => a.timestamp - b.timestamp)) {
    const dir = dirname(e.archive)
    const key = inode(e.file)
    const count = remaining.get(key)!
    const age = now - e.timestamp
    const due = only
      ? e.id === only
      : closed(e.sessionId) || age >= 7 * day || (age >= hour && total > 4 * GiB)
    let removed = false
    try {
      // Extra hard links belong to queued/in-flight inputs, not our cache.
      if (
        due &&
        !protectedSnapshots.has(e.id) &&
        !protectedSnapshots.has(dir) &&
        directory(resolve(home), 'snapshots') === root &&
        isCapture(root, dir) &&
        owned(dir) &&
        unchanged(e.archive, e.file, links.get(key)!)
      ) {
        if (!dryRun) unlinkSync(e.archive)
        removed = true
        remaining.set(key, count - 1)
        result.snapshots++
        if (count === 1) {
          result.bytes += e.file.size
          total -= e.file.size
        }
        if (!dryRun) finishDirectory(dir)
      }
    } catch {
      result.skipped++
    }
    if (!removed) commits.add(e.commit)
  }
  if (only) return result
  for (const dir of temporary) {
    try {
      if (
        protectedSnapshots.has(dir) ||
        protectedSnapshots.has(basename(dir)) ||
        directory(resolve(home), 'snapshots') !== root ||
        !isCapture(root, dir) ||
        !owned(dir) ||
        now - stat(dir)!.mtimeMs < day
      )
        continue
      const files = readdirSync(dir).filter((f) => f !== marker)
      if (files.length > 1) continue
      if (files.length === 1) {
        const zip = files[0].replace(/\.partial$/, '')
        const id = zip.slice(0, -4)
        if (!snapshotName.test(zip) || protectedSnapshots.has(id) || stat(join(root, id + '.json'))) continue
        const path = join(dir, files[0])
        const s = stat(path)
        if (!s?.isFile() || s.nlink !== 1 || now - s.mtimeMs < day) continue
        if (!dryRun) unlinkSync(path)
        result.bytes += s.size
      }
      if (!dryRun) finishDirectory(dir)
      result.temporary++
    } catch {
      result.skipped++
    }
  }
  const runtime = directory(resolve(home), 'runtime')
  if (!runtime || protectedSnapshots.size) return result
  const bundles = []
  let bytes = 0
  for (const name of readdirSync(runtime)) {
    if (!/^[a-f0-9]{40}\.zip$/.test(name)) continue
    const path = join(runtime, name)
    const s = stat(path)
    if (!s?.isFile()) continue
    bytes += s.size
    if (s.nlink === 1 && !commits.has(name.slice(0, -4))) bundles.push({ path, s })
  }
  for (const { path, s } of bundles.sort((a, b) => a.s.mtimeMs - b.s.mtimeMs)) {
    const age = now - s.mtimeMs
    if (age < day || (age < 30 * day && bytes <= 2 * GiB)) continue
    try {
      if (directory(resolve(home), 'runtime') !== runtime || !unchanged(path, s, 1)) continue
      if (!dryRun) unlinkSync(path)
      result.runtimes++
      bytes -= s.size
      result.bytes += s.size
    } catch {
      result.skipped++
    }
  }
  return result
}

export function retain(home: string, protectedSnapshots: Set<string>, now: number, dryRun = false) {
  return collect(home, protectedSnapshots, now, dryRun)
}

export function discardSnapshot(home: string, id: string): boolean {
  if (!snapshotName.test(id + '.zip')) return false
  return collect(home, new Set(), Date.now(), false, id).snapshots === 1
}
