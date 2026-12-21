// Squat Analyse – Prototyp
// Läuft komplett im Browser: MediaPipe Pose Landmarker (WASM/WebGL) rechnet auf dem Gerät.
// Alle Punkte (Gelenke, Hantelscheibe, Stangenende) lassen sich per Maus/Finger korrigieren
// oder komplett manuell setzen und dann automatisch durchs Video verfolgen.

const params = new URLSearchParams(location.search);
const MP_VERSION = '1.5.0';
const MP_BASE = params.get('mp') || `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}`;
const MODEL_URL = (m) =>
  `https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_${m}/float16/latest/pose_landmarker_${m}.task`;

// MediaPipe-Landmark-Indizes (Pose, 33 Punkte)
const IDX = {
  left:  { ear: 7, sh: 11, el: 13, wr: 15, hip: 23, knee: 25, ank: 27, heel: 29, toe: 31 },
  right: { ear: 8, sh: 12, el: 14, wr: 16, hip: 24, knee: 26, ank: 28, heel: 30, toe: 32 },
};
// Bearbeitbare Punkte und ihre Namen
const JOINTS = ['sh', 'hip', 'knee', 'ank', 'heel', 'toe'];
const BARPTS = ['hub', 'tip'];
const NAMES = { sh: 'Schulter', hip: 'Hüfte', knee: 'Knie', ank: 'Sprunggelenk', heel: 'Ferse', toe: 'Zehen', hub: 'Scheibe', tip: 'Stangenende' };
const BONES = [['sh', 'hip'], ['hip', 'knee'], ['knee', 'ank'], ['ank', 'heel'], ['heel', 'toe'], ['ank', 'toe']];
const EXTRA_BONES = [['ear', 'sh'], ['sh', 'el'], ['el', 'wr']]; // nur aus der KI-Erkennung, nicht bearbeitbar
const PLATE_CM = 45; // Standard-Durchmesser Hantelscheibe (Bumper/Olympia)
const COLORS = { knee: '#ff9f1c', hip: '#4ea8de', trunk: '#52b788', bar: '#ffe66d', center: '#ff5dc8', edit: '#00e0ff' };

const $ = (id) => document.getElementById(id);
const video = $('video'), view = $('view'), vctx = view.getContext('2d');
const chart = $('chart'), cctx = chart.getContext('2d');
const work = document.createElement('canvas'), wctx = work.getContext('2d', { willReadFrequently: true });
const track = document.createElement('canvas'), tctx = track.getContext('2d', { willReadFrequently: true });

let vw = 0, vh = 0;            // Originalgröße Video
let rate = 30;                 // Analyse-Bilder pro Sekunde
let frames = [];               // [{t, lm:[[x,y,v]...]|null, base:{key:{x,y,v}}|null}]  (x,y normiert 0..1)
let edits = {};                // {key: [{i, dx, dy}]}  Korrekturen als Schlüsselbilder (normiert)
let metrics = [];              // pro Frame berechnete Werte
let side = 'left';
let barSeed = null;            // {t, x, y, r, tip:{x,y}} normiert
let analyzing = false, editMode = false, manualMode = false;
let fileName = 'video';

// ---------- Video laden ----------
$('file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  fileName = file.name.replace(/\.[^.]+$/, '');
  frames = []; metrics = []; edits = {}; barSeed = null; manualMode = false; setEdit(false);
  $('reps').textContent = 'Noch keine Analyse.';
  video.src = URL.createObjectURL(file);
  video.load();
  await once(video, 'loadedmetadata');
  try { await video.play(); video.pause(); } catch (_) { /* iOS: ok */ }
  vw = video.videoWidth; vh = video.videoHeight;
  const s = Math.min(1, 960 / Math.max(vw, vh));
  work.width = Math.round(vw * s); work.height = Math.round(vh * s);
  track.width = Math.round(work.width / 2); track.height = Math.round(work.height / 2);
  layout();
  await seekTo(0.01);
  render();
  enable();
  $('csv').disabled = true;
  setHint('Optional: Tippe auf die Mitte der Hantelscheibe, um den Stangenweg zu verfolgen. Dann „Analysieren“ (KI) oder „Manuell setzen“.');
  setStatus(`Video geladen: ${vw}×${vh}, ${video.duration.toFixed(1)} s`);
});

function once(el, ev) { return new Promise((r) => el.addEventListener(ev, r, { once: true })); }

function seekTo(t) {
  return new Promise((resolve) => {
    if (Math.abs(video.currentTime - t) < 1e-4) return resolve();
    video.addEventListener('seeked', () => resolve(), { once: true });
    video.currentTime = t;
  });
}

// ---------- Layout ----------
function layout() {
  if (!vw) return;
  const stage = view.parentElement;
  const maxW = stage.clientWidth, maxH = window.innerHeight * 0.7;
  const scale = Math.min(maxW / vw, maxH / vh);
  const cw = Math.round(vw * scale), ch = Math.round(vh * scale);
  const dpr = window.devicePixelRatio || 1;
  view.style.width = cw + 'px'; view.style.height = ch + 'px'; view.style.margin = '0 auto';
  view.width = Math.round(cw * dpr); view.height = Math.round(ch * dpr);
  const r = chart.getBoundingClientRect();
  chart.width = Math.round(r.width * dpr); chart.height = Math.round(r.height * dpr);
  render();
}
window.addEventListener('resize', layout);

// ---------- Hantel antippen (vor der Analyse) ----------
view.addEventListener('click', (e) => {
  if (!vw || analyzing || editMode || frames.length) return;
  const r = view.getBoundingClientRect();
  const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
  const sameFrame = barSeed && Math.abs(barSeed.t - video.currentTime) < 0.05;
  if (sameFrame && barSeed.r == null) {
    barSeed.r = Math.hypot((x - barSeed.x) * vw, (y - barSeed.y) * vh);
    setHint(`Scheibe markiert (Ø ${PLATE_CM} cm angenommen). Optional: Tippe auf das Ende der Hantelstange (Hülse), damit der Stangen-Schwerpunkt geschätzt wird.`);
  } else if (sameFrame && !barSeed.tip) {
    barSeed.tip = { x, y };
    setHint('Stangenende markiert. Jetzt „Analysieren“ oder „Manuell setzen“. Erneut tippen setzt alle Markierungen neu.');
  } else {
    barSeed = { t: video.currentTime, x, y, r: null, tip: null };
    setHint('Mitte markiert. Optional: Tippe auf den äußeren Rand der Scheibe (für cm). Sonst „Analysieren“.');
  }
  render();
});

// ---------- MediaPipe ----------
let visionMod = null, fileset = null;
async function createLandmarker(model) {
  if (!visionMod) {
    visionMod = await import(`${MP_BASE}/vision_bundle.mjs`);
    fileset = await visionMod.FilesetResolver.forVisionTasks(`${MP_BASE}/wasm`);
  }
  const opts = (delegate) => ({
    baseOptions: { modelAssetPath: MODEL_URL(model), delegate },
    runningMode: 'VIDEO', numPoses: 1,
    minPoseDetectionConfidence: 0.5, minPosePresenceConfidence: 0.5, minTrackingConfidence: 0.5,
  });
  try { return await visionMod.PoseLandmarker.createFromOptions(fileset, opts('GPU')); }
  catch (err) {
    console.warn('GPU nicht verfügbar, nutze CPU', err);
    return await visionMod.PoseLandmarker.createFromOptions(fileset, opts('CPU'));
  }
}

async function grab(i) {
  const t = (i + 0.25) / rate;
  await seekTo(t);
  wctx.drawImage(video, 0, 0, work.width, work.height);
  return t;
}
function trackImage() {
  tctx.drawImage(work, 0, 0, track.width, track.height);
  return tctx.getImageData(0, 0, track.width, track.height);
}

// ---------- KI-Analyse ----------
$('analyze').addEventListener('click', analyze);
async function analyze() {
  if (analyzing || !vw) return;
  analyzing = true; manualMode = false; setEdit(false); video.pause(); disableAll();
  setHint('');
  setStatus('Lade Modell …');
  let landmarker;
  try { landmarker = await createLandmarker($('model').value); }
  catch (err) { setStatus('Modell konnte nicht geladen werden: ' + err.message); analyzing = false; enable(); return; }

  rate = +$('rate').value;
  const n = Math.max(1, Math.floor(video.duration * rate));
  frames = new Array(n); metrics = []; edits = {};
  const seedIdx = barSeed ? Math.min(n - 1, Math.round(barSeed.t * rate)) : -1;
  const bt = new BarTracker(rate);
  const t0 = performance.now();

  for (let i = 0; i < n; i++) {
    const t = await grab(i);
    const res = landmarker.detectForVideo(work, Math.round(t * 1000) + 1);
    const lm = res.landmarks && res.landmarks[0] ? res.landmarks[0].map((p) => [p.x, p.y, p.visibility ?? 1]) : null;
    let bar = null;
    if (seedIdx >= 0 && i >= seedIdx) {
      const img = trackImage();
      bar = i === seedIdx ? bt.init(img, barSeed) : bt.update(img);
    }
    frames[i] = { t, lm, bar, base: null };
    progress(i, n, t0, 'Analysiere');
  }
  landmarker.close();
  smooth();
  chooseSide();
  buildBase();
  finish(`Fertig: ${n} Bilder in ${((performance.now() - t0) / 1000).toFixed(1)} s · ${frames.filter((f) => f.lm).length} mit erkannter Person. Mit „Punkte bearbeiten“ kannst du falsche Punkte zurechtziehen.`);
}

function progress(i, n, t0, verb, fi = i) {
  if (i % 4 !== 0 && i !== n - 1) return;
  const el = (performance.now() - t0) / 1000;
  setStatus(`${verb}: Bild ${i + 1}/${n} · noch ca. ${Math.ceil(el / (i + 1) * (n - i - 1))} s`);
  $('bar').style.width = ((i + 1) / n * 100) + '%';
  drawLive(fi);
}

async function finish(msg) {
  setEdit(false);
  setHint('');
  recompute();
  analyzing = false; enable();
  $('csv').disabled = false;
  setStatus(msg);
  render();
}

// Hantel: Scheibe + Stangenende (starr zur Scheibe geführt)
class BarTracker {
  constructor(rate) { this.hub = new Tracker(rate); this.tip = new Tracker(rate); }
  init(img, seed) {
    const out = { hub: this.hub.init(img, seed.x, seed.y, seed.r ? seed.r / vw : null) };
    if (seed.tip) {
      out.tip = this.tip.init(img, seed.tip.x, seed.tip.y, null, 8);
      this.tip.R = 8; this.off = { x: this.tip.x - this.hub.x, y: this.tip.y - this.hub.y };
    }
    return out;
  }
  update(img) {
    const out = { hub: this.hub.update(img) };
    if (this.off) {
      // Suche nur um Scheibe + Start-Versatz, damit das Stangenende nicht abdriftet (z. B. ins Gegenlicht)
      this.tip.x = this.hub.x + this.off.x; this.tip.y = this.hub.y + this.off.y;
      out.tip = this.tip.update(img);
    }
    return out;
  }
}

// Glättung: gleitender Mittelwert über 5 Bilder (Position), Sichtbarkeit bleibt
function smooth() {
  const K = 2;
  const raw = frames.map((f) => f.lm);
  for (let i = 0; i < frames.length; i++) {
    if (!raw[i]) continue;
    frames[i].lm = raw[i].map((p, j) => {
      let sx = 0, sy = 0, c = 0;
      for (let k = -K; k <= K; k++) { const q = raw[i + k]; if (q) { sx += q[j][0]; sy += q[j][1]; c++; } }
      return [sx / c, sy / c, p[2]];
    });
  }
}

function chooseSide() {
  const pick = $('side').value;
  if (pick !== 'auto') { side = pick; return; }
  const score = (s) => frames.reduce((a, f) => a + (f.lm ? ['knee', 'ank', 'heel', 'toe'].reduce((b, k) => b + f.lm[IDX[s][k]][2], 0) : 0), 0);
  side = score('left') >= score('right') ? 'left' : 'right';
}
$('side').addEventListener('change', () => {
  if (!frames.length || manualMode) return;
  chooseSide(); buildBase(); edits = {}; recompute(); render();
});

// Basispositionen aus KI-Erkennung + Hantel-Tracking
function buildBase() {
  for (const f of frames) {
    const b = {};
    if (f.lm) for (const k of JOINTS) { const p = f.lm[IDX[side][k]]; b[k] = { x: p[0], y: p[1], v: p[2] }; }
    if (f.bar) { b.hub = { ...f.bar.hub, v: 1 }; if (f.bar.tip) b.tip = { ...f.bar.tip, v: 1 }; }
    f.base = Object.keys(b).length ? b : null;
  }
}

// ---------- Korrekturen (Schlüsselbilder) ----------
const FADE = () => Math.round(rate * 0.5); // Korrektur klingt außerhalb der Schlüsselbilder über 0,5 s aus
function offsetAt(key, i) {
  const ks = edits[key];
  if (!ks || !ks.length) return { dx: 0, dy: 0 };
  if (i <= ks[0].i) { const w = Math.max(0, 1 - (ks[0].i - i) / FADE()); return { dx: ks[0].dx * w, dy: ks[0].dy * w }; }
  const last = ks[ks.length - 1];
  if (i >= last.i) { const w = Math.max(0, 1 - (i - last.i) / FADE()); return { dx: last.dx * w, dy: last.dy * w }; }
  for (let k = 0; k < ks.length - 1; k++) {
    const a = ks[k], b = ks[k + 1];
    if (i >= a.i && i <= b.i) { const u = (i - a.i) / (b.i - a.i); return { dx: a.dx + (b.dx - a.dx) * u, dy: a.dy + (b.dy - a.dy) * u }; }
  }
  return { dx: 0, dy: 0 };
}
function setKey(key, i, x, y) {
  const b = frames[i].base && frames[i].base[key];
  if (!b) return;
  const ks = edits[key] || (edits[key] = []);
  const e = ks.find((k) => k.i === i);
  if (e) { e.dx = x - b.x; e.dy = y - b.y; } else { ks.push({ i, dx: x - b.x, dy: y - b.y }); ks.sort((a, c) => a.i - c.i); }
}
// Position (normiert) eines Punkts in Bild i, inkl. Korrektur
function pos(i, key) {
  const f = frames[i];
  const b = f && f.base && f.base[key];
  if (!b) return null;
  const o = offsetAt(key, i);
  return { x: b.x + o.dx, y: b.y + o.dy, v: (edits[key] && edits[key].some((k) => k.i === i)) ? 1 : b.v };
}
const px = (p) => (p ? { x: p.x * vw, y: p.y * vh, v: p.v } : null);
const editCount = () => Object.values(edits).reduce((a, ks) => a + ks.length, 0);

$('clearEdit').addEventListener('click', () => {
  const i = frameIndexAt(video.currentTime);
  for (const k of Object.keys(edits)) edits[k] = edits[k].filter((e) => e.i !== i);
  recompute(); render();
});

// ---------- Manueller Modus (ohne KI) ----------
$('manual').addEventListener('click', async () => {
  if (!vw || analyzing) return;
  video.pause();
  rate = +$('rate').value;
  const n = Math.max(1, Math.floor(video.duration * rate));
  const i0 = Math.min(n - 1, Math.max(0, Math.round(video.currentTime * rate - 0.25)));
  // Startfigur in der Bildmitte, Hantel aus den Tipps oder als Vorschlag oben
  const hub = barSeed ? { x: barSeed.x, y: barSeed.y } : { x: 0.5, y: 0.25 };
  const tip = barSeed && barSeed.tip ? barSeed.tip : { x: hub.x, y: hub.y - 0.04 };
  const start = {
    sh: { x: 0.5, y: 0.32 }, hip: { x: 0.5, y: 0.52 }, knee: { x: 0.56, y: 0.68 },
    ank: { x: 0.5, y: 0.84 }, heel: { x: 0.47, y: 0.86 }, toe: { x: 0.57, y: 0.86 }, hub, tip,
  };
  for (const k in start) start[k].v = 1;
  frames = Array.from({ length: n }, (_, i) => ({ t: (i + 0.25) / rate, lm: null, bar: null, base: JSON.parse(JSON.stringify(start)) }));
  edits = {}; metrics = []; manualMode = true;
  await seekTo(frames[i0].t);
  enable();
  setEdit(true);
  setHint('Ziehe jeden beschrifteten Punkt auf das passende Gelenk bzw. auf Scheibe und Stangenende. Dann „Ab hier verfolgen“.');
  setStatus('Manueller Modus: Punkte setzen.');
  recompute(); render();
});

$('retrack').addEventListener('click', retrack);
async function retrack() {
  if (!frames.length || analyzing) return;
  analyzing = true; video.pause(); disableAll();
  const n = frames.length, i0 = frameIndexAt(video.currentTime);
  // Reihenfolge: Füße zuerst, dann die Kette nach oben. In der Seitenansicht bleiben Segmentlängen
  // (Unterschenkel, Oberschenkel, Rumpf) nahezu gleich, das hält die Gelenke auf Kurs.
  const ORDER = ['heel', 'toe', 'ank', 'knee', 'hip', 'sh', 'hub', 'tip'];
  const PARENT = { knee: 'ank', hip: 'knee', sh: 'hip' };
  const keys = ORDER.filter((k) => pos(i0, k));
  const start = Object.fromEntries(keys.map((k) => [k, pos(i0, k)]));
  const trackers = {}, segLen = {};
  const t0 = performance.now();
  for (let i = i0; i < n; i++) {
    await grab(i);
    const img = trackImage();
    const b = {};
    for (const k of keys) {
      if (i === i0) {
        trackers[k] = new Tracker(rate);
        b[k] = trackers[k].init(img, start[k].x, start[k].y, null, k === 'tip' ? 8 : 12);
        if (k === 'tip' && trackers.hub) { trackers.tip.R = 8; trackers.tipOff = { x: trackers.tip.x - trackers.hub.x, y: trackers.tip.y - trackers.hub.y }; }
      } else if (k === 'tip' && trackers.tipOff) {
        trackers.tip.x = trackers.hub.x + trackers.tipOff.x; trackers.tip.y = trackers.hub.y + trackers.tipOff.y;
        b[k] = trackers.tip.update(img);
      } else if (PARENT[k] && trackers[PARENT[k]] && segLen[k]) {
        const par = trackers[PARENT[k]], L = segLen[k];
        b[k] = trackers[k].update(img, (x, y) => Math.abs(Math.hypot(x - par.x, y - par.y) - L) <= L * 0.1);
      } else b[k] = trackers[k].update(img);
      b[k].v = 1;
      if (i === i0 && PARENT[k] && trackers[PARENT[k]]) segLen[k] = Math.hypot(trackers[k].x - trackers[PARENT[k]].x, trackers[k].y - trackers[PARENT[k]].y);
    }
    frames[i].base = { ...frames[i].base, ...b };
    progress(i - i0, n - i0, t0, 'Verfolge', i);
  }
  // Bilder vor dem Startbild übernehmen die Startposition, wenn sie noch nie verfolgt wurden
  for (let i = 0; i < i0; i++) if (!frames[i].tracked) frames[i].base = JSON.parse(JSON.stringify(start));
  for (let i = i0; i < n; i++) frames[i].tracked = true;
  // Korrekturen ab hier sind jetzt in der Verfolgung enthalten
  for (const k of Object.keys(edits)) edits[k] = edits[k].filter((e) => e.i < i0);
  await seekTo(frames[i0].t);
  finish('Verfolgt. Spring zu Stellen, an denen ein Punkt danebenliegt, zieh ihn zurecht und klick erneut „Ab hier verfolgen“.');
}

// ---------- Tracker (normierte Kreuzkorrelation, Graustufen) ----------
// Vergleicht jedes Bild mit einer Mischung aus Start-Vorlage (gegen Drift) und letzter Vorlage (gegen Drehung/Licht).
class Tracker {
  constructor(rate) { this.R = rate >= 30 ? 10 : 16; }
  gray(img) {
    if (img._g) return img._g;
    const { data, width, height } = img, g = new Float32Array(width * height);
    for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = 0.299 * data[j] + 0.587 * data[j + 1] + 0.114 * data[j + 2];
    return (img._g = { g, w: width, h: height });
  }
  patch(G, cx, cy) {
    const H = this.H, n = (2 * H + 1) ** 2, p = new Float32Array(n);
    let k = 0, mean = 0, sq = 0;
    for (let y = -H; y <= H; y++) {
      const yy = Math.min(G.h - 1, Math.max(0, cy + y)) * G.w;
      for (let x = -H; x <= H; x++) { const v = G.g[yy + Math.min(G.w - 1, Math.max(0, cx + x))]; p[k++] = v; mean += v; }
    }
    mean /= n;
    for (let i = 0; i < n; i++) { p[i] -= mean; sq += p[i] * p[i]; }
    const norm = Math.sqrt(sq) || 1;
    for (let i = 0; i < n; i++) p[i] /= norm;
    return p;
  }
  init(img, nx, ny, rNorm, fixedH) {
    const G = this.gray(img);
    this.H = fixedH || (rNorm ? Math.max(8, Math.min(24, Math.round(rNorm * G.w * 0.6))) : 12);
    this.x = Math.round(nx * G.w); this.y = Math.round(ny * G.h);
    this.orig = this.patch(G, this.x, this.y);
    this.last = this.orig.slice();
    return { x: this.x / G.w, y: this.y / G.h };
  }
  // accept(x, y): optionale Bedingung in Tracking-Pixeln (z. B. feste Segmentlänge zum Nachbargelenk)
  update(img, accept) {
    const G = this.gray(img), R = this.R, n = this.orig.length;
    const tpl = new Float32Array(n);
    for (let i = 0; i < n; i++) tpl[i] = 0.6 * this.orig[i] + 0.4 * this.last[i];
    let best = -Infinity, bx = this.x, by = this.y, bestC = -Infinity, cx = null, cy = null;
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
      const p = this.patch(G, this.x + dx, this.y + dy);
      let s = 0;
      for (let i = 0; i < n; i++) s += p[i] * tpl[i];
      if (s > best) { best = s; bx = this.x + dx; by = this.y + dy; }
      if (accept && s > bestC && accept(this.x + dx, this.y + dy)) { bestC = s; cx = this.x + dx; cy = this.y + dy; }
    }
    if (accept && cx != null) { best = bestC; bx = cx; by = cy; }
    this.x = bx; this.y = by;
    if (best > 0.5) this.last = this.patch(G, bx, by); // nur bei sicherem Treffer nachführen
    return { x: bx / G.w, y: by / G.h, score: best };
  }
}

// ---------- Biomechanik ----------
function angle(a, b, c) {
  const v1x = a.x - b.x, v1y = a.y - b.y, v2x = c.x - b.x, v2y = c.y - b.y;
  const cos = (v1x * v2x + v1y * v2y) / (Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y));
  return Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI;
}
// Neigung der Strecke unten→oben gegen die Bildsenkrechte
const incline = (lower, upper) => Math.atan2(Math.abs(upper.x - lower.x), lower.y - upper.y) * 180 / Math.PI;
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

function recompute() { computeMetrics(); findReps(); updateEditInfo(); }

function computeMetrics() {
  const far = side === 'left' ? 'right' : 'left';
  metrics = frames.map((f, i) => {
    const P = {};
    for (const k of JOINTS) { P[k] = px(pos(i, k)); if (!P[k]) return null; }
    const { sh, hip, knee, ank, heel, toe } = P;
    let midfootX = (heel.x + toe.x) / 2, shM = sh;
    if (f.lm) {
      // Mittelfuß aus beiden Füßen, wenn der hintere Fuß sicher erkannt ist; Körpermitte aus beiden Schultern
      const Q = (k) => { const p = f.lm[IDX[far][k]]; return { x: p[0] * vw, y: p[1] * vh, v: p[2] }; };
      const fh = Q('heel'), ft = Q('toe');
      if (Math.min(fh.v, ft.v) > 0.3) midfootX = (midfootX + (fh.x + ft.x) / 2) / 2;
      const o = offsetAt('sh', i), fs = Q('sh');
      shM = mid(sh, { x: fs.x + o.dx * vw, y: fs.y + o.dy * vh });
    }
    const m = {
      knee: angle(hip, knee, ank),
      hip: angle(sh, hip, knee),
      trunk: incline(hip, sh),
      shank: incline(ank, knee),
      midfootX,
      shankLen: Math.hypot(knee.x - ank.x, knee.y - ank.y),
      facing: Math.sign(toe.x - heel.x) || 1,
      // Tiefe: Hüftgelenk relativ zum Kniegelenk, in Oberschenkellängen (+ = Hüfte tiefer)
      depth: (hip.y - knee.y) / Math.hypot(hip.x - knee.x, hip.y - knee.y),
      barOffset: null,
    };
    const hub = px(pos(i, 'hub'));
    if (hub) m.barC = barCenter(hub, px(pos(i, 'tip')), shM);
    return m;
  });
  // Schwerpunkt-Schätzung glätten (gleitender Mittelwert über 7 Bilder) und Abstand zum Mittelfuß
  const raw = metrics.map((m) => (m && m.barC ? { ...m.barC } : null));
  metrics.forEach((m, i) => {
    if (!m || !raw[i]) return;
    let sx = 0, sy = 0, c = 0;
    for (let k = -3; k <= 3; k++) { const q = raw[i + k]; if (q) { sx += q.x; sy += q.y; c++; } }
    m.barC = { x: sx / c, y: sy / c };
    const dx = (m.barC.x - m.midfootX) * m.facing; // + = vor dem Mittelfuß
    m.barOffset = barSeed && barSeed.r ? dx * PLATE_CM / (2 * barSeed.r) : dx / m.shankLen * 100;
  });
}

// Stangen-Schwerpunkt: liegt auf der Stangenachse (Stangenende -> Scheibenmitte) in der Körpermitte.
// Schätzung: Punkt der Achse, der der Schultermitte am nächsten liegt (die Stange liegt auf den Schultern).
function barCenter(hub, tip, shM) {
  if (!tip) return hub;
  const d = { x: hub.x - tip.x, y: hub.y - tip.y }, len2 = d.x * d.x + d.y * d.y;
  if (len2 < 9) return hub; // Achse kaum sichtbar (Kamera exakt seitlich) -> Scheibenmitte = Schwerpunkt
  const u = Math.max(1, Math.min(20, ((shM.x - tip.x) * d.x + (shM.y - tip.y) * d.y) / len2));
  return { x: tip.x + u * d.x, y: tip.y + u * d.y };
}

let reps = [];
function findReps() {
  reps = [];
  let state = 'top', start = 0, minI = -1;
  metrics.forEach((m, i) => {
    if (!m) return;
    if (state === 'top' && m.knee < 140) { state = 'down'; start = i; minI = i; }
    else if (state === 'down') {
      if (m.knee < metrics[minI].knee) minI = i;
      if (m.knee > 155) {
        if (metrics[minI].knee < 120) reps.push({ start, bottom: minI, end: i });
        state = 'top';
      }
    }
  });
  const box = $('reps');
  if (!reps.length) { box.textContent = frames.length ? 'Keine vollständige Wiederholung erkannt.' : 'Noch keine Analyse.'; return; }
  box.innerHTML = '';
  reps.forEach((r, k) => {
    const m = metrics[r.bottom];
    const offs = metrics.slice(r.start, r.end + 1).filter((x) => x && x.barOffset != null).map((x) => x.barOffset);
    const barTxt = offs.length ? ` · Stange max. ${fmtBar(Math.max(...offs.map(Math.abs)), false)} vom Mittelfuß` : '';
    const d = document.createElement('div');
    d.textContent = `#${k + 1} @ ${frames[r.bottom].t.toFixed(2)} s · Knie ${m.knee.toFixed(0)}° · Hüfte ${m.hip.toFixed(0)}° · Rumpf ${m.trunk.toFixed(0)}° · ${depthTxt(m.depth)}${barTxt}`;
    d.addEventListener('click', async () => { video.pause(); await seekTo(frames[r.bottom].t); render(); });
    box.appendChild(d);
  });
}
const barUnit = () => (barSeed && barSeed.r ? 'cm' : '% US');
const fmtBar = (v, sign = true) => `${sign && v >= 0 ? '+' : ''}${v.toFixed(barUnit() === 'cm' ? 1 : 0)} ${barUnit()}`;
const depthTxt = (d) => (d > 0.05 ? 'Hüfte unter Knie' : d < -0.05 ? 'über Parallel' : 'etwa parallel');

// ---------- Bearbeiten (Punkte ziehen) ----------
$('edit').addEventListener('click', () => setEdit(!editMode));
function setEdit(on) {
  editMode = on && frames.length > 0;
  $('edit').classList.toggle('active', editMode);
  $('edit').textContent = editMode ? '✓ Bearbeiten beenden' : '✋ Punkte bearbeiten';
  view.style.touchAction = editMode ? 'none' : 'manipulation';
  view.style.cursor = editMode ? 'grab' : 'default';
  if (editMode) { video.pause(); setHint('Bearbeiten: Ziehe einen Punkt an seinen Namen auf die richtige Stelle. Korrekturen werden zwischen den korrigierten Bildern übernommen.'); }
  else if (frames.length) setHint('');
  updateEditInfo();
  render();
}
function updateEditInfo() {
  $('retrack').disabled = !frames.length || analyzing || !manualMode;
  $('clearEdit').disabled = !editCount() || analyzing;
  $('editInfo').textContent = editCount() ? `${editCount()} Korrektur${editCount() === 1 ? '' : 'en'}` : '';
}

let drag = null;
function canvasPoint(e) {
  const r = view.getBoundingClientRect();
  return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height, cssW: r.width, cssH: r.height };
}
view.addEventListener('pointerdown', (e) => {
  if (!editMode || analyzing) return;
  const c = canvasPoint(e), i = frameIndexAt(video.currentTime);
  let best = null, bd = 32; // Fangradius in CSS-Pixeln (fingerfreundlich)
  for (const k of [...JOINTS, ...BARPTS]) {
    const p = pos(i, k); if (!p) continue;
    const d = Math.hypot((p.x - c.x) * c.cssW, (p.y - c.y) * c.cssH);
    if (d < bd) { bd = d; best = k; }
  }
  if (!best) return;
  drag = { key: best, i };
  view.setPointerCapture(e.pointerId);
  view.style.cursor = 'grabbing';
  e.preventDefault();
});
view.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const c = canvasPoint(e);
  setKey(drag.key, drag.i, Math.min(1, Math.max(0, c.x)), Math.min(1, Math.max(0, c.y)));
  computeMetrics(); // schnell genug für flüssiges Ziehen
  render();
  e.preventDefault();
});
const endDrag = () => { if (!drag) return; drag = null; view.style.cursor = editMode ? 'grab' : 'default'; recompute(); render(); };
view.addEventListener('pointerup', endDrag);
view.addEventListener('pointercancel', endDrag);

// ---------- Darstellung ----------
function frameIndexAt(t) { return frames.length ? Math.max(0, Math.min(frames.length - 1, Math.round(t * rate - 0.25))) : -1; }

function render() {
  if (!vw) return;
  drawFrame(frameIndexAt(video.currentTime));
  drawChart();
  $('time').textContent = `${video.currentTime.toFixed(2)} s`;
  if (!seeking && video.duration) $('seek').value = Math.round(video.currentTime / video.duration * 1000);
}

const sizes = () => { const W = view.width; return { W, H: view.height, lw: Math.max(2, W / 180), fs: Math.max(12, W / 28) }; };

// Vorschau während der Analyse/Verfolgung
function drawLive(i) {
  const { W, H, lw } = sizes();
  vctx.drawImage(video, 0, 0, W, H);
  const f = frames[i]; if (!f) return;
  const pts = {};
  if (f.lm) {
    const s = ['knee', 'ank', 'heel', 'toe'].reduce((a, k) => a + f.lm[IDX.left[k]][2] - f.lm[IDX.right[k]][2], 0) >= 0 ? 'left' : 'right';
    for (const k of JOINTS) { const p = f.lm[IDX[s][k]]; pts[k] = { x: p[0] * W, y: p[1] * H }; }
  } else if (f.base) for (const k of JOINTS) if (f.base[k]) pts[k] = { x: f.base[k].x * W, y: f.base[k].y * H };
  vctx.strokeStyle = '#fff'; vctx.lineWidth = lw * 1.4; vctx.lineCap = 'round';
  for (const [a, b] of BONES) if (pts[a] && pts[b]) { vctx.beginPath(); vctx.moveTo(pts[a].x, pts[a].y); vctx.lineTo(pts[b].x, pts[b].y); vctx.stroke(); }
  const hub = f.bar ? f.bar.hub : f.base && f.base.hub;
  if (hub) dot(hub.x * W, hub.y * H, lw * 2.5, COLORS.bar);
}

function drawFrame(i) {
  const { W, H, lw, fs } = sizes(), sx = W / vw, sy = H / vh;
  vctx.drawImage(video, 0, 0, W, H);

  if (barSeed && !frames.length) {
    dot(barSeed.x * W, barSeed.y * H, lw * 3, COLORS.bar);
    if (barSeed.tip) dot(barSeed.tip.x * W, barSeed.tip.y * H, lw * 2.5, COLORS.bar);
    if (barSeed.r) { vctx.strokeStyle = COLORS.bar; vctx.lineWidth = lw; vctx.beginPath(); vctx.arc(barSeed.x * W, barSeed.y * H, barSeed.r * sx, 0, Math.PI * 2); vctx.stroke(); }
  }
  if (i < 0 || !frames[i]) { updatePanel(null); return; }
  const f = frames[i];
  const C = (k) => { const p = pos(i, k); return p ? { x: p.x * W, y: p.y * H, v: p.v } : null; };

  // Stangenweg (Scheibe) der letzten 3 s
  trail((k) => { const p = pos(k, 'hub'); return p ? { x: p.x * W, y: p.y * H } : null; }, i, COLORS.bar, lw);
  const hub = C('hub'), tip = C('tip');
  if (hub) dot(hub.x, hub.y, lw * 2.5, COLORS.bar);
  if (tip) dot(tip.x, tip.y, lw * 2, COLORS.bar);
  const m = metrics[i];
  if (m && m.barC && tip) {
    trail((k) => (metrics[k] && metrics[k].barC && pos(k, 'tip') ? { x: metrics[k].barC.x * sx, y: metrics[k].barC.y * sy } : null), i, COLORS.center, lw);
    vctx.save(); vctx.setLineDash([lw * 2, lw * 2]); vctx.strokeStyle = COLORS.bar; vctx.lineWidth = lw * 0.8;
    vctx.beginPath(); vctx.moveTo(tip.x, tip.y); vctx.lineTo(m.barC.x * sx, m.barC.y * sy); vctx.stroke(); vctx.restore();
    dot(m.barC.x * sx, m.barC.y * sy, lw * 3, COLORS.center);
  }

  const P = {}; for (const k of JOINTS) P[k] = C(k);
  if (P.heel && P.toe) {
    // Mittelfuß-Lot
    const mx = m ? m.midfootX * sx : (P.heel.x + P.toe.x) / 2;
    vctx.save(); vctx.setLineDash([lw * 3, lw * 3]); vctx.strokeStyle = 'rgba(255,255,255,.55)'; vctx.lineWidth = lw * 0.7;
    vctx.beginPath(); vctx.moveTo(mx, 0); vctx.lineTo(mx, H); vctx.stroke(); vctx.restore();
  }
  // Skelett
  vctx.lineCap = 'round';
  const line = (A, B, a) => { vctx.strokeStyle = `rgba(255,255,255,${a})`; vctx.lineWidth = lw * 1.4; vctx.beginPath(); vctx.moveTo(A.x, A.y); vctx.lineTo(B.x, B.y); vctx.stroke(); };
  if (f.lm && !editMode) {
    const L = (k) => (k === 'sh' ? P.sh : { x: f.lm[IDX[side][k]][0] * W, y: f.lm[IDX[side][k]][1] * H, v: f.lm[IDX[side][k]][2] });
    for (const [a, b] of EXTRA_BONES) { const A = L(a), B = L(b); if (A && B) line(A, B, 0.35 + 0.5 * Math.min(A.v ?? 1, B.v ?? 1)); }
  }
  for (const [a, b] of BONES) if (P[a] && P[b]) line(P[a], P[b], 0.35 + 0.65 * Math.min(P[a].v, P[b].v));

  if (editMode) {
    // Griffe mit Namen
    for (const k of [...JOINTS, ...BARPTS]) {
      const p = C(k); if (!p) continue;
      const corrected = edits[k] && edits[k].some((e) => e.i === i);
      vctx.lineWidth = lw; vctx.strokeStyle = '#000';
      dot(p.x, p.y, lw * 3.2, corrected ? COLORS.edit : (BARPTS.includes(k) ? COLORS.bar : '#fff'));
      vctx.beginPath(); vctx.arc(p.x, p.y, lw * 3.2, 0, Math.PI * 2); vctx.stroke();
      tag(NAMES[k], p, fs * 0.6);
    }
  } else {
    for (const k of JOINTS) if (P[k]) dot(P[k].x, P[k].y, lw * 1.6, P[k].v > 0.5 ? '#fff' : '#ff6b6b');
    if (m) {
      label(`${m.knee.toFixed(0)}°`, P.knee, COLORS.knee, fs, m.facing);
      label(`${m.hip.toFixed(0)}°`, P.hip, COLORS.hip, fs, -m.facing);
      label(`Rumpf ${m.trunk.toFixed(0)}°`, P.sh, COLORS.trunk, fs * 0.8, -m.facing);
    }
  }
  updatePanel(m);
}

function trail(get, i, color, lw) {
  vctx.strokeStyle = color; vctx.lineWidth = lw; vctx.beginPath();
  let st = false;
  for (let k = Math.max(0, i - 3 * rate); k <= i; k++) {
    const p = get(k); if (!p) { st = false; continue; }
    st ? vctx.lineTo(p.x, p.y) : vctx.moveTo(p.x, p.y); st = true;
  }
  vctx.stroke();
}
function dot(x, y, r, c) { vctx.fillStyle = c; vctx.beginPath(); vctx.arc(x, y, r, 0, Math.PI * 2); vctx.fill(); }
function label(text, p, color, fs, dir) {
  vctx.font = `600 ${fs}px -apple-system, sans-serif`;
  const w = vctx.measureText(text).width, pad = fs * 0.3;
  const x = dir > 0 ? p.x + fs * 0.8 : p.x - fs * 0.8 - w - 2 * pad, y = p.y - fs * 0.6;
  vctx.fillStyle = 'rgba(0,0,0,.7)'; vctx.fillRect(x, y, w + 2 * pad, fs * 1.3);
  vctx.fillStyle = color; vctx.fillText(text, x + pad, y + fs);
}
function tag(text, p, fs) {
  vctx.font = `600 ${fs}px -apple-system, sans-serif`;
  const w = vctx.measureText(text).width, pad = fs * 0.35, x = p.x + fs * 1.1, y = p.y - fs * 0.75;
  vctx.fillStyle = 'rgba(0,0,0,.75)'; vctx.fillRect(x, y, w + 2 * pad, fs * 1.5);
  vctx.fillStyle = '#fff'; vctx.fillText(text, x + pad, y + fs * 1.1);
}

function updatePanel(m) {
  const f = (v) => (v == null ? '–' : `${v.toFixed(0)}°`);
  $('vKnee').textContent = m ? f(m.knee) : '–';
  $('vHip').textContent = m ? f(m.hip) : '–';
  $('vTrunk').textContent = m ? f(m.trunk) : '–';
  $('vShank').textContent = m ? f(m.shank) : '–';
  $('vBar').textContent = m && m.barOffset != null ? fmtBar(m.barOffset) : '–';
  $('vDepth').textContent = m ? depthTxt(m.depth) : '–';
}

function drawChart() {
  const W = chart.width, H = chart.height, dpr = window.devicePixelRatio || 1;
  cctx.clearRect(0, 0, W, H);
  if (!metrics.some(Boolean)) return;
  const padL = 34 * dpr, padB = 18 * dpr, padT = 8 * dpr, dur = frames[frames.length - 1].t;
  const X = (t) => padL + (W - padL - 8 * dpr) * (t / dur), Y = (a) => padT + (H - padT - padB) * (1 - a / 180);
  cctx.font = `${10 * dpr}px -apple-system, sans-serif`; cctx.fillStyle = '#8b95a3'; cctx.strokeStyle = '#2a313b'; cctx.lineWidth = 1;
  for (const a of [0, 45, 90, 135, 180]) { cctx.beginPath(); cctx.moveTo(padL, Y(a)); cctx.lineTo(W, Y(a)); cctx.stroke(); cctx.fillText(a + '°', 4 * dpr, Y(a) + 3 * dpr); }
  for (let t = 0; t <= dur; t += 5) cctx.fillText(t + ' s', X(t) - 6 * dpr, H - 4 * dpr);
  for (const key of ['knee', 'hip', 'trunk']) {
    cctx.strokeStyle = COLORS[key]; cctx.lineWidth = 1.6 * dpr; cctx.beginPath();
    let pen = false;
    metrics.forEach((m, i) => {
      if (!m) { pen = false; return; }
      const x = X(frames[i].t), y = Y(m[key]);
      pen ? cctx.lineTo(x, y) : cctx.moveTo(x, y); pen = true;
    });
    cctx.stroke();
  }
  // Korrigierte Bilder markieren
  cctx.fillStyle = COLORS.edit;
  const keyed = new Set(Object.values(edits).flat().map((e) => e.i));
  for (const i of keyed) { const x = X(frames[i].t); cctx.beginPath(); cctx.moveTo(x, H - padB); cctx.lineTo(x - 4 * dpr, H - padB + 6 * dpr); cctx.lineTo(x + 4 * dpr, H - padB + 6 * dpr); cctx.fill(); }
  const legend = [['Knie', 'knee'], ['Hüfte', 'hip'], ['Rumpf', 'trunk']];
  legend.forEach(([n, k], j) => { cctx.fillStyle = COLORS[k]; cctx.fillText(n, W - (150 - j * 50) * dpr, padT + 10 * dpr); });
  cctx.strokeStyle = '#fff'; cctx.lineWidth = 1 * dpr;
  const cx = X(video.currentTime); cctx.beginPath(); cctx.moveTo(cx, padT); cctx.lineTo(cx, H - padB); cctx.stroke();
}
chart.addEventListener('click', async (e) => {
  if (!frames.length || analyzing) return;
  const r = chart.getBoundingClientRect();
  const padL = 34, frac = (e.clientX - r.left - padL) / (r.width - padL - 8);
  video.pause(); await seekTo(Math.max(0, Math.min(1, frac)) * video.duration); render();
});

// ---------- Player ----------
let seeking = false;
$('play').addEventListener('click', () => { if (editMode) setEdit(false); video.paused ? video.play() : video.pause(); });
video.addEventListener('play', () => { $('play').textContent = '❚❚'; loop(); });
video.addEventListener('pause', () => { $('play').textContent = '▶︎'; render(); });
video.addEventListener('seeked', () => { if (!analyzing) render(); });
function loop() { if (video.paused || analyzing) return; render(); requestAnimationFrame(loop); }
$('seek').addEventListener('input', (e) => { seeking = true; video.pause(); video.currentTime = e.target.value / 1000 * video.duration; });
$('seek').addEventListener('change', () => { seeking = false; });
// Bildweise springen (praktisch beim Korrigieren)
const step = async (d) => { if (!vw || analyzing) return; video.pause(); await seekTo(Math.max(0, Math.min(video.duration - 0.01, video.currentTime + d / rate))); render(); };
$('prev').addEventListener('click', () => step(-1));
$('next').addEventListener('click', () => step(1));

// ---------- CSV ----------
$('csv').addEventListener('click', () => {
  const keys = [...JOINTS, ...BARPTS];
  const head = ['frame', 'time_s', 'mode', 'side', 'knee_deg', 'hip_deg', 'trunk_deg', 'shank_deg', 'depth_rel_thigh', 'bar_center_x_px', 'bar_center_y_px',
    `bar_offset_${barUnit() === 'cm' ? 'cm' : 'pct_shank'}`, 'corrected', ...keys.flatMap((k) => [`${k}_x_px`, `${k}_y_px`])];
  const rows = [head.join(',')];
  frames.forEach((f, i) => {
    const m = metrics[i];
    const r = [i, f.t.toFixed(3), manualMode ? 'manuell' : 'ki', manualMode ? '' : side];
    if (m) r.push(m.knee.toFixed(1), m.hip.toFixed(1), m.trunk.toFixed(1), m.shank.toFixed(1), m.depth.toFixed(3)); else r.push('', '', '', '', '');
    r.push(m && m.barC ? m.barC.x.toFixed(1) : '', m && m.barC ? m.barC.y.toFixed(1) : '', m && m.barOffset != null ? m.barOffset.toFixed(2) : '');
    r.push(Object.values(edits).some((ks) => ks.some((e) => e.i === i)) ? 1 : 0);
    keys.forEach((k) => { const p = px(pos(i, k)); r.push(p ? p.x.toFixed(1) : '', p ? p.y.toFixed(1) : ''); });
    rows.push(r.join(','));
  });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([rows.join('\n')], { type: 'text/csv' }));
  a.download = `${fileName}_analyse.csv`; a.click();
});

// ---------- Hilfen ----------
const BUTTONS = ['analyze', 'manual', 'play', 'seek', 'file', 'prev', 'next', 'edit'];
function disableAll() { [...BUTTONS, 'csv', 'retrack', 'clearEdit'].forEach((id) => ($(id).disabled = true)); }
function enable() {
  BUTTONS.forEach((id) => ($(id).disabled = false));
  $('edit').disabled = !frames.length;
  updateEditInfo();
}
function setStatus(t) { $('status').textContent = t; }
function setHint(t) { $('hint').textContent = t; }
