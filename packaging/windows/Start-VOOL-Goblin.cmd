@echo off
setlocal
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0goblin.ps1" start -OpenBrowser %*
exit /b %ERRORLEVEL%
