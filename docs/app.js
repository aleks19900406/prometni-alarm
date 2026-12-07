const REPO = "aleks19900406/prometni-alarm";
const DAYS = ["Pon", "Tor", "Sre", "Čet", "Pet", "Sob", "Ned"];
const $ = (id) => document.getElementById(id);
let routes = [], sha = null, editing = null;

const token = () => localStorage.getItem("gh_token") || "";
const api = (path, opts = {}) =>
  fetch(`https://api.github.com/repos/${REPO}/${path}`, {
    ...opts,
    headers: {
      Accept: "application/vnd.github+json",
      ...(token() ? { Authorization: `Bearer ${token()}` } : {}),
      ...(opts.headers || {}),
    },
  });

const b64 = (s) => btoa(unescape(encodeURIComponent(s)));
const unb64 = (s) => decodeURIComponent(escape(atob(s.replace(/\n/g, ""))));

async function load() {
  const r = await api("contents/routes.json?ref=main&_=" + Date.now());
  if (!r.ok) { $("msg").textContent = "Ne morem prebrati poti (" + r.status + ")."; return; }
  const j = await r.json();
  sha = j.sha;
  routes = JSON.parse(unb64(j.content)).routes;
  let status = { routes: [] };
  try { status = await (await fetch("status.json?_=" + Date.now())).json(); } catch {}
  render(status);
}

function render(status) {
  $("list").innerHTML = "";
  for (const r of routes) {
    const s = status.routes.find((x) => x.id === r.id) || {};
    const div = document.createElement("div");
    div.className = "card";
    const days = (r.days || []).map((d) => DAYS[d - 1]).join(", ");
    const age = s.checked ? (Date.now() - new Date(s.checked).getTime()) / 60000 : Infinity;
    const fresh = s.active && age <= 45;
    const evs = !fresh ? "" : (s.events || []).map((e) => e.lat != null
      ? `<a class="ev" target="_blank" rel="noopener" href="https://www.google.com/maps/search/?api=1&query=${e.lat},${e.lon}">${esc(e.text)} <b>📍 Zemljevid</b></a>`
      : `<div class="ev">${esc(e.text)}</div>`).join("");
    div.innerHTML = `<h3>${esc(r.name)} ${r.enabled ? "" : "(izklopljeno)"}</h3>
      <div>${esc(r.from)} → ${esc(r.to)}</div>
      <div class="muted">${days} ${r.start}–${r.end}</div>
      ${s.error ? `<div class="warn">Napaka: ${esc(s.error)}</div>` : ""}
      ${fresh ? (evs || '<div class="ok muted">Ni znanih zastojev ali nesreč.</div>') + `<div class="muted">Preverjeno ob ${new Date(s.checked).toLocaleTimeString("sl-SI", { hour: "2-digit", minute: "2-digit" })}</div>` : '<div class="muted">Trenutno ni aktivnega spremljanja (zunaj urnika ali ni svežih podatkov).</div>'}
      <button class="sec" data-id="${r.id}">Uredi</button>
      <button class="sec map">🗺 Prikaži pot</button>`;
    div.querySelector("button").onclick = () => openRoute(r);
    div.querySelector("button.map").onclick = () => showMap(r, s);
    $("list").appendChild(div);
  }
  if (!routes.length) $("list").innerHTML = '<p class="muted">Ni poti. Dodaj prvo.</p>';
}

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function openRoute(r) {
  editing = r;
  const x = r || { name: "", from: "", to: "", days: [1, 2, 3, 4, 5], start: "06:00", end: "17:00", enabled: true, keywords: [] };
  $("rName").value = x.name; $("rFrom").value = x.from; $("rTo").value = x.to;
  $("rStart").value = x.start; $("rEnd").value = x.end;
  $("rEnabled").checked = x.enabled;
  $("rDays").innerHTML = DAYS.map((d, i) =>
    `<label><input type="checkbox" value="${i + 1}" ${x.days.includes(i + 1) ? "checked" : ""}> ${d}</label>`).join("");
  $("rDel").style.display = r ? "" : "none";
  $("routeDlg").showModal();
}

async function save(newRoutes) {
  if (!token()) { $("msg").textContent = "Najprej vnesi GitHub token v Nastavitvah."; return; }
  const r = await api("contents/routes.json", {
    method: "PUT",
    body: JSON.stringify({
      message: "Posodobitev poti",
      content: b64(JSON.stringify({ routes: newRoutes }, null, 2) + "\n"),
      sha, branch: "main",
    }),
  });
  $("msg").textContent = r.ok ? "Shranjeno." : "Napaka pri shranjevanju (" + r.status + ").";
  await load();
}

let map;
async function geocode(q) {
  const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(q)}`);
  const j = await r.json();
  if (!j[0]) throw new Error("Kraj ni najden: " + q);
  return [Number(j[0].lon), Number(j[0].lat)];
}

async function showMap(r, s) {
  $("mapTitle").textContent = `${r.name}: ${r.from} → ${r.to}`;
  $("mapInfo").textContent = "Nalagam pot …";
  $("mapDlg").showModal();
  if (map) map.remove();
  map = L.map("map");
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { attribution: "© OpenStreetMap" }).addTo(map);
  try {
    let alts, a, b;
    let saved = null;
    try { saved = (await (await fetch("paths.json?_=" + Date.now())).json())[r.id]; } catch {}
    if (saved && saved.alts?.length) {
      ({ from: a, to: b } = saved);
      alts = saved.alts.map((c, i) => ({ geometry: { type: "LineString", coordinates: c }, distance: (saved.info[i]?.km || 0) * 1000, duration: (saved.info[i]?.min || 0) * 60 }));
    } else {
      a = await geocode(r.from);
      b = await geocode(r.to);
      const j = await (await fetch(`https://router.project-osrm.org/route/v1/driving/${a.join(",")};${b.join(",")}?overview=full&geometries=geojson&alternatives=3`)).json();
      alts = j.routes.slice(0, 3);
    }
    const colors = ["#0b5fff", "#2e7d32", "#8e24aa"];
    const group = L.featureGroup().addTo(map);
    [...alts].reverse().forEach((rt, ri) => {
      const i = alts.length - 1 - ri;
      L.geoJSON(rt.geometry, { style: { color: colors[i], weight: i === 0 ? 6 : 4, opacity: 0.85 } }).addTo(group).bindPopup(`Pot ${i + 1}`);
    });
    map.fitBounds(group.getBounds(), { padding: [20, 20] });
    L.marker([a[1], a[0]]).addTo(map).bindPopup("Začetek");
    L.marker([b[1], b[0]]).addTo(map).bindPopup("Cilj");
    for (const e of s.events || []) {
      if (e.lat != null) L.circleMarker([e.lat, e.lon], { color: "#d32f2f", radius: 9 }).addTo(map).bindPopup(esc(e.text));
    }
    const names = ["modra", "zelena", "vijolična"];
    $("mapInfo").innerHTML = alts.map((rt, i) =>
      `<span style="color:${colors[i]}">●</span> Pot ${i + 1} (${names[i]}): ${(rt.distance / 1000).toFixed(1)} km, ~${Math.round(rt.duration / 60)} min`).join("<br>") +
      "<br>Vse poti so pod nadzorom. Rdeče pike so zastoji in nesreče.";
  } catch (e) {
    $("mapInfo").textContent = "Napaka: " + e.message;
  }
}
$("mapClose").onclick = () => $("mapDlg").close();

let timer;
function suggest(input) {
  clearTimeout(timer);
  const q = input.value.trim();
  if (q.length < 3) return;
  timer = setTimeout(async () => {
    try {
      const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=6&addressdetails=0&accept-language=sl&q=${encodeURIComponent(q)}`);
      const list = await r.json();
      $("sugg").innerHTML = list.map((p) => `<option value="${esc(p.display_name)}">`).join("");
    } catch {}
  }, 500);
}
$("rFrom").oninput = (e) => suggest(e.target);
$("rTo").oninput = (e) => suggest(e.target);

$("add").onclick = () => openRoute(null);
$("rCancel").onclick = () => $("routeDlg").close();
$("routeForm").onsubmit = () => {
  const days = [...$("rDays").querySelectorAll("input:checked")].map((i) => Number(i.value));
  const obj = {
    id: editing?.id || "r" + Date.now().toString(36),
    name: $("rName").value.trim(), from: $("rFrom").value.trim(), to: $("rTo").value.trim(),
    days, start: $("rStart").value, end: $("rEnd").value, enabled: $("rEnabled").checked,
  };
  save(editing ? routes.map((r) => (r.id === editing.id ? obj : r)) : [...routes, obj]);
};
$("rDel").onclick = () => { $("routeDlg").close(); if (confirm("Izbrišem pot?")) save(routes.filter((r) => r.id !== editing.id)); };
$("settings").onclick = () => { $("sToken").value = token(); $("setDlg").showModal(); };
$("sClose").onclick = () => $("setDlg").close();
$("setDlg").querySelector("form").onsubmit = () => { localStorage.setItem("gh_token", $("sToken").value.trim()); load(); };

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js");
load();
