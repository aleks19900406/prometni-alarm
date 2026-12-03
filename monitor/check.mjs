import fs from "node:fs";

const TZ = "Europe/Ljubljana";
const BUFFER_M = Number(process.env.BUFFER_M || 1500);
const FORCE = process.env.FORCE === "1";
const NTFY_TOPIC = process.env.NTFY_TOPIC;
const NAP_USER = process.env.NAP_USER;
const NAP_PASS = process.env.NAP_PASS;
const UA = "prometni-alarm/1.0 (github.com/aleks19900406/prometni-alarm)";

const readJson = (f, d) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : d);
const writeJson = (f, o) => fs.writeFileSync(f, JSON.stringify(o, null, 2) + "\n");

const routes = readJson("routes.json", { routes: [] }).routes;
const cache = readJson("monitor/cache.json", {});
const state = readJson("monitor/state.json", {});
const prevStatus = readJson("docs/status.json", { routes: [] });

function nowLjubljana() {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: TZ, weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false,
    }).formatToParts(new Date()).map((x) => [x.type, x.value])
  );
  const day = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[p.weekday];
  return { day, hm: `${p.hour === "24" ? "00" : p.hour}:${p.minute}` };
}

function isActive(r) {
  if (!r.enabled) return false;
  const { day, hm } = nowLjubljana();
  return (r.days || []).includes(day) && hm >= r.start && hm <= r.end;
}

async function getJson(url, opts = {}) {
  const res = await fetch(url, { ...opts, headers: { "User-Agent": UA, ...(opts.headers || {}) } });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}

async function geocode(q) {
  const j = await getJson(
    `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(q)}`
  );
  if (!j[0]) throw new Error(`Kraj ni najden: ${q}`);
  return [Number(j[0].lon), Number(j[0].lat)];
}

async function routeGeometry(r) {
  const key = `${r.from}|${r.to}`;
  if (cache[key]) return cache[key];
  const a = await geocode(r.from);
  await new Promise((s) => setTimeout(s, 1100));
  const b = await geocode(r.to);
  const j = await getJson(
    `https://router.project-osrm.org/route/v1/driving/${a.join(",")};${b.join(",")}?overview=full&geometries=geojson`
  );
  const coords = j.routes?.[0]?.geometry?.coordinates;
  if (!coords) throw new Error("Pot ni najdena");
  cache[key] = { coords, from: a, to: b };
  return cache[key];
}

function distToLineM(pt, line) {
  const kx = 111320 * Math.cos((pt[1] * Math.PI) / 180);
  const ky = 110540;
  let best = Infinity;
  for (let i = 0; i < line.length - 1; i++) {
    const ax = (line[i][0] - pt[0]) * kx, ay = (line[i][1] - pt[1]) * ky;
    const bx = (line[i + 1][0] - pt[0]) * kx, by = (line[i + 1][1] - pt[1]) * ky;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}

function geomPoints(g) {
  if (!g) return [];
  if (g.type === "Point") return [g.coordinates];
  if (g.type === "LineString" || g.type === "MultiPoint") return g.coordinates;
  if (g.type === "MultiLineString" || g.type === "Polygon") return g.coordinates.flat();
  return [];
}

// Uradni feed (zahteva brezplačen NAP račun): koordinate -> natančno ujemanje s potjo.
async function fetchGeoEvents() {
  const auth = Buffer.from(`${NAP_USER}:${NAP_PASS}`).toString("base64");
  const j = await getJson(
    "https://www.promet.si/dc/b2b.dogodki.json?language=sl_SI&eventtype=all&roadtype=all",
    { headers: { Authorization: `Basic ${auth}` } }
  );
  return (j.features || []).map((f, i) => {
    const p = f.properties || {};
    const text = [p.opis, p.cesta].filter(Boolean).join(" – ") || JSON.stringify(p).slice(0, 200);
    return { id: String(p.id ?? p.Id ?? `${text}`.slice(0, 80) + i), text, points: geomPoints(f.geometry) };
  });
}

// Javni Atom feed brez koordinat: ujemanje po imenih krajev iz poti.
async function fetchTextEvents() {
  const res = await fetch("https://www.promet.si/dc/PROMET.ROADEVENTS.PP.RSS.SL", {
    headers: { "User-Agent": UA },
  });
  if (!res.ok) throw new Error(`Atom feed ${res.status}`);
  const xml = await res.text();
  const strip = (s = "") =>
    s.replace(/<!\[CDATA\[|\]\]>/g, "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
  const entries = [...xml.matchAll(/<(entry|item)\b[\s\S]*?<\/\1>/g)].map((m) => m[0]);
  return entries.map((e, i) => {
    const title = strip(e.match(/<title[^>]*>([\s\S]*?)<\/title>/)?.[1]);
    const body = strip(e.match(/<(?:summary|content|description)[^>]*>([\s\S]*?)<\/(?:summary|content|description)>/)?.[1]);
    const id = strip(e.match(/<(?:id|guid)[^>]*>([\s\S]*?)<\/(?:id|guid)>/)?.[1]) || `${title}${i}`;
    return { id, text: [title, body].filter(Boolean).join(": "), points: null };
  });
}

const norm = (s) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

async function notify(route, ev) {
  if (!NTFY_TOPIC) return console.log("NTFY_TOPIC ni nastavljen, preskakujem obvestilo");
  const res = await fetch("https://ntfy.sh", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      topic: NTFY_TOPIC,
      title: `⚠️ ${route.name}: ${route.from} → ${route.to}`,
      message: ev.text.slice(0, 900),
      priority: 4,
      tags: ["warning", "car"],
    }),
  });
  if (!res.ok) console.log("ntfy napaka", res.status);
}

let geoEvents = null, textEvents = null, feedError = null;
const results = [];

for (const r of routes) {
  const active = isActive(r);
  if (!active && !FORCE) {
    const old = prevStatus.routes.find((x) => x.id === r.id);
    results.push({ ...(old || { id: r.id, events: [] }), id: r.id, name: r.name, active: false });
    continue;
  }
  const out = { id: r.id, name: r.name, active, events: [], mode: null, error: null };
  try {
    let matched;
    if (NAP_USER && NAP_PASS) {
      geoEvents ??= await fetchGeoEvents();
      const { coords } = await routeGeometry(r);
      out.mode = "geo";
      matched = geoEvents.filter((e) => e.points.some((p) => distToLineM(p, coords) <= BUFFER_M));
    } else {
      textEvents ??= await fetchTextEvents();
      out.mode = "text";
      const keys = [r.from, r.to, ...(r.keywords || [])].map(norm);
      matched = textEvents.filter((e) => keys.some((k) => k && norm(e.text).includes(k)));
    }
    out.events = matched.map((e) => ({ id: e.id, text: e.text }));
    const seen = (state[r.id] ??= {});
    for (const e of matched) {
      if (!seen[e.id]) {
        seen[e.id] = Date.now();
        console.log(`NOVO [${r.name}] ${e.text}`);
        if (active) await notify(r, e);
      }
    }
    const ids = new Set(matched.map((e) => e.id));
    for (const k of Object.keys(seen)) if (!ids.has(k)) delete seen[k];
  } catch (err) {
    out.error = String(err.message || err) + (err.cause ? ` (${err.cause.code || err.cause.message})` : "");
    console.error(`[${r.name}]`, out.error);
  }
  results.push(out);
}

const stable = (o) => JSON.stringify(o);
const status = { updated: new Date().toISOString(), routes: results };
if (stable(prevStatus.routes) !== stable(results)) writeJson("docs/status.json", status);
writeJson("monitor/state.json", state);
writeJson("monitor/cache.json", cache);
