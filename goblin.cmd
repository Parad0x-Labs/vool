@echo off
setlocal
call "%~dp0packaging\windows\goblin.cmd" %*
exit /b %ERRORLEVEL%
