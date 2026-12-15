@echo off
node "%~dp0..\dist\ztcli-write.mjs" %*
exit /b %errorlevel%
