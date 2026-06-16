@echo off
chcp 65001 > nul
echo.
echo ==========================================
echo   LinuxView Desktop - 启动脚本
echo ==========================================
echo.

if not exist "node_modules" (
  echo [1/2] 首次运行，正在安装依赖...
  call npm install
  echo.
)

if not exist "frontend-dist" (
  echo [2/2] 前端构建产物不存在，正在构建...
  call npm run build
  echo.
)

echo 启动 LinuxView Desktop...
echo.
call npm start
