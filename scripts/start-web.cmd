@echo off
setlocal
for %%I in ("%~dp0..") do set "ROOT=%%~fI"

if not defined OPENCODE_MEMORY_HOME set "OPENCODE_MEMORY_HOME=%USERPROFILE%\.local\share\opencode\memory"
if not defined OPENCODE_MEMORY_PROJECT set "OPENCODE_MEMORY_PROJECT=%ROOT%"
if not defined OPENCODE_MEMORY_WEB_HOST set "OPENCODE_MEMORY_WEB_HOST=127.0.0.1"
if not defined OPENCODE_MEMORY_WEB_PORT set "OPENCODE_MEMORY_WEB_PORT=8788"

node "%ROOT%\src\web.mjs" %*
exit /b %ERRORLEVEL%
