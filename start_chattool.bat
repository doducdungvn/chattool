@echo off
chcp 65001 >nul
title Zalo ^& Telegram Dual Chat Tool
cd /d "%~dp0"

if not exist "node_modules" (
  echo [Init] Dang cai dat thu vien Node.js...
  call npm install --no-audit --no-fund
)

echo.
echo =========================================================
echo   Khoi dong Zalo + Telegram Dual Web Chat (Port 5090)
echo   Mo trinh duyet tai: http://localhost:5090
echo =========================================================
echo.

start "" "http://localhost:5090"
node server/index.js
pause
