# File: bus-api.py
# Description: Fetches GTFS-RT bus positions, filters stopped/errant data,
#              and maintains a rolling 24-hour JSON history for the traffic heatmap.

import json
import os
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
import requests
from google.transit import gtfs_realtime_pb2

HISTORY_FILE = "public/history.json"
MAX_HOURS = 24  # Number of hourly snapshots to keep


def fetch_live_bus_positions():
    url = "http://gtfs.edmonton.ca/TMGTFSRealTimeWebService/Vehicle/VehiclePositions.pb"
    try:
        response = requests.get(url, timeout=15)
        response.raise_for_status()

        feed = gtfs_realtime_pb2.FeedMessage()
        feed.ParseFromString(response.content)
        return feed.entity
    except Exception as e:
        print(f"GTFS API Fetch Error: {e}")
        return None


def build_snapshot(entities):
    vehicles = []

    for entity in entities:
        if not entity.HasField("vehicle") or not entity.vehicle.HasField("position"):
            continue

        pos = entity.vehicle.position
        speed_ms = pos.speed if pos.HasField("speed") else 0.0
        speed_kmh = speed_ms * 3.6

        # --- TELEMETRY FILTERS ---
        if speed_kmh > 110 or speed_kmh < 7.0:
            continue

        if speed_kmh < 20:
            intensity = 1.0   # Heavy congestion
        elif speed_kmh < 40:
            intensity = 0.6   # Moderate delay
        else:
            intensity = 0.2   # Free-flowing

        route_id = (
            entity.vehicle.trip.route_id
            if entity.vehicle.HasField("trip") and entity.vehicle.trip.route_id
            else "N/A"
        )
        bus_id = (
            entity.vehicle.vehicle.label or entity.vehicle.vehicle.id
            if entity.vehicle.HasField("vehicle")
            else "Unknown"
        )

        # Compact keys to keep history.json small:
        # [lat, lon, intensity, speed_kmh, route_id, bus_id]
        vehicles.append([
            round(pos.latitude, 5),
            round(pos.longitude, 5),
            intensity,
            round(speed_kmh, 1),
            route_id,
            bus_id,
        ])

    now_utc = datetime.now(timezone.utc)
    now_edm = now_utc.astimezone(ZoneInfo("America/Edmonton"))

    return {
        "hour_key": now_edm.strftime("%Y-%m-%d %H:00"),
        "label": now_edm.strftime("%b %d, %I:%M %p %Z"),
        "timestamp": now_utc.isoformat(),
        "vehicles": vehicles,
    }


def save_history(snapshot):
    os.makedirs("public", exist_ok=True)
    history = []

    if os.path.exists(HISTORY_FILE):
        try:
            with open(HISTORY_FILE, "r", encoding="utf-8") as f:
                history = json.load(f)
        except (json.JSONDecodeError, OSError):
            history = []

    # Replace snapshot if the same hour already exists; otherwise append
    history = [h for h in history if h.get("hour_key") != snapshot["hour_key"]]
    history.append(snapshot)

    # Sort chronologically and keep only the latest MAX_HOURS entries
    history.sort(key=lambda x: x["timestamp"])
    history = history[-MAX_HOURS:]

    with open(HISTORY_FILE, "w", encoding="utf-8") as f:
        json.dump(history, f, separators=(",", ":"))

    print(
        f"Success: Saved {len(snapshot['vehicles'])} buses for {snapshot['label']} "
        f"({len(history)} hours in history)."
    )


if __name__ == "__main__":
    raw_positions = fetch_live_bus_positions()
    if raw_positions:
        snap = build_snapshot(raw_positions)
        save_history(snap)
    else:
        print("No telemetry data retrieved.")
