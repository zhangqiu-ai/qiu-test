"""Stage a private Windows PowerShell / .NET Framework 4.8 FlaUI fixture."""
from hashlib import sha256
from pathlib import Path
from urllib.request import urlopen
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo
import os

os.umask(0o077)
base = Path.home() / '.local/share/qiu-test'
cache = base / 'native-cache'
cache.mkdir(parents=True, exist_ok=True)
scripts = Path(__file__).resolve().parents[1] / 'worker/native'
target = base / 'native.zip'

# System.Management 8.0.0 uses the inbox System.Management assembly on net462+.
packages = [
    ('FlaUI.Core', '5.0.0', 'net48', '191cc65ea82036b77f1872e6d4ebf743d3d120895bba2fa5248d126cd6f568a7'),
    ('FlaUI.UIA3', '5.0.0', 'net48', 'd5d2e083539a04bf6c9053781dfd47332854a76faeb8e9c3c68cc82109f711f2'),
    ('Interop.UIAutomationClient', '10.19041.0', 'net45', '0d2ed17db2cb13a262f0580ab992db87577651c25a9899053df4114b4d9ff3b1'),
]

def verified_package(name, version, checksum):
    key = name.lower()
    pkg = cache / f'{key}.{version}.nupkg'
    if not pkg.exists():
        url = f'https://api.nuget.org/v3-flatcontainer/{key}/{version}/{pkg.name}'
        with urlopen(url, timeout=45) as req:
            data = req.read()
        if sha256(data).hexdigest() != checksum:
            raise RuntimeError(f'Unexpected download for {name}')
        pkg.write_bytes(data)
    if sha256(pkg.read_bytes()).hexdigest() != checksum:
        raise RuntimeError(f'Unexpected cached package for {name}')
    return pkg

pending = target.with_suffix('.part')
with ZipFile(pending, 'w') as bundle:
    for name, version, profile, checksum in packages:
        with ZipFile(verified_package(name, version, checksum)) as pkg:
            dll = f'{name}.dll'
            bundle.writestr(ZipInfo(dll), pkg.read(f'lib/{profile}/{dll}'), compress_type=ZIP_DEFLATED)
    for file in ['check.py', 'fixture.ps1', 'native.ps1']:
        bundle.writestr(ZipInfo(file), (scripts / file).read_bytes(), compress_type=ZIP_DEFLATED)
pending.replace(target)
print(sha256(target.read_bytes()).hexdigest())
