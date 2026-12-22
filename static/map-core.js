// Shared map code for both pages (the main page and the World Map page):
// a clean street or satellite map, a pin for the chosen place, and click handling.
// No API key is needed here: the weather comes from the Flask server.

// =======================
// SMALL HELPERS
// =======================
function escapeHtml(value) {
    const div = document.createElement("div");
    div.textContent = String(value);
    return div.innerHTML;
}

function capitalize(text) {
    text = String(text || "");
    return text.charAt(0).toUpperCase() + text.slice(1);
}

async function readJson(res) {
    try {
        return await res.json();
    } catch {
        return {};
    }
}

// =======================
// MAP VIEWS (no key needed, English place names, India's official borders)
// =======================
// Map and Terrain are drawn from OpenFreeMap (OpenStreetMap data). Satellite and
// Aerial use Esri's photos; Satellite adds roads, place names and borders on top.
//
// Borders follow India's official map (Survey of India): the whole of Jammu &
// Kashmir and Ladakh is part of India. The map's own border lines that fall on or
// inside India's outline (such as the Line of Control) are hidden, and India's
// border is drawn from static/india-border.json instead.
const ESRI_URL = "https://server.arcgisonline.com/ArcGIS/rest/services";
const ESRI_CREDIT = '&copy; <a href="https://www.esri.com">Esri</a>';
const OSM_CREDIT = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
const VECTOR_CREDIT = '<a href="https://openfreemap.org">OpenFreeMap</a> &copy; <a href="https://www.openmaptiles.org/">OpenMapTiles</a>, ' +
    `${OSM_CREDIT} | India border: <a href="https://github.com/datameet/maps">Survey of India via DataMeet</a>`;
const OPENFREEMAP_STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";
const INDIA_BORDER_URL = "/static/india-border.json";
const esriTiles = service => `${ESRI_URL}/${service}/MapServer/tile/{z}/{y}/{x}`;

// maxNativeZoom is the closest zoom each picture layer has real pictures for; past
// it Leaflet enlarges the last real picture instead of showing "Map data not available".
const PHOTO_LAYER = {
    url: esriTiles("World_Imagery"),
    attribution: `Imagery ${ESRI_CREDIT}, Maxar, Earthstar Geographics | Places ${OSM_CREDIT}`,
    maxNativeZoom: 19
};
const HILLSHADE_LAYER = {
    url: esriTiles("Elevation/World_Hillshade"),
    attribution: `Relief ${ESRI_CREDIT}`,
    maxNativeZoom: 16,
    zIndex: 0
};
// A little street map, for the Map choice in the Layers picker
const MAP_PREVIEW = "data:image/svg+xml," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 60 60"><rect width="60" height="60" fill="#f2efe9"/>' +
    '<path d="M0 44 Q18 36 30 42 T60 34 V60 H0z" fill="#aad3df"/><rect x="6" y="6" width="18" height="14" rx="2" fill="#cdebb0"/>' +
    '<path d="M0 28 H60 M34 0 V60" stroke="#fff" stroke-width="5"/><path d="M0 28 H60 M34 0 V60" stroke="#f7c873" stroke-width="3"/>' +
    '<path d="M10 0 L22 60 M44 0 L52 60" stroke="#fff" stroke-width="2"/></svg>');

const BASE_MAPS = {
    street: {
        label: "Map",
        layers: [{ vector: "map" }],
        preview: MAP_PREVIEW
    },
    satellite: {
        label: "Satellite",
        layers: [
            PHOTO_LAYER,
            // roads, then place names and borders, on top of the photos
            { url: esriTiles("Reference/World_Transportation"), labels: true, maxNativeZoom: 18 },
            { vector: "labels", labels: true }
        ]
    },
    aerial: {
        label: "Aerial",
        layers: [PHOTO_LAYER]          // clean photos, no labels or lines
    },
    terrain: {
        label: "Terrain",
        // shaded hills and mountains, with the map blended over them
        layers: [HILLSHADE_LAYER, { vector: "terrain", blend: "multiply" }],
        previewTint: "#e4e8cf"
    }
};

// ----- India's official borders, applied to the OpenFreeMap style -----
let baseStylePromise = null;
let indiaBorderPromise = null;

function fetchJson(url) {
    return fetch(url).then(res => {
        if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
        return res.json();
    });
}

function loadMapStyle() {
    baseStylePromise = baseStylePromise || fetchJson(OPENFREEMAP_STYLE_URL);
    baseStylePromise.catch(() => { baseStylePromise = null; });   // try again next time
    return baseStylePromise;
}

function loadIndiaBorder() {
    indiaBorderPromise = indiaBorderPromise || fetchJson(INDIA_BORDER_URL);
    indiaBorderPromise.catch(() => { indiaBorderPromise = null; });
    return indiaBorderPromise;
}

// English names everywhere ("Pakistan", not "Pakistan پاکستان")
const ENGLISH_NAME = ["coalesce", ["get", "name:en"], ["get", "name_en"], ["get", "name_int"], ["get", "name:latin"], ["get", "name"]];
// Pakistan's names for its provinces inside India's border are not shown, as on India's official map
const HIDDEN_REGION_NAMES = ["Gilgit-Baltistan", "Azad Kashmir", "Azad Jammu and Kashmir", "Northern Areas"];

function indiaMapStyle(source, border, kind) {
    const style = JSON.parse(JSON.stringify(source));
    const indiaArea = { type: "Polygon", coordinates: [border.outline] };

    if (kind === "labels") {
        // only borders and place names, light on dark photos
        style.layers = style.layers.filter(l => l["source-layer"] === "boundary" ||
            (l.type === "symbol" && ["place", "water_name"].includes(l["source-layer"])));
    }

    style.layers.forEach(layer => {
        if (layer.type === "symbol" && JSON.stringify((layer.layout || {})["text-field"] || "").includes("name")) {
            layer.layout["text-field"] = ENGLISH_NAME;
        }
        if (layer.id === "label_state") {
            layer.filter = ["all", layer.filter || true,
                ["!", ["all", ["within", indiaArea], ["in", ENGLISH_NAME, ["literal", HIDDEN_REGION_NAMES]]]]];
        }
        if (kind === "labels") {
            if (layer.type === "line") {
                layer.paint = Object.assign({}, layer.paint, { "line-color": "#ffffff", "line-opacity": 0.75 });
            } else {
                layer.paint = Object.assign({}, layer.paint, {
                    "text-color": "#ffffff", "text-halo-color": "rgba(0, 0, 0, 0.75)", "text-halo-width": 1.4
                });
            }
        }
    });

    const byId = id => style.layers.find(l => l.id === id) || { paint: {}, layout: {} };
    const lineLayer = (id, source, look, extra) => Object.assign({
        id, type: "line", source,
        layout: Object.assign({}, look.layout),
        paint: Object.assign({}, look.paint)
    }, extra);

    // The map's own border lines, after the parts India's map shows differently
    // are cut out (see watchIndiaBorders), take the place of the uncut ones
    style.sources[CUT_SOURCE] = { type: "geojson", data: { type: "FeatureCollection", features: [] } };
    const isDisputed = ["==", ["get", "disputed"], 1];
    const cutLayers = [
        lineLayer("cut_boundary_3", CUT_SOURCE, byId("boundary_3"),
                  { minzoom: STATE_LINES_ZOOM, filter: ["all", ["!", isDisputed], [">=", ["get", "admin_level"], 3]] }),
        lineLayer("cut_boundary_2", CUT_SOURCE, byId("boundary_2"),
                  { filter: ["all", ["!", isDisputed], ["==", ["get", "admin_level"], 2]] }),
        lineLayer("cut_boundary_disputed", CUT_SOURCE, byId("boundary_disputed"), { filter: isDisputed })
    ];

    // India's land border, drawn like the other country borders
    style.sources.india_border = {
        type: "geojson",
        data: { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: border.border } }
    };
    const indiaLayer = lineLayer("india_border", "india_border", byId("boundary_2"));
    indiaLayer.layout = Object.assign({}, indiaLayer.layout, { "line-join": "round", "line-cap": "round" });

    // On photos, a thin white line gets lost over snow and cloud: country borders
    // are bolder there, with a dark edge
    const edges = [];
    if (kind === "labels") {
        const width = extra => ["interpolate", ["linear"], ["zoom"], 2, 1.2 + extra, 5, 2 + extra, 12, 3 + extra];
        [cutLayers[1], indiaLayer].forEach(layer => {
            edges.push(Object.assign({}, layer, {
                id: `${layer.id}_edge`,
                layout: { "line-join": "round", "line-cap": "round" },
                paint: { "line-color": "#000000", "line-opacity": 0.6, "line-width": width(2.4) }
            }));
            layer.paint = { "line-color": "#ffffff", "line-width": width(0) };
        });
    }

    const isUncut = l => l["source-layer"] === "boundary";
    const at = style.layers.findIndex(isUncut);
    style.layers = style.layers.filter(l => !isUncut(l));
    style.layers.splice(at >= 0 ? at : style.layers.length, 0, ...edges, ...cutLayers, indiaLayer);
    return style;
}

// ----- Cutting the map's own border lines with India's outline -----
// The map's border lines come joined into long pieces that run both inside and
// outside India, so a style filter can't hide only the part inside. They are cut
// here by position instead, and what is left is drawn from CUT_SOURCE:
// - country borders lose everything inside or close along India's outline, where
//   India's own border is drawn. The short stretches where two neighbours' border
//   (such as Nepal-China) comes up to India's are added back from the border file.
// - state borders lose the parts in the areas of Jammu & Kashmir and Ladakh held by
//   Pakistan and China, which India's map shows differently.
const STATE_LINES_ZOOM = 5;    // state borders appear from this MapLibre zoom
const CUT_SOURCE = "india_cut_borders";

function makeArea(rings) {
    const boxOf = ring => ring.reduce((b, [x, y]) =>
        [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)], [Infinity, Infinity, -Infinity, -Infinity]);
    const parts = (rings || []).filter(r => r.length > 3).map(ring => ({ ring, box: boxOf(ring) }));
    const box = parts.reduce((b, p) => [Math.min(b[0], p.box[0]), Math.min(b[1], p.box[1]),
                                        Math.max(b[2], p.box[2]), Math.max(b[3], p.box[3])], [Infinity, Infinity, -Infinity, -Infinity]);
    return { parts, box };
}

const boxesMeet = (a, b) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];

function insideRing(ring, x, y) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [x1, y1] = ring[j], [x2, y2] = ring[i];
        if ((y1 > y) !== (y2 > y) && x < (x2 - x1) * (y - y1) / (y2 - y1) + x1) inside = !inside;
    }
    return inside;
}

function insideArea(area, x, y) {
    return area.parts.some(p => x >= p.box[0] && x <= p.box[2] && y >= p.box[1] && y <= p.box[3] && insideRing(p.ring, x, y));
}

// The parts of a line that are outside the area
function cutLine(line, area) {
    const out = [];
    let current = null;
    for (let i = 1; i < line.length; i++) {
        const [ax, ay] = line[i - 1], [bx, by] = line[i];
        const segBox = [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
        const cuts = [0, 1];
        if (boxesMeet(segBox, area.box)) {
            area.parts.forEach(({ ring, box }) => {
                if (!boxesMeet(segBox, box)) return;
                for (let j = 1; j < ring.length; j++) {
                    const [cx, cy] = ring[j - 1], [dx, dy] = ring[j];
                    const den = (bx - ax) * (dy - cy) - (by - ay) * (dx - cx);
                    if (!den) continue;
                    const t = ((cx - ax) * (dy - cy) - (cy - ay) * (dx - cx)) / den;
                    const u = ((cx - ax) * (by - ay) - (cy - ay) * (bx - ax)) / den;
                    if (t > 0 && t < 1 && u >= 0 && u <= 1) cuts.push(t);
                }
            });
            cuts.sort((p, q) => p - q);
        }
        const at = t => [ax + (bx - ax) * t, ay + (by - ay) * t];
        for (let k = 1; k < cuts.length; k++) {
            const t0 = cuts[k - 1], t1 = cuts[k];
            if (t1 - t0 < 1e-9) continue;
            const [mx, my] = at((t0 + t1) / 2);
            if (insideArea(area, mx, my)) {
                current = null;
                continue;
            }
            if (!current) {
                current = [at(t0)];
                out.push(current);
            }
            current.push(at(t1));
        }
    }
    return out;
}

// A tile's edges in degrees, and a line cut to them (tiles overlap a little at
// their edges, so without this the same line would be drawn twice there)
function tileBox(z, x, y) {
    const n = 2 ** z;
    const lat = row => Math.atan(Math.sinh(Math.PI * (1 - 2 * row / n))) * 180 / Math.PI;
    return [x / n * 360 - 180, lat(y + 1), (x + 1) / n * 360 - 180, lat(y)];
}

function clipToBox(line, [w, s, e, n]) {
    const out = [];
    let current = null;
    for (let i = 1; i < line.length; i++) {
        const [x0, y0] = line[i - 1], [x1, y1] = line[i];
        const dx = x1 - x0, dy = y1 - y0;
        let t0 = 0, t1 = 1, inside = true;
        [[-dx, x0 - w], [dx, e - x0], [-dy, y0 - s], [dy, n - y0]].forEach(([p, q]) => {
            if (!inside) return;
            if (p === 0) {
                if (q < 0) inside = false;
            } else if (p < 0) {
                t0 = Math.max(t0, q / p);
            } else {
                t1 = Math.min(t1, q / p);
            }
        });
        if (!inside || t0 > t1) {
            current = null;
            continue;
        }
        if (!current || t0 > 0) {
            current = [[x0 + dx * t0, y0 + dy * t0]];
            out.push(current);
        }
        current.push([x0 + dx * t1, y0 + dy * t1]);
        if (t1 < 1) current = null;
    }
    return out;
}

function cutBorderLines(features, zoom, countryArea, stateArea) {
    const result = [];
    features.forEach(f => {
        const p = f.properties || {};
        if (p.maritime === 1) return;
        const level = p.admin_level;
        const disputed = p.disputed === 1;
        let area;
        if (disputed || (level === 2 && !("claimed_by" in p))) {
            area = countryArea;
        } else if (level >= 3 && level <= 6 && !("claimed_by" in p) && zoom >= STATE_LINES_ZOOM - 1) {
            area = stateArea;
        } else {
            return;
        }
        const geometry = f.geometry || {};
        const lines = geometry.type === "LineString" ? [geometry.coordinates]
            : geometry.type === "MultiLineString" ? geometry.coordinates : [];
        const tile = f._vectorTileFeature;
        const box = tile && Number.isInteger(tile._z) ? tileBox(tile._z, tile._x, tile._y) : null;
        lines.forEach(raw => (box ? clipToBox(raw, box) : [raw]).forEach(line => {
            cutLine(line, area).forEach(piece => result.push({
                type: "Feature",
                properties: { admin_level: level, disputed: disputed ? 1 : 0 },
                geometry: { type: "LineString", coordinates: piece }
            }));
        }));
    });
    return result;
}

// Keeps CUT_SOURCE up to date as map tiles arrive
function watchIndiaBorders(glMap, border) {
    const countryArea = makeArea([border.hide]);
    const stateArea = makeArea(border.elsewhere || []);
    const neighbours = (border.neighbours || []).map(n => ({
        type: "Feature",
        properties: { admin_level: 2, disputed: n.disputed },
        geometry: { type: "LineString", coordinates: n.line }
    }));
    let timer = 0;
    let drawnFrom = null;    // the tiles the lines on the map were cut from
    const update = () => {
        clearTimeout(timer);
        timer = 0;
        const target = glMap.getSource(CUT_SOURCE);
        if (!target || !glMap.getSource("openmaptiles")) return;
        const features = glMap.querySourceFeatures("openmaptiles", { sourceLayer: "boundary" });
        const zoom = glMap.getZoom();
        const tiles = new Set(features.map(f => {
            const t = f._vectorTileFeature || {};
            return `${t._z}/${t._x}/${t._y}`;
        }));
        const from = [zoom >= STATE_LINES_ZOOM - 1, features.length, ...[...tiles].sort()].join(" ");
        if (from === drawnFrom) return;
        drawnFrom = from;
        target.setData({ type: "FeatureCollection",
                         features: cutBorderLines(features, zoom, countryArea, stateArea).concat(neighbours) });
    };
    const schedule = () => {
        if (!timer) timer = setTimeout(update, 120);
    };
    glMap.on("sourcedata", e => {
        if (e.sourceId === "openmaptiles" && e.tile) schedule();
    });
    glMap.on("zoomend", schedule);
    // While zooming, the coarser tiles stay until the detailed ones have loaded.
    // Once the map is idle they are gone, so their lines must go too.
    glMap.on("idle", update);
}

// The chosen view is remembered (on both pages) for the next visit.
const VIEW_STORAGE_KEY = "weatherMapView";

function savedView() {
    try {
        const id = localStorage.getItem(VIEW_STORAGE_KEY);
        return BASE_MAPS[id] ? id : null;
    } catch {
        return null;
    }
}

function saveView(id) {
    try {
        localStorage.setItem(VIEW_STORAGE_KEY, id);
    } catch {
        // private browsing etc.: the choice just isn't remembered
    }
}

const LAYERS_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">' +
    '<path fill="currentColor" d="M12 2 1 8l11 6 11-6-11-6zm0 14.2L3.4 11.5 1 12.8l11 6 11-6-2.4-1.3L12 16.2zm0 4.6L3.4 16.1 1 17.4l11 6 11-6-2.4-1.3L12 20.8z"/></svg>';

const PIN_ICON = L.divIcon({
    className: "map-pin",
    html: '<svg width="28" height="40" viewBox="0 0 28 40" aria-hidden="true">' +
          '<path d="M14 1C6.8 1 1 6.8 1 14c0 9.8 13 25 13 25s13-15.2 13-25C27 6.8 21.2 1 14 1z"/>' +
          '<circle cx="14" cy="14" r="5"/></svg>',
    iconSize: [28, 40],
    iconAnchor: [14, 39]
});

// =======================
// CREATE A MAP
// =======================
// Returns { map, moveMap, focusOn, goWorld, setMarker, clearMarker, setBaseMap }.
function createWeatherMap(elementId, options = {}) {
    const element = document.getElementById(elementId);
    const opts = Object.assign({
        worldView: { center: [20, 10], zoom: 2 },   // or a function that returns one
        mapOptions: {},
        defaultBase: "street",
        viewsPosition: "bottomleft",
        focusZoom: 12,               // how close the map zooms in on a place
        onMapClick: null             // (lat, lon) => ...
    }, options);

    element.classList.add("weather-map");
    const map = L.map(element, Object.assign({ worldCopyJump: true, minZoom: 2, maxZoom: 19 }, opts.mapOptions));

    const getWorldView = () => (typeof opts.worldView === "function" ? opts.worldView() : opts.worldView);
    const start = getWorldView();
    map.setView(start.center, start.zoom);

    // Satellite labels sit in their own pane, above the photos
    map.createPane("labels");
    map.getPane("labels").style.zIndex = 450;
    map.getPane("labels").style.pointerEvents = "none";

    let marker = null;
    let activeBase = null;
    let baseLayers = [];
    let viewsEl = null;
    let trayOpen = false;

    // ----- moving around -----
    // Leaflet ignores a new zoom while a zoom animation is still running,
    // so wait for it to finish first.
    function moveMap(center, zoom) {
        const go = () => map.setView(center, zoom === undefined ? Math.max(map.getZoom(), opts.focusZoom) : zoom);
        if (map._animatingZoom) {
            map.once("zoomend", go);
        } else {
            go();
        }
    }

    // Glide in on a place, like Google Maps does when you pick one. Already close
    // enough: just slide it to the middle if it is near the edge.
    function focusOn(lat, lon, zoom = opts.focusZoom) {
        const go = () => {
            const target = Math.max(map.getZoom(), zoom);
            const reduceMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
            if (map.getZoom() < target - 0.01) {
                if (reduceMotion) {
                    map.setView([lat, lon], target, { animate: false });
                } else {
                    map.flyTo([lat, lon], target, { duration: 1.6 });
                }
            } else if (!map.getBounds().pad(-0.2).contains([lat, lon])) {
                map.panTo([lat, lon], { animate: !reduceMotion });
            }
        };
        if (map._animatingZoom) {
            map.once("zoomend", go);
        } else {
            go();
        }
    }

    function goWorld() {
        const view = getWorldView();
        moveMap(view.center, view.zoom);
    }

    function setMarker(lat, lon, recenter = true, zoom) {
        clearMarker();
        marker = L.marker([lat, lon], { icon: PIN_ICON, keyboard: false, interactive: false, zIndexOffset: 1000 }).addTo(map);
        if (recenter) focusOn(lat, lon, zoom);
        return marker;
    }

    function clearMarker() {
        if (marker) map.removeLayer(marker);
        marker = null;
    }

    // ----- Map, Satellite, Aerial, Terrain -----
    let switchCount = 0;      // ignores slow-loading layers of a view you already left
    let vectorCredit = false;

    function addVectorLayer(def, switchId) {
        Promise.all([loadMapStyle(), loadIndiaBorder()])
            .then(([style, border]) => {
                if (switchId !== switchCount) return;
                const layer = L.maplibreGL({
                    style: indiaMapStyle(style, border, def.vector),
                    pane: def.labels ? "labels" : "tilePane",
                    attributionControl: false
                }).addTo(map);
                watchIndiaBorders(layer.getMaplibreMap(), border);
                if (def.blend) layer.getContainer().style.mixBlendMode = def.blend;
                baseLayers.push(layer);
                if (!vectorCredit) {
                    map.attributionControl.addAttribution(VECTOR_CREDIT);
                    vectorCredit = true;
                    placeViewsControl();   // the credits just got longer
                }
            })
            .catch(err => {
                console.error("Map style could not be loaded:", err);
                if (switchId !== switchCount || def.labels) return;
                // no map drawing available: show the photos rather than an empty map
                baseLayers.push(addTileLayer(PHOTO_LAYER));
                placeViewsControl();
            });
    }

    function addTileLayer(def) {
        return L.tileLayer(def.url, {
            attribution: def.attribution || "",
            pane: def.labels ? "labels" : "tilePane",
            maxNativeZoom: def.maxNativeZoom,
            maxZoom: 19,
            zIndex: def.zIndex === undefined ? 1 : def.zIndex
        }).addTo(map);
    }

    function setBaseMap(id) {
        if (!BASE_MAPS[id] || id === activeBase) return;
        const switchId = ++switchCount;
        baseLayers.forEach(layer => map.removeLayer(layer));
        baseLayers = [];
        if (vectorCredit) {
            map.attributionControl.removeAttribution(VECTOR_CREDIT);
            vectorCredit = false;
        }
        BASE_MAPS[id].layers.forEach(def => {
            if (def.vector) {
                addVectorLayer(def, switchId);
            } else {
                baseLayers.push(addTileLayer(def));
            }
        });
        activeBase = id;
        updateViewsControl();
        placeViewsControl();
    }

    // A small picture of the area you are looking at, drawn in a given view
    // (one map tile around the centre, from one zoom level further out).
    function previewImage(id) {
        if (BASE_MAPS[id].preview) return `url("${BASE_MAPS[id].preview}")`;
        const z = Math.max(1, Math.min(16, Math.round(map.getZoom()) - 1));
        const n = 2 ** z;
        const tile = map.project(map.getCenter(), z).divideBy(256).floor();
        const x = ((tile.x % n) + n) % n;
        const y = Math.max(0, Math.min(n - 1, tile.y));
        return BASE_MAPS[id].layers.filter(def => def.url).reverse()   // CSS draws the first image on top
            .map(def => `url("${def.url.replace("{z}", z).replace("{y}", y).replace("{x}", x)}")`)
            .join(", ");
    }

    function showPreview(thumb, id) {
        thumb.style.backgroundImage = previewImage(id);
        thumb.style.backgroundColor = BASE_MAPS[id].previewTint || "";
        thumb.style.backgroundBlendMode = BASE_MAPS[id].previewTint ? "multiply" : "";
    }

    function updateViewsControl() {
        if (!viewsEl) return;
        // like Google Maps, the button previews Satellite (or Map when you are on Satellite)
        const suggested = activeBase === "satellite" ? "street" : "satellite";
        showPreview(viewsEl.querySelector(".views-toggle .views-thumb"), suggested);
        viewsEl.querySelectorAll(".views-option").forEach(btn => {
            const active = btn.dataset.base === activeBase;
            btn.classList.toggle("active", active);
            btn.setAttribute("aria-pressed", String(active));
            if (trayOpen) showPreview(btn.querySelector(".views-thumb"), btn.dataset.base);
        });
    }

    function openTray() {
        trayOpen = true;
        viewsEl.classList.add("open");
        viewsEl.querySelector(".views-tray").hidden = false;
        viewsEl.querySelector(".views-toggle").setAttribute("aria-expanded", "true");
        updateViewsControl();
    }

    function closeTray(returnFocus) {
        if (!trayOpen) return;
        trayOpen = false;
        viewsEl.classList.remove("open");
        viewsEl.querySelector(".views-tray").hidden = true;
        const toggle = viewsEl.querySelector(".views-toggle");
        toggle.setAttribute("aria-expanded", "false");
        if (returnFocus) toggle.focus();
    }

    // Keep the button clear of the map credits line, and open the choices
    // upwards when the map is too narrow to open them to the side.
    function placeViewsControl() {
        if (!viewsEl) return;
        viewsEl.classList.toggle("narrow", map.getSize().x < 520);
        let lift = 0;
        const credits = map.attributionControl && map.attributionControl.getContainer();
        if (credits && credits.offsetWidth) {
            const toggle = viewsEl.querySelector(".views-toggle").getBoundingClientRect();
            if (credits.getBoundingClientRect().left < toggle.right + 8) lift = credits.offsetHeight;
        }
        viewsEl.style.marginBottom = `${10 + lift}px`;
    }

    const ViewsControl = L.Control.extend({
        options: { position: opts.viewsPosition },
        onAdd: function () {
            const trayId = `${elementId}-views`;
            viewsEl = L.DomUtil.create("div", "map-views");
            viewsEl.innerHTML = `
                <button type="button" class="views-toggle" aria-expanded="false" aria-controls="${trayId}" title="Change map view">
                    <span class="views-thumb"></span>
                    <span class="views-toggle-label">${LAYERS_ICON}Layers</span>
                </button>
                <div class="views-tray" id="${trayId}" role="group" aria-label="Map view" hidden>
                    ${Object.entries(BASE_MAPS).map(([id, b]) => `
                        <button type="button" class="views-option" data-base="${id}" aria-pressed="false">
                            <span class="views-thumb"></span>
                            <span class="views-name">${b.label}</span>
                        </button>`).join("")}
                </div>
            `;
            viewsEl.querySelector(".views-toggle").addEventListener("click", () => {
                if (trayOpen) closeTray(false); else openTray();
            });
            viewsEl.querySelectorAll(".views-option").forEach(btn => {
                btn.addEventListener("click", () => {
                    setBaseMap(btn.dataset.base);
                    saveView(btn.dataset.base);
                    closeTray(true);
                });
            });
            L.DomEvent.disableClickPropagation(viewsEl);
            L.DomEvent.disableScrollPropagation(viewsEl);
            return viewsEl;
        }
    });
    new ViewsControl().addTo(map);
    setBaseMap(savedView() || opts.defaultBase);

    map.on("moveend", updateViewsControl);
    map.on("resize", placeViewsControl);
    requestAnimationFrame(placeViewsControl);   // once the page has its final size

    // close the choices when clicking elsewhere on the page, or with Escape
    document.addEventListener("click", e => {
        if (trayOpen && !viewsEl.contains(e.target)) closeTray(false);
    });
    document.addEventListener("keydown", e => {
        if (trayOpen && e.key === "Escape") closeTray(true);
    });

    // ----- clicks -----
    map.on("click", e => {
        // a click on the map while the view choices are open only closes them
        if (trayOpen) {
            closeTray(false);
            return;
        }
        // wrap() keeps longitude in -180..180 even after panning around the globe
        const point = e.latlng.wrap();
        if (opts.onMapClick) opts.onMapClick(point.lat, point.lng);
    });

    return { map, moveMap, focusOn, goWorld, setMarker, clearMarker, setBaseMap };
}
