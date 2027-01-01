import { readFileSync } from 'node:fs'
import { createServer } from 'node:tls'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'

const read = (file: string) => readFileSync(join(homedir(), '.local/share/qiu-test', file))
const config = JSON.parse(read('config.json').toString())
const bridge = createServer(
  {
    key: read('controller.key'),
    cert: read('controller.pem'),
    ca: read('ca.pem'),
    minVersion: 'TLSv1.2',
    requestCert: true,
    rejectUnauthorized: true,
  },
  (client) => {
    if (client.remoteAddress !== config.windows || client.getPeerCertificate().subject.CN !== 'win-01') {
      client.destroy()
      return
    }
    const upstream = connect(9988, '127.0.0.1')
    const close = () => {
      upstream.destroy()
      client.destroy()
    }
    for (const socket of [client, upstream]) {
      socket.on('error', close).on('close', close)
      socket.setKeepAlive(true, 15000)
    }
    client.pipe(upstream).pipe(client)
  },
)
bridge.listen(9989, config.mac)
