import math
import os
import re
import threading
import time
from collections import Counter, OrderedDict
from datetime import datetime, timezone

import httpx
import requests
from dotenv import load_dotenv
from flask import Flask, Response, abort, jsonify, render_template, request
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

REQUEST_TIMEOUT = 10  # seconds, weather requests
AI_TIMEOUT_MS = 20_000  # per Gemini request
AI_TIME_BUDGET = 45     # seconds for all model attempts of one AI call
AI_RETRY_PAUSE = 1.5    # seconds to wait before a second pass when every model was busy
FORECAST_DAYS = 5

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


def http_get_json(url, params):
    try:
        response = requests.get(url, params=params, timeout=REQUEST_TIMEOUT)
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


def build_report(name, country, lat, lon, offset, now, entries, source):
    """Turn provider data into the app's format.

    now: temp, feels_like, humidity, wind, gust, clouds, visibility_m, description, dt, sunrise, sunset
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
    for date, values in list(days.items())[:FORECAST_DAYS]:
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
            "clouds": now.get("clouds"),
            "visibility_km": round(now["visibility_m"] / 1000, 1) if now.get("visibility_m") is not None else None,
            "description": now["description"],
            "sunrise": clock(now.get("sunrise")),
            "sunset": clock(now.get("sunset")),
            "local_date": local_now.strftime("%A, %Y-%m-%d"),
            "local_time": local_now.strftime("%H:%M"),
        },
        "daily": daily,
        "source": source,
    }


# =========================
# OPENWEATHER (uses your API key)
# =========================
def openweather_get(endpoint, params):
    try:
        response = requests.get(
            f"{OPENWEATHER_URL}/{endpoint}",
            params={**params, "units": "metric", "appid": OPENWEATHER_API_KEY},
            timeout=REQUEST_TIMEOUT,
        )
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


def openweather_weather(params):
    current = openweather_get("weather", params)
    lat = current["coord"]["lat"]
    lon = current["coord"]["lon"]

    # Ask for the forecast by the resolved coordinates so both calls
    # describe exactly the same place.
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
    now = {
        "temp": current["main"]["temp"],
        "feels_like": current["main"]["feels_like"],
        "humidity": current["main"]["humidity"],
        "wind": wind_now.get("speed", 0),
        "gust": wind_now.get("gust"),
        "clouds": current.get("clouds", {}).get("all"),
        "visibility_m": current.get("visibility"),
        "description": current["weather"][0]["description"],
        "dt": current["dt"],
        "sunrise": sys_info.get("sunrise"),
        "sunset": sys_info.get("sunset"),
    }
    return build_report(current.get("name"), sys_info.get("country"), lat, lon,
                        current.get("timezone", offset), now, entries, "OpenWeather")


# =========================
# OPEN-METEO (free, no API key) - used when OpenWeather is unavailable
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


def openmeteo_weather(params):
    if "q" in params:
        lat, lon, name, country = openmeteo_geocode(params["q"])
    else:
        lat, lon, name, country = params["lat"], params["lon"], None, None

    data = http_get_json(OPEN_METEO_FORECAST_URL, {
        "latitude": lat,
        "longitude": lon,
        "timezone": "auto",
        "forecast_days": FORECAST_DAYS + 1,
        "wind_speed_unit": "ms",
        "timeformat": "unixtime",
        "current": "temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,"
                   "cloud_cover,wind_speed_10m,wind_gusts_10m,visibility",
        "hourly": "temperature_2m,relative_humidity_2m,precipitation_probability,precipitation,"
                  "weather_code,wind_speed_10m,wind_gusts_10m",
        "daily": "sunrise,sunset",
    })
    offset = data.get("utc_offset_seconds", 0)
    cur = data["current"]
    hourly = data["hourly"]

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

    daily = data.get("daily", {})
    now = {
        "temp": cur["temperature_2m"],
        "feels_like": cur["apparent_temperature"],
        "humidity": cur["relative_humidity_2m"],
        "wind": cur.get("wind_speed_10m") or 0,
        "gust": cur.get("wind_gusts_10m"),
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


def us_aqi_label(value):
    for limit, label in [(50, "Good"), (100, "Moderate"), (150, "Unhealthy for sensitive groups"),
                         (200, "Unhealthy"), (300, "Very unhealthy")]:
        if value <= limit:
            return label
    return "Hazardous"


OPENWEATHER_AQI_LABELS = {1: "Good", 2: "Fair", 3: "Moderate", 4: "Poor", 5: "Very poor"}


def get_air_quality(lat, lon):
    """Air quality summary text, or None if unavailable."""
    if OPENWEATHER_API_KEY:
        try:
            item = openweather_get("air_pollution", {"lat": lat, "lon": lon})["list"][0]
            aqi = item["main"]["aqi"]
            pm25 = item.get("components", {}).get("pm2_5")
            summary = f"{OPENWEATHER_AQI_LABELS.get(aqi, 'Unknown')} (AQI {aqi} on a 1-5 scale"
            summary += f", PM2.5 {round(pm25)} µg/m³)" if pm25 is not None else ")"
            return summary
        except (WeatherError, KeyError, IndexError, TypeError, ValueError):
            pass
    try:
        current = http_get_json(OPEN_METEO_AIR_URL, {"latitude": lat, "longitude": lon,
                                                      "current": "us_aqi,pm2_5"})["current"]
        aqi = current["us_aqi"]
        summary = f"{us_aqi_label(aqi)} (US AQI {round(aqi)}"
        summary += f", PM2.5 {round(current['pm2_5'])} µg/m³)" if current.get("pm2_5") is not None else ")"
        return summary
    except (WeatherError, KeyError, IndexError, TypeError, ValueError):
        return None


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
    "a nickname, old name, abbreviation or misspelling (for example 'Vizag', 'Bombay', "
    "'Hydrabad', 'NYC'). Reply with ONLY the official English city name and its ISO "
    "3166 country code, like 'Visakhapatnam, IN'. If it is not a real place, reply NONE."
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
    # Weather map layers need the OpenWeather key (kept on the server, see /tiles)
    return render_template("index.html", map_layers=bool(OPENWEATHER_API_KEY))


# =========================
# GLOBAL MAP: WEATHER LAYERS (OpenWeather tiles, proxied so the key stays secret)
# =========================
MAP_LAYERS = {"temp": "temp_new", "rain": "precipitation_new", "clouds": "clouds_new", "wind": "wind_new"}
TILE_TTL = 600          # seconds a tile is reused
TILE_CACHE_MAX = 800    # tiles kept in memory
_tile_cache = OrderedDict()
_tile_lock = threading.Lock()


@app.route("/tiles/<layer>/<int:z>/<int:x>/<int:y>.png")
def weather_tile(layer, z, x, y):
    if layer not in MAP_LAYERS or not 0 <= z <= 18 or not (0 <= x < 2 ** z and 0 <= y < 2 ** z):
        abort(404)
    if not OPENWEATHER_API_KEY:
        abort(404)

    cache_key = (layer, z, x, y)
    now = time.monotonic()
    with _tile_lock:
        hit = _tile_cache.get(cache_key)
        if hit and now - hit[0] < TILE_TTL:
            _tile_cache.move_to_end(cache_key)
            return Response(hit[1], mimetype="image/png", headers={"Cache-Control": f"public, max-age={TILE_TTL}"})

    try:
        r = requests.get(f"https://tile.openweathermap.org/map/{MAP_LAYERS[layer]}/{z}/{x}/{y}.png",
                         params={"appid": OPENWEATHER_API_KEY}, timeout=REQUEST_TIMEOUT)
    except requests.RequestException:
        abort(502)
    if r.status_code != 200 or not r.content.startswith(b"\x89PNG"):
        abort(r.status_code if r.status_code in (401, 404, 429) else 502)

    with _tile_lock:
        _tile_cache[cache_key] = (now, r.content)
        _tile_cache.move_to_end(cache_key)
        while len(_tile_cache) > TILE_CACHE_MAX:
            _tile_cache.popitem(last=False)
    return Response(r.content, mimetype="image/png", headers={"Cache-Control": f"public, max-age={TILE_TTL}"})


# =========================
# GLOBAL MAP: LIVE TEMPERATURES IN WORLD CITIES (Open-Meteo, one request for all)
# =========================
WORLD_CITIES = [
    ("New York", "US", 40.71, -74.01), ("Los Angeles", "US", 34.05, -118.24), ("Chicago", "US", 41.88, -87.63),
    ("Mexico City", "MX", 19.43, -99.13), ("Toronto", "CA", 43.65, -79.38), ("Vancouver", "CA", 49.28, -123.12),
    ("Anchorage", "US", 61.22, -149.90), ("Honolulu", "US", 21.31, -157.86), ("Bogotá", "CO", 4.71, -74.07),
    ("Lima", "PE", -12.05, -77.04), ("São Paulo", "BR", -23.55, -46.63), ("Buenos Aires", "AR", -34.60, -58.38),
    ("Reykjavik", "IS", 64.15, -21.94), ("London", "GB", 51.51, -0.13), ("Paris", "FR", 48.86, 2.35),
    ("Madrid", "ES", 40.42, -3.70), ("Berlin", "DE", 52.52, 13.40), ("Rome", "IT", 41.90, 12.50),
    ("Moscow", "RU", 55.76, 37.62), ("Istanbul", "TR", 41.01, 28.98), ("Cairo", "EG", 30.04, 31.24),
    ("Lagos", "NG", 6.52, 3.38), ("Nairobi", "KE", -1.29, 36.82), ("Johannesburg", "ZA", -26.20, 28.05),
    ("Dubai", "AE", 25.20, 55.27), ("Riyadh", "SA", 24.71, 46.68), ("Tehran", "IR", 35.69, 51.39),
    ("Karachi", "PK", 24.86, 67.01), ("Delhi", "IN", 28.61, 77.21), ("Mumbai", "IN", 19.08, 72.88),
    ("Bengaluru", "IN", 12.97, 77.59), ("Kolkata", "IN", 22.57, 88.36), ("Chennai", "IN", 13.08, 80.27),
    ("Hyderabad", "IN", 17.39, 78.49), ("Visakhapatnam", "IN", 17.69, 83.22), ("Dhaka", "BD", 23.81, 90.41),
    ("Bangkok", "TH", 13.76, 100.50), ("Singapore", "SG", 1.35, 103.82), ("Jakarta", "ID", -6.21, 106.85),
    ("Beijing", "CN", 39.90, 116.41), ("Shanghai", "CN", 31.23, 121.47), ("Seoul", "KR", 37.57, 126.98),
    ("Tokyo", "JP", 35.68, 139.69), ("Manila", "PH", 14.60, 120.98), ("Sydney", "AU", -33.87, 151.21),
    ("Perth", "AU", -31.95, 115.86), ("Auckland", "NZ", -36.85, 174.76),
]
WORLD_TTL = 900  # seconds
_world_cache = {"time": 0.0, "data": None}
_world_lock = threading.Lock()


@app.route("/world")
def world():
    with _world_lock:
        if _world_cache["data"] and time.monotonic() - _world_cache["time"] < WORLD_TTL:
            return jsonify(_world_cache["data"])

    try:
        results = http_get_json(OPEN_METEO_FORECAST_URL, {
            "latitude": ",".join(str(c[2]) for c in WORLD_CITIES),
            "longitude": ",".join(str(c[3]) for c in WORLD_CITIES),
            "current": "temperature_2m,weather_code,wind_speed_10m,is_day",
            "wind_speed_unit": "ms",
        })
    except WeatherError as e:
        return jsonify({"error": e.message}), e.status
    if isinstance(results, dict):  # a single location comes back as one object
        results = [results]

    cities = []
    for (name, country, lat, lon), item in zip(WORLD_CITIES, results):
        current = item.get("current") or {}
        if current.get("temperature_2m") is None:
            continue
        cities.append({
            "name": name,
            "country": country,
            "lat": lat,
            "lon": lon,
            "temp": round(current["temperature_2m"]),
            "code": current.get("weather_code"),
            "description": wmo(current.get("weather_code")),
            "wind": round(current.get("wind_speed_10m") or 0, 1),
            "is_day": bool(current.get("is_day", 1)),
        })

    data = {"cities": cities, "source": "Open-Meteo"}
    with _world_lock:
        _world_cache.update(time=time.monotonic(), data=data)
    return jsonify(data)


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

    try:
        return jsonify(get_weather(params))
    except WeatherError as e:
        error = e

    # City not found: let the AI fix nicknames and typos ("Hydrabad" -> "Hyderabad, IN")
    if city and error.status == 404:
        corrected = ai_correct_city(city)
        if corrected:
            try:
                result = get_weather({"q": corrected})
                result["matched_from"] = city
                return jsonify(result)
            except WeatherError:
                pass

    return jsonify({"error": error.message}), error.status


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
3. If the user mentions another city (e.g. where they travel from or to, or a place to compare), call the get_weather tool for it and use both places in your answer. Do not call it for the selected location; its data is already provided.
4. You do not have live schedules, prices, traffic or road conditions. Base transport advice on the weather and on what the user tells you, and briefly suggest checking schedules or alerts when it matters.
5. Format: start with a one-line summary. Then use short sections with bold labels such as **Weather:**, **Clothes:**, **Luggage:**, **Transport:**, **Best time:** and **Tips:**, including only the sections the question needs, each with 1 to 4 bullet points starting with "- ". Keep the whole answer under 220 words. No tables and no # headings.
6. For a simple question, give a short direct answer without sections.
7. If the question has nothing to do with weather, travel, clothing, packing, transport or outdoor plans, reply exactly: "I can only help with weather and travel planning questions."
"""

WEATHER_FUNCTION = types.FunctionDeclaration(
    name="get_weather",
    description=(
        "Get current weather, air quality and the 5-day forecast for another city, "
        "such as the place the user is travelling from or to."
    ),
    parameters=types.Schema(
        type="OBJECT",
        properties={
            "city": types.Schema(
                type="STRING",
                description="Official city name, optionally with country code, e.g. 'Hyderabad, IN'",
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
        weather_data = get_weather({"q": normalize_city(city)})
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
