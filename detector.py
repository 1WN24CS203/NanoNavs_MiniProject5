"""
NanoNavs Road Intelligence — Anomaly Detector

Deterministic signal-processing engine that analyses accelerometer and
acoustic sensor streams to detect and classify road surface anomalies.

This module uses threshold-based detection with sliding-window analysis.
No machine-learning model or external API is required at this layer.
"""

import math
import statistics
from typing import List, Optional

from models import (
    AccelerometerReading,
    AcousticReading,
    AnomalyType,
    DetectedAnomaly,
    GPSCoordinate,
    SensorFrame,
    SeverityLevel,
)


# ── Detection thresholds (empirically calibrated) ────────────────────────────

# Vertical G-force thresholds for anomaly classification (bike chatter vs damped bus tuned)
THRESHOLD_POTHOLE_G = 0.50        # Clear structural pothole jolt
THRESHOLD_SPEED_BUMP_G = 0.34     # Sustained road hump or distinct depression
THRESHOLD_CRACK_G = 0.25          # Surface crack (above normal vehicle chatter)
THRESHOLD_NOISE_FLOOR_G = 0.20    # Raw vehicle noise floor

# Acoustic thresholds
THRESHOLD_IMPACT_DB = 78.0        # Loud impact noise
THRESHOLD_RUMBLE_DB = 65.0        # Low-frequency rumble

# Classification frequency bands (Hz)
FREQ_POTHOLE_LOW = 20.0
FREQ_POTHOLE_HIGH = 80.0
FREQ_CRACK_LOW = 100.0
FREQ_CRACK_HIGH = 300.0
FREQ_DEBRIS_LOW = 500.0

# Speed-based sensitivity adjustment (gentle cap prevents high-speed bike chatter inflation)
SPEED_AMPLIFICATION_FACTOR = 0.005  # Per km/h above 30 (capped at 1.18x)
MAX_SPEED_AMPLIFICATION = 1.18

# Phone-Handling Guard thresholds (Slide 11/13):
# - Immediate spike reject at >= 3.4 rad/s (sharp phone pickup/shake)
# - Sustained reject if >= 3 recent frames in window stay >= 2.5 rad/s
# Prevents brief 1-2 frame bus chassis lurches (2.5-3.3 rad/s) from wiping out a bus route.
THRESHOLD_PHONE_HANDLING_SPIKE_OMEGA = 3.4
THRESHOLD_PHONE_HANDLING_OMEGA = 2.5


class AnomalyDetector:
    """
    Deterministic road anomaly detector using multi-sensor fusion.

    Processes a stream of SensorFrames and returns classified DetectedAnomaly
    objects with severity ratings and confidence scores.
    """

    def __init__(
        self,
        window_size: int = 5,
        min_confidence: float = 0.4,
        enable_acoustic: bool = True,
        enable_handling_guard: bool = True,
        min_speed_kmh: float = 2.0,
        warmup_frames: int = 0,
        min_cooldown_sec: float = 0.0,
    ):
        """
        Args:
            window_size: Number of frames in the sliding analysis window.
            min_confidence: Minimum confidence score to emit a detection.
            enable_acoustic: Whether to use acoustic data for fusion.
            enable_handling_guard: Whether to reject false spikes from phone movements.
            min_speed_kmh: Minimum vehicle speed required for valid road events (default 2.0 km/h for slow traffic).
            warmup_frames: Initial settling frames ignored on live trip start (prevents tap/mount spikes).
            min_cooldown_sec: Minimum seconds between emitted events (prevents rough-road event flooding).
        """
        self.window_size = window_size
        self.min_confidence = min_confidence
        self.enable_acoustic = enable_acoustic
        self.enable_handling_guard = enable_handling_guard
        self.min_speed_kmh = min_speed_kmh
        self.warmup_frames = warmup_frames
        self.min_cooldown_sec = min_cooldown_sec
        self._frames_seen = 0
        self._window: List[SensorFrame] = []
        self._osc_history: List[float] = []
        self._detections: List[DetectedAnomaly] = []
        self._baseline_history: List[float] = []
        self._last_detection_ts: float = 0.0
        self._cooldown_frames = 0
        self._gravity_est_z = None

    def process_frame(self, frame: SensorFrame) -> Optional[DetectedAnomaly]:
        """
        Process a single sensor frame through the detection pipeline.

        Returns a DetectedAnomaly if one is found, or None.
        """
        self._frames_seen += 1
        if self._gravity_est_z is None and frame.accelerometer:
            self._gravity_est_z = frame.accelerometer.z

        self._window.append(frame)
        if len(self._window) > self.window_size:
            self._window.pop(0)

        # Track vertical oscillation waveform history (last 16 samples) for gait differentiation
        if frame.accelerometer:
            self._osc_history.append(frame.accelerometer.z - 1.0)
            if len(self._osc_history) > 16:
                self._osc_history.pop(0)
            az_dev = abs(frame.accelerometer.z - 1.0)
            calm_mag = max(az_dev, 0.52 * math.sqrt(frame.accelerometer.x ** 2 + frame.accelerometer.y ** 2 + az_dev ** 2))
            if calm_mag < 0.45:
                self._baseline_history.append(calm_mag)
                if len(self._baseline_history) > 30:
                    self._baseline_history.pop(0)

        # Startup calibration warmup prevents false flags when user taps Start Trip or mounts phone
        if self._frames_seen <= self.warmup_frames:
            return None

        # Time cooldown prevents flooding DB with duplicate events on rough patches
        if self.min_cooldown_sec > 0 and self._last_detection_ts > 0:
            if (frame.timestamp - self._last_detection_ts) < self.min_cooldown_sec:
                return None

        # Cooldown prevents double-triggering on the same physical event
        if self._cooldown_frames > 0:
            self._cooldown_frames -= 1
            return None

        if len(self._window) < 3:
            return None

        detection = self._analyse_window(frame)
        if detection and detection.confidence >= self.min_confidence:
            self._detections.append(detection)
            self._last_detection_ts = frame.timestamp
            self._cooldown_frames = 2  # Skip next 2 frames
            return detection

        return None

    def process_batch(self, frames: List[SensorFrame]) -> List[DetectedAnomaly]:
        """Process a batch of frames and return all detections."""
        results = []
        for frame in frames:
            detection = self.process_frame(frame)
            if detection:
                results.append(detection)
        return results

    def reset(self):
        """Clear the detector state for a new route."""
        self._window.clear()
        self._osc_history.clear()
        self._detections.clear()
        self._baseline_history.clear()
        self._last_detection_ts = 0.0
        self._cooldown_frames = 0
        self._frames_seen = 0
        self._gravity_est_z = None

    def _analyse_window(self, current_frame: SensorFrame) -> Optional[DetectedAnomaly]:
        """
        Run multi-sensor analysis on the current sliding window using the exact
        Review 2 Slide 13 Confidence Scoring & Hard Rejection Gates formulation:

        C = G × (w_acc·s_acc + w_gyro·s_gyro + w_ctx·s_ctx + w_sens·s_sens + w_gps·s_gps + w_agree·s_agree)
        where G = 1 only if every hard gate passes, otherwise 0.
        """
        # ── Hard Rejection Gates (Review 2 Slide 13: G = 1 or 0) ─────────────
        # Gate 1: Saturated or NaN readings
        if (
            current_frame.timestamp <= 0
            or math.isnan(current_frame.accelerometer.z)
            or abs(current_frame.accelerometer.z) > 10.0
        ):
            return None

        # Gate 2: Vehicle Motion Assessment (Review 2 Slide 10)
        if current_frame.vehicle_speed_kmh < self.min_speed_kmh:
            return None

        # Gate 3: Phone-Handling Guard (Review 2 Slide 11 & bus-safe hysteresis)
        if self.enable_handling_guard and current_frame.gyroscope:
            omega_now = current_frame.gyroscope.angular_speed
            if omega_now >= THRESHOLD_PHONE_HANDLING_SPIKE_OMEGA:
                # Discard sharp phone pickup/rotation spikes
                return None
            if omega_now >= THRESHOLD_PHONE_HANDLING_OMEGA:
                high_rot_count = sum(
                    1 for f in self._window
                    if f.gyroscope and f.gyroscope.angular_speed >= THRESHOLD_PHONE_HANDLING_OMEGA
                )
                if high_rot_count >= 3:
                    return None

        # Gate 4: GPS Quality (hdop must not exceed hard limit)
        if current_frame.gps and current_frame.gps.hdop > 15.0:
            return None

        # Gate 5: Oscillation-based Pedestrian Walking & Running Gait Filter
        # Analyzes sustained sinusoidal graph oscillations in addition to speed (< 20 km/h)
        # so slow-traffic pothole impacts (2-12 km/h) still detect while walking steps are rejected.
        if self._is_pedestrian_gait(current_frame.vehicle_speed_kmh):
            return None

        G = 1.0  # All hard gates passed

        accel = current_frame.accelerometer
        # Decouple cornering lean on bikes while capturing tilted shocks reliably
        dyn_z = accel.vertical_magnitude
        dyn_3d = math.sqrt((accel.x ** 2) + (accel.y ** 2) + (dyn_z ** 2))
        v_mag = max(dyn_z, 0.52 * dyn_3d)

        # Vehicle vibration & shock-absorber self-calibration:
        # Differentiates spiky noisy suspension (bike/auto: high p75 or high-freq jitter)
        # from heavily damped heavy vehicles (bus/car: smooth trace even with engine idle hum).
        ambient_med = 0.06
        ambient_p75 = 0.10
        hf_jitter = 0.06
        if len(self._baseline_history) >= 3:
            sorted_base = sorted(self._baseline_history)
            ambient_med = min(0.30, max(0.02, statistics.median(sorted_base)))
            ambient_p75 = min(0.42, max(0.02, sorted_base[int(0.75 * (len(sorted_base) - 1))]))
        if len(self._osc_history) >= 3:
            recent_diffs = [
                abs(self._osc_history[i] - self._osc_history[i - 1])
                for i in range(1, len(self._osc_history))
            ]
            hf_jitter = sum(recent_diffs) / len(recent_diffs)

        is_noisy_stiff = len(self._baseline_history) >= 3 and (
            ambient_p75 >= 0.19 or (ambient_p75 >= 0.14 and hf_jitter >= 0.16)
        )
        if is_noisy_stiff:
            # Stiff/noisy two-wheeler or rough auto chassis: suppress chatter & require large excess impulse
            suspension_gain = max(0.75, 1.0 - max(0.0, ambient_p75 - 0.16) * 1.1)
            dynamic_noise_floor = max(0.32, ambient_p75 * 1.45)
            excess_needed = 0.28
        else:
            # Smooth / damped bus or sedan suspension: compensate soft shock absorber attenuation
            if ambient_p75 < 0.08 and hf_jitter < 0.06:
                suspension_gain = 1.32
                dynamic_noise_floor = max(0.18, ambient_med * 1.60)
                excess_needed = 0.16
            else:
                suspension_gain = 1.24 if ambient_med <= 0.15 else 1.12
                dynamic_noise_floor = max(THRESHOLD_NOISE_FLOOR_G, ambient_med * 1.55)
                excess_needed = 0.18

        excess_g = v_mag - ambient_med
        if v_mag < dynamic_noise_floor or excess_g < excess_needed:
            return None
        # In slow stop-and-go traffic (< 10 km/h), require >= 0.28g to ignore gentle brake nods/clutch judder
        if current_frame.vehicle_speed_kmh < 10.0 and v_mag < 0.28:
            return None

        # Compute window statistics for baseline comparison
        window_z_values = [f.accelerometer.z for f in self._window]
        baseline_std = statistics.stdev(window_z_values) if len(window_z_values) > 1 else 0.0

        # Calibrated speed-adjusted sensitivity (capped to prevent high-speed inflation)
        speed_factor = 1.0
        if current_frame.vehicle_speed_kmh > 30:
            speed_factor = min(
                MAX_SPEED_AMPLIFICATION,
                1.0 + (current_frame.vehicle_speed_kmh - 30) * SPEED_AMPLIFICATION_FACTOR,
            )

        adjusted_v_mag = v_mag * speed_factor * suspension_gain

        # Do not prematurely tag an actively rising ramp OR an alternating step reversal below 20 km/h
        # as a minor crack; wait 1 frame so broad speed humps peak and walking oscillations reveal cadence.
        if adjusted_v_mag < THRESHOLD_POTHOLE_G and len(self._window) >= 2:
            prev_dev = self._window[-2].accelerometer.z - 1.0
            curr_dev = self._window[-1].accelerometer.z - 1.0
            if abs(prev_dev) >= 0.10 and abs(curr_dev) > abs(prev_dev) + 0.05:
                return None
            if current_frame.vehicle_speed_kmh < 20.0 and (prev_dev * curr_dev) < -0.015:
                return None

        # ── Waveform-first classification: Hump (speed bump) vs Pothole/Defect ──
        anomaly_type = AnomalyType.UNKNOWN

        if adjusted_v_mag >= THRESHOLD_SPEED_BUMP_G and self._is_hump_waveform(current_frame, adjusted_v_mag):
            anomaly_type = AnomalyType.SPEED_BUMP
        elif adjusted_v_mag >= THRESHOLD_POTHOLE_G:
            anomaly_type = AnomalyType.POTHOLE
        elif adjusted_v_mag >= THRESHOLD_SPEED_BUMP_G:
            anomaly_type = AnomalyType.SURFACE_DEPRESSION
        elif adjusted_v_mag >= THRESHOLD_CRACK_G:
            anomaly_type = AnomalyType.CRACK
        else:
            return None  # Below noise floor

        # ── Evidence Factor Calculation (Review 2 Slide 13: each s ∈ [0, 1]) ──
        # 1. s_acc: Acceleration evidence (peak, energy against baseline)
        if anomaly_type == AnomalyType.POTHOLE:
            s_acc = min(1.0, 0.65 + (adjusted_v_mag - THRESHOLD_POTHOLE_G) * 1.2)
        elif anomaly_type in (AnomalyType.SPEED_BUMP, AnomalyType.SURFACE_DEPRESSION):
            s_acc = min(0.92, 0.55 + (adjusted_v_mag - THRESHOLD_SPEED_BUMP_G) * 1.5)
        else:
            s_acc = min(0.85, 0.45 + (adjusted_v_mag - THRESHOLD_CRACK_G) * 1.5)

        # 2. s_gyro: Rotation consistent with road surface profile
        s_gyro = 0.65
        if current_frame.gyroscope:
            omega = current_frame.gyroscope.angular_speed
            if 0.05 <= omega <= 1.8:
                s_gyro = 0.88  # Road surface pitch/roll
            elif omega < 0.05:
                s_gyro = 0.55  # Mild vibration
            else:
                s_gyro = 0.30  # High rotation approaching handling

        # 3. s_ctx: Sustained vehicle-motion context
        if current_frame.vehicle_speed_kmh > 0:
            s_ctx = min(1.0, max(0.4, current_frame.vehicle_speed_kmh / 45.0))
        else:
            s_ctx = 0.55

        # 4. s_sens: Sensor quality, continuity, absence of clipping
        s_sens = 0.90 if baseline_std < 0.5 else 0.72

        # 5. s_gps: GPS accuracy quality
        if current_frame.gps:
            s_gps = min(1.0, max(0.4, 1.0 / max(0.6, current_frame.gps.hdop)))
        else:
            s_gps = 0.5

        # 6. s_agree: Acoustic agreement or spatial corroboration
        acoustic_boost = 0.0
        if self.enable_acoustic and current_frame.acoustic:
            acoustic_boost = self._acoustic_classification(
                current_frame.acoustic, anomaly_type
            )
        s_agree = min(1.0, 0.50 + acoustic_boost * 2.5)

        # ── Slide 13 Proposed Weights: Σ w = 1.0 ─────────────────────────────
        W_ACC = 0.35
        W_GYRO = 0.15
        W_CTX = 0.15
        W_SENS = 0.10
        W_GPS = 0.10
        W_AGREE = 0.15

        # Slide 13 Formula: C = G × Σ (w_i · s_i)
        confidence = G * (
            W_ACC * s_acc
            + W_GYRO * s_gyro
            + W_CTX * s_ctx
            + W_SENS * s_sens
            + W_GPS * s_gps
            + W_AGREE * s_agree
        )
        final_confidence = min(round(confidence, 3), 0.99)

        # ── Lifecycle Status (Review 2 Slide 13 & 15) ────────────────────────
        # C < 0.45: Uncertain, 0.45 <= C < 0.70: Provisional, C >= 0.70: Corroborated
        if final_confidence >= 0.70:
            lifecycle_status = "corroborated"
        elif final_confidence >= 0.45:
            lifecycle_status = "provisional"
        else:
            lifecycle_status = "uncertain"

        # ── Severity classification ───────────────────────────────────────
        severity = self._classify_severity(anomaly_type, adjusted_v_mag, final_confidence)

        # ── Build detection ───────────────────────────────────────────────
        detection = DetectedAnomaly(
            anomaly_type=anomaly_type,
            severity=severity,
            confidence=final_confidence,
            location=current_frame.gps,
            timestamp=current_frame.timestamp,
            peak_vertical_g=adjusted_v_mag,
            peak_acoustic_db=(
                current_frame.acoustic.decibel_level if current_frame.acoustic else 0.0
            ),
            vehicle_speed_kmh=current_frame.vehicle_speed_kmh,
            evidence_frames=[f.frame_id for f in self._window],
            description=self._generate_description(anomaly_type, severity, adjusted_v_mag),
            status=lifecycle_status,
        )

        return detection

    def _is_pedestrian_gait(self, speed_kmh: Optional[float] = None) -> bool:
        """
        Detects periodic oscillating human walking/running gait from graph waveform
        fluctuations combined with speed context:
        - Walking produces continuous alternating + / - step excursions across ~1-2s.
        - A traffic pothole or speed bump is an isolated impulse after calm baseline.
        """
        if speed_kmh is None and self._window:
            speed_kmh = self._window[-1].vehicle_speed_kmh
        if speed_kmh is not None and speed_kmh >= 20.0:
            return False

        hist = self._osc_history if len(self._osc_history) >= 5 else [f.accelerometer.z - 1.0 for f in self._window]
        if len(hist) < 4:
            return False

        # Group contiguous non-deadband deviations into alternating half-cycle phases
        phases: List[tuple] = []  # (sign, peak_abs)
        active_samples = 0
        for d in hist:
            ad = abs(d)
            if ad >= 0.08:
                active_samples += 1
            if ad < 0.06:
                continue
            sign = 1 if d > 0 else -1
            if phases and phases[-1][0] == sign:
                if ad > phases[-1][1]:
                    phases[-1] = (sign, ad)
            else:
                phases.append((sign, ad))

        sig_phases = [(s, p) for s, p in phases if p >= 0.11]
        if len(sig_phases) < 3:
            return False

        pos_peaks = [p for s, p in sig_phases if s > 0]
        neg_peaks = [p for s, p in sig_phases if s < 0]
        if len(pos_peaks) < 2 or len(neg_peaks) < 2:
            return False

        all_peaks = sorted([p for _, p in sig_phases], reverse=True)
        active_ratio = active_samples / len(hist)
        alternations = len(sig_phases) - 1

        # Rhythmic oscillation requires continuous wave activity across the graph and >= 3 steady cycles
        if active_ratio < 0.42 or alternations < 3:
            return False
        if all_peaks[2] < 0.12:
            return False

        # At pedestrian speeds (< 12 km/h), sustained alternating wave confirms walking/jogging
        if speed_kmh is not None and speed_kmh < 12.0:
            return True

        # Between 12-20 km/h (GPS speed lag/drift while briskly walking or running),
        # require stronger multi-cycle periodic uniformity (bounded amplitude & >= 4 alternations)
        return alternations >= 4 and active_ratio >= 0.50 and all_peaks[0] < 0.95 and (all_peaks[2] / max(0.01, all_peaks[0])) >= 0.35

    def _is_symmetric_bump(self) -> bool:
        """Check if the Z-axis profile is symmetric (characteristic of speed bumps)."""
        if len(self._window) < 3:
            return False

        z_values = [f.accelerometer.z for f in self._window]
        mid = len(z_values) // 2

        # Speed bump: rises then falls symmetrically
        first_half = z_values[:mid]
        second_half = z_values[mid + 1:]

        if not first_half or not second_half:
            return False

        rising = all(
            first_half[i] <= first_half[i + 1]
            for i in range(len(first_half) - 1)
        ) if len(first_half) > 1 else True
        falling = all(
            second_half[i] >= second_half[i + 1]
            for i in range(len(second_half) - 1)
        ) if len(second_half) > 1 else True

        return rising and falling

    def _is_hump_waveform(self, current_frame: SensorFrame, adjusted_v_mag: float) -> bool:
        """
        Differentiates intentional road humps (speed bumps) from sharp potholes:
        - Humps sustain positive upward heave across >=2-3 frames with no sharp negative wheel drop
          and without loud high-frequency impact crunch.
        - Potholes produce single-frame sharp impulses, negative downward drops, or loud impacts.
        """
        if len(self._window) < 3 or adjusted_v_mag >= 1.15:
            return False
        devs = [f.accelerometer.z - 1.0 for f in self._window]
        elevated_pos = sum(1 for d in devs if d >= 0.12)
        has_neg_drop = min(devs) <= -0.22
        is_crunch = bool(
            current_frame.acoustic
            and current_frame.acoustic.decibel_level >= 80.0
            and current_frame.acoustic.dominant_frequency_hz >= 90.0
        )
        if has_neg_drop or is_crunch:
            return False
        return (self._is_symmetric_bump() and elevated_pos >= 2) or elevated_pos >= 3

    def _acoustic_classification(
        self, acoustic: AcousticReading, primary_type: AnomalyType
    ) -> float:
        """Calculate confidence boost from acoustic data corroboration."""
        boost = 0.0
        freq = acoustic.dominant_frequency_hz
        db = acoustic.decibel_level

        if primary_type == AnomalyType.POTHOLE:
            # Potholes produce low-frequency thuds
            if FREQ_POTHOLE_LOW <= freq <= FREQ_POTHOLE_HIGH and db >= THRESHOLD_IMPACT_DB:
                boost = 0.15
            elif db >= THRESHOLD_IMPACT_DB:
                boost = 0.08
        elif primary_type == AnomalyType.CRACK:
            # Cracks produce mid-frequency buzzing
            if FREQ_CRACK_LOW <= freq <= FREQ_CRACK_HIGH and db >= THRESHOLD_RUMBLE_DB:
                boost = 0.10
        elif primary_type in (AnomalyType.SPEED_BUMP, AnomalyType.SURFACE_DEPRESSION):
            # Speed bumps produce sustained low rumble
            if freq <= FREQ_POTHOLE_HIGH and db >= THRESHOLD_RUMBLE_DB:
                boost = 0.12
        elif db >= THRESHOLD_IMPACT_DB and freq >= FREQ_DEBRIS_LOW:
            # High-frequency impact suggests debris
            boost = 0.10

        return boost

    def _classify_severity(
        self, anomaly_type: AnomalyType, v_mag: float, confidence: float
    ) -> SeverityLevel:
        """Determine calibrated severity level so ordinary bumps are not over-marked critical."""
        if anomaly_type == AnomalyType.POTHOLE:
            if v_mag >= 1.05 and confidence >= 0.80:
                return SeverityLevel.CRITICAL
            elif v_mag >= 0.72:
                return SeverityLevel.HIGH
            else:
                return SeverityLevel.MODERATE
        elif anomaly_type in (AnomalyType.SPEED_BUMP, AnomalyType.SURFACE_DEPRESSION):
            if v_mag >= 0.78:
                return SeverityLevel.HIGH
            elif v_mag >= 0.45:
                return SeverityLevel.MODERATE
            else:
                return SeverityLevel.LOW
        elif anomaly_type == AnomalyType.CRACK:
            if v_mag >= 0.30:
                return SeverityLevel.MODERATE
            else:
                return SeverityLevel.LOW
        else:
            return SeverityLevel.LOW

    @staticmethod
    def _generate_description(
        anomaly_type: AnomalyType, severity: SeverityLevel, v_mag: float
    ) -> str:
        """Generate a human-readable description of the detected anomaly."""
        descriptions = {
            AnomalyType.POTHOLE: f"Pothole detected with {v_mag:.2f}g vertical impact",
            AnomalyType.SPEED_BUMP: f"Speed bump identified with {v_mag:.2f}g displacement",
            AnomalyType.CRACK: f"Road surface crack detected ({v_mag:.2f}g vibration)",
            AnomalyType.SURFACE_DEPRESSION: f"Surface depression found ({v_mag:.2f}g sag)",
            AnomalyType.MANHOLE_COVER: f"Manhole cover impact ({v_mag:.2f}g jolt)",
            AnomalyType.ROAD_JOINT: f"Road joint expansion gap ({v_mag:.2f}g bump)",
            AnomalyType.DEBRIS: f"Road debris impact detected ({v_mag:.2f}g)",
            AnomalyType.UNKNOWN: f"Unclassified road irregularity ({v_mag:.2f}g)",
        }
        base = descriptions.get(anomaly_type, f"Anomaly ({v_mag:.2f}g)")
        return f"[{severity.value.upper()}] {base}"
