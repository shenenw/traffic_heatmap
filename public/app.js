/* ==========================================================================
   File: public/app.js
   Date: December 23, 2026
   Name: pkd
   Description: Edmonton Traffic Heatmap logic — fetches live traffic from
                /api/live and 24-hour circular history from /api/history,
                with corridor-consensus rush-hour scoring, zoom-adaptive
                clustering, hover previews, and mobile Full View toggle.
   ========================================================================== */

const BUS_ZOOM_THRESHOLD = 14;
const LABEL_ZOOM_THRESHOLD = 15;
const LIVE_POLL_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 12 * 1000;
const HOVER_RADIUS_PX = 26;
const CLUSTER_RADIUS_PX = 18;

// ~400 m corridor neighbor box at Edmonton's latitude (53.55° N)
const NEIGHBOR_LAT_DEG = 0.0036;
const NEIGHBOR_LON_DEG = 0.0060;
const DEFAULT_URBAN_NORMAL_KMH = 44.0;

const WEIGHT_NORMAL = 0.15;   // Blue: Free-flowing (>= 30 km/h & on time)
const WEIGHT_MODERATE = 0.38; // Green: Moderate urban pace (23–30 km/h) or minor delay
const WEIGHT_SLOW = 0.68;     // Orange: Rush-hour corridor slowdown (< 23 km/h) or 2m+ late
const WEIGHT_HEAVY = 1.00;    // Red: Crawl (< 14 km/h) or 4m+ late slow bottleneck

// Southwest & Northeast corners of Edmonton metro area (Anthony Henday ring)
const EDMONTON_BOUNDS = [
  [53.40, -113.71],
  [53.66, -113.30]
];

/* --- Self-contained styling for Area Hover Tooltip, Heatmap & Full View --- */
(function injectAppStyles() {
  const style = document.createElement("style");
  style.textContent = `
    .leaflet-heatmap-layer {
      filter: saturate(1.25) contrast(1.08);
    }
    .leaflet-tooltip.area-hover-tooltip {
      background: rgba(15, 23, 42, 0.94);
      color: #f8fafc;
      border: 1px solid rgba(148, 163, 184, 0.28);
      border-radius: 8px;
      padding: 8px 10px;
      font-size: 12px;
      line-height: 1.4;
      box-shadow: 0 6px 18px rgba(0, 0, 0, 0.32);
      pointer-events: none;
      white-space: nowrap;
    }
    .leaflet-tooltip.area-hover-tooltip::before {
      border-top-color: rgba(15, 23, 42, 0.94);
    }
    .area-tip-head {
      display: flex;
      align-items: center;
      gap: 6px;
      font-weight: 700;
      margin-bottom: 3px;
    }
    .area-tip-dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      display: inline-block;
      border: 1px solid rgba(255, 255, 255, 0.8);
      flex-shrink: 0;
    }
    .area-tip-meta {
      color: #cbd5e1;
      font-size: 11.5px;
    }
    .area-tip-hint {
      color: #94a3b8;
      font-size: 11px;
      margin-top: 3px;
      border-top: 1px solid rgba(148, 163, 184, 0.18);
      padding-top: 3px;
    }
    body.is-full-view .right-stack,
    body.is-full-view #controlPanel {
      opacity: 0 !important;
      pointer-events: none !important;
      transform: translateY(8px);
      transition: opacity 0.2s ease, transform 0.2s ease;
    }
    #fullscreenBtn {
      z-index: 1200 !important;
      cursor: pointer;
    }
    body.is-full-view #fullscreenBtn {
      background: #0f172a !important;
      color: #f8fafc !important;
      border-color: rgba(56, 189, 248, 0.5) !important;
    }
  `;
  document.head.appendChild(style);
})();

const map = L.map("map", {
  center: [53.5461, -113.4938],
  zoom: 11,
  zoomSnap: 0.25,
  zoomDelta: 0.5
});

L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
}).addTo(map);

// Evenly spaced color stops so each tier's radial core renders cleanly at overview zoom
const heatLayer = typeof L.heatLayer === "function"
  ? L.heatLayer([], {
      minOpacity: 0.04,
      maxZoom: 1,
      max: 1.0,
      radius: 15,
      blur: 10,
      gradient: {
        0.08: "#60a5fa", // Outer light blue edge
        0.22: "#2563eb", // Blue: Normal Flow (cluster heat ~0.26–0.30)
        0.42: "#16a34a", // Green: Moderate / Busy Corridor (cluster heat ~0.46–0.54)
        0.62: "#f97316", // Orange: Slow / Peak Traffic (cluster heat ~0.68–0.80)
        0.82: "#dc2626"  // Red: Heavy Congestion (cluster heat ~0.88–0.99)
      }
    }).addTo(map)
  : null;

if (!heatLayer) {
  console.warn("Leaflet.heat plugin unavailable; falling back to bus markers.");
}

const busLayer = L.layerGroup().addTo(map);

let currentMode = "live"; // "live" | "history"
let liveTimer = null;
let playTimer = null;
let isFullView = false;

let liveData = null;
let historyData = [];
let currentHistoryIndex = 0;

// Cache computed corridor weights per snapshot vehicles array
const snapshotWeightsCache = new WeakMap();

const tabLive = document.getElementById("tabLive");
const tabHistory = document.getElementById("tabHistory");
const liveView = document.getElementById("liveView");
const historyView = document.getElementById("historyView");

const liveTimeLabel = document.getElementById("liveTimeLabel");
const liveStatsLabel = document.getElementById("liveStatsLabel");
const refreshBtn = document.getElementById("refreshBtn");

const historyTimeLabel = document.getElementById("historyTimeLabel");
const historyStatsLabel = document.getElementById("historyStatsLabel");
const playBtn = document.getElementById("playBtn");
const slider = document.getElementById("timeSlider");

const zoomHint = document.getElementById("zoomHint");
const fullscreenBtn = document.getElementById("fullscreenBtn");
const legendPanel = document.getElementById("legendPanel");
const legendToggle = document.getElementById("legendToggle");

/* --- Fetch Helper with Universal Timeout --- */
async function fetchJsonWithTimeout(url, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timerId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      cache: "no-store",
      signal: controller.signal
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error("Request timed out");
    }
    throw err;
  } finally {
    clearTimeout(timerId);
  }
}

/* --- Mobile vs. Desktop Device Detection & Adaptive Legend --- */
let activeDeviceType = null;

function detectDeviceType() {
  const uaMobile =
    Boolean(navigator.userAgentData && navigator.userAgentData.mobile) ||
    /Android|iPhone|iPod|Windows Phone|Mobile/i.test(navigator.userAgent);
  const coarsePhoneOrSmallTablet =
    window.matchMedia("(pointer: coarse)").matches &&
    Math.min(window.innerWidth, window.innerHeight) <= 820;
  const narrowWindow = window.innerWidth <= 640;

  return (uaMobile || coarsePhoneOrSmallTablet || narrowWindow) ? "mobile" : "desktop";
}

function setLegendCollapsed(collapsed) {
  if (!legendPanel || !legendToggle) return;
  legendPanel.classList.toggle("is-collapsed", collapsed);
  legendToggle.setAttribute("aria-expanded", String(!collapsed));
}

function syncDeviceLayout() {
  const detected = detectDeviceType();
  document.body.dataset.device = detected;

  if (detected !== activeDeviceType) {
    activeDeviceType = detected;
    setLegendCollapsed(detected === "mobile");
    if (detected === "mobile") hideAreaTooltip();
  }
}

/* --- UI-Aware Bounds Fitting & Full View Mode --- */
function fitEdmontonBounds(animate = true) {
  const isMobile = document.body.dataset.device === "mobile";
  let paddingTopLeft = [20, 20];
  let paddingBottomRight = [20, 20];

  if (!isFullView) {
    if (isMobile) {
      paddingTopLeft = [14, 92];
      paddingBottomRight = [14, 150];
    } else {
      paddingTopLeft = [36, 36];
      paddingBottomRight = [300, 120];
    }
  }

  map.fitBounds(EDMONTON_BOUNDS, {
    paddingTopLeft,
    paddingBottomRight,
    animate
  });
}

function applyFullViewState(active) {
  isFullView = active;
  document.body.classList.toggle("is-full-view", active);
  if (fullscreenBtn) {
    fullscreenBtn.textContent = active ? "✕ Exit Full View" : "⛶ Full View";
    fullscreenBtn.setAttribute("aria-pressed", String(active));
  }
  if (document.body.dataset.device === "mobile") {
    setLegendCollapsed(true);
  }
  setTimeout(() => {
    map.invalidateSize({ animate: false });
    fitEdmontonBounds(true);
  }, 80);
}

async function toggleFullView() {
  const nextState = !isFullView;
  const docEl = document.documentElement;

  if (nextState) {
    applyFullViewState(true);
    const reqFs = docEl.requestFullscreen || docEl.webkitRequestFullscreen;
    if (reqFs && !document.fullscreenElement && !document.webkitFullscreenElement) {
      try {
        await reqFs.call(docEl, { navigationUI: "hide" });
      } catch (_) {}
    }
  } else {
    const exitFs = document.exitFullscreen || document.webkitExitFullscreen;
    if (exitFs && (document.fullscreenElement || document.webkitFullscreenElement)) {
      try {
        await exitFs.call(document);
      } catch (_) {}
    }
    applyFullViewState(false);
  }
}

function handleNativeFullscreenChange() {
  const fsActive = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
  if (!fsActive && isFullView) {
    applyFullViewState(false);
  }
}

document.addEventListener("fullscreenchange", handleNativeFullscreenChange);
document.addEventListener("webkitfullscreenchange", handleNativeFullscreenChange);

/* --- Corridor-Consensus Rush-Hour & Red-Light Scoring --- */
function scoreCorridorVehicle(speedKmh, normalSpeed, delaySec, neighborAvgSpeed, neighborCount) {
  const hasNormal = normalSpeed !== null && normalSpeed !== undefined && normalSpeed >= 15.0;
  const hasDelay = delaySec !== null && delaySec !== undefined;
  const isFreeway = hasNormal && normalSpeed >= 65.0;

  const refNormal = hasNormal ? normalSpeed : DEFAULT_URBAN_NORMAL_KMH;
  const rawRatio = speedKmh / refNormal;

  // 1. Freeways (Henday, Whitemud, Yellowhead): no traffic signals
  if (isFreeway) {
    if (speedKmh < 35.0 || rawRatio < 0.48) return WEIGHT_HEAVY;
    if (speedKmh < 55.0 || rawRatio < 0.75) return WEIGHT_SLOW;
    return WEIGHT_NORMAL;
  }

  // Blend own speed with nearby (~400 m) buses so isolated red-light stops smooth out
  // while peak-hour corridor slowdowns reinforce each other even on padded timetables.
  const corridorSpeed = neighborCount > 0
    ? 0.60 * speedKmh + 0.40 * neighborAvgSpeed
    : speedKmh;
  const effRatio = corridorSpeed / refNormal;

  // 2. Heavy Congestion (Red): severe crawl or major schedule delay at low speed
  if (
    (speedKmh < 13.0 && corridorSpeed < 20.0 && refNormal >= 32.0) ||
    (corridorSpeed < 15.0 && effRatio < 0.38) ||
    (hasDelay && delaySec >= 240 && (speedKmh < 22.0 || rawRatio < 0.50)) ||
    (hasDelay && delaySec >= 150 && speedKmh < 14.0)
  ) {
    return WEIGHT_HEAVY;
  }

  // 3. Slow / Peak-Hour Traffic (Orange):
  //    a) Schedule-confirmed slowdown (2+ min late under 30 km/h, or 5+ min late under 38 km/h)
  if (
    hasDelay && (
      (delaySec >= 120 && (speedKmh < 30.0 || rawRatio < 0.68)) ||
      (delaySec >= 300 && (speedKmh < 38.0 || rawRatio < 0.80))
    )
  ) {
    return WEIGHT_SLOW;
  }

  //    b) Corridor slowdown even when rush-hour timetable is padded ("on time"):
  //       If isolated bus (no neighbors) is completely on time (< 90s late), require < 18.5 km/h
  //       so a single bus decelerating through ~21 km/h for a signal stays Green instead of Orange.
  const soloOnTime = neighborCount === 0 && hasDelay && delaySec < 90;
  if (corridorSpeed < 23.0 && effRatio < 0.56) {
    if (!soloOnTime || speedKmh < 18.5) {
      return WEIGHT_SLOW;
    }
  }

  // 4. Moderate / Busy Urban Flow (Green): 23–30 km/h signalized flow or minor schedule delay
  if (
    corridorSpeed < 30.0 ||
    effRatio < 0.70 ||
    (hasDelay && delaySec >= 120)
  ) {
    return WEIGHT_MODERATE;
  }

  // 5. Normal Free Flow (Blue)
  return WEIGHT_NORMAL;
}

function getSnapshotWeights(vehicles) {
  if (!Array.isArray(vehicles) || vehicles.length === 0) return [];
  const cached = snapshotWeightsCache.get(vehicles);
  if (cached) return cached;

  const n = vehicles.length;
  const weights = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    const vi = vehicles[i];
    const lat = vi[0];
    const lon = vi[1];
    const speed = typeof vi[3] === "number" ? vi[3] : 30.0;
    const normalSpeed = vi.length >= 7 ? vi[6] : null;
    const delaySec = vi.length >= 8 ? vi[7] : null;

    let nSum = 0;
    let nCount = 0;
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const vj = vehicles[j];
      const dLat = Math.abs(vj[0] - lat);
      if (dLat > NEIGHBOR_LAT_DEG) continue;
      const dLon = Math.abs(vj[1] - lon);
      if (dLon > NEIGHBOR_LON_DEG) continue;
      if ((dLat / NEIGHBOR_LAT_DEG) ** 2 + (dLon / NEIGHBOR_LON_DEG) ** 2 <= 1.0) {
        nSum += vj[3];
        nCount++;
      }
    }

    const neighborAvg = nCount > 0 ? nSum / nCount : speed;
    weights[i] = scoreCorridorVehicle(speed, normalSpeed, delaySec, neighborAvg, nCount);
  }

  snapshotWeightsCache.set(vehicles, weights);
  return weights;
}

function congestionColor(weight) {
  if (weight >= 0.85) return "#dc2626"; // Red
  if (weight >= 0.55) return "#f97316"; // Orange
  if (weight >= 0.30) return "#16a34a"; // Green
  return "#2563eb";                     // Blue
}

function congestionStatus(weight) {
  if (weight >= 0.85) return "Heavy congestion";
  if (weight >= 0.55) return "Slow / peak traffic";
  if (weight >= 0.30) return "Moderate / busy flow";
  return "Normal flow";
}

function formatDelay(delaySec) {
  if (delaySec === null || delaySec === undefined) return "N/A";
  const mins = Math.round(delaySec / 60);
  if (Math.abs(mins) < 1) return "On time";
  if (mins > 0) return `${mins} min late`;
  return `${Math.abs(mins)} min early`;
}

function getActiveVehicles() {
  if (currentMode === "live") {
    return liveData ? liveData.vehicles || [] : [];
  }
  const snap = historyData[currentHistoryIndex];
  return snap ? snap.vehicles || [] : [];
}

/* --- Zoom-Adaptive Screen-Space Heatmap Clustering --- */
function scoreClusterHeat(weightsDesc) {
  const count = weightsDesc.length;
  const top = weightsDesc[0];

  // 1. Pure free-flowing normal buses: 1-2 buses = Blue, 3+ buses = Green (Busy Corridor)
  if (top < 0.30) {
    if (count === 1) return 0.26;
    if (count === 2) return 0.30;
    return Math.min(0.52, 0.46 + (count - 3) * 0.02);
  }

  // 2. Moderate urban flow (no Slow/Heavy buses in cluster): Green
  if (top < 0.55) {
    return Math.min(0.54, 0.47 + (count - 1) * 0.02);
  }

  // 3. Slow (0.68) or Heavy (1.00) congestion present
  let congestedCount = 0;
  for (let i = 0; i < count; i++) {
    if (weightsDesc[i] >= 0.55) congestedCount++;
  }

  if (count === 1) {
    return top >= 0.85 ? 0.98 : 0.78;
  }

  // Two or more congested buses confirm a real bottleneck along the corridor
  if (congestedCount >= 2) {
    const top2Avg = (weightsDesc[0] + weightsDesc[1]) / 2;
    if (top2Avg >= 0.90) return 0.99;
    if (top2Avg >= 0.80) return 0.90;
    return 0.80;
  }

  // Single delayed/slow bus mixed with faster buses: gentle dilution at big hubs
  const dilution = Math.min(0.18, (count - 1) * 0.045);
  const base = top >= 0.85 ? 0.94 : 0.77;
  return base - dilution;
}

function buildClusteredHeatPoints(vehicles) {
  if (!vehicles.length) return [];

  const weights = getSnapshotWeights(vehicles);
  const zoom = map.getZoom();
  const radiusSq = CLUSTER_RADIUS_PX * CLUSTER_RADIUS_PX;
  const minSepSq = 14 * 14;

  const items = new Array(vehicles.length);
  for (let i = 0; i < vehicles.length; i++) {
    const v = vehicles[i];
    const pt = map.project([v[0], v[1]], zoom);
    items[i] = { lat: v[0], lon: v[1], px: pt.x, py: pt.y, w: weights[i] };
  }
  // Anchor clusters on the most congested buses first
  items.sort((a, b) => b.w - a.w);

  const clusters = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    let bestIdx = -1;
    let bestDistSq = radiusSq;

    for (let j = 0; j < clusters.length; j++) {
      const c = clusters[j];
      const dx = it.px - c.px;
      const dy = it.py - c.py;
      const dSq = dx * dx + dy * dy;
      if (dSq <= bestDistSq) {
        bestDistSq = dSq;
        bestIdx = j;
      }
    }

    if (bestIdx >= 0) {
      const c = clusters[bestIdx];
      c.weights.push(it.w);
      c.latSum += it.lat;
      c.lonSum += it.lon;
      c.pxSum += it.px;
      c.pySum += it.py;
      c.px = c.pxSum / c.weights.length;
      c.py = c.pySum / c.weights.length;
    } else {
      clusters.push({
        weights: [it.w],
        latSum: it.lat,
        lonSum: it.lon,
        pxSum: it.px,
        pySum: it.py,
        px: it.px,
        py: it.py
      });
    }
  }

  // Merge centroids closer than 14px so adjacent clusters blend smoothly without over-stacking
  for (let i = 0; i < clusters.length; i++) {
    const a = clusters[i];
    if (!a) continue;
    for (let j = i + 1; j < clusters.length; j++) {
      const b = clusters[j];
      if (!b) continue;
      const dx = a.px - b.px;
      const dy = a.py - b.py;
      if (dx * dx + dy * dy < minSepSq) {
        for (let k = 0; k < b.weights.length; k++) a.weights.push(b.weights[k]);
        a.latSum += b.latSum;
        a.lonSum += b.lonSum;
        a.pxSum += b.pxSum;
        a.pySum += b.pySum;
        a.px = a.pxSum / a.weights.length;
        a.py = a.pySum / a.weights.length;
        clusters[j] = null;
      }
    }
  }

  const points = [];
  for (let i = 0; i < clusters.length; i++) {
    const c = clusters[i];
    if (!c) continue;
    c.weights.sort((x, y) => y - x);
    const count = c.weights.length;
    points.push([
      c.latSum / count,
      c.lonSum / count,
      scoreClusterHeat(c.weights)
    ]);
  }
  return points;
}

function updateHeatmapLayer() {
  if (!heatLayer) return;
  const vehicles = getActiveVehicles();
  heatLayer.setLatLngs(buildClusteredHeatPoints(vehicles));
}

/* --- Weighted Area Hover Preview & Click-to-Zoom (Zoom < 14) --- */
const areaTooltip = L.tooltip({
  sticky: false,
  interactive: false,
  direction: "top",
  offset: [0, -12],
  opacity: 1,
  className: "area-hover-tooltip"
});

let isAreaTooltipOpen = false;
let hoverRafId = null;
let pendingMouseEvent = null;

function hideAreaTooltip() {
  if (isAreaTooltipOpen) {
    map.removeLayer(areaTooltip);
    isAreaTooltipOpen = false;
  }
  map.getContainer().style.cursor = "";
}

function computeNearbySummary(latlng, containerPoint) {
  const vehicles = getActiveVehicles();
  if (!vehicles.length) return null;
  const weights = getSnapshotWeights(vehicles);

  const edgeLatLng = map.containerPointToLatLng([
    containerPoint.x + HOVER_RADIUS_PX,
    containerPoint.y - HOVER_RADIUS_PX
  ]);
  const degPerPxLat = Math.abs(edgeLatLng.lat - latlng.lat) / HOVER_RADIUS_PX;
  const degPerPxLon = Math.abs(edgeLatLng.lng - latlng.lng) / HOVER_RADIUS_PX;
  if (degPerPxLat === 0 || degPerPxLon === 0) return null;

  const maxDistSq = HOVER_RADIUS_PX * HOVER_RADIUS_PX;

  let count = 0;
  let slowOrHeavyCount = 0;
  let wSum = 0;
  let weightedIntensitySum = 0;
  let weightedSpeedSum = 0;
  let centerLatSum = 0;
  let centerLonSum = 0;

  let normalWSum = 0;
  let weightedNormalSum = 0;

  let delayWSum = 0;
  let weightedDelaySum = 0;

  for (let i = 0; i < vehicles.length; i++) {
    const v = vehicles[i];
    const dy = (v[0] - latlng.lat) / degPerPxLat;
    if (Math.abs(dy) > HOVER_RADIUS_PX) continue;
    const dx = (v[1] - latlng.lng) / degPerPxLon;
    if (Math.abs(dx) > HOVER_RADIUS_PX) continue;

    const distSq = dx * dx + dy * dy;
    if (distSq > maxDistSq) continue;

    const dist = Math.sqrt(distSq);
    const proxWeight = Math.max(0.15, 1 - dist / HOVER_RADIUS_PX);
    const busWeight = weights[i];
    const speed = v[3];
    const normalSpeed = v[6];
    const delaySec = v[7];

    count++;
    if (busWeight >= 0.55) slowOrHeavyCount++;

    wSum += proxWeight;
    weightedIntensitySum += proxWeight * busWeight;
    weightedSpeedSum += proxWeight * speed;
    centerLatSum += proxWeight * v[0];
    centerLonSum += proxWeight * v[1];

    if (normalSpeed !== null && normalSpeed !== undefined) {
      normalWSum += proxWeight;
      weightedNormalSum += proxWeight * normalSpeed;
    }
    if (delaySec !== null && delaySec !== undefined) {
      delayWSum += proxWeight;
      weightedDelaySum += proxWeight * delaySec;
    }
  }

  if (count === 0 || wSum === 0) return null;

  const avgWeight = weightedIntensitySum / wSum;
  const avgSpeed = weightedSpeedSum / wSum;
  const avgNormal = normalWSum > 0 ? weightedNormalSum / normalWSum : null;
  const avgDelaySec = delayWSum > 0 ? weightedDelaySum / delayWSum : null;

  let statusLabel = "Normal flow";
  let badgeColor = "#2563eb";
  if (avgWeight >= 0.80) {
    statusLabel = "Heavy congestion";
    badgeColor = "#dc2626";
  } else if (avgWeight >= 0.50 || slowOrHeavyCount >= 2) {
    statusLabel = "Slow / peak traffic";
    badgeColor = "#f97316";
  } else if (avgWeight >= 0.28 || count >= 3) {
    statusLabel = count >= 3 && avgWeight < 0.28
      ? "Busy corridor (Normal flow)"
      : "Moderate / busy flow";
    badgeColor = "#16a34a";
  }

  return {
    count,
    slowOrHeavyCount,
    avgWeight,
    avgSpeed,
    avgNormal,
    avgDelaySec,
    statusLabel,
    badgeColor,
    centerLatLng: [centerLatSum / wSum, centerLonSum / wSum]
  };
}

function updateAreaHover(e) {
  if (
    document.body.dataset.device === "mobile" ||
    map.getZoom() >= BUS_ZOOM_THRESHOLD
  ) {
    hideAreaTooltip();
    return;
  }

  const summary = computeNearbySummary(e.latlng, e.containerPoint);
  if (!summary) {
    hideAreaTooltip();
    return;
  }

  const normalPart = summary.avgNormal !== null
    ? ` (Road normal ~${Math.round(summary.avgNormal)} km/h)`
    : "";
  const delayPart = summary.avgDelaySec !== null
    ? formatDelay(summary.avgDelaySec)
    : "Schedule N/A";
  const busNoun = summary.count === 1 ? "1 bus" : `${summary.count} buses`;
  const slowNote = summary.slowOrHeavyCount > 0
    ? ` (${summary.slowOrHeavyCount} slow/delayed)`
    : "";

  const html =
    `<div class="area-tip-head">` +
      `<span class="area-tip-dot" style="background:${summary.badgeColor};"></span>` +
      `<span>${summary.statusLabel}</span>` +
    `</div>` +
    `<div class="area-tip-meta">` +
      `Avg weight: <strong>${summary.avgWeight.toFixed(2)}</strong> / 1.00<br>` +
      `Avg speed: <strong>${Math.round(summary.avgSpeed)} km/h</strong>${normalPart}<br>` +
      `Avg schedule: <strong>${delayPart}</strong>` +
    `</div>` +
    `<div class="area-tip-hint">${busNoun} nearby${slowNote} • Click to zoom in</div>`;

  areaTooltip.setLatLng(e.latlng).setContent(html);
  if (!isAreaTooltipOpen) {
    areaTooltip.addTo(map);
    isAreaTooltipOpen = true;
  }
  map.getContainer().style.cursor = "pointer";
}

map.on("mousemove", (e) => {
  pendingMouseEvent = e;
  if (hoverRafId !== null) return;
  hoverRafId = requestAnimationFrame(() => {
    hoverRafId = null;
    if (pendingMouseEvent) updateAreaHover(pendingMouseEvent);
  });
});

map.on("mouseout", hideAreaTooltip);

map.on("click", (e) => {
  if (map.getZoom() >= BUS_ZOOM_THRESHOLD) return;
  const summary = computeNearbySummary(e.latlng, e.containerPoint);
  if (!summary) return;
  hideAreaTooltip();
  map.flyTo(summary.centerLatLng, BUS_ZOOM_THRESHOLD, { duration: 0.55 });
});

syncDeviceLayout();
if (document.body.dataset.device === "mobile") {
  fitEdmontonBounds(false);
}

window.addEventListener("resize", syncDeviceLayout);
window.addEventListener("orientationchange", () => {
  syncDeviceLayout();
  setTimeout(() => map.invalidateSize(), 120);
});

if (legendToggle) {
  legendToggle.addEventListener("click", () => {
    if (document.body.dataset.device !== "mobile") return;
    setLegendCollapsed(!legendPanel.classList.contains("is-collapsed"));
  });
}

map.on("zoomstart dragstart", () => {
  hideAreaTooltip();
  if (document.body.dataset.device === "mobile") {
    setLegendCollapsed(true);
  }
});

/* --- Individual Bus Marker Rendering (Zoom 14+) --- */
function renderBusMarkers() {
  busLayer.clearLayers();
  const vehicles = getActiveVehicles();
  const zoom = map.getZoom();
  const isMobile = document.body.dataset.device === "mobile";

  if (zoom < BUS_ZOOM_THRESHOLD && heatLayer) {
    if (zoomHint) {
      zoomHint.textContent = isMobile
        ? "Zoom 14+ for individual bus speeds."
        : "Hover heatmap for area average, or click / zoom 14+ for buses.";
    }
    return;
  }

  hideAreaTooltip();
  if (zoomHint) {
    zoomHint.textContent = isMobile
      ? "Tap any bus dot for details."
      : "Showing individual buses. Hover or click any dot for details.";
  }
  const showPermanentLabels = zoom >= LABEL_ZOOM_THRESHOLD;
  const weights = getSnapshotWeights(vehicles);

  for (let i = 0; i < vehicles.length; i++) {
    const [lat, lon, , speed, route, busId, normalSpeed = null, delaySec = null] = vehicles[i];
    const weight = weights[i];
    const marker = L.circleMarker([lat, lon], {
      radius: zoom >= 15 ? 7 : 5,
      fillColor: congestionColor(weight),
      color: "#ffffff",
      weight: 1.5,
      opacity: 1,
      fillOpacity: 0.92
    });

    const normalText = normalSpeed !== null ? `~${normalSpeed} km/h` : "~44 km/h default";
    const delayText = formatDelay(delaySec);

    if (showPermanentLabels) {
      marker.bindTooltip(`${Math.round(speed)} km/h`, {
        permanent: true,
        direction: "top",
        offset: [0, -6],
        className: "speed-label"
      });
    } else {
      const normalShort = normalSpeed !== null ? ` vs ~${Math.round(normalSpeed)}` : "";
      marker.bindTooltip(
        `Route ${route} • ${speed} km/h${normalShort} (${delayText} • wt ${weight.toFixed(2)})`,
        {
          direction: "top",
          offset: [0, -4]
        }
      );
    }

    marker.bindPopup(
      `<strong>Route ${route}</strong> (Bus #${busId})<br>` +
      `Speed: <strong>${speed} km/h</strong> (Road normal: ${normalText})<br>` +
      `Schedule: <strong>${delayText}</strong><br>` +
      `Weight: <strong>${weight.toFixed(2)}</strong> (${congestionStatus(weight)})`
    );

    marker.addTo(busLayer);
  }
}

function renderCurrentState() {
  const vehicles = getActiveVehicles();
  updateHeatmapLayer();

  const avgSpeed = vehicles.length
    ? (vehicles.reduce((sum, v) => sum + v[3], 0) / vehicles.length).toFixed(1)
    : "0.0";

  if (currentMode === "live") {
    liveTimeLabel.textContent = liveData ? liveData.label : "Fetching live ETS traffic…";
    if (!liveData) {
      liveStatsLabel.textContent = "";
    } else if (vehicles.length === 0) {
      liveStatsLabel.textContent = "0 moving buses (overnight service break • check 24h History)";
    } else {
      liveStatsLabel.textContent = `${vehicles.length} moving buses • avg ${avgSpeed} km/h`;
    }
  } else {
    const snap = historyData[currentHistoryIndex];
    if (snap) {
      historyTimeLabel.textContent = snap.label || snap.slot_key;
      historyStatsLabel.textContent = `${vehicles.length} buses • avg ${avgSpeed} km/h (Slot ${currentHistoryIndex + 1}/${historyData.length})`;
    }
  }
  renderBusMarkers();
}

/* --- Live Mode Operations --- */
async function fetchLiveTraffic() {
  if (refreshBtn) {
    refreshBtn.disabled = true;
    refreshBtn.textContent = "Updating…";
  }
  try {
    const snap = await fetchJsonWithTimeout(`/api/live?t=${Date.now()}`);
    if (snap.error) throw new Error(snap.error);
    liveData = snap;
    if (currentMode === "live") renderCurrentState();
  } catch (err) {
    console.error("Live traffic failed:", err);
    if (currentMode === "live" && !liveData) {
      liveTimeLabel.textContent = `Unable to reach live transit feed (${err.message})`;
      liveStatsLabel.textContent = "Tap ↻ Refresh or view ⏱ 24h History";
    }
  } finally {
    if (refreshBtn) {
      refreshBtn.disabled = false;
      refreshBtn.textContent = "↻ Refresh";
    }
  }
}

function startLivePolling() {
  stopPlayback();
  if (!liveTimer) {
    fetchLiveTraffic();
    liveTimer = setInterval(fetchLiveTraffic, LIVE_POLL_MS);
  }
}

function stopLivePolling() {
  if (liveTimer) {
    clearInterval(liveTimer);
    liveTimer = null;
  }
}

/* --- History Mode Operations --- */
function stopPlayback() {
  if (playTimer) {
    clearInterval(playTimer);
    playTimer = null;
  }
  if (playBtn) playBtn.textContent = "Play";
}

async function fetchHistoryData() {
  historyTimeLabel.textContent = "Loading 24h history…";
  historyStatsLabel.textContent = "";
  slider.disabled = true;

  try {
    const data = await fetchJsonWithTimeout(`/api/history?t=${Date.now()}`);
    if (!Array.isArray(data) || data.length === 0) {
      historyTimeLabel.textContent = "No 24h history recorded yet";
      return;
    }
    historyData = data;
    slider.max = historyData.length - 1;
    slider.disabled = historyData.length <= 1;
    currentHistoryIndex = historyData.length - 1;
    slider.value = currentHistoryIndex;
    renderCurrentState();
  } catch (err) {
    console.error("History fetch failed:", err);
    historyTimeLabel.textContent = `Failed to load historical data (${err.message})`;
  }
}

if (playBtn) {
  playBtn.addEventListener("click", () => {
    if (playTimer) {
      stopPlayback();
      return;
    }
    if (historyData.length <= 1) return;

    playBtn.textContent = "Pause";
    playTimer = setInterval(() => {
      currentHistoryIndex = (currentHistoryIndex + 1) % historyData.length;
      slider.value = currentHistoryIndex;
      renderCurrentState();
    }, 1300);
  });
}

if (slider) {
  slider.addEventListener("input", (e) => {
    stopPlayback();
    currentHistoryIndex = Number(e.target.value);
    renderCurrentState();
  });
}

/* --- Mode Swapping (Tabs) --- */
if (tabLive) {
  tabLive.addEventListener("click", () => {
    if (currentMode === "live") return;
    currentMode = "live";
    tabLive.classList.add("active");
    tabHistory.classList.remove("active");
    liveView.classList.add("active");
    historyView.classList.remove("active");

    stopPlayback();
    startLivePolling();
  });
}

if (tabHistory) {
  tabHistory.addEventListener("click", () => {
    if (currentMode === "history") return;
    currentMode = "history";
    tabHistory.classList.add("active");
    tabLive.classList.remove("active");
    historyView.classList.add("active");
    liveView.classList.remove("active");

    stopLivePolling();
    fetchHistoryData();
  });
}

if (refreshBtn) {
  refreshBtn.addEventListener("click", fetchLiveTraffic);
}

map.on("zoomend", () => {
  updateHeatmapLayer();
  renderBusMarkers();
});

if (fullscreenBtn) {
  fullscreenBtn.addEventListener("click", toggleFullView);
}

// Start in Live Mode
startLivePolling();
