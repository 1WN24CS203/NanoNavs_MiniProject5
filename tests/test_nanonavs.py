"""
NanoNavs Road Intelligence — Test Suite

Comprehensive tests covering:
  1. Data model serialisation and validation
  2. Anomaly detection accuracy and classification
  3. Sensor data generation consistency
  4. Report generation and quality scoring
  5. Edge cases and error handling
  6. CSV analysis pipeline

Run:
    cd agents/nanonavs-road-anomaly
    pytest tests/ -v
"""

import json
import os
import sys
import time

import pytest

# Ensure project root is importable
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from models import (
    AccelerometerReading,
    AcousticReading,
    AnomalyType,
    DetectedAnomaly,
    GPSCoordinate,
    GyroscopeReading,
    IncidentReport,
    SensorFrame,
    SeverityLevel,
)
from detector import AnomalyDetector
from sensor_data import BENGALURU_ROUTES, generate_route_data, generate_sample_csv
from report_generator import ReportGenerator


# ══════════════════════════════════════════════════════════════════════════════
# 1. DATA MODEL TESTS
# ══════════════════════════════════════════════════════════════════════════════


class TestGPSCoordinate:
    def test_to_dict(self):
        gps = GPSCoordinate(latitude=12.9716, longitude=77.5946, altitude_m=920.5)
        d = gps.to_dict()
        assert d["latitude"] == 12.9716
        assert d["longitude"] == 77.5946
        assert d["altitude_m"] == 920.5

    def test_str_representation(self):
        gps = GPSCoordinate(latitude=12.9716, longitude=77.5946)
        s = str(gps)
        assert "12.971600" in s
        assert "77.594600" in s


class TestAccelerometerReading:
    def test_vertical_magnitude_smooth_road(self):
        reading = AccelerometerReading(x=0.0, y=0.0, z=1.0, timestamp=0.0)
        assert reading.vertical_magnitude == pytest.approx(0.0, abs=0.001)

    def test_vertical_magnitude_pothole(self):
        reading = AccelerometerReading(x=0.0, y=0.0, z=1.8, timestamp=0.0)
        assert reading.vertical_magnitude == pytest.approx(0.8, abs=0.001)

    def test_total_magnitude(self):
        reading = AccelerometerReading(x=0.0, y=0.0, z=1.0, timestamp=0.0)
        assert reading.total_magnitude == pytest.approx(1.0, abs=0.001)

    def test_serialisation(self):
        reading = AccelerometerReading(x=0.1, y=-0.2, z=1.5, timestamp=100.0)
        d = reading.to_dict()
        assert "vertical_magnitude" in d
        assert d["z"] == 1.5


class TestDetectedAnomaly:
    def test_default_id_generation(self):
        a1 = DetectedAnomaly()
        a2 = DetectedAnomaly()
        assert a1.anomaly_id != a2.anomaly_id

    def test_serialisation(self):
        anomaly = DetectedAnomaly(
            anomaly_type=AnomalyType.POTHOLE,
            severity=SeverityLevel.HIGH,
            confidence=0.85,
            location=GPSCoordinate(12.9, 77.6),
        )
        d = anomaly.to_dict()
        assert d["anomaly_type"] == "pothole"
        assert d["severity"] == "high"
        assert d["confidence"] == 0.85


class TestIncidentReport:
    def test_default_report_id(self):
        report = IncidentReport()
        assert report.report_id.startswith("RPT-")

    def test_serialisation_empty(self):
        report = IncidentReport(route_name="Test Route")
        d = report.to_dict()
        assert d["anomaly_count"] == 0
        assert d["route_name"] == "Test Route"


# ══════════════════════════════════════════════════════════════════════════════
# 2. ANOMALY DETECTOR TESTS
# ══════════════════════════════════════════════════════════════════════════════


class TestAnomalyDetector:
    @staticmethod
    def _make_frame(z_value: float, frame_index: int = 0, speed: float = 40.0) -> SensorFrame:
        """Helper to create a SensorFrame with a specific Z-axis value."""
        return SensorFrame(
            frame_id=f"F-{frame_index:04d}",
            timestamp=1000.0 + frame_index * 0.1,
            gps=GPSCoordinate(12.9 + frame_index * 0.0001, 77.6),
            accelerometer=AccelerometerReading(
                x=0.0, y=0.0, z=z_value, timestamp=1000.0 + frame_index * 0.1
            ),
            acoustic=AcousticReading(
                decibel_level=50.0, dominant_frequency_hz=200.0,
                timestamp=1000.0 + frame_index * 0.1,
            ),
            vehicle_speed_kmh=speed,
        )

    def test_smooth_road_no_detections(self):
        """Smooth road (Z ≈ 1.0g) should produce zero detections."""
        detector = AnomalyDetector()
        frames = [self._make_frame(1.0 + i * 0.001, i) for i in range(20)]
        detections = detector.process_batch(frames)
        assert len(detections) == 0

    def test_pothole_detection(self):
        """Large Z-spike should be detected as a pothole."""
        detector = AnomalyDetector(window_size=5, min_confidence=0.3)

        # Build smooth baseline then inject spike
        frames = [self._make_frame(1.0, i) for i in range(10)]
        frames.append(self._make_frame(1.8, 10))  # Pothole spike
        frames.extend([self._make_frame(1.0, i) for i in range(11, 20)])

        detections = detector.process_batch(frames)
        assert len(detections) >= 1
        assert any(d.anomaly_type == AnomalyType.POTHOLE for d in detections)

    def test_crack_detection(self):
        """Moderate Z-deviation should be detected as a crack."""
        detector = AnomalyDetector(window_size=5, min_confidence=0.3)

        frames = [self._make_frame(1.0, i) for i in range(10)]
        frames.append(self._make_frame(1.2, 10))  # Crack-level spike
        frames.extend([self._make_frame(1.0, i) for i in range(11, 20)])

        detections = detector.process_batch(frames)
        # Should detect as crack or similar minor anomaly
        assert len(detections) >= 1

    def test_confidence_threshold_filtering(self):
        """Detections below min_confidence should be filtered out."""
        detector_strict = AnomalyDetector(min_confidence=0.9)
        detector_loose = AnomalyDetector(min_confidence=0.2)

        frames = [self._make_frame(1.0, i) for i in range(10)]
        frames.append(self._make_frame(1.2, 10))  # Marginal spike
        frames.extend([self._make_frame(1.0, i) for i in range(11, 20)])

        strict_detections = detector_strict.process_batch(frames)
        loose_detections = detector_loose.process_batch(frames)

        assert len(strict_detections) <= len(loose_detections)

    def test_cooldown_prevents_duplicate(self):
        """Cooldown mechanism should prevent double-triggering."""
        detector = AnomalyDetector(window_size=3, min_confidence=0.3)

        frames = [self._make_frame(1.0, i) for i in range(5)]
        # Two adjacent spikes should count as one event
        frames.append(self._make_frame(1.8, 5))
        frames.append(self._make_frame(1.7, 6))
        frames.extend([self._make_frame(1.0, i) for i in range(7, 15)])

        detections = detector.process_batch(frames)
        # Should be 1 detection, not 2 (cooldown active)
        assert len(detections) == 1

    def test_reset_clears_state(self):
        """Reset should clear internal state for a new route."""
        detector = AnomalyDetector()
        frames = [self._make_frame(1.8, i) for i in range(10)]
        detector.process_batch(frames)

        detector.reset()
        assert len(detector._window) == 0
        assert len(detector._detections) == 0

    def test_batch_vs_sequential(self):
        """Batch processing should produce same results as sequential."""
        frames = [self._make_frame(1.0, i) for i in range(10)]
        frames.append(self._make_frame(1.8, 10))
        frames.extend([self._make_frame(1.0, i) for i in range(11, 20)])

        detector1 = AnomalyDetector(min_confidence=0.3)
        batch_results = detector1.process_batch(frames)

        detector2 = AnomalyDetector(min_confidence=0.3)
        sequential_results = []
        for f in frames:
            d = detector2.process_frame(f)
            if d:
                sequential_results.append(d)

        assert len(batch_results) == len(sequential_results)


# ══════════════════════════════════════════════════════════════════════════════
# 3. SENSOR DATA GENERATION TESTS
# ══════════════════════════════════════════════════════════════════════════════


class TestSensorDataGeneration:
    def test_default_generation(self):
        """Default generation should produce valid frames."""
        frames, metadata = generate_route_data()
        assert len(frames) == 200
        assert metadata["injected_anomaly_count"] > 0

    def test_all_routes_generate(self):
        """All predefined routes should generate data successfully."""
        for route_key in BENGALURU_ROUTES:
            frames, metadata = generate_route_data(route_key=route_key, num_frames=50)
            assert len(frames) == 50
            assert "ground_truth" in metadata

    def test_reproducibility(self):
        """Same seed should produce identical data."""
        frames1, _ = generate_route_data(seed=123, num_frames=50)
        frames2, _ = generate_route_data(seed=123, num_frames=50)

        for f1, f2 in zip(frames1, frames2):
            assert f1.accelerometer.z == f2.accelerometer.z
            assert f1.gps.latitude == f2.gps.latitude

    def test_different_seeds_different_data(self):
        """Different seeds should produce different data."""
        frames1, _ = generate_route_data(seed=1, num_frames=50)
        frames2, _ = generate_route_data(seed=2, num_frames=50)

        z_values1 = [f.accelerometer.z for f in frames1]
        z_values2 = [f.accelerometer.z for f in frames2]
        assert z_values1 != z_values2

    def test_gps_interpolation(self):
        """GPS coordinates should progress from start to end of route."""
        frames, _ = generate_route_data(
            route_key="silk-board-to-marathahalli", num_frames=100
        )
        route = BENGALURU_ROUTES["silk-board-to-marathahalli"]

        first_lat = frames[0].gps.latitude
        last_lat = frames[-1].gps.latitude

        # Should be roughly between start and end latitudes
        assert abs(first_lat - route["start"][0]) < 0.01
        assert abs(last_lat - route["end"][0]) < 0.01

    def test_anomaly_density(self):
        """Higher density should inject more anomalies."""
        _, meta_low = generate_route_data(anomaly_density=0.02, num_frames=200)
        _, meta_high = generate_route_data(anomaly_density=0.20, num_frames=200)

        assert meta_high["injected_anomaly_count"] > meta_low["injected_anomaly_count"]

    def test_csv_generation(self):
        """CSV output should be valid and contain expected columns."""
        csv = generate_sample_csv(num_frames=50)
        lines = csv.strip().split("\n")
        assert len(lines) == 51  # Header + 50 data rows

        header = lines[0]
        assert "frame_id" in header
        assert "accel_z" in header
        assert "latitude" in header


# ══════════════════════════════════════════════════════════════════════════════
# 4. REPORT GENERATOR TESTS
# ══════════════════════════════════════════════════════════════════════════════


class TestReportGenerator:
    def test_empty_anomalies(self):
        """Report with no anomalies should have quality score 100."""
        gen = ReportGenerator()
        report = gen.generate(
            anomalies=[],
            route_name="Test Route",
            total_distance_km=10.0,
            total_frames=100,
        )
        assert report.road_quality_score == 100.0
        assert "No anomalies" in report.summary

    def test_quality_score_decreases_with_severity(self):
        """More severe anomalies should lower the quality score."""
        gen = ReportGenerator()

        low_anomalies = [
            DetectedAnomaly(severity=SeverityLevel.LOW, confidence=0.5)
            for _ in range(3)
        ]
        high_anomalies = [
            DetectedAnomaly(severity=SeverityLevel.CRITICAL, confidence=0.9)
            for _ in range(3)
        ]

        report_low = gen.generate(low_anomalies, total_distance_km=10.0, total_frames=100)
        report_high = gen.generate(high_anomalies, total_distance_km=10.0, total_frames=100)

        assert report_low.road_quality_score > report_high.road_quality_score

    def test_summary_contains_route_info(self):
        """Summary should mention the route name."""
        gen = ReportGenerator()
        report = gen.generate(
            anomalies=[DetectedAnomaly(
                anomaly_type=AnomalyType.POTHOLE,
                severity=SeverityLevel.HIGH,
                confidence=0.8,
                peak_vertical_g=0.6,
                location=GPSCoordinate(12.9, 77.6),
            )],
            route_name="Silk Board to Marathahalli",
            total_distance_km=11.8,
            total_frames=200,
        )
        assert "Silk Board" in report.summary

    def test_report_serialisation_roundtrip(self):
        """Report should survive JSON serialisation."""
        gen = ReportGenerator()
        report = gen.generate(
            anomalies=[DetectedAnomaly(
                anomaly_type=AnomalyType.CRACK,
                severity=SeverityLevel.LOW,
                confidence=0.5,
            )],
            route_name="Test",
            total_frames=50,
        )
        json_str = json.dumps(report.to_dict())
        parsed = json.loads(json_str)
        assert parsed["anomaly_count"] == 1
        assert parsed["route_name"] == "Test"

    def test_ai_narrative_without_key(self):
        """Without API key, AI narrative should be empty string."""
        # Ensure no key is set
        old_key = os.environ.pop("GEMINI_API_KEY", None)
        try:
            gen = ReportGenerator()
            report = gen.generate(anomalies=[], route_name="Test", total_frames=10)
            assert report.ai_narrative == ""
        finally:
            if old_key:
                os.environ["GEMINI_API_KEY"] = old_key


# ══════════════════════════════════════════════════════════════════════════════
# 5. END-TO-END PIPELINE TEST
# ══════════════════════════════════════════════════════════════════════════════


class TestEndToEndPipeline:
    def test_full_pipeline(self):
        """Full pipeline: generate → detect → report should work end-to-end."""
        # Generate
        frames, metadata = generate_route_data(
            route_key="silk-board-to-marathahalli",
            num_frames=200,
            anomaly_density=0.08,
            seed=42,
        )

        # Detect
        detector = AnomalyDetector(window_size=5, min_confidence=0.4)
        detections = detector.process_batch(frames)

        # Report
        gen = ReportGenerator()
        report = gen.generate(
            anomalies=detections,
            route_name="Silk Board → Marathahalli",
            total_distance_km=11.8,
            total_frames=len(frames),
        )

        # Validate
        assert len(frames) == 200
        assert len(detections) > 0
        assert report.road_quality_score >= 0
        assert report.road_quality_score <= 100
        assert report.report_id.startswith("RPT-")
        assert len(report.summary) > 50

    def test_pipeline_all_routes(self):
        """Pipeline should work for every predefined route."""
        for route_key, route_info in BENGALURU_ROUTES.items():
            frames, meta = generate_route_data(route_key=route_key, num_frames=100)
            detector = AnomalyDetector()
            detections = detector.process_batch(frames)
            gen = ReportGenerator()
            report = gen.generate(
                anomalies=detections,
                route_name=route_info["name"],
                total_distance_km=route_info["distance_km"],
                total_frames=len(frames),
            )
            assert report.road_quality_score >= 0


# ══════════════════════════════════════════════════════════════════════════════
# 6. EDGE CASE TESTS
# ══════════════════════════════════════════════════════════════════════════════


class TestEdgeCases:
    def test_single_frame(self):
        """Detector should handle a single frame without crashing."""
        detector = AnomalyDetector()
        frame = SensorFrame(
            frame_id="F-0001",
            timestamp=1000.0,
            gps=GPSCoordinate(12.9, 77.6),
            accelerometer=AccelerometerReading(0, 0, 1.0, 1000.0),
            vehicle_speed_kmh=30.0,
        )
        result = detector.process_frame(frame)
        assert result is None  # Not enough data for detection

    def test_zero_distance_report(self):
        """Report generator should handle zero distance gracefully."""
        gen = ReportGenerator()
        report = gen.generate(
            anomalies=[DetectedAnomaly(severity=SeverityLevel.HIGH, confidence=0.8)],
            total_distance_km=0.0,
            total_frames=10,
        )
        assert report.road_quality_score >= 0

    def test_very_high_anomaly_count(self):
        """Should handle large numbers of anomalies."""
        anomalies = [
            DetectedAnomaly(
                anomaly_type=AnomalyType.POTHOLE,
                severity=SeverityLevel.CRITICAL,
                confidence=0.9,
            )
            for _ in range(100)
        ]
        gen = ReportGenerator()
        report = gen.generate(anomalies, total_distance_km=5.0, total_frames=1000)
        assert report.road_quality_score == 0.0  # Should bottom out

    def test_no_acoustic_data(self):
        """Detector should work without acoustic sensors."""
        detector = AnomalyDetector(enable_acoustic=False)
        frames = []
        for i in range(15):
            z = 1.0 if i != 10 else 1.8
            frames.append(SensorFrame(
                frame_id=f"F-{i}",
                timestamp=1000.0 + i * 0.1,
                gps=GPSCoordinate(12.9, 77.6),
                accelerometer=AccelerometerReading(0, 0, z, 1000.0 + i * 0.1),
                vehicle_speed_kmh=35.0,
                # No acoustic data
            ))
        detections = detector.process_batch(frames)
        assert len(detections) >= 1


# ══════════════════════════════════════════════════════════════════════════════
# 7. PHONE-HANDLING GUARD & EXTENDED DATA MODELS
# ══════════════════════════════════════════════════════════════════════════════


class TestPhoneHandlingGuard:
    def test_gyroscope_reading_model(self):
        gyro = GyroscopeReading(x=1.2, y=1.5, z=2.0, timestamp=1000.0)
        d = gyro.to_dict()
        assert d["x"] == 1.2
        assert d["y"] == 1.5
        assert d["z"] == 2.0
        assert gyro.angular_speed > 2.5

    def test_phone_handling_suppresses_false_pothole(self):
        """Sudden angular velocity (e.g. picking up phone) must suppress false pothole detection."""
        detector = AnomalyDetector(enable_handling_guard=True)

        frames = []
        for i in range(10):
            timestamp = 1000.0 + i * 0.1
            if i == 5:
                z = 1.9
                gyro = GyroscopeReading(x=2.5, y=2.0, z=1.8, timestamp=timestamp)
            else:
                z = 1.0
                gyro = GyroscopeReading(x=0.01, y=0.01, z=0.01, timestamp=timestamp)

            frames.append(
                SensorFrame(
                    frame_id=f"FH-{i}",
                    timestamp=timestamp,
                    gps=GPSCoordinate(12.9, 77.6),
                    accelerometer=AccelerometerReading(0, 0, z, timestamp),
                    gyroscope=gyro,
                    vehicle_speed_kmh=40.0,
                )
            )

        detections = detector.process_batch(frames)
        assert len(detections) == 0

    def test_genuine_pothole_with_stable_phone_detected(self):
        """When phone is securely mounted (low angular rate), pothole spike should be detected."""
        detector = AnomalyDetector(enable_handling_guard=True)

        frames = []
        for i in range(10):
            timestamp = 1000.0 + i * 0.1
            z = 1.9 if i == 5 else 1.0
            gyro = GyroscopeReading(x=0.05, y=0.05, z=0.05, timestamp=timestamp)

            frames.append(
                SensorFrame(
                    frame_id=f"FG-{i}",
                    timestamp=timestamp,
                    gps=GPSCoordinate(12.9, 77.6),
                    accelerometer=AccelerometerReading(0, 0, z, timestamp),
                    gyroscope=gyro,
                    vehicle_speed_kmh=40.0,
                )
            )

        detections = detector.process_batch(frames)
        assert len(detections) >= 1
        assert detections[0].anomaly_type == AnomalyType.POTHOLE

    def test_bus_sway_not_suppressed_and_moderate_bump_not_critical(self):
        """Brief bus chassis lurches (2.6 rad/s) and normal bumps should not suppress route or mark critical."""
        detector = AnomalyDetector(enable_handling_guard=True, warmup_frames=4)
        frames = []
        for i in range(12):
            ts = 1000.0 + i * 0.1
            # Frame 1 has startup tap jolt -> must be ignored during warmup_frames=4
            z = 1.95 if i == 1 else (1.55 if i == 8 else 1.0)
            # Momentary 2.60 rad/s bus lurch on bump frame 8, calm 0.35 rad/s chassis sway otherwise
            gyro = GyroscopeReading(x=1.5, y=1.5, z=1.5, timestamp=ts) if i == 8 else GyroscopeReading(x=0.2, y=0.2, z=0.2, timestamp=ts)
            frames.append(
                SensorFrame(
                    frame_id=f"BUS-{i}",
                    timestamp=ts,
                    gps=GPSCoordinate(12.9, 77.6),
                    accelerometer=AccelerometerReading(0.05, 0.05, z, ts),
                    gyroscope=gyro,
                    vehicle_speed_kmh=48.0,
                )
            )
        detections = detector.process_batch(frames)
        # Startup spike at i=1 ignored; bus bump at i=8 detected and NOT marked critical
        assert len(detections) == 1
        assert detections[0].timestamp == pytest.approx(1000.8)
        assert detections[0].severity in (SeverityLevel.LOW, SeverityLevel.MODERATE, SeverityLevel.HIGH)


# ══════════════════════════════════════════════════════════════════════════════
# 8. CUSTOM UNRESTRICTED WORLDWIDE ROUTING
# ══════════════════════════════════════════════════════════════════════════════


class TestCustomRouteGeneration:
    def test_haversine_distance(self):
        from sensor_data import haversine_distance_km
        dist = haversine_distance_km(12.9716, 77.5946, 12.2958, 76.6394)
        assert 125.0 < dist < 150.0

    def test_generate_custom_route_data_anywhere(self):
        from sensor_data import generate_custom_route_data
        start = (40.7128, -74.0060)
        end = (40.7589, -73.9851)
        frames, meta = generate_custom_route_data(
            start_coord=start,
            end_coord=end,
            route_name="NYC Broadway",
            num_frames=50,
            anomaly_density=0.10,
        )
        assert len(frames) == 50
        assert meta["distance_km"] > 0
        assert meta["injected_anomaly_count"] >= 1
        assert frames[0].gps.latitude == pytest.approx(40.7128, abs=0.001)


# ══════════════════════════════════════════════════════════════════════════════
# 9. UNIVERSAL DATABASE & REAL-TIME PERSISTENCE
# ══════════════════════════════════════════════════════════════════════════════


class TestUniversalDatabase:
    def test_insert_and_crowd_verification(self):
        import database
        lat_base = 12.9412 + ((int(time.time() * 100) % 50) * 0.001)
        anomaly = DetectedAnomaly(
            anomaly_type=AnomalyType.POTHOLE,
            severity=SeverityLevel.CRITICAL,
            confidence=0.88,
            location=GPSCoordinate(latitude=lat_base, longitude=77.5658),
            peak_vertical_g=1.85,
            description="BMSCE pothole test",
        )
        rec, is_new = database.insert_or_update_anomaly(anomaly)
        assert "anomaly_id" in rec
        assert rec["status"] == "auto_flagged"

        anomaly2 = DetectedAnomaly(
            anomaly_type=AnomalyType.POTHOLE,
            severity=SeverityLevel.CRITICAL,
            confidence=0.90,
            location=GPSCoordinate(latitude=lat_base + 0.00005, longitude=77.56585),
            peak_vertical_g=1.90,
            description="BMSCE duplicate hit",
        )
        rec2, is_new2 = database.insert_or_update_anomaly(anomaly2)
        assert is_new2 is False
        assert rec2["verified_count"] >= 2
        # Multi-pass updates telemetry/counts while remaining auto_flagged until verified by a server employee
        assert rec2["status"] == "auto_flagged"

        verified = database.verify_anomaly(rec2["anomaly_id"], verified_by="Ops Inspector")
        assert verified is not None
        assert verified["status"] == "verified"
        assert verified["verified_by"] == "Ops Inspector"
        database.resolve_anomaly(rec2["anomaly_id"])

    def test_trip_save_and_stats(self):
        import database
        trip = database.save_trip(
            trip_id=f"TRIP-TEST-{os.getpid()}",
            user_id="test_driver",
            route_name="Test Avenue",
            start_lat=12.91,
            start_lon=77.62,
            end_lat=12.93,
            end_lon=77.63,
            distance_km=4.5,
            duration_sec=300,
            frames_count=100,
            anomaly_count=2,
            road_quality_score=92.5,
            summary="Smooth road test",
        )
        assert trip["trip_id"].startswith("TRIP-TEST-")

        stats = database.get_stats()
        assert stats["total_anomalies"] > 0
        assert stats["total_trips"] > 0

    def test_hump_vs_pothole_and_cross_device_averaging(self):
        import database
        # 1. Sustained positive road hump > 0.45g must classify as SPEED_BUMP and preserve higher PCI than a pothole
        detector = AnomalyDetector(min_confidence=0.3)
        hump_vals = [1.0, 1.0, 1.12, 1.38, 1.56, 1.48, 1.18, 1.0]
        hump_frames = [
            SensorFrame(
                frame_id=f"H-{i}",
                timestamp=2000.0 + i * 0.1,
                gps=GPSCoordinate(12.95, 77.58),
                accelerometer=AccelerometerReading(0.0, 0.0, z, 2000.0 + i * 0.1),
                vehicle_speed_kmh=30.0,
            )
            for i, z in enumerate(hump_vals)
        ]
        dets = detector.process_batch(hump_frames)
        assert len(dets) >= 1
        assert dets[0].anomaly_type == AnomalyType.SPEED_BUMP

        rg = ReportGenerator()
        rep = rg.generate(dets, total_distance_km=2.0, total_frames=len(hump_frames))
        pothole_equiv = DetectedAnomaly(
            anomaly_type=AnomalyType.POTHOLE,
            severity=dets[0].severity,
            confidence=dets[0].confidence,
            location=dets[0].location,
            peak_vertical_g=dets[0].peak_vertical_g,
        )
        pothole_rep = rg.generate([pothole_equiv], total_distance_km=2.0, total_frames=len(hump_frames))
        assert rep.road_quality_score >= 85.0
        assert rep.road_quality_score > pothole_rep.road_quality_score

        # 2. Cross-device defect within 45m (different vehicle classification) merges & averages values
        lat_c = 12.9612 + ((int(time.time() * 100) % 40) * 0.001)
        lon_c = 77.6012
        a_moto = DetectedAnomaly(
            anomaly_type=AnomalyType.POTHOLE,
            severity=SeverityLevel.HIGH,
            confidence=0.82,
            location=GPSCoordinate(latitude=lat_c, longitude=lon_c),
            peak_vertical_g=0.80,
            vehicle_speed_kmh=40.0,
        )
        r1, new1 = database.insert_or_update_anomaly(a_moto, user_id="dev_moto")
        assert new1 is True

        # Second device ~25m away with softer suspension classifies as surface_depression
        a_bus = DetectedAnomaly(
            anomaly_type=AnomalyType.SURFACE_DEPRESSION,
            severity=SeverityLevel.MODERATE,
            confidence=0.72,
            location=GPSCoordinate(latitude=lat_c + 0.00022, longitude=lon_c),
            peak_vertical_g=0.40,
            vehicle_speed_kmh=50.0,
        )
        r2, new2 = database.insert_or_update_anomaly(a_bus, user_id="dev_bus")
        assert new2 is False
        assert r2["anomaly_id"] == r1["anomaly_id"]
        assert r2["anomaly_type"] == "pothole"
        assert r2["peak_vertical_g"] == pytest.approx(0.60, abs=0.01)
        assert r2["verified_count"] >= 2

        # Speed hump at same spot stays separate from pothole cluster
        r_hump, new_h = database.insert_or_update_anomaly(dets[0], user_id="dev_bus")
        assert new_h is True
        assert r_hump["anomaly_id"] != r1["anomaly_id"]

        database.resolve_anomaly(r1["anomaly_id"])
        database.resolve_anomaly(r_hump["anomaly_id"])


# ══════════════════════════════════════════════════════════════════════════════
# 10. FASTAPI & REAL-TIME WEBSOCKET API TESTS
# ══════════════════════════════════════════════════════════════════════════════


class TestUniversalApiEndpoints:
    @pytest.fixture(autouse=True)
    def setup_client(self):
        from starlette.testclient import TestClient
        from server import app
        self.client = TestClient(app)

    def test_config_endpoint(self):
        resp = self.client.get("/api/config")
        assert resp.status_code == 200
        data = resp.json()
        assert "server_ip" in data
        assert "mobile_url" in data
        assert data["port"] == 8000

    def test_anomalies_and_filtering(self):
        resp = self.client.get("/api/anomalies?limit=10")
        assert resp.status_code == 200
        data = resp.json()
        assert data["count"] > 0
        assert "anomalies" in data

    def test_route_calculation_endpoint(self):
        resp = self.client.get("/api/route?start_lat=12.9412&start_lon=77.5658&end_lat=12.9173&end_lon=77.6230")
        assert resp.status_code == 200
        data = resp.json()
        assert data["status"] == "ok"
        assert data["distance_km"] > 0
        assert len(data["coordinates"]) >= 2

    def test_trip_lifecycle_api(self):
        start_resp = self.client.post("/api/trip/start", json={
            "trip_id": f"TEST-TRIP-LIFECYCLE-{os.getpid()}",
            "user_id": "test_driver_007",
            "route_name": "Test Lifecycle Route",
            "start_lat": 12.94,
            "start_lon": 77.56,
            "end_lat": 12.91,
            "end_lon": 77.62,
        })
        assert start_resp.status_code == 200
        assert start_resp.json()["status"] == "started"

        frame_resp = self.client.post("/api/trip/frame", json={
            "trip_id": f"TEST-TRIP-LIFECYCLE-{os.getpid()}",
            "user_id": "test_driver_007",
            "driver_name": "Field Collector 007",
            "timestamp": 1700000000.0,
            "latitude": 12.935,
            "longitude": 77.585,
            "accel_x": 0.02,
            "accel_y": 0.02,
            "accel_z": 1.85,
            "speed_kmh": 35.0,
            "decibel_level": 82.0,
            "route_name": "Test Lifecycle Route",
            "packets_count": 7,
            "anomalies_count": 0,
            "distance_km": 1.4,
            "sensor_state": "Active Streaming",
        })
        assert frame_resp.status_code == 200
        # Warmup frame 1 must NOT trigger false detection at trip start
        assert frame_resp.json()["detected"] is False

        # Verify live collector details appear in /api/drivers with full metadata
        drv_resp = self.client.get("/api/drivers")
        assert drv_resp.status_code == 200
        active = [d for d in drv_resp.json()["drivers"] if d["user_id"] == "test_driver_007"]
        assert len(active) == 1
        assert active[0]["route_name"] == "Test Lifecycle Route"
        assert active[0]["packets_count"] >= 1
        assert active[0]["sensor_state"] == "Active Streaming"

        end_resp = self.client.post("/api/trip/end", json={
            "trip_id": f"TEST-TRIP-LIFECYCLE-{os.getpid()}",
            "distance_km": 5.2,
            "duration_sec": 420.0,
            "route_name": "Test Lifecycle Route",
        })
        assert end_resp.status_code == 200
        end_data = end_resp.json()
        assert end_data["status"] == "completed"
        assert "road_quality_score" in end_data["report"]
        assert "points_earned" in end_data


class TestAuthenticationAndSecurity:
    """Tests signup, login, session token verification, and intruder guards."""

    @classmethod
    def setup_class(cls):
        from starlette.testclient import TestClient
        from server import app
        cls.client = TestClient(app)

    def test_signup_login_lifecycle(self):
        unique_user = f"pilot_{os.getpid()}_{int(time.time())}"
        # 0. Reject weak passwords violating constraints
        weak_resp = self.client.post("/api/auth/signup", json={
            "username": f"{unique_user}_weak",
            "email": f"{unique_user}_weak@nanonavs.org",
            "password": "weak",
            "full_name": "Weak Pass Driver",
            "role": "driver"
        })
        assert weak_resp.status_code == 400

        # 1. Signup
        signup_resp = self.client.post("/api/auth/signup", json={
            "username": unique_user,
            "email": f"{unique_user}@nanonavs.org",
            "password": "SecurePass@99",
            "full_name": "Test Pilot Driver",
            "role": "driver"
        })
        assert signup_resp.status_code == 200
        signup_data = signup_resp.json()
        assert "token" in signup_data
        assert signup_data["user"]["points_balance"] == 5 # Single-digit welcome bonus
        token = signup_data["token"]

        # 2. Check /api/auth/me with Bearer token
        me_resp = self.client.get("/api/auth/me", headers={"Authorization": f"Bearer {token}"})
        assert me_resp.status_code == 200
        assert me_resp.json()["user"]["username"] == unique_user

        # 3. Login with credentials
        login_resp = self.client.post("/api/auth/login", json={
            "username_or_email": unique_user,
            "password": "SecurePass@99"
        })
        assert login_resp.status_code == 200
        assert "token" in login_resp.json()

        # 4. Reject invalid password
        bad_login = self.client.post("/api/auth/login", json={
            "username_or_email": unique_user,
            "password": "wrong_password_here"
        })
        assert bad_login.status_code == 401

        # 5. Reject unauthenticated access to /api/auth/me
        unauth_resp = self.client.get("/api/auth/me")
        assert unauth_resp.status_code == 401

        # 6. Verify separated User DB vs Server Employee DB in the same cluster
        db_stat = self.client.get("/api/system/db-status")
        assert db_stat.status_code == 200
        stat_data = db_stat.json()
        assert stat_data.get("same_cluster") is True
        assert "user_database" in stat_data and "employee_database" in stat_data
        assert stat_data["user_database"] != stat_data["employee_database"]

        emp_user = f"emp_{os.getpid()}_{int(time.time())}"
        emp_signup = self.client.post("/api/auth/signup", json={
            "username": emp_user,
            "email": f"{emp_user}@nanonavs.internal",
            "password": "EmpSecure@99",
            "full_name": "Ops Console Employee",
            "role": "staff"
        })
        assert emp_signup.status_code == 200
        assert emp_signup.json().get("db_scope") == "employee"
        assert emp_signup.json()["user"]["user_id"].startswith("EMP-")
        emp_tok = emp_signup.json()["token"]

        # Driver cannot sign into employee portal, employee cannot sign into driver portal
        driver_to_emp = self.client.post("/api/auth/login", json={
            "username_or_email": unique_user,
            "password": "SecurePass@99",
            "portal": "employee"
        })
        assert driver_to_emp.status_code == 401

        emp_to_driver = self.client.post("/api/auth/login", json={
            "username_or_email": emp_user,
            "password": "EmpSecure@99",
            "portal": "driver"
        })
        assert emp_to_driver.status_code == 401

        emp_login = self.client.post("/api/auth/login", json={
            "username_or_email": emp_user,
            "password": "EmpSecure@99",
            "portal": "employee"
        })
        assert emp_login.status_code == 200
        assert emp_login.json().get("db_scope") == "employee"

        emp_me = self.client.get("/api/auth/me", headers={"Authorization": f"Bearer {emp_tok}"})
        assert emp_me.status_code == 200
        assert emp_me.json()["user"]["username"] == emp_user

        # 7. Auto-flag hazard -> updates on pass -> requires server employee verification
        flag_resp = self.client.post(
            "/api/anomalies/report",
            headers={"Authorization": f"Bearer {token}"},
            json={
                "anomaly_type": "pothole",
                "severity": "high",
                "latitude": 12.97111 + ((int(time.time() * 100) % 50) * 0.001),
                "longitude": 77.59111,
                "description": "Auto-flag workflow test"
            }
        )
        assert flag_resp.status_code == 200
        flag_anom = flag_resp.json()["anomaly"]
        assert flag_anom["status"] == "auto_flagged"

        # Driver / unauthenticated callers cannot employee-verify
        assert self.client.post(f"/api/anomalies/{flag_anom['anomaly_id']}/verify").status_code == 401
        assert self.client.post(
            f"/api/anomalies/{flag_anom['anomaly_id']}/verify",
            headers={"Authorization": f"Bearer {token}"}
        ).status_code == 403

        # Server employee verifies the auto-flagged hazard
        emp_ver = self.client.post(
            f"/api/anomalies/{flag_anom['anomaly_id']}/verify",
            headers={"Authorization": f"Bearer {emp_tok}"}
        )
        assert emp_ver.status_code == 200
        assert emp_ver.json()["status"] == "verified"
        assert emp_ver.json()["verified_by"] == "Ops Console Employee"
        self.client.post(f"/api/anomalies/{flag_anom['anomaly_id']}/resolve")


class TestRewardsAndCouponsMarketplace:
    """Tests NanoPoints rewards, coupon catalog, redemption, and wallet vouchers."""

    @classmethod
    def setup_class(cls):
        from starlette.testclient import TestClient
        from server import app
        cls.client = TestClient(app)

    def test_coupon_catalog_and_redemption(self):
        # 1. List available marketplace coupons
        cat_resp = self.client.get("/api/rewards/coupons")
        assert cat_resp.status_code == 200
        coupons = cat_resp.json()["coupons"]
        assert len(coupons) >= 5

        # 2. Create rich driver with points
        driver_id = f"shopper_{os.getpid()}_{int(time.time())}"
        signup_resp = self.client.post("/api/auth/signup", json={
            "username": driver_id,
            "email": f"{driver_id}@fuel.org",
            "password": "ShopperPass@1",
            "full_name": "Loyal Road Contributor",
        })
        token = signup_resp.json()["token"]
        user_id = signup_resp.json()["user"]["user_id"]

        # Award additional points for testing
        import database
        database.award_user_points(user_id, 300, "Trip Contribution")

        # 3. Redeem coupon
        target_coupon = coupons[0] # Affordable coupon
        redeem_resp = self.client.post(
            "/api/rewards/redeem",
            headers={"Authorization": f"Bearer {token}"},
            json={"coupon_id": target_coupon["coupon_id"]}
        )
        assert redeem_resp.status_code == 200
        red_data = redeem_resp.json()
        assert red_data["status"] == "success"
        assert "promo_code" in red_data["redemption"]
        assert red_data["redemption"]["promo_code"].startswith("NANONAV-")

        # 4. View active vouchers in wallet
        wallet_resp = self.client.get("/api/rewards/my-coupons", headers={"Authorization": f"Bearer {token}"})
        assert wallet_resp.status_code == 200
        my_vouchers = wallet_resp.json()["coupons"]
        assert len(my_vouchers) >= 1
        assert my_vouchers[0]["promo_code"] == red_data["redemption"]["promo_code"]

    def test_single_digit_rewards_and_expo_portal(self):
        # 1. Verify marketplace coupons have 2x+ pricing (200-800 pts)
        cat_resp = self.client.get("/api/rewards/coupons")
        assert cat_resp.status_code == 200
        coupons = cat_resp.json()["coupons"]
        assert len(coupons) >= 5
        for c in coupons:
            assert 200 <= c["points_cost"] <= 800, f"Coupon {c['coupon_id']} cost {c['points_cost']} is outside expected 200-800 pts tier!"

        # 2. Verify new user signup receives single-digit welcome balance (5 pts)
        new_driver_id = f"single_digit_{int(time.time() * 1000) % 100000}"
        signup_resp = self.client.post("/api/auth/signup", json={
            "username": new_driver_id,
            "email": f"{new_driver_id}@test.com",
            "password": "SingleDigit@1",
            "full_name": "Single Digit Driver"
        })
        assert signup_resp.status_code == 200
        assert signup_resp.json()["user"]["points_balance"] == 5

        # 3. Verify guest driver session and immediate redemption
        guest_me = self.client.get("/api/auth/me", headers={"Authorization": "Bearer guest_token"})
        assert guest_me.status_code == 200
        assert guest_me.json()["user"]["points_balance"] >= 1

        # 4. Verify Expo download portal endpoints
        dl_resp = self.client.get("/download")
        assert dl_resp.status_code == 200
        assert "Expo" in dl_resp.text

        expo_resp = self.client.get("/expo")
        assert expo_resp.status_code == 200
        assert "Expo" in expo_resp.text


class TestStatisticalAveragingAndSeparateUI:
    """Tests multi-pass anomaly statistical running averages and mobile UI routing."""

    @classmethod
    def setup_class(cls):
        from starlette.testclient import TestClient
        from server import app
        cls.client = TestClient(app)

    def test_multi_pass_statistical_averages(self):
        import database
        # Use dynamic coordinate to ensure isolation from persistent DB records
        base_lat = 19.1000 + (time.time() % 500) * 0.002
        base_lon = 78.1000 + (time.time() % 500) * 0.002
        # Hit 1
        anom1 = DetectedAnomaly(
            anomaly_type=AnomalyType.POTHOLE,
            severity=SeverityLevel.HIGH,
            confidence=0.80,
            location=GPSCoordinate(latitude=base_lat, longitude=base_lon),
            peak_vertical_g=1.60,
            vehicle_speed_kmh=40.0,
            peak_acoustic_db=80.0,
            description="First pass pothole hit"
        )
        rec1, is_new1 = database.insert_or_update_anomaly(anom1)
        assert is_new1 is True
        assert rec1["peak_vertical_g"] == 1.60

        # Hit 2 (within ~7m)
        anom2 = DetectedAnomaly(
            anomaly_type=AnomalyType.POTHOLE,
            severity=SeverityLevel.HIGH,
            confidence=0.85,
            location=GPSCoordinate(latitude=base_lat + 0.00005, longitude=base_lon + 0.00005),
            peak_vertical_g=2.00,
            vehicle_speed_kmh=50.0,
            peak_acoustic_db=90.0,
            description="Second pass hit"
        )
        rec2, is_new2 = database.insert_or_update_anomaly(anom2)
        assert is_new2 is False
        assert rec2["verified_count"] == 2
        # Average: (1.60 + 2.00) / 2 = 1.80
        assert round(rec2["peak_vertical_g"], 2) == 1.80
        # Average speed: (40.0 + 50.0) / 2 = 45.0
        assert round(rec2["vehicle_speed_kmh"], 1) == 45.0

    def test_mobile_ui_and_drivers_endpoint(self):
        # 1. Dedicated Mobile App Route (/mobile and /driver)
        mob_resp = self.client.get("/mobile")
        assert mob_resp.status_code == 200
        assert "NanoNavs Driver" in mob_resp.text

        driver_resp = self.client.get("/driver")
        assert driver_resp.status_code == 200
        assert "NanoNavs Driver" in driver_resp.text

        # 2. Dedicated Platform Console Routes (/console, /civic and /admin)
        civic_resp = self.client.get("/civic")
        assert civic_resp.status_code == 200
        assert "NanoNavs" in civic_resp.text and "Console" in civic_resp.text

        admin_resp = self.client.get("/admin")
        assert admin_resp.status_code == 200
        assert "NanoNavs" in admin_resp.text and "Console" in admin_resp.text

        # 3. Smart Vercel Device Separation Gateway on /
        # Mobile User-Agent -> routes to Driver Rig
        mob_ua = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148"
        smart_mob_resp = self.client.get("/", headers={"user-agent": mob_ua})
        assert smart_mob_resp.status_code == 200
        assert "NanoNavs Driver" in smart_mob_resp.text

        # Desktop User-Agent -> routes to Platform Console
        desk_ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36"
        smart_desk_resp = self.client.get("/", headers={"user-agent": desk_ua})
        assert smart_desk_resp.status_code == 200
        assert "NanoNavs" in smart_desk_resp.text and "Console" in smart_desk_resp.text

        # Explicit query parameter overrides
        forced_mob = self.client.get("/?view=mobile")
        assert forced_mob.status_code == 200
        assert "NanoNavs Driver" in forced_mob.text

        forced_desk = self.client.get("/?view=desktop", headers={"user-agent": mob_ua})
        assert forced_desk.status_code == 200
        assert "NanoNavs" in forced_desk.text and "Console" in forced_desk.text

        # 4. Active fleet drivers endpoint
        drivers_resp = self.client.get("/api/drivers")
        assert drivers_resp.status_code == 200
        assert "drivers" in drivers_resp.json()


class TestSlide13ConfidenceFormulaAndCalibratedRating:
    """Tests the exact Review 2 Slide 13 math formulation and calibrated road pointing score."""

    def test_hard_rejection_gates(self):
        detector = AnomalyDetector(enable_handling_guard=True, min_speed_kmh=10.0)
        
        # 1. Gate: vehicle speed < min_speed_kmh (stationary or walking)
        stationary_frame = SensorFrame(
            frame_id="f_stat",
            timestamp=100.0,
            gps=GPSCoordinate(latitude=12.97, longitude=77.59),
            accelerometer=AccelerometerReading(x=0.0, y=0.0, z=1.8, timestamp=100.0),
            vehicle_speed_kmh=4.0  # Fails min_speed_kmh (10 km/h)
        )
        detector.process_frame(stationary_frame)
        detector.process_frame(stationary_frame)
        res = detector.process_frame(stationary_frame)
        assert res is None  # Hard rejection gate G = 0

        # 2. Gate: Phone handling angular speed >= 2.5 rad/s
        detector.reset()
        from models import GyroscopeReading
        handling_frame = SensorFrame(
            frame_id="f_hand",
            timestamp=101.0,
            gps=GPSCoordinate(latitude=12.97, longitude=77.59),
            accelerometer=AccelerometerReading(x=0.0, y=0.0, z=1.9, timestamp=101.0),
            gyroscope=GyroscopeReading(x=1.8, y=1.8, z=0.5, timestamp=101.0), # angular_speed > 2.5 rad/s
            vehicle_speed_kmh=40.0
        )
        detector.process_frame(handling_frame)
        detector.process_frame(handling_frame)
        res2 = detector.process_frame(handling_frame)
        assert res2 is None  # G = 0, discarded

    def test_calibrated_road_score_never_collapses_on_typical_drives(self):
        """Verify rating does not unnaturally collapse below 10 for normal city roads."""
        gen = ReportGenerator()
        
        # Typical Bangalore road trip: 3 moderate bumps and 1 pothole over 6.5 km
        anomalies = [
            DetectedAnomaly(anomaly_type=AnomalyType.SPEED_BUMP, severity=SeverityLevel.MODERATE, confidence=0.75),
            DetectedAnomaly(anomaly_type=AnomalyType.SPEED_BUMP, severity=SeverityLevel.MODERATE, confidence=0.80),
            DetectedAnomaly(anomaly_type=AnomalyType.CRACK, severity=SeverityLevel.LOW, confidence=0.70),
            DetectedAnomaly(anomaly_type=AnomalyType.POTHOLE, severity=SeverityLevel.HIGH, confidence=0.82),
        ]
        report = gen.generate(anomalies, total_distance_km=6.5, total_frames=650)
        
        # Pavement condition index for this typical route should be realistic (60 to 85)
        # and MUST NOT drop below 10 or 30!
        assert report.road_quality_score >= 60.0
        assert report.road_quality_score <= 85.0


class TestTrafficSpeedGaitAndAntiAbuseRewards:
    """Tests crawling traffic detection (2-14 km/h), oscillating walk rejection, and anti-abuse rewards."""

    @classmethod
    def setup_class(cls):
        from starlette.testclient import TestClient
        from server import app
        cls.client = TestClient(app)

    def test_slow_traffic_crawl_detects_pothole_and_hump(self):
        detector = AnomalyDetector(min_confidence=0.35)
        # Stationary (< 2 km/h) must still reject shakes
        stat_frames = [
            SensorFrame(
                frame_id=f"ST-{i}",
                timestamp=3000.0 + i * 0.1,
                gps=GPSCoordinate(12.97, 77.59),
                accelerometer=AccelerometerReading(0.0, 0.0, 1.85 if i == 6 else 1.0, 3000.0 + i * 0.1),
                vehicle_speed_kmh=0.5,
            )
            for i in range(10)
        ]
        assert detector.process_batch(stat_frames) == []

        # Bumper-to-bumper traffic at 2.5 km/h hitting a deep isolated pothole after calm rolling
        detector.reset()
        crawl_frames = [
            SensorFrame(
                frame_id=f"TR-{i}",
                timestamp=3100.0 + i * 0.1,
                gps=GPSCoordinate(12.97, 77.59),
                accelerometer=AccelerometerReading(0.0, 0.0, 1.75 if i == 8 else 1.0, 3100.0 + i * 0.1),
                vehicle_speed_kmh=2.5,
            )
            for i in range(12)
        ]
        crawl_dets = detector.process_batch(crawl_frames)
        assert len(crawl_dets) >= 1
        assert crawl_dets[0].anomaly_type == AnomalyType.POTHOLE

        # Crawling traffic at 11 km/h crossing a sustained speed hump
        detector.reset()
        z_seq = [1.0, 1.0, 1.0, 1.0, 1.0, 1.12, 1.38, 1.56, 1.48, 1.18, 1.0]
        hump_crawl = [
            SensorFrame(
                frame_id=f"HC-{i}",
                timestamp=3200.0 + i * 0.1,
                gps=GPSCoordinate(12.97, 77.59),
                accelerometer=AccelerometerReading(0.0, 0.0, z, 3200.0 + i * 0.1),
                vehicle_speed_kmh=11.0,
            )
            for i, z in enumerate(z_seq)
        ]
        hump_dets = detector.process_batch(hump_crawl)
        assert len(hump_dets) >= 1
        assert hump_dets[0].anomaly_type == AnomalyType.SPEED_BUMP

    def test_oscillating_walk_gait_rejected_across_speeds(self):
        detector = AnomalyDetector(min_confidence=0.35)
        walk_z = [1.0, 1.25, 0.78, 1.28, 0.75, 1.24, 0.80, 1.26, 0.77, 1.25, 0.78, 1.24]
        for walk_speed in (4.5, 13.5):
            detector.reset()
            frames = [
                SensorFrame(
                    frame_id=f"WK-{walk_speed}-{i}",
                    timestamp=3300.0 + i * 0.1,
                    gps=GPSCoordinate(12.97, 77.59),
                    accelerometer=AccelerometerReading(0.0, 0.0, z, 3300.0 + i * 0.1),
                    vehicle_speed_kmh=walk_speed,
                )
                for i, z in enumerate(walk_z)
            ]
            # Continuous alternating oscillation must trigger walking gait rejection and emit 0 road hazards
            assert detector._is_pedestrian_gait(walk_speed) is False  # before feeding
            dets = detector.process_batch(frames)
            assert len(dets) == 0
            assert detector._is_pedestrian_gait(walk_speed) is True

    def test_no_points_for_instant_stop_or_manual_flag(self):
        uname = f"antiabuse_{os.getpid()}_{int(time.time() * 100) % 10000}"
        signup = self.client.post("/api/auth/signup", json={
            "username": uname,
            "email": f"{uname}@test.com",
            "password": "AntiAbuse@1",
            "full_name": "Zero Abuse Tester",
        })
        assert signup.status_code == 200
        tok = signup.json()["token"]
        headers = {"Authorization": f"Bearer {tok}"}
        assert signup.json()["user"]["points_balance"] == 5

        # 1. Start and immediately stop trip without moving -> 0 reward points
        t1 = f"ZERO-TRIP-{os.getpid()}"
        self.client.post("/api/trip/start", headers=headers, json={
            "trip_id": t1, "start_lat": 12.97, "start_lon": 77.59, "end_lat": 12.97, "end_lon": 77.59
        })
        end1 = self.client.post("/api/trip/end", headers=headers, json={
            "trip_id": t1, "distance_km": 0.0, "duration_sec": 3.0
        })
        assert end1.status_code == 200
        assert end1.json()["points_earned"] == 0
        assert end1.json()["reward_qualified"] is False

        # 2. Stationary frames + spoofed distance_km -> server verifies GPS displacement -> 0 points
        t2 = f"SPOOF-TRIP-{os.getpid()}"
        self.client.post("/api/trip/start", headers=headers, json={
            "trip_id": t2, "start_lat": 12.97, "start_lon": 77.59, "end_lat": 12.97, "end_lon": 77.59
        })
        for idx in range(6):
            self.client.post("/api/trip/frame", headers=headers, json={
                "trip_id": t2,
                "timestamp": 4000.0 + idx,
                "latitude": 12.97,
                "longitude": 77.59,
                "accel_x": 0.0,
                "accel_y": 0.0,
                "accel_z": 1.0,
                "speed_kmh": 0.0,
            })
        end2 = self.client.post("/api/trip/end", headers=headers, json={
            "trip_id": t2, "distance_km": 4.0, "duration_sec": 60.0
        })
        assert end2.status_code == 200
        assert end2.json()["points_earned"] == 0
        assert end2.json()["reward_qualified"] is False

        # 3. Manual "Mark/Flag Anomaly" keeps civic feature active but awards 0 points
        flag_res = self.client.post("/api/anomalies/report", headers=headers, json={
            "anomaly_type": "pothole",
            "severity": "moderate",
            "latitude": 12.98222 + ((int(time.time() * 100) % 40) * 0.001),
            "longitude": 77.61222,
            "description": "Manual mark without reward test",
        })
        assert flag_res.status_code == 200
        assert flag_res.json()["points_earned"] == 0
        assert flag_res.json()["anomaly"]["status"] == "auto_flagged"

        # Balance must remain strictly unchanged (5 welcome pts only)
        me_res = self.client.get("/api/auth/me", headers=headers)
        assert me_res.status_code == 200
        assert me_res.json()["user"]["points_balance"] == 5

        self.client.post(f"/api/anomalies/{flag_res.json()['anomaly']['anomaly_id']}/resolve")

    def test_bike_chatter_suppressed_and_damped_bus_detected(self):
        # 1. Bike ride with heavy engine/handlebar chatter (0.20g-0.38g) must NOT spam false detections,
        #    while a genuine pothole impact (0.90g) on the same bike still triggers.
        bike_det = AnomalyDetector(min_confidence=0.35, min_cooldown_sec=2.0)
        chatter_pattern = [1.22, 0.76, 1.34, 0.72, 1.28, 0.74, 1.36, 0.78]
        bike_frames = [
            SensorFrame(
                frame_id=f"BK-{i}",
                timestamp=5000.0 + i * 0.25,
                gps=GPSCoordinate(12.97, 77.59),
                accelerometer=AccelerometerReading(0.05, -0.04, chatter_pattern[i % len(chatter_pattern)], 5000.0 + i * 0.25),
                vehicle_speed_kmh=45.0,
            )
            for i in range(24)
        ]
        chatter_dets = bike_det.process_batch(bike_frames)
        assert len(chatter_dets) == 0

        real_bike_pothole = SensorFrame(
            frame_id="BK-POT",
            timestamp=5006.5,
            gps=GPSCoordinate(12.97, 77.59),
            accelerometer=AccelerometerReading(0.0, 0.0, 1.92, 5006.5),
            vehicle_speed_kmh=45.0,
        )
        bike_pot_det = bike_det.process_frame(real_bike_pothole)
        assert bike_pot_det is not None
        assert bike_pot_det.anomaly_type == AnomalyType.POTHOLE

        # 2. Heavily damped bus (0.09g-0.12g diesel idle baseline) encountering damped 0.40g pothole & 0.36g hump
        bus_det = AnomalyDetector(min_confidence=0.35, min_cooldown_sec=2.0)
        bus_calm = [
            SensorFrame(
                frame_id=f"BS-{i}",
                timestamp=6000.0 + i * 0.1,
                gps=GPSCoordinate(12.97, 77.59),
                accelerometer=AccelerometerReading(0.0, 0.0, 1.0 + (0.09 if i % 2 == 0 else -0.09), 6000.0 + i * 0.1),
                vehicle_speed_kmh=35.0,
            )
            for i in range(20)
        ]
        assert bus_det.process_batch(bus_calm) == []

        # Damped bus pothole at 0.41g raw peak
        bus_pot_seq = [1.41, 1.15, 0.88, 1.02]
        bus_pot_dets = bus_det.process_batch([
            SensorFrame(
                frame_id=f"BS-P-{i}",
                timestamp=6005.0 + i * 0.1,
                gps=GPSCoordinate(12.97, 77.59),
                accelerometer=AccelerometerReading(0.0, 0.0, z, 6005.0 + i * 0.1),
                vehicle_speed_kmh=35.0,
            )
            for i, z in enumerate(bus_pot_seq)
        ])
        assert len(bus_pot_dets) >= 1
        assert bus_pot_dets[0].anomaly_type == AnomalyType.POTHOLE

    def test_download_portal_has_apk_and_expo_native_scheme(self):
        status_resp = self.client.get("/api/mobile/apk-status")
        assert status_resp.status_code == 200
        sdata = status_resp.json()
        assert "download_url" in sdata
        assert "github_releases_url" in sdata

        dl_page = self.client.get("/download").text
        assert "exp://" in dl_page
        assert "/download/apk" in dl_page




