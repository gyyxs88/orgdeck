@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0" || exit /b 1
if exist "config.cmd" call "config.cmd"
setlocal EnableDelayedExpansion
if not defined PORT set "PORT=18800"

call :wait_for_port 1
if errorlevel 2 goto invalid_port
if not errorlevel 1 (
    echo OrgDeck 已在运行（端口 !PORT!）。
    goto open_browser
)

where.exe /q node.exe
if errorlevel 1 (
    echo 未找到 Node.js，请安装 Node.js 22.15 或更新版本并加入 PATH。
    exit /b 1
)
set "HOST=127.0.0.1"
echo 正在启动 OrgDeck，地址为 http://127.0.0.1:!PORT!
start "OrgDeck 服务 (!PORT!)" /min node.exe src/server.mjs
if errorlevel 1 exit /b 1

call :wait_for_port 60
if errorlevel 1 (
    echo 未等到 OrgDeck 端口就绪，请查看 OrgDeck 服务窗口。
    exit /b 1
)
echo OrgDeck 已启动。

:open_browser
start "" "http://127.0.0.1:!PORT!"
exit /b %errorlevel%

:invalid_port
echo PORT 必须为 1 到 65535 之间的端口号。
exit /b 2

:wait_for_port
set "ORGDECK_PORT_CHECK_ATTEMPTS=%~1"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command ^
    "if ($env:PORT -notmatch '^[0-9]{1,5}$' -or [int]$env:PORT -lt 1 -or [int]$env:PORT -gt 65535) { exit 2 };" ^
    "$attempts = [int]$env:ORGDECK_PORT_CHECK_ATTEMPTS;" ^
    "for ($i = 0; $i -lt $attempts; $i++) {" ^
    "  $client = New-Object Net.Sockets.TcpClient;" ^
    "  try { if ($client.ConnectAsync('127.0.0.1', [int]$env:PORT).Wait(200) -and $client.Connected) { exit 0 } }" ^
    "  catch {} finally { $client.Dispose() };" ^
    "  if ($i + 1 -lt $attempts) { Start-Sleep -Milliseconds 250 }" ^
    "}; exit 1"
exit /b %errorlevel%
