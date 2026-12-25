# AI Weather Planner

A full-stack weather web application built using Flask, OpenWeather API, Leaflet.js, and Google Gemini AI.

The application allows users to search for weather by city or by clicking directly on a map. It also includes an AI-powered chatbot that provides contextual weather advice.

## Features

- **Everything on one page**:
  - Today, Tomorrow and Next 7 days: one wide card with the details and six small ones; click a day to open it
  - Forecast / Air quality switch: the air quality index and six pollutants for the place shown
  - Chance of rain for the next 18 hours (or tomorrow), in 3-hour steps
  - The map, with "View wide" to enlarge it in place and "Full screen" to fill the whole screen (Esc leaves it)
  - Other large cities with their current weather; click one to open it
  - Bell: storms, heavy rain, strong wind and extreme temperatures found in the forecast (not official warnings)
  - Light/dark switch, and the last place you looked at opens next time (New Delhi the first time)
  - **Photos of the area** and a short **About** text from Wikipedia: the place itself first, then the best-known places within 10 km, with the photographer and the licence (in Jammu & Kashmir and Ladakh, photos only)
  - Weather Buddy, opened with the button in the bottom-right corner
  - Menu: use your location, or ask what to wear, pack and how to travel
  - Works on phones
- **Map**:
  - Four map views, like Google Maps: open **Layers** in the bottom-left corner to pick
    - **Map**: streets, roads and English place names at every zoom level
    - **Satellite**: real photos with roads and place names on top
    - **Aerial**: clean photos with no labels
    - **Terrain**: mountains, hills and valleys with shading
  - Each choice shows a small preview of the area you are looking at, and the app remembers your choice
  - **India's official borders** in every view, as on the Survey of India map: the whole of Jammu & Kashmir and Ladakh (including Gilgit-Baltistan, Muzaffarabad, Aksai Chin and the Shaksgam valley) is inside India, and the Line of Control and Line of Actual Control are not drawn
  - Nothing is drawn on the map until you click. Click anywhere and a pin drops, the map zooms in on that spot, and the page shows the name of that place and its weather: a city at world view, a town or neighbourhood when you zoom in (e.g. "Vengal Rao Nagar, Hyderabad, Telangana, India"), or the sea or ocean if you click water
  - Searching a city or using your location also zooms the map in on it
- Search weather by city name; nicknames and typos are handled (e.g. "Vizag" finds Visakhapatnam, the AI fixes "Hydrabad")
- Search airports, stations, universities and landmarks ("Dallas International Airport", "IIT Bombay", "Eiffel Tower") for the weather at that exact spot; Weather Buddy understands them too
- Click on the map to get the weather and the name of the place you clicked
- View current weather details (temperature, feels like, humidity, wind speed, condition)
- 7-day forecast, grouped by the location's local date: OpenWeather for the first days (its free forecast covers 5), then Open-Meteo
- Real-time data from OpenWeather with your key; if the key is missing or not active yet, the app automatically uses Open-Meteo (free, no key) so it keeps working
- **Weather Buddy** AI travel assistant:
  - Advice on clothes, luggage and packing, mode of transport, and the best days and times for plans
  - Uses live data: current weather, air quality, sunrise/sunset, and a 7-day forecast broken into morning, afternoon, evening and night
  - Looks up other cities by itself (e.g. "I'm coming from Hyderabad, train or flight?")
  - Remembers the conversation, so follow-up questions work
  - Clear answers in short sections, one-tap suggested questions, and a "New chat" button
- Automatic synchronization between map, search, and chatbot
- Clean responsive UI

## Tech Stack

- **Backend:** Python, Flask
- **APIs:** OpenWeather API, Google Gemini API, Open-Meteo (later forecast days and backup, no key), OpenStreetMap Nominatim (place names, no key), Wikipedia and Wikimedia Commons (photos and place info, no key)
- **Frontend:** HTML, CSS, JavaScript, Leaflet.js, MapLibre GL (with the maplibre-gl-leaflet bridge)
- **Maps (no key):** OpenFreeMap (Map and Terrain, OpenStreetMap data), Esri World Imagery (Satellite and Aerial photos), Esri World Hillshade (Terrain shading)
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
│   └── index.html      (the page)
│
└── static/
    ├── style.css, script.js          (the page)
    ├── weather-icons.js              (weather pictures)
    ├── map-core.css, map-core.js     (the map: views, pin, borders)
    └── india-border.json             (India's official border)
```

## Notes

- API keys are stored only in the `.env` file and used by the Flask backend; they are never sent to the browser.
- The chatbot uses live weather context for the place shown on the page to generate responses.
- Open-Meteo is free for non-commercial use (https://open-meteo.com).
- Place names come from OpenStreetMap's Nominatim service, which allows light use (the app sends at most one request a second and remembers answers). The spot you click, or the airport or landmark you search for, is sent to it.
- Photos and the About text come from Wikipedia and Wikimedia Commons. The spot you click and its name are sent to Wikipedia to find them; answers are remembered for 12 hours. Each photo is shown with its photographer and licence and links to its Commons page.
- India's border (`static/india-border.json`) is the Survey of India outline published by [DataMeet](https://github.com/datameet/maps) (`Country/india-soi.geojson`, CC BY-SA 2.5 / ODbL), simplified. In the Sundarbans, where that file's outline follows creeks, the settled India–Bangladesh border river is taken from OpenStreetMap, and so are the short stretches where two neighbours' border (such as Nepal–China) meets India's. The map's own border lines inside or along India's outline are hidden, and India's border is drawn from this file instead.
- The application is designed to be modular and easily extendable.

## License

This project is for academic and learning purposes.
