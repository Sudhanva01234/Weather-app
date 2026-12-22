// World Map page (/map).
// A clean map: nothing is drawn on it until you click. Click anywhere (or search,
// or use your location) and the place's name and weather appear below the map.
// No API key is needed here: all weather calls go through the Flask server.

// Latitudes you can scroll to (the stretched polar edges are cut off).
const VISIBLE_LATS = [-78, 85];
const WORLD_CENTER = [25, 10];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July",
                "August", "September", "October", "November", "December"];

// How close the map zooms in on a place (street-level detail and sharp photos)
const CLICK_ZOOM = 13;      // a spot clicked on the map
const CITY_ZOOM = 12;       // a city found with the search bar
const LOCATION_ZOOM = 14;   // "Use my location"

let worldZoom = 2;          // smallest zoom where the world fills the map's width
let latestRequestId = 0;    // ignores slow answers for places clicked earlier

const details = document.getElementById("placeDetails");
const regionNames = window.Intl && Intl.DisplayNames ? new Intl.DisplayNames(["en"], { type: "region" }) : null;

const weatherMap = createWeatherMap("worldMap", {
    mapOptions: {
        worldCopyJump: true,
        // up/down stops at the visible latitudes; left/right wraps around the globe
        maxBounds: [[VISIBLE_LATS[0], -720], [VISIBLE_LATS[1], 720]],
        maxBoundsViscosity: 1.0,
        zoomSnap: 0.25,
        minZoom: 1
    },
    worldView: () => ({ center: WORLD_CENTER, zoom: worldZoom }),
    focusZoom: CLICK_ZOOM,
    // The map zooms in on the spot, so name it as seen up close (a neighbourhood
    // or street rather than a whole district)
    onMapClick: (lat, lon) => showPlace({ lat: lat, lon: lon, zoom: Math.max(map.getZoom(), CLICK_ZOOM) },
                                        { lat: lat, lon: lon, zoom: CLICK_ZOOM })
});
const map = weatherMap.map;

// =======================
// FIT THE WORLD TO THE MAP
// =======================
function fitWorld(reset) {
    const size = map.getSize();
    if (!size.x || !size.y) return;

    const north = map.project([VISIBLE_LATS[1], 0], 0);
    const south = map.project([VISIBLE_LATS[0], 0], 0);
    const zoomForWidth = Math.log2(size.x / 256);              // the whole world is 256px wide at zoom 0
    const zoomForHeight = Math.log2(size.y / (south.y - north.y));
    worldZoom = Math.max(1, Math.ceil(Math.max(zoomForWidth, zoomForHeight) * 4 - 0.01) / 4);

    map.setMinZoom(worldZoom);
    if (reset || map.getZoom() < worldZoom) {
        map.setView(WORLD_CENTER, worldZoom, { animate: false });
    }
}

fitWorld(true);
map.on("resize", () => fitWorld(false));

// =======================
// SHOW A PLACE
// =======================
// query: what /weather is asked ({ city } or { lat, lon, zoom })
// point: where the pin goes right away and how close to zoom in (known for clicks)
function showPlace(query, point) {
    const requestId = ++latestRequestId;

    if (point) weatherMap.setMarker(point.lat, point.lon, true, point.zoom);
    renderLoading(query.city || formatCoords(point.lat, point.lon));
    revealDetails();

    fetch("/weather", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(query)
    })
    .then(async res => {
        const data = await readJson(res);
        if (!res.ok || data.error) throw new Error(data.error || "Unable to fetch weather.");
        return data;
    })
    .then(data => {
        if (requestId !== latestRequestId) return;   // another place was picked meanwhile
        const place = point || { lat: data.current.lat, lon: data.current.lon };
        if (!point) {
            // a search: zoom in on the place that was found
            weatherMap.setMarker(place.lat, place.lon, true, CITY_ZOOM);
        }
        renderPlace(data, query, place);
        loadPlaceInfo(data, place, requestId);
        revealDetails();
    })
    .catch(err => {
        if (requestId !== latestRequestId) return;
        console.error("Weather error:", err);
        const message = err instanceof TypeError
            ? "Cannot reach the app server. Is python app.py still running?"
            : err.message;
        renderError(query.city || formatCoords(point.lat, point.lon), message, () => showPlace(query, point));
    });
}

// On short screens the details start below the fold: bring them into view.
function revealDetails() {
    if (details.getBoundingClientRect().top > window.innerHeight - 120) {
        details.scrollIntoView({ behavior: "smooth", block: "start" });
    }
}

// =======================
// FORMATTING
// =======================
function formatCoords(lat, lon) {
    return `${Math.abs(lat).toFixed(2)}° ${lat >= 0 ? "N" : "S"}, ${Math.abs(lon).toFixed(2)}° ${lon >= 0 ? "E" : "W"}`;
}

// "Tuesday, 2026-12-22" -> "Tuesday, 22 December"
function formatLocalDate(text) {
    const match = /^(\w+), (\d{4})-(\d{2})-(\d{2})$/.exec(text || "");
    return match ? `${match[1]}, ${Number(match[4])} ${MONTHS[Number(match[3]) - 1]}` : (text || "");
}

function countryName(code) {
    try {
        return (regionNames && regionNames.of(code)) || code;
    } catch {
        return code;
    }
}

// The place's name and the area it is in.
function describePlace(data, place) {
    if (data.place) return { name: data.place.name, area: data.place.area };

    const city = data.current.city || "";
    if (/^-?\d+(\.\d+)?, -?\d+(\.\d+)?$/.test(city)) {
        return { name: formatCoords(place.lat, place.lon), area: "" };   // no name found
    }
    const parts = city.split(",").map(part => part.trim()).filter(Boolean);
    if (parts.length > 1 && /^[A-Z]{2}$/.test(parts[parts.length - 1])) {
        const code = parts.pop();
        return { name: parts.join(", "), area: countryName(code) };       // "Tokyo, JP" -> Tokyo / Japan
    }
    return { name: city, area: "" };
}

// Link to this place on the main page (&chat=1 also opens Weather Buddy)
function mainPageLink(query, data, place, chat) {
    const params = new URLSearchParams();
    if (query.city) {
        // a nickname the AI had to correct is sent as the corrected name
        params.set("city", data.matched_from ? data.current.city : query.city);
    } else {
        params.set("lat", place.lat.toFixed(4));
        params.set("lon", place.lon.toFixed(4));
        if (query.zoom !== undefined) params.set("zoom", String(Math.round(query.zoom)));
    }
    if (chat) params.set("chat", "1");
    return `/?${params.toString()}`;
}

function valueOrDash(value, unit = "") {
    return value === null || value === undefined ? "—" : `${value}${unit}`;
}

// =======================
// THE DETAILS BELOW THE MAP
// =======================
function placeHeader(name, area, meta) {
    return `
        <div class="place-title">
            <p class="eyebrow">Selected location</p>
            <h2>${escapeHtml(name)}</h2>
            ${area ? `<p class="place-area">${escapeHtml(area)}</p>` : ""}
            ${meta ? `<p class="place-meta">${meta}</p>` : ""}
        </div>
    `;
}

function renderLoading(label) {
    details.innerHTML = `
        <div class="place-header">${placeHeader(label, "", "Loading weather…")}</div>
        <div class="skeleton" aria-hidden="true"><span></span><span></span><span></span></div>
    `;
}

function renderError(label, message, retry) {
    details.innerHTML = `
        <div class="place-header">${placeHeader(label, "", "")}</div>
        <p class="error-text">${escapeHtml(message)}</p>
        <button type="button" class="btn btn-outline" id="retryButton">Try again</button>
    `;
    document.getElementById("retryButton").addEventListener("click", retry);
}

function renderMessage(title, text) {
    details.innerHTML = `
        <div class="empty-state">
            <h2>${escapeHtml(title)}</h2>
            <p>${escapeHtml(text)}</p>
        </div>
    `;
}

function renderPlace(data, query, place) {
    const c = data.current;
    const days = data.daily || [];
    const { name, area } = describePlace(data, place);

    const meta = [
        escapeHtml(formatLocalDate(c.local_date)),
        c.local_time ? `${escapeHtml(c.local_time)} local time` : "",
        escapeHtml(formatCoords(place.lat, place.lon))
    ].filter(Boolean).join(" · ");

    const gust = c.gust && c.gust > c.wind ? `<dd class="sub">Gusts ${escapeHtml(c.gust)} m/s</dd>` : "";
    const stats = `
        <div><dt>Humidity</dt><dd>${escapeHtml(valueOrDash(c.humidity, "%"))}</dd></div>
        <div><dt>Wind</dt><dd>${escapeHtml(valueOrDash(c.wind, " m/s"))}</dd>${gust}</div>
        <div><dt>Cloud cover</dt><dd>${escapeHtml(valueOrDash(c.clouds, "%"))}</dd></div>
        <div><dt>Visibility</dt><dd>${escapeHtml(valueOrDash(c.visibility_km, " km"))}</dd></div>
        <div><dt>Sunrise</dt><dd>${escapeHtml(valueOrDash(c.sunrise))}</dd></div>
        <div><dt>Sunset</dt><dd>${escapeHtml(valueOrDash(c.sunset))}</dd></div>
    `;

    const low = Math.min(...days.map(d => d.min));
    const high = Math.max(...days.map(d => d.max));
    const span = Math.max(1, high - low);
    const forecastRows = days.map(d => {
        const [, month, day] = d.date.split("-");
        const isToday = c.local_date && c.local_date.endsWith(d.date);
        const width = Math.max(6, ((d.max - d.min) / span) * 100);
        const left = Math.min(((d.min - low) / span) * 100, 100 - width);
        return `
            <li>
                <span class="fc-day">${isToday ? "Today" : escapeHtml(d.weekday)}<small>${Number(day)} ${MONTHS[Number(month) - 1].slice(0, 3)}</small></span>
                <span class="fc-desc">${escapeHtml(capitalize(d.description))}<small>Chance of rain ${escapeHtml(d.rain)}%</small></span>
                <span class="fc-low">${escapeHtml(d.min)}°</span>
                <span class="fc-bar"><span style="left:${left}%;width:${width}%"></span></span>
                <span class="fc-high">${escapeHtml(d.max)}°</span>
            </li>
        `;
    }).join("");

    const notices = [
        data.matched_from ? `Showing results for ${escapeHtml(c.city)} (you searched "${escapeHtml(data.matched_from)}").` : "",
        data.notice ? escapeHtml(data.notice) : ""
    ].filter(Boolean).map(text => `<p class="notice">${text}</p>`).join("");

    const sources = [data.source ? `Weather: ${escapeHtml(data.source)}` : "",
                     data.place && data.place.source === "OpenStreetMap" ? "Place names: OpenStreetMap" : ""]
        .filter(Boolean).join(" · ");

    details.innerHTML = `
        <div class="place-header">
            ${placeHeader(name, area, meta)}
            <div class="place-now">
                <div class="now-temp">${escapeHtml(c.temp)}<span class="unit">°C</span></div>
                <div class="now-desc">${escapeHtml(capitalize(c.description))}</div>
                <div class="now-feels">Feels like ${escapeHtml(c.feels_like)}°C</div>
            </div>
        </div>
        ${notices}
        <section class="place-media" id="placeMedia" aria-label="Photos and information" aria-busy="true">
            <div class="photo-strip loading" aria-hidden="true"><span></span><span></span><span></span><span></span></div>
        </section>
        <dl class="stats">${stats}</dl>
        ${days.length ? `
            <div class="forecast">
                <h3 class="section-title">${days.length}-day forecast</h3>
                <ol class="forecast-list">${forecastRows}</ol>
            </div>
        ` : ""}
        <div class="actions">
            <a class="btn btn-primary" href="${escapeHtml(mainPageLink(query, data, place, false))}">Open in Weather Explorer</a>
            <a class="btn btn-outline" href="${escapeHtml(mainPageLink(query, data, place, true))}">Ask Weather Buddy</a>
        </div>
        ${sources ? `<p class="sources">${sources}</p>` : ""}
    `;
}

// =======================
// PHOTOS AND INFO (from Wikipedia, loaded after the weather)
// =======================
function loadPlaceInfo(data, place, requestId) {
    const { name, area } = describePlace(data, place);
    const params = new URLSearchParams({ lat: place.lat.toFixed(4), lon: place.lon.toFixed(4) });
    const unnamed = !data.place && /^-?\d+(\.\d+)?, -?\d+(\.\d+)?$/.test(data.current.city || "");
    if (!unnamed) {
        params.set("name", name);
        params.set("area", area);
    }
    if (data.place && data.place.wikipedia) params.set("wikipedia", data.place.wikipedia);
    if (data.place && data.place.wikidata) params.set("wikidata", data.place.wikidata);

    fetch(`/place-info?${params.toString()}`)
        .then(async res => {
            const info = await readJson(res);
            if (!res.ok) throw new Error(info.error || "Unable to load photos.");
            return info;
        })
        .then(info => {
            if (requestId === latestRequestId) renderPlaceInfo(info);
        })
        .catch(err => {
            console.error("Place info error:", err);
            if (requestId === latestRequestId) renderPlaceInfo({ about: null, photos: [] });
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

function renderPlaceInfo(info) {
    const section = document.getElementById("placeMedia");
    if (!section) return;

    const photos = (info.photos || []).filter(p => safeUrl(p.thumb) && safeUrl(p.url));
    const about = info.about && safeUrl(info.about.url) ? info.about : null;
    if (!photos.length && !about) {
        section.remove();
        return;
    }

    const photoCards = photos.map(p => {
        const credit = [p.credit ? `Photo: ${p.credit}` : "Photo: Wikimedia Commons", p.license].filter(Boolean).join(" · ");
        const distance = typeof p.dist_km === "number"
            ? (p.dist_km < 0.1 ? "Right here" : `${p.dist_km} km away`)
            : "";
        const fileUrl = safeUrl(p.file_url);
        return `
            <li class="photo-card">
                <a class="photo-link" href="${escapeHtml(safeUrl(p.url))}" target="_blank" rel="noopener noreferrer">
                    <img src="${escapeHtml(safeUrl(p.thumb))}" alt="${escapeHtml(p.title)}" loading="lazy" decoding="async">
                    <span class="photo-title">${escapeHtml(p.title)}</span>
                </a>
                ${distance ? `<span class="photo-distance">${escapeHtml(distance)}</span>` : ""}
                ${fileUrl
                    ? `<a class="photo-credit" href="${escapeHtml(fileUrl)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(credit)}">${escapeHtml(credit)}</a>`
                    : `<span class="photo-credit">${escapeHtml(credit)}</span>`}
            </li>
        `;
    }).join("");

    section.removeAttribute("aria-busy");
    section.innerHTML = `
        ${photos.length ? `
            <h3 class="section-title">Photos of the area</h3>
            <ul class="photo-strip">${photoCards}</ul>
        ` : ""}
        ${about ? `
            <div class="about">
                <h3 class="section-title">About ${escapeHtml(about.title)}</h3>
                ${about.description ? `<p class="about-description">${escapeHtml(capitalize(about.description))}</p>` : ""}
                <p class="about-text">${escapeHtml(about.extract)}</p>
                <a class="about-link" href="${escapeHtml(safeUrl(about.url))}" target="_blank" rel="noopener noreferrer">Read more on Wikipedia</a>
            </div>
        ` : ""}
        <p class="media-source">Photos and text from Wikipedia and Wikimedia Commons</p>
    `;

    // a picture that fails to load takes its card with it
    section.querySelectorAll(".photo-card img").forEach(img => {
        img.addEventListener("error", () => {
            const card = img.closest(".photo-card");
            const strip = card && card.parentElement;
            if (card) card.remove();
            if (strip && !strip.children.length) {
                strip.previousElementSibling.remove();   // its heading
                strip.remove();
            }
        });
    });
}

// =======================
// SEARCH AND MY LOCATION
// =======================
document.getElementById("searchForm").addEventListener("submit", e => {
    e.preventDefault();
    const input = document.getElementById("searchInput");
    const city = input.value.trim();
    if (!city) return;
    input.blur();
    showPlace({ city: city }, null);
});

document.getElementById("locateButton").addEventListener("click", () => {
    if (!navigator.geolocation) {
        renderMessage("Location not available", "This browser can't share your location. Click the map or search for a city instead.");
        return;
    }
    renderMessage("Finding your location…", "Your browser may ask for permission.");
    navigator.geolocation.getCurrentPosition(
        pos => {
            const point = { lat: pos.coords.latitude, lon: pos.coords.longitude, zoom: LOCATION_ZOOM };
            showPlace({ lat: point.lat, lon: point.lon, zoom: Math.max(map.getZoom(), LOCATION_ZOOM) }, point);
        },
        err => {
            renderMessage("Location not available", err.code === 1
                ? "Location permission was denied. Click the map or search for a city instead."
                : "Your location couldn't be found right now. Click the map or search for a city instead.");
        },
        { timeout: 10000, maximumAge: 10 * 60 * 1000 }
    );
});
