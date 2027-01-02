import { test, type TestContext } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

async function fixture(t: TestContext, code: string) {
  const cwd = await mkdtemp(join(tmpdir(), 'qt-template-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  execFileSync(
    process.env.QIUTEST_PYTHON || 'python3',
    ['-I', '-B', '-c', `
import io, os, sys, zipfile
from pathlib import Path
sys.path.insert(0,sys.argv[1])
import deps
root = Path.cwd()
cache = root/'templates'
def workspace(name):
    dest = root/name/'s'
    dest.mkdir(parents=True)
    (dest/'package-lock.json').write_bytes(b'lock')
    return dest
a, b, c = map(workspace, 'abc')
runtime = io.BytesIO()
with zipfile.ZipFile(runtime, 'w') as z:
    z.writestr('electron.exe', b'runtime')
    z.writestr('locales/zh-CN.pak', b'pack')
with zipfile.ZipFile('electron.zip', 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr('lock.sha256', deps.digest(a/'package-lock.json'))
    z.writestr('runtime.zip', runtime.getvalue())
    z.writestr('node_modules/electron/index.js', b'base')
    z.writestr('node_modules/@heroui/popover/index.js', b'original')
    z.writestr('node_modules/example/zero', b'')
sha = deps.digest(Path('electron.zip'))
deps.CACHE = root / 'verified-electron.zip'
deps.install(sha)
slot = cache/sha
template = slot/'node_modules'
assert not deps.extract_dependencies(sha, a, cache)['hit']
modules = a/'node_modules'
${code}`, resolve('worker')],
    { cwd, stdio: 'pipe', timeout: 15000 },
  )
}

test('exclusive directory transfer scrubs generated and altered files before a verified hit', async (t) => {
  await fixture(t, `
assert not template.exists()
(modules/'@heroui/popover/index.js').write_bytes(b'patched')
(modules/'electron/dist/locales/zh-CN.pak').unlink()
for name in ['.vite/cache', '.prisma/client', '.cache/dir']:
    folder = modules/name
    folder.mkdir(parents=True)
    (folder/'data').write_bytes(b'private')
result = deps.return_dependencies(a, cache, sha)
assert result['returned'] and not modules.exists(), result
assert (template/'@heroui/popover/index.js').read_bytes()==b'original'
assert not any(x.name.startswith('.') for x in template.iterdir())
assert int((slot/'size.bytes').read_text()) >= sum(p.stat().st_size for p in template.rglob('*') if p.is_file())
for name, value in [('electron/dist/electron.exe', b'mutated'), ('electron/index.js', b'evil')]:
    p = template/name
    s = p.stat()
    p.write_bytes(value)
    os.utime(p, ns=(s.st_atime_ns, s.st_mtime_ns))
(template/'example/zero').unlink()
(template/'extra').write_text('unexpected')
hit = deps.extract_dependencies(sha,b,cache)
assert hit['hit'] and hit['repaired']==3 and not template.exists(), hit
assert (b/'node_modules/electron/index.js').read_bytes()==b'base'
assert (b/'node_modules/electron/dist/electron.exe').read_bytes()==b'runtime'
assert (b/'node_modules/example/zero').stat().st_size==0
assert not (b/'node_modules/extra').exists()
assert (b/'node_modules/electron/index.js').stat().st_nlink==1
assert deps.return_dependencies(b,cache,sha)['returned']
assert deps.extract_dependencies(sha,c,cache)['hit']
assert not (b/'node_modules').exists()
`)
})

test('a missing or occupied slot cannot overwrite another job or adopt an unrelated tree', async (t) => {
  await fixture(t, `
assert not deps.return_dependencies(b,cache,sha)['returned']
assert not deps.extract_dependencies(sha,b,cache)['hit']
assert deps.return_dependencies(a,cache,sha)['returned']
assert not deps.return_dependencies(b,cache,sha)['returned']
assert (b/'node_modules').exists()
(c/'package-lock.json').write_text('different')
try: deps.extract_dependencies(sha,c,cache)
except ValueError: pass
else: raise AssertionError('accepted mismatched lockfile')
assert template.exists() and not (c/'node_modules').exists()
`)
})

test('return rejects symlinks, extra hardlinks and modified archives without writing through them', async (t) => {
  await fixture(t, `
foreign = root/'foreign'
foreign.write_bytes(b'keep')
p = modules/'electron/index.js'
for make in (os.symlink, os.link):
    p.unlink()
    make(foreign,p)
    assert not deps.return_dependencies(a,cache,sha)['returned']
    assert foreign.read_bytes()==b'keep'
p.unlink()
p.write_bytes(b'base')
deps.CACHE.chmod(0o600)
deps.CACHE.write_bytes(b'corrupt')
deps.CACHE.chmod(0o400)
assert not deps.return_dependencies(a,cache,sha)['returned']
try: deps.extract_dependencies(sha,b,cache)
except ValueError: pass
else: raise AssertionError('accepted a changed archive')
`)
})
