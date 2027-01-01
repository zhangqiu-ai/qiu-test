"""Verify an immutable QiuTest archive and restore into a new or empty directory."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import tempfile
import unicodedata
import zipfile

MAX_FILES = 100_000
MAX_BYTES = 4 * 1024**3
MAX_MANIFEST = 32 * 1024**2
MANIFEST = "manifest.json"
RESERVED = re.compile(r"^(con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])$", re.I)
EXCLUDED = set("""
.git .svn .hg .ssh .aws .azure .kube .gnupg .config .npm .yarn-cache .pypirc
.npmrc .yarnrc .yarnrc.yml .netrc .git-credentials .docker .local .keychain
.codex .claude .gemini .agents .cursor .hermes .idea .vscode .protoflow .venv
__pycache__ .pytest_cache .cache .turbo .next .nuxt .vite .gradle .ds_store
node_modules dist dist-electron dist_electron dist-codex-runtime dist-protoflow
build target out release-builds artifacts coverage test-results playwright-report
logs thumbs.db credentials auth.json .gitconfig .envrc .direnv .terraform
""".split())
PRIVATE = re.compile(
    r"(^|[._-])(secrets?|credentials?|passwords?|tokens?|private[._-]?keys?|"
    r"service[._-]?account|id_rsa|id_ed25519|id_ecdsa|id_dsa)([._-]|$)", re.I)
BINARY_PRIVATE = re.compile(
    r"\.(pem|key|p12|pfx|jks|keystore|mobileprovision|kdbx|db|sqlite3?|db3|"
    r"keychain(-db)?|log|har|dmp|bak|swp|tsbuildinfo)([.-].*)?$", re.I)


def excluded(name):
    parts = name.casefold().split("/")
    leaf = parts[-1]
    if any(p in EXCLUDED or p.startswith((".env", ".dev.vars")) for p in parts):
        return True
    if BINARY_PRIVATE.search(leaf) or "private.jwk" in leaf:
        return True
    # Preserve source code with names like refresh-token.ts, never token data.
    return bool(PRIVATE.search(leaf) and not leaf.endswith(
        (".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".rs", ".md", ".css", ".sql", ".snap")))


def validate_paths(names):
    seen = {}
    for name in names:
        parts = name.split("/")
        if excluded(name) or len(name) > 4096:
            raise ValueError("Excluded or oversized file path")
        prefix = []
        for index, part in enumerate(parts):
            if (not part or part.endswith((" ", ".")) or re.search(r'[<>:"|?*\\\x00-\x1f]', part)
                    or RESERVED.fullmatch(part.split(".")[0].rstrip())):
                raise ValueError("Unsafe Windows file path")
            prefix.append(unicodedata.normalize("NFC", part).casefold())
            key = tuple(prefix)
            directory = index < len(parts) - 1
            if key in seen and (not directory or seen[key] != (part, True)):
                raise ValueError("Case, Unicode or file/directory collision")
            seen[key] = (part, directory)


def digest(stream):
    h = hashlib.sha256()
    for block in iter(lambda: stream.read(1024 * 1024), b""):
        h.update(block)
    return h.hexdigest()


def extract(archive, stage):
    entries = archive.infolist()
    if len(entries) > MAX_FILES + 1 or archive.getinfo(MANIFEST).file_size > MAX_MANIFEST:
        raise ValueError("Snapshot entry limit exceeded")
    raw = archive.read(MANIFEST)
    manifest = json.loads(raw)
    files = manifest["files"]
    if (manifest["version"] != 1 or not re.fullmatch("[0-9a-f]{40}|[0-9a-f]{64}", manifest["commit"])
            or len(entries) != len(files) + 1
            or {e.filename for e in entries} != {MANIFEST, *("files/" + f["path"] for f in files)}
            or sum(e.file_size for e in entries) > MAX_BYTES + MAX_MANIFEST):
        raise ValueError("Invalid snapshot manifest")
    validate_paths(f["path"] for f in files)
    validate_paths(manifest["deleted"])
    for item in files:
        name = item["path"]
        info = archive.getinfo("files/" + name)
        if info.file_size != item["size"] or stat.S_ISLNK(info.external_attr >> 16):
            raise ValueError("Invalid archive member")
        target = stage / name
        target.parent.mkdir(parents=True, exist_ok=True)
        with archive.open(info) as source, target.open("xb") as output:
            shutil.copyfileobj(source, output, 1024 * 1024)
        with target.open("rb") as restored:
            if digest(restored) != item["sha256"]:
                raise ValueError("Restored file SHA-256 mismatch")
        if item["executable"]:
            target.chmod(0o700)
    return {"commit": manifest["commit"], "files": len(files), "deleted": len(manifest["deleted"]),
            "sourceDigest": hashlib.sha256(raw).hexdigest()}


def restore(path, destination, expected_sha256):
    dest = Path(destination).absolute()
    if dest.is_symlink() or (hasattr(dest, "is_junction") and dest.is_junction()):
        raise ValueError("Destination must not be a link")
    if dest.exists() and (not dest.is_dir() or any(dest.iterdir())):
        raise ValueError("Destination must be new or empty")
    dest.parent.mkdir(parents=True, exist_ok=True)
    stage = Path(tempfile.mkdtemp(prefix=".qt-", dir=dest.parent))
    try:
        with open(path, "rb") as stream:
            if digest(stream) != expected_sha256:
                raise ValueError("Archive SHA-256 mismatch")
            stream.seek(0)
            with zipfile.ZipFile(stream) as archive:
                result = extract(archive, stage)
        if dest.exists():
            dest.rmdir()  # Windows rename requires the target not to exist.
        stage.rename(dest)
        return result
    finally:
        if stage.exists():
            shutil.rmtree(stage)


if __name__ == "__main__":
    if len(sys.argv) != 4:
        sys.exit("Usage: restore.py ARCHIVE DEST SHA256")
    print(json.dumps(restore(*sys.argv[1:])))
