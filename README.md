# Ambulance Route Optimizer

Google Maps for ambulances. A dispatcher picks the patient's location, and the system:

1. picks the **nearest free ambulance**,
2. **ranks hospitals** by real travel time, specialty match, ICU, beds and price,
3. shows up to **3 route options** (Fastest / Shorter / Low Traffic) with live ETA,
4. drives the ambulance (patient pickup, then hospital) with turn-by-turn steps,
5. **re-checks the route every few seconds and switches automatically** if another route becomes faster.

## Run it

```bash
npm install
npm start
```

Open http://localhost:3000

Needs Node.js 18 or newer and an internet connection (map tiles and OSRM routing).

## How to demo (3 minutes)

1. Click the map (or press **Random**), choose *Cardiac*, *High priority*, press **Dispatch ambulance**.
2. Point out the **Nearest Hospitals** card: the "Why" line explains the ranking.
3. Watch the ambulance drive to the patient, then to the hospital (turn-by-turn box, live ETA).
4. While it drives, press **Simulate traffic jam**. The route turns slower, the system **reroutes by itself** and shows what it saved.
5. Open **Emergency Requests**, **Fleet Overview** and **Hospitals** from the left menu.

Use the **Speed** box to make the trip faster or slower (10x means a 6 minute trip takes about 36 seconds).

## Folder structure

```
server.js              starts Express + WebSocket, serves the website
routes/api.js          REST endpoints (create emergency, traffic jam, reset...)
routes/routing.js      gets routes from OSRM (offline fallback if it is down)
services/simulation.js the brain: trip phases, ambulance movement, auto-reroute
services/dispatch.js   picks the ambulance + ranks hospitals
services/traffic.js    simulated traffic zones and traffic-aware ETA
services/geo.js        distance and path maths
data/                  sample hospitals and ambulances (JSON)
public/                the website (index.html, css/style.css, js/*.js)
```

## What is real and what is simulated

| Real | Simulated (sample data) |
|---|---|
| Map (OpenStreetMap) | Live traffic (congestion zones) |
| Road routes, distance, ETA, turn-by-turn (OSRM) | Ambulance GPS (moves along the route) |
| | Hospital beds and prices; hospital pins are approximate |

## Settings (optional environment variables)

| Variable | Meaning |
|---|---|
| `PORT` | server port (default 3000) |
| `SIM_SPEED` | starting simulation speed (default 10) |
| `OSRM_URL` | use your own OSRM server |
| `OFFLINE_ROUTING=1` | skip OSRM and use simulated routes (works without internet) |

## Auto-reroute rules

Every 5 seconds the server asks for fresh routes from the ambulance's **current position**, applies traffic
to each, and switches only if the new route saves at least 30 seconds (or 10% of the remaining time, capped at 90 s)
and the last switch was more than 12 seconds ago. This stops the ambulance flip-flopping between routes.

*Demo project. Not medical advice and not for real emergencies.*
