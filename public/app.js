/*
  File: public/app.js
  Date: December 11, 2026
  Name: pkd
  Description: Live-only Leaflet map logic for the Edmonton Traffic Heatmap —
               fetches real-time ETS bus congestion directly from /api/live every
               60 seconds (no history.json dependency), renders heatmap & zoomed-in
               bus speeds/delays, Full View reset, and adaptive mobile/desktop legend.
*/

const BUS_ZOOM_THRESHOLD = 14;
const LABEL_ZOOM_THRESHOLD = 15;
const AUTO_REFRESH_MS = 60 * 1000; // Refresh live traffic every 60 seconds

// Southwest & Northeast corners of the Edmonton metro heatmap area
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

let currentVehicles = [];

const timeLabel = document.getElementById("timeLabel");
const statsLabel = document.getElementById("statsLabel");
const refreshBtn = document.getElementById("refreshBtn");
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

/* --- Map Rendering --- */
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

function renderBusMarkers(vehicles) {
  busLayer.clearLayers();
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

function renderSnapshot(snap) {
  currentVehicles = snap.vehicles || [];

  const heatPoints = currentVehicles.map(v => [v[0], v[1], v[2]]);
  heatLayer.setLatLngs(heatPoints);

  timeLabel.textContent = snap.label || "Live";
  const avgSpeed = currentVehicles.length
    ? (currentVehicles.reduce((sum, v) => sum + v[3], 0) / currentVehicles.length).toFixed(1)
    : "0.0";
  statsLabel.textContent = `${currentVehicles.length} moving buses • avg ${avgSpeed} km/h`;

  renderBusMarkers(currentVehicles);
}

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
    renderSnapshot(snap);
  } catch (err) {
    console.error("Live traffic fetch failed:", err);
    if (!currentVehicles.length) {
      timeLabel.textContent = "Unable to reach live transit feed";
    }
  } finally {
    if (refreshBtn) {
      refreshBtn.disabled = false;
      refreshBtn.textContent = "↻ Refresh";
    }
  }
}

if (refreshBtn) {
  refreshBtn.addEventListener("click", fetchLiveTraffic);
}

map.on("zoomend", () => {
  renderBusMarkers(currentVehicles);
});

fullscreenBtn.addEventListener("click", () => {
  map.fitBounds(EDMONTON_BOUNDS, {
    padding: [20, 20],
    animate: true
  });
});

fetchLiveTraffic();
setInterval(fetchLiveTraffic, AUTO_REFRESH_MS);
