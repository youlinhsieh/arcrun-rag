# go test -json を回して、失敗したテストの名前と出力を ::error 註解（匿名で読める）に出す。
# 用法：pwsh ci/507-helper/gotest.ps1 <標籤> <go test 的參數…>
$Label = [string]$args[0]
$GoArgs = @($args | Select-Object -Skip 1 | ForEach-Object { [string]$_ })
$ErrorActionPreference = 'Continue'
$raw = Join-Path $env:RUNNER_TEMP ("gotest-" + $Label + ".jsonl")
& go test -json @GoArgs *> $raw
$code = $LASTEXITCODE
$out = @{}; $failed = New-Object System.Collections.Generic.List[string]; $pkgFail = @()
foreach ($l in Get-Content $raw) {
  try { $e = $l | ConvertFrom-Json } catch { continue }
  if ($e.Action -eq 'output' -and $e.Test) { if (-not $out.ContainsKey($e.Test)) { $out[$e.Test] = New-Object System.Collections.Generic.List[string] }; $out[$e.Test].Add(($e.Output.TrimEnd())) }
  elseif ($e.Action -eq 'output' -and -not $e.Test) { if ($e.Output -match 'panic|FAIL|build failed|cannot') { $pkgFail += $e.Output.TrimEnd() } }
  elseif ($e.Action -eq 'fail' -and $e.Test) { $failed.Add($e.Test) }
}
Write-Output "[$Label] go test 結束碼 $code；失敗的測試 $($failed.Count) 個"
$failed | ForEach-Object { Write-Output "  FAIL $_" }
if ($code -ne 0) {
  $names = ($failed -join ' / ')
  Write-Output "::error title=$Label 失敗的測試共 $($failed.Count) 個::$names"
  $n = 0
  foreach ($t in ($failed | Select-Object -First 8)) {
    $lines = @($out[$t]); if ($lines.Count -gt 40) { $lines = $lines[($lines.Count - 40)..($lines.Count - 1)] }
    $body = ($lines -join "%0A"); if ($body.Length -gt 3500) { $body = $body.Substring($body.Length - 3500) }
    Write-Output "::error title=$Label $t::$body"
  }
  if ($pkgFail.Count -gt 0) { Write-Output ("::error title=$Label 套件層訊息::" + (($pkgFail | Select-Object -First 15) -join "%0A")) }
}
exit $code
