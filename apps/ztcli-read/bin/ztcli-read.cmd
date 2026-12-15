@echo off
node "%~dp0..\dist\ztcli-read.mjs" %*
exit /b %errorlevel%
