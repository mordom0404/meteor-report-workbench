@echo off
setlocal
cd /d "%~dp0"
set PORT=8787
for /f "delims=" %%p in ('node -p "require('./config.json').port || 8787" 2^>nul') do set PORT=%%p

echo Stopping process listening on port %PORT% ...
set FOUND=0
for /f "tokens=5" %%a in ('netstat -ano ^| findstr /r /c:":%PORT% .*LISTENING"') do (
  set FOUND=1
  echo Killing PID %%a
  taskkill /PID %%a /F >nul 2>nul
)

if "%FOUND%"=="0" echo No listener found on port %PORT%.
echo Done.
echo Press any key to close this window.
pause >nul
