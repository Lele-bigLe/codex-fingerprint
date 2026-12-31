@echo off
setlocal
chcp 65001 >nul
title Codex 模型指纹检测
set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
where.exe /q pwsh.exe && set "PS=pwsh.exe"
if "%~1"=="" set "CODEX_FPD_PAUSE=1"
"%PS%" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0codex模型指纹检测.ps1" %*
set "result=%errorlevel%"
if "%~1"=="" pause >nul
exit /b %result%
