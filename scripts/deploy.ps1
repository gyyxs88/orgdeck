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

Write-Host "==> OrgDeck 发布流程: $SourceDir -> $TargetDir (端口 $Port)" -ForegroundColor Cyan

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

# 2. 检查目标服务是否正在执行活跃 Agent 任务
Write-Host '[2/6] 检查正式环境健康状态与活跃任务...'
$healthUrl = "http://127.0.0.1:$Port/api/health"
$wasRunning = $false
try {
  $health = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2 -ErrorAction Stop
  $wasRunning = $true
  $activeCount = @($health.active).Count
  if ($activeCount -gt 0 -and -not $Force) {
    throw "正式环境当前有 $activeCount 个 Agent 正在执行任务，已中止发布以防腰斩线上任务。请等待完成或加 -Force 强制发布。"
  }
} catch [System.Net.WebException] {
  # 未运行，正常继续
} catch {
  if ($_.Exception.Message -match '正在执行任务') { throw }
}

# 3. 备份正式数据库 (保留最近 10 份)
Write-Host '[3/6] 准备目标目录并备份正式数据库...'
New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
$dataDir = Join-Path $TargetDir 'data'
$backupDir = Join-Path $TargetDir 'backups'
$dbPath = Join-Path $dataDir 'hub.sqlite'
if (Test-Path -LiteralPath $dbPath) {
  New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $backupFile = Join-Path $backupDir "hub-$stamp.sqlite"
  # 若服务已停则直接复制，若运行中则使用 SQLite backup/复制三文件确保一致
  Copy-Item -LiteralPath $dbPath -Destination $backupFile -Force
  foreach ($ext in @('-wal', '-shm')) {
    if (Test-Path -LiteralPath ($dbPath + $ext)) {
      Copy-Item -LiteralPath ($dbPath + $ext) -Destination ($backupFile + $ext) -Force
    }
  }
  $oldBackups = Get-ChildItem -LiteralPath $backupDir -Filter 'hub-*.sqlite' | Sort-Object LastWriteTime -Descending | Select-Object -Skip 10
  foreach ($old in $oldBackups) {
    Remove-Item -LiteralPath $old.FullName -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath ($old.FullName + '-wal') -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath ($old.FullName + '-shm') -Force -ErrorAction SilentlyContinue
  }
  Write-Host "    已备份数据库至 $backupFile"
}

# 4. 停止正在运行的正式服务
Write-Host '[4/6] 检查并停止旧的正式服务...'
$conns = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if ($conns) {
  foreach ($pidVal in ($conns.OwningProcess | Sort-Object -Unique)) {
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$pidVal" -ErrorAction SilentlyContinue
    if ($proc -and $proc.Name -eq 'node.exe' -and $proc.CommandLine -match 'src[/\\]server\.mjs') {
      Stop-Process -Id $pidVal -Force -ErrorAction SilentlyContinue
      Write-Host "    已停止旧进程 PID $pidVal"
    }
  }
  Start-Sleep -Milliseconds 600
}

# 5. 精准同步运行时代码（绝不碰 data/、backups/、config.cmd）
Write-Host '[5/6] 同步运行时代码到正式目录...'
$targetSrc = Join-Path $TargetDir 'src'
if (Test-Path -LiteralPath $targetSrc) {
  Remove-Item -LiteralPath $targetSrc -Recurse -Force
}
Copy-Item -LiteralPath (Join-Path $SourceDir 'src') -Destination $targetSrc -Recurse -Force
foreach ($file in @('package.json', 'Start-OrgDeck.cmd', 'Stop-OrgDeck.cmd', 'README.md')) {
  $srcFile = Join-Path $SourceDir $file
  if (Test-Path -LiteralPath $srcFile) {
    Copy-Item -LiteralPath $srcFile -Destination (Join-Path $TargetDir $file) -Force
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
[IO.File]::WriteAllText((Join-Path $TargetDir 'VERSION.json'), $versionJson, [Text.UTF8Encoding]::new($false))

# 6. 启动正式服务并做健康检查
if ($NoStart) {
  Write-Host '[6/6] 已按参数跳过启动 (-NoStart)，发布完成。' -ForegroundColor Green
  exit 0
}

Write-Host "[6/6] 启动正式服务 (http://127.0.0.1:$Port) 并验证健康状态..."
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = 'node.exe'
$psi.Arguments = 'src/server.mjs'
$psi.WorkingDirectory = $TargetDir
$psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Minimized
$psi.UseShellExecute = $true
$envBackup = $env:PORT
$env:PORT = [string]$Port
try {
  [System.Diagnostics.Process]::Start($psi) | Out-Null
} finally {
  if ($null -eq $envBackup) { Remove-Item Env:PORT -ErrorAction SilentlyContinue } else { $env:PORT = $envBackup }
}

$ready = $false
for ($i = 0; $i -lt 40; $i++) {
  Start-Sleep -Milliseconds 250
  try {
    $res = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2 -ErrorAction Stop
    if ($res.ok) { $ready = $true; break }
  } catch { }
}
if (-not $ready) { throw "正式服务启动超时，未能连上 $healthUrl" }

Write-Host "==> OrgDeck 发布成功！版本 $($versionInfo.version) ($($versionInfo.commit)) 已运行于 http://127.0.0.1:$Port" -ForegroundColor Green
