import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'

const script = resolve('deployment/electron.py')
const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'qt-deps-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const home = join(dir, '.local/share/qiu-test')
  const input = join(home, 'input')
  const original = join(home, 'electron.zip')
  const cache = join(home, 'electron-manual')
  for (const folder of [input, join(home, 'jobs'), join(home, 'electron')])
    mkdirSync(folder, { recursive: true })
  writeFileSync(join(home, 'config.json'), JSON.stringify({ node: join(dir, 'node') }))
  const python = (...args: string[]) =>
    execFileSync(process.env.QIUTEST_PYTHON || 'python3', ['-I', ...args], {
      env: { ...process.env, HOME: dir },
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 20_000,
    })
  const create = (version = '1', fault = '') => {
    const id = randomUUID()
    python(
      '-c',
      `
import json,hashlib,sys,zipfile
from pathlib import Path
home,job,session,version,fault=sys.argv[1:]
home=Path(home)
sha=lambda b:hashlib.sha256(b).hexdigest()
contents={'package.json':b'{"name":"fixture"}','package-lock.json':version.encode(),'unused':b'unused'}
if fault=='path': contents['../escape']=b'escape'
commit='b'*40
files=[dict(path=k,size=len(v),sha256=sha(v)) for k,v in contents.items()]
if fault=='member':files[1]['sha256']='a'*64
manifest=json.dumps(dict(version=1,commit=commit,files=files,deleted=[])).encode()
path=home/'input'/(job+'.zip')
with zipfile.ZipFile(path,'w') as out:
    out.writestr('manifest.json',manifest)
    for key,value in contents.items():out.writestr('files/'+key,value)
record=dict(id=job,suite='manual',platform='windows',mode='integration',taskId='manual-'+session,
    sessionId=session,manual=dict(storage='persistent'),status='RUNNING',commit=commit,baseCommit=commit,
    sourceDigest=sha(manifest),sha256=sha(path.read_bytes()))
if fault=='untrusted':record['manual']['storage']='temporary'
if fault=='digest':record['sha256']='c'*64
if fault=='manifest':record['sourceDigest']='d'*64
(home/'jobs'/(job+'.json')).write_text(json.dumps(record))
if not (home/'electron.zip').exists():
    with zipfile.ZipFile(home/'electron.zip','w') as out:out.writestr('lock.sha256',sha(b'1'))
`,
      home,
      id,
      randomUUID(),
      version,
      fault,
    )
    return { id, bundle: join(input, id + '.electron.zip'), sidecar: join(input, id + '.electron.sha256') }
  }
  return { dir, home, original, cache, create, python }
}

test('persistent job links its frozen lock bundle and publishes one digest, including on retry', (t) => {
  const { original, create, python } = fixture(t)
  const job = create()
  for (let i = 0; i < 2; i++) {
    assert.equal(python(script, job.id), sha(original) + '\n')
    assert.equal(statSync(job.bundle).ino, statSync(original).ino)
    assert.equal(readFileSync(job.sidecar, 'utf8'), sha(original))
  }
})

test('untrusted or malformed snapshots and linked destinations never publish inputs', (t) => {
  const { original, create, python } = fixture(t)
  assert.throws(() => python(script, '../job'))
  for (const fault of ['untrusted', 'path', 'digest', 'manifest', 'member']) {
    const job = create('1', fault)
    assert.throws(() => python(script, job.id))
    assert(!existsSync(job.bundle))
    assert(!existsSync(job.sidecar))
  }
  const job = create()
  symlinkSync(original, job.sidecar)
  const before = sha(original)
  assert.throws(() => python(script, job.id))
  assert(!existsSync(job.bundle))
  assert.equal(sha(original), before)
})

test('changed locks stage only manifests, rotate one alternate and keep earlier links intact', (t) => {
  const { dir, home, original, cache, create, python } = fixture(t)
  const npm = join(dir, 'npm')
  writeFileSync(
    npm,
    `#!/bin/sh
set -eu
test "$1" = ci
test "$2" = --ignore-scripts
test "$3" = --os=win32
test "$4" = --cpu=x64
test -f package.json
test ! -e unused
test "$(ls | wc -l)" -eq 2
mkdir -p node_modules/electron node_modules/@prisma/engines-version
echo '{"version":"1.0.0"}' > node_modules/electron/package.json
cp "$0.checksums" node_modules/electron/checksums.json
cp "$0.engines" node_modules/@prisma/engines-version/package.json
cp package-lock.json node_modules/installed
echo installed >> "$0.calls"
echo 'mock npm output'
`,
    { mode: 0o700 },
  )
  const stage = (id: string) =>
    python(
      '-c',
      `
import sys,runpy,gzip,json,hashlib
from pathlib import Path
d=runpy.run_path(sys.argv[1])
home=Path(sys.argv[2])
root=home/'electron'
runtime=root/'electron.zip'
runtime.write_bytes(b'electron')
npm=Path(sys.argv[3])
npm.with_suffix('.checksums').write_text(json.dumps({'electron-v1.0.0-win32-x64.zip':d['sha'](runtime)}))
npm.with_suffix('.engines').write_text(json.dumps({'prisma':{'enginesVersion':d['ENGINE']}}))
for i,(name,_,dest) in enumerate(d['ENGINES']):
    (root/name).write_bytes(gzip.compress(name.encode()))
    d['ENGINES'][i]=(name,d['sha'](root/name),dest)
print(d['prepare'](home,sys.argv[4]))
`,
      script,
      home,
      npm,
      id,
    )
  const a = create('2')
  const before = sha(original)
  const out = stage(a.id)
  assert.equal(out, sha(a.bundle) + '\n')
  const b = create('2')
  assert.equal(stage(b.id), out)
  assert.equal(statSync(a.bundle).ino, statSync(b.bundle).ino)
  const c = create('3')
  assert.notEqual(stage(c.id), out)
  assert.equal(sha(a.bundle) + '\n', out)
  assert.equal(readFileSync(npm + '.calls', 'utf8'), 'installed\ninstalled\n')
  assert.equal(sha(original), before)
  assert.deepEqual(readdirSync(cache).sort(), ['.lock', 'bundle.zip'])
  const broken = create('4')
  writeFileSync(npm, '#!/bin/sh\nexit 1\n')
  assert.throws(() => stage(broken.id))
  assert(!existsSync(broken.bundle))
  assert(!existsSync(broken.sidecar))
  assert.deepEqual(readdirSync(cache).sort(), ['.lock', 'bundle.zip'])
  assert.equal(sha(join(cache, 'bundle.zip')), sha(c.bundle))
})
