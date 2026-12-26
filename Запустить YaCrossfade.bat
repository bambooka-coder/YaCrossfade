@echo off
chcp 65001 >nul
title YaCrossfade DJ Player
cd /d "%~dp0"

set "NODE_BIN=node"
if exist "runtime\node.exe" (
  set "NODE_BIN=runtime\node.exe"
) else (
  where node >nul 2>nul
  if errorlevel 1 (
    echo [ОШИБКА] Node.js не найден. Установите Node.js 20+ с https://nodejs.org
    pause
    exit /b 1
  )
)

if not exist "node_modules" (
  echo Установка зависимостей...
  call npm install
)

echo Запуск YaCrossfade Player на http://localhost:3456 ...
start "" cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:3456"
"%NODE_BIN%" server/index.js
pause
