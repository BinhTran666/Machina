# Requires an interactive Windows desktop. Use the CLI-built executable with embedded assets.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$binary = Resolve-Path -LiteralPath "$PSScriptRoot/../target/debug/machina-desktop-tauri.exe"
$app = Start-Process -FilePath $binary -WindowStyle Hidden -PassThru
try {
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    do {
        Start-Sleep -Milliseconds 400
        $app.Refresh()
        if ($app.HasExited) { throw "Shell quit with exit code $($app.ExitCode)" }
        if ($app.MainWindowHandle -eq 0) { continue }
        $root = [System.Windows.Automation.AutomationElement]::FromHandle($app.MainWindowHandle)
        $elements = $root.FindAll(
            [System.Windows.Automation.TreeScope]::Descendants,
            [System.Windows.Automation.Condition]::TrueCondition
        )
        $labels = $elements | ForEach-Object { $_.Current.Name }
        if ($labels -contains 'Native check failed') { throw 'Native shell command failed' }
        if ($labels -contains 'Native shell connected' -and $labels -contains 'windows' -and
            $labels -contains 'Protocol version' -and $labels -contains '1') {
            Write-Output 'Windows WebView2 returned the native shell diagnostic and protocol v1.'
            return
        }
    } while ([DateTime]::UtcNow -lt $deadline)
    throw 'Timed out waiting for the native shell diagnostic. Run just verify first.'
} finally {
    if (!$app.HasExited) {
        $null = $app.CloseMainWindow()
        if (!$app.WaitForExit(3000)) { $app.Kill() }
    }
    $app.Dispose()
}
