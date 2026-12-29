import { createDecipheriv, createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ffmpegPath from "ffmpeg-static";

const API_CLIP = "https://studio-api.prod.suno.com/api/clip/";
const API_RIGHTS = "https://studio-api.prod.suno.com/api/mango/rights";
const UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const SUNO_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  Origin: "https://suno.com",
};

function sanitizeFilename(value) {
  return String(value || "suno-track")
    .normalize("NFC")
    .replace(/[\\/:*?"<>|\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[. ]+|[. ]+$/g, "")
    .slice(0, 120) || "suno-track";
}

function pickMedia(clip) {
  for (const item of clip.media_urls || []) {
    const url = item?.url;
    if (!url) continue;
    const type = String(item.content_type || "").toLowerCase();
    const delivery = String(item.delivery || "").toLowerCase();
    if (delivery && delivery !== "progressive") continue;
    if (type.startsWith("video") || type === "mp4") continue;
    const extByType = {
      "m4a-opus": "m4a",
      m4a: "m4a",
      mp3: "mp3",
      "audio/mpeg": "mp3",
      wav: "wav",
    };
    return { url, ext: extByType[type] || "m4a" };
  }
  return { url: null, ext: "m4a" };
}

async function fetchClip(clipId) {
  const response = await fetch(API_CLIP + clipId, {
    headers: { ...SUNO_HEADERS, Referer: `https://suno.com/song/${clipId}` },
  });
  if (response.status === 403 || response.status === 429) {
    const error = new Error(`Suno returned HTTP ${response.status}. Please wait and retry.`);
    error.statusCode = 429;
    throw error;
  }
  if (response.status === 404) {
    const error = new Error("Song not found or it is not public.");
    error.statusCode = 404;
    throw error;
  }
  if (!response.ok) {
    const error = new Error(`Suno API returned HTTP ${response.status}.`);
    error.statusCode = 502;
    throw error;
  }
  return response.json();
}

async function fetchRights(clipId) {
  const response = await fetch(API_RIGHTS, {
    method: "POST",
    headers: {
      ...SUNO_HEADERS,
      "Content-Type": "application/json",
      Referer: `https://suno.com/song/${clipId}`,
    },
    body: JSON.stringify({
      content_params: { content_id: clipId, content_type: "clip" },
    }),
  });
  if (response.status === 403 || response.status === 429) {
    const error = new Error("Suno temporarily blocked the rights request. Please wait and retry.");
    error.statusCode = 429;
    throw error;
  }
  if (!response.ok) {
    const error = new Error(`Suno rights API returned HTTP ${response.status}.`);
    error.statusCode = 502;
    throw error;
  }
  const rights = await response.json();
  if (!rights?.key || !rights?.iv || !rights?.glt) {
    const error = new Error("Suno returned incomplete audio decryption data.");
    error.statusCode = 502;
    throw error;
  }
  return rights;
}

function unwrap(wrappedBase64, clipId, userKey) {
  const wrapped = Buffer.from(wrappedBase64, "base64");
  if (wrapped.length < 28) throw new Error("Invalid wrapped audio key data.");
  const nonce = wrapped.subarray(0, 12);
  const ciphertext = wrapped.subarray(12, -16);
  const tag = wrapped.subarray(-16);
  const decipher = createDecipheriv("aes-256-gcm", userKey, nonce);
  decipher.setAAD(Buffer.from(clipId, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function decryptAudio(encrypted, clipId, rights) {
  const userKey = createHash("sha256").update(rights.glt, "utf8").digest();
  const key = unwrap(rights.key, clipId, userKey);
  const counter = unwrap(rights.iv, clipId, userKey);
  if (![16, 24, 32].includes(key.length) || counter.length !== 16) {
    throw new Error("Unexpected audio decryption key dimensions.");
  }
  const decipher = createDecipheriv(`aes-${key.length * 8}-ctr`, key, counter);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]);
}

async function convertToMp3(audio, sourceExt) {
  if (!ffmpegPath) {
    const error = new Error("FFmpeg binary is unavailable in this Vercel deployment.");
    error.statusCode = 503;
    throw error;
  }

  const dir = await mkdtemp(join(tmpdir(), "sunodrop-"));
  const inputPath = join(dir, `source.${sourceExt || "m4a"}`);
  const outputPath = join(dir, "track.mp3");

  try {
    await writeFile(inputPath, audio);
    await new Promise((resolve, reject) => {
      const child = spawn(ffmpegPath, [
        "-nostdin", "-y", "-hide_banner", "-loglevel", "error",
        "-i", inputPath, "-vn", "-codec:a", "libmp3lame", "-q:a", "2",
        "-map_metadata", "-1", outputPath,
      ], { stdio: ["ignore", "ignore", "pipe"] });

      let stderr = "";
      child.stderr.on("data", (chunk) => {
        if (stderr.length < 4000) stderr += chunk.toString();
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(stderr.trim() || `FFmpeg exited with code ${code}.`));
      });
    });
    return await readFile(outputPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function isPlayableAudio(data) {
  if (!data || data.length < 12) return false;
  return (
    data.subarray(4, 8).toString("ascii") === "ftyp" ||
    data.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) ||
    data.subarray(0, 3).toString("ascii") === "ID3" ||
    (data[0] === 0xff && (data[1] & 0xe0) === 0xe0)
  );
}

export const config = { maxDuration: 300 };

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Expose-Headers", "Content-Disposition, X-Track-Title, X-Download-Format");
  res.setHeader("Cache-Control", "no-store");

  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed." });

  const rawId = Array.isArray(req.query?.clip_id) ? req.query.clip_id[0] : req.query?.clip_id;
  const clipId = String(rawId || "").trim().toLowerCase();
  if (!UUID_RE.test(clipId)) return res.status(400).json({ error: "Invalid clip ID." });

  const requestedFormat = String(req.query?.format || "original").toLowerCase();
  if (!["original", "m4a", "mp3"].includes(requestedFormat)) {
    return res.status(400).json({ error: "Supported formats are original, m4a, and mp3." });
  }

  try {
    const clip = await fetchClip(clipId);
    const media = pickMedia(clip);
    if (!media.url) return res.status(404).json({ error: "No progressive audio is available for this track." });

    const audioResponse = await fetch(media.url, {
      headers: { ...SUNO_HEADERS, Referer: `https://suno.com/song/${clipId}` },
    });
    if (audioResponse.status === 403 || audioResponse.status === 429) {
      return res.status(429).json({ error: "Suno's audio server temporarily blocked this request. Please retry later." });
    }
    if (!audioResponse.ok) {
      return res.status(502).json({ error: `Audio server returned HTTP ${audioResponse.status}.` });
    }

    let audio = Buffer.from(await audioResponse.arrayBuffer());
    if (!isPlayableAudio(audio)) audio = decryptAudio(audio, clipId, await fetchRights(clipId));
    if (!isPlayableAudio(audio)) return res.status(502).json({ error: "Decrypted audio failed file validation." });

    let outputExt = media.ext;
    if (requestedFormat === "mp3" && outputExt !== "mp3") {
      audio = await convertToMp3(audio, outputExt);
      outputExt = "mp3";
    }
    const mime =
      outputExt === "mp3" ? "audio/mpeg" :
      outputExt === "wav" ? "audio/wav" : "audio/mp4";
    const title = sanitizeFilename(clip.title || clipId);
    const filename = `${title}.${outputExt}`;
    const fallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");

    res.setHeader("Content-Type", mime);
    res.setHeader("Content-Disposition", `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.setHeader("Content-Length", String(audio.length));
    res.setHeader("X-Track-Title", title.replace(/[^\\x20-\\x7e]/g, "_"));
    res.setHeader("X-Download-Format", outputExt);
    return res.status(200).send(audio);
  } catch (error) {
    const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
    return res.status(status).json({ error: error.message || "Direct download failed." });
  }
}
