const API_RIGHTS = "https://studio-api.prod.suno.com/api/mango/rights";

const UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export default async function handler(req, res) {
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed." });

  const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
  const clipId = String(body.clip_id || "").trim().toLowerCase();

  if (!UUID_RE.test(clipId)) {
    return res.status(400).json({ error: "Invalid clip_id." });
  }

  try {
    const r = await fetch(API_RIGHTS, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: "https://suno.com",
        Referer: `https://suno.com/song/${clipId}`,
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
      },
      body: JSON.stringify({
        content_params: { content_id: clipId, content_type: "clip" },
      }),
    });

    if (r.status === 403 || r.status === 429) {
      return res.status(429).json({ error: `Suno rights server returned HTTP ${r.status}. Wait and retry.` });
    }
    if (!r.ok) {
      return res.status(r.status).json({ error: `Rights server returned HTTP ${r.status}.` });
    }

    const data = await r.json();
    if (!data?.key || !data?.iv || !data?.glt) {
      return res.status(502).json({ error: "Incomplete rights response from Suno." });
    }

    return res.status(200).json({ key: data.key, iv: data.iv, glt: data.glt });
  } catch (err) {
    return res.status(500).json({ error: err.message || "Failed to fetch rights." });
  }
}
