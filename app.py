#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
SunoDrop — iOS Liquid Glass Web App Backend
No Suno login, no cookies, no session token required.

Endpoints:
  GET  /              -> Serves frontend/index.html
  GET  /api/health    -> Health check + ffmpeg availability
  POST /api/resolve   -> Resolve public /s/, /song/, /playlist/, or UUID links
  POST /api/download  -> Download, decrypt locally (Mango), optionally transcode to MP3
"""
from __future__ import annotations

import base64
import hashlib
import io
import os
import re
import shutil
import subprocess
import tempfile
import time
import unicodedata
from pathlib import Path
from urllib.parse import urlparse

import requests
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from flask import Flask, jsonify, request, send_file, send_from_directory

BASE_DIR = Path(__file__).resolve().parent
FRONTEND_DIR = BASE_DIR / "docs"

API_CLIP = "https://studio-api.prod.suno.com/api/clip/{cid}"
API_PLAYLIST = "https://studio-api.prod.suno.com/api/playlist/{pid}"
API_RIGHTS = "https://studio-api.prod.suno.com/api/mango/rights"

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
    "Origin": "https://suno.com",
}

CONNECT_TIMEOUT, READ_TIMEOUT = 15, 60
MAX_RETRIES = 3
RETRY_DELAYS = (2, 5, 10)

EXT_BY_TYPE = {
    "m4a-opus": ".m4a",
    "m4a": ".m4a",
    "mp3": ".mp3",
    "audio/mpeg": ".mp3",
    "wav": ".wav",
    "mp4": ".mp4",
}

UUID_RE = re.compile(
    r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
)

app = Flask(__name__, static_folder=str(FRONTEND_DIR), static_url_path="")


class BlockedError(Exception):
    """Suno returned 403/429 — stop immediately."""


class NotFoundError(Exception):
    """Public song or playlist could not be found."""


@app.after_request
def add_cors_headers(response):
    response.headers["Access-Control-Allow-Origin"] = "*"
    response.headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization"
    response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    response.headers["Access-Control-Expose-Headers"] = "Content-Disposition, X-Track-Title"
    return response


# --------------------------------------------------------------------------- #
#  Helpers
# --------------------------------------------------------------------------- #

def make_session() -> requests.Session:
    s = requests.Session()
    s.headers.update(HEADERS)
    return s


def sanitize_filename(name: str) -> str:
    name = unicodedata.normalize("NFC", str(name or ""))
    name = re.sub(r'[\\/:*?"<>|\r\n\t]+', " ", name)
    name = re.sub(r"\s+", " ", name).strip(" .")
    return name[:120] or "untitled"


def human_duration(seconds) -> str:
    try:
        seconds = int(float(seconds))
    except (TypeError, ValueError):
        return "?"
    h, rem = divmod(seconds, 3600)
    m, s = divmod(rem, 60)
    return f"{h:d}:{m:02d}:{s:02d}" if h else f"{m:d}:{s:02d}"


def find_ffmpeg() -> str:
    return shutil.which("ffmpeg") or ""


def parse_input_url(raw: str, mode: str = "single") -> tuple[str, str]:
    """Return (kind, value) where kind is 'song_id', 'short', or 'playlist_id'."""
    text = (raw or "").strip()
    if not text:
        raise ValueError("Paste a public Suno link first.")

    if mode == "playlist":
        m = re.search(r"suno\.com/playlist/([0-9a-fA-F-]{30,40})", text, re.I)
        if m:
            return ("playlist_id", m.group(1).strip("/? ").lower())
        if UUID_RE.fullmatch(text):
            return ("playlist_id", text.lower())
        raise ValueError("That doesn't look like a Suno playlist link.")

    m_pl = re.search(r"suno\.com/playlist/([0-9a-fA-F-]{30,40})", text, re.I)
    if m_pl:
        return ("playlist_id", m_pl.group(1).strip("/? ").lower())

    if UUID_RE.fullmatch(text):
        return ("song_id", text.lower())

    m_song = re.search(r"suno\.com/song/([0-9a-fA-F-]{36})", text, re.I)
    if m_song and UUID_RE.fullmatch(m_song.group(1)):
        return ("song_id", m_song.group(1).lower())

    candidate = text if "://" in text else f"https://{text}"
    parsed = urlparse(candidate)
    if parsed.netloc.lower() in ("suno.com", "www.suno.com"):
        m_short = re.match(r"^/s/([A-Za-z0-9_-]+)/?$", parsed.path)
        if m_short:
            return ("short", f"https://suno.com/s/{m_short.group(1)}")

    raise ValueError("Unsupported URL. Use a public /s/, /song/, /playlist/, or UUID link.")


def _get_json(session: requests.Session, url: str, referer: str) -> dict:
    last_err = None
    for attempt in range(MAX_RETRIES):
        try:
            r = session.get(
                url,
                headers={"Referer": referer},
                timeout=(CONNECT_TIMEOUT, READ_TIMEOUT),
            )
            if r.status_code in (403, 429):
                raise BlockedError(f"Suno returned HTTP {r.status_code}. Please wait and try again later.")
            if r.status_code == 404:
                raise NotFoundError("Not found or not public.")
            r.raise_for_status()
            return r.json()
        except (BlockedError, NotFoundError):
            raise
        except (requests.RequestException, ValueError) as exc:
            last_err = exc
            if attempt < MAX_RETRIES - 1:
                time.sleep(RETRY_DELAYS[attempt])
    raise RuntimeError(f"Request failed after {MAX_RETRIES} tries: {last_err}")


def resolve_short_url(session: requests.Session, url: str) -> str:
    last_err = None
    for attempt in range(MAX_RETRIES):
        try:
            r = session.get(
                url,
                allow_redirects=True,
                timeout=(CONNECT_TIMEOUT, READ_TIMEOUT),
                headers={"Accept": "text/html,application/xhtml+xml,*/*;q=0.8"},
            )
            if r.status_code in (403, 429):
                raise BlockedError(f"Suno returned HTTP {r.status_code} while resolving the share link.")
            if r.status_code == 404:
                raise NotFoundError("Share link not found or not public.")
            r.raise_for_status()

            m = re.search(r"/song/([0-9a-fA-F-]{36})", r.url, re.I)
            if m and UUID_RE.fullmatch(m.group(1)):
                return m.group(1).lower()

            m_html = re.search(r"suno\.com/song/([0-9a-fA-F-]{36})", r.text, re.I)
            if m_html and UUID_RE.fullmatch(m_html.group(1)):
                return m_html.group(1).lower()

            raise NotFoundError("Could not resolve share link to a public song.")
        except (BlockedError, NotFoundError):
            raise
        except requests.RequestException as exc:
            last_err = exc
            if attempt < MAX_RETRIES - 1:
                time.sleep(RETRY_DELAYS[attempt])
    raise RuntimeError(f"Failed to resolve share link: {last_err}")


def pick_media(clip: dict) -> tuple[str | None, str | None]:
    for m in clip.get("media_urls") or []:
        url = m.get("url")
        if not url:
            continue
        ctype = (m.get("content_type") or "").lower()
        delivery = (m.get("delivery") or "").lower()
        if delivery and delivery != "progressive":
            continue
        if ctype.startswith("video") or ctype == "mp4":
            continue
        ext = EXT_BY_TYPE.get(ctype) or Path(url.split("?")[0]).suffix or ".m4a"
        return url, ext
    return None, None


def serialize_clip(clip: dict) -> dict:
    media_url, ext = pick_media(clip)
    meta = clip.get("metadata") or {}
    handle = (clip.get("handle") or "").strip()
    if handle and not handle.startswith("@"):
        handle = "@" + handle
    return {
        "id": clip.get("id"),
        "title": (clip.get("title") or clip.get("id") or "untitled").strip(),
        "artist": (clip.get("display_name") or "Suno Creator").strip(),
        "handle": handle,
        "duration": human_duration(meta.get("duration")),
        "duration_sec": meta.get("duration"),
        "source_ext": (ext or ".m4a").lstrip("."),
        "has_audio": bool(media_url),
        "image_url": clip.get("image_url") or "",
    }


def fetch_rights(session: requests.Session, clip_id: str) -> dict:
    body = {"content_params": {"content_id": clip_id, "content_type": "clip"}}
    r = session.post(API_RIGHTS, json=body, timeout=(CONNECT_TIMEOUT, READ_TIMEOUT))
    if r.status_code in (403, 429):
        raise BlockedError(f"Suno returned HTTP {r.status_code} from rights server.")
    r.raise_for_status()
    data = r.json()
    if not (data.get("key") and data.get("iv") and data.get("glt")):
        raise RuntimeError("Incomplete rights response.")
    return data


def _unwrap(wrapped_b64: str, clip_id: str, user_key: bytes) -> bytes:
    w = base64.b64decode(wrapped_b64)
    nonce, ct, tag = w[:12], w[12:-16], w[-16:]
    dec = Cipher(algorithms.AES(user_key), modes.GCM(nonce, tag)).decryptor()
    dec.authenticate_additional_data(clip_id.encode())
    return dec.update(ct) + dec.finalize()


def decrypt_bytes(data: bytes, clip_id: str, rights: dict) -> bytes:
    user_key = hashlib.sha256(rights["glt"].encode()).digest()
    key = _unwrap(rights["key"], clip_id, user_key)
    counter = _unwrap(rights["iv"], clip_id, user_key)
    dec = Cipher(algorithms.AES(key), modes.CTR(counter)).decryptor()
    return dec.update(data) + dec.finalize()


def is_playable_audio(data: bytes) -> bool:
    if len(data) < 12:
        return False
    if data[4:8] == b"ftyp":
        return True
    if data[:4] == bytes([0x1A, 0x45, 0xDF, 0xA3]):
        return True
    if data[:3] == b"ID3" or (data[0] == 0xFF and (data[1] & 0xE0) == 0xE0):
        return True
    return False


# --------------------------------------------------------------------------- #
#  Routes
# --------------------------------------------------------------------------- #

@app.route("/")
def serve_index():
    return send_from_directory(FRONTEND_DIR, "index.html")


@app.route("/api/health", methods=["GET"])
def api_health():
    return jsonify({"status": "ok", "ffmpeg": bool(find_ffmpeg())})


@app.route("/api/resolve", methods=["POST", "OPTIONS"])
def api_resolve():
    if request.method == "OPTIONS":
        return ("", 204)

    payload = request.get_json(silent=True) or {}
    mode = (payload.get("mode") or "single").lower()
    raw_urls = payload.get("urls")
    if not raw_urls and payload.get("url"):
        raw_urls = [payload["url"]]
    if not raw_urls:
        return jsonify({"error": "Please enter at least one public Suno link."}), 400

    session = make_session()
    tracks: list[dict] = []
    seen_ids: set[str] = set()
    collection_name = ""

    try:
        for raw in raw_urls:
            kind, value = parse_input_url(str(raw), mode)
            if kind == "playlist_id":
                referer = f"https://suno.com/playlist/{value}"
                entries = []
                page = 1
                while page <= 10:
                    data = _get_json(session, API_PLAYLIST.format(pid=value) + f"?page={page}", referer)
                    collection_name = collection_name or (data.get("name") or "Playlist")
                    batch = data.get("playlist_clips") or []
                    new = 0
                    for item in batch:
                        clip = item.get("clip") if isinstance(item, dict) else None
                        if isinstance(clip, dict) and clip.get("id") and clip["id"] not in seen_ids:
                            seen_ids.add(clip["id"])
                            pos = item.get("relative_index")
                            entries.append((pos if isinstance(pos, (int, float)) else len(entries) + 1, clip))
                            new += 1
                    total = data.get("num_total_results") or len(entries)
                    if new == 0 or len(entries) >= total:
                        break
                    page += 1
                entries.sort(key=lambda pc: pc[0])
                for _, clip in entries:
                    tracks.append(serialize_clip(clip))
            else:
                clip_id = resolve_short_url(session, value) if kind == "short" else value
                if clip_id in seen_ids:
                    continue
                seen_ids.add(clip_id)
                clip = _get_json(session, API_CLIP.format(cid=clip_id), f"https://suno.com/song/{clip_id}")
                tracks.append(serialize_clip(clip))
    except BlockedError as exc:
        return jsonify({"error": str(exc)}), 429
    except (ValueError, NotFoundError) as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500

    return jsonify({
        "collection": collection_name,
        "count": len(tracks),
        "tracks": tracks,
        "ffmpeg": bool(find_ffmpeg()),
    })


@app.route("/api/download", methods=["POST", "OPTIONS"])
def api_download():
    if request.method == "OPTIONS":
        return ("", 204)

    payload = request.get_json(silent=True) or {}
    clip_id = (payload.get("clip_id") or "").strip().lower()
    want_format = (payload.get("format") or "mp3").lower()
    if want_format not in ("mp3", "m4a"):
        want_format = "mp3"

    if not UUID_RE.fullmatch(clip_id):
        return jsonify({"error": "Invalid clip_id."}), 400

    session = make_session()
    try:
        clip = _get_json(session, API_CLIP.format(cid=clip_id), f"https://suno.com/song/{clip_id}")
        media_url, ext = pick_media(clip)
        if not media_url:
            return jsonify({"error": "No progressive audio available for this track."}), 404

        title = sanitize_filename(clip.get("title") or clip_id)
        r = session.get(
            media_url,
            headers={"Referer": f"https://suno.com/song/{clip_id}"},
            timeout=(CONNECT_TIMEOUT, READ_TIMEOUT),
        )
        if r.status_code in (403, 429):
            raise BlockedError(f"Suno returned HTTP {r.status_code} from file server.")
        r.raise_for_status()
        blob = r.content

        if not is_playable_audio(blob):
            rights = fetch_rights(session, clip_id)
            blob = decrypt_bytes(blob, clip_id, rights)

        if not is_playable_audio(blob):
            return jsonify({"error": "Decrypted audio failed header validation."}), 502

        src_ext = (ext or ".m4a").lower()
        ffmpeg = find_ffmpeg()

        if want_format == "mp3" and ffmpeg and src_ext != ".mp3":
            with tempfile.TemporaryDirectory() as tmpdir:
                src_path = Path(tmpdir) / f"in{src_ext}"
                dst_path = Path(tmpdir) / "out.mp3"
                src_path.write_bytes(blob)
                proc = subprocess.run(
                    [ffmpeg, "-y", "-loglevel", "error", "-i", str(src_path),
                     "-codec:a", "libmp3lame", "-q:a", "2", str(dst_path)],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                )
                if proc.returncode == 0 and dst_path.exists():
                    out_bytes = dst_path.read_bytes()
                    resp = send_file(
                        io.BytesIO(out_bytes),
                        mimetype="audio/mpeg",
                        as_attachment=True,
                        download_name=f"{title}.mp3",
                    )
                    resp.headers["X-Track-Title"] = title
                    return resp

        mimetype = "audio/mpeg" if src_ext == ".mp3" else "audio/mp4"
        resp = send_file(
            io.BytesIO(blob),
            mimetype=mimetype,
            as_attachment=True,
            download_name=f"{title}{src_ext}",
        )
        resp.headers["X-Track-Title"] = title
        return resp
    except BlockedError as exc:
        return jsonify({"error": str(exc)}), 429
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500


@app.route("/api/direct-download/<clip_id>", methods=["GET"])
def api_direct_download(clip_id: str):
    """Download one public/authorized Suno track using a clickable GET URL.

    Example:
      /api/direct-download/<song-uuid>?format=mp3

    Audio is fetched and converted on demand; no permanent MP3 copy is stored.
    """
    clip_id = (clip_id or "").strip().lower()
    if not UUID_RE.fullmatch(clip_id):
        return jsonify({"error": "Invalid clip_id."}), 400

    want_format = (request.args.get("format") or "mp3").strip().lower()
    if want_format != "mp3":
        return jsonify({"error": "Only format=mp3 is supported by this direct-download endpoint."}), 400

    session = make_session()
    try:
        clip = _get_json(
            session,
            API_CLIP.format(cid=clip_id),
            f"https://suno.com/song/{clip_id}",
        )
        media_url, ext = pick_media(clip)
        if not media_url:
            return jsonify({"error": "No progressive audio is available for this track."}), 404

        title = sanitize_filename(clip.get("title") or clip_id)
        audio_response = session.get(
            media_url,
            headers={"Referer": f"https://suno.com/song/{clip_id}"},
            timeout=(CONNECT_TIMEOUT, READ_TIMEOUT),
        )
        if audio_response.status_code in (403, 429):
            raise BlockedError(
                f"Suno returned HTTP {audio_response.status_code} from the file server."
            )
        audio_response.raise_for_status()
        audio_bytes = audio_response.content

        if not is_playable_audio(audio_bytes):
            rights = fetch_rights(session, clip_id)
            audio_bytes = decrypt_bytes(audio_bytes, clip_id, rights)

        if not is_playable_audio(audio_bytes):
            return jsonify({"error": "Decrypted audio failed header validation."}), 502

        source_ext = (ext or ".m4a").lower()
        if source_ext != ".mp3":
            ffmpeg = find_ffmpeg()
            if not ffmpeg:
                return jsonify({
                    "error": "MP3 conversion is unavailable on this backend. Install FFmpeg or use the downloader website to save the original audio."
                }), 503

            with tempfile.TemporaryDirectory() as tmpdir:
                source_path = Path(tmpdir) / f"source{source_ext}"
                output_path = Path(tmpdir) / "track.mp3"
                source_path.write_bytes(audio_bytes)
                conversion = subprocess.run(
                    [
                        ffmpeg, "-y", "-loglevel", "error", "-i", str(source_path),
                        "-codec:a", "libmp3lame", "-q:a", "2", str(output_path),
                    ],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                )
                if conversion.returncode != 0 or not output_path.exists():
                    return jsonify({"error": "FFmpeg could not convert this track to MP3."}), 502
                mp3_bytes = output_path.read_bytes()
        else:
            mp3_bytes = audio_bytes

        response = send_file(
            io.BytesIO(mp3_bytes),
            mimetype="audio/mpeg",
            as_attachment=True,
            download_name=f"{title}.mp3",
        )
        response.headers["X-Track-Title"] = title
        response.headers["Cache-Control"] = "no-store"
        return response

    except BlockedError as exc:
        return jsonify({"error": str(exc)}), 429
    except NotFoundError as exc:
        return jsonify({"error": str(exc)}), 404
    except Exception as exc:
        app.logger.exception("Direct Suno MP3 download failed")
        return jsonify({"error": str(exc) or "Direct download failed."}), 500


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5000"))
    print(f"\n  SunoDrop Web App running at http://localhost:{port}")
    print(f"  FFmpeg detected: {'yes' if find_ffmpeg() else 'no (will serve .m4a)'}\n")
    app.run(host="0.0.0.0", port=port, debug=False)
