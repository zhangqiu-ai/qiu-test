$ErrorActionPreference = 'Stop'
$stage = 'runtime'
$automation = $null
try {
    $framework = (Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full').Release
    if ($framework -lt 528040) { throw 'Requires .NET Framework 4.8' }
    Add-Type -AssemblyName System.Management
    Add-Type -AssemblyName System.Drawing
    Add-Type -AssemblyName System.Windows.Forms
    foreach ($library in 'Interop.UIAutomationClient', 'FlaUI.Core', 'FlaUI.UIA3') {
        $stage = 'load-' + $library
        $null = [Reflection.Assembly]::LoadFrom((Join-Path $env:QIU_NATIVE_ROOT ($library + '.dll')))
    }
    $stage = 'target'
    $target = [Diagnostics.Process]::GetProcessById([int]$env:QIU_TARGET_PID)
    if ($target.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId) { throw 'Wrong session' }
    if ($target.MainModule.FileName -ne $env:QIU_TARGET_EXE) { throw 'Wrong executable' }
    $fixture = $env:QIU_NATIVE_MODE -eq 'fixture'
    if ($fixture) {
        $hwnd = [IntPtr]::new([long]$env:QIU_TARGET_HWND)
    } else {
        if ($target.ProcessName -ne 'electron') { throw 'Expected Electron' }
        $hwnd = $target.MainWindowHandle
    }
    if ($hwnd -eq [IntPtr]::Zero) { throw 'No window' }
    $stage = 'uia3'
    $automation = [FlaUI.UIA3.UIA3Automation]::new()
    $stage = 'window'
    $window = $automation.FromHandle($hwnd)
    if ($null -eq $window -or $window.Properties.ProcessId.Value -ne $target.Id) { throw 'Wrong window' }
    $data = [ordered]@{
        passed = $false
        frameworkRelease = $framework
        windowType = $window.ControlType.ToString()
        windowClass = $window.ClassName
        processId = $target.Id
        handleVerified = $true
        offscreen = $window.IsOffscreen
        width = $window.BoundingRectangle.Width
        height = $window.BoundingRectangle.Height
    }
    if ($fixture) {
        $stage = 'find-controls'
        $edit = $window.FindFirstDescendant('FixtureInput')
        $apply = $window.FindFirstDescendant('FixtureApply')
        $output = $window.FindFirstDescendant('FixtureResult')
        foreach ($element in $edit, $apply, $output) {
            if ($null -eq $element -or $element.Properties.ProcessId.Value -ne $target.Id) { throw 'Control mismatch' }
        }
        $stage = 'value-set'
        $value = 'QT-' + [Guid]::NewGuid().ToString('N').Substring(0, 12)
        $edit.Patterns.Value.Pattern.SetValue($value)
        if ($edit.Patterns.Value.Pattern.Value.Value -ne $value) { throw 'Value mismatch' }
        $data.valueVerified = $true
        $stage = 'invoke'
        $apply.Patterns.Invoke.Pattern.Invoke()
        $end = [DateTime]::UtcNow.AddSeconds(5)
        $stage = 'verify-result'
        while ($output.Patterns.Value.Pattern.Value.Value -ne ('Applied-' + $value)) {
            if ([DateTime]::UtcNow -gt $end) { throw 'Result mismatch' }
            Start-Sleep -Milliseconds 100
        }
        $data.invokeVerified = $true
    } else {
        $stage = 'electron-window'
        if ($data.windowClass -notlike 'Chrome_WidgetWin_*') { throw 'Not an Electron window' }
    }
    $data.passed = $true
    $data | ConvertTo-Json -Compress
} catch {
    @{passed=$false;stage=$stage;exception=$_.Exception.GetType().Name;line=$_.InvocationInfo.ScriptLineNumber;hresult=$_.Exception.HResult} | ConvertTo-Json -Compress
    exit 1
} finally {
    if ($null -ne $automation) { $automation.Dispose() }
}
