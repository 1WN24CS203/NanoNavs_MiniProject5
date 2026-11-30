"""
NanoNavs Road Intelligence — Universal Database Module

Provides thread-safe SQLite persistence for:
- Crowdsourced road anomalies worldwide (potholes, speed bumps, cracks, depressions, debris)
- Trip history with road quality scores and Gemini AI incident summaries
- Real-time deduplication and crowd verification (merging duplicate reports within 20m)
"""

import hashlib
import json
import math
import os
import secrets
import sqlite3
import time
import uuid
from datetime import datetime, timedelta
from typing import Dict, List, Optional, Tuple

from models import AnomalyType, DetectedAnomaly, GPSCoordinate, IncidentReport, SeverityLevel

if os.environ.get("VERCEL") or os.environ.get("AWS_LAMBDA_FUNCTION_NAME"):
    DB_PATH = "/tmp/nanonavs.db"
else:
    DB_PATH = os.path.join(os.path.dirname(__file__), "nanonavs.db")

# ── Dual Database Backend: MongoDB + SQL (SQLite) ───────────────────────────
# Load environment variables from .env or ,env (current dir and parent dirs)
try:
    from dotenv import load_dotenv
    for candidate_dir in [os.path.dirname(__file__), os.path.dirname(os.path.dirname(__file__)), os.getcwd()]:
        for candidate_file in [".env", ",env"]:
            env_path = os.path.join(candidate_dir, candidate_file)
            if os.path.isfile(env_path):
                load_dotenv(env_path, override=False)
except Exception:
    pass

def _resolve_mongodb_uri() -> Optional[str]:
    uri = os.environ.get("MONGODB_URI") or os.environ.get("MONGO_URL")
    if uri:
        return uri
    # Check direct file reading of ,env or .env if os.environ doesn't have it
    for candidate_dir in [os.path.dirname(__file__), os.path.dirname(os.path.dirname(__file__)), os.getcwd()]:
        for candidate_file in [".env", ",env"]:
            env_path = os.path.join(candidate_dir, candidate_file)
            if os.path.isfile(env_path):
                try:
                    with open(env_path, "r", encoding="utf-8") as f:
                        for line in f:
                            line = line.strip()
                            if line.startswith("MONGODB_URI=") or line.startswith("MONGO_URL="):
                                val = line.split("=", 1)[1].strip().strip('"').strip("'")
                                if val:
                                    os.environ["MONGODB_URI"] = val
                                    return val
                except Exception:
                    pass
    return None

MONGODB_URI = _resolve_mongodb_uri()

_mongo_client = None
_mongo_db = None

def get_mongo_db():
    global _mongo_client, _mongo_db, MONGODB_URI
    if not MONGODB_URI:
        MONGODB_URI = _resolve_mongodb_uri()
    if _mongo_db is None and MONGODB_URI:
        try:
            import pymongo
            _mongo_client = pymongo.MongoClient(MONGODB_URI, serverSelectionTimeoutMS=4000)
            _mongo_client.admin.command('ping')
            try:
                _mongo_db = _mongo_client.get_default_database()
            except Exception:
                _mongo_db = _mongo_client["nanonavs"]
            if _mongo_db is None or _mongo_db.name in ("admin", "test", ""):
                _mongo_db = _mongo_client["nanonavs"]
        except Exception as e:
            print(f"[NanoNavs DB] MongoDB connection error: {e}. Falling back to SQL/SQLite.")
            _mongo_db = None
    return _mongo_db

def get_db_engine() -> str:
    """Returns the currently active database engine name."""
    if get_mongo_db() is not None:
        return "MongoDB"
    return "SQL (SQLite)"

def get_db_status() -> dict:
    """Status metadata for server health and inspector."""
    mdb = get_mongo_db()
    if mdb is not None:
        return {
            "engine": "MongoDB",
            "type": "nosql",
            "connected": True,
            "database": mdb.name
        }
    return {
        "engine": "SQL (SQLite)",
        "type": "sql",
        "connected": True,
        "database": os.path.basename(DB_PATH)
    }

def get_db_connection() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    """Initialize database tables and seed baseline anomalies if empty."""
    conn = get_db_connection()
    cursor = conn.cursor()

    cursor.execute("""
    CREATE TABLE IF NOT EXISTS users (
        user_id TEXT PRIMARY KEY,
        username TEXT UNIQUE NOT NULL,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        salt TEXT NOT NULL,
        full_name TEXT NOT NULL,
        role TEXT DEFAULT 'driver',
        points_balance INTEGER DEFAULT 5,
        km_driven REAL DEFAULT 0.0,
        anomalies_reported INTEGER DEFAULT 0,
        created_at TEXT NOT NULL
    );
    """)

    cursor.execute("""
    CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        created_at REAL NOT NULL,
        expires_at REAL NOT NULL,
        FOREIGN KEY(user_id) REFERENCES users(user_id)
    );
    """)

    cursor.execute("""
    CREATE TABLE IF NOT EXISTS coupons (
        coupon_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        brand TEXT NOT NULL,
        category TEXT NOT NULL,
        points_cost INTEGER NOT NULL,
        discount_val TEXT NOT NULL,
        description TEXT NOT NULL,
        icon TEXT NOT NULL,
        expiry_days INTEGER DEFAULT 30
    );
    """)

    cursor.execute("""
    CREATE TABLE IF NOT EXISTS user_coupons (
        redemption_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        coupon_id TEXT NOT NULL,
        promo_code TEXT UNIQUE NOT NULL,
        status TEXT DEFAULT 'ACTIVE',
        redeemed_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        FOREIGN KEY(user_id) REFERENCES users(user_id),
        FOREIGN KEY(coupon_id) REFERENCES coupons(coupon_id)
    );
    """)

    cursor.execute("""
    CREATE TABLE IF NOT EXISTS anomalies (
        anomaly_id TEXT PRIMARY KEY,
        anomaly_type TEXT NOT NULL,
        severity TEXT NOT NULL,
        confidence REAL NOT NULL,
        latitude REAL NOT NULL,
        longitude REAL NOT NULL,
        altitude_m REAL DEFAULT 0,
        peak_vertical_g REAL DEFAULT 0,
        peak_acoustic_db REAL DEFAULT 0,
        vehicle_speed_kmh REAL DEFAULT 0,
        timestamp REAL NOT NULL,
        description TEXT,
        address TEXT,
        city TEXT,
        verified_count INTEGER DEFAULT 1,
        status TEXT DEFAULT 'confirmed',
        trip_id TEXT,
        created_at TEXT NOT NULL
    );
    """)

    cursor.execute("""
    CREATE TABLE IF NOT EXISTS trips (
        trip_id TEXT PRIMARY KEY,
        user_id TEXT,
        route_name TEXT,
        start_lat REAL,
        start_lon REAL,
        end_lat REAL,
        end_lon REAL,
        distance_km REAL,
        duration_sec REAL,
        frames_count INTEGER,
        anomaly_count INTEGER,
        road_quality_score REAL,
        summary TEXT,
        ai_narrative TEXT,
        created_at TEXT NOT NULL
    );
    """)

    cursor.execute("""
    CREATE TABLE IF NOT EXISTS complaints (
        complaint_id TEXT PRIMARY KEY,
        anomaly_id TEXT,
        ticket_number TEXT UNIQUE NOT NULL,
        priority TEXT NOT NULL,
        defect_type TEXT NOT NULL,
        latitude REAL NOT NULL,
        longitude REAL NOT NULL,
        address TEXT,
        city TEXT,
        department TEXT DEFAULT 'Operations / Infrastructure',
        description TEXT,
        ai_narrative TEXT,
        status TEXT DEFAULT 'Submitted',
        created_at TEXT NOT NULL
    );
    """)

    cursor.execute("CREATE INDEX IF NOT EXISTS idx_anomaly_coords ON anomalies(latitude, longitude);")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_anomaly_type ON anomalies(anomaly_type);")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_anomaly_status ON anomalies(status);")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_complaint_status ON complaints(status);")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token);")

    conn.commit()

    # Seed if users table is empty
    cursor.execute("SELECT COUNT(*) as count FROM users;")
    user_count = cursor.fetchone()["count"]
    if user_count == 0:
        seed_baseline_users(cursor)
        conn.commit()

    # Seed if coupons table is empty
    cursor.execute("SELECT COUNT(*) as count FROM coupons;")
    coupon_count = cursor.fetchone()["count"]
    if coupon_count == 0:
        seed_baseline_coupons(cursor)
        conn.commit()

    # Enforce single-digit reward costs across coupons
    cursor.execute("UPDATE coupons SET points_cost = 5 WHERE coupon_id = 'CUP-FUEL-100' AND points_cost > 9;")
    cursor.execute("UPDATE coupons SET points_cost = 3 WHERE coupon_id = 'CUP-FASTAG-50' AND points_cost > 9;")
    cursor.execute("UPDATE coupons SET points_cost = 2 WHERE coupon_id = 'CUP-COFFEE-50' AND points_cost > 9;")
    cursor.execute("UPDATE coupons SET points_cost = 7 WHERE coupon_id = 'CUP-WASH-200' AND points_cost > 9;")
    cursor.execute("UPDATE coupons SET points_cost = 3 WHERE coupon_id = 'CUP-TYRE-FREE' AND points_cost > 9;")
    cursor.execute("UPDATE users SET points_balance = 0 WHERE username = 'admin';")
    conn.commit()

    # Note: Baseline test anomalies and complaints are deliberately NOT auto-seeded,
    # ensuring the platform remains clean and authentic for real vehicle telemetry.

    conn.close()


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Distance in meters between two lat/lon coordinates."""
    r = 6371000.0
    dlat = math.radians(lat2 - lat1)
    dlon = math.radians(lon2 - lon1)
    a = (
        math.sin(dlat / 2) ** 2
        + math.cos(math.radians(lat1))
        * math.cos(math.radians(lat2))
        * math.sin(dlon / 2) ** 2
    )
    c = 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))
    return r * c


def wipe_all_test_data() -> dict:
    """Wipes all simulated, test, and demo data from both SQLite and MongoDB, leaving a fresh clean slate."""
    # 1. SQLite cleanup
    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("DELETE FROM anomalies;")
    cursor.execute("DELETE FROM complaints;")
    cursor.execute("DELETE FROM trips;")
    cursor.execute("DELETE FROM user_coupons;")
    cursor.execute("DELETE FROM users WHERE username != 'admin';")
    cursor.execute("UPDATE users SET points_balance = 0, km_driven = 0.0, anomalies_reported = 0 WHERE username = 'admin';")
    conn.commit()
    conn.close()

    # 2. MongoDB cleanup
    mdb = get_mongo_db()
    if mdb is not None:
        try:
            mdb.anomalies.delete_many({})
            mdb.complaints.delete_many({})
            mdb.trips.delete_many({})
            mdb.user_coupons.delete_many({})
            mdb.users.delete_many({"username": {"$ne": "admin"}})
            mdb.users.update_one({"username": "admin"}, {"$set": {"points_balance": 0, "km_driven": 0.0, "anomalies_reported": 0}})
        except Exception as e:
            print(f"[NanoNavs DB] MongoDB wipe error: {e}")

    return {
        "status": "success",
        "message": "All test anomalies, complaints, trips, and demo accounts successfully wiped. Ready for fresh live road telemetry.",
        "anomalies_count": 0,
        "trips_count": 0
    }


def insert_or_update_anomaly(
    anomaly: DetectedAnomaly,
    trip_id: str = "",
    address: str = "",
    city: str = "",
) -> Tuple[dict, bool]:
    """
    Inserts a detected anomaly into the universal database or increments verification
    count if an existing anomaly of the same type is within 25 meters (crowdsourced verification).

    Returns:
        (anomaly_dict, is_new_entry)
    """
    conn = get_db_connection()
    cursor = conn.cursor()

    lat = anomaly.location.latitude if anomaly.location else 0.0
    lon = anomaly.location.longitude if anomaly.location else 0.0

    # Search nearby anomalies within approx 0.0005 deg (~50m bounding box)
    bbox = 0.0005
    cursor.execute(
        """
        SELECT * FROM anomalies
        WHERE latitude BETWEEN ? AND ?
          AND longitude BETWEEN ? AND ?
          AND anomaly_type = ?
          AND status != 'resolved'
        """,
        (lat - bbox, lat + bbox, lon - bbox, lon + bbox, anomaly.anomaly_type.value),
    )
    nearby = cursor.fetchall()

    for row in nearby:
        dist = haversine_m(lat, lon, row["latitude"], row["longitude"])
        if dist <= 25.0:  # Within 25 meters: crowd-verified match!
            new_count = row["verified_count"] + 1
            prev_n = row["verified_count"]

            # Multi-pass statistical running averages to confirm anomaly:
            avg_peak_g = round(((row["peak_vertical_g"] * prev_n) + anomaly.peak_vertical_g) / new_count, 3)
            new_speed = anomaly.vehicle_speed_kmh or 0.0
            avg_speed = round(((row["vehicle_speed_kmh"] * prev_n) + new_speed) / new_count, 1)
            new_acoustic = anomaly.peak_acoustic_db or 0.0
            avg_acoustic = round(((row["peak_acoustic_db"] * prev_n) + new_acoustic) / new_count, 1)
            avg_lat = round(((row["latitude"] * prev_n) + lat) / new_count, 6)
            avg_lon = round(((row["longitude"] * prev_n) + lon) / new_count, 6)

            # Mathematical confirmation: multiple independent passes verify the defect
            new_status = 'verified'
            new_conf = min(0.99, round(0.60 + 0.12 * min(new_count, 3), 2))

            cursor.execute(
                """
                UPDATE anomalies
                SET verified_count = ?, confidence = ?, peak_vertical_g = ?,
                    vehicle_speed_kmh = ?, peak_acoustic_db = ?,
                    latitude = ?, longitude = ?, status = ?
                WHERE anomaly_id = ?
                """,
                (new_count, new_conf, avg_peak_g, avg_speed, avg_acoustic, avg_lat, avg_lon, new_status, row["anomaly_id"]),
            )
            conn.commit()
            updated_row = dict(row)
            updated_row["verified_count"] = new_count
            updated_row["confidence"] = new_conf
            updated_row["peak_vertical_g"] = avg_peak_g
            updated_row["vehicle_speed_kmh"] = avg_speed
            updated_row["peak_acoustic_db"] = avg_acoustic
            updated_row["latitude"] = avg_lat
            updated_row["longitude"] = avg_lon
            updated_row["status"] = new_status
            conn.close()
            return updated_row, False

    # Insert brand new anomaly
    now_str = datetime.now().isoformat()
    cursor.execute(
        """
        INSERT INTO anomalies (
            anomaly_id, anomaly_type, severity, confidence,
            latitude, longitude, altitude_m, peak_vertical_g,
            peak_acoustic_db, vehicle_speed_kmh, timestamp,
            description, address, city, verified_count, status,
            trip_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            anomaly.anomaly_id,
            anomaly.anomaly_type.value,
            anomaly.severity.value,
            anomaly.confidence,
            lat,
            lon,
            anomaly.location.altitude_m if anomaly.location else 0.0,
            anomaly.peak_vertical_g,
            anomaly.peak_acoustic_db,
            anomaly.vehicle_speed_kmh,
            anomaly.timestamp or time.time(),
            anomaly.description,
            address or anomaly.address or "Road surface",
            city or "Bengaluru",
            anomaly.verified_count or 1,
            anomaly.status or "confirmed",
            trip_id,
            now_str,
        ),
    )
    conn.commit()

    cursor.execute("SELECT * FROM anomalies WHERE anomaly_id = ?", (anomaly.anomaly_id,))
    new_record = dict(cursor.fetchone())
    conn.close()
    return new_record, True


def verify_anomaly(anomaly_id: str) -> Optional[dict]:
    """Manually or sensor upvote an anomaly as verified by another user."""
    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute(
        "UPDATE anomalies SET verified_count = verified_count + 1, status = 'verified' WHERE anomaly_id = ?",
        (anomaly_id,),
    )
    conn.commit()
    cursor.execute("SELECT * FROM anomalies WHERE anomaly_id = ?", (anomaly_id,))
    row = cursor.fetchone()
    conn.close()
    return dict(row) if row else None


def resolve_anomaly(anomaly_id: str) -> Optional[dict]:
    """Mark an anomaly as repaired/resolved."""
    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute(
        "UPDATE anomalies SET status = 'resolved' WHERE anomaly_id = ?",
        (anomaly_id,),
    )
    conn.commit()
    cursor.execute("SELECT * FROM anomalies WHERE anomaly_id = ?", (anomaly_id,))
    row = cursor.fetchone()
    conn.close()
    return dict(row) if row else None


def get_all_anomalies(
    min_lat: Optional[float] = None,
    max_lat: Optional[float] = None,
    min_lon: Optional[float] = None,
    max_lon: Optional[float] = None,
    anomaly_type: Optional[str] = None,
    severity: Optional[str] = None,
    status: Optional[str] = None,
    limit: int = 1000,
) -> List[dict]:
    """Retrieve anomalies with optional bounding box and attribute filtering."""
    conn = get_db_connection()
    cursor = conn.cursor()

    query = "SELECT * FROM anomalies WHERE 1=1"
    params = []

    if min_lat is not None and max_lat is not None:
        query += " AND latitude BETWEEN ? AND ?"
        params.extend([min_lat, max_lat])

    if min_lon is not None and max_lon is not None:
        query += " AND longitude BETWEEN ? AND ?"
        params.extend([min_lon, max_lon])

    if anomaly_type and anomaly_type != "all":
        query += " AND anomaly_type = ?"
        params.append(anomaly_type)

    if severity and severity != "all":
        query += " AND severity = ?"
        params.append(severity)

    if status and status != "all":
        query += " AND status = ?"
        params.append(status)

    query += " ORDER BY timestamp DESC LIMIT ?"
    params.append(limit)

    cursor.execute(query, tuple(params))
    rows = [dict(r) for r in cursor.fetchall()]
    conn.close()
    return rows


def save_trip(
    trip_id: str,
    user_id: str,
    route_name: str,
    start_lat: float,
    start_lon: float,
    end_lat: float,
    end_lon: float,
    distance_km: float,
    duration_sec: float,
    frames_count: int,
    anomaly_count: int,
    road_quality_score: float,
    summary: str,
    ai_narrative: str = "",
) -> dict:
    """Save completed trip record to database."""
    conn = get_db_connection()
    cursor = conn.cursor()
    now_str = datetime.now().isoformat()

    cursor.execute(
        """
        INSERT OR REPLACE INTO trips (
            trip_id, user_id, route_name, start_lat, start_lon,
            end_lat, end_lon, distance_km, duration_sec, frames_count,
            anomaly_count, road_quality_score, summary, ai_narrative, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            trip_id,
            user_id,
            route_name,
            start_lat,
            start_lon,
            end_lat,
            end_lon,
            round(distance_km, 2),
            round(duration_sec, 1),
            frames_count,
            anomaly_count,
            round(road_quality_score, 1),
            summary,
            ai_narrative,
            now_str,
        ),
    )
    conn.commit()
    cursor.execute("SELECT * FROM trips WHERE trip_id = ?", (trip_id,))
    row = dict(cursor.fetchone())
    conn.close()
    return row


def get_all_trips(limit: int = 50) -> List[dict]:
    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("SELECT * FROM trips ORDER BY created_at DESC LIMIT ?", (limit,))
    rows = [dict(r) for r in cursor.fetchall()]
    conn.close()
    return rows


def get_trip(trip_id: str) -> Optional[dict]:
    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("SELECT * FROM trips WHERE trip_id = ?", (trip_id,))
    row = cursor.fetchone()
    conn.close()
    return dict(row) if row else None


# ── Action Tickets & Resolution Queue Module (Server-Side) ──────────────────

def create_complaint_from_anomaly(
    anomaly_id: str,
    priority: Optional[str] = None,
    department: str = "Operations / Infrastructure Maintenance",
    custom_narrative: str = "",
) -> Optional[dict]:
    """
    Server-side generation of an action ticket for road maintenance.
    Converts raw anomaly detections into actionable work orders.
    """
    mdb = get_mongo_db()
    if mdb is not None:
        anom = mdb.anomalies.find_one({"anomaly_id": anomaly_id}, {"_id": 0})
        if not anom:
            return None
        existing = mdb.complaints.find_one({"anomaly_id": anomaly_id}, {"_id": 0})
        if existing:
            return existing

        complaint_id = f"TICK-{anom['anomaly_id']}"
        now_year = datetime.now().year
        ticket_number = f"ACT-RD-{now_year}-{anom['anomaly_id']}"

        if not priority:
            if anom["severity"] == "critical":
                priority = "P1 - Immediate Hazard"
            elif anom["severity"] == "high":
                priority = "P2 - High Priority"
            else:
                priority = "P3 - Routine Maintenance"

        narrative = custom_narrative or (
            f"Action ticket: {anom['anomaly_type'].upper()} detected on {anom.get('address') or 'road segment'}. "
            f"Recorded peak vertical impact: {anom['peak_vertical_g']:.2f}g at {anom['vehicle_speed_kmh']:.0f} km/h. "
            f"Verified by {anom.get('verified_count', 1)} passes. Dispatched for surface repair."
        )
        ticket_doc = {
            "complaint_id": complaint_id,
            "anomaly_id": anom["anomaly_id"],
            "ticket_number": ticket_number,
            "priority": priority,
            "defect_type": anom["anomaly_type"],
            "latitude": anom["latitude"],
            "longitude": anom["longitude"],
            "address": anom.get("address") or "Road Surface",
            "city": anom.get("city") or "Bengaluru",
            "department": department,
            "description": anom.get("description") or f"{anom['anomaly_type']} surface defect",
            "ai_narrative": narrative,
            "status": "Submitted",
            "created_at": datetime.now().isoformat()
        }
        mdb.complaints.insert_one(dict(ticket_doc))
        ticket_doc.pop("_id", None)
        return ticket_doc

    conn = get_db_connection()
    cursor = conn.cursor()

    cursor.execute("SELECT * FROM anomalies WHERE anomaly_id = ?", (anomaly_id,))
    anom = cursor.fetchone()
    if not anom:
        conn.close()
        return None

    cursor.execute("SELECT * FROM complaints WHERE anomaly_id = ?", (anomaly_id,))
    existing = cursor.fetchone()
    if existing:
        conn.close()
        return dict(existing)

    complaint_id = f"TICK-{anom['anomaly_id']}"
    now_year = datetime.now().year
    ticket_number = f"ACT-RD-{now_year}-{anom['anomaly_id']}"

    # Priority mapping
    if not priority:
        if anom["severity"] == "critical":
            priority = "P1 - Immediate Hazard"
        elif anom["severity"] == "high":
            priority = "P2 - High Priority"
        else:
            priority = "P3 - Routine Maintenance"

    narrative = custom_narrative or (
        f"Action ticket: {anom['anomaly_type'].upper()} detected on {anom['address'] or 'road segment'}. "
        f"Recorded peak vertical impact: {anom['peak_vertical_g']:.2f}g at {anom['vehicle_speed_kmh']:.0f} km/h. "
        f"Verified by {anom['verified_count']} independent vehicles. Dispatched for surface repair."
    )

    now_str = datetime.now().isoformat()
    cursor.execute(
        """
        INSERT INTO complaints (
            complaint_id, anomaly_id, ticket_number, priority, defect_type,
            latitude, longitude, address, city, department, description,
            ai_narrative, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Submitted', ?)
        """,
        (
            complaint_id,
            anom["anomaly_id"],
            ticket_number,
            priority,
            anom["anomaly_type"],
            anom["latitude"],
            anom["longitude"],
            anom["address"] or "Road Surface",
            anom["city"] or "Bengaluru",
            department,
            anom["description"] or f"{anom['anomaly_type']} surface defect",
            narrative,
            now_str,
        ),
    )
    conn.commit()

    cursor.execute("SELECT * FROM complaints WHERE complaint_id = ?", (complaint_id,))
    record = dict(cursor.fetchone())
    conn.close()
    return record


def get_all_complaints(status: Optional[str] = None, limit: int = 100) -> List[dict]:
    conn = get_db_connection()
    cursor = conn.cursor()
    query = "SELECT * FROM complaints"
    params = []
    if status and status != "all":
        query += " WHERE status = ?"
        params.append(status)
    query += " ORDER BY created_at DESC LIMIT ?"
    params.append(limit)
    cursor.execute(query, tuple(params))
    rows = [dict(r) for r in cursor.fetchall()]
    conn.close()
    return rows


def update_complaint_status(complaint_id: str, new_status: str) -> Optional[dict]:
    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("UPDATE complaints SET status = ? WHERE complaint_id = ?", (new_status, complaint_id))
    conn.commit()
    cursor.execute("SELECT * FROM complaints WHERE complaint_id = ?", (complaint_id,))
    row = cursor.fetchone()
    conn.close()
    return dict(row) if row else None


def get_stats() -> dict:
    """Calculates universal dashboard stats."""
    conn = get_db_connection()
    cursor = conn.cursor()

    cursor.execute("SELECT COUNT(*) as total FROM anomalies;")
    total_anomalies = cursor.fetchone()["total"]

    cursor.execute("SELECT COUNT(*) as total, SUM(distance_km) as km, AVG(road_quality_score) as avg_score FROM trips;")
    trip_row = cursor.fetchone()
    total_trips = trip_row["total"] or 0
    total_km = trip_row["km"] or 0.0
    avg_score = trip_row["avg_score"] or 82.5

    cursor.execute("SELECT severity, COUNT(*) as count FROM anomalies GROUP BY severity;")
    severity_counts = {r["severity"]: r["count"] for r in cursor.fetchall()}

    cursor.execute("SELECT anomaly_type, COUNT(*) as count FROM anomalies GROUP BY anomaly_type;")
    type_counts = {r["anomaly_type"]: r["count"] for r in cursor.fetchall()}

    conn.close()

    return {
        "total_anomalies": total_anomalies,
        "total_trips": total_trips,
        "total_km_scanned": round(total_km, 1),
        "average_road_quality": round(avg_score, 1),
        "severity_distribution": severity_counts,
        "type_distribution": type_counts,
    }


def seed_baseline_anomalies(cursor: sqlite3.Cursor):
    """Seed initial realistic anomalies in Bengaluru and major world road corridors."""
    now = time.time()
    now_str = datetime.now().isoformat()

    sample_anomalies = [
        # Bengaluru hotspots
        ("ANM-BLR-001", "pothole", "critical", 0.94, 12.9178, 77.6235, 910.0, 1.85, 92.0, 42.0, "Deep crater pothole near Silk Board Junction (Hosur Rd)", "Silk Board Junction, Outer Ring Road", "Bengaluru", 14),
        ("ANM-BLR-002", "speed_bump", "moderate", 0.88, 12.9234, 77.6310, 915.0, 1.45, 68.0, 32.0, "Unmarked speed bump near HSR Sector 2 entrance", "14th Main Rd, HSR Layout", "Bengaluru", 9),
        ("ANM-BLR-003", "pothole", "high", 0.91, 12.9348, 77.6189, 922.0, 1.62, 88.0, 38.0, "Edge pothole on 80ft Road Koramangala near 4th Block", "80 Feet Rd, Koramangala 4th Block", "Bengaluru", 11),
        ("ANM-BLR-004", "crack", "low", 0.72, 12.8452, 77.6712, 905.0, 1.22, 62.0, 55.0, "Longitudinal surface crack across flyover ramp", "Electronic City Phase 1 Elevated Tollway", "Bengaluru", 4),
        ("ANM-BLR-005", "surface_depression", "moderate", 0.82, 12.9567, 77.7011, 918.0, 1.38, 66.0, 35.0, "Asphalt depression near Marathahalli Bridge bus bay", "HAL Old Airport Rd, Marathahalli", "Bengaluru", 7),
        ("ANM-BLR-006", "pothole", "critical", 0.96, 12.9412, 77.5658, 930.0, 1.92, 94.0, 36.0, "Large jagged pothole near BMS College of Engineering (Bull Temple Rd)", "Bull Temple Rd, Basavanagudi", "Bengaluru", 23),
        ("ANM-BLR-007", "speed_bump", "moderate", 0.85, 12.9388, 77.5699, 928.0, 1.40, 70.0, 28.0, "Pedestrian speed table near Gandhi Bazaar main circle", "Gandhi Bazaar Main Rd, Basavanagudi", "Bengaluru", 8),
        ("ANM-BLR-008", "debris", "moderate", 0.79, 13.0372, 77.5965, 912.0, 1.32, 78.0, 60.0, "Construction gravel spill on shoulder of Bellary Road", "Bellary Rd, Hebbal Flyover approach", "Bengaluru", 5),
        ("ANM-BLR-009", "pothole", "high", 0.89, 12.9782, 77.6405, 918.0, 1.58, 85.0, 40.0, "Sunken sewer manhole pothole on 100ft Road", "100 Feet Rd, Indiranagar", "Bengaluru", 12),
        ("ANM-BLR-010", "crack", "moderate", 0.76, 13.1950, 77.7050, 920.0, 1.28, 64.0, 75.0, "Expansion joint crack on highway lane 2", "NH-44 Airport Expressway, Devanahalli", "Bengaluru", 6),

        # Mumbai
        ("ANM-MUM-001", "pothole", "critical", 0.95, 19.0760, 72.8777, 14.0, 1.88, 91.0, 45.0, "Water-filled monsoon pothole on Western Express Highway", "WEH, Bandra East", "Mumbai", 18),
        ("ANM-MUM-002", "speed_bump", "moderate", 0.84, 19.1136, 72.8697, 18.0, 1.42, 69.0, 30.0, "Rumble strips before JVLR flyover", "Jogeshwari-Vikhroli Link Rd", "Mumbai", 7),

        # Delhi NCR
        ("ANM-DEL-001", "pothole", "high", 0.89, 28.6139, 77.2090, 215.0, 1.64, 87.0, 50.0, "Asphalt erosion crater on Ring Road near Ashram", "Ring Road, Ashram Chowk", "New Delhi", 15),

        # New York
        ("ANM-NYC-001", "pothole", "critical", 0.93, 40.7128, -74.0060, 10.0, 1.82, 89.0, 40.0, "Winter freeze-thaw pothole near Broadway & Fulton St", "Broadway, Lower Manhattan", "New York", 16),

        # London
        ("ANM-LON-001", "surface_depression", "moderate", 0.83, 51.5074, -0.1278, 22.0, 1.35, 65.0, 32.0, "Bus lane surface rutting near Waterloo Bridge", "Waterloo Bridge S Approach", "London", 9),

        # Tokyo
        ("ANM-TYO-001", "crack", "low", 0.74, 35.6762, 139.6503, 40.0, 1.18, 60.0, 50.0, "Minor seismic hairline crack on Shuto Expressway", "Shuto Expressway Route 3", "Tokyo", 4),
    ]

    for item in sample_anomalies:
        cursor.execute(
            """
            INSERT OR IGNORE INTO anomalies (
                anomaly_id, anomaly_type, severity, confidence,
                latitude, longitude, altitude_m, peak_vertical_g,
                peak_acoustic_db, vehicle_speed_kmh, description,
                address, city, verified_count, status, timestamp, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?)
            """,
            (
                item[0], item[1], item[2], item[3], item[4], item[5],
                item[6], item[7], item[8], item[9], item[10], item[11],
                item[12], item[13], now - (14 - item[13]) * 3600, now_str,
            ),
        )


def seed_baseline_complaints(cursor: sqlite3.Cursor):
    """Seed sample action tickets for immediate display."""
    now_str = datetime.now().isoformat()
    samples = [
        (
            "TICK-2026-001",
            "ANM-BLR-001",
            "ACT-RD-2026-104",
            "critical",
            "pothole",
            12.9178,
            77.6235,
            "Silk Board Junction, Outer Ring Road",
            "Bengaluru",
            "Road Infrastructure Maintenance (South Corridor)",
            "High impact pothole (1.85g) causing severe vehicular deceleration and damage risk.",
            "Verified by 14 crowdsourced sensor passes. Surface repair ticket dispatched.",
            "In Progress",
            now_str,
        ),
        (
            "TICK-2026-002",
            "ANM-BLR-006",
            "ACT-RD-2026-105",
            "critical",
            "pothole",
            12.9412,
            77.5658,
            "Bull Temple Rd, Basavanagudi",
            "Bengaluru",
            "Road Operations Division",
            "Deep jagged pothole (1.92g) near front entrance.",
            "Multiple telemetry passes logged. High priority repair order dispatched.",
            "Submitted",
            now_str,
        ),
        (
            "TICK-2026-003",
            "ANM-BLR-002",
            "ACT-RD-2026-098",
            "moderate",
            "speed_bump",
            12.9234,
            77.6310,
            "14th Main Rd, HSR Layout",
            "Bengaluru",
            "Traffic Engineering & Safety",
            "Unmarked speed table lacking retro-reflective white thermoplastic striping.",
            "Nighttime visibility hazard. Work order dispatched for paint marking.",
            "Resolved",
            now_str,
        ),
    ]

    for c in samples:
        cursor.execute(
            """
            INSERT OR IGNORE INTO complaints (
                complaint_id, anomaly_id, ticket_number, priority,
                defect_type, latitude, longitude, address, city,
                department, description, ai_narrative, status, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            c,
        )


# ── User Authentication & Security ──────────────────────────────────────────

def hash_password(password: str, salt: Optional[str] = None) -> Tuple[str, str]:
    """Generates a secure salted PBKDF2-HMAC-SHA256 password hash."""
    if not salt:
        salt = secrets.token_hex(16)
    pw_hash = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 100000).hex()
    return pw_hash, salt


def create_user(
    username: str,
    email: str,
    password: str,
    full_name: str,
    role: str = "driver",
) -> Tuple[Optional[dict], Optional[str]]:
    """Creates a new user with salted credentials and 100 welcome reward points."""
    conn = get_db_connection()
    cursor = conn.cursor()

    username = username.strip().lower()
    email = email.strip().lower()

    cursor.execute("SELECT * FROM users WHERE username = ? OR email = ?", (username, email))
    if cursor.fetchone():
        conn.close()
        return None, "Username or email is already registered."

    user_id = f"USR-{uuid.uuid4().hex[:10].upper()}"
    pw_hash, salt = hash_password(password)
    now_str = datetime.now().isoformat()
    welcome_points = 5

    cursor.execute(
        """
        INSERT INTO users (
            user_id, username, email, password_hash, salt,
            full_name, role, points_balance, km_driven,
            anomalies_reported, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0.0, 0, ?)
        """,
        (user_id, username, email, pw_hash, salt, full_name, role, welcome_points, now_str),
    )
    conn.commit()

    cursor.execute("SELECT user_id, username, email, full_name, role, points_balance, km_driven, anomalies_reported, created_at FROM users WHERE user_id = ?", (user_id,))
    user = dict(cursor.fetchone())
    conn.close()
    return user, None


def authenticate_user(username_or_email: str, password: str) -> Optional[dict]:
    """Validates user credentials and returns safe user profile dict."""
    conn = get_db_connection()
    cursor = conn.cursor()

    target = username_or_email.strip().lower()
    cursor.execute("SELECT * FROM users WHERE username = ? OR email = ?", (target, target))
    row = cursor.fetchone()
    if not row:
        conn.close()
        return None

    pw_hash, _ = hash_password(password, salt=row["salt"])
    if pw_hash != row["password_hash"]:
        conn.close()
        return None

    user = {
        "user_id": row["user_id"],
        "username": row["username"],
        "email": row["email"],
        "full_name": row["full_name"],
        "role": row["role"],
        "points_balance": row["points_balance"],
        "km_driven": row["km_driven"],
        "anomalies_reported": row["anomalies_reported"],
        "created_at": row["created_at"],
    }
    conn.close()
    return user


def create_session(user_id: str, days: int = 30) -> str:
    """Generates an authenticated session token for the user."""
    conn = get_db_connection()
    cursor = conn.cursor()

    token = secrets.token_hex(32)
    now = time.time()
    expires_at = now + (days * 86400)

    cursor.execute(
        "INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
        (token, user_id, now, expires_at),
    )
    conn.commit()
    conn.close()
    return token


def get_user_by_token(token: str) -> Optional[dict]:
    """Retrieves authenticated user profile given an active session token."""
    if not token:
        return None
    conn = get_db_connection()
    cursor = conn.cursor()

    if token in ("guest_token", "guest"):
        now_str = datetime.now().isoformat()
        cursor.execute(
            """
            INSERT OR IGNORE INTO users (
                user_id, username, email, password_hash, salt,
                full_name, role, points_balance, km_driven, anomalies_reported, created_at
            ) VALUES ('guest_driver', 'guest', 'guest@nanonavs.com', 'none', 'none',
                      'Guest Driver', 'driver', 5, 0.0, 0, ?)
            """,
            (now_str,)
        )
        conn.commit()
        cursor.execute(
            "SELECT user_id, username, email, full_name, role, points_balance, km_driven, anomalies_reported, created_at FROM users WHERE user_id = 'guest_driver'"
        )
        row = cursor.fetchone()
        conn.close()
        return dict(row) if row else None

    now = time.time()
    cursor.execute("SELECT * FROM sessions WHERE token = ? AND expires_at > ?", (token, now))
    session = cursor.fetchone()
    if not session:
        conn.close()
        return None

    cursor.execute("SELECT user_id, username, email, full_name, role, points_balance, km_driven, anomalies_reported, created_at FROM users WHERE user_id = ?", (session["user_id"],))
    row = cursor.fetchone()
    conn.close()
    return dict(row) if row else None


def delete_session(token: str):
    """Logs out user by destroying the session token."""
    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("DELETE FROM sessions WHERE token = ?", (token,))
    conn.commit()
    conn.close()


def get_user_by_id(user_id: str) -> Optional[dict]:
    """Retrieves user profile by ID."""
    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("SELECT user_id, username, email, full_name, role, points_balance, km_driven, anomalies_reported, created_at FROM users WHERE user_id = ?", (user_id,))
    row = cursor.fetchone()
    conn.close()
    return dict(row) if row else None


# ── Rewards & Coupon Marketplace ─────────────────────────────────────────────

def get_all_coupons() -> List[dict]:
    """Returns list of all available coupons in the marketplace."""
    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("SELECT * FROM coupons ORDER BY points_cost ASC")
    rows = [dict(r) for r in cursor.fetchall()]
    conn.close()
    return rows


def redeem_coupon(user_id: str, coupon_id: str) -> Tuple[Optional[dict], Optional[str]]:
    """
    Redeems a coupon using user's accumulated NanoPoints.
    Deducts points and generates a unique promo code.
    """
    conn = get_db_connection()
    cursor = conn.cursor()

    # Get user
    cursor.execute("SELECT points_balance FROM users WHERE user_id = ?", (user_id,))
    user_row = cursor.fetchone()
    if not user_row:
        if user_id == "guest_driver":
            now_str = datetime.now().isoformat()
            cursor.execute(
                """
                INSERT OR IGNORE INTO users (
                    user_id, username, email, password_hash, salt,
                    full_name, role, points_balance, km_driven, anomalies_reported, created_at
                ) VALUES ('guest_driver', 'guest', 'guest@nanonavs.com', 'none', 'none',
                          'Guest Driver', 'driver', 5, 0.0, 0, ?)
                """,
                (now_str,)
            )
            conn.commit()
            cursor.execute("SELECT points_balance FROM users WHERE user_id = ?", (user_id,))
            user_row = cursor.fetchone()
        else:
            conn.close()
            return None, "User not found."

    # Get coupon
    cursor.execute("SELECT * FROM coupons WHERE coupon_id = ?", (coupon_id,))
    coupon = cursor.fetchone()
    if not coupon:
        conn.close()
        return None, "Coupon not found."

    cost = coupon["points_cost"]
    current_pts = user_row["points_balance"]
    if current_pts < cost:
        conn.close()
        return None, f"Insufficient points. You need {cost} pts, but have {current_pts} pts."

    # Deduct points
    new_balance = current_pts - cost
    cursor.execute("UPDATE users SET points_balance = ? WHERE user_id = ?", (new_balance, user_id))

    # Generate redemption code
    redemption_id = f"RDM-{uuid.uuid4().hex[:10].upper()}"
    code_suffix = secrets.token_hex(3).upper()
    prefix = coupon["title"][:4].upper().replace("₹", "").replace(" ", "")
    promo_code = f"NANONAV-{prefix}-{code_suffix}"
    now_str = datetime.now().isoformat()
    expiry_str = datetime.fromtimestamp(time.time() + (coupon["expiry_days"] * 86400)).isoformat()

    cursor.execute(
        """
        INSERT INTO user_coupons (
            redemption_id, user_id, coupon_id, promo_code,
            status, redeemed_at, expires_at
        ) VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?)
        """,
        (redemption_id, user_id, coupon_id, promo_code, now_str, expiry_str),
    )
    conn.commit()

    redeemed = {
        "redemption_id": redemption_id,
        "coupon_id": coupon_id,
        "title": coupon["title"],
        "brand": coupon["brand"],
        "discount_val": coupon["discount_val"],
        "promo_code": promo_code,
        "status": "ACTIVE",
        "redeemed_at": now_str,
        "expires_at": expiry_str,
        "points_cost": cost,
        "new_points_balance": new_balance,
    }
    conn.close()
    return redeemed, None


def get_user_coupons(user_id: str) -> List[dict]:
    """Returns list of coupons redeemed by a specific user with promo codes."""
    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute(
        """
        SELECT uc.redemption_id, uc.promo_code, uc.status, uc.redeemed_at, uc.expires_at,
               c.coupon_id, c.title, c.brand, c.category, c.discount_val, c.description, c.icon
        FROM user_coupons uc
        JOIN coupons c ON uc.coupon_id = c.coupon_id
        WHERE uc.user_id = ?
        ORDER BY uc.redeemed_at DESC
        """,
        (user_id,),
    )
    rows = [dict(r) for r in cursor.fetchall()]
    conn.close()
    return rows


def award_user_points(user_id: str, points: int, reason: str = "") -> int:
    """Awards driver reward points for telemetry contribution or driving."""
    if not user_id or points <= 0:
        return 0
    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("SELECT points_balance FROM users WHERE user_id = ?", (user_id,))
    row = cursor.fetchone()
    if not row:
        if user_id == "guest_driver":
            now_str = datetime.now().isoformat()
            new_bal = 5 + points
            cursor.execute(
                """
                INSERT OR IGNORE INTO users (
                    user_id, username, email, password_hash, salt,
                    full_name, role, points_balance, km_driven, anomalies_reported, created_at
                ) VALUES ('guest_driver', 'guest', 'guest@nanonavs.com', 'none', 'none',
                          'Guest Driver', 'driver', ?, 0.0, 0, ?)
                """,
                (new_bal, now_str),
            )
            conn.commit()
            conn.close()
            return new_bal
        conn.close()
        return 0

    new_bal = row["points_balance"] + points
    cursor.execute("UPDATE users SET points_balance = ? WHERE user_id = ?", (new_bal, user_id))
    conn.commit()
    conn.close()
    return new_bal


# ── Baseline Seeding ─────────────────────────────────────────────────────────

def seed_baseline_users(cursor: sqlite3.Cursor):
    """Seed initial administrator and sample driver accounts."""
    now_str = datetime.now().isoformat()
    # 1. Admin
    admin_pw, admin_salt = hash_password("admin123")
    cursor.execute(
        """
        INSERT OR IGNORE INTO users (
            user_id, username, email, password_hash, salt,
            full_name, role, points_balance, km_driven, anomalies_reported, created_at
        ) VALUES ('USR-ADMIN-01', 'admin', 'admin@nanonavs.internal', ?, ?, 'Server Platform Admin', 'admin', 9, 120.0, 14, ?)
        """,
        (admin_pw, admin_salt, now_str),
    )

    # 2. Driver
    driver_pw, driver_salt = hash_password("driver123")
    cursor.execute(
        """
        INSERT OR IGNORE INTO users (
            user_id, username, email, password_hash, salt,
            full_name, role, points_balance, km_driven, anomalies_reported, created_at
        ) VALUES ('USR-DRIVER-01', 'driver1', 'driver@nanonavs.com', ?, ?, 'Rahul Sharma', 'driver', 5, 48.2, 7, ?)
        """,
        (driver_pw, driver_salt, now_str),
    )


def seed_baseline_coupons(cursor: sqlite3.Cursor):
    """Seed rewards marketplace coupons with single-digit point values."""
    sample_coupons = [
        (
            "CUP-FUEL-100",
            "₹100 Fuel Cashback Voucher",
            "HPCL / Indian Oil",
            "Fuel",
            5,
            "₹100 OFF",
            "Valid on petrol or diesel purchase of ₹500 or more at participating fuel pumps.",
            "fuel",
            30,
        ),
        (
            "CUP-FASTAG-50",
            "₹50 FASTag Toll Credit",
            "NHAI / PayTM FASTag",
            "Toll",
            3,
            "₹50 FREE",
            "Instant top-up to your linked vehicle FASTag RFID pass for highway tolling.",
            "navigation-2",
            60,
        ),
        (
            "CUP-COFFEE-50",
            "50% Off Highway Brew",
            "Third Wave Coffee / CCD",
            "Food",
            2,
            "50% OFF",
            "Enjoy 50% discount on any espresso or cold brew at participating drive-thrus.",
            "coffee",
            45,
        ),
        (
            "CUP-WASH-200",
            "₹200 Off Express Vehicle Spa",
            "SpeedWash Auto Hub",
            "Service",
            7,
            "₹200 OFF",
            "Complete exterior pressure wash, high-density snow foam rinse, and tyre gloss.",
            "sparkles",
            30,
        ),
        (
            "CUP-TYRE-FREE",
            "Free Tyre Alignment & Nitrogen",
            "Apollo / MRF Tyres",
            "Service",
            3,
            "FREE SERVICE",
            "Full 4-wheel laser alignment check and nitrogen tire inflation voucher.",
            "disc",
            60,
        ),
    ]

    for c in sample_coupons:
        cursor.execute(
            """
            INSERT OR IGNORE INTO coupons (
                coupon_id, title, brand, category, points_cost,
                discount_val, description, icon, expiry_days
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            c,
        )


# Run initialization on import
init_db()
