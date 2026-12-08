@echo off
chcp 65001 >nul
title Xiaowen Campus QA - Stop
cd /d "%~dp0"

echo.
echo  Stopping service on port 3000 ...
echo.

set "KILLED="
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":3000" ^| findstr "LISTENING"') do (
  echo  [i] Killing PID %%a ...
  taskkill /F /PID %%a >nul 2>&1
  set "KILLED=1"
)

if defined KILLED (
  echo.
  echo  [OK] Service stopped. Port 3000 is now free.
) else (
  echo  [i] Nothing is running on port 3000.
)

echo.
ping -n 3 127.0.0.1 >nul
