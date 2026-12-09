// Cloudflare Worker: the only backend. It reaches Workers AI through the AI binding,
// so there is no API token anywhere: not in the page, not in the repo.
// Deploy: npx wrangler deploy
import venue from "./venue.json";

const ALLOWED_ORIGINS = ["https://arjqq-mkt.github.io", "http://localhost:3000"];
const TEXT_MODEL = "@cf/google/gemma-4-26b-a4b-it"; // cleans the client's words; understands Filipino and Taglish
const FALLBACK_MODEL = "@cf/black-forest-labs/flux-2-klein-4b";
const photos = new Map(); // venue photos, fetched once per Worker instance

const STYLIST = `You write instructions for an AI image editor that redecorates a photo of an event room.
The client may write in English, Filipino or Taglish. Turn their event description into ONE paragraph of at most 70 words, in English, describing only what to ADD to the room: colour scheme, themed decorations, balloons, tablecloths, centrepieces, backdrop, lighting and mood.
Be concrete and visual. Lines starting with "Change:" are later edits that override the earlier description.
Do not describe people or faces. Never mention children, kids, babies, ages or family members: just say "party" or "celebration". Do not ask for text, names or logos. Do not change the walls, windows, ceiling or floor.
Output only the paragraph.`;

async function photo(url) {
  if (!photos.has(url)) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`Venue photo failed to load (${r.status})`);
    photos.set(url, await r.arrayBuffer());
  }
  return new Blob([photos.get(url)], { type: "image/png" });
}

// Plain-language instruction for the image model. If the text AI fails, fall back to the client's own words.
async function cleanPrompt(env, { prompt, style, angle }) {
  try {
    const out = await env.AI.run(TEXT_MODEL, {
      messages: [
        { role: "system", content: STYLIST },
        { role: "user", content: `Event description:\n${prompt}\n\nStyle: ${style}\nView to show: ${angle}` },
      ],
      max_tokens: 400,
    });
    const text = (out.response ?? out.choices?.[0]?.message?.content ?? "").trim();
    return text ? text.slice(0, 700) : prompt;
  } catch (e) {
    console.error("prompt cleanup failed", e);
    return prompt;
  }
}

async function idea(env, { space, prompt, style, angle }) {
  const s = venue.spaces[space];
  const clean = await cleanPrompt(env, { prompt, style, angle });
  const form = new FormData();
  form.append("prompt",
    `Image 0 is a photo of the ${s.name}. Redecorate this exact room for an event. ` +
    `Keep the room's walls, windows, ceiling, floor, fixtures and camera angle exactly the same. ` +
    `Only add decorations, table setup, lighting and props. Style: ${style}. View: ${angle}. ` +
    `${clean} Professional, photorealistic event photograph.`);
  form.append("input_image_0", await photo(s.photo), "venue.png"); // Cloudflare needs input images under 512x512
  form.append("width", "1024");
  form.append("height", "768");
  // The bigger model sometimes refuses a harmless prompt (its safety filter), so fall back to the faster one.
  let lastError;
  for (const model of new Set([env.IMAGE_MODEL, FALLBACK_MODEL])) { // Set: don't retry the same model twice
    try {
      const body = new Response(form);
      const out = await env.AI.run(model, { multipart: { body: body.body, contentType: body.headers.get("content-type") } });
      if (!out?.image) throw new Error("The AI returned no image");
      return `data:${out.image.startsWith("iVBOR") ? "image/png" : "image/jpeg"};base64,${out.image}`;
    } catch (e) {
      lastError = e;
      console.error(`${model} failed`, e);
    }
  }
  throw lastError;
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

    const ip = req.headers.get("cf-connecting-ip") || "unknown";
    if (env.RATE_LIMITER && !(await env.RATE_LIMITER.limit({ key: ip })).success)
      return send(429, { error: "That's a lot of requests at once. Please wait a minute and try again." });

    let b;
    try {
      const raw = await req.text();
      if (raw.length > 4000) return send(413, { error: "Request too large" });
      b = JSON.parse(raw);
    } catch { return send(400, { error: "Bad request" }); }
    // Trust boundary: only known spaces/styles and a short prompt reach the AI.
    if (!Number.isInteger(b.space) || !venue.spaces[b.space]) return send(400, { error: "Unknown space" });
    if (!venue.styles.includes(b.style)) return send(400, { error: "Unknown style" });
    const prompt = String(b.prompt || "").trim().slice(0, 1200);
    if (!prompt) return send(400, { error: "Describe your event first" });
    const angle = String(b.angle || "").slice(0, 60);

    try {
      return send(200, { image: await idea(env, { space: b.space, prompt, style: b.style, angle }) });
    } catch (e) {
      console.error(e); // full details stay in the Worker logs, visitors get a plain message
      if (/4006/.test(e.message)) return send(503, { error: "We've reached today's limit for new ideas. Please come back tomorrow." }); // free daily AI allowance used up
      return send(502, { error: "We couldn't create this idea right now. Please try again in a few minutes." });
    }
  },
};
