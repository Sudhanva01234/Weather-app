// No API key is needed here: all weather and AI calls go through the Flask
// backend, which reads the keys from the .env file.

let currentLocation = null;   // { lat, lon, name } of the place on screen
let latestRequestId = 0;      // ignores slow responses from older searches

const WORLD_VIEW = { center: [20, 10], zoom: 2 };
const mapElement = document.getElementById('map');
const WEATHER_LAYERS_ENABLED = mapElement.dataset.layers === 'on';

let map = L.map('map', { worldCopyJump: true, minZoom: 2 }).setView(WORLD_VIEW.center, WORLD_VIEW.zoom);

// English map tiles (Esri Light Gray, no key needed): the base map without labels,
// weather layers on top of it, then the English place names on top again so they
// stay readable. (CARTO's free tiles now need an API key and only show a watermark.)
const ESRI_URL = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas';

L.tileLayer(`${ESRI_URL}/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}`, {
    attribution: 'Base map &copy; <a href="https://www.esri.com">Esri</a> &mdash; Esri, HERE, Garmin, &copy; OpenStreetMap contributors',
    maxNativeZoom: 16,
    maxZoom: 19
}).addTo(map);

map.createPane('labels');
map.getPane('labels').style.zIndex = 450;
map.getPane('labels').style.pointerEvents = 'none';
L.tileLayer(`${ESRI_URL}/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}`, {
    pane: 'labels',
    maxNativeZoom: 16,
    maxZoom: 19
}).addTo(map);

let marker;

// =======================
// GLOBAL MAP: WEATHER LAYERS
// =======================
// Tiles come from OpenWeather through the Flask server (/tiles/...), so the key stays secret.
const OVERLAYS = {
    temp:   { label: "🌡️ Temperature", legend: "Temperature (°C)",
              stops: [[-40, "#821692"], [-20, "#208cec"], [0, "#23dddd"], [10, "#c2ff28"], [20, "#fff028"], [30, "#fc8014"]] },
    rain:   { label: "🌧️ Rain", legend: "Rain (mm/h)",
              stops: [[0, "rgba(120,120,190,0.15)"], [1, "#6e6ecd"], [10, "#5050e1"], [50, "#2828f0"], [140, "#1414ff"]] },
    clouds: { label: "☁️ Clouds", legend: "Cloud cover (%)",
              stops: [[0, "rgba(255,255,255,0.15)"], [50, "rgba(225,225,245,0.7)"], [100, "#d8d8f0"]] },
    wind:   { label: "💨 Wind", legend: "Wind speed (m/s)",
              stops: [[1, "rgba(238,206,206,0.2)"], [5, "#eecece"], [15, "#b364bc"], [25, "#744cac"], [50, "#3f213b"]] }
};

let activeOverlay = null;
let overlayLayer = null;
let overlayErrors = 0;

function setOverlay(id) {
    if (overlayLayer) {
        map.removeLayer(overlayLayer);
        overlayLayer = null;
    }
    activeOverlay = id || null;
    overlayErrors = 0;
    setMapNote("");

    if (activeOverlay) {
        overlayLayer = L.tileLayer(`/tiles/${activeOverlay}/{z}/{x}/{y}.png`, {
            opacity: 0.8,
            maxNativeZoom: 6,   // fewer weather requests; tiles are scaled when zoomed in further
            maxZoom: 19,
            zIndex: 5,
            attribution: 'Weather layers &copy; <a href="https://openweathermap.org">OpenWeather</a>'
        });
        overlayLayer.on('tileerror', () => {
            overlayErrors += 1;
            if (overlayErrors === 3) {
                setMapNote("Weather layer unavailable right now (check the OpenWeather key).");
            }
        });
        overlayLayer.addTo(map);
    }

    document.querySelectorAll('.layer-btn').forEach(btn => {
        btn.classList.toggle('active', (btn.dataset.layer || null) === activeOverlay);
    });
    renderLegend();
}

function renderLegend() {
    const legend = document.getElementById('mapLegend');
    if (!legend) return;
    const overlay = activeOverlay && OVERLAYS[activeOverlay];
    if (!overlay) {
        legend.style.display = 'none';
        return;
    }
    const colors = overlay.stops.map(s => s[1]).join(', ');
    legend.style.display = 'block';
    legend.innerHTML = `
        <div class="legend-title">${escapeHtml(overlay.legend)}</div>
        <div class="legend-bar" style="background: linear-gradient(to right, ${colors})"></div>
        <div class="legend-labels">${overlay.stops.map(s => `<span>${s[0]}</span>`).join('')}</div>
    `;
}

function setMapNote(text) {
    const note = document.getElementById('mapPanelNote');
    if (note) {
        note.textContent = text;
        note.style.display = text ? 'block' : 'none';
    }
}

// =======================
// GLOBAL MAP: CONTROL PANEL + LEGEND
// =======================
const GlobalMapPanel = L.Control.extend({
    options: { position: 'topright' },
    onAdd: function () {
        const div = L.DomUtil.create('div', 'map-panel');
        const layerButtons = WEATHER_LAYERS_ENABLED
            ? `<div class="map-panel-layers">
                   <button type="button" class="layer-btn" data-layer="">Off</button>
                   ${Object.entries(OVERLAYS).map(([id, o]) =>
                       `<button type="button" class="layer-btn" data-layer="${id}">${o.label}</button>`).join('')}
               </div>`
            : `<div class="map-panel-note" style="display:block">Add OPENWEATHER_API_KEY to .env to see weather layers.</div>`;

        div.innerHTML = `
            <button type="button" class="map-panel-title" aria-expanded="true">
                🌍 Weather layers <span class="map-panel-chevron">▾</span>
            </button>
            <div class="map-panel-body">
                ${layerButtons}
                <label class="map-panel-check">
                    <input type="checkbox" id="cityTempsToggle" checked> 🏙️ City temperatures
                </label>
                <button type="button" class="map-panel-world" id="worldViewBtn">🌐 World view</button>
            </div>
            <div class="map-panel-note" id="mapPanelNote"></div>
        `;

        // Collapsible, and collapsed from the start on small screens so the map stays visible.
        const title = div.querySelector('.map-panel-title');
        const setCollapsed = collapsed => {
            div.classList.toggle('collapsed', collapsed);
            title.setAttribute('aria-expanded', String(!collapsed));
        };
        title.addEventListener('click', () => setCollapsed(!div.classList.contains('collapsed')));
        setCollapsed(mapElement.clientWidth < 700);

        div.querySelectorAll('.layer-btn').forEach(btn => {
            btn.addEventListener('click', () => setOverlay(btn.dataset.layer));
        });
        div.querySelector('#cityTempsToggle').addEventListener('change', e => {
            if (e.target.checked) {
                cityLayer.addTo(map);
                declutterCities();
            } else {
                map.removeLayer(cityLayer);
            }
        });
        div.querySelector('#worldViewBtn').addEventListener('click', () => {
            moveMap(WORLD_VIEW.center, WORLD_VIEW.zoom);
        });

        L.DomEvent.disableClickPropagation(div);
        L.DomEvent.disableScrollPropagation(div);
        return div;
    }
});

const LegendControl = L.Control.extend({
    options: { position: 'bottomleft' },
    onAdd: function () {
        const div = L.DomUtil.create('div', 'map-legend');
        div.id = 'mapLegend';
        L.DomEvent.disableClickPropagation(div);
        return div;
    }
});

new GlobalMapPanel().addTo(map);
new LegendControl().addTo(map);

// =======================
// GLOBAL MAP: LIVE CITY TEMPERATURES
// =======================
const cityLayer = L.layerGroup().addTo(map);
let cityMarkers = [];  // in priority order (biggest cities first)

function weatherEmoji(code, isDay) {
    if (code === 0) return isDay ? "☀️" : "🌙";
    if (code === 1 || code === 2) return isDay ? "🌤️" : "☁️";
    if (code === 3) return "☁️";
    if (code === 45 || code === 48) return "🌫️";
    if (code >= 51 && code <= 67) return "🌧️";
    if (code >= 71 && code <= 77) return "❄️";
    if (code >= 80 && code <= 82) return "🌦️";
    if (code === 85 || code === 86) return "🌨️";
    if (code >= 95) return "⛈️";
    return "🌡️";
}

function tempColor(t) {
    const scale = [[-20, "#7aa6ff"], [0, "#9bdcff"], [10, "#b9f0b0"], [20, "#ffe680"], [28, "#ffb366"], [35, "#ff7a7a"]];
    let color = scale[0][1];
    for (const [limit, c] of scale) {
        if (t >= limit) color = c;
    }
    return color;
}

// Hide city labels that would overlap a bigger city's label at the current zoom.
function declutterCities() {
    if (!map.hasLayer(cityLayer)) return;
    const placed = [];
    cityMarkers.forEach(m => {
        const p = map.latLngToContainerPoint(m.getLatLng());
        const box = { x1: p.x - 30, x2: p.x + 30, y1: p.y - 12, y2: p.y + 12 };
        const overlaps = placed.some(b => !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2));
        if (overlaps) {
            cityLayer.removeLayer(m);
        } else {
            placed.push(box);
            cityLayer.addLayer(m);
        }
    });
}

async function loadWorldCities() {
    try {
        const res = await fetch("/world");
        const data = await readJson(res);
        if (!res.ok || !Array.isArray(data.cities)) throw new Error(data.error || "World data unavailable");

        cityLayer.clearLayers();
        cityMarkers = data.cities.map(c => {
            const icon = L.divIcon({
                className: 'city-temp-icon',
                html: `<div class="city-temp" style="background:${tempColor(c.temp)}">${weatherEmoji(c.code, c.is_day)} ${escapeHtml(c.temp)}°</div>`,
                iconSize: null
            });
            const m = L.marker([c.lat, c.lon], { icon: icon, riseOnHover: true, keyboard: true, title: `${c.name}, ${c.country}` });
            m.bindTooltip(
                `<strong>${escapeHtml(c.name)}, ${escapeHtml(c.country)}</strong><br>` +
                `${escapeHtml(c.temp)}°C, ${escapeHtml(c.description)}<br>Wind ${escapeHtml(c.wind)} m/s`,
                { direction: 'top', offset: [0, -14] }
            );
            m.on('click', () => {
                document.getElementById("cityInput").value = c.name;
                fetchWeather({ city: `${c.name},${c.country}` });
            });
            return m;
        });
        declutterCities();
    } catch (err) {
        console.error("World cities error:", err);
        setMapNote("City temperatures unavailable right now.");
    }
}

map.on('zoomend', declutterCities);
if (WEATHER_LAYERS_ENABLED) setOverlay('temp');
loadWorldCities();
setInterval(loadWorldCities, 15 * 60 * 1000);

// =======================
// MAP CLICK
// =======================
map.on('click', function(e) {
    // wrap() keeps longitude in -180..180 even after panning around the globe
    const point = e.latlng.wrap();
    setMarker(point.lat, point.lng);
    fetchWeather({ lat: point.lat, lon: point.lng });
});

// Leaflet ignores a new zoom while a zoom animation is still running,
// so wait for it to finish first (e.g. clicking "World view" mid-zoom).
function moveMap(center, zoom) {
    const go = () => map.setView(center, zoom === undefined ? Math.max(map.getZoom(), 8) : zoom);
    if (map._animatingZoom) {
        map.once('zoomend', go);
    } else {
        go();
    }
}

function setMarker(lat, lon, recenter = true) {
    if (marker) map.removeLayer(marker);
    marker = L.marker([lat, lon]).addTo(map);
    if (recenter) {
        moveMap([lat, lon]);
    }
}

// =======================
// SEARCH CITY
// =======================
function searchCity() {
    const city = document.getElementById("cityInput").value.trim();
    if (!city) return;

    // The backend returns the city's coordinates, so the map moves too.
    fetchWeather({ city: city });
}

// =======================
// ENTER KEY SUPPORT
// =======================
document.addEventListener("DOMContentLoaded", function () {

    const cityInput = document.getElementById("cityInput");
    const chatInput = document.getElementById("chatInput");

    if (cityInput) {
        cityInput.addEventListener("keydown", function(e){
            if (e.key === "Enter") searchCity();
        });
    }

    if (chatInput) {
        chatInput.addEventListener("keydown", function(e){
            if (e.key === "Enter") sendMessage();
        });
    }
});

// =======================
// FETCH WEATHER
// =======================
async function readJson(res) {
    try {
        return await res.json();
    } catch {
        return {};
    }
}

function fetchWeather(payload) {

    const requestId = ++latestRequestId;
    showStatus("Loading weather…");

    fetch("/weather", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify(payload)
    })
    .then(async res => {
        const data = await readJson(res);
        if (!res.ok || data.error) {
            throw new Error(data.error || "Unable to fetch weather.");
        }
        return data;
    })
    .then(data => {
        if (requestId !== latestRequestId) return; // a newer search has started

        const previousName = currentLocation && currentLocation.name;
        currentLocation = {
            lat: data.current.lat,
            lon: data.current.lon,
            name: data.current.city
        };
        updateChatLocation(previousName);

        // City searches move the map; map clicks keep the marker where it was clicked.
        if (payload.city) {
            setMarker(data.current.lat, data.current.lon);
        }

        displayCurrentWeather(data.current, data);
        displayForecast(data.daily);

        autoScroll();
    })
    .catch(err => {
        if (requestId !== latestRequestId) return;
        console.error("Weather error:", err);
        const message = err instanceof TypeError
            ? "Cannot reach the app server. Is python app.py still running?"
            : err.message;
        showStatus(message, true);
    });
}

// =======================
// DISPLAY HELPERS
// =======================
function escapeHtml(value) {
    const div = document.createElement("div");
    div.textContent = String(value);
    return div.innerHTML;
}

function capitalize(text) {
    return text.charAt(0).toUpperCase() + text.slice(1);
}

function showStatus(message, isError = false) {
    const card = document.getElementById("currentWeather");
    card.innerHTML = `<p class="${isError ? "status error" : "status"}">${escapeHtml(message)}</p>`;
    if (isError) {
        document.getElementById("forecast").innerHTML = "";
    }
}

// =======================
// DISPLAY CURRENT WEATHER
// =======================
function displayCurrentWeather(current, meta = {}) {

    const matchedNote = meta.matched_from
        ? `<p class="matched-note">Showing results for ${escapeHtml(current.city)} (you searched "${escapeHtml(meta.matched_from)}")</p>`
        : "";
    const sourceNote = meta.source
        ? `<p class="source-note">Weather data: ${escapeHtml(meta.source)}${meta.notice ? ` · ${escapeHtml(meta.notice)}` : ""}</p>`
        : "";

    document.getElementById("currentWeather").innerHTML = `
        ${matchedNote}
        <h2>${escapeHtml(current.city)}</h2>
        <div class="temp-glow">${escapeHtml(current.temp)}°C</div>
        <p>${escapeHtml(capitalize(current.description))}</p>
        <p>Feels like: ${escapeHtml(current.feels_like)}°C</p>
        <p>Humidity: ${escapeHtml(current.humidity)}%</p>
        <p>Wind Speed: ${escapeHtml(current.wind)} m/s</p>
        <button type="button" class="ask-ai-btn" onclick="askAboutTrip()">✨ Ask Weather Buddy: what to wear, pack &amp; how to travel</button>
        ${sourceNote}
    `;
}

// =======================
// DISPLAY FORECAST
// =======================
function displayForecast(daily) {

    const forecastDiv = document.getElementById("forecast");

    forecastDiv.innerHTML = daily.map(day => {
        const parts = day.date.split("-");
        const formattedDate = `${parts[2]}/${parts[1]}/${parts[0]}`;

        return `
            <div class="forecast-card">
                <h4>${escapeHtml(day.weekday)} ${escapeHtml(formattedDate)}</h4>
                <p>${escapeHtml(day.min)}°C - ${escapeHtml(day.max)}°C</p>
                <p>${escapeHtml(capitalize(day.description))}</p>
                <p>Rain chance: ${escapeHtml(day.rain)}%</p>
            </div>
        `;
    }).join("");
}

// =======================
// AUTO SCROLL
// =======================
function autoScroll() {
    document.getElementById("currentWeather")
        .scrollIntoView({ behavior: "smooth" });
}

// =======================
// CHATBOT
// =======================
const CHAT_GREETING = "Hi! I'm Weather Buddy. Pick a place on the map or search a city, then ask me what to wear, what to pack, how to travel, or which day is best for your plans.";

const CHAT_SUGGESTIONS = [
    "Next few days: best clothes, luggage & transport?",
    "What should I wear today?",
    "Best day for sightseeing?",
    "Safe to ride a two-wheeler this week?",
    "Pack my bag for a 3-day trip"
];

let chatHistory = [];   // [{role: "user" | "assistant", content}] sent back for memory
let chatBusy = false;

function toggleChat() {
    const chatBox = document.getElementById("chatBox");
    chatBox.classList.toggle("hidden");

    if (!chatBox.classList.contains("hidden")) {
        if (!document.getElementById("chatMessages").children.length) {
            appendMessage("bot", CHAT_GREETING);
        }
        renderSuggestions();
        document.getElementById("chatInput").focus();
    }
}

function openChat() {
    const chatBox = document.getElementById("chatBox");
    if (chatBox.classList.contains("hidden")) toggleChat();
}

function clearChat() {
    chatHistory = [];
    document.getElementById("chatMessages").innerHTML = "";
    appendMessage("bot", CHAT_GREETING);
    if (currentLocation) {
        appendMessage("note", `📍 Talking about ${currentLocation.name}`);
    }
    document.getElementById("chatInput").focus();
}

function renderSuggestions() {
    const container = document.getElementById("chatSuggestions");
    if (container.children.length) return;

    CHAT_SUGGESTIONS.forEach(text => {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "suggestion-chip";
        chip.textContent = text;
        chip.addEventListener("click", () => sendMessage(text));
        container.appendChild(chip);
    });
}

function updateChatLocation(previousName) {
    const label = document.getElementById("chatLocation");
    label.textContent = `📍 ${currentLocation.name}`;

    const hasMessages = document.getElementById("chatMessages").children.length > 0;
    if (hasMessages && previousName !== currentLocation.name) {
        appendMessage("note", `📍 Now talking about ${currentLocation.name}`);
    }
}

function askAboutTrip() {
    openChat();
    sendMessage(CHAT_SUGGESTIONS[0]);
}

function sendMessage(textOverride) {

    const input = document.getElementById("chatInput");
    const message = (typeof textOverride === "string" ? textOverride : input.value).trim();
    if (!message || chatBusy) return;

    appendMessage("user", message);
    if (typeof textOverride !== "string") input.value = "";

    if (!currentLocation) {
        appendMessage("bot", "Please search for a city or click on the map first.");
        return;
    }

    chatBusy = true;
    const sendButton = document.getElementById("chatSend");
    sendButton.disabled = true;
    const typing = appendMessage("bot", `Checking the weather for ${currentLocation.name}…`);
    typing.classList.add("typing");
    const slowTimer = setTimeout(() => {
        typing.innerText = "The AI is busy right now, still trying…";
    }, 12000);

    fetch("/chat", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({
            message: message,
            location: currentLocation,
            history: chatHistory.slice(-10)
        })
    })
    .then(async res => {
        const data = await readJson(res);
        if (!res.ok || !data.reply) throw new Error("Chat failed");
        return data;
    })
    .then(data => {
        typing.remove();
        appendMessage("bot", data.reply, { markdown: Boolean(data.ok) });

        // Only real AI answers become memory, not error or setup messages.
        if (data.ok) {
            chatHistory.push({ role: "user", content: message });
            chatHistory.push({ role: "assistant", content: data.reply });
            chatHistory = chatHistory.slice(-20);
        }
    })
    .catch(err => {
        console.error("Chat error:", err);
        typing.remove();
        appendMessage("bot", "Something went wrong. Please try again.");
    })
    .finally(() => {
        clearTimeout(slowTimer);
        chatBusy = false;
        sendButton.disabled = false;
        input.focus();
    });
}

// =======================
// CHAT FORMATTING
// =======================
// Turns the AI's **bold** labels and "- " bullet points into HTML.
// The text is escaped first, so nothing from the reply can inject HTML.
function formatInline(text) {
    return text.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
}

function renderMarkdown(text) {
    const lines = escapeHtml(text).split(/\r?\n/);
    let html = "";
    let inList = false;

    for (const rawLine of lines) {
        const line = rawLine.trim();
        const bullet = line.match(/^(?:[-*•]|\d+[.)])\s+(.*)$/);

        if (bullet) {
            if (!inList) { html += "<ul>"; inList = true; }
            html += `<li>${formatInline(bullet[1])}</li>`;
            continue;
        }
        if (inList) { html += "</ul>"; inList = false; }
        if (!line) continue;

        const heading = line.match(/^#{1,6}\s+(.*)$/);
        html += heading
            ? `<p><strong>${formatInline(heading[1])}</strong></p>`
            : `<p>${formatInline(line)}</p>`;
    }
    if (inList) html += "</ul>";
    return html;
}

// =======================
// CHAT UI MESSAGE
// =======================
function appendMessage(type, message, options = {}) {

    const chatMessages = document.getElementById("chatMessages");

    const msgDiv = document.createElement("div");
    msgDiv.classList.add("message", type);

    if (options.markdown) {
        msgDiv.classList.add("rich");
        msgDiv.innerHTML = renderMarkdown(message);
    } else {
        msgDiv.innerText = message;
    }

    chatMessages.appendChild(msgDiv);
    chatMessages.scrollTop = chatMessages.scrollHeight;
    return msgDiv;
}
