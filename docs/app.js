// SunoDrop — Frontend <-> Flask Backend Connector
(() => {
  const STORAGE_KEY = "sunodrop_api_base";
  let mode = "single";
  let format = "mp3";
  let backendOnline = false;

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
    const saved = (localStorage.getItem(STORAGE_KEY) || "").trim().replace(/\/+$/, "");
    return saved || "";
  }

  function showFeedback(message, type = "info") {
    feedbackBox.textContent = message;
    feedbackBox.className = `feedback-box ${type}`;
  }

  function hideFeedback() {
    feedbackBox.className = "feedback-box hidden";
  }

  async function checkBackend() {
    const base = getApiBase();
    try {
      const res = await fetch(`${base}/api/health`, { method: "GET" });
      if (!res.ok) throw new Error("not ok");
      const data = await res.json();
      backendOnline = data.status === "ok";
      statusPill.classList.remove("offline");
      statusLabel.textContent = data.ffmpeg ? "API Ready · MP3" : "API Ready · M4A";
    } catch {
      backendOnline = false;
      statusPill.classList.add("offline");
      statusLabel.textContent = "Connect API";
    }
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
      $("chipMp3").classList.toggle("active", format === "mp3");
      $("chipM4a").classList.toggle("active", format === "m4a");
      $("chipMp3").textContent = format === "mp3" ? "✓ MP3 · FFmpeg (Default)" : "MP3 · FFmpeg";
      $("chipM4a").textContent = format === "m4a" ? "✓ M4A · Original Opus" : "M4A · Original Opus";
    });
  });

  // Paste button
  $("pasteBtn").addEventListener("click", async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) urlInput.value = text.trim();
    } catch {
      urlInput.focus();
      showFeedback("Press Ctrl+V to paste your Suno link.", "info");
    }
  });

  // Copy CLI button
  $("copyCliBtn").addEventListener("click", async () => {
    const text = [
      "pip install -r requirements.txt",
      "python app.py",
    ].join("\n");
    try {
      await navigator.clipboard.writeText(text);
      $("copyCliBtn").textContent = "Copied!";
      setTimeout(() => ($("copyCliBtn").textContent = "Copy"), 1500);
    } catch {
      $("copyCliBtn").textContent = "Select & Copy";
    }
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
    const val = apiBaseInput.value.trim().replace(/\/+$/, "");
    if (val) localStorage.setItem(STORAGE_KEY, val);
    else localStorage.removeItem(STORAGE_KEY);
    await checkBackend();
    closeModal();
    if (backendOnline) showFeedback("Connected to SunoDrop backend!", "success");
    else showFeedback("Could not reach /api/health on that URL. Check if the backend is running.", "error");
  });

  // Render track cards
  function escapeHtml(str) {
    return String(str || "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));
  }

  function renderTracks(tracks, collection) {
    if (!tracks.length) {
      tracksList.innerHTML = "";
      showFeedback("No playable tracks found for that link.", "error");
      return;
    }

    const header = collection
      ? `<div class="options-hint" style="margin-bottom:4px;">Playlist: <strong>${escapeHtml(collection)}</strong> · ${tracks.length} tracks</div>`
      : "";

    tracksList.innerHTML =
      header +
      tracks
        .map(
          (t) => `
      <div class="track-strip" data-clip-id="${escapeHtml(t.id)}">
        <div class="artwork-tile" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="#FFFFFF" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="2.5" /><path d="M12 3v2M12 19v2" />
          </svg>
        </div>
        <div class="track-details">
          <div class="track-meta-row">
            <div style="min-width:0">
              <div class="track-title">${escapeHtml(t.title)}</div>
              <div class="track-sub">${escapeHtml(t.artist)}${t.handle ? " · " + escapeHtml(t.handle) : ""} · ${escapeHtml(t.duration)} · ${escapeHtml(t.source_ext)} → ${format}</div>
            </div>
            <span class="ready-badge">${t.has_audio ? "Ready" : "Unavailable"}</span>
          </div>
          <div class="progress-track"><div class="progress-fill" style="width: 100%"></div></div>
        </div>
        <button type="button" class="save-pill" data-download-id="${escapeHtml(t.id)}" ${t.has_audio ? "" : "disabled"}>
          Save ${format.toUpperCase()}
        </button>
      </div>`
        )
        .join("");

    tracksList.querySelectorAll("[data-download-id]").forEach((btn) => {
      btn.addEventListener("click", () => downloadTrack(btn));
    });
  }

  async function downloadTrack(btn) {
    const clipId = btn.dataset.downloadId;
    const strip = btn.closest(".track-strip");
    const badge = strip.querySelector(".ready-badge");
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Decrypting…";
    badge.textContent = "Working";

    try {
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
      const trackTitle = res.headers.get("X-Track-Title") || "suno-track";
      const ext = blob.type.includes("mpeg") ? "mp3" : "m4a";
      const filename = match ? match[1] : `${trackTitle}.${ext}`;

      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);

      const mb = (blob.size / (1024 * 1024)).toFixed(1);
      badge.textContent = `${mb} MB · Saved`;
      btn.textContent = "Saved ✓";
    } catch (err) {
      badge.textContent = "Error";
      btn.textContent = origText;
      showFeedback(err.message || "Download failed.", "error");
    } finally {
      btn.disabled = false;
    }
  }

  async function resolveUrls(urls) {
    if (!backendOnline) {
      await checkBackend();
    }
    if (!backendOnline) {
      showFeedback(
        "Static frontend loaded on GitHub Pages. To fetch & decrypt audio live, run `python app.py` locally (http://localhost:5000) or deploy this repo to Render/Docker and set the URL in API Settings.",
        "error"
      );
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
      showFeedback(`Loaded ${data.count} track${data.count === 1 ? "" : "s"}. Click Save to decrypt & download.`, "success");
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
      const lines = batchInput.value
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (!lines.length) {
        showFeedback("Paste at least one Suno link (one per line).", "error");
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

  $("demoFetchBtn")?.addEventListener("click", () => {
    resolveUrls([urlInput.value.trim() || "https://suno.com/s/F12yREjoNd3jQjYv"]);
  });

  checkBackend();
})();
