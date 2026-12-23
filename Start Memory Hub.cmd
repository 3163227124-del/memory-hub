@echo off
setlocal
cd /d "%~dp0"
set "MH_NODE=node"
if exist "runtime\node.exe" set "MH_NODE=%~dp0runtime\node.exe"
"%MH_NODE%" -e "if(Number(process.versions.node.split('.')[0])<24)process.exit(1)"
if errorlevel 1 (
  echo Please use the complete portable folder or install Node.js 24 LTS.
  pause
  exit /b 1
)
"%MH_NODE%" scripts\launch.mjs
if errorlevel 1 pause
