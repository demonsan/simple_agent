@echo off
rem simple-agent for cmd.exe and PATH use: delegates to the PowerShell 5.1 wrapper (UTF-8 aware).
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0simple-agent.ps1" %*
exit /b %ERRORLEVEL%
