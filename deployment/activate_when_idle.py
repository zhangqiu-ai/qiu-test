"""One-shot macOS upgrade. Wait for both schedulers to drain; never stop a job."""
import argparse
import fcntl
from http.client import HTTPConnection, HTTPException
import json
import os
from pathlib import Path
import subprocess
from time import monotonic, sleep, time

HOME = Path.home() / '.local/share/qiu-test'
REPO = Path(__file__).resolve().parents[1]
MASTER = HOME / 'master'
GATE = HOME / 'activating'
LABEL = 'gui/' + str(os.getuid()) + '/local.qiu-test.api'


def get(path, port=7422):
    headers = {}
    if port == 7422:
        token = (HOME / 'api.token').read_text().strip()
        if not token:
            raise RuntimeError('Missing API credential')
        headers['Authorization'] = 'Bearer ' + token
    # No proxies or redirects. Never print response data or credentials.
    conn = HTTPConnection('127.0.0.1', port, timeout=3)
    try:
        conn.request('GET', path, headers=headers)
        response = conn.getresponse()
        data = json.load(response)
        if (path == '/manual/current' and response.status == 404
                and data == {'error': 'Unknown endpoint'}):
            return None
        if response.status != 200 or not isinstance(data, dict):
            raise RuntimeError('Unexpected controller response')
        return data
    finally:
        conn.close()


def upgraded():
    data = get('/manual/current')
    if data is None:
        return False
    if data.get('state') not in ('none', 'blocked', 'ready', 'ambiguous'):
        raise RuntimeError('Unrecognized manual discovery response')
    return True


def idle():
    try:
        return confirm_idle()
    except (OSError, HTTPException, ValueError, KeyError, subprocess.TimeoutExpired):
        # A transient status failure cannot authorize activation or strand the upgrade.
        return False


def confirm_idle():
    def busy(job):
        return (job['status'] not in ('PASSED', 'FAILED', 'CANCELLED', 'CLOSED',
                                      'ERROR', 'UNCHECKED', 'ARCHIVED', 'STALE')
                or job.get('cancelRequested'))

    # /jobs lists at most 50 entries. A long-lived manual job can be older.
    if any(busy(job) for job in get('/jobs')['jobs']):
        return False
    for path in (HOME / 'jobs').iterdir():
        if path.suffix == '.json' and busy(json.loads(path.read_text())):
            return False
    for table in ('buildrequests', 'builds'):
        if get('/api/v2/' + table + '?complete=false&limit=1', 8010)[table] != []:
            return False
    # A submitted request can still be preparing a snapshot before a job exists.
    clients = subprocess.run(['/usr/sbin/lsof', '-nP', '-t', '-iTCP:7422', '-sTCP:ESTABLISHED'],
                             capture_output=True, timeout=6)
    return clients.returncode == 1 and not clients.stdout and not clients.stderr


def run(*args):
    subprocess.run(args, cwd=REPO, check=True, timeout=45, capture_output=True)


def activate(deadline):
    if upgraded():
        print('Manual discovery already active; no service changes.', flush=True)
        return
    if (MASTER / 'master.cfg').resolve(strict=True) != REPO / 'controller/master.cfg':
        raise RuntimeError('Unexpected Buildbot checkout')
    print('Waiting for QiuTest and Buildbot to become idle.', flush=True)
    configured = False
    while monotonic() < deadline:
        if not idle():
            sleep(min(15, max(0, deadline - monotonic())))
            continue
        # Only new CLI/MCP writes pause. An earlier writer must drain first.
        # flock serializes activators; a crash leaves at most a 90s client gate.
        if GATE.exists():
            if time() - GATE.stat().st_mtime < 90:
                sleep(2)
                continue
            GATE.unlink()
        GATE.touch(exist_ok=False)
        try:
            sleep(min(15, max(0, deadline - monotonic())))
            if upgraded():
                print('Manual discovery already active.', flush=True)
                return
            if not idle():
                continue
            if monotonic() >= deadline:
                break
            if not configured:
                run(REPO / '.venv/bin/buildbot', 'reconfig', MASTER)
                configured = True
            # Recheck even when reconfig succeeds; never rely on an expiry time.
            if upgraded():
                return
            if not idle() or time() - GATE.stat().st_mtime >= 85:
                continue
            if monotonic() >= deadline:
                break
            run('/bin/launchctl', 'kickstart', '-k', LABEL)
            for _ in range(30):
                try:
                    if upgraded():
                        print('Buildbot reconfigured; manual discovery verified.', flush=True)
                        return
                except (OSError, HTTPException):
                    pass
                sleep(1)
            raise RuntimeError('API verification failed after one restart')
        finally:
            GATE.unlink(missing_ok=True)
    raise TimeoutError('No safe activation window; API not restarted')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--timeout', type=int, default=9 * 3600, help='maximum idle wait, seconds')
    args = parser.parse_args()
    if not 1 <= args.timeout <= 86400:
        parser.error('timeout must be 1..86400 seconds')
    os.umask(0o077)
    with (HOME / 'activation.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit('An activation is already pending')
        activate(monotonic() + args.timeout)


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        raise SystemExit('Activation stopped: ' + type(exc).__name__) from None
