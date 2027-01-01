"""Stage Git and npm from the official, pinned Windows and npm archives."""
from pathlib import Path
import base64, hashlib, os, tarfile, zipfile
os.umask(0o077)
base=Path.home()/'.local/share/qiu-test'
git=base/'mingit.zip'
npm=base/'npm.tgz'
if hashlib.sha256(git.read_bytes()).hexdigest()!='e9a9cad9be796c049d2bf709aadb728d85615011675b8e0c67548bda66f30d28':
    raise SystemExit('MinGit checksum mismatch')
if hashlib.sha512(npm.read_bytes()).digest()!=base64.b64decode('asazCodkFdz1ReQzukyzS/DD77uGCIqUFeRG3gtaT8b9UR0ne1m9QOBuMgT72ij1rt7TRrOox4A1WzntMWIuEg=='):
    raise SystemExit('npm checksum mismatch')
with zipfile.ZipFile(base/'tools.zip','w',compression=zipfile.ZIP_DEFLATED,compresslevel=2) as bundle:
    bundle.write(git,'mingit.zip',compress_type=zipfile.ZIP_STORED)
    bundle.write(npm,'npm.tgz',compress_type=zipfile.ZIP_STORED)
