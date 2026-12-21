@echo off
chcp 65001 >nul 2>nul
title Pindou Pattern Maker
call "%~dp0pindou.cmd" %*
exit /b %ERRORLEVEL%
