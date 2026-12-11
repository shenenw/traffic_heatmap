/* ==========================================================================
   File: public/app.js
   Date: December 11, 2026
   Name: pkd
   Description: Edmonton Traffic Heatmap logic — fetches live traffic from
                /api/live and 24-hour circular history from /api/history.
   ========================================================================== */

const BUS_ZOOM_THRESHOLD = 14;
const LABEL_ZOOM_THRESHOLD = 15;
const LIVE_POLL_MS = 60 * 1000;

// Southwest & Northeast corners of Edmonton metro area
const EDMONTON_BOUNDS = [
  [53.40, -113.71],
  [53.66, -113.30]
];

const map = L.map("map", {
  center: [53.5461, -113.4938],
  zoom: 11
});

L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
}).addTo(map);

const heatLayer = L.heatLayer([], {
  minOpacity: 0.45,
  maxZoom: 13,
  radius: 15,
  blur: 10,
  gradient: { 0.2: "blue", 0.4: "lime", 0.6: "orange", 1.0: "red" }
}).addTo(map);

const busLayer = L.layerGroup().addTo(map);

let currentMode = "live"; // "live" | "history"
let liveTimer = null;
let playTimer = null;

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

/* --- Mobile vs. Desktop Device Detection & Adaptive Legend --- */
let activeDeviceType = null;

function detectDeviceType() {
  const uaMobile =
    navigator.userAgentData?.mobile === true ||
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
  }
}

syncDeviceLayout();
window.addEventListener("resize", syncDeviceLayout);
window.addEventListener("orientationchange", syncDeviceLayout);

if (legendToggle) {
  legendToggle.addEventListener("click", () => {
    if (document.body.dataset.device !== "mobile") return;
    setLegendCollapsed(!legendPanel.classList.contains("is-collapsed"));
  });
}

map.on("zoomstart dragstart", () => {
  if (document.body.dataset.device === "mobile") {
    setLegendCollapsed(true);
  }
});

/* --- Congestion Formatting & Rendering --- */
function congestionColor(intensity) {
  if (intensity >= 0.9) return "#dc2626";  // Red
  if (intensity >= 0.5) return "#f97316";  // Orange
  return "#2563eb";                        // Blue
}

function congestionStatus(intensity) {
  if (intensity >= 0.9) return "Heavy congestion";
  if (intensity >= 0.5) return "Slow / delayed";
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
  } else {
    const snap = historyData[currentHistoryIndex];
    return snap ? snap.vehicles || [] : [];
  }
}

function renderBusMarkers() {
  busLayer.clearLayers();
  const vehicles = getActiveVehicles();
  const zoom = map.getZoom();
  const isMobile = document.body.dataset.device === "mobile";

  if (zoom < BUS_ZOOM_THRESHOLD) {
    zoomHint.textContent = isMobile
      ? "Zoom 14+ for individual bus speeds."
      : "Zoom in (level 14+) to inspect individual buses & speeds.";
    return;
  }

  zoomHint.textContent = isMobile
    ? "Tap any bus dot for details."
    : "Showing individual buses. Click any dot for details.";
  const showPermanentLabels = zoom >= LABEL_ZOOM_THRESHOLD;

  vehicles.forEach(([lat, lon, intensity, speed, route, busId, normalSpeed = null, delaySec = null]) => {
    const marker = L.circleMarker([lat, lon], {
      radius: zoom >= 15 ? 7 : 5,
      fillColor: congestionColor(intensity),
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
      marker.bindTooltip(`Route ${route} • ${speed} km/h (${delayText})`, {
        direction: "top",
        offset: [0, -4]
      });
    }

    marker.bindPopup(
      `<strong>Route ${route}</strong> (Bus #${busId})<br>` +
      `Speed: <strong>${speed} km/h</strong> (Area normal: ${normalText})<br>` +
      `Schedule: <strong>${delayText}</strong><br>` +
      `Status: ${congestionStatus(intensity)}`
    );

    marker.addTo(busLayer);
  });
}

function renderCurrentState() {
  const vehicles = getActiveVehicles();
  const heatPoints = vehicles.map(v => [v[0], v[1], v[2]]);
  heatLayer.setLatLngs(heatPoints);

  const avgSpeed = vehicles.length
    ? (vehicles.reduce((sum, v) => sum + v[3], 0) / vehicles.length).toFixed(1)
    : "0.0";

  if (currentMode === "live") {
    liveTimeLabel.textContent = liveData ? liveData.label : "Fetching live ETS traffic…";
    liveStatsLabel.textContent = liveData ? `${vehicles.length} moving buses • avg ${avgSpeed} km/h` : "";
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
    const res = await fetch(`/api/live?t=${Date.now()}`, { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const snap = await res.json();
    if (snap.error) throw new Error(snap.error);
    liveData = snap;
    if (currentMode === "live") renderCurrentState();
  } catch (err) {
    console.error("Live traffic failed:", err);
    if (currentMode === "live" && !liveData) {
      liveTimeLabel.textContent = "Unable to reach live transit feed";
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
  playBtn.textContent = "Play";
}

async function fetchHistoryData() {
  historyTimeLabel.textContent = "Loading 24h history…";
  historyStatsLabel.textContent = "";
  slider.disabled = true;

  try {
    const res = await fetch(`/api/history?t=${Date.now()}`, { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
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
    historyTimeLabel.textContent = "Failed to load historical data";
  }
}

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

slider.addEventListener("input", (e) => {
  stopPlayback();
  currentHistoryIndex = Number(e.target.value);
  renderCurrentState();
});

/* --- Mode Swapping (Tabs) --- */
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

refreshBtn.addEventListener("click", fetchLiveTraffic);

map.on("zoomend", () => {
  renderBusMarkers();
});

fullscreenBtn.addEventListener("click", () => {
  map.fitBounds(EDMONTON_BOUNDS, {
    padding: [20, 20],
    animate: true
  });
});

// Start in Live Mode
startLivePolling();
