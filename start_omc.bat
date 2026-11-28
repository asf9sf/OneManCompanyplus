@echo off
setlocal
cd /d "%~dp0"

REM ============================================================
REM  OneManCompany launcher  v0.7.113
REM
REM  Deliberately pure ASCII + CRLF.
REM  Chinese text in .bat files gets mangled by the OEM codepage
REM  (936 on zh-CN Windows), and the resulting garbage can break
REM  command parsing / execute unintended lines.
REM ============================================================

set "UV_CACHE_DIR=%~dp0uv_cache"
set "UV_PYTHON_INSTALL_DIR=%~dp0uv_python"
set "UV_TOOL_DIR=%~dp0uv_tools"
set "UV_LINK_MODE=copy"

set "HOST=0.0.0.0"
set "PORT=8010"

set "PY=%~dp0.venv\Scripts\python.exe"
set "APPDIR=%~dp0"

if not exist "%PY%" goto noenv

echo ============================================================
echo   One Man Company  v0.7.113
echo ------------------------------------------------------------
echo   URL   : http://127.0.0.1:%PORT%
echo   Phone: same WiFi, open the "Mobile panel" URL printed below
echo          (an 8-digit access code is required on first visit)
echo   Data  : %APPDIR%\.onemancompany
echo   Python: %PY%
echo ============================================================
echo.
echo   First run:
echo     1. open the URL above in a browser
echo     2. top-right gears icon  -  API Connections
echo     3. expand "Custom Provider"
echo     4. fill Base URL (must end with /v1), API Key, Model
echo     5. click Save, then restart this script
echo.

cd /d "%APPDIR%"
"%PY%" -m onemancompany.main

echo.
echo [server exited]
pause
exit /b 0

:noenv
echo [ERROR] Virtual environment not found:
echo         %PY%
echo.
echo   Create it first:
echo     cd /d "%~dp0"
echo     uv venv .venv --python 3.12
echo     uv pip install -e .
pause
exit /b 1
