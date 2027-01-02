"""Hold a validated, isolated Electron window until the controller lease ends."""
from http.client import HTTPSConnection, HTTPException
from ipaddress import IPv4Address
import json
import os
import re
from pathlib import Path
import ssl
import subprocess
import sys
from threading import Thread
from time import monotonic, sleep

MAX_SECONDS = 8 * 3600
TAIL = 512 * 1024


def controller(root):
    address = IPv4Address(json.loads((root/'peer.json').read_text())['mac'])
    if not address.is_private or address.is_loopback:
        raise ValueError('Invalid controller address')
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.load_verify_locations(cafile=root/'roots/ca.pem')
    context.load_cert_chain(root/'client.pem', root/'client.key')

    def pulse(payload):
        # A direct connection ignores HTTP proxy settings. Verify the controller
        # role as well as the CA, server EKU and the IP SAN from enrollment.
        conn = HTTPSConnection(str(address), 7444, context=context, timeout=3)
        try:
            conn.connect()
            subject = conn.sock.getpeercert()['subject']
            if not any(('commonName', 'controller') in entry for entry in subject):
                raise ValueError('Unexpected controller identity')
            conn.request('POST', '/manual', json.dumps(payload).encode(),
                         {'Content-Type': 'application/json', 'Connection': 'close'})
            response = conn.getresponse()
            if response.status != 200:
                raise HTTPException('Manual heartbeat rejected')
            return json.loads(response.read(2049))
        finally:
            conn.close()
    return pulse


def read_window(path):
    window = json.loads(path.read_text(encoding='utf8'))
    if (set(window) != {'pid','version','native','interactive','handleVerified'} or
            type(window['pid']) is not int or window['pid'] <= 0 or
            not isinstance(window['version'], str) or not 1 <= len(window['version']) <= 80 or
            window['native'] != 'FlaUI.UIA3' or window['interactive'] is not True or
            window['handleVerified'] is not True):
        raise ValueError('Missing interactive window verification')
    return window


def supervise(proc, folder, identity, pulse):
    startup = monotonic() + 420
    window = deadline = closing = reason = None
    next_pulse = 0
    while proc.poll() is None:
        now = monotonic()
        if closing is not None:
            if now >= closing:
                raise TimeoutError('Manual shutdown timed out')
        elif (folder/'window-closed').exists():
            reason, closing = 'window-closed', now + 45
        elif window is None:
            if (folder/'ready.json').exists():
                window = read_window(folder/'ready.json')
                hard_limit = now + MAX_SECONDS
                initial_limit = now + 20
                continue
            if now >= startup:
                raise TimeoutError('Manual startup timed out')
        elif deadline is not None and now >= deadline:
            reason = 'expired'
        elif now >= next_pulse:
            try:
                reply = pulse({**identity, **window})
                seconds = reply['remainingSeconds']
                if (reply['action'] not in ('hold', 'stop') or type(seconds) is not int or
                        not 0 <= seconds <= MAX_SECONDS or not isinstance(reply['expiresAt'], str)):
                    raise ValueError('Invalid lease')
            except (HTTPException, OSError, ValueError, KeyError, TypeError) as error:
                # Loss of the controller never grants more time.
                if deadline is None and monotonic() >= initial_limit:
                    raise TimeoutError('Manual heartbeat unavailable') from error
                next_pulse = now + (2 if deadline is None else 8)
            else:
                if deadline is None:
                    print('Manual window verified and acknowledged', flush=True)
                deadline = min(hard_limit, now + seconds)
                next_pulse = now + 8
                if reply.get('updateAvailable') is True and not (folder/'update-available').exists():
                    (folder/'update-available').touch()
                if not seconds:
                    reason = 'expired'
                elif reply['action'] == 'stop':
                    reason = 'stopped'
        if reason and closing is None:
            (folder/'stop').touch()
            closing = monotonic() + 45
        sleep(.25)
    if proc.returncode or deadline is None:
        raise RuntimeError('Manual window failed to start or crashed')
    if not reason and (folder/'window-closed').exists():
        reason = 'window-closed'
    if not reason:
        raise RuntimeError('Unexpected manual exit')
    return dict(manualClosed=True, reason=reason, pid=window['pid'],
                version=window['version'], native=window['native'])


def run_manual(command, dest, home, env, evidence, sanitized, identity):
    root = Path(sys.executable).parent
    pulse = controller(root)
    mode = os.environ.get('QIUTEST_PROFILE_MODE', 'temporary')
    if mode == 'temporary':
        return launch(command, dest, home, env, evidence, sanitized, identity, pulse)

    from profile_store import Profile, verify_rollback, tree_size
    from isolation import extended, remove_tree
    match = re.fullmatch(r'(seed|verify)-([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})', mode)
    base = root/'manual'
    if match:
        phase, session = match.groups()
        env['QIUTEST_REHEARSAL'] = phase
        base = base/('rehearsal-' + session)
    elif mode not in ('persistent', 'recover'):
        raise ValueError('Unknown manual storage mode')
    with Profile(base/'qiuge-helper', identity['commit'], identity['job'], recover=mode=='recover') as store:
        details = store.info()
        if match:
            if (phase == 'verify') != details['resumed']:
                raise RuntimeError('Unexpected rehearsal profile state')
            if phase == 'verify':
                details['rollbackVerified'] = verify_rollback(home)
                if not details['backupCount'] or details['previousCommit'] == identity['commit']:
                    raise RuntimeError('Upgrade rehearsal requires a new commit')
        env['QIUTEST_PROFILE_ROOT'] = str(store.root)

        def verified_pulse(payload):
            if not store.accepted:
                store.accept()
            return pulse(dict(**payload, profile=details))

        code = launch(command, dest, home, env, evidence, sanitized, identity, verified_pulse)
    # Only the separate, uniquely named synthetic dataset is disposable.
    if match and phase == 'verify' and code == 0:
        tree_size(extended(base))
        remove_tree(base)
        print('Rehearsal profile reclaimed', flush=True)
    return code


def launch(command, dest, home, env, evidence, sanitized, identity, pulse):
    folder = home/'manual'
    folder.mkdir()
    env['QIUTEST_MANUAL_DIR'] = str(folder)
    tail = bytearray()

    def drain(pipe):
        while chunk := pipe.read1(65536):
            tail.extend(chunk)
            del tail[:-TAIL]

    with subprocess.Popen(command, cwd=dest, env=env, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as proc:
        reader = Thread(target=drain, args=(proc.stdout,), daemon=True)
        reader.start()
        try:
            result = supervise(proc, folder, identity, pulse)
        except Exception as error:
            print('Manual session failed: '+type(error).__name__, flush=True)
            (folder/'stop').touch()
            try:
                proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                proc.kill()  # The outer Windows Job Object reaps descendants.
            reader.join(timeout=2)
            if os.environ.get('QIUTEST_PROFILE_MODE') in ('persistent', 'recover'):
                # User data and browser activity never go into an uploaded diagnostic.
                evidence.writestr('manual.log', type(error).__name__)
                return 1
            evidence.writestr('playwright.log', sanitized(bytes(tail)))
            log = folder/'electron.log'
            if log.is_file() and not log.is_symlink() and log.stat().st_size <= TAIL:
                evidence.writestr('electron.log', sanitized(log.read_bytes()))
            evidence.writestr('manual.log', sanitized(str(error).encode()))
            return 1
    print('QIUTEST '+json.dumps(result), flush=True)
    return 0
