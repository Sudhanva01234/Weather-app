# AI Weather Planner

A full-stack weather web application built using Flask, OpenWeather API, Leaflet.js, and Google Gemini AI.

The application allows users to search for weather by city or by clicking directly on a map. It also includes an AI-powered chatbot that provides contextual weather advice.

## Features

- **Global weather map** (opens on the whole world):
  - Live worldwide weather layers: temperature, rain, clouds and wind (OpenWeather maps, with a colour legend)
  - Live temperatures for 47 major cities; labels hide automatically when they would overlap and appear as you zoom in
  - Click a city's label (or anywhere) for its full forecast; "World view" zooms back out
  - English place names on an Esri light-grey base map; the OpenWeather key never reaches the browser (tiles go through the Flask server and are cached)
- Search weather by city name; nicknames and typos are handled (e.g. "Vizag" finds Visakhapatnam, the AI fixes "Hydrabad")
- Click on the map to fetch weather by coordinates
- View current weather details (temperature, feels like, humidity, wind speed, condition)
- 5-day forecast (the limit of OpenWeather's free forecast API), grouped by the location's local date
- Real-time data from OpenWeather with your key; if the key is missing or not active yet, the app automatically uses Open-Meteo (free, no key) so it keeps working
- **Weather Buddy** AI travel assistant:
  - Advice on clothes, luggage and packing, mode of transport, and the best days and times for plans
  - Uses live data: current weather, air quality, sunrise/sunset, and a 5-day forecast broken into morning, afternoon, evening and night
  - Looks up other cities by itself (e.g. "I'm coming from Hyderabad, train or flight?")
  - Remembers the conversation, so follow-up questions work
  - Clear answers in short sections, one-tap suggested questions, and a "New chat" button
- Automatic synchronization between map, search, and chatbot
- Clean responsive UI

## Tech Stack

- **Backend:** Python, Flask
- **APIs:** OpenWeather API (weather + map layers), Google Gemini API, Open-Meteo (city temperatures + backup, no key)
- **Frontend:** HTML, CSS, JavaScript, Leaflet.js, Esri base map
- **Version Control:** Git

## Installation (Windows)

1. Clone the repository

   ```
   git clone https://github.com/Sudhanva01234/Weather-app.git
   cd Weather-app
   ```

2. Create a virtual environment (recommended)

   ```
   python -m venv venv
   venv\Scripts\activate
   ```

3. Install dependencies

   ```
   python -m pip install -r requirements.txt
   ```

4. Add your API keys

   Copy `.env.example` to a new file named `.env` in the project root (next to `app.py`), then paste your keys after the `=` signs:

   ```
   OPENWEATHER_API_KEY=your_openweather_api_key
   GEMINI_API_KEY=your_gemini_api_key
   ```

   - Get an OpenWeather key at https://home.openweathermap.org/api_keys (a new key can take up to 2 hours to activate).
   - Get a Gemini key at https://aistudio.google.com/apikey
   - Do not use quotes. Do not commit this file (it is in `.gitignore`).
   - The file must be named exactly `.env`, not `.env.txt`.
   - Optional: set `GEMINI_MODEL` to a comma-separated list of models to try in order (default `gemini-3.5-flash-lite,gemini-flash-lite-latest,gemini-3-flash-preview,gemini-3.5-flash,gemini-flash-latest`). If one model is busy, the next is used automatically.

5. Run the application

   ```
   python app.py
   ```

   Open http://127.0.0.1:5000

## Project Structure

```
Weather-app/
│
├── app.py
├── requirements.txt
├── README.md
├── .env.example
├── .env            (your keys, not committed)
│
├── templates/
│   └── index.html
│
└── static/
    ├── style.css
    └── script.js
```

## Notes

- API keys are stored only in the `.env` file and used by the Flask backend; they are never sent to the browser.
- The chatbot uses live weather context for the place shown on the page to generate responses.
- Open-Meteo is free for non-commercial use (https://open-meteo.com).
- The application is designed to be modular and easily extendable.

## License

This project is for academic and learning purposes.
