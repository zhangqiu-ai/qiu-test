"""Manage only the pinned tools within this worker's private directory."""
from pathlib import Path
import hashlib, os, sys, subprocess, tarfile, tempfile, zipfile

root=Path(sys.executable).parent/'tools-2.56.1.2-11.11.1'
def install(sha):
    archive=Path('tools.zip')
    if hashlib.sha256(archive.read_bytes()).hexdigest()!=sha:
        raise RuntimeError('Unexpected tools bundle')
    with tempfile.TemporaryDirectory(dir=root.parent) as temp:
        stage=Path(temp)/'tools'
        with zipfile.ZipFile(archive) as z: z.extractall(temp)
        with zipfile.ZipFile(Path(temp)/'mingit.zip') as z: z.extractall(stage/'git')
        with tarfile.open(Path(temp)/'npm.tgz') as t: t.extractall(stage/'npm',filter='data')
        stage.rename(root)
    archive.unlink()

def activate(node):
    gitdir=root/'git/cmd'
    npm=root/'npm/package/bin'
    os.environ['PATH']=os.pathsep.join([str(gitdir),str(npm),os.environ['PATH']])
    git=subprocess.check_output([str(gitdir/'git.exe'),'--version'],text=True,timeout=15).strip()
    version=subprocess.check_output([node,str(npm/'npm-cli.js'),'--version'],text=True,timeout=15).strip()
    if not git.startswith('git version 2.56.1') or version!='11.11.1':
        raise RuntimeError('Unexpected tool versions')
    return dict(git=git,npm=version)
if __name__=='__main__':
    if sys.platform!='win32': raise SystemExit('Windows only')
    if sys.argv[1]=='check':
        print('ready' if root.exists() else 'missing')
    elif sys.argv[1]=='install':
        install(sys.argv[2])
