@echo off
setlocal
set "WORKER=%~dp0..\..\dist\relaunch-worker.mjs"
if not exist "%WORKER%" exit /b 1

where node.exe >nul 2>&1
if %ERRORLEVEL%==0 goto :run_path_node
if exist "%APPDATA%\Antigravity\bin\agy-node.exe" goto :run_agy_node
if exist "%LOCALAPPDATA%\Programs\antigravity\Antigravity.exe" goto :run_electron_node
exit /b 1

:run_path_node
node.exe "%WORKER%" %*
exit /b %ERRORLEVEL%

:run_agy_node
"%APPDATA%\Antigravity\bin\agy-node.exe" "%WORKER%" %*
exit /b %ERRORLEVEL%

:run_electron_node
set "ELECTRON_RUN_AS_NODE=1"
"%LOCALAPPDATA%\Programs\antigravity\Antigravity.exe" "%WORKER%" %*
exit /b %ERRORLEVEL%
