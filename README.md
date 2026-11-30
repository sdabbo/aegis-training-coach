# Aegis

An AI endurance coach for runners and hikers. It reads your activities from Strava, builds a training plan
around your goals and adjusts it as you train. You talk to the coach in a chat. Aegis is a web app that you
can install on your phone's home screen.

## What it does

- **Training plans:** Gemini writes a plan for your goal race or event. Code then checks it against training
  rules: weekly volume increases, long-run progression, recovery weeks and taper. The plan adapts to your
  training load, and every week gets a review of what was planned against what you did.
- **Coach chat:** ask about your training, move or change workouts, or look up past activities.
- **Strava sync:** new activities arrive within seconds through Strava's webhook. Each run is compared with its
  planned workout (laps, splits and heart rate). Hikes are named after the summits or the tour they followed.
- **Progress:** training load (fitness and fatigue), race-time predictions with Jack Daniels' VDOT model,
  personal bests and shoe mileage.
- **Map:** a heatmap of all your routes and the summits you've climbed, from OpenStreetMap, with summit photos
  and a button to show your position.
- **Garmin:**
  - Planned runs go to your watch through [intervals.icu](https://intervals.icu), with pace or heart-rate
    targets.
  - With a Garmin Connect personal API key, Aegis adds Garmin data to your activities and shows your sleep and
    recovery.
- **Calendar and notifications:** subscribe to the plan as a calendar (.ics). Push notifications bring a
  check-in after each run and the day's workout in the morning.

## Run it locally

You need Node.js 24 (see `.nvmrc`) and a [Gemini API key](https://aistudio.google.com/apikey).

```bash
npm ci
cp .env.example .env   # set GEMINI_API_KEY
npm run dev            # http://localhost:3000
```

Locally you can use the app as a guest, without signing in. Data is kept in JSON files under `data/`.

- **Strava:**
  1. Create an API application at <https://www.strava.com/settings/api>, with `localhost` as its
     authorization callback domain.
  2. Put its client ID and secret in `.env`.
- **Google sign-in:** put the web app config of your own Firebase project in `firebase-applet-config.json`
  (see `DEPLOY.md`).

## Deploy

`DEPLOY.md` explains how to deploy to Google Cloud Run, with:
- user data in Firestore
- secrets in Secret Manager
- a morning scheduler for Strava sync and notifications
- automatic deploys from GitHub Actions

For one or a few people this stays within Google Cloud's free tiers. The exception is the Gemini API, which is
billed per use and capped by daily limits (see `.env.example`).

## Checks

```bash
npm run lint    # type check
npm test        # unit tests (Vitest)
npm run build   # client and server build
```

## Built with

React, Vite, Tailwind CSS, Express, Gemini, MapLibre GL, OpenFreeMap and OpenTopoMap tiles, and OpenStreetMap
data. Parts of the training-plan logic adapt MIT-licensed work; see `THIRD_PARTY_NOTICES.md`.

## License

MIT, see `LICENSE`.
