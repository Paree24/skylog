/* Skylog — offline night sky observation logger (frontend) */
"use strict";

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const D2R = Math.PI / 180;
const pad = n => String(n).padStart(2, "0");
const store = {
  get(k, d) { try { const v = localStorage.getItem("skylog:" + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("skylog:" + k, JSON.stringify(v)); } catch { /* ignore */ } },
};

/* ------------------------------------------------------------------ state */
const LAYERS = [
  { key: "stars",   label: "Stars",               color: "#ffffff", on: true,  op: 1 },
  { key: "planets", label: "Planets",             color: "#ff9d6b", on: true,  op: 1 },
  { key: "dsos",    label: "Deep-sky objects",    color: "#7ee0c8", on: true,  op: 0.9 },
  { key: "faint",   label: "Stars below limit",   color: "#5b6286", on: true,  op: 0.35 },
  { key: "lines",   label: "Constellation lines", color: "#7d8cff", on: true,  op: 0.7 },
  { key: "cnames",  label: "Constellation names", color: "#b9c1ff", on: true,  op: 0.8 },
  { key: "snames",  label: "Star names",          color: "#f5c86a", on: true,  op: 0.75 },
  { key: "grid",    label: "Alt/Az grid",         color: "#3d4a7a", on: false, op: 0.4 },
  { key: "horizon", label: "Horizon & compass",   color: "#9aa3c7", on: true,  op: 0.9 },
  { key: "sunmoon", label: "Sun & Moon",          color: "#f0e6c8", on: true,  op: 1 },
];
const savedLayers = store.get("layers", {});

const state = {
  lat: 51.5074, lon: -0.1278, place: "London, UK", tz: -new Date().getTimezoneOffset() / 60,
  date: "", minutes: 540, bortle: 5,
  layers: Object.fromEntries(LAYERS.map(l => [l.key, { on: l.on, op: l.op, ...(savedLayers[l.key] || {}) }])),
  highlightLogged: store.get("hlLogged", false),
  showLogged: store.get("showLogged", true),
  optics: { mode: "naked-eye", binoculars: 50, telescope: 200, ...store.get("optics", {}) },
  eyeLimit: { on: false, value: 4.0, ...store.get("eyeLimit", {}) },   // your own naked-eye limit (overrides Bortle's)
  filter: "good", search: "",
  view: { zoom: 1, px: 0, py: 0 },
  sky: null,
  session: null,
  history: [],
  dirty: false,
  selected: null, // {kind, ref}
};
Object.assign(state, store.get("inputs", {}));

/* --------------------------------------------------------------- helpers */
function toast(msg, action) {
  // action: { label, fn } adds a button (e.g. Undo) and keeps the toast up a little longer
  const t = $("#toast");
  t.innerHTML = esc(msg) + (action ? ` <button class="toast-btn">${esc(action.label)}</button>` : "");
  t.style.pointerEvents = action ? "auto" : "none";
  if (action) t.querySelector(".toast-btn").onclick = () => { t.classList.remove("on"); action.fn(); };
  t.classList.add("on");
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove("on"), action ? 6000 : 2400);
}
function localClock(minutes) { const m = (720 + minutes) % 1440; return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`; }
function utcFromInputs() {
  const [y, mo, d] = state.date.split("-").map(Number);
  return new Date(Date.UTC(y, mo - 1, d, 12, 0) + state.minutes * 60e3 - state.tz * 3600e3);
}
function nowToInputs() {
  const shifted = new Date(Date.now() + state.tz * 3600e3); // "local" clock at site, in UTC fields
  let h = shifted.getUTCHours(), mi = shifted.getUTCMinutes();
  const night = new Date(shifted);
  if (h < 12) { night.setUTCDate(night.getUTCDate() - 1); h += 24; }
  state.date = `${night.getUTCFullYear()}-${pad(night.getUTCMonth() + 1)}-${pad(night.getUTCDate())}`;
  state.minutes = Math.round(((h - 12) * 60 + mi) / 5) * 5;
}
function fmtLat(v) { return `${Math.abs(v).toFixed(2)}°${v >= 0 ? "N" : "S"}`; }
function fmtLon(v) { return `${Math.abs(v).toFixed(2)}°${v >= 0 ? "E" : "W"}`; }
function compass(az) { return ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"][Math.round(az / 22.5) % 16]; }
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
// Greek letters spelled out: "γ Ari" -> "Gamma Arietis" (easier to read and to match with other apps)
const GREEK = { "α": "Alpha", "β": "Beta", "γ": "Gamma", "δ": "Delta", "ε": "Epsilon", "ζ": "Zeta", "η": "Eta", "θ": "Theta",
  "ϑ": "Theta", "ι": "Iota", "κ": "Kappa", "λ": "Lambda", "μ": "Mu", "ν": "Nu", "ξ": "Xi", "ο": "Omicron", "π": "Pi",
  "ρ": "Rho", "σ": "Sigma", "ς": "Sigma", "τ": "Tau", "υ": "Upsilon", "φ": "Phi", "ϕ": "Phi", "χ": "Chi", "ψ": "Psi", "ω": "Omega" };
const SUP = { "⁰": "0", "¹": "1", "²": "2", "³": "3", "⁴": "4", "⁵": "5", "⁶": "6", "⁷": "7", "⁸": "8", "⁹": "9" };
function greekWords(text) {
  if (!text) return text;
  return String(text).replace(/([αβγδεζηθϑικλμνξοπρσςτυφϕχψω])([0-9⁰¹²³⁴⁵⁶⁷⁸⁹]*)(?:\s+([A-Z][A-Za-z]{2})\b)?/g, (_, g, n, con) =>
    GREEK[g] + n.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]/g, c => SUP[c]) + (con ? " " + (state.sky?.conById?.get(con)?.gen || con) : ""));
}
function starLabel(s) { return s.name || (s.bayer ? greekWords(`${s.bayer} ${s.con}`) : `HIP ${s.hip}`); }
function bvColor(bv) {
  const stops = [[-0.4, [155, 176, 255]], [0, [202, 215, 255]], [0.4, [248, 247, 255]], [0.6, [255, 244, 234]], [1.0, [255, 214, 165]], [1.5, [255, 178, 98]], [2.0, [255, 140, 60]]];
  bv = Math.max(-0.4, Math.min(2, bv));
  for (let i = 1; i < stops.length; i++) if (bv <= stops[i][0]) {
    const [x0, c0] = stops[i - 1], [x1, c1] = stops[i], t = (bv - x0) / (x1 - x0);
    return c0.map((c, j) => Math.round(c + (c1[j] - c) * t));
  }
  return stops.at(-1)[1];
}

/* ------------------------------------------------------------- data/API */
let skyAbort = null, skyTimer = null;
function requestSky(delay = 40) {
  clearTimeout(skyTimer);
  skyTimer = setTimeout(fetchSky, delay);
}
async function fetchSky() {
  if (!state.date || !isFinite(state.lat) || !isFinite(state.lon)) return;
  skyAbort?.abort(); skyAbort = new AbortController();
  $("#loading").classList.add("on");
  const q = new URLSearchParams({ lat: state.lat, lon: state.lon, utc: utcFromInputs().toISOString(), bortle: state.bortle,
    bino: state.optics.binoculars || 50, scope: state.optics.telescope || 200,
    optics: state.optics.mode,                                   // "visible" = visible with what you're using
    limit: state.eyeLimit.on ? state.eyeLimit.value : "" });     // your own naked-eye limit, if set
  try {
    const r = await fetch("/api/sky?" + q, { signal: skyAbort.signal });
    if (!r.ok) throw new Error((await r.json()).error);
    state.sky = await r.json();
    indexSky();
    renderChips(); renderVisible(); draw(); renderChecklist();
  } catch (e) { if (e.name !== "AbortError") toast("Couldn't compute sky: " + e.message); }
  finally { $("#loading").classList.remove("on"); }
}
function indexSky() {
  const sky = state.sky;
  sky.starByHip = new Map(sky.stars.map(s => [s.hip, s]));
  sky.conById = new Map(sky.constellations.map(c => [c.id, c]));
  // the Moon is drawn by the Sun & Moon layer but can be clicked/logged like a planet
  const m = sky.moon;
  sky.bodies = [...sky.planets, { id: "moon", name: "Moon", alt: m.alt, az: m.az, mag: -12.7 + 2.5 * (1 - m.illum) * 4,
    illum: m.illum, color: "#f0e6c8", vis: m.alt > 0, isMoon: true, phase: m.phase }];
  // "near <constellation>": nearest catalogued star that has a constellation
  const vec = (alt, az) => [Math.cos(alt * D2R) * Math.sin(az * D2R), Math.cos(alt * D2R) * Math.cos(az * D2R), Math.sin(alt * D2R)];
  const starVecs = sky.stars.filter(s => s.con).map(s => [vec(s.alt, s.az), s.con]);
  for (const b of sky.bodies) {
    const v = vec(b.alt, b.az); let best = -2;
    for (const [w, con] of starVecs) { const d = v[0] * w[0] + v[1] * w[1] + v[2] * w[2]; if (d > best) { best = d; b.con = con; } }
    if (best < Math.cos(12 * D2R)) b.con = null;
  }
  sky.bodyById = new Map(sky.bodies.map(b => [b.id, b]));
  sky.dsoById = new Map(sky.dsos.map(d => [d.id, d]));
}
const DSO_COLORS = { cluster: "#9fd0ff", globular: "#ffd88a", galaxy: "#ffa8d2", nebula: "#7ee0c8", planetary: "#9ff0ff" };
// "visible" follows the optics you're logging with
function visWord(v) {
  const o = state.sky?.optics || "naked-eye";
  return v ? (o === "naked-eye" ? "naked-eye visible" : `visible in your ${o === "binoculars" ? "binoculars" : "telescope"}`)
    : (o === "naked-eye" ? "too faint to notice by eye" : `too faint for your ${o === "binoculars" ? "binoculars" : "telescope"}`);
}
const HOW_LABEL = { "naked-eye": "Naked eye", binoculars: "Binoculars", telescope: "Telescope", beyond: "Too faint here" };
async function loadHistory() {
  try { state.history = await (await fetch("/api/observations")).json(); } catch { state.history = []; }
}

/* ------------------------------------------------------ persistence (SQLite) */
// Every change is a small upsert keyed by a client-generated id — the page never
// sends a whole night, so two tabs (or a retry) can't overwrite each other.
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`).replace(/-/g, "");
const sync = { sess: new Map(), items: new Map(), inflight: 0, failed: false, timer: null };
function sessionMeta(s) {
  return { date: s.date, place: s.place, lat: s.lat, lon: s.lon, tz: s.tz, bortle: s.bortle, limit_mag: s.limit_mag };
}
async function api(path, body) {
  sync.inflight++; renderSaveState();
  try {
    const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    sync.failed = false;
    return j;
  } catch (e) { sync.failed = true; throw e; }
  finally { sync.inflight--; renderSaveState(); }
}
function patchSession(fields, s = state.session) {
  const p = sync.sess.get(s.id) || { fields: {} };
  p.meta = sessionMeta(s); Object.assign(p.fields, fields);
  sync.sess.set(s.id, p); scheduleFlush();
}
function patchItem(it, fields, s = state.session, delay) {
  const p = sync.items.get(it.id) || { sid: s.id, fields: {} };
  p.meta = sessionMeta(s); Object.assign(p.fields, fields);
  sync.items.set(it.id, p); scheduleFlush(delay);
}
function scheduleFlush(ms = 700) { clearTimeout(sync.timer); sync.timer = setTimeout(flush, ms); renderSaveState(); }
let flushing = null;
async function flush() {
  clearTimeout(sync.timer);
  if (flushing) { await flushing; if (!sync.sess.size && !sync.items.size) return; }
  const sess = [...sync.sess], items = [...sync.items];
  sync.sess.clear(); sync.items.clear();
  flushing = (async () => {
    const done = new Set();
    try {
      // the server may answer with a different (existing) session id if another tab started this night first
      const adopt = (from, to) => {
        if (to && to !== from && state.session?.id === from) { state.session.id = to; }
        done.add(to || from);
      };
      for (const [sid, p] of sess) { const j = await api(`/api/sessions/${sid}`, { ...p.meta, ...p.fields }); adopt(sid, j.id); }
      for (const [iid, p] of items) { const j = await api(`/api/items/${iid}`, { session_id: p.sid, session: p.meta, fields: p.fields }); adopt(p.sid, j.session_id); }
    } catch (e) {
      // put everything back (newer edits win) and retry shortly — nothing is dropped
      for (const [k, v] of sess) { const n = sync.sess.get(k); sync.sess.set(k, n ? { ...v, ...n, fields: { ...v.fields, ...n.fields } } : v); }
      for (const [k, v] of items) { const n = sync.items.get(k); sync.items.set(k, n ? { ...v, ...n, fields: { ...v.fields, ...n.fields } } : v); }
      toast("Couldn't save (" + e.message + ") — retrying…");
      sync.timer = setTimeout(flush, 4000);
    }
    if (state.session && done.has(state.session.id) && !state.session.persisted) { state.session.persisted = true; renderHistory(); }
    if (done.size) dbCountRefresh();
  })();
  await flushing; flushing = null; renderSaveState();
}
function flushWithBeacon() {
  // page is closing: hand anything still pending to the browser to deliver
  for (const [sid, p] of sync.sess) navigator.sendBeacon?.(`/api/sessions/${sid}`, new Blob([JSON.stringify({ ...p.meta, ...p.fields })], { type: "application/json" }));
  for (const [iid, p] of sync.items) navigator.sendBeacon?.(`/api/items/${iid}`, new Blob([JSON.stringify({ session_id: p.sid, session: p.meta, fields: p.fields })], { type: "application/json" }));
  sync.sess.clear(); sync.items.clear();
}
async function refreshFromServer() {
  // pick up what other tabs (or windows) saved
  await flush();
  await loadHistory();
  const cur = state.session;
  if (cur?.persisted) {
    const fresh = state.history.find(h => h.id === cur.id);
    if (fresh) state.session = { ...structuredClone(fresh), persisted: true };
  }
  ensureSession(); renderLog(); renderHistory(); renderVisible(); draw();
}

/* ------------------------------------------------------------ sessions */
function sameSite(s) { return Math.abs(s.lat - state.lat) < 0.5 && Math.abs(s.lon - state.lon) < 0.5; }
function findExistingSession() {
  // if several exist for the same night & site (older versions could create those), use the fullest
  return state.history.filter(s => s.date === state.date && sameSite(s)).sort((a, b) => b.items.length - a.items.length)[0];
}
function ensureSession() {
  const cur = state.session;
  if (cur && cur.date === state.date && sameSite(cur)) {
    if (!cur.persisted) {   // another tab may have started this night meanwhile — join it
      const ex = findExistingSession();
      if (ex) { state.session = { ...structuredClone(ex), persisted: true }; renderLog(); }
    }
    syncSessionMeta(); return;
  }
  const existing = findExistingSession();
  state.session = existing ? { ...structuredClone(existing), persisted: true } : {
    id: uid(), persisted: false,
    date: state.date, place: state.place, lat: state.lat, lon: state.lon, tz: state.tz,
    bortle: state.bortle, limit_mag: null, seeing: 0, transparency: 0, notes: "", start: "", end: "", items: [],
  };
  syncSessionMeta(); renderLog();
}
function syncSessionMeta() {
  const s = state.session; if (!s) return;
  // (limit_mag is recorded when something is logged — the sky shown here may still be the previous one)
  const next = { place: state.place, lat: state.lat, lon: state.lon, tz: state.tz, bortle: state.bortle };
  const changed = Object.keys(next).some(k => s[k] !== next[k]);
  Object.assign(s, next);
  if (changed && s.persisted) patchSession(next);
}
/* optics the next observation is made with */
const OPTICS = { "naked-eye": "Naked eye", binoculars: "Binoculars", telescope: "Telescope" };
function opticsLabel(o, ap) { return o === "naked-eye" || !o ? "naked eye" : `${OPTICS[o].toLowerCase()}${ap ? ` ${+ap} mm` : ""}`; }
function currentOptics() {
  const m = state.optics.mode;
  return { optics: m, aperture_mm: m === "naked-eye" ? null : +state.optics[m] || null };
}
function loggedItem(kind, ref, optics = state.optics.mode) {
  return state.session?.items.find(i => i.kind === kind && i.ref === ref && (i.optics || "naked-eye") === optics);
}
function isLogged(kind, ref) { return !!loggedItem(kind, ref); }
function loggedSets() {
  // the map marks everything in the log as currently filtered (all nights by default) plus tonight's fresh entries
  const cons = new Set(), stars = new Set(), planets = new Set(), dsos = new Set();
  const sets = { constellation: cons, star: stars, planet: planets, dso: dsos };
  for (const k of logList.data?.refs || []) {
    const i = k.indexOf(":"), kind = k.slice(0, i), ref = k.slice(i + 1);
    sets[kind]?.add(kind === "star" ? +ref : ref);
  }
  const f = db.f, tonightShown = !f.session || f.session === state.session?.id;
  if (tonightShown && f.status !== "removed")
    for (const i of state.session?.items || [])
      if ((!f.kind || i.kind === f.kind) && (!f.optics || (i.optics || "naked-eye") === f.optics)) sets[i.kind]?.add(i.ref);
  return { cons, stars, planets, dsos };
}
function mapLoggedSets() {
  // what the *map* marks as logged; empty when "Mark logged objects" is off (the log itself is untouched)
  if (!state.showLogged && !state.highlightLogged) return { cons: new Set(), stars: new Set(), planets: new Set(), dsos: new Set() };
  return loggedSets();
}
function lookup(kind, ref) {
  const sky = state.sky;
  return kind === "constellation" ? sky.conById.get(ref) : kind === "planet" ? sky.bodyById.get(ref)
    : kind === "dso" ? sky.dsoById.get(ref) : sky.starByHip.get(ref);
}
function afterLogChange() {
  renderLog(); renderVisible(); draw(); renderChecklist();
  if (popover.cur) openPopover(popover.cur);
}
function toggleLog(kind, ref) {
  // "+" adds an observation with the current optics; if it's already logged with them, "✓" removes it (undoable)
  const existing = loggedItem(kind, ref);
  if (existing) return removeItem(existing);
  addItem(kind, ref);
}
function addItem(kind, ref) {
  const s = state.session, obj = lookup(kind, ref);
  if (!obj) return;
  const it = {
    id: uid(), kind, ref, name: kind === "star" ? starLabel(obj) : obj.name,
    time: localClock(state.minutes), utc: utcFromInputs().toISOString(),
    alt: +obj.alt.toFixed(1), az: +obj.az.toFixed(1),
    ...(kind !== "constellation" ? { mag: +obj.mag.toFixed(1), con: obj.con || "" } : {}),
    ...(kind === "dso" ? { desig: obj.desig, type: obj.kind, seen_with: obj.how } : {}),
    ...currentOptics(), notes: "",
  };
  s.items.push(it);
  if (state.sky && s.limit_mag !== state.sky.limit_mag) {   // the sky's limit at the time you logged
    s.limit_mag = state.sky.limit_mag;
    if (s.persisted) patchSession({ limit_mag: s.limit_mag });
  }
  const { id, ...fields } = it;
  patchItem(it, fields, s, 0);   // save right away
  // logged "by eye" but fainter than you'd notice here? Probably Logging with was left on Eye
  const tooFaintForEye = it.optics === "naked-eye" && state.sky?.optics === "naked-eye" &&
    (kind === "dso" ? obj.how !== "naked-eye" : kind !== "constellation" && !obj.vis);
  if (tooFaintForEye) toast(`Logged ${it.name} by eye, but it's fainter than you'd usually notice here — binoculars or telescope?`,
    { label: "Change", fn: () => showInLog(it.id) });
  else toast(`Logged ${it.name}${it.optics !== "naked-eye" ? " · " + opticsLabel(it.optics, it.aperture_mm) : ""} ✦`,
    { label: "Edit", fn: () => showInLog(it.id) });
  afterLogChange();
}
async function removeItem(it) {
  const s = state.session;
  const idx = s.items.findIndex(i => i.id === it.id); if (idx < 0) return;
  s.items.splice(idx, 1); afterLogChange();
  try {
    await flush();                                  // make sure the add reached the database first
    await api(`/api/items/${it.id}/delete`);        // soft delete — restorable
  } catch { toast("Couldn't remove — it's still saved"); s.items.splice(idx, 0, it); afterLogChange(); return; }
  dbCountRefresh();
  toast(`Removed ${it.name}`, { label: "Undo", fn: () => restoreItem(it, s) });
}
async function restoreItem(it, s = state.session) {
  try {
    const back = await api(`/api/items/${it.id}/restore`);
    if (s === state.session && !s.items.some(i => i.id === it.id)) s.items.push({ ...it, ...back });
    toast(`Restored ${it.name}`); afterLogChange(); dbCountRefresh();
  } catch (e) { toast("Couldn't restore: " + e.message); }
}

/* ============================================================ CANVAS */
const canvas = $("#sky");
let ctx = canvas.getContext("2d");   // swapped temporarily when rendering an image export
let W = 0, H = 0, DPR = 1, hitStars = [], hitLabels = [], hitBodies = [], hitDsos = [];
new ResizeObserver(() => {
  const r = canvas.getBoundingClientRect();
  DPR = window.devicePixelRatio || 1; W = r.width; H = r.height;
  canvas.width = W * DPR; canvas.height = H * DPR; draw();
}).observe(canvas);

function geom() {
  const R = Math.min(W, H) / 2 * 0.9 * state.view.zoom;
  return { R, cx: W / 2 + state.view.px, cy: H / 2 + state.view.py };
}
function proj(alt, az, g) {
  const r = g.R * Math.tan((90 - alt) * D2R / 2);
  return [g.cx - r * Math.sin(az * D2R), g.cy - r * Math.cos(az * D2R)];
}
function skyColors() {
  const sun = state.sky?.sun.alt ?? -30, b = state.bortle;
  const t = Math.max(0, Math.min(1, (sun + 18) / 18));       // 0 night → 1 sunset
  const day = Math.max(0, Math.min(1, (sun + 2) / 8));
  const mix = (a, c, k) => a.map((v, i) => Math.round(v + (c[i] - v) * k));
  let zen = mix([0, 0, 0], [30, 48, 105], t); zen = mix(zen, [90, 150, 225], day);
  let hor = mix([0, 0, 0], [170, 105, 80], t * (1 - day)); hor = mix(hor, [170, 205, 240], day);
  const glow = (b - 1) / 8; // light-pollution dome: faint glow only near the horizon
  hor = mix(hor, [70, 48, 30], glow * 0.5 * (1 - day));
  return { zen: `rgb(${zen})`, hor: `rgb(${hor})` };
}

/* ---------- collision-free labels ---------- */
let labelQ = [];
const ZOOM_MAX = 80;
/* spatial hash so labels can avoid thousands of dots / line samples quickly */
const CELL = 24;
class BoxGrid {
  constructor() { this.m = new Map(); }
  *cells(b) {
    const x0 = Math.floor(b[0] / CELL), x1 = Math.floor((b[0] + b[2]) / CELL);
    const y0 = Math.floor(b[1] / CELL), y1 = Math.floor((b[1] + b[3]) / CELL);
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) yield (x + 4096) * 8192 + (y + 4096);
  }
  add(b) { for (const k of this.cells(b)) { let a = this.m.get(k); if (!a) this.m.set(k, a = []); a.push(b); } }
  hits(b) {
    for (const k of this.cells(b)) {
      const a = this.m.get(k); if (!a) continue;
      for (const o of a) if (b[0] < o[0] + o[2] && b[0] + b[2] > o[0] && b[1] < o[1] + o[3] && b[1] + b[3] > o[1]) return true;
    }
    return false;
  }
}
let dotGrid = new BoxGrid(), lineGrid = new BoxGrid();
function zs(p) { return Math.pow(Math.min(state.view.zoom, 8), p); }   // symbol growth, capped
function pxPerDeg(alt, g) {                                             // local stereographic scale
  const c = Math.cos((90 - Math.max(alt, 0)) * D2R / 2);
  return g.R / 2 * D2R / (c * c);
}
function queueLabel(l) { labelQ.push(l); }
function addObstacle(x, y, r) { if (x > -r && y > -r && x < W + r && y < H + r) dotGrid.add([x - r, y - r, 2 * r, 2 * r]); }
function addLineObstacle(x1, y1, x2, y2) {
  // sample the segment every ~6px (only the on-screen part) as tiny boxes
  const len = Math.hypot(x2 - x1, y2 - y1), n = Math.min(4000, Math.ceil(len / 6));
  for (let i = 0; i <= n; i++) {
    const t = n ? i / n : 0, x = x1 + (x2 - x1) * t, y = y1 + (y2 - y1) * t;
    if (x < -4 || y < -4 || x > W + 4 || y > H + 4) continue;
    lineGrid.add([x - 1.5, y - 1.5, 3, 3]);
  }
}
function placeLabels(g) {
  if (suppressLabels) return;
  labelQ.sort((a, b) => b.pri - a.pri);
  const placed = new BoxGrid();
  ctx.textAlign = "left"; ctx.textBaseline = "top"; ctx.lineJoin = "round";
  const inDome = (px, py) => Math.hypot(px - g.cx, py - g.cy) < g.R - 2;
  for (const l of labelQ) {
    // labels that are nearly invisible (dimmed by "highlight logged") don't compete for space
    if (!l.force && l.a != null && l.a < 0.12) continue;
    ctx.font = l.font; ctx.letterSpacing = l.spacing || "0px";
    const w = ctx.measureText(l.text).width, h = l.px + 2, x = l.x, y = l.y;
    let cands;
    if (l.center) {
      cands = [];
      for (const dy of [0, 1, -1, 2, -2, 3, -3]) for (const dx of [0, -0.35, 0.35, -0.7, 0.7])
        cands.push([x - w / 2 + dx * w, y - h / 2 + dy * h * 0.9]);
      const vx = g.cx - x, vy = g.cy - y, n = Math.hypot(vx, vy) || 1;   // slide toward the zenith
      for (const k of [20, 40, 60, 80]) cands.push([x + vx / n * k - w / 2, y + vy / n * k - h / 2]);
    } else {
      cands = [];
      for (const f of [1, 1.9, 2.9]) {   // three rings of positions, nearest first
        const gap = (l.r || 0) + 3 + (f - 1) * 7, d = gap * 0.72;
        cands.push([x + gap, y - h / 2], [x + d, y - d - h], [x + d, y + d], [x - gap - w, y - h / 2],
          [x - w / 2, y - gap - h], [x - w / 2, y + gap], [x - d - w, y - d - h], [x - d - w, y + d]);
      }
    }
    const ok = (bx, by) => bx >= 2 && by >= 2 && bx + w <= W - 2 && by + h <= H - 2 &&
      inDome(bx, by) && inDome(bx + w, by) && inDome(bx, by + h) && inDome(bx + w, by + h);
    // tiers: avoid labels+dots+lines → labels+dots → (constellation names only) labels
    const tiers = l.center ? [[placed, dotGrid, lineGrid], [placed, dotGrid], [placed]] : [[placed, dotGrid, lineGrid], [placed, dotGrid]];
    let spot = null;
    for (const grids of tiers) {
      for (const [bx, by] of cands) {
        if (!ok(bx, by)) continue;
        const box = [bx - 1, by - 1, w + 2, h + 2];
        if (grids.some(gr => gr.hits(box))) continue;
        spot = [bx, by, box]; break;
      }
      if (spot) break;
    }
    if (!spot && l.force) { const [bx, by] = cands[0]; spot = [bx, by, [bx, by, w, h]]; }
    if (!spot) continue;
    // dark halo keeps text readable where it has to cross a line
    ctx.strokeStyle = "rgba(0,0,0,0.9)"; ctx.lineWidth = 3;
    ctx.strokeText(l.text, spot[0], spot[1]);
    ctx.fillStyle = l.color;
    ctx.fillText(l.text, spot[0], spot[1]);
    placed.add(spot[2]);
    if (l.con) hitLabels.push({ x: spot[0] - 3, y: spot[1] - 3, w: w + 6, h: h + 6, con: l.con });
  }
  ctx.letterSpacing = "0px"; ctx.textBaseline = "alphabetic";
}

function draw() {
  if (!W) return;
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = "#000"; ctx.fillRect(0, 0, W, H);
  const sky = state.sky; if (!sky) return;
  const g = geom(), L = state.layers;
  const { cons: logCons, stars: logStars, planets: logPlanets } = mapLoggedSets();
  const hl = state.highlightLogged;
  const dimF = 0.1; // opacity multiplier for non-logged when highlighting
  hitStars = []; hitLabels = []; hitBodies = []; hitDsos = [];
  labelQ = []; dotGrid = new BoxGrid(); lineGrid = new BoxGrid();
  const font = getComputedStyle(document.body).fontFamily;

  // ---- sky dome background
  const c = skyColors();
  const grad = ctx.createRadialGradient(g.cx, g.cy, 0, g.cx, g.cy, g.R);
  grad.addColorStop(0, c.zen); grad.addColorStop(0.75, c.zen); grad.addColorStop(1, c.hor);
  ctx.save();
  ctx.beginPath(); ctx.arc(g.cx, g.cy, g.R, 0, Math.PI * 2); ctx.fillStyle = grad; ctx.fill();
  ctx.clip();

  // ---- grid
  if (L.grid.on) {
    ctx.strokeStyle = `rgba(110,130,200,${L.grid.op})`; ctx.lineWidth = 0.8;
    ctx.setLineDash([3, 5]);
    for (const a of [15, 30, 45, 60, 75]) {
      const r = g.R * Math.tan((90 - a) * D2R / 2);
      ctx.beginPath(); ctx.arc(g.cx, g.cy, r, 0, Math.PI * 2); ctx.stroke();
    }
    for (let az = 0; az < 360; az += 30) {
      const [x, y] = proj(0, az, g); ctx.beginPath(); ctx.moveTo(g.cx, g.cy); ctx.lineTo(x, y); ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.fillStyle = `rgba(150,165,220,${L.grid.op})`; ctx.font = "10px " + getComputedStyle(document.body).fontFamily;
    for (const a of [30, 60]) { const [x, y] = proj(a, 180, g); ctx.fillText(a + "°", x + 3, y - 3); }
  }

  // ---- constellation lines
  if (L.lines.on) {
    for (const con of sky.constellations) {
      const logged = logCons.has(con.id), sel = state.selected?.kind === "constellation" && state.selected.ref === con.id;
      let op = L.lines.op * (hl && !logged ? dimF : 1);
      if (con.status === "below") continue;
      ctx.strokeStyle = logged || sel ? `rgba(245,200,106,${Math.min(1, op + (sel ? .3 : .15))})` : `rgba(125,140,255,${op})`;
      ctx.lineWidth = logged || sel ? 1.8 : 1.1;
      ctx.beginPath();
      for (const seg of con.lines) {
        let prev = null;
        for (const [alt, az] of seg) {
          const p = proj(alt, az, g);
          if (prev && (alt > -25 || prev[2] > -25)) {
            ctx.moveTo(prev[0], prev[1]); ctx.lineTo(p[0], p[1]);
            if (op >= 0.12 && (alt > 0 || prev[2] > 0)) addLineObstacle(prev[0], prev[1], p[0], p[1]);
          }
          prev = [p[0], p[1], alt];
        }
      }
      ctx.stroke();
    }
  }

  // ---- deep-sky objects (under the stars)
  const { dsos: logDsos } = mapLoggedSets();
  if (L.dsos.on) {
    for (const d of sky.dsos) {
      if (d.alt < 0) continue;
      const loggedD = logDsos.has(d.id), sel = state.selected?.kind === "dso" && state.selected.ref === d.id;
      if ((d.how === "telescope" || d.how === "beyond") && !loggedD && !sel && state.view.zoom < 3) continue;
      const [x, y] = proj(d.alt, d.az, g);
      if (x < -60 || y < -60 || x > W + 60 || y > H + 60) continue;
      let a = L.dsos.op * (d.how === "naked-eye" ? 1 : d.how === "binoculars" ? 0.45 : d.how === "telescope" ? 0.25 : 0.14);
      if (hl && !loggedD) a *= dimF;
      const col = loggedD || sel ? "#f5c86a" : DSO_COLORS[d.group] || "#9fd0ff";
      const rgb = [1, 3, 5].map(i => parseInt(col.slice(i, i + 2), 16)).join(",");
      const r = Math.max(4.5, d.size / 60 / 2 * pxPerDeg(d.alt, g));  // true angular size
      ctx.strokeStyle = `rgba(${rgb},${a})`; ctx.lineWidth = loggedD || sel ? 1.6 : 1.1;
      ctx.fillStyle = `rgba(${rgb},${a * 0.1})`;
      ctx.beginPath();
      if (d.group === "galaxy") {
        ctx.ellipse(x, y, r, Math.max(2.5, r * Math.min(1, d.size2 / d.size)), -0.5, 0, Math.PI * 2);
        ctx.fill(); ctx.stroke();
      } else if (d.group === "nebula") {
        ctx.roundRect ? ctx.roundRect(x - r, y - r, 2 * r, 2 * r, r * 0.35) : ctx.rect(x - r, y - r, 2 * r, 2 * r);
        ctx.fill(); ctx.stroke();
      } else if (d.group === "globular") {
        ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(x - r, y); ctx.lineTo(x + r, y); ctx.moveTo(x, y - r); ctx.lineTo(x, y + r); ctx.stroke();
      } else if (d.group === "planetary") {
        ctx.arc(x, y, r * 0.7, 0, Math.PI * 2); ctx.stroke();
        ctx.beginPath(); for (const k of [0, 1, 2, 3]) { const t = k * Math.PI / 2; ctx.moveTo(x + Math.cos(t) * r * .7, y + Math.sin(t) * r * .7); ctx.lineTo(x + Math.cos(t) * r * 1.3, y + Math.sin(t) * r * 1.3); } ctx.stroke();
      } else { // open cluster: dotted circle
        ctx.setLineDash([2, 3]); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); ctx.setLineDash([]);
      }
      hitDsos.push({ x, y, r: Math.max(r, 7), d });
      if (r <= 30 && a >= 0.1) addObstacle(x, y, r + 1);   // small symbols block labels; big ones may hold labels inside
      // labels: brighter objects first; more appear as you zoom (placer drops any that would overlap)
      const named = d.name !== d.id;
      const magCut = 4.0 + Math.log2(state.view.zoom) * 1.5;
      if (loggedD || sel || (d.how === "naked-eye" && d.mag <= magCut) || ((d.how === "naked-eye" || d.how === "binoculars") && state.view.zoom > 2.5) || state.view.zoom > 4) {
        const big = r > 40;  // large on screen: label inside, near the top edge
        queueLabel({ text: named ? d.name : d.id, x, y: big ? y - r * 0.8 : y, r: big ? 0 : r, center: big, px: 10.5,
          font: `${loggedD || sel ? 700 : 400} 10.5px ${font}`, color: `rgba(${rgb},${Math.min(1, a * 1.1)})`,
          pri: (loggedD || sel ? 2000 : 0) + (d.how === "naked-eye" ? 760 : 400) - d.mag * 20, force: loggedD || sel, a });
      }
    }
  }

  // ---- stars
  // stars are sized and brightened against what the optics you're using reach (catalogue goes to ~6.5),
  // so with binoculars or a telescope the stars they show are drawn clearly, not as faint specks
  const lim = Math.max(sky.limit_mag, Math.min(sky.optics_limit ?? sky.limit_mag, 6.5));
  if (L.stars.on || L.faint.on) {
    for (const s of sky.stars) {
      if (s.alt < 0) continue;
      const [x, y] = proj(s.alt, s.az, g);
      if (x < -10 || y < -10 || x > W + 10 || y > H + 10) continue;
      const loggedS = logStars.has(s.hip), inLoggedCon = logCons.has(s.con);
      const emph = loggedS || inLoggedCon;
      let a, r;
      if (s.vis) {
        if (!L.stars.on) continue;
        r = Math.max(0.6, (Math.min(lim, 6.5) + 1.2 - s.mag) * 0.62) * zs(0.35);
        a = L.stars.op * Math.min(1, 0.45 + (lim - s.mag) * 0.25);
      } else {
        if (!L.faint.on) continue;
        r = 0.7 * zs(0.3); a = L.faint.op * 0.6;
      }
      if (hl && !emph) a *= dimF * 1.5;
      const [cr, cg, cb] = bvColor(s.bv);
      if (s.vis && s.mag < 1.6 && a > 0.3) {
        const gl = ctx.createRadialGradient(x, y, 0, x, y, r * 4.5);
        gl.addColorStop(0, `rgba(${cr},${cg},${cb},${0.35 * a})`); gl.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = gl; ctx.beginPath(); ctx.arc(x, y, r * 4.5, 0, Math.PI * 2); ctx.fill();
      }
      ctx.fillStyle = `rgba(${cr},${cg},${cb},${a})`;
      ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
      if (loggedS || (state.selected?.kind === "star" && state.selected.ref === s.hip)) {
        ctx.strokeStyle = "rgba(245,200,106,.95)"; ctx.lineWidth = 1.4;
        ctx.beginPath(); ctx.arc(x, y, r + 4, 0, Math.PI * 2); ctx.stroke();
      }
      hitStars.push({ x, y, r: Math.max(r, 3), s });
      // prominent dots block labels; tiny faint ones don't (the text halo covers them). More dots count as you zoom in.
      if (s.vis && a >= 0.1 && s.mag < 3 + Math.log2(state.view.zoom) * 1.5) addObstacle(x, y, r + 1.5);
    }
  }

  // ---- star names
  if (L.snames.on) {
    const magCut = 1.6 + Math.log2(state.view.zoom) * 1.3;
    for (const s of sky.stars) {
      const loggedS = logStars.has(s.hip), sel = state.selected?.kind === "star" && state.selected.ref === s.hip;
      if (!s.name || s.alt < 0 || (!loggedS && !sel && (!s.vis || s.alt < 2))) continue;
      if (s.mag > magCut && !loggedS && !sel) continue;
      const a = L.snames.op * (hl && !loggedS && !logCons.has(s.con) ? dimF : 1);
      const [x, y] = proj(s.alt, s.az, g);
      if (x < 0 || y < 0 || x > W || y > H) continue;
      const r = Math.max(0.6, (Math.min(lim, 6.5) + 1.2 - s.mag) * 0.62) * zs(0.35);
      queueLabel({ text: s.name, x, y, r, px: 11, font: `${loggedS || sel ? 700 : 400} 11px ${font}`,
        color: loggedS || sel ? `rgba(245,200,106,${Math.max(a, .9)})` : `rgba(245,214,150,${a})`,
        pri: (loggedS || sel ? 2000 : 0) + 800 - s.mag * 40, force: loggedS || sel, a });
    }
  }

  // ---- constellation names
  if (L.cnames.on) {
    for (const con of sky.constellations) {
      if (con.status === "below") continue;
      let alt = con.alt, az = con.az;
      if (alt < 3) { // place at mean of above-horizon vertices
        const up = con.lines.flat().filter(p => p[0] > 3); if (!up.length) continue;
        alt = up.reduce((t, p) => t + p[0], 0) / up.length;
        const sx = up.reduce((t, p) => t + Math.sin(p[1] * D2R), 0), cx = up.reduce((t, p) => t + Math.cos(p[1] * D2R), 0);
        az = (Math.atan2(sx, cx) / D2R + 360) % 360;
      }
      const logged = logCons.has(con.id);
      if (con.rank > 2 && state.view.zoom < 1.4 && !logged && con.status !== "visible") continue;
      const [x, y] = proj(alt, az, g);
      const sel = state.selected?.kind === "constellation" && state.selected.ref === con.id;
      let a = L.cnames.op * (con.status === "visible" ? 1 : 0.55);
      if (hl && !logged) a *= dimF;
      const px = con.rank === 1 ? 11.5 : 10.5;
      queueLabel({ text: con.name.toUpperCase(), x, y, center: true, px, spacing: "1.5px", con,
        font: `${logged || sel ? 700 : 400} ${px}px ${font}`,
        color: logged || sel ? `rgba(245,200,106,${Math.max(a, .95)})` : `rgba(185,193,255,${a})`,
        pri: (logged || sel ? 2000 : 0) + 600 + (con.rank === 1 ? 20 : 0) + (con.status === "visible" ? 10 : 0), force: logged || sel, a });
    }
  }

  // ---- sun & moon
  if (L.sunmoon.on) {
    const op = L.sunmoon.op;
    const m = sky.moon;
    if (m.alt > -2) {
      const [x, y] = proj(m.alt, m.az, g), r = Math.max(9 * zs(.3), 0.26 * pxPerDeg(m.alt, g));
      const gl = ctx.createRadialGradient(x, y, 0, x, y, r * 5);
      gl.addColorStop(0, `rgba(240,230,200,${0.25 * op * m.illum})`); gl.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = gl; ctx.beginPath(); ctx.arc(x, y, r * 5, 0, Math.PI * 2); ctx.fill();
      drawMoon(x, y, r, m.elong, op);
      addObstacle(x, y, r);
      queueLabel({ text: `Moon · ${Math.round(m.illum * 100)}%`, x, y, r, px: 11, font: `400 11px ${font}`,
        color: `rgba(240,230,200,${op * .85})`, pri: 950 });
    }
    const sn = sky.sun;
    if (sn.alt > -2) {
      const [x, y] = proj(sn.alt, sn.az, g);
      const rs = Math.max(10, 0.27 * pxPerDeg(sn.alt, g));
      ctx.fillStyle = `rgba(255,210,120,${op})`; ctx.beginPath(); ctx.arc(x, y, rs, 0, Math.PI * 2); ctx.fill();
      addObstacle(x, y, rs);
      queueLabel({ text: "Sun", x, y, r: rs, px: 11, font: `400 11px ${font}`, color: `rgba(255,230,180,${op})`, pri: 960 });
    }
  }
  // ---- planets
  if (L.planets.on) {
    const { planets: logP } = mapLoggedSets();
    for (const p of sky.planets) {
      if (p.alt < -1) continue;
      const [x, y] = proj(p.alt, p.az, g);
      const loggedP = logP.has(p.id), sel = state.selected?.kind === "planet" && state.selected.ref === p.id;
      let a = L.planets.op * (p.vis ? 1 : 0.4);
      if (hl && !loggedP) a *= dimF * 1.5;
      const r = Math.max(2.4, Math.min(6, 3 - p.mag * 0.7)) * zs(0.3);
      const col = p.color, rgb = [1, 3, 5].map(i => parseInt(col.slice(i, i + 2), 16)).join(",");
      if (p.vis) {
        const gl = ctx.createRadialGradient(x, y, 0, x, y, r * 4);
        gl.addColorStop(0, `rgba(${rgb},${0.45 * a})`); gl.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = gl; ctx.beginPath(); ctx.arc(x, y, r * 4, 0, Math.PI * 2); ctx.fill();
      }
      ctx.fillStyle = `rgba(${rgb},${a})`; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
      if (p.id === "saturn") {
        ctx.strokeStyle = `rgba(${rgb},${a * .9})`; ctx.lineWidth = 1.2;
        ctx.beginPath(); ctx.ellipse(x, y, r * 2.1, r * 0.7, -0.35, 0, Math.PI * 2); ctx.stroke();
      }
      if (loggedP || sel) {
        ctx.strokeStyle = "rgba(245,200,106,.95)"; ctx.lineWidth = 1.4;
        ctx.beginPath(); ctx.arc(x, y, r + 5, 0, Math.PI * 2); ctx.stroke();
      }
      addObstacle(x, y, p.id === "saturn" ? r * 2.1 : r + 1);
      queueLabel({ text: p.name, x, y, r: p.id === "saturn" ? r * 2.1 : r + 2, px: 11.5, font: `700 11.5px ${font}`,
        color: loggedP || sel ? `rgba(245,200,106,${Math.max(a, .95)})` : `rgba(${rgb},${Math.min(1, a * 1.1)})`,
        pri: (loggedP || sel ? 2000 : 0) + 900 - p.mag * 10, force: loggedP || sel, a });
      hitBodies.push({ x, y, r: r + 3, b: p });
    }
  }
  if (L.sunmoon.on && sky.moon.alt > -2) {
    const [x, y] = proj(sky.moon.alt, sky.moon.az, g);
    const rm = Math.max(9 * zs(.3), 0.26 * pxPerDeg(sky.moon.alt, g));
    hitBodies.push({ x, y, r: rm + 3, b: sky.bodyById.get("moon") });
    if (logPlanets.has("moon")) {
      ctx.strokeStyle = "rgba(245,200,106,.95)"; ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.arc(x, y, rm + 4, 0, Math.PI * 2); ctx.stroke();
    }
  }
  placeLabels(g);
  ctx.restore();

  // ---- horizon ring and compass
  if (L.horizon.on) {
    const op = L.horizon.op;
    ctx.strokeStyle = `rgba(154,163,199,${op * .6})`; ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.arc(g.cx, g.cy, g.R, 0, Math.PI * 2); ctx.stroke();
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    for (let az = 0; az < 360; az += 15) {
      const major = az % 90 === 0, mid = az % 45 === 0;
      const r1 = g.R, r2 = g.R + (major ? 10 : mid ? 7 : 4), s = Math.sin(az * D2R), c2 = Math.cos(az * D2R);
      ctx.beginPath(); ctx.moveTo(g.cx - r1 * s, g.cy - r1 * c2); ctx.lineTo(g.cx - r2 * s, g.cy - r2 * c2); ctx.stroke();
      if (mid) {
        const lab = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][az / 45], rr = g.R + 22;
        ctx.font = `${major ? 700 : 500} ${major ? 14 : 11}px ${font}`;
        ctx.fillStyle = az === 0 ? `rgba(255,107,138,${op})` : `rgba(200,207,235,${op * (major ? 1 : .7)})`;
        ctx.fillText(lab, g.cx - rr * s, g.cy - rr * c2);
      }
    }
    ctx.textAlign = "left"; ctx.textBaseline = "alphabetic";
  }
}

function drawMoon(x, y, r, elong, op) {
  // lit fraction drawn with a terminator ellipse; waxing = lit on the west (right in this view is W)
  ctx.save();
  ctx.fillStyle = `rgba(40,42,55,${op})`; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
  const k = Math.cos(elong * D2R); // 1 new, -1 full
  const waxing = elong < 180;
  ctx.fillStyle = `rgba(240,232,205,${op})`;
  ctx.beginPath();
  const side = waxing ? 1 : -1; // lit limb toward the sun: waxing → west → right side (+x)
  ctx.arc(x, y, r, -Math.PI / 2, Math.PI / 2, side < 0);
  ctx.ellipse(x, y, Math.abs(k) * r, r, 0, Math.PI / 2, -Math.PI / 2, (k > 0) === (side > 0) ? true : false);
  ctx.fill();
  ctx.restore();
}

/* ------------------------------------------------------- interactions */
const tooltip = $("#tooltip"), popover = $("#popover");
function hitTest(mx, my) {
  for (const h of hitBodies) if (Math.hypot(h.x - mx, h.y - my) <= h.r + 4) return { kind: "planet", ref: h.b.id };
  for (const l of hitLabels) if (mx >= l.x && mx <= l.x + l.w && my >= l.y && my <= l.y + l.h) return { kind: "constellation", ref: l.con.id };
  // stars under the click, nearest first
  const cands = [];
  for (const h of hitStars) {
    if (!(h.s.vis || state.layers.faint.on)) continue;
    const d = Math.hypot(h.x - mx, h.y - my) - h.r * 0.5;
    if (d < 12) cands.push({ h, d });
  }
  cands.sort((a, b) => a.d - b.d);
  let best = cands[0]?.h || null;
  // overlapping stars (e.g. faint 35 Leo right beside Adhafera): a clearly brighter one next to the nearest
  // wins, because that's almost always the star you meant; the others are offered in the popover
  for (const c of cands) if (best && c.d < cands[0].d + 6 && c.h.s.mag < best.s.mag - 1) best = c.h;
  const near = best ? cands.filter(c => c.h !== best && c.d < cands[0].d + 8).slice(0, 3).map(c => c.h.s.hip) : [];
  let bestD = null, bdd = Infinity;
  for (const h of hitDsos) { const dd = Math.hypot(h.x - mx, h.y - my); if (dd <= h.r + 3 && dd < bdd) { bdd = dd; bestD = h; } }
  const starDist = best ? Math.hypot(best.x - mx, best.y - my) : Infinity;
  if (bestD && (bdd <= starDist || starDist > 6)) return { kind: "dso", ref: bestD.d.id };
  if (best) return { kind: "star", ref: best.s.hip, near };
  return null;
}
function describe(hit) {
  const sky = state.sky;
  if (hit.kind === "dso") {
    const d = sky.dsoById.get(hit.ref), con = sky.conById.get(d.con);
    const size = d.size >= 60 ? `${(d.size / 60).toFixed(1)}°` : `${d.size}′`;
    return {
      title: d.name,
      meta: [`${d.kind} · ${d.desig}`, `mag ${d.mag.toFixed(1)} · ${size} across`,
        d.how === "beyond" ? `Too faint for this sky, even in a ${state.optics.telescope || 200} mm telescope — try a darker site`
          : `${HOW_LABEL[d.how]}${d.how === "naked-eye" ? " — visible tonight" : d.how === "binoculars" ? " needed here tonight" : " needed"}`,
        `Alt ${d.alt.toFixed(1)}° · Az ${d.az.toFixed(1)}° (${compass(d.az)})`, con ? `in ${con.name}` : ""].filter(Boolean),
      d, con,
    };
  }
  if (hit.kind === "planet") {
    const b = sky.bodyById.get(hit.ref), con = b.con && sky.conById.get(b.con);
    return {
      title: b.name,
      meta: [b.isMoon ? `${b.phase} · ${Math.round(b.illum * 100)}% lit` : `Planet · mag ${b.mag.toFixed(1)} · ${visWord(b.vis)}`,
        b.isMoon ? "" : `${b.dist_au.toFixed(2)} AU away · ${Math.round(b.illum * 100)}% lit · ${b.elong.toFixed(0)}° from Sun`,
        `Alt ${b.alt.toFixed(1)}° · Az ${b.az.toFixed(1)}° (${compass(b.az)})`, con ? `near ${con.name}` : ""].filter(Boolean),
      b, con,
    };
  }
  if (hit.kind === "star") {
    const s = sky.starByHip.get(hit.ref), con = sky.conById.get(s.con);
    return {
      title: starLabel(s),
      meta: [s.name && s.bayer ? greekWords(`${s.bayer} ${s.con}`) : "", `mag ${s.mag.toFixed(2)} · ${visWord(s.vis)}`,
        `Alt ${s.alt.toFixed(1)}° · Az ${s.az.toFixed(1)}° (${compass(s.az)})`, con ? `in ${con.name}` : ""].filter(Boolean),
      s, con,
    };
  }
  const c = sky.conById.get(hit.ref);
  const label = { visible: "Well placed & visible", partial: "Partly visible", faint: "Too faint / low", below: "Below horizon" }[c.status];
  return {
    title: c.name,
    meta: [label, `${c.n_visible} of ${c.n_members} pattern stars visible`, `Center alt ${c.alt.toFixed(0)}° · ${compass(c.az)}`],
    con: c,
  };
}
canvas.addEventListener("mousemove", e => {
  if (drag) return;
  const r = canvas.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
  const hit = state.sky && hitTest(mx, my);
  canvas.classList.toggle("hover", !!hit);
  if (!hit || popover.classList.contains("on")) { tooltip.style.opacity = 0; return; }
  const d = describe(hit);
  tooltip.innerHTML = `<b>${esc(d.title)}</b><br><span class="muted">${esc(d.meta.slice(0, 2).join(" · "))}</span>`;
  tooltip.style.left = mx + "px"; tooltip.style.top = my + "px"; tooltip.style.opacity = 1;
});
canvas.addEventListener("mouseleave", () => tooltip.style.opacity = 0);

function openPopover(hit, at) {
  popover.cur = hit; tooltip.style.opacity = 0;
  if (at) popover.at = at;
  const d = describe(hit);
  const acts = [];
  const om = state.optics.mode;
  const withTxt = om === "naked-eye" ? "" : ` <span class="optics-badge">${OPTICS[om]}</span>`;
  const btn = (kind, ref, label) => {
    const on = isLogged(kind, ref);
    return `<button class="btn ${on ? "logged" : ""}" data-log="${kind}:${esc(String(ref))}">${on ? `✓ ${label} logged${withTxt} — remove` : `＋ Log ${label}${withTxt}`}</button>`;
  };
  if (hit.kind === "dso") acts.push(btn("dso", d.d.id, esc(d.d.name)));
  else if (hit.kind === "planet") acts.push(btn("planet", d.b.id, esc(d.b.name)));
  else if (hit.kind === "star") {
    acts.push(btn("star", d.s.hip, "this star"));
    if (d.con) acts.push(btn("constellation", d.con.id, esc(d.con.name)));
  } else acts.push(btn("constellation", d.con.id, "this constellation"));
  // tonight's entries for these objects, editable right here (no need to hunt for them in the Log)
  const refs = acts.map(a => a.match(/data-log="([^"]+)"/)[1]);
  const mine = (state.session?.items || []).filter(i => refs.includes(`${i.kind}:${i.ref}`));
  const editors = mine.map(i => {
    const o = i.optics || "naked-eye";
    return `<div class="pe" data-id="${esc(i.id)}">
      <div class="pe-h"><b>${esc(i.name)}</b><span class="muted small">logged ${esc(i.time || "")}</span><button class="pe-log" title="Show in the Log">Log ›</button></div>
      <div class="pe-row"><select class="opt">${Object.entries(OPTICS).map(([k, v]) => `<option value="${k}"${k === o ? " selected" : ""}>${v}</option>`).join("")}</select>
        <input class="ap" type="number" min="5" max="2000" placeholder="mm" value="${i.aperture_mm ?? ""}"${o === "naked-eye" ? " hidden" : ""}></div>
      <input class="note" placeholder="Add a note" value="${esc(i.notes || "")}">
    </div>`;
  }).join("");
  // other stars right under the click (close pairs like Adhafera / 35 Leo): switch with one click
  const alsoHere = hit.kind === "star" && hit.near?.length
    ? `<div class="pop-near"><span class="muted small">Also here:</span>${hit.near.map(h => state.sky.starByHip.get(h)).filter(Boolean)
        .map(s => `<button class="chip-btn" data-near="${s.hip}">${esc(starLabel(s))} <span class="muted">${s.mag.toFixed(1)}</span></button>`).join("")}</div>` : "";
  popover.innerHTML = `<button class="x" aria-label="Close">✕</button><h4>${esc(d.title)}</h4><div class="meta">${d.meta.map(esc).join("<br>")}</div>${alsoHere}<div class="acts">${acts.join("")}</div>`
    + (editors ? `<div class="pop-entries">${editors}</div>` : "");
  const [x, y] = popover.at, wrap = $("#skyWrap").getBoundingClientRect();
  popover.classList.add("on");
  const pw = popover.offsetWidth, ph = popover.offsetHeight;
  popover.style.left = Math.min(x + 14, wrap.width - pw - 10) + "px";
  popover.style.top = Math.min(y + 14, wrap.height - ph - 10) + "px";
  state.selected = hit; draw();
}
function closePopover() { popover.classList.remove("on"); popover.cur = null; state.selected = null; draw(); }
function popEntry(el) { return state.session?.items.find(i => i.id === el.closest(".pe")?.dataset.id); }
function editTonight(it, fields) {
  Object.assign(it, fields);
  patchItem(it, fields, state.session);
  requestLogList(); requestStats(); renderChecklist();
}
popover.addEventListener("input", e => {
  const it = popEntry(e.target); if (!it) return;
  if (e.target.classList.contains("note")) editTonight(it, { notes: e.target.value });
  if (e.target.classList.contains("ap")) editTonight(it, { aperture_mm: +e.target.value || null });
});
popover.addEventListener("change", e => {
  if (!e.target.classList.contains("opt")) return;
  const it = popEntry(e.target); if (!it) return;
  const optics = e.target.value;
  editTonight(it, { optics, aperture_mm: optics === "naked-eye" ? null : (it.aperture_mm || +state.optics[optics] || null) });
  renderVisible(); draw(); openPopover(popover.cur);
});
popover.addEventListener("keydown", e => { if (e.key === "Enter" && e.target.classList.contains("note")) e.target.blur(); });
popover.addEventListener("click", e => {
  if (e.target.closest(".x")) return closePopover();
  if (e.target.closest(".pe-log")) { const it = popEntry(e.target); if (it) showInLog(it.id); return; }
  const nb = e.target.closest("[data-near]");
  if (nb) {   // switch to the neighbouring star, keeping the others on offer
    const cur = popover.cur, ref = +nb.dataset.near;
    return openPopover({ kind: "star", ref, near: [cur.ref, ...(cur.near || []).filter(h => h !== ref)] });
  }
  const b = e.target.closest("[data-log]"); if (!b) return;
  const [kind, ref] = b.dataset.log.split(":");
  toggleLog(kind, kind === "star" ? +ref : ref);
});

// pan / zoom
let drag = null;
canvas.addEventListener("mousedown", e => { drag = { x: e.clientX, y: e.clientY, px: state.view.px, py: state.view.py, moved: false }; });
window.addEventListener("mousemove", e => {
  if (!drag) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  if (Math.hypot(dx, dy) > 4) { drag.moved = true; canvas.classList.add("dragging"); }
  if (drag.moved) { state.view.px = drag.px + dx; state.view.py = drag.py + dy; draw(); }
});
window.addEventListener("mouseup", e => {
  if (!drag) return;
  const wasDrag = drag.moved; drag = null; canvas.classList.remove("dragging");
  if (wasDrag || e.target !== canvas) return;
  const r = canvas.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
  const hit = state.sky && hitTest(mx, my);
  hit ? openPopover(hit, [mx, my]) : closePopover();
});
function zoomAt(f, mx = W / 2, my = H / 2) {
  const v = state.view, nz = Math.max(0.6, Math.min(ZOOM_MAX, v.zoom * f)); f = nz / v.zoom;
  const cx = W / 2 + v.px, cy = H / 2 + v.py;
  v.px = mx - (mx - cx) * f - W / 2; v.py = my - (my - cy) * f - H / 2; v.zoom = nz;
  closePopover(); draw();
}
canvas.addEventListener("wheel", e => {
  e.preventDefault();
  const r = canvas.getBoundingClientRect();
  zoomAt(Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top);
}, { passive: false });
$("#zoomIn").onclick = () => zoomAt(1.6);
$("#zoomOut").onclick = () => zoomAt(1 / 1.6);
$("#zoomReset").onclick = () => { state.view = { zoom: 1, px: 0, py: 0 }; closePopover(); draw(); };

/* ------------------------------------------------------------ UI: chips */
function renderChips() {
  const s = state.sky; if (!s) return;
  const sunCol = s.sun.alt > -0.8 ? "#ffd27a" : s.sun.alt > -12 ? "#8b7cff" : s.sun.alt > -18 ? "#4b56b8" : "#2a2f5a";
  const limCol = s.limit_mag >= 6 ? "var(--good)" : s.limit_mag >= 4.5 ? "var(--warn)" : "var(--bad)";
  $("#chips").innerHTML = `
    <div class="chip"><i class="ind" style="background:${sunCol}"></i><b>${s.sun.phase}</b><span class="k">Sun ${s.sun.alt.toFixed(0)}°</span></div>
    <div class="chip">${moonGlyph(s.moon.elong)}<b>${s.moon.phase}</b><span class="k">${Math.round(s.moon.illum * 100)}% · ${s.moon.alt > 0 ? "up " + s.moon.alt.toFixed(0) + "°" : "set"}</span></div>
    <div class="chip"><i class="ind" style="background:${limCol}"></i><span class="k">Limit</span><b>mag ${s.limit_mag.toFixed(1)}</b>${s.optics !== "naked-eye" ? `<span class="k">${s.optics === "binoculars" ? "binoculars" : "telescope"}</span><b>${s.optics_limit.toFixed(1)}</b>` : ""}</div>
    <div class="chip"><span class="k">Planets</span><b>${s.counts.planets_visible}</b><span class="k">Deep-sky</span><b>${s.counts.dsos_visible}</b><span class="k">Stars</span><b>${s.counts.stars_visible}</b><span class="k">Constellations</span><b>${s.counts.constellations_visible}</b><span class="k">+${s.counts.constellations_partial} partial</span></div>`;
  const u = new Date(s.input.utc);
  $("#skyInfo").innerHTML = `<b>${esc(state.place || "Custom site")}</b><br>${fmtLat(state.lat)} ${fmtLon(state.lon)}<br>${state.date} · ${localClock(state.minutes)} (UTC${state.tz >= 0 ? "+" : ""}${state.tz})<br>UTC ${pad(u.getUTCHours())}:${pad(u.getUTCMinutes())} · LST ${Math.floor(s.lst_hours)}h${pad(Math.floor((s.lst_hours % 1) * 60))}m`;
}
function moonGlyph(elong) {
  const k = Math.cos(elong * D2R), wax = elong < 180, r = 7;
  const rx = Math.abs(k) * r, sweepOuter = wax ? 1 : 0, sweepInner = (k > 0) === wax ? 0 : 1;
  return `<svg viewBox="-8 -8 16 16" style="width:16px;height:16px;stroke:none"><circle r="7" fill="#2b2f45"/><path d="M0 -7 A7 7 0 0 ${sweepOuter} 0 7 A${rx} 7 0 0 ${sweepInner} 0 -7Z" fill="#efe6c9"/></svg>`;
}

/* ------------------------------------------------------- UI: visible list */
function renderVisible() {
  const sky = state.sky; if (!sky) return;
  const q = state.search.trim().toLowerCase(), f = state.filter;
  const el = $("#visList"); const out = [];
  const rankStatus = { visible: 0, partial: 1, faint: 2, below: 3 };
  {
    let bodies = sky.bodies.filter(b => f === "good" ? b.vis : b.alt > 0);
    if (q) bodies = sky.bodies.filter(b => b.name.toLowerCase().includes(q));
    bodies.sort((a, b) => a.mag - b.mag);
    if (bodies.length) out.push(`<div class="group-h">Solar system · ${bodies.length}</div>`);
    for (const b of bodies) {
      const on = isLogged("planet", b.id), con = b.con && sky.conById.get(b.con);
      const sub = b.isMoon ? `${b.phase} · ${Math.round(b.illum * 100)}%` : `mag ${b.mag.toFixed(1)}${con ? " · near " + esc(con.name) : ""}`;
      out.push(`<div class="item" data-focus="planet:${b.id}"><i class="st" style="background:${b.color};box-shadow:0 0 7px ${b.color}"></i><div class="main"><div class="t">${esc(b.name)}</div><div class="s">${sub} · ${b.alt > 0 ? `alt ${b.alt.toFixed(0)}° ${compass(b.az)}` : "below horizon"}${b.vis || b.alt <= 0 ? "" : " · below limit"}</div></div><button class="add ${on ? "on" : ""}" data-log="planet:${b.id}">${on ? "✓" : "+"}</button></div>`);
    }
  }
  if (f !== "stars") {
    let dsos = sky.dsos.filter(d => d.alt > 0 && (f === "good" ? d.vis : d.how === "naked-eye" || d.how === "binoculars"));
    if (q) dsos = sky.dsos.filter(d => d.alt > 0 && (d.name.toLowerCase().includes(q) || d.desig.toLowerCase().replace(/\s/g, "").includes(q.replace(/\s/g, ""))));
    dsos.sort((a, b) => (a.how > b.how) - (a.how < b.how) || a.mag - b.mag);
    if (dsos.length) out.push(`<div class="group-h">Deep-sky · ${dsos.length}</div>`);
    for (const d of dsos) {
      const on = isLogged("dso", d.id), col = DSO_COLORS[d.group];
      out.push(`<div class="item" data-focus="dso:${esc(d.id)}"><i class="st" style="background:${col};box-shadow:0 0 6px ${col}"></i><div class="main"><div class="t">${esc(d.name)}</div><div class="s">${esc(d.kind)} · mag ${d.mag.toFixed(1)} · alt ${d.alt.toFixed(0)}° ${compass(d.az)}${d.how !== "naked-eye" ? ` · <span class="tag">${HOW_LABEL[d.how]}</span>` : ""}</div></div><button class="add ${on ? "on" : ""}" data-log="dso:${esc(d.id)}">${on ? "✓" : "+"}</button></div>`);
    }
  }
  if (f !== "stars") {
    let cons = sky.constellations.filter(c => f === "all" ? c.frac_up > 0 : (c.status === "visible" || c.status === "partial"));
    if (q) cons = cons.filter(c => c.name.toLowerCase().includes(q) || c.id.toLowerCase() === q);
    cons.sort((a, b) => rankStatus[a.status] - rankStatus[b.status] || b.alt - a.alt);
    out.push(`<div class="group-h">Constellations · ${cons.length}</div>`);
    for (const c of cons) {
      const on = isLogged("constellation", c.id), sel = state.selected?.ref === c.id;
      out.push(`<div class="item ${sel ? "sel" : ""}" data-focus="constellation:${c.id}"><i class="st ${c.status}"></i><div class="main"><div class="t">${esc(c.name)}</div><div class="s">${c.n_visible}/${c.n_members} stars · alt ${Math.max(0, c.alt).toFixed(0)}° ${compass(c.az)}</div></div><button class="add ${on ? "on" : ""}" data-log="constellation:${c.id}" title="${on ? "Remove from log" : "Log it"}">${on ? "✓" : "+"}</button></div>`);
    }
  }
  if (f !== "good" || q) {
    let stars = sky.stars.filter(s => s.vis && (s.name || s.mag < 2.5));
    if (q) stars = sky.stars.filter(s => s.alt > 0 && (s.name.toLowerCase().includes(q) || (s.bayer && (`${s.bayer} ${s.con}`.toLowerCase().includes(q) || greekWords(`${s.bayer} ${s.con}`).toLowerCase().includes(q)))));
    stars.sort((a, b) => a.mag - b.mag); stars = stars.slice(0, 120);
    out.push(`<div class="group-h">Stars · ${stars.length}</div>`);
    for (const s of stars) {
      const on = isLogged("star", s.hip), [r, g, b] = bvColor(s.bv);
      out.push(`<div class="item" data-focus="star:${s.hip}"><i class="st" style="background:rgb(${r},${g},${b});box-shadow:0 0 6px rgb(${r},${g},${b})"></i><div class="main"><div class="t">${esc(starLabel(s))}</div><div class="s">mag ${s.mag.toFixed(1)} · ${esc(s.con)} · alt ${s.alt.toFixed(0)}° ${compass(s.az)}${s.vis ? "" : " · below limit"}</div></div><button class="add ${on ? "on" : ""}" data-log="star:${s.hip}">${on ? "✓" : "+"}</button></div>`);
    }
  }
  if (!out.some(x => x.startsWith('<div class="item'))) out.push(`<div class="empty"><div class="big">☁</div>Nothing visible with these settings.<br>Try a later time or a darker sky.</div>`);
  el.innerHTML = out.join("");
}
$("#visList").addEventListener("click", e => {
  const add = e.target.closest("[data-log]");
  if (add) { const [k, r] = add.dataset.log.split(":"); return toggleLog(k, k === "star" ? +r : r); }
  const it = e.target.closest("[data-focus]"); if (!it) return;
  const [k, r] = it.dataset.focus.split(":"); focusObject({ kind: k, ref: k === "star" ? +r : r });
});
function focusObject(hit) {
  const o = lookup(hit.kind, hit.ref);
  if (!o) return;
  const g = geom(), [x, y] = proj(Math.max(o.alt, 2), o.az, g);
  openPopover(hit, [Math.max(20, Math.min(W - 260, x)), Math.max(20, Math.min(H - 160, y))]);
  renderVisible();
}
$("#search").addEventListener("input", e => { state.search = e.target.value; renderVisible(); });
$("#filterSeg").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  $$("#filterSeg button").forEach(x => x.classList.toggle("active", x === b)); state.filter = b.dataset.f; renderVisible();
});

/* ------------------------------------------------------------ UI: log */
// The log *is* the database: every observation from every night, filtered. The same
// filters drive the log list, the expanded table and the Stats tab.
const LOG_GROUPS = [["planet", "Planets & Moon"], ["dso", "Deep-sky objects"], ["constellation", "Constellations"], ["star", "Stars"]];
const DBF0 = { q: "", session: "", kind: "", optics: "", con: "", place: "", date_from: "", date_to: "", status: "active", sort: "date", dir: "desc" };
const db = { f: { ...DBF0 }, offset: 0, limit: 100, sel: new Set(), data: null, changed: false, patchT: new Map() };
const logList = { limit: 100, data: null, t: null, focus: null };
function filterParams(extra = {}) {
  const q = new URLSearchParams({ ...db.f, ...extra });
  for (const [k, v] of [...q]) if (v === "") q.delete(k);
  return q;
}
function filtersActive() { return Object.keys(DBF0).some(k => !["sort", "dir"].includes(k) && db.f[k] !== DBF0[k]); }
function filterSummary(total) {
  const parts = [];
  const night = db.f.session && historyList().find(h => h.id === db.f.session);
  parts.push(night ? `night of ${night.date}` : db.f.session ? "this night" : "all nights");
  if (db.f.optics) parts.push(OPTICS[db.f.optics].toLowerCase());
  if (db.f.kind) parts.push({ planet: "planets & Moon", dso: "deep-sky", constellation: "constellations", star: "stars" }[db.f.kind]);
  if (db.f.place) parts.push(db.f.place);
  if (db.f.con) parts.push(conName(db.f.con));
  if (db.f.date_from || db.f.date_to) parts.push(`${db.f.date_from || "…"} → ${db.f.date_to || "…"}`);
  if (db.f.q) parts.push(`“${db.f.q}”`);
  if (db.f.status !== "active") parts.push(db.f.status === "removed" ? "removed entries" : "incl. removed");
  return `${total ?? "…"} observation${total === 1 ? "" : "s"} · ${parts.join(" · ")}`;
}
function syncFilterControls() {
  // both filter bars (log tab + expanded table) mirror the one shared filter state
  const nights = historyList();
  const nightOpts = `<option value="">All nights</option>` + (state.session ? `<option value="${esc(state.session.id)}">This night · ${esc(state.session.date)}</option>` : "") +
    nights.filter(h => h.id !== state.session?.id).map(h => `<option value="${esc(h.id)}">${esc(h.date)} · ${esc(h.place || "site")} (${h.items.length})</option>`).join("");
  const facets = (db.data || logList.data)?.facets;
  $$("[data-f]").forEach(el => {
    const k = el.dataset.f;
    if (k === "session") el.innerHTML = nightOpts;
    if (k === "place" && facets) el.innerHTML = `<option value="">All places</option>` + facets.places.map(p => `<option value="${esc(p)}">${esc(p)}</option>`).join("");
    if (k === "con" && facets) el.innerHTML = `<option value="">All constellations</option>` + [...facets.cons].sort((a, b) => conName(a).localeCompare(conName(b))).map(c => `<option value="${esc(c)}">${esc(conName(c))}</option>`).join("");
    if (el.value !== db.f[k]) el.value = db.f[k] ?? "";
  });
  if ($("#lfQ") !== document.activeElement) $("#lfQ").value = db.f.q;
  if ($("#dbQ") !== document.activeElement) $("#dbQ").value = db.f.q;
  $("#lfSort").value = `${db.f.sort}:${db.f.dir}`;
}
function setFilter(changes) {
  Object.assign(db.f, changes);
  db.offset = 0; logList.limit = 100; db.sel.clear();
  syncFilterControls(); requestLogList(0); requestStats();
  if (!$("#dbView").hidden) dbLoad();
}
function requestLogList(ms = 150) { clearTimeout(logList.t); logList.t = setTimeout(loadLogList, ms); }
async function loadLogList() {
  try {
    const r = await fetch("/api/db/observations?" + filterParams({ offset: 0, limit: logList.limit }));
    logList.data = await r.json();
    if (!r.ok) throw new Error(logList.data.error);
  } catch (e) { $("#logList").innerHTML = `<div class="empty">Couldn't load the log: ${esc(e.message)}</div>`; return; }
  renderLogList();
  if (state.showLogged || state.highlightLogged) draw();
}
function renderNightCard() {
  const s = state.session; if (!s) return;
  $("#sessTitle").textContent = "This night · " + new Date(s.date + "T12:00:00").toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
  $("#sessSub").textContent = ` · ${s.place || "Custom site"} · Bortle ${s.bortle}${s.limit_mag != null ? ` · limit ${(+s.limit_mag).toFixed(1)}` : ""} · ${s.items.length} logged`;
  if (document.activeElement !== $("#sessNotes")) $("#sessNotes").value = s.notes || "";
  $$(".stars-rate").forEach(el => {
    const k = el.dataset.key, v = s[k] || 0;
    el.innerHTML = [1, 2, 3, 4, 5].map(i => `<button data-v="${i}" class="${i <= v ? "on" : ""}" title="${i}/5">★</button>`).join("");
  });
  if (document.activeElement !== $("#winStart")) $("#winStart").value = s.start || "";
  if (document.activeElement !== $("#winEnd")) $("#winEnd").value = s.end || "";
}
function renderLogList() {
  const d = logList.data; if (!d) return;
  $("#logCount").textContent = d.total;
  $("#lfSummary").textContent = filterSummary(d.total);
  syncFilterControls();
  const one = it => {
    const o = it.optics || "naked-eye", removed = !!it.deleted_at;
    return `
    <div class="log-item${removed ? " is-removed" : ""}" data-id="${esc(it.id)}">
      <div class="top"><span class="kind ${it.kind}">${{ star: "Star", planet: it.ref === "moon" ? "Moon" : "Planet", constellation: "Const.", dso: "Deep-sky" }[it.kind]}</span><span class="nm">${esc(it.name)}</span><span class="tm">${db.f.sort === "date" ? "" : esc(it.date) + " · "}${esc(it.time || "")}</span>
      ${removed ? `<button class="btn ghost sm" data-restore="1">Restore</button>` : `<button class="rm" title="Remove (you can undo or restore it later)"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>`}</div>
      <div class="muted small">${it.alt != null ? `Alt ${it.alt}° · Az ${it.az}° ${compass(it.az)}` : ""}${it.mag != null ? ` · mag ${it.mag}` : ""}${it.con || it.kind === "constellation" ? ` · ${esc(conName(it.kind === "constellation" ? it.ref : it.con))}` : ""}</div>
      <div class="optics-row"><span class="muted small">Seen with</span>
        <select class="opt">${Object.entries(OPTICS).map(([k, v]) => `<option value="${k}"${k === o ? " selected" : ""}>${v}</option>`).join("")}</select>
        <input class="ap" type="number" min="5" max="2000" step="1" placeholder="mm" value="${it.aperture_mm ?? ""}" title="Aperture in mm"${o === "naked-eye" ? " hidden" : ""}>
        ${o === "naked-eye" ? "" : `<span class="muted small">mm</span>`}
      </div>
      <input class="note" placeholder="Add a note" value="${esc(it.notes || "")}">
    </div>`;
  };
  let html = "";
  if (!d.rows.length) {
    html = d.counts.active || d.counts.removed
      ? `<div class="empty"><div class="big">🔍</div>Nothing matches these filters.<br><button class="btn ghost sm" data-reset="1" style="margin-top:8px">Reset filters</button></div>`
      : `<div class="empty"><div class="big">✦</div>No observations yet.<br>Click a star, planet or nebula on the sky, or use <b>+</b> in the Visible tab.</div>`;
  } else if (db.f.sort === "date") {
    // grouped by night, then by type within the night
    let lastSid = null, lastKind = null;
    for (const r of d.rows) {
      if (r.session_id !== lastSid) {
        const n = d.rows.filter(x => x.session_id === r.session_id).length;
        const cur = r.session_id === state.session?.id;
        html += `<div class="log-night${cur ? " cur" : ""}" data-sid="${esc(r.session_id)}" title="Open this night on the sky">
          <span><b>${esc(r.date)}</b> · ${esc(r.place || "site")}${cur ? ` <span class="optics-badge">this night</span>` : ""}</span><span class="muted small">${n} shown ›</span></div>`;
        lastSid = r.session_id; lastKind = null;
      }
      if (r.kind !== lastKind) { html += `<div class="log-group"><span>${LOG_GROUPS.find(g => g[0] === r.kind)?.[1] || r.kind}</span></div>`; lastKind = r.kind; }
      html += one(r);
    }
  } else html = d.rows.map(one).join("");
  if (d.rows.length < d.total) html += `<button class="btn ghost sm load-more" data-more="1">Show ${Math.min(100, d.total - d.rows.length)} more (${d.total - d.rows.length} left)</button>`;
  $("#logList").innerHTML = html;
  if (logList.focus) {                     // jump to an entry (e.g. "Edit" right after logging it)
    const el = $(`#logList .log-item[data-id="${CSS.escape(logList.focus)}"]`);
    if (el) {
      el.scrollIntoView({ block: "center", behavior: "smooth" });
      el.classList.add("flash"); setTimeout(() => el.classList.remove("flash"), 2200);
      el.querySelector(".note")?.focus({ preventScroll: true });
      logList.focus = null;
    }
  }
}
async function showInLog(id) {
  // open the Log on this entry; loosen the filters first if they would hide it
  await flush();
  const s = state.session, it = s?.items.find(i => i.id === id), f = db.f;
  const hidden = !it || (f.session && f.session !== s.id) || (f.kind && f.kind !== it.kind)
    || (f.optics && f.optics !== (it.optics || "naked-eye")) || f.q || f.con || f.place || f.date_from || f.date_to
    || f.status !== "active" || f.sort !== "date";
  if (hidden) { Object.assign(db.f, { ...DBF0 }); syncFilterControls(); requestStats(); }
  $$(".tab").find(t => t.dataset.tab === "log").click();
  logList.focus = id;
  await loadLogList();
  if (logList.focus && logList.data && logList.data.rows.length < logList.data.total) {   // beyond the first page
    logList.limit = logList.data.total; await loadLogList();
  }
}
// keep this sorted the server's way: within a night, by type then time
function renderLog() {
  renderNightCard(); requestLogList(); renderSaveState(); renderHistory(); requestStats(); renderChecklist();
}
function renderSaveState() {
  const el = $("#saveState"), s = state.session;
  const pending = sync.sess.size + sync.items.size + sync.inflight;
  if (!s || (!s.items.length && !s.persisted && !pending)) { el.className = "save-state"; el.textContent = ""; return; }
  if (sync.failed) { el.className = "save-state dirty"; el.textContent = "⚠ Retrying…"; return; }
  el.className = "save-state " + (pending ? "dirty" : "saved");
  el.textContent = pending ? "● Saving…" : "✓ Saved";
}
const logRow = el => logList.data?.rows.find(r => r.id === el.closest(".log-item")?.dataset.id);
function logEdit(row, fields) {
  // save the edit, and keep tonight's in-memory copy (map marks, stats) in step
  Object.assign(row, fields);
  dbPatch(row, fields);
  const local = state.session?.items.find(i => i.id === row.id);
  if (local) { Object.assign(local, fields); draw(); }
}
async function logRemove(row, restore = false) {
  await flush(); await dbFlushPatches();
  try { await api(`/api/items/${row.id}/${restore ? "restore" : "delete"}`); } catch (e) { return toast("Couldn't update: " + e.message); }
  if (row.session_id === state.session?.id) await refreshFromServer(); else { requestLogList(0); requestStats(); loadSeen(); }
  if (restore) toast(`Restored ${row.name}`);
  else toast(`Removed ${row.name}`, { label: "Undo", fn: () => logRemove(row, true) });
}
$("#logList").addEventListener("click", e => {
  if (e.target.closest("[data-more]")) { logList.limit += 100; return loadLogList(); }
  if (e.target.closest("[data-reset]")) return setFilter({ ...DBF0 });
  const night = e.target.closest(".log-night");
  if (night) return openNight(night.dataset.sid);
  const row = logRow(e.target); if (!row) return;
  if (e.target.closest("[data-restore]")) return logRemove(row, true);
  if (e.target.closest(".rm")) return logRemove(row);
});
$("#logList").addEventListener("input", e => {
  const row = logRow(e.target); if (!row) return;
  if (e.target.classList.contains("note")) logEdit(row, { notes: e.target.value });
  if (e.target.classList.contains("ap")) { logEdit(row, { aperture_mm: +e.target.value || null }); requestStats(); }
});
$("#logList").addEventListener("change", e => {
  if (!e.target.classList.contains("opt")) return;
  const row = logRow(e.target); if (!row) return;
  const optics = e.target.value;
  logEdit(row, { optics, aperture_mm: optics === "naked-eye" ? null : (row.aperture_mm || +state.optics[optics] || null) });
  renderLogList(); requestStats(); renderVisible(); renderChecklist();
  if (popover.cur) openPopover(popover.cur);
});
// filter bar
let lfQT = null;
$("#lfQ").addEventListener("input", e => { clearTimeout(lfQT); lfQT = setTimeout(() => setFilter({ q: e.target.value.trim() }), 250); });
$("#logFilters").addEventListener("change", e => {
  if (e.target.id === "lfSort") { const [sort, dir] = e.target.value.split(":"); return setFilter({ sort, dir }); }
  const k = e.target.dataset.f; if (k) setFilter({ [k]: e.target.value });
});
$("#lfMore").onclick = () => { const b = $("#lfMoreBox"); b.hidden = !b.hidden; $("#lfMore").textContent = b.hidden ? "More filters" : "Fewer filters"; };
$("#lfReset").onclick = () => setFilter({ ...DBF0 });
$("#lfExpand").onclick = () => dbOpen();
async function openNight(sid) {
  await flush();
  if (!state.history.some(h => h.id === sid)) await loadHistory();
  const h = historyList().find(x => x.id === sid); if (!h) return;
  Object.assign(state, { date: h.date, lat: h.lat, lon: h.lon, place: h.place, tz: h.tz ?? state.tz, bortle: h.bortle ?? state.bortle });
  const first = h.items[0];
  if (first?.time) { const [hh, mm] = first.time.split(":").map(Number); state.minutes = ((hh + 12) % 24) * 60 + mm; }
  if (state.session?.id !== sid) { state.session = null; }
  syncInputs(); onInputsChanged();
  toast(`Showing the night of ${h.date} on the sky`);
}
/* checklist ticks come straight from the database */
state.seen = {};
let seenT = null;
function loadSeen() {
  clearTimeout(seenT);
  seenT = setTimeout(async () => { try { state.seen = await (await fetch("/api/seen")).json(); } catch { /* keep */ } renderChecklist(); }, 200);
}
for (const id of ["winStart", "winEnd"]) $("#" + id).addEventListener("change", e => {
  const k = id === "winStart" ? "start" : "end";
  state.session[k] = e.target.value || ""; patchSession({ [k]: state.session[k] }); requestStats();
});
$("#winClear").onclick = () => { state.session.start = state.session.end = ""; patchSession({ start: "", end: "" }); renderLog(); };

/* ------------------------------------------------------------ UI: stats */
let statsT = null, statsAbort = null;
function requestStats() { clearTimeout(statsT); statsT = setTimeout(fetchStats, 300); }
async function fetchStats() {
  if (!$("#tab-stats").classList.contains("active")) return;   // computed when the tab is opened
  statsAbort?.abort(); statsAbort = new AbortController();
  await flush();
  const head = `<div class="stats-for"><span>Stats for</span> <b>${esc(filterSummary(logList.data?.total))}</b>
    <button class="btn ghost sm" id="statsFilters" title="Change in the Log tab">Change filters</button></div>`;
  $("#statsBody").innerHTML = head + `<div class="empty">Calculating…</div>`;
  try {
    const { sort, dir, ...filters } = db.f;
    const r = await fetch("/api/stats", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filters }), signal: statsAbort.signal });
    const st = await r.json();
    if (!r.ok) throw new Error(st.error);
    renderStats(st, head);
  } catch (e) { if (e.name !== "AbortError") $("#statsBody").innerHTML = head + `<div class="empty">Couldn't compute stats: ${esc(e.message)}</div>`; }
}
const BORTLE_COLORS = { 1: "#5b6cff", 2: "#3f7fd8", 3: "#2a5ea8", 4: "#3fa46a", 5: "#d7d34a", 6: "#f39a3c", 7: "#f06464", 8: "#f4a0a0", 9: "#ffffff" };
const CAT_COLORS = { planet: "#ff9d6b", dso: "#7ee0c8", constellation: "#8f9cff", star: "#f5d68a" };
function hourRow(h, setBortle) {
  const why = h.estimated
    ? `${esc(h.evidence)}${h.evidence_mag != null ? ` needed mag ${h.evidence_mag.toFixed(1)}` : ""}${h.moon_up ? " with the Moon up" : ""}${h.beyond_model ? " — fainter than the model allows, so the darkest class" : ""}`
    : `Nothing logged this hour narrows it down${h.uninformative.length ? ` (${h.uninformative.map(esc).join(", ")} ${h.uninformative.length > 1 ? "are" : "is"} visible under any sky)` : ""} — kept the night's setting`;
  return `<div class="lp-row ${h.estimated ? "" : "asis"}"><div class="hr">${h.hour}<small>${h.n_items} logged</small></div>
    <div><span class="lp-badge"><i style="background:${BORTLE_COLORS[h.bortle]}"></i>${h.estimated ? "Bortle " + h.bortle + " or darker" : "Bortle " + h.bortle + " (as set)"}</span>
    <div class="lp-why">${why}${h.inconsistent.length ? ` · ignored: ${h.inconsistent.map(esc).join(", ")} (below the horizon then)` : ""}</div>
    <div class="lp-items">${h.items.map(i => `<div class="lp-item"><span class="nm"><i style="background:${CAT_COLORS[i.kind]}"></i>${esc(i.name)} <small>${i.time}${i.optics && i.optics !== "naked-eye" ? ` · ${opticsLabel(i.optics, i.aperture_mm)} (+${i.gain.toFixed(1)} mag)` : ""}</small></span>
      <span class="mg" title="catalogue magnitude → effective magnitude after haze at its altitude${i.kind === "dso" ? " and size penalty" : ""}${i.kind === "constellation" ? " (faintest of the ~half pattern stars needed)" : ""}">${i.mag != null ? `mag ${i.mag.toFixed(1)}` : ""}${i.eff_mag != null && i.mag != null && Math.abs(i.eff_mag - i.mag) >= 0.05 ? ` → ${i.eff_mag.toFixed(1)}` : ""}${i.max_bortle && i.max_bortle < 9 ? ` · ≤B${i.max_bortle}` : i.max_bortle === 9 ? " · any sky" : ""}</span></div>`).join("")}</div>
    ${h.strip_optics && h.strip_optics !== "naked-eye" ? `<div class="lp-why" style="margin-top:6px">Thresholds below include ${esc(opticsLabel(h.strip_optics, h.strip_aperture))} (+${h.strip_gain.toFixed(1)} mag over the naked eye)</div>` : ""}
    <div class="lp-strip" title="Faintest magnitude visible under each Bortle class at this time (twilight and Moon included${h.strip_gain ? ", plus the optics used" : ""}). Crossed-out classes would have hidden ${h.estimated ? esc(h.evidence) : "nothing logged"}.">${h.limits.map((l, k) => `<span class="${h.ok[k] ? "ok" : "no"}${k + 1 === setBortle ? " set" : ""}"><b>B${k + 1}</b>${l.toFixed(1)}</span>`).join("")}</div></div></div>`;
}
function renderStats(st, head = "") {
  const el = $("#statsBody");
  if (st.empty) { el.innerHTML = head + `<div class="empty"><div class="big">📊</div>No observations match these filters.</div>`; return; }
  const w = st.window, cov = st.coverage, lp = st.light_pollution, vl = st.visible_logged;
  const fmtMin = m => m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
  const many = !st.single;
  const cards = `<div class="st-cards">
    <div class="st-card wide"><div class="k">Visible objects you logged${many ? " · distinct, across these nights" : ""}</div>
      <div class="v">${vl.pct.toFixed(0)}%<small> · ${vl.logged} of ${vl.available}</small></div>
      <div class="bar"><i style="width:${vl.pct}%;background:var(--good)"></i></div>
      <div class="sub">Naked-eye planets, deep-sky objects, constellations and bright stars (mag ≤ 2) that were up during ${many ? `your observing hours on ${st.n_nights} nights` : `${w.start} → ${w.end}${w.from_log ? " (from your log)" : ""}`}${st.distinct > vl.logged ? ` · +${st.distinct - vl.logged} other logged objects not counted here` : ""}</div></div>
    <div class="st-card"><div class="k">${many ? "Observing time" : "Observing window"}</div><div class="v">${fmtMin(w.minutes)}</div>
      <div class="sub">${many ? `over ${st.n_nights} nights` : `${w.start} → ${w.end}${w.from_log ? " · from your log" : ""}`}</div></div>
    <div class="st-card"><div class="k">Sky coverage</div><div class="v">${cov.pct_up.toFixed(0)}%<small> of the sky rose</small></div>
      <div class="sub">${cov.pct_up20.toFixed(0)}% above 20° · max ${cov.max_possible.toFixed(0)}% ever rises from ${many ? "these latitudes" : "this latitude"}</div></div>
    <div class="st-card"><div class="k">Logged</div><div class="v">${st.total}<small> observations</small></div>
      <div class="sub">${many ? `${st.distinct} distinct objects · ` : ""}${st.counts.planet} planets · ${st.counts.dso} deep-sky · ${st.counts.constellation} const. · ${st.counts.star} stars</div></div>
    <div class="st-card"><div class="k">Sky estimate</div><div class="v">${lp.overall.bortle ? `${lp.overall.bortle}<small> Bortle or darker</small>` : `—`}</div>
      <div class="sub">${lp.overall.bortle ? (many ? `darkest night proven · least proven: Bortle ${lp.overall.worst_hour_bortle}` : `you set ${lp.overall.set_bortle}`) : "nothing logged was faint enough to tell"}</div></div>
  </div>`;
  const cats = st.categories.map(c => `<div class="cat">
      <div class="row"><span class="nm">${esc(c.label)}</span><span class="num"><b>${c.logged_available}</b> / ${c.available} seen${c.pct != null ? ` · ${c.pct.toFixed(0)}%` : ""}</span></div>
      <div class="bar"><i style="width:${c.pct || 0}%;background:${CAT_COLORS[c.kind]}"></i></div>
      ${c.missed.length ? `<div class="miss">${many ? "Never logged" : "Missed"}: ${c.missed.map(esc).join(", ")}${c.missed_more ? ` +${c.missed_more} more` : ""}</div>` : c.available ? `<div class="miss">Got them all ✦</div>` : `<div class="miss">None were naked-eye visible during your window.</div>`}
      ${c.logged_total > c.logged_available ? `<div class="miss">+${c.logged_total - c.logged_available} logged beyond these</div>` : ""}
    </div>`).join("");
  const nightsHtml = lp.nights.map(n => {
    const curNight = n.session_id === state.session?.id;
    const sum = n.overall.bortle && n.overall.bortle < n.set_bortle
      ? `<div class="lp-summary"><span>What you saw needs a darker sky than the <b>Bortle ${n.set_bortle}</b> set for this night — at least <b>Bortle ${n.overall.bortle}</b> at its best.</span>${curNight ? `<button class="btn ghost sm" id="applyBortle" data-b="${n.overall.bortle}">Use ${n.overall.bortle}</button>` : ""}</div>` : "";
    // entries logged by eye that are much fainter than you'd notice under this sky: probably binoculars/telescope
    const chkList = n.overall.check || [];
    const chk = chkList.length ? `<div class="lp-check"><div><b>Check ${chkList.length === 1 ? "this entry" : "these entries"}</b> — logged by eye, but fainter than you'd usually notice under Bortle ${n.set_bortle}. ${chkList.length === 1 ? "Was it" : "Were they"} seen through binoculars or a telescope?${chkList.some(c => c.set_aside) ? " Left out of the sky estimate until you check." : ""}</div>
      <div class="lp-check-list">${chkList.map(c => `<button class="btn ghost sm" data-fix="${esc(c.id)}" title="Open it in the Log to change 'Seen with'">${esc(c.name)} · mag ${c.mag != null ? c.mag.toFixed(1) : "?"} · ${esc(c.time)}</button>`).join("")}</div></div>` : "";
    return (many ? `<div class="lp-night"><b>${esc(n.date)}</b> · ${esc(n.place || "site")} · set Bortle ${n.set_bortle} · ${n.n_items} logged${n.overall.bortle ? ` · <span style="color:var(--accent)">Bortle ${n.overall.bortle} or darker</span>` : ""}</div>` : "")
      + sum + chk + `<div class="lp-table">${n.by_hour.map(h => hourRow(h, n.set_bortle)).join("")}</div>`;
  }).join("");
  el.innerHTML = `${head}${cards}
    <div class="st-h">By category · naked-eye objects up during your ${many ? "observing hours" : "window"}</div>${cats}
    <div class="st-h">Sky coverage${many ? " · every night combined" : ""}</div>
    <canvas class="cov-map" id="covMap"></canvas>
    <div class="cov-legend"><span><i style="background:#2c3a6e"></i>Rose above 20°</span><span><i style="background:#18203c"></i>Above horizon (low)</span><span><i style="background:#0b0b0b;border:1px solid #222"></i>Never up</span><span><i style="background:#f5c86a;border-radius:50%"></i>Logged</span></div>
    <div class="st-h">Light pollution by hour · from what you saw${many ? " · night by night" : ""}</div>
    <div class="lp-legend"><span>mag <b>catalogue → effective</b> (after haze / size)</span><span><i style="background:rgba(95,224,168,.25)"></i>B-class thresholds you passed</span><span><i style="background:rgba(255,107,138,.18)"></i>would have hidden it</span><span><i style="border:1px solid rgba(245,200,106,.8)"></i>the night's setting</span></div>
    ${nightsHtml}
    <div class="note-muted">Each logged object is checked at its logged time against every Bortle class, accounting for its altitude (haze), size (diffuse objects are harder), twilight and moonlight. The hour's value is the brightest sky that still lets you see its most demanding object — an upper bound: your sky was at least that dark. Constellations count as seen when about half of their pattern stars are visible. Objects seen through binoculars or a telescope are judged with the optics' extra reach (≈ 5·log₁₀(aperture ÷ 7 mm) − 0.6 mag), so they only count as evidence if even the optics needed a dark sky.${many ? " With several nights, objects are counted once however often you logged them, and sky coverage is everything that rose on any of the nights." : ""}</div>`;
  drawCoverage(st);
  $("#applyBortle")?.addEventListener("click", e => { state.bortle = +e.target.dataset.b; syncInputs(); onInputsChanged(0); toast(`Light pollution set to Bortle ${state.bortle}`); });
  el.querySelectorAll("[data-fix]").forEach(btn => btn.addEventListener("click", () => showInLog(btn.dataset.fix)));
}
$("#statsBody").addEventListener("click", e => {
  if (e.target.id === "statsFilters") { $$(".tab").find(t => t.dataset.tab === "log").click(); $("#lfQ").focus(); }
});
function drawCoverage(st) {
  const c = $("#covMap"); if (!c) return;
  const dpr = window.devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight;
  c.width = w * dpr; c.height = h * dpr;
  const x = c.getContext("2d"); x.setTransform(dpr, 0, 0, dpr, 0, 0);
  x.fillStyle = "#000"; x.fillRect(0, 0, w, h);
  const P = (ra, dec) => [w - (ra / 360) * w, (90 - dec) / 180 * h];   // RA increases to the left, like the sky
  const cell = Math.max(3, w / 64);
  for (const [ra, dec, f] of st.coverage.points) {
    const [px, py] = P(ra, dec);
    x.fillStyle = f === 2 ? "#2c3a6e" : f === 1 ? "#18203c" : "#0b0b0b";
    x.beginPath(); x.arc(px, py, cell * 0.55, 0, Math.PI * 2); x.fill();
  }
  x.strokeStyle = "rgba(255,255,255,.12)"; x.lineWidth = 1; x.font = `10px ${getComputedStyle(document.body).fontFamily}`; x.fillStyle = "rgba(255,255,255,.35)";
  for (const dec of [-60, -30, 0, 30, 60]) { const [, py] = P(0, dec); x.beginPath(); x.moveTo(0, py); x.lineTo(w, py); x.stroke(); x.fillText(`${dec}°`, 3, py - 2); }
  for (let ra = 0; ra < 360; ra += 90) { const [px] = P(ra, 0); x.fillText(`${ra / 15}h`, px - 14, h - 4); }
  for (const p of st.positions) {
    const [px, py] = P(p.ra, p.dec);
    x.fillStyle = CAT_COLORS[p.kind] || "#f5c86a";
    x.beginPath(); x.arc(px, py, 3, 0, Math.PI * 2); x.fill();
  }
}

/* -------------------------------------------------------- UI: checklist */
const ck = { items: [], kind: "all", status: "all", showAll: false };
async function loadChecklist() { try { ck.items = await (await fetch("/api/checklist")).json(); } catch { ck.items = []; } }
function seenMap() {
  // filled automatically from every observation in the database (any night, any optics) …
  const m = new Map(Object.entries(state.seen || {}).map(([k, v]) => [k, { ...v }]));
  // … plus anything logged this instant that the database summary hasn't caught up with yet
  for (const it of state.session?.items || []) {
    const k = it.kind + ":" + it.ref;
    if (!m.has(k)) m.set(k, { first: state.session.date, last: state.session.date, times: 1, optics: [it.optics || "naked-eye"] });
  }
  return m;
}
function upNow(it) {
  const sky = state.sky; if (!sky) return null;
  const o = it.kind === "star" ? sky.starByHip.get(it.ref) : it.kind === "dso" ? sky.dsoById.get(it.ref) : sky.bodyById.get(it.ref);
  if (!o || o.alt <= 0) return null;
  return { o, vis: !!o.vis };
}
function renderChecklist() {
  if (!$("#tab-checklist").classList.contains("active") || !ck.items.length) return;
  const seen = seenMap();
  const all = ck.items.map(it => ({ ...it, seenOn: seen.get(it.kind + ":" + it.ref), up: upNow(it) }));
  const nSeen = all.filter(i => i.seenOn).length, nUp = all.filter(i => i.up?.vis && !i.seenOn).length;
  $("#ckCount").innerHTML = `${nSeen}<small> / ${all.length} seen</small>`;
  $("#ckBar").style.width = (100 * nSeen / all.length) + "%";
  $("#ckUp").textContent = nUp ? `${nUp} unseen ${nUp === 1 ? "is" : "are"} up now` : "";
  let list = all.filter(i => ck.kind === "all" || i.kind === ck.kind);
  if (ck.status === "todo") list = list.filter(i => !i.seenOn);
  if (ck.status === "seen") list = list.filter(i => i.seenOn);
  if (ck.status === "up") list = list.filter(i => i.up?.vis);
  const LIMIT = 100, shown = ck.showAll ? list : list.slice(0, LIMIT);
  $("#ckList").innerHTML = (shown.length ? shown.map(i => {
    const loggedTonight = isLogged(i.kind, i.ref);
    const where = i.up ? (i.up.vis ? `<span class="ck-up">Up now · alt ${i.up.o.alt.toFixed(0)}° ${compass(i.up.o.az)}</span>` : `<span class="ck-dim">Up but too faint now</span>`) : "Not up now";
    const meta = [i.kind === "planet" ? i.detail : `mag ${i.mag.toFixed(1)}`, i.kind !== "planet" ? i.detail : "", i.con ? esc(i.con) : ""].filter(Boolean).join(" · ");
    const btn = i.up?.vis ? `<button class="add ${loggedTonight ? "on" : ""}" data-log="${i.kind}:${esc(String(i.ref))}" title="${loggedTonight ? "Remove from tonight's log" : "Log it tonight"}">${loggedTonight ? "✓" : "+"}</button>` : "";
    return `<div class="ck-item ${i.seenOn ? "seen" : ""}" data-focus="${i.kind}:${esc(String(i.ref))}"${i.up ? "" : ' data-noup="1"'}>
      <span class="ck-rank">${i.rank}</span><span class="ck-box">${i.seenOn ? "✓" : ""}</span>
      <div class="main"><div class="t">${esc(i.name)}</div><div class="s">${meta}</div>
      <div class="s">${i.seenOn ? `<span class="ck-seen">Seen ${i.seenOn.first}${i.seenOn.times > 1 ? ` · ${i.seenOn.times}×` : ""}${i.seenOn.optics.some(o => o !== "naked-eye") ? ` · ${i.seenOn.optics.map(o => OPTICS[o]?.toLowerCase() || o).join(", ")}` : ""}</span> · ` : ""}${where}</div></div>${btn}</div>`;
  }).join("") : `<div class="empty">Nothing here with these filters.</div>`)
    + (!ck.showAll && list.length > LIMIT ? `<button class="btn ghost sm ck-more" id="ckMore">Show all ${list.length}</button>` : "");
}
$("#ckKind").addEventListener("click", e => { const b = e.target.closest("button"); if (!b) return;
  $$("#ckKind button").forEach(x => x.classList.toggle("active", x === b)); ck.kind = b.dataset.v; renderChecklist(); });
$("#ckStatus").addEventListener("click", e => { const b = e.target.closest("button"); if (!b) return;
  $$("#ckStatus button").forEach(x => x.classList.toggle("active", x === b)); ck.status = b.dataset.v; renderChecklist(); });
$("#ckList").addEventListener("click", e => {
  if (e.target.id === "ckMore") { ck.showAll = true; return renderChecklist(); }
  const add = e.target.closest("[data-log]");
  if (add) { const [k, r] = add.dataset.log.split(":"); toggleLog(k, k === "star" ? +r : r); return renderChecklist(); }
  const row = e.target.closest("[data-focus]"); if (!row) return;
  if (row.dataset.noup) return toast("Not above the horizon at this time — try another time with the slider");
  const [k, r] = row.dataset.focus.split(":"); focusObject({ kind: k, ref: k === "star" ? +r : r });
});

$("#sessNotes").addEventListener("input", e => { state.session.notes = e.target.value; patchSession({ notes: state.session.notes }); });
$$(".stars-rate").forEach(el => el.addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  const k = el.dataset.key, v = +b.dataset.v; state.session[k] = state.session[k] === v ? 0 : v;
  patchSession({ [k]: state.session[k] }); renderLog();
}));
$("#saveBtn").onclick = async () => {
  await flush();
  if (sync.failed) return toast("Couldn't reach the app — your changes are kept and will be retried");
  toast("Everything is saved in " + (state.logFile || "skylog.db"));
};
$("#exportBtn").onclick = e => { e.stopPropagation(); $("#exportMenu").classList.toggle("on"); };
document.addEventListener("click", () => $("#exportMenu").classList.remove("on"));
$("#exportMenu").addEventListener("click", async e => {
  const b = e.target.closest("button"); if (!b) return;
  if (b.dataset.fmt === "png") return exportImage();
  await flush();
  if (b.dataset.fmt === "filtered") {   // the whole log as currently filtered
    const a = document.createElement("a"); a.href = "/api/db/export.csv?" + filterParams(); a.download = "";
    document.body.appendChild(a); a.click(); a.remove();
    return toast(`Exported ${logList.data?.total ?? ""} observations — a copy is also in ${state.dataDir ? state.dataDir + "/exports" : "exports/"}`);
  }
  if (!state.session.persisted) return toast("Log something first");
  const a = document.createElement("a"); a.href = `/api/observations/${state.session.id}/export?fmt=${b.dataset.fmt}`; a.download = "";
  document.body.appendChild(a); a.click(); a.remove();
  toast("Exported — a copy is also in " + (state.dataDir ? state.dataDir + "/exports" : "exports/"));
});

/* --------------------------------------------------- image of what I saw */
let suppressLabels = false;
function renderSkyImage(w, h, view = { zoom: 1, px: 0, py: 0 }, opts = {}) {
  // re-render the sky off-screen (2x for crispness) with logged objects highlighted — not a screenshot
  const off = document.createElement("canvas"); off.width = w * 2; off.height = h * 2;
  const saved = { ctx, W, H, DPR, view: state.view, hl: state.highlightLogged, sel: state.selected };
  ctx = off.getContext("2d"); W = w; H = h; DPR = 2;
  state.view = view; state.highlightLogged = Object.values(loggedSets()).some(x => x.size > 0); state.selected = null;
  suppressLabels = !!opts.noLabels;
  try { draw(); } finally {
    suppressLabels = false;
    ({ ctx, W, H, DPR } = saved); state.view = saved.view; state.highlightLogged = saved.hl; state.selected = saved.sel;
    draw();
  }
  return off;
}
const IMG_MAX_ZOOM = 12;
function loggedExtent(w, h) {
  // bounding box (at zoom 1 on a w×h canvas) of every logged object that is up at the shown time
  const g = { R: Math.min(w, h) / 2 * 0.9, cx: w / 2, cy: h / 2 };
  const pts = [];
  for (const it of state.session.items) {
    const o = lookup(it.kind, it.ref); if (!o || o.alt <= 0) continue;
    if (it.kind === "constellation") {
      for (const seg of o.lines) for (const [alt, az] of seg) if (alt > 0) pts.push([...proj(alt, az, g), 0]);
    } else {
      const [x, y] = proj(o.alt, o.az, g);
      const r = it.kind === "dso" ? o.size / 60 / 2 * pxPerDeg(o.alt, g) : 0;
      // labels sit beside points: reserve their (unzoomed-size) width so they stay inside the frame
      pts.push([x - r, y - r, 0], [x + r, y + r, 12 + it.name.length * 6.5]);
    }
  }
  if (!pts.length) return null;
  return { g, pts };
}
function frameLogged(w, h) {
  // tightest zoom + pan that still contains every logged object (and its label) that is up now
  const ext = loggedExtent(w, h);
  if (!ext) return { zoom: 1, px: 0, py: 0 };
  const xs = ext.pts.map(p => p[0]), ys = ext.pts.map(p => p[1]);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  const bx = (minX + maxX) / 2, by = (minY + maxY) / 2;
  const fit = z => {   // labels keep their pixel size while the sky scales, so check the fit at zoom z
    let l = Infinity, r = -Infinity, t = Infinity, b = -Infinity;
    for (const [x, y, lw] of ext.pts) {
      const X = w / 2 + (x - bx) * z, Y = h / 2 + (y - by) * z;
      l = Math.min(l, X); r = Math.max(r, X + lw); t = Math.min(t, Y - 10); b = Math.max(b, Y + 10);
    }
    const m = 0.05;   // 5% margin
    return l >= w * m && r <= w * (1 - m) && t >= h * m && b <= h * (1 - m);
  };
  let lo = 1, hi = IMG_MAX_ZOOM;
  if (!fit(lo)) return { zoom: 1, px: 0, py: 0 };
  if (fit(hi)) lo = hi;
  else for (let i = 0; i < 30; i++) { const mid = (lo + hi) / 2; if (fit(mid)) lo = mid; else hi = mid; }
  // centre on the box *including* labels
  let l = Infinity, r = -Infinity;
  for (const [x, , lw] of ext.pts) { const X = (x - bx) * lo; l = Math.min(l, X); r = Math.max(r, X + lw); }
  const shiftX = -(l + r) / 2;
  return { zoom: lo, px: -(bx - w / 2) * lo + shiftX, py: -(by - h / 2) * lo };
}
function imageAspect() {
  // wide groups get a wide picture, tall groups a tall one (sky area 900–2000 × 1100 logical px)
  const ext = loggedExtent(1000, 1000);
  if (!ext) return 1;
  const xs = ext.pts.map(p => p[0]), ys = ext.pts.map(p => p[1]);
  const bw = Math.max(Math.max(...xs) - Math.min(...xs), 20), bh = Math.max(Math.max(...ys) - Math.min(...ys), 20);
  return Math.max(900 / 1100, Math.min(2000 / 1100, bw / bh));
}
async function exportImage() {
  const s = state.session, sky = state.sky;
  if (!sky) return toast("Sky not ready yet");
  toast("Rendering image…");
  await new Promise(r => setTimeout(r, 30));
  const SKY = 1100, PANEL = 520, S = 2;                      // logical px; output is 2x (2200 px tall)
  const SKYW = Math.round(SKY * imageAspect());              // sky area follows the shape of what you logged
  const out = document.createElement("canvas"); out.width = (SKYW + PANEL) * S; out.height = SKY * S;
  const c = out.getContext("2d"); c.scale(S, S);
  c.fillStyle = "#000"; c.fillRect(0, 0, SKYW + PANEL, SKY);
  const view = frameLogged(SKYW, SKY);
  const zoomed = view.zoom > 1.01;
  c.drawImage(renderSkyImage(SKYW, SKY, view), 0, 0, SKYW, SKY);
  c.fillStyle = "rgba(255,255,255,.08)"; c.fillRect(SKYW, 30, 1, SKY - 60);

  // whole-sky inset with the zoomed field outlined, for context
  const INSET = 300, insetX = SKYW + 32 + (PANEL - 56 - INSET) / 2, insetY = SKY - 40 - INSET;
  if (zoomed) {
    c.drawImage(renderSkyImage(INSET, INSET, { zoom: 1, px: 0, py: 0 }, { noLabels: true }), insetX, insetY, INSET, INSET);
    // image (X,Y) → zoom-1 position on the SKYW×SKY canvas → inset
    const R0 = Math.min(SKYW, SKY) / 2 * 0.9, Ri = INSET / 2 * 0.9;
    const back = (X, Y) => {
      const x0 = SKYW / 2 + (X - SKYW / 2 - view.px) / view.zoom, y0 = SKY / 2 + (Y - SKY / 2 - view.py) / view.zoom;
      return [insetX + INSET / 2 + (x0 - SKYW / 2) * Ri / R0, insetY + INSET / 2 + (y0 - SKY / 2) * Ri / R0];
    };
    const [ax, ay] = back(0, 0), [bx2, by2] = back(SKYW, SKY);
    c.strokeStyle = "#f5c86a"; c.lineWidth = 1.5; c.strokeRect(ax, ay, bx2 - ax, by2 - ay);
    c.font = `400 11px ${getComputedStyle(document.body).fontFamily}`; c.fillStyle = "#8a8a8a"; c.textAlign = "center";
    c.fillText(`Whole sky · box = this view (${view.zoom.toFixed(1)}× zoom)`, insetX + INSET / 2, insetY - 8);
    c.textAlign = "left";
  }

  const F = getComputedStyle(document.body).fontFamily;
  const x0 = SKYW + 32, maxW = PANEL - 56;
  let y = 52;
  const text = (t, size, weight, color, gap = 6) => {
    c.font = `${weight} ${size}px ${F}`; c.fillStyle = color;
    let str = String(t);
    while (c.measureText(str).width > maxW && str.length > 3) str = str.slice(0, -2) + "…";
    c.fillText(str, x0, y); y += size + gap;
  };
  const dateStr = new Date(s.date + "T12:00:00").toLocaleDateString(undefined, { weekday: "long", year: "numeric", month: "long", day: "numeric" });
  text("✦ Skylog", 13, 700, "#f5c86a", 14);
  text("Night of " + dateStr, 22, 900, "#ffffff", 8);
  text(`${s.place || "Custom site"} · ${fmtLat(state.lat)} ${fmtLon(state.lon)}`, 13, 400, "#a0a0a0");
  text(`Sky shown at ${localClock(state.minutes)} (UTC${state.tz >= 0 ? "+" : ""}${state.tz}) · Bortle ${state.bortle} · limit mag ${sky.limit_mag.toFixed(1)}`, 13, 400, "#a0a0a0");
  const rate = (k, label) => s[k] ? `${label} ${"★".repeat(s[k])}${"☆".repeat(5 - s[k])}` : "";
  const r = [rate("seeing", "Seeing"), rate("transparency", "Transparency")].filter(Boolean).join("   ");
  if (r) text(r, 13, 400, "#a0a0a0");
  y += 14;

  const colors = { planet: "#ff9d6b", dso: "#7ee0c8", constellation: "#8f9cff", star: "#f5d68a" };
  const nightKey = t => (t < "12:00" ? "1" : "0") + t;
  const items = [...s.items].sort((a, b) => nightKey(a.time).localeCompare(nightKey(b.time)));
  text(`${items.length} object${items.length === 1 ? "" : "s"} observed`, 15, 700, "#ffffff", 12);
  const bottom = zoomed ? insetY - 50 : SKY - 60;
  let hidden = 0;
  for (const [kind, label] of LOG_GROUPS) {
    const g = items.filter(i => i.kind === kind); if (!g.length) continue;
    if (y > bottom - 40) { hidden += g.length; continue; }
    text(`${label.toUpperCase()} · ${g.length}`, 11, 700, "#8a8a8a", 9);
    for (const it of g) {
      if (y > bottom) { hidden++; continue; }
      const o = lookup(it.kind, it.ref), up = o && o.alt > 0;
      c.fillStyle = colors[kind]; c.beginPath(); c.arc(x0 + 4, y - 5, 3.5, 0, Math.PI * 2); c.fill();
      c.font = `700 14px ${F}`; c.fillStyle = "#ececec";
      let name = it.name; while (c.measureText(name).width > maxW - 120 && name.length > 3) name = name.slice(0, -2) + "…";
      c.fillText(name, x0 + 16, y);
      c.font = `400 12px ${F}`; c.fillStyle = "#8a8a8a"; c.textAlign = "right";
      const opt = it.optics && it.optics !== "naked-eye" ? opticsLabel(it.optics, it.aperture_mm) + " · " : "";
      c.fillText(opt + it.time + (up ? "" : " · not up now"), x0 + maxW, y); c.textAlign = "left";
      y += 22;
    }
    y += 8;
  }
  if (hidden) text(`+${hidden} more in the log`, 12, 400, "#8a8a8a");
  if (s.notes) { y = Math.min(y + 6, bottom); text("“" + s.notes.replace(/\s+/g, " ") + "”", 12, 400, "#a0a0a0"); }
  c.font = `400 11px ${F}`; c.fillStyle = "#5a5a5a";
  c.fillText("Logged objects highlighted · made with Skylog", x0, SKY - 16);

  const fname = `skylog_${s.date}_${(s.place || "site").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "")}.jpg`;
  const blob = await new Promise(res => out.toBlob(res, "image/jpeg", 0.9));
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = fname;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  // keep a copy next to the other exports
  fetch("/api/export-image?name=" + encodeURIComponent(fname), { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: blob })
    .then(r => r.ok && toast("Image downloaded — a copy is also in " + (state.dataDir ? state.dataDir + "/exports" : "exports/")))
    .catch(() => toast("Image downloaded"));
}
$("#snapBtn").onclick = () => exportImage();

/* ------------------------------------------------- UI: observation database */
// (filter state `db.f` is shared with the log list — see UI: log)
const KIND_LABEL = { planet: "Planet", dso: "Deep-sky", constellation: "Const.", star: "Star" };
function conName(id) { return (id && state.sky?.conById.get(id)?.name) || id || ""; }
async function dbLoad() {
  const q = new URLSearchParams({ ...db.f, offset: db.offset, limit: db.limit });
  for (const [k, v] of [...q]) if (v === "") q.delete(k);
  try {
    const r = await fetch("/api/db/observations?" + q);
    db.data = await r.json();
    if (!r.ok) throw new Error(db.data.error);
  } catch (e) { $("#dbRows").innerHTML = `<tr><td colspan="11" class="db-empty">Couldn't load: ${esc(e.message)}</td></tr>`; return; }
  dbRender();
}
function dbCountRefresh() {   // something was saved: refresh the log list and the checklist ticks
  requestLogList(); loadSeen();
}
function dbRender() {
  const d = db.data; if (!d) return;
  $("#dbSummary").textContent = `${d.counts.active} observations across ${d.counts.nights} night${d.counts.nights === 1 ? "" : "s"}` +
    (d.counts.removed ? ` · ${d.counts.removed} removed (restorable)` : "") + ` · stored in ${state.logFile || "skylog.db"}`;
  syncFilterControls();
  $("#dbKinds").innerHTML = `<span><b>${d.total}</b> match</span>` +
    Object.entries(d.by_kind).map(([k, n]) => `<span>${{ planet: "Planets & Moon", dso: "Deep-sky", constellation: "Constellations", star: "Stars" }[k] || k}: <b>${n}</b></span>`).join("");
  $$(".db-table th[data-sort]").forEach(th => {
    th.classList.toggle("sorted", th.dataset.sort === db.f.sort);
    th.classList.toggle("asc", th.dataset.sort === db.f.sort && db.f.dir === "asc");
  });
  $("#dbRows").innerHTML = d.rows.length ? d.rows.map(r => {
    const o = r.optics || "naked-eye", removed = !!r.deleted_at;
    const desig = r.kind === "dso" && r.desig ? r.desig.split(" · ")[0] : r.kind === "star" && r.ref ? `HIP ${r.ref}` : "";
    return `<tr data-id="${esc(r.id)}" class="${db.sel.has(r.id) ? "sel" : ""}${removed ? " removed" : ""}">
      <td class="ck"><input type="checkbox" class="rowck"${db.sel.has(r.id) ? " checked" : ""}></td>
      <td>${esc(r.date)}</td><td>${esc(r.time || "")}</td>
      <td class="obj"><b>${esc(r.name)}</b>${desig && desig !== r.name ? `<small>${esc(desig)}</small>` : ""}</td>
      <td><span class="db-chip ${r.kind}">${r.ref === "moon" ? "Moon" : KIND_LABEL[r.kind] || r.kind}</span></td>
      <td>${esc(conName(r.kind === "constellation" ? r.ref : r.con))}</td>
      <td class="num">${r.mag != null ? (+r.mag).toFixed(1) : ""}</td>
      <td><div class="opt-cell"><select class="opt">${Object.entries(OPTICS).map(([k, v]) => `<option value="${k}"${k === o ? " selected" : ""}>${v}</option>`).join("")}</select>
        <input class="ap" type="number" min="5" max="2000" placeholder="mm" value="${r.aperture_mm ?? ""}"${o === "naked-eye" ? " hidden" : ""}></div></td>
      <td>${esc(r.place || "")}</td>
      <td><input class="note" value="${esc(r.notes || "")}" placeholder="—"></td>
      <td class="act">${removed ? `<button class="btn ghost sm" data-act="restore">Restore</button>` : `<button class="btn ghost sm" data-act="open" title="Open this night on the sky">Night</button> <button class="btn ghost sm" data-act="remove" title="Remove (restorable)">Remove</button>`}</td>
    </tr>`;
  }).join("") : `<tr><td colspan="11" class="db-empty">${d.counts.active || d.counts.removed ? "Nothing matches these filters." : "No observations yet — log something on the sky."}</td></tr>`;
  $("#dbAll").checked = d.rows.length > 0 && d.rows.every(r => db.sel.has(r.id));
  const from = d.total ? d.offset + 1 : 0, to = Math.min(d.offset + d.rows.length, d.total);
  $("#dbPager").innerHTML = `<span>${from}–${to} of ${d.total}</span><div class="btns">
    <button class="btn ghost sm" data-page="-1"${d.offset <= 0 ? " disabled" : ""}>‹ Previous</button>
    <button class="btn ghost sm" data-page="1"${to >= d.total ? " disabled" : ""}>Next ›</button></div>`;
  dbRenderBulk();
}
function dbRenderBulk() {
  $("#dbBulk").hidden = db.sel.size === 0;
  $("#dbSel").textContent = db.sel.size;
  $("#dbBulkAp").hidden = $("#dbBulkOptics").value === "naked-eye";
}
function dbOpen() {
  $("#dbView").hidden = false; closePopover();
  flush().then(dbLoad);   // make sure anything pending from the log is in the database first
  setTimeout(() => $("#dbQ").focus(), 50);
}
async function dbClose() {
  $("#dbView").hidden = true;
  for (const t of db.patchT.values()) clearTimeout(t);
  await dbFlushPatches();
  if (db.changed) { db.changed = false; await refreshFromServer(); loadSeen(); }
  else requestLogList(0);
}
const dbPending = new Map();
function dbPatch(row, fields) {
  // edits in the table are saved per row, shortly after you stop typing
  const p = dbPending.get(row.id) || { sid: row.session_id, fields: {} };
  Object.assign(p.fields, fields); dbPending.set(row.id, p);
  clearTimeout(db.patchT.get(row.id));
  db.patchT.set(row.id, setTimeout(dbFlushPatches, 600));
  db.changed = true;
}
async function dbFlushPatches() {
  const all = [...dbPending]; dbPending.clear();
  for (const [id, p] of all) {
    try { await api(`/api/items/${id}`, { session_id: p.sid, fields: p.fields }); }
    catch (e) { toast("Couldn't save edit: " + e.message); dbPending.set(id, p); }
  }
}
async function dbBulk(action, fields) {
  const ids = [...db.sel]; if (!ids.length) return;
  await dbFlushPatches();
  try { await api("/api/db/bulk", { ids, action, fields }); }
  catch (e) { return toast("Couldn't update: " + e.message); }
  db.changed = true;
  const n = ids.length;
  if (action === "delete") toast(`Removed ${n} observation${n === 1 ? "" : "s"}`, { label: "Undo", fn: async () => { await api("/api/db/bulk", { ids, action: "restore" }); dbLoad(); } });
  else if (action === "restore") toast(`Restored ${n} observation${n === 1 ? "" : "s"}`);
  else toast(`Updated ${n} observation${n === 1 ? "" : "s"}`);
  db.sel.clear(); dbLoad();
}
const rowOf = el => db.data.rows.find(r => r.id === el.closest("tr").dataset.id);
$("#dbClose").onclick = dbClose;
let dbQT = null;
$("#dbQ").addEventListener("input", e => { clearTimeout(dbQT); dbQT = setTimeout(() => setFilter({ q: e.target.value.trim() }), 250); });
$(".db-filters").addEventListener("change", e => {
  const k = e.target.dataset.f; if (k) setFilter({ [k]: e.target.value });
});
$("#dbReset").onclick = () => setFilter({ ...DBF0 });
$$(".db-table th[data-sort]").forEach(th => th.onclick = () => {
  const k = th.dataset.sort;
  setFilter(db.f.sort === k ? { dir: db.f.dir === "asc" ? "desc" : "asc" }
    : { sort: k, dir: ["name", "mag", "kind", "con", "place", "optics"].includes(k) ? "asc" : "desc" });
});
$("#dbPager").addEventListener("click", e => {
  const b = e.target.closest("[data-page]"); if (!b || b.disabled) return;
  db.offset = Math.max(0, db.offset + +b.dataset.page * db.limit); dbLoad();
  $(".db-table-wrap").scrollTop = 0;
});
$("#dbAll").addEventListener("change", e => {
  for (const r of db.data?.rows || []) e.target.checked ? db.sel.add(r.id) : db.sel.delete(r.id);
  dbRender();
});
$("#dbRows").addEventListener("change", e => {
  const row = e.target.closest("tr") && rowOf(e.target); if (!row) return;
  if (e.target.classList.contains("rowck")) {
    e.target.checked ? db.sel.add(row.id) : db.sel.delete(row.id);
    e.target.closest("tr").classList.toggle("sel", e.target.checked);
    $("#dbAll").checked = db.data.rows.every(r => db.sel.has(r.id));
    return dbRenderBulk();
  }
  if (e.target.classList.contains("opt")) {
    row.optics = e.target.value;
    row.aperture_mm = row.optics === "naked-eye" ? null : (row.aperture_mm || +state.optics[row.optics] || null);
    dbPatch(row, { optics: row.optics, aperture_mm: row.aperture_mm });
    const ap = e.target.closest("tr").querySelector(".ap");
    ap.hidden = row.optics === "naked-eye"; ap.value = row.aperture_mm ?? "";
  }
});
$("#dbRows").addEventListener("input", e => {
  const row = e.target.closest("tr") && rowOf(e.target); if (!row) return;
  if (e.target.classList.contains("note")) { row.notes = e.target.value; dbPatch(row, { notes: row.notes }); }
  if (e.target.classList.contains("ap")) { row.aperture_mm = +e.target.value || null; dbPatch(row, { aperture_mm: row.aperture_mm }); }
});
$("#dbRows").addEventListener("click", async e => {
  const b = e.target.closest("[data-act]"); if (!b) return;
  const row = rowOf(b);
  if (b.dataset.act === "remove" || b.dataset.act === "restore") {
    const del = b.dataset.act === "remove";
    try { await api(`/api/items/${row.id}/${del ? "delete" : "restore"}`); } catch (err) { return toast("Couldn't update: " + err.message); }
    db.changed = true;
    if (del) toast(`Removed ${row.name}`, { label: "Undo", fn: async () => { await api(`/api/items/${row.id}/restore`); db.changed = true; dbLoad(); } });
    else toast(`Restored ${row.name}`);
    return dbLoad();
  }
  if (b.dataset.act === "open") {
    await dbClose();
    await refreshFromServer();
    Object.assign(state, { date: row.date, place: row.place || state.place });
    const night = state.history.find(h => h.id === row.session_id);
    if (night) Object.assign(state, { lat: night.lat, lon: night.lon, tz: night.tz ?? state.tz, bortle: night.bortle ?? state.bortle });
    if (row.time) { const [hh, mm] = row.time.split(":").map(Number); state.minutes = ((hh + 12) % 24) * 60 + mm; }
    state.session = null; syncInputs(); onInputsChanged();
    $$(".tab").find(t => t.dataset.tab === "log").click();
    toast(`Night of ${row.date} · ${row.name} at ${row.time}`);
  }
});
$("#dbBulkOptics").addEventListener("change", dbRenderBulk);
$("#dbBulkApply").onclick = () => {
  const optics = $("#dbBulkOptics").value;
  const aperture_mm = optics === "naked-eye" ? null : (+$("#dbBulkAp").value || +state.optics[optics] || null);
  dbBulk("update", { optics, aperture_mm });
};
$("#dbBulkRemove").onclick = () => dbBulk("delete");
$("#dbBulkRestore").onclick = () => dbBulk("restore");
$("#dbBulkClear").onclick = () => { db.sel.clear(); dbRender(); };
$("#dbExport").onclick = async () => {
  await dbFlushPatches();
  const q = new URLSearchParams(db.f);
  for (const [k, v] of [...q]) if (v === "") q.delete(k);
  const a = document.createElement("a"); a.href = "/api/db/export.csv?" + q; a.download = "";
  document.body.appendChild(a); a.click(); a.remove();
  toast(`Exported ${db.data?.total ?? ""} observations — a copy is also in ${state.dataDir ? state.dataDir + "/exports" : "exports/"}`);
};

/* -------------------------------------------------- UI: optics selector */
function renderOptics() {
  const m = state.optics.mode;
  $$("#opticsSeg button").forEach(b => b.classList.toggle("active", b.dataset.o === m));
  $("#apWrap").hidden = m === "naked-eye";
  if (m !== "naked-eye" && document.activeElement !== $("#opticsAp")) $("#opticsAp").value = state.optics[m];
}
$("#opticsSeg").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  state.optics.mode = b.dataset.o; renderOptics(); saveSettings();
  afterLogChange();   // ✓ marks depend on the optics
  requestSky(0);      // ... and so does what counts as visible
  toast(`Logging with ${opticsLabel(state.optics.mode, state.optics.mode === "naked-eye" ? null : state.optics[state.optics.mode])}`);
});
$("#opticsAp").addEventListener("input", e => {
  const v = +e.target.value; if (!(v >= 5 && v <= 2000)) return;
  state.optics[state.optics.mode] = v; saveSettings();
  requestSky(400);      // what binoculars / a telescope can show depends on the aperture
});

/* -------------------------------------------------------- UI: history */
function historyList() {
  // saved nights, with tonight's live copy (it saves continuously) in place of its stored one
  const s = state.session, list = state.history.filter(h => h.id !== s?.id);
  if (s && (s.persisted || s.items.length)) list.push(s);
  return list.sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.created || "").localeCompare(a.created || ""));
}
state.deletedNights = []; state.showDeleted = false;
function renderHistory() {
  const el = $("#histList"), list = historyList();
  const deletedBtn = `<button class="btn ghost sm removed-toggle" id="deletedToggle">${state.showDeleted ? "Hide deleted nights" : "Deleted nights…"}</button>`
    + (state.showDeleted ? (state.deletedNights.length ? state.deletedNights.map(d => `<div class="removed-item"><span>${esc(d.date)} <small class="muted">${esc(d.place || "")} · ${d.items.length} logged</small></span><button class="btn ghost sm" data-restore-night="${esc(d.id)}">Restore</button></div>`).join("")
      : `<div class="muted small" style="padding:6px 2px">No deleted nights.</div>`) : "");
  if (!list.length) { el.innerHTML = `<div class="empty"><div class="big">🔭</div>No saved sessions yet.</div>` + deletedBtn; return; }
  el.innerHTML = list.map(h => {
    const cur = state.session?.id === h.id;
    const tags = h.items.slice(0, 8).map(i => `<span>${esc(i.name)}</span>`).join("") + (h.items.length > 8 ? `<span>+${h.items.length - 8}</span>` : "");
    return `<div class="hist ${cur ? "cur" : ""}" data-id="${h.id}"><div class="h1"><span>${esc(h.date)}</span><button class="del" title="Delete night (restorable)"><svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg></button></div>
      <div class="h2">${esc(h.place || "Custom site")} · Bortle ${h.bortle} · ${h.items.length} logged</div><div class="tags">${tags}</div></div>`;
  }).join("") + deletedBtn;
}
async function setNightDeleted(id, deleted) {
  await flush();
  await api(`/api/sessions/${id}/${deleted ? "delete" : "restore"}`);
  await loadHistory();
  if (deleted && state.session?.id === id) { state.session = null; ensureSession(); }
  else if (!deleted && state.session && !state.session.persisted) ensureSession();   // restored night may be tonight
  if (state.showDeleted) state.deletedNights = await (await fetch("/api/sessions/deleted")).json();
  renderLog(); renderHistory(); draw();
}
$("#histList").addEventListener("click", async e => {
  if (e.target.id === "deletedToggle") {
    state.showDeleted = !state.showDeleted;
    if (state.showDeleted) { try { state.deletedNights = await (await fetch("/api/sessions/deleted")).json(); } catch { state.deletedNights = []; } }
    return renderHistory();
  }
  const rn = e.target.closest("[data-restore-night]");
  if (rn) { await setNightDeleted(rn.dataset.restoreNight, false); return toast("Night restored"); }
  const card = e.target.closest(".hist"); if (!card) return;
  const h = historyList().find(x => x.id === card.dataset.id);
  if (e.target.closest(".del")) {
    if (!confirm(`Delete the night of ${h.date}? You can restore it from "Deleted nights".`)) return;
    try { await setNightDeleted(h.id, true); } catch (err) { return toast("Couldn't delete: " + err.message); }
    toast(`Deleted the night of ${h.date}`, { label: "Undo", fn: () => setNightDeleted(h.id, false) });
    return;
  }
  await flush();
  Object.assign(state, { date: h.date, lat: h.lat, lon: h.lon, place: h.place, tz: h.tz ?? state.tz, bortle: h.bortle });
  const first = h.items[0];
  if (first?.time) { const [hh, mm] = first.time.split(":").map(Number); state.minutes = ((hh + 12) % 24) * 60 + mm; }
  state.session = null; syncInputs(); onInputsChanged();
  $$(".tab").find(t => t.dataset.tab === "log").click();
});

/* ------------------------------------------------------------ tabs */
$$(".tab").forEach(t => t.onclick = () => {
  $$(".tab").forEach(x => x.classList.toggle("active", x === t));
  $$(".tab-body").forEach(b => b.classList.toggle("active", b.id === "tab-" + t.dataset.tab));
  if (t.dataset.tab === "stats") fetchStats();
  if (t.dataset.tab === "checklist") renderChecklist();
});

/* ----------------------------------------------------------- inputs */
const BORTLE = {
  1: ["Excellent dark site", 7.6], 2: ["Truly dark site", 7.1], 3: ["Rural sky", 6.6], 4: ["Rural/suburban transition", 6.2],
  5: ["Suburban sky", 5.8], 6: ["Bright suburban sky", 5.3], 7: ["Suburban/urban transition", 4.8], 8: ["City sky", 4.3], 9: ["Inner-city sky", 3.8],
};
function syncInputs() {
  $("#place").value = state.place; $("#coords").value = fmtCoords(state.lat, state.lon); $("#coords").classList.remove("err");
  $("#date").value = state.date; $("#tz").value = state.tz; $("#minutes").value = state.minutes;
  $("#bortle").value = state.bortle; $("#hlLogged").checked = state.highlightLogged; $("#showLogged").checked = state.showLogged;
  updateLabels(); renderPlaces();
}
function updateLabels() {
  $("#timeLabel").textContent = localClock(state.minutes);
  $("#bortleNum").textContent = state.bortle;
  $("#bortleLabel").textContent = BORTLE[state.bortle][0];
  // what you'll notice is about a magnitude brighter than the faintest star detectable with effort
  $("#bortleNelm").textContent = state.eyeLimit.on ? `your limit: mag ${(+state.eyeLimit.value).toFixed(1)}`
    : `you'll notice ≈ mag ${(BORTLE[state.bortle][1] - 0.8).toFixed(1)}`;
  $("#bortleNelm").title = `Faintest star you'll easily notice overhead. With effort the limit is about mag ${BORTLE[state.bortle][1]}.`;
  $("#limOn").checked = state.eyeLimit.on; $("#limRow").hidden = !state.eyeLimit.on;
  if (document.activeElement !== $("#limVal")) $("#limVal").value = (+state.eyeLimit.value).toFixed(1);
}
function onInputsChanged(delay) {
  updateLabels(); renderPlaces(); saveSettings();
  ensureSession(); requestSky(delay);
}

/* settings persist to a file via the server (survive port changes / browsers) */
let settingsT = null;
function saveSettings() {
  const settings = {
    location: { place: state.place, lat: state.lat, lon: state.lon, tz: state.tz, bortle: state.bortle },
    layers: state.layers, highlightLogged: state.highlightLogged, showLogged: state.showLogged, optics: state.optics,
    eyeLimit: state.eyeLimit,
  };
  store.set("inputs", settings.location); store.set("layers", state.layers); store.set("hlLogged", state.highlightLogged);
  store.set("optics", state.optics); store.set("eyeLimit", state.eyeLimit);
  clearTimeout(settingsT);
  settingsT = setTimeout(() => fetch("/api/settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(settings) }).catch(() => {}), 400);
}
async function loadSettings() {
  try {
    const s = await (await fetch("/api/settings")).json();
    if (s.location && isFinite(s.location.lat)) Object.assign(state, s.location);
    if (s.layers) for (const k in state.layers) Object.assign(state.layers[k], s.layers[k] || {});
    if (typeof s.highlightLogged === "boolean") state.highlightLogged = s.highlightLogged;
    if (typeof s.showLogged === "boolean") state.showLogged = s.showLogged;
    if (s.optics && OPTICS[s.optics.mode]) Object.assign(state.optics, s.optics);
    if (s.eyeLimit && typeof s.eyeLimit.on === "boolean") Object.assign(state.eyeLimit, s.eyeLimit);
  } catch { /* fall back to browser storage */ }
}

/* ---- coordinate parsing: decimal, hemispheres, DMS, map links */
function fmtCoords(lat, lon) { return `${(+lat).toFixed(4)}, ${(+lon).toFixed(4)}`; }
function parseCoords(text) {
  let t = String(text).trim()
    .replace(/[′’‘`]/g, "'").replace(/[″“”]/g, '"').replace(/''/g, '"').replace(/º|˚/g, "°")
    .replace(/\b(north)\b/gi, "N").replace(/\b(south)\b/gi, "S").replace(/\b(east)\b/gi, "E").replace(/\b(west)\b/gi, "W");
  // map links: ...@51.50,-0.12,15z  or  ?q=51.50,-0.12  or  geo:51.50,-0.12
  const link = t.match(/[@=:]\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/);
  if (link && /[a-z]{3,}/i.test(t.replace(/\b[NSEW]\b/gi, ""))) return check(+link[1], +link[2]);
  const dms = (nums, hemi) => {
    let [d, m = 0, sec = 0] = nums.map(Number);
    let v = Math.abs(d) + m / 60 + sec / 3600;
    if (d < 0 || /^-/.test(nums[0]) || /[SW]/i.test(hemi || "")) v = -v;
    return v;
  };
  // with hemisphere letters, e.g. 51°30'26"N 0°07'39"W  /  N51.51 W0.13
  const NUM = `(-?\\d+(?:\\.\\d+)?)\\s*°?\\s*(?:(\\d+(?:\\.\\d+)?)\\s*'?\\s*)?(?:(\\d+(?:\\.\\d+)?)\\s*"?\\s*)?`;
  const prefix = /^\s*[NSEW]/i.test(t);  // "N 51.5 W 0.12" vs "51.5N 0.12W"
  const hemiRe = new RegExp(prefix ? `([NSEW])\\s*${NUM}` : `${NUM}([NSEW])`, "gi");
  const parts = [];
  for (const m of t.matchAll(hemiRe)) {
    const g = prefix ? m.slice(1) : [m[4], m[1], m[2], m[3]];  // -> [hemi, d, m, s]
    parts.push({ hemi: g[0].toUpperCase(), nums: g.slice(1).filter(x => x != null) });
  }
  if (parts.length === 2 && parts.every(p => p.hemi)) {
    const latP = parts.find(p => /[NS]/.test(p.hemi)), lonP = parts.find(p => /[EW]/.test(p.hemi));
    if (latP && lonP) return check(dms(latP.nums, latP.hemi), dms(lonP.nums, lonP.hemi));
  }
  // plain numbers: "lat, lon" or "d m s, d m s"
  const halves = t.includes(",") ? t.split(",") : null;
  if (halves && halves.length === 2) {
    const a = halves[0].match(/-?\d+(?:\.\d+)?/g), b = halves[1].match(/-?\d+(?:\.\d+)?/g);
    if (a && b) return check(dms(a, halves[0].match(/[NSEW]/i)?.[0]), dms(b, halves[1].match(/[NSEW]/i)?.[0]));
  }
  const nums = t.match(/-?\d+(?:\.\d+)?/g) || [];
  if (nums.length === 2 || nums.length === 4 || nums.length === 6) {
    const h = nums.length / 2; return check(dms(nums.slice(0, h)), dms(nums.slice(h)));
  }
  return { error: "Couldn't read that — try “51.5074, -0.1278”" };
  function check(lat, lon) {
    if (!isFinite(lat) || !isFinite(lon)) return { error: "Couldn't read that" };
    if (Math.abs(lat) > 90) return { error: "Latitude must be between -90 and 90" };
    if (Math.abs(lon) > 180) return { error: "Longitude must be between -180 and 180" };
    return { lat: +lat.toFixed(5), lon: +lon.toFixed(5) };
  }
}
function setHint(html, cls = "") { const h = $("#coordHint"); h.innerHTML = html; h.className = "hint " + cls; }
function tzHint() {
  const est = Math.round(state.lon / 15 * 2) / 2;
  return Math.abs(est - state.tz) >= 1 ? ` · <a id="tzFix">use UTC${est >= 0 ? "+" : ""}${est}?</a>` : "";
}
function applyCoords() {
  const r = parseCoords($("#coords").value);
  if (r.error) { $("#coords").classList.add("err"); setHint(r.error, "err"); return; }
  $("#coords").classList.remove("err");
  const moved = Math.abs(r.lat - state.lat) > 1e-4 || Math.abs(r.lon - state.lon) > 1e-4;
  state.lat = r.lat; state.lon = r.lon;
  if (moved) {
    const saved = state.places.find(p => Math.abs(p.lat - r.lat) < 1e-4 && Math.abs(p.lon - r.lon) < 1e-4);
    state.place = saved ? saved.name : "Custom site";
    if (saved) { state.tz = saved.tz; if (saved.bortle) state.bortle = saved.bortle; }
  }
  syncInputs();
  setHint(`✓ ${fmtLat(r.lat)} ${fmtLon(r.lon)}` + tzHint(), "ok");
  if (moved) onInputsChanged();
}
$("#coords").addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); applyCoords(); } });
$("#coords").addEventListener("change", applyCoords);
$("#coords").addEventListener("paste", () => setTimeout(applyCoords, 0));
$("#coordsGo").onclick = applyCoords;
$("#coordHint").addEventListener("click", e => {
  if (e.target.id !== "tzFix") return;
  state.tz = Math.round(state.lon / 15 * 2) / 2; syncInputs(); onInputsChanged();
  setHint(`UTC offset set to ${state.tz >= 0 ? "+" : ""}${state.tz} (estimated from longitude — adjust if needed)`, "ok");
});

/* ---- saved places (stored in places.json next to your observations) */
state.places = [];
async function loadPlaces() { try { state.places = await (await fetch("/api/places")).json(); } catch { state.places = []; } }
function renderCityList() {
  $("#cities").innerHTML = [...state.places.map(p => `<option value="${esc(p.name)}">★ saved · ${fmtCoords(p.lat, p.lon)}</option>`),
    ...CITIES.map(c => `<option value="${esc(c[0])}">`)].join("");
}
function renderPlaces() {
  $("#places").innerHTML = state.places.map(p => {
    const cur = Math.abs(p.lat - state.lat) < 1e-4 && Math.abs(p.lon - state.lon) < 1e-4;
    return `<span class="place-chip ${cur ? "cur" : ""}" data-name="${esc(p.name)}" title="${fmtLat(p.lat)} ${fmtLon(p.lon)} · UTC${p.tz >= 0 ? "+" : ""}${p.tz}${p.bortle ? ` · Bortle ${p.bortle}` : ""}"><span class="nm">★ ${esc(p.name)}</span><button class="x" title="Remove">×</button></span>`;
  }).join("");
}
function usePlace(p) {
  Object.assign(state, { place: p.name, lat: p.lat, lon: p.lon, tz: p.tz }, p.bortle ? { bortle: p.bortle } : {});
  syncInputs(); setHint(`✓ ${fmtLat(p.lat)} ${fmtLon(p.lon)}`, "ok"); onInputsChanged();
}
$("#places").addEventListener("click", async e => {
  const chip = e.target.closest(".place-chip"); if (!chip) return;
  const p = state.places.find(x => x.name === chip.dataset.name);
  if (e.target.closest(".x")) {
    state.places = await (await fetch("/api/places?name=" + encodeURIComponent(p.name), { method: "DELETE" })).json();
    renderPlaces(); renderCityList(); toast(`Removed “${p.name}”`); return;
  }
  usePlace(p);
});
$("#savePlace").onclick = () => {
  const f = $("#saveForm"); f.classList.toggle("on");
  const generic = !state.place || state.place === "Custom site" || state.place === "My location" || CITIES.some(c => c[0] === state.place);
  $("#saveName").value = generic ? "" : state.place;
  if (f.classList.contains("on")) $("#saveName").focus();
};
$("#saveCancel").onclick = () => $("#saveForm").classList.remove("on");
async function confirmSavePlace() {
  const name = $("#saveName").value.trim();
  if (!name) { $("#saveName").focus(); return toast("Give the place a name"); }
  const r = await fetch("/api/places", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, lat: state.lat, lon: state.lon, tz: state.tz, bortle: state.bortle }) });
  const res = await r.json();
  if (!r.ok) return toast(res.error || "Couldn't save place");
  state.places = res; state.place = name;
  $("#saveForm").classList.remove("on"); syncInputs(); renderCityList(); onInputsChanged();
  toast(`★ Saved “${name}” — it'll be here next time`);
}
$("#saveConfirm").onclick = confirmSavePlace;
$("#saveName").addEventListener("keydown", e => { if (e.key === "Enter") confirmSavePlace(); if (e.key === "Escape") $("#saveForm").classList.remove("on"); });

$("#place").addEventListener("change", e => {
  const v = e.target.value.trim(), lc = v.toLowerCase();
  const saved = state.places.find(p => p.name.toLowerCase() === lc);
  if (saved) return usePlace(saved);
  const c = CITIES.find(c => c[0].toLowerCase() === lc);
  state.place = v || "Custom site";
  if (c) { [state.place, state.lat, state.lon, state.tz] = c; syncInputs(); setHint(`✓ ${fmtLat(state.lat)} ${fmtLon(state.lon)}`, "ok"); }
  onInputsChanged();
});
$("#tz").addEventListener("change", e => {
  const v = parseFloat(e.target.value); if (!isFinite(v) || v < -12 || v > 14) return syncInputs();
  state.tz = v; onInputsChanged();
});
$("#date").addEventListener("change", e => { if (e.target.value) { state.date = e.target.value; onInputsChanged(); } });
$("#minutes").addEventListener("input", e => { state.minutes = +e.target.value; updateLabels(); requestSky(0); });
$("#bortle").addEventListener("input", e => { state.bortle = +e.target.value; onInputsChanged(0); });
// your own naked-eye limit: overrides the one the Bortle class implies (Bortle still sets the sky glow)
$("#limOn").addEventListener("change", e => {
  state.eyeLimit.on = e.target.checked;
  if (state.eyeLimit.on && !(+state.eyeLimit.value > 0)) state.eyeLimit.value = +(BORTLE[state.bortle][1] - 0.8).toFixed(1);
  saveSettings(); updateLabels(); requestSky(0);
});
$("#limVal").addEventListener("input", e => {
  const v = +e.target.value; if (!(v >= 1 && v <= 8)) return;
  state.eyeLimit.value = v; saveSettings(); updateLabels(); requestSky(300);
});
$("#now").onclick = () => { nowToInputs(); syncInputs(); onInputsChanged(); };
$("#hlLogged").addEventListener("change", e => {
  state.highlightLogged = e.target.checked;
  if (state.highlightLogged) { state.showLogged = true; $("#showLogged").checked = true; }   // highlighting needs the marks
  saveSettings(); draw();
});
$("#showLogged").addEventListener("change", e => {
  state.showLogged = e.target.checked;
  if (!state.showLogged && state.highlightLogged) { state.highlightLogged = false; $("#hlLogged").checked = false; }
  saveSettings(); draw();
  toast(state.showLogged ? "Logged objects marked on the map" : "Map cleared — your log is unchanged");
});
$("#geo").onclick = () => {
  if (!navigator.geolocation) return toast("Geolocation not available");
  toast("Locating…");
  navigator.geolocation.getCurrentPosition(p => {
    state.lat = +p.coords.latitude.toFixed(4); state.lon = +p.coords.longitude.toFixed(4);
    state.place = "My location"; state.tz = -new Date().getTimezoneOffset() / 60;
    syncInputs(); onInputsChanged(); toast("Location set — ★ save it to reuse later");
  }, err => toast("Location unavailable: " + err.message), { timeout: 10000 });
};
let playT = null;
$("#play").onclick = () => {
  const b = $("#play");
  if (playT) { clearInterval(playT); playT = null; b.classList.remove("on"); return; }
  b.classList.add("on");
  playT = setInterval(() => { state.minutes = (state.minutes + 5) % 1440; $("#minutes").value = state.minutes; updateLabels(); requestSky(0); }, 120);
};

/* layers panel */
function renderLayers() { $("#layers").innerHTML = LAYERS.map(l => {
  const s = state.layers[l.key];
  return `<div class="layer ${s.on ? "" : "off"}" data-k="${l.key}">
    <label class="name" for="ly-${l.key}"><i class="sw" style="background:${l.color}"></i>${l.label}</label>
    <label><input type="checkbox" id="ly-${l.key}" ${s.on ? "checked" : ""}><i class="switch"></i></label>
    <div class="op"><input type="range" class="range" min="0" max="1" step="0.05" value="${s.op}"><span>${Math.round(s.op * 100)}%</span></div>
  </div>`;
}).join(""); }
$("#layers").addEventListener("input", e => {
  const row = e.target.closest(".layer"), k = row.dataset.k, s = state.layers[k];
  if (e.target.type === "checkbox") { s.on = e.target.checked; row.classList.toggle("off", !s.on); }
  else { s.op = +e.target.value; row.querySelector(".op span").textContent = Math.round(s.op * 100) + "%"; }
  saveSettings(); draw();
});

/* ------------------------------------------- printable monthly sky maps (PDF) */
const BORTLE_NAMES = ["", "Excellent dark site", "Truly dark site", "Rural sky", "Rural/suburban transition", "Suburban sky",
  "Bright suburban sky", "Suburban/urban transition", "City sky", "Inner-city sky"];
const mapsOpts = { year: new Date().getFullYear(), months: "all", hours: [20, 22, 0], bortle: 5,
  binoculars: null, telescope: null, mark: { "naked-eye": true, binoculars: true, telescope: true }, paper: "a4",
  ...store.get("skymaps", {}) };
function mapsOpen() {
  const o = mapsOpts;
  const tzs = (state.tz >= 0 ? "+" : "") + state.tz;
  $("#mapsWhere").innerHTML = `For <b>${esc(state.place || "Custom site")}</b> · ${Math.abs(state.lat).toFixed(2)}°${state.lat >= 0 ? "N" : "S"} `
    + `${Math.abs(state.lon).toFixed(2)}°${state.lon >= 0 ? "E" : "W"} · UTC${tzs} <span class="muted">— change the location in the left panel</span>`;
  $("#mapsYear").value = o.year;
  $("#mapsMonths").innerHTML = `<option value="all">Whole year (12 months)</option>` +
    Array.from({ length: 12 }, (_, i) => `<option value="${i + 1}">${new Date(2000, i, 1).toLocaleString(undefined, { month: "long" })} only</option>`).join("");
  $("#mapsMonths").value = String(o.months);
  $$(".maps-hours select").forEach((el, i) => {
    el.innerHTML = Array.from({ length: 24 }, (_, k) => (k + 12) % 24)
      .map(h => `<option value="${h}">${String(h).padStart(2, "0")}:00 (${h % 12 || 12} ${h < 12 ? "AM" : "PM"})</option>`).join("");
    el.value = o.hours[i];
  });
  $("#mapsBortle").value = o.bortle; mapsBortleLabel();
  $("#mapsBino").value = o.binoculars ?? state.optics.binoculars ?? 50;
  $("#mapsScope").value = o.telescope ?? state.optics.telescope ?? 200;
  $$("[data-mark]").forEach(el => { el.checked = o.mark[el.dataset.mark] !== false; });
  $("#mapsPaper").value = o.paper;
  $("#mapsDlg").hidden = false;
  $("#mapsGo").focus();
}
function mapsBortleLabel() { const b = +$("#mapsBortle").value; $("#mapsBortleVal").textContent = `Bortle ${b} · ${BORTLE_NAMES[b]}`; }
function mapsRead() {
  Object.assign(mapsOpts, {
    year: +$("#mapsYear").value || new Date().getFullYear(), months: $("#mapsMonths").value,
    hours: $$(".maps-hours select").map(el => +el.value), bortle: +$("#mapsBortle").value,
    binoculars: +$("#mapsBino").value || 50, telescope: +$("#mapsScope").value || 200,
    mark: Object.fromEntries($$("[data-mark]").map(el => [el.dataset.mark, el.checked])), paper: $("#mapsPaper").value,
  });
  store.set("skymaps", mapsOpts);
}
async function mapsGenerate() {
  mapsRead();
  const o = mapsOpts, btn = $("#mapsGo");
  if (new Set(o.hours).size < 3) { $("#mapsStatus").textContent = "Pick three different hours."; return; }
  btn.disabled = true; btn.textContent = "Drawing…";
  $("#mapsStatus").textContent = o.months === "all" ? "Computing 12 months of skies — a few seconds…" : "Computing…";
  try {
    const r = await fetch("/api/skymaps", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
      year: o.year, months: o.months === "all" ? null : [+o.months], hours: o.hours, bortle: o.bortle,
      lat: state.lat, lon: state.lon, tz: state.tz, place: state.place,
      aperture: { binoculars: o.binoculars, telescope: o.telescope }, mark: o.mark, paper: o.paper,
    }) });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
    const blob = await r.blob();
    const name = (r.headers.get("Content-Disposition") || "").match(/filename="([^"]+)"/)?.[1] || "Skylog-sky-maps.pdf";
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    const saved = decodeURIComponent(r.headers.get("X-Saved-To") || "");
    $("#mapsStatus").textContent = `Downloaded ${name}` + (saved ? ` — a copy is in ${saved.replace(/\/[^/]*$/, "")}` : "");
    toast("Sky maps PDF downloaded");
  } catch (e) {
    $("#mapsStatus").textContent = "Couldn't make the PDF: " + e.message;
  } finally { btn.disabled = false; btn.textContent = "Download PDF"; }
}
function mapsClose() { mapsRead(); $("#mapsDlg").hidden = true; }
$("#mapsBtn").onclick = mapsOpen;
$("#mapsClose").onclick = mapsClose;
$("#mapsGo").onclick = mapsGenerate;
$("#mapsBortle").addEventListener("input", mapsBortleLabel);
$("#mapsDlg").addEventListener("click", e => { if (e.target.id === "mapsDlg") mapsClose(); });

document.addEventListener("keydown", e => {
  if (!$("#mapsDlg").hidden) {   // sky maps dialog open: Esc closes it, sky shortcuts are paused
    if (e.key === "Escape") mapsClose();
    return;
  }
  if (!$("#dbView").hidden) {   // database view open: Esc closes it, sky shortcuts are paused
    if (e.key === "Escape") dbClose();
    return;
  }
  if (e.target.matches("input, textarea")) return;
  if (e.key === "Escape") closePopover();
  if (e.key === "h") {
    state.highlightLogged = !state.highlightLogged; $("#hlLogged").checked = state.highlightLogged;
    if (state.highlightLogged) { state.showLogged = true; $("#showLogged").checked = true; }
    saveSettings(); draw();
  }
  if (e.key === "ArrowRight" || e.key === "ArrowLeft") { state.minutes = Math.max(0, Math.min(1435, state.minutes + (e.key === "ArrowRight" ? 15 : -15))); $("#minutes").value = state.minutes; updateLabels(); requestSky(0); }
});
window.addEventListener("pagehide", () => {
  flushWithBeacon();   // only the pending small changes — never a whole night
  navigator.sendBeacon?.("/api/bye?tab=" + TAB_ID, "");
});
/* heartbeat: the packaged app shuts down a while after its last tab closes */
const TAB_ID = Math.random().toString(36).slice(2, 10);
async function ping() {
  try { const r = await (await fetch("/api/ping?tab=" + TAB_ID)).json(); state.dataDir = r.data_dir; state.logFile = r.log_file; } catch { /* server gone */ }
}
setInterval(ping, 10000);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { flush(); return; }
  ping(); refreshFromServer();   // show what other tabs saved while this one was in the background
});

/* ------------------------------------------------------------- boot */
(async function boot() {
  await Promise.all([loadSettings(), loadPlaces(), loadChecklist(), document.fonts?.load("400 12px Lato").catch(() => {})]);
  document.fonts?.ready.then(() => draw());
  renderLayers(); renderCityList(); renderOptics();
  nowToInputs();
  syncInputs();
  await ping();
  loadSeen();   // checklist ticks from every observation in the database
  await loadHistory();
  ensureSession();
  renderHistory();
  fetchSky();
})();
