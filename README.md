# Calm Route

A driving-directions app that chooses the **least complex** route unless the fastest one saves real time.

## Run it

No build step and no API keys. Serve the folder over HTTP rather than opening the file directly, because Nominatim and the map tiles need a normal `Referer` header:

```bash
cd calm-route && python3 -m http.server 8000
```

Then open http://localhost:8000.

## Public APIs used
| Purpose | Service |
|---|---|
| Routing and alternatives | OSRM demo server (`router.project-osrm.org`) |
| Address search | Nominatim (OpenStreetMap) |
| Traffic lights, stop signs and yield signs | Overpass API (OpenStreetMap) |
| Map tiles | OpenStreetMap standard tiles (no key) |

The demo servers are meant for light personal use. For heavier use, point the URLs at the top of `app.js` to your own OSRM, Nominatim or Overpass instance.

## How complexity is measured (`engine.js`)
- **Turns**: left and right turns, forks, ramps, end-of-road turns and roundabouts. Going straight or a road changing its name doesn't count.
- **Highway/street switches**: each change between motorway-class roads (and their ramps) and surface streets. Jogs shorter than 150 m are ignored.
- **Merges without a light or stop sign**: on-ramps, lane merges, roundabout entries, turns at a yield sign, and T-junctions with no signal or stop sign nearby. An on-ramp followed by a merge counts once.

Complexity score = 1 × turns + 2 × switches + 3 × merges. You can change the weights in the app.

## Decision rule
The app compares the fastest route with the least complex one. It picks the least complex route if **either** of these is true:
- the fastest route saves **less than 10 minutes**, or
- the fastest route has **more than 1 turn per mile**.

Otherwise it picks the fastest route. Both thresholds can be changed in the app. The recommendation panel says which condition decided the pick.

Route options come from OSRM's alternatives plus a separate no-motorway request, which tends to produce the route with the fewest switches.

## Test
```bash
node test/engine.test.js
```
