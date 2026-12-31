@echo off
setlocal
chcp 65001 >nul
if not exist "%~dp0.git" (
    echo ZIP 下载版请重新下载，解压到新文件夹并运行 Install.cmd。
    echo https://github.com/Lele-bigLe/codex-fingerprint/archive/refs/heads/main.zip
    pause
    exit /b 1
)
(
    git -C "%~dp0." pull --ff-only
    if errorlevel 1 (
        echo 更新未完成。请检查 Git、网络或本地改动，当前依赖仍保留。
        pause
        exit /b 1
    )
    call "%~dp0Install.cmd"
    if errorlevel 1 exit /b 1
    exit /b 0
)
