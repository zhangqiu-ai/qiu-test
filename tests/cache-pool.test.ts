import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const worker = fileURLToPath(new URL('../worker', import.meta.url))
const setup = `
import os, sys, tempfile, subprocess
from pathlib import Path
from types import SimpleNamespace
sys.path.insert(0,sys.argv[1])
import cache_pool as pool
tmp=tempfile.TemporaryDirectory()
root=Path(tmp.name)/'cache-v1'
root.mkdir()
pool.sys=SimpleNamespace(executable=str(root.parent/'python.exe'))
pool.shutil.disk_usage=lambda _: SimpleNamespace(free=100*pool.GIB)
def slot(kind, n, size=100):
    path=root/kind/f'{n:064x}'
    path.mkdir(parents=True)
    (path/'size.bytes').write_text(str(size))
    os.utime(path,(n,n))
    return path
`

function exercise(code: string) {
  execFileSync(process.env.QIUTEST_PYTHON || 'python3', ['-I', '-B', '-c', setup + code, worker])
}

test('derived cache enforces per-kind limits, total budget and free disk without touching foreign data', () => {
  exercise(`
for n in range(1,8):
    slot('deps',n)
    slot('builds',n+10)
foreign=root/'deps'/'unrelated'
foreign.mkdir()
stage=root/'builds'/('.stage-'+'a'*32)
stage.mkdir()
assert pool.prune(root)==dict(bytes=800,deps=3,builds=5,evicted=7)
assert not stage.exists() and (root/'deps'/f'{5:064x}').exists()
pool.BUDGET=250
assert pool.prune(root)==dict(bytes=200,deps=0,builds=2,evicted=6)
assert (root/'builds'/f'{17:064x}').exists()
pool.shutil.disk_usage=lambda _: SimpleNamespace(free=pool.KEEP_FREE-1)
assert pool.prune(root)['bytes']==0 and foreign.is_dir()
`)
})

test('contention bypasses reuse, lease unwinds on failure and live processes cannot return a tree', () => {
  exercise(`
sys.modules['msvcrt']=SimpleNamespace(LK_NBLCK=1,locking=lambda *_:None)
status={}
try:
    with pool.lease(True,status) as active:
        assert active==root and os.environ['QIUTEST_DERIVED_CACHE']==str(root)
        pool.give_back(active,root,'a'*64,{'activeProcesses':1})
        raise RuntimeError('interrupted')
except RuntimeError: pass
assert 'QIUTEST_DERIVED_CACHE' not in os.environ and status['cacheAfter']['bytes']==0
def busy(*_): raise OSError()
sys.modules['msvcrt'].locking=busy
entry=slot('deps',1,20*pool.GIB)
with pool.lease(True,status) as active:
    assert active is None and entry.exists() and status['cacheBypass']=='OSError'
`)
})
