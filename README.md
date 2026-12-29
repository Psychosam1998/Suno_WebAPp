# SunoDrop — iOS Liquid Glass Suno Web App

A responsive, full-stack web app for downloading **public Suno single songs and playlists** as `.mp3` or `.m4a` — **no login, no cookies, no session token required.**

- **Live Frontend (GitHub Pages):** https://psychosam1998.github.io/Suno_WebAPp/
- **Backend API:** `app.py` (Python Flask + `requests` + `cryptography` + FFmpeg)

> Based on [`zarigata/sudodownloader`](https://github.com/zarigata/sudodownloader) (MIT License) and the single-song engine.

---

## Run Locally (Frontend + Backend Linked)

```bash
pip install -r requirements.txt
python app.py
```
Then open **http://localhost:5000** — the frontend automatically connects to the local Flask backend, decrypts public Suno audio on-device via `/api/mango/rights`, and converts to MP3 with FFmpeg.

## Deploy Backend (for Live Public Downloads)

GitHub Pages serves the static iOS Liquid Glass frontend (`docs/`). To power live downloads from the public GitHub Pages URL, deploy the included `Dockerfile` / `render.yaml`:

1. Create a free Web Service on **Render** (or Railway / Fly.io) pointing to this repository.
2. It detects `Dockerfile` (which installs Python + **FFmpeg** + `gunicorn`) automatically.
3. Open **https://psychosam1998.github.io/Suno_WebAPp/** → click **API Settings** → paste your deployed backend URL (e.g. `https://suno-webapp.onrender.com`) → **Save & Test**.

## API Endpoints

| Endpoint | Method | Description |
|---|---|---|
| `/api/health` | `GET` | Health check and FFmpeg availability |
| `/api/resolve` | `POST` | Resolve `/s/`, `/song/`, `/playlist/`, or bare UUID links |
| `/api/download` | `POST` | Existing website download flow; returns MP3 or M4A as an attachment |
| `/api/direct-download/<song_id>?format=mp3` | `GET` | Clickable, on-demand MP3 download for one public/authorized song; requires FFmpeg when the source is not already MP3 |

The direct-download endpoint creates the MP3 on demand and streams it as an attachment; it does **not** store a permanent copy. Example (replace the base URL and song ID):

```text
https://YOUR-BACKEND.example.com/api/direct-download/YOUR-SONG-UUID?format=mp3
```

The Flask backend must be deployed with FFmpeg enabled (the included Dockerfile installs FFmpeg). The existing `POST /api/download` endpoint and website frontend remain unchanged.

## Features

- **iOS Liquid Glass UI** — responsive across Desktop, Tablet, and Mobile (with floating bottom tab bar)
- **Single Song, Playlist, and Batch modes**
- **MP3 (FFmpeg) & Original M4A (Opus)** format toggle
- **No Suno login, no cookies, no database** — stops politely on HTTP `403`/`429`

## License

MIT License — use only for public tracks you own or are authorized to download.
