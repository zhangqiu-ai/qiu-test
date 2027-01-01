"""Stage the pinned JS-only Playwright runner and offline infrastructure fixture."""
from pathlib import Path
from zipfile import ZipFile,ZIP_DEFLATED
from hashlib import sha256
import os
os.umask(0o077)
base = Path.home()/'.local/share/qiu-test'
repo = Path(__file__).resolve().parents[1]
(base/'evidence').mkdir(exist_ok=True)
archive = base/'browser.zip'
paths = [(repo/'node_modules'/name, 'node_modules/'+name) for name in ('playwright','playwright-core','@playwright/test')]
paths.append((repo/'worker/browser','browser'))
with ZipFile(archive.with_suffix('.part'),'w',compression=ZIP_DEFLATED) as z:
    for directory,prefix in paths:
        if not directory.is_dir(): raise SystemExit('Missing '+prefix)
        for file in sorted(directory.rglob('*')):
            if file.is_symlink(): raise SystemExit('Unexpected link')
            if file.is_file() and not {'test-results','playwright-report'} & set(file.parts):
                z.write(file,prefix+'/'+file.relative_to(directory).as_posix())
    if 'browser/playwright.config.ts' not in z.namelist(): raise SystemExit('Missing config')
archive.with_suffix('.part').replace(archive)
print(sha256(archive.read_bytes()).hexdigest())
