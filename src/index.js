/* ==========================================================================
   File: src/index.js
   Date: December 11, 2026
   Description: Cloudflare Worker that provides live transit congestion,
                maintains a 48-slot (24-hour) circular buffer in KV via cron,
                and serves frontend assets from ./public/.

   ==========================================================================
   CONGESTION & STATION-EXCLUSION ALGORITHM
   ==========================================================================
   ETS GTFS-RT feeds do not populate `congestion_level` and rarely populate
   `current_status` (~1–2% of buses). At any instant, ~45–55% of buses report
   < 7 km/h due to transit center layovers, passenger boarding, or red lights.

   To separate real road congestion from transit stations and routine stops,
   each bus passes through a 5-stage pipeline:

     1. GPS Spike Cutoff:
        Drop any reading > 110 km/h.

     2. Actively Moving Buses (>= 7 km/h):
        Score immediately using instantaneous speed.

     3. Layover & Stale-Trip Exclusion (for buses < 7 km/h):
        Drop if:
          - currentStatus === 1 (STOPPED_AT, when populated), OR
          - currentStopSequence <= 1 (trip-start layover at a transit hub), OR
          - delaySec > 1800 (30+ min late; typically stalled/garaged/stale).

     4. Short-Window Movement Check (for remaining mid-route buses < 7 km/h):
        Compare current GPS position to the bus's cached anchor from 45–240 s
        earlier (stored in Worker isolate memory — zero KV writes):
          - No anchor or displacement < 50 m -> Drop (likely parked/layover).
          - Displacement >= 50 m -> Compute effective speed = (dist / dt) * 3.6.
            • Fast recovery (e.g., 24 km/h) -> scores Normal (prevents false
              red dots from late buses briefly stopped at a red light).
            • Slow crawl (e.g., 9 km/h) -> scores Slow/Congested.
            • If effective speed is still < 7 km/h, require delaySec >= 180
              (3+ min late) to confirm congestion.

     5. Baseline & Delay Scoring:
        Compare effective speed against the ~100 m cell's 80th-percentile
        normal speed (baseline.json) and live schedule delay (TripUpdates.pb)
        to assign intensity: 1.0 (Red), 0.6 (Orange), or 0.2 (Blue).
   ========================================================================== */

const VEHICLE_URLS = [
  "http://gtfs.edmonton.ca/TMGTFSRealTimeWebService/Vehicle/VehiclePositions.pb",
  "https://gtfs.edmonton.ca/TMGTFSRealTimeWebService/Vehicle/VehiclePositions.pb"
];

const TRIP_UPDATE_URLS = [
  "http://gtfs.edmonton.ca/TMGTFSRealTimeWebService/TripUpdate/TripUpdates.pb",
  "https://gtfs.edmonton.ca/TMGTFSRealTimeWebService/TripUpdate/TripUpdates.pb"
];

// Tuning constants for station exclusion & short-window movement recovery
const MIN_MOVING_SPEED_KMH = 7.0;
const MAX_VALID_SPEED_KMH = 110.0;
const MAX_STOPPED_DELAY_SEC = 1800;    // Ignore stopped buses > 30 min late (stale/garaged)
const MIN_CREEP_CONFIRM_DELAY_SEC = 180; // Require 3+ min delay if recovered avg speed < 7 km/h
const MIN_TRACK_WINDOW_MS = 45 * 1000;   // Minimum 45 s between GPS samples
const MAX_TRACK_WINDOW_MS = 240 * 1000;  // Maximum 4 min between GPS samples
const MIN_DISPLACEMENT_METERS = 50;      // < 50 m over 45–240 s = parked / terminal layover

let cachedBaseline = null;

// In-memory anchor map: busId -> { lat, lon, ts }
const prevBusPositions = new Map();

/* --- Minimal Protobuf Wire Reader for GTFS-RT (.pb) --- */
class PbReader {
  constructor(bytes, start = 0, end = bytes.length) {
    this.b = bytes;
    this.p = start;
    this.end = end;
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  eof() {
    return this.p >= this.end;
  }
  varint() {
    let val = 0n, shift = 0n;
    while (this.p < this.end) {
      const byte = BigInt(this.b[this.p++]);
      val |= (byte & 0x7fn) << shift;
      if ((byte & 0x80n) === 0n) {
        return Number(BigInt.asIntN(32, val));
      }
      shift += 7n;
    }
    return Number(BigInt.asIntN(32, val));
  }
  float32() {
    const v = this.dv.getFloat32(this.p, true);
    this.p += 4;
    return v;
  }
  sub() {
    const len = this.varint();
    const s = this.p;
    this.p = Math.min(this.end, s + len);
    return new PbReader(this.b, s, this.p);
  }
  str() {
    const len = this.varint();
    const s = this.p;
    this.p = Math.min(this.end, s + len);
    return new TextDecoder().decode(this.b.subarray(s, this.p));
  }
  skip(wireType) {
    if (wireType === 0) {
      this.varint();
    } else if (wireType === 1) {
      this.p += 8;
    } else if (wireType === 2) {
      const len = this.varint();
      this.p = Math.min(this.end, this.p + len);
    } else if (wireType === 5) {
      this.p += 4;
    } else {
      throw new Error("Unsupported wire type " + wireType);
    }
  }
}

function parseTripDescriptor(r) {
  let tripId = "", routeId = "";
  while (!r.eof()) {
    const tag = r.varint();
    const field = tag >>> 3, wire = tag & 7;
    if (field === 1 && wire === 2) tripId = r.str();
    else if (field === 5 && wire === 2) routeId = r.str();
    else r.skip(wire);
  }
  return { tripId, routeId };
}

function parseStopTimeEvent(r) {
  let delay = null;
  while (!r.eof()) {
    const tag = r.varint();
    const field = tag >>> 3, wire = tag & 7;
    if (field === 1 && wire === 0) delay = r.varint();
    else r.skip(wire);
  }
  return delay;
}

function parseStopTimeUpdate(r) {
  let arrDelay = null, depDelay = null;
  while (!r.eof()) {
    const tag = r.varint();
    const field = tag >>> 3, wire = tag & 7;
    if (field === 2 && wire === 2) arrDelay = parseStopTimeEvent(r.sub());
    else if (field === 3 && wire === 2) depDelay = parseStopTimeEvent(r.sub());
    else r.skip(wire);
  }
  return arrDelay !== null ? arrDelay : depDelay;
}

function parseTripUpdatesFeed(bytes) {
  const delays = new Map();
  const root = new PbReader(bytes);
  while (!root.eof()) {
    const tag = root.varint();
    const field = tag >>> 3, wire = tag & 7;
    if (field === 2 && wire === 2) {
      const ent = root.sub();
      while (!ent.eof()) {
        const etag = ent.varint();
        const ef = etag >>> 3, ew = etag & 7;
        if (ef === 3 && ew === 2) {
          const tu = ent.sub();
          let tripId = "", topDelay = null, firstStuDelay = null;
          while (!tu.eof()) {
            const ttag = tu.varint();
            const tf = ttag >>> 3, tw = ttag & 7;
            if (tf === 1 && tw === 2) tripId = parseTripDescriptor(tu.sub()).tripId;
            else if (tf === 2 && tw === 2) {
              const d = parseStopTimeUpdate(tu.sub());
              if (firstStuDelay === null && d !== null) firstStuDelay = d;
            } else if (tf === 5 && tw === 0) topDelay = tu.varint();
            else tu.skip(tw);
          }
          const finalDelay = topDelay !== null ? topDelay : firstStuDelay;
          if (tripId && finalDelay !== null) delays.set(tripId, finalDelay);
        } else ent.skip(ew);
      }
    } else root.skip(wire);
  }
  return delays;
}

function parsePosition(r) {
  let lat = null, lon = null, speedMs = 0;
  while (!r.eof()) {
    const tag = r.varint();
    const field = tag >>> 3, wire = tag & 7;
    if (field === 1 && wire === 5) lat = r.float32();
    else if (field === 2 && wire === 5) lon = r.float32();
    else if (field === 5 && wire === 5) speedMs = r.float32();
    else r.skip(wire);
  }
  return { lat, lon, speedMs };
}

function parseVehicleDescriptor(r) {
  let id = "", label = "";
  while (!r.eof()) {
    const tag = r.varint();
    const field = tag >>> 3, wire = tag & 7;
    if (field === 1 && wire === 2) id = r.str();
    else if (field === 2 && wire === 2) label = r.str();
    else r.skip(wire);
  }
  return label || id || "Unknown";
}

function parseVehiclesFeed(bytes) {
  const list = [];
  const root = new PbReader(bytes);
  while (!root.eof()) {
    const tag = root.varint();
    const field = tag >>> 3, wire = tag & 7;
    if (field === 2 && wire === 2) {
      const ent = root.sub();
      while (!ent.eof()) {
        const etag = ent.varint();
        const ef = etag >>> 3, ew = etag & 7;
        if (ef === 4 && ew === 2) {
          const vp = ent.sub();
          let trip = { tripId: "", routeId: "N/A" };
          let pos = null, busId = "Unknown";
          let currentStopSequence = null;
          let currentStatus = null;

          while (!vp.eof()) {
            const vtag = vp.varint();
            const vf = vtag >>> 3, vw = vtag & 7;
            if (vf === 1 && vw === 2) trip = parseTripDescriptor(vp.sub());
            else if (vf === 2 && vw === 2) pos = parsePosition(vp.sub());
            else if (vf === 3 && vw === 0) currentStopSequence = vp.varint();
            else if (vf === 4 && vw === 0) currentStatus = vp.varint();
            else if (vf === 8 && vw === 2) busId = parseVehicleDescriptor(vp.sub());
            else vp.skip(vw);
          }
          if (pos && pos.lat !== null && pos.lon !== null) {
            list.push({
              lat: pos.lat,
              lon: pos.lon,
              speedMs: pos.speedMs || 0,
              tripId: trip.tripId,
              routeId: trip.routeId,
              busId,
              currentStopSequence,
              currentStatus
            });
          }
        } else ent.skip(ew);
      }
    } else root.skip(wire);
  }
  return list;
}

/* --- Geometry & Statistics Helpers --- */
function haversineMeters(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function percentile(values, p) {
  const ordered = [...values].sort((a, b) => a - b);
  const idx = (ordered.length - 1) * (p / 100);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return ordered[lo];
  return ordered[lo] + (ordered[hi] - ordered[lo]) * (idx - lo);
}

/* --- Stage 1–4: Effective Speed & Station-Exclusion Resolver --- */
function resolveEffectiveSpeed(vehicle, delaySec, nowMs) {
  const instSpeedKmh = vehicle.speedMs * 3.6;

  // Stage 1: Discard impossible GPS speed spikes
  if (instSpeedKmh > MAX_VALID_SPEED_KMH) return null;

  // Read prior position anchor before refreshing it
  const prev = prevBusPositions.get(vehicle.busId);

  // Refresh anchor only if missing or at least MIN_TRACK_WINDOW_MS old,
  // so rapid manual refreshes don't erase the 45–240 s comparison window.
  if (!prev || (nowMs - prev.ts) >= MIN_TRACK_WINDOW_MS) {
    prevBusPositions.set(vehicle.busId, {
      lat: vehicle.lat,
      lon: vehicle.lon,
      ts: nowMs
    });
  }

  // Stage 2: Actively moving buses are scored directly
  if (instSpeedKmh >= MIN_MOVING_SPEED_KMH) {
    return instSpeedKmh;
  }

  // Stage 3: Exclude transit-station layovers & stale/garaged trips
  if (vehicle.currentStatus === 1) return null; // Explicit STOPPED_AT
  if (vehicle.currentStopSequence !== null && vehicle.currentStopSequence <= 1) return null;
  if (delaySec !== null && delaySec > MAX_STOPPED_DELAY_SEC) return null;

  // Stage 4: Short-window displacement check for paused/creeping mid-route buses
  if (!prev) return null;
  const dtMs = nowMs - prev.ts;
  if (dtMs < MIN_TRACK_WINDOW_MS || dtMs > MAX_TRACK_WINDOW_MS) return null;

  const distMeters = haversineMeters(prev.lat, prev.lon, vehicle.lat, vehicle.lon);
  if (distMeters < MIN_DISPLACEMENT_METERS) {
    // Bus stayed within 50 m for 45–240 s -> likely terminal layover or parked
    return null;
  }

  const avgSpeedKmh = (distMeters / (dtMs / 1000)) * 3.6;
  if (avgSpeedKmh > MAX_VALID_SPEED_KMH) return null;

  // If even the multi-minute average is < 7 km/h, require 3+ min schedule delay
  if (avgSpeedKmh < MIN_MOVING_SPEED_KMH && (delaySec === null || delaySec < MIN_CREEP_CONFIRM_DELAY_SEC)) {
    return null;
  }

  return avgSpeedKmh;
}

function prunePositionCache(nowMs) {
  const expiryMs = MAX_TRACK_WINDOW_MS + 60 * 1000;
  for (const [busId, entry] of prevBusPositions.entries()) {
    if (nowMs - entry.ts > expiryMs) {
      prevBusPositions.delete(busId);
    }
  }
}

/* --- Stage 5: Congestion Intensity Scoring --- */
function calculateCongestion(speedKmh, normalSpeed, delaySec) {
  if (normalSpeed !== null && normalSpeed >= 10.0) {
    const ratio = speedKmh / normalSpeed;
    if (ratio < 0.50 || (ratio < 0.65 && delaySec !== null && delaySec >= 180)) return 1.0;
    if (ratio < 0.75 || (ratio < 0.85 && delaySec !== null && delaySec >= 240)) return 0.6;
    return 0.2;
  }
  if (delaySec !== null) {
    if ((speedKmh < 20 && delaySec >= 180) || (speedKmh < 30 && delaySec >= 360)) return 1.0;
    if ((speedKmh < 25 && delaySec >= 60) || (speedKmh < 40 && delaySec >= 180)) return 0.6;
    return 0.2;
  }
  return speedKmh < 15 ? 0.6 : speedKmh < 35 ? 0.4 : 0.2;
}

async function fetchFeedBytes(urls, headers) {
  let lastError = "Fetch error";
  for (const url of urls) {
    try {
      const res = await fetch(url, { headers });
      if (res.ok) return new Uint8Array(await res.arrayBuffer());
      lastError = `${url} HTTP ${res.status}`;
    } catch (err) {
      lastError = `${url}: ${err.message}`;
    }
  }
  throw new Error(lastError);
}

async function getBaseline(request, env) {
  if (cachedBaseline) return cachedBaseline;
  try {
    const bUrl = new URL("/baseline.json", request.url);
    const res = await env.ASSETS.fetch(new Request(bUrl.toString()));
    if (res.ok) {
      const data = await res.json();
      if (data && typeof data === "object" && !Array.isArray(data)) {
        cachedBaseline = data;
        return cachedBaseline;
      }
    }
  } catch (_) {}
  cachedBaseline = {};
  return cachedBaseline;
}

function formatEdmontonLabel(date) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Edmonton",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
    timeZoneName: "short"
  }).format(date);
}

async function handleLiveTraffic(request, env) {
  const headers = {
    "User-Agent": "EdmontonTrafficHeatmap/2.0 (+https://github.com/shenenw/traffic_heatmap)",
    "Accept": "application/x-protobuf, application/octet-stream, */*"
  };

  const [vehBytes, tripBytes, baseline] = await Promise.all([
    fetchFeedBytes(VEHICLE_URLS, headers),
    fetchFeedBytes(TRIP_UPDATE_URLS, headers).catch(() => null),
    getBaseline(request, env)
  ]);

  const rawVehicles = parseVehiclesFeed(vehBytes);
  const tripDelays = tripBytes ? parseTripUpdatesFeed(tripBytes) : new Map();

  const now = new Date();
  const nowMs = now.getTime();
  prunePositionCache(nowMs);

  const vehicles = [];
  for (const v of rawVehicles) {
    const delaySec = v.tripId && tripDelays.has(v.tripId) ? tripDelays.get(v.tripId) : null;
    const effectiveSpeedKmh = resolveEffectiveSpeed(v, delaySec, nowMs);
    if (effectiveSpeedKmh === null) continue;

    const lat = Number(v.lat.toFixed(5));
    const lon = Number(v.lon.toFixed(5));
    const cellKey = `${lat.toFixed(3)},${lon.toFixed(3)}`;

    const samples = Array.isArray(baseline[cellKey]) ? baseline[cellKey] : [];
    const normalSpeed = samples.length >= 5 ? Number(percentile(samples, 80).toFixed(1)) : null;
    const intensity = calculateCongestion(effectiveSpeedKmh, normalSpeed, delaySec);

    vehicles.push([
      lat,
      lon,
      intensity,
      Number(effectiveSpeedKmh.toFixed(1)),
      v.routeId,
      v.busId,
      normalSpeed,
      delaySec
    ]);
  }

  const edmFormatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Edmonton",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false
  });
  const parts = edmFormatter.formatToParts(now);
  const p = {}; parts.forEach(x => p[x.type] = x.value);
  const slotKey = `${p.year}-${p.month}-${p.day} ${p.hour}:${Number(p.minute) >= 30 ? "30" : "00"}`;

  return {
    slot_key: slotKey,
    label: formatEdmontonLabel(now),
    timestamp: now.toISOString(),
    vehicles
  };
}

async function updateHistoryBuffer(env) {
  const kv = env.TRAFFIC_DATA;
  if (!kv) return;

  try {
    const snapshot = await handleLiveTraffic({ url: "http://localhost/" }, { ASSETS: env.ASSETS });
    if (!snapshot.vehicles || snapshot.vehicles.length === 0) {
      console.log("No active vehicles on late-night/service break. Skipping slot update.");
      return;
    }

    let history = (await kv.get("rolling_48_history", { type: "json" })) || [];
    if (!Array.isArray(history)) history = [];

    // Replace current 30-min slot if exists, otherwise append
    history = history.filter(s => s.slot_key !== snapshot.slot_key);
    history.push(snapshot);
    history.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

    // Cap at exactly 48 slots (24 hours of 30-minute snapshots)
    if (history.length > 48) {
      history = history.slice(-48);
    }

    await kv.put("rolling_48_history", JSON.stringify(history));
    console.log(`Saved slot ${snapshot.slot_key} — buffer size: ${history.length}/48`);
  } catch (err) {
    console.error("Cron snapshot failed:", err);
  }
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(updateHistoryBuffer(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/live" || url.pathname === "/api/live/") {
      try {
        const snapshot = await handleLiveTraffic(request, env);
        return new Response(JSON.stringify(snapshot), {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "public, max-age=20",
            "Access-Control-Allow-Origin": "*"
          }
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), {
          status: 502,
          headers: { "Content-Type": "application/json" }
        });
      }
    }

    if (url.pathname === "/api/history" || url.pathname === "/api/history/") {
      const kv = env.TRAFFIC_DATA;
      if (!kv) {
        return new Response(JSON.stringify({ error: "KV namespace not bound" }), {
          status: 500,
          headers: { "Content-Type": "application/json" }
        });
      }
      const history = (await kv.get("rolling_48_history", { type: "json" })) || [];
      return new Response(JSON.stringify(history), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": "*"
        }
      });
    }

    return env.ASSETS.fetch(request);
  }
};
