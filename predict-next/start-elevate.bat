@echo off
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath (Join-Path (Get-Location) 'start.bat') -Verb RunAs"
