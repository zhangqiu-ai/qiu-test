"""Run in the interactive Windows user's context. No inbound listener."""
import os, sys, json, traceback
from pathlib import Path
root = Path(__file__).resolve().parent
os.chdir(root)
sys.stdout = sys.stderr = open('startup.log','a',encoding='utf-8',buffering=1)
try:
    # Twisted 26.10.0 omits this import on Windows CPython 3.12.x.
    from twisted.python import filepath
    if sys.version_info[:2] == (3,12) and not hasattr(filepath,'PureWindowsPath'):
        from pathlib import PureWindowsPath
        filepath.PureWindowsPath = PureWindowsPath
    from twisted.python import log
    from twisted.internet import reactor
    from buildbot_worker.bot import Worker
    from twisted.python.logfile import LogFile
    log.startLogging(LogFile('worker.log','.',rotateLength=1000000,maxRotatedFiles=3))
    (root/'jobs').mkdir(exist_ok=True)
    host = json.loads((root/'peer.json').read_text())['mac']
    os.environ['PATH'] = str(root)+os.pathsep+os.environ['PATH']
    endpoint = f'tls:host={host}:port=9989:trustRoots=roots:certificate=client.pem:privateKey=client.key'
    worker = Worker(None,None,'win-01',(root/'worker.token').read_text().strip(),
                    str(root/'jobs'),20,connection_string=endpoint)
    worker.startService()
    reactor.addSystemEventTrigger('before','shutdown',worker.stopService)
    reactor.run()
except Exception:
    traceback.print_exc()
    raise
