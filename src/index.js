/* ==========================================================================
   File: src/index.js
   Date: December 23, 2026
   Description: Cloudflare Worker that provides live transit congestion,
                maintains a 48-slot (24-hour) circular buffer in KV via cron,
                and serves frontend assets from ./public/.
   ========================================================================== */

const VEHICLE_URLS = [
  "https://gtfs.edmonton.ca/TMGTFSRealTimeWebService/Vehicle/VehiclePositions.pb",
  "http://gtfs.edmonton.ca/TMGTFSRealTimeWebService/Vehicle/VehiclePositions.pb"
];

const TRIP_UPDATE_URLS = [
  "https://gtfs.edmonton.ca/TMGTFSRealTimeWebService/TripUpdate/TripUpdates.pb",
  "http://gtfs.edmonton.ca/TMGTFSRealTimeWebService/TripUpdate/TripUpdates.pb"
];

const MIN_MOVING_SPEED_KMH = 7.0;
const MAX_VALID_SPEED_KMH = 110.0;
const MAX_STOPPED_DELAY_SEC = 1800;
const MIN_CREEP_CONFIRM_DELAY_SEC = 180;
const MIN_TRACK_WINDOW_MS = 45 * 1000;
const MAX_TRACK_WINDOW_MS = 240 * 1000;
const MIN_DISPLACEMENT_METERS = 50;
const MAX_BASELINE_BYTES = 5_000_000;

const NEIGHBOR_LAT_DEG = 0.0036;
const NEIGHBOR_LON_DEG = 0.0060;
const DEFAULT_URBAN_NORMAL_KMH = 44.0;

const WEIGHT_NORMAL = 0.15;
const WEIGHT_MODERATE = 0.38;
const WEIGHT_SLOW = 0.68;
const WEIGHT_HEAVY = 1.00;

const textDecoder = new TextDecoder();

let cachedRawBaseline = null;
const cachedP80Baseline = Object.create(null);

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
  if (instSpeedKmh > MAX_VALID_SPEED_KMH) return null;

  const prev = prevBusPositions.get(vehicle.busId);
  if (!prev || (nowMs - prev.ts) >= MIN_TRACK_WINDOW_MS) {
    prevBusPositions.set(vehicle.busId, {
      lat: vehicle.lat,
      lon: vehicle.lon,
      ts: nowMs
    });
  }

  if (instSpeedKmh >= MIN_MOVING_SPEED_KMH) {
    return instSpeedKmh;
  }

  if (vehicle.currentStatus === 1) return null;
  if (vehicle.currentStopSequence !== null && vehicle.currentStopSequence <= 1) return null;
  if (delaySec !== null && delaySec > MAX_STOPPED_DELAY_SEC) return null;

  if (!prev) return null;
  const dtMs = nowMs - prev.ts;
  if (dtMs < MIN_TRACK_WINDOW_MS || dtMs > MAX_TRACK_WINDOW_MS) return null;

  const distMeters = haversineMeters(prev.lat, prev.lon, vehicle.lat, vehicle.lon);
  if (distMeters < MIN_DISPLACEMENT_METERS) return null;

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

/* --- Stage 5: Corridor-Consensus Congestion Scoring --- */
function calculateCorridorCongestion(speedKmh, normalSpeed, delaySec, neighborAvgSpeed, neighborCount) {
  const hasNormal = normalSpeed !== null && normalSpeed >= 15.0;
  const hasDelay = delaySec !== null;
  const isFreeway = hasNormal && normalSpeed >= 65.0;

  const refNormal = hasNormal ? normalSpeed : DEFAULT_URBAN_NORMAL_KMH;
  const rawRatio = speedKmh / refNormal;

  if (isFreeway) {
    if (speedKmh < 35.0 || rawRatio < 0.48) return WEIGHT_HEAVY;
    if (speedKmh < 55.0 || rawRatio < 0.75) return WEIGHT_SLOW;
    return WEIGHT_NORMAL;
  }

  const corridorSpeed = neighborCount > 0
    ? 0.60 * speedKmh + 0.40 * neighborAvgSpeed
    : speedKmh;
  const effRatio = corridorSpeed / refNormal;

  if (
    (speedKmh < 13.0 && corridorSpeed < 20.0 && refNormal >= 32.0) ||
    (corridorSpeed < 15.0 && effRatio < 0.38) ||
    (hasDelay && delaySec >= 240 && (speedKmh < 22.0 || rawRatio < 0.50)) ||
    (hasDelay && delaySec >= 150 && speedKmh < 14.0)
  ) {
    return WEIGHT_HEAVY;
  }

  if (
    hasDelay && (
      (delaySec >= 120 && (speedKmh < 30.0 || rawRatio < 0.68)) ||
      (delaySec >= 300 && (speedKmh < 38.0 || rawRatio < 0.80))
    )
  ) {
    return WEIGHT_SLOW;
  }

  const soloOnTime = neighborCount === 0 && hasDelay && delaySec < 90;
  if (corridorSpeed < 23.0 && effRatio < 0.56) {
    if (!soloOnTime || speedKmh < 18.5) {
      return WEIGHT_SLOW;
    }
  }

  if (
    corridorSpeed < 30.0 ||
    effRatio < 0.70 ||
    (hasDelay && delaySec >= 120)
  ) {
    return WEIGHT_MODERATE;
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

async function loadRawBaseline(request, env) {
  if (cachedRawBaseline) return cachedRawBaseline;

  if (env && env.ASSETS) {
    try {
      const bUrl = new URL("/baseline.json", request.url);
      const res = await env.ASSETS.fetch(new Request(bUrl.toString()));
      if (res.ok) {
        const buf = await res.arrayBuffer();
        if (buf.byteLength <= MAX_BASELINE_BYTES) {
          const data = JSON.parse(textDecoder.decode(buf));
          if (data && typeof data === "object" && !Array.isArray(data)) {
            cachedRawBaseline = data;
            return cachedRawBaseline;
          }
        }
      }
    } catch (err) {
      console.warn("Baseline load skipped:", err.message);
    }
  }

  cachedRawBaseline = Object.create(null);
  return cachedRawBaseline;
}

function lookupCellNormalSpeed(rawBaseline, cellKey) {
  if (cachedP80Baseline[cellKey] !== undefined) {
    return cachedP80Baseline[cellKey];
  }
  const val = rawBaseline[cellKey];
  let p80 = null;
  if (typeof val === "number") {
    p80 = Number(val.toFixed(1));
  } else if (Array.isArray(val) && val.length >= 5) {
    p80 = Number(percentile(val, 80).toFixed(1));
  }
  cachedP80Baseline[cellKey] = p80;
  return p80;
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
    "User-Agent": "Mozilla/5.0 (compatible; EdmontonTrafficHeatmap/2.2)",
    "Accept": "application/x-protobuf, application/octet-stream, */*"
  };

  const [vehBytes, tripBytes, rawBaseline] = await Promise.all([
    fetchFeedBytes(VEHICLE_URLS, headers),
    fetchFeedBytes(TRIP_UPDATE_URLS, headers).catch(() => null),
    loadRawBaseline(request, env)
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

  // Pass 1: Resolve effective moving vehicles and lazy-load their cell Road Normal
  const resolved = [];
  for (let i = 0; i < rawVehicles.length; i++) {
    const v = rawVehicles[i];
    const delaySec = v.tripId && tripDelays.has(v.tripId) ? tripDelays.get(v.tripId) : null;
    const effectiveSpeedKmh = resolveEffectiveSpeed(v, delaySec, nowMs);
    if (effectiveSpeedKmh === null) continue;

    const lat = Number(v.lat.toFixed(5));
    const lon = Number(v.lon.toFixed(5));
    const cellKey = `${lat.toFixed(3)},${lon.toFixed(3)}`;
    const normalSpeed = lookupCellNormalSpeed(rawBaseline, cellKey);

    resolved.push({
      lat,
      lon,
      speedKmh: Number(effectiveSpeedKmh.toFixed(1)),
      routeId: v.routeId,
      busId: v.busId,
      normalSpeed,
      delaySec
    });
  }

  // Pass 2: Score each bus with ~400 m corridor neighbor consensus
  const vehicles = new Array(resolved.length);
  for (let i = 0; i < resolved.length; i++) {
    const a = resolved[i];
    let nSum = 0;
    let nCount = 0;

    for (let j = 0; j < resolved.length; j++) {
      if (i === j) continue;
      const b = resolved[j];
      const dLat = Math.abs(b.lat - a.lat);
      if (dLat > NEIGHBOR_LAT_DEG) continue;
      const dLon = Math.abs(b.lon - a.lon);
      if (dLon > NEIGHBOR_LON_DEG) continue;
      if ((dLat / NEIGHBOR_LAT_DEG) ** 2 + (dLon / NEIGHBOR_LON_DEG) ** 2 <= 1.0) {
        nSum += b.speedKmh;
        nCount++;
      }
    }

    const neighborAvg = nCount > 0 ? nSum / nCount : a.speedKmh;
    const intensity = calculateCorridorCongestion(
      a.speedKmh,
      a.normalSpeed,
      a.delaySec,
      neighborAvg,
      nCount
    );

    vehicles[i] = [
      a.lat,
      a.lon,
      intensity,
      a.speedKmh,
      a.routeId,
      a.busId,
      a.normalSpeed,
      a.delaySec
    ];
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
