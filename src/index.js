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

let cachedBaseline = null;

/* --- Minimal Protobuf Wire Reader for GTFS-RT (.pb) --- */
class PbReader {
  constructor(bytes, start = 0, end = bytes.length) {
    this.b = bytes;
    this.p = start;
    this.end = end;
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  eof() { return this.p >= this.end; }
  varint() {
    let val = 0, shift = 0;
    while (this.p < this.end) {
      const byte = this.b[this.p++];
      val += (byte & 0x7f) * (2 ** shift);
      if ((byte & 0x80) === 0) {
        if (shift >= 28 && val >= 2147483648) {
          return val > 4294967295 ? (val % 4294967296) - 4294967296 : val - 4294967296;
        }
        return val;
      }
      shift += 7;
    }
    return val;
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
    if (wireType === 0) this.varint();
    else if (wireType === 1) this.p += 8;
    else if (wireType === 2) this.p += this.varint();
    else if (wireType === 5) this.p += 4;
    else throw new Error("Unsupported wire type " + wireType);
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
    const field = tag >>> 3, wire =
