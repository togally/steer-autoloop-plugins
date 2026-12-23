@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "NODE_OPTIONS="
set "NODE_PATH="
set "LAB_NODE="
set "ENTRY=%~dp0start-windows.mjs"
if exist "%~dp0lab\start-windows.mjs" set "ENTRY=%~dp0lab\start-windows.mjs"
for /f "delims=" %%I in ('"%SystemRoot%\System32\where.exe" $PATH:node.exe 2^>nul') do if not defined LAB_NODE (
  "%%I" -e "process.exit(Number(process.versions.node.split('.')[0])>=24?0:1)" >nul 2>&1
  if not errorlevel 1 set "LAB_NODE=%%I"
)
if not defined LAB_NODE (
  echo Node.js 24 or newer must be installed and available in PATH.
  goto fail
)
set "MODE="
if /I "%~n0"=="Verify" set "MODE=--verify"
if /I "%~1"=="--verify" set "MODE=--verify"
if /I "%~1"=="--check" set "MODE=--check"
"%LAB_NODE%" "%ENTRY%" %MODE%
if errorlevel 1 goto fail
if /I "%MODE%"=="--verify" if not defined CI pause
exit /b 0
:fail
if not defined CI pause
exit /b 1
