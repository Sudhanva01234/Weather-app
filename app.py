import html
import json
import math
import os
import re
import threading
import time
import unicodedata
from collections import Counter, OrderedDict
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeout
from datetime import datetime, timedelta, timezone
from urllib.parse import quote, unquote

import httpx
import requests
from dotenv import load_dotenv
from flask import Flask, jsonify, redirect, render_template, request
from google import genai
from google.genai import errors as genai_errors
from google.genai import types

# =========================
# LOAD ENV
# =========================
BASE_DIR = os.path.dirname(os.path.abspath(__file__))

# Always read the .env that sits next to app.py, whatever folder the app is
# started from. "utf-8-sig" also accepts a .env saved by Windows Notepad with a BOM.
load_dotenv(os.path.join(BASE_DIR, ".env"), encoding="utf-8-sig")


def read_key(name):
    """Return the env value, or None if it is empty or still a placeholder."""
    value = (os.getenv(name) or "").strip()
    if not value or value.lower().startswith("your_"):
        return None
    return value


OPENWEATHER_API_KEY = read_key("OPENWEATHER_API_KEY")
GEMINI_API_KEY = read_key("GEMINI_API_KEY") or read_key("GOOGLE_API_KEY")

# Models are tried in order; if one is overloaded or unavailable the next is used.
DEFAULT_GEMINI_MODELS = ("gemini-3.5-flash-lite,gemini-flash-lite-latest,gemini-3-flash-preview,"
                         "gemini-3.5-flash,gemini-flash-latest")
GEMINI_MODELS = [m.strip() for m in (os.getenv("GEMINI_MODEL") or DEFAULT_GEMINI_MODELS).split(",") if m.strip()]

OPENWEATHER_URL = "https://api.openweathermap.org/data/2.5"
OPEN_METEO_FORECAST_URL = "https://api.open-meteo.com/v1/forecast"
OPEN_METEO_GEOCODE_URL = "https://geocoding-api.open-meteo.com/v1/search"
OPEN_METEO_AIR_URL = "https://air-quality-api.open-meteo.com/v1/air-quality"
NOMINATIM_REVERSE_URL = "https://nominatim.openstreetmap.org/reverse"
NOMINATIM_SEARCH_URL = "https://nominatim.openstreetmap.org/search"
OPENWEATHER_REVERSE_URL = "https://api.openweathermap.org/geo/1.0/reverse"

REQUEST_TIMEOUT = 10  # seconds, weather requests
AI_TIMEOUT_MS = 20_000  # per Gemini request
AI_TIME_BUDGET = 45     # seconds for all model attempts of one AI call
AI_RETRY_PAUSE = 1.5    # seconds to wait before a second pass when every model was busy
FORECAST_DAYS = 7
OPENWEATHER_DAYS = 5    # OpenWeather's free forecast stops here; Open-Meteo adds the rest
EXTRA_DAYS_TIMEOUT = 8  # seconds to wait for those extra days before showing fewer

MAX_HISTORY = 10        # previous chat messages sent back to the AI
MAX_MESSAGE_CHARS = 1500
MAX_TOOL_ROUNDS = 3     # how many times the AI may look up extra cities per question
MAX_CITY_LOOKUPS = 3

ai_client = genai.Client(
    api_key=GEMINI_API_KEY,
    http_options=types.HttpOptions(
        api_version="v1beta",
        timeout=AI_TIMEOUT_MS,
        retry_options=types.HttpRetryOptions(attempts=1),  # we fall back to the next model instead
    ),
) if GEMINI_API_KEY else None

app = Flask(__name__)


# =========================
# SHARED WEATHER HELPERS
# =========================
class WeatherError(Exception):
    def __init__(self, message, status=502, kind="error"):
        super().__init__(message)
        self.message = message
        self.status = status
        self.kind = kind


# Weather requests share open connections: connecting anew each time is several times slower
_session = requests.Session()
_session.mount("https://", requests.adapters.HTTPAdapter(pool_maxsize=16))


def weather_get(url, params):
    """GET, tried once more if the connection was dropped (but not after a timeout)."""
    try:
        return _session.get(url, params=params, timeout=REQUEST_TIMEOUT)
    except requests.ConnectionError as e:
        if isinstance(e, requests.Timeout):
            raise
        return _session.get(url, params=params, timeout=REQUEST_TIMEOUT)


def http_get_json(url, params):
    try:
        response = weather_get(url, params)
    except requests.RequestException:
        raise WeatherError(
            "Could not reach the weather service. Check your internet connection.",
            kind="network",
        )
    if response.status_code == 429:
        raise WeatherError("Too many weather requests. Wait a minute and try again.", 429, "rate")
    if response.status_code != 200:
        raise WeatherError(f"Weather service error ({response.status_code}). Try again later.", kind="server")
    return response.json()


def parse_coordinates(lat, lon):
    """Validate lat/lon and wrap longitude into -180..180. Returns None if invalid."""
    try:
        lat = float(lat)
        lon = float(lon)
    except (TypeError, ValueError):
        return None
    if not (math.isfinite(lat) and math.isfinite(lon)) or not -90 <= lat <= 90:
        return None
    lon = ((lon + 180) % 360) - 180
    return lat, lon


def normalize_city(city):
    """'Paris , FR' -> 'Paris,FR' (city,country format)."""
    return re.sub(r"\s*,\s*", ",", city.strip())


def local_time(unix_seconds, offset_seconds):
    """Convert a UTC timestamp to the location's local wall-clock time."""
    return datetime.fromtimestamp(unix_seconds + offset_seconds, tz=timezone.utc)


def mean(values):
    return sum(values) / len(values) if values else 0


def most_common(values):
    return Counter(values).most_common(1)[0][0] if values else ""


PARTS_OF_DAY = [("Night", 0, 6), ("Morning", 6, 12), ("Afternoon", 12, 18), ("Evening", 18, 24)]


def part_of_day(hour):
    for name, start, end in PARTS_OF_DAY:
        if start <= hour < end:
            return name
    return "Night"


HOUR_STEP = 3 * 3600    # the hourly cards and rain chart use OpenWeather's 3-hour steps
HOURS_SHOWN = 18        # enough steps to reach the end of tomorrow


def compass(degrees):
    """A wind direction in degrees -> "NE" (where the wind comes from)."""
    if degrees is None:
        return None
    return ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][round(degrees / 45) % 8]


def hourly_steps(entries, offset):
    """The next hours in 3-hour steps. Hourly data is grouped, keeping the highest rain chance."""
    steps = []
    for entry in entries:
        if steps and entry["dt"] - steps[-1]["dt"] < HOUR_STEP:
            steps[-1]["pop"] = max(steps[-1]["pop"], entry["pop"])
            continue
        if len(steps) == HOURS_SHOWN:
            break
        steps.append({key: entry[key] for key in ("dt", "temp", "pop", "description")})
    hours = []
    for step in steps:
        moment = local_time(step["dt"], offset)
        hours.append({
            "date": moment.date().isoformat(),
            "time": moment.strftime("%H:%M"),
            "temp": round(step["temp"]),
            "rain": round(step["pop"] * 100),
            "description": step["description"],
        })
    return hours


def build_report(name, country, lat, lon, offset, now, entries, source, max_days=FORECAST_DAYS):
    """Turn provider data into the app's format.

    now: temp, feels_like, humidity, wind, gust, clouds, visibility_m, description, dt, sunrise, sunset,
         wind_deg, pressure
    entries: forecast points with dt, temp, humidity, pop (0-1), precip (mm), wind, gust, description
    """
    days = {}
    for entry in entries:
        moment = local_time(entry["dt"], offset)
        day = days.setdefault(moment.date(), {
            "temps": [], "humidity": [], "rain": [], "precip": 0.0,
            "wind": [], "gusts": [], "conditions": [], "parts": {},
        })
        day["temps"].append(entry["temp"])
        day["humidity"].append(entry["humidity"])
        day["rain"].append(entry["pop"])
        day["precip"] += entry["precip"]
        day["wind"].append(entry["wind"])
        if entry.get("gust") is not None:
            day["gusts"].append(entry["gust"])
        day["conditions"].append(entry["description"])

        part = day["parts"].setdefault(part_of_day(moment.hour), {"temps": [], "rain": [], "conditions": []})
        part["temps"].append(entry["temp"])
        part["rain"].append(entry["pop"])
        part["conditions"].append(entry["description"])

    daily = []
    for date, values in list(days.items())[:max_days]:
        parts = []
        for part_name, _, _ in PARTS_OF_DAY:
            part = values["parts"].get(part_name)
            if part:
                parts.append({
                    "name": part_name,
                    "temp": round(mean(part["temps"])),
                    "rain": round(max(part["rain"]) * 100),
                    "description": most_common(part["conditions"]),
                })
        daily.append({
            "date": date.isoformat(),
            "weekday": date.strftime("%a"),
            "min": round(min(values["temps"])),
            "max": round(max(values["temps"])),
            "rain": round(max(values["rain"]) * 100),
            "description": most_common(values["conditions"]),
            "humidity": round(mean(values["humidity"])),
            "precip_mm": round(values["precip"], 1),
            "wind_max": round(max(values["wind"]), 1),
            "gust_max": round(max(values["gusts"]), 1) if values["gusts"] else None,
            "parts": parts,
        })

    # Clicking the ocean or a remote spot returns no place name.
    display_name = name or f"{lat:.2f}, {lon:.2f}"
    if name and country:
        display_name = f"{name}, {country}"

    local_now = local_time(now["dt"], offset)

    def clock(unix):
        return local_time(unix, offset).strftime("%H:%M") if unix else None

    return {
        "current": {
            "city": display_name,
            "lat": lat,
            "lon": lon,
            "temp": round(now["temp"]),
            "feels_like": round(now["feels_like"]),
            "humidity": round(now["humidity"]),
            "wind": round(now["wind"], 1),
            "gust": round(now["gust"], 1) if now.get("gust") is not None else None,
            "wind_dir": compass(now.get("wind_deg")),
            "pressure": round(now["pressure"]) if now.get("pressure") is not None else None,
            "clouds": now.get("clouds"),
            "visibility_km": round(now["visibility_m"] / 1000, 1) if now.get("visibility_m") is not None else None,
            "description": now["description"],
            "sunrise": clock(now.get("sunrise")),
            "sunset": clock(now.get("sunset")),
            "local_date": local_now.strftime("%A, %Y-%m-%d"),
            "local_time": local_now.strftime("%H:%M"),
            "utc_offset": offset,
        },
        "hourly": hourly_steps(entries, offset),
        "daily": daily,
        "source": source,
    }


# =========================
# OPENWEATHER (uses your API key)
# =========================
def openweather_get(endpoint, params):
    try:
        response = weather_get(f"{OPENWEATHER_URL}/{endpoint}",
                               {**params, "units": "metric", "appid": OPENWEATHER_API_KEY})
    except requests.RequestException:
        raise WeatherError(
            "Could not reach the weather service. Check your internet connection.", kind="network"
        )

    if response.status_code == 200:
        return response.json()
    if response.status_code == 401:
        raise WeatherError(
            "OpenWeather rejected the API key. Check OPENWEATHER_API_KEY in .env "
            "(a new key can take up to 2 hours to start working).",
            kind="auth",
        )
    if response.status_code == 404:
        raise WeatherError("Location not found. Check the spelling and try again.", 404, "not_found")
    if response.status_code == 429:
        raise WeatherError("Too many weather requests. Wait a minute and try again.", 429, "rate")
    raise WeatherError(f"Weather service error ({response.status_code}). Try again later.", kind="server")


_forecast_pool = ThreadPoolExecutor(max_workers=8)


def add_later_days(entries, later, offset):
    """OpenWeather's entries, continued with Open-Meteo's from the first day that
    OpenWeather doesn't cover to its end (its last day usually stops part-way)."""
    if not entries:
        return later
    last = local_time(entries[-1]["dt"], offset)
    switch = last.date() if last.hour < 21 else last.date() + timedelta(days=1)

    def day(entry):
        return local_time(entry["dt"], offset).date()

    return [e for e in entries if day(e) < switch] + [e for e in later if day(e) >= switch]


def openweather_weather(params):
    current = openweather_get("weather", params)
    lat = current["coord"]["lat"]
    lon = current["coord"]["lon"]

    # Ask for the forecast by the resolved coordinates so both calls
    # describe exactly the same place.
    extra = _forecast_pool.submit(openmeteo_forecast, lat, lon)
    forecast = openweather_get("forecast", {"lat": lat, "lon": lon})
    offset = forecast.get("city", {}).get("timezone", current.get("timezone", 0))

    entries = []
    for e in forecast["list"]:
        wind = e.get("wind", {})
        entries.append({
            "dt": e["dt"],
            "temp": e["main"]["temp"],
            "humidity": e["main"].get("humidity", 0),
            "pop": e.get("pop", 0),
            "precip": (e.get("rain") or {}).get("3h", 0) + (e.get("snow") or {}).get("3h", 0),
            "wind": wind.get("speed", 0),
            "gust": wind.get("gust"),
            "description": e["weather"][0]["description"],
        })

    sys_info = current.get("sys", {})
    wind_now = current.get("wind", {})
    wind_speed = wind_now.get("speed", 0)
    wind_gust = wind_now.get("gust")
    wind_deg = wind_now.get("deg")
    # Some weather stations send a stuck reading: direction exactly 0 and gusts equal
    # to the wind speed, far above the forecast. Use the forecast's wind instead.
    if (entries and wind_now.get("deg") == 0 and wind_gust == wind_speed
            and wind_speed >= 8 and entries[0]["wind"] < wind_speed / 2):
        wind_speed, wind_gust, wind_deg = entries[0]["wind"], entries[0]["gust"], None

    now = {
        "temp": current["main"]["temp"],
        "feels_like": current["main"]["feels_like"],
        "humidity": current["main"]["humidity"],
        "wind": wind_speed,
        "gust": wind_gust,
        "wind_deg": wind_deg,
        "pressure": current["main"].get("pressure"),
        "clouds": current.get("clouds", {}).get("all"),
        "visibility_m": current.get("visibility"),
        "description": current["weather"][0]["description"],
        "dt": current["dt"],
        "sunrise": sys_info.get("sunrise"),
        "sunset": sys_info.get("sunset"),
    }
    days, source = OPENWEATHER_DAYS, "OpenWeather"
    try:
        entries = add_later_days(entries, openmeteo_entries(extra.result(timeout=EXTRA_DAYS_TIMEOUT)), offset)
        days, source = FORECAST_DAYS, "OpenWeather, later days Open-Meteo"
    except (WeatherError, FutureTimeout, KeyError, IndexError, TypeError, ValueError) as e:
        print(f"Extra forecast days (Open-Meteo) failed: {e!r} -> showing {OPENWEATHER_DAYS} days")
    return build_report(current.get("name"), sys_info.get("country"), lat, lon,
                        current.get("timezone", offset), now, entries, source, days)


# =========================
# OPEN-METEO (free, no API key) - the later forecast days, and everything when OpenWeather is unavailable
# =========================
WMO_CODES = {
    0: "clear sky", 1: "mainly clear", 2: "partly cloudy", 3: "overcast",
    45: "fog", 48: "freezing fog",
    51: "light drizzle", 53: "drizzle", 55: "heavy drizzle",
    56: "light freezing drizzle", 57: "freezing drizzle",
    61: "light rain", 63: "moderate rain", 65: "heavy rain",
    66: "light freezing rain", 67: "freezing rain",
    71: "light snow", 73: "moderate snow", 75: "heavy snow", 77: "snow grains",
    80: "light rain showers", 81: "rain showers", 82: "violent rain showers",
    85: "light snow showers", 86: "heavy snow showers",
    95: "thunderstorm", 96: "thunderstorm with light hail", 99: "thunderstorm with heavy hail",
}


def wmo(code):
    return WMO_CODES.get(code, "unknown conditions")


def openmeteo_geocode(city):
    name, _, country = city.partition(",")
    data = http_get_json(OPEN_METEO_GEOCODE_URL,
                         {"name": name.strip(), "count": 10, "language": "en", "format": "json"})
    results = data.get("results") or []
    if country.strip():
        results = [r for r in results if (r.get("country_code") or "").upper() == country.strip().upper()]
    if not results:
        raise WeatherError("Location not found. Check the spelling and try again.", 404, "not_found")
    best = results[0]
    return best["latitude"], best["longitude"], best.get("name"), best.get("country_code")


def openmeteo_forecast(lat, lon):
    return http_get_json(OPEN_METEO_FORECAST_URL, {
        "latitude": lat,
        "longitude": lon,
        "timezone": "auto",
        "forecast_days": FORECAST_DAYS + 1,
        "wind_speed_unit": "ms",
        "timeformat": "unixtime",
        "current": "temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,"
                   "cloud_cover,wind_speed_10m,wind_gusts_10m,wind_direction_10m,pressure_msl,visibility",
        "hourly": "temperature_2m,relative_humidity_2m,precipitation_probability,precipitation,"
                  "weather_code,wind_speed_10m,wind_gusts_10m",
        "daily": "sunrise,sunset",
    })


def openmeteo_entries(data):
    """The hourly forecast as build_report's entries."""
    cur, hourly = data["current"], data["hourly"]
    entries = []
    for i, dt in enumerate(hourly["time"]):
        temp = hourly["temperature_2m"][i]
        if dt <= cur["time"] - 3600 or temp is None:
            continue  # only the rest of today onwards, like OpenWeather
        entries.append({
            "dt": dt,
            "temp": temp,
            "humidity": hourly["relative_humidity_2m"][i] or 0,
            "pop": (hourly["precipitation_probability"][i] or 0) / 100,
            "precip": hourly["precipitation"][i] or 0,
            "wind": hourly["wind_speed_10m"][i] or 0,
            "gust": hourly["wind_gusts_10m"][i],
            "description": wmo(hourly["weather_code"][i]),
        })
    return entries


def openmeteo_weather(params):
    if "q" in params:
        lat, lon, name, country = openmeteo_geocode(params["q"])
    else:
        lat, lon, name, country = params["lat"], params["lon"], None, None

    data = openmeteo_forecast(lat, lon)
    offset = data.get("utc_offset_seconds", 0)
    cur = data["current"]
    entries = openmeteo_entries(data)
    daily = data.get("daily", {})
    now = {
        "temp": cur["temperature_2m"],
        "feels_like": cur["apparent_temperature"],
        "humidity": cur["relative_humidity_2m"],
        "wind": cur.get("wind_speed_10m") or 0,
        "gust": cur.get("wind_gusts_10m"),
        "wind_deg": cur.get("wind_direction_10m"),
        "pressure": cur.get("pressure_msl"),
        "clouds": cur.get("cloud_cover"),
        "visibility_m": cur.get("visibility"),
        "description": wmo(cur.get("weather_code")),
        "dt": cur["time"],
        "sunrise": (daily.get("sunrise") or [None])[0],
        "sunset": (daily.get("sunset") or [None])[0],
    }
    return build_report(name, country, lat, lon, offset, now, entries, "Open-Meteo")


# =========================
# WEATHER: OpenWeather first, Open-Meteo as backup
# =========================
def weather_by_geocoding(city):
    """OpenWeather didn't know this name (e.g. "Vizag"): find the place with
    Open-Meteo's geocoder, then still use OpenWeather by coordinates."""
    lat, lon, name, country = openmeteo_geocode(city)  # raises 404 if unknown
    try:
        result = openweather_weather({"lat": lat, "lon": lon})
    except WeatherError:
        result = openmeteo_weather({"lat": lat, "lon": lon})
    if name:
        result["current"]["city"] = f"{name}, {country}" if country else name
    result["current"]["lat"], result["current"]["lon"] = lat, lon
    return result


def get_weather(params):
    """Fetch current weather and a detailed daily forecast for a city or coordinates."""
    notice = None
    if OPENWEATHER_API_KEY:
        try:
            return openweather_weather(params)
        except WeatherError as e:
            if e.kind == "not_found" and "q" in params:
                return weather_by_geocoding(params["q"])
            print(f"OpenWeather failed ({e.kind}): {e.message} -> using Open-Meteo")
            if e.kind == "auth":
                notice = ("Your OpenWeather key was rejected (new keys can take up to 2 hours "
                          "to activate), so this data comes from Open-Meteo.")

    result = openmeteo_weather(params)
    if notice:
        result["notice"] = notice
    return result


# =========================
# PLACE NAMES FOR MAP CLICKS
# =========================
# OpenStreetMap's Nominatim (free, no key) turns a clicked spot into a name such as
# "Kukatpally, Hyderabad". Its rules: name the app, at most one request a second,
# and cache the answers. OpenWeather's reverse geocoding is the backup.
NOMINATIM_HEADERS = {"User-Agent": "WeatherExplorer/1.0 (Flask weather app)"}
NOMINATIM_TIMEOUT = 6
PLACE_CACHE_MAX = 1000
_place_cache = OrderedDict()
_place_lock = threading.Lock()
_nominatim_lock = threading.Lock()
_nominatim_last = 0.0
_place_pool = ThreadPoolExecutor(max_workers=4)

# Open water has no address: name it from these boxes (south, north, west, east),
# checked in order, so smaller seas win over the ocean around them.
WATER_AREAS = [
    ("Bay of Bengal", 5, 23, 80, 95),
    ("Arabian Sea", 5, 25, 50, 77),
    ("Red Sea", 12, 30, 32, 44),
    ("Persian Gulf", 23, 31, 47, 57),
    ("Mediterranean Sea", 30, 46, -6, 36),
    ("Black Sea", 40, 47, 27, 42),
    ("Caspian Sea", 36, 47.5, 46, 55),
    ("Baltic Sea", 53, 66, 9, 31),
    ("North Sea", 51, 62, -4, 9),
    ("Hudson Bay", 51, 64, -95, -77),
    ("Caribbean Sea", 9, 22, -88, -60),
    ("Gulf of Mexico", 18, 31, -98, -81),
    ("South China Sea", 0, 23, 105, 121),
    ("Arctic Ocean", 66, 90, -180, 180),
    ("Southern Ocean", -90, -60, -180, 180),
    ("Indian Ocean", -60, 30, 20, 120),
    ("Atlantic Ocean", 20, 66, -100, 20),
    ("Atlantic Ocean", 8, 20, -85, 20),
    ("Atlantic Ocean", -60, 8, -70, 20),
    ("Pacific Ocean", -60, 66, -180, 180),
]


def water_place(lat, lon):
    for name, south, north, west, east in WATER_AREAS:
        if south <= lat <= north and west <= lon <= east:
            return {"name": name, "area": "Open water", "label": name, "source": "map"}
    return {"name": "Open water", "area": "", "label": "Open water", "source": "map"}


def nominatim_detail(map_zoom):
    """How detailed the name is: a city at world view, a street when zoomed right in."""
    if map_zoom is None or map_zoom < 6:
        return 10   # city or district
    if map_zoom < 10:
        return 12   # town or village
    if map_zoom < 13:
        return 14   # neighbourhood
    return 16       # street


def clean_place_name(name):
    # Indian wards come back as "Ward 123 Hydernagar"
    return re.sub(r"^ward\s*(no\.?\s*)?\d+\s*[-:,]?\s*", "", str(name or "").strip(), flags=re.I).strip()


def unique(values):
    seen, out = set(), []
    for value in values:
        if value and value.lower() not in seen:
            seen.add(value.lower())
            out.append(value)
    return out


def nominatim_get(params, url=NOMINATIM_REVERSE_URL):
    global _nominatim_last
    with _nominatim_lock:  # at most one request a second
        wait = 1.0 - (time.monotonic() - _nominatim_last)
        if wait > 0:
            time.sleep(wait)
        _nominatim_last = time.monotonic()
    response = requests.get(url, params=params, headers=NOMINATIM_HEADERS,
                            timeout=NOMINATIM_TIMEOUT)
    response.raise_for_status()
    return response.json()


def place_from_nominatim(data, detail):
    """Nominatim answer -> {name, area, label}. None when the spot has no address (open water)."""
    if not isinstance(data, dict) or data.get("error"):
        return None
    address = data.get("address") or {}

    def first(*keys):
        for key in keys:
            value = clean_place_name(address.get(key))
            if value:
                return value
        return None

    road = first("road", "pedestrian") if detail >= 16 else None
    neighbourhood = first("suburb", "neighbourhood", "quarter", "borough", "city_district") if detail >= 14 else None
    locality = first("city", "town", "village", "municipality", "hamlet")
    district = first("county", "state_district", "district")
    region = first("state", "province", "region", "territory")
    country = address.get("country")
    code = (address.get("country_code") or "").upper()

    levels = [road, neighbourhood, locality, district, region]
    level = next((i for i, value in enumerate(levels) if value), None)
    if level is None:
        name = clean_place_name(data.get("name")) or country
        if not name:
            return None
        return {"name": name, "area": country if name != country else "", "label": name, "source": "OpenStreetMap"}

    name = levels[level]
    town = (locality or district) if level < 2 else None   # streets and neighbourhoods also name their town
    area = unique([town, region if region != name else None, country])
    label = ", ".join(unique([name, town, code or country]))
    place = {"name": name, "area": ", ".join(area), "label": label, "source": "OpenStreetMap"}

    # the Wikipedia article about the place, when OpenStreetMap knows it (used for "About")
    tags = data.get("extratags") or {}
    if isinstance(tags, dict):
        if isinstance(tags.get("wikipedia"), str):
            place["wikipedia"] = tags["wikipedia"][:200]
        if isinstance(tags.get("wikidata"), str) and re.fullmatch(r"Q\d+", tags["wikidata"]):
            place["wikidata"] = tags["wikidata"]
    return place


def openweather_place(lat, lon):
    """Backup lookup with the OpenWeather key. None when nothing is there."""
    if not OPENWEATHER_API_KEY:
        raise WeatherError("No OpenWeather key", kind="auth")
    results = http_get_json(OPENWEATHER_REVERSE_URL, {"lat": lat, "lon": lon, "limit": 1, "appid": OPENWEATHER_API_KEY})
    if not isinstance(results, list) or not results:
        return None
    item = results[0]
    name = (item.get("local_names") or {}).get("en") or item.get("name")
    if not name:
        return None
    code = item.get("country") or ""
    area = ", ".join(unique([item.get("state"), code]))
    return {"name": name, "area": area, "label": ", ".join(unique([name, code])), "source": "OpenWeather"}


def reverse_geocode(lat, lon, map_zoom=None):
    """Name of the place at lat/lon, or None if no service could be reached."""
    detail = nominatim_detail(map_zoom)
    cache_key = (round(lat, 3), round(lon, 3), detail)
    with _place_lock:
        if cache_key in _place_cache:
            _place_cache.move_to_end(cache_key)
            return _place_cache[cache_key]

    try:
        data = nominatim_get({"format": "jsonv2", "lat": lat, "lon": lon, "zoom": detail,
                              "addressdetails": 1, "extratags": 1, "accept-language": "en"})
        place = place_from_nominatim(data, detail) or water_place(lat, lon)
    except (requests.RequestException, ValueError) as e:
        print(f"Place lookup (Nominatim) failed: {e}")
        try:
            place = openweather_place(lat, lon) or water_place(lat, lon)
        except WeatherError:
            return None

    with _place_lock:
        _place_cache[cache_key] = place
        while len(_place_cache) > PLACE_CACHE_MAX:
            _place_cache.popitem(last=False)
    return place


def weather_with_place(params, map_zoom=None):
    """Weather for clicked coordinates, named after the place there."""
    lookup = _place_pool.submit(reverse_geocode, params["lat"], params["lon"], map_zoom)
    result = get_weather(params)
    try:
        place = lookup.result(timeout=NOMINATIM_TIMEOUT + 3)
    except Exception as e:  # the weather is still worth showing without a name
        print(f"Place lookup failed: {e}")
        place = None
    if place:
        result["place"] = place
        result["current"]["city"] = place["label"]
    return result


# =========================
# SEARCHING AIRPORTS, LANDMARKS AND OTHER SPOTS
# =========================
# The weather services only know towns and cities. "Dallas International Airport" or
# "IIT Bombay" is looked up in OpenStreetMap, and the weather fetched for that exact spot.
SPOT_WORDS = re.compile(
    r"\b((?:international |domestic )?(?:airport|aerodrome|airfield)|(?:railway |train |metro |bus )?(?:station|terminal)|"
    r"university|college|institute|campus|iit|nit|iim|school|hospital|museum|palace|fort|castle|temple|mandir|"
    r"mosque|masjid|church|cathedral|basilica|monastery|shrine|tomb|tower|bridge|dam|gate|statue|monument|memorial|"
    r"stadium|arena|mall|market|bazaar|hotel|resort|park|garden|gardens|zoo|sanctuary|beach|falls|waterfall|waterfalls|"
    r"lake|hill|hills|cave|caves|island|port|harbour|harbor|tech park|circuit|theatre|theater|studio|studios)\b", re.I)
BIG_CITY = 100_000      # people; "Hyderabad airport" means the one near the big Hyderabad
NEAR_KM = 80
MIN_IMPORTANCE = 0.2    # OpenStreetMap's 0-1 score; shops and the like are close to 0
_spot_cache = OrderedDict()


def plain_words(text):
    """The words of a name, lower case and without accents."""
    text = unicodedata.normalize("NFKD", str(text)).encode("ascii", "ignore").decode().lower()
    return set(re.findall(r"[a-z0-9]+", text))


def distance_km(lat1, lon1, lat2, lon2):
    lat1, lon1, lat2, lon2 = map(math.radians, (lat1, lon1, lat2, lon2))
    a = math.sin((lat2 - lat1) / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    return 12742 * math.asin(math.sqrt(a))


def nominatim_search(query, near=None):
    """Matches for a name, best first. near: only within about 60 km of (lat, lon)."""
    params = {"q": query, "format": "jsonv2", "limit": 10 if near else 3, "addressdetails": 1, "extratags": 1,
              "accept-language": "en"}
    if near:
        lat, lon = near
        params.update(viewbox=f"{lon - 0.6:.4f},{lat + 0.55:.4f},{lon + 0.6:.4f},{lat - 0.55:.4f}", bounded=1)
    results = nominatim_get(params, NOMINATIM_SEARCH_URL)
    return results if isinstance(results, list) else []


def big_city(name):
    """(lat, lon) of the largest city with this name, or None."""
    try:
        data = http_get_json(OPEN_METEO_GEOCODE_URL, {"name": name, "count": 10, "language": "en", "format": "json"})
    except WeatherError:
        return None
    cities = [c for c in data.get("results") or [] if (c.get("population") or 0) >= BIG_CITY]
    best = max(cities, key=lambda c: c["population"], default=None)
    return (best["latitude"], best["longitude"]) if best else None


def spot_from_result(result):
    """OpenStreetMap search result -> the same {name, area, label...} as a map click, plus lat/lon."""
    address = result.get("address") or {}
    name = result.get("name") or str(result.get("display_name") or "").split(",")[0]
    town = next((clean_place_name(address[k]) for k in ("city", "town", "village", "municipality", "county")
                 if address.get(k)), None)
    code = (address.get("country_code") or "").upper()
    spot = {
        "name": name,
        "area": ", ".join(unique([town, address.get("state"), address.get("country")])),
        "label": ", ".join(unique([name, code])),
        "source": "OpenStreetMap",
        "lat": float(result["lat"]), "lon": float(result["lon"]),
    }
    tags = result.get("extratags") or {}
    if isinstance(tags.get("wikipedia"), str):
        spot["wikipedia"] = tags["wikipedia"][:200]
    if isinstance(tags.get("wikidata"), str) and re.fullmatch(r"Q\d+", tags["wikidata"]):
        spot["wikidata"] = tags["wikidata"]
    return spot


def find_spot(query):
    """The airport, landmark or other spot a search means, or None (then it is treated as a city)."""
    key = query.lower()
    with _place_lock:
        if key in _spot_cache:
            return _spot_cache[key]
    kind = SPOT_WORDS.search(query)
    try:
        results = nominatim_search(query)
        best = results[0] if results else None
        if best and best.get("category") in ("place", "boundary") and kind:
            best = None   # a town that sounds like a landmark: Fort Worth, College Station
        elif kind:
            wanted = plain_words(query) - plain_words(kind.group(0))
            if best and (best.get("importance") or 0) < MIN_IMPORTANCE and not wanted <= plain_words(best["display_name"]):
                best = None
            # several cities can share a name: prefer the spot near the biggest one
            rest = re.sub(r"\s+", " ", query[:kind.start()] + query[kind.end():]).strip(" ,")
            city = big_city(rest) if rest else None
            if city and not (best and distance_km(*city, float(best["lat"]), float(best["lon"])) <= NEAR_KM):
                nearby = nominatim_search(kind.group(0), near=city)
                nearby = max(nearby, key=lambda r: r.get("importance") or 0, default=None)
                if nearby and (nearby.get("importance") or 0) >= MIN_IMPORTANCE:
                    best = nearby
        elif best and ((best.get("importance") or 0) < MIN_IMPORTANCE
                       or not plain_words(query) <= plain_words(best["display_name"])):
            best = None   # only a loose match: more likely a misspelled city
        spot = spot_from_result(best) if best else None
    except (requests.RequestException, ValueError, KeyError, TypeError) as e:
        print(f"Spot search (Nominatim) failed: {e}")
        return None
    with _place_lock:
        _spot_cache[key] = spot
        while len(_spot_cache) > PLACE_CACHE_MAX:
            _spot_cache.popitem(last=False)
    return spot


def weather_at_spot(spot, query):
    result = get_weather({"lat": spot["lat"], "lon": spot["lon"]})
    result["place"] = {k: v for k, v in spot.items() if k not in ("lat", "lon")}
    result["current"].update(city=spot["label"], lat=spot["lat"], lon=spot["lon"])
    if not plain_words(query) <= plain_words(spot["label"]) or not plain_words(spot["name"]) <= plain_words(query):
        result["matched_from"] = query
    return result


def search_weather(query):
    """Weather for whatever was typed: a city, an airport, a landmark... Raises WeatherError if unknown."""
    if SPOT_WORDS.search(query):
        spot = find_spot(query)
        if spot:
            return weather_at_spot(spot, query)
    try:
        return get_weather({"q": query})
    except WeatherError as e:
        spot = find_spot(query) if e.status == 404 else None
        if not spot:
            raise
        return weather_at_spot(spot, query)


# =========================
# PHOTOS AND INFO ABOUT A PLACE (Wikipedia, free, no key)
# =========================
# "Photos" are the lead pictures of Wikipedia articles about places within 10 km
# (landmarks, parks, neighbourhoods), most notable first. "About" is the start of
# the article about the place itself. Wikimedia asks apps to name themselves.
WIKI_API_URL = "https://en.wikipedia.org/w/api.php"
WIKI_SUMMARY_URL = "https://en.wikipedia.org/api/rest_v1/page/summary/"
WIKIDATA_API_URL = "https://www.wikidata.org/w/api.php"
WIKI_PAGE_URL = "https://en.wikipedia.org/wiki/"
WIKI_TIMEOUT = 8
PHOTO_RADIUS_M = 10000
MAX_PHOTOS = 8
INFO_TTL = 12 * 3600        # seconds an answer is reused
INFO_CACHE_MAX = 300
WIKI_GAP = 0.2              # seconds between requests: Wikipedia limits bursts
_info_cache = OrderedDict()
_info_lock = threading.Lock()
_wiki_lock = threading.Lock()
_wiki_last = 0.0

# pictures that are maps, flags, logos and the like rather than photos
NOT_A_PHOTO = re.compile(
    r"(^|[\s_\-(.,])(maps?|karte|carte|mapa|kaart|locator|location|flag|logo|seal|emblem|coat[\s_]of[\s_]arms|symbol|icon|"
    r"diagram|chart|plan|signature|graph|banner|highlighted|constituenc(y|ies))($|[\s_\-).,])", re.I)
PHOTO_TYPES = (".jpg", ".jpeg", ".png", ".webp")
# articles that are not about a place you can see: elections (their pictures are maps),
# timelines and events (their pictures are old paintings and maps)
NOT_A_PLACE = re.compile(
    r"^(timeline|history|list|outline|index|geography|demographics|culture|economy|politics) of\b|"
    r"\b(constituency|electoral|lok sabha|vidhan sabha|elections?|census|siege|battle|massacre|riots?|"
    r"protests?|uprising|ceremony|olympics|bombing|attacks?|treaty|fires in)\b", re.I)
# events say when they happened: "1871 revolutionary city council in France"
YEAR = re.compile(r"\b(1\d{3}|20\d{2})\b")


def wiki_get(url, params=None):
    global _wiki_last
    for attempt in range(2):
        with _wiki_lock:   # space the requests out
            wait = WIKI_GAP - (time.monotonic() - _wiki_last)
            if wait > 0:
                time.sleep(wait)
            _wiki_last = time.monotonic()
        response = requests.get(url, params=params, headers=NOMINATIM_HEADERS, timeout=WIKI_TIMEOUT)
        if response.status_code == 429 and attempt == 0:
            # too many requests: wait as asked (at most 3 s) and try once more
            try:
                delay = float(response.headers.get("Retry-After", 2))
            except ValueError:
                delay = 2
            time.sleep(min(max(delay, 1), 3))
            continue
        response.raise_for_status()
        return response.json()


def wiki_query(params):
    data = wiki_get(WIKI_API_URL, {"action": "query", "format": "json", "formatversion": 2, **params})
    return (data.get("query") or {}) if isinstance(data, dict) else {}


def wiki_page_url(title, prefix=""):
    return WIKI_PAGE_URL + quote(prefix + title.replace(" ", "_"), safe="/:")


def wiki_point(lat, lon):
    """"17.49|78.39" (not 78.38999999999999)"""
    return f"{round(lat, 5)}|{round(lon, 5)}"


def plain_text(value):
    """HTML from Wikimedia (e.g. a photographer's name with a link) -> plain text."""
    text = html.unescape(re.sub(r"<[^>]+>", " ", str(value or "")))
    return re.sub(r"\s+", " ", text).strip()


def is_photo(file_name):
    name = str(file_name or "")
    return name.lower().endswith(PHOTO_TYPES) and not NOT_A_PHOTO.search(name.rsplit(".", 1)[0])


def file_from_url(url):
    """upload.wikimedia.org/.../thumb/a/ab/Name.jpg/320px-Name.jpg?utm_source=... -> Name.jpg"""
    match = re.search(r"/(?:thumb/)?[0-9a-f]/[0-9a-f]{2}/([^/?#]+)", str(url or ""))
    return unquote(match.group(1)) if match else None


def clean_url(url):
    """Picture links without the tracking text Wikimedia adds (?utm_source=...)."""
    return str(url).split("?", 1)[0] if url else None


def short_extract(text, limit=420):
    """The first sentences of an article, up to about `limit` characters."""
    sentences = re.split(r"(?<=[.!?])\s+(?=[A-Z])", str(text or "").strip())
    out = ""
    for sentence in sentences:
        if out and len(out) + len(sentence) > limit:
            break
        out = f"{out} {sentence}".strip()
    return out


def nearby_articles(lat, lon):
    """Wikipedia articles within 10 km, nearest first, with their lead picture."""
    query = wiki_query({
        "generator": "geosearch", "ggscoord": wiki_point(lat, lon), "ggsradius": PHOTO_RADIUS_M, "ggslimit": 50,
        "prop": "pageimages|coordinates|info|description", "piprop": "thumbnail|name", "pithumbsize": 480,
        "pilimit": 50,
        "colimit": "max", "codistancefrompoint": wiki_point(lat, lon),
    })
    articles = []
    for page in query.get("pages") or []:
        title = page.get("title")
        if not title:
            continue
        dist = ((page.get("coordinates") or [{}])[0]).get("dist")
        articles.append({
            "title": title,
            "url": wiki_page_url(title),
            "dist_km": round(dist / 1000, 1) if isinstance(dist, (int, float)) else None,
            "length": page.get("length") or 0,
            "description": page.get("description") or "",
            "image": page.get("pageimage"),
            "thumb": clean_url((page.get("thumbnail") or {}).get("source")),
        })
    articles.sort(key=lambda a: a["dist_km"] if a["dist_km"] is not None else 1e9)
    return articles


def title_from_tags(wikipedia, wikidata):
    """English article title from OpenStreetMap's wikipedia ("en:Hyderabad") or wikidata tag."""
    if wikipedia and wikipedia.startswith("en:"):
        return wikipedia[3:]
    if wikidata:
        data = wiki_get(WIKIDATA_API_URL, {"action": "wbgetentities", "ids": wikidata, "props": "sitelinks",
                                           "sitefilter": "enwiki", "format": "json"})
        entity = ((data.get("entities") or {}).get(wikidata) or {}) if isinstance(data, dict) else {}
        return ((entity.get("sitelinks") or {}).get("enwiki") or {}).get("title")
    return None


def same_place(title, name):
    """'Blankenheim, North Rhine-Westphalia' and 'Nonnenbach (Ahr)' are articles about Blankenheim and Nonnenbach."""
    title, name = title.lower(), name.lower()
    return title == name or title.startswith(name + ",") or title.startswith(name + " (")


def search_title(name, lat, lon, max_km):
    """The best search match for `name` whose article is about a spot within max_km."""
    query = wiki_query({"generator": "search", "gsrsearch": name, "gsrlimit": 5, "prop": "coordinates",
                        "colimit": "max", "codistancefrompoint": wiki_point(lat, lon)})
    for page in sorted(query.get("pages") or [], key=lambda p: p.get("index", 99)):
        dist = ((page.get("coordinates") or [{}])[0]).get("dist")
        if isinstance(dist, (int, float)) and dist <= max_km * 1000:
            return page.get("title")
    return None


def article_summary(title):
    data = wiki_get(WIKI_SUMMARY_URL + quote(title.replace(" ", "_"), safe=""))
    if not isinstance(data, dict) or data.get("type") != "standard":
        return None   # disambiguation pages and the like
    extract = short_extract(data.get("extract"))
    if not extract:
        return None
    thumb = clean_url((data.get("thumbnail") or {}).get("source"))
    return {
        "title": data.get("title") or title,
        "description": data.get("description") or "",
        "extract": extract,
        "url": ((data.get("content_urls") or {}).get("desktop") or {}).get("page") or wiki_page_url(title),
        "thumb": thumb,
        "image": file_from_url((data.get("originalimage") or {}).get("source") or thumb),
    }


def photographer(artist_html):
    """Commons writes "No machine-readable author provided. Name assumed (...)" when unsure."""
    text = plain_text(artist_html)
    match = re.match(r"No machine-readable author provided\.\s*(.+?) assumed", text)
    return (match.group(1) if match else text)[:60]


def photo_credits(files):
    """Photographer and licence of each picture (they are free to show with credit)."""
    if not files:
        return {}
    query = wiki_query({"titles": "|".join("File:" + f for f in files), "prop": "imageinfo",
                        "iiprop": "extmetadata", "iiextmetadatafilter": "Artist|LicenseShortName"})
    credits = {}
    for page in query.get("pages") or []:
        meta = ((page.get("imageinfo") or [{}])[0]).get("extmetadata") or {}
        name = str(page.get("title", "")).split(":", 1)[-1]
        credits[name.replace("_", " ").lower()] = {
            "artist": photographer((meta.get("Artist") or {}).get("value")),
            "license": plain_text((meta.get("LicenseShortName") or {}).get("value"))[:30],
        }
    return credits


def load_jk_ladakh():
    """Jammu & Kashmir and Ladakh, all of it, as a ring of (lon, lat): India's border
    from the Punjab corner to the Himachal corner, closed by their southern edge."""
    with open(os.path.join(BASE_DIR, "static", "india-border.json"), encoding="utf-8") as f:
        data = json.load(f)
    border, south = data["border"], data["jk_south"]
    west, east = (min(range(len(border)), key=lambda i: math.dist(border[i], end)) for end in (south[0], south[-1]))
    return border[west:east + 1] + south[::-1]


JK_LADAKH = load_jk_ladakh()


def in_jk_ladakh(lat, lon):
    inside = False
    for (x1, y1), (x2, y2) in zip(JK_LADAKH, JK_LADAKH[1:] + JK_LADAKH[:1]):
        if (y1 > lat) != (y2 > lat) and lon < x1 + (lat - y1) * (x2 - x1) / (y2 - y1):
            inside = not inside
    return inside


def find_about(lat, lon, name, area, wikipedia, wikidata, articles):
    town = area.split(",")[0].strip() if area and area != "Open water" else ""
    if area == "Open water":
        return article_summary(name)   # seas and oceans: their article is about a far-away centre
    title = title_from_tags(wikipedia, wikidata)
    for candidate in [name, town]:
        if title or not candidate:
            continue
        title = next((a["title"] for a in articles if same_place(a["title"], candidate)), None)
    if not title and name:
        title = search_title(name, lat, lon, 25)
    if not title and town:
        title = search_title(town, lat, lon, 60)
    return article_summary(title) if title else None


def place_info(lat, lon, name="", area="", wikipedia=None, wikidata=None):
    """{"about": {...} or None, "photos": [...]} for the place at lat/lon."""
    # Wikipedia's text on J&K and Ladakh doesn't match India's official map, so only photos there
    hide_about = in_jk_ladakh(lat, lon)
    key = (round(lat, 2), round(lon, 2), name.lower(), area.lower(), hide_about)
    with _info_lock:
        hit = _info_cache.get(key)
        if hit and time.time() - hit[0] < INFO_TTL:
            _info_cache.move_to_end(key)
            return hit[1]

    nearby = _place_pool.submit(nearby_articles, lat, lon)
    try:
        articles = nearby.result(timeout=WIKI_TIMEOUT + 2)
    except Exception as e:
        print(f"Nearby photos (Wikipedia) failed: {e}")
        articles = []
    try:
        about = find_about(lat, lon, name, area, wikipedia, wikidata, articles)
    except (requests.RequestException, ValueError) as e:
        print(f"Place summary (Wikipedia) failed: {e}")
        about = None

    # the place itself first, then the most notable places around it
    photos, seen = [], set()
    candidates = sorted((a for a in articles
                         if a["thumb"] and is_photo(a["image"]) and not NOT_A_PLACE.search(a["title"])
                         and not YEAR.search(a["description"])),
                        key=lambda a: a["length"], reverse=True)
    if about and about["thumb"] and is_photo(about["image"]):
        candidates.insert(0, {"title": about["title"], "url": about["url"], "dist_km": None,
                              "image": about["image"], "thumb": about["thumb"]})
    for article in candidates:
        image_key = article["image"].replace("_", " ").lower()
        if image_key in seen or article["title"] in {p["title"] for p in photos}:
            continue
        seen.add(image_key)
        photos.append({k: article[k] for k in ("title", "url", "dist_km", "image", "thumb")})
        if len(photos) == MAX_PHOTOS:
            break

    try:
        credits = photo_credits([p["image"] for p in photos])
    except (requests.RequestException, ValueError) as e:
        print(f"Photo credits (Wikipedia) failed: {e}")
        credits = {}
    for photo in photos:
        credit = credits.get(photo["image"].replace("_", " ").lower(), {})
        photo["credit"] = credit.get("artist", "")
        photo["license"] = credit.get("license", "")
        photo["file_url"] = wiki_page_url(photo.pop("image"), "File:")

    if about:
        about = {k: about[k] for k in ("title", "description", "extract", "url")}
    result = {"about": None if hide_about else about, "photos": photos}
    if articles or about:   # don't keep an answer from a failed lookup
        with _info_lock:
            _info_cache[key] = (time.time(), result)
            while len(_info_cache) > INFO_CACHE_MAX:
                _info_cache.popitem(last=False)
    return result


def us_aqi_label(value):
    for limit, label in [(50, "Good"), (100, "Moderate"), (150, "Unhealthy for sensitive groups"),
                         (200, "Unhealthy"), (300, "Very unhealthy")]:
        if value <= limit:
            return label
    return "Hazardous"


OPENWEATHER_AQI_LABELS = {1: "Good", 2: "Fair", 3: "Moderate", 4: "Poor", 5: "Very poor"}


POLLUTANTS = [  # name shown, OpenWeather's name, Open-Meteo's name
    ("PM2.5", "pm2_5", "pm2_5"),
    ("PM10", "pm10", "pm10"),
    ("Ozone", "o3", "ozone"),
    ("NO₂", "no2", "nitrogen_dioxide"),
    ("SO₂", "so2", "sulphur_dioxide"),
    ("CO", "co", "carbon_monoxide"),
]


def pollutant_list(values, column):
    return [{"name": names[0], "value": round(values[names[column]])}
            for names in POLLUTANTS if values.get(names[column]) is not None]


def air_quality_details(lat, lon):
    """Air quality now: label, index, its scale and the pollutants in µg/m³. None if unavailable."""
    if OPENWEATHER_API_KEY:
        try:
            item = openweather_get("air_pollution", {"lat": lat, "lon": lon})["list"][0]
            aqi = item["main"]["aqi"]
            return {"label": OPENWEATHER_AQI_LABELS.get(aqi, "Unknown"), "index": aqi, "scale": "1-5",
                    "pollutants": pollutant_list(item.get("components") or {}, 1), "source": "OpenWeather"}
        except (WeatherError, KeyError, IndexError, TypeError, ValueError):
            pass
    try:
        current = http_get_json(OPEN_METEO_AIR_URL, {
            "latitude": lat, "longitude": lon,
            "current": ",".join(["us_aqi"] + [names[2] for names in POLLUTANTS])})["current"]
        aqi = round(current["us_aqi"])
        return {"label": us_aqi_label(aqi), "index": aqi, "scale": "US AQI",
                "pollutants": pollutant_list(current, 2), "source": "Open-Meteo"}
    except (WeatherError, KeyError, IndexError, TypeError, ValueError):
        return None


def get_air_quality(lat, lon):
    """Air quality summary text for the AI, or None if unavailable."""
    air = air_quality_details(lat, lon)
    if not air:
        return None
    index = f"AQI {air['index']} on a 1-5 scale" if air["scale"] == "1-5" else f"US AQI {air['index']}"
    pm25 = next((p["value"] for p in air["pollutants"] if p["name"] == "PM2.5"), None)
    return f"{air['label']} ({index}" + (f", PM2.5 {pm25} µg/m³)" if pm25 is not None else ")")


# =========================
# OTHER LARGE CITIES (the list on the main page)
# =========================
LARGE_CITIES = [  # name, country, code, lat, lon
    ("New Delhi", "India", "IN", 28.6139, 77.2090),
    ("Mumbai", "India", "IN", 19.0760, 72.8777),
    ("New York", "United States", "US", 40.7128, -74.0060),
    ("Beijing", "China", "CN", 39.9042, 116.4074),
    ("London", "United Kingdom", "GB", 51.5074, -0.1278),
    ("Tokyo", "Japan", "JP", 35.6895, 139.6917),
    ("Dubai", "United Arab Emirates", "AE", 25.2048, 55.2708),
    ("Singapore", "Singapore", "SG", 1.3521, 103.8198),
    ("Paris", "France", "FR", 48.8566, 2.3522),
    ("Sydney", "Australia", "AU", -33.8688, 151.2093),
]
CITIES_TTL = 600    # seconds the list is reused, so visits don't use up the weather quota
_cities_cache = {"time": 0.0, "cities": None}
_cities_lock = threading.Lock()


def cities_from_openweather():
    def one(city):
        data = openweather_get("weather", {"lat": city[3], "lon": city[4]})
        sun = data.get("sys", {})
        night = bool(sun.get("sunrise") and sun.get("sunset")
                     and not sun["sunrise"] <= data["dt"] < sun["sunset"])
        return data["main"]["temp"], data["weather"][0]["description"], night
    return list(_forecast_pool.map(one, LARGE_CITIES))


def cities_from_openmeteo():
    data = http_get_json(OPEN_METEO_FORECAST_URL, {
        "latitude": ",".join(str(c[3]) for c in LARGE_CITIES),
        "longitude": ",".join(str(c[4]) for c in LARGE_CITIES),
        "current": "temperature_2m,weather_code,is_day",
    })
    return [(d["current"]["temperature_2m"], wmo(d["current"]["weather_code"]), not d["current"]["is_day"])
            for d in data]


def large_cities():
    """Current weather of LARGE_CITIES, all from one source. Raises WeatherError if none answers."""
    with _cities_lock:   # visitors arriving together share one lookup
        if _cities_cache["cities"] and time.time() - _cities_cache["time"] < CITIES_TTL:
            return _cities_cache["cities"]
        readings = None
        if OPENWEATHER_API_KEY:
            try:
                readings = cities_from_openweather()
            except (WeatherError, KeyError, IndexError, TypeError) as e:
                print(f"Large cities (OpenWeather) failed: {e!r} -> using Open-Meteo")
        if readings is None:
            readings = cities_from_openmeteo()
        cities = [{"name": c[0], "country": c[1], "query": f"{c[0]},{c[2]}",
                   "temp": round(temp), "description": description, "night": night}
                  for c, (temp, description, night) in zip(LARGE_CITIES, readings)]
        _cities_cache.update(time=time.time(), cities=cities)
        return cities


# =========================
# GEMINI HELPERS
# =========================
_preferred_model = None  # last model that answered, tried first next time
FALLBACK_CODES = {404, 429, 500, 502, 503, 504}


def ai_generate(contents, config, model=None):
    """Call Gemini, falling back through GEMINI_MODELS. Returns (response, model used).

    Busy models (overloaded, rate-limited, timed out) are skipped; if every model is
    busy, the chain is tried once more after a short pause, within AI_TIME_BUDGET.
    With `model` given, only that model is used (needed mid-conversation for tool
    calls), with one retry.
    """
    global _preferred_model
    if model:
        chain = [model]
    else:
        chain = ([_preferred_model] if _preferred_model else []) + \
                [m for m in GEMINI_MODELS if m != _preferred_model]

    start = time.monotonic()
    missing = set()  # models that do not exist for this key (404): never retried
    last_error = None
    for attempt in range(2):
        if attempt and AI_RETRY_PAUSE:
            time.sleep(AI_RETRY_PAUSE)
        for name in chain:
            if name in missing:
                continue
            if last_error is not None and time.monotonic() - start > AI_TIME_BUDGET:
                raise last_error
            try:
                response = ai_client.models.generate_content(model=name, contents=contents, config=config)
                _preferred_model = name
                return response, name
            except genai_errors.APIError as e:
                if e.code not in FALLBACK_CODES:
                    raise
                print(f"GEMINI {name} unavailable ({e.code}) -> trying next")
                if e.code == 404:
                    missing.add(name)
                last_error = e
            except (httpx.TimeoutException, httpx.TransportError) as e:
                print(f"GEMINI {name} network problem ({type(e).__name__}) -> trying next")
                last_error = e
    raise last_error


def response_text(response):
    try:
        return (response.text or "").strip()
    except (ValueError, AttributeError):
        return ""


def gemini_error_message(err):
    code = getattr(err, "code", 0) or 0
    text = f"{getattr(err, 'status', '')} {getattr(err, 'message', '')}".lower()
    if code in (401, 403) or "api key" in text or "api_key" in text:
        return "Google rejected the Gemini API key. Check GEMINI_API_KEY in the .env file."
    if code == 429:
        return "The Gemini free quota is used up for the moment. Please wait a minute and try again."
    if code == 404:
        return (f"None of the Gemini models ({', '.join(GEMINI_MODELS)}) are available for this key. "
                "Set GEMINI_MODEL in .env to a model listed in Google AI Studio.")
    if code >= 500:
        return "Gemini is overloaded right now. Please try again in a moment."
    return "The AI could not answer that request. Please rephrase and try again."


CITY_FIX_PROMPT = (
    "You fix place names for a weather API. The user gives a place name that may be "
    "a nickname, old name, abbreviation, airport code or misspelling (for example 'Vizag', "
    "'Bombay', 'Hydrabad', 'NYC', 'DFW'). For a city, reply with ONLY the official English "
    "city name and its ISO 3166 country code, like 'Visakhapatnam, IN'. For an airport, "
    "station, landmark or other spot, reply with ONLY its official English name, like "
    "'Dallas Fort Worth International Airport'. If it is not a real place, reply NONE."
)


def ai_correct_city(city):
    """Ask the AI for the official name of a city the weather service could not find."""
    if not ai_client:
        return None
    try:
        response, _ = ai_generate(city, types.GenerateContentConfig(
            system_instruction=CITY_FIX_PROMPT, temperature=0, max_output_tokens=1024))
    except Exception as e:
        print("CITY FIX ERROR:", repr(e))
        return None

    lines = response_text(response).splitlines()
    answer = lines[0].strip().strip("\"'.` ") if lines else ""
    if not answer or answer.upper().startswith("NONE") or len(answer) > 80:
        return None
    answer = normalize_city(answer)
    if answer.lower() == normalize_city(city).lower():
        return None
    return answer


# =========================
# HOME
# =========================
@app.route("/")
def home():
    return render_template("index.html")


@app.route("/map")
def world_map():
    # everything is on the main page now; old links to the World Map page still work
    query = request.query_string.decode("ascii", "ignore")
    return redirect("/?" + query if query else "/")


# =========================
# WEATHER ROUTE
# =========================
@app.route("/weather", methods=["POST"])
def weather():
    data = request.get_json(silent=True) or {}
    city = normalize_city(str(data.get("city") or ""))

    if city:
        params = {"q": city}
    elif data.get("lat") is not None and data.get("lon") is not None:
        coords = parse_coordinates(data.get("lat"), data.get("lon"))
        if not coords:
            return jsonify({"error": "Invalid coordinates."}), 400
        params = {"lat": coords[0], "lon": coords[1]}
    else:
        return jsonify({"error": "Enter a city name or click on the map."}), 400

    # The map's zoom decides how detailed a clicked place's name is
    try:
        map_zoom = float(data.get("zoom"))
        map_zoom = map_zoom if math.isfinite(map_zoom) else None
    except (TypeError, ValueError):
        map_zoom = None

    try:
        if city:
            return jsonify(search_weather(city))
        return jsonify(weather_with_place(params, map_zoom))
    except WeatherError as e:
        error = e

    # City not found: let the AI fix nicknames and typos ("Hydrabad" -> "Hyderabad, IN")
    if city and error.status == 404:
        corrected = ai_correct_city(city)
        if corrected:
            try:
                result = search_weather(corrected)
                result["matched_from"] = city
                return jsonify(result)
            except WeatherError:
                pass

    return jsonify({"error": error.message}), error.status


# =========================
# PLACE PHOTOS AND INFO ROUTE
# =========================
@app.route("/place-info")
def place_info_route():
    coords = parse_coordinates(request.args.get("lat"), request.args.get("lon"))
    if not coords:
        return jsonify({"error": "Invalid coordinates."}), 400
    name = str(request.args.get("name") or "").strip()[:100]
    area = str(request.args.get("area") or "").strip()[:200]
    wikipedia = str(request.args.get("wikipedia") or "").strip()[:200] or None
    wikidata = str(request.args.get("wikidata") or "").strip()
    wikidata = wikidata if re.fullmatch(r"Q\d{1,12}", wikidata) else None
    return jsonify(place_info(coords[0], coords[1], name, area, wikipedia, wikidata))


# =========================
# AIR QUALITY AND LARGE CITIES ROUTES
# =========================
@app.route("/air-quality")
def air_quality_route():
    coords = parse_coordinates(request.args.get("lat"), request.args.get("lon"))
    if not coords:
        return jsonify({"error": "Invalid coordinates."}), 400
    air = air_quality_details(*coords)
    if not air:
        return jsonify({"error": "Air quality is not available right now."}), 502
    return jsonify(air)


@app.route("/cities")
def cities_route():
    try:
        return jsonify({"cities": large_cities()})
    except WeatherError as e:
        return jsonify({"error": e.message}), e.status


# =========================
# GEMINI AI CHAT ROUTE
# =========================
SYSTEM_PROMPT = """You are "Weather Buddy", a friendly weather and travel planning assistant inside a weather app.

You help with anything that depends on the weather:
- what the weather is like now and over the next few days, including the best and worst times of day
- what clothes and footwear to wear
- what to pack and which kind of luggage or bags suit the conditions (e.g. waterproof covers, backpack vs suitcase)
- which mode of transport suits the conditions (walking, two-wheeler, auto/cab, car, bus, train, flight, ferry) and what to watch out for
- the best days and times for travel, sightseeing and outdoor plans
- weather-related health and safety (heat, rain, storms, cold, wind, poor air quality)

Rules:
1. Use ONLY the live weather data provided below and from the get_weather tool. Never invent temperatures, dates or conditions. The forecast only covers the days listed; if asked about a later day, say so.
2. Name the place and the specific days or times you mean, and quote the key numbers (temperature range, rain chance, wind).
3. If the user mentions another place: a city, airport, station or landmark (e.g. where they travel from or to, or a place to compare), call the get_weather tool for it and use both places in your answer. Do not call it for the selected location; its data is already provided.
4. You do not have live schedules, prices, traffic or road conditions. Base transport advice on the weather and on what the user tells you, and briefly suggest checking schedules or alerts when it matters.
5. Format: start with a one-line summary. Then use short sections with bold labels such as **Weather:**, **Clothes:**, **Luggage:**, **Transport:**, **Best time:** and **Tips:**, including only the sections the question needs, each with 1 to 4 bullet points starting with "- ". Keep the whole answer under 220 words. No tables and no # headings.
6. For a simple question, give a short direct answer without sections.
7. If the question has nothing to do with weather, travel, clothing, packing, transport or outdoor plans, reply exactly: "I can only help with weather and travel planning questions."
"""

WEATHER_FUNCTION = types.FunctionDeclaration(
    name="get_weather",
    description=(
        "Get current weather, air quality and the 7-day forecast for another place, "
        "such as the city, airport or landmark the user is travelling from or to."
    ),
    parameters=types.Schema(
        type="OBJECT",
        properties={
            "city": types.Schema(
                type="STRING",
                description="City with country code, e.g. 'Hyderabad, IN', or the official name of an "
                            "airport, station or landmark, e.g. 'Dallas Fort Worth International Airport'",
            )
        },
        required=["city"],
    ),
)


def build_weather_context(weather_data, air=None, label="Selected location"):
    current = weather_data["current"]

    now = (f"Now: {current['temp']}°C (feels like {current['feels_like']}°C), "
           f"{current['description']}, humidity {current['humidity']}%, wind {current['wind']} m/s")
    if current.get("gust") is not None:
        now += f" (gusts {current['gust']} m/s)"
    if current.get("clouds") is not None:
        now += f", cloud cover {current['clouds']}%"
    if current.get("visibility_km") is not None:
        now += f", visibility {current['visibility_km']} km"

    lines = [
        f"{label}: {current['city']} (lat {current['lat']:.2f}, lon {current['lon']:.2f})",
        f"Local date and time there: {current['local_date']} {current['local_time']}",
        now,
    ]
    if current.get("sunrise") and current.get("sunset"):
        lines.append(f"Sunrise {current['sunrise']}, sunset {current['sunset']} (local time)")
    if air:
        lines.append(f"Air quality: {air}")

    lines.append("Forecast by local date (the first day may only cover the rest of today):")
    for day in weather_data["daily"]:
        summary = (f"- {day['weekday']} {day['date']}: {day['min']} to {day['max']}°C, "
                   f"{day['description']}, rain chance {day['rain']}%, "
                   f"precipitation {day['precip_mm']} mm, humidity {day['humidity']}%, "
                   f"max wind {day['wind_max']} m/s")
        if day.get("gust_max") is not None:
            summary += f" (gusts {day['gust_max']} m/s)"
        lines.append(summary)
        if day.get("parts"):
            lines.append("    " + "; ".join(
                f"{p['name']} {p['temp']}°C {p['description']} ({p['rain']}% rain)" for p in day["parts"]
            ))
    return "\n".join(lines)


def run_weather_tool(city):
    city = str(city or "").strip()
    if not city:
        return "Error: no city name was given."
    try:
        weather_data = search_weather(normalize_city(city))
    except WeatherError as e:
        return f"Error looking up '{city}': {e.message} Try the official city name."

    current = weather_data["current"]
    air = get_air_quality(current["lat"], current["lon"])
    return build_weather_context(weather_data, air, label="Looked-up location")


def ask_assistant(system_text, history, message):
    """Run the chat, letting the AI look up extra cities with the get_weather tool."""
    contents = [
        types.Content(role="model" if h["role"] == "assistant" else "user", parts=[types.Part(text=h["content"])])
        for h in history
    ]
    contents.append(types.Content(role="user", parts=[types.Part(text=message)]))

    base = {
        "system_instruction": system_text,
        "temperature": 0.5,
        "max_output_tokens": 4096,
        "tools": [types.Tool(function_declarations=[WEATHER_FUNCTION])],
        "automatic_function_calling": types.AutomaticFunctionCallingConfig(disable=True),
    }
    config = types.GenerateContentConfig(**base)

    model = None
    lookups = 0
    for _ in range(MAX_TOOL_ROUNDS):
        response, model = ai_generate(contents, config, model)
        calls = response.function_calls or []
        if not calls:
            return response_text(response)

        # Keep the model's turn as-is (it carries Gemini's thought signatures).
        contents.append(response.candidates[0].content)
        parts = []
        for call in calls:
            if call.name != "get_weather":
                result = "Error: unknown tool."
            elif lookups >= MAX_CITY_LOOKUPS:
                result = "Error: lookup limit reached. Answer with the data you already have."
            else:
                lookups += 1
                result = run_weather_tool((call.args or {}).get("city"))
            parts.append(types.Part.from_function_response(name=call.name, response={"result": result}, id=call.id))
        contents.append(types.Content(role="user", parts=parts))

    # Out of tool rounds: answer with what we have, no more lookups.
    final_config = types.GenerateContentConfig(
        **base,
        tool_config=types.ToolConfig(function_calling_config=types.FunctionCallingConfig(mode="NONE")),
    )
    response, _ = ai_generate(contents, final_config, model)
    return response_text(response)


def clean_history(raw):
    history = []
    if isinstance(raw, list):
        for item in raw[-MAX_HISTORY:]:
            if isinstance(item, dict) and item.get("role") in ("user", "assistant"):
                content = str(item.get("content") or "").strip()[:MAX_MESSAGE_CHARS]
                if content:
                    history.append({"role": item["role"], "content": content})
    return history


@app.route("/chat", methods=["POST"])
def chat():
    data = request.get_json(silent=True) or {}
    message = str(data.get("message") or "").strip()[:MAX_MESSAGE_CHARS]

    if not message:
        return jsonify({"reply": "Please type a question."})

    location = data.get("location") or {}
    coords = parse_coordinates(location.get("lat"), location.get("lon"))
    if not coords:
        return jsonify({"reply": "Please search for a city or click on the map first."})

    if not ai_client:
        return jsonify({
            "reply": "The AI chat is not set up yet. Add GEMINI_API_KEY to the .env "
                     "file and restart the app."
        })

    # Fetch live weather for the place currently shown on the page
    try:
        weather_data = get_weather({"lat": coords[0], "lon": coords[1]})
    except WeatherError as e:
        return jsonify({"reply": e.message})

    # A coordinate lookup can return no name or a nearby suburb's name, so call
    # the place what the user sees on the page (e.g. "Visakhapatnam, IN").
    shown_name = " ".join(str(location.get("name") or "").split())[:100]
    if shown_name:
        weather_data["current"]["city"] = shown_name

    air = get_air_quality(coords[0], coords[1])
    system_text = (SYSTEM_PROMPT + "\n\nLive weather data for the location selected in the app:\n"
                   + build_weather_context(weather_data, air))

    try:
        reply = ask_assistant(system_text, clean_history(data.get("history")), message)
        if not reply:
            raise ValueError("Empty response from Gemini")
        return jsonify({"reply": reply, "ok": True})
    except genai_errors.APIError as e:
        print("GEMINI ERROR:", getattr(e, "code", ""), getattr(e, "status", ""), getattr(e, "message", ""))
        reply = gemini_error_message(e)
    except Exception as e:
        print("FULL GEMINI ERROR:", repr(e))
        reply = "AI service temporarily unavailable. Please try again."

    return jsonify({"reply": reply})


# =========================
# RUN
# =========================
if __name__ == "__main__":
    if not OPENWEATHER_API_KEY:
        print("NOTE: OPENWEATHER_API_KEY is not set - using Open-Meteo (free, no key) for weather.")
    if not GEMINI_API_KEY:
        print("WARNING: GEMINI_API_KEY is not set in .env - the AI chat will not work.")
    app.run(debug=True)
