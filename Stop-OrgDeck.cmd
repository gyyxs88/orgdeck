@echo off
setlocal EnableExtensions
chcp 65001 >nul
cd /d "%~dp0" || exit /b 1
if exist "config.cmd" call "config.cmd"
if not defined PORT set "PORT=18800"

"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command ^
    "$port = [int]$env:PORT;" ^
    "$conns = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $port -State Listen -ErrorAction SilentlyContinue;" ^
    "if (-not $conns) { Write-Output ('OrgDeck 未在端口 ' + $port + ' 运行。'); exit 0 };" ^
    "foreach ($pidVal in ($conns.OwningProcess | Sort-Object -Unique)) {" ^
    "  $proc = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $pidVal) -ErrorAction SilentlyContinue;" ^
    "  if ($proc -and $proc.Name -eq 'node.exe' -and $proc.CommandLine -match 'src[/\\]server\.mjs') {" ^
    "    Stop-Process -Id $pidVal -Force -ErrorAction SilentlyContinue;" ^
    "    Write-Output ('已停止 OrgDeck 服务 (PID ' + $pidVal + ', 端口 ' + $port + ')');" ^
    "  } else {" ^
    "    Write-Output ('跳过端口 ' + $port + ' 上的非 OrgDeck 进程 (PID ' + $pidVal + ')');" ^
    "  }" ^
    "}"
exit /b %errorlevel%
