@echo off
setlocal
pushd "%~dp0" || exit /b 1
chcp 65001 >nul
py -3 -c "import sys; sys.exit(sys.version_info < (3,10))" >nul 2>&1
if errorlevel 1 (
    python -X utf8 launch.py update
) else (
    py -3 -X utf8 launch.py update
)
set "result=%errorlevel%"
popd
if not "%result%"=="0" pause
exit /b %result%
