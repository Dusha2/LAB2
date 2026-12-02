const WS_URL = "ws://localhost:21700";
const CONFIG_URL = "http://localhost:21700/config";

const SPEED_OF_LIGHT_KM_S = 300000; // км/с
const MAX_RANGE_KM = 150; // Покриває максимальну відстань ~141 км (зона 200x200 км)
const TRAIL_ROTATIONS = 4; // Скільки обертів антени зберігається слід цілі
const RENDER_INTERVAL_MS = 40; // Обмеження частоти перемальовки (~25 FPS)

let socket = null;
let detections = [];
let currentAngle = 0;
let prevAngle = null;
let completedRotations = 0;
let currentSweep = 0;
let needsRender = false;
let lastRenderTime = 0;
let currentConfig = {};

const wsStatusEl = document.getElementById("ws-status");
const reconnectBtn = document.getElementById("reconnect-btn");
const angleValueEl = document.getElementById("angle-value");
const pointsValueEl = document.getElementById("points-value");
const rotationsValueEl = document.getElementById("rotations-value");
const configForm = document.getElementById("config-form");
const refreshConfigBtn = document.getElementById("refresh-config-btn");
const clearTrailsBtn = document.getElementById("clear-trails-btn");
const apiMessageEl = document.getElementById("api-message");

const inputs = {
  measurementsPerRotation: document.getElementById("measurementsPerRotation"),
  rotationSpeed: document.getElementById("rotationSpeed"),
  numberOfTargets: document.getElementById("numberOfTargets"),
  targetSpeed: document.getElementById("targetSpeed"),
};

const radarLayout = {
  paper_bgcolor: "#111a22",
  plot_bgcolor: "#111a22",
  margin: { t: 36, b: 36, l: 40, r: 85 },
  polar: {
    bgcolor: "#081015",
    radialaxis: {
      visible: true,
      range: [0, MAX_RANGE_KM],
      dtick: 30,
      ticksuffix: " км",
      color: "#64748b",
      gridcolor: "rgba(34, 197, 94, 0.22)",
      linecolor: "rgba(34, 197, 94, 0.4)",
      tickfont: { color: "#94a3b8", size: 11 },
    },
    angularaxis: {
      direction: "clockwise",
      rotation: 90,
      dtick: 30,
      color: "#94a3b8",
      gridcolor: "rgba(34, 197, 94, 0.22)",
      linecolor: "rgba(34, 197, 94, 0.45)",
      tickfont: { color: "#cbd5e1", size: 12 },
    },
  },
  uirevision: "radar-fixed-view",
};

const plotlyConfig = {
  responsive: true,
  displayModeBar: false,
};

// Формула розрахунку відстані: R = (c * t) / 2
function calculateDistanceKm(timeSeconds) {
  return (SPEED_OF_LIGHT_KM_S * timeSeconds) / 2;
}

function setConnectionBadge(connected) {
  wsStatusEl.textContent = connected ? "Підключено" : "Відключено";
  wsStatusEl.className = connected
    ? "badge badge-online"
    : "badge badge-offline";
}

function showApiMessage(text, isError = false) {
  apiMessageEl.textContent = text;
  apiMessageEl.className = isError
    ? "api-message error"
    : "api-message success";
}

function buildTraces() {
  const sweepLineTrace = {
    type: "scatterpolar",
    mode: "lines",
    r: [0, MAX_RANGE_KM],
    theta: [currentAngle, currentAngle],
    line: { color: "rgba(34, 197, 94, 0.8)", width: 2 },
    hoverinfo: "skip",
    showlegend: false,
  };

  const rValues = [];
  const thetaValues = [];
  const colorValues = [];
  const opacityValues = [];
  const sizeValues = [];
  const hoverTexts = [];

  for (const point of detections) {
    const age = Math.max(0, currentSweep - point.sweep);
    const fadeRatio = Math.max(0, 1 - age / TRAIL_ROTATIONS);

    rValues.push(point.distance);
    thetaValues.push(point.angle);
    colorValues.push(point.logPower);
    opacityValues.push(Math.max(0.08, fadeRatio));
    sizeValues.push(5 + fadeRatio * 6);
    hoverTexts.push(
      `Азимут: ${point.angle.toFixed(1)}°<br>` +
        `Відстань: ${point.distance.toFixed(2)} км<br>` +
        `Час сигналу: ${(point.time * 1000).toFixed(3)} мс<br>` +
        `Потужність: ${point.power.toFixed(2)} (log₁₀: ${point.logPower.toFixed(2)})`,
    );
  }

  const targetsTrace = {
    type: "scatterpolar",
    mode: "markers",
    r: rValues,
    theta: thetaValues,
    text: hoverTexts,
    hoverinfo: "text",
    marker: {
      size: sizeValues,
      color: colorValues,
      opacity: opacityValues,
      colorscale: [
        [0, "#38bdf8"],
        [0.35, "#22c55e"],
        [0.7, "#facc15"],
        [1, "#ef4444"],
      ],
      cmin: -0.7,
      cmax: 4,
      colorbar: {
        title: { text: "log₁₀(Power)", font: { color: "#cbd5e1", size: 12 } },
        tickfont: { color: "#94a3b8", size: 11 },
        thickness: 14,
        len: 0.75,
      },
      line: { width: 0 },
    },
    showlegend: false,
  };

  return [sweepLineTrace, targetsTrace];
}

function renderRadar() {
  Plotly.react("radar-plot", buildTraces(), radarLayout, plotlyConfig);
  angleValueEl.textContent = `${currentAngle.toFixed(1)}°`;
  pointsValueEl.textContent = String(detections.length);
  rotationsValueEl.textContent = String(completedRotations);
}

function animationLoop(timestamp) {
  if (needsRender && timestamp - lastRenderTime >= RENDER_INTERVAL_MS) {
    renderRadar();
    lastRenderTime = timestamp;
    needsRender = false;
  }
  requestAnimationFrame(animationLoop);
}

function handleRadarMessage(rawData) {
  let payload;
  try {
    payload = JSON.parse(rawData);
  } catch (err) {
    console.error("Помилка розбору JSON:", err);
    return;
  }

  const angle = Number(payload.scanAngle);
  if (Number.isNaN(angle)) return;

  // Визначаємо завершення повного оберту, коли кут переходить через 360° до 0°
  if (prevAngle !== null && angle < prevAngle) {
    completedRotations += 1;
  }
  prevAngle = angle;
  currentAngle = angle;
  currentSweep = completedRotations + currentAngle / 360;

  if (
    Array.isArray(payload.echoResponses) &&
    payload.echoResponses.length > 0
  ) {
    for (const echo of payload.echoResponses) {
      const distance = calculateDistanceKm(echo.time);
      const power = Number(echo.power);
      const logPower = power > 0 ? Math.log10(power) : -1;

      detections.push({
        angle: currentAngle,
        distance,
        time: echo.time,
        power,
        logPower,
        sweep: currentSweep,
      });
    }
  }

  // Прибираємо точки, які старіші за TRAIL_ROTATIONS обертів
  detections = detections.filter(
    (point) => currentSweep - point.sweep <= TRAIL_ROTATIONS,
  );
  needsRender = true;
}

function connectWebSocket() {
  if (
    socket &&
    (socket.readyState === WebSocket.OPEN ||
      socket.readyState === WebSocket.CONNECTING)
  ) {
    socket.close();
  }

  socket = new WebSocket(WS_URL);

  socket.onopen = () => {
    setConnectionBadge(true);
  };

  socket.onmessage = (event) => {
    handleRadarMessage(event.data);
  };

  socket.onclose = () => {
    setConnectionBadge(false);
  };

  socket.onerror = (error) => {
    console.error("Помилка WebSocket:", error);
    setConnectionBadge(false);
  };
}

async function loadConfig() {
  try {
    const response = await fetch(CONFIG_URL);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const config = await response.json();
    currentConfig = config;

    inputs.measurementsPerRotation.value = config.measurementsPerRotation;
    inputs.rotationSpeed.value = config.rotationSpeed;
    inputs.numberOfTargets.value = config.numberOfTargets;
    inputs.targetSpeed.value = config.targetSpeed;
  } catch (err) {
    showApiMessage(`Не вдалося завантажити конфігурацію: ${err.message}`, true);
  }
}

async function updateConfig(event) {
  event.preventDefault();

  const updatedPayload = {
    measurementsPerRotation: Number(inputs.measurementsPerRotation.value),
    rotationSpeed: Number(inputs.rotationSpeed.value),
    numberOfTargets: Number(inputs.numberOfTargets.value),
    targetSpeed: Number(inputs.targetSpeed.value),
  };

  try {
    const response = await fetch(CONFIG_URL, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(updatedPayload),
    });

    const result = await response.json();

    if (!response.ok) {
      const errorText =
        result.error || result.message || `Помилка ${response.status}`;
      showApiMessage(`Сервер відхилив запит: ${errorText}`, true);
      return;
    }

    // Якщо кількість цілей змінилася, емулятор розставляє їх заново — очищаємо старі сліди
    if (updatedPayload.numberOfTargets !== currentConfig.numberOfTargets) {
      detections = [];
    }

    currentConfig = { ...currentConfig, ...updatedPayload };
    showApiMessage("Параметри радара успішно оновлено.");
    needsRender = true;
  } catch (err) {
    showApiMessage(`Помилка запиту до API: ${err.message}`, true);
  }
}

reconnectBtn.addEventListener("click", connectWebSocket);
refreshConfigBtn.addEventListener("click", async () => {
  await loadConfig();
  showApiMessage("Поточні параметри завантажено з сервера.");
});
clearTrailsBtn.addEventListener("click", () => {
  detections = [];
  needsRender = true;
});
configForm.addEventListener("submit", updateConfig);

// Ініціалізація додатку
renderRadar();
requestAnimationFrame(animationLoop);
loadConfig();
connectWebSocket();
