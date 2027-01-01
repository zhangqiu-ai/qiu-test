$ErrorActionPreference = 'Stop'
$root = Join-Path $env:LOCALAPPDATA 'QiuTest'
if (Test-Path $root) { throw 'QiuTest directory already exists' }
if (-not [Environment]::Is64BitOperatingSystem) { throw 'x64 Windows required' }
if (([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Use a non-elevated desktop' }
$zip = Join-Path $env:TEMP ("qiu-test-" + [guid]::NewGuid() + ".zip")
try {
    curl.exe --noproxy '*' -kfS --pinnedpubkey 'sha256//PIN_HERE' 'URL_HERE/worker.zip' -o $zip
    if ($LASTEXITCODE -ne 0 -or (Get-FileHash $zip).Hash -ne 'HASH_HERE') { throw 'Worker transfer failed' }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($zip,$root)
} finally {
    Remove-Item $zip -ErrorAction SilentlyContinue
}
Set-Location $root
.\python.exe -c 'import win32api,buildbot_worker.bot,twisted.internet.ssl;print(win32api.GetComputerName())'
if ($LASTEXITCODE -ne 0) { throw 'Worker dependencies unavailable' }
.\node.exe -v
if ($LASTEXITCODE -ne 0) { throw 'Node unavailable' }
$link = Join-Path ([Environment]::GetFolderPath('Startup')) 'QiuTest Worker.lnk'
if (Test-Path $link) { throw 'Startup shortcut already exists' }
$shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($link)
$shortcut.TargetPath = "$root\pythonw.exe"
$shortcut.WorkingDirectory = $root
$shortcut.Arguments = 'start.py'
$shortcut.Save()
Start-Process "$root\pythonw.exe" -WorkingDirectory $root -ArgumentList 'start.py'
Write-Output 'QiuTest worker started'
