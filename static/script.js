// No API key is needed here: all weather and AI calls go through the Flask
// backend, which reads the keys from the .env file.

let currentLocation = null;   // { lat, lon, name } of the place on screen
let latestRequestId = 0;      // ignores slow responses from older searches

// The map itself (street or satellite map and the pin) is built by map-core.js,
// which the World Map page (/map) shares.
const weatherMap = createWeatherMap("map", {
    focusZoom: 12,
    onMapClick: (lat, lon) => {
        // The map zooms in on the clicked spot, so name it as seen up close
        // (the zoom decides how detailed the name is: city, town or street)
        const zoom = Math.max(weatherMap.map.getZoom(), 13);
        setMarker(lat, lon, true, 13);
        fetchWeather({ lat: lat, lon: lon, zoom: zoom });
    }
});

function setMarker(lat, lon, recenter = true, zoom) {
    weatherMap.setMarker(lat, lon, recenter, zoom);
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

        // City searches zoom the map in on the city; map clicks already did.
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

    const placeArea = meta.place && meta.place.area
        ? `<p class="place-area">${escapeHtml(meta.place.area)}</p>`
        : "";

    document.getElementById("currentWeather").innerHTML = `
        ${matchedNote}
        <h2>${escapeHtml(current.city)}</h2>
        ${placeArea}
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

    document.getElementById("forecastTitle").textContent = `${daily.length}-Day Forecast`;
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

// =======================
// OPENED FROM THE WORLD MAP PAGE
// =======================
// /?city=Tokyo,JP or /?lat=..&lon=.. loads that place; &chat=1 also opens Weather Buddy.
(function openFromLink() {
    const params = new URLSearchParams(window.location.search);
    const city = (params.get("city") || "").trim().slice(0, 100);
    const lat = parseFloat(params.get("lat"));
    const lon = parseFloat(params.get("lon"));
    const zoom = parseFloat(params.get("zoom"));

    if (city) {
        document.getElementById("cityInput").value = city;
        fetchWeather({ city: city });
    } else if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
        setMarker(lat, lon);
        fetchWeather({ lat: lat, lon: lon, zoom: Number.isFinite(zoom) ? zoom : weatherMap.map.getZoom() });
    } else {
        return;
    }

    if (params.get("chat") === "1") openChat();
})();
