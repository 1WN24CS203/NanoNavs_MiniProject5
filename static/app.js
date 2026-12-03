/**
 * NanoNavs Platform Data Console & Universal Road Intelligence
 * 
 * High-Performance Server-Side Telemetry & Data Management:
 * - Pure observation, multi-pass statistical verification, and resolution dispatch
 * - Zero client-side driving simulation on PC
 * - Console Authentication Gate for server-side team members and engineers
 * - Universal Dynamic Map Synchronization (Server-Sent Events + WebSockets + Delta Polling)
 * - Review 2 Slide 13 Mathematical Verification & Automated Audit Suite
 * - Multi-Pass Defect Resolution Queue & Standard Data Exports (CSV / GeoJSON)
 */

// ── Application State ────────────────────────────────────────────────────────

const consoleState = {
  token: localStorage.getItem('nanonavs_emp_token') || null,
  user: null,
  
  // Leaflet map & layers
  map: null,
  anomalyMarkersGroup: null,
  peerDriversGroup: null,
  anomalyMarkers: {},  // Map anomaly_id -> L.Marker for fast dynamic updates
  peerMarkers: {},     // Map user_id -> L.Marker
  
  // Data caches
  anomalies: [],
  filteredAnomalies: [],
  activeFilter: 'all',
  activeStatusFilter: 'all',
  searchQuery: '',
  drivers: [],
  complaints: [],
  stats: {},
  dbEngine: 'SQL (SQLite)',
  
  // Dynamic sync streams & timers
  eventSource: null,
  sseConnected: false,
  ws: null,
  wsConnected: false,
  wsRetries: 0,
  wsReconnectTimer: null,
  deltaTimer: null,
  lastSyncTime: 0,
  lastSuccessfulPoll: 0,
  geoWatchId: null,
  userHasPanned: false,
  
  // Active selected anomaly in sheet & sync deduplication
  selectedAnomalyId: null,
  resolvedIds: new Set(),
  seenEventKeys: new Set(),
  activeBasemapKey: 'google_roadmap',
  currentBasemapLayer: null
};

// ── Application Entry Point ──────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => {
  initConsoleAuth();
});

// ── 1. Console Authentication Gate ──────────────────────────────────────────

let gateListenersBound = false;
let logoutListenerBound = false;
let dockControlsBound = false;

async function handleConsoleLogout() {
  const tok = consoleState.token;
  localStorage.removeItem('nanonavs_emp_token');
  localStorage.removeItem('nanonavs_emp_user');
  consoleState.token = null;
  consoleState.user = null;

  if (consoleState.eventSource) {
    try { consoleState.eventSource.close(); } catch (e) {}
    consoleState.eventSource = null;
  }
  if (consoleState.ws) {
    try { consoleState.ws.close(); } catch (e) {}
    consoleState.ws = null;
  }
  if (consoleState.deltaTimer) {
    clearInterval(consoleState.deltaTimer);
    consoleState.deltaTimer = null;
  }

  if (tok) {
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${tok}` }
      });
    } catch (e) {}
  }

  window.location.reload();
}

function bindConsoleLogoutButton() {
  if (logoutListenerBound) return;
  const logoutBtn = document.getElementById('btn-user-logout');
  if (logoutBtn) {
    logoutListenerBound = true;
    logoutBtn.addEventListener('click', (e) => {
      e.preventDefault();
      handleConsoleLogout();
    });
  }
}

async function initConsoleAuth() {
  const gateEl = document.getElementById('console-auth-gate');
  const rootEl = document.getElementById('root');

  bindConsoleLogoutButton();

  // Verify existing employee session token (isolated from mobile driver token key)
  if (consoleState.token) {
    try {
      const res = await fetch(`/api/auth/me?_t=${Date.now()}`, {
        headers: { 'Authorization': `Bearer ${consoleState.token}` },
        cache: 'no-store'
      });
      if (res.ok) {
        const data = await res.json();
        const role = (data.user && data.user.role ? String(data.user.role).toLowerCase() : '');
        if (data.user && (role === 'admin' || role === 'staff' || role === 'employee')) {
          localStorage.setItem('nanonavs_emp_user', JSON.stringify(data.user));
          setConsoleSession(data.user);
          return;
        }
        // Reject non-employee tokens from entering the server employee console
        localStorage.removeItem('nanonavs_emp_token');
        localStorage.removeItem('nanonavs_emp_user');
        consoleState.token = null;
      } else if (res.status === 401 || res.status === 403) {
        localStorage.removeItem('nanonavs_emp_token');
        localStorage.removeItem('nanonavs_emp_user');
        consoleState.token = null;
      } else {
        const cached = localStorage.getItem('nanonavs_emp_user');
        if (cached) {
          setConsoleSession(JSON.parse(cached));
          return;
        }
      }
    } catch (e) {
      console.warn('Session verification fallback:', e);
      try {
        const cached = localStorage.getItem('nanonavs_emp_user');
        if (cached) {
          setConsoleSession(JSON.parse(cached));
          return;
        }
      } catch (err) {}
    }
  }

  // Not logged in: show auth gate, hide console
  if (gateEl) gateEl.style.display = 'flex';
  if (rootEl) rootEl.style.display = 'none';
  setupGateEventListeners();
  if (window.lucide) window.lucide.createIcons();
}

function setConsoleSession(user) {
  consoleState.user = user;
  const displayName = user.full_name || user.username || 'Console User';
  const nameEl = document.getElementById('user-display-name');
  if (nameEl) nameEl.innerText = `Account: ${displayName}`;
  
  // Reveal dashboard
  const gateEl = document.getElementById('console-auth-gate');
  if (gateEl) gateEl.style.display = 'none';
  const rootEl = document.getElementById('root');
  if (rootEl) rootEl.style.display = 'flex';

  bindConsoleLogoutButton();

  // Initialize Map & Dynamic Data Workstation
  initConsoleMap();
  initDynamicSync();
  initDockControls();
  fetchDbEngineStatus();
  fetchPlatformStats();
  fetchUniversalDefects();
  fetchActiveFleetDrivers();
  fetchActionTickets();
  
  if (window.lucide) window.lucide.createIcons();
}

function setupGateEventListeners() {
  if (gateListenersBound) return;
  gateListenersBound = true;
  let isSignup = false;
  const loginTab = document.getElementById('gate-login-tab');
  const signupTab = document.getElementById('gate-signup-tab');
  const nameWrap = document.getElementById('gate-name-wrap');
  const emailWrap = document.getElementById('gate-email-wrap');
  const idLbl = document.getElementById('gate-identity-lbl');
  const submitBtn = document.getElementById('btn-gate-submit');
  const errBox = document.getElementById('gate-error');
  const pwdRulesEl = document.getElementById('gate-password-rules');

  function validatePasswordClient(pwd) {
    if (!pwd || pwd.length < 8) return 'Password must be at least 8 characters long.';
    if (/\s/.test(pwd)) return 'Password must not contain spaces.';
    if (!/[A-Z]/.test(pwd)) return 'Password must contain at least one uppercase letter.';
    if (!/[a-z]/.test(pwd)) return 'Password must contain at least one lowercase letter.';
    if (!/[0-9]/.test(pwd)) return 'Password must contain at least one number.';
    if (!/[^A-Za-z0-9\s]/.test(pwd)) return 'Password must contain at least one special character (e.g. ! @ # $ %).';
    return null;
  }

  loginTab.addEventListener('click', (e) => {
    e.preventDefault();
    isSignup = false;
    loginTab.classList.add('active');
    signupTab.classList.remove('active');
    if (nameWrap) nameWrap.style.display = 'none';
    if (emailWrap) emailWrap.style.display = 'none';
    if (idLbl) idLbl.innerText = 'Username or Email';
    if (pwdRulesEl) pwdRulesEl.style.display = 'none';
    if (errBox) errBox.style.display = 'none';
    submitBtn.innerText = 'Enter Platform Console';
  });

  signupTab.addEventListener('click', (e) => {
    e.preventDefault();
    isSignup = true;
    signupTab.classList.add('active');
    loginTab.classList.remove('active');
    if (nameWrap) nameWrap.style.display = 'block';
    if (emailWrap) emailWrap.style.display = 'block';
    if (idLbl) idLbl.innerText = 'Choose Employee Username';
    if (pwdRulesEl) pwdRulesEl.style.display = 'block';
    if (errBox) errBox.style.display = 'none';
    submitBtn.innerText = 'Create Console Account';
  });

  // View / Hide Password Toggle
  const toggleGatePwdBtn = document.getElementById('btn-toggle-gate-password');
  const gatePwdInput = document.getElementById('gate-password');
  if (toggleGatePwdBtn && gatePwdInput) {
    toggleGatePwdBtn.addEventListener('click', () => {
      const isHidden = gatePwdInput.type === 'password';
      gatePwdInput.type = isHidden ? 'text' : 'password';
      toggleGatePwdBtn.setAttribute('aria-label', isHidden ? 'Hide password' : 'Show password');
      toggleGatePwdBtn.title = isHidden ? 'Hide password' : 'Show password';
      toggleGatePwdBtn.innerHTML = `<i data-lucide="${isHidden ? 'eye-off' : 'eye'}" style="width: 15px; height: 15px;"></i>`;
      if (window.lucide) window.lucide.createIcons();
    });
  }

  // Demo Login Quick Fill
  const demoBtn = document.getElementById('btn-demo-login');
  if (demoBtn) {
    demoBtn.addEventListener('click', () => {
      isSignup = false;
      loginTab.classList.add('active');
      signupTab.classList.remove('active');
      if (nameWrap) nameWrap.style.display = 'none';
      if (emailWrap) emailWrap.style.display = 'none';
      if (idLbl) idLbl.innerText = 'Username or Email';
      if (pwdRulesEl) pwdRulesEl.style.display = 'none';
      document.getElementById('gate-identity').value = 'admin';
      document.getElementById('gate-password').value = 'admin123';
      const formEl = document.getElementById('console-auth-form');
      if (formEl) formEl.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    });
  }

  // Form submit
  const authForm = document.getElementById('console-auth-form');
  if (authForm) {
    authForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    errBox.style.display = 'none';

    const identity = document.getElementById('gate-identity').value.trim();
    const password = document.getElementById('gate-password').value;

    try {
      if (isSignup) {
        const pwdErr = validatePasswordClient(password);
        if (pwdErr) {
          errBox.innerText = pwdErr;
          errBox.style.display = 'block';
          return;
        }
        const fullName = document.getElementById('gate-fullname').value.trim();
        const emailInput = document.getElementById('gate-email');
        const rawEmail = emailInput ? emailInput.value.trim() : '';
        const cleanUsername = identity.includes('@') && !rawEmail ? identity.split('@')[0] : identity;
        const finalEmail = rawEmail || (identity.includes('@') ? identity : `${cleanUsername}@nanonavs.internal`);
        const res = await fetch('/api/auth/signup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: cleanUsername,
            email: finalEmail,
            password: password,
            full_name: fullName || cleanUsername || 'Console Engineer',
            role: 'staff'
          })
        });
        const data = await res.json();
        if (res.ok && data.token) {
          localStorage.setItem('nanonavs_emp_token', data.token);
          localStorage.setItem('nanonavs_emp_user', JSON.stringify(data.user));
          consoleState.token = data.token;
          setConsoleSession(data.user);
          showToast(`Employee account saved (${data.user.username})!`);
        } else {
          errBox.innerText = data.detail || 'Account registration failed.';
          errBox.style.display = 'block';
        }
      } else {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username_or_email: identity,
            password: password,
            portal: 'employee'
          })
        });
        const data = await res.json();
        if (res.ok && data.token) {
          localStorage.setItem('nanonavs_emp_token', data.token);
          localStorage.setItem('nanonavs_emp_user', JSON.stringify(data.user));
          consoleState.token = data.token;
          setConsoleSession(data.user);
        } else {
          errBox.innerText = data.detail || 'Invalid credentials. Check username/password.';
          errBox.style.display = 'block';
        }
      }
    } catch (err) {
      errBox.innerText = 'Network error communicating with central server.';
      errBox.style.display = 'block';
    }
  });
  }

  bindConsoleLogoutButton();
}

// ── 2. Leaflet Universal Map Setup (Free Google Maps Basemap + Multi-Layer Engine) ──

const BASEMAP_PRESETS = {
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
    attribution: '&copy; OpenStreetMap contributors',
    night: false
  }
};

function createBasemapLayer(presetKey) {
  const preset = BASEMAP_PRESETS[presetKey] || BASEMAP_PRESETS.google_roadmap;
  const layer = L.tileLayer(preset.url, {
    attribution: preset.attribution,
    subdomains: preset.subdomains || [],
    maxZoom: preset.maxZoom,
    maxNativeZoom: preset.maxNativeZoom,
    referrerPolicy: 'no-referrer',
    crossOrigin: false
  });

  layer.on('tileerror', function(error) {
    const tile = error && error.tile;
    const c = error && error.coords;
    if (!tile || !c) return;
    const attempt = (tile._retryAttempt || 0) + 1;
    tile._retryAttempt = attempt;
    const lyrs = preset.lyrs || 'm';
    const googleMirrors = [
      `https://mts0.google.com/vt/lyrs=${lyrs}&hl=en&x=${c.x}&y=${c.y}&z=${c.z}`,
      `https://mts1.google.com/vt/lyrs=${lyrs}&hl=en&x=${c.x}&y=${c.y}&z=${c.z}`
    ];
    if (preset.lyrs && attempt <= googleMirrors.length) {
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

function showToast(msg) {
  let toast = document.getElementById('console-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'console-toast';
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

function setBasemap(presetKey) {
  if (!consoleState.map) return;
  const preset = BASEMAP_PRESETS[presetKey] || BASEMAP_PRESETS.google_roadmap;
  if (consoleState.currentBasemapLayer) {
    consoleState.map.removeLayer(consoleState.currentBasemapLayer);
  }
  const newLayer = createBasemapLayer(presetKey);
  newLayer.addTo(consoleState.map);
  newLayer.bringToBack();
  consoleState.currentBasemapLayer = newLayer;
  consoleState.activeBasemapKey = presetKey;

  const mapEl = document.getElementById('map');
  if (mapEl) {
    if (preset.night) {
      mapEl.classList.add('map-night-mode');
    } else {
      mapEl.classList.remove('map-night-mode');
    }
  }

  localStorage.setItem('nanonavs_basemap', presetKey);
  showToast(`Basemap: ${preset.name}`);
}

function initConsoleMap() {
  if (consoleState.map) return;

  consoleState.map = L.map('map', {
    zoomControl: false,
    attributionControl: false
  }).setView([12.9716, 77.5946], 13);

  consoleState.map.on('dragstart', () => {
    consoleState.userHasPanned = true;
  });

  // Set default basemap: Google Maps Roadmap
  const defaultKey = localStorage.getItem('nanonavs_basemap') || 'google_roadmap';
  consoleState.currentBasemapLayer = createBasemapLayer(defaultKey);
  consoleState.currentBasemapLayer.addTo(consoleState.map);
  consoleState.activeBasemapKey = defaultKey;

  const mapEl = document.getElementById('map');
  if (mapEl && (BASEMAP_PRESETS[defaultKey] || {}).night) {
    mapEl.classList.add('map-night-mode');
  }

  consoleState.anomalyMarkersGroup = L.layerGroup().addTo(consoleState.map);
  consoleState.peerDriversGroup = L.layerGroup().addTo(consoleState.map);

  // Calibrate initial view from DB user coordinates if available while GPS resolves
  if (consoleState.user && consoleState.user.last_latitude && consoleState.user.last_longitude) {
    const dbLat = consoleState.user.last_latitude;
    const dbLon = consoleState.user.last_longitude;
    consoleState.userLocation = { lat: dbLat, lon: dbLon };
    consoleState.map.setView([dbLat, dbLon], 14);
    renderUserLocationBeacon(dbLat, dbLon, 50);
  }

  // Acquire & continuously track device location with desktop low-accuracy fallback
  acquireConsoleLocation(true, true);
}

function acquireConsoleLocation(shouldCenter = true, startWatch = false) {
  if (!consoleState.map) return;

  const applyCoords = (latitude, longitude, accuracy, panNow) => {
    consoleState.userLocation = { lat: latitude, lon: longitude };
    renderUserLocationBeacon(latitude, longitude, accuracy);
    if (panNow && consoleState.map) {
      consoleState.map.setView([latitude, longitude], 15, { animate: true });
    }
    // Persist latest console location to DB for user calibration
    if (consoleState.token) {
      fetch('/api/drivers/location', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${consoleState.token}`
        },
        body: JSON.stringify({
          user_id: consoleState.user ? consoleState.user.user_id : 'console_admin',
          name: consoleState.user ? (consoleState.user.full_name || consoleState.user.username) : 'Console',
          latitude,
          longitude,
          speed_kmh: 0,
          heading: 0
        })
      }).catch(() => {});
    }
  };

  const fallbackCenter = () => {
    if (!shouldCenter || !consoleState.map) return;
    if (consoleState.drivers && consoleState.drivers.length > 0 && consoleState.drivers[0].latitude) {
      const drv = consoleState.drivers[0];
      consoleState.map.setView([drv.latitude, drv.longitude], 15, { animate: true });
      showToast(`Centered on active driver: ${drv.name || drv.user_id}`);
    } else if (consoleState.user && consoleState.user.last_latitude && consoleState.user.last_longitude) {
      consoleState.map.setView([consoleState.user.last_latitude, consoleState.user.last_longitude], 15, { animate: true });
      renderUserLocationBeacon(consoleState.user.last_latitude, consoleState.user.last_longitude, 50);
      showToast('Centered on last calibrated DB location');
    } else if (consoleState.userLocation) {
      consoleState.map.setView([consoleState.userLocation.lat, consoleState.userLocation.lon], 15, { animate: true });
    } else if (consoleState.anomalies && consoleState.anomalies.length > 0) {
      const first = consoleState.anomalies[0];
      consoleState.map.setView([first.latitude, first.longitude], 14, { animate: true });
      showToast('Location unavailable — centered on latest report');
    } else {
      consoleState.map.setView([12.9716, 77.5946], 13);
      showToast('Browser location unavailable — enable location permission');
    }
  };

  if (!navigator.geolocation) {
    fallbackCenter();
    return;
  }

  navigator.geolocation.getCurrentPosition(
    (pos) => {
      applyCoords(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy, shouldCenter);
      if (shouldCenter) {
        showToast(`Centered on current location (±${Math.round(pos.coords.accuracy || 10)}m)`);
      }
    },
    () => {
      // Desktop browsers without GPS hardware often reject high-accuracy fixes: retry with Wi-Fi/IP accuracy
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          applyCoords(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy, shouldCenter);
          if (shouldCenter) {
            showToast(`Centered on approximate location (±${Math.round(pos.coords.accuracy || 50)}m)`);
          }
        },
        () => fallbackCenter(),
        { enableHighAccuracy: false, timeout: 8000, maximumAge: 300000 }
      );
    },
    { enableHighAccuracy: true, timeout: 4500, maximumAge: 30000 }
  );

  if (startWatch && consoleState.geoWatchId === null) {
    consoleState.geoWatchId = navigator.geolocation.watchPosition(
      (pos) => {
        applyCoords(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy, !consoleState.userHasPanned);
      },
      () => {},
      { enableHighAccuracy: false, maximumAge: 15000, timeout: 15000 }
    );
  }
}

function renderUserLocationBeacon(lat, lon, accuracy) {
  if (!consoleState.map) return;
  if (consoleState.userLocationMarker) {
    consoleState.map.removeLayer(consoleState.userLocationMarker);
  }
  const beaconIcon = L.divIcon({
    className: 'console-user-beacon',
    html: `
      <div style="position: relative; width: 26px; height: 26px;">
        <div style="position: absolute; width: 26px; height: 26px; border-radius: 50%; background: rgba(6, 182, 212, 0.25); animation: ping 2s cubic-bezier(0, 0, 0.2, 1) infinite;"></div>
        <div style="position: absolute; top: 4px; left: 4px; width: 18px; height: 18px; border-radius: 50%; background: #06b6d4; border: 2.5px solid #ffffff; box-shadow: 0 0 12px rgba(6, 182, 212, 0.9);"></div>
      </div>
    `,
    iconSize: [26, 26],
    iconAnchor: [13, 13]
  });
  consoleState.userLocationMarker = L.marker([lat, lon], { icon: beaconIcon })
    .bindPopup(`<div style="font-family: inherit; font-size: 0.85rem;"><strong style="color:#06b6d4;">Your Current Location</strong><br><span style="color:#64748b; font-size:0.75rem;">GPS Fix Accuracy: ±${Math.round(accuracy || 10)}m</span></div>`)
    .addTo(consoleState.map);
}

// ── 3. Database Engine & System Stats ────────────────────────────────────────

async function fetchDbEngineStatus() {
  try {
    const res = await fetch('/api/system/db-status');
    if (res.ok) {
      const data = await res.json();
      consoleState.dbEngine = data.engine || 'SQL (SQLite)';
      const engineEl = document.getElementById('db-engine-text');
      if (engineEl) {
        engineEl.innerText = `DB: ${consoleState.dbEngine}`;
        if (data.employee_database && data.user_database) {
          engineEl.title = `Same Cluster — Employees DB: ${data.employee_database} | Users DB: ${data.user_database} | Telemetry DB: ${data.database}`;
        }
      }
    }
  } catch (err) {
    console.warn('DB status error:', err);
  }
}

async function fetchPlatformStats() {
  try {
    const res = await fetch('/api/stats');
    const d = await res.json();
    consoleState.stats = d;

    document.getElementById('kpi-km').innerText = `${(d.total_km_scanned || d.total_distance_km || 0).toFixed(1)} km`;
    document.getElementById('kpi-defects').innerText = d.total_anomalies || 0;
    
    // Calibrated Road Network Health Index
    const pci = d.average_road_quality ? Math.round(d.average_road_quality) : 82;
    document.getElementById('kpi-pci').innerText = `${pci} / 100`;

    document.getElementById('kpi-orders').innerText = d.open_complaints_count !== undefined ? d.open_complaints_count : (consoleState.complaints.length || 3);
  } catch (err) {
    console.warn('Platform stats error:', err);
  }
}

// ── 4. Universal Defects & Dynamic Map Rendering ─────────────────────────────

function markEventSeen(key) {
  if (consoleState.seenEventKeys.has(key)) return false;
  consoleState.seenEventKeys.add(key);
  if (consoleState.seenEventKeys.size > 500) {
    const first = consoleState.seenEventKeys.values().next().value;
    consoleState.seenEventKeys.delete(first);
  }
  return true;
}

function removeResolvedAnomalyLocally(anomalyId) {
  if (!anomalyId) return;
  consoleState.resolvedIds.add(anomalyId);
  const marker = consoleState.anomalyMarkers[anomalyId];
  if (marker && consoleState.anomalyMarkersGroup) {
    consoleState.anomalyMarkersGroup.removeLayer(marker);
    delete consoleState.anomalyMarkers[anomalyId];
  }
  consoleState.anomalies = consoleState.anomalies.filter((a) => a.anomaly_id !== anomalyId);
  if (consoleState.selectedAnomalyId === anomalyId) {
    consoleState.selectedAnomalyId = null;
    const sheetEl = document.getElementById('anomaly-sheet');
    if (sheetEl) sheetEl.classList.remove('open');
  }
  filterAndRenderDefects();
}

async function fetchUniversalDefects() {
  try {
    const res = await fetch(`/api/anomalies?status=active&limit=1000&_t=${Date.now()}`, { cache: 'no-store' });
    const data = await res.json();
    consoleState.anomalies = (data.anomalies || []).filter(
      (a) => a.status !== 'resolved' && !consoleState.resolvedIds.has(a.anomaly_id)
    );
    consoleState.lastSyncTime = data.server_time || (Date.now() / 1000);
    consoleState.lastSuccessfulPoll = Date.now();
    updateSyncStatusBadge();
    filterAndRenderDefects();
    syncDefectsOnMap(consoleState.anomalies, false);
  } catch (err) {
    console.warn('Defects fetch error:', err);
  }
}

function filterAndRenderDefects() {
  const q = consoleState.searchQuery.toLowerCase();
  const f = consoleState.activeFilter;
  const sf = consoleState.activeStatusFilter || 'all';

  let pendingCount = 0;
  consoleState.anomalies.forEach((a) => {
    if (a.status !== 'resolved' && !consoleState.resolvedIds.has(a.anomaly_id) && a.status !== 'verified') {
      pendingCount++;
    }
  });
  const autoFlagCntEl = document.getElementById('auto-flagged-count');
  if (autoFlagCntEl) autoFlagCntEl.innerText = pendingCount;

  consoleState.filteredAnomalies = consoleState.anomalies.filter((a) => {
    if (a.status === 'resolved' || consoleState.resolvedIds.has(a.anomaly_id)) return false;
    if (f !== 'all' && a.anomaly_type !== f) return false;
    if (sf === 'auto_flagged' && a.status === 'verified') return false;
    if (sf === 'verified' && a.status !== 'verified') return false;
    if (q) {
      const matchId = (a.anomaly_id || '').toLowerCase().includes(q);
      const matchAddr = (a.address || '').toLowerCase().includes(q);
      const matchCoords = `${a.latitude},${a.longitude}`.includes(q);
      return matchId || matchAddr || matchCoords;
    }
    return true;
  });

  renderDockDefectList();
}

function renderDockDefectList() {
  const container = document.getElementById('dock-defect-list');
  const list = consoleState.filteredAnomalies;

  if (list.length === 0) {
    container.innerHTML = `
      <div style="text-align: center; padding: 48px 18px; color: var(--foreground-muted);">
        <i data-lucide="shield-check" style="width: 28px; height: 28px; color: var(--status-emerald); margin: 0 auto 10px; display: block;"></i>
        <div style="font-weight: 700; font-size: 0.86rem; color: #fff; margin-bottom: 4px;">Zero Hazards Recorded</div>
        <div style="font-size: 0.72rem; line-height: 1.4; color: var(--foreground-dim);">The system database is clean. Drive with the Mobile Rig to record live real-world road anomalies.</div>
      </div>
    `;
    if (window.lucide) window.lucide.createIcons();
    return;
  }

  container.innerHTML = list.map((a) => {
    const isHump = a.anomaly_type === 'speed_bump';
    const typeLabel = isHump ? 'SPEED HUMP' : (a.anomaly_type || 'pothole').replace('_', ' ').toUpperCase();
    const sev = a.severity || 'moderate';
    const passes = a.verified_count || 1;
    const conf = Math.round((a.confidence || 0.8) * 100);
    const avgG = (a.peak_vertical_g || 1.6).toFixed(2);
    const avgSpeed = Math.round(a.vehicle_speed_kmh || 40);
    const address = a.address || `${a.latitude.toFixed(5)}, ${a.longitude.toFixed(5)}`;
    const coordStr = `${a.latitude.toFixed(5)}° N, ${a.longitude.toFixed(5)}° E`;
    const isVerified = a.status === 'verified';
    const categoryBadge = isHump
      ? `<span class="verify-state-badge" style="background:rgba(6,182,212,0.16);border:1px solid rgba(6,182,212,0.4);color:#22d3ee;">HUMP</span>`
      : `<span class="severity-badge ${sev}">${sev.toUpperCase()}</span>`;
    const statusBadge = isVerified
      ? `<span class="verify-state-badge verified">VERIFIED</span>`
      : `<span class="verify-state-badge auto-flagged">AUTO-FLAGGED</span>`;
    const quickVerifyBtn = isVerified
      ? ''
      : `<button class="btn-inline-verify" onclick="event.stopPropagation(); verifyDefectFromEmployee('${a.anomaly_id}')">Verify</button>`;

    return `
      <div class="dock-defect-item ${consoleState.selectedAnomalyId === a.anomaly_id ? 'selected' : ''}" onclick="selectDefectFromDock('${a.anomaly_id}')">
        <div class="dock-defect-top">
          ${categoryBadge}
          <span class="dock-defect-type">${typeLabel}</span>
          ${statusBadge}
          <span class="dock-passes-badge">${passes} PASSES</span>
        </div>
        
        <div class="dock-defect-addr">${address}</div>
        <div class="dock-defect-coords">${coordStr}</div>

        <div class="dock-defect-meta">
          <span>Impact: <strong>${avgG}g</strong></span>
          <span>Speed: <strong>${avgSpeed} km/h</strong></span>
          <span style="color:var(--accent-cyan); font-weight:600;">Conf: ${conf}%</span>
          ${quickVerifyBtn}
        </div>
      </div>
    `;
  }).join('');
}

window.selectDefectFromDock = function(anomalyId) {
  consoleState.selectedAnomalyId = anomalyId;
  renderDockDefectList();

  const anom = consoleState.anomalies.find((a) => a.anomaly_id === anomalyId);
  if (anom && consoleState.map) {
    consoleState.map.setView([anom.latitude, anom.longitude], 16, { animate: true });
    openAnomalySheet(anom);
  }
};

/**
 * Universal dynamic map sync:
 * Updates existing markers smoothly and adds new ones with beacon pulses,
 * avoiding wiping the whole map on every server update!
 */
function syncDefectsOnMap(anomalies, shouldPulse) {
  if (!consoleState.anomalyMarkersGroup || !consoleState.map) return;

  const activeList = (anomalies || []).filter(
    (a) => a.status !== 'resolved' && !consoleState.resolvedIds.has(a.anomaly_id)
  );

  if (!shouldPulse && activeList.length === 0) {
    consoleState.anomalyMarkersGroup.clearLayers();
    consoleState.anomalyMarkers = {};
    return;
  }

  // Only prune missing markers during a full sync (!shouldPulse); incremental pulses pass a subset
  if (!shouldPulse) {
    const incomingIds = new Set(activeList.map((a) => a.anomaly_id));
    Object.keys(consoleState.anomalyMarkers).forEach((id) => {
      if (!incomingIds.has(id)) {
        consoleState.anomalyMarkersGroup.removeLayer(consoleState.anomalyMarkers[id]);
        delete consoleState.anomalyMarkers[id];
      }
    });
  }

  const typeSVGs = {
    pothole: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
    speed_bump: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M2 18c3-6 5-6 8 0s5 6 8 0 4-4 4-4"/></svg>',
    crack: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
    surface_depression: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="12" r="10"/><path d="m16 12-4-4-4 4"/></svg>'
  };

  activeList.forEach((a) => {
    if (!a.latitude || !a.longitude) return;

    const existingMarker = consoleState.anomalyMarkers[a.anomaly_id];
    if (existingMarker) {
      // Update coordinates & data in place
      existingMarker.setLatLng([a.latitude, a.longitude]);
      existingMarker.anomalyData = a;
      if (shouldPulse) {
        const el = existingMarker.getElement();
        if (el) {
          const pin = el.querySelector('.vector-pin');
          if (pin) {
            pin.classList.remove('dynamic-update');
            void pin.offsetWidth; // Trigger reflow
            pin.classList.add('dynamic-update');
          }
        }
      }
      return;
    }

    // Create fresh marker with precision vector icon
    const iconSvg = typeSVGs[a.anomaly_type] || typeSVGs.pothole;
    const sevClass = a.severity ? `severity-${a.severity}` : 'severity-moderate';
    const pulseClass = shouldPulse ? 'dynamic-update' : '';

    const customHtml = `
      <div class="vector-pin ${sevClass} ${pulseClass}" title="${a.anomaly_type.toUpperCase()} (${a.verified_count || 1} passes)">
        ${iconSvg}
      </div>
    `;

    const markerIcon = L.divIcon({
      html: customHtml,
      className: '',
      iconSize: [28, 28],
      iconAnchor: [14, 14]
    });

    const marker = L.marker([a.latitude, a.longitude], { icon: markerIcon });
    marker.anomalyData = a;
    marker.on('click', () => {
      selectDefectFromDock(a.anomaly_id);
    });
    marker.addTo(consoleState.anomalyMarkersGroup);
    consoleState.anomalyMarkers[a.anomaly_id] = marker;
  });
}

function openAnomalySheet(anomaly) {
  const sheet = document.getElementById('anomaly-sheet');
  const typeSVGs = {
    pothole: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
    speed_bump: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M2 18c3-6 5-6 8 0s5 6 8 0 4-4 4-4"/></svg>',
    crack: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
    surface_depression: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="12" r="10"/><path d="m16 12-4-4-4 4"/></svg>'
  };

  document.getElementById('sheet-type-icon').innerHTML = typeSVGs[anomaly.anomaly_type] || typeSVGs.pothole;
  document.getElementById('sheet-type-text').innerText = `${anomaly.anomaly_type.replace('_', ' ').toUpperCase()} DEFECT`;
  document.getElementById('sheet-address').innerText = anomaly.address || `${anomaly.latitude.toFixed(5)}° N, ${anomaly.longitude.toFixed(5)}° E`;
  
  const verifyStatusEl = document.getElementById('sheet-verify-status');
  const markVerifiedBtn = document.getElementById('btn-mark-verified');
  const isVerified = anomaly.status === 'verified';
  if (verifyStatusEl) {
    verifyStatusEl.className = `verify-state-badge ${isVerified ? 'verified' : 'auto-flagged'}`;
    verifyStatusEl.innerText = isVerified
      ? `VERIFIED BY ${(anomaly.verified_by || 'SERVER EMPLOYEE').toUpperCase()}`
      : 'AUTO-FLAGGED • PENDING EMPLOYEE VERIFICATION';
  }
  if (markVerifiedBtn) {
    markVerifiedBtn.disabled = isVerified;
    markVerifiedBtn.innerHTML = isVerified
      ? '<i data-lucide="shield-check" style="width: 14px; height: 14px; color: var(--status-emerald);"></i> Employee Verified'
      : '<i data-lucide="check" style="width: 14px; height: 14px; color: var(--status-emerald);"></i> Verify Hazard (Employee)';
  }

  // Statistical running averages & Slide 13 metrics
  document.getElementById('sheet-peak-g').innerText = `${(anomaly.peak_vertical_g || 1.6).toFixed(2)} g (Avg)`;
  document.getElementById('sheet-speed').innerText = `${Math.round(anomaly.vehicle_speed_kmh || 40)} km/h (Avg)`;
  document.getElementById('sheet-conf').innerText = `${Math.round((anomaly.confidence || 0.8) * 100)}%`;
  document.getElementById('sheet-verified').innerText = `${anomaly.verified_count || 1} passes`;

  sheet.currentAnomalyId = anomaly.anomaly_id;
  sheet.classList.add('open');
  if (window.lucide) window.lucide.createIcons();
}

// ── 5. Active Fleet Telemetry ────────────────────────────────────────────────

async function fetchActiveFleetDrivers() {
  try {
    const res = await fetch('/api/drivers');
    const data = await res.json();
    consoleState.drivers = data.drivers || [];
    
    document.getElementById('active-drivers-badge').innerText = `${consoleState.drivers.length} Fleet Units Online`;
    document.getElementById('fleet-count-tab').innerText = consoleState.drivers.length;

    renderFleetRadarList();
    renderFleetMarkersOnMap();
  } catch (e) {
    console.warn('Fleet radar error:', e);
  }
}

function formatDurationShort(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}m ${rem < 10 ? '0' : ''}${rem}s`;
}

function renderFleetRadarList() {
  const container = document.getElementById('dock-fleet-list');
  const drivers = consoleState.drivers;

  if (drivers.length === 0) {
    container.innerHTML = '<div class="loading-state">No driver sensor rigs currently streaming. Open the Driver Rig (/mobile) on a phone to stream live telemetry!</div>';
    return;
  }

  const nowSec = Date.now() / 1000;
  container.innerHTML = drivers.map((d) => {
    const agoSec = Math.max(0, Math.round(nowSec - (d.updated_at || nowSec)));
    const agoLabel = agoSec <= 2 ? 'Just now' : `${agoSec}s ago`;
    const elapsedSec = d.started_at ? Math.max(0, nowSec - d.started_at) : 0;
    const stateTxt = (d.sensor_state || ((d.speed_kmh || 0) >= 15 ? 'Active Streaming' : 'Standby')).toUpperCase();
    const isActiveStream = (d.speed_kmh || 0) >= 15 || stateTxt.includes('BACKGROUND') || stateTxt.includes('STREAM');
    const stateBg = isActiveStream ? 'rgba(16,185,129,0.16)' : 'rgba(245,158,11,0.16)';
    const stateColor = isActiveStream ? '#34d399' : '#fbbf24';
    const userHandle = d.username ? `@${d.username}` : d.user_id;
    const emailStr = d.email ? ` • ${d.email}` : '';
    const vG = d.vertical_g !== undefined ? `${Number(d.vertical_g).toFixed(2)}g` : '--';
    const gyro = d.gyro_rad_s !== undefined ? `${Number(d.gyro_rad_s).toFixed(2)} rad/s` : '--';
    const db = d.acoustic_db !== undefined ? `${Math.round(d.acoustic_db)} dB` : '--';

    return `
      <div class="dock-fleet-item collector-card">
        <div style="display:flex; align-items:center; justify-content:space-between; gap:6px;">
          <div>
            <div style="font-weight:700; color:#fff; font-size:0.82rem;">${d.name || d.user_id}</div>
            <div style="font-size:0.68rem; color:var(--foreground-muted);">${userHandle}${emailStr} • <span style="color:#fbbf24;">🪙 ${d.points_balance ?? 0} pts</span></div>
          </div>
          <span class="role-badge" style="background:${stateBg}; color:${stateColor};">${stateTxt}</span>
        </div>

        <div class="collector-details-grid">
          <div><span>Trip</span><strong>${d.trip_id || '--'}</strong></div>
          <div><span>Duration</span><strong>${d.started_at ? formatDurationShort(elapsedSec) : agoLabel}</strong></div>
          <div><span>Packets</span><strong>${d.packets_count ?? '--'} pkts</strong></div>
          <div><span>Flagged</span><strong>${d.anomalies_count ?? 0} hazards</strong></div>
          <div><span>Speed / Hdg</span><strong>${Math.round(d.speed_kmh || 0)} km/h • ${Math.round(d.heading || 0)}°</strong></div>
          <div><span>Vertical G / Audio</span><strong>${vG} • ${db}</strong></div>
          <div><span>Gyroscope</span><strong>${gyro}</strong></div>
          <div><span>Distance</span><strong>${Number(d.distance_km || 0).toFixed(2)} km</strong></div>
        </div>

        <div style="display:flex; justify-content:space-between; align-items:center; font-size:0.67rem; font-family:var(--font-mono); color:var(--accent-cyan); margin-top:6px;">
          <span>GPS: ${d.latitude ? d.latitude.toFixed(5) : '--'}° N, ${d.longitude ? d.longitude.toFixed(5) : '--'}° E</span>
          <span style="color:var(--foreground-dim);">Updated ${agoLabel}</span>
        </div>
      </div>
    `;
  }).join('');
}

function renderFleetMarkersOnMap() {
  if (!consoleState.peerDriversGroup) return;

  const activeIds = new Set(consoleState.drivers.map((d) => d.user_id));
  Object.keys(consoleState.peerMarkers).forEach((uid) => {
    if (!activeIds.has(uid)) {
      consoleState.peerDriversGroup.removeLayer(consoleState.peerMarkers[uid]);
      delete consoleState.peerMarkers[uid];
    }
  });

  consoleState.drivers.forEach((driver) => {
    const { user_id, latitude, longitude, speed_kmh, heading, name } = driver;
    if (!latitude || !longitude) return;
    const normHeading = Math.round(heading || 0);
    const popupHtml = `
      <div style="font-size:12px;line-height:1.45;">
        <strong>${name || user_id}</strong> ${driver.username ? `(@${driver.username})` : ''}<br>
        ${driver.email ? `Email: ${driver.email}<br>` : ''}
        Trip: <code>${driver.trip_id || '--'}</code><br>
        State: <strong>${driver.sensor_state || 'Live'}</strong><br>
        Speed: <strong>${Math.round(speed_kmh || 0)} km/h</strong> | Impact: ${driver.vertical_g !== undefined ? Number(driver.vertical_g).toFixed(2) + 'g' : '--'}<br>
        Packets: ${driver.packets_count ?? '--'} | Flagged: ${driver.anomalies_count ?? 0}
      </div>
    `;

    if (!consoleState.peerMarkers[user_id]) {
      const icon = L.divIcon({
        html: `<div class="nav-vehicle-pointer" style="transform: rotate(${normHeading}deg);">
          <svg viewBox="0 0 24 24" width="28" height="28">
            <polygon points="12,2 22,20 12,16 2,20" fill="#06b6d4" stroke="#ffffff" stroke-width="2" stroke-linejoin="round"/>
          </svg>
        </div>`,
        className: '',
        iconSize: [28, 28],
        iconAnchor: [14, 14]
      });
      const marker = L.marker([latitude, longitude], { icon }).addTo(consoleState.peerDriversGroup);
      marker.bindPopup(popupHtml);
      consoleState.peerMarkers[user_id] = marker;
    } else {
      consoleState.peerMarkers[user_id].setLatLng([latitude, longitude]);
      consoleState.peerMarkers[user_id].setPopupContent(popupHtml);
      const el = consoleState.peerMarkers[user_id].getElement();
      if (el) {
        const ptr = el.querySelector('.nav-vehicle-pointer');
        if (ptr) ptr.style.transform = `rotate(${normHeading}deg)`;
      }
    }
  });
}

// ── 6. Review 2 Slide 13 Verification Audit Suite ───────────────────────────

async function runVerificationAudit() {
  const container = document.getElementById('audit-results-container');
  const summaryText = document.getElementById('audit-summary-text');
  const checksList = document.getElementById('audit-checks-list');

  container.style.display = 'block';
  summaryText.innerText = 'RUNNING MATHEMATICAL AUDIT...';
  checksList.innerHTML = `
    <div class="loading-state" style="padding: 18px 8px; text-align: center;">
      <p style="font-size: 0.74rem; color: var(--foreground-muted);">
        Verifying Slide 13 Hard Gates, Multi-Pass Centroids, and ASTM D6433 Scoring...
      </p>
    </div>
  `;

  try {
    const res = await fetch('/api/admin/run-tests', { method: 'POST' });
    const data = await res.json();

    if (data.all_passed) {
      summaryText.innerText = 'ALL SYSTEM VERIFICATIONS PASSED (100% OPERATIONAL)';
    } else {
      summaryText.innerText = 'AUDIT WARNING: SOME CHECKS REQUIRE ATTENTION';
    }

    checksList.innerHTML = (data.audit_checks || []).map((c) => `
      <div style="background:var(--card); border:1px solid var(--border); border-radius:6px; padding:8px 10px;">
        <div style="display:flex; align-items:center; justify-content:space-between;">
          <span style="font-size:0.75rem; font-weight:600; color:#fff;">${c.check}</span>
          <span class="role-badge" style="background:${c.status === 'PASSED' ? 'rgba(16,185,129,0.15)' : 'rgba(244,63,94,0.15)'}; color:${c.status === 'PASSED' ? '#34d399' : '#fb7185'}; font-size:0.65rem;">
            ${c.status}
          </span>
        </div>
        <p style="font-size:0.7rem; color:var(--foreground-muted); margin-top:3px;">${c.detail}</p>
      </div>
    `).join('');

    if (window.lucide) window.lucide.createIcons();
  } catch (err) {
    summaryText.innerText = 'AUDIT FAILED TO COMMUNICATE WITH SERVER';
    checksList.innerHTML = `<div style="color:var(--status-rose); font-size:0.75rem;">Error: ${err.message}</div>`;
  }
}

// ── 7. Resolution Action Queue Tickets ──────────────────────────────────────

async function fetchActionTickets() {
  try {
    const res = await fetch('/api/complaints');
    const data = await res.json();
    consoleState.complaints = data.complaints || [];
    renderActionTicketsList('all');
  } catch (err) {
    console.warn('Action tickets error:', err);
  }
}

function renderActionTicketsList(filter) {
  const container = document.getElementById('tickets-container');
  const filtered = consoleState.complaints.filter((c) => {
    if (filter === 'all') return true;
    return c.status === filter;
  });

  if (filtered.length === 0) {
    container.innerHTML = '<div style="text-align:center; padding:30px; color:var(--foreground-dim);">No action tickets in this category.</div>';
    return;
  }

  container.innerHTML = filtered.map((c) => `
    <div class="ticket-row" style="background:var(--card); border:1px solid var(--border); border-radius:8px; padding:12px; margin-bottom:8px;">
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <span style="font-family:var(--font-mono); font-size:0.75rem; color:var(--accent-cyan);">${c.ticket_number || c.complaint_id}</span>
        <span class="role-badge ${c.status === 'Resolved' ? 'emerald' : (c.status === 'In Progress' ? 'amber' : 'rose')}">${c.status}</span>
      </div>
      <div style="font-size:0.82rem; font-weight:600; color:#fff; margin-top:4px;">${c.defect_type ? c.defect_type.toUpperCase() + ' REPAIR ORDER' : c.title}</div>
      <div style="font-size:0.72rem; color:var(--foreground-muted); margin-top:2px;">Location: ${c.address || c.location_address || 'Road Surface'}</div>
      <div style="margin-top:8px; display:flex; gap:6px;">
        <button class="btn-ghost-action" style="font-size:0.7rem; padding:4px 8px;" onclick="updateTicketStatus('${c.complaint_id}', 'In Progress')">Mark Active</button>
        <button class="btn-ghost-action" style="font-size:0.7rem; padding:4px 8px;" onclick="updateTicketStatus('${c.complaint_id}', 'Resolved')">Mark Resolved</button>
      </div>
    </div>
  `).join('');
}

window.updateTicketStatus = async function(ticketId, status) {
  try {
    await fetch(`/api/complaints/${ticketId}?status=${encodeURIComponent(status)}`, { method: 'PATCH' });
    fetchActionTickets();
  } catch (e) {
    console.warn('Update ticket error:', e);
  }
};

// ── 8. Dock Controls & Event Listeners ───────────────────────────────────────

function initDockControls() {
  if (dockControlsBound) return;
  dockControlsBound = true;

  document.querySelectorAll('.dock-tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.dock-tab-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');

      const target = btn.getAttribute('data-dock-tab');
      document.querySelectorAll('.dock-tab-content').forEach((c) => c.classList.remove('active'));
      const targetPane = document.getElementById(`dock-tab-${target}`);
      if (targetPane) targetPane.classList.add('active');

      if (target === 'fleet') fetchActiveFleetDrivers();
      if (target === 'hazards') filterAndRenderDefects();
    });
  });

  const searchInput = document.getElementById('hazard-search-input');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      consoleState.searchQuery = e.target.value.trim();
      filterAndRenderDefects();
    });
  }

  document.querySelectorAll('.filter-pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      document.querySelectorAll('.filter-pill').forEach((p) => p.classList.remove('active'));
      pill.classList.add('active');
      consoleState.activeFilter = pill.getAttribute('data-filter');
      filterAndRenderDefects();
    });
  });

  document.querySelectorAll('.status-pill-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.status-pill-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      consoleState.activeStatusFilter = btn.getAttribute('data-status-filter') || 'all';
      filterAndRenderDefects();
    });
  });

  // Dock Collapse / Expand (Minimize Panel)
  const dock = document.getElementById('platform-data-dock');
  const toggleDockBtn = document.getElementById('btn-toggle-dock');
  if (dock && toggleDockBtn) {
    toggleDockBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const isCollapsed = dock.classList.toggle('collapsed');
      toggleDockBtn.title = isCollapsed ? 'Expand Panel' : 'Collapse Panel';
      toggleDockBtn.setAttribute('aria-expanded', String(!isCollapsed));
      setTimeout(() => {
        if (consoleState.map) consoleState.map.invalidateSize();
      }, 260);
    });
  }

  // Map Tools
  const layerBtn = document.getElementById('ctrl-layer-btn');
  if (layerBtn) {
    layerBtn.addEventListener('click', () => {
      const keys = ['google_roadmap', 'google_hybrid', 'google_night', 'osm_roads'];
      const currentIdx = keys.indexOf(consoleState.activeBasemapKey);
      const nextKey = keys[(currentIdx + 1) % keys.length];
      setBasemap(nextKey);
    });
  }
  const centerBtn = document.getElementById('ctrl-center-btn');
  if (centerBtn) {
    centerBtn.addEventListener('click', () => {
      consoleState.userHasPanned = false;
      acquireConsoleLocation(true, false);
    });
  }
  const refreshBtn = document.getElementById('ctrl-refresh-btn');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', () => {
      fetchUniversalDefects();
      fetchActiveFleetDrivers();
      fetchPlatformStats();
      showToast('Refreshed live telemetry');
    });
  }

  // Close Anomaly Sheet
  const closeSheetBtn = document.getElementById('close-sheet-btn');
  if (closeSheetBtn) {
    closeSheetBtn.addEventListener('click', () => {
      const sheetEl = document.getElementById('anomaly-sheet');
      if (sheetEl) sheetEl.classList.remove('open');
      consoleState.selectedAnomalyId = null;
      renderDockDefectList();
    });
  }

  // Dispatch Action Ticket from sheet
  const dispatchBtn = document.getElementById('btn-dispatch-ticket');
  if (dispatchBtn) {
    dispatchBtn.addEventListener('click', async () => {
      const sheetEl = document.getElementById('anomaly-sheet');
      const anomId = sheetEl ? sheetEl.currentAnomalyId : null;
      if (!anomId) return;
      try {
        const res = await fetch('/api/complaints/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            anomaly_id: anomId,
            department: 'Road Infrastructure Maintenance'
          })
        });
        if (res.ok) {
          showToast('Action ticket dispatched to road repair queue!');
          fetchActionTickets();
          fetchPlatformStats();
        }
      } catch (e) {
        showToast('Failed to dispatch action ticket.');
      }
    });
  }

  // Mark Verified (Server Employee Action)
  window.verifyDefectFromEmployee = async function(anomId) {
    if (!anomId) return;
    try {
      const headers = {};
      if (consoleState.token) headers['Authorization'] = `Bearer ${consoleState.token}`;
      const res = await fetch(`/api/anomalies/${anomId}/verify`, {
        method: 'POST',
        headers
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        showToast(errData.detail || 'Employee verification failed.');
        return;
      }
      const updated = await res.json();
      const idx = consoleState.anomalies.findIndex((a) => a.anomaly_id === anomId);
      if (idx >= 0) consoleState.anomalies[idx] = { ...consoleState.anomalies[idx], ...updated };
      filterAndRenderDefects();
      const sheetEl = document.getElementById('anomaly-sheet');
      if (sheetEl && sheetEl.classList.contains('open') && sheetEl.currentAnomalyId === anomId && idx >= 0) {
        openAnomalySheet(consoleState.anomalies[idx]);
      }
      showToast(`Verified by ${updated.verified_by || 'Server Employee'}.`);
    } catch (e) {
      showToast('Failed to verify hazard.');
    }
  };

  const markVerifiedBtn = document.getElementById('btn-mark-verified');
  if (markVerifiedBtn) {
    markVerifiedBtn.addEventListener('click', async () => {
      const sheetEl = document.getElementById('anomaly-sheet');
      const anomId = sheetEl ? sheetEl.currentAnomalyId : null;
      await window.verifyDefectFromEmployee(anomId);
    });
  }

  // Mark Resolved
  const markResolvedBtn = document.getElementById('btn-mark-resolved');
  if (markResolvedBtn) {
    markResolvedBtn.addEventListener('click', async () => {
      const sheetEl = document.getElementById('anomaly-sheet');
      const anomId = sheetEl ? sheetEl.currentAnomalyId : null;
      if (!anomId) return;
      try {
        removeResolvedAnomalyLocally(anomId);
        markEventSeen(`RESOLVED:${anomId}`);
        const res = await fetch(`/api/anomalies/${anomId}/resolve`, { method: 'POST' });
        if (res.ok) {
          showToast('Defect marked repaired & resolved.');
          fetchActionTickets();
          fetchPlatformStats();
        }
      } catch (e) {}
    });
  }

  // Trigger Audit from Tab & Navbar
  const runAuditBtn = document.getElementById('btn-run-audit');
  if (runAuditBtn) {
    runAuditBtn.addEventListener('click', () => {
      if (dock && dock.classList.contains('collapsed')) {
        dock.classList.remove('collapsed');
      }
      const auditTab = document.querySelector('.dock-tab-btn[data-dock-tab="audit"]');
      if (auditTab) auditTab.click();
      runVerificationAudit();
    });
  }
  const triggerAuditTabBtn = document.getElementById('btn-trigger-audit-tab');
  if (triggerAuditTabBtn) {
    triggerAuditTabBtn.addEventListener('click', runVerificationAudit);
  }

  // Complaints / Tickets Modal
  const modal = document.getElementById('complaints-modal');
  const complaintsModalBtn = document.getElementById('complaints-modal-btn');
  if (complaintsModalBtn && modal) {
    complaintsModalBtn.addEventListener('click', () => {
      modal.classList.add('open');
      fetchActionTickets();
    });
  }
  const closeComplaintsBtn = document.getElementById('close-complaints-btn');
  if (closeComplaintsBtn && modal) {
    closeComplaintsBtn.addEventListener('click', () => {
      modal.classList.remove('open');
    });
  }

  // Ticket filters
  document.querySelectorAll('.filter-dock-pill[data-complaint-filter]').forEach((pill) => {
    pill.addEventListener('click', () => {
      document.querySelectorAll('.filter-dock-pill[data-complaint-filter]').forEach((p) => p.classList.remove('active'));
      pill.classList.add('active');
      renderActionTicketsList(pill.getAttribute('data-complaint-filter'));
    });
  });
}

// ── 9. Universal Dynamic Map Synchronization ─────────────────────────────────

/**
 * Connects to Server-Sent Events (SSE) and WebSocket for instant push updates.
 * Plus periodic incremental delta sync so the map is 100% universal across all devices.
 */
function initDynamicSync() {
  initSSE();
  initWebSocket();
  startDeltaSyncPolling();
}

function initSSE() {
  if (typeof EventSource === 'undefined') return;

  try {
    if (consoleState.eventSource) consoleState.eventSource.close();
    consoleState.eventSource = new EventSource('/api/stream/events');

    consoleState.eventSource.onopen = () => {
      consoleState.sseConnected = true;
      updateSyncStatusBadge();
    };

    consoleState.eventSource.onmessage = (e) => {
      try {
        consoleState.sseConnected = true;
        const msg = JSON.parse(e.data);
        handleLiveEvent(msg);
      } catch (err) {}
    };

    consoleState.eventSource.onerror = () => {
      consoleState.sseConnected = false;
      updateSyncStatusBadge();
    };
  } catch (err) {
    console.warn('SSE connection warning:', err);
  }
}

function playNotificationChime(type) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    if (type === 'critical') {
      osc.frequency.setValueAtTime(880, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(440, ctx.currentTime + 0.22);
    } else {
      osc.frequency.setValueAtTime(587.33, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.18);
    }
    gain.gain.setValueAtTime(0.10, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.22);
    osc.start();
    osc.stop(ctx.currentTime + 0.22);
  } catch (e) {}
}

function initWebSocket() {
  const loc = window.location;
  const wsProto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  const clientId = `console_${Math.random().toString(36).substring(2, 7)}`;
  const wsUrl = `${wsProto}//${loc.host}/ws/${clientId}`;

  if (consoleState.wsReconnectTimer) {
    clearTimeout(consoleState.wsReconnectTimer);
    consoleState.wsReconnectTimer = null;
  }

  try {
    if (consoleState.ws) {
      try { consoleState.ws.close(); } catch (err) {}
    }
    consoleState.ws = new WebSocket(wsUrl);

    consoleState.ws.onopen = () => {
      consoleState.wsConnected = true;
      consoleState.wsRetries = 0;
      updateSyncStatusBadge();
    };

    consoleState.ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        handleLiveEvent(msg);
      } catch (err) {}
    };

    consoleState.ws.onclose = () => {
      consoleState.wsConnected = false;
      updateSyncStatusBadge();
      const backoffMs = Math.min(30000, 2500 * Math.pow(2, Math.min(consoleState.wsRetries, 4)));
      consoleState.wsRetries += 1;
      consoleState.wsReconnectTimer = setTimeout(initWebSocket, backoffMs);
    };

    consoleState.ws.onerror = () => {
      consoleState.wsConnected = false;
      updateSyncStatusBadge();
    };
  } catch (e) {
    consoleState.wsConnected = false;
    updateSyncStatusBadge();
  }
}

function updateSyncStatusBadge() {
  if (consoleState.wsConnected) {
    setSyncBadge(true, 'Live Engine Sync');
  } else if (consoleState.sseConnected) {
    setSyncBadge(true, 'Live Push Sync');
  } else if (consoleState.lastSuccessfulPoll && (Date.now() - consoleState.lastSuccessfulPoll) < 12000) {
    setSyncBadge(true, 'Real-Time Sync');
  } else {
    setSyncBadge(false, 'Sync Reconnecting...');
  }
}

function setSyncBadge(isActive, text) {
  const badge = document.getElementById('connection-badge');
  const txt = document.getElementById('connection-text');
  if (badge && txt) {
    badge.className = isActive ? 'status-pill active' : 'status-pill';
    txt.innerText = text;
  }
}

/**
 * Dispatches live server events dynamically into the map and caches.
 */
function handleLiveEvent(msg) {
  if (!msg || !msg.type) return;

  if (msg.type === 'ANOMALY_ALERT' && msg.anomaly) {
    const anom = msg.anomaly;
    if (anom.status === 'resolved' || consoleState.resolvedIds.has(anom.anomaly_id)) return;
    const evKey = `ALERT:${anom.anomaly_id}:${anom.updated_at || anom.timestamp || anom.verified_count}`;
    if (!markEventSeen(evKey)) return;

    const existingIdx = consoleState.anomalies.findIndex((a) => a.anomaly_id === anom.anomaly_id);
    if (existingIdx >= 0) {
      consoleState.anomalies[existingIdx] = anom;
    } else {
      consoleState.anomalies.unshift(anom);
    }
    filterAndRenderDefects();
    syncDefectsOnMap([anom], true);
    const sheetEl = document.getElementById('anomaly-sheet');
    if (sheetEl && sheetEl.classList.contains('open') && sheetEl.currentAnomalyId === anom.anomaly_id) {
      openAnomalySheet(anom);
    }
    fetchPlatformStats();
    fetchActionTickets();
    const alertVerb = msg.action === 'updated'
      ? `🔄 Updated Auto-Flagged Hazard (${anom.verified_count || 1} passes)`
      : '🚨 Auto-Flagged New Hazard';
    showToast(`${alertVerb}: ${anom.severity.toUpperCase()} ${anom.anomaly_type.replace('_', ' ')} (${anom.address || 'Road'})`);
    playNotificationChime(anom.severity);
  } else if (msg.type === 'ANOMALY_VERIFIED') {
    if (consoleState.resolvedIds.has(msg.anomaly_id)) return;
    const evKey = `VERIFIED:${msg.anomaly_id}:${msg.verified_count || 1}:${msg.verified_by || ''}`;
    if (!markEventSeen(evKey)) return;
    const anom = consoleState.anomalies.find((a) => a.anomaly_id === msg.anomaly_id);
    if (anom) {
      anom.verified_count = msg.verified_count || (anom.verified_count + 1);
      anom.status = msg.status || 'verified';
      if (msg.verified_by) anom.verified_by = msg.verified_by;
      if (msg.verified_at) anom.verified_at = msg.verified_at;
      filterAndRenderDefects();
      syncDefectsOnMap([anom], true);
      const sheetEl = document.getElementById('anomaly-sheet');
      if (sheetEl && sheetEl.classList.contains('open') && sheetEl.currentAnomalyId === anom.anomaly_id) {
        openAnomalySheet(anom);
      }
      showToast(`✅ Employee Verified: ${msg.anomaly_id} by ${anom.verified_by || 'Server Employee'}`);
    } else {
      fetchUniversalDefects();
    }
    fetchPlatformStats();
  } else if (msg.type === 'ANOMALY_RESOLVED') {
    removeResolvedAnomalyLocally(msg.anomaly_id);
    fetchPlatformStats();
    fetchActionTickets();
    if (markEventSeen(`RESOLVED:${msg.anomaly_id}`)) {
      showToast(`🔧 Hazard Resolved: ${msg.anomaly_id}`);
    }
  } else if (msg.type === 'DRIVER_MOVED' && msg.driver) {
    const drv = msg.driver;
    const idx = consoleState.drivers.findIndex((d) => d.user_id === drv.user_id);
    if (idx >= 0) consoleState.drivers[idx] = drv;
    else consoleState.drivers.unshift(drv);
    const badgeEl = document.getElementById('active-drivers-badge');
    if (badgeEl) badgeEl.innerText = `${consoleState.drivers.length} Fleet Units Online`;
    const tabCntEl = document.getElementById('fleet-count-tab');
    if (tabCntEl) tabCntEl.innerText = consoleState.drivers.length;
    renderFleetRadarList();
    renderFleetMarkersOnMap();
  } else if (msg.type === 'DRIVER_DISCONNECTED') {
    fetchActiveFleetDrivers();
  } else if (msg.type === 'TRIP_STARTED') {
    showToast(`🚗 Driver Active: Trip ${msg.trip_id} started (${msg.route_name || 'Active Road'})`);
    fetchActiveFleetDrivers();
    fetchPlatformStats();
  } else if (msg.type === 'TRIP_ENDED') {
    showToast(`🏁 Trip Concluded: Quality Score ${msg.road_quality_score}/100 • ${msg.distance_km} km`);
    fetchPlatformStats();
    fetchActiveFleetDrivers();
    fetchUniversalDefects();
  } else if (msg.type === 'COMPLAINT_FILED') {
    fetchActionTickets();
    fetchPlatformStats();
    showToast(`📋 Action Ticket Filed: ${msg.ticket ? msg.ticket.ticket_id : 'Repair Dispatch'}`);
  } else if (msg.type === 'SYSTEM_DATA_RESET') {
    consoleState.anomalies = [];
    consoleState.drivers = [];
    consoleState.complaints = [];
    consoleState.resolvedIds.clear();
    consoleState.seenEventKeys.clear();
    filterAndRenderDefects();
    syncDefectsOnMap([], false);
    renderFleetRadarList();
    renderFleetMarkersOnMap();
    fetchPlatformStats();
    fetchActionTickets();
  }
}

/**
 * Delta polling: ensures 100% universal real-time sync across all clients & serverless instances.
 */
function startDeltaSyncPolling() {
  if (consoleState.deltaTimer) return;
  let pollTicks = 0;
  consoleState.deltaTimer = setInterval(async () => {
    pollTicks += 1;
    try {
      const since = consoleState.lastSyncTime || 0;
      const res = await fetch(`/api/anomalies/latest?since=${since}&_t=${Date.now()}`, { cache: 'no-store' });
      if (res.ok) {
        consoleState.lastSuccessfulPoll = Date.now();
        updateSyncStatusBadge();
        const data = await res.json();
        if (data.anomalies && data.anomalies.length > 0) {
          const updatedBatch = [];
          let resolvedAny = false;
          data.anomalies.forEach((a) => {
            if (a.status === 'resolved' || consoleState.resolvedIds.has(a.anomaly_id)) {
              removeResolvedAnomalyLocally(a.anomaly_id);
              resolvedAny = true;
              return;
            }
            const evKey = `ALERT:${a.anomaly_id}:${a.updated_at || a.timestamp || a.verified_count}`;
            const isFreshUpdate = markEventSeen(evKey);
            const idx = consoleState.anomalies.findIndex((x) => x.anomaly_id === a.anomaly_id);
            if (idx >= 0) {
              consoleState.anomalies[idx] = a;
            } else {
              consoleState.anomalies.unshift(a);
            }
            if (isFreshUpdate) {
              updatedBatch.push(a);
            }
          });
          filterAndRenderDefects();
          if (updatedBatch.length > 0) {
            syncDefectsOnMap(updatedBatch, true);
            const first = updatedBatch[0];
            showToast(`⚡ Synced: ${first.severity.toUpperCase()} ${first.anomaly_type.replace('_', ' ')}`);
            playNotificationChime(first.severity);
          }
          if (updatedBatch.length > 0 || resolvedAny) {
            fetchPlatformStats();
            fetchActionTickets();
          }
        }
        if (data.server_time) consoleState.lastSyncTime = data.server_time;
      }
      fetchActiveFleetDrivers();
      if (pollTicks % 3 === 0) {
        fetchPlatformStats();
        fetchActionTickets();
      }
    } catch (e) {
      updateSyncStatusBadge();
    }
  }, 3000);
}
