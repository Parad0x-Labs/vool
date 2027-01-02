@echo off
setlocal
if exist "%~dp0packaging\windows\goblin.cmd" (
  call "%~dp0packaging\windows\goblin.cmd" %*
  exit /b %ERRORLEVEL%
)
node.exe --no-warnings "%~dp0src\launcher_ctl.mjs" %*
exit /b %ERRORLEVEL%
