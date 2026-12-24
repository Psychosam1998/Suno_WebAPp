// SunoDrop — Frontend <-> Vercel Serverless / Flask Connector + In-Browser Web Crypto & MP3 Encode
(() => {
  const STORAGE_KEY = "sunodrop_api_base";
  let mode = "single";
  let format = "mp3";
  let backendOnline = false;
  let hasFfmpeg = false;
  let browserDecrypt = true;

  const $ = (id) => document.getElementById(id);
  const urlInput = $("urlInput");
  const batchInput = $("batchInput");
  const singleInputWrap = $("singleInputWrap");
  const batchInputWrap = $("batchInputWrap");
  const tracksList = $("tracksList");
  const feedbackBox = $("feedbackBox");
  const fetchBtn = $("fetchBtn");
  const fetchBtnLabel = $("fetchBtnLabel");
  const statusPill = $("apiStatusBtn");
  const statusLabel = $("statusLabel");
  const apiModal = $("apiModal");
  const apiBaseInput = $("apiBaseInput");

  function getApiBase() {
    return (localStorage.getItem(STORAGE_KEY) || "").trim().replace(/\/+$/, "") || "";
  }

  function showFeedback(message, type = "info") {
    feedbackBox.textContent = message;
    feedbackBox.className = `feedback-box ${type}`;
  }

  function hideFeedback() {
    feedbackBox.className = "feedback-box hidden";
  }

  function canEncodeMp3InBrowser() {
    return Boolean(window.lamejs && window.lamejs.Mp3Encoder && (window.AudioContext || window.webkitAudioContext));
  }

  function syncFormatChips() {
    const mp3Chip = $("chipMp3");
    const m4aChip = $("chipM4a");
    if (!mp3Chip || !m4aChip) return;
    mp3Chip.classList.toggle("active", format === "mp3");
    m4aChip.classList.toggle("active", format === "m4a");
    mp3Chip.textContent =
      format === "mp3"
        ? hasFfmpeg ? "✓ MP3 · FFmpeg" : "✓ MP3 · 192 kbps (All Devices)"
        : hasFfmpeg ? "MP3 · FFmpeg" : "MP3 · 192 kbps";
    m4aChip.textContent =
      format === "m4a" ? "✓ M4A · Instant Original" : "M4A · Instant Original";

    // Also update visible buttons on already-rendered track cards
    document.querySelectorAll(".track-strip[data-clip-id]").forEach((strip) => {
      const btn = strip.querySelector(".save-pill");
      if (btn && !btn.disabled && !btn.textContent.includes("Saved")) {
        btn.textContent = `Save ${format.toUpperCase()}`;
      }
    });
  }

  async function checkBackend() {
    try {
      const res = await fetch(`${getApiBase()}/api/health`);
      if (!res.ok) throw new Error("not ok");
      const data = await res.json();
      backendOnline = data.status === "ok";
      hasFfmpeg = Boolean(data.ffmpeg);
      browserDecrypt = data.browserDecrypt !== false;
      syncFormatChips();
      statusPill.classList.remove("offline");
      statusLabel.textContent = hasFfmpeg ? "API Ready · MP3" : "Live · Direct MP3";
    } catch {
      backendOnline = false;
      hasFfmpeg = false;
      statusPill.classList.add("offline");
      statusLabel.textContent = "Connect API";
    }
  }

  // -------------------------------------------------------------------------
  //  In-browser Mango decryption (Web Crypto API: SHA-256 + AES-GCM + AES-CTR)
  // -------------------------------------------------------------------------
  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function hasAudioHeader(bytes) {
    if (!bytes || bytes.length < 12) return false;
    if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return true;
    if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return true;
    if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return true;
    if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return true;
    return false;
  }

  async function unwrapField(wrappedB64, clipId, userKey) {
    const raw = b64ToBytes(wrappedB64);
    const nonce = raw.slice(0, 12);
    const ctAndTag = raw.slice(12);
    const aad = new TextEncoder().encode(clipId);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: nonce, additionalData: aad, tagLength: 128 },
      userKey,
      ctAndTag
    );
    return new Uint8Array(plain);
  }

  async function decryptMangoBytes(encryptedBuf, clipId, rights) {
    const gltHash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rights.glt));
    const userKey = await crypto.subtle.importKey("raw", gltHash, { name: "AES-GCM" }, false, ["decrypt"]);
    const contentKeyRaw = await unwrapField(rights.key, clipId, userKey);
    const counter = await unwrapField(rights.iv, clipId, userKey);
    const contentKey = await crypto.subtle.importKey("raw", contentKeyRaw, { name: "AES-CTR" }, false, ["decrypt"]);
    const decrypted = await crypto.subtle.decrypt(
      { name: "AES-CTR", counter, length: 128 },
      contentKey,
      encryptedBuf
    );
    return new Uint8Array(decrypted);
  }

  // -------------------------------------------------------------------------
  //  In-browser M4A -> MP3 encoding (Web Audio API + lamejs, 192 kbps)
  // -------------------------------------------------------------------------
  function floatToInt16(floatArr) {
    const out = new Int16Array(floatArr.length);
    for (let i = 0; i < floatArr.length; i++) {
      const s = Math.max(-1, Math.min(1, floatArr[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }

  async function encodeBytesToMp3(m4aBytes, onProgress) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const ctx = new AudioCtx();
    let audioBuffer;
    try {
      const copy = m4aBytes.buffer.slice(m4aBytes.byteOffset, m4aBytes.byteOffset + m4aBytes.byteLength);
      audioBuffer = await ctx.decodeAudioData(copy);
    } finally {
      ctx.close().catch(() => {});
    }

    const channels = Math.min(2, audioBuffer.numberOfChannels || 1);
    const sampleRate = audioBuffer.sampleRate || 44100;
    const encoder = new window.lamejs.Mp3Encoder(channels, sampleRate, 192);
    const leftPcm = floatToInt16(audioBuffer.getChannelData(0));
    const rightPcm = channels === 2 ? floatToInt16(audioBuffer.getChannelData(1)) : null;

    const blockSize = 1152;
    const mp3Chunks = [];
    const total = leftPcm.length;
    let lastReport = 0;

    for (let i = 0; i < total; i += blockSize) {
      const leftChunk = leftPcm.subarray(i, i + blockSize);
      const mp3Buf =
        channels === 2
          ? encoder.encodeBuffer(leftChunk, rightPcm.subarray(i, i + blockSize))
          : encoder.encodeBuffer(leftChunk);
      if (mp3Buf.length > 0) mp3Chunks.push(mp3Buf);

      const pct = Math.min(99, Math.round((i / total) * 100));
      if (pct - lastReport >= 5) {
        lastReport = pct;
        if (onProgress) onProgress(pct);
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    const tail = encoder.flush();
    if (tail.length > 0) mp3Chunks.push(tail);
    if (onProgress) onProgress(100);
    return new Blob(mp3Chunks, { type: "audio/mpeg" });
  }

  function sanitizeFilename(name) {
    return (
      String(name || "suno-track")
        .replace(/[\\/:*?"<>|\r\n\t]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 120) || "suno-track"
    );
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 8000);
  }

  // Mode switcher
  document.querySelectorAll(".mode-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".mode-tab").forEach((b) => {
        b.classList.remove("active");
        b.setAttribute("aria-selected", "false");
      });
      btn.classList.add("active");
      btn.setAttribute("aria-selected", "true");
      mode = btn.dataset.mode;

      if (mode === "batch") {
        singleInputWrap.classList.add("hidden");
        batchInputWrap.classList.remove("hidden");
      } else {
        singleInputWrap.classList.remove("hidden");
        batchInputWrap.classList.add("hidden");
        urlInput.placeholder =
          mode === "playlist"
            ? "https://suno.com/playlist/<playlist-uuid>"
            : "https://suno.com/s/F12yREjoNd3jQjYv";
      }
      hideFeedback();
    });
  });

  // Format chips
  document.querySelectorAll(".chip[data-format]").forEach((chip) => {
    chip.addEventListener("click", () => {
      format = chip.dataset.format;
      syncFormatChips();
      hideFeedback();
    });
  });

  // Paste button
  $("pasteBtn").addEventListener("click", async () => {
    try {
      const t = await navigator.clipboard.readText();
      if (t) urlInput.value = t.trim();
    } catch {
      urlInput.focus();
      showFeedback("Long-press or press Ctrl+V to paste your Suno link.", "info");
    }
  });

  // Copy CLI button
  $("copyCliBtn").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText("pip install -r requirements.txt\npython app.py");
      $("copyCliBtn").textContent = "Copied!";
      setTimeout(() => ($("copyCliBtn").textContent = "Copy"), 1500);
    } catch {}
  });

  // Modal controls
  function openModal() {
    apiBaseInput.value = getApiBase();
    apiModal.classList.remove("hidden");
  }
  function closeModal() {
    apiModal.classList.add("hidden");
  }
  statusPill.addEventListener("click", openModal);
  $("chipApiConfig").addEventListener("click", openModal);
  $("closeModalBtn").addEventListener("click", closeModal);
  $("resetApiBtn").addEventListener("click", async () => {
    localStorage.removeItem(STORAGE_KEY);
    apiBaseInput.value = "";
    await checkBackend();
    closeModal();
  });
  $("saveApiBtn").addEventListener("click", async () => {
    const v = apiBaseInput.value.trim().replace(/\/+$/, "");
    if (v) localStorage.setItem(STORAGE_KEY, v);
    else localStorage.removeItem(STORAGE_KEY);
    await checkBackend();
    closeModal();
    showFeedback(
      backendOnline ? "Connected to SunoDrop backend!" : "Could not reach /api/health on that URL.",
      backendOnline ? "success" : "error"
    );
  });

  function escapeHtml(s) {
    return String(s || "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));
  }

  let currentTracks = new Map();

  function renderTracks(tracks, collection) {
    currentTracks.clear();
    if (!tracks.length) {
      tracksList.innerHTML = "";
      showFeedback("No playable tracks found.", "error");
      return;
    }
    const header = collection
      ? `<div class="options-hint" style="margin-bottom:4px;">Playlist: <strong>${escapeHtml(collection)}</strong> · ${tracks.length} tracks</div>`
      : "";
    tracksList.innerHTML =
      header +
      tracks
        .map((t) => {
          currentTracks.set(t.id, t);
          const outExt = format === "mp3" ? "mp3" : (t.source_ext || "m4a");
          return `<div class="track-strip" data-clip-id="${escapeHtml(t.id)}">
            <div class="artwork-tile" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="#FFFFFF" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/><path d="M12 3v2M12 19v2"/>
              </svg>
            </div>
            <div class="track-details">
              <div class="track-meta-row">
                <div style="min-width:0">
                  <div class="track-title">${escapeHtml(t.title)}</div>
                  <div class="track-sub">${escapeHtml(t.artist)}${t.handle ? " · " + escapeHtml(t.handle) : ""} · ${escapeHtml(t.duration)} · ${escapeHtml(outExt.toUpperCase())}</div>
                </div>
                <span class="ready-badge">${t.has_audio ? "Ready" : "Unavailable"}</span>
              </div>
              <div class="progress-track"><div class="progress-fill" style="width:100%"></div></div>
            </div>
            <button type="button" class="save-pill" data-download-id="${escapeHtml(t.id)}" ${t.has_audio ? "" : "disabled"}>Save ${escapeHtml(outExt.toUpperCase())}</button>
          </div>`;
        })
        .join("");

    tracksList.querySelectorAll("[data-download-id]").forEach((btn) =>
      btn.addEventListener("click", () => downloadTrack(btn))
    );
  }

  async function downloadViaBrowser(track, badge, btn, bar) {
    badge.textContent = "Downloading…";
    btn.textContent = "Downloading…";
    bar.style.width = "20%";

    const audioRes = await fetch(track.media_url);
    if (!audioRes.ok) throw new Error(`CDN returned HTTP ${audioRes.status}`);
    const encBuf = await audioRes.arrayBuffer();
    let finalBytes = new Uint8Array(encBuf);
    bar.style.width = "45%";

    if (!hasAudioHeader(finalBytes)) {
      badge.textContent = "Decrypting…";
      btn.textContent = "Decrypting…";
      const rightsRes = await fetch(`${getApiBase()}/api/rights`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clip_id: track.id }),
      });
      const rights = await rightsRes.json();
      if (!rightsRes.ok) throw new Error(rights.error || `Rights HTTP ${rightsRes.status}`);
      finalBytes = await decryptMangoBytes(encBuf, track.id, rights);
    }

    if (!hasAudioHeader(finalBytes)) throw new Error("Decrypted file failed audio header check.");

    const srcExt = (track.source_ext || "m4a").toLowerCase();
    let blob;
    let outExt = srcExt;

    if (format === "mp3" && srcExt !== "mp3") {
      if (!canEncodeMp3InBrowser()) {
        showFeedback("Your browser doesn't support in-browser MP3 encoding — saving original M4A instead.", "info");
      } else {
        try {
          badge.textContent = "Encoding MP3…";
          btn.textContent = "Encoding 0%…";
          blob = await encodeBytesToMp3(finalBytes, (pct) => {
            btn.textContent = `Encoding ${pct}%`;
            bar.style.width = `${50 + Math.round(pct * 0.5)}%`;
          });
          outExt = "mp3";
        } catch (encErr) {
          console.warn("MP3 encode failed, falling back to M4A:", encErr);
          showFeedback(
            "This browser couldn't decode Opus M4A to MP3 locally — saved the original playable M4A instead!",
            "info"
          );
        }
      }
    }

    if (!blob) {
      blob = new Blob([finalBytes], { type: srcExt === "mp3" ? "audio/mpeg" : "audio/mp4" });
      outExt = srcExt;
    }

    bar.style.width = "100%";
    triggerDownload(blob, `${sanitizeFilename(track.title)}.${outExt}`);
    badge.textContent = `${(blob.size / (1024 * 1024)).toFixed(1)} MB · ${outExt.toUpperCase()}`;
    btn.textContent = "Saved ✓";
  }

  async function downloadViaServer(clipId, badge, btn, bar) {
    btn.textContent = "Converting…";
    badge.textContent = "Working";
    bar.style.width = "55%";
    const res = await fetch(`${getApiBase()}/api/download`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clip_id: clipId, format }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    const blob = await res.blob();
    const disposition = res.headers.get("Content-Disposition") || "";
    const match = disposition.match(/filename="?([^";]+)"?/i);
    const title = res.headers.get("X-Track-Title") || "suno-track";
    const outExt = blob.type.includes("mpeg") ? "mp3" : "m4a";
    bar.style.width = "100%";
    triggerDownload(blob, match ? match[1] : `${title}.${outExt}`);
    badge.textContent = `${(blob.size / (1024 * 1024)).toFixed(1)} MB · ${outExt.toUpperCase()}`;
    btn.textContent = "Saved ✓";
  }

  async function downloadTrack(btn) {
    const clipId = btn.dataset.downloadId;
    const track = currentTracks.get(clipId);
    const strip = btn.closest(".track-strip");
    const badge = strip.querySelector(".ready-badge");
    const bar = strip.querySelector(".progress-fill");
    const orig = btn.textContent;
    btn.disabled = true;
    try {
      if (hasFfmpeg && format === "mp3") await downloadViaServer(clipId, badge, btn, bar);
      else if (browserDecrypt && track?.media_url && window.crypto?.subtle) await downloadViaBrowser(track, badge, btn, bar);
      else await downloadViaServer(clipId, badge, btn, bar);
    } catch (err) {
      badge.textContent = "Error";
      btn.textContent = orig;
      bar.style.width = "100%";
      showFeedback(err.message || "Download failed.", "error");
    } finally {
      btn.disabled = false;
    }
  }

  async function resolveUrls(urls) {
    if (!backendOnline) await checkBackend();
    if (!backendOnline) {
      showFeedback("API not reachable. Open the live Vercel URL or click API Settings.", "error");
      return;
    }
    hideFeedback();
    fetchBtn.disabled = true;
    fetchBtnLabel.textContent = "Fetching…";
    try {
      const res = await fetch(`${getApiBase()}/api/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode, urls }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      renderTracks(data.tracks || [], data.collection || "");
      showFeedback(
        `Loaded ${data.count} track${data.count === 1 ? "" : "s"}. Tap Save ${format.toUpperCase()} to download directly to your device!`,
        "success"
      );
    } catch (err) {
      showFeedback(err.message || "Could not resolve Suno link.", "error");
    } finally {
      fetchBtn.disabled = false;
      fetchBtnLabel.textContent = "Fetch Track";
    }
  }

  $("downloadForm").addEventListener("submit", (e) => {
    e.preventDefault();
    if (mode === "batch") {
      const lines = batchInput.value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (!lines.length) {
        showFeedback("Paste at least one Suno link.", "error");
        return;
      }
      resolveUrls(lines);
    } else {
      const val = urlInput.value.trim();
      if (!val) {
        showFeedback("Paste a public Suno link first.", "error");
        return;
      }
      resolveUrls([val]);
    }
  });

  $("demoFetchBtn")?.addEventListener("click", () =>
    resolveUrls([urlInput.value.trim() || "https://suno.com/s/F12yREjoNd3jQjYv"])
  );

  syncFormatChips();
  checkBackend();
})();
