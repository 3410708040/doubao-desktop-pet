@echo off
chcp 65001 >nul
setlocal

rem ============================================================
rem  Doubao Desktop Pet launcher
rem  Double click this file to start the pet.
rem  The Electron shell will auto start the Python backend.
rem ============================================================

set "ROOT=%~dp0"
set "SHELL_DIR=%ROOT%pet-shell"
set "ELECTRON=%SHELL_DIR%\node_modules\electron\dist\electron.exe"

if not exist "%ELECTRON%" (
  echo [ERROR] Electron not found:
  echo         %ELECTRON%
  echo         Please run:  cd /d "%SHELL_DIR%"  ^&^&  npm install
  pause
  exit /b 1
)

if not exist "%ROOT%Open-LLM-VTuber\.venv\Scripts\python.exe" (
  echo [ERROR] Python venv not found. Run scripts\setup-env.bat first.
  pause
  exit /b 1
)

start "" "%ELECTRON%" "%SHELL_DIR%"
exit /b 0
