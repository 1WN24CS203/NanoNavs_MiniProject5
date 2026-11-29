@echo off
title NanoNavs Road Intelligence — Universal App
echo ======================================================================
echo          NanoNavs Road Intelligence — Universal Real-Time Engine
echo ======================================================================
echo Starting backend server on port 8000...
echo.
cd /d "%~dp0agents\nanonavs-road-anomaly"
python server.py
pause
