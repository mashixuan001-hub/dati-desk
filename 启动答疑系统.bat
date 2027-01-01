@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 答疑分题台（公网版）
echo ============================================================
echo   答疑分题台 正在启动……
echo   稍等 5-15 秒，黑窗口里会出现一行「公网网址」，
echo   那个 https 开头的链接就是发给老师的网址。
echo ============================================================
echo.
where py >nul 2>nul
if %errorlevel%==0 (
    py app.py --tunnel
) else (
    python app.py --tunnel
)
echo.
echo 服务已停止。按任意键关闭窗口。
pause >nul
