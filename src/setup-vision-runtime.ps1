param([switch]$Repair)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path $PSScriptRoot -Parent
$runtimeDirectory = Join-Path $projectRoot 'runtime\vision-python'
$pythonPath = Join-Path $runtimeDirectory 'python.exe'
$requirementsPath = Join-Path $PSScriptRoot 'vision-requirements.txt'
$workerPath = Join-Path $PSScriptRoot 'vision_worker.py'
$runtimeWasCreated = $false
if (-not (Test-Path -LiteralPath $pythonPath -PathType Leaf)) {
    New-Item -ItemType Directory -Force -Path $runtimeDirectory | Out-Null
    $archivePath = Join-Path $runtimeDirectory 'python-3.12.10-embed-amd64.zip'
    Invoke-WebRequest -Uri 'https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip' -OutFile $archivePath
    Expand-Archive -LiteralPath $archivePath -DestinationPath $runtimeDirectory -Force
    $runtimeWasCreated = $true
}
@('python312.zip', '.', 'Lib/site-packages', 'import site') | Set-Content -LiteralPath (Join-Path $runtimeDirectory 'python312._pth') -Encoding ascii
if ($runtimeWasCreated -or $Repair) {
    & $pythonPath -c "import importlib.util,sys;sys.exit(0 if importlib.util.find_spec('pip') else 1)"
    if ($LASTEXITCODE -ne 0) {
        $bootstrapPath = Join-Path $runtimeDirectory 'get-pip.py'
        Invoke-WebRequest -Uri 'https://bootstrap.pypa.io/get-pip.py' -OutFile $bootstrapPath
        & $pythonPath $bootstrapPath --no-warn-script-location
        if ($LASTEXITCODE -ne 0) { throw 'Could not initialize pip inside the local vision runtime.' }
    }
    & $pythonPath -m pip install --upgrade --no-warn-script-location -r $requirementsPath
    if ($LASTEXITCODE -ne 0) { throw 'Could not install the pinned local vision dependencies.' }
}
$health = '{"id":"setup","command":"health"}' | & $pythonPath $workerPath
if ($LASTEXITCODE -ne 0) { throw 'The local vision runtime could not start. Run this script with -Repair.' }
$result = $health | ConvertFrom-Json
if (-not $result.ok -or -not $result.result.ready) { throw "The vision health check failed: $health" }
$result | ConvertTo-Json -Depth 4
