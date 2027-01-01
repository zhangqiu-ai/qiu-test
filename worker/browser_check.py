"""Run only the QiuTest offline browser fixture. Upload no browser profile data."""
import hashlib, json, os, re, subprocess, tempfile, zipfile
from pathlib import Path

def check(node, expected, workdir, job):
    archive = Path('browser.zip')
    try:
        if hashlib.sha256(archive.read_bytes()).hexdigest() != expected:
            raise RuntimeError('Invalid Playwright bundle')
        with tempfile.TemporaryDirectory(dir=workdir) as tmp:
            with zipfile.ZipFile(archive) as z:
                z.extractall(tmp)
            cwd = Path.cwd()/Path(tmp).name
            env = {k:v for k,v in os.environ.items() if k.upper() in {
                'LOCALAPPDATA','USERPROFILE','APPDATA','HOME','TEMP','TMP','TMPDIR','WINDIR','SYSTEMROOT',
                'PROGRAMFILES','PROGRAMFILES(X86)','PROGRAMW6432','PATH','COMSPEC','SYSTEMDRIVE','PATHEXT'}}
            result = subprocess.run([node,'node_modules/@playwright/test/cli.js','test',
                '--config','browser/playwright.config.ts'],env=env,cwd=cwd,
                timeout=120,capture_output=True,encoding='utf8',errors='replace')
            passed = result.returncode == 0 and bool(re.search(r'\b1 passed\b',result.stdout))
            log = (result.stdout + result.stderr).replace(str(cwd),'<job>')
            for k,v in env.items():
                if v and k.upper() in ('USERPROFILE','HOME','TEMP','TMP','TMPDIR'): log=log.replace(v,'<profile>')
            with zipfile.ZipFile(job+'.zip','w',compression=zipfile.ZIP_DEFLATED) as out:
                out.writestr('playwright.log',log[-24000:])
                for file in (Path(tmp)/'browser/test-results').rglob('*'):
                    if file.name=='trace.zip' or file.suffix=='.png': out.write(file,file.name)
            print('QIUTEST '+json.dumps(dict(browser='chrome',offline=True,passed=passed,exitCode=result.returncode)))
            return 0 if passed else 1
    finally:
        archive.unlink(missing_ok=True)
