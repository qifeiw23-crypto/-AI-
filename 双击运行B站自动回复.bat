@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title B站自动回复

echo ============================================================
echo B站自动回复启动器
echo 首次运行会自动下载运行环境和 Chromium，请保持网络畅通。
echo 登录信息只保存在本机 user-data 目录，不会上传到仓库。
echo ============================================================

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-and-run.ps1"
set "EXIT_CODE=%ERRORLEVEL%"

echo.
if not "%EXIT_CODE%"=="0" echo 程序异常退出，错误码：%EXIT_CODE%
echo 程序已停止，按任意键关闭窗口。
pause >nul
exit /b %EXIT_CODE%

