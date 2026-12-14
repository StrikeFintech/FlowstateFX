@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"
if not exist "_config.bat" ( echo [FlowStateFx] Missing _config.bat! Copy _config.example.bat to _config.bat. & pause & exit /b 1 )
call "_config.bat"
set LATEST_ZIP=
for /f "delims=" %%F in ('dir /b /o-d "FlowStateFx_v*_Direct.zip" 2^>nul') do ( set LATEST_ZIP=%%F & goto :found )
:found
if "%LATEST_ZIP%"=="" ( echo [FlowStateFx] No FlowStateFx_v*_Direct.zip found in %CD%. & pause & exit /b 1 )
echo [FlowStateFx] Deploying %LATEST_ZIP% to %VPS_USER%@%VPS_IP%:%VPS_APP_DIR% ...
ssh -i "%VPS_SSH_KEY%" %VPS_USER%@%VPS_IP% "mkdir -p %VPS_APP_DIR%"
scp -i "%VPS_SSH_KEY%" "%LATEST_ZIP%" %VPS_USER%@%VPS_IP%:%VPS_APP_DIR%/release.zip
ssh -i "%VPS_SSH_KEY%" %VPS_USER%@%VPS_IP% "cd %VPS_APP_DIR% && unzip -oq release.zip && rm -f release.zip && bash setup_vps.sh --domain %VPS_DOMAIN% --port %VPS_PORT%"
echo [FlowStateFx] Deployed: https://%VPS_DOMAIN%
pause
