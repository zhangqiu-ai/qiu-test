import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const worker = fileURLToPath(new URL('../worker', import.meta.url))

async function fixture(t: TestContext, code: string) {
  const cwd = await mkdtemp(join(tmpdir(), 'qt-manual-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  execFileSync(process.env.QIUTEST_PYTHON || 'python3', ['-I', '-c', `
from pathlib import Path
import json, sys
sys.path.insert(0, sys.argv[1])
import manual
folder = Path.cwd()
window = dict(pid=1234, version='1.2.3', native='FlaUI.UIA3', interactive=True, handleVerified=True)
identity = dict(job='task', sha256='a'*64, commit='b'*40, sourceDigest='c'*64)
def reply(seconds, action='hold'):
    return dict(action=action, remainingSeconds=seconds, expiresAt='2027-01-01T08:00:00Z')
(folder/'ready.json').write_text(json.dumps(window))
now = 0
def advance(seconds):
    global now
    now += seconds
    assert now < manual.MAX_SECONDS + 60
manual.monotonic = lambda: now
manual.sleep = advance
class Worker:
    returncode = 0
    def poll(self):
        if (folder/'stop').exists() or (folder/'window-closed').exists():
            return self.returncode
proc = Worker()
${code}`, worker], { cwd, stdio: 'pipe', timeout: 15_000 })
}

test('manual worker retries initial contact, extends the lease and expires offline', async t => {
  await fixture(t, `
beats = []
def pulse(payload):
    assert payload == {**identity, **window}
    beats.append(now)
    if now == 2: return reply(10)
    if now == 10: return reply(12)
    raise ConnectionError()
result = manual.supervise(proc, folder, identity, pulse)
assert result == dict(manualClosed=True, reason='expired', pid=1234, version='1.2.3', native='FlaUI.UIA3')
assert beats == [0, 2, 10, 18]
assert 22 <= now < 23
`)
})

test('manual worker accepts stop, zero remaining time, and a user closing the window', async t => {
  await fixture(t, `
for remaining, reason in ((1800,'stopped'), (0,'expired')):
    assert manual.supervise(proc, folder, identity, lambda _: reply(remaining,'stop'))['reason'] == reason
    (folder/'stop').unlink()
def close(_):
    (folder/'window-closed').touch()
    return reply(7200)
assert manual.supervise(proc, folder, identity, close)['reason'] == 'window-closed'
assert not (folder/'stop').exists()
`)
})

test('manual worker rejects unverified UI, missing controller, or uncapped renewal', async t => {
  await fixture(t, `
for invalid in [dict(interactive=False), dict(pid=True), dict(handleVerified=False), dict(job='forged')]:
    (folder/'ready.json').write_text(json.dumps({**window, **invalid}))
    try: manual.supervise(proc, folder, identity, lambda _: reply(0))
    except ValueError: pass
    else: raise AssertionError('Unexpected readiness')
(folder/'ready.json').write_text(json.dumps(window))
try: manual.supervise(proc, folder, identity, lambda _: reply(manual.MAX_SECONDS+1))
except TimeoutError: pass
else: raise AssertionError('Expected startup timeout')
assert 20 <= now <= 22
now = 0
# Simulate every 8s renewal without 32 idle filesystem polls per heartbeat.
# Keep the final quarter-second tick so the lease must still expire on time.
manual.sleep = lambda seconds: advance(8 if now < manual.MAX_SECONDS else seconds)
assert manual.supervise(proc, folder, identity, lambda _: reply(manual.MAX_SECONDS))['reason'] == 'expired'
assert manual.MAX_SECONDS <= now < manual.MAX_SECONDS + 1
`)
})

test('manual worker bounds and sanitizes failure logs, without copying user artifacts', async t => {
  await fixture(t, `
import io, os, zipfile
manual.controller = lambda _: lambda payload: reply(0)
# Use a real child process so a full output pipe would block the test.
command = [sys.executable, '-I', '-c', """
from pathlib import Path
import os
dir = Path(os.environ['QIUTEST_MANUAL_DIR'])
(dir/'electron.log').write_text('private-text')
(dir/'screenshot.png').touch()
(dir/'trace.zip').touch()
print('x'*1024*1024 + 'private-text')
raise SystemExit(1)
"""]
with zipfile.ZipFile(io.BytesIO(),'w') as evidence:
    redact = lambda value: value.decode().replace('private-text', '[hidden]')
    assert manual.run_manual(command, folder, folder, os.environ.copy(), evidence, redact, identity) == 1
    assert sorted(evidence.namelist()) == ['electron.log','manual.log','playwright.log']
    for file in evidence.namelist():
        data = evidence.read(file)
        assert len(data) <= manual.TAIL and b'private-text' not in data
    assert b'[hidden]' in evidence.read('playwright.log')
`)
})

test('manual supervisor delivers one request and returns only verified totals', async (t) => {
  await fixture(
    t,
    `
import hmac
target = 'd' * 64
(folder/'demo-target.json').write_text(json.dumps(target))
demo = manual.DemoBridge(folder, 'session-key')
request = dict(id='11111111-1111-4111-8111-111111111111', target=target, counts={'tasks':10, 'molds':1})
result = dict(id=request['id'], status='done', created={'tasks':8,'molds':1}, existing={'tasks':2,'molds':0})
inbox = folder/'demo-request'
def pulse(payload):
    assert payload['demoTarget'] == target
    if now == 0:
        assert 'demoResult' not in payload
    elif now == 8:
        signature, body = inbox.read_bytes().split(b'\\n')
        assert hmac.digest(b'session-key', body, 'sha256').hex() == signature.decode()
        data = json.loads(body)
        assert data.pop('expires') > 0 and data == request
        inbox.unlink()
        (folder/'demo-result.json').write_text(json.dumps(dict(**result, private='not sent')))
    else:
        assert not inbox.exists()
        assert payload == {**identity, **window, 'demoTarget':target, 'demoResult':result}
        if now >= 24: return reply(240, 'stop')
    return dict(**reply(240), demo=request)
assert manual.supervise(proc, folder, identity, pulse, demo)['reason'] == 'stopped'
assert not inbox.exists()
`,
  )
})

test('reject stale and malformed demo requests, overlapping writes and mismatched reports', async (t) => {
  await fixture(
    t,
    `
import os, uuid
target = 'a' * 64
path = folder/'demo-target.json'
inbox = folder/'demo-request'
path.write_text(json.dumps(target))
os.utime(path, (1, 1))
demo = manual.DemoBridge(folder, 'session-key')
def make(**kwargs):
    return dict(dict(id=str(uuid.uuid4()), target=target, counts={'tasks':2}), **kwargs)
assert demo.report() == {}
demo.dispatch(make())
assert not inbox.exists()
for value in [b'{',b'"plain-text"',b'0'*1025]:
    path.write_bytes(value)
    assert 'demoTarget' not in demo.report()
path.write_text(json.dumps(target))
assert demo.report()['demoTarget'] == target
for req in [make(target='b'*64), make(arbitrary='x'), make(id='invalid'), make(counts={}),
            make(counts={'tasks':True}), make(counts={'tasks':0}), make(counts={'products':21}),
            make(counts={'unexpected':1})]:
    demo.dispatch(req)
    assert not inbox.exists()
req = make()
demo.dispatch(req)
assert inbox.exists()
inbox.unlink()
demo.dispatch(make())
assert not inbox.exists()
(folder/'demo-result.json').write_text(json.dumps(dict(id=req['id'],status='done',
    created={'tasks':1},existing={'tasks':0})))
assert demo.report()['demoResult'] == {'id':req['id'], 'status':'failed'}
demo.dispatch(req)
assert not inbox.exists()
demo.dispatch(make())
assert inbox.exists()
`,
  )
})

test('no demo during lease expiry, stop or an unconfigured launch', async (t) => {
  await fixture(
    t,
    `
import uuid
target = 'a'*64
(folder/'demo-target.json').write_text(json.dumps(target))
for enabled, seconds, action in ((True,120,'hold'), (True,300,'stop'), (False,300,'hold')):
    demo = manual.DemoBridge(folder, 'session-key') if enabled else None
    def pulse(payload):
        assert ('demoTarget' in payload) == enabled
        if now > 0: return reply(0)
        return dict(**reply(seconds,action), demo=dict(id=str(uuid.uuid4()),target=target,counts={'tasks':1}))
    manual.supervise(proc, folder, identity, pulse, demo)
    assert not (folder/'demo-request').exists()
    (folder/'stop').unlink()
    now = 0
`,
  )
})
