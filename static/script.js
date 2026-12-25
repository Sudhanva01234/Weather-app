// No API key is needed here: all weather and AI calls go through the Flask
// backend, which reads the keys from the .env file.

let currentLocation = null;   // { lat, lon, name } of the place on screen
let latestRequestId = 0;      // ignores slow responses from older searches

// The map itself (street or satellite map and the pin) is built by map-core.js.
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
document.getElementById("searchForm").addEventListener("submit", e => {
    e.preventDefault();
    const city = document.getElementById("cityInput").value.trim();
    // The backend returns the city's coordinates, so the map moves too.
    if (city) fetchWeather({ city: city });
});

document.getElementById("chatInput").addEventListener("keydown", e => {
    if (e.key === "Enter") sendMessage();
});

// =======================
// FETCH WEATHER
// =======================
let weather = null;        // the last answer from /weather
let air = null;            // air quality there: null while loading, { error } or the data
let range = "week";        // "today", "tomorrow" or "week"
let mode = "forecast";     // "forecast" or "air"
let selectedDay = 0;       // the wide card in the week view

// quiet: the first place shown when the page opens, so the map and page stay put
function fetchWeather(payload, quiet = false) {

    const requestId = ++latestRequestId;
    showStatus("Loading weather…");

    return fetch("/weather", {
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
        rememberPlace(payload);

        // City searches zoom the map in on the city; map clicks already did.
        if (payload.city || quiet) {
            setMarker(data.current.lat, data.current.lon, !quiet);
        }

        weather = data;
        air = null;
        selectedDay = 0;
        showStatus(data.matched_from
            ? `Showing results for ${data.current.city} (you searched "${data.matched_from}")` : "");
        if (data.matched_from) setTimeout(() => { if (requestId === latestRequestId) showStatus(""); }, 7000);
        renderPlace();
        renderForecast();
        renderAlerts();
        loadAirQuality(requestId);
        loadPlaceInfo(requestId);

        // on small screens the cards can be out of view after a map click
        if (!quiet && !isMapFull()) document.querySelector(".topbar").scrollIntoView({ behavior: "smooth", block: "nearest" });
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

function loadAirQuality(requestId) {
    const query = new URLSearchParams({ lat: currentLocation.lat, lon: currentLocation.lon });
    fetch(`/air-quality?${query}`)
        .then(async res => {
            const data = await readJson(res);
            return res.ok ? data : { error: data.error || "Air quality is not available right now." };
        })
        .catch(() => ({ error: "Air quality is not available right now." }))
        .then(data => {
            if (requestId !== latestRequestId) return;
            air = data;
            if (mode === "air") renderForecast();
        });
}

// =======================
// DISPLAY HELPERS
// =======================
function showStatus(message, isError = false) {
    const line = document.getElementById("status");
    line.textContent = message;
    line.hidden = !message;
    line.classList.toggle("error", isError);
}

function setPressed(buttons, chosen) {
    buttons.forEach(btn => btn.setAttribute("aria-pressed", String(btn === chosen)));
}

// "17:05" -> "5:05 PM", or "5PM" when short
function clockText(time, short = false) {
    if (!time) return "–";
    const [hour, minute] = time.split(":").map(Number);
    const minutes = short && minute === 0 ? "" : `:${String(minute).padStart(2, "0")}`;
    return `${hour % 12 || 12}${minutes}${short ? "" : " "}${hour < 12 ? "AM" : "PM"}`;
}

function isNight(time) {
    const { sunrise, sunset } = weather.current;
    return time < (sunrise || "06:00") || time >= (sunset || "18:00");
}

// The clock at the place shown, read from its distance to UTC
function placeNow() {
    return new Date(Date.now() + weather.current.utc_offset * 1000);
}

function placeTime() {
    return placeNow().toISOString().slice(11, 16);
}

function dayName(date, style) {
    return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: style, timeZone: "UTC" });
}

// "Vengal Rao Nagar" + "Hyderabad, Telangana, India", or "Tokyo" + "JP"
function placeParts() {
    const { current, place } = weather;
    if (place) return { name: place.name, area: place.area };
    const comma = current.city.lastIndexOf(", ");
    const isPoint = /^-?\d/.test(current.city);   // coordinates of a spot without a name
    return comma > 0 && !isPoint
        ? { name: current.city.slice(0, comma), area: current.city.slice(comma + 2) }
        : { name: current.city, area: "" };
}

function renderPlace() {
    const { name, area } = placeParts();
    document.getElementById("placeName").textContent = name;
    document.getElementById("placeArea").textContent = area ? `, ${area}` : "";
    document.getElementById("locationName").title = area ? `${name}, ${area}` : name;
    document.getElementById("mapNow").textContent =
        `${name}: ${weather.current.temp}°, ${weather.current.description}`;
    document.getElementById("sourceNote").textContent =
        `Weather data: ${weather.source}${weather.notice ? ` · ${weather.notice}` : ""}`;
}

// =======================
// FORECAST CARDS
// =======================
function facts(list) {
    return `<dl>${list.filter(([, value]) => value !== null && value !== undefined && value !== false)
        .map(([label, value]) => `<div><dt>${escapeHtml(label)}:</dt> <dd>${escapeHtml(value)}</dd></div>`).join("")}</dl>`;
}

function wideCard({ title, note, big, icon, text, list }) {
    return `
        <article class="day-card featured">
            <div class="featured-head"><span>${escapeHtml(title)}</span>${note || ""}</div>
            <div class="featured-main"><span class="featured-temp">${escapeHtml(big)}</span>${icon}</div>
            <p class="featured-text">${escapeHtml(text)}</p>
            ${facts(list)}
        </article>`;
}

function nowCard() {
    const c = weather.current;
    return wideCard({
        title: dayName(placeNow().toISOString().slice(0, 10), "long"),
        note: `<time id="placeClock">${clockText(placeTime())}</time>`,
        big: `${c.temp}°`,
        icon: weatherIcon(c.description, isNight(placeTime())),
        text: capitalize(c.description),
        list: [
            ["Real feel", `${c.feels_like}°`], ["Sunrise", c.sunrise && clockText(c.sunrise)],
            ["Wind", `${c.wind_dir ? `${c.wind_dir}, ` : ""}${c.wind} m/s`], ["Sunset", c.sunset && clockText(c.sunset)],
            ["Pressure", c.pressure && `${c.pressure} mb`], ["Humidity", `${c.humidity}%`],
            ["Clouds", c.clouds !== null && `${c.clouds}%`], ["Visibility", c.visibility_km !== null && `${c.visibility_km} km`]
        ]
    });
}

function dayCard(day) {
    return wideCard({
        title: dayName(day.date, "long"),
        note: `<span>${escapeHtml(day.date.slice(8))}/${escapeHtml(day.date.slice(5, 7))}</span>`,
        big: `${day.max}°`,
        icon: weatherIcon(day.description),
        text: capitalize(day.description),
        list: [
            ["Lowest", `${day.min}°`], ["Rain chance", `${day.rain}%`],
            ["Wind", `${day.wind_max} m/s`], ["Rainfall", `${day.precip_mm} mm`],
            ["Humidity", `${day.humidity}%`]
        ]
    });
}

function smallCard(title, icon, big, small) {
    return `<span class="day-name">${escapeHtml(title)}</span>${icon}
            <span><span class="day-temp">${escapeHtml(big)}</span><br><small>${escapeHtml(small)}</small></span>`;
}

function hourCards(hours) {
    return hours.map(h => `<article class="day-card">
        ${smallCard(clockText(h.time, true), weatherIcon(h.description, isNight(h.time)), `${h.temp}°`, `Rain ${h.rain}%`)}
    </article>`).join("");
}

function todayDate() {
    return weather.current.local_date.split(", ")[1];
}

function laterDays() {
    return weather.daily.filter(day => day.date > todayDate());
}

// The six 3-hour steps shown: the next ones, or tomorrow's (its last six: early morning to night)
function hoursShown() {
    if (range !== "tomorrow" || !laterDays().length) return weather.hourly.slice(0, 6);
    return weather.hourly.filter(h => h.date === laterDays()[0].date).slice(-6);
}

function renderForecast() {
    if (!weather) return;
    const box = document.getElementById("forecast");
    const later = laterDays().slice(0, 6);
    document.getElementById("forecastTitle").textContent = `Next ${later.length + 1} days`;
    renderRain();

    if (mode === "air") {
        box.innerHTML = airCards();
    } else if (range === "today") {
        box.innerHTML = nowCard() + hourCards(hoursShown());
    } else if (range === "tomorrow") {
        box.innerHTML = later.length ? dayCard(later[0]) + hourCards(hoursShown())
            : `<p class="empty-note">Tomorrow's forecast is not available right now.</p>`;
    } else {
        // today first; the chosen day is the wide card
        box.innerHTML = [null, ...later].map((day, i) => {
            if (i === selectedDay) return day ? dayCard(day) : nowCard();
            const text = day
                ? smallCard(dayName(day.date, "short"), weatherIcon(day.description), `${day.max}°`, `${day.min}°`)
                : smallCard("Today", weatherIcon(weather.current.description, isNight(placeTime())), `${weather.current.temp}°`, "now");
            return `<button type="button" class="day-card" data-day="${i}">${text}</button>`;
        }).join("");
    }
}

function airCards() {
    if (!air) return `<p class="empty-note">Loading air quality…</p>`;
    if (air.error) return `<p class="empty-note">${escapeHtml(air.error)}</p>`;
    const scale = air.scale === "1-5" ? "Index from 1 (good) to 5 (very poor)" : "US air quality index: lower is better";
    return wideCard({
        title: "Air quality", note: "<span>Now</span>", big: air.index, icon: "", text: air.label,
        list: []
    }).replace("<dl></dl>", `<p class="featured-text fine">${scale}. Source: ${escapeHtml(air.source)}</p><span></span>`) +
        air.pollutants.map(p => `<article class="day-card">
            <span class="day-name">${escapeHtml(p.name)}</span>
            <span><span class="day-temp">${escapeHtml(p.value)}</span><br><small>µg/m³</small></span><span></span>
        </article>`).join("");
}

document.getElementById("forecast").addEventListener("click", e => {
    const card = e.target.closest("[data-day]");
    if (!card) return;
    selectedDay = Number(card.dataset.day);
    renderForecast();
});

document.getElementById("rangeTabs").addEventListener("click", e => {
    const btn = e.target.closest("button");
    if (!btn) return;
    range = btn.dataset.range;
    selectedDay = 0;
    setPressed(document.querySelectorAll("#rangeTabs button"), btn);
    chooseMode("forecast");   // air quality is only known for now
});

document.getElementById("modeSwitch").addEventListener("click", e => {
    const btn = e.target.closest("button");
    if (btn) chooseMode(btn.dataset.mode);
});

function chooseMode(id) {
    mode = id;
    setPressed(document.querySelectorAll("#modeSwitch button"), document.querySelector(`#modeSwitch [data-mode="${id}"]`));
    renderForecast();
}

// keep the clock on the card running
setInterval(() => {
    const clock = document.getElementById("placeClock");
    if (clock && weather) clock.textContent = clockText(placeTime());
}, 5000);

// =======================
// CHANCE OF RAIN
// =======================
function renderRain() {
    const hours = hoursShown();
    document.getElementById("rainNote").textContent = range === "tomorrow" ? "Tomorrow" : "Next hours";
    document.getElementById("rainChart").innerHTML = `
        <div class="rain-levels" aria-hidden="true">
            <span style="bottom:75%">High</span><span style="bottom:50%">Medium</span><span style="bottom:25%">Low</span>
        </div>
        <div class="rain-plot">${hours.map(h => `
            <div class="rain-slot" tabindex="0" role="img" aria-label="${clockText(h.time)}: ${h.rain}% chance of rain">
                <div class="rain-track"><div class="rain-bar" style="height:${h.rain}%"></div></div>
                <time>${clockText(h.time, true).replace(/(?=[AP]M)/, "<br>")}</time>
                <span class="rain-tip">${h.rain}%</span>
            </div>`).join("")}
            ${hours.some(h => h.rain > 0) ? "" : '<p class="rain-none">No rain expected</p>'}
        </div>`;
}

// =======================
// ALERTS (worked out from the forecast)
// =======================
function findAlerts() {
    const alerts = [];
    weather.daily.forEach(day => {
        const when = day.date === todayDate() ? "Today" : dayName(day.date, "long");
        const storm = [day.description, ...day.parts.map(p => p.description)].some(d => /thunder|storm/i.test(d));
        if (storm) alerts.push(`${when}: thunderstorms`);
        if (day.precip_mm >= 20) alerts.push(`${when}: heavy rain or snow, ${day.precip_mm} mm`);
        if (day.wind_max >= 14 || day.gust_max >= 20) alerts.push(`${when}: strong wind, up to ${Math.max(day.wind_max, day.gust_max || 0)} m/s`);
        if (day.max >= 40) alerts.push(`${when}: extreme heat, ${day.max}°`);
        if (day.min <= -10) alerts.push(`${when}: severe cold, ${day.min}°`);
    });
    return alerts;
}

function renderAlerts() {
    const alerts = weather ? findAlerts() : [];
    document.getElementById("alertDot").hidden = !alerts.length;
    document.getElementById("alertsButton").setAttribute("aria-label",
        alerts.length ? `Weather alerts: ${alerts.length}` : "Weather alerts: none");
    document.getElementById("alertsPanel").innerHTML = `
        <h3>${weather ? `Alerts for ${escapeHtml(document.getElementById("placeName").textContent)}` : "Alerts"}</h3>
        ${alerts.length ? `<ul>${alerts.map(a => `<li>${escapeHtml(a)}</li>`).join("")}</ul>`
            : "<p>No storms, heavy rain, strong wind or extreme temperatures in the forecast.</p>"}
        <p class="fine-print">Worked out from the forecast. Check official warnings before you travel.</p>`;
}

// =======================
// OTHER LARGE CITIES
// =======================
function loadCities() {
    const box = document.getElementById("cities");
    fetch("/cities")
        .then(async res => {
            const data = await readJson(res);
            if (!res.ok || !data.cities) throw new Error("No cities");
            box.innerHTML = data.cities.map(c => `
                <button type="button" class="city-card" data-city="${escapeHtml(c.query)}">
                    <span>
                        <span class="city-country">${escapeHtml(c.country)}</span>
                        <span class="city-name">${escapeHtml(c.name)}</span>
                        <span class="city-text">${escapeHtml(capitalize(c.description))}</span>
                    </span>
                    <span class="city-now">${weatherIcon(c.description, c.night)}${escapeHtml(c.temp)}°</span>
                </button>`).join("");
        })
        .catch(() => {
            box.innerHTML = `<p class="empty-note">The city list could not be loaded. Reload the page to try again.</p>`;
        });
}

document.getElementById("cities").addEventListener("click", e => {
    const card = e.target.closest("[data-city]");
    if (card) fetchWeather({ city: card.dataset.city });
});

document.getElementById("showAllCities").addEventListener("click", e => {
    const all = document.getElementById("cities").classList.toggle("all");
    e.currentTarget.textContent = all ? "Show less" : "Show all";
    e.currentTarget.setAttribute("aria-expanded", String(all));
});

// =======================
// PHOTOS AND ABOUT (from Wikipedia, loaded after the weather)
// =======================
function loadPlaceInfo(requestId) {
    const { name, area } = placeParts();
    const { place } = weather;
    const params = new URLSearchParams({ lat: currentLocation.lat.toFixed(4), lon: currentLocation.lon.toFixed(4) });
    if (!/^-?\d+(\.\d+)?, -?\d/.test(name)) {
        params.set("name", name);
        params.set("area", area);
    }
    if (place && place.wikipedia) params.set("wikipedia", place.wikipedia);
    if (place && place.wikidata) params.set("wikidata", place.wikidata);

    document.getElementById("photosTitle").textContent = `Photos of ${name}`;
    document.getElementById("placeMedia").innerHTML = `<p class="empty-note">Loading photos…</p>`;
    fetch(`/place-info?${params}`)
        .then(async res => {
            if (!res.ok) throw new Error("Unable to load photos.");
            return res.json();
        })
        .catch(err => {
            console.error("Place info error:", err);
            return {};
        })
        .then(info => {
            if (requestId === latestRequestId) renderPlaceInfo(info);
        });
}

// Only show links and pictures from Wikipedia and Wikimedia
function safeUrl(url) {
    try {
        const u = new URL(url);
        return u.protocol === "https:" && /(^|\.)(wikipedia|wikimedia)\.org$/.test(u.hostname) ? u.href : null;
    } catch {
        return null;
    }
}

// Everything stays on this page. Only the photographer credits and the source line
// link to Wikipedia, because the photo and text licences ask for it.
function renderPlaceInfo(info) {
    const box = document.getElementById("placeMedia");
    const photos = (info.photos || []).filter(p => safeUrl(p.thumb));
    const about = info.about && safeUrl(info.about.url) ? info.about : null;
    if (!photos.length && !about) {
        box.innerHTML = `<p class="empty-note">No photos found for this place.</p>`;
        return;
    }

    const link = (url, text) => safeUrl(url)
        ? `<a href="${escapeHtml(safeUrl(url))}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(text)}">${escapeHtml(text)}</a>`
        : escapeHtml(text);

    box.innerHTML = `
        ${about ? `<p class="about-text"><strong>About ${escapeHtml(about.title)}:</strong> ${escapeHtml(about.extract)}</p>` : ""}
        <ul class="photo-grid">${photos.map(p => `
            <li class="photo-card">
                <img src="${escapeHtml(safeUrl(p.thumb))}" alt="${escapeHtml(p.title)}" loading="lazy" decoding="async">
                <span class="photo-title" title="${escapeHtml(p.title)}">${escapeHtml(p.title)}</span>
                <span class="photo-credit">${link(p.file_url, [p.credit || "Wikimedia Commons", p.license].filter(Boolean).join(" · "))}</span>
            </li>`).join("")}
        </ul>
        <p class="media-source">From Wikipedia and Wikimedia Commons${about ? ` (${link(about.url, "article")})` : ""}</p>`;

    // a picture that fails to load takes its card with it
    box.querySelectorAll(".photo-card img").forEach(img => {
        img.addEventListener("error", () => img.closest(".photo-card").remove());
    });
}

// =======================
// MY LOCATION
// =======================
document.getElementById("locateButton").addEventListener("click", () => {
    closePopovers();
    if (!navigator.geolocation) {
        showStatus("This browser can't share your location. Search for a city instead.", true);
        return;
    }
    showStatus("Finding your location…");
    navigator.geolocation.getCurrentPosition(
        pos => {
            const { latitude: lat, longitude: lon } = pos.coords;
            setMarker(lat, lon, true, 14);
            fetchWeather({ lat: lat, lon: lon, zoom: 14 });
        },
        err => showStatus(err.code === 1
            ? "Location permission was denied. Search for a city instead."
            : "Your location couldn't be found right now. Search for a city instead.", true),
        { timeout: 10000, maximumAge: 10 * 60 * 1000 }
    );
});

// =======================
// VIEW WIDE: the same map, larger, on this page
// =======================
document.getElementById("wideButton").addEventListener("click", e => {
    const wide = document.getElementById("dashboard").classList.toggle("wide-map");
    e.currentTarget.textContent = wide ? "Make smaller" : "View wide";
    e.currentTarget.setAttribute("aria-expanded", String(wide));
    weatherMap.map.invalidateSize();
    document.querySelector(".map-panel").scrollIntoView({ behavior: "smooth", block: "nearest" });
});

// =======================
// FULL SCREEN MAP
// =======================
// The map fills the window, and the browser goes full screen where it can
// (iPhones can't, so there the map just fills the window). Esc also leaves it.
function isMapFull() {
    return document.body.classList.contains("map-full");
}

function setMapFull(full) {
    if (full === isMapFull()) return;
    document.body.classList.toggle("map-full", full);
    const button = document.getElementById("fullButton");
    button.textContent = full ? "Exit full screen" : "Full screen";
    button.setAttribute("aria-pressed", String(full));

    if (full && document.documentElement.requestFullscreen) {
        document.documentElement.requestFullscreen().catch(() => { /* not allowed: it still fills the window */ });
    } else if (!full && document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
    }
    weatherMap.map.invalidateSize();
    if (!full) document.querySelector(".map-panel").scrollIntoView({ block: "nearest" });
}

document.getElementById("fullButton").addEventListener("click", () => setMapFull(!isMapFull()));
document.addEventListener("fullscreenchange", () => {
    if (!document.fullscreenElement) setMapFull(false);
});
document.addEventListener("keydown", e => {
    if (e.key === "Escape" && !document.fullscreenElement && !e.target.closest("#chatBox")) setMapFull(false);
});

// =======================
// TOP BAR: MENU, ALERTS, LIGHT/DARK
// =======================
function closePopovers(except) {
    document.querySelectorAll(".popover").forEach(panel => {
        if (panel === except) return;
        panel.hidden = true;
        document.querySelector(`[aria-controls="${panel.id}"]`).setAttribute("aria-expanded", "false");
    });
}

["menuButton", "alertsButton"].forEach(id => {
    const btn = document.getElementById(id);
    const panel = document.getElementById(btn.getAttribute("aria-controls"));
    btn.addEventListener("click", () => {
        closePopovers(panel);
        panel.hidden = !panel.hidden;
        btn.setAttribute("aria-expanded", String(!panel.hidden));
    });
});

document.addEventListener("click", e => {
    if (!e.target.closest(".popover-wrap")) closePopovers();
});
document.addEventListener("keydown", e => {
    if (e.key === "Escape") closePopovers();
});

document.getElementById("chatButton").addEventListener("click", () => setChatOpen(document.getElementById("chatBox").hidden));
document.getElementById("menuTrip").addEventListener("click", () => { closePopovers(); askAboutTrip(); });

// Small choices remembered for the next visit (not possible in some private windows)
function remember(key, value) {
    try { localStorage.setItem(key, value); } catch { /* just not remembered */ }
}

function recall(key) {
    try { return localStorage.getItem(key); } catch { return null; }
}

function setNight(night) {
    document.body.classList.toggle("night", night);
    setPressed([document.getElementById("themeLight"), document.getElementById("themeDark")],
        document.getElementById(night ? "themeDark" : "themeLight"));
}

document.getElementById("themeLight").addEventListener("click", () => { setNight(false); remember("weatherNight", "0"); });
document.getElementById("themeDark").addEventListener("click", () => { setNight(true); remember("weatherNight", "1"); });
setNight(recall("weatherNight") === "1");

// =======================
// THE PLACE SHOWN WHEN THE PAGE OPENS
// =======================
const FIRST_PLACE = { city: "New Delhi,IN" };

function rememberPlace(payload) {
    remember("weatherLastPlace", JSON.stringify(payload));
}

function lastPlace() {
    try {
        const saved = JSON.parse(recall("weatherLastPlace"));
        return saved && (saved.city || Number.isFinite(saved.lat)) ? saved : FIRST_PLACE;
    } catch {
        return FIRST_PLACE;
    }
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

function setChatOpen(open) {
    const button = document.getElementById("chatButton");
    document.getElementById("chatBox").hidden = !open;
    button.setAttribute("aria-expanded", String(open));
    (open ? document.getElementById("chatInput") : button).focus({ preventScroll: true });
}

document.getElementById("chatClose").addEventListener("click", () => setChatOpen(false));
document.getElementById("chatBox").addEventListener("keydown", e => {
    if (e.key === "Escape") setChatOpen(false);
});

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

    if (previousName && previousName !== currentLocation.name) {
        // looking at several places in a row leaves one note, not a pile of them
        const last = document.getElementById("chatMessages").lastElementChild;
        if (last && last.classList.contains("note")) last.remove();
        appendMessage("note", `📍 Now talking about ${currentLocation.name}`);
    }
}

function askAboutTrip() {
    setChatOpen(true);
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
        input.focus({ preventScroll: true });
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
    // a long answer starts at its first line, not its last
    chatMessages.scrollTop = options.markdown ? msgDiv.offsetTop - 12 : chatMessages.scrollHeight;
    return msgDiv;
}

// =======================
// OPENED FROM A LINK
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
        fetchWeather(lastPlace(), true);
    }

    if (params.get("chat") === "1") setChatOpen(true);
})();

appendMessage("bot", CHAT_GREETING);
renderSuggestions();
renderAlerts();
loadCities();
