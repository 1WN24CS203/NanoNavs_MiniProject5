"""
NanoNavs Road Intelligence — Universal Database Module

Provides thread-safe MongoDB (Atlas/Local) + SQLite persistence for:
- Crowdsourced road anomalies worldwide (potholes, speed bumps, cracks, depressions, debris)
- Real-time active fleet driver locations & telemetry calibration
- Trip history with road quality scores and Gemini AI incident summaries
- User accounts, sessions, loyalty coupons, and real-time user calibration
- Real-time deduplication and crowd verification (merging duplicate reports within 25m)
"""

import hashlib
import math
import os
import secrets
import sqlite3
import time
import uuid
from datetime import datetime
from typing import Dict, List, Optional, Tuple

from models import AnomalyType, DetectedAnomaly, GPSCoordinate, IncidentReport, SeverityLevel

if os.environ.get("VERCEL") or os.environ.get("AWS_LAMBDA_FUNCTION_NAME"):
    DB_PATH = "/tmp/nanonavs.db"
else:
    DB_PATH = os.path.join(os.path.dirname(__file__), "nanonavs.db")

# ── Dual Database Backend: MongoDB + SQL (SQLite) ───────────────────────────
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
_mongo_seeded = False
_mongo_last_attempt = 0.0


def _ensure_mongo_seeded(mdb):
    global _mongo_seeded
    if _mongo_seeded or mdb is None:
        return
    try:
        if mdb.users.count_documents({}) == 0:
            now_str = datetime.now().isoformat()
            admin_pw, admin_salt = hash_password("admin123")
            driver_pw, driver_salt = hash_password("driver123")
            mdb.users.insert_many([
                {
                    "user_id": "USR-ADMIN-01",
                    "username": "admin",
                    "email": "admin@nanonavs.internal",
                    "password_hash": admin_pw,
                    "salt": admin_salt,
                    "full_name": "Server Platform Admin",
                    "role": "admin",
                    "points_balance": 9,
                    "km_driven": 120.0,
                    "anomalies_reported": 14,
                    "last_latitude": None,
                    "last_longitude": None,
                    "last_seen_at": time.time(),
                    "created_at": now_str,
                },
                {
                    "user_id": "USR-DRIVER-01",
                    "username": "driver1",
                    "email": "driver@nanonavs.com",
                    "password_hash": driver_pw,
                    "salt": driver_salt,
                    "full_name": "Rahul Sharma",
                    "role": "driver",
                    "points_balance": 5,
                    "km_driven": 48.2,
                    "anomalies_reported": 7,
                    "last_latitude": None,
                    "last_longitude": None,
                    "last_seen_at": time.time(),
                    "created_at": now_str,
                },
            ])
        if mdb.coupons.count_documents({}) == 0:
            mdb.coupons.insert_many([
                {"coupon_id": "CUP-FUEL-100", "title": "₹100 Fuel Cashback Voucher", "brand": "HPCL / Indian Oil", "category": "Fuel", "points_cost": 5, "discount_val": "₹100 OFF", "description": "Valid on petrol or diesel purchase of ₹500 or more at participating fuel pumps.", "icon": "fuel", "expiry_days": 30},
                {"coupon_id": "CUP-FASTAG-50", "title": "₹50 FASTag Toll Credit", "brand": "NHAI / PayTM FASTag", "category": "Toll", "points_cost": 3, "discount_val": "₹50 FREE", "description": "Instant top-up to your linked vehicle FASTag RFID pass for highway tolling.", "icon": "navigation-2", "expiry_days": 60},
                {"coupon_id": "CUP-COFFEE-50", "title": "50% Off Highway Brew", "brand": "Third Wave Coffee / CCD", "category": "Food", "points_cost": 2, "discount_val": "50% OFF", "description": "Enjoy 50% discount on any espresso or cold brew at participating drive-thrus.", "icon": "coffee", "expiry_days": 45},
                {"coupon_id": "CUP-WASH-200", "title": "₹200 Off Express Vehicle Spa", "brand": "SpeedWash Auto Hub", "category": "Service", "points_cost": 7, "discount_val": "₹200 OFF", "description": "Complete exterior pressure wash, high-density snow foam rinse, and tyre gloss.", "icon": "sparkles", "expiry_days": 30},
                {"coupon_id": "CUP-TYRE-FREE", "title": "Free Tyre Alignment & Nitrogen", "brand": "Apollo / MRF Tyres", "category": "Service", "points_cost": 3, "discount_val": "FREE SERVICE", "description": "Full 4-wheel laser alignment check and nitrogen tire inflation voucher.", "icon": "disc", "expiry_days": 60},
            ])
        mdb.anomalies.create_index([("latitude", 1), ("longitude", 1)])
        mdb.anomalies.create_index([("timestamp", -1)])
        mdb.anomalies.create_index([("updated_at", -1)])
        mdb.sessions.create_index([("token", 1)], unique=True)
        mdb.active_drivers.create_index([("user_id", 1)], unique=True)
        _mongo_seeded = True
    except Exception as e:
        print(f"[NanoNavs DB] MongoDB seed warning: {e}")


def get_mongo_db():
    global _mongo_client, _mongo_db, MONGODB_URI, _mongo_last_attempt
    if not MONGODB_URI:
        MONGODB_URI = _resolve_mongodb_uri()
    if _mongo_db is None and MONGODB_URI:
        now = time.time()
        # Avoid hammering unreachable MongoDB on every single request (retry every 30s)
        if _mongo_last_attempt and (now - _mongo_last_attempt) < 30.0:
            return None
        _mongo_last_attempt = now
        try:
            import pymongo
            _mongo_client = pymongo.MongoClient(MONGODB_URI, serverSelectionTimeoutMS=3000)
            _mongo_client.admin.command("ping")
            try:
                _mongo_db = _mongo_client.get_default_database()
            except Exception:
                _mongo_db = _mongo_client["nanonavs"]
            if _mongo_db is None or _mongo_db.name in ("admin", "test", ""):
                _mongo_db = _mongo_client["nanonavs"]
            _ensure_mongo_seeded(_mongo_db)
        except Exception as e:
            print(f"[NanoNavs DB] MongoDB connection error: {e}. Using SQL/SQLite.")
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
            "database": mdb.name,
        }
    return {
        "engine": "SQL (SQLite)",
        "type": "sql",
        "connected": True,
        "database": os.path.basename(DB_PATH),
    }


def get_db_connection() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, timeout=10.0)
    conn.row_factory = sqlite3.Row
    return conn


def _safe_add_column(cursor: sqlite3.Cursor, table: str, column: str, definition: str):
    cursor.execute(f"PRAGMA table_info({table});")
    cols = {row["name"] for row in cursor.fetchall()}
    if column not in cols:
        cursor.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition};")


def init_db():
    """Initialize database tables and seed baseline users/coupons if empty."""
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
        last_latitude REAL,
        last_longitude REAL,
        last_seen_at REAL,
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
        updated_at REAL DEFAULT 0,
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

    cursor.execute("""
    CREATE TABLE IF NOT EXISTS active_drivers (
        user_id TEXT PRIMARY KEY,
        name TEXT,
        latitude REAL NOT NULL,
        longitude REAL NOT NULL,
        speed_kmh REAL DEFAULT 0.0,
        heading REAL DEFAULT 0.0,
        trip_id TEXT,
        updated_at REAL NOT NULL
    );
    """)

    # Safe migrations for pre-existing local SQLite databases
    _safe_add_column(cursor, "anomalies", "updated_at", "REAL DEFAULT 0")
    _safe_add_column(cursor, "users", "last_latitude", "REAL")
    _safe_add_column(cursor, "users", "last_longitude", "REAL")
    _safe_add_column(cursor, "users", "last_seen_at", "REAL")

    cursor.execute("UPDATE anomalies SET updated_at = timestamp WHERE updated_at IS NULL OR updated_at = 0;")

    cursor.execute("CREATE INDEX IF NOT EXISTS idx_anomaly_coords ON anomalies(latitude, longitude);")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_anomaly_type ON anomalies(anomaly_type);")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_anomaly_status ON anomalies(status);")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_anomaly_updated ON anomalies(updated_at);")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_complaint_status ON complaints(status);")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token);")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_active_drivers_updated ON active_drivers(updated_at);")

    conn.commit()

    cursor.execute("SELECT COUNT(*) as count FROM users;")
    if cursor.fetchone()["count"] == 0:
        seed_baseline_users(cursor)
        conn.commit()

    cursor.execute("SELECT COUNT(*) as count FROM coupons;")
    if cursor.fetchone()["count"] == 0:
        seed_baseline_coupons(cursor)
        conn.commit()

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


def _safe_user_dict(doc: Optional[dict]) -> Optional[dict]:
    if not doc:
        return None
    return {
        "user_id": doc["user_id"],
        "username": doc["username"],
        "email": doc.get("email", ""),
        "full_name": doc.get("full_name", doc["username"]),
        "role": doc.get("role", "driver"),
        "points_balance": int(doc.get("points_balance", 0) or 0),
        "km_driven": round(float(doc.get("km_driven", 0.0) or 0.0), 2),
        "anomalies_reported": int(doc.get("anomalies_reported", 0) or 0),
        "last_latitude": doc.get("last_latitude"),
        "last_longitude": doc.get("last_longitude"),
        "last_seen_at": doc.get("last_seen_at"),
        "created_at": doc.get("created_at", ""),
    }


def wipe_all_test_data() -> dict:
    """Wipes all simulated, test, and demo data from both SQLite and MongoDB, leaving a fresh clean slate."""
    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("DELETE FROM anomalies;")
    cursor.execute("DELETE FROM complaints;")
    cursor.execute("DELETE FROM trips;")
    cursor.execute("DELETE FROM user_coupons;")
    cursor.execute("DELETE FROM active_drivers;")
    cursor.execute("DELETE FROM users WHERE username != 'admin';")
    cursor.execute("UPDATE users SET points_balance = 0, km_driven = 0.0, anomalies_reported = 0 WHERE username = 'admin';")
    conn.commit()
    conn.close()

    mdb = get_mongo_db()
    if mdb is not None:
        try:
            mdb.anomalies.delete_many({})
            mdb.complaints.delete_many({})
            mdb.trips.delete_many({})
            mdb.user_coupons.delete_many({})
            mdb.active_drivers.delete_many({})
            mdb.users.delete_many({"username": {"$ne": "admin"}})
            mdb.users.update_one({"username": "admin"}, {"$set": {"points_balance": 0, "km_driven": 0.0, "anomalies_reported": 0}})
        except Exception as e:
            print(f"[NanoNavs DB] MongoDB wipe error: {e}")

    return {
        "status": "success",
        "message": "All test anomalies, complaints, trips, and demo accounts successfully wiped. Ready for fresh live road telemetry.",
        "anomalies_count": 0,
        "trips_count": 0,
    }


# ── Real-Time Active Fleet Drivers ──────────────────────────────────────────

def upsert_active_driver(
    user_id: str,
    latitude: float,
    longitude: float,
    speed_kmh: float = 0.0,
    heading: float = 0.0,
    name: Optional[str] = None,
    trip_id: Optional[str] = None,
) -> dict:
    """Persist and return a live mobile driver's real-time location."""
    now = time.time()
    driver_name = name or (f"Driver {user_id[:6]}" if user_id else "Mobile Driver")
    doc = {
        "user_id": user_id,
        "name": driver_name,
        "latitude": float(latitude),
        "longitude": float(longitude),
        "speed_kmh": round(float(speed_kmh or 0.0), 1),
        "heading": round(float(heading or 0.0), 1),
        "trip_id": trip_id or "",
        "updated_at": now,
    }

    mdb = get_mongo_db()
    if mdb is not None:
        try:
            mdb.active_drivers.update_one({"user_id": user_id}, {"$set": doc}, upsert=True)
            return doc
        except Exception as e:
            print(f"[NanoNavs DB] MongoDB upsert_active_driver error: {e}")

    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute(
        """
        INSERT INTO active_drivers (user_id, name, latitude, longitude, speed_kmh, heading, trip_id, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
            name = excluded.name,
            latitude = excluded.latitude,
            longitude = excluded.longitude,
            speed_kmh = excluded.speed_kmh,
            heading = excluded.heading,
            trip_id = excluded.trip_id,
            updated_at = excluded.updated_at
        """,
        (user_id, driver_name, doc["latitude"], doc["longitude"], doc["speed_kmh"], doc["heading"], doc["trip_id"], now),
    )
    conn.commit()
    conn.close()
    return doc


def remove_active_driver(user_id: str):
    mdb = get_mongo_db()
    if mdb is not None:
        try:
            mdb.active_drivers.delete_one({"user_id": user_id})
            return
        except Exception:
            pass

    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("DELETE FROM active_drivers WHERE user_id = ?", (user_id,))
    conn.commit()
    conn.close()


def get_active_drivers(max_age_sec: float = 120.0) -> List[dict]:
    """Return active drivers seen within max_age_sec."""
    cutoff = time.time() - max_age_sec

    mdb = get_mongo_db()
    if mdb is not None:
        try:
            rows = list(mdb.active_drivers.find({"updated_at": {"$gte": cutoff}}, {"_id": 0}).sort("updated_at", -1))
            return rows
        except Exception:
            pass

    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("SELECT * FROM active_drivers WHERE updated_at >= ? ORDER BY updated_at DESC", (cutoff,))
    rows = [dict(r) for r in cursor.fetchall()]
    conn.close()
    return rows


# ── Crowdsourced Anomalies (MongoDB + SQLite) ────────────────────────────────

def insert_or_update_anomaly(
    anomaly: DetectedAnomaly,
    trip_id: str = "",
    address: str = "",
    city: str = "",
) -> Tuple[dict, bool]:
    """
    Inserts a detected anomaly into the universal database or increments verification
    count if an existing anomaly of the same type is within 25 meters (crowdsourced verification).
    """
    lat = anomaly.location.latitude if anomaly.location else 0.0
    lon = anomaly.location.longitude if anomaly.location else 0.0
    now_ts = time.time()
    bbox = 0.0005

    mdb = get_mongo_db()
    if mdb is not None:
        try:
            existing_same = mdb.anomalies.find_one({"anomaly_id": anomaly.anomaly_id}, {"_id": 0})
            if existing_same:
                return existing_same, False

            nearby = list(mdb.anomalies.find({
                "latitude": {"$gte": lat - bbox, "$lte": lat + bbox},
                "longitude": {"$gte": lon - bbox, "$lte": lon + bbox},
                "anomaly_type": anomaly.anomaly_type.value,
                "status": {"$ne": "resolved"},
            }, {"_id": 0}))

            for row in nearby:
                dist = haversine_m(lat, lon, row["latitude"], row["longitude"])
                if dist <= 25.0:
                    prev_n = row.get("verified_count", 1)
                    new_count = prev_n + 1
                    avg_peak_g = round(((row.get("peak_vertical_g", 0.0) * prev_n) + anomaly.peak_vertical_g) / new_count, 3)
                    avg_speed = round(((row.get("vehicle_speed_kmh", 0.0) * prev_n) + (anomaly.vehicle_speed_kmh or 0.0)) / new_count, 1)
                    avg_acoustic = round(((row.get("peak_acoustic_db", 0.0) * prev_n) + (anomaly.peak_acoustic_db or 0.0)) / new_count, 1)
                    avg_lat = round(((row["latitude"] * prev_n) + lat) / new_count, 6)
                    avg_lon = round(((row["longitude"] * prev_n) + lon) / new_count, 6)
                    new_conf = min(0.99, round(0.60 + 0.12 * min(new_count, 3), 2))

                    updates = {
                        "verified_count": new_count,
                        "confidence": new_conf,
                        "peak_vertical_g": avg_peak_g,
                        "vehicle_speed_kmh": avg_speed,
                        "peak_acoustic_db": avg_acoustic,
                        "latitude": avg_lat,
                        "longitude": avg_lon,
                        "status": "verified",
                        "updated_at": now_ts,
                    }
                    mdb.anomalies.update_one({"anomaly_id": row["anomaly_id"]}, {"$set": updates})
                    row.update(updates)
                    return row, False

            doc = {
                "anomaly_id": anomaly.anomaly_id,
                "anomaly_type": anomaly.anomaly_type.value,
                "severity": anomaly.severity.value,
                "confidence": anomaly.confidence,
                "latitude": lat,
                "longitude": lon,
                "altitude_m": anomaly.location.altitude_m if anomaly.location else 0.0,
                "peak_vertical_g": anomaly.peak_vertical_g,
                "peak_acoustic_db": anomaly.peak_acoustic_db,
                "vehicle_speed_kmh": anomaly.vehicle_speed_kmh,
                "timestamp": anomaly.timestamp or now_ts,
                "updated_at": now_ts,
                "description": anomaly.description,
                "address": address or anomaly.address or "Road surface",
                "city": city or "Bengaluru",
                "verified_count": anomaly.verified_count or 1,
                "status": anomaly.status or "confirmed",
                "trip_id": trip_id,
                "created_at": datetime.now().isoformat(),
            }
            mdb.anomalies.insert_one(dict(doc))
            doc.pop("_id", None)
            return doc, True
        except Exception as e:
            print(f"[NanoNavs DB] MongoDB anomaly write error: {e}")

    conn = get_db_connection()
    cursor = conn.cursor()

    cursor.execute("SELECT * FROM anomalies WHERE anomaly_id = ?", (anomaly.anomaly_id,))
    existing_same = cursor.fetchone()
    if existing_same:
        res = dict(existing_same)
        conn.close()
        return res, False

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
        if dist <= 25.0:
            new_count = row["verified_count"] + 1
            prev_n = row["verified_count"]

            avg_peak_g = round(((row["peak_vertical_g"] * prev_n) + anomaly.peak_vertical_g) / new_count, 3)
            new_speed = anomaly.vehicle_speed_kmh or 0.0
            avg_speed = round(((row["vehicle_speed_kmh"] * prev_n) + new_speed) / new_count, 1)
            new_acoustic = anomaly.peak_acoustic_db or 0.0
            avg_acoustic = round(((row["peak_acoustic_db"] * prev_n) + new_acoustic) / new_count, 1)
            avg_lat = round(((row["latitude"] * prev_n) + lat) / new_count, 6)
            avg_lon = round(((row["longitude"] * prev_n) + lon) / new_count, 6)

            new_status = "verified"
            new_conf = min(0.99, round(0.60 + 0.12 * min(new_count, 3), 2))

            cursor.execute(
                """
                UPDATE anomalies
                SET verified_count = ?, confidence = ?, peak_vertical_g = ?,
                    vehicle_speed_kmh = ?, peak_acoustic_db = ?,
                    latitude = ?, longitude = ?, status = ?, updated_at = ?
                WHERE anomaly_id = ?
                """,
                (new_count, new_conf, avg_peak_g, avg_speed, avg_acoustic, avg_lat, avg_lon, new_status, now_ts, row["anomaly_id"]),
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
            updated_row["updated_at"] = now_ts
            conn.close()
            return updated_row, False

    now_str = datetime.now().isoformat()
    ev_ts = anomaly.timestamp or now_ts
    cursor.execute(
        """
        INSERT INTO anomalies (
            anomaly_id, anomaly_type, severity, confidence,
            latitude, longitude, altitude_m, peak_vertical_g,
            peak_acoustic_db, vehicle_speed_kmh, timestamp, updated_at,
            description, address, city, verified_count, status,
            trip_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
            ev_ts,
            now_ts,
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
    now_ts = time.time()
    mdb = get_mongo_db()
    if mdb is not None:
        try:
            doc = mdb.anomalies.find_one_and_update(
                {"anomaly_id": anomaly_id},
                {"$inc": {"verified_count": 1}, "$set": {"status": "verified", "updated_at": now_ts}},
                projection={"_id": 0},
                return_document=True,
            )
            if doc:
                return doc
        except Exception:
            pass

    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute(
        "UPDATE anomalies SET verified_count = verified_count + 1, status = 'verified', updated_at = ? WHERE anomaly_id = ?",
        (now_ts, anomaly_id),
    )
    conn.commit()
    cursor.execute("SELECT * FROM anomalies WHERE anomaly_id = ?", (anomaly_id,))
    row = cursor.fetchone()
    conn.close()
    return dict(row) if row else None


def resolve_anomaly(anomaly_id: str) -> Optional[dict]:
    """Mark an anomaly and its linked action tickets as repaired/resolved across DB backends."""
    now_ts = time.time()
    mongo_doc = None
    mdb = get_mongo_db()
    if mdb is not None:
        try:
            mongo_doc = mdb.anomalies.find_one_and_update(
                {"anomaly_id": anomaly_id},
                {"$set": {"status": "resolved", "updated_at": now_ts}},
                projection={"_id": 0},
                return_document=True,
            )
            mdb.complaints.update_many(
                {"anomaly_id": anomaly_id},
                {"$set": {"status": "Resolved"}},
            )
        except Exception:
            pass

    sqlite_doc = None
    try:
        conn = get_db_connection()
        cursor = conn.cursor()
        cursor.execute(
            "UPDATE anomalies SET status = 'resolved', updated_at = ? WHERE anomaly_id = ?",
            (now_ts, anomaly_id),
        )
        cursor.execute(
            "UPDATE complaints SET status = 'Resolved' WHERE anomaly_id = ?",
            (anomaly_id,),
        )
        conn.commit()
        cursor.execute("SELECT * FROM anomalies WHERE anomaly_id = ?", (anomaly_id,))
        row = cursor.fetchone()
        sqlite_doc = dict(row) if row else None
        conn.close()
    except Exception:
        pass

    return mongo_doc or sqlite_doc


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
    mdb = get_mongo_db()
    if mdb is not None:
        try:
            filt: dict = {}
            if min_lat is not None and max_lat is not None:
                filt["latitude"] = {"$gte": min_lat, "$lte": max_lat}
            if min_lon is not None and max_lon is not None:
                filt["longitude"] = {"$gte": min_lon, "$lte": max_lon}
            if anomaly_type and anomaly_type != "all":
                filt["anomaly_type"] = anomaly_type
            if severity and severity != "all":
                filt["severity"] = severity
            if status == "active":
                filt["status"] = {"$ne": "resolved"}
            elif status and status != "all":
                filt["status"] = status
            return list(mdb.anomalies.find(filt, {"_id": 0}).sort("timestamp", -1).limit(limit))
        except Exception as e:
            print(f"[NanoNavs DB] MongoDB get_all_anomalies error: {e}")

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

    if status == "active":
        query += " AND status != 'resolved'"
    elif status and status != "all":
        query += " AND status = ?"
        params.append(status)

    query += " ORDER BY timestamp DESC LIMIT ?"
    params.append(limit)

    cursor.execute(query, tuple(params))
    rows = [dict(r) for r in cursor.fetchall()]
    conn.close()
    return rows


def get_anomalies_since(since: float, limit: int = 500) -> List[dict]:
    """Return anomalies created or updated strictly after `since` (unix seconds)."""
    mdb = get_mongo_db()
    if mdb is not None:
        try:
            filt = {"$or": [{"updated_at": {"$gt": since}}, {"timestamp": {"$gt": since}}]}
            return list(mdb.anomalies.find(filt, {"_id": 0}).sort("updated_at", -1).limit(limit))
        except Exception:
            pass

    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute(
        "SELECT * FROM anomalies WHERE updated_at > ? OR timestamp > ? ORDER BY updated_at DESC LIMIT ?",
        (since, since, limit),
    )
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
    now_str = datetime.now().isoformat()
    doc = {
        "trip_id": trip_id,
        "user_id": user_id,
        "route_name": route_name,
        "start_lat": start_lat,
        "start_lon": start_lon,
        "end_lat": end_lat,
        "end_lon": end_lon,
        "distance_km": round(distance_km, 2),
        "duration_sec": round(duration_sec, 1),
        "frames_count": frames_count,
        "anomaly_count": anomaly_count,
        "road_quality_score": round(road_quality_score, 1),
        "summary": summary,
        "ai_narrative": ai_narrative,
        "created_at": now_str,
    }

    mdb = get_mongo_db()
    if mdb is not None:
        try:
            mdb.trips.update_one({"trip_id": trip_id}, {"$set": doc}, upsert=True)
            return doc
        except Exception as e:
            print(f"[NanoNavs DB] MongoDB save_trip error: {e}")

    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute(
        """
        INSERT OR REPLACE INTO trips (
            trip_id, user_id, route_name, start_lat, start_lon,
            end_lat, end_lon, distance_km, duration_sec, frames_count,
            anomaly_count, road_quality_score, summary, ai_narrative, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            trip_id, user_id, route_name, start_lat, start_lon,
            end_lat, end_lon, doc["distance_km"], doc["duration_sec"],
            frames_count, anomaly_count, doc["road_quality_score"],
            summary, ai_narrative, now_str,
        ),
    )
    conn.commit()
    cursor.execute("SELECT * FROM trips WHERE trip_id = ?", (trip_id,))
    row = dict(cursor.fetchone())
    conn.close()
    return row


def get_all_trips(limit: int = 50) -> List[dict]:
    mdb = get_mongo_db()
    if mdb is not None:
        try:
            return list(mdb.trips.find({}, {"_id": 0}).sort("created_at", -1).limit(limit))
        except Exception:
            pass

    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("SELECT * FROM trips ORDER BY created_at DESC LIMIT ?", (limit,))
    rows = [dict(r) for r in cursor.fetchall()]
    conn.close()
    return rows


def get_trip(trip_id: str) -> Optional[dict]:
    mdb = get_mongo_db()
    if mdb is not None:
        try:
            doc = mdb.trips.find_one({"trip_id": trip_id}, {"_id": 0})
            if doc:
                return doc
        except Exception:
            pass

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
    """Server-side generation of an action ticket for road maintenance."""
    mdb = get_mongo_db()
    if mdb is not None:
        try:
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
                "created_at": datetime.now().isoformat(),
            }
            mdb.complaints.insert_one(dict(ticket_doc))
            ticket_doc.pop("_id", None)
            return ticket_doc
        except Exception as e:
            print(f"[NanoNavs DB] MongoDB create_complaint error: {e}")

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
            complaint_id, anom["anomaly_id"], ticket_number, priority,
            anom["anomaly_type"], anom["latitude"], anom["longitude"],
            anom["address"] or "Road Surface", anom["city"] or "Bengaluru",
            department, anom["description"] or f"{anom['anomaly_type']} surface defect",
            narrative, now_str,
        ),
    )
    conn.commit()

    cursor.execute("SELECT * FROM complaints WHERE complaint_id = ?", (complaint_id,))
    record = dict(cursor.fetchone())
    conn.close()
    return record


def get_all_complaints(status: Optional[str] = None, limit: int = 100) -> List[dict]:
    mdb = get_mongo_db()
    if mdb is not None:
        try:
            filt = {} if (not status or status == "all") else {"status": status}
            return list(mdb.complaints.find(filt, {"_id": 0}).sort("created_at", -1).limit(limit))
        except Exception:
            pass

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
    mongo_doc = None
    mdb = get_mongo_db()
    if mdb is not None:
        try:
            mongo_doc = mdb.complaints.find_one_and_update(
                {"complaint_id": complaint_id},
                {"$set": {"status": new_status}},
                projection={"_id": 0},
                return_document=True,
            )
        except Exception:
            pass

    sqlite_doc = None
    try:
        conn = get_db_connection()
        cursor = conn.cursor()
        cursor.execute("UPDATE complaints SET status = ? WHERE complaint_id = ?", (new_status, complaint_id))
        conn.commit()
        cursor.execute("SELECT * FROM complaints WHERE complaint_id = ?", (complaint_id,))
        row = cursor.fetchone()
        sqlite_doc = dict(row) if row else None
        conn.close()
    except Exception:
        pass

    result = mongo_doc or sqlite_doc
    if result and new_status.lower() == "resolved" and result.get("anomaly_id"):
        resolve_anomaly(result["anomaly_id"])
    return result


def get_stats() -> dict:
    """Calculates universal dashboard stats from the active database."""
    mdb = get_mongo_db()
    if mdb is not None:
        try:
            total_anomalies = mdb.anomalies.count_documents({"status": {"$ne": "resolved"}})
            trips_list = list(mdb.trips.find({}, {"distance_km": 1, "road_quality_score": 1}))
            total_trips = len(trips_list)
            total_km = sum(float(t.get("distance_km") or 0.0) for t in trips_list)
            scores = [float(t["road_quality_score"]) for t in trips_list if t.get("road_quality_score") is not None]
            avg_score = (sum(scores) / len(scores)) if scores else 82.5
            open_complaints = mdb.complaints.count_documents({"status": {"$ne": "Resolved"}})

            severity_counts = {}
            for doc in mdb.anomalies.aggregate([{"$match": {"status": {"$ne": "resolved"}}}, {"$group": {"_id": "$severity", "count": {"$sum": 1}}}]):
                if doc.get("_id"):
                    severity_counts[doc["_id"]] = doc["count"]

            type_counts = {}
            for doc in mdb.anomalies.aggregate([{"$match": {"status": {"$ne": "resolved"}}}, {"$group": {"_id": "$anomaly_type", "count": {"$sum": 1}}}]):
                if doc.get("_id"):
                    type_counts[doc["_id"]] = doc["count"]

            return {
                "total_anomalies": total_anomalies,
                "total_trips": total_trips,
                "total_km_scanned": round(total_km, 1),
                "average_road_quality": round(avg_score, 1),
                "open_complaints_count": open_complaints,
                "severity_distribution": severity_counts,
                "type_distribution": type_counts,
            }
        except Exception as e:
            print(f"[NanoNavs DB] MongoDB get_stats error: {e}")

    conn = get_db_connection()
    cursor = conn.cursor()

    cursor.execute("SELECT COUNT(*) as total FROM anomalies WHERE status != 'resolved';")
    total_anomalies = cursor.fetchone()["total"]

    cursor.execute("SELECT COUNT(*) as total, SUM(distance_km) as km, AVG(road_quality_score) as avg_score FROM trips;")
    trip_row = cursor.fetchone()
    total_trips = trip_row["total"] or 0
    total_km = trip_row["km"] or 0.0
    avg_score = trip_row["avg_score"] or 82.5

    cursor.execute("SELECT COUNT(*) as open_cnt FROM complaints WHERE status != 'Resolved';")
    open_complaints = cursor.fetchone()["open_cnt"] or 0

    cursor.execute("SELECT severity, COUNT(*) as count FROM anomalies WHERE status != 'resolved' GROUP BY severity;")
    severity_counts = {r["severity"]: r["count"] for r in cursor.fetchall()}

    cursor.execute("SELECT anomaly_type, COUNT(*) as count FROM anomalies WHERE status != 'resolved' GROUP BY anomaly_type;")
    type_counts = {r["anomaly_type"]: r["count"] for r in cursor.fetchall()}

    conn.close()

    return {
        "total_anomalies": total_anomalies,
        "total_trips": total_trips,
        "total_km_scanned": round(total_km, 1),
        "average_road_quality": round(avg_score, 1),
        "open_complaints_count": open_complaints,
        "severity_distribution": severity_counts,
        "type_distribution": type_counts,
    }


# ── User Authentication, Sessions & Real-Time Calibration ───────────────────

def hash_password(password: str, salt: Optional[str] = None) -> Tuple[str, str]:
    """Generates a secure salted PBKDF2-HMAC-SHA256 password hash."""
    if not salt:
        salt = secrets.token_hex(16)
    pw_hash = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 100000).hex()
    return pw_hash, salt


def _mirror_user_to_sqlite(doc: dict):
    """Best-effort mirror of user record into local SQLite so login survives offline/Mongo restarts."""
    try:
        conn = get_db_connection()
        cursor = conn.cursor()
        cursor.execute(
            """
            INSERT INTO users (
                user_id, username, email, password_hash, salt,
                full_name, role, points_balance, km_driven,
                anomalies_reported, last_latitude, last_longitude, last_seen_at, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(user_id) DO UPDATE SET
                username = excluded.username,
                email = excluded.email,
                password_hash = excluded.password_hash,
                salt = excluded.salt,
                full_name = excluded.full_name,
                role = excluded.role,
                points_balance = excluded.points_balance,
                km_driven = excluded.km_driven,
                anomalies_reported = excluded.anomalies_reported,
                last_latitude = excluded.last_latitude,
                last_longitude = excluded.last_longitude,
                last_seen_at = excluded.last_seen_at
            """,
            (
                doc["user_id"],
                doc["username"],
                doc["email"],
                doc["password_hash"],
                doc["salt"],
                doc.get("full_name") or doc["username"],
                doc.get("role", "driver"),
                int(doc.get("points_balance", 5) or 0),
                float(doc.get("km_driven", 0.0) or 0.0),
                int(doc.get("anomalies_reported", 0) or 0),
                doc.get("last_latitude"),
                doc.get("last_longitude"),
                doc.get("last_seen_at"),
                doc.get("created_at") or datetime.now().isoformat(),
            ),
        )
        conn.commit()
        conn.close()
    except Exception:
        pass


def create_user(
    username: str,
    email: str,
    password: str,
    full_name: str,
    role: str = "driver",
) -> Tuple[Optional[dict], Optional[str]]:
    """Creates a new user with salted credentials and welcome reward points."""
    username = (username or "").strip().lower()
    if not username:
        return None, "Username is required."
    if not password:
        return None, "Password is required."

    email = (email or "").strip().lower()
    if not email:
        email = username if "@" in username else f"{username}@nanonavs.com"
    full_name = (full_name or "").strip() or username

    user_id = f"USR-{uuid.uuid4().hex[:10].upper()}"
    pw_hash, salt = hash_password(password)
    now_str = datetime.now().isoformat()
    now_ts = time.time()
    welcome_points = 5

    mdb = get_mongo_db()
    if mdb is not None:
        try:
            if mdb.users.find_one({"$or": [{"username": username}, {"email": email}]}):
                return None, "Username or email is already registered."
            doc = {
                "user_id": user_id,
                "username": username,
                "email": email,
                "password_hash": pw_hash,
                "salt": salt,
                "full_name": full_name,
                "role": role,
                "points_balance": welcome_points,
                "km_driven": 0.0,
                "anomalies_reported": 0,
                "last_latitude": None,
                "last_longitude": None,
                "last_seen_at": now_ts,
                "created_at": now_str,
            }
            mdb.users.insert_one(dict(doc))
            _mirror_user_to_sqlite(doc)
            return _safe_user_dict(doc), None
        except Exception as e:
            print(f"[NanoNavs DB] MongoDB create_user error: {e}")

    conn = get_db_connection()
    cursor = conn.cursor()

    cursor.execute("SELECT * FROM users WHERE username = ? OR email = ?", (username, email))
    if cursor.fetchone():
        conn.close()
        return None, "Username or email is already registered."

    cursor.execute(
        """
        INSERT INTO users (
            user_id, username, email, password_hash, salt,
            full_name, role, points_balance, km_driven,
            anomalies_reported, last_seen_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0.0, 0, ?, ?)
        """,
        (user_id, username, email, pw_hash, salt, full_name, role, welcome_points, now_ts, now_str),
    )
    conn.commit()

    cursor.execute("SELECT * FROM users WHERE user_id = ?", (user_id,))
    user = _safe_user_dict(dict(cursor.fetchone()))
    conn.close()
    return user, None


def authenticate_user(username_or_email: str, password: str) -> Optional[dict]:
    """Validates user credentials against MongoDB and SQLite, returning calibrated user profile dict."""
    target = (username_or_email or "").strip().lower()
    if not target or not password:
        return None

    mdb = get_mongo_db()
    if mdb is not None:
        try:
            row = mdb.users.find_one({"$or": [{"username": target}, {"email": target}]})
            if row:
                pw_hash, _ = hash_password(password, salt=row["salt"])
                if pw_hash != row["password_hash"]:
                    return None
                _mirror_user_to_sqlite(row)
                return _safe_user_dict(row)
        except Exception as e:
            print(f"[NanoNavs DB] MongoDB authenticate_user error: {e}")

    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("SELECT * FROM users WHERE username = ? OR email = ?", (target, target))
    row = cursor.fetchone()
    if not row:
        conn.close()
        return None

    row_dict = dict(row)
    pw_hash, _ = hash_password(password, salt=row_dict["salt"])
    if pw_hash != row_dict["password_hash"]:
        conn.close()
        return None

    conn.close()
    # If MongoDB is available and missed this locally created user, sync it up
    if mdb is not None:
        try:
            if not mdb.users.find_one({"user_id": row_dict["user_id"]}):
                mdb.users.insert_one(dict(row_dict))
        except Exception:
            pass
    return _safe_user_dict(row_dict)


def create_session(user_id: str, days: int = 30) -> str:
    """Generates an authenticated session token and persists to both MongoDB & SQLite."""
    token = secrets.token_hex(32)
    now = time.time()
    expires_at = now + (days * 86400)

    mdb = get_mongo_db()
    if mdb is not None:
        try:
            mdb.sessions.insert_one({"token": token, "user_id": user_id, "created_at": now, "expires_at": expires_at})
        except Exception:
            pass

    try:
        conn = get_db_connection()
        cursor = conn.cursor()
        cursor.execute(
            "INSERT OR REPLACE INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
            (token, user_id, now, expires_at),
        )
        conn.commit()
        conn.close()
    except Exception:
        pass
    return token


def _ensure_guest_driver_mongo(mdb) -> dict:
    guest = mdb.users.find_one({"user_id": "guest_driver"})
    if not guest:
        guest = {
            "user_id": "guest_driver",
            "username": "guest",
            "email": "guest@nanonavs.com",
            "password_hash": "none",
            "salt": "none",
            "full_name": "Guest Driver",
            "role": "driver",
            "points_balance": 5,
            "km_driven": 0.0,
            "anomalies_reported": 0,
            "last_latitude": None,
            "last_longitude": None,
            "last_seen_at": time.time(),
            "created_at": datetime.now().isoformat(),
        }
        mdb.users.insert_one(dict(guest))
    return guest


def get_user_by_token(token: str) -> Optional[dict]:
    """Retrieves authenticated user profile from MongoDB or SQLite given an active session token."""
    if not token:
        return None

    mdb = get_mongo_db()
    if mdb is not None:
        try:
            if token in ("guest_token", "guest"):
                return _safe_user_dict(_ensure_guest_driver_mongo(mdb))
            sess = mdb.sessions.find_one({"token": token, "expires_at": {"$gt": time.time()}})
            if sess:
                user_doc = mdb.users.find_one({"user_id": sess["user_id"]})
                if user_doc:
                    return _safe_user_dict(user_doc)
        except Exception:
            pass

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
            (now_str,),
        )
        conn.commit()
        cursor.execute("SELECT * FROM users WHERE user_id = 'guest_driver'")
        row = cursor.fetchone()
        conn.close()
        return _safe_user_dict(dict(row)) if row else None

    now = time.time()
    cursor.execute("SELECT * FROM sessions WHERE token = ? AND expires_at > ?", (token, now))
    session = cursor.fetchone()
    if not session:
        conn.close()
        return None

    cursor.execute("SELECT * FROM users WHERE user_id = ?", (session["user_id"],))
    row = cursor.fetchone()
    conn.close()
    return _safe_user_dict(dict(row)) if row else None


def delete_session(token: str):
    """Logs out user by destroying the session token in MongoDB and SQLite."""
    mdb = get_mongo_db()
    if mdb is not None:
        try:
            mdb.sessions.delete_one({"token": token})
        except Exception:
            pass

    try:
        conn = get_db_connection()
        cursor = conn.cursor()
        cursor.execute("DELETE FROM sessions WHERE token = ?", (token,))
        conn.commit()
        conn.close()
    except Exception:
        pass


def get_user_by_id(user_id: str) -> Optional[dict]:
    """Retrieves user profile by ID."""
    mdb = get_mongo_db()
    if mdb is not None:
        try:
            if user_id == "guest_driver":
                return _safe_user_dict(_ensure_guest_driver_mongo(mdb))
            return _safe_user_dict(mdb.users.find_one({"user_id": user_id}))
        except Exception:
            pass

    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("SELECT * FROM users WHERE user_id = ?", (user_id,))
    row = cursor.fetchone()
    conn.close()
    return _safe_user_dict(dict(row)) if row else None


def calibrate_user_telemetry(
    user_id: str,
    delta_km: float = 0.0,
    delta_anomalies: int = 0,
    delta_points: int = 0,
    latitude: Optional[float] = None,
    longitude: Optional[float] = None,
) -> Optional[dict]:
    """
    Calibrates a user's persistent profile in the database using live telemetry
    (km driven, anomalies reported, points balance, and last known GPS coordinates).
    """
    if not user_id:
        return None

    now_ts = time.time()
    mdb = get_mongo_db()
    if mdb is not None:
        try:
            if user_id == "guest_driver":
                _ensure_guest_driver_mongo(mdb)
            inc_ops = {}
            if delta_km:
                inc_ops["km_driven"] = float(delta_km)
            if delta_anomalies:
                inc_ops["anomalies_reported"] = int(delta_anomalies)
            if delta_points:
                inc_ops["points_balance"] = int(delta_points)
            set_ops: dict = {"last_seen_at": now_ts}
            if latitude is not None and longitude is not None:
                set_ops["last_latitude"] = float(latitude)
                set_ops["last_longitude"] = float(longitude)

            update_doc: dict = {"$set": set_ops}
            if inc_ops:
                update_doc["$inc"] = inc_ops

            doc = mdb.users.find_one_and_update(
                {"user_id": user_id},
                update_doc,
                return_document=True,
            )
            return _safe_user_dict(doc)
        except Exception as e:
            print(f"[NanoNavs DB] MongoDB calibrate_user error: {e}")

    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("SELECT * FROM users WHERE user_id = ?", (user_id,))
    row = cursor.fetchone()
    if not row:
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
                (now_str,),
            )
            conn.commit()
            cursor.execute("SELECT * FROM users WHERE user_id = ?", (user_id,))
            row = cursor.fetchone()
        else:
            conn.close()
            return None

    new_km = round(float(row["km_driven"] or 0.0) + float(delta_km or 0.0), 2)
    new_anom = int(row["anomalies_reported"] or 0) + int(delta_anomalies or 0)
    new_pts = int(row["points_balance"] or 0) + int(delta_points or 0)
    new_lat = float(latitude) if latitude is not None else row["last_latitude"]
    new_lon = float(longitude) if longitude is not None else row["last_longitude"]

    cursor.execute(
        """
        UPDATE users
        SET km_driven = ?, anomalies_reported = ?, points_balance = ?,
            last_latitude = ?, last_longitude = ?, last_seen_at = ?
        WHERE user_id = ?
        """,
        (new_km, new_anom, new_pts, new_lat, new_lon, now_ts, user_id),
    )
    conn.commit()
    cursor.execute("SELECT * FROM users WHERE user_id = ?", (user_id,))
    updated = _safe_user_dict(dict(cursor.fetchone()))
    conn.close()
    return updated


# ── Rewards & Coupon Marketplace ─────────────────────────────────────────────

def get_all_coupons() -> List[dict]:
    """Returns list of all available coupons in the marketplace."""
    mdb = get_mongo_db()
    if mdb is not None:
        try:
            return list(mdb.coupons.find({}, {"_id": 0}).sort("points_cost", 1))
        except Exception:
            pass

    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("SELECT * FROM coupons ORDER BY points_cost ASC")
    rows = [dict(r) for r in cursor.fetchall()]
    conn.close()
    return rows


def redeem_coupon(user_id: str, coupon_id: str) -> Tuple[Optional[dict], Optional[str]]:
    """Redeems a coupon using user's accumulated NanoPoints."""
    mdb = get_mongo_db()
    if mdb is not None:
        try:
            user_row = mdb.users.find_one({"user_id": user_id})
            if not user_row:
                if user_id == "guest_driver":
                    user_row = _ensure_guest_driver_mongo(mdb)
                else:
                    return None, "User not found."
            coupon = mdb.coupons.find_one({"coupon_id": coupon_id})
            if not coupon:
                return None, "Coupon not found."
            cost = coupon["points_cost"]
            current_pts = user_row.get("points_balance", 0)
            if current_pts < cost:
                return None, f"Insufficient points. You need {cost} pts, but have {current_pts} pts."

            new_balance = current_pts - cost
            mdb.users.update_one({"user_id": user_id}, {"$set": {"points_balance": new_balance}})

            redemption_id = f"RDM-{uuid.uuid4().hex[:10].upper()}"
            code_suffix = secrets.token_hex(3).upper()
            prefix = coupon["title"][:4].upper().replace("₹", "").replace(" ", "")
            promo_code = f"NANONAV-{prefix}-{code_suffix}"
            now_str = datetime.now().isoformat()
            expiry_str = datetime.fromtimestamp(time.time() + (coupon["expiry_days"] * 86400)).isoformat()

            mdb.user_coupons.insert_one({
                "redemption_id": redemption_id,
                "user_id": user_id,
                "coupon_id": coupon_id,
                "promo_code": promo_code,
                "status": "ACTIVE",
                "redeemed_at": now_str,
                "expires_at": expiry_str,
            })
            return {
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
            }, None
        except Exception as e:
            print(f"[NanoNavs DB] MongoDB redeem_coupon error: {e}")

    conn = get_db_connection()
    cursor = conn.cursor()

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
                (now_str,),
            )
            conn.commit()
            cursor.execute("SELECT points_balance FROM users WHERE user_id = ?", (user_id,))
            user_row = cursor.fetchone()
        else:
            conn.close()
            return None, "User not found."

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

    new_balance = current_pts - cost
    cursor.execute("UPDATE users SET points_balance = ? WHERE user_id = ?", (new_balance, user_id))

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
    mdb = get_mongo_db()
    if mdb is not None:
        try:
            user_redemptions = list(mdb.user_coupons.find({"user_id": user_id}, {"_id": 0}).sort("redeemed_at", -1))
            coupon_map = {c["coupon_id"]: c for c in mdb.coupons.find({}, {"_id": 0})}
            result = []
            for uc in user_redemptions:
                c = coupon_map.get(uc["coupon_id"], {})
                result.append({
                    "redemption_id": uc["redemption_id"],
                    "promo_code": uc["promo_code"],
                    "status": uc["status"],
                    "redeemed_at": uc["redeemed_at"],
                    "expires_at": uc["expires_at"],
                    "coupon_id": uc["coupon_id"],
                    "title": c.get("title", "Voucher"),
                    "brand": c.get("brand", "NanoNavs"),
                    "category": c.get("category", "General"),
                    "discount_val": c.get("discount_val", ""),
                    "description": c.get("description", ""),
                    "icon": c.get("icon", "gift"),
                })
            return result
        except Exception:
            pass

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
    calibrated = calibrate_user_telemetry(user_id=user_id, delta_points=points)
    return calibrated["points_balance"] if calibrated else 0


# ── Baseline Seeding ─────────────────────────────────────────────────────────

def seed_baseline_users(cursor: sqlite3.Cursor):
    """Seed initial administrator and sample driver accounts."""
    now_str = datetime.now().isoformat()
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
    """Seed rewards marketplace coupons."""
    sample_coupons = [
        ("CUP-FUEL-100", "₹100 Fuel Cashback Voucher", "HPCL / Indian Oil", "Fuel", 5, "₹100 OFF", "Valid on petrol or diesel purchase of ₹500 or more at participating fuel pumps.", "fuel", 30),
        ("CUP-FASTAG-50", "₹50 FASTag Toll Credit", "NHAI / PayTM FASTag", "Toll", 3, "₹50 FREE", "Instant top-up to your linked vehicle FASTag RFID pass for highway tolling.", "navigation-2", 60),
        ("CUP-COFFEE-50", "50% Off Highway Brew", "Third Wave Coffee / CCD", "Food", 2, "50% OFF", "Enjoy 50% discount on any espresso or cold brew at participating drive-thrus.", "coffee", 45),
        ("CUP-WASH-200", "₹200 Off Express Vehicle Spa", "SpeedWash Auto Hub", "Service", 7, "₹200 OFF", "Complete exterior pressure wash, high-density snow foam rinse, and tyre gloss.", "sparkles", 30),
        ("CUP-TYRE-FREE", "Free Tyre Alignment & Nitrogen", "Apollo / MRF Tyres", "Service", 3, "FREE SERVICE", "Full 4-wheel laser alignment check and nitrogen tire inflation voucher.", "disc", 60),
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
