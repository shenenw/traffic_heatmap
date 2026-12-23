/* ==========================================================================
   File: public/app.js
   Date: December 23, 2026
   Name: pkd
   Description: Edmonton Traffic Heatmap logic — fetches live traffic from
                /api/live and 24-hour circular history from /api/history,
                with zoom-adaptive screen clustering, weighted area hover
                previews, mobile Full View toggle, and fetch timeouts.
   ========================================================================== */

const BUS_ZOOM_THRESHOLD = 14;
const LABEL_ZOOM_THRESHOLD = 15;
const LIVE_POLL_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 12 * 1000;
const HOVER_RADIUS_PX = 26;
const CLUSTER_RADIUS_PX = 18; // Screen-pixel radius for zoom-invariant heatmap clustering

const WEIGHT_NORMAL = 0.12;
const WEIGHT_SLOW = 0.60;
const WEIGHT_HEAVY = 1.00;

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
      filter: saturate(1.22) contrast(1.06);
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

// maxZoom: 1 prevents Leaflet.heat from dividing weights by 2^(maxZoom - zoom) at overview zooms.
// minOpacity: 0.05 prevents simpleheat from clamping 0.38 Blue points up into Green.
const heatLayer = typeof L.heatLayer === "function"
  ? L.heatLayer([], {
      minOpacity: 0.05,
      maxZoom: 1,
      max: 1.0,
      radius: 13,
      blur: 9,
      gradient: {
        0.10: "#3b82f6", // Soft blue outer halo
        0.34: "#2563eb", // Royal Blue: Normal Flow (1–2 normal buses)
        0.44: "#0284c7", // Ocean Blue: Light pair of normal buses
        0.55: "#16a34a", // Emerald Green: Busy Corridor (3+ normal buses)
        0.74: "#f97316", // Vivid Orange: Slow / Delayed
        0.92: "#dc2626"  // Deep Red: Heavy Congestion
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

/* --- Unified Urban Signal-Tolerant Weighting (Live + Legacy 24h KV Slots) --- */
function calculateUrbanWeight(speedKmh, normalSpeed, delaySec) {
  const hasNormal = normalSpeed !== null && normalSpeed !== undefined;
  const hasDelay = delaySec !== null && delaySec !== undefined;
  const isFreewayCell = hasNormal && normalSpeed >= 65.0;
  const isCalibrated = hasNormal && normalSpeed >= 15.0;
  const ratio = isCalibrated ? speedKmh / normalSpeed : null;

  if (isFreewayCell) {
    if (speedKmh < 30.0 || (ratio < 0.45 && (!hasDelay || delaySec >= 120))) {
      return WEIGHT_HEAVY;
    }
    if (speedKmh < 50.0 || ratio < 0.70) {
      return WEIGHT_SLOW;
    }
    return WEIGHT_NORMAL;
  }

  if (speedKmh >= 35.0) {
    if (ratio !== null && ratio < 0.65 && hasDelay && delaySec >= 300) {
      return WEIGHT_SLOW;
    }
    return WEIGHT_NORMAL;
  }

  if (hasDelay) {
    if (delaySec < 180) {
      if (speedKmh < 10.0 && hasNormal && normalSpeed >= 35.0) {
        return WEIGHT_SLOW;
      }
      return WEIGHT_NORMAL;
    }
    if (
      (delaySec >= 300 && (speedKmh < 18.0 || (ratio !== null && ratio < 0.40))) ||
      (delaySec >= 180 && speedKmh < 12.0)
    ) {
      return WEIGHT_HEAVY;
    }
    if ((ratio !== null && ratio < 0.65) || (ratio === null && speedKmh < 25.0)) {
      return WEIGHT_SLOW;
    }
    return WEIGHT_NORMAL;
  }

  if (speedKmh < 10.0 && (!hasNormal || normalSpeed >= 30.0)) {
    return WEIGHT_HEAVY;
  }
  if (speedKmh < 15.0 && (ratio === null || ratio < 0.45)) {
    return WEIGHT_SLOW;
  }
  return WEIGHT_NORMAL;
}

function getVehicleWeight(v) {
  if (Array.isArray(v) && typeof v[3] === "number" && v.length >= 7) {
    return calculateUrbanWeight(v[3], v[6], v[7]);
  }
  const raw = v[2];
  return raw <= 0.25 ? WEIGHT_NORMAL : raw;
}

function congestionColor(weight) {
  if (weight >= 0.85) return "#dc2626";
  if (weight >= 0.50) return "#f97316";
  return "#2563eb";
}

function congestionStatus(weight) {
  if (weight >= 0.85) return "Heavy congestion";
  if (weight >= 0.50) return "Slow / delayed";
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
function scoreClusterHeat(count, sevSum, maxSev) {
  const normalDensityHeat =
    count === 1 ? 0.38 :
    count === 2 ? 0.42 :
    Math.min(0.58, 0.52 + (count - 3) * 0.02);

  if (maxSev <= 0) {
    // Pure normal traffic: 1-2 buses = Blue (0.38-0.42), 3+ buses = capped Green (0.52-0.58)
    return normalDensityHeat;
  }

  const avgSev = sevSum / count;
  const effectiveSev = 0.70 * avgSev + 0.30 * maxSev;
  const congestionHeat = 0.42 + 0.56 * Math.pow(effectiveSev, 0.68);
  return Math.min(0.99, Math.max(normalDensityHeat, congestionHeat));
}

function buildClusteredHeatPoints(vehicles) {
  if (!vehicles.length) return [];

  const zoom = map.getZoom();
  const radiusSq = CLUSTER_RADIUS_PX * CLUSTER_RADIUS_PX;
  const minSepSq = 14 * 14;

  // Project vehicles to zoom-level world pixels and sort congested buses first so jams anchor clusters
  const items = new Array(vehicles.length);
  for (let i = 0; i < vehicles.length; i++) {
    const v = vehicles[i];
    const weight = getVehicleWeight(v);
    const sev = weight >= 0.85 ? 1.0 : weight >= 0.50 ? 0.6 : 0.0;
    const pt = map.project([v[0], v[1]], zoom);
    items[i] = { lat: v[0], lon: v[1], px: pt.x, py: pt.y, sev };
  }
  items.sort((a, b) => b.sev - a.sev);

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
      c.count++;
      c.latSum += it.lat;
      c.lonSum += it.lon;
      c.pxSum += it.px;
      c.pySum += it.py;
      c.px = c.pxSum / c.count;
      c.py = c.pySum / c.count;
      c.sevSum += it.sev;
      if (it.sev > c.maxSev) c.maxSev = it.sev;
    } else {
      clusters.push({
        count: 1,
        latSum: it.lat,
        lonSum: it.lon,
        pxSum: it.px,
        pySum: it.py,
        px: it.px,
        py: it.py,
        sevSum: it.sev,
        maxSev: it.sev
      });
    }
  }

  // Secondary pass: merge any centroids that drifted closer than 14px so Leaflet.heat never double-sums
  for (let i = 0; i < clusters.length; i++) {
    const a = clusters[i];
    if (!a) continue;
    for (let j = i + 1; j < clusters.length; j++) {
      const b = clusters[j];
      if (!b) continue;
      const dx = a.px - b.px;
      const dy = a.py - b.py;
      if (dx * dx + dy * dy < minSepSq) {
        a.count += b.count;
        a.latSum += b.latSum;
        a.lonSum += b.lonSum;
        a.pxSum += b.pxSum;
        a.pySum += b.pySum;
        a.px = a.pxSum / a.count;
        a.py = a.pySum / a.count;
        a.sevSum += b.sevSum;
        if (b.maxSev > a.maxSev) a.maxSev = b.maxSev;
        clusters[j] = null;
      }
    }
  }

  const points = [];
  for (let i = 0; i < clusters.length; i++) {
    const c = clusters[i];
    if (!c) continue;
    points.push([
      c.latSum / c.count,
      c.lonSum / c.count,
      scoreClusterHeat(c.count, c.sevSum, c.maxSev)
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

  const edgeLatLng = map.containerPointToLatLng([
    containerPoint.x + HOVER_RADIUS_PX,
    containerPoint.y - HOVER_RADIUS_PX
  ]);
  const degPerPxLat = Math.abs(edgeLatLng.lat - latlng.lat) / HOVER_RADIUS_PX;
  const degPerPxLon = Math.abs(edgeLatLng.lng - latlng.lng) / HOVER_RADIUS_PX;
  if (degPerPxLat === 0 || degPerPxLon === 0) return null;

  const maxDistSq = HOVER_RADIUS_PX * HOVER_RADIUS_PX;

  let count = 0;
  let delayedCount = 0;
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
    const busWeight = getVehicleWeight(v);
    const speed = v[3];
    const normalSpeed = v[6];
    const delaySec = v[7];

    count++;
    if (busWeight >= 0.50) delayedCount++;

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
  if (avgWeight >= 0.78) {
    statusLabel = "Heavy congestion";
    badgeColor = "#dc2626";
  } else if (avgWeight >= 0.36) {
    statusLabel = "Slow / delayed";
    badgeColor = "#f97316";
  } else if (count >= 3) {
    statusLabel = "Busy corridor (Normal flow)";
    badgeColor = "#16a34a";
  }

  return {
    count,
    delayedCount,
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
  const delayedNote = summary.delayedCount > 0
    ? ` (${summary.delayedCount} delayed)`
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
    `<div class="area-tip-hint">${busNoun} nearby${delayedNote} • Click to zoom in</div>`;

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

  vehicles.forEach((v) => {
    const [lat, lon, , speed, route, busId, normalSpeed = null, delaySec = null] = v;
    const weight = getVehicleWeight(v);
    const marker = L.circleMarker([lat, lon], {
      radius: zoom >= 15 ? 7 : 5,
      fillColor: congestionColor(weight),
      color: "#ffffff",
      weight: 1.5,
      opacity: 1,
      fillOpacity: 0.92
    });

    const normalText = normalSpeed !== null ? `~${normalSpeed} km/h` : "uncalibrated";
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
  });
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
