"""Scope one Windows test's processes and writable data to one disposable job."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
from uuid import UUID, uuid4


def extended(path):
    value = str(path)
    if sys.platform == 'win32' and not value.startswith('\\\\?\\'):
        return Path('\\\\?\\' + value)
    return Path(value)


def remove_tree(path):
    # Windows scanners may briefly keep just-closed files open.
    for attempt in range(21):
        try:
            if path.exists():
                if path.is_symlink() or getattr(path, 'is_junction', lambda: False)():
                    raise ValueError('Refusing linked workspace')
                shutil.rmtree(extended(path))
            return
        except PermissionError:
            if attempt == 20:
                raise
            time.sleep(.25)


def reap_abandoned(parent):
    """Only expired marked workspaces whose owner no longer holds the lock."""
    import msvcrt
    for path in parent.glob('qt-????????'):
        marker = path / '.owner'
        try:
            if (path.is_symlink() or getattr(path, 'is_junction', lambda: False)() or marker.is_symlink()
                    or time.time() - marker.stat().st_mtime < 3600):
                continue
            with marker.open('r+b') as handle:
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                if str(UUID(handle.read().decode('ascii')))[:8] != path.name[3:]:
                    continue
            remove_tree(path)
        except (OSError, ValueError):
            continue


def run_tree(workspace, metrics):
    # The child waits on stdin until it belongs to this per-run job. Closing
    # the supervisor (including an external cancellation) kills its descendants.
    import win32api
    import win32job as jobs
    group = jobs.CreateJobObject(None, 'QiuTest-' + str(uuid4()))
    limits = jobs.JobObjectExtendedLimitInformation
    accounting = jobs.JobObjectBasicAccountingInformation
    query = lambda key: jobs.QueryInformationJobObject(group, key)
    info = query(limits)
    info['BasicLimitInformation']['LimitFlags'] |= jobs.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    jobs.SetInformationJobObject(group, limits, info)
    child = subprocess.Popen([sys.executable, '-I', '-u', *sys.argv, '--inner', str(workspace)],
                             stdin=subprocess.PIPE)
    try:
        try:
            # PROCESS_SET_QUOTA and PROCESS_TERMINATE are required by AssignProcessToJobObject.
            handle = win32api.OpenProcess(0x0101, False, child.pid)
            try:
                jobs.AssignProcessToJobObject(group, handle)
            finally:
                handle.Close()
            child.stdin.write(b'1')
            child.stdin.close()
            while True:
                try:
                    return child.wait(timeout=30)
                except subprocess.TimeoutExpired:
                    print('QiuTest worker active', flush=True)
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=5)
            if query(accounting)['ActiveProcesses']:
                jobs.TerminateJobObject(group, 1)
            for _ in range(100):
                if not query(accounting)['ActiveProcesses']:
                    break
                time.sleep(.05)
            counts = query(accounting)
            metrics.update(activeProcesses=counts['ActiveProcesses'],
                           totalProcesses=counts['TotalProcesses'],
                           peakJobMemoryBytes=query(limits)['PeakJobMemoryUsed'])
            if metrics['activeProcesses']:
                raise RuntimeError('Job descendants did not exit')
    finally:
        group.Close()


def supervise(job, dependency_sha=None):
    import msvcrt
    if str(UUID(job)) != job:
        raise ValueError('Invalid job id')
    parent = Path(sys.executable).parent / 'runs'
    parent.mkdir(exist_ok=True)
    if parent.is_symlink() or getattr(parent, 'is_junction', lambda: False)():
        raise ValueError('Refusing linked run directory')
    reap_abandoned(parent)
    workspace = parent / ('qt-' + job[:8])
    workspace.mkdir()
    metrics = dict(job=job, freeBeforeBytes=shutil.disk_usage(parent).free)
    try:
        with (workspace / '.owner').open('x+b') as lock:
            lock.write(job.encode('ascii'))
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            os.environ.pop('QIUTEST_DERIVED_CACHE', None)
            if not dependency_sha or os.environ.get('QIUTEST_CACHE_PROTOCOL') != '1':
                return run_tree(workspace, metrics)
            from cache_pool import lease, give_back
            with lease(True, metrics) as root:
                result = run_tree(workspace, metrics)
                give_back(root, workspace, dependency_sha, metrics)
                return result
    finally:
        metrics['freeBeforeCleanupBytes'] = shutil.disk_usage(parent).free
        try:
            cleanup_start = time.monotonic()
            print('Removing job workspace', flush=True)
            remove_tree(workspace)
        finally:
            metrics.update(cleanupSeconds=round(time.monotonic()-cleanup_start,3),
                           workspaceRemoved=not workspace.exists(),
                           freeAfterBytes=shutil.disk_usage(parent).free)
            print('QIURESOURCE ' + json.dumps(metrics), flush=True)
