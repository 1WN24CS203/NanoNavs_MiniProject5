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
MONGODB_DB_NAME = os.environ.get("MONGODB_DB", "nanonavs").strip() or "nanonavs"
MONGODB_USER_DB_NAME = os.environ.get("MONGODB_USER_DB", "nanonavs_users").strip() or "nanonavs_users"
MONGODB_EMPLOYEE_DB_NAME = os.environ.get("MONGODB_EMPLOYEE_DB", "nanonavs_employees").strip() or "nanonavs_employees"
EMPLOYEE_ROLES = {"admin", "staff", "employee"}

_mongo_client = None
_mongo_db = None
_mongo_user_db = None
_mongo_employee_db = None
_mongo_seeded = False
_mongo_last_attempt = 0.0
_mongo_last_error = None


def is_employee_role(role: Optional[str]) -> bool:
    """Returns True when a role belongs to a server employee / console admin."""
    return (role or "").strip().lower() in EMPLOYEE_ROLES

CANONICAL_COUPONS = [
    {
        "coupon_id": "CUP-TYRE-FREE",
        "title": "Free Tyre Alignment & Nitrogen",
        "brand": "Apollo / MRF Tyres",
        "category": "Service",
        "points_cost": 200,
        "discount_val": "FREE SERVICE",
        "description": "Full 4-wheel laser alignment check and nitrogen tire inflation voucher.",
        "icon": "disc",
        "expiry_days": 60,
    },
    {
        "coupon_id": "CUP-COFFEE-50",
        "title": "50% Off Highway Brew",
        "brand": "Third Wave Coffee / CCD",
        "category": "Food",
        "points_cost": 240,
        "discount_val": "50% OFF",
        "description": "Enjoy 50% discount on any espresso or cold brew at participating drive-thrus.",
        "icon": "coffee",
        "expiry_days": 45,
    },
    {
        "coupon_id": "CUP-FASTAG-50",
        "title": "₹50 FASTag Toll Credit",
        "brand": "NHAI / PayTM FASTag",
        "category": "Toll",
        "points_cost": 300,
        "discount_val": "₹50 FREE",
        "description": "Instant top-up to your linked vehicle FASTag RFID pass for highway tolling.",
        "icon": "navigation-2",
        "expiry_days": 60,
    },
    {
        "coupon_id": "CUP-FUEL-100",
        "title": "₹100 Fuel Cashback Voucher",
        "brand": "HPCL / Indian Oil",
        "category": "Fuel",
        "points_cost": 500,
        "discount_val": "₹100 OFF",
        "description": "Valid on petrol or diesel purchase of ₹500 or more at participating fuel pumps.",
        "icon": "fuel",
        "expiry_days": 30,
    },
    {
        "coupon_id": "CUP-WASH-200",
        "title": "₹200 Off Express Vehicle Spa",
        "brand": "SpeedWash Auto Hub",
        "category": "Service",
        "points_cost": 800,
        "discount_val": "₹200 OFF",
        "description": "Complete exterior pressure wash, high-density snow foam rinse, and tyre gloss.",
        "icon": "sparkles",
        "expiry_days": 30,
    },
]


def _dedupe_mongo_accounts(coll, sessions_coll, coupons_coll=None):
    """Deduplicates any legacy accounts sharing the same username/email, keeping the highest-activity profile."""
    try:
        docs = list(coll.find({}))
        by_key: Dict[str, dict] = {}
        for doc in docs:
            uname = (doc.get("username") or "").strip().lower()
            email = (doc.get("email") or "").strip().lower()
            uid = doc.get("user_id")
            match_key = uname or email or uid
            if not match_key:
                continue
            existing = by_key.get(match_key)
            if not existing:
                by_key[match_key] = doc
                continue
            score_cur = (
                int(doc.get("points_balance", 0) or 0),
                float(doc.get("km_driven", 0.0) or 0.0),
                int(doc.get("anomalies_reported", 0) or 0),
                doc.get("created_at", ""),
            )
            score_prev = (
                int(existing.get("points_balance", 0) or 0),
                float(existing.get("km_driven", 0.0) or 0.0),
                int(existing.get("anomalies_reported", 0) or 0),
                existing.get("created_at", ""),
            )
            keep_doc, drop_doc = (doc, existing) if score_cur >= score_prev else (existing, doc)
            by_key[match_key] = keep_doc
            keep_uid = keep_doc.get("user_id")
            drop_uid = drop_doc.get("user_id")
            if keep_uid and drop_uid and keep_uid != drop_uid:
                if sessions_coll is not None:
                    sessions_coll.update_many({"user_id": drop_uid}, {"$set": {"user_id": keep_uid}})
                if coupons_coll is not None:
                    coupons_coll.update_many({"user_id": drop_uid}, {"$set": {"user_id": keep_uid}})
            coll.delete_one({"_id": drop_doc["_id"]})
    except Exception as dedupe_err:
        print(f"[NanoNavs DB] MongoDB account dedupe notice: {dedupe_err}")


def _safe_create_index(coll, keys, **kwargs):
    try:
        coll.create_index(keys, **kwargs)
    except Exception as idx_err:
        print(f"[NanoNavs DB] Index notice on {coll.name}: {idx_err}")


def _ensure_mongo_seeded(mdb, user_db=None, emp_db=None):
    global _mongo_seeded
    if _mongo_seeded or mdb is None:
        return
    try:
        if user_db is None:
            user_db = _mongo_user_db if _mongo_user_db is not None else mdb.client[MONGODB_USER_DB_NAME]
        if emp_db is None:
            emp_db = _mongo_employee_db if _mongo_employee_db is not None else mdb.client[MONGODB_EMPLOYEE_DB_NAME]

        # 1. One-time non-destructive migration from legacy single-DB collections
        try:
            for legacy_doc in mdb.users.find({}):
                clean = {k: v for k, v in legacy_doc.items() if k != "_id"}
                uid = clean.get("user_id")
                if not uid:
                    continue
                uname = (clean.get("username") or "").strip().lower()
                email = (clean.get("email") or "").strip().lower()
                if uname:
                    clean["username"] = uname
                if email:
                    clean["email"] = email
                if is_employee_role(clean.get("role")):
                    if not emp_db.employees.find_one({"$or": [{"user_id": uid}, {"username": uname}, {"email": email}]}):
                        emp_db.employees.insert_one(dict(clean))
                else:
                    if not user_db.users.find_one({"$or": [{"user_id": uid}, {"username": uname}, {"email": email}]}):
                        user_db.users.insert_one(dict(clean))

            for legacy_uc in mdb.user_coupons.find({}):
                clean_uc = {k: v for k, v in legacy_uc.items() if k != "_id"}
                if clean_uc.get("redemption_id") and not user_db.user_coupons.find_one({"redemption_id": clean_uc["redemption_id"]}):
                    user_db.user_coupons.insert_one(dict(clean_uc))

            for legacy_sess in mdb.sessions.find({}):
                clean_s = {k: v for k, v in legacy_sess.items() if k != "_id"}
                tok = clean_s.get("token")
                uid = clean_s.get("user_id")
                if not tok or not uid:
                    continue
                if emp_db.employees.find_one({"user_id": uid}):
                    if not emp_db.sessions.find_one({"token": tok}):
                        emp_db.sessions.insert_one(dict(clean_s))
                elif not user_db.sessions.find_one({"token": tok}):
                    user_db.sessions.insert_one(dict(clean_s))
        except Exception as mig_err:
            print(f"[NanoNavs DB] Legacy user/employee migration notice: {mig_err}")

        # Clean up any legacy duplicate usernames/emails before creating unique indexes
        _dedupe_mongo_accounts(user_db.users, user_db.sessions, user_db.user_coupons)
        _dedupe_mongo_accounts(emp_db.employees, emp_db.sessions)

        # 2. Seed Server Employee database (nanonavs_employees)
        now_str = datetime.now().isoformat()
        if emp_db.employees.count_documents({}) == 0:
            admin_pw, admin_salt = hash_password("admin123")
            emp_db.employees.insert_one({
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
            })

        # 3. Seed User / Driver database (nanonavs_users)
        if user_db.users.count_documents({"user_id": {"$ne": "guest_driver"}}) == 0:
            driver_pw, driver_salt = hash_password("driver123")
            user_db.users.insert_one({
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
            })

        # 4. Always upsert canonical coupons so MongoDB immediately reflects updated 2x+ pricing
        for c in CANONICAL_COUPONS:
            mdb.coupons.update_one(
                {"coupon_id": c["coupon_id"]},
                {"$set": dict(c)},
                upsert=True,
            )

        # 5. Indexes across telemetry, user, and employee databases on the same cluster
        _safe_create_index(mdb.anomalies, [("latitude", 1), ("longitude", 1)])
        _safe_create_index(mdb.anomalies, [("timestamp", -1)])
        _safe_create_index(mdb.anomalies, [("updated_at", -1)])
        _safe_create_index(mdb.active_drivers, [("user_id", 1)], unique=True)

        _safe_create_index(user_db.users, [("username", 1)], unique=True)
        _safe_create_index(user_db.users, [("email", 1)], unique=True)
        _safe_create_index(user_db.users, [("user_id", 1)], unique=True)
        _safe_create_index(user_db.sessions, [("token", 1)], unique=True)
        _safe_create_index(user_db.user_coupons, [("user_id", 1), ("redeemed_at", -1)])

        _safe_create_index(emp_db.employees, [("username", 1)], unique=True)
        _safe_create_index(emp_db.employees, [("email", 1)], unique=True)
        _safe_create_index(emp_db.employees, [("user_id", 1)], unique=True)
        _safe_create_index(emp_db.sessions, [("token", 1)], unique=True)

        _mongo_seeded = True
    except Exception as e:
        print(f"[NanoNavs DB] MongoDB seed warning: {e}")


def get_mongo_db():
    global _mongo_client, _mongo_db, _mongo_user_db, _mongo_employee_db, MONGODB_URI, _mongo_last_attempt, _mongo_last_error
    if not MONGODB_URI:
        MONGODB_URI = _resolve_mongodb_uri()
    if _mongo_db is None and MONGODB_URI:
        now = time.time()
        if _mongo_last_attempt and (now - _mongo_last_attempt) < 5.0:
            return None
        _mongo_last_attempt = now
        try:
            import pymongo
            client_kwargs = {"serverSelectionTimeoutMS": 8000}
            if "mongodb+srv://" in MONGODB_URI or "tls=true" in MONGODB_URI.lower() or "ssl=true" in MONGODB_URI.lower():
                try:
                    import certifi
                    client_kwargs["tlsCAFile"] = certifi.where()
                except ImportError:
                    pass
            _mongo_client = pymongo.MongoClient(MONGODB_URI, **client_kwargs)
            _mongo_client.admin.command("ping")
            try:
                _mongo_db = _mongo_client.get_default_database()
            except Exception:
                _mongo_db = _mongo_client[MONGODB_DB_NAME]
            if _mongo_db is None or _mongo_db.name in ("admin", "test", ""):
                _mongo_db = _mongo_client[MONGODB_DB_NAME]
            _mongo_user_db = _mongo_client[MONGODB_USER_DB_NAME]
            _mongo_employee_db = _mongo_client[MONGODB_EMPLOYEE_DB_NAME]
            _mongo_last_error = None
            _ensure_mongo_seeded(_mongo_db, _mongo_user_db, _mongo_employee_db)
        except Exception as e:
            _mongo_last_error = str(e)
            print(f"[NanoNavs DB] MongoDB connection error: {e}. Using SQL/SQLite fallback.")
            _mongo_db = None
            _mongo_user_db = None
            _mongo_employee_db = None
    return _mongo_db


def get_mongo_user_db():
    """Returns the dedicated User / Driver MongoDB database in the same cluster."""
    if get_mongo_db() is not None:
        return _mongo_user_db
    return None


def get_mongo_employee_db():
    """Returns the dedicated Server Employee MongoDB database in the same cluster."""
    if get_mongo_db() is not None:
        return _mongo_employee_db
    return None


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
            "single_db_mode": True,
            "same_cluster": True,
            "database": mdb.name,
            "user_database": _mongo_user_db.name if _mongo_user_db is not None else MONGODB_USER_DB_NAME,
            "employee_database": _mongo_employee_db.name if _mongo_employee_db is not None else MONGODB_EMPLOYEE_DB_NAME,
        }
    return {
        "engine": "SQL (SQLite)",
        "type": "sql",
        "connected": True,
        "single_db_mode": not bool(MONGODB_URI),
        "same_cluster": True,
        "mongo_configured": bool(MONGODB_URI),
        "mongo_error": _mongo_last_error,
        "database": os.path.basename(DB_PATH),
        "user_database": "users",
        "employee_database": "employees",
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
    CREATE TABLE IF NOT EXISTS employees (
        user_id TEXT PRIMARY KEY,
        username TEXT UNIQUE NOT NULL,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        salt TEXT NOT NULL,
        full_name TEXT NOT NULL,
        role TEXT DEFAULT 'staff',
        points_balance INTEGER DEFAULT 0,
        km_driven REAL DEFAULT 0.0,
        anomalies_reported INTEGER DEFAULT 0,
        last_latitude REAL,
        last_longitude REAL,
        last_seen_at REAL,
        created_at TEXT NOT NULL
    );
    """)

    cursor.execute("""
    CREATE TABLE IF NOT EXISTS employee_sessions (
        token TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        created_at REAL NOT NULL,
        expires_at REAL NOT NULL,
        FOREIGN KEY(user_id) REFERENCES employees(user_id)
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
        status TEXT DEFAULT 'auto_flagged',
        verified_by TEXT,
        verified_at REAL,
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
        updated_at REAL NOT NULL,
        meta_json TEXT
    );
    """)

    # Safe migrations for pre-existing local SQLite databases
    _safe_add_column(cursor, "anomalies", "updated_at", "REAL DEFAULT 0")
    _safe_add_column(cursor, "anomalies", "verified_by", "TEXT")
    _safe_add_column(cursor, "anomalies", "verified_at", "REAL")
    _safe_add_column(cursor, "active_drivers", "meta_json", "TEXT")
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
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_employees_username ON employees(username);")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_emp_sessions_token ON employee_sessions(token);")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_active_drivers_updated ON active_drivers(updated_at);")

    # Migrate any pre-existing SQLite employee accounts from users -> employees
    cursor.execute("SELECT * FROM users WHERE LOWER(role) IN ('admin', 'staff', 'employee');")
    for emp_row in cursor.fetchall():
        emp = dict(emp_row)
        cursor.execute(
            """
            INSERT OR IGNORE INTO employees (
                user_id, username, email, password_hash, salt,
                full_name, role, points_balance, km_driven,
                anomalies_reported, last_latitude, last_longitude, last_seen_at, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                emp["user_id"], emp["username"], emp["email"], emp["password_hash"], emp["salt"],
                emp["full_name"], emp["role"], emp.get("points_balance", 0), emp.get("km_driven", 0.0),
                emp.get("anomalies_reported", 0), emp.get("last_latitude"), emp.get("last_longitude"),
                emp.get("last_seen_at"), emp["created_at"],
            ),
        )
        cursor.execute("DELETE FROM users WHERE user_id = ?;", (emp["user_id"],))

    conn.commit()

    cursor.execute("SELECT COUNT(*) as count FROM users;")
    if cursor.fetchone()["count"] == 0:
        seed_baseline_users(cursor)
        conn.commit()

    cursor.execute("SELECT COUNT(*) as count FROM employees;")
    if cursor.fetchone()["count"] == 0:
        seed_baseline_employees(cursor)
        conn.commit()

    seed_baseline_coupons(cursor)
    conn.commit()
    conn.close()

    # Initialize MongoDB immediately if MONGODB_URI is configured so single-DB state & prices are synced
    if MONGODB_URI:
        get_mongo_db()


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
    cursor.execute("DELETE FROM sessions;")
    cursor.execute("DELETE FROM users WHERE username != 'driver1';")
    cursor.execute("DELETE FROM employee_sessions;")
    cursor.execute("DELETE FROM employees WHERE username != 'admin';")
    cursor.execute("UPDATE employees SET points_balance = 0, km_driven = 0.0, anomalies_reported = 0 WHERE username = 'admin';")
    conn.commit()
    conn.close()

    mdb = get_mongo_db()
    user_db = get_mongo_user_db()
    emp_db = get_mongo_employee_db()
    if mdb is not None:
        try:
            mdb.anomalies.delete_many({})
            mdb.complaints.delete_many({})
            mdb.trips.delete_many({})
            mdb.active_drivers.delete_many({})
            if user_db is not None:
                user_db.user_coupons.delete_many({})
                user_db.sessions.delete_many({})
                user_db.users.delete_many({"username": {"$nin": ["driver1", "guest"]}})
            if emp_db is not None:
                emp_db.sessions.delete_many({})
                emp_db.employees.delete_many({"username": {"$ne": "admin"}})
                emp_db.employees.update_one({"username": "admin"}, {"$set": {"points_balance": 0, "km_driven": 0.0, "anomalies_reported": 0}})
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
    extra_details: Optional[dict] = None,
) -> dict:
    """Persist and return a live mobile collector's real-time location, identity, and sensor details."""
    import json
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
    clean_extra = {}
    if isinstance(extra_details, dict):
        for k, v in extra_details.items():
            if v is not None:
                clean_extra[k] = v
                doc[k] = v

    mdb = get_mongo_db()
    if mdb is not None:
        try:
            mdb.active_drivers.update_one({"user_id": user_id}, {"$set": doc}, upsert=True)
            return doc
        except Exception as e:
            print(f"[NanoNavs DB] MongoDB upsert_active_driver error: {e}")

    meta_str = json.dumps(clean_extra) if clean_extra else "{}"
    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute(
        """
        INSERT INTO active_drivers (user_id, name, latitude, longitude, speed_kmh, heading, trip_id, updated_at, meta_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
            name = excluded.name,
            latitude = excluded.latitude,
            longitude = excluded.longitude,
            speed_kmh = excluded.speed_kmh,
            heading = excluded.heading,
            trip_id = excluded.trip_id,
            updated_at = excluded.updated_at,
            meta_json = excluded.meta_json
        """,
        (user_id, driver_name, doc["latitude"], doc["longitude"], doc["speed_kmh"], doc["heading"], doc["trip_id"], now, meta_str),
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
    """Return active collectors seen within max_age_sec with full real-time details."""
    import json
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
    rows = []
    for r in cursor.fetchall():
        d = dict(r)
        raw_meta = d.pop("meta_json", None)
        if raw_meta:
            try:
                parsed = json.loads(raw_meta)
                if isinstance(parsed, dict):
                    for k, v in parsed.items():
                        d.setdefault(k, v)
            except Exception:
                pass
        rows.append(d)
    conn.close()
    return rows


# ── Crowdsourced Anomalies (MongoDB + SQLite) ────────────────────────────────

CLUSTER_MERGE_RADIUS_M = 45.0
_DEFECT_PRIORITY = {
    "crack": 1,
    "unknown": 1,
    "surface_depression": 2,
    "manhole_cover": 2,
    "road_joint": 2,
    "debris": 2,
    "pothole": 3,
}


def _recalibrate_cluster_severity(atype_str: str, peak_g: float, conf: float) -> str:
    """Computes calibrated severity from multi-device averaged G-force and confidence."""
    if atype_str == "pothole":
        if peak_g >= 1.05 and conf >= 0.80:
            return "critical"
        if peak_g >= 0.72:
            return "high"
        return "moderate"
    if atype_str in ("speed_bump", "surface_depression"):
        if peak_g >= 0.78:
            return "high"
        if peak_g >= 0.45:
            return "moderate"
        return "low"
    if atype_str == "crack":
        return "moderate" if peak_g >= 0.30 else "low"
    return "low"


def _merge_cluster_type(existing_type: str, incoming_type: str) -> str:
    """Unifies compatible defect classifications from different vehicle suspensions while isolating humps."""
    if existing_type == "speed_bump" or incoming_type == "speed_bump":
        return existing_type
    p_cur = _DEFECT_PRIORITY.get(existing_type, 1)
    p_new = _DEFECT_PRIORITY.get(incoming_type, 1)
    return incoming_type if p_new > p_cur else existing_type


def find_nearby_defect(lat: float, lon: float, anomaly_type: str, radius_m: float = CLUSTER_MERGE_RADIUS_M) -> Optional[dict]:
    """Checks if an active hazard cluster of the same family (hump vs defect) exists within radius_m."""
    bbox = max(0.0006, radius_m / 90000.0)
    is_hump = anomaly_type == "speed_bump"

    mdb = get_mongo_db()
    if mdb is not None:
        try:
            q: dict = {
                "latitude": {"$gte": lat - bbox, "$lte": lat + bbox},
                "longitude": {"$gte": lon - bbox, "$lte": lon + bbox},
                "status": {"$ne": "resolved"},
                "anomaly_type": "speed_bump" if is_hump else {"$ne": "speed_bump"},
            }
            best = None
            best_dist = radius_m + 1.0
            for row in mdb.anomalies.find(q, {"_id": 0}):
                dist = haversine_m(lat, lon, row["latitude"], row["longitude"])
                if dist <= radius_m and dist < best_dist:
                    best = row
                    best_dist = dist
            return best
        except Exception:
            pass

    conn = get_db_connection()
    cursor = conn.cursor()
    op = "=" if is_hump else "!="
    cursor.execute(
        f"""
        SELECT * FROM anomalies
        WHERE latitude BETWEEN ? AND ?
          AND longitude BETWEEN ? AND ?
          AND anomaly_type {op} 'speed_bump'
          AND status != 'resolved'
        """,
        (lat - bbox, lat + bbox, lon - bbox, lon + bbox),
    )
    best = None
    best_dist = radius_m + 1.0
    for r in cursor.fetchall():
        row = dict(r)
        dist = haversine_m(lat, lon, row["latitude"], row["longitude"])
        if dist <= radius_m and dist < best_dist:
            best = row
            best_dist = dist
    conn.close()
    return best


def insert_or_update_anomaly(
    anomaly: DetectedAnomaly,
    trip_id: str = "",
    address: str = "",
    city: str = "",
    user_id: str = "",
) -> Tuple[dict, bool]:
    """
    Inserts a detected anomaly into the universal database or merges into an existing
    cluster of the same family within 45 meters across different devices, averaging
    centroid GPS, vertical impact G, speed, and acoustic dB.
    """
    lat = anomaly.location.latitude if anomaly.location else 0.0
    lon = anomaly.location.longitude if anomaly.location else 0.0
    now_ts = time.time()
    bbox = 0.0006
    is_hump = anomaly.anomaly_type == AnomalyType.SPEED_BUMP
    contrib_id = (user_id or trip_id or "").strip()

    mdb = get_mongo_db()
    if mdb is not None:
        try:
            existing_same = mdb.anomalies.find_one({"anomaly_id": anomaly.anomaly_id}, {"_id": 0})
            if existing_same:
                return existing_same, False

            nearby = list(mdb.anomalies.find({
                "latitude": {"$gte": lat - bbox, "$lte": lat + bbox},
                "longitude": {"$gte": lon - bbox, "$lte": lon + bbox},
                "anomaly_type": "speed_bump" if is_hump else {"$ne": "speed_bump"},
                "status": {"$ne": "resolved"},
            }, {"_id": 0}))

            closest_row = None
            closest_dist = CLUSTER_MERGE_RADIUS_M + 1.0
            for row in nearby:
                dist = haversine_m(lat, lon, row["latitude"], row["longitude"])
                if dist <= CLUSTER_MERGE_RADIUS_M and dist < closest_dist:
                    closest_row = row
                    closest_dist = dist

            if closest_row is not None:
                prev_n = int(closest_row.get("verified_count", 1) or 1)
                new_count = prev_n + 1
                avg_peak_g = round(((closest_row.get("peak_vertical_g", 0.0) * prev_n) + anomaly.peak_vertical_g) / new_count, 3)
                avg_speed = round(((closest_row.get("vehicle_speed_kmh", 0.0) * prev_n) + (anomaly.vehicle_speed_kmh or 0.0)) / new_count, 1)
                avg_acoustic = round(((closest_row.get("peak_acoustic_db", 0.0) * prev_n) + (anomaly.peak_acoustic_db or 0.0)) / new_count, 1)
                avg_lat = round(((closest_row["latitude"] * prev_n) + lat) / new_count, 6)
                avg_lon = round(((closest_row["longitude"] * prev_n) + lon) / new_count, 6)
                merged_type = _merge_cluster_type(closest_row.get("anomaly_type", "pothole"), anomaly.anomaly_type.value)
                new_conf = min(0.99, round(0.60 + 0.12 * min(new_count, 3), 2))
                new_sev = _recalibrate_cluster_severity(merged_type, avg_peak_g, new_conf)
                new_status = "verified" if closest_row.get("status") == "verified" else "auto_flagged"

                contributors = list(closest_row.get("contributor_ids") or [])
                if contrib_id and contrib_id not in contributors:
                    contributors.append(contrib_id)

                updates = {
                    "anomaly_type": merged_type,
                    "severity": new_sev,
                    "verified_count": new_count,
                    "confidence": new_conf,
                    "peak_vertical_g": avg_peak_g,
                    "vehicle_speed_kmh": avg_speed,
                    "peak_acoustic_db": avg_acoustic,
                    "latitude": avg_lat,
                    "longitude": avg_lon,
                    "status": new_status,
                    "updated_at": now_ts,
                    "contributor_ids": contributors[-20:],
                    "devices_count": max(1, len(contributors)),
                }
                mdb.anomalies.update_one({"anomaly_id": closest_row["anomaly_id"]}, {"$set": updates})
                closest_row.update(updates)
                return closest_row, False

            initial_status = anomaly.status if anomaly.status in ("verified", "resolved") else "auto_flagged"
            contributors = [contrib_id] if contrib_id else []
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
                "status": initial_status,
                "verified_by": None,
                "verified_at": None,
                "trip_id": trip_id,
                "contributor_ids": contributors,
                "devices_count": max(1, len(contributors)),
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

    op = "=" if is_hump else "!="
    cursor.execute(
        f"""
        SELECT * FROM anomalies
        WHERE latitude BETWEEN ? AND ?
          AND longitude BETWEEN ? AND ?
          AND anomaly_type {op} 'speed_bump'
          AND status != 'resolved'
        """,
        (lat - bbox, lat + bbox, lon - bbox, lon + bbox),
    )
    nearby = cursor.fetchall()

    closest_row = None
    closest_dist = CLUSTER_MERGE_RADIUS_M + 1.0
    for r in nearby:
        dist = haversine_m(lat, lon, r["latitude"], r["longitude"])
        if dist <= CLUSTER_MERGE_RADIUS_M and dist < closest_dist:
            closest_row = dict(r)
            closest_dist = dist

    if closest_row is not None:
        prev_n = int(closest_row["verified_count"] or 1)
        new_count = prev_n + 1
        avg_peak_g = round(((closest_row["peak_vertical_g"] * prev_n) + anomaly.peak_vertical_g) / new_count, 3)
        new_speed = anomaly.vehicle_speed_kmh or 0.0
        avg_speed = round(((closest_row["vehicle_speed_kmh"] * prev_n) + new_speed) / new_count, 1)
        new_acoustic = anomaly.peak_acoustic_db or 0.0
        avg_acoustic = round(((closest_row["peak_acoustic_db"] * prev_n) + new_acoustic) / new_count, 1)
        avg_lat = round(((closest_row["latitude"] * prev_n) + lat) / new_count, 6)
        avg_lon = round(((closest_row["longitude"] * prev_n) + lon) / new_count, 6)

        merged_type = _merge_cluster_type(closest_row["anomaly_type"], anomaly.anomaly_type.value)
        new_status = "verified" if closest_row["status"] == "verified" else "auto_flagged"
        new_conf = min(0.99, round(0.60 + 0.12 * min(new_count, 3), 2))
        new_sev = _recalibrate_cluster_severity(merged_type, avg_peak_g, new_conf)

        cursor.execute(
            """
            UPDATE anomalies
            SET anomaly_type = ?, severity = ?, verified_count = ?, confidence = ?, peak_vertical_g = ?,
                vehicle_speed_kmh = ?, peak_acoustic_db = ?,
                latitude = ?, longitude = ?, status = ?, updated_at = ?
            WHERE anomaly_id = ?
            """,
            (merged_type, new_sev, new_count, new_conf, avg_peak_g, avg_speed, avg_acoustic, avg_lat, avg_lon, new_status, now_ts, closest_row["anomaly_id"]),
        )
        conn.commit()
        closest_row.update({
            "anomaly_type": merged_type,
            "severity": new_sev,
            "verified_count": new_count,
            "confidence": new_conf,
            "peak_vertical_g": avg_peak_g,
            "vehicle_speed_kmh": avg_speed,
            "peak_acoustic_db": avg_acoustic,
            "latitude": avg_lat,
            "longitude": avg_lon,
            "status": new_status,
            "updated_at": now_ts,
        })
        conn.close()
        return closest_row, False

    now_str = datetime.now().isoformat()
    ev_ts = anomaly.timestamp or now_ts
    initial_status = anomaly.status if anomaly.status in ("verified", "resolved") else "auto_flagged"
    cursor.execute(
        """
        INSERT INTO anomalies (
            anomaly_id, anomaly_type, severity, confidence,
            latitude, longitude, altitude_m, peak_vertical_g,
            peak_acoustic_db, vehicle_speed_kmh, timestamp, updated_at,
            description, address, city, verified_count, status,
            verified_by, verified_at, trip_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
            initial_status,
            None,
            None,
            trip_id,
            now_str,
        ),
    )
    conn.commit()

    cursor.execute("SELECT * FROM anomalies WHERE anomaly_id = ?", (anomaly.anomaly_id,))
    new_record = dict(cursor.fetchone())
    conn.close()
    return new_record, True


def verify_anomaly(anomaly_id: str, verified_by: Optional[str] = None) -> Optional[dict]:
    """Marks an auto-flagged anomaly as verified by a server employee."""
    now_ts = time.time()
    verifier = (verified_by or "").strip() or "Server Employee"
    mdb = get_mongo_db()
    if mdb is not None:
        try:
            doc = mdb.anomalies.find_one_and_update(
                {"anomaly_id": anomaly_id},
                {
                    "$inc": {"verified_count": 1},
                    "$set": {
                        "status": "verified",
                        "verified_by": verifier,
                        "verified_at": now_ts,
                        "updated_at": now_ts,
                    },
                },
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
        """
        UPDATE anomalies
        SET verified_count = verified_count + 1,
            status = 'verified',
            verified_by = ?,
            verified_at = ?,
            updated_at = ?
        WHERE anomaly_id = ?
        """,
        (verifier, now_ts, now_ts, anomaly_id),
    )
    conn.commit()
    cursor.execute("SELECT * FROM anomalies WHERE anomaly_id = ?", (anomaly_id,))
    row = cursor.fetchone()
    conn.close()
    return dict(row) if row else None


def compact_existing_anomalies(radius_m: float = CLUSTER_MERGE_RADIUS_M) -> dict:
    """
    Compacts redundant anomalies within `radius_m` (same family: hump vs defect)
    into single averaged cluster records, reducing database size at scale.
    """
    now_ts = time.time()
    merged_count = 0
    before_count = 0
    after_count = 0

    def _compact_docs(docs: List[dict]):
        clusters: List[dict] = []
        to_delete: List[str] = []
        to_update: List[dict] = []
        for doc in docs:
            if doc.get("status") == "resolved":
                clusters.append(doc)
                continue
            lat = float(doc.get("latitude", 0.0) or 0.0)
            lon = float(doc.get("longitude", 0.0) or 0.0)
            is_hump = doc.get("anomaly_type") == "speed_bump"
            matched = None
            for cl in clusters:
                if cl.get("status") == "resolved":
                    continue
                if (cl.get("anomaly_type") == "speed_bump") != is_hump:
                    continue
                if haversine_m(lat, lon, cl["latitude"], cl["longitude"]) <= radius_m:
                    matched = cl
                    break
            if not matched:
                doc["_dirty"] = False
                clusters.append(doc)
                continue

            n1 = int(matched.get("verified_count", 1) or 1)
            n2 = int(doc.get("verified_count", 1) or 1)
            total_n = n1 + n2
            matched["latitude"] = round(((matched["latitude"] * n1) + (lat * n2)) / total_n, 6)
            matched["longitude"] = round(((matched["longitude"] * n1) + (lon * n2)) / total_n, 6)
            matched["peak_vertical_g"] = round(((matched.get("peak_vertical_g", 0.0) * n1) + (doc.get("peak_vertical_g", 0.0) * n2)) / total_n, 3)
            matched["vehicle_speed_kmh"] = round(((matched.get("vehicle_speed_kmh", 0.0) * n1) + (doc.get("vehicle_speed_kmh", 0.0) * n2)) / total_n, 1)
            matched["peak_acoustic_db"] = round(((matched.get("peak_acoustic_db", 0.0) * n1) + (doc.get("peak_acoustic_db", 0.0) * n2)) / total_n, 1)
            matched["verified_count"] = total_n
            matched["anomaly_type"] = _merge_cluster_type(matched.get("anomaly_type", "pothole"), doc.get("anomaly_type", "pothole"))
            matched["confidence"] = min(0.99, round(0.60 + 0.12 * min(total_n, 3), 2))
            matched["severity"] = _recalibrate_cluster_severity(matched["anomaly_type"], matched["peak_vertical_g"], matched["confidence"])
            if doc.get("status") == "verified" and matched.get("status") != "verified":
                matched["status"] = "verified"
                matched["verified_by"] = doc.get("verified_by") or "Merged Verified"
            matched["updated_at"] = now_ts
            matched["_dirty"] = True
            to_delete.append(doc["anomaly_id"])

        for cl in clusters:
            if cl.pop("_dirty", False):
                to_update.append(cl)
        return clusters, to_update, to_delete

    mdb = get_mongo_db()
    if mdb is not None:
        try:
            docs = list(mdb.anomalies.find({}, {"_id": 0}).sort([("verified_count", -1), ("timestamp", 1)]))
            before_count = len(docs)
            clusters, to_update, to_delete = _compact_docs(docs)
            for cl in to_update:
                aid = cl["anomaly_id"]
                mdb.anomalies.update_one({"anomaly_id": aid}, {"$set": {k: v for k, v in cl.items() if k != "anomaly_id"}})
            if to_delete:
                mdb.anomalies.delete_many({"anomaly_id": {"$in": to_delete}})
            merged_count = len(to_delete)
            after_count = len(clusters)
            return {"engine": "MongoDB", "before": before_count, "after": after_count, "merged": merged_count}
        except Exception as e:
            print(f"[NanoNavs DB] MongoDB compaction warning: {e}")

    conn = get_db_connection()
    cursor = conn.cursor()
    docs = [dict(r) for r in cursor.execute("SELECT * FROM anomalies ORDER BY verified_count DESC, timestamp ASC").fetchall()]
    before_count = len(docs)
    clusters, to_update, to_delete = _compact_docs(docs)
    for cl in to_update:
        cursor.execute(
            """
            UPDATE anomalies
            SET anomaly_type = ?, severity = ?, verified_count = ?, confidence = ?,
                peak_vertical_g = ?, vehicle_speed_kmh = ?, peak_acoustic_db = ?,
                latitude = ?, longitude = ?, status = ?, updated_at = ?
            WHERE anomaly_id = ?
            """,
            (
                cl["anomaly_type"], cl["severity"], cl["verified_count"], cl["confidence"],
                cl["peak_vertical_g"], cl["vehicle_speed_kmh"], cl["peak_acoustic_db"],
                cl["latitude"], cl["longitude"], cl["status"], now_ts, cl["anomaly_id"],
            ),
        )
    if to_delete:
        cursor.executemany("DELETE FROM anomalies WHERE anomaly_id = ?", [(aid,) for aid in to_delete])
    conn.commit()
    conn.close()
    return {"engine": "SQLite", "before": before_count, "after": after_count or len(clusters), "merged": len(to_delete)}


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


def validate_password_strength(password: str) -> Optional[str]:
    """Enforces strong password constraints for account registration."""
    if not password or len(password) < 8:
        return "Password must be at least 8 characters long."
    if any(ch.isspace() for ch in password):
        return "Password cannot contain spaces."
    if not any(ch.isupper() for ch in password):
        return "Password must include at least 1 uppercase letter (A-Z)."
    if not any(ch.islower() for ch in password):
        return "Password must include at least 1 lowercase letter (a-z)."
    if not any(ch.isdigit() for ch in password):
        return "Password must include at least 1 number (0-9)."
    if not any(not ch.isalnum() for ch in password):
        return "Password must include at least 1 special character (e.g. @, #, !, $)."
    return None


def create_user(
    username: str,
    email: str,
    password: str,
    full_name: str,
    role: str = "driver",
) -> Tuple[Optional[dict], Optional[str]]:
    """Creates a new user with salted credentials and welcome reward points."""
    username = (username or "").strip().lower()
    if not username or len(username) < 3:
        return None, "Username must be at least 3 characters."
    pw_err = validate_password_strength(password)
    if pw_err:
        return None, pw_err

    email = (email or "").strip().lower()
    if not email:
        email = username if "@" in username else f"{username}@nanonavs.com"
    full_name = (full_name or "").strip() or username

    role_clean = (role or "driver").strip().lower() or "driver"
    is_emp = is_employee_role(role_clean)
    user_id = f"{'EMP' if is_emp else 'USR'}-{uuid.uuid4().hex[:10].upper()}"
    pw_hash, salt = hash_password(password)
    now_str = datetime.now().isoformat()
    now_ts = time.time()
    welcome_points = 0 if is_emp else 5

    user_db = get_mongo_user_db()
    emp_db = get_mongo_employee_db()
    if user_db is not None and emp_db is not None:
        try:
            query = {"$or": [{"username": username}, {"email": email}]}
            if user_db.users.find_one(query) or emp_db.employees.find_one(query):
                return None, "Username or email is already registered."
            doc = {
                "user_id": user_id,
                "username": username,
                "email": email,
                "password_hash": pw_hash,
                "salt": salt,
                "full_name": full_name,
                "role": role_clean,
                "points_balance": welcome_points,
                "km_driven": 0.0,
                "anomalies_reported": 0,
                "last_latitude": None,
                "last_longitude": None,
                "last_seen_at": now_ts,
                "created_at": now_str,
            }
            if is_emp:
                emp_db.employees.insert_one(dict(doc))
            else:
                user_db.users.insert_one(dict(doc))
            return _safe_user_dict(doc), None
        except Exception as e:
            print(f"[NanoNavs DB] MongoDB create_user error: {e}")
            return None, "Database write error while registering user."

    conn = get_db_connection()
    cursor = conn.cursor()

    cursor.execute("SELECT user_id FROM users WHERE username = ? OR email = ?", (username, email))
    if cursor.fetchone():
        conn.close()
        return None, "Username or email is already registered."
    cursor.execute("SELECT user_id FROM employees WHERE username = ? OR email = ?", (username, email))
    if cursor.fetchone():
        conn.close()
        return None, "Username or email is already registered."

    target_table = "employees" if is_emp else "users"
    cursor.execute(
        f"""
        INSERT INTO {target_table} (
            user_id, username, email, password_hash, salt,
            full_name, role, points_balance, km_driven,
            anomalies_reported, last_seen_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0.0, 0, ?, ?)
        """,
        (user_id, username, email, pw_hash, salt, full_name, role_clean, welcome_points, now_ts, now_str),
    )
    conn.commit()

    cursor.execute(f"SELECT * FROM {target_table} WHERE user_id = ?", (user_id,))
    user = _safe_user_dict(dict(cursor.fetchone()))
    conn.close()
    return user, None


def authenticate_user(username_or_email: str, password: str, portal: Optional[str] = None) -> Optional[dict]:
    """
    Validates user or server employee credentials against separated databases:
    - portal='driver'/'user': checks User DB only
    - portal='employee'/'staff'/'admin'/'console': checks Server Employee DB only
    - portal=None: checks User DB then Employee DB
    """
    target = (username_or_email or "").strip().lower()
    if not target or not password:
        return None

    portal_clean = (portal or "").strip().lower()
    check_users = portal_clean in ("", "driver", "user", "mobile")
    check_employees = portal_clean in ("", "employee", "staff", "admin", "console", "server")

    user_db = get_mongo_user_db()
    emp_db = get_mongo_employee_db()
    if user_db is not None and emp_db is not None:
        try:
            row = None
            query = {"$or": [{"username": target}, {"email": target}]}
            if check_users:
                row = user_db.users.find_one(query)
            if not row and check_employees:
                row = emp_db.employees.find_one(query)
            if not row:
                return None
            pw_hash, _ = hash_password(password, salt=row["salt"])
            if pw_hash != row["password_hash"]:
                return None
            return _safe_user_dict(row)
        except Exception as e:
            print(f"[NanoNavs DB] MongoDB authenticate_user error: {e}")
            return None

    conn = get_db_connection()
    cursor = conn.cursor()
    row = None
    if check_users:
        cursor.execute("SELECT * FROM users WHERE username = ? OR email = ?", (target, target))
        row = cursor.fetchone()
    if not row and check_employees:
        cursor.execute("SELECT * FROM employees WHERE username = ? OR email = ?", (target, target))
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
    return _safe_user_dict(row_dict)


def create_session(user_id: str, days: int = 30, account_type: Optional[str] = None) -> str:
    """Generates an authenticated session token in the matching user or employee database."""
    token = secrets.token_hex(32)
    now = time.time()
    expires_at = now + (days * 86400)

    is_emp = account_type == "employee"
    user_db = get_mongo_user_db()
    emp_db = get_mongo_employee_db()
    if user_db is not None and emp_db is not None:
        try:
            if not is_emp and account_type is None:
                is_emp = bool(emp_db.employees.find_one({"user_id": user_id}))
            target_db = emp_db if is_emp else user_db
            target_db.sessions.insert_one({"token": token, "user_id": user_id, "created_at": now, "expires_at": expires_at})
            return token
        except Exception as e:
            print(f"[NanoNavs DB] MongoDB create_session error: {e}")

    conn = get_db_connection()
    cursor = conn.cursor()
    if not is_emp and account_type is None:
        cursor.execute("SELECT 1 FROM employees WHERE user_id = ?", (user_id,))
        is_emp = cursor.fetchone() is not None
    session_table = "employee_sessions" if is_emp else "sessions"
    cursor.execute(
        f"INSERT OR REPLACE INTO {session_table} (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
        (token, user_id, now, expires_at),
    )
    conn.commit()
    conn.close()
    return token


def _ensure_guest_driver_mongo(user_db) -> dict:
    guest = user_db.users.find_one({"user_id": "guest_driver"})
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
        user_db.users.insert_one(dict(guest))
    return guest


def get_user_by_token(token: str) -> Optional[dict]:
    """Retrieves authenticated user or server employee profile from separated DBs given an active session token."""
    if not token:
        return None

    user_db = get_mongo_user_db()
    emp_db = get_mongo_employee_db()
    if user_db is not None and emp_db is not None:
        try:
            if token in ("guest_token", "guest"):
                return _safe_user_dict(_ensure_guest_driver_mongo(user_db))
            now_ts = time.time()
            sess = user_db.sessions.find_one({"token": token, "expires_at": {"$gt": now_ts}})
            if sess:
                user_doc = user_db.users.find_one({"user_id": sess["user_id"]})
                return _safe_user_dict(user_doc) if user_doc else None
            emp_sess = emp_db.sessions.find_one({"token": token, "expires_at": {"$gt": now_ts}})
            if emp_sess:
                emp_doc = emp_db.employees.find_one({"user_id": emp_sess["user_id"]})
                return _safe_user_dict(emp_doc) if emp_doc else None
            return None
        except Exception as e:
            print(f"[NanoNavs DB] MongoDB get_user_by_token error: {e}")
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
    if session:
        cursor.execute("SELECT * FROM users WHERE user_id = ?", (session["user_id"],))
        row = cursor.fetchone()
        conn.close()
        return _safe_user_dict(dict(row)) if row else None

    cursor.execute("SELECT * FROM employee_sessions WHERE token = ? AND expires_at > ?", (token, now))
    emp_session = cursor.fetchone()
    if emp_session:
        cursor.execute("SELECT * FROM employees WHERE user_id = ?", (emp_session["user_id"],))
        row = cursor.fetchone()
        conn.close()
        return _safe_user_dict(dict(row)) if row else None

    conn.close()
    return None


def delete_session(token: str):
    """Logs out user or employee by destroying the session token in separated DBs."""
    user_db = get_mongo_user_db()
    emp_db = get_mongo_employee_db()
    if user_db is not None and emp_db is not None:
        try:
            user_db.sessions.delete_one({"token": token})
            emp_db.sessions.delete_one({"token": token})
            return
        except Exception:
            pass

    try:
        conn = get_db_connection()
        cursor = conn.cursor()
        cursor.execute("DELETE FROM sessions WHERE token = ?", (token,))
        cursor.execute("DELETE FROM employee_sessions WHERE token = ?", (token,))
        conn.commit()
        conn.close()
    except Exception:
        pass


def get_user_by_id(user_id: str) -> Optional[dict]:
    """Retrieves user or server employee profile by ID."""
    user_db = get_mongo_user_db()
    emp_db = get_mongo_employee_db()
    if user_db is not None and emp_db is not None:
        try:
            if user_id == "guest_driver":
                return _safe_user_dict(_ensure_guest_driver_mongo(user_db))
            doc = user_db.users.find_one({"user_id": user_id}) or emp_db.employees.find_one({"user_id": user_id})
            return _safe_user_dict(doc)
        except Exception:
            pass

    conn = get_db_connection()
    cursor = conn.cursor()
    cursor.execute("SELECT * FROM users WHERE user_id = ?", (user_id,))
    row = cursor.fetchone()
    if not row:
        cursor.execute("SELECT * FROM employees WHERE user_id = ?", (user_id,))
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
    user_db = get_mongo_user_db()
    emp_db = get_mongo_employee_db()
    if user_db is not None and emp_db is not None:
        try:
            if user_id == "guest_driver":
                _ensure_guest_driver_mongo(user_db)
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

            doc = user_db.users.find_one_and_update(
                {"user_id": user_id},
                update_doc,
                return_document=True,
            )
            if not doc:
                doc = emp_db.employees.find_one_and_update(
                    {"user_id": user_id},
                    update_doc,
                    return_document=True,
                )
            return _safe_user_dict(doc)
        except Exception as e:
            print(f"[NanoNavs DB] MongoDB calibrate_user error: {e}")

    conn = get_db_connection()
    cursor = conn.cursor()
    target_table = "users"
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
            cursor.execute("SELECT * FROM employees WHERE user_id = ?", (user_id,))
            row = cursor.fetchone()
            if row:
                target_table = "employees"
            else:
                conn.close()
                return None

    new_km = round(float(row["km_driven"] or 0.0) + float(delta_km or 0.0), 2)
    new_anom = int(row["anomalies_reported"] or 0) + int(delta_anomalies or 0)
    new_pts = int(row["points_balance"] or 0) + int(delta_points or 0)
    new_lat = float(latitude) if latitude is not None else row["last_latitude"]
    new_lon = float(longitude) if longitude is not None else row["last_longitude"]

    cursor.execute(
        f"""
        UPDATE {target_table}
        SET km_driven = ?, anomalies_reported = ?, points_balance = ?,
            last_latitude = ?, last_longitude = ?, last_seen_at = ?
        WHERE user_id = ?
        """,
        (new_km, new_anom, new_pts, new_lat, new_lon, now_ts, user_id),
    )
    conn.commit()
    cursor.execute(f"SELECT * FROM {target_table} WHERE user_id = ?", (user_id,))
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
    """Redeems a coupon using user's accumulated NanoPoints (persisted in User DB)."""
    mdb = get_mongo_db()
    user_db = get_mongo_user_db()
    emp_db = get_mongo_employee_db()
    if mdb is not None and user_db is not None:
        try:
            target_coll = user_db.users
            user_row = user_db.users.find_one({"user_id": user_id})
            if not user_row and emp_db is not None:
                user_row = emp_db.employees.find_one({"user_id": user_id})
                if user_row:
                    target_coll = emp_db.employees
            if not user_row:
                if user_id == "guest_driver":
                    user_row = _ensure_guest_driver_mongo(user_db)
                    target_coll = user_db.users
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
            target_coll.update_one({"user_id": user_id}, {"$set": {"points_balance": new_balance}})

            redemption_id = f"RDM-{uuid.uuid4().hex[:10].upper()}"
            code_suffix = secrets.token_hex(3).upper()
            prefix = coupon["title"][:4].upper().replace("₹", "").replace(" ", "")
            promo_code = f"NANONAV-{prefix}-{code_suffix}"
            now_str = datetime.now().isoformat()
            expiry_str = datetime.fromtimestamp(time.time() + (coupon["expiry_days"] * 86400)).isoformat()

            user_db.user_coupons.insert_one({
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
    user_db = get_mongo_user_db()
    if mdb is not None and user_db is not None:
        try:
            user_redemptions = list(user_db.user_coupons.find({"user_id": user_id}, {"_id": 0}).sort("redeemed_at", -1))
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
    """Seed initial driver account into the SQLite users table."""
    now_str = datetime.now().isoformat()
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


def seed_baseline_employees(cursor: sqlite3.Cursor):
    """Seed initial server administrator account into the SQLite employees table."""
    now_str = datetime.now().isoformat()
    admin_pw, admin_salt = hash_password("admin123")
    cursor.execute(
        """
        INSERT OR IGNORE INTO employees (
            user_id, username, email, password_hash, salt,
            full_name, role, points_balance, km_driven, anomalies_reported, created_at
        ) VALUES ('USR-ADMIN-01', 'admin', 'admin@nanonavs.internal', ?, ?, 'Server Platform Admin', 'admin', 9, 120.0, 14, ?)
        """,
        (admin_pw, admin_salt, now_str),
    )


def seed_baseline_coupons(cursor: sqlite3.Cursor):
    """Upsert rewards marketplace coupons with 2x+ calibrated pricing."""
    for c in CANONICAL_COUPONS:
        cursor.execute(
            """
            INSERT INTO coupons (
                coupon_id, title, brand, category, points_cost,
                discount_val, description, icon, expiry_days
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(coupon_id) DO UPDATE SET
                title = excluded.title,
                brand = excluded.brand,
                category = excluded.category,
                points_cost = excluded.points_cost,
                discount_val = excluded.discount_val,
                description = excluded.description,
                icon = excluded.icon,
                expiry_days = excluded.expiry_days
            """,
            (
                c["coupon_id"],
                c["title"],
                c["brand"],
                c["category"],
                c["points_cost"],
                c["discount_val"],
                c["description"],
                c["icon"],
                c["expiry_days"],
            ),
        )


# Run initialization on import
init_db()
