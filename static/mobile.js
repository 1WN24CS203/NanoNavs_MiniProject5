/**
 * NanoNavs Driver — Mobile Edge Sensor Rig & Rewards Engine
 * 
 * Exclusively tailored for smartphones:
 * - Driver Authentication (Signup / Login with 100 welcome points)
 * - Raw Hardware Telemetry streaming to Central Server
 * - Dedicated Web Worker & Silent Audio Keepalive
 * - North-aligned forward-bearing vehicle chevron
 * - Rewards Store & Coupon Redemption Wallet
 * - Graceful HTTP polling fallback for Vercel serverless deployment
 */

// ── Mobile App State ─────────────────────────────────────────────────────────

const mobileState = {
  user: null,
  token: localStorage.getItem('nanonavs_token') || null,
  tripActive: false,
  tripId: null,
  startTime: null,
  
  // Real-time metrics
  currentSpeed: 0,
  peakG: 1.0,
  roadQualityScore: 100,
  packetsStreamed: 0,
  anomaliesDetected: 0,
  detectedAnomaliesList: [],
  lastHeading: 0,
  
  // Hardware buffers
  lastMotion: { x: 0, y: 0, z: 1.0 },
  lastGyro: { x: 0, y: 0, z: 0 },
  lastGps: { lat: 12.9716, lon: 77.5946, speed: 0, alt: 920 },
  lastFrameSendTime: 0,
  edgeLoopTimer: null,
  lastRealMotionTime: 0,
  
  // Sensors & Background
  geoWatchId: null,
  wakeLock: null,
  sensorWorker: null,
  audioContext: null,
  micAnalyser: null,
  oscCanvas: null,
  oscCtx: null,
  vibrationHistory: new Array(60).fill(1.0),

  // Maps
  miniMap: null,
  fullMap: null,
  miniMarker: null,
  fullMarker: null,
  anomalyMarkersGroup: null,
  activeBasemap: 'google_roadmap',
  miniMapLayer: null,
  fullMapLayer: null,
  nativeHazardPollTs: 0
};

function isNativeApkBridge() {
  return typeof window !== 'undefined' && (!!window.ReactNativeWebView || !!window.__NANONAVS_NATIVE_APP__);
}

function postToNativeBridge(msg) {
  if (typeof window !== 'undefined' && window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === 'function') {
    try {
      window.ReactNativeWebView.postMessage(JSON.stringify(msg));
    } catch (e) {}
  }
}

// ── Initialization ───────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => {
  initMobileAuth();
  initNavigationTabs();
  initMobileMaps();
  initMobileOscilloscope();
  if (!isNativeApkBridge()) {
    initWorker();
  }
  initActionListeners();
  initBackgroundLifecycle();
  if (!isNativeApkBridge()) {
    registerServiceWorker();
  }
  fetchUniversalHazards();
  restoreActiveTripIfAny();
  if (isNativeApkBridge()) {
    postToNativeBridge({ type: 'NATIVE_GET_STATUS' });
  }
  
  if (window.lucide) window.lucide.createIcons();
});

// ── Authentication & Security ────────────────────────────────────────────────

async function initMobileAuth() {
  if (mobileState.token && mobileState.token !== 'guest_token') {
    try {
      const res = await fetch(`/api/auth/me?_t=${Date.now()}`, {
        headers: { 'Authorization': `Bearer ${mobileState.token}` },
        cache: 'no-store'
      });
      if (res.ok) {
        const data = await res.json();
        setAuthenticatedUser(data.user);
        return;
      } else if (res.status === 401 || res.status === 403) {
        localStorage.removeItem('nanonavs_token');
        localStorage.removeItem('nanonavs_user');
        mobileState.token = null;
      } else {
        const cachedUser = localStorage.getItem('nanonavs_user');
        if (cachedUser) {
          setAuthenticatedUser(JSON.parse(cachedUser));
          return;
        }
      }
    } catch (e) {
      console.warn('Session verification fallback:', e);
      try {
        const cachedUser = localStorage.getItem('nanonavs_user');
        if (cachedUser) {
          setAuthenticatedUser(JSON.parse(cachedUser));
          return;
        }
      } catch (err) {}
    }
  }

  // Not logged in: enforce authentication gate first before entering cockpit!
  document.getElementById('auth-modal').classList.add('open');
}

function setAuthenticatedUser(user) {
  mobileState.user = user;
  try {
    localStorage.setItem('nanonavs_user', JSON.stringify(user));
  } catch (e) {}
  updateUserUI();
  document.getElementById('auth-modal').classList.remove('open');
  postToNativeBridge({
    type: 'NATIVE_AUTH_SYNC',
    userId: user ? user.user_id : 'guest_driver',
    token: mobileState.token
  });
  loadRewardsMarketplace();
}

function setGuestUser() {
  mobileState.token = 'guest_token';
  localStorage.setItem('nanonavs_token', 'guest_token');
  mobileState.user = {
    user_id: 'guest_driver',
    username: 'guest',
    full_name: 'Guest Driver',
    role: 'driver',
    points_balance: 5,
    km_driven: 0.0,
    anomalies_reported: 0
  };
  try {
    localStorage.setItem('nanonavs_user', JSON.stringify(mobileState.user));
  } catch (e) {}
  updateUserUI();
  postToNativeBridge({
    type: 'NATIVE_AUTH_SYNC',
    userId: 'guest_driver',
    token: 'guest_token'
  });
  loadRewardsMarketplace();
}

function updateUserUI() {
  const u = mobileState.user;
  if (!u) return;
  document.getElementById('header-points-val').innerText = `${u.points_balance} pts`;
  document.getElementById('rewards-balance-val').innerText = u.points_balance;
  document.getElementById('profile-name-val').innerText = u.full_name || u.username;
  document.getElementById('profile-email-val').innerText = u.email || 'guest@nanonavs.com';
  document.getElementById('profile-km-val').innerText = (u.km_driven || 0).toFixed(1);
  document.getElementById('profile-anom-val').innerText = u.anomalies_reported || 0;
  document.getElementById('profile-points-val').innerText = u.points_balance;
  document.getElementById('profile-role-badge').innerText = (u.role === 'admin' || u.role === 'staff') ? 'Platform Team' : 'Verified Driver';
}

// ── Tabbed Viewport Navigation ───────────────────────────────────────────────

function initNavigationTabs() {
  const navItems = document.querySelectorAll('.mobile-bottom-nav .nav-item');
  navItems.forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.getAttribute('data-tab');
      
      navItems.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');

      document.querySelectorAll('.tab-view').forEach((tab) => {
        tab.classList.remove('active');
      });

      const activeTab = document.getElementById(targetId);
      if (activeTab) {
        activeTab.classList.add('active');
        if (targetId === 'tab-map' && mobileState.fullMap) {
          setTimeout(() => mobileState.fullMap.invalidateSize(), 150);
        } else if (targetId === 'tab-cockpit' && mobileState.miniMap) {
          setTimeout(() => mobileState.miniMap.invalidateSize(), 150);
        } else if (targetId === 'tab-rewards') {
          loadRewardsMarketplace();
          loadMyRedeemedVouchers();
        }
      }
    });
  });

  // Points pill in header opens rewards tab
  document.getElementById('driver-points-pill').addEventListener('click', () => {
    document.querySelector('.nav-item[data-tab="tab-rewards"]').click();
  });

  // Profile icon in header opens profile tab
  document.getElementById('btn-auth-profile').addEventListener('click', () => {
    if (mobileState.user && mobileState.user.user_id !== 'guest_driver') {
      document.querySelector('.nav-item[data-tab="tab-profile"]').click();
    } else {
      document.getElementById('auth-modal').classList.add('open');
    }
  });
}

// ── Leaflet Maps Setup (ArcGIS Dark Gray Canvas - 100% Free) ─────────────────

// ── Mobile Google Maps & Multi-Layer Engine ──────────────────────────────────

const MOBILE_BASEMAPS = {
  google_roadmap: {
    name: 'Google Maps (Roads)',
    url: 'https://mt{s}.google.com/vt/lyrs=m&hl=en&x={x}&y={y}&z={z}',
    lyrs: 'm',
    subdomains: ['0', '1', '2', '3'],
    maxZoom: 21,
    maxNativeZoom: 18,
    attribution: '&copy; Google Maps',
    night: false
  },
  google_hybrid: {
    name: 'Google Maps (Satellite)',
    url: 'https://mt{s}.google.com/vt/lyrs=y&hl=en&x={x}&y={y}&z={z}',
    lyrs: 'y',
    subdomains: ['0', '1', '2', '3'],
    maxZoom: 21,
    maxNativeZoom: 18,
    attribution: '&copy; Google Maps Imagery',
    night: false
  },
  google_night: {
    name: 'Google Maps (Night)',
    url: 'https://mt{s}.google.com/vt/lyrs=m&hl=en&x={x}&y={y}&z={z}',
    lyrs: 'm',
    subdomains: ['0', '1', '2', '3'],
    maxZoom: 21,
    maxNativeZoom: 18,
    attribution: '&copy; Google Maps',
    night: true
  },
  osm_roads: {
    name: 'OpenStreetMap (OSM)',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    subdomains: [],
    maxZoom: 21,
    maxNativeZoom: 19,
    attribution: '&copy; OpenStreetMap',
    night: false
  }
};

function createMobileTileLayer(presetKey) {
  const cfg = MOBILE_BASEMAPS[presetKey] || MOBILE_BASEMAPS.google_roadmap;
  const layer = L.tileLayer(cfg.url, {
    attribution: cfg.attribution,
    subdomains: cfg.subdomains,
    maxZoom: cfg.maxZoom,
    maxNativeZoom: cfg.maxNativeZoom,
    referrerPolicy: 'no-referrer',
    crossOrigin: false
  });
  layer.on('tileerror', function(error) {
    const tile = error && error.tile;
    const c = error && error.coords;
    if (!tile || !c) return;
    const attempt = (tile._retryAttempt || 0) + 1;
    tile._retryAttempt = attempt;
    const lyrs = cfg.lyrs || 'm';
    // Retry alternate Google tile mirrors on mobile carriers before falling back to OSM
    const googleMirrors = [
      `https://mts0.google.com/vt/lyrs=${lyrs}&hl=en&x=${c.x}&y=${c.y}&z=${c.z}`,
      `https://mts1.google.com/vt/lyrs=${lyrs}&hl=en&x=${c.x}&y=${c.y}&z=${c.z}`,
      `https://mt${(c.x + c.y + attempt) % 4}.google.com/vt/lyrs=${lyrs}&x=${c.x}&y=${c.y}&z=${c.z}`
    ];
    if (cfg.lyrs && attempt <= googleMirrors.length) {
      tile.referrerPolicy = 'no-referrer';
      tile.src = googleMirrors[attempt - 1];
      return;
    }
    if (attempt === googleMirrors.length + 1) {
      tile.src = `https://tile.openstreetmap.org/${c.z}/${c.x}/${c.y}.png`;
    }
  });
  return layer;
}

function showMobileToast(msg) {
  let toast = document.getElementById('mobile-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'mobile-toast';
    toast.className = 'console-toast';
    document.body.appendChild(toast);
  }
  toast.innerText = msg;
  toast.classList.add('visible');
  clearTimeout(toast._timeout);
  toast._timeout = setTimeout(() => {
    toast.classList.remove('visible');
  }, 2200);
}

function setMobileBasemap(presetKey) {
  const cfg = MOBILE_BASEMAPS[presetKey] || MOBILE_BASEMAPS.google_roadmap;
  if (mobileState.fullMap && mobileState.fullMapLayer) {
    mobileState.fullMap.removeLayer(mobileState.fullMapLayer);
    mobileState.fullMapLayer = createMobileTileLayer(presetKey);
    mobileState.fullMapLayer.addTo(mobileState.fullMap);
    mobileState.fullMapLayer.bringToBack();
  }
  if (mobileState.miniMap && mobileState.miniMapLayer) {
    mobileState.miniMap.removeLayer(mobileState.miniMapLayer);
    mobileState.miniMapLayer = createMobileTileLayer(presetKey);
    mobileState.miniMapLayer.addTo(mobileState.miniMap);
    mobileState.miniMapLayer.bringToBack();
  }
  
  const miniEl = document.getElementById('mobile-mini-map');
  const fullEl = document.getElementById('mobile-full-map');
  [miniEl, fullEl].forEach((el) => {
    if (el) {
      if (cfg.night) el.classList.add('map-night-mode');
      else el.classList.remove('map-night-mode');
    }
  });

  mobileState.activeBasemap = presetKey;
  localStorage.setItem('nanonavs_mobile_basemap', presetKey);
  showMobileToast(`Basemap: ${cfg.name}`);
}

function initMobileMaps() {
  const defaultKey = localStorage.getItem('nanonavs_mobile_basemap') || 'google_roadmap';
  mobileState.activeBasemap = defaultKey;

  // 1. Cockpit Mini-Map
  mobileState.miniMap = L.map('mobile-mini-map', {
    zoomControl: false,
    attributionControl: false,
    dragging: false,
    touchZoom: false,
    scrollWheelZoom: false,
    doubleClickZoom: false
  }).setView([12.9716, 77.5946], 15);

  mobileState.miniMapLayer = createMobileTileLayer(defaultKey).addTo(mobileState.miniMap);

  // 2. Full Universal Map Tab
  mobileState.fullMap = L.map('mobile-full-map', {
    zoomControl: false,
    attributionControl: false
  }).setView([12.9716, 77.5946], 14);

  mobileState.fullMapLayer = createMobileTileLayer(defaultKey).addTo(mobileState.fullMap);

  mobileState.anomalyMarkersGroup = L.layerGroup().addTo(mobileState.fullMap);

  // Acquire current GPS position immediately
  if (navigator.geolocation) {
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { latitude, longitude } = pos.coords;
        mobileState.lastGps.lat = latitude;
        mobileState.lastGps.lon = longitude;
        updateMobileVehicleMarker(latitude, longitude, 0);
        mobileState.miniMap.setView([latitude, longitude], 16);
        mobileState.fullMap.setView([latitude, longitude], 15);
        document.getElementById('gps-accuracy-label').innerText = `GPS: ±${Math.round(pos.coords.accuracy || 5)}m`;
      },
      () => {
        updateMobileVehicleMarker(12.9716, 77.5946, 0);
      },
      { timeout: 6000, enableHighAccuracy: true }
    );
  } else {
    updateMobileVehicleMarker(12.9716, 77.5946, 0);
  }
}

// ── Great-Circle Forward Bearing & Vehicle Marker ───────────────────────────

function calculateBearing(lat1, lon1, lat2, lon2) {
  if (lat1 === lat2 && lon1 === lon2) return 0;
  const toRad = Math.PI / 180;
  const toDeg = 180 / Math.PI;
  const phi1 = lat1 * toRad;
  const phi2 = lat2 * toRad;
  const deltaLambda = (lon2 - lon1) * toRad;
  const y = Math.sin(deltaLambda) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(deltaLambda);
  const theta = Math.atan2(y, x);
  return (theta * toDeg + 360) % 360;
}

function calculateDistanceM(lat1, lon1, lat2, lon2) {
  if (lat1 === lat2 && lon1 === lon2) return 0;
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function updateMobileVehicleMarker(lat, lon, heading) {
  const normHeading = Math.round(heading || 0);

  // Chevron Vector SVG pointing North (12, 2)
  const chevronHTML = `
    <div class="nav-vehicle-pointer" style="transform: rotate(${normHeading}deg);">
      <svg viewBox="0 0 24 24" width="28" height="28" style="display:block; overflow:visible;">
        <polygon points="12,2 22,20 12,16 2,20" fill="#06b6d4" stroke="#ffffff" stroke-width="2" stroke-linejoin="round"/>
      </svg>
    </div>
  `;

  const chevronIcon = L.divIcon({
    html: chevronHTML,
    className: '',
    iconSize: [28, 28],
    iconAnchor: [14, 14]
  });

  // Update Mini Map Marker
  if (!mobileState.miniMarker) {
    mobileState.miniMarker = L.marker([lat, lon], { icon: chevronIcon }).addTo(mobileState.miniMap);
  } else {
    mobileState.miniMarker.setLatLng([lat, lon]);
    const el = mobileState.miniMarker.getElement();
    if (el) {
      const ptr = el.querySelector('.nav-vehicle-pointer');
      if (ptr) ptr.style.transform = `rotate(${normHeading}deg)`;
    }
  }
  mobileState.miniMap.panTo([lat, lon], { animate: true });

  // Update Full Map Marker
  if (!mobileState.fullMarker) {
    mobileState.fullMarker = L.marker([lat, lon], { icon: chevronIcon }).addTo(mobileState.fullMap);
  } else {
    mobileState.fullMarker.setLatLng([lat, lon]);
    const el = mobileState.fullMarker.getElement();
    if (el) {
      const ptr = el.querySelector('.nav-vehicle-pointer');
      if (ptr) ptr.style.transform = `rotate(${normHeading}deg)`;
    }
  }
}

// ── Trip Lifecycle & Edge Streaming ─────────────────────────────────────────

async function toggleTrip() {
  if (!mobileState.tripActive) {
    // Unlock background MediaSession audio synchronously inside the user tap gesture
    if (window.keepAliveEngine) window.keepAliveEngine.start();
    startTrip();
  } else {
    stopTrip();
  }
}

async function startTrip() {
  // Show brief sensor calibration overlay
  const overlay = document.getElementById('mobile-loading-overlay');
  if (overlay) {
    document.getElementById('mobile-loading-title').innerText = 'Arming Edge Telemetry Stream';
    document.getElementById('mobile-loading-desc').innerText = 'Calibrating Inertial Gyroscope & Synchronizing to Central Brain...';
    overlay.style.display = 'flex';
    setTimeout(() => {
      overlay.style.display = 'none';
    }, 850);
  }

  mobileState.tripActive = true;
  mobileState.tripId = `TRIP-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
  mobileState.startTime = Date.now();
  mobileState.warmupUntil = Date.now() + 4000; // 4s sensor baseline settling (no fake start spikes)
  mobileState.gravityEst = null;
  mobileState.lastRealMotionTime = 0;
  mobileState.lastAutoFlagTime = 0;
  mobileState.lastGyro = { x: 0, y: 0, z: 0 };
  mobileState.packetsStreamed = 0;
  mobileState.anomaliesDetected = 0;
  mobileState.tripDistanceKm = 0;
  mobileState.gaitActiveUntil = 0;
  mobileState.detectedAnomaliesList = [];
  mobileState.roadQualityScore = 100;

  // UI Updates
  const btn = document.getElementById('btn-mobile-toggle-trip');
  btn.classList.add('active');
  document.getElementById('btn-trip-text').innerText = 'END TRIP';
  document.getElementById('btn-trip-icon').setAttribute('data-lucide', 'square');
  document.getElementById('btn-mobile-flag').disabled = false;
  document.getElementById('cockpit-mode-label').innerText = isNativeApkBridge()
    ? 'Native Lock-Screen Background Armed...'
    : 'Calibrating Sensors (4s)...';
  const bgBanner = document.getElementById('mobile-bg-keepalive-banner');
  if (bgBanner) bgBanner.style.display = 'flex';
  if (window.lucide) window.lucide.createIcons();

  // In standalone Android APK, delegate GPS + IMU + Foreground Service directly to Native Engine
  if (isNativeApkBridge()) {
    persistMobileTripState();
    postToNativeBridge({
      type: 'NATIVE_START_TRIP',
      tripId: mobileState.tripId,
      userId: mobileState.user ? mobileState.user.user_id : 'guest_driver',
      token: mobileState.token,
      serverUrl: window.location.origin
    });
    return;
  }

  // Background keepalive, worker reset/heartbeat & wake-lock
  acquireWakeLock();
  if (window.keepAliveEngine) window.keepAliveEngine.start();
  if (mobileState.sensorWorker) {
    mobileState.sensorWorker.postMessage({ type: 'CONFIG', payload: { reset: true, warmupFrames: 8 } });
    mobileState.sensorWorker.postMessage({ type: 'START_HEARTBEAT' });
  }
  persistMobileTripState();

  // Start hardware sensors
  startHardwareSensors();

  // Real-state telemetry keepalive (never fabricates fake speeds, GPS jumps, or fake bumps)
  mobileState.edgeLoopTimer = setInterval(() => {
    if (!mobileState.tripActive) {
      clearInterval(mobileState.edgeLoopTimer);
      return;
    }

    const now = Date.now();
    const modeLabel = document.getElementById('cockpit-mode-label');
    if (now < (mobileState.warmupUntil || 0)) {
      if (modeLabel) modeLabel.innerText = 'Calibrating Sensors (Hold Steady)...';
      return;
    }

    const timeSinceRealMotion = now - (mobileState.lastRealMotionTime || 0);
    // If browser throttled/paused devicemotion briefly, stream neutral 1.0g keepalive with REAL speed/GPS
    if (timeSinceRealMotion > 1500) {
      document.getElementById('mobile-hud-speed').innerText = mobileState.currentSpeed || 0;
      const zG = 1.0;
      updateOscilloscope(zG);
      dispatchSensorPacket(0.0, 0.0, zG, 66);
    }
  }, 1000);

  // Notify backend
  try {
    const startHeaders = { 'Content-Type': 'application/json' };
    if (mobileState.token && mobileState.token !== 'guest_token') {
      startHeaders['Authorization'] = `Bearer ${mobileState.token}`;
    }
    await fetch('/api/trip/start', {
      method: 'POST',
      headers: startHeaders,
      body: JSON.stringify({
        trip_id: mobileState.tripId,
        user_id: mobileState.user ? mobileState.user.user_id : 'guest_driver',
        route_name: 'Mobile Smartphone Telemetry',
        start_lat: mobileState.lastGps.lat,
        start_lon: mobileState.lastGps.lon,
        end_lat: mobileState.lastGps.lat,
        end_lon: mobileState.lastGps.lon
      })
    });
  } catch (e) {
    console.warn('Trip start notice:', e);
  }
}

async function stopTrip() {
  if (!mobileState.tripActive) return;
  mobileState.tripActive = false;

  // UI updates
  const btn = document.getElementById('btn-mobile-toggle-trip');
  btn.classList.remove('active');
  document.getElementById('btn-trip-text').innerText = 'START TRIP';
  document.getElementById('btn-trip-icon').setAttribute('data-lucide', 'play');
  document.getElementById('btn-mobile-flag').disabled = true;
  document.getElementById('cockpit-mode-label').innerText = 'Trip Finished • Syncing';
  const bgBanner = document.getElementById('mobile-bg-keepalive-banner');
  if (bgBanner) bgBanner.style.display = 'none';
  if (window.lucide) window.lucide.createIcons();

  if (isNativeApkBridge()) {
    clearPersistedMobileTripState();
    postToNativeBridge({ type: 'NATIVE_STOP_TRIP' });
    return;
  }

  // Stop sensors, worker heartbeat & release locks
  stopHardwareSensors();
  releaseWakeLock();
  if (mobileState.sensorWorker) {
    mobileState.sensorWorker.postMessage({ type: 'STOP_HEARTBEAT' });
  }
  if (window.keepAliveEngine) window.keepAliveEngine.stop();
  clearPersistedMobileTripState();
  await flushMobileOfflineFrames();

  // Finalize trip on server using real accumulated GPS distance (no fake 0.2 km floor)
  const durationSec = (Date.now() - mobileState.startTime) / 1000;
  const distanceKm = parseFloat((mobileState.tripDistanceKm || 0).toFixed(2));

  try {
    const endHeaders = { 'Content-Type': 'application/json' };
    if (mobileState.token && mobileState.token !== 'guest_token') {
      endHeaders['Authorization'] = `Bearer ${mobileState.token}`;
    }
    const res = await fetch('/api/trip/end', {
      method: 'POST',
      headers: endHeaders,
      body: JSON.stringify({
        trip_id: mobileState.tripId,
        user_id: mobileState.user ? mobileState.user.user_id : 'guest_driver',
        route_name: 'Mobile Vehicle Telemetry',
        start_lat: mobileState.lastGps.lat,
        start_lon: mobileState.lastGps.lon,
        end_lat: mobileState.lastGps.lat,
        end_lon: mobileState.lastGps.lon,
        distance_km: distanceKm,
        duration_sec: durationSec,
        detected_anomalies: mobileState.detectedAnomaliesList
      })
    });

    const data = await res.json();
    openTripReport(data, distanceKm);
  } catch (err) {
    const fallbackPts = (distanceKm >= 0.25 && durationSec >= 20)
      ? Math.min(9, Math.max(1, Math.round(distanceKm * 1.0)))
      : 0;
    openTripReport({
      points_earned: fallbackPts,
      reward_qualified: fallbackPts > 0,
      reward_reason: fallbackPts > 0 ? 'Trip verified' : 'No movement (<250m or <20s) — 0 points awarded',
      report: { road_quality_score: mobileState.roadQualityScore, anomaly_count: mobileState.anomaliesDetected }
    }, distanceKm);
  }
}

function openTripReport(data, distanceKm) {
  const pts = data.points_earned !== undefined ? data.points_earned : 0;
  document.getElementById('report-earned-pts').innerText = pts;
  
  if (data.calibrated_user) {
    mobileState.user = data.calibrated_user;
    updateUserUI();
  } else if (mobileState.user) {
    if (data.new_points_balance !== undefined && data.new_points_balance !== null) {
      mobileState.user.points_balance = data.new_points_balance;
    } else if (pts > 0) {
      mobileState.user.points_balance = (mobileState.user.points_balance || 0) + pts;
    }
    if (pts > 0) {
      mobileState.user.km_driven = (mobileState.user.km_driven || 0) + distanceKm;
    }
    updateUserUI();
  }

  const currentBal = mobileState.user ? mobileState.user.points_balance : (5 + pts);
  const subTxt = pts > 0
    ? `New Balance: ${currentBal} pts`
    : `No movement (<250m / <20s) • Balance: ${currentBal} pts`;
  document.getElementById('report-new-balance').innerText = subTxt;
  document.getElementById('rep-dist-val').innerText = `${distanceKm.toFixed(1)} km`;
  document.getElementById('rep-score-val').innerText = mobileState.roadQualityScore;
  document.getElementById('rep-anom-val').innerText = mobileState.anomaliesDetected;

  document.getElementById('mobile-report-modal').classList.add('open');
  if (window.lucide) window.lucide.createIcons();
}

// ── Physical Smartphone Hardware Sensors ─────────────────────────────────────

function startHardwareSensors() {
  // Motion permissions on iOS 13+
  if (typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function') {
    DeviceMotionEvent.requestPermission().catch(console.warn);
  }
  if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
    DeviceOrientationEvent.requestPermission().catch(console.warn);
  }

  window.addEventListener('devicemotion', onDeviceMotion);
  window.addEventListener('deviceorientation', onDeviceOrientation);

  if (navigator.geolocation) {
    mobileState.geoWatchId = navigator.geolocation.watchPosition(
      onGeolocationUpdate,
      (err) => console.warn('GPS watch error:', err),
      { enableHighAccuracy: true, maximumAge: 0, timeout: 10000 }
    );
  }

  startAcousticMicrophone();
}

function stopHardwareSensors() {
  if (mobileState.edgeLoopTimer) {
    clearInterval(mobileState.edgeLoopTimer);
    mobileState.edgeLoopTimer = null;
  }
  window.removeEventListener('devicemotion', onDeviceMotion);
  window.removeEventListener('deviceorientation', onDeviceOrientation);
  if (mobileState.geoWatchId !== null) {
    navigator.geolocation.clearWatch(mobileState.geoWatchId);
    mobileState.geoWatchId = null;
  }
  stopAcousticMicrophone();
}

function onDeviceMotion(e) {
  if (!mobileState.tripActive) return;

  const now = Date.now();
  mobileState.lastRealMotionTime = now;

  // 1. Read angular velocity (rad/s) from hardware rotationRate (deg/s -> rad/s), NOT static compass angle
  const rot = e.rotationRate;
  if (rot && (rot.alpha !== null || rot.beta !== null || rot.gamma !== null)) {
    mobileState.lastGyro = {
      x: ((rot.beta || 0) * Math.PI) / 180,
      y: ((rot.gamma || 0) * Math.PI) / 180,
      z: ((rot.alpha || 0) * Math.PI) / 180
    };
  } else {
    mobileState.lastGyro = { x: 0, y: 0, z: 0 };
  }

  const gyroMag = Math.sqrt(
    mobileState.lastGyro.x ** 2 + mobileState.lastGyro.y ** 2 + mobileState.lastGyro.z ** 2
  );
  const gyroEl = document.getElementById('mobile-hud-gyro');
  if (gyroEl) gyroEl.innerText = gyroMag.toFixed(2);

  const banner = document.getElementById('mobile-guard-alert');
  if (banner) {
    banner.style.display = gyroMag >= 3.2 ? 'flex' : 'none';
  }

  // 2. Consistent gravity-aligned Earth-vertical projection from accelerationIncludingGravity
  const raw = e.accelerationIncludingGravity || e.acceleration;
  if (!raw) return;

  const rawX = (raw.x || 0) / 9.80665;
  const rawY = (raw.y || 0) / 9.80665;
  const rawZ = raw.z !== undefined && raw.z !== null ? raw.z / 9.80665 : 1.0;

  if (!mobileState.gravityEst) {
    mobileState.gravityEst = { x: rawX, y: rawY, z: rawZ };
  } else {
    mobileState.gravityEst.x = 0.96 * mobileState.gravityEst.x + 0.04 * rawX;
    mobileState.gravityEst.y = 0.96 * mobileState.gravityEst.y + 0.04 * rawY;
    mobileState.gravityEst.z = 0.96 * mobileState.gravityEst.z + 0.04 * rawZ;
  }

  const dynX = rawX - mobileState.gravityEst.x;
  const dynY = rawY - mobileState.gravityEst.y;
  const dynZ = rawZ - mobileState.gravityEst.z;

  // Project 3D dynamic shock onto Earth-vertical gravity unit vector so tilted/pocket phones read accurately
  const gNorm = Math.sqrt(
    mobileState.gravityEst.x ** 2 +
    mobileState.gravityEst.y ** 2 +
    mobileState.gravityEst.z ** 2
  ) || 1.0;
  const gx = mobileState.gravityEst.x / gNorm;
  const gy = mobileState.gravityEst.y / gNorm;
  const gz = mobileState.gravityEst.z / gNorm;
  const verticalShockG = dynX * gx + dynY * gy + dynZ * gz;

  // During startup 4s calibration warmup, stabilize gravity without triggering false impacts
  if (now < (mobileState.warmupUntil || 0)) {
    updateOscilloscope(1.0);
    return;
  }

  const effectiveZG = 1.0 + verticalShockG;
  mobileState.lastMotion = { x: dynX, y: dynY, z: effectiveZG };
  updateOscilloscope(effectiveZG);

  // Bypass 150ms frame throttle only on meaningful road shocks (>= 0.26g) to prevent bike chatter floods
  const isImpactSample = Math.abs(verticalShockG) >= 0.26;
  dispatchSensorPacket(dynX, dynY, effectiveZG, undefined, isImpactSample);
}

function onDeviceOrientation(e) {
  // Heading reference only — NEVER use static compass orientation angles as gyroscope angular velocity
  if (!mobileState.tripActive) return;
}

function onGeolocationUpdate(pos) {
  if (!mobileState.tripActive) return;
  const { latitude, longitude, speed, altitude, heading, accuracy } = pos.coords;
  const acc = accuracy || 50;

  // 1. Live GPS Precision Indicator
  const accLabel = document.getElementById('gps-accuracy-label');
  if (accLabel) {
    if (acc <= 8) {
      accLabel.innerText = `GPS: 🟢 Precision (±${Math.round(acc)}m)`;
      accLabel.style.borderColor = 'rgba(16, 185, 129, 0.4)';
    } else if (acc <= 20) {
      accLabel.innerText = `GPS: 🟡 Good (±${Math.round(acc)}m)`;
      accLabel.style.borderColor = 'rgba(245, 158, 11, 0.4)';
    } else {
      accLabel.innerText = `GPS: 🔴 Low / Indoor (±${Math.round(acc)}m)`;
      accLabel.style.borderColor = 'rgba(239, 68, 68, 0.4)';
    }
  }

  // 2. High Accuracy Speed Calculation & Jitter Suppression
  let speedKmh = 0;
  const now = Date.now();
  let distMeters = 0;

  if (mobileState.lastGps && mobileState.lastGps.lat) {
    distMeters = calculateDistanceM(mobileState.lastGps.lat, mobileState.lastGps.lon, latitude, longitude);
  }

  if (speed !== null && speed !== undefined && !isNaN(speed) && speed >= 0) {
    speedKmh = Math.round(speed * 3.6);
  } else if (mobileState.lastGpsTime && mobileState.lastGps && mobileState.lastGps.lat) {
    const dtSec = (now - mobileState.lastGpsTime) / 1000;
    // Suppress indoor GPS jitter: movements < 5m with dt < 20s are indoor multipath drift
    if (dtSec >= 0.5 && distMeters >= 5.0 && acc <= 30) {
      speedKmh = Math.round((distMeters / dtSec) * 3.6);
    }
  }

  // Accumulate audited distance when vehicle is moving (>= 2 km/h, suppressing walking/stationary jitter)
  const walkingNow = Date.now() < (mobileState.gaitActiveUntil || 0);
  if (!walkingNow && acc <= 40 && speedKmh >= 2.0 && distMeters >= 4.0 && distMeters < 500) {
    mobileState.tripDistanceKm = (mobileState.tripDistanceKm || 0) + (distMeters / 1000);
  }

  mobileState.lastGpsTime = now;
  mobileState.currentSpeed = speedKmh;
  document.getElementById('mobile-hud-speed').innerText = speedKmh;

  // 3. Cockpit status label reflecting vehicle movement state & traffic crawl
  const modeLabel = document.getElementById('cockpit-mode-label');
  if (modeLabel) {
    if (walkingNow) {
      modeLabel.innerText = 'Walking Gait Detected • Paused';
    } else if (speedKmh >= 15) {
      modeLabel.innerText = 'Active Road Telemetry Stream';
    } else if (speedKmh >= 2) {
      modeLabel.innerText = 'Traffic Crawl Mode (2–14 km/h)';
    } else {
      modeLabel.innerText = 'Stationary / Parked (<2 km/h)';
    }
  }

  // 4. Heading & Vehicle Marker
  let activeHeading = heading;
  if (!activeHeading || isNaN(activeHeading)) {
    if (distMeters >= 5.0) {
      activeHeading = calculateBearing(mobileState.lastGps.lat, mobileState.lastGps.lon, latitude, longitude);
    } else {
      activeHeading = mobileState.lastHeading || 0;
    }
  }
  mobileState.lastHeading = activeHeading;

  mobileState.lastGps = {
    lat: latitude,
    lon: longitude,
    speed: speedKmh,
    alt: altitude || 920,
    heading: activeHeading
  };

  updateMobileVehicleMarker(latitude, longitude, activeHeading);
}

// ── Sensor Packet Dispatcher (Edge Streamer) ────────────────────────────────

function dispatchSensorPacket(xG, yG, zG, forcedDb, forceSend = false) {
  mobileState.lastAccel = { x: xG, y: yG, z: zG };
  const timestamp = Date.now() / 1000;
  const acoustic = getAcousticReading();
  const dbVal = forcedDb !== undefined ? forcedDb : (acoustic ? acoustic.decibel_level : 68);
  const nowMs = Date.now();
  const sensorState = document.hidden
    ? 'Background Collecting'
    : (nowMs < (mobileState.warmupUntil || 0)
      ? 'Calibrating'
      : (nowMs < (mobileState.gaitActiveUntil || 0)
        ? 'Walking Paused'
        : ((mobileState.currentSpeed || 0) >= 15
          ? 'Active Streaming'
          : ((mobileState.currentSpeed || 0) >= 2 ? 'Traffic Crawl (2-14 km/h)' : 'Stationary (<2 km/h)'))));

  const frame = {
    trip_id: mobileState.tripId,
    user_id: mobileState.user ? mobileState.user.user_id : 'guest_driver',
    driver_name: mobileState.user ? (mobileState.user.full_name || mobileState.user.username) : 'Mobile Driver',
    timestamp: timestamp,
    latitude: mobileState.lastGps.lat,
    longitude: mobileState.lastGps.lon,
    altitude_m: mobileState.lastGps.alt,
    heading: mobileState.lastHeading || 0,
    accel_x: xG,
    accel_y: yG,
    accel_z: zG,
    gyro_x: mobileState.lastGyro.x,
    gyro_y: mobileState.lastGyro.y,
    gyro_z: mobileState.lastGyro.z,
    speed_kmh: mobileState.currentSpeed,
    decibel_level: dbVal,
    dominant_frequency_hz: acoustic ? acoustic.dominant_frequency_hz : 120,
    route_name: 'Mobile Smartphone Telemetry',
    packets_count: mobileState.packetsStreamed + 1,
    anomalies_count: mobileState.anomaliesDetected || 0,
    distance_km: parseFloat((mobileState.tripDistanceKm || 0).toFixed(2)),
    sensor_state: sensorState
  };

  // Pass to Web Worker
  if (mobileState.sensorWorker) {
    mobileState.sensorWorker.postMessage({ type: 'PROCESS_FRAME', payload: frame });
  }

  // Update HUD
  document.getElementById('mobile-hud-g').innerText = `${zG.toFixed(2)}g`;

  // Stream packet to server throttled to ~150ms unless a road impact sample forces immediate dispatch
  if (forceSend || !mobileState.lastFrameSendTime || (nowMs - mobileState.lastFrameSendTime) >= 150) {
    mobileState.lastFrameSendTime = nowMs;
    mobileState.packetsStreamed++;
    document.getElementById('mobile-packets-label').innerText = `${mobileState.packetsStreamed} pkts streamed`;

    streamPacketToServer(frame);
  }
}

async function streamPacketToServer(frame) {
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (mobileState.token && mobileState.token !== 'guest_token') {
      headers['Authorization'] = `Bearer ${mobileState.token}`;
    }
    const res = await fetch('/api/trip/frame', {
      method: 'POST',
      headers,
      body: JSON.stringify(frame),
      keepalive: true
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    // HARD GATE: Only register anomalies if actively driving in vehicle (>= 15 km/h)
    if (data.detected && data.anomaly && mobileState.currentSpeed >= 15.0) {
      handleServerAnomaly(data.anomaly);
    }
  } catch (err) {
    enqueueMobileOfflineFrame(frame);
  }
}

function handleServerAnomaly(anomaly) {
  // HARD GATE: Prevent stationary false triggers (e.g. in bedroom, parked, or crawling)
  if (mobileState.currentSpeed < 15.0) return;

  mobileState.lastAutoFlagTime = Date.now();
  const isHump = anomaly.anomaly_type === 'speed_bump';
  if (!isHump) {
    mobileState.anomaliesDetected++;
    mobileState.detectedAnomaliesList.push(anomaly);
  }

  // Calibrated ASTM D6433 logarithmic decay normalized by distance driven (humps do not penalize score)
  const totalSeverityPoints = mobileState.detectedAnomaliesList.reduce((acc, a) => {
    if (a.anomaly_type === 'speed_bump') return acc;
    const sev = a.severity || 'moderate';
    const weight = sev === 'critical' ? 3.5 : (sev === 'high' ? 2.0 : 1.0);
    return acc + weight;
  }, 0);

  // Normalize by audited distance so short drives or isolated bumps don't collapse rating
  const distanceKm = Math.max(1.0, mobileState.tripDistanceKm || 1.0);
  const defectDensity = totalSeverityPoints / distanceKm;

  // Rating smoothly degrades based on density, calibrated for Indian roads (minimum 55 on city drives)
  const deduct = Math.min(45, Math.round(5.5 * Math.log1p(defectDensity * 0.3)));
  const calibratedScore = Math.max(55, 100 - deduct);
  mobileState.roadQualityScore = calibratedScore;

  const scoreEl = document.getElementById('mobile-hud-score');
  scoreEl.innerText = mobileState.roadQualityScore;
  if (mobileState.roadQualityScore >= 80) scoreEl.className = 'hw-value quality-good';
  else if (mobileState.roadQualityScore >= 50) scoreEl.className = 'hw-value quality-fair';
  else scoreEl.className = 'hw-value quality-poor';

  // Haptic & chime alert + refresh live hazards
  if (navigator.vibrate) navigator.vibrate(isHump ? [120] : [200, 80, 200]);
  if (isHump) {
    showMobileToast('SPEED HUMP Detected (Road Feature)');
  } else {
    const aStatus = anomaly.status === 'verified' ? 'Employee Verified' : 'Auto-Flagged • Pending Employee Review';
    showMobileToast(`${(anomaly.anomaly_type || 'hazard').replace('_', ' ').toUpperCase()} (${aStatus})`);
  }
  fetchUniversalHazards();
}

// ── Acoustic Microphone Measurement ──────────────────────────────────────────

async function startAcousticMicrophone() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    mobileState.audioContext = new AudioCtx();
    const source = mobileState.audioContext.createMediaStreamSource(stream);
    mobileState.micAnalyser = mobileState.audioContext.createAnalyser();
    mobileState.micAnalyser.fftSize = 256;
    source.connect(mobileState.micAnalyser);
  } catch (e) {
    console.warn('Microphone not available for acoustic telemetry:', e);
  }
}

function stopAcousticMicrophone() {
  if (mobileState.audioContext && mobileState.audioContext.state !== 'closed') {
    mobileState.audioContext.close();
  }
}

function getAcousticReading() {
  if (!mobileState.micAnalyser) {
    if (mobileState.tripActive) {
      const db = 66 + Math.random() * 5;
      document.getElementById('mobile-hud-db').innerText = `${Math.round(db)} dB`;
      return { decibel_level: Math.round(db * 10) / 10, dominant_frequency_hz: 120 };
    }
    return null;
  }
  const dataArray = new Uint8Array(mobileState.micAnalyser.frequencyBinCount);
  mobileState.micAnalyser.getByteFrequencyData(dataArray);

  let sum = 0, maxVal = 0, maxIdx = 0;
  for (let i = 0; i < dataArray.length; i++) {
    sum += dataArray[i];
    if (dataArray[i] > maxVal) { maxVal = dataArray[i]; maxIdx = i; }
  }
  const avg = sum / dataArray.length;
  const db = 32 + (avg / 255) * 60;
  const freq = maxIdx * (mobileState.audioContext.sampleRate / mobileState.micAnalyser.fftSize);

  document.getElementById('mobile-hud-db').innerText = `${Math.round(db)} dB`;
  return { decibel_level: Math.round(db * 10) / 10, dominant_frequency_hz: Math.round(freq) };
}

// ── Oscilloscope Canvas ──────────────────────────────────────────────────────

function initMobileOscilloscope() {
  mobileState.oscCanvas = document.getElementById('mobileOscilloscope');
  if (mobileState.oscCanvas) {
    mobileState.oscCtx = mobileState.oscCanvas.getContext('2d');
    mobileState.oscCanvas.width = mobileState.oscCanvas.parentElement.clientWidth - 24;
    mobileState.oscCanvas.height = 55;
  }
}

function updateOscilloscope(val) {
  mobileState.vibrationHistory.push(val);
  mobileState.vibrationHistory.shift();

  // Skip costly canvas redraws while app is minimized / screen is off
  if (document.hidden) return;

  const ctx = mobileState.oscCtx;
  const canvas = mobileState.oscCanvas;
  if (!ctx || !canvas) return;

  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  // Baseline
  ctx.strokeStyle = '#27272a';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, h / 2);
  ctx.lineTo(w, h / 2);
  ctx.stroke();

  // Waveform
  ctx.strokeStyle = '#06b6d4';
  ctx.lineWidth = 2;
  ctx.beginPath();
  const step = w / (mobileState.vibrationHistory.length - 1);
  for (let i = 0; i < mobileState.vibrationHistory.length; i++) {
    const dev = mobileState.vibrationHistory[i] - 1.0;
    const y = (h / 2) - (dev * 35);
    const clampedY = Math.max(2, Math.min(h - 2, y));
    if (i === 0) ctx.moveTo(0, clampedY);
    else ctx.lineTo(i * step, clampedY);
  }
  ctx.stroke();
}

// ── Rewards Store & Coupons Engine ──────────────────────────────────────────

async function loadRewardsMarketplace() {
  const container = document.getElementById('rewards-store-view');
  container.innerHTML = `
    <div class="loading-state" style="padding: 24px 8px; text-align: center;">
      <div class="nanonavs-loading-spinner" aria-label="Loading vouchers"></div>
      <p style="font-size: 0.74rem; color: var(--foreground-muted); margin-top: 8px;">
        Loading Reward Vouchers from Central Cloud...
      </p>
    </div>
  `;
  try {
    const res = await fetch(`/api/rewards/coupons?_t=${Date.now()}`, { cache: 'no-store' });
    const data = await res.json();
    const coupons = data.coupons || [];

    if (coupons.length === 0) {
      container.innerHTML = '<div class="loading-state">No coupons currently available in catalog.</div>';
      return;
    }

    const userPts = mobileState.user ? mobileState.user.points_balance : 0;

    container.innerHTML = coupons.map((c) => {
      const canAfford = userPts >= c.points_cost;
      return `
        <div class="coupon-card">
          <div class="coupon-top">
            <span class="coupon-brand-badge">${c.brand}</span>
            <span class="coupon-cost-pill">${c.points_cost} PTS</span>
          </div>
          <div class="coupon-title">${c.title}</div>
          <div class="coupon-desc">${c.description}</div>
          <div class="coupon-action-row">
            <span class="coupon-expiry">Valid for ${c.expiry_days} days</span>
            <button class="btn-redeem-coupon" ${!canAfford ? 'disabled' : ''} onclick="redeemCouponAction('${c.coupon_id}')">
              ${canAfford ? 'Redeem Voucher' : 'Need More Points'}
            </button>
          </div>
        </div>
      `;
    }).join('');
    if (window.lucide) window.lucide.createIcons();
  } catch (err) {
    container.innerHTML = '<div class="loading-state" style="color:var(--status-rose);">Failed to load coupons.</div>';
  }
}

async function redeemCouponAction(couponId) {
  if (!mobileState.token) {
    document.getElementById('auth-modal').classList.add('open');
    return;
  }

  try {
    const res = await fetch('/api/rewards/redeem', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${mobileState.token}`
      },
      body: JSON.stringify({ coupon_id: couponId })
    });

    const data = await res.json();
    if (res.ok && data.status === 'success') {
      const r = data.redemption;
      if (mobileState.user) {
        mobileState.user.points_balance = r.new_points_balance;
        updateUserUI();
      }
      alert(`Voucher Claimed!\nPromo Code: ${r.promo_code}\nPresent at ${r.brand} to claim discount.`);
      
      // Switch to My Vouchers tab
      document.getElementById('seg-vouchers-btn').click();
    } else {
      alert(data.detail || 'Redemption failed.');
    }
  } catch (e) {
    console.error('Redeem error:', e);
  }
}

async function loadMyRedeemedVouchers() {
  const container = document.getElementById('rewards-vouchers-view');
  if (!mobileState.token) {
    container.innerHTML = '<div class="loading-state">Sign in to view your redeemed wallet vouchers.</div>';
    return;
  }

  try {
    const res = await fetch('/api/rewards/my-coupons', {
      headers: { 'Authorization': `Bearer ${mobileState.token}` }
    });
    const data = await res.json();
    const list = data.coupons || [];
    document.getElementById('my-vouchers-count').innerText = list.length;

    if (list.length === 0) {
      container.innerHTML = '<div class="loading-state">You have no active vouchers yet. Earn points by driving to claim coupons!</div>';
      return;
    }

    container.innerHTML = list.map((v) => `
      <div class="voucher-card">
        <div class="coupon-top">
          <span class="coupon-brand-badge">${v.brand}</span>
          <span class="role-badge" style="background:rgba(16,185,129,0.15); color:#34d399;">${v.status}</span>
        </div>
        <div class="coupon-title" style="margin-top:6px;">${v.title}</div>
        
        <div class="voucher-code-box">
          <span class="voucher-code">${v.promo_code}</span>
          <button class="btn-copy-code" onclick="copyPromoCode('${v.promo_code}', this)">Copy</button>
        </div>
        
        <div style="font-size:0.7rem; color:var(--foreground-dim);">
          Expires on: ${new Date(v.expires_at).toLocaleDateString()}
        </div>
      </div>
    `).join('');
    if (window.lucide) window.lucide.createIcons();
  } catch (err) {
    container.innerHTML = '<div class="loading-state" style="color:var(--status-rose);">Failed to load vouchers.</div>';
  }
}

window.copyPromoCode = function(code, btn) {
  navigator.clipboard.writeText(code).then(() => {
    const orig = btn.innerText;
    btn.innerText = 'Copied!';
    setTimeout(() => btn.innerText = orig, 1800);
  });
};

// ── Action Listeners & Event Handlers ────────────────────────────────────────

function initActionListeners() {
  // Toggle Trip Button
  document.getElementById('btn-mobile-toggle-trip').addEventListener('click', toggleTrip);

  // Flag Hazard Button
  document.getElementById('btn-mobile-flag').addEventListener('click', async () => {
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (mobileState.token) headers['Authorization'] = `Bearer ${mobileState.token}`;
      const res = await fetch('/api/anomalies/report', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          anomaly_type: 'pothole',
          severity: 'high',
          latitude: mobileState.lastGps.lat,
          longitude: mobileState.lastGps.lon,
          user_id: mobileState.user ? mobileState.user.user_id : 'guest_driver',
          description: 'Citizen driver flagged road hazard'
        })
      });
      const data = await res.json();
      if (data && data.calibrated_user) {
        mobileState.user = data.calibrated_user;
        updateUserUI();
      }
      showMobileToast('Hazard flagged for verification (civic report • 0 pts).');
      postToNativeBridge({ type: 'NATIVE_FLAG_HAZARD' });
      fetchUniversalHazards();
    } catch (e) {
      console.warn('Flag error:', e);
    }
  });

  // Segmented Store vs Vouchers
  document.getElementById('seg-store-btn').addEventListener('click', () => {
    document.getElementById('seg-store-btn').classList.add('active');
    document.getElementById('seg-vouchers-btn').classList.remove('active');
    document.getElementById('rewards-store-view').style.display = 'flex';
    document.getElementById('rewards-vouchers-view').style.display = 'none';
    loadRewardsMarketplace();
  });

  document.getElementById('seg-vouchers-btn').addEventListener('click', () => {
    document.getElementById('seg-vouchers-btn').classList.add('active');
    document.getElementById('seg-store-btn').classList.remove('active');
    document.getElementById('rewards-vouchers-view').style.display = 'flex';
    document.getElementById('rewards-store-view').style.display = 'none';
    loadMyRedeemedVouchers();
  });

  // Basemap Toggle button
  const mobileBasemapBtn = document.getElementById('btn-mobile-basemap');
  if (mobileBasemapBtn) {
    mobileBasemapBtn.addEventListener('click', () => {
      const keys = ['google_roadmap', 'google_hybrid', 'google_night', 'osm_roads'];
      const curIdx = keys.indexOf(mobileState.activeBasemap);
      const nextKey = keys[(curIdx + 1) % keys.length];
      setMobileBasemap(nextKey);
    });
  }

  // Re-center Map button (Center on Current Location)
  document.getElementById('btn-map-recenter').addEventListener('click', () => {
    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          mobileState.lastGps.lat = pos.coords.latitude;
          mobileState.lastGps.lon = pos.coords.longitude;
          if (mobileState.fullMap) {
            mobileState.fullMap.setView([pos.coords.latitude, pos.coords.longitude], 16, { animate: true });
          }
          updateMobileVehicleMarker(pos.coords.latitude, pos.coords.longitude, mobileState.lastHeading || 0);
          showMobileToast(`Centered on current location (±${Math.round(pos.coords.accuracy || 5)}m)`);
        },
        () => {
          if (mobileState.fullMap) {
            mobileState.fullMap.setView([mobileState.lastGps.lat, mobileState.lastGps.lon], 16, { animate: true });
          }
        },
        { enableHighAccuracy: true, timeout: 6000 }
      );
    } else if (mobileState.fullMap) {
      mobileState.fullMap.setView([mobileState.lastGps.lat, mobileState.lastGps.lon], 16, { animate: true });
    }
  });

  // Refresh Hazards
  document.getElementById('btn-map-refresh').addEventListener('click', fetchUniversalHazards);

  // Force Update & Clear App Cache
  const clearCacheBtn = document.getElementById('btn-force-cache-clear');
  if (clearCacheBtn) {
    clearCacheBtn.addEventListener('click', async () => {
      try {
        if ('caches' in window) {
          const keys = await caches.keys();
          await Promise.all(keys.map(k => caches.delete(k)));
        }
        if ('serviceWorker' in navigator) {
          const registrations = await navigator.serviceWorker.getRegistrations();
          for (let r of registrations) {
            await r.unregister();
          }
        }
        localStorage.clear();
        showMobileToast('Cache cleared! Fetching fresh version...');
        setTimeout(() => {
          window.location.reload(true);
        }, 800);
      } catch (e) {
        window.location.reload(true);
      }
    });
  }

  // Logout
  const mobileLogoutBtn = document.getElementById('btn-mobile-logout');
  if (mobileLogoutBtn) {
    mobileLogoutBtn.addEventListener('click', async () => {
      const tok = mobileState.token;
      if (tok && tok !== 'guest_token') {
        try {
          await fetch('/api/auth/logout', {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${tok}` }
          });
        } catch (e) {}
      }
      localStorage.removeItem('nanonavs_token');
      localStorage.removeItem('nanonavs_user');
      mobileState.token = null;
      setGuestUser();
      localStorage.removeItem('nanonavs_token');
      localStorage.removeItem('nanonavs_user');
      mobileState.token = null;
      const authModal = document.getElementById('auth-modal');
      if (authModal) authModal.classList.add('open');
      showMobileToast('Signed out successfully');
    });
  }

  // Close report modal
  const closeReportBtn = document.getElementById('btn-close-report');
  if (closeReportBtn) {
    closeReportBtn.addEventListener('click', () => {
      const repModal = document.getElementById('mobile-report-modal');
      if (repModal) repModal.classList.remove('open');
      // Direct driver to Rewards Wallet to view points and redeem vouchers
      const rewardsTabBtn = document.querySelector('.nav-item[data-tab="tab-rewards"]');
      if (rewardsTabBtn) rewardsTabBtn.click();
    });
  }

  // Client-side password constraint validator matching backend database rules
  function validatePasswordClient(pwd) {
    if (!pwd || pwd.length < 8) return 'Password must be at least 8 characters long.';
    if (/\s/.test(pwd)) return 'Password must not contain spaces.';
    if (!/[A-Z]/.test(pwd)) return 'Password must contain at least one uppercase letter.';
    if (!/[a-z]/.test(pwd)) return 'Password must contain at least one lowercase letter.';
    if (!/[0-9]/.test(pwd)) return 'Password must contain at least one number.';
    if (!/[^A-Za-z0-9\s]/.test(pwd)) return 'Password must contain at least one special character (e.g. ! @ # $ %).';
    return null;
  }

  // Auth Modal Controls
  let isSignupMode = false;
  const tabLogin = document.getElementById('tab-login-btn');
  const tabSignup = document.getElementById('tab-signup-btn');
  const nameField = document.getElementById('auth-name-field');
  const emailField = document.getElementById('auth-email-field');
  const idLbl = document.getElementById('auth-identity-lbl');
  const submitBtn = document.getElementById('btn-auth-submit');
  const pwdRulesEl = document.getElementById('mobile-password-rules');

  if (tabLogin && tabSignup) {
    tabLogin.addEventListener('click', (e) => {
      e.preventDefault();
      isSignupMode = false;
      tabLogin.classList.add('active');
      tabSignup.classList.remove('active');
      if (nameField) nameField.style.display = 'none';
      if (emailField) emailField.style.display = 'none';
      if (pwdRulesEl) pwdRulesEl.style.display = 'none';
      if (idLbl) idLbl.innerText = 'Username or Email';
      if (submitBtn) submitBtn.innerText = 'Sign In';
      const errEl = document.getElementById('auth-error-msg');
      if (errEl) errEl.style.display = 'none';
      const authTitle = document.getElementById('auth-title');
      if (authTitle) authTitle.innerText = 'Driver Sign In';
      const authDesc = document.getElementById('auth-desc');
      if (authDesc) authDesc.innerText = 'Stream sensor data to Central Server Brain & earn redeemable NanoPoints';
    });

    tabSignup.addEventListener('click', (e) => {
      e.preventDefault();
      isSignupMode = true;
      tabSignup.classList.add('active');
      tabLogin.classList.remove('active');
      if (nameField) nameField.style.display = 'flex';
      if (emailField) emailField.style.display = 'flex';
      if (pwdRulesEl) pwdRulesEl.style.display = 'block';
      if (idLbl) idLbl.innerText = 'Choose Username';
      if (submitBtn) submitBtn.innerText = 'Create Account (+5 pts)';
      const errEl = document.getElementById('auth-error-msg');
      if (errEl) errEl.style.display = 'none';
      const authTitle = document.getElementById('auth-title');
      if (authTitle) authTitle.innerText = 'Driver Registration';
      const authDesc = document.getElementById('auth-desc');
      if (authDesc) authDesc.innerText = 'Create a verified driver profile & claim +5 Welcome NanoPoints';
    });
  }

  // View / Hide Password Toggle
  const toggleMobilePwdBtn = document.getElementById('btn-toggle-mobile-password');
  const mobilePwdInput = document.getElementById('auth-password-input');
  if (toggleMobilePwdBtn && mobilePwdInput) {
    toggleMobilePwdBtn.addEventListener('click', () => {
      const isHidden = mobilePwdInput.type === 'password';
      mobilePwdInput.type = isHidden ? 'text' : 'password';
      toggleMobilePwdBtn.setAttribute('aria-label', isHidden ? 'Hide password' : 'Show password');
      toggleMobilePwdBtn.title = isHidden ? 'Hide password' : 'Show password';
      toggleMobilePwdBtn.innerHTML = `<i data-lucide="${isHidden ? 'eye-off' : 'eye'}" style="width: 15px; height: 15px;"></i>`;
      if (window.lucide) window.lucide.createIcons();
    });
  }

  document.getElementById('btn-auth-guest').addEventListener('click', () => {
    document.getElementById('auth-modal').classList.remove('open');
    setGuestUser();
  });

  // Auth Form Submit
  document.getElementById('auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = document.getElementById('auth-error-msg');
    errBox.style.display = 'none';

    const identity = document.getElementById('auth-identity-input').value.trim();
    const password = document.getElementById('auth-password-input').value;

    try {
      if (isSignupMode) {
        const pwdErr = validatePasswordClient(password);
        if (pwdErr) {
          errBox.innerText = pwdErr;
          errBox.style.display = 'block';
          return;
        }
        const fullName = document.getElementById('auth-fullname-input').value.trim();
        const rawEmail = document.getElementById('auth-email-input').value.trim();
        const email = rawEmail || (identity.includes('@') ? identity : `${identity}@nanonavs.com`);
        const res = await fetch('/api/auth/signup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: identity,
            email: email,
            password: password,
            full_name: fullName || identity,
            role: 'driver'
          })
        });
        const data = await res.json();
        if (res.ok && data.token) {
          localStorage.setItem('nanonavs_token', data.token);
          mobileState.token = data.token;
          setAuthenticatedUser(data.user);
        } else {
          errBox.innerText = data.detail || 'Sign up failed.';
          errBox.style.display = 'block';
        }
      } else {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username_or_email: identity,
            password: password,
            portal: 'driver'
          })
        });
        const data = await res.json();
        if (res.ok && data.token) {
          localStorage.setItem('nanonavs_token', data.token);
          mobileState.token = data.token;
          setAuthenticatedUser(data.user);
        } else {
          errBox.innerText = data.detail || 'Invalid credentials.';
          errBox.style.display = 'block';
        }
      }
    } catch (err) {
      errBox.innerText = 'Network error communicating with server.';
      errBox.style.display = 'block';
    }
  });
}

// ── Screen Wake-Lock ────────────────────────────────────────────────────────

async function acquireWakeLock() {
  try {
    if ('wakeLock' in navigator) {
      mobileState.wakeLock = await navigator.wakeLock.request('screen');
    }
  } catch (err) {
    console.warn('WakeLock error:', err);
  }
}

function releaseWakeLock() {
  if (mobileState.wakeLock) {
    mobileState.wakeLock.release().catch(() => {});
    mobileState.wakeLock = null;
  }
}

// ── Background Web Worker ───────────────────────────────────────────────────

function initWorker() {
  try {
    mobileState.sensorWorker = new Worker('/static/sensor-worker.js?v=5.4.0');
    mobileState.sensorWorker.onmessage = async (e) => {
      if (!e.data) return;
      if (e.data.type === 'ANOMALY_TRIGGER' || e.data.type === 'ANOMALY_DETECTED') {
        const p = e.data.payload;
        if (!p || mobileState.currentSpeed < 2.0) return;
        const now = Date.now();
        if (now < (mobileState.warmupUntil || 0)) return;
        // Stream spike straight to /api/trip/frame so server AnomalyDetector scores severity authoritatively
        if (!mobileState.lastFrameSendTime || (now - mobileState.lastFrameSendTime) >= 120) {
          const acc = mobileState.lastAccel || { x: 0.0, y: 0.0, z: 1.0 + (p.peak_vertical_g || 0) };
          dispatchSensorPacket(acc.x, acc.y, acc.z, p.peak_acoustic_db, true);
        }
      } else if (e.data.type === 'HEARTBEAT_TICK') {
        if (!mobileState.tripActive) return;
        const now = Date.now();
        // Keep streaming even if browser throttles main-thread setInterval in background
        if (!mobileState.lastFrameSendTime || (now - mobileState.lastFrameSendTime) >= 900) {
          const acc = mobileState.lastAccel || { x: 0.0, y: 0.0, z: 1.0 };
          dispatchSensorPacket(acc.x, acc.y, acc.z);
        }
        persistMobileTripState();
      } else if (e.data.type === 'GAIT_DETECTED') {
        mobileState.gaitActiveUntil = Date.now() + 2500;
        const modeLabel = document.getElementById('cockpit-mode-label');
        if (modeLabel) modeLabel.innerText = 'Walking Gait Detected • Paused';
        const gaitBanner = document.getElementById('mobile-gait-alert');
        if (gaitBanner) {
          gaitBanner.style.display = 'flex';
          clearTimeout(gaitBanner._timeout);
          gaitBanner._timeout = setTimeout(() => {
            gaitBanner.style.display = 'none';
          }, 2500);
        }
      } else if (e.data.type === 'PHONE_HANDLING_DETECTED') {
        const guardBanner = document.getElementById('mobile-guard-alert');
        if (guardBanner) {
          guardBanner.style.display = 'flex';
          clearTimeout(guardBanner._timeout);
          guardBanner._timeout = setTimeout(() => {
            guardBanner.style.display = 'none';
          }, 2200);
        }
      }
    };
  } catch (e) {
    console.warn('Dedicated Web Worker initialized in fallback mode:', e);
  }
}

// ── Universal Hazards on Map ────────────────────────────────────────────────

async function fetchUniversalHazards() {
  if (!mobileState.anomalyMarkersGroup) return;
  try {
    let bboxParams = '';
    if (mobileState.fullMap && typeof mobileState.fullMap.getBounds === 'function') {
      const b = mobileState.fullMap.getBounds().pad(0.35);
      bboxParams = `&min_lat=${b.getSouth().toFixed(5)}&max_lat=${b.getNorth().toFixed(5)}&min_lon=${b.getWest().toFixed(5)}&max_lon=${b.getEast().toFixed(5)}`;
    }
    const res = await fetch(`/api/anomalies?status=active&limit=150${bboxParams}&_t=${Date.now()}`, { cache: 'no-store' });
    const data = await res.json();
    mobileState.anomalyMarkersGroup.clearLayers();

    const colorMap = {
      pothole: '#ef4444',
      speed_bump: '#06b6d4',
      crack: '#3b82f6',
      surface_depression: '#8b5cf6',
      debris: '#ec4899'
    };

    (data.anomalies || []).filter((a) => a.status !== 'resolved').forEach((a) => {
      const isHump = a.anomaly_type === 'speed_bump';
      const color = colorMap[a.anomaly_type] || '#ef4444';
      const marker = L.circleMarker([a.latitude, a.longitude], {
        radius: isHump ? 7 : 6,
        color: color,
        fillColor: color,
        fillOpacity: isHump ? 0.45 : 0.8,
        weight: isHump ? 2.5 : 1.5,
        dashArray: isHump ? '3 3' : null
      });
      const stateBadge = a.status === 'verified'
        ? `<span style="color:#10b981;font-weight:700;">VERIFIED (${a.verified_by || 'Employee'})</span>`
        : `<span style="color:#f59e0b;font-weight:700;">AUTO-FLAGGED (Pending Employee Review)</span>`;
      const titleLabel = isHump ? 'SPEED HUMP (ROAD FEATURE)' : a.anomaly_type.toUpperCase();
      marker.bindPopup(`<strong>${titleLabel}</strong><br>${stateBadge}<br>Impact: ${(a.peak_vertical_g || 0).toFixed(2)}g<br>Speed: ${Math.round(a.vehicle_speed_kmh || 0)} km/h<br>Devices/Passes: ${a.verified_count || 1}`);
      marker.addTo(mobileState.anomalyMarkersGroup);
    });
  } catch (e) {
    console.warn('Hazards fetch error:', e);
  }
}

// ── Service Worker Registration ─────────────────────────────────────────────

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    let refreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (refreshing) return;
      refreshing = true;
      window.location.reload();
    });
    navigator.serviceWorker.register('/sw.js?v=5.3.0')
      .then((reg) => {
        reg.update();
        reg.addEventListener('updatefound', () => {
          const newWorker = reg.installing;
          if (newWorker) {
            newWorker.addEventListener('statechange', () => {
              if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
                showMobileToast('New update v5.3 detected, applying...');
                setTimeout(() => window.location.reload(true), 1000);
              }
            });
          }
        });
      })
      .catch(() => {});
  }
}

// ── Background Lifecycle, Persistence & Offline Frame Queue ─────────────────

const MOBILE_TRIP_STORAGE_KEY = 'nanonavs_mobile_active_trip';
const MOBILE_FRAME_QUEUE_KEY = 'nanonavs_mobile_offline_frames';
const MAX_MOBILE_QUEUED_FRAMES = 200;

function persistMobileTripState() {
  try {
    if (!mobileState.tripActive) return;
    localStorage.setItem(
      MOBILE_TRIP_STORAGE_KEY,
      JSON.stringify({
        tripId: mobileState.tripId,
        startTime: mobileState.startTime,
        packetsStreamed: mobileState.packetsStreamed,
        anomaliesDetected: mobileState.anomaliesDetected,
        tripDistanceKm: mobileState.tripDistanceKm || 0,
        roadQualityScore: mobileState.roadQualityScore,
        lastGps: mobileState.lastGps,
        savedAt: Date.now()
      })
    );
  } catch (e) {}
}

function clearPersistedMobileTripState() {
  try {
    localStorage.removeItem(MOBILE_TRIP_STORAGE_KEY);
  } catch (e) {}
}

function enqueueMobileOfflineFrame(frame) {
  try {
    const raw = localStorage.getItem(MOBILE_FRAME_QUEUE_KEY);
    const queue = raw ? JSON.parse(raw) : [];
    queue.push(frame);
    if (queue.length > MAX_MOBILE_QUEUED_FRAMES) {
      queue.splice(0, queue.length - MAX_MOBILE_QUEUED_FRAMES);
    }
    localStorage.setItem(MOBILE_FRAME_QUEUE_KEY, JSON.stringify(queue));
  } catch (e) {}
}

async function flushMobileOfflineFrames() {
  try {
    const raw = localStorage.getItem(MOBILE_FRAME_QUEUE_KEY);
    if (!raw) return;
    const queue = JSON.parse(raw);
    if (!Array.isArray(queue) || queue.length === 0) return;

    const remaining = [];
    for (let i = 0; i < queue.length; i++) {
      try {
        const res = await fetch('/api/trip/frame', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(queue[i]),
          keepalive: true
        });
        if (!res.ok) {
          remaining.push(...queue.slice(i));
          break;
        }
      } catch (err) {
        remaining.push(...queue.slice(i));
        break;
      }
    }
    localStorage.setItem(MOBILE_FRAME_QUEUE_KEY, JSON.stringify(remaining));
  } catch (e) {}
}

function flushOfflineViaBeacon() {
  try {
    const raw = localStorage.getItem(MOBILE_FRAME_QUEUE_KEY);
    if (!raw) return;
    const queue = JSON.parse(raw);
    if (!Array.isArray(queue) || queue.length === 0) return;

    const unsent = [];
    for (let i = 0; i < queue.length; i++) {
      const payload = JSON.stringify(queue[i]);
      let queuedOk = false;
      if (navigator.sendBeacon) {
        try {
          queuedOk = navigator.sendBeacon(
            '/api/trip/frame',
            new Blob([payload], { type: 'application/json' })
          );
        } catch (err) {}
      }
      if (!queuedOk) {
        try {
          fetch('/api/trip/frame', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: payload,
            keepalive: true
          }).catch(() => {});
        } catch (err) {
          unsent.push(queue[i]);
        }
      }
    }
    localStorage.setItem(MOBILE_FRAME_QUEUE_KEY, JSON.stringify(unsent));
  } catch (e) {}
}

function initBackgroundLifecycle() {
  document.addEventListener('visibilitychange', () => {
    if (!mobileState.tripActive) return;

    if (document.hidden) {
      persistMobileTripState();
      flushOfflineViaBeacon();
      if (window.keepAliveEngine) window.keepAliveEngine.resume();
    } else {
      acquireWakeLock();
      if (window.keepAliveEngine) window.keepAliveEngine.resume();
      flushMobileOfflineFrames();
      document.getElementById('mobile-packets-label').innerText = `${mobileState.packetsStreamed} pkts streamed`;
    }
  });

  window.addEventListener('pagehide', () => {
    if (mobileState.tripActive) {
      persistMobileTripState();
      flushOfflineViaBeacon();
    }
  });

  window.addEventListener('online', () => {
    flushMobileOfflineFrames();
  });
}

function restoreActiveTripIfAny() {
  try {
    const raw = localStorage.getItem(MOBILE_TRIP_STORAGE_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    // Resume only if saved within the last 4 hours
    if (!saved || !saved.tripId || (Date.now() - (saved.savedAt || 0)) > 4 * 3600 * 1000) {
      clearPersistedMobileTripState();
      return;
    }

    mobileState.tripActive = true;
    mobileState.tripId = saved.tripId;
    mobileState.startTime = saved.startTime || Date.now();
    mobileState.packetsStreamed = saved.packetsStreamed || 0;
    mobileState.anomaliesDetected = saved.anomaliesDetected || 0;
    mobileState.tripDistanceKm = saved.tripDistanceKm || 0;
    mobileState.roadQualityScore = saved.roadQualityScore || 100;
    if (saved.lastGps) mobileState.lastGps = saved.lastGps;

    const btn = document.getElementById('btn-mobile-toggle-trip');
    if (btn) btn.classList.add('active');
    const txt = document.getElementById('btn-trip-text');
    if (txt) txt.innerText = 'END TRIP';
    const icon = document.getElementById('btn-trip-icon');
    if (icon) icon.setAttribute('data-lucide', 'square');
    const flagBtn = document.getElementById('btn-mobile-flag');
    if (flagBtn) flagBtn.disabled = false;
    const modeLbl = document.getElementById('cockpit-mode-label');
    if (modeLbl) modeLbl.innerText = 'Resumed Background Telemetry Stream';
    const bgBanner = document.getElementById('mobile-bg-keepalive-banner');
    if (bgBanner) bgBanner.style.display = 'flex';
    document.getElementById('mobile-packets-label').innerText = `${mobileState.packetsStreamed} pkts streamed`;

    if (!isNativeApkBridge()) {
      startHardwareSensors();
      if (mobileState.sensorWorker) {
        mobileState.sensorWorker.postMessage({ type: 'START_HEARTBEAT' });
      }
      flushMobileOfflineFrames();
    } else {
      postToNativeBridge({ type: 'NATIVE_GET_STATUS' });
    }
  } catch (e) {}
}

// ── Native APK WebView Bridge Callbacks ──────────────────────────────────────

window.onNativeTelemetryTick = function (snap) {
  if (!snap) return;
  try {
    if (snap.tripActive && !mobileState.tripActive) {
      mobileState.tripActive = true;
      mobileState.tripId = snap.tripId || mobileState.tripId;
      mobileState.startTime = snap.startTime || Date.now();
      const btn = document.getElementById('btn-mobile-toggle-trip');
      if (btn) btn.classList.add('active');
      const txt = document.getElementById('btn-trip-text');
      if (txt) txt.innerText = 'END TRIP';
      const icon = document.getElementById('btn-trip-icon');
      if (icon) icon.setAttribute('data-lucide', 'square');
      const flagBtn = document.getElementById('btn-mobile-flag');
      if (flagBtn) flagBtn.disabled = false;
      const bgBanner = document.getElementById('mobile-bg-keepalive-banner');
      if (bgBanner) bgBanner.style.display = 'flex';
      if (window.lucide) window.lucide.createIcons();
    }

    mobileState.currentSpeed = Math.round(snap.speed || 0);
    mobileState.tripDistanceKm = snap.tripDistanceKm || mobileState.tripDistanceKm || 0;
    mobileState.packetsStreamed = snap.packetsStreamed || 0;
    mobileState.roadQualityScore = snap.roadScore !== undefined ? snap.roadScore : mobileState.roadQualityScore;

    const prevHazards = mobileState.anomaliesDetected || 0;
    mobileState.anomaliesDetected = snap.hazardsCount || 0;

    const speedEl = document.getElementById('mobile-hud-speed');
    if (speedEl) speedEl.innerText = mobileState.currentSpeed;
    const gEl = document.getElementById('mobile-hud-g');
    if (gEl) gEl.innerText = `${(snap.verticalG || 1.0).toFixed(2)}g`;
    const gyroEl = document.getElementById('mobile-hud-gyro');
    if (gyroEl) gyroEl.innerText = (snap.gyroVal || 0).toFixed(2);
    const scoreEl = document.getElementById('mobile-hud-score');
    if (scoreEl) scoreEl.innerText = mobileState.roadQualityScore;
    const pktEl = document.getElementById('mobile-packets-label');
    if (pktEl) pktEl.innerText = `${mobileState.packetsStreamed} pkts streamed`;

    const guardBanner = document.getElementById('mobile-guard-alert');
    if (guardBanner) guardBanner.style.display = snap.handlingAlert ? 'flex' : 'none';

    const modeLabel = document.getElementById('cockpit-mode-label');
    if (modeLabel && snap.tripActive) {
      modeLabel.innerText = snap.backgroundMode === 'background_service'
        ? (mobileState.currentSpeed >= 15 ? 'Lock-Screen Service Active' : (mobileState.currentSpeed >= 2 ? 'Traffic Crawl • Lock-Screen Safe' : 'Stationary • Battery Saver (15s)'))
        : 'Native Sensors Active (Foreground)';
    }

    updateOscilloscope(snap.verticalG || 1.0);

    if (snap.lastGps && snap.lastGps.latitude && snap.lastGps.longitude) {
      const h = snap.lastGps.heading || mobileState.lastHeading || 0;
      mobileState.lastHeading = h;
      mobileState.lastGps = {
        lat: snap.lastGps.latitude,
        lon: snap.lastGps.longitude,
        speed: mobileState.currentSpeed,
        alt: snap.lastGps.altitude_m || 920,
        heading: h
      };
      updateMobileVehicleMarker(snap.lastGps.latitude, snap.lastGps.longitude, h);

      const acc = snap.lastGps.accuracy || 20;
      const accLabel = document.getElementById('gps-accuracy-label');
      if (accLabel) {
        accLabel.innerText = `GPS: ±${Math.round(acc)}m`;
      }
    }

    const nowMs = Date.now();
    if (mobileState.anomaliesDetected > prevHazards || (snap.tripActive && (nowMs - (mobileState.nativeHazardPollTs || 0)) > 12000)) {
      mobileState.nativeHazardPollTs = nowMs;
      fetchUniversalHazards();
    }
  } catch (e) {}
};

window.onNativeTripEnded = function (payload) {
  try {
    const snap = (payload && payload.snapshot) || {};
    const dist = parseFloat((snap.tripDistanceKm || mobileState.tripDistanceKm || 0).toFixed(2));
    const srv = (payload && payload.serverResponse) || {
      points_earned: 0,
      report: { road_quality_score: mobileState.roadQualityScore, anomaly_count: mobileState.anomaliesDetected }
    };
    clearPersistedMobileTripState();
    openTripReport(srv, dist);
    fetchUniversalHazards();
  } catch (e) {}
};
