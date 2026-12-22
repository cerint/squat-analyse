// Squat Analyse – Prototyp
// Läuft komplett im Browser: MediaPipe Pose Landmarker (WASM/WebGL) rechnet auf dem Gerät.
// Ansichten: Seite (Winkel, Stangenweg) sowie Front/Hinten (Becken, Hüftverschiebung, Knie nach innen/außen).
// Alle Punkte lassen sich per Maus/Finger korrigieren oder komplett manuell setzen und verfolgen.

const params = new URLSearchParams(location.search);
const MP_VERSION = '1.5.0';
const MP_BASE = params.get('mp') || `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}`;
const MODEL_URL = (m) =>
  `https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_${m}/float16/latest/pose_landmarker_${m}.task`;

// MediaPipe-Landmark-Indizes (Pose, 33 Punkte). „left“ = linke Körperseite der Person.
const IDX = {
  left:  { ear: 7, sh: 11, el: 13, wr: 15, hip: 23, knee: 25, ank: 27, heel: 29, toe: 31 },
  right: { ear: 8, sh: 12, el: 14, wr: 16, hip: 24, knee: 26, ank: 28, heel: 30, toe: 32 },
};
const LMI = { shL: 11, shR: 12, hipL: 23, hipR: 24, kneeL: 25, kneeR: 26, ankL: 27, ankR: 28, toeL: 31, toeR: 32 };
const SETS = {
  side: {
    joints: ['sh', 'hip', 'knee', 'ank', 'heel', 'toe'],
    bones: [['sh', 'hip'], ['hip', 'knee'], ['knee', 'ank'], ['ank', 'heel'], ['heel', 'toe'], ['ank', 'toe']],
  },
  frontal: {
    joints: ['shL', 'shR', 'hipL', 'hipR', 'kneeL', 'kneeR', 'ankL', 'ankR', 'toeL', 'toeR'],
    bones: [['shL', 'shR'], ['hipL', 'hipR'], ['shL', 'hipL'], ['shR', 'hipR'], ['hipL', 'kneeL'], ['kneeL', 'ankL'], ['ankL', 'toeL'],
      ['hipR', 'kneeR'], ['kneeR', 'ankR'], ['ankR', 'toeR']],
  },
};
const EXTRA_BONES = [['ear', 'sh'], ['sh', 'el'], ['el', 'wr']]; // Seitenansicht, nur aus der KI-Erkennung
const NAMES = {
  sh: 'Schulter', hip: 'Hüfte', knee: 'Knie', ank: 'Sprunggelenk', heel: 'Ferse', toe: 'Zehen', bar: 'Stange',
  shL: 'Schulter L', shR: 'Schulter R', hipL: 'Hüfte L', hipR: 'Hüfte R', kneeL: 'Knie L', kneeR: 'Knie R',
  ankL: 'Sprunggelenk L', ankR: 'Sprunggelenk R', toeL: 'Zehen L', toeR: 'Zehen R',
};
const COLORS = { knee: '#ff9f1c', hip: '#4ea8de', trunk: '#52b788', bar: '#ffe66d', edit: '#00e0ff',
  pelvis: '#4ea8de', shift: '#52b788', valgL: '#ff9f1c', valgR: '#ff5dc8' };

const $ = (id) => document.getElementById(id);
const video = $('video'), view = $('view'), vctx = view.getContext('2d');
const chart = $('chart'), cctx = chart.getContext('2d');
const work = document.createElement('canvas'), wctx = work.getContext('2d', { willReadFrequently: true });
const track = document.createElement('canvas'), tctx = track.getContext('2d', { willReadFrequently: true });

let vw = 0, vh = 0;            // Originalgröße Video
let rate = 30;                 // Analyse-Bilder pro Sekunde
let frames = [];               // [{t, lm, bar, base:{key:{x,y,v}}}]  (x,y normiert 0..1)
let edits = {};                // {key: [{i, dx, dy}]}  Korrekturen als Schlüsselbilder (normiert)
let metrics = [];
let side = 'left';
let barSeed = null;            // {t, x, y} normiert: Mitte des Stangenendes
let analyzing = false, editMode = false, manualMode = false, exporting = false;
let trimA = 0, trimB = 0;      // Zuschnitt in Sekunden
let fileName = 'video';

let mode = 'squat';            // 'squat' | 'deadlift' | 'gait'
const camView = () => $('camView').value;
const frontal = () => mode === 'gait' || camView() !== 'side';
const J = () => (frontal() ? SETS.frontal : SETS.side);
const withBar = () => (mode === 'deadlift' || (mode === 'squat' && $('exercise').value === 'bar'));
const barKeys = () => (withBar() && !frontal() ? ['bar'] : []);
const allKeys = () => [...J().joints, ...barKeys()];
const barTaps = () => barKeys().length > 0;

// ---------- Video laden ----------
$('file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  fileName = file.name.replace(/\.[^.]+$/, '');
  resetAnalysis(); barSeed = null;
  video.src = URL.createObjectURL(file);
  video.load();
  await once(video, 'loadedmetadata');
  trimA = 0; trimB = video.duration;
  try { await video.play(); video.pause(); } catch (_) { /* iOS: ok */ }
  vw = video.videoWidth; vh = video.videoHeight;
  updateTrimInfo();
  const s = Math.min(1, 960 / Math.max(vw, vh));
  work.width = Math.round(vw * s); work.height = Math.round(vh * s);
  track.width = Math.round(work.width / 2); track.height = Math.round(work.height / 2);
  layout();
  await seekTo(0.01);
  enable();
  startHint();
  setStatus(`Video geladen: ${vw}×${vh}, ${video.duration.toFixed(1)} s`);
  render();
});

function startHint() {
  const cut = (mode === 'gait' ? 'Kamera fest auf Hüfthöhe, Person läuft gerade auf sie zu oder von ihr weg. ' : '')
    + 'Optional zuerst zuschneiden („Start hier“ / „Ende hier“). ';
  setHint(barTaps()
    ? cut + 'Für den Stangenweg auf die Mitte des Stangenendes tippen. Dann „Analysieren“ (KI) oder „Manuell setzen“.'
    : cut + 'Dann „Analysieren“ (KI) oder „Manuell setzen“.');
}

function resetAnalysis() {
  frames = []; metrics = []; edits = {}; reps = []; manualMode = false; setEdit(false);
  $('reps').textContent = 'Noch keine Analyse.';
  $('csv').disabled = true;
}

function once(el, ev) { return new Promise((r) => el.addEventListener(ev, r, { once: true })); }

function seekTo(t) {
  return new Promise((resolve) => {
    if (Math.abs(video.currentTime - t) < 1e-4) return resolve();
    video.addEventListener('seeked', () => resolve(), { once: true });
    video.currentTime = t;
  });
}

// ---------- Ansicht / Übung ----------
function applyView() {
  $('sideWrap').style.display = frontal() ? 'none' : '';
  $('exerciseWrap').style.display = mode === 'squat' ? '' : 'none';
  $('camView').querySelector('option[value="side"]').disabled = mode === 'gait';
  $('repsTitle').textContent = mode === 'gait' ? 'Schritte' : 'Wiederholungen';
  document.querySelectorAll('#tabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  buildPanel();
  $('legend').innerHTML = mode === 'gait'
    ? 'Beckenneigung: Hüftlinie gegen die Waagerechte (beim Gehen sinkt normal die Seite des Schwungbeins etwas ab). Rumpf: seitliche Neigung Schultermitte gegen Hüftmitte. Becken und Rumpf werden relativ zum Mittelwert des Clips angezeigt, damit eine leicht schiefe Kamera nicht stört. Knie: Abweichung von der Linie Hüfte–Sprunggelenk (nach innen = Valgus). Spurbreite: Abstand der Sprunggelenke in % der Hüftbreite. Ein Schritt wird gezählt, wenn der vordere Fuß wechselt; danach folgt die Standphase dieses Beins. Knie-Werte pro Schritt gelten für das Standbein, in der Schwungphase ist der Frontalwinkel durch die Kniebeugung verfälscht.<br>Kamera fest auf Hüfthöhe, Person läuft gerade auf die Kamera zu (Front) oder von ihr weg (Hinten). Am besten „30 Bilder/s“.<br>Manuelles Verfolgen klappt beim Gehen schlecht, weil die Person im Bild größer bzw. kleiner wird. Lieber KI-Analyse und einzelne Punkte korrigieren.'
    : frontal()
    ? 'Beckenneigung: Hüftlinie gegen die Waagerechte. Hüftverschiebung: Hüftmitte gegenüber der Mitte zwischen den Füßen, in % der Standbreite. Knie: Abweichung von der Linie Hüfte–Sprunggelenk (nach innen = Valgus). L/R = linke/rechte Körperseite der Person.<br>Kamera auf Hüfthöhe, gerade von vorn bzw. hinten.<br>Korrigieren: „Punkte bearbeiten“. Ohne KI: „Manuell setzen“, dann „Ab hier verfolgen“.'
    : 'Kniewinkel und Hüftwinkel: Innenwinkel, 180° = gestreckt. Rumpf- und Schienbeinneigung: gegen die Bildsenkrechte.<br>'
      + (mode === 'deadlift' ? 'Kreuzheben: Eine Wiederholung reicht vom Boden bis zum Lockout; angezeigt wird die Startposition (tiefster Punkt).<br>' : '')
      + (barTaps() ? 'Stange: vor der Analyse auf die Mitte des Stangenendes tippen. Abstand zum Mittelfuß in % der Unterschenkellänge (US), + = vor dem Mittelfuß.<br>' : '')
      + 'Kamera auf Hüfthöhe, senkrecht zur Seite.<br>Korrigieren: „Punkte bearbeiten“. Ohne KI: „Manuell setzen“, dann „Ab hier verfolgen“.';
}
$('camView').addEventListener('change', () => {
  if (manualMode) { resetAnalysis(); setStatus('Ansicht geändert: bitte Punkte neu setzen.'); }
  else if (frames.length) { edits = {}; buildBase(); recompute(); }
  applyView(); if (vw && !frames.length) startHint(); render();
});
document.querySelectorAll('#tabs .tab').forEach((b) => b.addEventListener('click', () => {
  if (b.dataset.mode === mode || analyzing || exporting) return;
  const wasFrontal = frontal();
  mode = b.dataset.mode;
  if (mode === 'gait' && camView() === 'side') $('camView').value = 'front';
  if (mode === 'gait' && +$('rate').value < 30) $('rate').value = '30';
  if (manualMode && wasFrontal !== frontal()) { resetAnalysis(); setStatus('Ansicht geändert: bitte Punkte neu setzen.'); }
  else if (frames.length) { if (wasFrontal !== frontal()) { edits = {}; buildBase(); } recompute(); }
  if (!barTaps()) barSeed = null;
  applyView(); if (vw && !frames.length) startHint(); render();
}));
$('exercise').addEventListener('change', () => {
  if (!barTaps()) barSeed = null;
  applyView(); if (vw && !frames.length) startHint();
  if (frames.length) recompute();
  render();
});

// ---------- Zuschnitt ----------
function updateTrimInfo() {
  const full = trimA <= 0.001 && Math.abs(trimB - video.duration) < 0.01;
  $('trimInfo').textContent = vw ? (full ? 'ganzes Video' : `${trimA.toFixed(2)} – ${trimB.toFixed(2)} s (${(trimB - trimA).toFixed(1)} s)`) : '';
}
function trimChanged() {
  if (frames.length) { resetAnalysis(); setStatus('Zuschnitt geändert: bitte neu analysieren.'); }
  updateTrimInfo(); render();
}
$('trimIn').addEventListener('click', () => { trimA = Math.min(video.currentTime, trimB - 0.2); trimChanged(); });
$('trimOut').addEventListener('click', () => { trimB = Math.max(video.currentTime, trimA + 0.2); trimChanged(); });
$('trimReset').addEventListener('click', () => { trimA = 0; trimB = video.duration; trimChanged(); });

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
window.addEventListener('resize', () => { if (!exporting) layout(); });

// ---------- Stangenende antippen (vor der Analyse, nur Seitenansicht mit Stange) ----------
view.addEventListener('click', (e) => {
  if (!vw || analyzing || editMode || frames.length || !barTaps()) return;
  const r = view.getBoundingClientRect();
  barSeed = { t: video.currentTime, x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
  setHint('Stangenende markiert. Jetzt „Analysieren“ oder „Manuell setzen“. Erneut tippen verschiebt die Markierung.');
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

const frameTime = (i) => trimA + (i + 0.25) / rate;
const frameCount = () => Math.max(1, Math.floor((trimB - trimA) * rate));
async function grab(i) {
  const t = frameTime(i);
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
  const n = frameCount();
  frames = new Array(n); metrics = []; edits = {};
  const useBar = barSeed && barTaps() && barSeed.t >= trimA - 0.05 && barSeed.t <= trimB;
  const seedIdx = useBar ? Math.min(n - 1, Math.max(0, Math.round((barSeed.t - trimA) * rate - 0.25))) : -1;
  const bt = new Tracker(rate);
  const t0 = performance.now();

  for (let i = 0; i < n; i++) {
    const t = await grab(i);
    const res = landmarker.detectForVideo(work, Math.round(t * 1000) + 1);
    const lm = res.landmarks && res.landmarks[0] ? res.landmarks[0].map((p) => [p.x, p.y, p.visibility ?? 1]) : null;
    let bar = null;
    if (seedIdx >= 0 && i >= seedIdx) {
      const img = trackImage();
      bar = i === seedIdx ? bt.init(img, barSeed.x, barSeed.y) : bt.update(img);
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
  setStatus(msg);
  await seekTo(frames[0].t);
  render();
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
  if (!frames.length || manualMode || frontal()) return;
  chooseSide(); buildBase(); edits = {}; recompute(); render();
});

// Basispositionen aus KI-Erkennung + Stangen-Tracking
function buildBase() {
  for (const f of frames) {
    const b = {};
    if (f.lm) {
      if (frontal()) for (const k of SETS.frontal.joints) { const p = f.lm[LMI[k]]; b[k] = { x: p[0], y: p[1], v: p[2] }; }
      else for (const k of SETS.side.joints) { const p = f.lm[IDX[side][k]]; b[k] = { x: p[0], y: p[1], v: p[2] }; }
    }
    if (f.bar) b.bar = { x: f.bar.x, y: f.bar.y, v: 1 };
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
  const n = frameCount();
  const i0 = Math.min(n - 1, Math.max(0, Math.round((video.currentTime - trimA) * rate - 0.25)));
  let start;
  if (frontal()) {
    // Person von vorn: ihre linke Seite ist im Bild rechts; von hinten links
    const L = camView() === 'front' ? 1 : -1, c = 0.5;
    const P = (dx, y) => ({ x: c + dx, y });
    start = {
      shL: P(0.09 * L, 0.32), shR: P(-0.09 * L, 0.32), hipL: P(0.06 * L, 0.52), hipR: P(-0.06 * L, 0.52),
      kneeL: P(0.07 * L, 0.68), kneeR: P(-0.07 * L, 0.68), ankL: P(0.07 * L, 0.84), ankR: P(-0.07 * L, 0.84),
      toeL: P(0.09 * L, 0.87), toeR: P(-0.09 * L, 0.87),
    };
  } else {
    start = { sh: { x: 0.5, y: 0.32 }, hip: { x: 0.5, y: 0.52 }, knee: { x: 0.56, y: 0.68 }, ank: { x: 0.5, y: 0.84 }, heel: { x: 0.47, y: 0.86 }, toe: { x: 0.57, y: 0.86 } };
    if (barTaps()) start.bar = barSeed ? { x: barSeed.x, y: barSeed.y } : { x: 0.5, y: 0.25 };
  }
  for (const k in start) start[k].v = 1;
  frames = Array.from({ length: n }, (_, i) => ({ t: frameTime(i), lm: null, bar: null, base: JSON.parse(JSON.stringify(start)) }));
  edits = {}; metrics = []; manualMode = true;
  await seekTo(frames[i0].t);
  enable();
  setEdit(true);
  setHint('Ziehe jeden beschrifteten Punkt auf das passende Gelenk' + (barKeys().length ? ' und „Stange“ auf die Mitte des Stangenendes' : '') + '. Dann „Ab hier verfolgen“.');
  setStatus('Manueller Modus: Punkte setzen.');
  recompute(); render();
});

$('retrack').addEventListener('click', retrack);
async function retrack() {
  if (!frames.length || analyzing) return;
  analyzing = true; video.pause(); disableAll();
  const n = frames.length, i0 = frameIndexAt(video.currentTime);
  // Seitenansicht: Füße zuerst, dann die Kette nach oben; Segmentlängen bleiben dort nahezu gleich
  const ORDER = frontal() ? ['toeL', 'toeR', 'ankL', 'ankR', 'kneeL', 'kneeR', 'hipL', 'hipR', 'shL', 'shR']
    : ['heel', 'toe', 'ank', 'knee', 'hip', 'sh', 'bar'];
  const PARENT = frontal() ? {} : { knee: 'ank', hip: 'knee', sh: 'hip' };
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
        b[k] = trackers[k].init(img, start[k].x, start[k].y);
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
  for (let i = 0; i < i0; i++) if (!frames[i].tracked) frames[i].base = JSON.parse(JSON.stringify(start));
  for (let i = i0; i < n; i++) frames[i].tracked = true;
  for (const k of Object.keys(edits)) edits[k] = edits[k].filter((e) => e.i < i0);
  await finish('Verfolgt. Spring zu Stellen, an denen ein Punkt danebenliegt, zieh ihn zurecht und klick erneut „Ab hier verfolgen“.');
  await seekTo(frames[i0].t); render();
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
  init(img, nx, ny, H = 12) {
    const G = this.gray(img);
    this.H = H;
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
    if (best > 0.5) this.last = this.patch(G, bx, by);
    return { x: bx / G.w, y: by / G.h, score: best };
  }
}

// ---------- Biomechanik ----------
function angle(a, b, c) {
  const v1x = a.x - b.x, v1y = a.y - b.y, v2x = c.x - b.x, v2y = c.y - b.y;
  const cos = (v1x * v2x + v1y * v2y) / (Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y));
  return Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI;
}
const incline = (lower, upper) => Math.atan2(Math.abs(upper.x - lower.x), lower.y - upper.y) * 180 / Math.PI;
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

let plausible = true;
function recompute() { metrics = frontal() ? frontalMetrics() : sideMetrics(); plausible = !frontal() || frontalPlausible(); findReps(); updateEditInfo(); }

function sideMetrics() {
  const far = side === 'left' ? 'right' : 'left';
  return frames.map((f, i) => {
    const P = {};
    for (const k of SETS.side.joints) { P[k] = px(pos(i, k)); if (!P[k]) return null; }
    const { sh, hip, knee, ank, heel, toe } = P;
    let midfootX = (heel.x + toe.x) / 2;
    if (f.lm) {
      // Mittelfuß aus beiden Füßen, wenn der hintere Fuß sicher erkannt ist
      const Q = (k) => { const p = f.lm[IDX[far][k]]; return { x: p[0] * vw, v: p[2] }; };
      const fh = Q('heel'), ft = Q('toe');
      if (Math.min(fh.v, ft.v) > 0.3) midfootX = (midfootX + (fh.x + ft.x) / 2) / 2;
    }
    const m = {
      knee: angle(hip, knee, ank), hip: angle(sh, hip, knee), trunk: incline(hip, sh), shank: incline(ank, knee),
      midfootX, facing: Math.sign(toe.x - heel.x) || 1,
      depth: (hip.y - knee.y) / Math.hypot(hip.x - knee.x, hip.y - knee.y), barOffset: null,
    };
    const bar = barKeys().length ? px(pos(i, 'bar')) : null;
    if (bar) m.barOffset = (bar.x - midfootX) * m.facing / Math.hypot(knee.x - ank.x, knee.y - ank.y) * 100; // + = vor dem Mittelfuß
    m.signal = mode === 'deadlift' ? 180 - m.hip : 180 - m.knee; // für die Wiederholungserkennung: größer = tiefer
    return m;
  });
}

// Front/Hinten: Becken, Hüftverschiebung, Knie-Abweichung, Schultern, Tiefe
function frontalMetrics() {
  const out = frames.map((f, i) => {
    const P = {};
    for (const k of SETS.frontal.joints) { P[k] = px(pos(i, k)); if (!P[k]) return null; }
    const hipM = mid(P.hipL, P.hipR), ankM = mid(P.ankL, P.ankR);
    const toLeft = Math.sign(P.hipL.x - P.hipR.x) || 1; // Bildrichtung zur linken Körperseite
    const stance = Math.abs(P.ankL.x - P.ankR.x) || 1;
    const tilt = (l, r) => Math.atan2(l.y - r.y, Math.abs(l.x - r.x)) * 180 / Math.PI; // + = links tiefer
    // Knie: Winkelabweichung von der Linie Hüfte–Sprunggelenk; + = zur Körpermitte (Valgus)
    const valg = (hip, knee, ank, medialDir) => {
      const dev = 180 - angle(hip, knee, ank);
      const t = (knee.y - hip.y) / ((ank.y - hip.y) || 1);
      const lineX = hip.x + (ank.x - hip.x) * t;
      return dev * (Math.sign((knee.x - lineX) * medialDir) || 1);
    };
    return {
      pelvis: tilt(P.hipL, P.hipR),
      shTilt: tilt(P.shL, P.shR),
      shift: (hipM.x - ankM.x) * toLeft / stance * 100, // + = Richtung linke Körperseite
      valgL: valg(P.hipL, P.kneeL, P.ankL, -toLeft),
      valgR: valg(P.hipR, P.kneeR, P.ankR, toLeft),
      height: ankM.y - hipM.y, hipM, ankM,
      // Gang: seitliche Rumpfneigung (+ = zur linken Körperseite), Spurbreite, welcher Fuß tiefer im Bild steht
      trunk: Math.atan2((mid(P.shL, P.shR).x - hipM.x) * toLeft, hipM.y - mid(P.shL, P.shR).y) * 180 / Math.PI,
      width: stance / (Math.abs(P.hipL.x - P.hipR.x) || 1) * 100,
      ankDiff: (P.ankL.y - P.ankR.y) / ((Math.hypot(P.hipL.x - P.ankL.x, P.hipL.y - P.ankL.y) + Math.hypot(P.hipR.x - P.ankR.x, P.hipR.y - P.ankR.y)) / 2 || 1),
    };
  });
  const stand = Math.max(...out.filter(Boolean).map((m) => m.height), 1);
  out.forEach((m) => { if (m) { m.drop = Math.max(0, 1 - m.height / stand); m.signal = m.drop * 100; } });
  if (mode === 'gait') {
    // Gang: Neigungen relativ zum Mittelwert (Median) des Clips. Gleicht eine schief stehende Kamera aus;
    // übrig bleibt das Absinken/Neigen während der Schritte.
    const ok = out.filter(Boolean);
    for (const key of ['pelvis', 'shTilt', 'trunk']) {
      const v = ok.map((m) => m[key]).sort((a, b) => a - b), med = v.length ? v[Math.floor(v.length / 2)] : 0;
      ok.forEach((m) => { m[key] -= med; });
    }
  }
  return out;
}

// Front/Hinten nur sinnvoll, wenn Hüften deutlich nebeneinander liegen (sonst Werte durch kleine Abstände riesig)
function frontalPlausible() {
  const r = frames.map((f, i) => {
    const a = px(pos(i, 'hipL')), b = px(pos(i, 'hipR')), k = px(pos(i, 'kneeL')), n = px(pos(i, 'ankL'));
    return a && b && k && n ? Math.abs(a.x - b.x) / (Math.hypot(a.x - k.x, a.y - k.y) + Math.hypot(k.x - n.x, k.y - n.y)) : null;
  }).filter((v) => v != null).sort((x, y) => x - y);
  return !r.length || r[Math.floor(r.length / 2)] > 0.12;
}

// ---------- Formatierung / Panel ----------
const deg = (v) => `${v.toFixed(0)}°`;
const sidedTilt = (v) => (Math.abs(v) < 1 ? 'gerade' : `${Math.abs(v).toFixed(0)}° ${v > 0 ? 'links' : 'rechts'} tiefer`);
const shiftTxt = (v) => (Math.abs(v) < 2 ? 'mittig' : `${Math.abs(v).toFixed(0)} % nach ${v > 0 ? 'links' : 'rechts'}`);
const valgTxt = (v) => (Math.abs(v) < 2 ? 'gerade' : `${Math.abs(v).toFixed(0)}° nach ${v > 0 ? 'innen' : 'außen'}`);
const fmtBar = (v, sign = true) => `${sign && v >= 0 ? '+' : ''}${v.toFixed(0)} % US`;
const leanTxt = (v) => (Math.abs(v) < 1 ? 'gerade' : `${Math.abs(v).toFixed(0)}° nach ${v > 0 ? 'links' : 'rechts'}`);
// Front (Person kommt auf die Kamera zu): vorderer Fuß steht tiefer im Bild; von hinten umgekehrt
const leadLeft = (d) => (camView() === 'back' ? d < 0 : d > 0);
const leadTxt = (m) => (Math.abs(m.ankDiff) < 0.03 ? 'Füße nebeneinander' : leadLeft(m.ankDiff) ? 'links' : 'rechts');
const depthTxt = (d) => (d > 0.05 ? 'Hüfte unter Knie' : d < -0.05 ? 'über Parallel' : 'etwa parallel');

function panelRows() {
  if (mode === 'gait') return [
    ['Beckenneigung', (m) => sidedTilt(m.pelvis)], ['Rumpf seitlich', (m) => leanTxt(m.trunk)],
    ['Knie links', (m) => valgTxt(m.valgL)], ['Knie rechts', (m) => valgTxt(m.valgR)],
    ['Spurbreite', (m) => `${m.width.toFixed(0)} % Hüftbreite`], ['Vorderer Fuß', (m) => leadTxt(m)],
  ];
  if (frontal()) return [
    ['Beckenneigung', (m) => sidedTilt(m.pelvis)], ['Hüftverschiebung', (m) => shiftTxt(m.shift)],
    ['Knie links', (m) => valgTxt(m.valgL)], ['Knie rechts', (m) => valgTxt(m.valgR)],
    ['Schulterneigung', (m) => sidedTilt(m.shTilt)], ['Tiefe (Hüfte gesunken)', (m) => `${(m.drop * 100).toFixed(0)} % Beinlänge`],
  ];
  const rows = [['Kniewinkel', (m) => deg(m.knee)], ['Hüftwinkel', (m) => deg(m.hip)], ['Rumpfneigung', (m) => deg(m.trunk)],
    ['Schienbeinneigung', (m) => deg(m.shank)]];
  if (mode === 'squat') rows.push(['Tiefe', (m) => depthTxt(m.depth)]);
  if (barKeys().length) rows.push(['Stange ↔ Mittelfuß', (m) => (m.barOffset != null ? fmtBar(m.barOffset) : '–')]);
  return rows;
}
function buildPanel() {
  const t = $('now'); t.innerHTML = '';
  panelRows().forEach(([name], j) => {
    const tr = document.createElement('tr');
    const a = document.createElement('td'); a.textContent = name;
    const b = document.createElement('td'); b.id = 'pv' + j; b.textContent = '–';
    tr.append(a, b); t.appendChild(tr);
  });
}
function updatePanel(m) { if (!plausible) m = null; panelRows().forEach(([, fn], j) => { const el = $('pv' + j); if (el) el.textContent = m ? fn(m) : '–'; }); }

// ---------- Wiederholungen ----------
let reps = [];
function findReps() {
  reps = [];
  if (mode === 'gait') return findSteps();
  const [START, END, MIN] = frontal() ? [15, 8, 20] : mode === 'deadlift' ? [50, 30, 60] : [40, 25, 60];
  let state = 'top', start = 0, maxI = -1;
  metrics.forEach((m, i) => {
    if (!m) return;
    if (state === 'top' && m.signal > START) { state = 'down'; start = i; maxI = i; }
    else if (state === 'down') {
      if (m.signal > metrics[maxI].signal) maxI = i;
      if (m.signal < END) { if (metrics[maxI].signal > MIN) reps.push({ start, bottom: maxI, end: i }); state = 'top'; }
    }
  });
  const box = $('reps');
  if (!plausible) {
    box.textContent = 'Das Video sieht nicht nach Front- oder Rückansicht aus (Hüften und Füße liegen fast übereinander). Bitte Ansicht prüfen oder die Punkte korrigieren.';
    return;
  }
  if (!reps.length) { box.textContent = frames.length ? 'Keine vollständige Wiederholung erkannt.' : 'Noch keine Analyse.'; return; }
  box.innerHTML = '';
  reps.forEach((r, k) => {
    const m = metrics[r.bottom], span = metrics.slice(r.start, r.end + 1).filter(Boolean);
    const maxAbs = (key) => span.reduce((a, x) => (Math.abs(x[key]) > Math.abs(a) ? x[key] : a), 0);
    const maxPos = (key) => Math.max(0, ...span.map((x) => x[key]));
    let txt;
    if (frontal()) {
      txt = `Tiefe ${(m.drop * 100).toFixed(0)} % · Becken max. ${sidedTilt(maxAbs('pelvis'))} · Hüfte max. ${shiftTxt(maxAbs('shift'))}`
        + ` · Knie innen max. L ${maxPos('valgL').toFixed(0)}° / R ${maxPos('valgR').toFixed(0)}°`;
    } else {
      const offs = span.filter((x) => x.barOffset != null).map((x) => x.barOffset);
      txt = (mode === 'deadlift' ? 'Start: ' : '') + `Knie ${m.knee.toFixed(0)}° · Hüfte ${m.hip.toFixed(0)}° · Rumpf ${m.trunk.toFixed(0)}°`
        + (mode === 'squat' ? ` · ${depthTxt(m.depth)}` : '')
        + (offs.length ? ` · Stange max. ${fmtBar(Math.max(...offs.map(Math.abs)), false)} vom Mittelfuß` : '');
    }
    const d = document.createElement('div');
    d.textContent = `#${k + 1} @ ${frames[r.bottom].t.toFixed(2)} s · ${txt}`;
    d.addEventListener('click', async () => { video.pause(); await seekTo(frames[r.bottom].t); render(); });
    box.appendChild(d);
  });
}

// ---------- Schritte (Ganganalyse) ----------
// Ein Schritt = Wechsel des vorderen Fußes (Sprunggelenk tiefer bzw. höher im Bild), mit Hysterese.
function findSteps() {
  const box = $('reps');
  if (!plausible) { box.textContent = 'Das Video sieht nicht nach Front- oder Rückansicht aus. Bitte Ansicht prüfen oder die Punkte korrigieren.'; return; }
  const H = 0.04;
  let sign = 0, peak = -1;
  const ev = [];
  metrics.forEach((m, i) => {
    if (!m) return;
    const s = m.ankDiff > H ? 1 : m.ankDiff < -H ? -1 : 0;
    if (s && s !== sign) { if (peak >= 0) ev.push(peak); sign = s; peak = i; }
    else if (s && s === sign && Math.abs(m.ankDiff) > Math.abs(metrics[peak].ankDiff)) peak = i;
  });
  if (peak >= 0 && sign) ev.push(peak);
  // Schritte direkt am Clip-Rand sind meist abgeschnitten
  while (ev.length && ev[ev.length - 1] >= metrics.length - 2) ev.pop();
  while (ev.length && ev[0] <= 1) ev.shift();
  // Standphase des vorderen Fußes: vom Aufsetzen bis zum nächsten Schritt (der andere Fuß setzt auf)
  reps = ev.map((b, k) => ({ bottom: b, start: b, end: k < ev.length - 1 ? ev[k + 1] : Math.min(metrics.length - 1, b + Math.round(rate * 0.6)) }));
  if (!reps.length) { box.textContent = frames.length ? 'Keine Schritte erkannt.' : 'Noch keine Analyse.'; return; }
  const all = metrics.filter(Boolean);
  const maxDir = (key, dir) => Math.max(0, ...all.map((x) => x[key] * dir));
  // Knie nur in der eigenen Standphase werten (in der Schwungphase verfälscht die Beugung den Frontalwinkel)
  const stance = reps.map((r) => ({ left: leadLeft(metrics[r.bottom].ankDiff), span: metrics.slice(r.start, r.end + 1).filter(Boolean) }));
  const kneeMax = (left) => Math.max(0, ...stance.filter((x) => x.left === left).flatMap((x) => x.span.map((m) => (left ? m.valgL : m.valgR))));
  const avg = (key) => all.reduce((a, x) => a + x[key], 0) / all.length;
  const dur = frames[ev[ev.length - 1]].t - frames[ev[0]].t;
  const cad = ev.length > 1 && dur > 0 ? `${((ev.length - 1) / dur * 60).toFixed(0)} Schritte/min` : '–';
  box.innerHTML = '';
  const sum = document.createElement('p');
  sum.className = 'summary';
  sum.textContent = `${ev.length} Schritte · Kadenz ${cad} · Spurbreite Ø ${avg('width').toFixed(0)} % Hüftbreite · `
    + `Becken max. links tiefer ${maxDir('pelvis', 1).toFixed(0)}° / rechts tiefer ${maxDir('pelvis', -1).toFixed(0)}° · `
    + `Rumpf max. links ${maxDir('trunk', 1).toFixed(0)}° / rechts ${maxDir('trunk', -1).toFixed(0)}° · `
    + `Knie innen (Standphase) max. L ${kneeMax(true).toFixed(0)}° / R ${kneeMax(false).toFixed(0)}°`;
  box.appendChild(sum);
  reps.forEach((r, k) => {
    const { span, left } = stance[k];
    const pel = span.reduce((a, x) => (Math.abs(x.pelvis) > Math.abs(a) ? x.pelvis : a), 0);
    const kn = Math.max(...span.map((x) => (left ? x.valgL : x.valgR)));
    const d = document.createElement('div');
    d.textContent = `#${k + 1} @ ${frames[r.bottom].t.toFixed(2)} s · Standbein ${left ? 'links' : 'rechts'} · Becken max. ${sidedTilt(pel)} · Knie ${left ? 'L' : 'R'} ${valgTxt(kn)}`;
    d.addEventListener('click', async () => { video.pause(); await seekTo(frames[r.bottom].t); render(); });
    box.appendChild(d);
  });
}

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
  for (const k of allKeys()) {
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
  metrics = frontal() ? frontalMetrics() : sideMetrics();
  render();
  e.preventDefault();
});
const endDrag = () => { if (!drag) return; drag = null; view.style.cursor = editMode ? 'grab' : 'default'; recompute(); render(); };
view.addEventListener('pointerup', endDrag);
view.addEventListener('pointercancel', endDrag);

// ---------- Darstellung ----------
function frameIndexAt(t) { return frames.length ? Math.max(0, Math.min(frames.length - 1, Math.round((t - trimA) * rate - 0.25))) : -1; }

function render() {
  if (!vw) return;
  drawFrame(frameIndexAt(video.currentTime));
  if (!exporting) drawChart();
  $('time').textContent = `${video.currentTime.toFixed(2)} s`;
  if (!seeking && video.duration) $('seek').value = Math.round(video.currentTime / video.duration * 1000);
}

const sizes = () => { const W = view.width; return { W, H: view.height, lw: Math.max(2, W / 180), fs: Math.max(12, W / 28) }; };

function drawLive(i) {
  const { W, H, lw } = sizes();
  vctx.drawImage(video, 0, 0, W, H);
  const f = frames[i]; if (!f) return;
  const set = J(), pts = {};
  if (f.lm) {
    if (frontal()) for (const k of set.joints) { const p = f.lm[LMI[k]]; pts[k] = { x: p[0] * W, y: p[1] * H }; }
    else {
      const s = ['knee', 'ank', 'heel', 'toe'].reduce((a, k) => a + f.lm[IDX.left[k]][2] - f.lm[IDX.right[k]][2], 0) >= 0 ? 'left' : 'right';
      for (const k of set.joints) { const p = f.lm[IDX[s][k]]; pts[k] = { x: p[0] * W, y: p[1] * H }; }
    }
  } else if (f.base) for (const k of set.joints) if (f.base[k]) pts[k] = { x: f.base[k].x * W, y: f.base[k].y * H };
  vctx.strokeStyle = '#fff'; vctx.lineWidth = lw * 1.4; vctx.lineCap = 'round';
  for (const [a, b] of set.bones) if (pts[a] && pts[b]) { vctx.beginPath(); vctx.moveTo(pts[a].x, pts[a].y); vctx.lineTo(pts[b].x, pts[b].y); vctx.stroke(); }
  const bar = f.bar || (f.base && f.base.bar);
  if (bar) dot(bar.x * W, bar.y * H, lw * 2.5, COLORS.bar);
}

function drawFrame(i) {
  const { W, H, lw, fs } = sizes(), sx = W / vw, sy = H / vh;
  vctx.drawImage(video, 0, 0, W, H);

  if (barSeed && barTaps() && !frames.length) dot(barSeed.x * W, barSeed.y * H, lw * 3, COLORS.bar);
  if (i < 0 || !frames[i]) { updatePanel(null); return; }
  const f = frames[i], m = metrics[i], set = J();
  const C = (k) => { const p = pos(i, k); return p ? { x: p.x * W, y: p.y * H, v: p.v } : null; };
  const line = (A, B, a, color = '255,255,255', w = 1.4) => { vctx.strokeStyle = `rgba(${color},${a})`; vctx.lineWidth = lw * w; vctx.beginPath(); vctx.moveTo(A.x, A.y); vctx.lineTo(B.x, B.y); vctx.stroke(); };
  const dashed = (x1, y1, x2, y2, color, w = 0.7) => { vctx.save(); vctx.setLineDash([lw * 3, lw * 3]); vctx.strokeStyle = color; vctx.lineWidth = lw * w; vctx.beginPath(); vctx.moveTo(x1, y1); vctx.lineTo(x2, y2); vctx.stroke(); vctx.restore(); };
  vctx.lineCap = 'round';
  const P = {}; for (const k of set.joints) P[k] = C(k);

  if (!frontal()) {
    if (barKeys().length) {
      // Stangenweg der letzten 3 s
      trail((k) => { const p = pos(k, 'bar'); return p ? { x: p.x * W, y: p.y * H } : null; }, i, COLORS.bar, lw);
      const bar = C('bar');
      if (bar) dot(bar.x, bar.y, lw * 2.8, COLORS.bar);
    }
    if (P.heel && P.toe) { const mx = m ? m.midfootX * sx : (P.heel.x + P.toe.x) / 2; dashed(mx, 0, mx, H, 'rgba(255,255,255,.55)'); }
    if (f.lm && !editMode) {
      const L = (k) => (k === 'sh' ? P.sh : { x: f.lm[IDX[side][k]][0] * W, y: f.lm[IDX[side][k]][1] * H, v: f.lm[IDX[side][k]][2] });
      for (const [a, b] of EXTRA_BONES) { const A = L(a), B = L(b); if (A && B) line(A, B, 0.35 + 0.5 * Math.min(A.v ?? 1, B.v ?? 1)); }
    }
  } else if (m) {
    // Lot durch die Mitte zwischen den Füßen und Spur der Hüftmitte
    dashed(m.ankM.x * sx, 0, m.ankM.x * sx, H, 'rgba(255,255,255,.55)');
    trail((k) => (metrics[k] ? { x: metrics[k].hipM.x * sx, y: metrics[k].hipM.y * sy } : null), i, COLORS.shift, lw);
    dot(m.hipM.x * sx, m.hipM.y * sy, lw * 2.5, COLORS.shift);
  }
  for (const [a, b] of set.bones) if (P[a] && P[b]) {
    const hl = frontal() && ((a === 'hipL' && b === 'hipR') || (a === 'shL' && b === 'shR'));
    line(P[a], P[b], 0.35 + 0.65 * Math.min(P[a].v, P[b].v), hl ? '78,168,222' : '255,255,255', hl ? 2 : 1.4);
  }

  if (editMode) {
    for (const k of allKeys()) {
      const p = C(k); if (!p) continue;
      const corrected = edits[k] && edits[k].some((e) => e.i === i);
      vctx.lineWidth = lw; vctx.strokeStyle = '#000';
      dot(p.x, p.y, lw * 3.2, corrected ? COLORS.edit : (k === 'bar' ? COLORS.bar : '#fff'));
      vctx.beginPath(); vctx.arc(p.x, p.y, lw * 3.2, 0, Math.PI * 2); vctx.stroke();
      tag(NAMES[k], p, fs * 0.6);
    }
  } else {
    for (const k of set.joints) if (P[k]) dot(P[k].x, P[k].y, lw * 1.6, P[k].v > 0.5 ? '#fff' : '#ff6b6b');
    if (m && !frontal()) {
      label(`${m.knee.toFixed(0)}°`, P.knee, COLORS.knee, fs, m.facing);
      label(`${m.hip.toFixed(0)}°`, P.hip, COLORS.hip, fs, -m.facing);
      label(`Rumpf ${m.trunk.toFixed(0)}°`, P.sh, COLORS.trunk, fs * 0.8, -m.facing);
    } else if (m) {
      const dirL = Math.sign(P.kneeL.x - P.kneeR.x) || 1;
      label(valgTxt(m.valgL), P.kneeL, COLORS.valgL, fs * 0.7, dirL);
      label(valgTxt(m.valgR), P.kneeR, COLORS.valgR, fs * 0.7, -dirL);
      label(`Becken ${sidedTilt(m.pelvis)}`, { x: m.hipM.x * sx, y: m.hipM.y * sy - fs * 1.4 }, COLORS.pelvis, fs * 0.7, 1);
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
  if (!p) return;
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

function drawChart() {
  const W = chart.width, H = chart.height, dpr = window.devicePixelRatio || 1;
  cctx.clearRect(0, 0, W, H);
  if (!metrics.some(Boolean)) return;
  const cfg = mode === 'gait'
    ? { min: -20, max: 20, ticks: [-20, -10, 0, 10, 20], unit: '°', series: [['Becken', 'pelvis'], ['Rumpf', 'trunk'], ['Knie L', 'valgL'], ['Knie R', 'valgR']] }
    : frontal()
    ? { min: -30, max: 30, ticks: [-30, -15, 0, 15, 30], unit: '', series: [['Becken °', 'pelvis'], ['Hüftversch. %', 'shift'], ['Knie L °', 'valgL'], ['Knie R °', 'valgR']] }
    : { min: 0, max: 180, ticks: [0, 45, 90, 135, 180], unit: '°', series: [['Knie', 'knee'], ['Hüfte', 'hip'], ['Rumpf', 'trunk']] };
  const padL = 34 * dpr, padB = 18 * dpr, padT = 8 * dpr, t0 = frames[0].t, dur = Math.max(0.1, frames[frames.length - 1].t - t0);
  const X = (t) => padL + (W - padL - 8 * dpr) * ((t - t0) / dur);
  const Y = (a) => padT + (H - padT - padB) * (1 - (Math.max(cfg.min, Math.min(cfg.max, a)) - cfg.min) / (cfg.max - cfg.min));
  cctx.font = `${10 * dpr}px -apple-system, sans-serif`; cctx.fillStyle = '#a39d8f'; cctx.strokeStyle = '#35312c'; cctx.lineWidth = 1;
  for (const a of cfg.ticks) { cctx.beginPath(); cctx.moveTo(padL, Y(a)); cctx.lineTo(W, Y(a)); cctx.stroke(); cctx.fillText(a + cfg.unit, 4 * dpr, Y(a) + 3 * dpr); }
  const stepT = Math.max(1, Math.round(dur / 6));
  for (let t = Math.ceil(t0); t <= t0 + dur; t += stepT) cctx.fillText(t + ' s', X(t) - 6 * dpr, H - 4 * dpr);
  for (const [, key] of cfg.series) {
    cctx.strokeStyle = COLORS[key]; cctx.lineWidth = 1.6 * dpr; cctx.beginPath();
    let pen = false;
    metrics.forEach((m, i) => {
      if (!m) { pen = false; return; }
      const x = X(frames[i].t), y = Y(m[key]);
      pen ? cctx.lineTo(x, y) : cctx.moveTo(x, y); pen = true;
    });
    cctx.stroke();
  }
  cctx.fillStyle = COLORS.edit;
  const keyed = new Set(Object.values(edits).flat().map((e) => e.i));
  for (const i of keyed) { const x = X(frames[i].t); cctx.beginPath(); cctx.moveTo(x, H - padB); cctx.lineTo(x - 4 * dpr, H - padB + 6 * dpr); cctx.lineTo(x + 4 * dpr, H - padB + 6 * dpr); cctx.fill(); }
  let lx = W - 8 * dpr;
  for (let j = cfg.series.length - 1; j >= 0; j--) {
    const [n, k] = cfg.series[j]; lx -= cctx.measureText(n).width + 12 * dpr;
    cctx.fillStyle = COLORS[k]; cctx.fillText(n, lx, padT + 10 * dpr);
  }
  cctx.strokeStyle = '#fff'; cctx.lineWidth = 1 * dpr;
  const cx = X(video.currentTime); cctx.beginPath(); cctx.moveTo(cx, padT); cctx.lineTo(cx, H - padB); cctx.stroke();
}
chart.addEventListener('click', async (e) => {
  if (!frames.length || analyzing || exporting) return;
  const r = chart.getBoundingClientRect();
  const padL = 34, frac = Math.max(0, Math.min(1, (e.clientX - r.left - padL) / (r.width - padL - 8)));
  const t0 = frames[0].t, t1 = frames[frames.length - 1].t;
  video.pause(); await seekTo(t0 + frac * (t1 - t0)); render();
});

// ---------- Player ----------
let seeking = false;
$('play').addEventListener('click', async () => {
  if (editMode) setEdit(false);
  if (video.paused) {
    if (video.currentTime < trimA || video.currentTime >= trimB - 0.03) await seekTo(trimA);
    video.play();
  } else video.pause();
});
video.addEventListener('play', () => { $('play').textContent = '❚❚'; loop(); });
video.addEventListener('pause', () => { $('play').textContent = '▶︎'; render(); });
video.addEventListener('seeked', () => { if (!analyzing) render(); });
function loop() {
  if (video.paused || analyzing) return;
  if (!exporting && trimB > trimA && video.currentTime >= trimB) video.currentTime = trimA; // Ausschnitt in Schleife
  render(); requestAnimationFrame(loop);
}
$('seek').addEventListener('input', (e) => { seeking = true; video.pause(); video.currentTime = e.target.value / 1000 * video.duration; });
$('seek').addEventListener('change', () => { seeking = false; });
const step = async (d) => { if (!vw || analyzing) return; video.pause(); await seekTo(Math.max(0, Math.min(video.duration - 0.01, video.currentTime + d / rate))); render(); };
$('prev').addEventListener('click', () => step(-1));
$('next').addEventListener('click', () => step(1));

// ---------- Clip exportieren (Ausschnitt mit Overlay) ----------
$('export').addEventListener('click', exportClip);
async function exportClip() {
  if (!vw || analyzing || exporting) return;
  if (!view.captureStream || !window.MediaRecorder) { setStatus('Video-Export wird von diesem Browser nicht unterstützt.'); return; }
  const mime = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'].find((t) => MediaRecorder.isTypeSupported(t));
  const stream = view.captureStream(30);
  const rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 8e6 } : undefined);
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  exporting = true; setEdit(false); disableAll();
  setStatus(`Exportiere Clip (${(trimB - trimA).toFixed(1)} s, läuft in Echtzeit) …`);
  await seekTo(trimA); render();
  rec.start(250);
  try { await video.play(); } catch (_) { /* ignorieren */ }
  await new Promise((res) => {
    const tick = () => {
      if (video.currentTime >= trimB - 0.02 || video.ended || video.paused) return res();
      render(); $('bar').style.width = ((video.currentTime - trimA) / (trimB - trimA) * 100) + '%';
      requestAnimationFrame(tick);
    };
    tick();
  });
  video.pause(); render();
  rec.stop(); await once(rec, 'stop');
  const blob = new Blob(chunks, { type: rec.mimeType || mime || 'video/webm' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${fileName}_clip.${blob.type.includes('mp4') ? 'mp4' : 'webm'}`; a.click();
  exporting = false; enable();
  setStatus(`Clip exportiert (${(blob.size / 1e6).toFixed(1)} MB).`);
}

// ---------- CSV ----------
$('csv').addEventListener('click', () => {
  const keys = allKeys();
  const mcols = mode === 'gait' ? ['pelvis_deg', 'trunk_lean_deg', 'knee_L_deg_inward', 'knee_R_deg_inward', 'step_width_pct_hip', 'lead_foot']
    : frontal() ? ['pelvis_deg', 'shoulder_tilt_deg', 'hip_shift_pct_stance', 'knee_L_deg_inward', 'knee_R_deg_inward', 'depth_drop_pct']
    : ['knee_deg', 'hip_deg', 'trunk_deg', 'shank_deg', 'depth_rel_thigh', 'bar_offset_pct_shank'];
  const head = ['frame', 'time_s', 'view', 'mode', ...mcols, 'corrected', ...keys.flatMap((k) => [`${k}_x_px`, `${k}_y_px`])];
  const rows = [head.join(',')];
  const n1 = (v, d = 1) => (v == null || Number.isNaN(v) ? '' : v.toFixed(d));
  frames.forEach((f, i) => {
    const m = metrics[i];
    const r = [i, f.t.toFixed(3), camView(), manualMode ? 'manuell' : 'ki'];
    if (mode === 'gait') r.push(...(m ? [n1(m.pelvis), n1(m.trunk), n1(m.valgL), n1(m.valgR), n1(m.width), Math.abs(m.ankDiff) < 0.03 ? '' : leadLeft(m.ankDiff) ? 'L' : 'R'] : Array(6).fill('')));
    else if (frontal()) r.push(...(m ? [n1(m.pelvis), n1(m.shTilt), n1(m.shift), n1(m.valgL), n1(m.valgR), n1(m.drop * 100)] : Array(6).fill('')));
    else r.push(...(m ? [n1(m.knee), n1(m.hip), n1(m.trunk), n1(m.shank), n1(m.depth, 3), n1(m.barOffset)] : Array(6).fill('')));
    r.push(Object.values(edits).some((ks) => ks.some((e) => e.i === i)) ? 1 : 0);
    keys.forEach((k) => { const p = px(pos(i, k)); r.push(p ? p.x.toFixed(1) : '', p ? p.y.toFixed(1) : ''); });
    rows.push(r.join(','));
  });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([rows.join('\n')], { type: 'text/csv' }));
  a.download = `${fileName}_${mode}_${camView()}_analyse.csv`; a.click();
});

// ---------- Hilfen ----------
const BUTTONS = ['analyze', 'manual', 'play', 'seek', 'file', 'prev', 'next', 'edit', 'trimIn', 'trimOut', 'trimReset', 'export', 'camView', 'exercise'];
function disableAll() { [...BUTTONS, 'csv', 'retrack', 'clearEdit'].forEach((id) => ($(id).disabled = true)); document.querySelectorAll('#tabs .tab').forEach((b) => (b.disabled = true)); }
function enable() {
  BUTTONS.forEach((id) => ($(id).disabled = false));
  document.querySelectorAll('#tabs .tab').forEach((b) => (b.disabled = false));
  $('edit').disabled = !frames.length;
  $('csv').disabled = !frames.length;
  updateEditInfo();
}
function setStatus(t) { $('status').textContent = t; }
function setHint(t) { $('hint').textContent = t; }

applyView();
