/*
  File: public/app.js
  Date: December 9, 2026
  Name: pkd
  Description: Leaflet map logic for the Edmonton Traffic Heatmap — loads rolling
               hourly history.json, renders the congestion heatmap, zoomed-in bus
               markers with speeds/delays, timeline playback, and Full View reset.
*/

const BUS_ZOOM_THRESHOLD = 14;
const LABEL_ZOOM_THRESHOLD = 15;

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

let historyData = [];
let currentIndex = 0;
let playTimer = null;

const slider = document.getElementById("timeSlider");
const playBtn = document.getElementById("playBtn");
const timeLabel = document.getElementById("timeLabel");
const statsLabel = document.getElementById("statsLabel");
const zoomHint = document.getElementById("zoomHint");
const fullscreenBtn = document.getElementById("fullscreenBtn");
const legendPanel = document.getElementById("legendPanel");
const legendToggle = document.getElementById("legendToggle");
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
    // Mobile starts collapsed as a compact pill; laptop/desktop stays open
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

// Auto-collapse legend when zooming or panning on mobile so it stays out of the way
map.on("zoomstart dragstart", () => {
  if (document.body.dataset.device === "mobile") {
    setLegendCollapsed(true);
  }
});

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

  if (zoom < BUS_ZOOM_THRESHOLD) {
    zoomHint.textContent = "Zoom in (level 14+) to inspect individual buses & speeds.";
    return;
  }

  zoomHint.textContent = "Showing individual buses. Click any dot for details.";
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

    const normalText = normalSpeed !== null ? `~${normalSpeed} km/h` : "learning…";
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

function renderFrame(index) {
  if (!historyData.length) return;
  currentIndex = index;
  const snap = historyData[index];
  const vehicles = snap.vehicles || [];

  const heatPoints = vehicles.map(v => [v[0], v[1], v[2]]);
  heatLayer.setLatLngs(heatPoints);

  timeLabel.textContent = snap.label || snap.hour_key;
  const avgSpeed = vehicles.length
    ? (vehicles.reduce((sum, v) => sum + v[3], 0) / vehicles.length).toFixed(1)
    : "0.0";
  statsLabel.textContent = `${vehicles.length} buses • avg ${avgSpeed} km/h`;

  renderBusMarkers(vehicles);
}

slider.addEventListener("input", (e) => {
  renderFrame(Number(e.target.value));
});

playBtn.addEventListener("click", () => {
  if (playTimer) {
    clearInterval(playTimer);
    playTimer = null;
    playBtn.textContent = "Play";
    return;
  }
  if (historyData.length <= 1) return;

  playBtn.textContent = "Pause";
  playTimer = setInterval(() => {
    const next = (currentIndex + 1) % historyData.length;
    slider.value = next;
    renderFrame(next);
  }, 1200);
});

map.on("zoomend", () => {
  if (historyData.length) {
    renderBusMarkers(historyData[currentIndex].vehicles || []);
  }
});

fullscreenBtn.addEventListener("click", () => {
  map.fitBounds(EDMONTON_BOUNDS, {
    padding: [20, 20],
    animate: true
  });
});

fetch(`history.json?t=${Date.now()}`)
  .then(res => {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  })
  .then(data => {
    if (!Array.isArray(data) || !data.length) {
      timeLabel.textContent = "No historical data yet";
      return;
    }
    historyData = data;
    slider.max = historyData.length - 1;
    slider.value = historyData.length - 1;
    slider.disabled = historyData.length <= 1;
    renderFrame(historyData.length - 1);
  })
  .catch(err => {
    console.error("Failed to load history.json:", err);
    timeLabel.textContent = "Failed to load traffic data";
  });
