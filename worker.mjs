// Cloudflare Worker: the only backend. It reaches Workers AI through the AI binding,
// so there is no API token anywhere: not in the page, not in the repo.
// Deploy: npx wrangler deploy
import venue from "./venue.json";

const MODEL = "@cf/black-forest-labs/flux-2-klein-4b"; // ~110 neurons an image; free tier is 10,000 a day
const ALLOWED_ORIGINS = ["https://arjqq-mkt.github.io", "http://localhost:3000"];
const photos = new Map(); // venue photos, fetched once per Worker instance
const usedByIp = new Map();

async function photo(url) {
  if (!photos.has(url)) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`Venue photo failed to load (${r.status})`);
    photos.set(url, await r.arrayBuffer());
  }
  return new Blob([photos.get(url)], { type: "image/png" });
}

async function idea(env, { space, prompt, style, angle }) {
  const s = venue.spaces[space];
  const form = new FormData();
  form.append("prompt", `Image 0 is a photo of the ${s.name} at ${venue.name}. Decorate this exact room for this event: ${prompt}. ` +
    `Style: ${style}. Focus: ${angle}. Keep the room itself exactly as it is: same walls, windows, ceiling, floor, ` +
    `light fixtures and camera angle. Only add decorations, furniture setup, lighting and props. Photorealistic.`);
  form.append("input_image_0", await photo(s.photo), "venue.png"); // Cloudflare needs input images under 512x512
  form.append("width", "1024");
  form.append("height", "768");
  const body = new Response(form);
  const out = await env.AI.run(MODEL, { multipart: { body: body.body, contentType: body.headers.get("content-type") } });
  if (!out?.image) throw new Error("The AI returned no image");
  return `data:${out.image.startsWith("iVBOR") ? "image/png" : "image/jpeg"};base64,${out.image}`;
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get("origin");
    const cors = ALLOWED_ORIGINS.includes(origin)
      ? { "access-control-allow-origin": origin, "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type", vary: "origin" }
      : {};
    const send = (code, body) => Response.json(body, { status: code, headers: cors });

    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (req.method !== "POST" || new URL(req.url).pathname !== "/api/idea") return send(404, { error: "Not found" });
    if (!cors["access-control-allow-origin"]) return send(403, { error: "Not allowed" });

    // shortcut: per-IP count lives in one Worker instance and resets when it restarts; use KV or a Durable Object for a firm cap.
    const ip = req.headers.get("cf-connecting-ip") || "unknown";
    const used = usedByIp.get(ip) || 0;
    if (used >= venue.imageLimit) return send(429, { error: "You've used all your ideas for this visit." });

    let b;
    try {
      const raw = await req.text();
      if (raw.length > 4000) return send(413, { error: "Request too large" });
      b = JSON.parse(raw);
    } catch { return send(400, { error: "Bad request" }); }
    // Trust boundary: only known spaces/styles and a short prompt reach the AI.
    if (!Number.isInteger(b.space) || !venue.spaces[b.space]) return send(400, { error: "Unknown space" });
    if (!venue.styles.includes(b.style)) return send(400, { error: "Unknown style" });
    const prompt = String(b.prompt || "").trim().slice(0, 600);
    if (!prompt) return send(400, { error: "Describe your event first" });
    const angle = String(b.angle || "").slice(0, 60);

    usedByIp.set(ip, used + 1);
    try {
      return send(200, { image: await idea(env, { space: b.space, prompt, style: b.style, angle }) });
    } catch (e) {
      usedByIp.set(ip, used); // a failed image doesn't count against the visitor
      console.error(e); // full details stay in the Worker logs, visitors get a plain message
      return send(502, { error: "We couldn't create this idea right now. Please try again in a few minutes." });
    }
  },
};
