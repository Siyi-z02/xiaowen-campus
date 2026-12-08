@echo off
chcp 65001 >nul
title Xiaowen Campus QA - Start
cd /d "%~dp0"

echo.
echo  ==============================================
echo    Xiaowen Campus QA  ^|  AI Campus Assistant
echo  ==============================================
echo.

set "BUSY="
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":3000" ^| findstr "LISTENING"') do set "BUSY=%%a"

if defined BUSY (
  echo  [i] Port 3000 is used by PID %BUSY%, stopping old service...
  taskkill /F /PID %BUSY% >nul 2>&1
  ping -n 2 127.0.0.1 >nul
  echo  [i] Old service stopped.
) else (
  echo  [i] Port 3000 is free.
)

echo  [i] Starting server...
echo.

node server.js

echo.
echo  Server stopped. Press any key to close this window.
pause >nul
