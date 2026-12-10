# File: bus-api.py
# Date: December 9, 2026
# Name: pkd
# Description: Fetches Edmonton GTFS-RT VehiclePositions and TripUpdates,
#              maintains a self-learning ~100m speed baseline, and writes
#              rolling 24-hour congestion snapshots to public/history.json.

import json
import math
import os
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
import requests
from google.transit import gtfs_realtime_pb2

VEHICLE_URL = "http://gtfs.edmonton.ca/TMGTFSRealTimeWebService/Vehicle/VehiclePositions.pb"
TRIP_UPDATE_URL = "http://gtfs.edmonton.ca/TMGTFSRealTimeWebService/TripUpdate/TripUpdates.pb"

HISTORY_FILE = "public/history.json"
BASELINE_FILE = "public/baseline.json"

MAX_HOURS = 24            # Rolling hours kept in history.json
MIN_BASELINE_SAMPLES = 5  # Samples needed before trusting a cell's normal speed
MAX_CELL_SAMPLES = 30     # Rolling speed samples retained per ~100m grid cell


def fetch_gtfs_feed(url):
    try:
        response = requests.get(url, timeout=15)
        response.raise_for_status()
        feed = gtfs_realtime_pb2.FeedMessage()
        feed.ParseFromString(response.content)
        return feed.entity
    except Exception as e:
        print(f"GTFS API Fetch Error ({url}): {e}")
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
            # ETS TripUpdates may provide delay on departure without arrival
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


def load_json(path, default):
    if os.path.exists(path):
        try:
            with open(path, "r", encoding="utf-8") as f:
                return json.load(f)
        except (json.JSONDecodeError, OSError):
            return default
    return default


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
    # Case 1: Area has a learned baseline
    if normal_speed is not None and normal_speed >= 10.0:
        ratio = speed_kmh / normal_speed
        if ratio < 0.50 or (ratio < 0.65 and delay_sec is not None and delay_sec >= 180):
            return 1.0  # Heavy congestion
        if ratio < 0.75 or (ratio < 0.85 and delay_sec is not None and delay_sec >= 240):
            return 0.6  # Slow / delayed
        return 0.2      # Normal flow for this area

    # Case 2: Learning phase — rely on schedule delay + speed so steady slow zones stay normal
    if delay_sec is not None:
        if (speed_kmh < 20 and delay_sec >= 180) or (speed_kmh < 30 and delay_sec >= 360):
            return 1.0  # Slow AND 3–6+ min late
        if (speed_kmh < 25 and delay_sec >= 60) or (speed_kmh < 40 and delay_sec >= 180):
            return 0.6  # Moderately delayed
        return 0.2      # Moving steadily / on time

    # Case 3: Neither baseline nor schedule delay available yet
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

        # ~100m grid cell key
        cell_key = f"{round(lat, 3):.3f},{round(lon, 3):.3f}"
        samples = baseline.get(cell_key, [])

        # Compute normal speed from existing history before appending this run
        normal_speed = (
            round(percentile(samples, 80), 1)
            if len(samples) >= MIN_BASELINE_SAMPLES
            else None
        )

        # Update rolling baseline for this cell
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

        # Compact record:
        # [lat, lon, intensity, speed_kmh, route_id, bus_id, normal_speed, delay_sec]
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

    history = load_json(HISTORY_FILE, [])
    history = [h for h in history if h.get("hour_key") != snapshot["hour_key"]]
    history.append(snapshot)
    history.sort(key=lambda x: x["timestamp"])
    history = history[-MAX_HOURS:]

    with open(HISTORY_FILE, "w", encoding="utf-8") as f:
        json.dump(history, f, separators=(",", ":"))

    with open(BASELINE_FILE, "w", encoding="utf-8") as f:
        json.dump(baseline, f, separators=(",", ":"))

    learned_cells = sum(1 for s in baseline.values() if len(s) >= MIN_BASELINE_SAMPLES)
    print(
        f"Success: Saved {len(snapshot['vehicles'])} buses for {snapshot['label']} "
        f"({len(history)} hours in history, {learned_cells}/{len(baseline)} grid cells calibrated)."
    )


if __name__ == "__main__":
    vehicle_entities = fetch_gtfs_feed(VEHICLE_URL)
    if vehicle_entities:
        trip_entities = fetch_gtfs_feed(TRIP_UPDATE_URL)
        trip_delays = extract_trip_delays(trip_entities)
        baseline = load_json(BASELINE_FILE, {})
        snap = build_snapshot(vehicle_entities, trip_delays, baseline)
        save_outputs(snap, baseline)
    else:
        print("No vehicle telemetry data retrieved.")
