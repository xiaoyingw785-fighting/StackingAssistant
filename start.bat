@echo off
chcp 65001 >nul
title StackingAssistant v3.0 轻量化手机堆叠设计网关 (Web 模式)
cd /d "%~dp0"

if exist "occt-sidecar\occt_server.js" (
  echo 正在后台启动 OpenCASCADE B-Rep 几何侧车 ^(http://127.0.0.1:3081^) ...
  start "StackingAssistant OCCT Sidecar (3081)" /min node occt-sidecar\occt_server.js
) else (
  echo [提示] 未检测到 occt-sidecar\occt_server.js，仅启动主控网关。
)

echo 正在启动本地堆叠设计主控服务 ^(http://127.0.0.1:3080^) ...
start "" "http://127.0.0.1:3080"
node server.js
pause
