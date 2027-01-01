"""Isolated test build and GUI checks. No release scripts or personal application profile."""
import json, os, re, shutil, subprocess, sys, tempfile, time, zipfile
from pathlib import Path
from deps import cache,digest

def check(node,job,native_sha,dest=None,electron_sha=None,commit=None):
    if digest(Path('native.zip'))!=native_sha: raise ValueError('Native tool digest mismatch')
    with tempfile.TemporaryDirectory(dir=Path(sys.executable).parent) as tmp:
        native=Path(tmp)/'native'
        with zipfile.ZipFile('native.zip') as z: z.extractall(native)
        with zipfile.ZipFile(job+'.zip','w',zipfile.ZIP_DEFLATED) as evidence:
            if dest is None:
                run=subprocess.run([sys.executable,'-I','check.py'],cwd=native,capture_output=True,encoding='utf8',timeout=60)
                print(run.stdout,flush=True)
                evidence.writestr('native.json',run.stdout.removeprefix('QIUTEST '))
                return run.returncode
            return electron(node,dest,cache(electron_sha),native,evidence,commit)

def prepare_fixture(dest):
    # The shared fixture forwards TMPDIR only. Win32 uses TMP/TEMP for the
    # isolation check, and requires the system root to launch native children.
    path=dest/'e2e/fixtures/transition-electron.ts'
    source=path.read_text(encoding='utf8')
    if source.count('env: {')!=2: raise ValueError('Recheck Windows fixture environment')
    source=source.replace('env: {','''env: {
        TEMP: tmpdir(), TMP: tmpdir(), SystemRoot: process.env.SystemRoot,
        WINDIR: process.env.WINDIR, COMSPEC: process.env.COMSPEC,
        USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root,
        CHECKPOINT_DISABLE: "1", PRISMA_HIDE_UPDATE_MESSAGE: "1",''')
    path.write_text(source,encoding='utf8')
    name='transition-electron-qiutest.spec.ts'
    shutil.copyfile(name,dest/'e2e'/name)

def electron(node,dest,base,native,evidence,commit):
    if digest(dest/'package-lock.json')!=(base/'lock.sha256').read_text():
        raise ValueError('Refresh the Windows dependencies for this lockfile')
    with zipfile.ZipFile('runtime.zip') as runtime:
        runtime.extractall(dest/'dist-codex-runtime')
    prepare_fixture(dest)
    env={k:os.environ[k] for k in ('SystemRoot','WINDIR','COMSPEC','PATHEXT','ProgramFiles',
        'ProgramFiles(x86)','SystemDrive','PATH','ProgramData','ProgramW6432') if k in os.environ}
    home=native.parent/'profile'
    home.mkdir()
    for key in ('USERPROFILE','APPDATA','LOCALAPPDATA','HOME','TEMP','TMP','TMPDIR'):
        env[key]=str(home)
    env.update(QIUTEST_PYTHON=sys.executable,QIUTEST_NATIVE_DIR=str(native),HUSKY='0',
        CHECKPOINT_DISABLE='1',PRISMA_HIDE_UPDATE_MESSAGE='1',PRISMA_GENERATE_SKIP_AUTOINSTALL='1',
        DATABASE_URL='file:'+(home/'empty.db').as_posix(),CI='1',NO_COLOR='1')
    def sanitized(data):
        text=data.decode('utf8',errors='replace')
        for path,label in ((dest,'<project>'),(home,'<profile>'),(Path(sys.executable).parent,'<worker>')):
            text=text.replace(str(path),label).replace(path.as_posix(),label)
        text=re.sub(r'(?i)(Bearer\s+|(?:password|access_token|api[_-]?key|authorization)\s*["\x27]?\s*[:=]\s*["\x27]?)[^\s"\x27,]+',r'\1[redacted]',text)
        return text
    modules=dest/'node_modules'
    # One serial Windows worker. Move the dependency tree into this exact
    # workspace so Vite/Prisma resolve native binaries under the project.
    (base/'node_modules').rename(modules)
    output=dest/'test-results/transition-electron'
    try:
        for stage,args in [
            ('runtime',['scripts/prepare-codex-runtime.mjs','--verify','--qiuge-commit',commit]),
            ('patch',['scripts/patch-heroui-popover.mjs']),
            ('generate',['node_modules/prisma/build/index.js','generate']),
            ('test-build',['scripts/build-electron-test.mjs']),
            ('playwright',['node_modules/playwright/cli.js','test','--config','e2e/transition-electron.config.ts',
                'transition-electron-qiutest.spec.ts'])]:
            print('Running '+stage,flush=True)
            result=subprocess.run([node,*args],cwd=dest,env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,
                stdin=subprocess.DEVNULL,timeout=420 if stage=='playwright' else 180)
            evidence.writestr(stage+'.log',sanitized(result.stdout[-512*1024:]))
            if result.returncode:
                if stage=='runtime': Path('runtime.zip').unlink(missing_ok=True)
                print('Failed '+stage,flush=True)
                return 1
        files=list(output.rglob('mold-evidence.json'))
        if len(files)!=1: raise ValueError('Missing unique Electron report')
        data=json.loads(files[0].read_text(encoding='utf8'))
        if not (data['persisted'] and data['initial']['pid']!=data['restarted']['pid'] and
                all(data[k]['passed'] and data[k]['native']=='FlaUI.UIA3' for k in ('nativeInitial','nativeRestarted'))):
            raise ValueError('Electron or native evidence incomplete')
        print('QIUTEST '+json.dumps(dict(moldRestarted=True,native='FlaUI.UIA3',saveStatus=data['saveStatus'],
            dragImport=data['dragImport'],
            initial=data['initial'],restarted=data['restarted'],passed=True)),flush=True)
        return 0
    finally:
        # A closed Electron or esbuild process can hold a handle briefly on Windows.
        for attempt in range(21):
            try:
                modules.rename(base/'node_modules')
                break
            except PermissionError:
                if attempt==20: raise
                time.sleep(.25)
        budget=56*1024*1024
        for f in sorted(output.rglob('*'),key=lambda p:p.suffix=='.zip'):
            if f.is_file() and not f.is_symlink() and f.suffix in ('.png','.log','.json','.zip','.md') and f.stat().st_size<=budget:
                budget-=f.stat().st_size
                if f.suffix in ('.log','.md','.json'):
                    evidence.writestr(f.relative_to(output).as_posix(),sanitized(f.read_bytes()))
                else:
                    evidence.write(f,f.relative_to(output))
