$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$runtimePath = Join-Path $projectRoot 'runtime\dotnet.exe'
$assemblyPath = Join-Path $PSScriptRoot 'bin\Release\net8.0\GlxtWindowHost.dll'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class HostProtocolTestNative {
    [DllImport("user32.dll")] public static extern IntPtr GetDesktopWindow();
}
'@
$startInfo = [System.Diagnostics.ProcessStartInfo]::new()
$startInfo.FileName = $runtimePath
$startInfo.ArgumentList.Add($assemblyPath)
$startInfo.ArgumentList.Add([HostProtocolTestNative]::GetDesktopWindow().ToInt64().ToString())
$startInfo.UseShellExecute = $false
$startInfo.CreateNoWindow = $true
$startInfo.RedirectStandardInput = $true
$startInfo.RedirectStandardOutput = $true
$startInfo.RedirectStandardError = $true
$hostProcess = [System.Diagnostics.Process]::new()
$hostProcess.StartInfo = $startInfo
function Read-HostEvent([string] $eventName, [string] $requestId = '') {
    for ($attempt = 0; $attempt -lt 10; $attempt++) {
        $lineTask = $hostProcess.StandardOutput.ReadLineAsync()
        if (-not $lineTask.Wait(5000)) { throw "Timeout waiting for $eventName" }
        if ($null -eq $lineTask.Result) { throw 'Native host exited before replying.' }
        $message = $lineTask.Result | ConvertFrom-Json
        if ($message.event -eq $eventName -and (-not $requestId -or $message.requestId -eq $requestId)) {
            return $message
        }
    }
    throw "Expected event $eventName was not received."
}
try {
    if (-not $hostProcess.Start()) { throw 'Could not start native host.' }
    $ready = Read-HostEvent 'ready'
    if ($ready.docked) { throw 'Test host unexpectedly started with a docked window.' }
    $hostProcess.StandardInput.WriteLine('{"action":"vision-region","requestId":"test-no-dock"}')
    $noDock = Read-HostEvent 'vision-region' 'test-no-dock'
    if ($noDock.ok -ne $false -or -not $noDock.error -or $null -ne $noDock.region) {
        throw 'The host did not safely reject a region request without a dock.'
    }
    $hostProcess.StandardInput.WriteLine('{"action":"modal","requestId":"test-modal-open","active":true}')
    $modalOpen = Read-HostEvent 'modal-complete' 'test-modal-open'
    if ($modalOpen.active -ne $true) { throw 'Modal open barrier did not acknowledge active=true.' }
    $hostProcess.StandardInput.WriteLine('{"action":"modal","requestId":"test-modal-close","active":false}')
    $modalClose = Read-HostEvent 'modal-complete' 'test-modal-close'
    if ($modalClose.active -ne $false) { throw 'Modal close barrier did not acknowledge active=false.' }
    $hostProcess.StandardInput.WriteLine('{"action":"vision-region","requestId":"test-still-no-dock"}')
    $stillNoDock = Read-HostEvent 'vision-region' 'test-still-no-dock'
    if ($stillNoDock.ok -ne $false) { throw 'Modal restoration unexpectedly enabled an undocked region.' }
    $hostProcess.StandardInput.WriteLine('{"action":"stop"}')
    if (-not $hostProcess.WaitForExit(5000)) { throw 'Native host did not stop.' }
    if ($hostProcess.ExitCode -ne 0) { throw "Native host failed: $($hostProcess.StandardError.ReadToEnd())" }
    [pscustomobject]@{
        result = 'PASS'
        checks = @('Bundled .NET runtime loads rebuilt host', 'No-dock region safely rejected', 'Modal open/close barriers correlate requestId', 'No-dock rejection preserved after modal', 'Host stops cleanly')
        noDockError = $noDock.error
        assembly = $assemblyPath
        sha256 = (Get-FileHash -LiteralPath $assemblyPath -Algorithm SHA256).Hash
    } | ConvertTo-Json -Depth 4
}
finally {
    if ($hostProcess.Id -and -not $hostProcess.HasExited) { $hostProcess.Kill() }
    $hostProcess.Dispose()
}
