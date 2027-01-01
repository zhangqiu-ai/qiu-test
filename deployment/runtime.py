"""Prepare the official Windows runtime for one source commit outside the source tree."""
from pathlib import Path
import hashlib, json, os, subprocess, sys, zipfile, re
os.umask(0o077)
base=Path.home()/'.local/share/qiu-test'
config=json.loads((base/'config.json').read_text())
project=Path(config['project'])
head=subprocess.check_output(['git','rev-parse','HEAD'],cwd=project,text=True).strip()
if len(sys.argv)>1:
    job=sys.argv[1]
    if not re.fullmatch('[0-9a-f-]{36}',job): raise ValueError('Invalid job')
    with zipfile.ZipFile(base/'input'/(job+'.zip')) as z:
        commit=json.loads(z.read('manifest.json'))['commit']
else: commit=head
if not re.fullmatch('[0-9a-f]{40}',commit): raise ValueError('Invalid snapshot revision')
cache=base/'runtime'
cache.mkdir(exist_ok=True)
archive=cache/(commit+'.zip')
if not archive.exists():
    if head!=commit: raise ValueError('Missing official runtime for historical snapshot')
    pin=json.loads((project/'config/codex-runtime.json').read_text())['officialArchive']
    url=pin['url']
    if not url.startswith('https://github.com/openai/codex/releases/download/') or not url.endswith('.tar.gz'):
        raise ValueError('Expected official Windows release')
    tar=cache/url.split('/')[-1]
    if not tar.exists():
        part=tar.with_suffix('.partial')
        subprocess.run(['curl','--proto','=https','--proto-redir','=https','--retry','2','-fsSL','--max-time','240','-o',part,url],check=True)
        with part.open('rb') as stream:
            if hashlib.file_digest(stream,'sha256').hexdigest()!=pin['sha256']:
                raise ValueError('Official runtime digest mismatch')
        part.replace(tar)
    subprocess.run([config['node'],'--input-type=module','-e',"""
import {prepareCodexRuntime} from './scripts/prepare-codex-runtime.mjs'
const [,directory,cacheDirectory,qiugeCommit]=process.argv
await prepareCodexRuntime({platform:'win32',arch:'x64',directory,cacheDirectory,qiugeCommit})
""",cache/'win32',cache,commit],cwd=project,check=True,timeout=300)
    with zipfile.ZipFile(archive.with_suffix('.part'),'w',zipfile.ZIP_DEFLATED,compresslevel=1) as out:
        for f in (cache/'win32').rglob('*'):
            if f.is_file(): out.write(f,f.relative_to(cache/'win32'))
    archive.with_suffix('.part').replace(archive)
if len(sys.argv)>1:
    target=base/'input'/(job+'.runtime.zip')
    if not target.exists(): os.link(archive,target)
print('Official runtime prepared for',commit)
