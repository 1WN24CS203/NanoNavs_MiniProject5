import { AppState, Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { Accelerometer, Gyroscope } from 'expo-sensors';

export const BACKGROUND_LOCATION_TASK = 'NANONAVS_BACKGROUND_TELEMETRY_TASK';

const STORAGE_TRIP_KEY = '@nanonavs_active_trip';
const STORAGE_QUEUE_KEY = '@nanonavs_pending_frames';
const STORAGE_SERVER_KEY = '@nanonavs_server_url';
const MAX_QUEUED_FRAMES = 500;
const FRAME_THROTTLE_MS = 250;
const STATIONARY_HEARTBEAT_MS = 15000; // Save cellular/CPU battery when parked or stopped
const UI_NOTIFY_THROTTLE_MS = 250; // Prevent 20fps React Native re-renders
const CALIBRATION_WARMUP_MS = 4000;
const PHONE_HANDLING_OMEGA_THRESHOLD = 3.2; // rad/s (~183 deg/s) allows normal bus sway
const MIN_VEHICLE_SPEED_KMH = 2.0; // Matches backend crawling traffic support (>= 2 km/h)

// ── Module-Level Headless Telemetry State ────────────────────────────────────

let telemetryState = {
  tripActive: false,
  tripId: null,
  userId: 'guest_driver',
  authToken: null,
  serverUrl: 'https://nanonavs.vercel.app',
  startTime: null,
  backgroundMode: 'standby', // 'standby' | 'background_service' | 'foreground_fallback'
  permissionLabel: 'Not checked',
  speed: 0,
  verticalG: 1.0,
  gyroVal: 0.0,
  acousticDb: 68,
  roadScore: 100,
  handlingAlert: false,
  packetsStreamed: 0,
  queuedPackets: 0,
  tripDistanceKm: 0.0,
  hazardsCount: 0,
  detectedAnomalies: [],
  lastGps: null,
  lastUpdateTs: null,
};

let gravityEst = null;
let latestAccel = { x: 0, y: 0, z: 1.0 };
let latestGyro = { x: 0, y: 0, z: 0 };
let accelSub = null;
let gyroSub = null;
let foregroundLocSub = null;
let flushTimer = null;
let appStateSub = null;
let lastSentMs = 0;
let lastUiNotifyMs = 0;
let currentAppState = AppState?.currentState || 'active';

function applyAdaptiveSensorIntervals() {
  const isMoving = (telemetryState.speed || 0) >= MIN_VEHICLE_SPEED_KMH;
  const inBg = currentAppState !== 'active';
  try {
    // Active motion: 120ms (8.3Hz in foreground, 160ms in locked/background); Stationary: 600ms sleep
    Accelerometer.setUpdateInterval(isMoving ? (inBg ? 160 : 120) : 600);
    Gyroscope.setUpdateInterval(isMoving ? (inBg ? 280 : 150) : 800);
  } catch (e) {}
}

function ensureAppStateListener() {
  if (appStateSub || typeof AppState?.addEventListener !== 'function') return;
  appStateSub = AppState.addEventListener('change', async (nextState) => {
    currentAppState = nextState;
    if (!telemetryState.tripActive) return;
    applyAdaptiveSensorIntervals();
    if (nextState === 'background' || nextState === 'inactive') {
      await persistTripState();
      await flushOfflineFrames();
    } else if (nextState === 'active') {
      startImuListeners();
      await flushOfflineFrames();
      notifyListeners(true);
    }
  });
}

function removeAppStateListener() {
  if (appStateSub) {
    try {
      appStateSub.remove();
    } catch (e) {}
    appStateSub = null;
  }
}
let isFlushing = false;
let stateHydrated = false;

const listeners = new Set();

function notifyListeners(force = false) {
  // Never re-render React components while app is backgrounded or screen is locked (battery optimization)
  if (!force && currentAppState !== 'active') return;
  const now = Date.now();
  if (!force && (now - lastUiNotifyMs) < UI_NOTIFY_THROTTLE_MS) return;
  lastUiNotifyMs = now;
  const snapshot = { ...telemetryState };
  listeners.forEach((cb) => {
    try {
      cb(snapshot);
    } catch (e) {
      // ignore subscriber errors
    }
  });
}

export function subscribeTelemetryState(callback) {
  listeners.add(callback);
  callback({ ...telemetryState });
  return () => listeners.delete(callback);
}

export function getTelemetrySnapshot() {
  return { ...telemetryState };
}

export async function setConfiguredServerUrl(url) {
  const clean = (url || 'https://nanonavs.vercel.app').trim().replace(/\/+$/, '');
  telemetryState.serverUrl = clean;
  try {
    await AsyncStorage.setItem(STORAGE_SERVER_KEY, clean);
  } catch (e) {}
  notifyListeners();
}

// ── Persistence Helpers ──────────────────────────────────────────────────────

async function persistTripState() {
  try {
    if (!telemetryState.tripActive) {
      await AsyncStorage.removeItem(STORAGE_TRIP_KEY);
      return;
    }
    await AsyncStorage.setItem(
      STORAGE_TRIP_KEY,
      JSON.stringify({
        tripActive: telemetryState.tripActive,
        tripId: telemetryState.tripId,
        userId: telemetryState.userId,
        serverUrl: telemetryState.serverUrl,
        startTime: telemetryState.startTime,
        backgroundMode: telemetryState.backgroundMode,
        packetsStreamed: telemetryState.packetsStreamed,
        tripDistanceKm: telemetryState.tripDistanceKm,
        hazardsCount: telemetryState.hazardsCount,
        roadScore: telemetryState.roadScore,
        lastGps: telemetryState.lastGps,
        speed: telemetryState.speed,
        detectedAnomalies: telemetryState.detectedAnomalies.slice(-50),
      })
    );
  } catch (e) {
    // Non-fatal persistence fallback
  }
}

export async function hydrateTelemetryState() {
  if (stateHydrated) return getTelemetrySnapshot();
  try {
    const [savedServer, savedTrip, savedQueue] = await Promise.all([
      AsyncStorage.getItem(STORAGE_SERVER_KEY),
      AsyncStorage.getItem(STORAGE_TRIP_KEY),
      AsyncStorage.getItem(STORAGE_QUEUE_KEY),
    ]);

    if (savedServer) {
      telemetryState.serverUrl = savedServer;
    }
    if (savedQueue) {
      const q = JSON.parse(savedQueue);
      if (Array.isArray(q)) {
        telemetryState.queuedPackets = q.length;
      }
    }
    if (savedTrip) {
      const parsed = JSON.parse(savedTrip);
      if (parsed && parsed.tripActive) {
        telemetryState = {
          ...telemetryState,
          ...parsed,
          tripActive: true,
        };
      }
    }
    stateHydrated = true;
    notifyListeners();
  } catch (e) {
    stateHydrated = true;
  }
  return getTelemetrySnapshot();
}

// ── Math Utilities ───────────────────────────────────────────────────────────

function haversineKm(lat1, lon1, lat2, lon2) {
  if (lat1 == null || lon1 == null || lat2 == null || lon2 == null) return 0;
  const R = 6371;
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function computeRoadScore(anomalies, distanceKm) {
  if (!anomalies || anomalies.length === 0) return 100;
  const totalWeight = anomalies.reduce((acc, a) => {
    const sev = a?.severity || 'moderate';
    return acc + (sev === 'critical' ? 3.5 : sev === 'high' ? 2.0 : 1.0);
  }, 0);
  const density = totalWeight / Math.max(1.0, distanceKm || 1.0);
  const deduct = Math.min(45, Math.round(5.5 * Math.log1p(density * 0.3)));
  return Math.max(55, 100 - deduct);
}

// ── Offline Queue & Frame Streaming ──────────────────────────────────────────

async function enqueueOfflineFrame(frame) {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_QUEUE_KEY);
    const queue = raw ? JSON.parse(raw) : [];
    queue.push(frame);
    if (queue.length > MAX_QUEUED_FRAMES) {
      queue.splice(0, queue.length - MAX_QUEUED_FRAMES);
    }
    await AsyncStorage.setItem(STORAGE_QUEUE_KEY, JSON.stringify(queue));
    telemetryState.queuedPackets = queue.length;
  } catch (e) {}
}

export async function flushOfflineFrames() {
  if (isFlushing) return 0;
  isFlushing = true;
  let flushed = 0;
  try {
    const raw = await AsyncStorage.getItem(STORAGE_QUEUE_KEY);
    if (!raw) return 0;
    const queue = JSON.parse(raw);
    if (!Array.isArray(queue) || queue.length === 0) {
      telemetryState.queuedPackets = 0;
      return 0;
    }

    const remaining = [];
    for (let i = 0; i < queue.length; i++) {
      const frame = queue[i];
      try {
        const headers = { 'Content-Type': 'application/json' };
        if (telemetryState.authToken && telemetryState.authToken !== 'guest_token') {
          headers['Authorization'] = `Bearer ${telemetryState.authToken}`;
        }
        const res = await fetch(`${telemetryState.serverUrl}/api/trip/frame`, {
          method: 'POST',
          headers,
          body: JSON.stringify(frame),
        });
        if (!res.ok) {
          remaining.push(...queue.slice(i));
          break;
        }
        const data = await res.json();
        flushed++;
        telemetryState.packetsStreamed += 1;
        if (data.detected && data.anomaly && (frame.speed_kmh || 0) >= MIN_VEHICLE_SPEED_KMH) {
          telemetryState.hazardsCount += 1;
          telemetryState.detectedAnomalies.push(data.anomaly);
          telemetryState.roadScore = computeRoadScore(
            telemetryState.detectedAnomalies,
            telemetryState.tripDistanceKm
          );
        }
      } catch (err) {
        remaining.push(...queue.slice(i));
        break;
      }
    }

    await AsyncStorage.setItem(STORAGE_QUEUE_KEY, JSON.stringify(remaining));
    telemetryState.queuedPackets = remaining.length;
    if (flushed > 0) {
      await persistTripState();
      notifyListeners();
    }
  } catch (e) {
  } finally {
    isFlushing = false;
  }
  return flushed;
}

async function sendTelemetryFrame(frame) {
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (telemetryState.authToken && telemetryState.authToken !== 'guest_token') {
      headers['Authorization'] = `Bearer ${telemetryState.authToken}`;
    }
    const res = await fetch(`${telemetryState.serverUrl}/api/trip/frame`, {
      method: 'POST',
      headers,
      body: JSON.stringify(frame),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    telemetryState.packetsStreamed += 1;
    telemetryState.lastUpdateTs = Date.now();

    if (data.detected && data.anomaly && (frame.speed_kmh || 0) >= MIN_VEHICLE_SPEED_KMH) {
      telemetryState.hazardsCount += 1;
      telemetryState.detectedAnomalies.push(data.anomaly);
      telemetryState.roadScore = computeRoadScore(
        telemetryState.detectedAnomalies,
        telemetryState.tripDistanceKm
      );
    }
    return true;
  } catch (e) {
    await enqueueOfflineFrame(frame);
    return false;
  }
}

function buildCurrentFrame(gpsOverride) {
  const gps = gpsOverride || telemetryState.lastGps || {
    latitude: 12.9716,
    longitude: 77.5946,
    altitude_m: 920,
    heading: 0,
  };
  return {
    trip_id: telemetryState.tripId || `EXP-${Date.now()}`,
    user_id: telemetryState.userId || 'guest_driver',
    timestamp: Date.now() / 1000,
    latitude: gps.latitude,
    longitude: gps.longitude,
    altitude_m: gps.altitude_m || 0,
    heading: gps.heading || 0,
    accel_x: latestAccel.x,
    accel_y: latestAccel.y,
    accel_z: latestAccel.z,
    gyro_x: latestGyro.x,
    gyro_y: latestGyro.y,
    gyro_z: latestGyro.z,
    speed_kmh: telemetryState.speed,
    decibel_level: telemetryState.acousticDb,
    dominant_frequency_hz: 120,
    route_name: 'Expo Mobile Background Telemetry',
    packets_count: telemetryState.packetsStreamed + 1,
    anomalies_count: telemetryState.hazardsCount || 0,
    distance_km: telemetryState.tripDistanceKm || 0,
    sensor_state: telemetryState.backgroundMode === 'background_service' ? 'Background Service' : 'Expo Foreground',
  };
}

// ── IMU Sensor Listeners (Headless Safe) ─────────────────────────────────────

function startImuListeners() {
  if (accelSub && gyroSub) return;
  try {
    applyAdaptiveSensorIntervals();
    accelSub = Accelerometer.addListener((data) => {
      const ax = data.x || 0;
      const ay = data.y || 0;
      const az = data.z !== undefined ? data.z : 1.0;

      // Initialize gravity from first real reading so tilted phones never spike on trip start
      if (!gravityEst) {
        gravityEst = { x: ax, y: ay, z: az };
      } else {
        gravityEst.x = 0.96 * gravityEst.x + 0.04 * ax;
        gravityEst.y = 0.96 * gravityEst.y + 0.04 * ay;
        gravityEst.z = 0.96 * gravityEst.z + 0.04 * az;
      }

      const dynX = ax - gravityEst.x;
      const dynY = ay - gravityEst.y;
      const dynZ = az - gravityEst.z;

      // Earth-vertical gravity-aligned shock projection (captures tilted/pocket bumps accurately)
      const gNorm = Math.sqrt(gravityEst.x ** 2 + gravityEst.y ** 2 + gravityEst.z ** 2) || 1.0;
      const verticalShockG =
        dynX * (gravityEst.x / gNorm) +
        dynY * (gravityEst.y / gNorm) +
        dynZ * (gravityEst.z / gNorm);

      const now = Date.now();
      const inWarmup = telemetryState.startTime && (now - telemetryState.startTime) < CALIBRATION_WARMUP_MS;
      const effectiveZ = inWarmup ? 1.0 : parseFloat((1.0 + verticalShockG).toFixed(3));

      latestAccel = {
        x: inWarmup ? 0.0 : parseFloat(dynX.toFixed(3)),
        y: inWarmup ? 0.0 : parseFloat(dynY.toFixed(3)),
        z: effectiveZ,
      };
      telemetryState.verticalG = parseFloat(effectiveZ.toFixed(2));
      telemetryState.acousticDb = 66 + Math.round(Math.min(24, Math.abs(inWarmup ? 0 : verticalShockG) * 35));

      // Battery-aware dispatch: only send rapid frames when vehicle is moving (>= 2 km/h);
      // when stationary/parked, back off to 15s keepalive heartbeat to preserve battery & radio.
      const isMoving = (telemetryState.speed || 0) >= MIN_VEHICLE_SPEED_KMH;
      const shockMag = inWarmup ? 0 : Math.abs(verticalShockG);
      const shouldDispatch =
        telemetryState.tripActive &&
        !inWarmup &&
        (isMoving
          ? ((shockMag >= 0.26 && now - lastSentMs >= FRAME_THROTTLE_MS) || now - lastSentMs >= 1200)
          : (now - lastSentMs >= STATIONARY_HEARTBEAT_MS));

      if (shouldDispatch) {
        lastSentMs = now;
        const frame = buildCurrentFrame();
        sendTelemetryFrame(frame).then(() => {
          notifyListeners();
        });
      } else {
        notifyListeners();
      }
    });

    gyroSub = Gyroscope.addListener((data) => {
      latestGyro = {
        x: data.x || 0,
        y: data.y || 0,
        z: data.z || 0,
      };
      const omega = Math.sqrt(latestGyro.x ** 2 + latestGyro.y ** 2 + latestGyro.z ** 2);
      telemetryState.gyroVal = parseFloat(omega.toFixed(2));
      telemetryState.handlingAlert = omega >= PHONE_HANDLING_OMEGA_THRESHOLD;
      notifyListeners();
    });
  } catch (err) {
    // Sensors unavailable on simulator/web
  }
}

function stopImuListeners() {
  if (accelSub) {
    accelSub.remove();
    accelSub = null;
  }
  if (gyroSub) {
    gyroSub.remove();
    gyroSub = null;
  }
}

// ── Shared GPS Location Processor (Foreground & Background) ──────────────────

async function processLocationBatch(locations) {
  if (!locations || locations.length === 0) return;

  await hydrateTelemetryState();
  if (!telemetryState.tripActive) return;

  // Ensure IMU listeners remain attached if OS woke the headless JS task
  startImuListeners();

  for (const loc of locations) {
    const coords = loc?.coords;
    if (!coords) continue;

    const { latitude, longitude, altitude, speed, heading, accuracy } = coords;
    const acc = accuracy || 50;

    let speedKmh = 0;
    if (speed !== null && speed !== undefined && !Number.isNaN(speed) && speed >= 0) {
      speedKmh = Math.round(speed * 3.6);
    } else if (telemetryState.lastGps) {
      const dtSec = Math.max(0.5, (Date.now() - (telemetryState.lastUpdateTs || Date.now())) / 1000);
      const distKm = haversineKm(
        telemetryState.lastGps.latitude,
        telemetryState.lastGps.longitude,
        latitude,
        longitude
      );
      if (distKm * 1000 >= 5 && acc <= 35) {
        speedKmh = Math.round((distKm / dtSec) * 3600);
      }
    }

    if (telemetryState.lastGps && acc <= 40) {
      const deltaKm = haversineKm(
        telemetryState.lastGps.latitude,
        telemetryState.lastGps.longitude,
        latitude,
        longitude
      );
      // Filter impossible jumps (>0.5 km per second) and stationary indoor drift (<4m)
      if (deltaKm * 1000 >= 4 && deltaKm < 0.5 && speedKmh >= MIN_VEHICLE_SPEED_KMH) {
        telemetryState.tripDistanceKm = parseFloat(
          (telemetryState.tripDistanceKm + deltaKm).toFixed(3)
        );
      }
    }

    telemetryState.speed = speedKmh;
    applyAdaptiveSensorIntervals();
    telemetryState.lastGps = {
      latitude,
      longitude,
      altitude_m: altitude || 920,
      heading: heading || 0,
      accuracy: acc,
    };

    const frame = buildCurrentFrame(telemetryState.lastGps);
    lastSentMs = Date.now();
    await sendTelemetryFrame(frame);
  }

  await flushOfflineFrames();
  await persistTripState();
  notifyListeners();
}

// ── Top-Level Expo TaskManager Registration ──────────────────────────────────
// Must execute at module root so headless background wakes can run this task.
if (Platform.OS !== 'web' && TaskManager && typeof TaskManager.defineTask === 'function') {
  TaskManager.defineTask(BACKGROUND_LOCATION_TASK, async ({ data, error }) => {
    if (error) {
      console.warn('[NanoNavs BG Task] Location error:', error.message);
      return;
    }
    if (data && data.locations) {
      await processLocationBatch(data.locations);
    }
  });
}

// ── Public Trip Lifecycle API ────────────────────────────────────────────────

export function setTelemetryAuth({ userId, token } = {}) {
  if (userId) telemetryState.userId = userId;
  if (token !== undefined) telemetryState.authToken = token;
}

export async function startBackgroundTrip({ tripId: customTripId, userId = 'guest_driver', token = null, serverUrl } = {}) {
  if (serverUrl) {
    await setConfiguredServerUrl(serverUrl);
  }

  const tripId = customTripId || `EXP-${Date.now().toString(36).toUpperCase()}`;
  gravityEst = null;
  latestAccel = { x: 0, y: 0, z: 1.0 };
  latestGyro = { x: 0, y: 0, z: 0 };
  telemetryState = {
    ...telemetryState,
    tripActive: true,
    tripId,
    userId,
    authToken: token,
    startTime: Date.now(),
    packetsStreamed: 0,
    tripDistanceKm: 0.0,
    hazardsCount: 0,
    roadScore: 100,
    detectedAnomalies: [],
    handlingAlert: false,
    lastUpdateTs: Date.now(),
  };

  let permissionLabel = 'Foreground Only';
  let backgroundMode = 'foreground_fallback';

  try {
    const fg = await Location.requestForegroundPermissionsAsync();
    if (fg.status === 'granted') {
      let bgGranted = false;
      if (Platform.OS !== 'web') {
        try {
          const bg = await Location.requestBackgroundPermissionsAsync();
          bgGranted = bg.status === 'granted';
        } catch (bgErr) {
          bgGranted = false;
        }
      }

      if (bgGranted && Platform.OS !== 'web') {
        const alreadyStarted = await Location.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
        if (alreadyStarted) {
          await Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
        }

        await Location.startLocationUpdatesAsync(BACKGROUND_LOCATION_TASK, {
          accuracy: Location.Accuracy.Balanced,
          timeInterval: 2000,
          distanceInterval: 4,
          deferredUpdatesInterval: 3000,
          deferredUpdatesDistance: 5,
          showsBackgroundLocationIndicator: true,
          pausesUpdatesAutomatically: false,
          activityType: Location.ActivityType.AutomotiveNavigation,
          foregroundService: {
            notificationTitle: 'NanoNavs Telemetry Active',
            notificationBody: 'Collecting road surface & GPS data in battery-saver background mode. Safe to lock screen.',
            notificationColor: '#06b6d4',
            killServiceOnDestroy: false,
          },
        });
        backgroundMode = 'background_service';
        permissionLabel = 'Always (Background Service)';
      } else {
        foregroundLocSub = await Location.watchPositionAsync(
          { accuracy: Location.Accuracy.High, timeInterval: 1000, distanceInterval: 2 },
          (loc) => {
            processLocationBatch([loc]);
          }
        );
        backgroundMode = 'foreground_fallback';
        permissionLabel = 'While In Use (Allow "Always" for lock-screen)';
      }
    } else {
      permissionLabel = 'Location Denied (IMU Only)';
    }
  } catch (err) {
    permissionLabel = 'Sensor Fallback';
  }

  telemetryState.backgroundMode = backgroundMode;
  telemetryState.permissionLabel = permissionLabel;

  startImuListeners();
  ensureAppStateListener();
  await persistTripState();
  notifyListeners();

  // Periodic offline queue flush & keepalive state sync
  if (flushTimer) clearInterval(flushTimer);
  flushTimer = setInterval(() => {
    if (telemetryState.tripActive) {
      flushOfflineFrames();
      persistTripState();
    }
  }, 5000);

  // Notify Central Brain
  const startGps = telemetryState.lastGps || { latitude: 12.9716, longitude: 77.5946 };
  try {
    const startHeaders = { 'Content-Type': 'application/json' };
    if (telemetryState.authToken && telemetryState.authToken !== 'guest_token') {
      startHeaders['Authorization'] = `Bearer ${telemetryState.authToken}`;
    }
    await fetch(`${telemetryState.serverUrl}/api/trip/start`, {
      method: 'POST',
      headers: startHeaders,
      body: JSON.stringify({
        trip_id: tripId,
        user_id: userId,
        route_name: 'Mobile Background Telemetry',
        start_lat: startGps.latitude,
        start_lon: startGps.longitude,
        end_lat: startGps.latitude,
        end_lon: startGps.longitude,
      }),
    });
  } catch (e) {}

  return getTelemetrySnapshot();
}

export async function stopBackgroundTrip() {
  const finalSnapshot = { ...telemetryState };

  telemetryState.tripActive = false;
  telemetryState.backgroundMode = 'standby';

  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }

  stopImuListeners();
  removeAppStateListener();

  if (foregroundLocSub) {
    foregroundLocSub.remove();
    foregroundLocSub = null;
  }

  if (Platform.OS !== 'web') {
    try {
      const running = await Location.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
      if (running) {
        await Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
      }
    } catch (e) {}
  }

  await flushOfflineFrames();
  await persistTripState();
  notifyListeners();

  const durationSec = finalSnapshot.startTime
    ? Math.max(1, (Date.now() - finalSnapshot.startTime) / 1000)
    : 1;
  const endGps = finalSnapshot.lastGps || { latitude: 12.9716, longitude: 77.5946 };

  let serverResponse = null;
  try {
    const endHeaders = { 'Content-Type': 'application/json' };
    if (finalSnapshot.authToken && finalSnapshot.authToken !== 'guest_token') {
      endHeaders['Authorization'] = `Bearer ${finalSnapshot.authToken}`;
    }
    const res = await fetch(`${finalSnapshot.serverUrl}/api/trip/end`, {
      method: 'POST',
      headers: endHeaders,
      body: JSON.stringify({
        trip_id: finalSnapshot.tripId,
        user_id: finalSnapshot.userId,
        route_name: 'Mobile Background Telemetry',
        start_lat: endGps.latitude,
        start_lon: endGps.longitude,
        end_lat: endGps.latitude,
        end_lon: endGps.longitude,
        distance_km: finalSnapshot.tripDistanceKm,
        duration_sec: durationSec,
        detected_anomalies: finalSnapshot.detectedAnomalies,
      }),
    });
    if (res.ok) {
      serverResponse = await res.json();
    }
  } catch (e) {}

  return {
    snapshot: finalSnapshot,
    serverResponse,
  };
}

export async function restoreBackgroundTripIfActive() {
  const snapshot = await hydrateTelemetryState();
  if (snapshot.tripActive) {
    startImuListeners();
    ensureAppStateListener();
    if (Platform.OS !== 'web') {
      try {
        const running = await Location.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
        if (running) {
          telemetryState.backgroundMode = 'background_service';
          telemetryState.permissionLabel = 'Always (Background Service)';
        }
      } catch (e) {}
    }
    if (!flushTimer) {
      flushTimer = setInterval(() => {
        if (telemetryState.tripActive) {
          flushOfflineFrames();
          persistTripState();
        }
      }, 5000);
    }
    notifyListeners();
  }
  return getTelemetrySnapshot();
}

export function incrementManualHazard() {
  telemetryState.hazardsCount += 1;
  persistTripState();
  notifyListeners();
}
