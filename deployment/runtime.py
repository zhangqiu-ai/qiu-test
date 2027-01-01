"""Prepare the official Windows runtime for one source commit outside the source tree."""
from pathlib import Path
import hashlib, json, os, subprocess, sys, zipfile, re, tempfile
sys.path.insert(0, str(Path(__file__).resolve().parent))
from locked_deps import install
os.umask(0o077)
base=Path.home()/'.local/share/qiu-test'
config=json.loads((base/'config.json').read_text())
project=Path(config['project'])
node=Path(config['node'])
path=str(node.parent)+':/usr/bin:/bin'
if len(sys.argv)>1:
    job=sys.argv[1]
    if not re.fullmatch('[0-9a-f-]{36}',job): raise ValueError('Invalid job')
    with zipfile.ZipFile(base/'input'/(job+'.zip')) as z:
        commit=json.loads(z.read('manifest.json'))['commit']
else:
    commit=subprocess.check_output(['git','rev-parse','HEAD'],cwd=project,env={'PATH':path},text=True).strip()
if not re.fullmatch('[0-9a-f]{40}',commit): raise ValueError('Invalid snapshot revision')
cache=base/'runtime'
cache.mkdir(exist_ok=True)
archive=cache/(commit+'.zip')

def prepare(stage):
    # A temporary local clone borrows only Git objects. The registered checkout's
    # files, index, hooks and installed modules never enter this job.
    root=stage/'checkout'
    env=dict(PATH=path,HOME=str(stage),TMPDIR=str(stage),GIT_CONFIG_NOSYSTEM='1',GIT_TERMINAL_PROMPT='0')
    def git(*args):
        subprocess.run(['git','-c','core.hooksPath=/dev/null',*args],env=env,cwd=stage,check=True,timeout=90)
    git('clone','--quiet','--shared','--no-checkout','--',str(project),str(root))
    git('-C',str(root),'sparse-checkout','set','--cone','config','scripts','shared/codex','third_party/codex')
    git('-C',str(root),'checkout','--quiet','--detach',commit)
    install(root,node)
    bundle=stage/'bundle'
    pin=json.loads((root/'config/codex-runtime.json').read_text())['officialArchive']
    url=pin['url']
    if not url.startswith('https://github.com/openai/codex/releases/download/') or not url.endswith('.tar.gz'):
        raise ValueError('Expected official Windows release')
    tar=cache/url.split('/')[-1]
    if not tar.exists():
        part=stage/'official.partial'
        subprocess.run(['curl','--proto','=https','--proto-redir','=https','--retry','2','-fsSL','--max-time','240','-o',part,url],env=env,check=True)
        with part.open('rb') as stream:
            if hashlib.file_digest(stream,'sha256').hexdigest()!=pin['sha256']:
                raise ValueError('Official runtime digest mismatch')
        part.replace(tar)
    subprocess.run([config['node'],'--input-type=module','-e',"""
import {prepareCodexRuntime} from './scripts/prepare-codex-runtime.mjs'
const [,directory,cacheDirectory,qiugeCommit]=process.argv
await prepareCodexRuntime({platform:'win32',arch:'x64',directory,cacheDirectory,qiugeCommit})
""",bundle,cache,commit],cwd=root,env=env,check=True,timeout=300)
    with zipfile.ZipFile(stage/'runtime.part','w',zipfile.ZIP_DEFLATED,compresslevel=1) as out:
        for f in bundle.rglob('*'):
            if f.is_file(): out.write(f,f.relative_to(bundle))
    (stage/'runtime.part').replace(archive)

if not archive.is_file():
    with tempfile.TemporaryDirectory(dir=cache,prefix='prepare-') as tmp:
        prepare(Path(tmp))
if len(sys.argv)>1:
    target=base/'input'/(job+'.runtime.zip')
    if not target.exists(): os.link(archive,target)
print('Official runtime prepared for',commit)
