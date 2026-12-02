# NanoNavs Mobile Driver Rig — Expo React Native App

Standalone, downloadable cross-platform smartphone app built with **Expo & React Native** for the **NanoNavs Road Intelligence** network.

---

## 📱 Quick Start on Your Physical Phone (Expo Go)

You can launch and test this app on your physical iPhone or Android smartphone in **10 seconds** without compiling:

1. **Install Expo Go** on your smartphone:
   - [Android (Google Play Store)](https://play.google.com/store/apps/details?id=host.exp.exponent)
   - [iOS (Apple App Store)](https://apps.apple.com/app/expo-go/id982107779)
2. In this folder (`nanonavs-mobile`), install dependencies and start the Expo development server (clearing Metro cache):
   ```bash
   cd nanonavs-mobile
   npm install
   npx expo start -c
   ```
3. A QR code will appear in your terminal.
   - **Android**: Scan the QR code inside the **Expo Go** app.
   - **iOS**: Scan the QR code using your default **iPhone Camera app**, then tap "Open in Expo Go".

---

## 📦 How to Build a Downloadable Android Standalone APK

To generate a standalone `.apk` file that anyone can download and install directly on Android phones (without Expo Go):

1. **Install EAS CLI**:
   ```bash
   npm install -g eas-cli
   ```
2. **Log into Expo** (free account):
   ```bash
   eas login
   ```
3. **Trigger Standalone APK Build**:
   ```bash
   eas build -p android --profile preview
   ```
4. Expo Application Services (EAS) will compile the APK in the cloud and provide a direct **download link to your `.apk` file**. Transfer this file to any Android phone or distribute it to drivers!

---

## 🛰️ Background Telemetry Collection (Screen-Off / Other Apps)

The mobile rig uses `expo-task-manager` + `expo-location` Foreground Services (`backgroundTelemetry.js`) so drivers can **minimize the app, switch to Google Maps/calls, or lock their phone screen** without interrupting road telemetry:

- **Android**: Runs a persistent Foreground Service notification (`NanoNavs Telemetry Active`) with `ACCESS_BACKGROUND_LOCATION` and `FOREGROUND_SERVICE_LOCATION`.
- **iOS**: Uses `UIBackgroundModes: ["location", "fetch", "processing"]` and `AutomotiveNavigation` activity type (`showsBackgroundLocationIndicator: true`).
- **Offline Queue**: If mobile data drops in tunnels or rural zones, frames buffer safely in `AsyncStorage` (up to 500 frames) and auto-flush when connectivity returns.
- **Note on Standalone APK vs Expo Go**: Expo Go restricts some native background capabilities on iOS/Android. For full screen-off background collection in production, build a standalone APK/dev-build with `eas build -p android --profile preview` after running `npm install`.

---

## ⚙️ Connecting to Your NanoNavs Server

In the app, navigate to **Settings** (⚙️ bottom tab):
- **Cloud Vercel Backend**: `https://nanonavs.vercel.app` (Default)
- **Local PC Workstation**: `http://<YOUR_LAN_IP>:8000` (e.g. `http://10.110.204.220:8000`)

---

## 🎁 Single-Digit Rewards Architecture

- **Welcome Bonus**: +5 NanoPoints upon sign up or continuing as guest.
- **Driving Contribution**: +1 NanoPoint per kilometer recorded.
- **Road Hazard Flagging**: +2 NanoPoints per confirmed road defect.
- **Voucher Store (v3.0)**:
  - `Free 4-Wheel Tyre Alignment`: **200 pts**
  - `₹50 Off Coffee / Brew`: **240 pts**
  - `₹50 FASTag Highway Toll`: **300 pts**
  - `₹100 Fuel Cashback Voucher`: **500 pts**
  - `₹200 Full Vehicle Spa Wash`: **800 pts**
