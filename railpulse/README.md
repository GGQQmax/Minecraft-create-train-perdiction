# RailPulse — Minecraft Create Railway Delay Prediction & Passenger Decision Support

**RailPulse** is a university final-project prototype (`系統雛形展示`) that reuses live railway topology and telemetry from an existing Minecraft Create server ([mc8-track.yuaner.tw](https://mc8-track.yuaner.tw/)) to demonstrate historical recording, transparent statistical delay prediction, and pre-booking passenger decision support — inspired by the real-world reliability challenges of **Deutsche Bahn (DB) Long-Distance**.

---

## 1. Quick Start

RailPulse is built with **pure HTML, CSS, and Vanilla JavaScript (ES Modules)** with **zero build tools** and **zero npm dependencies**, plus an **optional Python 3 standard-library server** (`server.py`) with SQLite persistence.

### Option A: Local Run with Optional Python + SQLite Backend (Recommended for Local Dev)
```bash
cd railpulse
python3 server.py
```
Open **http://localhost:8080** in your browser.
- Automatically creates `railpulse.db` (SQLite) for saving recorded sessions.
- Includes a local CORS proxy fallback at `/local-api/proxy/api/...` if you ever point it at another Create Track Map server without CORS.

### Option B: Pure Static Hosting (No Backend Needed!)
Because `https://mc8-track.yuaner.tw/` already returns `Access-Control-Allow-Origin: *`, RailPulse works directly from any static host:
```bash
cd railpulse
python3 -m http.server 8080
```
Or deploy the `railpulse/` folder directly to **GitHub Pages**, **Netlify**, or **Cloudflare Pages** (see Section 6).

### Run Automated Tests
```bash
node railpulse/tests/test_core.mjs
```

---

## 2. Create Track Map API Integration Notes

We verified the live server at `https://mc8-track.yuaner.tw/` against the documented [Create Track Map](https://github.com/jenchanws/create-track-map) API:

| Endpoint | Status on `mc8-track.yuaner.tw` | CORS (`ACAO`) | Real Data Observed |
| :--- | :--- | :--- | :--- |
| `/api/network` | `200 OK` | `*` | 15,064 tracks (13,322 straight + 1,742 cubic Bézier curves), 69 stations |
| `/api/trains` | `200 OK` | `*` | 15 trains (names, UUIDs, multi-car leading/trailing coordinates, `stopped`, `backwards`) |
| `/api/trains.rt` | `200 OK` | `*` | Real-time JSON train snapshot (used with automatic fallback to `/api/trains`) |
| `/api/signals` | `200 OK` | `*` | 608 signals (`GREEN`, `YELLOW`, `RED` states) |
| `/api/blocks` | `200 OK` | `*` | 892 signal control blocks (`occupied`, `reserved`, track segments) |

### Adapter & Offline Resilience
- `js/ctmAdapter.js` preserves the original Create Track Map JSON format and adapts it into RailPulse's internal model.
- Real snapshots captured from `mc8-track.yuaner.tw` are bundled in `data/snapshot_*.json` so the exact server railway network renders even if the Minecraft server is offline during a classroom presentation.
- Users can also import their own JSON snapshots or recorded sessions via the **Import Snapshot** button.

---

## 3. Data Provenance: Live vs. Recorded vs. Simulated

RailPulse clearly separates and labels every data source in the UI:

| Feature / View | Data Source | UI Label | Notes |
| :--- | :--- | :--- | :--- |
| Railway track geometry, stations, live train positions, signal states, occupied blocks | Live `mc8-track.yuaner.tw` API (or bundled real snapshot if offline) | `LIVE OBSERVATION` / `OFFLINE REAL SNAPSHOT` | 100% real MC8 server coordinates and train IDs |
| Live session recording & arrival event log | User-recorded polling frames from MC8 | `RECORDED DATA` | Arrival events inferred when a train stops within 15 blocks of a station |
| Offline classroom replay & sample historical arrivals | `data/demo_session.json` mapped onto real MC8 trains & stations | `SIMULATED SCENARIO` / `SIMULATED DEMO` | Ensures reliable offline presentation and lets users test statistical predictions immediately |
| Passenger timetables | Manually entered schedules (`手動時刻表`) | `SIMULATED SCHEDULE` | Create Track Map API does not expose schedules, so manual timetables are required |
| DB Long-Distance punctuality statistics | [DB Integrated Report 2025](https://ibir.deutschebahn.com/2025/en/punctuality/) | `REAL-WORLD CONTEXT` | Background business case only; Minecraft data is **never** claimed to predict real DB delays |

---

## 4. Statistical Prediction Methodology (No AI API)

Implemented in `js/predictor.js`:
1. **Sample Sufficiency Gate**:
   - `n < 3`: Marked **Insufficient Data** (prediction unavailable).
   - `3 <= n < 5`: Marked **Limited Data** (shown with caution badge).
   - `n >= 5`: Marked **Sufficient History**.
2. **Context-Weighted Historical Mean**:
   For each matching historical observation of the same train & station:
   - Base weight: `1.0`
   - Same time-of-day bucket (`morning_peak`, `midday`, `evening_peak`, `off_peak`): `+0.7`
   - Exact same day of week: `+0.8` (same weekday/weekend type: `+0.5`)
3. **Congestion Adjustment**:
   - Network congestion index `C ∈ [0, 1]` combines occupied block ratio (`45%`) and red signal ratio (`55%`).
   - Adjustment = `clamp((C_expected - C_historical_avg) × 25, -2.0, +8.0)` minutes.
4. **Punctuality & Delay Risk**:
   - Adopts Deutsche Bahn's official `< 6 minutes` punctuality definition.
   - `Historical Reliability (%) = 100% − (% of observations with delay ≥ 6 min)`.
5. **Known Limitations**:
   - Station arrivals inferred from position polling depend on polling interval and station platform proximity (15-block radius).
   - Create Track Map does not expose native schedules; delay calculations require manually entered timetables.

---

## 5. Three-Minute Classroom Presentation Script

- **0:00–0:35 — Problem & DB Long-Distance Context (DB Tab)**:
  *"In 2025, Deutsche Bahn Long-Distance punctuality dropped to 60.1%, meaning nearly 4 in 10 trains arrived at least 6 minutes late. Passengers booking tickets one day ahead rarely know which train is historically reliable. To prototype a decision-support system without proprietary rail APIs, we built RailPulse on top of our live Minecraft Create railway server."*
- **0:35–1:15 — Real Network & Live Telemetry (Control Dashboard → Presentation Step 1–2)**:
  *"Rather than drawing fake lines, RailPulse connects directly to our server's Create Track Map API (`mc8-track.yuaner.tw`), rendering all 15,064 real track segments, 69 stations, 608 signals, and 15 live trains. Let's lock onto 8-car express train `EXPTL02-01`."*
- **1:15–2:00 — Signal Congestion & Delay Replay (Presentation Step 3–4)**:
  *"Using our built-in recorder and offline replay mode—labeled clearly as a simulated demo on the real network—we can see `EXPTL02-01` held at a red signal block south of Overworld Spawn Central Station. Just like congested German corridors, occupied blocks cascade delays downstream."*
- **2:00–2:35 — Transparent Statistical Prediction & Backtest (Presentation Step 5–6)**:
  *"Instead of a black-box AI, RailPulse uses weighted statistics across train, station, time-of-day, day-of-week, and signal congestion. When history is too small (like `CARGO01-01`, n=1), it honestly reports insufficient data. Leave-one-out backtesting validates our error rate."*
- **2:35–3:00 — Passenger Pre-Booking View (Passenger Tab)**:
  *"Finally, on the Passenger View, a traveler choosing tomorrow's train sees estimated arrival times, delay risk, and historical reliability side by side—with `ENGNR04-01` highlighted as the most reliable choice and the exact calculation explained."*

---

## 6. Publishing the Dashboard (Get a Shareable Link)

Because `railpulse/` is pure static HTML/CSS/JS and `mc8-track.yuaner.tw` allows browser CORS:

### GitHub Pages
1. Push this repository to GitHub.
2. Go to **Settings → Pages → Build and deployment**.
3. Select **Deploy from a branch**, choose `main`, and set folder to `/railpulse` (or copy `railpulse/*` to repo root or `docs/`).
4. Share the generated `https://<username>.github.io/<repo>/` link in your final project submission!

### Netlify Drop (Fastest — 10 Seconds)
1. Visit [app.netlify.com/drop](https://app.netlify.com/drop).
2. Drag and drop the `railpulse/` folder.
3. Immediately receive a live HTTPS URL for your submission (`系統畫面、連結`).
