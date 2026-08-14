@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
echo 正在构建 Windows EXE……
if not exist "node_modules\esbuild" (
  echo 首次构建，正在安装构建依赖……
  call npm ci
  if errorlevel 1 goto :failed
)
call npm run build:exe
if errorlevel 1 goto :failed
echo.
echo 构建成功：%~dp0release\label-job.exe
pause
exit /b 0

:failed
echo.
echo 构建失败，请查看上方错误信息。
pause
exit /b 1
