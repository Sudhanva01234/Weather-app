import math
import os
from collections import Counter
from datetime import datetime, timezone

import groq
import requests
from dotenv import load_dotenv
from flask import Flask, jsonify, render_template, request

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
GROQ_API_KEY = read_key("GROQ_API_KEY")
# llama-3.1-8b-instant was shut down by Groq on 2026-08-16; this is Groq's replacement.
GROQ_MODEL = os.getenv("GROQ_MODEL", "").strip() or "openai/gpt-oss-20b"

OPENWEATHER_URL = "https://api.openweathermap.org/data/2.5"
REQUEST_TIMEOUT = 10  # seconds
FORECAST_DAYS = 5  # OpenWeather's free forecast API covers 5 days

groq_client = groq.Groq(api_key=GROQ_API_KEY, timeout=30) if GROQ_API_KEY else None

app = Flask(__name__)


# =========================
# OPENWEATHER HELPERS
# =========================
class WeatherError(Exception):
    def __init__(self, message, status=502):
        super().__init__(message)
        self.message = message
        self.status = status


def openweather_get(endpoint, params):
    if not OPENWEATHER_API_KEY:
        raise WeatherError(
            "OpenWeather API key is missing. Add OPENWEATHER_API_KEY to the .env "
            "file and restart the app.",
            500,
        )

    try:
        response = requests.get(
            f"{OPENWEATHER_URL}/{endpoint}",
            params={**params, "units": "metric", "appid": OPENWEATHER_API_KEY},
            timeout=REQUEST_TIMEOUT,
        )
    except requests.RequestException:
        raise WeatherError(
            "Could not reach the weather service. Check your internet connection."
        )

    if response.status_code == 200:
        return response.json()
    if response.status_code == 401:
        raise WeatherError(
            "OpenWeather rejected the API key. Check OPENWEATHER_API_KEY in .env "
            "(a new key can take up to 2 hours to start working)."
        )
    if response.status_code == 404:
        raise WeatherError("Location not found. Check the spelling and try again.", 404)
    if response.status_code == 429:
        raise WeatherError("Too many weather requests. Wait a minute and try again.", 429)
    raise WeatherError(f"Weather service error ({response.status_code}). Try again later.")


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


def local_time(unix_seconds, offset_seconds):
    """Convert a UTC timestamp to the location's local wall-clock time."""
    return datetime.fromtimestamp(unix_seconds + offset_seconds, tz=timezone.utc)


def get_weather(params):
    """Fetch current weather and a daily forecast for a city or coordinates."""
    current = openweather_get("weather", params)
    lat = current["coord"]["lat"]
    lon = current["coord"]["lon"]

    # Ask for the forecast by the resolved coordinates so both calls
    # describe exactly the same place.
    forecast = openweather_get("forecast", {"lat": lat, "lon": lon})

    # Group 3-hourly entries by the location's local date (not UTC).
    offset = forecast.get("city", {}).get("timezone", current.get("timezone", 0))
    days = {}
    for entry in forecast["list"]:
        date = local_time(entry["dt"], offset).date()
        day = days.setdefault(date, {"temps": [], "rain": [], "conditions": []})
        day["temps"].append(entry["main"]["temp"])
        day["rain"].append(entry.get("pop", 0))
        day["conditions"].append(entry["weather"][0]["description"])

    daily = []
    for date, values in list(days.items())[:FORECAST_DAYS]:
        daily.append({
            "date": date.isoformat(),
            "weekday": date.strftime("%a"),
            "min": round(min(values["temps"])),
            "max": round(max(values["temps"])),
            "rain": round(max(values["rain"]) * 100),
            "description": Counter(values["conditions"]).most_common(1)[0][0],
        })

    # Clicking the ocean or a remote spot returns no place name.
    name = current.get("name") or f"{lat:.2f}, {lon:.2f}"
    country = current.get("sys", {}).get("country")
    if current.get("name") and country:
        name = f"{name}, {country}"

    local_now = local_time(current["dt"], current.get("timezone", 0))

    return {
        "current": {
            "city": name,
            "lat": lat,
            "lon": lon,
            "temp": round(current["main"]["temp"]),
            "feels_like": round(current["main"]["feels_like"]),
            "humidity": current["main"]["humidity"],
            "wind": round(current["wind"]["speed"], 1),
            "description": current["weather"][0]["description"],
            "local_date": local_now.strftime("%A, %Y-%m-%d"),
            "local_time": local_now.strftime("%H:%M"),
        },
        "daily": daily,
    }


# =========================
# HOME
# =========================
@app.route("/")
def home():
    return render_template("index.html")


# =========================
# WEATHER ROUTE
# =========================
@app.route("/weather", methods=["POST"])
def weather():
    data = request.get_json(silent=True) or {}
    city = str(data.get("city") or "").strip()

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
        return jsonify({"error": e.message}), e.status


# =========================
# GROQ AI CHAT ROUTE
# =========================
ALLOWED_KEYWORDS = [
    "weather", "temperature", "temp", "degree", "rain", "drizzle", "shower",
    "humid", "wind", "breeze", "forecast", "climate", "hot", "warm", "cold",
    "cool", "chilly", "freez", "storm", "thunder", "snow", "heat", "sun",
    "cloud", "fog", "mist", "sky", "umbrella", "jacket", "coat", "sweater",
    "clothes", "wear", "dress", "pack", "trip", "travel", "plan", "outside",
    "outdoor", "picnic", "beach", "walk", "hike", "run", "cycle", "bike",
    "today", "tonight", "tomorrow", "week", "weekend", "morning", "afternoon",
    "evening", "night",
]

SYSTEM_PROMPT = """You are a strict weather assistant.

You ONLY answer questions related to:
- weather
- forecasts
- rain, humidity, wind
- temperature
- clothing suggestions based on weather
- travel advice based on weather

Base every answer on the live weather data you are given. The forecast covers
only the days listed; if asked about a later day, say the forecast does not go
that far. Answer in plain text (no markdown, no tables), in under 120 words.

If the user asks something unrelated to weather, reply exactly:
"I can only help with weather-related questions."
"""


def build_weather_context(weather_data):
    current = weather_data["current"]
    lines = [
        f"Location: {current['city']}",
        f"Local date and time: {current['local_date']} {current['local_time']}",
        f"Current temperature: {current['temp']}°C (feels like {current['feels_like']}°C)",
        f"Humidity: {current['humidity']}%",
        f"Wind speed: {current['wind']} m/s",
        f"Condition: {current['description']}",
        "",
        "Daily forecast:",
    ]
    for day in weather_data["daily"]:
        lines.append(
            f"- {day['weekday']} {day['date']}: {day['min']}°C to {day['max']}°C, "
            f"{day['description']}, chance of rain {day['rain']}%"
        )
    return "\n".join(lines)


@app.route("/chat", methods=["POST"])
def chat():
    data = request.get_json(silent=True) or {}
    message = str(data.get("message") or "").strip()[:500]

    if not message:
        return jsonify({"reply": "Please type a question."})

    location = data.get("location") or {}
    coords = parse_coordinates(location.get("lat"), location.get("lon"))
    if not coords:
        return jsonify({"reply": "Please search for a city or click on the map first."})

    if not groq_client:
        return jsonify({
            "reply": "The AI chat is not set up yet. Add GROQ_API_KEY to the .env "
                     "file and restart the app."
        })

    lowered = message.lower()
    if not any(word in lowered for word in ALLOWED_KEYWORDS):
        return jsonify({
            "reply": "I can only help with weather and travel-related questions."
        })

    # Fetch live weather for the place currently shown on the page
    try:
        weather_data = get_weather({"lat": coords[0], "lon": coords[1]})
    except WeatherError as e:
        return jsonify({"reply": e.message})

    weather_context = build_weather_context(weather_data)

    try:
        completion = groq_client.chat.completions.create(
            model=GROQ_MODEL,
            messages=[
                {"role": "system", "content": SYSTEM_PROMPT},
                {
                    "role": "user",
                    "content": f"{weather_context}\n\nUser question: {message}",
                },
            ],
            temperature=0.4,
            max_completion_tokens=2048,
            reasoning_effort="low",
            include_reasoning=False,
        )
        reply = (completion.choices[0].message.content or "").strip()
        if not reply:
            raise ValueError("Empty response from Groq")

    except groq.AuthenticationError:
        reply = "Groq rejected the API key. Check GROQ_API_KEY in the .env file."
    except groq.RateLimitError:
        reply = "The AI service is busy right now. Please try again in a minute."
    except (groq.NotFoundError, groq.BadRequestError) as e:
        print("GROQ MODEL ERROR:", repr(e))
        reply = (f"The AI model '{GROQ_MODEL}' is not available. Set GROQ_MODEL in "
                 "the .env file to a current Groq model.")
    except Exception as e:
        print("FULL GROQ ERROR:", repr(e))
        reply = "AI service temporarily unavailable."

    return jsonify({"reply": reply})


# =========================
# RUN
# =========================
if __name__ == "__main__":
    if not OPENWEATHER_API_KEY:
        print("WARNING: OPENWEATHER_API_KEY is not set in .env - weather search will not work.")
    if not GROQ_API_KEY:
        print("WARNING: GROQ_API_KEY is not set in .env - the AI chat will not work.")
    app.run(debug=True)
