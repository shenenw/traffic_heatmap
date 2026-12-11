# File: bus-api.py
# Date: December 10, 2026
# Name: pkd
# Description: Fetches Edmonton GTFS-RT VehiclePositions and TripUpdates over HTTPS,
#              maintains a self-learning ~100m speed baseline, and writes a
#              24-hour circular buffer of hourly snapshots to public/history.json.

import json
import math
import os
import sys
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry
from google.transit import gtfs_realtime_pb2

VEHICLE_URL = "https://gtfs.edmonton.ca/TMGTFSRealTimeWebService/Vehicle/VehiclePositions.pb"
TRIP_UPDATE_URL = "https://gtfs.edmonton.ca/TMGTFSRealTimeWebService/TripUpdate/TripUpdates.pb"

HISTORY_FILE = "public/history.json"
BASELINE_FILE = "public/baseline.json"

MAX_HOURS = 24            # Circular buffer size (24 hourly slots; 25th overwrites 1st)
MIN_BASELINE_SAMPLES = 5  # Samples needed before trusting a cell's normal speed
MAX_CELL_SAMPLES = 30     # Rolling speed samples retained per ~100m grid cell


def build_http_session():
    session = requests.Session()
    retries = Retry(
        total=3,
        backoff_factor=1.5,
        status_forcelist=[429, 500, 502, 503, 504],
        allowed_methods=["GET"],
    )
    session.mount("https://", HTTPAdapter(max_retries=retries))
    session.mount("http://", HTTPAdapter(max_retries=retries))
    session.headers.update({
        "User-Agent": "EdmontonTrafficHeatmap/1.0 (+https://github.com/shenenw/traffic_heatmap)",
        "Accept": "application/x-protobuf, application/octet-stream, */*",
    })
    return session


def fetch_gtfs_feed(session, url):
    try:
        response = session.get(url, timeout=25)
        response.raise_for_status()
        feed = gtfs_realtime_pb2.FeedMessage()
        feed.ParseFromString(response.content)
        return feed.entity
    except Exception as e:
        print(f"GTFS API Fetch Error ({url}): {e}", file=sys.stderr)
        return None


def extract_trip_delays(trip_entities):
    """Map trip_id -> schedule delay in seconds (positive = late, negative = early)."""
    delays = {}
    if not trip_entities:
        return delays

    for entity in trip_entities:
        if not entity.HasField("trip_update"):
            continue
        tu = entity.trip_update
        trip_id = tu.trip.trip_id if tu.HasField("trip") else ""
        if not trip_id:
            continue

        delay_sec = None
        if tu.HasField("delay"):
            delay_sec = tu.delay
        else:
            for stu in tu.stop_time_update:
                if stu.HasField("arrival") and stu.arrival.HasField("delay"):
                    delay_sec = stu.arrival.delay
                    break
                if stu.HasField("departure") and stu.departure.HasField("delay"):
                    delay_sec = stu.departure.delay
                    break

        if delay_sec is not None:
            delays[trip_id] = int(delay_sec)

    return delays


def load_json_typed(path, expected_type, default_factory):
    """Load JSON and guarantee the root type matches expected_type (list or dict)."""
    if os.path.exists(path):
        try:
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, expected_type):
                return data
            print(f"Warning: {path} had type {type(data).__name__}, resetting to {expected_type.__name__}.")
        except (json.JSONDecodeError, OSError) as e:
            print(f"Warning: Could not parse {path} ({e}), resetting.")
    return default_factory()


def percentile(values, p):
    """Return the p-th percentile (0..100) of a non-empty list of numbers."""
    ordered = sorted(values)
    idx = (len(ordered) - 1) * (p / 100.0)
    lo = math.floor(idx)
    hi = math.ceil(idx)
    if lo == hi:
        return ordered[lo]
    return ordered[lo] + (ordered[hi] - ordered[lo]) * (idx - lo)


def calculate_congestion(speed_kmh, normal_speed, delay_sec):
    """
    Score congestion from 0.2 (normal flow) to 1.0 (heavy congestion)
    using the area's learned normal speed and/or schedule delay.
    """
    if normal_speed is not None and normal_speed >= 10.0:
        ratio = speed_kmh / normal_speed
        if ratio < 0.50 or (ratio < 0.65 and delay_sec is not None and delay_sec >= 180):
            return 1.0
        if ratio < 0.75 or (ratio < 0.85 and delay_sec is not None and delay_sec >= 240):
            return 0.6
        return 0.2

    if delay_sec is not None:
        if (speed_kmh < 20 and delay_sec >= 180) or (speed_kmh < 30 and delay_sec >= 360):
            return 1.0
        if (speed_kmh < 25 and delay_sec >= 60) or (speed_kmh < 40 and delay_sec >= 180):
            return 0.6
        return 0.2

    if speed_kmh < 15:
        return 0.6
    if speed_kmh < 35:
        return 0.4
    return 0.2


def build_snapshot(vehicle_entities, trip_delays, baseline):
    vehicles = []

    for entity in vehicle_entities:
        if not entity.HasField("vehicle") or not entity.vehicle.HasField("position"):
            continue

        pos = entity.vehicle.position
        speed_ms = pos.speed if pos.HasField("speed") else 0.0
        speed_kmh = speed_ms * 3.6

        # Filter GPS spikes and stopped/dwelling buses
        if speed_kmh > 110 or speed_kmh < 7.0:
            continue

        lat = round(pos.latitude, 5)
        lon = round(pos.longitude, 5)

        cell_key = f"{round(lat, 3):.3f},{round(lon, 3):.3f}"
        raw_samples = baseline.get(cell_key, [])
        samples = [s for s in raw_samples if isinstance(s, (int, float))] if isinstance(raw_samples, list) else []

        normal_speed = (
            round(percentile(samples, 80), 1)
            if len(samples) >= MIN_BASELINE_SAMPLES
            else None
        )

        samples.append(round(speed_kmh, 1))
        baseline[cell_key] = samples[-MAX_CELL_SAMPLES:]

        trip = entity.vehicle.trip if entity.vehicle.HasField("trip") else None
        trip_id = trip.trip_id if trip and trip.trip_id else ""
        route_id = trip.route_id if trip and trip.route_id else "N/A"
        bus_id = (
            entity.vehicle.vehicle.label or entity.vehicle.vehicle.id
            if entity.vehicle.HasField("vehicle")
            else "Unknown"
        )

        delay_sec = trip_delays.get(trip_id) if trip_id else None
        intensity = calculate_congestion(speed_kmh, normal_speed, delay_sec)

        vehicles.append([
            lat,
            lon,
            intensity,
            round(speed_kmh, 1),
            route_id,
            bus_id,
            normal_speed,
            delay_sec,
        ])

    now_utc = datetime.now(timezone.utc)
    now_edm = now_utc.astimezone(ZoneInfo("America/Edmonton"))

    return {
        "hour_key": now_edm.strftime("%Y-%m-%d %H:00"),
        "label": now_edm.strftime("%b %d, %I:%M %p %Z"),
        "timestamp": now_utc.isoformat(),
        "vehicles": vehicles,
    }


def save_outputs(snapshot, baseline):
    os.makedirs("public", exist_ok=True)

    raw_history = load_json_typed(HISTORY_FILE, list, list)

    # Keep only valid dict snapshots from earlier hours
    history_by_hour = {}
    for entry in raw_history:
        if isinstance(entry, dict) and isinstance(entry.get("hour_key"), str):
            history_by_hour[entry["hour_key"]] = entry

    # Insert/update current hour slot, sort chronologically by hour_key, cap at 24 hours
    history_by_hour[snapshot["hour_key"]] = snapshot
    ordered_keys = sorted(history_by_hour.keys())[-MAX_HOURS:]
    history = [history_by_hour[k] for k in ordered_keys]

    with open(HISTORY_FILE, "w", encoding="utf-8") as f:
        json.dump(history, f, separators=(",", ":"))

    with open(BASELINE_FILE, "w", encoding="utf-8") as f:
        json.dump(baseline, f, separators=(",", ":"))

    learned_cells = sum(
        1 for s in baseline.values()
        if isinstance(s, list) and len(s) >= MIN_BASELINE_SAMPLES
    )
    print(
        f"Success: Saved {len(snapshot['vehicles'])} buses for {snapshot['label']} "
        f"[slot {snapshot['hour_key']}] — {len(history)}/{MAX_HOURS} hourly slots stored, "
        f"{learned_cells}/{len(baseline)} grid cells calibrated."
    )


if __name__ == "__main__":
    session = build_http_session()
    vehicle_entities = fetch_gtfs_feed(session, VEHICLE_URL)

    if vehicle_entities is None:
        print("Fatal: VehiclePositions feed could not be fetched.", file=sys.stderr)
        sys.exit(1)

    if len(vehicle_entities) == 0:
        print("Notice: Feed returned 0 active vehicle entities (overnight/service gap). Skipping overwrite.")
        sys.exit(0)

    trip_entities = fetch_gtfs_feed(session, TRIP_UPDATE_URL)
    trip_delays = extract_trip_delays(trip_entities)
    baseline = load_json_typed(BASELINE_FILE, dict, dict)
    snap = build_snapshot(vehicle_entities, trip_delays, baseline)
    save_outputs(snap, baseline)
