@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"
title Predict Next Char - Classroom Vote
chcp 65001 >nul 2>&1

set "NODE_EXE="
if exist "%~dp0runtime\node.exe" set "NODE_EXE=%~dp0runtime\node.exe"

if not defined NODE_EXE (
  for /f "delims=" %%I in ('where node 2^>nul') do (
    if not defined NODE_EXE set "NODE_EXE=%%I"
  )
)
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"

if not defined NODE_EXE (
  echo [1/2] Node runtime not found. Downloading portable copy ...
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\get-node.ps1"
  if exist "%~dp0runtime\node.exe" set "NODE_EXE=%~dp0runtime\node.exe"
)

if not defined NODE_EXE (
  echo.
  echo  ERROR: Node.js runtime not found.
  echo  Fix: put node.exe into the "runtime" folder next to this file, then run again.
  echo.
  pause
  exit /b 1
)

rem ---- allow LAN access if running as administrator (failure is harmless) ----
net session >nul 2>&1
if not errorlevel 1 (
  netsh advfirewall firewall show rule name="PredictNextChar" >nul 2>&1
  if errorlevel 1 (
    netsh advfirewall firewall add rule name="PredictNextChar" dir=in action=allow protocol=TCP localport=8080-8092 >nul 2>&1
  )
)

"%NODE_EXE%" "%~dp0server\server.js" %*
set "CODE=%errorlevel%"
echo.
if not "%CODE%"=="0" echo Server exited with code %CODE%.
echo Service stopped. Press any key to close.
pause >nul
