"""Isolated test build and GUI checks. No release scripts or personal application profile."""
import json, os, re, shutil, subprocess, sys, tempfile, zipfile
from pathlib import Path
from time import monotonic
from deps import extract_dependencies,digest

def check(node,job,native_sha,workspace,dest=None,electron_sha=None,commit=None,manual=None,source_digest=None):
    if digest(Path('native.zip'))!=native_sha: raise ValueError('Native tool digest mismatch')
    native=workspace/'native'
    with zipfile.ZipFile('native.zip') as z: z.extractall(native)
    with zipfile.ZipFile(job+'.zip','w',zipfile.ZIP_DEFLATED) as evidence:
        if dest is None:
            run=subprocess.run([sys.executable,'-I','check.py'],cwd=native,capture_output=True,encoding='utf8',timeout=60)
            print(run.stdout,flush=True)
            evidence.writestr('native.json',run.stdout.removeprefix('QIUTEST '))
            return run.returncode
        return electron(node,dest,electron_sha,native,evidence,commit,manual,source_digest)


def adapt_manual_profile(source):
    # Change only the manual fixture in the restored source snapshot. If the
    # initialization or disposal code drifts, fail before opening any profile.
    def patch(before, after):
        nonlocal source
        if source.count(before)!=1:
            raise ValueError('Recheck manual Electron profile integration')
        source=source.replace(before,after)

    source='import { manualProfileRoot, migrateManualProfile } from "./manual-profile";\n'+source
    patch('const root = await mkdtemp(', '''const profile = await manualProfileRoot();
  const root = profile ?? await mkdtemp(''')
    patch('await mkdir(path.join(root, "userData"));',
          'if (!profile) await mkdir(path.join(root, "userData"));')
    patch('if (stopped) await rm(root, { recursive: true, force: true });',
          'if (!profile && stopped) await rm(root, { recursive: true, force: true });')
    # The app checks that its isolated root is a direct child of os.tmpdir().
    # Keep build tools, the renderer server and Prisma in the disposable run.
    patch('app = await _electron.launch({',
          '''const temp = profile ? path.dirname(profile) : tmpdir();
    app = await _electron.launch({''')
    patch('TMPDIR: tmpdir(),', 'TMPDIR: temp,')
    launch=source.index('app = await _electron.launch({')
    source=source[:launch]+source[launch:].replace('TEMP: tmpdir(), TMP: tmpdir(), ', 'TEMP: temp, TMP: temp, ', 1)
    patch('localStorage.setItem("i18nextLng", "zh-CN");',
          '''if (!localStorage.getItem("i18nextLng")) localStorage.setItem("i18nextLng", "zh-CN");''')
    patch('execFileSync(\n    process.execPath,',
          'const deploy = (database: string) => execFileSync(\n    process.execPath,')
    patch('DATABASE_URL: `file:${path.join(root, "template.db")}`,',
          'DATABASE_URL: `file:${database.split(path.sep).join("/")}`,')
    patch('''  await copyFile(
    path.join(root, "template.db"),
    path.join(root, "userData", "qiuge_helper.db"),
  );''','''  if (profile) {
    await migrateManualProfile(root, deploy);
  } else {
    deploy(path.join(root, "template.db"));
    await copyFile(path.join(root, "template.db"), path.join(root, "userData", "qiuge_helper.db"));
  }''')
    return source

def prepare_fixture(dest,manual=False):
    # The shared fixture forwards TMPDIR only. Win32 uses TMP/TEMP for the
    # isolation check, and requires the system root to launch native children.
    path=dest/'e2e/fixtures/transition-electron.ts'
    source=path.read_text(encoding='utf8')
    if source.count('env: {')!=2: raise ValueError('Recheck Windows fixture environment')
    source=source.replace('env: {','''env: {
        TEMP: tmpdir(), TMP: tmpdir(), SystemRoot: process.env.SystemRoot!,
        WINDIR: process.env.WINDIR!, COMSPEC: process.env.COMSPEC!,
        USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root,
        CHECKPOINT_DISABLE: "1", PRISMA_HIDE_UPDATE_MESSAGE: "1",''')
    if manual:
        # A human session can last hours. Keep only a bounded diagnostic tail
        # and never copy user activity logs into the evidence bundle.
        append='diagnostics += chunk.toString();'
        if source.count(append)!=2: raise ValueError('Recheck manual diagnostic limits')
        source=source.replace(append,'diagnostics = (diagnostics + chunk.toString()).slice(-131072);')
        start=source.index('await cp(')
        end=source.index('.catch(() => undefined);',start)+len('.catch(() => undefined);')
        source=adapt_manual_profile(source[:start]+source[end:])
        shutil.copyfile('manual-profile.ts',path.with_name('manual-profile.ts'))
        for name in ('manual-demo.ts', 'manual-bridge.ts'):
            shutil.copyfile(name, dest/'e2e'/name)
    path.write_text(source,encoding='utf8')
    name='transition-electron-manual.spec.ts' if manual else 'transition-electron-qiutest.spec.ts'
    shutil.copyfile(name,dest/'e2e'/name)
    return name

def electron(node,dest,electron_sha,native,evidence,commit,manual,source_digest):
    started=monotonic()
    root = None
    if manual is None and os.environ.get('QIUTEST_DERIVED_CACHE'):
        root = Path(sys.executable).parent/'cache-v1'
        if str(root) != os.environ['QIUTEST_DERIVED_CACHE']:
            raise ValueError('Unexpected worker cache location')
    dependencies = extract_dependencies(electron_sha, dest, root/'deps' if root else None)
    cache_info = dict(dependencies=dependencies, buildHit=False)
    print('Dependency cache '+json.dumps(dependencies),flush=True)
    timings={'dependencies':round(monotonic()-started,3)}
    started=monotonic()
    with zipfile.ZipFile('runtime.zip') as runtime:
        runtime.extractall(dest/'dist-codex-runtime')
    timings['runtimeExtract']=round(monotonic()-started,3)
    spec=prepare_fixture(dest,manual is not None)
    cases=[]
    addons=dest/'e2e'/'qiutest'
    if manual is None and addons.exists():
        if addons.is_symlink() or not addons.is_dir(): raise ValueError('Unsafe QiuTest cases')
        for file in sorted(addons.iterdir(),key=lambda entry: entry.name):
            if (not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\.spec\.ts',file.name)
                    or file.is_symlink() or not file.is_file() or file.stat().st_nlink!=1):
                raise ValueError('Expected e2e/qiutest/<name>.spec.ts')
            cases.append(dict(file=file.name,sha256=digest(file)))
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
    output=dest/'test-results/transition-electron'
    build_cache=None
    try:
        for stage,args in [
            ('runtime',['scripts/prepare-codex-runtime.mjs','--verify','--qiuge-commit',commit]),
            ('patch',['scripts/patch-heroui-popover.mjs']),
            ('generate',['node_modules/prisma/build/index.js','generate']),
            ('test-build',['scripts/build-electron-test.mjs']),
            ('playwright',['node_modules/playwright/cli.js','test','--config','e2e/transition-electron.config.ts',
                '--forbid-only',spec])]:
            started=monotonic()
            if stage=='generate' and root:
                from build_cache import BuildCache
                build_cache=BuildCache(root/'builds',dest,source_digest,commit,electron_sha,node,env)
                cache_info.update(buildKey=build_cache.key,buildHit=build_cache.restore())
                timings['buildLookup']=round(monotonic()-started,3)
                print('Build cache '+json.dumps(cache_info),flush=True)
                started=monotonic()
            if stage in ('generate','test-build') and cache_info['buildHit']:
                timings[stage]=0
                continue
            print('Running '+stage,flush=True)
            if manual is not None and stage=='playwright':
                from manual import run_manual
                return run_manual([node,*args,'--trace','off'],dest,home,env,evidence,sanitized,manual)
            # Keep only a bounded tail in memory, even on noisy failures.
            with tempfile.TemporaryFile(dir=home) as log:
                result=subprocess.run([node,*args],cwd=dest,env=env,stdout=log,stderr=subprocess.STDOUT,
                    stdin=subprocess.DEVNULL,timeout=420 if stage=='playwright' else 180)
                log.seek(max(0,log.tell()-512*1024))
                evidence.writestr(stage+'.log',sanitized(log.read()))
            timings[stage]=round(monotonic()-started,3)
            if result.returncode:
                if stage=='runtime': Path('runtime.zip').unlink(missing_ok=True)
                print('Failed '+stage,flush=True)
                return 1
            if stage=='test-build' and build_cache:
                started=monotonic()
                build_cache.save()
                cache_info['published']=bool(build_cache.key and (root/'builds'/build_cache.key/'size.bytes').is_file())
                timings['buildSave']=round(monotonic()-started,3)
                print('Build cached: '+str(cache_info['published']),flush=True)
        reports=[json.loads(f.read_text(encoding='utf8')) for f in output.rglob('qiutest-case.json')]
        if sorted(reports,key=lambda row: row['file'])!=cases:
            raise ValueError('QiuTest case missing, changed or skipped')
        files=list(output.rglob('mold-evidence.json'))
        if len(files)!=1: raise ValueError('Missing unique Electron report')
        data=json.loads(files[0].read_text(encoding='utf8'))
        if not (data['persisted'] and data['initial']['pid']!=data['restarted']['pid'] and
                all(data[k]['passed'] and data[k]['native']=='FlaUI.UIA3' for k in ('nativeInitial','nativeRestarted'))):
            raise ValueError('Electron or native evidence incomplete')
        print('QIUTEST '+json.dumps(dict(moldRestarted=True,native='FlaUI.UIA3',saveStatus=data['saveStatus'],
            timings=timings,cache=cache_info,customCases=cases,dragImport=data['dragImport'],
            initial=data['initial'],restarted=data['restarted'],passed=True)),flush=True)
        return 0
    finally:
        budget=56*1024*1024
        for f in (() if manual is not None else sorted(output.rglob('*'),key=lambda p:p.suffix=='.zip')):
            if f.is_file() and not f.is_symlink() and f.suffix in ('.png','.log','.json','.zip','.md') and f.stat().st_size<=budget:
                budget-=f.stat().st_size
                if f.suffix in ('.log','.md','.json'):
                    evidence.writestr(f.relative_to(output).as_posix(),sanitized(f.read_bytes()))
                else:
                    evidence.write(f,f.relative_to(output))
