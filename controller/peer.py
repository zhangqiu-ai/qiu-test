"""Keep the LAN peer tied to one Buildbot job, including failed and cancelled runs."""
import json, os, re, subprocess, sys, tempfile, time
from pathlib import Path
from uuid import UUID

os.umask(0o077)
action,job,sha=sys.argv[1:]
if str(UUID(job))!=job or not re.fullmatch('[0-9a-f]{64}',sha):
    raise SystemExit('Invalid job or snapshot')
home=Path.home()/'.local/share/qiu-test'
cfg=json.loads((home/'config.json').read_text())
repo=Path(cfg['repo'])
sys.path.insert(0, str(repo/'deployment'))
from locked_deps import install
out=home/'evidence'/(job+'.lan.json')
out.parent.mkdir(mode=0o700,exist_ok=True)
ready=out.with_suffix('.ready')
stop=out.with_suffix('.stop')

def serve():
    with tempfile.TemporaryDirectory(dir=home) as tmp:
        root=Path(tmp)
        source=root/'source'
        subprocess.run([sys.executable,'-I',repo/'snapshot/restore.py',home/'input'/(job+'.zip'),source,sha],
            check=True,stdout=subprocess.DEVNULL,timeout=120)
        install(source,Path(cfg['node']),lan=True)
        env=dict(HOME=str(Path.home()),TMPDIR=tmp,PATH=str(Path(cfg['node']).parent)+':/usr/bin:/bin')
        with (root/'result').open('w') as log:
            proc=subprocess.Popen([cfg['node'],repo/'worker/lan/mac.ts',job,source],
                env=env,cwd=root,stdout=log,stderr=subprocess.DEVNULL)
            try:
                deadline=time.monotonic()+640
                while proc.poll() is None:
                    if stop.exists() or time.monotonic()>deadline: raise RuntimeError('Aborted')
                    if not ready.exists() and (root/'result').read_text().startswith('READY\n'): ready.touch()
                    time.sleep(.2)
                report=json.loads((root/'result').read_text().splitlines()[-1])
                if proc.returncode: report['ok']=False
                return report
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    try: proc.wait(timeout=4)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait()

if action=='serve':
    try: record=serve()
    except Exception: record=dict(ok=False,stage='supervisor')
    stop.unlink(missing_ok=True)
    ready.unlink(missing_ok=True)
    part=out.with_suffix('.part')
    part.write_text(json.dumps(record))
    part.replace(out)
elif action=='start':
    child=subprocess.Popen([sys.executable,'-I',__file__,'serve',job,sha],start_new_session=True,
        stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    for _ in range(650):
        if ready.exists(): break
        if child.poll() is not None: raise SystemExit('Mac peer unavailable')
        time.sleep(.2)
    else:
        stop.touch()
        raise SystemExit('Mac peer timeout')
elif action=='finish':
    for _ in range(50):
        if out.exists(): break
        time.sleep(.2)
    else:
        stop.touch()
        raise SystemExit('Missing Mac result')
    data=json.loads(out.read_text())
    print(json.dumps(data))
    if not data.get('ok'): raise SystemExit('Mac sync failed')
else: raise SystemExit('Unknown action')
