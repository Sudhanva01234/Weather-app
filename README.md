# AI Weather Planner

A full-stack weather web application built using Flask, OpenWeather API, Leaflet.js, and Groq AI.

The application allows users to search for weather by city or by clicking directly on a map. It also includes an AI-powered chatbot that provides contextual weather advice.

## Features

- Search weather by city name
- Click on the map to fetch weather by coordinates
- View current weather details (temperature, feels like, humidity, wind speed, condition)
- 5-day forecast (the limit of OpenWeather's free forecast API), grouped by the location's local date
- AI chatbot for weather-based recommendations, using live current weather and the 5-day forecast
- Automatic synchronization between map, search, and chatbot
- Clean responsive UI

## Tech Stack

- **Backend:** Python, Flask
- **APIs:** OpenWeather API, Groq API
- **Frontend:** HTML, CSS, JavaScript, Leaflet.js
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
   GROQ_API_KEY=your_groq_api_key
   ```

   - Get an OpenWeather key at https://home.openweathermap.org/api_keys (a new key can take up to 2 hours to activate).
   - Get a Groq key at https://console.groq.com/keys
   - Do not use quotes. Do not commit this file (it is in `.gitignore`).
   - The file must be named exactly `.env`, not `.env.txt`.
   - Optional: set `GROQ_MODEL` to change the chatbot model (default `openai/gpt-oss-20b`).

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
- The application is designed to be modular and easily extendable.

## License

This project is for academic and learning purposes.
