@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul 2>nul
title Pindou Pattern Maker
set "PINDOU_HOME=%~dp0"
if "%PINDOU_HOME:~-1%"=="\" set "PINDOU_HOME=%PINDOU_HOME:~0,-1%"
if not defined PINDOU_PORT set "PINDOU_PORT=3210"
if not defined PINDOU_HOST set "PINDOU_HOST=0.0.0.0"
if not defined PINDOU_DATA_DIR set "PINDOU_DATA_DIR=%LOCALAPPDATA%\PindouPatternMaker\data"
set "PINDOU_PAUSE=1"
if defined PINDOU_NO_PAUSE set "PINDOU_PAUSE=0"
:parse_args
if "%~1"=="" goto args_done
if /i "%~1"=="--port" goto arg_port
if /i "%~1"=="--host" goto arg_host
if /i "%~1"=="--data-dir" goto arg_datadir
if /i "%~1"=="--no-pause" goto arg_nopause
if /i "%~1"=="--help" goto usage
if /i "%~1"=="-h" goto usage
echo [ERROR] Unknown argument: %~1
call :msg unknown_arg
goto usage_fail
:arg_port
set "PINDOU_PORT=%~2"
shift
shift
goto parse_args
:arg_host
set "PINDOU_HOST=%~2"
shift
shift
goto parse_args
:arg_datadir
set "PINDOU_DATA_DIR=%~2"
shift
shift
goto parse_args
:arg_nopause
set "PINDOU_PAUSE=0"
shift
goto parse_args
:args_done
if not exist "%PINDOU_HOME%\runtime\node.exe" goto err_node
if not exist "%PINDOU_HOME%\app\dist\server\index.js" goto err_entry
if not exist "%PINDOU_HOME%\app\web\dist\index.html" goto err_web
call :msg starting
"%PINDOU_HOME%\runtime\node.exe" "%PINDOU_HOME%\app\dist\server\index.js"
set "PINDOU_EXIT=%ERRORLEVEL%"
if not "%PINDOU_EXIT%"=="0" goto failed
exit /b 0
:err_node
echo [ERROR] Packaged Node runtime not found: "%PINDOU_HOME%\runtime\node.exe"
call :msg err_node
set "PINDOU_EXIT=1"
goto failed
:err_entry
echo [ERROR] Server entry not found: "%PINDOU_HOME%\app\dist\server\index.js"
call :msg err_entry
set "PINDOU_EXIT=1"
goto failed
:err_web
echo [ERROR] Web assets not found: "%PINDOU_HOME%\app\web\dist\index.html"
call :msg err_web
set "PINDOU_EXIT=1"
goto failed
:failed
echo.
call :msg failed
echo Exit code: %PINDOU_EXIT%
if "%PINDOU_PAUSE%"=="1" pause
exit /b %PINDOU_EXIT%
:usage
call :msg usage
exit /b 0
:usage_fail
if "%PINDOU_PAUSE%"=="1" pause
exit /b 2
:msg
type "%PINDOU_HOME%\launcher-msgs\%~1.txt"
exit /b 0
