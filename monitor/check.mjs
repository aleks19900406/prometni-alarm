import fs from "node:fs";

const TZ = "Europe/Ljubljana";
const BUFFER_M = Number(process.env.BUFFER_M || 200);
const FORCE = process.env.FORCE === "1";
const NTFY_TOPIC = process.env.NTFY_TOPIC;
const TOMTOM_KEY = process.env.TOMTOM_KEY;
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
  if (!res.ok) throw new Error(`${res.status} ${url.replace(/key=[^&]+/, "key=***")}`);
  return res.json();
}

async function geocode(q) {
  const j = await getJson(
    `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(q)}`
  );
  if (!j[0]) throw new Error(`Kraj ni najden: ${q}`);
  return [Number(j[0].lon), Number(j[0].lat)];
}

const similar = (a, b) => {
  const pts = a.filter((_, i) => i % Math.max(1, Math.floor(a.length / 40)) === 0);
  return pts.filter((p) => distToLineM(p, b) < 400).length / pts.length > 0.9;
};

async function tomtomAlternatives(a, b) {
  const j = await getJson(
    `https://api.tomtom.com/routing/1/calculateRoute/${a[1]},${a[0]}:${b[1]},${b[0]}/json?key=${TOMTOM_KEY}&maxAlternatives=3&routeType=fastest&traffic=false`
  );
  return (j.routes || []).map((rt) => ({
    coords: rt.legs.flatMap((l) => l.points.map((p) => [p.longitude, p.latitude])),
    km: rt.summary.lengthInMeters / 1000,
    min: Math.round(rt.summary.travelTimeInSeconds / 60),
  }));
}

async function routeGeometry(r) {
  const key = `alt4:${r.from}|${r.to}`;
  if (cache[key]) return cache[key];
  const a = await geocode(r.from);
  await new Promise((s) => setTimeout(s, 1100));
  const b = await geocode(r.to);
  let cands = [];
  try { cands = await tomtomAlternatives(a, b); } catch (e) { console.log("TomTom routing napaka", String(e.message).slice(0, 80)); }
  try {
    const j = await getJson(
      `https://router.project-osrm.org/route/v1/driving/${a.join(",")};${b.join(",")}?overview=full&geometries=geojson&alternatives=3`
    );
    for (const x of j.routes || []) cands.push({ coords: x.geometry.coordinates, km: x.distance / 1000, min: Math.round(x.duration / 60) });
  } catch (e) { console.log("OSRM napaka", String(e.message).slice(0, 80)); }
  const chosen = [];
  for (const c of cands) if (c.coords.length > 1 && !chosen.some((x) => similar(c.coords, x.coords))) chosen.push(c);
  const picked = chosen.slice(0, 3);
  if (!picked.length) throw new Error("Pot ni najdena");
  cache[key] = { alts: picked.map((c) => c.coords), info: picked.map((c) => ({ km: +c.km.toFixed(1), min: c.min })), from: a, to: b };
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

const CATEGORY = {
  0: "Neznano", 1: "Nesreča", 2: "Megla", 3: "Nevarne razmere", 4: "Dež", 5: "Poledica",
  6: "Zastoj", 7: "Zaprt pas", 8: "Zaprta cesta", 9: "Dela na cesti", 10: "Veter", 11: "Poplava", 14: "Pokvarjeno vozilo",
};

// Pot razdelimo na kose, da je bbox posameznega TomTom klica majhen.
function bboxChunks(coords, maxSpan = 0.4, pad = 0.01) {
  const chunks = [];
  let cur = null;
  for (const [x, y] of coords) {
    if (cur && Math.max(x, cur[2]) - Math.min(x, cur[0]) <= maxSpan && Math.max(y, cur[3]) - Math.min(y, cur[1]) <= maxSpan) {
      cur = [Math.min(x, cur[0]), Math.min(y, cur[1]), Math.max(x, cur[2]), Math.max(y, cur[3])];
    } else {
      if (cur) chunks.push(cur);
      cur = [x, y, x, y];
    }
  }
  if (cur) chunks.push(cur);
  return chunks.map(([a, b, c, d]) => [a - pad, b - pad, c + pad, d + pad]);
}

// TomTom Traffic Incidents: dogodki v okolici poti, nato natančen filter po razdalji.
const bboxCache = new Map();
const flowCache = new Map();
const pathLabel = (paths, n) => (n > 1 ? `[Pot ${paths.map((i) => i + 1).join(",")}] ` : "");

async function fetchIncidents(alts) {
  const fields = "{incidents{geometry{type,coordinates},properties{id,iconCategory,magnitudeOfDelay,events{description,iconCategory},from,to,delay,roadNumbers}}}";
  const raw = new Map();
  for (const coords of alts) {
    for (const bb of bboxChunks(coords)) {
      const k = bb.map((n) => n.toFixed(4)).join(",");
      if (!bboxCache.has(k)) {
        const url = `https://api.tomtom.com/traffic/services/5/incidentDetails?key=${TOMTOM_KEY}&bbox=${bb.map((n) => n.toFixed(5)).join(",")}&fields=${encodeURIComponent(fields)}&language=en-GB&timeValidityFilter=present`;
        bboxCache.set(k, (await getJson(url)).incidents || []);
      }
      for (const i of bboxCache.get(k)) raw.set(i.properties?.id, i);
    }
  }
  const found = [];
  for (const i of raw.values()) {
    const p = i.properties || {};
    if (p.magnitudeOfDelay === 0 && ![1, 6, 7, 8].includes(p.iconCategory)) continue;
    const pts = geomPoints(i.geometry);
    if (!pts.length) continue;
    const paths = alts.map((c, idx) => (pts.some((pt) => distToLineM(pt, c) <= BUFFER_M) ? idx : -1)).filter((x) => x >= 0);
    if (!paths.length) continue;
    const ref = alts[paths[0]];
    const near = pts.reduce((a, b) => (distToLineM(b, ref) < distToLineM(a, ref) ? b : a));
    const cat = CATEGORY[p.iconCategory] || "Dogodek";
    const desc = (p.events || []).map((e) => e.description).filter(Boolean).join(", ");
    const place = [p.roadNumbers?.join("/"), p.from && p.to ? `${p.from} → ${p.to}` : p.from].filter(Boolean).join(" ");
    const delay = p.delay > 60 ? ` (zamuda ~${Math.round(p.delay / 60)} min)` : "";
    found.push({ id: p.id, lon: near[0], lat: near[1], paths, text: `${cat}${desc && desc !== cat ? ": " + desc : ""}${place ? " – " + place : ""}${delay}` });
  }
  return found;
}

function samplePoints(coords, stepM = 10000) {
  const pts = [coords[0]];
  let acc = 0;
  for (let i = 1; i < coords.length; i++) {
    const kx = 111320 * Math.cos((coords[i][1] * Math.PI) / 180);
    acc += Math.hypot((coords[i][0] - coords[i - 1][0]) * kx, (coords[i][1] - coords[i - 1][1]) * 110540);
    if (acc >= stepM) { pts.push(coords[i]); acc = 0; }
  }
  return pts;
}

// Pretok prometa (kot rdeče črte na Googlu): hitrost vs. prosta hitrost na vzorčnih točkah poti.
async function fetchSlowTraffic(alts) {
  const found = new Map();
  for (const [idx, coords] of alts.entries()) {
    for (const [lon, lat] of samplePoints(coords)) {
      const key = `${lat.toFixed(2)},${lon.toFixed(2)}`;
      if (found.has(key)) { found.get(key).paths.push(idx); continue; }
      try {
        if (!flowCache.has(key)) {
          const j = await getJson(
            `https://api.tomtom.com/traffic/services/4/flowSegmentData/absolute/10/json?key=${TOMTOM_KEY}&point=${lat},${lon}`
          );
          flowCache.set(key, j.flowSegmentData || null);
        }
        const f = flowCache.get(key);
        if (!f || !f.freeFlowSpeed) continue;
        console.log(`flow ${key} ${f.currentSpeed}/${f.freeFlowSpeed} km/h`);
        if (f.roadClosure || (f.currentSpeed < 0.6 * f.freeFlowSpeed && f.freeFlowSpeed - f.currentSpeed >= 15)) {
          const extra = Math.max(0, Math.round((f.currentTravelTime - f.freeFlowTravelTime) / 60));
          found.set(key, {
            id: `flow-${key}`, lat, lon, paths: [idx],
            text: f.roadClosure ? "Zaprta cesta (pretok)" : `Počasen promet: ${Math.round(f.currentSpeed)} km/h namesto ${Math.round(f.freeFlowSpeed)} km/h${extra ? ` (zamuda ~${extra} min)` : ""}`,
          });
        }
      } catch (e) { console.log("flow napaka", String(e.message).slice(0, 80)); }
    }
  }
  return [...found.values()];
}

const mapUrl = (e) => `https://www.google.com/maps/search/?api=1&query=${e.lat},${e.lon}`;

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
      click: mapUrl(ev),
      tags: ["warning", "car"],
    }),
  });
  if (!res.ok) console.log("ntfy napaka", res.status);
}

const results = [];
const prevPaths = readJson("docs/paths.json", {});
const pathsOut = {};

async function storePaths(r) {
  const g = await routeGeometry(r);
  const step = (c) => c.filter((_, i) => i % Math.max(1, Math.ceil(c.length / 400)) === 0 || i === c.length - 1);
  pathsOut[r.id] = {
    key: `${r.from}|${r.to}`, from: g.from, to: g.to, info: g.info,
    alts: g.alts.map((c) => step(c).map(([x, y]) => [+x.toFixed(5), +y.toFixed(5)])),
  };
  return g;
}

for (const r of routes) {
  const active = isActive(r);
  if (!active && !FORCE) {
    const old = prevStatus.routes.find((x) => x.id === r.id);
    results.push({ id: r.id, name: r.name, active: false, events: [], paths: old?.paths, error: null });
    delete state[r.id];
    const key = `${r.from}|${r.to}`;
    if (prevPaths[r.id]?.key !== key) {
      try { await storePaths(r); } catch (e) { console.log("pot ni shranjena:", e.message); }
    }
    continue;
  }
  const out = { id: r.id, name: r.name, active, checked: new Date().toISOString(), events: [], mode: null, error: null };
  try {
    if (!TOMTOM_KEY) throw new Error("Manjka secret TOMTOM_KEY");
    const { alts } = await storePaths(r);
    const matched = [...(await fetchIncidents(alts)), ...(await fetchSlowTraffic(alts))];
    for (const e of matched) e.text = pathLabel(e.paths, alts.length) + e.text;
    out.paths = alts.length;
    out.events = matched.map((e) => ({ id: e.id, text: e.text, lat: e.lat, lon: e.lon, paths: e.paths }));
    const seen = (state[r.id] ??= {});
    for (const e of matched) {
      if (!seen[e.id] && active) {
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
writeJson("docs/status.json", status);
const mergedPaths = { ...prevPaths, ...pathsOut };
for (const id of Object.keys(mergedPaths)) if (!routes.some((r) => r.id === id)) delete mergedPaths[id];
if (stable(mergedPaths) !== stable(prevPaths)) writeJson("docs/paths.json", mergedPaths);
writeJson("monitor/state.json", state);
writeJson("monitor/cache.json", cache);
