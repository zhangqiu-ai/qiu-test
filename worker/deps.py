"""Prepare the locked dependency cache only on the non-elevated Windows worker."""
import json, ctypes, hashlib, sys, tempfile, zipfile
from pathlib import Path

def digest(path):
    with path.open('rb') as f:
        return hashlib.file_digest(f,'sha256').hexdigest()

def cache(sha):
    return Path(sys.executable).parent/('deps-'+sha[:16])

def install(sha):
    archive=Path('electron.zip')
    if digest(archive)!=sha: raise ValueError('Dependency archive mismatch')
    base=cache(sha)
    with tempfile.TemporaryDirectory(dir=base.parent) as tmp:
        stage=Path(tmp)/'deps'
        long=Path('\\\\?\\'+str(stage))
        with zipfile.ZipFile(archive) as z: z.extractall(long)
        print('Dependencies extracted',flush=True)
        electron=long/'node_modules/electron'
        with zipfile.ZipFile(long/'runtime.zip') as z: z.extractall(electron/'dist')
        (electron/'path.txt').write_text('electron.exe')
        (long/'runtime.zip').unlink()
        (stage/'bundle').write_text(sha)
        # A cancelled test can leave its cache metadata without a module tree.
        if base.is_dir() and not (base/'node_modules').exists() and (base/'bundle').read_text()==sha:
            base.rename(Path(tmp)/'incomplete')
        stage.rename(base)
    archive.unlink()

if __name__=='__main__':
    if sys.platform!='win32' or ctypes.windll.shell32.IsUserAnAdmin(): sys.exit('Non-elevated Windows only')
    action,sha=sys.argv[1:]
    if action=='check':
        base=cache(sha)
        print('ready' if (base/'node_modules').exists() and (base/'bundle').read_text()==sha else 'missing')
    elif action=='install': install(sha)
    elif action=='source':
        path=Path('source.zip')
        print('ready' if path.exists() and digest(path)==sha else 'missing')

    elif action=='runtime':
        try:
            with zipfile.ZipFile('source.zip') as source, zipfile.ZipFile('runtime.zip') as bundle:
                ready=(json.loads(source.read('manifest.json'))['commit']==
                       json.loads(bundle.read('runtime-manifest.json'))['qiugeCommit'])
        except (OSError,KeyError,ValueError,zipfile.BadZipFile):
            ready=False
        print('ready' if ready else 'missing')
