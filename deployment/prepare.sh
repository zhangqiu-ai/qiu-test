#!/bin/bash
# Stage runtimes in the controller's private directory. Never copy developer profiles.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
base="$HOME/.local/share/qiu-test"
mkdir -p "$base/payload"
fetch_input() {
  if [[ ! -s "$base/$1" ]]; then
    curl --proto '=https' --proto-redir '=https' --retry 2 -fLsS "$2" -o "$base/$1.part"
    mv "$base/$1.part" "$base/$1"
  fi
}
fetch_input python.zip https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip
fetch_input payload/node.exe https://nodejs.org/dist/v24.14.0/win-x64/node.exe
fetch_input mingit.zip https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/MinGit-2.56.1.2-64-bit.zip
fetch_input npm.tgz https://registry.npmjs.org/npm/-/npm-11.11.1.tgz
uv pip install --target "$base/payload/Lib/site-packages" --python-version 3.12 \
  --python-platform x86_64-pc-windows-msvc --only-binary=:all: -r deployment/windows-requirements.txt
.venv/bin/python deployment/tools.py
.venv/bin/python deployment/browser.py
