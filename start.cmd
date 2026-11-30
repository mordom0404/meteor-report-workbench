@echo off
setlocal
chcp 65001 >nul
set "APP_DIR=%~dp0"
title Meteor Report Workbench

if not exist "%APP_DIR%logs" mkdir "%APP_DIR%logs" 2>nul
set "START_LOG=%APP_DIR%logs\start-cmd.log"
>"%START_LOG%" echo [%date% %time%] start.cmd invoked, dir=%APP_DIR%

set "NODE_CMD=node"
"%NODE_CMD%" -v >nul 2>nul
if errorlevel 1 (
  if exist "%ProgramFiles%\nodejs\node.exe" (
    set "NODE_CMD=%ProgramFiles%\nodejs\node.exe"
  )
)
"%NODE_CMD%" -v >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js was not found.
  echo Install Node.js 18+ or make sure "node" is in PATH.
  >>"%START_LOG%" echo [%date% %time%] ERROR node not found
  echo.
  pause
  exit /b 1
)

echo Starting Meteor Report Workbench...
echo Directory: %APP_DIR%
echo.
"%NODE_CMD%" "%APP_DIR%server.js"
set "EXITCODE=%ERRORLEVEL%"
echo.
echo Server stopped with exit code %EXITCODE%.
>>"%START_LOG%" echo [%date% %time%] server exited with code %EXITCODE%
echo Press any key to close this window.
pause
