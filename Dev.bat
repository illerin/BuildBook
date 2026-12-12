@echo off
setlocal
cd /d "%~dp0"

echo.
echo ===========================
echo  BuildBook Local Build Menu
echo ===========================
echo.
echo 1. Run the app (development mode, rebuilds as files change)
echo 2. Build the installer
echo 3. Run all tests
echo.
choice /c 123 /n /m "Choose 1, 2 or 3: "
set "pick=%errorlevel%"
echo.

rem Pick up dependency changes (a no-op when nothing changed).
call npm install
if errorlevel 1 goto failed

if "%pick%"=="1" goto dev
if "%pick%"=="2" goto build
if "%pick%"=="3" goto test

:dev
echo Close any running BuildBook first: only one copy can run at a time.
call npm run tauri dev
goto finished

:build
call npm run tauri build -- --bundles nsis
if errorlevel 1 (
    echo.
    echo If the only error above is about TAURI_SIGNING_PRIVATE_KEY, the installer
    echo was still built; that key is only needed for published updates.
)
echo.
echo Installer folder: %~dp0src-tauri\target\release\bundle\nsis
goto finished

:test
call npm test
if errorlevel 1 goto failed
call cargo test --manifest-path src-tauri\Cargo.toml
if errorlevel 1 goto failed
echo.
echo All tests passed.
goto finished

:failed
echo.
echo The step above failed.
pause
exit /b 1

:finished
echo.
pause
