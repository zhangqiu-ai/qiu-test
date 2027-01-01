"""Manage QiuTest controller LaunchAgents for the current macOS login."""
from pathlib import Path
import os, json, subprocess, sys, plistlib
base = Path.home()/'.local/share/qiu-test'
cfg = json.loads((base/'config.json').read_text())
repo = Path(cfg['repo'])
user = 'gui/'+str(os.getuid())
for name, cmd in {
    'master':[str(repo/'.venv/bin/twistd'),'-n','-y','buildbot.tac'],
    'bridge':[cfg['node'],str(repo/'controller/bridge.ts')],
    'api':[cfg['node'],str(repo/'controller/api.ts')]
}.items():
    if sys.argv[2:] and name not in sys.argv[2:]: continue
    label = 'local.qiu-test.'+name
    path = Path.home()/'Library/LaunchAgents'/(label+'.plist')
    if sys.argv[1]=='stop':
        subprocess.run(['launchctl','bootout',user+'/'+label],check=True)
        path.unlink()
        continue
    assert sys.argv[1]=='start'
    path.parent.mkdir(exist_ok=True)
    props = dict(Label=label,ProgramArguments=cmd,RunAtLoad=True,KeepAlive=True,ThrottleInterval=12,
        WorkingDirectory=str(base/'master' if name=='master' else repo),Umask=0o077,
        EnvironmentVariables=dict(PATH=str(Path(cfg['node']).parent)+':/usr/bin:/bin:/usr/sbin:/sbin',
            QIUTEST_PYTHON=str(repo/'.venv/bin/python')),
        StandardOutPath=str(base/(name+'.log')),StandardErrorPath=str(base/(name+'.log')))
    if path.exists() and plistlib.loads(path.read_bytes()).get('Label')!=label:
        raise SystemExit('Unrelated LaunchAgent exists')
    path.write_bytes(plistlib.dumps(props))
    subprocess.run(['launchctl','bootstrap',user,str(path)],check=True)
