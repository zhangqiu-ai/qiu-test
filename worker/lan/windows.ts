// Node 24, no installed dependencies. Only the snapshot's test FTP fixture is loaded.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { connect as secureConnect, type TLSSocket } from 'node:tls'

export const port = 7444
export const filename = '雙機同步驗證.bin'
export const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
export type Evidence = {
  uploadSha256: string
  downloadSha256: string
  uploadBytes: number
  downloadBytes: number
}

type Packet =
  | { type: 'hello'; job: string }
  | { type: 'open' | 'eof'; id: number }
  | { type: 'passive'; id: number; dataId: number }
  | { type: 'bytes'; id: number; data: string }
  | { type: 'check'; uploadSha256: string }
  | { type: 'modified'; evidence: Evidence }
  | { type: 'verified'; downloadSha256: string }
  | { type: 'done' }

// Multiplex FTP control and passive streams over a single authenticated connection.
// No network-supplied host, port or filesystem path is accepted as a destination.
export class Session {
  wire: TLSSocket
  sockets = new Map<number, Socket>()
  nextData = -1
  constructor(wire: TLSSocket) {
    this.wire = wire
    wire.setNoDelay()
  }
  send(packet: Packet) {
    if (this.wire.writable) this.wire.write(JSON.stringify(packet) + '\n')
  }
  attach(id: number, socket: Socket, controlReplies = false) {
    assert(!this.sockets.has(id))
    this.sockets.set(id, socket)
    socket.setNoDelay()
    const forward = (chunk: Buffer) => this.send({ type: 'bytes', id, data: chunk.toString('base64') })
    if (controlReplies) {
      // Only a 229 reply from our own loopback fixture can open a data connection.
      const replies = createInterface({ input: socket, crlfDelay: Infinity })
      replies.on('line', line => {
        const passive = /^229 Entering Extended Passive Mode \(\|\|\|(\d+)\|\)$/.exec(line)
        if (!passive) return forward(Buffer.from(line + '\r\n'))
        const dataId = this.nextData--
        this.attach(dataId, connect(Number(passive[1]), '127.0.0.1'))
        this.send({ type: 'passive', id, dataId })
      })
      replies.on('error', () => this.wire.destroy())
    } else {
      socket.on('data', forward)
    }
    socket.on('error', () => this.wire.destroy())
    socket.on('close', () => {
      this.sockets.delete(id)
      this.send({ type: 'eof', id })
    })
  }
  async receive(handle: (packet: Packet) => Promise<boolean>) {
    const input = createInterface({ input: this.wire, crlfDelay: Infinity })
    for await (const line of input) {
      assert(line.length < 256 * 1024)
      const message: Packet = JSON.parse(line)
      if (message.type === 'bytes') {
        const socket = this.sockets.get(message.id)
        // FTP clients may close without waiting for the final QUIT response.
        if (socket?.writable) socket.write(Buffer.from(message.data, 'base64'))
      } else if (message.type === 'eof') {
        this.sockets.get(message.id)?.end()
      } else if (await handle(message)) {
        return
      }
    }
    throw new Error('Peer disconnected')
  }
  close() {
    for (const socket of this.sockets.values()) socket.destroy()
    this.wire.destroy()
  }
}

export const progress = { stage: 'setup' }
export async function run(task: (job: string, root: string) => Promise<Evidence>, timeout: number) {
  let root: string | undefined
  let ended = false
  async function finish(evidence?: Evidence) {
    if (ended) return
    ended = true
    if (root) {
      try {
        await rm(root, { recursive: true, force: true, maxRetries: 4 })
      } catch {
        evidence = undefined
        progress.stage = 'cleanup'
      }
    }
    const result = evidence
      ? { ok: true, suite: 'lan', uploaded: 1, downloaded: 1, ...evidence }
      : { ok: false, suite: 'lan', stage: progress.stage }
    process.stdout.write(JSON.stringify(result) + '\n', () => process.exit(evidence ? 0 : 1))
  }
  // Never print errors from TLS, file operations or the app's FTP client.
  for (const event of ['uncaughtException', 'unhandledRejection', 'SIGINT', 'SIGTERM']) {
    process.once(event, () => void finish())
  }
  setTimeout(() => void finish(), timeout)
  try {
    const job = process.argv[2]
    assert(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(job))
    root = await mkdtemp(join(tmpdir(), 'qiutest-lan-'))
    await finish(await task(job, root))
  } catch {
    await finish()
  }
}

async function windows(job: string, root: string) {
  const read = (file: string) => readFileSync(join(dirname(process.execPath), file))
  const { mac } = JSON.parse(read('peer.json').toString('utf8'))
  const { createLocalFtpEndpoint } = await import(new URL('./localFtpEndpoint.ts', import.meta.url).href)
  const endpoint = await createLocalFtpEndpoint(root, {
    replyFor: (_command: string, argument: string) =>
      /[\\:\x00-\x1f]|\.\./.test(argument) ? '550 Invalid path' : undefined,
  })
  progress.stage = 'connect'
  const wire = secureConnect({
    host: mac, port, cert: read('client.pem'), key: read('client.key'),
    ca: read('roots/ca.pem'), minVersion: 'TLSv1.2', rejectUnauthorized: true,
  })
  const session = new Session(wire)
  try {
    await once(wire, 'secureConnect')
    assert.equal(wire.getPeerCertificate().subject.CN, 'controller')
    session.send({ type: 'hello', job })
    progress.stage = 'upload'
    let evidence: Evidence | undefined
    await session.receive(async packet => {
      if (packet.type === 'open') {
        session.attach(packet.id, connect(endpoint.port, '127.0.0.1'), true)
      } else if (packet.type === 'check' && !evidence) {
        progress.stage = 'windows-disk'
        assert.deepEqual(await readdir(root), [filename])
        const file = join(root, filename)
        const upload = await readFile(file)
        assert.equal(sha(upload), packet.uploadSha256)
        await writeFile(file, randomBytes(8193))
        const download = await readFile(file)
        evidence = {
          uploadSha256: sha(upload), uploadBytes: upload.length,
          downloadSha256: sha(download), downloadBytes: download.length,
        }
        session.send({ type: 'modified', evidence })
        progress.stage = 'download'
      } else if (packet.type === 'verified' && evidence) {
        assert.equal(packet.downloadSha256, evidence.downloadSha256)
        assert.equal(sha(await readFile(join(root, filename))), evidence.downloadSha256)
        return true
      } else {
        throw new Error('Unexpected packet')
      }
      return false
    })
    assert(evidence)
    await new Promise<void>(resolve => wire.end(JSON.stringify({ type: 'done' }) + '\n', resolve))
    return evidence
  } finally {
    session.close()
    await endpoint.close()
  }
}

if (import.meta.main) await run(windows, 120_000)
