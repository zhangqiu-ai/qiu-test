"""Run one registered test and emit only structured evidence."""
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tempfile
from contextlib import nullcontext

sys.path.insert(0, str(Path(__file__).resolve().parent))
actual = {'win32': 'windows', 'darwin': 'macos'}.get(sys.platform)
workspace = None
if actual == 'windows' and len(sys.argv) == 11 and sys.argv[-2] == '--inner':
    if sys.stdin.buffer.read(1) != b'1':
        sys.exit('Windows supervisor missing')
    workspace = Path(sys.argv[-1])
    del sys.argv[-2:]
    for key in ('TEMP', 'TMP', 'TMPDIR'):
        os.environ[key] = str(workspace)
target, node, suite, sha, browser_sha, job, native_sha, electron_sha = sys.argv[1:]
if target != actual or suite not in (('probe','shortcuts','browser','native','electron','manual','lan') if actual=='windows' else ('probe','shortcuts','browser')):
    sys.exit('Wrong platform or suite')
if actual == 'windows' and not workspace:
    from isolation import supervise
    sys.exit(supervise(job, electron_sha if suite == 'electron' else None))

node = shutil.which(node)
if not node: sys.exit('Node not installed')
report = dict(platform=actual,system=platform.platform(),arch=platform.machine(),
              python=platform.python_version(),node=subprocess.check_output([node,'-v'],text=True).strip(),
              freeGiB=shutil.disk_usage('.').free//1024**3,suite=suite)
if actual == 'windows':
    import ctypes
    report['elevated'] = bool(ctypes.windll.shell32.IsUserAnAdmin())
    report['session'] = os.getenv('SESSIONNAME','unknown')
    from tools import activate
    report.update(activate(node))
print('QIUTEST '+json.dumps(report),flush=True)
if suite == 'probe':
    sys.exit(0)
if report.get('elevated'):
    sys.exit('Refusing project execution with administrator privileges')
if not report['node'].startswith('v24.'):
    sys.exit('Node 24 required')
from restore import digest, restore
if suite == 'browser':
    from browser_check import check
    sys.exit(check(node,browser_sha,workspace or Path.cwd(),job))
if suite == 'native':
    from desktop import check
    sys.exit(check(node,job,native_sha,workspace))
# On Windows the supervisor removes the whole tree after reaping the Job.
with (nullcontext(workspace) if workspace else tempfile.TemporaryDirectory(dir=Path.cwd())) as tmp:
    dest = Path(tmp)/'s'
    restore_dest = dest
    if workspace:
        from isolation import extended
        restore_dest = extended(dest)
    try:
        meta = restore('source.zip', restore_dest, sha)
    finally:
        if not workspace: Path('source.zip').unlink(missing_ok=True)
    proof = dest/'tests/shortcutAccelerator.test.ts'
    if proof.is_file():
        with proof.open('rb') as source:
            meta['sourceProof'] = digest(source)
    print('QIUTEST '+json.dumps(dict(**meta,sha256=sha)),flush=True)
    if suite in ('electron','manual'):
        from desktop import check
        manual = None
        if suite=='manual':
            manual = dict(job=job,sha256=sha,commit=meta['commit'],sourceDigest=meta['sourceDigest'])
        sys.exit(check(node,job,native_sha,workspace,dest,electron_sha,meta['commit'],manual,meta['sourceDigest']))
    if suite=='lan':
        shutil.copyfile(dest/'tests/fixtures/localFtpEndpoint.ts',dest/'localFtpEndpoint.ts')
        shutil.copyfile('windows.ts',dest/'windows.ts')
        result=subprocess.run([node,'windows.ts',job],cwd=dest,capture_output=True,encoding='utf8',
            env={k:os.environ[k] for k in ('SystemRoot','TEMP','TMP','WINDIR') if k in os.environ},timeout=150)
        evidence=json.loads(result.stdout.strip().splitlines()[-1])
        print('QIUTEST '+json.dumps(evidence),flush=True)
        sys.exit(0 if result.returncode==0 and evidence.get('ok') else 1)
    # No inherited developer credentials or arbitrary scripts. Limit reads to this isolated snapshot.
    env = {key:os.environ[key] for key in ('SystemRoot','SYSTEMROOT','TEMP','TMP','TMPDIR','WINDIR') if key in os.environ}
    result = subprocess.run([node,'--permission',f'--allow-fs-read={dest.resolve()}',
        '--test','--test-isolation=none','--test-reporter=tap','tests/shortcutAccelerator.test.ts'],
        env=env,cwd=dest,capture_output=True,encoding='utf8',errors='replace',timeout=120)
    counts = {k:int(n) for k,n in re.findall(r'^# (tests|pass|fail|cancelled|skipped|todo) (\d+)',result.stdout,re.M)}
    print('QIUTEST '+json.dumps(dict(exitCode=result.returncode,counts=counts,
        failedCases=re.findall(r'^not ok (\d+)',result.stdout,re.M)[:20],
        errors=re.findall(r'\bERR_[A-Z_]+\b',result.stderr+result.stdout)[:10])))
    if result.returncode or counts.get('pass',0)<5 or counts.get('tests')!=counts.get('pass'):
        sys.exit('Shortcut suite failed, incomplete or skipped')
