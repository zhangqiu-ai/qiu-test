// Controller side. Execute Qiuge's reviewed quick sync from the exact job snapshot.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer, type Server } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer as secureServer, type TLSSocket } from 'node:tls'
import { filename, port, progress, run, Session, sha, type Evidence } from './windows.ts'

function testSite(localPath: string, port: number) {
  return {
    id: 'qiutest', groupId: 'group', name: 'Loopback FTP', connectionType: 'ftp',
    host: '127.0.0.1', port, loginType: 'anonymous', username: 'anonymous', password: '',
    remotePath: '/', localPath, proxyMode: 'direct', timezone: 'auto', comment: '',
    options: { encoding: 'utf-8', showHiddenFiles: false, preserveTimestamps: false, useExplicitFtps: false },
    connection: { retryCount: 0, readyTimeoutMs: 10000, secure: false },
    transfer: {
      passiveMode: true, concurrentTransfers: 1, keepAliveSeconds: 15,
      connectTimeoutMs: 10000, useCompression: false,
    },
    ftp: { initialDirectory: '/', transferMode: 'auto' },
    smb: { shareName: '', domain: '', mountPath: '', authMode: 'account' },
    bookmarks: [], stats: { createdAt: '2026-10-11', updatedAt: '2026-10-11', connectCount: 0 },
  }
}

async function loopback(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address === 'object')
  return address.port
}

async function waitForPeer(mac: string, windows: string, read: (file: string) => Buffer) {
  const peer = Promise.withResolvers<TLSSocket>()
  const server = secureServer({
    cert: read('controller.pem'), key: read('controller.key'), ca: read('ca.pem'),
    requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.2',
  }, socket => {
    if (socket.remoteAddress !== windows || socket.getPeerCertificate().subject.CN !== 'win-01') {
      socket.destroy()
      return
    }
    peer.resolve(socket)
  })
  const timer = setTimeout(() => peer.reject(new Error('Timeout')), 600_000)
  server.listen(port, mac)
  try {
    await once(server, 'listening')
    process.stdout.write('READY\n')
    return await peer.promise
  } finally {
    clearTimeout(timer)
    server.close()
  }
}

async function mac(job: string, root: string) {
  const read = (file: string) => readFileSync(join(homedir(), '.local/share/qiu-test', file))
  const config = JSON.parse(read('config.json').toString('utf8'))
  const source = resolve(process.argv[3])
  if (!existsSync(join(source, 'node_modules'))) {
    await symlink(join(config.project, 'node_modules'), join(source, 'node_modules'), 'dir')
  }
  process.chdir(source)
  progress.stage = 'load-handler'
  const require = createRequire(join(source, 'package.json'))
  const harness = require('./tests/fixtures/fileAssistantNativeHarness.cjs')
  const module = harness.load(root)
  await module.fileAssistantHandler.shutdown()
  const handler = new module.FileAssistantHandler()
  handler.initialize()
  progress.stage = 'await-peer'
  const session = new Session(await waitForPeer(config.mac, config.windows, read))
  const listeners = new Set<Server>()
  const hello = Promise.withResolvers<void>()
  const modified = Promise.withResolvers<Evidence>()
  const done = Promise.withResolvers<void>()
  const receive = session.receive(async packet => {
    if (packet.type === 'hello') {
      assert.equal(packet.job, job)
      hello.resolve()
    } else if (packet.type === 'passive') {
      const control = session.sockets.get(packet.id)
      assert(control && packet.dataId < 0)
      const passive = createServer(socket => {
        passive.close()
        listeners.delete(passive)
        session.attach(packet.dataId, socket)
      })
      listeners.add(passive)
      const localPort = await loopback(passive)
      control.write('229 Entering Extended Passive Mode (|||' + localPort + '|)\r\n')
    } else if (packet.type === 'modified') {
      modified.resolve(packet.evidence)
    } else if (packet.type === 'done') {
      done.resolve()
      return true
    } else {
      throw new Error('Unexpected packet')
    }
    return false
  })

  async function exercise() {
    await hello.promise
    let id = 0
    const endpoint = createServer(socket => {
      session.attach(++id, socket)
      session.send({ type: 'open', id })
    })
    listeners.add(endpoint)
    const ftpPort = await loopback(endpoint)
    const sync = async (localPath: string, action: 'upload' | 'download') => {
      const request = {
        site: testSite(localPath, ftpPort), localPath, remotePath: '/', mode: 'incremental',
        direction: action === 'upload' ? 'local-to-remote' : 'remote-to-local',
      }
      progress.stage = action + '-scan'
      const plan = await handler.scanQuickSync(request)
      assert(plan.planId && plan.planDigest && !plan.blocked)
      assert.equal(plan.totalChanges, 1)
      assert.equal(plan.changes.length, 1)
      assert.equal(plan.changes[0].action, action)
      assert.equal(plan.changes[0].relativePath, filename)
      progress.stage = action + '-run'
      const result = await handler.runQuickSync(request, {
        planId: plan.planId, planDigest: plan.planDigest,
      })
      assert(result.ok && result.status === 'completed')
      assert.equal(result.deletedCount, 0)
    }
    const out = join(root, 'out')
    const incoming = join(root, 'in')
    await mkdir(out)
    await mkdir(incoming)
    await writeFile(join(out, filename), randomBytes(4097))
    const upload = await readFile(join(out, filename))
    const uploadSha256 = sha(upload)
    await sync(out, 'upload')
    progress.stage = 'windows-disk'
    session.send({ type: 'check', uploadSha256 })
    const peer = await modified.promise
    assert.equal(peer.uploadSha256, uploadSha256)
    await sync(incoming, 'download')
    progress.stage = 'mac-disk'
    assert.deepEqual(await readdir(incoming), [filename])
    const download = await readFile(join(incoming, filename))
    const downloadSha256 = sha(download)
    assert.notEqual(uploadSha256, downloadSha256)
    const evidence = { uploadSha256, downloadSha256, uploadBytes: upload.length, downloadBytes: download.length }
    assert.deepEqual(peer, evidence)
    session.send({ type: 'verified', downloadSha256 })
    await done.promise
    return evidence
  }
  try {
    const [evidence] = await Promise.all([exercise(), receive])
    return evidence
  } finally {
    for (const server of listeners) server.close()
    session.close()
    await handler.shutdown()
  }
}

await run(mac, 720_000)
