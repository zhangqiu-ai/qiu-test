import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'

function isolated(t: TestContext, check: string) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'qt-build-')))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  execFileSync(
    process.env.QIUTEST_PYTHON || 'python3',
    [
      '-IB',
      '-c',
      String.raw`
import os, sys, json, shutil, hashlib
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import build_cache as bc
root = Path.cwd() / 'cache-v1' / 'builds'
node = Path('node.exe').absolute()
runtime = Path('runtime.zip')
node.write_bytes(b'node')
runtime.write_bytes(b'runtime')
a, b, c = [Path.cwd() / 'runs' / ('qt-' + ch * 8) / 's' for ch in 'abc']
for dest in (a,b,c):
    for name in ('package.json','package-lock.json','local_server/prisma/schema.prisma',
                 'prisma.config.ts','scripts/build-electron-test.mjs','scripts/patch-heroui-popover.mjs'):
        path = dest / name
        path.parent.mkdir(exist_ok=True, parents=True)
        path.write_bytes(b'input')
def cache(dest, source='1'*64, commit='2'*40, dependencies='3'*64, mode='test'):
    profile = str(dest.parent / 'profile')
    return bc.BuildCache(root,dest,source,commit,dependencies,str(node),
                         {'HOME':profile,'DATABASE_URL':'file:'+profile+'/empty.db','CI':mode})
client = Path('node_modules/.prisma/client')
build = Path('test-results/electron-build')
def generate(dest):
    for name, required in bc.OUTPUTS.items():
        path = dest / name
        path.mkdir(parents=True)
        for file in required:
            (path/file).write_bytes(b'test')
    (dest/client/'index.js').write_bytes(paths(dest))
    (dest/build/'main.js.map').write_text(str(dest), encoding='utf-8')
def paths(dest):
    return json.dumps([str(dest),str(dest).replace('/',chr(92)),dest.as_uri()]).encode()
generate(a)
first = cache(a)
assert first.key and not cache(b).restore()
entry = root / first.key
${check}`,
      resolve('worker'),
    ],
    { cwd, stdio: ['ignore', 'pipe', 'inherit'], timeout: 15000 },
  )
}

test('Electron and Prisma artifacts are restored into isolated paths without the previous run ID', (t) => {
  isolated(t, `
first.save()
assert int((entry/'size.bytes').read_text()) == sum(x.stat().st_size for x in entry.iterdir())
assert all(b'qt-aaaaaaaa' not in x.read_bytes() for x in entry.iterdir())
(a/client/'index.js').write_bytes(b'changed by previous test')
assert cache(b).restore()
assert (b/client/'index.js').read_bytes() == paths(b)
assert (b/build/'main.js.map').read_text(encoding='utf-8') == str(b)
(b/build/'main.js').write_bytes(b'changed during test')
assert not cache(b).restore()
assert (b/build/'main.js').read_bytes() == b'changed during test'
assert cache(c).restore()
assert (c/build/'main.js').read_bytes() == b'test'
assert (c/client/'index.js').read_bytes() == paths(c)
`)
})

test('input changes, incomplete generation and unsupported paths all force a real build', (t) => {
  isolated(t, `
first.save()
for key in ('source','commit','dependencies','mode'):
    change = {'source':'4'*64,'commit':'5'*40,'dependencies':'6'*64,'mode':'prod'}[key]
    changed = cache(b,**{key:change})
    assert changed.key and changed.key != first.key and not changed.restore()
assert not cache(b,source=None).key
for path in [node, runtime, b/'local_server/prisma/schema.prisma',
             b/'package-lock.json', b/'scripts/build-electron-test.mjs']:
    orig = path.read_bytes()
    path.write_bytes(b'updated')
    assert not cache(b).restore()
    path.write_bytes(orig)
assert cache(b).key == first.key
shutil.rmtree(entry)
(a/build/'unexpected.db').write_bytes(b'never copied')
first.save()
assert not entry.exists()
(a/build/'unexpected.db').unlink()
(a/build/'icon.png').write_bytes(str(a).encode())
first.save()
assert not entry.exists()
(a/build/'icon.png').unlink()
first.save()
assert not entry.exists()
`)
})

test('corruption or a failed second publish never exposes a partial restore', (t) => {
  isolated(t, `
from unittest.mock import patch
first.save()
original = Path.rename
def fail(path,dest):
    if dest == b/build:
        raise OSError('locked')
    return original(path,dest)
with patch.object(Path,'rename',fail):
    assert not cache(b).restore()
assert not (b/build).exists() and not (b/client).exists()
data = entry/'0000.data'
data.write_bytes(b'xxxx')
assert not cache(b).restore()
first.save()
manifest = entry/'manifest.json'
tampered = manifest.read_bytes().replace(b'/main.js"',b'/../x.js"')
assert len(tampered) == manifest.stat().st_size and tampered != manifest.read_bytes()
manifest.write_bytes(tampered)
(entry/'seal.sha256').write_bytes(hashlib.sha256(tampered).hexdigest().encode())
assert not cache(b).restore()
assert not (b/build).exists() and not (b/client).exists()
first.save()
assert cache(b).restore()
`)
})

test('links in cached files, generated output or destination parents are rejected', (t) => {
  isolated(t, `
outside = Path.cwd()/'outside'
outside.mkdir()
external = outside/'private.js'
external.write_bytes(b'test')
os.link(external,a/build/'bad.js')
first.save()
assert not entry.exists()
(a/build/'bad.js').unlink()
first.save()
(b/'test-results').symlink_to(outside,target_is_directory=True)
assert not cache(b).restore()
assert not (outside/'electron-build').exists()
data = entry/'0000.data'
data.unlink()
data.symlink_to(external)
assert not cache(c).restore()
first.save()
assert data.is_symlink() and external.read_bytes()==b'test'
`)
})
