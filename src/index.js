/* ==========================================================================
   File: src/index.js
   Date: December 11, 2026
   Description: Cloudflare Worker that provides live transit congestion,
                maintains a 48-slot (24-hour) circular buffer in KV via cron,
                and serves frontend assets from ./public/.
   ========================================================================== */

const VEHICLE_URLS = [
  "http://gtfs.edmonton.ca/TMGTFSRealTimeWebService/Vehicle/VehiclePositions.pb",
  "https://gtfs.edmonton.ca/TMGTFSRealTimeWebService/Vehicle/VehiclePositions.pb"
];

const TRIP_UPDATE_URLS = [
  "http://gtfs.edmonton.ca/TMGTFSRealTimeWebService/TripUpdate/TripUpdates.pb",
  "https://gtfs.edmonton.ca/TMGTFSRealTimeWebService/TripUpdate/TripUpdates.pb"
];

const STOP_STATUS_NAMES = {
  0: "INCOMING_AT",
  1: "STOPPED_AT",
  2: "IN_TRANSIT_TO"
};

const CONGESTION_LEVEL_NAMES = {
  0: "UNKNOWN_CONGESTION_LEVEL",
  1: "RUNNING_SMOOTHLY",
  2: "STOP_AND_GO",
  3: "CONGESTION",
  4: "SEVERE_CONGESTION"
};

let cachedBaseline = null;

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
          let congestionLevel = null;
          let stopId = null;

          while (!vp.eof()) {
            const vtag = vp.varint();
            const vf = vtag >>> 3, vw = vtag & 7;
            if (vf === 1 && vw === 2) trip = parseTripDescriptor(vp.sub());
            else if (vf === 2 && vw === 2) pos = parsePosition(vp.sub());
            else if (vf === 3 && vw === 0) currentStopSequence = vp.varint();
            else if (vf === 4 && vw === 0) currentStatus = vp.varint();
            else if (vf === 6 && vw === 0) congestionLevel = vp.varint();
            else if (vf === 7 && vw === 2) stopId = vp.str();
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
              currentStatus,
              congestionLevel,
              stopId
            });
          }
        } else ent.skip(ew);
      }
    } else root.skip(wire);
  }
  return list;
}

function percentile(values, p) {
  const ordered = [...values].sort((a, b) => a - b);
  const idx = (ordered.length - 1) * (p / 100);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return ordered[lo];
  return ordered[lo] + (ordered[hi] - ordered[lo]) * (idx - lo);
}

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

  const vehicles = [];
  for (const v of rawVehicles) {
    const speedKmh = v.speedMs * 3.6;
    if (speedKmh > 110 || speedKmh < 7.0) continue;

    const lat = Number(v.lat.toFixed(5));
    const lon = Number(v.lon.toFixed(5));
    const cellKey = `${lat.toFixed(3)},${lon.toFixed(3)}`;

    const samples = Array.isArray(baseline[cellKey]) ? baseline[cellKey] : [];
    const normalSpeed = samples.length >= 5 ? Number(percentile(samples, 80).toFixed(1)) : null;
    const delaySec = v.tripId && tripDelays.has(v.tripId) ? tripDelays.get(v.tripId) : null;
    const intensity = calculateCongestion(speedKmh, normalSpeed, delaySec);

    vehicles.push([
      lat,
      lon,
      intensity,
      Number(speedKmh.toFixed(1)),
      v.routeId,
      v.busId,
      normalSpeed,
      delaySec
    ]);
  }

  const now = new Date();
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

async function handleDebugFeed() {
  const headers = {
    "User-Agent": "EdmontonTrafficHeatmap/2.0 (+https://github.com/shenenw/traffic_heatmap)",
    "Accept": "application/x-protobuf, application/octet-stream, */*"
  };

  const [vehBytes, tripBytes] = await Promise.all([
    fetchFeedBytes(VEHICLE_URLS, headers),
    fetchFeedBytes(TRIP_UPDATE_URLS, headers).catch(() => null)
  ]);

  const rawVehicles = parseVehiclesFeed(vehBytes);
  const tripDelays = tripBytes ? parseTripUpdatesFeed(tripBytes) : new Map();

  const fieldPresence = {
    hasCurrentStatus: 0,
    hasStopId: 0,
    hasCurrentStopSequence: 0,
    hasCongestionLevel: 0,
    hasTripDelay: 0
  };
  const currentStatusBreakdown = {};
  const congestionLevelBreakdown = {};
  const stoppedBuses = [];
  const movingBuses = [];

  for (const v of rawVehicles) {
    const speedKmh = Number((v.speedMs * 3.6).toFixed(1));
    const delaySec = v.tripId && tripDelays.has(v.tripId) ? tripDelays.get(v.tripId) : null;

    if (v.currentStatus !== null) fieldPresence.hasCurrentStatus++;
    if (v.stopId) fieldPresence.hasStopId++;
    if (v.currentStopSequence !== null) fieldPresence.hasCurrentStopSequence++;
    if (v.congestionLevel !== null) fieldPresence.hasCongestionLevel++;
    if (delaySec !== null) fieldPresence.hasTripDelay++;

    const statusKey = v.currentStatus !== null
      ? (STOP_STATUS_NAMES[v.currentStatus] || `UNKNOWN_${v.currentStatus}`)
      : "null";
    currentStatusBreakdown[statusKey] = (currentStatusBreakdown[statusKey] || 0) + 1;

    const congKey = v.congestionLevel !== null
      ? (CONGESTION_LEVEL_NAMES[v.congestionLevel] || `UNKNOWN_${v.congestionLevel}`)
      : "null";
    congestionLevelBreakdown[congKey] = (congestionLevelBreakdown[congKey] || 0) + 1;

    const entry = {
      busId: v.busId,
      routeId: v.routeId,
      speedKmh,
      currentStatus: statusKey,
      stopId: v.stopId,
      currentStopSequence: v.currentStopSequence,
      congestionLevel: congKey,
      delaySec,
      lat: Number(v.lat.toFixed(5)),
      lon: Number(v.lon.toFixed(5))
    };

    if (speedKmh < 7.0) {
      if (stoppedBuses.length < 10) stoppedBuses.push(entry);
    } else if (speedKmh <= 110) {
      if (movingBuses.length < 5) movingBuses.push(entry);
    }
  }

  return {
    checkedAt: formatEdmontonLabel(new Date()),
    totalRawVehicles: rawVehicles.length,
    stoppedUnder7Kmh: rawVehicles.filter(v => v.speedMs * 3.6 < 7.0).length,
    fieldPresence,
    currentStatusBreakdown,
    congestionLevelBreakdown,
    sampleStoppedBuses: stoppedBuses,
    sampleMovingBuses: movingBuses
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
        if (url.searchParams.get("debug") === "1") {
          const debugReport = await handleDebugFeed();
          return new Response(JSON.stringify(debugReport, null, 2), {
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "no-store",
              "Access-Control-Allow-Origin": "*"
            }
          });
        }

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
