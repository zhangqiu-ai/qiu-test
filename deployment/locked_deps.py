"""Install a job-local subset of the frozen npm lock. Never reuse another worktree's modules."""
import json
import re
import subprocess
import tempfile
from pathlib import Path


def install(source: Path, node: Path, *, lan=False):
    packages = json.loads((source/'package-lock.json').read_text())['packages']
    names = ['tsx', 'basic-ftp', 'ssh2-sftp-client'] if lan else ['tsx']
    manifest = dict(name='qiu-test-helper', version='0.0.0',
                    dependencies={name: packages['node_modules/'+name]['version'] for name in names})
    subset = {'': manifest}

    def include(name, parent=''):
        if not re.fullmatch(r'(?:@[a-z0-9_-]+/)?[a-z0-9][a-z0-9_.-]*', name):
            raise ValueError('Unexpected npm package name')
        # Node walks parent node_modules directories when resolving nested versions.
        while True:
            key = (parent+'/' if parent else '')+'node_modules/'+name
            if key in packages or not parent:
                break
            parent = parent.rpartition('/node_modules/')[0]
        if key in subset:
            return
        entry = packages[key]
        if not (entry.get('resolved', '').startswith('https://registry.npmjs.org/') and
                entry.get('integrity', '').startswith('sha512-')):
            raise ValueError('Expected an integrity-pinned registry dependency')
        subset[key] = entry
        for field in ('dependencies', 'optionalDependencies'):
            for dep in entry.get(field, {}):
                include(dep, key)

    for name in names:
        include(name)
    destination = source/'node_modules'
    if destination.exists() or destination.is_symlink():
        raise ValueError('Refusing to replace existing dependencies')
    with tempfile.TemporaryDirectory(dir=source.parent) as tmp:
        stage = Path(tmp)
        (stage/'package.json').write_text(json.dumps(manifest))
        (stage/'package-lock.json').write_text(json.dumps(dict(lockfileVersion=3, packages=subset)))
        env = dict(PATH=str(node.parent)+':/usr/bin:/bin', HOME=tmp, TMPDIR=tmp)
        subprocess.run([node.with_name('npm'), 'ci', '--offline', '--ignore-scripts', '--no-audit',
                        '--no-fund', '--no-bin-links', '--logs-dir', stage/'logs', '--cache', Path.home()/'.npm'],
                       env=env, cwd=stage, check=True, stdout=subprocess.DEVNULL, timeout=60)
        (stage/'node_modules').rename(destination)
