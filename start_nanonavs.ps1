# NanoNavs Universal Mobile & Web Launcher
Write-Host "======================================================================" -ForegroundColor Cyan
Write-Host "       NanoNavs Road Intelligence — Universal Real-Time Engine       " -ForegroundColor Yellow
Write-Host "======================================================================" -ForegroundColor Cyan
Write-Host "Starting backend server on port 8000..." -ForegroundColor Green

Set-Location "$PSScriptRoot\agents\nanonavs-road-anomaly"
python server.py
