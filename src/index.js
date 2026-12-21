/* ==========================================================================
   File: src/index.js
   Date: December 21, 2026
   Description: Cloudflare Worker that provides live transit congestion,
                maintains a 48-slot (24-hour) circular buffer in KV via cron,
                and serves frontend assets from ./public/.

   ==========================================================================
   CONGESTION & STATION-EXCLUSION ALGORITHM
   ==========================================================================
   ETS GTFS-RT feeds do not populate `congestion_level` and rarely populate
   `current_status` (~1–2% of buses). At any instant, ~45–55% of buses report
   < 7 km/h due to transit center layovers, passenger boarding, or red lights.

   Each bus passes through a 5-stage pipeline:
     1. GPS Spike Cutoff (> 110 km/h dropped).
     2. Actively Moving Buses (>= 7 km/h scored directly).
     3. Layover & Stale-Trip Exclusion (< 7 km/h at stop #1, STOPPED_AT, or > 30m late).
     4. Short-Window Movement Check (45–240 s GPS displacement >= 50 m).
     5. Urban Delay-Confirmed Baseline Scoring:
        - "Road Normal" is the ~100 m cell's 80th-percentile cruising speed
          (typically 35–55 km/h on city streets, 70–90 km/h on freeways).
        - On city streets (< 65 km/h baseline), brief slowdowns for red lights
          or stops stay Normal (0.12) as long as the bus remains on schedule
          (< 3 min late). Slow (0.60) and Heavy (1.00) require both reduced
          speed relative to Road Normal AND schedule delay confirmation.
        - On freeways (>= 65 km/h baseline, no signals), sharp speed drops
          score Slow/Heavy immediately without waiting for schedule delay.
   ========================================================================== */

const VEHICLE_URLS = [
  "https://gtfs.edmonton.ca/TMGTFSRealTimeWebService/Vehicle/VehiclePositions.pb",
  "http://gtfs.edmonton.ca/TMGTFSRealTimeWebService/Vehicle/VehiclePositions.pb"
];

const TRIP_UPDATE_URLS = [
  "https://gtfs.edmonton.ca/TMGTFSRealTimeWebService/TripUpdate/TripUpdates.pb",
  "http://gtfs.edmonton.ca/TMGTFSRealTimeWebService/TripUpdate/TripUpdates.pb"
];

// Tuning constants for station exclusion & short-window movement recovery
const MIN_MOVING_SPEED_KMH = 7.0;
const MAX_VALID_SPEED_KMH = 110.0;
const MAX_STOPPED_DELAY_SEC = 1800;      // Ignore stopped buses > 30 min late (stale/garaged)
const MIN_CREEP_CONFIRM_DELAY_SEC = 180; // Require 3+ min delay if recovered avg speed < 7 km/h
const MIN_TRACK_WINDOW_MS = 45 * 1000;   // Minimum 45 s between GPS samples
const MAX_TRACK_WINDOW_MS = 240 * 1000;  // Maximum 4 min between GPS samples
const MIN_DISPLACEMENT_METERS = 50;      // < 50 m over 45–240 s = parked / terminal layover
const MAX_BASELINE_BYTES = 1_500_000;    // Guard against oversized baseline.json exceeding CPU limits

// Congestion intensity weights (kept low for Normal so overlapping corridor buses don't sum to Orange)
const WEIGHT_NORMAL = 0.12;
const WEIGHT_SLOW = 0.60;
const WEIGHT_HEAVY = 1.00;

const textDecoder = new TextDecoder();

let cachedBaseline = null;

// In-memory anchor map: busId -> { lat, lon, ts }
const prevBusPositions = new Map();

/* --- Fast Zero-Allocation Protobuf Wire Reader for GTFS-RT (.pb) --- */
class PbReader {
  constructor(bytes) {
    this.b = bytes;
    this.p = 0;
    this.end = bytes.length;
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  varint() {
    let val = 0;
    let shift = 0;
    const b = this.b;
    const end = this.end;
    while (this.p < end) {
      const byte = b[this.p++];
      if (shift < 28) {
        val |= (byte & 0x7f) << shift;
      } else if (shift === 28) {
        val |= (byte & 0x0f) << 28;
      }
      if ((byte & 0x80) === 0) return val;
      shift += 7;
    }
    return val;
  }
  float32() {
    if (this.p + 4 > this.end) {
      this.p = this.end;
      return 0;
    }
    const v = this.dv.getFloat32(this.p, true);
    this.p += 4;
    return v;
  }
  str() {
    const len = this.varint();
    const s = this.p;
    const e = Math.min(this.end, s + Math.max(0, len));
    this.p = e;
    return textDecoder.decode(this.b.subarray(s, e));
  }
  skip(wireType) {
    if (wireType === 0) {
      while (this.p < this.end && (this.b[this.p++] & 0x80) !== 0) {}
    } else if (wireType === 1) {
      this.p = Math.min(this.end, this.p + 8);
    } else if (wireType === 2) {
      const len = this.varint();
      this.p = Math.min(this.end, this.p + Math.max(0, len));
    } else if (wireType === 5) {
      this.p = Math.min(this.end, this.p + 4);
    } else {
      throw new Error("Unsupported wire type " + wireType);
    }
  }
}

function parseTripDescriptor(r, end) {
  let tripId = "", routeId = "N/A";
  while (r.p < end) {
    const tag = r.varint();
    const field = tag >>> 3, wire = tag & 7;
    if (field === 1 && wire === 2) tripId = r.str();
    else if (field === 5 && wire === 2) routeId = r.str() || "N/A";
    else r.skip(wire);
  }
  r.p = end;
  return { tripId, routeId };
}

function parseTripIdOnly(r, end) {
  let tripId = "";
  while (r.p < end) {
    const tag = r.varint();
    const field = tag >>> 3, wire = tag & 7;
    if (field === 1 && wire === 2) {
      tripId = r.str();
      r.p = end;
      return tripId;
    }
    r.skip(wire);
  }
  r.p = end;
  return tripId;
}

function parseStopTimeEvent(r, end) {
  let delay = null;
  while (r.p < end) {
    const tag = r.varint();
    const field = tag >>> 3, wire = tag & 7;
    if (field === 1 && wire === 0) {
      delay = r.varint();
      r.p = end;
      return delay;
    }
    r.skip(wire);
  }
  r.p = end;
  return delay;
}

function parseStopTimeUpdate(r, end) {
  let arrDelay = null, depDelay = null;
  while (r.p < end) {
    const tag = r.varint();
    const field = tag >>> 3, wire = tag & 7;
    if (field === 2 && wire === 2) {
      const subEnd = Math.min(end, r.varint() + r.p);
      arrDelay = parseStopTimeEvent(r, subEnd);
      if (arrDelay !== null) {
        r.p = end;
        return arrDelay;
      }
    } else if (field === 3 && wire === 2) {
      const subEnd = Math.min(end, r.varint() + r.p);
      depDelay = parseStopTimeEvent(r, subEnd);
    } else {
      r.skip(wire);
    }
  }
  r.p = end;
  return arrDelay !== null ? arrDelay : depDelay;
}

function parseTripUpdatesFeed(bytes, neededTripIds) {
  const delays = new Map();
  if (neededTripIds && neededTripIds.size === 0) return delays;

  const r = new PbReader(bytes);
  while (r.p < r.end) {
    const tag = r.varint();
    const field = tag >>> 3, wire = tag & 7;
    if (field === 2 && wire === 2) {
      const entEnd = Math.min(r.end, r.varint() + r.p);
      while (r.p < entEnd) {
        const etag = r.varint();
        const ef = etag >>> 3, ew = etag & 7;
        if (ef === 3 && ew === 2) {
          const tuEnd = Math.min(entEnd, r.varint() + r.p);
          let tripId = "", topDelay = null, firstStuDelay = null;
          let skipEntity = false;

          while (r.p < tuEnd) {
            const ttag = r.varint();
            const tf = ttag >>> 3, tw = ttag & 7;
            if (tf === 1 && tw === 2) {
              const tdEnd = Math.min(tuEnd, r.varint() + r.p);
              tripId = parseTripIdOnly(r, tdEnd);
              if (!tripId || (neededTripIds && !neededTripIds.has(tripId))) {
                skipEntity = true;
                r.p = tuEnd;
                break;
              }
            } else if (tf === 2 && tw === 2) {
              if (firstStuDelay === null) {
                const stuEnd = Math.min(tuEnd, r.varint() + r.p);
                firstStuDelay = parseStopTimeUpdate(r, stuEnd);
              } else {
                r.skip(2);
              }
            } else if (tf === 5 && tw === 0) {
              topDelay = r.varint();
            } else {
              r.skip(tw);
            }
          }
          r.p = tuEnd;
          if (!skipEntity && tripId) {
            const finalDelay = topDelay !== null ? topDelay : firstStuDelay;
            if (finalDelay !== null) delays.set(tripId, finalDelay);
          }
        } else {
          r.skip(ew);
        }
      }
      r.p = entEnd;
    } else {
      r.skip(wire);
    }
  }
  return delays;
}

function parsePosition(r, end) {
  let lat = null, lon = null, speedMs = 0;
  while (r.p < end) {
    const tag = r.varint();
    const field = tag >>> 3, wire = tag & 7;
    if (field === 1 && wire === 5) lat = r.float32();
    else if (field === 2 && wire === 5) lon = r.float32();
    else if (field === 5 && wire === 5) speedMs = r.float32();
    else r.skip(wire);
  }
  r.p = end;
  return { lat, lon, speedMs };
}

function parseVehicleDescriptor(r, end) {
  let id = "", label = "";
  while (r.p < end) {
    const tag = r.varint();
    const field = tag >>> 3, wire = tag & 7;
    if (field === 1 && wire === 2) id = r.str();
    else if (field === 2 && wire === 2) label = r.str();
    else r.skip(wire);
  }
  r.p = end;
  return label || id || "Unknown";
}

function parseVehiclesFeed(bytes) {
  const list = [];
  const r = new PbReader(bytes);
  while (r.p < r.end) {
    const tag = r.varint();
    const field = tag >>> 3, wire = tag & 7;
    if (field === 2 && wire === 2) {
      const entEnd = Math.min(r.end, r.varint() + r.p);
      while (r.p < entEnd) {
        const etag = r.varint();
        const ef = etag >>> 3, ew = etag & 7;
        if (ef === 4 && ew === 2) {
          const vpEnd = Math.min(entEnd, r.varint() + r.p);
          let trip = { tripId: "", routeId: "N/A" };
          let pos = null, busId = "Unknown";
          let currentStopSequence = null;
          let currentStatus = null;

          while (r.p < vpEnd) {
            const vtag = r.varint();
            const vf = vtag >>> 3, vw = vtag & 7;
            if (vf === 1 && vw === 2) {
              const subEnd = Math.min(vpEnd, r.varint() + r.p);
              trip = parseTripDescriptor(r, subEnd);
            } else if (vf === 2 && vw === 2) {
              const subEnd = Math.min(vpEnd, r.varint() + r.p);
              pos = parsePosition(r, subEnd);
            } else if (vf === 3 && vw === 0) {
              currentStopSequence = r.varint();
            } else if (vf === 4 && vw === 0) {
              currentStatus = r.varint();
            } else if (vf === 8 && vw === 2) {
              const subEnd = Math.min(vpEnd, r.varint() + r.p);
              busId = parseVehicleDescriptor(r, subEnd);
            } else {
              r.skip(vw);
            }
          }
          r.p = vpEnd;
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
        } else {
          r.skip(ew);
        }
      }
      r.p = entEnd;
    } else {
      r.skip(wire);
    }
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
  const ordered = values.slice().sort((a, b) => a - b);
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
  if (vehicle.currentStatus === 1) return null;
  if (vehicle.currentStopSequence !== null && vehicle.currentStopSequence <= 1) return null;
  if (delaySec !== null && delaySec > MAX_STOPPED_DELAY_SEC) return null;

  // Stage 4: Short-window displacement check for paused/creeping mid-route buses
  if (!prev) return null;
  const dtMs = nowMs - prev.ts;
  if (dtMs < MIN_TRACK_WINDOW_MS || dtMs > MAX_TRACK_WINDOW_MS) return null;

  const distMeters = haversineMeters(prev.lat, prev.lon, vehicle.lat, vehicle.lon);
  if (distMeters < MIN_DISPLACEMENT_METERS) {
    return null;
  }

  const avgSpeedKmh = (distMeters / (dtMs / 1000)) * 3.6;
  if (avgSpeedKmh > MAX_VALID_SPEED_KMH) return null;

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

/* --- Stage 5: Urban Signal-Tolerant Congestion Scoring --- */
function calculateCongestion(speedKmh, normalSpeed, delaySec) {
  const isFreewayCell = normalSpeed !== null && normalSpeed >= 65.0;
  const isCalibrated = normalSpeed !== null && normalSpeed >= 15.0;
  const ratio = isCalibrated ? speedKmh / normalSpeed : null;

  // 1. Freeways / expressways (Road Normal >= 65 km/h, e.g., Henday, Whitemud, Yellowhead):
  //    No red lights or mid-lane stops exist here, so sharp drops indicate real congestion.
  if (isFreewayCell) {
    if (speedKmh < 30.0 || (ratio < 0.45 && (delaySec === null || delaySec >= 120))) {
      return WEIGHT_HEAVY;
    }
    if (speedKmh < 50.0 || ratio < 0.70) {
      return WEIGHT_SLOW;
    }
    return WEIGHT_NORMAL;
  }

  // 2. City streets cruising >= 35 km/h are normal urban flow
  //    (unless significantly below a fast arterial baseline AND 5+ min late).
  if (speedKmh >= 35.0) {
    if (ratio !== null && ratio < 0.65 && delaySec !== null && delaySec >= 300) {
      return WEIGHT_SLOW;
    }
    return WEIGHT_NORMAL;
  }

  // 3. City streets (< 35 km/h) WITH live schedule delay data:
  //    ETS schedules bake in normal red lights & stops. An on-time bus (< 3 min / 180 s late)
  //    decelerating or accelerating at an intersection is normal city driving, not a jam.
  if (delaySec !== null) {
    if (delaySec < 180) {
      if (speedKmh < 10.0 && normalSpeed !== null && normalSpeed >= 35.0) {
        return WEIGHT_SLOW;
      }
      return WEIGHT_NORMAL;
    }

    // Bus is 3+ min late: confirm actual road slowdown vs. road normal
    if (
      (delaySec >= 300 && (speedKmh < 18.0 || (ratio !== null && ratio < 0.40))) ||
      (delaySec >= 180 && speedKmh < 12.0)
    ) {
      return WEIGHT_HEAVY;
    }

    if (
      (ratio !== null && ratio < 0.65) ||
      (ratio === null && speedKmh < 25.0)
    ) {
      return WEIGHT_SLOW;
    }

    return WEIGHT_NORMAL;
  }

  // 4. Fallback when TripUpdates delay is missing (delaySec === null):
  //    Do not penalize normal 15–34 km/h signal/stop cycles without delay confirmation.
  if (speedKmh < 10.0 && (normalSpeed === null || normalSpeed >= 30.0)) {
    return WEIGHT_HEAVY;
  }
  if (speedKmh < 15.0 && (ratio === null || ratio < 0.45)) {
    return WEIGHT_SLOW;
  }
  return WEIGHT_NORMAL;
}

async function fetchFeedBytes(urls, headers) {
  let lastError = "Fetch error";
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        headers,
        redirect: "follow",
        signal: AbortSignal.timeout(8000)
      });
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
  const p80Map = Object.create(null);

  if (env && env.ASSETS) {
    try {
      const bUrl = new URL("/baseline.json", request.url);
      const res = await env.ASSETS.fetch(new Request(bUrl.toString()));
      if (res.ok) {
        const buf = await res.arrayBuffer();
        if (buf.byteLength <= MAX_BASELINE_BYTES) {
          const data = JSON.parse(textDecoder.decode(buf));
          if (data && typeof data === "object" && !Array.isArray(data)) {
            for (const key in data) {
              const val = data[key];
              if (typeof val === "number") {
                p80Map[key] = Number(val.toFixed(1));
              } else if (Array.isArray(val) && val.length >= 5) {
                p80Map[key] = Number(percentile(val, 80).toFixed(1));
              }
            }
          }
        } else {
          console.warn(
            `baseline.json is ${(buf.byteLength / 1048576).toFixed(2)} MB (>1.5 MB limit); falling back to delay scoring`
          );
        }
      }
    } catch (err) {
      console.warn("Baseline load skipped:", err.message);
    }
  }

  cachedBaseline = p80Map;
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
    "User-Agent": "Mozilla/5.0 (compatible; EdmontonTrafficHeatmap/2.1)",
    "Accept": "application/x-protobuf, application/octet-stream, */*"
  };

  const [vehBytes, tripBytes, baseline] = await Promise.all([
    fetchFeedBytes(VEHICLE_URLS, headers),
    fetchFeedBytes(TRIP_UPDATE_URLS, headers).catch(() => null),
    getBaseline(request, env)
  ]);

  const rawVehicles = parseVehiclesFeed(vehBytes);

  const neededTripIds = new Set();
  for (let i = 0; i < rawVehicles.length; i++) {
    const tid = rawVehicles[i].tripId;
    if (tid) neededTripIds.add(tid);
  }

  const tripDelays = tripBytes ? parseTripUpdatesFeed(tripBytes, neededTripIds) : new Map();

  const now = new Date();
  const nowMs = now.getTime();
  prunePositionCache(nowMs);

  const vehicles = [];
  for (let i = 0; i < rawVehicles.length; i++) {
    const v = rawVehicles[i];
    const delaySec = v.tripId && tripDelays.has(v.tripId) ? tripDelays.get(v.tripId) : null;
    const effectiveSpeedKmh = resolveEffectiveSpeed(v, delaySec, nowMs);
    if (effectiveSpeedKmh === null) continue;

    const lat = Number(v.lat.toFixed(5));
    const lon = Number(v.lon.toFixed(5));
    const cellKey = `${lat.toFixed(3)},${lon.toFixed(3)}`;

    const normalSpeed = baseline[cellKey] ?? null;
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
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });
  const parts = edmFormatter.formatToParts(now);
  const p = {};
  for (let i = 0; i < parts.length; i++) {
    p[parts[i].type] = parts[i].value;
  }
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

    history = history.filter((s) => s.slot_key !== snapshot.slot_key);
    history.push(snapshot);
    history.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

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

  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/api/live" || url.pathname === "/api/live/") {
      try {
        const cache = caches.default;
        const cacheKey = new Request(new URL("/api/live", url.origin).toString(), { method: "GET" });
        const cachedRes = await cache.match(cacheKey);
        if (cachedRes) return cachedRes;

        const snapshot = await handleLiveTraffic(request, env);
        const response = new Response(JSON.stringify(snapshot), {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "public, max-age=15",
            "Access-Control-Allow-Origin": "*"
          }
        });

        if (ctx && typeof ctx.waitUntil === "function") {
          ctx.waitUntil(cache.put(cacheKey, response.clone()));
        }
        return response;
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), {
          status: 502,
          headers: {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*"
          }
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
