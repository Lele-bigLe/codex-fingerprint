@echo off
setlocal
call "%~dp0Start.cmd" -Install
set "result=%errorlevel%"
pause
exit /b %result%
