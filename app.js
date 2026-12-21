// Squat Analyse – Prototyp
// Läuft komplett im Browser: MediaPipe Pose Landmarker (WASM/WebGL) rechnet auf dem Gerät.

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
const BONES = [['ear', 'sh'], ['sh', 'el'], ['el', 'wr'], ['sh', 'hip'], ['hip', 'knee'], ['knee', 'ank'], ['ank', 'heel'], ['heel', 'toe'], ['ank', 'toe']];
const PLATE_CM = 45; // Standard-Durchmesser Hantelscheibe (Bumper/Olympia)
const COLORS = { knee: '#ff9f1c', hip: '#4ea8de', trunk: '#52b788', bar: '#ffe66d', center: '#ff5dc8' };

const $ = (id) => document.getElementById(id);
const video = $('video'), view = $('view'), vctx = view.getContext('2d');
const chart = $('chart'), cctx = chart.getContext('2d');
const work = document.createElement('canvas'), wctx = work.getContext('2d', { willReadFrequently: true });
const track = document.createElement('canvas'), tctx = track.getContext('2d', { willReadFrequently: true });

let vw = 0, vh = 0;            // Originalgröße Video
let rate = 30;                 // Analyse-Bilder pro Sekunde
let frames = [];               // [{t, lm:[[x,y,v]...]|null, bar:{x,y}|null}]
let metrics = [];              // pro Frame berechnete Winkel
let side = 'left';
let barSeed = null;            // {t, x, y, r, tip:{x,y}} normiert
let analyzing = false;
let fileName = 'video';

// ---------- Video laden ----------
$('file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  fileName = file.name.replace(/\.[^.]+$/, '');
  frames = []; metrics = []; barSeed = null;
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
  ['analyze', 'play', 'seek'].forEach((id) => ($(id).disabled = false));
  $('csv').disabled = true;
  setHint('Optional: Tippe auf die Mitte der Hantelscheibe, um den Stangenweg zu verfolgen. Dann „Analysieren“.');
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

// ---------- Hantel antippen ----------
view.addEventListener('click', (e) => {
  if (!vw || analyzing) return;
  const r = view.getBoundingClientRect();
  const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
  const sameFrame = barSeed && Math.abs(barSeed.t - video.currentTime) < 0.05;
  if (sameFrame && barSeed.r == null) {
    // zweiter Tipp: Rand der Scheibe -> Radius für die cm-Umrechnung
    barSeed.r = Math.hypot((x - barSeed.x) * vw, (y - barSeed.y) * vh);
    setHint(`Scheibe markiert (Ø ${PLATE_CM} cm angenommen). Optional: Tippe auf das Ende der Hantelstange (Hülse), damit der Stangen-Schwerpunkt geschätzt wird. Sonst „Analysieren“.`);
  } else if (sameFrame && !barSeed.tip) {
    // dritter Tipp: Ende der Hantelstange
    barSeed.tip = { x, y };
    setHint('Stangenende markiert. Jetzt „Analysieren“. Erneut tippen setzt alle Markierungen neu.');
  } else {
    barSeed = { t: video.currentTime, x, y, r: null, tip: null };
    setHint('Mitte markiert. Optional: Tippe auf den äußeren Rand der Scheibe, damit der Abstand in cm angezeigt wird. Sonst „Analysieren“.');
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

// ---------- Analyse ----------
$('analyze').addEventListener('click', analyze);
async function analyze() {
  if (analyzing || !vw) return;
  analyzing = true; video.pause();
  ['analyze', 'csv', 'play', 'seek', 'file'].forEach((id) => ($(id).disabled = true));
  setHint('');
  setStatus('Lade Modell …');
  let landmarker;
  try { landmarker = await createLandmarker($('model').value); }
  catch (err) { setStatus('Modell konnte nicht geladen werden: ' + err.message); analyzing = false; enable(); return; }

  rate = +$('rate').value;
  const n = Math.max(1, Math.floor(video.duration * rate));
  frames = new Array(n); metrics = [];
  const seedIdx = barSeed ? Math.min(n - 1, Math.round(barSeed.t * rate)) : -1;
  const tracker = new PlateTracker(rate), tipTracker = new PlateTracker(rate);
  let tipOff = null;
  const t0 = performance.now();

  for (let i = 0; i < n; i++) {
    const t = (i + 0.25) / rate;
    await seekTo(t);
    wctx.drawImage(video, 0, 0, work.width, work.height);
    const res = landmarker.detectForVideo(work, Math.round(t * 1000) + 1);
    const lm = res.landmarks && res.landmarks[0] ? res.landmarks[0].map((p) => [p.x, p.y, p.visibility ?? 1]) : null;

    let bar = null, tip = null;
    if (seedIdx >= 0 && i >= seedIdx) {
      tctx.drawImage(work, 0, 0, track.width, track.height);
      const img = tctx.getImageData(0, 0, track.width, track.height);
      bar = i === seedIdx ? tracker.init(img, barSeed.x, barSeed.y, barSeed.r ? barSeed.r / vw : null) : tracker.update(img);
      if (barSeed.tip) {
        if (i === seedIdx) {
          tip = tipTracker.init(img, barSeed.tip.x, barSeed.tip.y, null, 8);
          tipTracker.R = 8; tipOff = { x: tipTracker.x - tracker.x, y: tipTracker.y - tracker.y };
        } else {
          // Stangenende bewegt sich (fast) starr mit der Scheibe: Suche nur um Scheibe + Start-Versatz,
          // damit es nicht abdriften kann (z. B. ins Gegenlicht)
          tipTracker.x = tracker.x + tipOff.x; tipTracker.y = tracker.y + tipOff.y;
          tip = tipTracker.update(img);
        }
      }
    }
    frames[i] = { t, lm, bar, tip };

    if (i % 4 === 0 || i === n - 1) {
      const el = (performance.now() - t0) / 1000;
      const eta = el / (i + 1) * (n - i - 1);
      setStatus(`Analysiere Bild ${i + 1}/${n} · noch ca. ${Math.ceil(eta)} s`);
      $('bar').style.width = ((i + 1) / n * 100) + '%';
      drawFrame(video, i, true);
    }
  }
  landmarker.close();
  smooth();
  chooseSide();
  computeMetrics();
  findReps();
  analyzing = false; enable();
  $('csv').disabled = false;
  const dt = ((performance.now() - t0) / 1000).toFixed(1);
  setStatus(`Fertig: ${n} Bilder in ${dt} s · ${frames.filter((f) => f.lm).length} mit erkannter Person`);
  await seekTo(0.01);
  render();
}
function enable() { ['analyze', 'play', 'seek', 'file'].forEach((id) => ($(id).disabled = false)); }

// Glättung: gleitender Mittelwert über 5 Bilder (Position), Sichtbarkeit bleibt
function smooth() {
  const K = 2;
  const raw = frames.map((f) => f.lm);
  for (let i = 0; i < frames.length; i++) {
    if (!raw[i]) continue;
    frames[i].lm = raw[i].map((p, j) => {
      let sx = 0, sy = 0, c = 0;
      for (let k = -K; k <= K; k++) {
        const q = raw[i + k];
        if (q) { sx += q[j][0]; sy += q[j][1]; c++; }
      }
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
$('side').addEventListener('change', () => { if (frames.length) { chooseSide(); computeMetrics(); findReps(); render(); } });

// ---------- Biomechanik ----------
const P = (lm, k) => { const p = lm[IDX[side][k]]; return { x: p[0] * vw, y: p[1] * vh, v: p[2] }; };
function angle(a, b, c) {
  const v1x = a.x - b.x, v1y = a.y - b.y, v2x = c.x - b.x, v2y = c.y - b.y;
  const cos = (v1x * v2x + v1y * v2y) / (Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y));
  return Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI;
}
// Neigung der Strecke unten→oben gegen die Bildsenkrechte
const incline = (lower, upper) => Math.atan2(Math.abs(upper.x - lower.x), lower.y - upper.y) * 180 / Math.PI;

function computeMetrics() {
  metrics = frames.map((f) => {
    if (!f.lm) return null;
    const sh = P(f.lm, 'sh'), hip = P(f.lm, 'hip'), knee = P(f.lm, 'knee'), ank = P(f.lm, 'ank'), heel = P(f.lm, 'heel'), toe = P(f.lm, 'toe');
    const far = side === 'left' ? 'right' : 'left';
    const Q = (k) => { const p = f.lm[IDX[far][k]]; return { x: p[0] * vw, y: p[1] * vh, v: p[2] }; };
    const fheel = Q('heel'), ftoe = Q('toe');
    // Mittelfuß: Mitte beider Füße, wenn der hintere Fuß sicher erkannt ist, sonst nur der vordere
    const nearMid = (heel.x + toe.x) / 2, farOk = Math.min(fheel.v, ftoe.v) > 0.3;
    const m = {
      knee: angle(hip, knee, ank),
      hip: angle(sh, hip, knee),
      trunk: incline(hip, sh),
      shank: incline(ank, knee),
      midfootX: farOk ? (nearMid + (fheel.x + ftoe.x) / 2) / 2 : nearMid,
      footLen: Math.hypot(toe.x - heel.x, toe.y - heel.y),
      facing: Math.sign(toe.x - heel.x) || 1,
      // Tiefe: Hüftgelenk relativ zum Kniegelenk, in % der Oberschenkellänge (+ = Hüfte tiefer)
      depth: (hip.y - knee.y) / Math.hypot(hip.x - knee.x, hip.y - knee.y),
      barOffset: null,
    };
    if (f.bar) {
      m.barC = barCenter(f, f.lm);
      const dx = (m.barC.x - m.midfootX) * m.facing; // + = vor dem Mittelfuß
      m.barOffset = barSeed && barSeed.r ? dx * PLATE_CM / (2 * barSeed.r) : dx / Math.hypot(knee.x - ank.x, knee.y - ank.y) * 100;
    }
    return m;
  });
  // Schwerpunkt-Schätzung glätten (gleitender Mittelwert über 7 Bilder)
  const raw = metrics.map((m) => (m && m.barC ? { ...m.barC } : null));
  metrics.forEach((m, i) => {
    if (!m || !raw[i]) return;
    let sx = 0, sy = 0, c = 0;
    for (let k = -3; k <= 3; k++) { const q = raw[i + k]; if (q) { sx += q.x; sy += q.y; c++; } }
    m.barC = { x: sx / c, y: sy / c };
    const dx = (m.barC.x - m.midfootX) * m.facing;
    const knee = P(frames[i].lm, 'knee'), ank = P(frames[i].lm, 'ank');
    m.barOffset = barSeed && barSeed.r ? dx * PLATE_CM / (2 * barSeed.r) : dx / Math.hypot(knee.x - ank.x, knee.y - ank.y) * 100;
  });
}

// Stangen-Schwerpunkt: liegt auf der Stangenachse (Stangenende -> Scheibenmitte) in der Körpermitte.
// Schätzung: Punkt der Achse, der der Mitte beider Schultern am nächsten liegt (die Stange liegt auf den Schultern).
function barCenter(f, lm) {
  const hub = { x: f.bar.x * vw, y: f.bar.y * vh };
  if (!f.tip) return hub;
  const tip = { x: f.tip.x * vw, y: f.tip.y * vh };
  const shM = mid({ x: lm[11][0] * vw, y: lm[11][1] * vh }, { x: lm[12][0] * vw, y: lm[12][1] * vh });
  const d = { x: hub.x - tip.x, y: hub.y - tip.y }, len2 = d.x * d.x + d.y * d.y;
  if (len2 < 9) return hub; // Achse kaum sichtbar (Kamera exakt seitlich) -> Scheibenmitte = Schwerpunkt
  const u = Math.max(1, Math.min(20, ((shM.x - tip.x) * d.x + (shM.y - tip.y) * d.y) / len2));
  return { x: tip.x + u * d.x, y: tip.y + u * d.y };
}
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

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
  if (!reps.length) { box.textContent = 'Keine vollständige Wiederholung erkannt.'; return; }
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

// ---------- Hantelscheiben-Tracker (normierte Kreuzkorrelation, Graustufen) ----------
// Vergleicht jedes Bild mit einer Mischung aus Start-Vorlage (gegen Drift) und letzter Vorlage (gegen Drehung/Licht).
class PlateTracker {
  constructor(rate) { this.R = rate >= 30 ? 10 : 16; }
  gray(img) {
    const { data, width, height } = img, g = new Float32Array(width * height);
    for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = 0.299 * data[j] + 0.587 * data[j + 1] + 0.114 * data[j + 2];
    return { g, w: width, h: height };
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
    // Vorlage ~ 60 % des Scheibenradius, falls bekannt, sonst feste Größe
    this.H = fixedH || (rNorm ? Math.max(8, Math.min(24, Math.round(rNorm * G.w * 0.6))) : 12);
    this.x = Math.round(nx * G.w); this.y = Math.round(ny * G.h);
    this.orig = this.patch(G, this.x, this.y);
    this.last = this.orig.slice();
    return { x: this.x / G.w, y: this.y / G.h };
  }
  update(img) {
    const G = this.gray(img), R = this.R, n = this.orig.length;
    const tpl = new Float32Array(n);
    for (let i = 0; i < n; i++) tpl[i] = 0.6 * this.orig[i] + 0.4 * this.last[i];
    let best = -Infinity, bx = this.x, by = this.y;
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
      const p = this.patch(G, this.x + dx, this.y + dy);
      let s = 0;
      for (let i = 0; i < n; i++) s += p[i] * tpl[i];
      if (s > best) { best = s; bx = this.x + dx; by = this.y + dy; }
    }
    this.x = bx; this.y = by;
    if (best > 0.5) this.last = this.patch(G, bx, by); // nur bei sicherem Treffer nachführen
    return { x: bx / G.w, y: by / G.h, score: best };
  }
}

// ---------- Darstellung ----------
function frameIndexAt(t) { return frames.length ? Math.max(0, Math.min(frames.length - 1, Math.round(t * rate - 0.25))) : -1; }

function render() {
  if (!vw) return;
  drawFrame(video, frameIndexAt(video.currentTime), false);
  drawChart();
  $('time').textContent = `${video.currentTime.toFixed(2)} s`;
  if (!seeking && video.duration) $('seek').value = Math.round(video.currentTime / video.duration * 1000);
}

function drawFrame(src, i, live) {
  const W = view.width, H = view.height, sx = W / vw, sy = H / vh;
  vctx.drawImage(src, 0, 0, W, H);
  const lw = Math.max(2, W / 180), fs = Math.max(12, W / 28);

  if (barSeed && !frames.length) {
    dot(barSeed.x * W, barSeed.y * H, lw * 3, COLORS.bar);
    if (barSeed.tip) dot(barSeed.tip.x * W, barSeed.tip.y * H, lw * 2.5, COLORS.bar);
    if (barSeed.r) { vctx.strokeStyle = COLORS.bar; vctx.lineWidth = lw; vctx.beginPath(); vctx.arc(barSeed.x * W, barSeed.y * H, barSeed.r * sx, 0, Math.PI * 2); vctx.stroke(); }
  }
  const f = frames[i];
  if (!f) { updatePanel(null); return; }

  // Stangenweg
  if (!live) {
    vctx.strokeStyle = COLORS.bar; vctx.lineWidth = lw; vctx.beginPath();
    let started = false;
    for (let k = Math.max(0, i - 3 * rate); k <= i; k++) { // Spur der letzten 3 s
      const b = frames[k] && frames[k].bar; if (!b) continue;
      if (!started) { vctx.moveTo(b.x * W, b.y * H); started = true; } else vctx.lineTo(b.x * W, b.y * H);
    }
    vctx.stroke();
  }
  if (f.bar) dot(f.bar.x * W, f.bar.y * H, lw * 2.5, COLORS.bar);
  if (f.tip) dot(f.tip.x * W, f.tip.y * H, lw * 2, COLORS.bar);
  const mC = !live && metrics[i] && metrics[i].barC && f.tip ? metrics[i].barC : null;
  if (mC) {
    // Spur des geschätzten Schwerpunkts
    vctx.strokeStyle = COLORS.center; vctx.lineWidth = lw; vctx.beginPath();
    let st = false;
    for (let k = Math.max(0, i - 3 * rate); k <= i; k++) {
      const c = metrics[k] && frames[k].tip && metrics[k].barC; if (!c) continue;
      st ? vctx.lineTo(c.x * sx, c.y * sy) : vctx.moveTo(c.x * sx, c.y * sy); st = true;
    }
    vctx.stroke();
    // Stangenachse
    vctx.save(); vctx.setLineDash([lw * 2, lw * 2]); vctx.strokeStyle = COLORS.bar; vctx.lineWidth = lw * 0.8;
    vctx.beginPath(); vctx.moveTo(f.tip.x * W, f.tip.y * H); vctx.lineTo(mC.x * sx, mC.y * sy); vctx.stroke(); vctx.restore();
    dot(mC.x * sx, mC.y * sy, lw * 3, COLORS.center);
  }

  if (!f.lm) { updatePanel(null); return; }
  const lm = f.lm, s = live ? (lmVis(lm, 'left') >= lmVis(lm, 'right') ? 'left' : 'right') : side;
  const pt = (k) => { const p = lm[IDX[s][k]]; return { x: p[0] * W, y: p[1] * H, v: p[2] }; };

  // Mittelfuß-Lot
  const heel = pt('heel'), toe = pt('toe'), mx = (heel.x + toe.x) / 2;
  vctx.save(); vctx.setLineDash([lw * 3, lw * 3]); vctx.strokeStyle = 'rgba(255,255,255,.55)'; vctx.lineWidth = lw * 0.7;
  vctx.beginPath(); vctx.moveTo(mx, 0); vctx.lineTo(mx, H); vctx.stroke(); vctx.restore();

  // Skelett
  vctx.lineCap = 'round';
  for (const [a, b] of BONES) {
    const A = pt(a), B = pt(b);
    vctx.strokeStyle = `rgba(255,255,255,${0.35 + 0.65 * Math.min(A.v, B.v)})`;
    vctx.lineWidth = lw * 1.4;
    vctx.beginPath(); vctx.moveTo(A.x, A.y); vctx.lineTo(B.x, B.y); vctx.stroke();
  }
  for (const k of ['sh', 'hip', 'knee', 'ank', 'heel', 'toe']) {
    const p = pt(k); dot(p.x, p.y, lw * 1.6, p.v > 0.5 ? '#fff' : '#ff6b6b');
  }

  const m = live ? null : metrics[i];
  if (m) {
    label(`${m.knee.toFixed(0)}°`, pt('knee'), COLORS.knee, fs, m.facing);
    label(`${m.hip.toFixed(0)}°`, pt('hip'), COLORS.hip, fs, -m.facing);
    const sh = pt('sh');
    label(`Rumpf ${m.trunk.toFixed(0)}°`, sh, COLORS.trunk, fs * 0.8, -m.facing);
  }
  updatePanel(m);
}
const lmVis = (lm, s) => ['knee', 'ank', 'heel', 'toe'].reduce((a, k) => a + lm[IDX[s][k]][2], 0);

function dot(x, y, r, c) { vctx.fillStyle = c; vctx.beginPath(); vctx.arc(x, y, r, 0, Math.PI * 2); vctx.fill(); }
function label(text, p, color, fs, dir) {
  vctx.font = `600 ${fs}px -apple-system, sans-serif`;
  const w = vctx.measureText(text).width, pad = fs * 0.3;
  const x = dir > 0 ? p.x + fs * 0.8 : p.x - fs * 0.8 - w - 2 * pad, y = p.y - fs * 0.6;
  vctx.fillStyle = 'rgba(0,0,0,.7)'; vctx.fillRect(x, y, w + 2 * pad, fs * 1.3);
  vctx.fillStyle = color; vctx.fillText(text, x + pad, y + fs);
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
  if (!metrics.length) return;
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
  const legend = [['Knie', 'knee'], ['Hüfte', 'hip'], ['Rumpf', 'trunk']];
  legend.forEach(([n, k], j) => { cctx.fillStyle = COLORS[k]; cctx.fillText(n, W - (150 - j * 50) * dpr, padT + 10 * dpr); });
  cctx.strokeStyle = '#fff'; cctx.lineWidth = 1 * dpr;
  const cx = X(video.currentTime); cctx.beginPath(); cctx.moveTo(cx, padT); cctx.lineTo(cx, H - padB); cctx.stroke();
}
chart.addEventListener('click', async (e) => {
  if (!metrics.length || analyzing) return;
  const r = chart.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  const padL = 34, frac = (e.clientX - r.left - padL) / (r.width - padL - 8);
  video.pause(); await seekTo(Math.max(0, Math.min(1, frac)) * video.duration); render();
});

// ---------- Player ----------
let seeking = false;
$('play').addEventListener('click', () => { video.paused ? video.play() : video.pause(); });
video.addEventListener('play', () => { $('play').textContent = '❚❚'; loop(); });
video.addEventListener('pause', () => { $('play').textContent = '▶︎'; render(); });
video.addEventListener('seeked', () => { if (!analyzing) render(); });
function loop() { if (video.paused || analyzing) return; render(); requestAnimationFrame(loop); }
$('seek').addEventListener('input', (e) => { seeking = true; video.pause(); video.currentTime = e.target.value / 1000 * video.duration; });
$('seek').addEventListener('change', () => { seeking = false; });

// ---------- CSV ----------
$('csv').addEventListener('click', () => {
  const keys = ['sh', 'hip', 'knee', 'ank', 'heel', 'toe'];
  const head = ['frame', 'time_s', 'side', 'knee_deg', 'hip_deg', 'trunk_deg', 'shank_deg', 'depth_rel_thigh', 'bar_x_px', 'bar_y_px', 'tip_x_px', 'tip_y_px', 'bar_center_x_px', 'bar_center_y_px', `bar_offset_${barUnit() === 'cm' ? 'cm' : 'pct_shank'}`,
    ...keys.flatMap((k) => [`${k}_x_px`, `${k}_y_px`, `${k}_vis`])];
  const rows = [head.join(',')];
  frames.forEach((f, i) => {
    const m = metrics[i];
    const r = [i, f.t.toFixed(3), side];
    if (m) r.push(m.knee.toFixed(1), m.hip.toFixed(1), m.trunk.toFixed(1), m.shank.toFixed(1), m.depth.toFixed(3)); else r.push('', '', '', '', '');
    if (f.bar) r.push((f.bar.x * vw).toFixed(1), (f.bar.y * vh).toFixed(1),
      f.tip ? (f.tip.x * vw).toFixed(1) : '', f.tip ? (f.tip.y * vh).toFixed(1) : '',
      m && m.barC ? m.barC.x.toFixed(1) : '', m && m.barC ? m.barC.y.toFixed(1) : '',
      m && m.barOffset != null ? m.barOffset.toFixed(2) : ''); else r.push('', '', '', '', '', '', '');
    keys.forEach((k) => { if (f.lm) { const p = P(f.lm, k); r.push(p.x.toFixed(1), p.y.toFixed(1), p.v.toFixed(2)); } else r.push('', '', ''); });
    rows.push(r.join(','));
  });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([rows.join('\n')], { type: 'text/csv' }));
  a.download = `${fileName}_analyse.csv`; a.click();
});

function setStatus(t) { $('status').textContent = t; }
function setHint(t) { $('hint').textContent = t; }
