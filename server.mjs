// Run: node --env-file-if-exists=.env server.mjs   (.env holds CF_ACCOUNT_ID and CF_API_TOKEN)
// The token stays here on the server; the page never sees it.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";

const { CF_ACCOUNT_ID, CF_API_TOKEN } = process.env;
// klein-4b: about 110 neurons an image, so roughly 90 free images a day. klein-9b looks better but costs ~1500.
const MODEL = process.env.CF_MODEL || "@cf/black-forest-labs/flux-2-klein-4b";
const PORT = process.env.PORT || 3000;
const venue = JSON.parse(await readFile(new URL("./venue.json", import.meta.url)));
const photos = new Map(); // venue photos fetched once, reused for every request
const usedByIp = new Map();
if (!CF_ACCOUNT_ID || !CF_API_TOKEN) console.warn("CF_ACCOUNT_ID or CF_API_TOKEN is not set in .env: idea requests will fail");

async function photo(url) {
  if (!photos.has(url)) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`Venue photo failed to load (${r.status})`);
    photos.set(url, new Blob([await r.arrayBuffer()], { type: r.headers.get("content-type") || "image/png" }));
  }
  return photos.get(url);
}

async function idea({ space, prompt, style, angle }) {
  const s = venue.spaces[space];
  const form = new FormData();
  form.append("prompt", `Image 0 is a photo of the ${s.name} at ${venue.name}. Decorate this exact room for this event: ${prompt}. ` +
    `Style: ${style}. Focus: ${angle}. Keep the room itself exactly as it is: same walls, windows, ceiling, floor, ` +
    `light fixtures and camera angle. Only add decorations, furniture setup, lighting and props. Photorealistic.`);
  form.append("input_image_0", await photo(s.photo), "venue.png"); // Cloudflare needs input images under 512x512
  form.append("width", "1024");
  form.append("height", "768");
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/ai/run/${MODEL}`, {
    method: "POST", headers: { authorization: `Bearer ${CF_API_TOKEN}` }, body: form,
  });
  const json = await r.json().catch(() => ({}));
  if (!r.ok || json.success === false) throw new Error(json.errors?.[0]?.message || `Cloudflare error ${r.status}`);
  const data = json.result?.image || json.image;
  if (!data) throw new Error("The AI returned no image");
  return `data:${data.startsWith("iVBOR") ? "image/png" : "image/jpeg"};base64,${data}`;
}

const send = (res, code, body, type = "application/json") => {
  res.writeHead(code, { "content-type": type });
  res.end(type === "application/json" ? JSON.stringify(body) : body);
};

createServer(async (req, res) => {
  try {
    if (req.method === "GET" && (req.url === "/" || req.url === "/index.html"))
      return send(res, 200, await readFile(new URL("./index.html", import.meta.url)), "text/html; charset=utf-8");
    if (req.method === "GET" && req.url === "/venue.json") return send(res, 200, venue);
    if (req.method === "POST" && req.url === "/api/idea") {
      // shortcut: per-IP count in memory, resets on restart; move to a store with daily reset before going live.
      const ip = req.socket.remoteAddress;
      const used = usedByIp.get(ip) || 0;
      if (used >= venue.imageLimit) return send(res, 429, { error: "You've used all your ideas for this visit." });

      let raw = "";
      for await (const chunk of req) { raw += chunk; if (raw.length > 4000) return send(res, 413, { error: "Request too large" }); }
      const b = JSON.parse(raw);
      // Trust boundary: only known spaces/styles and a short prompt reach the paid API.
      if (!Number.isInteger(b.space) || !venue.spaces[b.space]) return send(res, 400, { error: "Unknown space" });
      if (!venue.styles.includes(b.style)) return send(res, 400, { error: "Unknown style" });
      const prompt = String(b.prompt || "").trim().slice(0, 600);
      if (!prompt) return send(res, 400, { error: "Describe your event first" });
      const angle = String(b.angle || "").slice(0, 60);

      usedByIp.set(ip, used + 1);
      try {
        return send(res, 200, { image: await idea({ space: b.space, prompt, style: b.style, angle }) });
      } catch (e) {
        usedByIp.set(ip, used); // a failed image doesn't count against the visitor
        throw e;
      }
    }
    send(res, 404, { error: "Not found" });
  } catch (e) {
    console.error(e); // full details stay in the server log, visitors get a plain message
    send(res, 502, { error: "We couldn't create this idea right now. Please try again in a few minutes." });
  }
}).listen(PORT, () => console.log(`Open http://localhost:${PORT}  (model: ${MODEL})`));
