[CmdletBinding()]
param(
  [string]$TargetDir = 'D:\orgdeck',
  [int]$Port = 18800,
  [switch]$SkipTests,
  [switch]$Force,
  [switch]$NoStart
)

$ErrorActionPreference = 'Stop'
$SourceDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$TargetDirFull = [IO.Path]::GetFullPath($TargetDir).TrimEnd('\', '/')

function Resolve-TargetConfig {
  param([string]$Dir)
  $cfg = @{ DataDir = (Join-Path $Dir 'data'); Port = $null }
  $configCmd = Join-Path $Dir 'config.cmd'
  if (-not (Test-Path -LiteralPath $configCmd)) { return $cfg }
  $lines = Get-Content -LiteralPath $configCmd -Encoding UTF8 -ErrorAction SilentlyContinue
  foreach ($line in $lines) {
    $trimmed = $line.Trim()
    if ($trimmed -match '^(?i)set\s+"?AGENT_HUB_DATA_DIR=([^"\r\n]+)"?\s*$') {
      $raw = $Matches[1].Trim().Replace('%~dp0', ($Dir + '\'))
      if ($raw) {
        $cfg.DataDir = if ([IO.Path]::IsPathRooted($raw)) { $raw } else { [IO.Path]::GetFullPath((Join-Path $Dir $raw)) }
      }
    }
    if ($trimmed -match '^(?i)set\s+"?PORT=(\d+)"?\s*$') {
      $cfg.Port = [int]$Matches[1]
    }
  }
  return $cfg
}

$targetConfig = Resolve-TargetConfig -Dir $TargetDirFull
if (-not $PSBoundParameters.ContainsKey('Port') -and $targetConfig.Port) {
  $Port = $targetConfig.Port
}

Write-Host "==> OrgDeck 发布流程: $SourceDir -> $TargetDirFull (端口 $Port)" -ForegroundColor Cyan

# 1. 运行全量单元测试
if (-not $SkipTests) {
  Write-Host '[1/6] 运行全量回归测试 (npm test)...'
  Push-Location $SourceDir
  try {
    & npm test
    if ($LASTEXITCODE -ne 0) { throw '单元测试未通过，已终止发布。' }
  } finally {
    Pop-Location
  }
} else {
  Write-Host '[1/6] 已按参数跳过测试 (-SkipTests)' -ForegroundColor Yellow
}

# 2. 检查目标服务身份、数据目录与活跃任务
Write-Host '[2/6] 检查正式环境健康状态、进程身份与活跃任务...'
$healthUrl = "http://127.0.0.1:$Port/api/health"
$oldPid = $null
$dataDir = $targetConfig.DataDir
try {
  $health = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2 -ErrorAction Stop
  if ($health.root) {
    $liveRoot = [IO.Path]::GetFullPath([string]$health.root).TrimEnd('\', '/')
    if (-not $liveRoot.Equals($TargetDirFull, [StringComparison]::OrdinalIgnoreCase) -and -not $Force) {
      throw "端口 $Port 当前由另一目录的服务监听 ($liveRoot)，与目标目录 ($TargetDirFull) 不一致，已中止发布。如需覆盖请加 -Force。"
    }
  }
  if ($health.pid) { $oldPid = [int]$health.pid }
  if ($health.dataDir) {
    $rawDataDir = [string]$health.dataDir
    $dataDir = if ([IO.Path]::IsPathRooted($rawDataDir)) { $rawDataDir } else { [IO.Path]::GetFullPath((Join-Path $TargetDirFull $rawDataDir)) }
  }
  $activeCount = @($health.active).Count
  if ($activeCount -gt 0 -and -not $Force) {
    throw "正式环境当前有 $activeCount 个 Agent 正在执行任务，已中止发布以防腰斩线上任务。请等待完成或加 -Force 强制发布。"
  }
} catch [System.Net.WebException] {
  # 未运行，正常继续
} catch {
  if ($_.Exception.Message -match '正在执行任务|不一致') { throw }
}

# 3. 先停止旧的正式服务并确认退出（彻底冻结写入，避免备份窗口竞态）
Write-Host '[3/6] 停止旧的正式服务并确认进程退出...'
$targetPids = New-Object System.Collections.Generic.HashSet[int]
$conns = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if ($conns) {
  $listeningPids = @($conns.OwningProcess | Sort-Object -Unique | ForEach-Object { [int]$_ })
  if ($oldPid -and ($listeningPids -notcontains $oldPid) -and -not $Force) {
    throw "健康接口声明的 PID ($oldPid) 与端口 $Port 实际监听进程 ($($listeningPids -join ',')) 不一致，已中止发布。"
  }
  foreach ($pidVal in $listeningPids) {
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$pidVal" -ErrorAction SilentlyContinue
    if (-not $proc) { continue }
    $isNodeHub = ($proc.Name -eq 'node.exe' -and $proc.CommandLine -match 'src[/\\]server\.mjs')
    if ($isNodeHub) {
      [void]$targetPids.Add($pidVal)
    } elseif (-not $Force) {
      throw "端口 $Port 被非 OrgDeck 进程占用 (PID $pidVal, $($proc.Name))，已中止发布。"
    }
  }
}
foreach ($pidVal in $targetPids) {
  & taskkill.exe /PID $pidVal 2>$null | Out-Null
  $exited = $false
  for ($w = 0; $w -lt 40; $w++) {
    if (-not (Get-Process -Id $pidVal -ErrorAction SilentlyContinue)) { $exited = $true; break }
    Start-Sleep -Milliseconds 200
  }
  if (-not $exited) {
    Stop-Process -Id $pidVal -Force -ErrorAction SilentlyContinue
    for ($w = 0; $w -lt 25; $w++) {
      if (-not (Get-Process -Id $pidVal -ErrorAction SilentlyContinue)) { $exited = $true; break }
      Start-Sleep -Milliseconds 200
    }
  }
  if (-not $exited) {
    throw "旧进程 PID $pidVal 无法退出，已中止发布以防数据库损坏。"
  }
  Write-Host "    已确认旧进程退出：PID $pidVal"
}

# 4. 在服务完全静止后生成一致快照 (VACUUM INTO 参数绑定 + quick_check 校验，兼容 PS 5.1 & 7+)
Write-Host '[4/6] 生成并校验正式数据库一致快照...'
New-Item -ItemType Directory -Force -Path $TargetDirFull | Out-Null
$backupDir = Join-Path $TargetDirFull 'backups'
$dbPath = Join-Path $dataDir 'hub.sqlite'
$snapshotScript = Join-Path $SourceDir 'scripts\snapshot-db.mjs'
if (Test-Path -LiteralPath $dbPath) {
  New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $backupFile = Join-Path $backupDir "hub-$stamp.sqlite"
  $tempBackup = "$backupFile.tmp"
  Remove-Item -LiteralPath $tempBackup -Force -ErrorAction SilentlyContinue
  try {
    & node $snapshotScript $dbPath $tempBackup
    if ($LASTEXITCODE -ne 0) { throw "SQLite 一致快照生成失败（退出码 $LASTEXITCODE）" }
    Move-Item -LiteralPath $tempBackup -Destination $backupFile -Force
  } catch {
    Remove-Item -LiteralPath $tempBackup -Force -ErrorAction SilentlyContinue
    throw
  }
  $oldBackups = Get-ChildItem -LiteralPath $backupDir -Filter 'hub-*.sqlite' | Sort-Object LastWriteTime -Descending | Select-Object -Skip 10
  foreach ($old in $oldBackups) {
    Remove-Item -LiteralPath $old.FullName -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath ($old.FullName + '-wal') -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath ($old.FullName + '-shm') -Force -ErrorAction SilentlyContinue
  }
  Write-Host "    已生成并校验一致快照：$backupFile"
}

# 5. 精准同步运行时代码（绝不碰 data/、backups/、config.cmd）
Write-Host '[5/6] 同步运行时代码到正式目录...'
$targetSrc = Join-Path $TargetDirFull 'src'
if (Test-Path -LiteralPath $targetSrc) {
  Remove-Item -LiteralPath $targetSrc -Recurse -Force
}
Copy-Item -LiteralPath (Join-Path $SourceDir 'src') -Destination $targetSrc -Recurse -Force
foreach ($file in @('package.json', 'Start-OrgDeck.cmd', 'Stop-OrgDeck.cmd', 'README.md')) {
  $srcFile = Join-Path $SourceDir $file
  if (Test-Path -LiteralPath $srcFile) {
    Copy-Item -LiteralPath $srcFile -Destination (Join-Path $TargetDirFull $file) -Force
  }
}

$pkg = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $SourceDir 'package.json') | ConvertFrom-Json
$commit = (& git -C $SourceDir rev-parse --short HEAD 2>$null)
$branch = (& git -C $SourceDir rev-parse --abbrev-ref HEAD 2>$null)
$dirty = [bool](& git -C $SourceDir status --porcelain 2>$null)
$versionInfo = [ordered]@{
  name       = $pkg.name
  version    = $pkg.version
  commit     = if ($commit) { $commit.Trim() } else { 'unknown' }
  branch     = if ($branch) { $branch.Trim() } else { 'unknown' }
  dirty      = $dirty
  deployedAt = (Get-Date).ToString('o')
  port       = $Port
}
$versionJson = $versionInfo | ConvertTo-Json -Depth 4
[IO.File]::WriteAllText((Join-Path $TargetDirFull 'VERSION.json'), $versionJson, [Text.UTF8Encoding]::new($false))

# 6. 启动正式服务并校验新实例身份与版本
if ($NoStart) {
  Write-Host '[6/6] 已按参数跳过启动 (-NoStart)，发布完成。' -ForegroundColor Green
  exit 0
}

Write-Host "[6/6] 启动正式服务 (http://127.0.0.1:$Port) 并校验新实例身份..."
$portOverride = if ($PSBoundParameters.ContainsKey('Port')) { "set `"PORT=$Port`" & " } else { '' }
$startCmd = "cmd.exe /c (if exist config.cmd call config.cmd) & ${portOverride}(if not defined PORT set `"PORT=$Port`") & set `"HOST=127.0.0.1`" & start `"OrgDeck 服务 ($Port)`" /min node.exe src/server.mjs"
$created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
  CommandLine      = $startCmd
  CurrentDirectory = $TargetDirFull
}
if ($created.ReturnValue -ne 0) { throw "启动正式服务失败，错误码：$($created.ReturnValue)" }

$readyHealth = $null
for ($i = 0; $i -lt 120; $i++) {
  Start-Sleep -Milliseconds 250
  try {
    $res = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2 -ErrorAction Stop
    if (-not $res.ok -or -not $res.pid -or -not $res.root -or -not $res.version -or -not $res.version.deployedAt) { continue }
    if ($null -ne $oldPid -and [int]$res.pid -eq $oldPid) { continue }
    $liveRoot = [IO.Path]::GetFullPath([string]$res.root).TrimEnd('\', '/')
    if (-not $liveRoot.Equals($TargetDirFull, [StringComparison]::OrdinalIgnoreCase)) { continue }
    if ($res.version.deployedAt -ne $versionInfo.deployedAt) { continue }
    $readyHealth = $res
    break
  } catch { }
}
if (-not $readyHealth) { throw "正式服务启动超时或身份校验未通过，未能连上预期实例 $healthUrl" }

Write-Host "==> OrgDeck 发布成功！新实例 PID $($readyHealth.pid)，版本 $($versionInfo.version) ($($versionInfo.commit)) 已运行于 http://127.0.0.1:$Port" -ForegroundColor Green
