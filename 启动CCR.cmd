@echo off
cd /d "%~dp0"
if not exist "node_modules\electron\dist\electron.exe" (
  echo Electron is missing. Run npm install in this folder first.
  pause
  exit /b 1
)
start "CCR" /b "node_modules\electron\dist\electron.exe" .
