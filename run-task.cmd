@echo off
chcp 65001 >nul
powershell.exe -NoLogo -NoExit -ExecutionPolicy Bypass -File "%~dp0run-dashboard.ps1" %*
