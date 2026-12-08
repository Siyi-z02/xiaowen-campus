@echo off
cd /d "%~dp0"
set "BUSY="
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":3000" ^| findstr "LISTENING"') do set "BUSY=%%a"
if defined BUSY exit /b 0
node server.js
