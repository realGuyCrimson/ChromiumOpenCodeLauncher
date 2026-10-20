@echo off
rem Entry point the browser starts for the native messaging host.
rem stdout is the protocol stream: nothing may be echoed to it.
rem node-path.txt is written by scripts\install.ps1; without it, "node" from PATH is used.
setlocal
set "NODE=node"
if exist "%~dp0node-path.txt" set /p NODE=<"%~dp0node-path.txt"
"%NODE%" "%~dp0native-host\src\host.js" %*
