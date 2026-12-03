# NanoNavs Driver — One-Command Android APK Builder
# Builds a standalone installable Android APK using EAS Cloud or local Android SDK + JDK 17.
param(
    [switch]$LocalGradle
)

$ErrorActionPreference = "Stop"
Push-Location $PSScriptRoot

try {
    if (-not (Test-Path "node_modules")) {
        Write-Host "Installing npm dependencies in nanonavs-mobile..." -ForegroundColor Cyan
        npm install --legacy-peer-deps
    }

    if ($LocalGradle) {
        if (-not $env:ANDROID_HOME -and (Test-Path "$env:LOCALAPPDATA\Android\Sdk")) {
            $env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
        }
        $javaVer = (& java -version 2>&1 | Out-String)
        if ($javaVer -notmatch '"17\.' -and $javaVer -notmatch '"21\.') {
            Write-Host "Warning: Local Gradle builds require JDK 17 or 21. Found: $javaVer" -ForegroundColor Yellow
            Write-Host "Install Temurin JDK 17 or omit -LocalGradle to build in Expo EAS Cloud." -ForegroundColor Yellow
        }
        npx expo prebuild --platform android --clean
        Push-Location android
        .\gradlew.bat assembleRelease
        Pop-Location
        $apkOut = "android\app\build\outputs\apk\release\app-release.apk"
        if (Test-Path $apkOut) {
            New-Item -ItemType Directory -Force -Path "..\static\downloads" | Out-Null
            Copy-Item -Force $apkOut "..\static\downloads\NanoNavs-Driver.apk"
            Write-Host "Built and copied to static\downloads\NanoNavs-Driver.apk" -ForegroundColor Green
        }
    } else {
        Write-Host "Triggering standalone Android APK build via Expo EAS..." -ForegroundColor Cyan
        eas build -p android --profile preview
    }
} finally {
    Pop-Location
}
