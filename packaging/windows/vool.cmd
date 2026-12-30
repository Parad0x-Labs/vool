@echo off
setlocal
set "VOOL_DIR=%~dp0"
set "VOOL_ENTRY=%VOOL_DIR%bin\vool.mjs"
if not exist "%VOOL_ENTRY%" (
  if exist "%VOOL_DIR%vool.mjs" (
    set "VOOL_ENTRY=%VOOL_DIR%vool.mjs"
  ) else if exist "%VOOL_DIR%resources\runtime\bin\vool.mjs" (
    set "VOOL_ENTRY=%VOOL_DIR%resources\runtime\bin\vool.mjs"
  ) else if defined LOCALAPPDATA (
    if exist "%LOCALAPPDATA%\VOOL\resources\runtime\bin\vool.mjs" (
      set "VOOL_ENTRY=%LOCALAPPDATA%\VOOL\resources\runtime\bin\vool.mjs"
    )
  )
)
if not exist "%VOOL_ENTRY%" (
  echo [ERROR] Unable to locate bin\vool.mjs relative to "%VOOL_DIR%". 1>&2
  exit /b 1
)

set "VOOL_NODE="
if exist "%VOOL_DIR%vool-goblin-node.exe" (
  set "VOOL_NODE=%VOOL_DIR%vool-goblin-node.exe"
) else if exist "%VOOL_DIR%..\..\vool-goblin-node.exe" (
  set "VOOL_NODE=%VOOL_DIR%..\..\vool-goblin-node.exe"
) else if exist "%VOOL_DIR%..\..\..\vool-goblin-node.exe" (
  set "VOOL_NODE=%VOOL_DIR%..\..\..\vool-goblin-node.exe"
) else if defined LOCALAPPDATA (
  if exist "%LOCALAPPDATA%\VOOL\vool-goblin-node.exe" (
    set "VOOL_NODE=%LOCALAPPDATA%\VOOL\vool-goblin-node.exe"
  )
)

if not defined VOOL_NODE goto :try_path_node
"%VOOL_NODE%" --no-warnings --max-old-space-size=256 "%VOOL_ENTRY%" %*
exit /b %ERRORLEVEL%

:try_path_node
where node.exe >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Bundled vool-goblin-node.exe not found and Node.js ^>= 22.13.0 is not on PATH. 1>&2
  exit /b 1
)
node.exe -e "const p=process.versions.node.split('.').map(Number);process.exit(p[0]>22||(p[0]===22&&p[1]>=13)?0:2)" >nul 2>nul
if errorlevel 1 (
  echo [ERROR] VOOL CLI requires Node.js ^>= 22.13.0 with built-in node:sqlite. 1>&2
  exit /b 1
)
node.exe --no-warnings --max-old-space-size=256 "%VOOL_ENTRY%" %*
exit /b %ERRORLEVEL%
