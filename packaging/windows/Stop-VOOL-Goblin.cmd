@echo off
setlocal
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0goblin.ps1" stop %*
exit /b %ERRORLEVEL%
