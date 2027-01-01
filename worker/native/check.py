"""Run a bounded background UIA test or inspect only the supplied Electron window."""
import argparse
import ctypes
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parent

def session_info():
    session = ctypes.c_uint32()
    if not ctypes.windll.kernel32.ProcessIdToSessionId(os.getpid(), ctypes.byref(session)):
        raise RuntimeError('No session')
    wts = ctypes.WinDLL('wtsapi32')
    buf, size = ctypes.c_void_p(), ctypes.c_uint32()
    state = locked = None
    # WTSINFOEXW, level 1. Its union starts on an 8-byte boundary on x64.
    if wts.WTSQuerySessionInformationW(None, session.value, 25, ctypes.byref(buf), ctypes.byref(size)):
        try:
            if size.value >= 20:
                fields = (ctypes.c_int32 * 5).from_address(buf.value)
                if fields[0] == 1 and fields[2] == session.value:
                    state = fields[3]
                    if fields[4] in (0, 1):
                        locked = fields[4] == 0
        finally:
            wts.WTSFreeMemory(buf)
    user = ctypes.windll.user32
    user.OpenInputDesktop.restype = ctypes.c_void_p
    desk = user.OpenInputDesktop(0, False, 1)  # DESKTOP_READOBJECTS, never switch desktops
    if desk:
        user.CloseDesktop(ctypes.c_void_p(desk))
    return dict(sessionId=session.value, wtsState=state, locked=locked,
                inputDesktopReadable=bool(desk), interactive=state == 0 and locked is False and bool(desk))

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--electron-pid', type=int)
    parser.add_argument('--electron-exe', type=Path)
    args = parser.parse_args()
    result = dict(native='FlaUI.UIA3', passed=False, physicalInput=False,
                  mode='fixture' if args.electron_pid is None else 'electron-readonly')
    fixture = None
    stage = 'preflight'
    try:
        if sys.platform != 'win32' or ctypes.sizeof(ctypes.c_void_p) != 8:
            raise RuntimeError('Windows x64 required')
        if ctypes.windll.shell32.IsUserAnAdmin():
            raise RuntimeError('Requires a non-elevated worker')
        result.update(session_info())
        if not result['sessionId']:
            raise RuntimeError('Session 0 unsupported')
        if (args.electron_pid is None) != (args.electron_exe is None):
            raise ValueError('Supply both Electron arguments')
        ps = Path(os.environ['SystemRoot']) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
        env = {k:v for k,v in os.environ.items() if k.upper() in {
            'SYSTEMROOT','SYSTEMDRIVE','WINDIR','COMSPEC','PATHEXT','LOCALAPPDATA','USERPROFILE',
            'PROGRAMDATA','PROGRAMFILES','PROGRAMFILES(X86)','PROGRAMW6432','APPDATA','TEMP','TMP'}}
        env['PATH'] = os.pathsep.join([str(ps.parent), str(ps.parents[2]), str(Path(os.environ['SystemRoot']))])
        def command(file, apartment):
            return [str(ps), '-NoLogo', '-NoProfile', '-NonInteractive', apartment,
                    '-Command', (ROOT / file).read_text(encoding='ascii')]
        with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
            handle, done = Path(tmp)/'window', Path(tmp)/'done'
            env.update(QIU_NATIVE_ROOT=str(ROOT), QIU_NATIVE_MODE=result['mode'])
            try:
                if args.electron_pid is None:
                    stage = 'fixture-start'
                    env.update(QIU_FIXTURE_HANDLE=str(handle), QIU_FIXTURE_DONE=str(done))
                    fixture = subprocess.Popen(command('fixture.ps1','-STA'), cwd=tmp, env=env,
                        creationflags=subprocess.CREATE_NO_WINDOW, stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    deadline = time.monotonic() + 15
                    while not handle.is_file() or not handle.stat().st_size:
                        if fixture.poll() is not None or time.monotonic() >= deadline:
                            raise RuntimeError('Fixture unavailable')
                        time.sleep(.1)
                    env.update(QIU_TARGET_HWND=str(int(handle.read_text(encoding='utf-8-sig'))),
                               QIU_TARGET_PID=str(fixture.pid), QIU_TARGET_EXE=str(ps))
                else:
                    if args.electron_pid <= 0 or args.electron_exe.name.lower() != 'electron.exe':
                        raise RuntimeError('Expected an Electron process')
                    env.update(QIU_TARGET_PID=str(args.electron_pid), QIU_TARGET_EXE=str(args.electron_exe.resolve(strict=True)))
                stage = 'uia-runner'
                runner = subprocess.run(command('native.ps1','-MTA'), cwd=tmp, env=env, timeout=20,
                    creationflags=subprocess.CREATE_NO_WINDOW, stdin=subprocess.DEVNULL,
                    capture_output=True, encoding='ascii', errors='replace')
                data = json.loads(runner.stdout.strip().splitlines()[-1])
                result.update(data)
                result['passed'] = runner.returncode == 0 and data.get('passed') is True
            finally:
                if fixture is not None:
                    done.touch()
                    try:
                        fixture.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        fixture.terminate()
                        fixture.wait(timeout=3)
                        result.update(passed=False, stage='fixture-cleanup')
    except Exception as error:
        result.update(passed=False, stage=stage, exception=type(error).__name__)
    print('QIUTEST ' + json.dumps(result), flush=True)
    return 0 if result['passed'] else 1

if __name__ == '__main__':
    sys.exit(main())
