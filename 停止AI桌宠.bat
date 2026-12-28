@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion

rem ============================================================
rem  Doubao Desktop Pet stopper
rem  Double click this file to close the pet and its backend.
rem  It only kills the PID recorded by the shell, never other
rem  Electron/Python processes.
rem ============================================================

set "ROOT=%~dp0"
set "PIDFILE=%ROOT%pet-shell\userdata\shell.pid"
set "PID="

if exist "%PIDFILE%" (
  set /p PID=<"%PIDFILE%"
)

if defined PID (
  echo Killing pet shell pid=!PID!
  taskkill /PID !PID! /T /F >nul 2>&1
  del /q "%PIDFILE%" >nul 2>&1
) else (
  echo No pid file found, skip shell.
)

echo Cleaning up backend ...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | Where-Object { $_.CommandLine -like '*doubao-desktop-pet*run_server.py*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1

echo Stopped.
