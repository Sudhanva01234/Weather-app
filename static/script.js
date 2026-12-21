// No API key is needed here: all weather and AI calls go through the Flask
// backend, which reads the keys from the .env file.

let currentLocation = null;   // { lat, lon, name } of the place on screen
let latestRequestId = 0;      // ignores slow responses from older searches

let map = L.map('map', { worldCopyJump: true }).setView([20.5937, 78.9629], 4);

// English Map Tiles
L.tileLayer('https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png', {
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/attributions">CARTO</a>',
    subdomains: 'abcd',
    maxZoom: 19
}).addTo(map);

let marker;

// =======================
// MAP CLICK
// =======================
map.on('click', function(e) {
    // wrap() keeps longitude in -180..180 even after panning around the globe
    const point = e.latlng.wrap();
    setMarker(point.lat, point.lng);
    fetchWeather({ lat: point.lat, lon: point.lng });
});

function setMarker(lat, lon, recenter = true) {
    if (marker) map.removeLayer(marker);
    marker = L.marker([lat, lon]).addTo(map);
    if (recenter) {
        map.setView([lat, lon], Math.max(map.getZoom(), 8));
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

        currentLocation = {
            lat: data.current.lat,
            lon: data.current.lon,
            name: data.current.city
        };

        // City searches move the map; map clicks keep the marker where it was clicked.
        if (payload.city) {
            setMarker(data.current.lat, data.current.lon);
        }

        displayCurrentWeather(data.current);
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
function displayCurrentWeather(current) {

    document.getElementById("currentWeather").innerHTML = `
        <h2>${escapeHtml(current.city)}</h2>
        <div class="temp-glow">${escapeHtml(current.temp)}°C</div>
        <p>${escapeHtml(capitalize(current.description))}</p>
        <p>Feels like: ${escapeHtml(current.feels_like)}°C</p>
        <p>Humidity: ${escapeHtml(current.humidity)}%</p>
        <p>Wind Speed: ${escapeHtml(current.wind)} m/s</p>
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
function toggleChat() {
    const chatBox = document.getElementById("chatBox");
    chatBox.classList.toggle("hidden");

    if (!chatBox.classList.contains("hidden")) {
        if (!document.getElementById("chatMessages").children.length) {
            appendMessage("bot", "Hi! Search for a city or click the map, then ask me about its weather.");
        }
        document.getElementById("chatInput").focus();
    }
}

let chatBusy = false;

function sendMessage() {

    const input = document.getElementById("chatInput");
    const message = input.value.trim();
    if (!message || chatBusy) return;

    appendMessage("user", message);
    input.value = "";

    if (!currentLocation) {
        appendMessage("bot", "Please search for a city or click on the map first.");
        return;
    }

    chatBusy = true;
    const sendButton = document.getElementById("chatSend");
    sendButton.disabled = true;
    const typing = appendMessage("bot", "Thinking…");
    typing.classList.add("typing");

    fetch("/chat", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({ message: message, location: currentLocation })
    })
    .then(async res => {
        const data = await readJson(res);
        if (!res.ok || !data.reply) throw new Error("Chat failed");
        return data;
    })
    .then(data => {
        typing.remove();
        appendMessage("bot", data.reply);
    })
    .catch(err => {
        console.error("Chat error:", err);
        typing.remove();
        appendMessage("bot", "Something went wrong. Please try again.");
    })
    .finally(() => {
        chatBusy = false;
        sendButton.disabled = false;
        input.focus();
    });
}

// =======================
// CHAT UI MESSAGE
// =======================
function appendMessage(type, message) {

    const chatMessages = document.getElementById("chatMessages");

    const msgDiv = document.createElement("div");
    msgDiv.classList.add("message", type);

    msgDiv.innerText = message;

    chatMessages.appendChild(msgDiv);
    chatMessages.scrollTop = chatMessages.scrollHeight;
    return msgDiv;
}
