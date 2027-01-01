"""Stage locked Windows dependencies only. No app build or npm scripts on the controller."""
import gzip, hashlib, json, os, shutil, subprocess, zipfile
from pathlib import Path
os.umask(0o077)
home = Path.home()/'.local/share/qiu-test'
project = Path(json.loads((home/'config.json').read_text())['project'])
root = home/'electron'
pkg = root/'pkg'
pkg.mkdir(parents=True, exist_ok=True)
def sha(file):
    with file.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()
lock = sha(project/'package-lock.json')
if not (pkg/'node_modules').exists() or any(not (pkg/f).exists() or sha(pkg/f)!=sha(project/f) for f in ('package.json','package-lock.json')):
    for file in ('package.json','package-lock.json'):
        shutil.copyfile(project/file,pkg/file)
    subprocess.run(['npm','ci','--ignore-scripts','--os=win32','--cpu=x64','--include=optional',
        '--include=dev','--no-audit','--no-fund'],cwd=pkg,check=True)
modules = pkg/'node_modules'
def fetch(name, url, expected):
    target = root/name
    if not target.exists() or sha(target)!=expected:
        part = target.with_suffix('.part')
        subprocess.run(['curl','--proto','=https','--proto-redir','=https','-fsSL','--retry','2','-o',part,url],check=True)
        if sha(part)!=expected: raise ValueError('Digest mismatch: '+name)
        part.replace(target)
    return target
ver = json.loads((modules/'electron/package.json').read_text())['version']
binary = f'electron-v{ver}-win32-x64.zip'
runtime = fetch('electron.zip',f'https://github.com/electron/electron/releases/download/v{ver}/{binary}',
                json.loads((modules/'electron/checksums.json').read_text())[binary])
engines = 'https://binaries.prisma.sh/all_commits/2ba551f319ab1df4bc874a89965d8b3641056773/windows/'
if json.loads((modules/'@prisma/engines-version/package.json').read_text())['prisma']['enginesVersion'] not in engines:
    raise ValueError('Update pinned Windows Prisma engines and their digests')
with zipfile.ZipFile(home/'electron.part','w',zipfile.ZIP_DEFLATED,compresslevel=1) as out:
    out.writestr('lock.sha256',lock)
    out.write(runtime,'runtime.zip',compress_type=zipfile.ZIP_STORED)
    for name, digest, dest in [
        ('query_engine.dll.node.gz','818f03cb354f0d487f89dd82c5c3698ee5efc484d01eeb1153a031f3604091b4','query_engine-windows.dll.node'),
        ('schema-engine.exe.gz','26694ecd43d78ced81a75b488f7b9283693ec06fd2229857c921be46d391bd5d','schema-engine-windows.exe')]:
        out.writestr('node_modules/@prisma/engines/'+dest,gzip.decompress(fetch(name,engines+name,digest).read_bytes()))
    for folder, dirs, files in os.walk(modules):
        dirs[:] = [d for d in dirs if d!='.bin']
        for f in files:
            p=Path(folder)/f
            if not p.is_symlink() and f!='.DS_Store':
                out.write(p,p.relative_to(pkg))
(home/'electron.part').replace(home/'electron.zip')
print('Staged',lock,sha(home/'electron.zip'))
