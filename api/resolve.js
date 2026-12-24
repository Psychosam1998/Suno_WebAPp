const API_CLIP = "https://studio-api.prod.suno.com/api/clip/";
const API_PLAYLIST = "https://studio-api.prod.suno.com/api/playlist/";

const SUNO_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  Origin: "https://suno.com",
};

const UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const EXT_BY_TYPE = {
  "m4a-opus": "m4a",
  m4a: "m4a",
  mp3: "mp3",
  "audio/mpeg": "mp3",
  wav: "wav",
};

function humanDuration(seconds) {
  const s = Math.floor(Number(seconds));
  if (!Number.isFinite(s) || s < 0) return "?";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

function parseInputUrl(raw, mode = "single") {
  const text = String(raw || "").trim();
  if (!text) throw new Error("Paste a public Suno link first.");

  if (mode === "playlist") {
    const m = text.match(/suno\.com\/playlist\/([0-9a-fA-F-]{30,40})/i);
    if (m) return { kind: "playlist_id", value: m[1].replace(/[/? ]+$/, "").toLowerCase() };
    if (UUID_RE.test(text)) return { kind: "playlist_id", value: text.toLowerCase() };
    throw new Error("That doesn't look like a Suno playlist link.");
  }

  const mPl = text.match(/suno\.com\/playlist\/([0-9a-fA-F-]{30,40})/i);
  if (mPl) return { kind: "playlist_id", value: mPl[1].replace(/[/? ]+$/, "").toLowerCase() };

  if (UUID_RE.test(text)) return { kind: "song_id", value: text.toLowerCase() };

  const mSong = text.match(/suno\.com\/song\/([0-9a-fA-F-]{36})/i);
  if (mSong && UUID_RE.test(mSong[1])) return { kind: "song_id", value: mSong[1].toLowerCase() };

  const candidate = text.includes("://") ? text : `https://${text}`;
  const parsed = new URL(candidate);
  if (parsed.hostname.toLowerCase() === "suno.com" || parsed.hostname.toLowerCase() === "www.suno.com") {
    const mShort = parsed.pathname.match(/^\/s\/([A-Za-z0-9_-]+)\/?$/);
    if (mShort) return { kind: "short", value: `https://suno.com/s/${mShort[1]}` };
  }

  throw new Error("Unsupported URL. Use a public /s/, /song/, /playlist/, or UUID link.");
}

async function resolveShortUrl(url) {
  const res = await fetch(url, {
    redirect: "follow",
    headers: {
      ...SUNO_HEADERS,
      Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
    },
  });
  if (res.status === 403 || res.status === 429) {
    const err = new Error(`Suno returned HTTP ${res.status}. Please wait and try again.`);
    err.statusCode = 429;
    throw err;
  }
  if (!res.ok) throw new Error(`Could not resolve share link (HTTP ${res.status}).`);

  const mUrl = res.url.match(/\/song\/([0-9a-fA-F-]{36})/i);
  if (mUrl && UUID_RE.test(mUrl[1])) return mUrl[1].toLowerCase();

  const html = await res.text();
  const mHtml = html.match(/suno\.com\/song\/([0-9a-fA-F-]{36})/i);
  if (mHtml && UUID_RE.test(mHtml[1])) return mHtml[1].toLowerCase();

  throw new Error("Share link did not resolve to a public song.");
}

async function fetchJson(url, referer) {
  const res = await fetch(url, {
    headers: { ...SUNO_HEADERS, Referer: referer },
  });
  if (res.status === 403 || res.status === 429) {
    const err = new Error(`Suno returned HTTP ${res.status}. Please wait and try again.`);
    err.statusCode = 429;
    throw err;
  }
  if (res.status === 404) throw new Error("Song or playlist not found (make sure it is public).");
  if (!res.ok) throw new Error(`Suno API returned HTTP ${res.status}.`);
  return res.json();
}

function pickMedia(clip) {
  for (const m of clip.media_urls || []) {
    const url = m?.url;
    if (!url) continue;
    const ctype = String(m.content_type || "").toLowerCase();
    const delivery = String(m.delivery || "").toLowerCase();
    if (delivery && delivery !== "progressive") continue;
    if (ctype.startsWith("video") || ctype === "mp4") continue;
    const ext = EXT_BY_TYPE[ctype] || "m4a";
    return { url, ext };
  }
  return { url: null, ext: "m4a" };
}

function serializeClip(clip) {
  const { url, ext } = pickMedia(clip);
  const meta = clip.metadata || {};
  let handle = String(clip.handle || "").trim();
  if (handle && !handle.startsWith("@")) handle = "@" + handle;
  return {
    id: clip.id,
    title: String(clip.title || clip.id || "untitled").trim(),
    artist: String(clip.display_name || "Suno Creator").trim(),
    handle,
    duration: humanDuration(meta.duration),
    duration_sec: meta.duration,
    source_ext: ext,
    media_url: url,
    has_audio: Boolean(url),
    image_url: clip.image_url || "",
  };
}

export default async function handler(req, res) {
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed." });

  const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
  const mode = String(body.mode || "single").toLowerCase();
  const rawUrls = Array.isArray(body.urls) ? body.urls : body.url ? [body.url] : [];

  if (!rawUrls.length) {
    return res.status(400).json({ error: "Please enter at least one public Suno link." });
  }

  const tracks = [];
  const seen = new Set();
  let collection = "";

  try {
    for (const raw of rawUrls) {
      const { kind, value } = parseInputUrl(raw, mode);

      if (kind === "playlist_id") {
        const referer = `https://suno.com/playlist/${value}`;
        const entries = [];
        let page = 1;
        while (page <= 10) {
          const data = await fetchJson(`${API_PLAYLIST}${value}?page=${page}`, referer);
          collection = collection || data.name || "Playlist";
          const batch = data.playlist_clips || [];
          let added = 0;
          for (const item of batch) {
            const clip = item?.clip;
            if (clip?.id && !seen.has(clip.id)) {
              seen.add(clip.id);
              const pos = typeof item.relative_index === "number" ? item.relative_index : entries.length + 1;
              entries.push([pos, clip]);
              added++;
            }
          }
          const total = data.num_total_results || entries.length;
          if (!added || entries.length >= total) break;
          page++;
        }
        entries.sort((a, b) => a[0] - b[0]);
        for (const [, clip] of entries) tracks.push(serializeClip(clip));
      } else {
        const clipId = kind === "short" ? await resolveShortUrl(value) : value;
        if (seen.has(clipId)) continue;
        seen.add(clipId);
        const clip = await fetchJson(`${API_CLIP}${clipId}`, `https://suno.com/song/${clipId}`);
        tracks.push(serializeClip(clip));
      }
    }

    return res.status(200).json({
      collection,
      count: tracks.length,
      tracks,
      ffmpeg: false,
      browserDecrypt: true,
    });
  } catch (err) {
    const code = err.statusCode || 400;
    return res.status(code).json({ error: err.message || "Failed to resolve link." });
  }
}
