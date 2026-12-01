# desktop-sync.ps1 — 在無 broadFileSystemAccess 的側載 MSIX 套件身分下，實測：
#   1. 讀取桌面 %USERPROFILE%\Desktop\store_review_demo\Arcrun-Store-Demo-Guide.md
#   2. 寫入 %USERPROFILE%\Desktop\store_review_demo\.wiki（含 FILE_ATTRIBUTE_HIDDEN 隱藏屬性）與知識卡 / 00-INDEX.md
#   3. 透過 GitHub Secret STAGE_REVIEW_PASSWORD 連 youlin stage（ms-store-review@arcrun.dev）同步到 store_review_demo 庫
#   4. 雲端回讀 GET /portal/data/library-cards?library=store_review_demo 確認至少 1 張知識卡
# 票：inkstone/arcrun-rag#387（絕不放明碼密碼、所有機密一律 ::add-mask::）
param(
  [string]$Msix,
  [string]$Out
)
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force -Path $Out | Out-Null
function Log($m) { $line = "$(Get-Date -Format o)  $m"; Write-Host $line; Add-Content -Path "$Out\desktop-sync.log" -Value $line }

$stageCypher = 'https://arcrun-cypher-executor.arcrun-yuga3bse.workers.dev'
$reviewEmail = 'ms-store-review@arcrun.dev'
$targetLib   = 'store_review_demo'
$pw          = $env:STAGE_REVIEW_PASSWORD

if (-not $pw) {
  Log "DESKTOP-CHECK FAIL: STAGE_REVIEW_PASSWORD secret is empty"
  exit 1
}
Write-Host "::add-mask::$pw"

# 1) 找出已側載的 MSIX 套件身分
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [IO.Compression.ZipFile]::OpenRead($Msix)
try {
  $sr = New-Object IO.StreamReader($zip.GetEntry('AppxManifest.xml').Open())
  $manifestXml = [xml]$sr.ReadToEnd()
  $sr.Close()
} finally {
  $zip.Dispose()
}
$pkgName = $manifestXml.Package.Identity.Name
$pkg = Get-AppxPackage -Name $pkgName
if (-not $pkg) {
  Log "DESKTOP-CHECK FAIL: sideloaded package not installed"
  exit 1
}
$exeInPkg = Join-Path $pkg.InstallLocation 'Arcrun.exe'
Log "DESKTOP-CHECK INFO: using sideloaded PFN=$($pkg.PackageFamilyName)"

$failed = 0
try {
  # 2) 建立桌面示範資料夾與示範文件（資料夾名必須為 store_review_demo 以對齊 librarySlug）
  $desktopDir = [Environment]::GetFolderPath('Desktop')
  $demoDir    = Join-Path $desktopDir $targetLib
  Remove-Item -Recurse -Force $demoDir -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force -Path $demoDir | Out-Null

  $demoFile = Join-Path $demoDir 'Arcrun-Store-Demo-Guide.md'
  $demoBody = @"
# Arcrun Knowledge Base Demo Guide

## Overview
Arcrun is a desktop companion application that indexes user-selected local folders into structured Markdown knowledge cards stored in a hidden `.wiki` directory and synced to the user's Arcrun knowledge base.

## Key Capabilities
- Local Folder Indexing: Reads Markdown, text, and document files from folders explicitly selected by the user.
- Hidden `.wiki` Workspace: Stores generated knowledge cards and `00-INDEX.md` inside a hidden `.wiki` folder alongside the source files.
- Cloud Synchronization: Uploads structured cards to the assigned library (`store_review_demo`) so users can browse cards and ask grounded questions.
- Store Packaging: Uses `runFullTrust` and `internetClient` without requiring `broadFileSystemAccess`.

## Sample FAQ
- Where are original files kept? Original files remain on the user's local computer.
- How are updates delivered for the Microsoft Store edition? Updates are managed exclusively through Microsoft Store; in-app self-updating is disabled.
"@
  [IO.File]::WriteAllText($demoFile, $demoBody, (New-Object Text.UTF8Encoding($false)))
  Log "DESKTOP-CHECK INFO: created demo file $demoFile ($((Get-Item $demoFile).Length) bytes)"

  # 3) 以 STAGE_REVIEW_PASSWORD 向 youlin stage 換取連線設定（密碼零落地）
  $loginPayload = @{ email = $reviewEmail; password = $pw } | ConvertTo-Json -Compress
  $resp = Invoke-RestMethod -Method Post -Uri "$stageCypher/portal/daemon/config" -ContentType 'application/json' -Body $loginPayload -TimeoutSec 30
  if (-not $resp.success -or -not $resp.config -or -not $resp.config.kbdb_key -or -not $resp.config.namespace) {
    throw "daemon/config failed: success=$($resp.success) error=$($resp.error)"
  }
  $kbdbKey  = [string]$resp.config.kbdb_key
  $ns       = [string]$resp.config.namespace
  $cypher   = [string]$resp.config.cypher_url
  $instName = [string]$resp.config.instance_name
  if (-not $cypher) { $cypher = $stageCypher }

  Write-Host "::add-mask::$kbdbKey"
  Write-Host "::add-mask::$ns"
  Log "DESKTOP-CHECK PASS: /portal/daemon/config 200 OK (cypher=$cypher)"

  # 4) 寫入 %USERPROFILE%\.arcrun-rag\config.json（零密碼落地）
  $homeCfgDir = Join-Path $env:USERPROFILE '.arcrun-rag'
  New-Item -ItemType Directory -Force -Path $homeCfgDir | Out-Null
  $manifestBase = Join-Path $homeCfgDir 'manifest.json'
  $cfgPath      = Join-Path $homeCfgDir 'config.json'

  $libsMap = @{}
  $libsMap[$demoDir] = $targetLib
  $cfgObj = @{
    manifest  = $manifestBase
    extractor = 'workers-ai'
    library   = $targetLib
    accounts  = @(
      @{
        instance_name = $(if ($instName) { $instName } else { 'youlin-stage' })
        email         = $reviewEmail
        cypher_url    = $cypher
        namespace     = $ns
        kbdb_key      = $kbdbKey
        watch_folders = @($demoDir)
        libraries     = $libsMap
      }
    )
  }
  $cfgJson = $cfgObj | ConvertTo-Json -Depth 10
  [IO.File]::WriteAllText($cfgPath, $cfgJson, (New-Object Text.UTF8Encoding($false)))
  Log "DESKTOP-CHECK INFO: wrote $cfgPath (zero password on disk)"

  # 5) 在側載 MSIX 套件身分下執行一次完整同步（Arcrun.exe --collector direct --config ... --once）
  $syncWork = 'C:\probe\desktop-sync'
  Remove-Item -Recurse -Force $syncWork -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force -Path $syncWork | Out-Null
  $doneFile = "$syncWork\done.txt"
  $cmdArgs  = "/c `"`"$exeInPkg`" --collector direct --config `"$cfgPath`" --once 1> `"$syncWork\stdout.txt`" 2> `"$syncWork\stderr.txt`" & echo %ERRORLEVEL% > `"$doneFile`"`""
  Log "DESKTOP-CHECK INFO: invoking collector --once inside desktop package"
  Invoke-CommandInDesktopPackage -PackageFamilyName $pkg.PackageFamilyName -AppId Arcrun -Command 'cmd.exe' -Args $cmdArgs -PreventBreakaway

  $deadline = (Get-Date).AddSeconds(240)
  while (-not (Test-Path $doneFile) -and (Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 2
  }
  if (-not (Test-Path $doneFile)) {
    Stop-Process -Name Arcrun -Force -ErrorAction SilentlyContinue
    throw "collector --once timed out after 240s"
  }
  $exitCode = (Get-Content $doneFile -Raw).Trim()
  Log "DESKTOP-CHECK INFO: collector --once exited with code=$exitCode"
  foreach ($f in 'stdout.txt','stderr.txt') {
    if (Test-Path "$syncWork\$f") {
      $content = Get-Content "$syncWork\$f" -Raw -ErrorAction SilentlyContinue
      if ($content) {
        $safe = $content.Replace($kbdbKey, '***').Replace($ns, '***').Replace($pw, '***')
        Set-Content "$Out\collector-$f" $safe -Encoding UTF8
        ($safe -split "`n" | Select-Object -First 80) | ForEach-Object { Log "  [$f] $_" }
      }
    }
  }

  # 也驗證帶真實設定從 shell:AppsFolder 啟動 App 15 秒不當機
  $aumid = "$($pkg.PackageFamilyName)!Arcrun"
  Start-Process 'explorer.exe' "shell:AppsFolder\$aumid"
  Start-Sleep -Seconds 15
  $aliveWithCfg = @(Get-Process -Name Arcrun -ErrorAction SilentlyContinue).Count
  Log "DESKTOP-CHECK INFO: shell:AppsFolder launch with config alive=$aliveWithCfg"
  Stop-Process -Name Arcrun -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
  if ($aliveWithCfg -lt 1) {
    Log "DESKTOP-CHECK FAIL: App exited when launched with configured desktop folder"
    $failed++
  } else {
    Log "DESKTOP-CHECK PASS: App stays ALIVE with configured desktop folder"
  }

  # 6A) 硬斷言：manifest 記錄到 Arcrun-Store-Demo-Guide.md
  $manifests = @(Get-ChildItem -Path $homeCfgDir -Filter 'manifest*.json' -Force -ErrorAction SilentlyContinue)
  $manifestHit = $false
  foreach ($mf in $manifests) {
    $rawMf = Get-Content $mf.FullName -Raw -Encoding UTF8
    if ($rawMf -match 'Arcrun-Store-Demo-Guide\.md') {
      $manifestHit = $true
      Copy-Item $mf.FullName "$Out\$($mf.Name)" -Force
      Log "DESKTOP-CHECK PASS: manifest $($mf.Name) recorded Arcrun-Store-Demo-Guide.md"
    }
  }
  if (-not $manifestHit) {
    Log "DESKTOP-CHECK FAIL: no manifest*.json recorded Arcrun-Store-Demo-Guide.md (found $($manifests.Count) files)"
    $failed++
  }

  # 6B) 硬斷言：Desktop\store_review_demo\.wiki 存在且含 FILE_ATTRIBUTE_HIDDEN
  $wikiDir = Join-Path $demoDir '.wiki'
  if (-not (Test-Path -LiteralPath $wikiDir)) {
    Log "DESKTOP-CHECK FAIL: $wikiDir does not exist"
    $failed++
  } else {
    $wikiItem = Get-Item -LiteralPath $wikiDir -Force
    $attrs = $wikiItem.Attributes
    $isHidden = (($attrs -band [IO.FileAttributes]::Hidden) -ne 0)
    Log "DESKTOP-CHECK INFO: .wiki attributes=$attrs isHidden=$isHidden"
    if ($isHidden) {
      Log "DESKTOP-CHECK PASS: .wiki exists with FILE_ATTRIBUTE_HIDDEN"
    } else {
      Log "DESKTOP-CHECK FAIL: .wiki missing FILE_ATTRIBUTE_HIDDEN (attrs=$attrs)"
      $failed++
    }

    # 6C) 硬斷言：.wiki 內產出 00-INDEX.md 與至少 1 張知識卡 .md
    $wikiFiles = @(Get-ChildItem -LiteralPath $wikiDir -Recurse -Force -Filter '*.md' -ErrorAction SilentlyContinue)
    $wikiNames = @($wikiFiles | ForEach-Object { $_.Name })
    Log "DESKTOP-CHECK INFO: .wiki markdown files ($($wikiFiles.Count)): $($wikiNames -join ', ')"
    $hasIndex = ($wikiNames -contains '00-INDEX.md')
    $cardFiles = @($wikiFiles | Where-Object { $_.Name -ne '00-INDEX.md' })
    if ($hasIndex -and $cardFiles.Count -ge 1) {
      Log "DESKTOP-CHECK PASS: .wiki contains 00-INDEX.md and $($cardFiles.Count) knowledge card(s)"
    } else {
      Log "DESKTOP-CHECK FAIL: expected 00-INDEX.md + >=1 card, got hasIndex=$hasIndex cards=$($cardFiles.Count)"
      $failed++
    }
  }

  # 6D) 硬斷言：雲端回讀 GET /portal/data/library-cards?library=store_review_demo 至少 1 張卡
  $headers = @{
    'Authorization'      = "Bearer $kbdbKey"
    'X-Arcrun-Namespace' = $ns
  }
  $cloudUrl = "$cypher/portal/data/library-cards?library=$targetLib"
  $cloudResp = Invoke-RestMethod -Method Get -Uri $cloudUrl -Headers $headers -TimeoutSec 30
  $cardCount = [int]$cloudResp.total
  Log "DESKTOP-CHECK INFO: cloud library-cards success=$($cloudResp.success) library=$($cloudResp.library) total=$cardCount count=$($cloudResp.count) has_index_card=$($cloudResp.has_index_card)"
  if ($cloudResp.success -and $cardCount -ge 1) {
    Log "DESKTOP-CHECK PASS: cloud library '$targetLib' has $cardCount card(s)"
  } else {
    Log "DESKTOP-CHECK FAIL: cloud library '$targetLib' readback failed or empty (total=$cardCount)"
    $failed++
  }
} finally {
  # 清理側載套件、測試憑證與本機設定檔（不留任何 token 在 runner 磁碟）
  Stop-Process -Name Arcrun -Force -ErrorAction SilentlyContinue
  if ($pkg) { Remove-AppxPackage $pkg.PackageFullName -ErrorAction SilentlyContinue }
  Remove-Item -Recurse -Force "$env:USERPROFILE\.arcrun-rag" -ErrorAction SilentlyContinue
  Get-ChildItem "$env:APPDATA" -Directory -Filter 'Arcrun*' -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
  Get-ChildItem 'Cert:\LocalMachine\TrustedPeople','Cert:\LocalMachine\Root','Cert:\CurrentUser\My' | Where-Object FriendlyName -eq 'msix-probe' | Remove-Item -ErrorAction SilentlyContinue
}

Set-Content "$Out\result.txt" "desktop_sync_failed=$failed"
if ($failed -gt 0) {
  Log "DESKTOP-CHECK SUMMARY: FAILED ($failed assertion(s))"
  exit 1
}
Log "DESKTOP-CHECK SUMMARY: ALL PASS"
