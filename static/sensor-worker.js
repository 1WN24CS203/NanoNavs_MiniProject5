/**
 * NanoNavs Road Intelligence — Dedicated Background Sensor Web Worker
 *
 * Runs high-rate accelerometer, gyroscope, and GPS frame processing in a separate OS thread.
 * Ensures sensor sampling, gravity filtering, and Phone-Handling Guard execution never stall
 * or drop samples due to UI re-rendering or user background interactions.
 */

const THRESHOLD_POTHOLE_G = 0.50;
const THRESHOLD_SPEED_BUMP_G = 0.34;
const THRESHOLD_CRACK_G = 0.25;
const THRESHOLD_VEHICLE_VIBRATION_NOISE_FLOOR = 0.20; // Discard engine rumble and chassis idle hum
const THRESHOLD_PHONE_HANDLING_SPIKE_OMEGA = 3.4; // Immediate reject on sharp pickup/shake
const THRESHOLD_PHONE_HANDLING_OMEGA = 2.5; // Sustained >=3 frames indicates handling, allows bus lurch
const SPEED_AMPLIFICATION_FACTOR = 0.005;
const MAX_SPEED_AMPLIFICATION = 1.18;
const SPEED_MIN_TRAFFIC_KMH = 2.0; // Allow slow bumper-to-bumper traffic detection (>= 2 km/h)
const SPEED_PEDESTRIAN_MAX_KMH = 20.0; // Upper bound where oscillating step waveform is checked

let windowBuffer = [];
let oscHistory = [];
let baselineHistory = [];
let windowSize = 5;
let cooldownFrames = 0;
let warmupRemaining = 8; // Ignore initial settling frames at trip start
let enableHandlingGuard = true;
let gravityTracker = null; // Initialized from first real sensor frame
let heartbeatTimer = null;

self.onmessage = function (e) {
  const { type, payload } = e.data;

  if (type === 'CONFIG') {
    if (payload && payload.windowSize) windowSize = payload.windowSize;
    if (payload && payload.enableHandlingGuard !== undefined) enableHandlingGuard = payload.enableHandlingGuard;
    if (payload && payload.reset) {
      windowBuffer = [];
      oscHistory = [];
      baselineHistory = [];
      cooldownFrames = 0;
      gravityTracker = null;
      warmupRemaining = (payload.warmupFrames !== undefined) ? payload.warmupFrames : 8;
    }
  } else if (type === 'PROCESS_FRAME') {
    const frame = payload;
    processSensorFrame(frame);
  } else if (type === 'START_HEARTBEAT') {
    const intervalMs = (payload && payload.intervalMs) || 1000;
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      self.postMessage({ type: 'HEARTBEAT_TICK', payload: { timestamp: Date.now() } });
    }, intervalMs);
  } else if (type === 'STOP_HEARTBEAT') {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }
};

function normalizeFrame(raw) {
  const accel = raw.accelerometer || {
    x: raw.accel_x || 0,
    y: raw.accel_y || 0,
    z: raw.accel_z !== undefined ? raw.accel_z : 1.0
  };
  const gyro = raw.gyroscope || {
    x: raw.gyro_x || 0,
    y: raw.gyro_y || 0,
    z: raw.gyro_z || 0
  };
  const lat = raw.latitude !== undefined ? raw.latitude : (raw.gps ? raw.gps.latitude : 12.9716);
  const lon = raw.longitude !== undefined ? raw.longitude : (raw.gps ? raw.gps.longitude : 77.5946);
  const alt = raw.altitude_m !== undefined ? raw.altitude_m : (raw.gps ? raw.gps.altitude_m : 920);
  const db = raw.decibel_level !== undefined ? raw.decibel_level : (raw.acoustic ? raw.acoustic.decibel_level : 0);
  const speed = raw.speed_kmh !== undefined ? raw.speed_kmh : 0;
  const ts = raw.timestamp || Date.now() / 1000;

  return {
    accelerometer: accel,
    gyroscope: gyro,
    latitude: lat,
    longitude: lon,
    altitude_m: alt,
    decibel_level: db,
    speed_kmh: speed,
    timestamp: ts
  };
}

function processSensorFrame(rawFrame) {
  const frame = normalizeFrame(rawFrame);

  // Initialize gravity baseline from first real sample so resting phone tilt never creates fake spikes
  const ax = frame.accelerometer.x || 0;
  const ay = frame.accelerometer.y || 0;
  const az = frame.accelerometer.z !== undefined ? frame.accelerometer.z : 1.0;
  if (!gravityTracker) {
    gravityTracker = { x: ax, y: ay, z: az };
  } else {
    gravityTracker.x = 0.94 * gravityTracker.x + 0.06 * ax;
    gravityTracker.y = 0.94 * gravityTracker.y + 0.06 * ay;
    gravityTracker.z = 0.94 * gravityTracker.z + 0.06 * az;
  }

  windowBuffer.push(frame);
  if (windowBuffer.length > windowSize) {
    windowBuffer.shift();
  }
  oscHistory.push((az - (gravityTracker ? gravityTracker.z : 1.0)));
  if (oscHistory.length > 16) {
    oscHistory.shift();
  }

  // Startup calibration warmup: ignore tap/pocket-settling frames right after Start Trip
  if (warmupRemaining > 0) {
    warmupRemaining--;
    return;
  }

  // Manage detection cooldown
  if (cooldownFrames > 0) {
    cooldownFrames--;
    return;
  }

  if (windowBuffer.length < 3) return;

  // 1. HARD GATE: Stationary Rejection Gate (< 2.0 km/h)
  // Allows real potholes & speed humps at slow crawling traffic (2-14 km/h),
  // while rejecting parked/desk/room stationary shakes (< 2 km/h).
  if (!frame.speed_kmh || frame.speed_kmh < SPEED_MIN_TRAFFIC_KMH) {
    return;
  }

  // 2. Phone-Handling Guard (Review 2 Slide 11 with bus-safe hysteresis)
  const gyro = frame.gyroscope;
  if (enableHandlingGuard && gyro) {
    const angularSpeed = Math.sqrt(gyro.x * gyro.x + gyro.y * gyro.y + gyro.z * gyro.z);
    let highRotFrames = 0;
    if (angularSpeed >= THRESHOLD_PHONE_HANDLING_OMEGA) {
      highRotFrames = windowBuffer.filter((f) => {
        if (!f.gyroscope) return false;
        const w = Math.sqrt((f.gyroscope.x || 0) ** 2 + (f.gyroscope.y || 0) ** 2 + (f.gyroscope.z || 0) ** 2);
        return w >= THRESHOLD_PHONE_HANDLING_OMEGA;
      }).length;
    }
    if (angularSpeed >= THRESHOLD_PHONE_HANDLING_SPIKE_OMEGA || (angularSpeed >= THRESHOLD_PHONE_HANDLING_OMEGA && highRotFrames >= 3)) {
      self.postMessage({
        type: 'PHONE_HANDLING_DETECTED',
        payload: { angularSpeed, timestamp: frame.timestamp }
      });
      return; // Reject window as phone handling
    }
  }

  // 3. Oscillation-based Pedestrian Walking & Running Gait Filter
  // Inspects sustained alternating graph fluctuations + speed context so walking is filtered
  // without dropping genuine traffic bumps/potholes at 2-12 km/h.
  if (isPedestrianGait(frame.speed_kmh)) {
    self.postMessage({
      type: 'GAIT_DETECTED',
      payload: { speed_kmh: frame.speed_kmh, timestamp: frame.timestamp }
    });
    return;
  }

  // 4. Gravity-decoupled dynamic shock (reduces cornering lateral bleed on bikes)
  const dynX = ax - gravityTracker.x;
  const dynY = ay - gravityTracker.y;
  const dynZ = Math.abs(az - gravityTracker.z);
  const dyn3d = Math.sqrt(dynX * dynX + dynY * dynY + dynZ * dynZ);
  const vMag = Math.max(dynZ, 0.52 * dyn3d);

  // Capture vehicle/suspension ambient baseline up to 0.45g so noisy bike chatter is measured accurately
  if (vMag < 0.45) {
    baselineHistory.push(vMag);
    if (baselineHistory.length > 30) baselineHistory.shift();
  }

  let ambientMed = 0.06;
  let ambientP75 = 0.10;
  let hfJitter = 0.06;
  if (baselineHistory.length >= 5) {
    const sorted = [...baselineHistory].sort((a, b) => a - b);
    ambientMed = Math.min(0.30, Math.max(0.02, sorted[Math.floor(sorted.length / 2)]));
    ambientP75 = Math.min(0.42, Math.max(0.02, sorted[Math.floor(0.75 * (sorted.length - 1))]));
  }
  if (oscHistory.length >= 5) {
    let diffSum = 0;
    for (let i = 1; i < oscHistory.length; i++) {
      diffSum += Math.abs(oscHistory[i] - oscHistory[i - 1]);
    }
    hfJitter = diffSum / (oscHistory.length - 1);
  }

  let suspensionGain = 1.24;
  let dynamicNoiseFloor = THRESHOLD_VEHICLE_VIBRATION_NOISE_FLOOR;
  let excessNeeded = 0.18;
  const isNoisyStiff = baselineHistory.length >= 5 && (
    ambientP75 >= 0.19 || (ambientP75 >= 0.14 && hfJitter >= 0.16)
  );
  if (isNoisyStiff) {
    // Stiff/noisy two-wheeler or rough auto chassis: damp chatter & require strong excess impulse
    suspensionGain = Math.max(0.75, 1.0 - Math.max(0.0, ambientP75 - 0.16) * 1.1);
    dynamicNoiseFloor = Math.max(0.32, ambientP75 * 1.45);
    excessNeeded = 0.28;
  } else if (ambientP75 < 0.08 && hfJitter < 0.06) {
    suspensionGain = 1.32;
    dynamicNoiseFloor = Math.max(0.18, ambientMed * 1.60);
    excessNeeded = 0.16;
  } else {
    suspensionGain = ambientMed <= 0.15 ? 1.24 : 1.12;
    dynamicNoiseFloor = Math.max(THRESHOLD_VEHICLE_VIBRATION_NOISE_FLOOR, ambientMed * 1.55);
    excessNeeded = 0.18;
  }

  // 5. Vehicle Vibration Noise & Excess Impulse Gate
  const excessG = vMag - ambientMed;
  if (vMag < dynamicNoiseFloor || excessG < excessNeeded) {
    return; // Normal bike chatter or engine idle vibration — ignore
  }
  // In slow stop-and-go traffic (< 10 km/h), ignore minor <0.28g brake nods
  if (frame.speed_kmh < 10.0 && vMag < 0.28) {
    return;
  }

  // Calibrated speed & suspension-adjusted sensitivity matching server detector.py
  let speedFactor = 1.0;
  if (frame.speed_kmh > 30) {
    speedFactor = Math.min(MAX_SPEED_AMPLIFICATION, 1.0 + (frame.speed_kmh - 30) * SPEED_AMPLIFICATION_FACTOR);
  }
  const adjustedVMag = vMag * speedFactor * suspensionGain;

  // Do not prematurely tag an actively rising ramp or alternating step reversal (<20 km/h) as a crack
  if (adjustedVMag < THRESHOLD_POTHOLE_G && windowBuffer.length >= 2) {
    const gz = gravityTracker ? gravityTracker.z : 1.0;
    const prevSigned = (windowBuffer[windowBuffer.length - 2].accelerometer.z || 1.0) - gz;
    const currSigned = (windowBuffer[windowBuffer.length - 1].accelerometer.z || 1.0) - gz;
    if (Math.abs(prevSigned) >= 0.10 && Math.abs(currSigned) > Math.abs(prevSigned) + 0.05) {
      return;
    }
    if (frame.speed_kmh < 20.0 && (prevSigned * currSigned) < -0.015) {
      return;
    }
  }

  let anomalyType = null;
  let sAcc = 0.0;

  // Waveform-first classification: differentiate humps (speed bumps) from sharp potholes even above 0.45g
  if (adjustedVMag >= THRESHOLD_SPEED_BUMP_G && isHumpWaveform(frame, adjustedVMag)) {
    anomalyType = 'speed_bump';
    sAcc = Math.min(0.92, 0.55 + (adjustedVMag - THRESHOLD_SPEED_BUMP_G) * 1.4);
  } else if (adjustedVMag >= THRESHOLD_POTHOLE_G) {
    anomalyType = 'pothole';
    sAcc = Math.min(1.0, 0.65 + (adjustedVMag - THRESHOLD_POTHOLE_G) * 1.2);
  } else if (adjustedVMag >= THRESHOLD_SPEED_BUMP_G) {
    anomalyType = 'surface_depression';
    sAcc = Math.min(0.92, 0.55 + (adjustedVMag - THRESHOLD_SPEED_BUMP_G) * 1.5);
  } else if (adjustedVMag >= THRESHOLD_CRACK_G) {
    anomalyType = 'crack';
    sAcc = Math.min(0.85, 0.45 + (adjustedVMag - THRESHOLD_CRACK_G) * 1.5);
  }

  // Approximate Slide 13 multi-factor confidence so client matches server severity
  const omega = gyro ? Math.sqrt((gyro.x || 0) ** 2 + (gyro.y || 0) ** 2 + (gyro.z || 0) ** 2) : 0;
  const sGyro = (omega >= 0.05 && omega <= 1.8) ? 0.88 : (omega < 0.05 ? 0.55 : 0.35);
  const sCtx = Math.min(1.0, Math.max(0.4, (frame.speed_kmh || 0) / 45.0));
  const baseConfidence = Math.min(0.99, 0.35 * sAcc + 0.15 * sGyro + 0.15 * sCtx + 0.10 * 0.90 + 0.10 * 0.70 + 0.15 * 0.55);

  if (anomalyType && baseConfidence >= 0.4) {
    // Calibrated severity matching server detector.py (not marking every bump critical)
    let severity = 'low';
    if (anomalyType === 'pothole') {
      if (adjustedVMag >= 1.05 && baseConfidence >= 0.80) severity = 'critical';
      else if (adjustedVMag >= 0.72) severity = 'high';
      else severity = 'moderate';
    } else if (anomalyType === 'speed_bump' || anomalyType === 'surface_depression') {
      if (adjustedVMag >= 0.78) severity = 'high';
      else if (adjustedVMag >= 0.45) severity = 'moderate';
      else severity = 'low';
    } else if (anomalyType === 'crack') {
      severity = adjustedVMag >= 0.30 ? 'moderate' : 'low';
    }

    const anomaly = {
      anomaly_id: 'W-' + Math.random().toString(16).substring(2, 10),
      anomaly_type: anomalyType,
      severity: severity,
      confidence: Math.round(baseConfidence * 100) / 100,
      latitude: frame.latitude,
      longitude: frame.longitude,
      altitude_m: frame.altitude_m,
      peak_vertical_g: Math.round(adjustedVMag * 1000) / 1000,
      peak_acoustic_db: frame.decibel_level,
      vehicle_speed_kmh: Math.round(frame.speed_kmh || 0),
      timestamp: frame.timestamp,
      description: `[${severity.toUpperCase()}] ${anomalyType.replace('_', ' ')} detected (${adjustedVMag.toFixed(2)}g)`
    };

    cooldownFrames = 8; // Prevent rough-road multi-frame spam on the same event

    self.postMessage({
      type: 'ANOMALY_DETECTED',
      payload: anomaly
    });
  }
}

function isHumpWaveform(frame, adjustedVMag) {
  if (windowBuffer.length < 3 || adjustedVMag >= 1.15) return false;
  const devs = windowBuffer.map((f) => (f.accelerometer.z || 1.0) - 1.0);
  const elevatedPos = devs.filter((d) => d >= 0.12).length;
  const minDev = Math.min(...devs);
  if (minDev <= -0.22) return false;
  if (frame.decibel_level >= 80) return false;
  return (isSymmetricBump() && elevatedPos >= 2) || elevatedPos >= 3;
}

function isPedestrianGait(speedKmh) {
  if (speedKmh >= SPEED_PEDESTRIAN_MAX_KMH) return false;
  const hist = oscHistory.length >= 5
    ? oscHistory
    : windowBuffer.map((f) => (f.accelerometer.z || 1.0) - (gravityTracker ? gravityTracker.z : 1.0));
  if (hist.length < 4) return false;

  const phases = [];
  let activeSamples = 0;
  for (let i = 0; i < hist.length; i++) {
    const d = hist[i];
    const ad = Math.abs(d);
    if (ad >= 0.08) activeSamples++;
    if (ad < 0.06) continue;
    const sign = d > 0 ? 1 : -1;
    if (phases.length && phases[phases.length - 1].sign === sign) {
      if (ad > phases[phases.length - 1].peak) phases[phases.length - 1].peak = ad;
    } else {
      phases.push({ sign, peak: ad });
    }
  }

  const sigPhases = phases.filter((p) => p.peak >= 0.11);
  if (sigPhases.length < 3) return false;
  const posPeaks = sigPhases.filter((p) => p.sign > 0).map((p) => p.peak);
  const negPeaks = sigPhases.filter((p) => p.sign < 0).map((p) => p.peak);
  if (posPeaks.length < 2 || negPeaks.length < 2) return false;

  const allPeaks = sigPhases.map((p) => p.peak).sort((a, b) => b - a);
  const activeRatio = activeSamples / hist.length;
  const alternations = sigPhases.length - 1;
  if (activeRatio < 0.42 || alternations < 3 || allPeaks[2] < 0.12) return false;

  if (speedKmh < 12.0) return true;
  return alternations >= 4 && activeRatio >= 0.50 && allPeaks[0] < 0.95 && (allPeaks[2] / Math.max(0.01, allPeaks[0])) >= 0.35;
}

function isSymmetricBump() {
  if (windowBuffer.length < 3) return false;
  const zValues = windowBuffer.map(f => f.accelerometer.z);
  const mid = Math.floor(zValues.length / 2);
  const firstHalf = zValues.slice(0, mid);
  const secondHalf = zValues.slice(mid + 1);
  if (!firstHalf.length || !secondHalf.length) return false;

  let rising = true;
  for (let i = 0; i < firstHalf.length - 1; i++) {
    if (firstHalf[i] > firstHalf[i + 1]) { rising = false; break; }
  }
  let falling = true;
  for (let i = 0; i < secondHalf.length - 1; i++) {
    if (secondHalf[i] < secondHalf[i + 1]) { falling = false; break; }
  }
  return rising && falling;
}

