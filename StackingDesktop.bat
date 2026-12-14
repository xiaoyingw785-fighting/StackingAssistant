@echo off
chcp 65001 >nul
title StackingAssistant Desktop v3.0 · 顶层堆叠与 B-Rep 精密协同客户端
cd /d "%~dp0"
echo ======================================================================
echo   StackingAssistant Desktop v3.0 · 正在拉起本地桌面宿主与几何内核...
echo   - Node IPC Gateway : http://127.0.0.1:3080/?desktop=1
echo   - OCCT B-Rep Kernel: http://127.0.0.1:3081/occt/health
echo ======================================================================
node desktop\desktop-launcher.js
if errorlevel 1 (
  echo.
  echo [提示] 桌面宿主异常退出，请检查上方日志。
  pause
)
