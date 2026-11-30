@echo off
cd /d "%~dp0"
if not exist node_modules\electron\cli.js (
  call npm.cmd ci
  if errorlevel 1 goto :failed
)
call npm.cmd start
if not errorlevel 1 exit /b 0
:failed
echo Cindy Remote Desktop could not start. Review the error above.
pause
exit /b 1
