#!/usr/bin/env python3
"""
RailPulse Optional Local Server (Python 3 standard library only — zero pip dependencies)

Features:
1. Serves the static HTML/CSS/JS RailPulse web app on http://localhost:8080
2. Provides optional SQLite persistence (`railpulse.db`) for recorded sessions & observations
3. Provides optional CORS proxy (`/local-api/proxy/api/...`) if pointing at a Create Track Map server without CORS

Note: Because https://mc8-track.yuaner.tw/ already sends `Access-Control-Allow-Origin: *`,
RailPulse can also be deployed as a 100% static website (e.g. GitHub Pages or Netlify) without running this server.
"""

import http.server
import json
import os
import sqlite3
import sys
import urllib.request
from urllib.parse import urlparse

PORT = int(os.environ.get("PORT", "8080"))
ROOT_DIR = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.path.join(ROOT_DIR, "railpulse.db")
UPSTREAM_CTM = os.environ.get("CTM_BASE_URL", "https://mc8-track.yuaner.tw").rstrip("/")


def init_db():
    conn = sqlite3.connect(DB_PATH)
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS sessions (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            created_at TEXT NOT NULL,
            source_type TEXT NOT NULL,
            frame_count INTEGER NOT NULL,
            payload_json TEXT NOT NULL
        )
        """
    )
    conn.commit()
    conn.close()


class RailPulseHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT_DIR, **kwargs)

    def _send_json(self, code, data):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/local-api/health":
            return self._send_json(200, {"ok": True, "db": os.path.basename(DB_PATH)})

        if parsed.path == "/local-api/sessions":
            conn = sqlite3.connect(DB_PATH)
            rows = conn.execute(
                "SELECT id, name, created_at, source_type, frame_count FROM sessions ORDER BY created_at DESC LIMIT 20"
            ).fetchall()
            conn.close()
            items = [
                {
                    "id": r[0],
                    "name": r[1],
                    "createdAt": r[2],
                    "sourceType": r[3],
                    "frameCount": r[4],
                }
                for r in rows
            ]
            return self._send_json(200, {"sessions": items})

        if parsed.path.startswith("/local-api/proxy/api/"):
            endpoint = parsed.path[len("/local-api/proxy"):]
            url = f"{UPSTREAM_CTM}{endpoint}"
            try:
                req = urllib.request.Request(url, headers={"User-Agent": "RailPulse/1.0"})
                with urllib.request.urlopen(req, timeout=10) as resp:
                    raw = resp.read()
                    self.send_response(resp.status)
                    self.send_header("Content-Type", resp.headers.get("Content-Type", "application/json"))
                    self.send_header("Content-Length", str(len(raw)))
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    self.wfile.write(raw)
            except Exception as exc:
                self._send_json(502, {"error": str(exc)})
            return

        return super().do_GET()

    def do_POST(self):
        parsed = urlparse(self.path)
        if parsed.path == "/local-api/sessions":
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length)
            try:
                payload = json.loads(raw.decode("utf-8"))
                sid = str(payload.get("id") or f"rec-{os.urandom(4).hex()}")
                name = str(payload.get("name") or "Untitled Session")
                created_at = str(payload.get("createdAt") or "")
                source_type = str(payload.get("sourceType") or "recorded_live")
                frames = payload.get("frames") or []
                conn = sqlite3.connect(DB_PATH)
                conn.execute(
                    "INSERT OR REPLACE INTO sessions (id, name, created_at, source_type, frame_count, payload_json) VALUES (?, ?, ?, ?, ?, ?)",
                    (sid, name, created_at, source_type, len(frames), json.dumps(payload, ensure_ascii=False)),
                )
                conn.commit()
                conn.close()
                return self._send_json(201, {"saved": True, "id": sid, "frameCount": len(frames)})
            except Exception as exc:
                return self._send_json(400, {"error": str(exc)})

        self._send_json(404, {"error": "Not found"})


def main():
    init_db()
    server = http.server.ThreadingHTTPServer(("0.0.0.0", PORT), RailPulseHandler)
    print(f"RailPulse running at http://localhost:{PORT} (SQLite: {DB_PATH})")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down RailPulse server.")
        server.server_close()


if __name__ == "__main__":
    main()
