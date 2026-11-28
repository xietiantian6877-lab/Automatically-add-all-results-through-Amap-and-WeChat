param([Parameter(Mandatory=$true)][string]$InputFile, [Parameter(Mandatory=$true)][string]$WorkingDirectory)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$zipFile = Join-Path $WorkingDirectory 'input.zip'
Copy-Item -LiteralPath $InputFile -Destination $zipFile
Expand-Archive -LiteralPath $zipFile -DestinationPath $WorkingDirectory -Force
$shared = @()
$sharedPath = Join-Path $WorkingDirectory 'xl\sharedStrings.xml'
if (Test-Path -LiteralPath $sharedPath) {
  [xml]$sharedXml = Get-Content -LiteralPath $sharedPath -Raw -Encoding UTF8
  $shared = @($sharedXml.sst.si | ForEach-Object { $_.InnerText })
}
[xml]$sheet = Get-Content -LiteralPath (Join-Path $WorkingDirectory 'xl\worksheets\sheet1.xml') -Raw -Encoding UTF8
$rows = @()
foreach ($row in @($sheet.worksheet.sheetData.row)) {
  $values = @{}
  foreach ($cell in @($row.c)) {
    $reference = [string]$cell.r
    if ($reference -notmatch '^([A-Z]+)') { continue }
    $letters = $Matches[1]
    $column = 0
    foreach ($ch in $letters.ToCharArray()) { $column = ($column * 26) + ([int][char]$ch - [int][char]'A' + 1) }
    $value = if ([string]$cell.t -eq 's') { $shared[[int]$cell.v] } elseif ([string]$cell.t -eq 'inlineStr') { $cell.is.InnerText } else { [string]$cell.v }
    $values[$column] = [string]$value
  }
  $maxColumn = if ($values.Count) { ($values.Keys | Measure-Object -Maximum).Maximum } else { 0 }
  $result = for ($i = 1; $i -le $maxColumn; $i++) { if ($values.ContainsKey($i)) { $values[$i] } else { '' } }
  $rows += ,@($result)
}
ConvertTo-Json -InputObject @($rows) -Depth 4 -Compress
