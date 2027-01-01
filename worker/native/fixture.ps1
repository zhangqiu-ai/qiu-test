$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @'
using System.Windows.Forms;
public sealed class QiuTestForm : Form {
    protected override bool ShowWithoutActivation { get { return true; } }
}
'@
[System.Windows.Forms.Application]::EnableVisualStyles()
$form = [QiuTestForm]::new()
$form.Name = 'QiuTestFixture'
$form.Text = 'QiuTest - isolated UIA check'
$form.ShowInTaskbar = $false
$form.StartPosition = 'Manual'
$form.Location = [Drawing.Point]::new(32, 32)
$form.ClientSize = [Drawing.Size]::new(300, 145)
$entry = [Windows.Forms.TextBox]::new()
$entry.Name = 'FixtureInput'
$entry.AccessibleName = $entry.Name
$entry.SetBounds(12, 12, 260, 28)
$button = [Windows.Forms.Button]::new()
$button.Name = 'FixtureApply'
$button.Text = 'Apply'
$button.AccessibleName = $button.Name
$button.SetBounds(12, 49, 110, 30)
$result = [Windows.Forms.TextBox]::new()
$result.Name = 'FixtureResult'
$result.AccessibleName = $result.Name
$result.ReadOnly = $true
$result.SetBounds(12, 91, 260, 28)
$button.Add_Click({ $result.Text = 'Applied-' + $entry.Text })
$form.Controls.AddRange([Windows.Forms.Control[]]@($entry, $button, $result))
$form.Add_Shown({
    [IO.File]::WriteAllText($env:QIU_FIXTURE_HANDLE, $form.Handle.ToInt64().ToString())
})
# Only the fixture may close itself. This also bounds its lifetime if the caller exits.
$timer = [Windows.Forms.Timer]::new()
$timer.Interval = 250
$deadline = [DateTime]::UtcNow.AddSeconds(45)
$timer.Add_Tick({
    if ([DateTime]::UtcNow -gt $deadline -or [IO.File]::Exists($env:QIU_FIXTURE_DONE)) {
        $form.Close()
    }
})
$timer.Start()
try { [Windows.Forms.Application]::Run($form) }
finally { $timer.Dispose(); $form.Dispose() }
