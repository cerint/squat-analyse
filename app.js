// Squat Analyse – Prototyp
// Läuft komplett im Browser: MediaPipe Pose Landmarker (WASM/WebGL) rechnet auf dem Gerät.
// Ansichten: Seite (Winkel, Stangenweg) sowie Front/Hinten (Becken, Hüftverschiebung, Knie nach innen/außen).
// Alle Punkte lassen sich per Maus/Finger korrigieren oder komplett manuell setzen und verfolgen.

const params = new URLSearchParams(location.search);
// KI-Laufzeit (MediaPipe Tasks Vision 1.5.0, Apache 2.0) und Pose-Modelle liegen in der App selbst,
// damit alles offline und ohne fremde Server läuft.
const MP_BASE = params.get('mp') || new URL('vendor/mediapipe', location.href).href;
const MODEL_URL = (m) => new URL(`models/pose_landmarker_${m}.task`, location.href).href;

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
const frontal = () => mode === 'gait' || (mode !== 'mobility' && camView() !== 'side');
const J = () => (frontal() ? SETS.frontal : SETS.side);
// Varianten mit Richtwerten (Orientierung für die Seitenansicht; Rumpfneigung gegen die Senkrechte am tiefsten Punkt bzw. beim Start)
const VARIANTS = {
  squat: [['highbar', 'High Bar (Stange auf dem Trapez)'], ['lowbar', 'Low Bar (Stange tiefer auf dem Rücken)'], ['front', 'Frontkniebeuge'], ['air', 'Air Squat (ohne Stange)']],
  deadlift: [['conv', 'Konventionell'], ['sumo', 'Sumo']],
};
const REF = {
  highbar: { trunk: [25, 45], bar: 20, depth: true }, lowbar: { trunk: [40, 55], bar: 20, depth: true },
  front: { trunk: [10, 30], bar: 20, depth: true }, air: { trunk: [20, 45], depth: true },
  conv: { trunk: [45, 65], bar: 25 }, sumo: { trunk: [30, 50], bar: 25 },
};
const variantSel = { squat: 'highbar', deadlift: 'conv' };
const variant = () => (VARIANTS[mode] ? $('exercise').value : null);
const withBar = () => (mode === 'deadlift' || (mode === 'squat' && $('exercise').value !== 'air'));
const barKeys = () => (withBar() && !frontal() ? ['bar'] : []);
const allKeys = () => [...J().joints, ...barKeys()];
const barTaps = () => barKeys().length > 0;

// ---------- Video laden ----------
$('file').addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (file) loadVideo(file, file.name.replace(/\.[^.]+$/, ''));
});
async function loadVideo(blob, name) {
  fileName = name;
  resetAnalysis(); barSeed = null;
  video.src = URL.createObjectURL(blob);
  video.load();
  await once(video, 'loadedmetadata');
  if (!Number.isFinite(video.duration)) {
    // Aufnahmen per MediaRecorder (webm) kennen ihre Länge erst nach einem Sprung ans Ende
    video.currentTime = 1e9; await once(video, 'seeked'); video.currentTime = 0; await once(video, 'seeked');
  }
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
}

function startHint() {
  const cut = (mode === 'gait' ? 'Kamera fest auf Hüfthöhe, Person läuft gerade auf sie zu oder von ihr weg. '
    : mode === 'jump' ? 'Kamera fest (Stativ), Füße und Boden immer im Bild. Bei Zeitlupe oben den Faktor einstellen. ' : '')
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
function syncVariants() {
  if (VARIANTS[mode] && $('exercise').dataset.mode !== mode) {
    $('exercise').innerHTML = VARIANTS[mode].map(([v, n]) => `<option value="${v}">${n}</option>`).join('');
    $('exercise').value = variantSel[mode]; $('exercise').dataset.mode = mode;
  }
}
function applyView() {
  $('sideWrap').style.display = frontal() ? 'none' : '';
  $('exerciseWrap').style.display = VARIANTS[mode] ? '' : 'none';
  syncVariants();
  $('heightWrap').style.display = ['squat', 'deadlift', 'mobility'].includes(mode) ? '' : 'none';
  $('ktwWrap').style.display = mode === 'mobility' ? '' : 'none';
  $('beltWrap').style.display = mode === 'gait' ? '' : 'none';
  $('slowWrap').style.display = mode === 'jump' ? '' : 'none';
  $('camView').querySelector('option[value="side"]').disabled = mode === 'gait';
  $('camView').disabled = mode === 'mobility';
  if (mode === 'mobility') $('camView').value = 'side';
  $('repsTitle').textContent = mode === 'gait' ? 'Schritte' : mode === 'jump' ? 'Sprünge' : mode === 'mobility' ? 'Ergebnis' : 'Wiederholungen';
  document.querySelectorAll('#tabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  buildPanel();
  $('legend').innerHTML = mode === 'mobility'
    ? 'Knie-zur-Wand-Test: Fuß zur Wand, Knie nach vorn an die Wand, Ferse bleibt am Boden. Gemessen wird der Schienbeinwinkel gegen die Senkrechte (= Dorsalextension im oberen Sprunggelenk). Orientierung: ab etwa 38° normal, 30–38° leicht eingeschränkt, darunter eingeschränkt; Seitenunterschied über 5° auffällig. Abstand Zehen–Wand nur mit eingetragener Körpergröße und nur geschätzt (übliche Grenze etwa 10 cm).<br>Seitlich filmen, das getestete Bein näher zur Kamera, Kamera auf Kniehöhe.'
    : mode === 'jump'
    ? 'Sprunghöhe aus der Flugzeit: h = g·t²/8 (Flug vom Abheben bis zum Aufsetzen der Füße). Bodenkontaktzeit: vom Aufsetzen bis zum erneuten Abheben, z. B. beim Drop Jump oder bei Hops; RSI = Sprunghöhe (m) / Kontaktzeit (s). '
      + (frontal() ? 'Knie nach innen: Abweichung von der Linie Hüfte–Sprunggelenk (Valgus), max. in den 0,4 s nach der Landung bzw. beim Ausholen. Asymmetrie: Unterschied links/rechts; bei einbeinigen Sprüngen LSI = schwächere/stärkere Seite × 100 % (≥ 90 % gilt meist als symmetrisch). Landung: welcher Fuß zuerst aufsetzt.'
        : 'Kniewinkel: Innenwinkel (180° = gestreckt), tiefster Wert beim Ausholen und nach der Landung. Für Knie nach innen und links/rechts von vorn oder hinten filmen.')
      + '<br>Genauigkeit der Sprunghöhe: mit 30 Bildern/s etwa ±5 cm, mit 120 Bildern/s (Zeitlupe) etwa ±1–2 cm. iPad: Kamera-App → Zeitlupe (120 Bilder/s), Video hier laden. Wird es verlangsamt abgespielt, „Zeitlupe 4×“ wählen.'
    : mode === 'gait'
    ? 'Beckenneigung: Hüftlinie gegen die Waagerechte (beim Gehen sinkt normal die Seite des Schwungbeins etwas ab). Rumpf: seitliche Neigung Schultermitte gegen Hüftmitte. Becken und Rumpf werden relativ zum Mittelwert des Clips angezeigt, damit eine leicht schiefe Kamera nicht stört. Knie: Abweichung von der Linie Hüfte–Sprunggelenk (nach innen = Valgus). Spurbreite: Abstand der Sprunggelenke in % der Hüftbreite. Schrittzeit: vom Aufsetzen des einen bis zum Aufsetzen des anderen Fußes (Aufsetzen ≈ größter Abstand der Füße). Symmetrie-Abweichung: Unterschied links/rechts in % des Mittelwerts, unter etwa 5–10 % gilt als symmetrisch. Schrittlänge nur auf dem Laufband: Bandgeschwindigkeit × Schrittzeit (berechnet, nicht gemessen). Ein Schritt wird gezählt, wenn der vordere Fuß wechselt; danach folgt die Standphase dieses Beins. Knie-Werte pro Schritt gelten für das Standbein, in der Schwungphase ist der Frontalwinkel durch die Kniebeugung verfälscht.<br>Kamera fest auf Hüfthöhe, Person läuft gerade auf die Kamera zu (Front) oder von ihr weg (Hinten). Am besten „30 Bilder/s“.<br>Manuelles Verfolgen klappt beim Gehen schlecht, weil die Person im Bild größer bzw. kleiner wird. Lieber KI-Analyse und einzelne Punkte korrigieren.'
    : frontal()
    ? 'Beckenneigung: Hüftlinie gegen die Waagerechte. Hüftverschiebung: Hüftmitte gegenüber der Mitte zwischen den Füßen, in % der Standbreite. Knie: Abweichung von der Linie Hüfte–Sprunggelenk (nach innen = Valgus). L/R = linke/rechte Körperseite der Person.<br>Kamera auf Hüfthöhe, gerade von vorn bzw. hinten.<br>Korrigieren: „Punkte bearbeiten“. Ohne KI: „Manuell setzen“, dann „Ab hier verfolgen“.'
    : 'Kniewinkel und Hüftwinkel: Innenwinkel, 180° = gestreckt. Rumpf- und Schienbeinneigung: gegen die Bildsenkrechte.<br>'
      + (mode === 'deadlift' ? 'Kreuzheben: Eine Wiederholung reicht vom Boden bis zum Lockout; angezeigt wird die Startposition (tiefster Punkt).<br>' : '')
      + (REF[variant()] ? `Richtwerte für ${VARIANTS[mode].find(([v]) => v === variant())[1]}: Rumpfneigung ${REF[variant()].trunk[0]}–${REF[variant()].trunk[1]}°${REF[variant()].depth ? ', Hüfte mindestens auf Kniehöhe' : ''}${REF[variant()].bar ? `, Stange höchstens ${REF[variant()].bar} % US vor/hinter dem Mittelfuß` : ''}. Das sind grobe Orientierungswerte; Hebelverhältnisse verschieben sie.<br>` : '')
      + (barTaps() ? 'Stangengeschwindigkeit: mittlere Geschwindigkeit der Aufwärtsbewegung (m/s); braucht Stangenpunkt und Körpergröße. Geschwindigkeitsverlust = Abfall von der schnellsten zur letzten Wiederholung (Ermüdung).<br>' : '')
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
  const wasFrontal = frontal(), prevMode = mode;
  mode = b.dataset.mode;
  syncVariants();
  if (mode === 'gait' && camView() === 'side') $('camView').value = 'front';
  if (mode === 'gait' && +$('rate').value < 30) $('rate').value = '30';
  if (mode === 'jump' && +$('rate').value < 60) $('rate').value = '60';
  if (manualMode && wasFrontal !== frontal()) { resetAnalysis(); setStatus('Ansicht geändert: bitte Punkte neu setzen.'); }
  else if (frames.length) { if (wasFrontal !== frontal() || mode === 'mobility' || prevMode === 'mobility') { edits = {}; if (!manualMode) chooseSide(); buildBase(); } recompute(); }
  if (!barTaps()) barSeed = null;
  applyView(); if (vw && !frames.length) startHint(); render();
}));
$('ktwLeg').addEventListener('change', () => { if (frames.length && !manualMode) { chooseSide(); buildBase(); edits = {}; recompute(); render(); } });
$('height').addEventListener('change', () => { if (frames.length) { recompute(); render(); } });
$('slow').addEventListener('change', () => { if (frames.length) { recompute(); render(); } });
$('belt').addEventListener('change', () => { if (frames.length && mode === 'gait') { recompute(); render(); } });
$('exercise').addEventListener('change', () => {
  if (VARIANTS[mode]) variantSel[mode] = $('exercise').value;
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
  const bt = new Tracker(rate), baseR = bt.R;
  let barStarted = false, lastBar = -1;
  const t0 = performance.now();
  // Verarbeitet das Bild, das gerade in „work“ liegt
  const processFrame = (i, t) => {
    const res = landmarker.detectForVideo(work, Math.round(t * 1000) + 1);
    const lm = res.landmarks && res.landmarks[0] ? res.landmarks[0].map((p) => [p.x, p.y, p.visibility ?? 1]) : null;
    let bar = null;
    if (seedIdx >= 0 && i >= seedIdx) {
      const img = trackImage();
      if (!barStarted) { bar = bt.init(img, barSeed.x, barSeed.y); barStarted = true; }
      else { bt.R = baseR * Math.min(4, i - lastBar); bar = bt.update(img); }
      lastBar = i;
    }
    frames[i] = { t: frameTime(i), lm, bar, base: null, direct: true };
  };

  const fast = $('method').value === 'fast' && 'requestVideoFrameCallback' in HTMLVideoElement.prototype;
  if (fast) {
    await analyzePlayback(n, processFrame, t0);
    // Übersprungene Bilder gezielt nachholen (Einzelbild-Modus), damit Zeiten und Winkel exakt bleiben
    const miss = [];
    for (let i = 0; i < n; i++) if (!frames[i]) miss.push(i);
    if (miss.length) {
      await landmarker.setOptions({ runningMode: 'IMAGE' });
      for (let k = 0; k < miss.length; k++) {
        const i = miss[k];
        await grab(i);
        const res = landmarker.detect(work);
        const lm = res.landmarks && res.landmarks[0] ? res.landmarks[0].map((p) => [p.x, p.y, p.visibility ?? 1]) : null;
        frames[i] = { t: frameTime(i), lm, bar: null, base: null, direct: true, refill: true };
        progress(k, miss.length, t0, 'Ergänze übersprungene Bilder', i);
      }
    }
  } else for (let i = 0; i < n; i++) { const t = await grab(i); processFrame(i, t); progress(i, n, t0, 'Analysiere'); }
  landmarker.close();
  const direct = fillGaps(n);
  interpBar(n);
  const fixed = params.get('nofix') ? { points: 0, frames: 0 } : removeOutliers();
  smooth();
  chooseSide();
  buildBase();
  finish(`Fertig: ${n} Bilder in ${((performance.now() - t0) / 1000).toFixed(1)} s`
    + (direct < n ? ` (${n - direct} Bilder ohne Erkennung, dazwischen ergänzt)` : '')
    + ` · ${frames.filter((f) => f.lm).length} mit erkannter Person`
    + (fixed.frames ? ` · ${fixed.frames} Bilder mit Ausreißern (einzelne Punkte) automatisch korrigiert` : '')
    + '. Mit „Punkte bearbeiten“ kannst du falsche Punkte zurechtziehen.');
}

// Schnell: Video abspielen und jedes neue Bild direkt auswerten (kein langsames Springen von Bild zu Bild).
// Die Abspielgeschwindigkeit passt sich der Rechenzeit an; übersprungene Bilder werden später ergänzt.
function analyzePlayback(n, processFrame, t0) {
  return new Promise((resolve) => {
    let last = -1, avg = 0, done = false, count = 0;
    const end = () => { if (done) return; done = true; video.pause(); video.playbackRate = 1; resolve(); };
    const cb = (now, meta) => {
      if (done) return;
      const t = meta.mediaTime;
      const i = Math.round((t - trimA) * rate - 0.25);
      if (i >= n || t >= trimB) return end();
      if (i > last && i >= 0) {
        const a = performance.now();
        wctx.drawImage(video, 0, 0, work.width, work.height);
        processFrame(i, t);
        const dt = performance.now() - a;
        avg = count++ ? avg * 0.85 + dt * 0.15 : dt;
        if (count % 5 === 0) video.playbackRate = Math.max(0.1, Math.min(2, 0.85 * (1000 / rate) / avg));
        last = i;
        progress(i, n, t0, 'Analysiere', i);
      }
      video.requestVideoFrameCallback(cb);
    };
    video.addEventListener('ended', end, { once: true });
    // Erstes Bild vorab auswerten: der erste Aufruf ist langsam (Modell wird initialisiert)
    seekTo(frameTime(0)).then(() => {
      wctx.drawImage(video, 0, 0, work.width, work.height);
      const a = performance.now(); processFrame(0, frameTime(0)); processFrame.first = performance.now() - a;
      last = 0;
      video.playbackRate = 0.25;
      video.requestVideoFrameCallback(cb);
      video.play().catch(end);
    });
  });
}

// Stangenpunkt für nachgeholte Bilder zwischen den Nachbarn ergänzen (Tracking läuft nur beim Abspielen)
function interpBar(n) {
  for (let i = 0; i < n; i++) {
    if (!frames[i].refill || frames[i].bar) continue;
    let a = i - 1; while (a >= 0 && !(frames[a].bar && !frames[a].refill)) a--;
    let b = i + 1; while (b < n && !(frames[b].bar && !frames[b].refill)) b++;
    if (a >= 0 && b < n) { const u = (i - a) / (b - a), A = frames[a].bar, B = frames[b].bar; frames[i].bar = { x: A.x + (B.x - A.x) * u, y: A.y + (B.y - A.y) * u }; }
  }
}

// Fehlende Bilder (beim schnellen Abspielen übersprungen) linear zwischen den Nachbarn ergänzen
function fillGaps(n) {
  const have = [];
  for (let i = 0; i < n; i++) if (frames[i]) have.push(i);
  if (!have.length) { for (let i = 0; i < n; i++) frames[i] = { t: frameTime(i), lm: null, bar: null, base: null }; return 0; }
  const lerpPts = (A, B, u) => (A && B ? A.map((p, j) => [p[0] + (B[j][0] - p[0]) * u, p[1] + (B[j][1] - p[1]) * u, Math.min(p[2], B[j][2])]) : null);
  const lerpBar = (A, B, u) => (A && B ? { x: A.x + (B.x - A.x) * u, y: A.y + (B.y - A.y) * u } : null);
  for (let i = 0; i < n; i++) {
    if (frames[i]) continue;
    const a = have.filter((k) => k < i).pop(), b = have.find((k) => k > i);
    const A = a != null ? frames[a] : null, B = b != null ? frames[b] : null;
    let lm = null, bar = null;
    if (A && B) { const u = (i - a) / (b - a); lm = lerpPts(A.lm, B.lm, u); bar = lerpBar(A.bar, B.bar, u); }
    else { const C = A || B; lm = C.lm; bar = C.bar; }
    frames[i] = { t: frameTime(i), lm, bar, base: null, direct: false };
  }
  return have.length;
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
// Ausreißer-Korrektur: Wenn ein Gelenk z. B. hinter Safety Bars kurz „springt“, wird es erkannt und aus den
// guten Nachbarbildern per lokaler Regression (Gerade bzw. Parabel über die Zeit) neu geschätzt.
// Erkennung je Punkt: Abstand zum Median der umliegenden Bilder (Hampel-Filter) und Sprung der Segmentlänge.
const OUT_JOINTS = [11, 12, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32]; // Schultern, Hüften, Knie, Sprunggelenke, Fersen, Zehen
const SEGMENTS = [[23, 25], [25, 27], [24, 26], [26, 28], [11, 23], [12, 24], [27, 29], [27, 31], [28, 30], [28, 32]];
function removeOutliers() {
  const n = frames.length;
  if (n < 7) return { points: 0, frames: 0 };
  const P = (i, j) => (frames[i].lm ? { x: frames[i].lm[j][0] * vw, y: frames[i].lm[j][1] * vh, v: frames[i].lm[j][2] } : null);
  const med = (a) => { const b = a.slice().sort((x, y) => x - y); return b[Math.floor(b.length / 2)]; };
  const legs = [];
  for (let i = 0; i < n; i++) { const h = P(i, 23), k = P(i, 25), a = P(i, 27); if (h && k && a) legs.push(Math.hypot(h.x - k.x, h.y - k.y) + Math.hypot(k.x - a.x, k.y - a.y)); }
  if (!legs.length) return { points: 0, frames: 0 };
  const leg = med(legs);
  const W = Math.max(3, Math.round(rate * 0.2));             // Fenster ±0,2 s
  const bad = new Set();                                       // "i:j"
  const devAt = {};
  for (const j of OUT_JOINTS) {
    for (let i = 0; i < n; i++) {
      const p = P(i, j); if (!p) continue;
      const xs = [], ys = [];
      for (let k = Math.max(0, i - W); k <= Math.min(n - 1, i + W); k++) { if (k === i) continue; const q = P(k, j); if (q) { xs.push(q.x); ys.push(q.y); } }
      if (xs.length < 3) continue;
      const d = Math.hypot(p.x - med(xs), p.y - med(ys));
      devAt[i + ':' + j] = d;
      // > 12 % der Beinlänge vom lokalen Median, bei schlechter Sichtbarkeit schon ab 8 %
      if (d > leg * (p.v < 0.5 ? 0.08 : 0.12)) bad.add(i + ':' + j);
    }
  }
  // Segmentlängen: Sprung > 25 % gegenüber dem Median des Segments → Endpunkt mit der größeren Abweichung
  for (const [a, b] of SEGMENTS) {
    const L = [];
    for (let i = 0; i < n; i++) { const p = P(i, a), q = P(i, b); L[i] = p && q ? Math.hypot(p.x - q.x, p.y - q.y) : null; }
    const m = med(L.filter((x) => x != null)); if (!m) continue;
    for (let i = 0; i < n; i++) {
      if (L[i] == null || Math.abs(L[i] - m) <= 0.25 * m) continue;
      // Nur werten, wenn sich die Länge sprunghaft ändert (nicht durch langsame Drehung)
      const nb = [L[i - 2], L[i - 1], L[i + 1], L[i + 2]].filter((x) => x != null);
      if (nb.length && Math.abs(L[i] - med(nb)) <= 0.2 * m) continue;
      const da = devAt[i + ':' + a] || 0, db = devAt[i + ':' + b] || 0;
      bad.add(i + ':' + (da >= db ? a : b));
    }
  }
  if (!bad.size) return { points: 0, frames: 0 };
  // Füllen: je Punkt zusammenhängende Lücken bis 0,6 s per Regression über bis zu 6 gute Bilder je Seite
  const maxGap = Math.round(rate * 0.6);
  const touched = new Set();
  let points = 0;
  for (const j of OUT_JOINTS) {
    const isBad = (i) => bad.has(i + ':' + j) || !frames[i].lm;
    for (let i = 0; i < n; i++) {
      if (!bad.has(i + ':' + j)) continue;
      let e = i; while (e + 1 < n && isBad(e + 1)) e++;
      if (e - i + 1 <= maxGap) {
        const good = [];
        for (let k = i - 1; k >= 0 && good.filter((g) => g < i).length < 6; k--) if (!isBad(k)) good.push(k);
        for (let k = e + 1; k < n && good.filter((g) => g > e).length < 6; k++) if (!isBad(k)) good.push(k);
        if (good.length >= 2) {
          const fitX = fitPoly(good.map((k) => [frames[k].t, frames[k].lm[j][0]])), fitY = fitPoly(good.map((k) => [frames[k].t, frames[k].lm[j][1]]));
          for (let k = i; k <= e; k++) if (frames[k].lm) {
            frames[k].lm[j] = [fitX(frames[k].t), fitY(frames[k].t), Math.min(frames[k].lm[j][2], 0.5)];
            frames[k].fixed = true; touched.add(k); points++;
          }
        }
      }
      i = e;
    }
  }
  return { points, frames: touched.size };
}
// Kleinste Quadrate: Parabel ab 5 Punkten, sonst Gerade
function fitPoly(pts) {
  const t0 = pts.reduce((a, p) => a + p[0], 0) / pts.length;
  const q = pts.map(([t, v]) => [t - t0, v]);
  const deg = q.length >= 5 ? 2 : 1;
  const m = deg + 1, A = Array.from({ length: m }, () => new Array(m + 1).fill(0));
  for (const [t, v] of q) {
    const pw = [1, t, t * t];
    for (let r = 0; r < m; r++) { for (let c = 0; c < m; c++) A[r][c] += pw[r] * pw[c]; A[r][m] += pw[r] * v; }
  }
  for (let c = 0; c < m; c++) {               // Gauß-Elimination
    let piv = c; for (let r = c + 1; r < m; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
    [A[c], A[piv]] = [A[piv], A[c]];
    if (Math.abs(A[c][c]) < 1e-12) return (t) => q.reduce((a, p) => a + p[1], 0) / q.length;
    for (let r = 0; r < m; r++) if (r !== c) { const f = A[r][c] / A[c][c]; for (let k = c; k <= m; k++) A[r][k] -= f * A[c][k]; }
  }
  const co = A.map((row, r) => row[m] / row[r]);
  return (t) => { const x = t - t0; return co[0] + co[1] * x + (deg === 2 ? co[2] * x * x : 0); };
}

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
  if (mode === 'mobility') { side = $('ktwLeg').value; return; }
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

const phaseTxt = (m) => (m.air == null ? '–' : m.air ? 'Flug' : 'Boden');
function panelRows() {
  if (mode === 'mobility') return [['Schienbeinwinkel', (m) => deg(m.shank)], ['Kniewinkel', (m) => deg(m.knee)],
    ['Ferse', (m) => (m.heelLift == null ? '–' : m.heelLift < 0.04 ? 'am Boden' : 'abgehoben')]];
  if (mode === 'jump') return frontal() ? [
    ['Knie links', (m) => valgTxt(m.valgL)], ['Knie rechts', (m) => valgTxt(m.valgR)],
    ['Beckenneigung', (m) => sidedTilt(m.pelvis)], ['Phase', phaseTxt],
  ] : [['Kniewinkel', (m) => deg(m.knee)], ['Hüftwinkel', (m) => deg(m.hip)], ['Rumpfneigung', (m) => deg(m.trunk)], ['Phase', phaseTxt]];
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
  reps = []; gait = { text: '' };
  if (mode === 'gait') return findSteps();
  if (mode === 'jump') return findJumps();
  if (mode === 'mobility') return findKneeToWall();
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
  const vel = frontal() ? null : barVelocity();
  const ref = REF[variant()];
  if (vel && vel.reps.some(Boolean)) {
    const ok = vel.reps.filter(Boolean), best = Math.max(...ok.map((v) => v.mcv)), lastV = ok[ok.length - 1].mcv;
    const p = document.createElement('p'); p.className = 'summary';
    p.textContent = `Stangengeschwindigkeit (konzentrisch): beste ${best.toFixed(2)} m/s · letzte ${lastV.toFixed(2)} m/s`
      + (ok.length > 1 ? ` · Geschwindigkeitsverlust ${((1 - lastV / best) * 100).toFixed(0)} %` : '')
      + (vel.scaleNote ? ` · ${vel.scaleNote}` : '');
    box.appendChild(p);
  } else if (vel && vel.missing) {
    const p = document.createElement('p'); p.className = 'summary'; p.textContent = vel.missing; box.appendChild(p);
  }
  reps.forEach((r, k) => {
    const m = metrics[r.bottom], span = metrics.slice(r.start, r.end + 1).filter(Boolean);
    const maxAbs = (key) => span.reduce((a, x) => (Math.abs(x[key]) > Math.abs(a) ? x[key] : a), 0);
    const maxPos = (key) => Math.max(0, ...span.map((x) => x[key]));
    let txt;
    if (frontal()) {
      txt = `Tiefe ${(m.drop * 100).toFixed(0)} % · Becken max. ${sidedTilt(maxAbs('pelvis'))} · Hüfte max. ${shiftTxt(maxAbs('shift'))}`
        + ` · Knie innen max. L ${maxPos('valgL').toFixed(0)}° / R ${maxPos('valgR').toFixed(0)}°`;
      const vk = Math.max(maxPos('valgL'), maxPos('valgR')), hs = Math.abs(maxAbs('shift'));
      txt += ` · Richtwerte: Knie innen ≤ 5° ${vk <= 5 ? '✓' : '✗'}, Hüftverschiebung ≤ 10 % ${hs <= 10 ? '✓' : '✗'}`;
    } else {
      const offs = span.filter((x) => x.barOffset != null).map((x) => x.barOffset);
      txt = (mode === 'deadlift' ? 'Start: ' : '') + `Knie ${m.knee.toFixed(0)}° · Hüfte ${m.hip.toFixed(0)}° · Rumpf ${m.trunk.toFixed(0)}°`
        + (mode === 'squat' ? ` · ${depthTxt(m.depth)}` : '')
        + (offs.length ? ` · Stange max. ${fmtBar(Math.max(...offs.map(Math.abs)), false)} vom Mittelfuß` : '');
      const v = vel && vel.reps[k];
      if (v) txt += ` · ${v.mcv.toFixed(2)} m/s (Spitze ${v.peak.toFixed(2)}) · ${v.rom.toFixed(0)} cm Weg · hoch ${v.conc.toFixed(1)} s`
        + (v.ecc != null ? ` / runter ${v.ecc.toFixed(1)} s` : '');
      if (ref) {
        const chk = [];
        chk.push(`Rumpf ${ref.trunk[0]}–${ref.trunk[1]}° ${m.trunk >= ref.trunk[0] - 0.5 && m.trunk <= ref.trunk[1] + 0.5 ? '✓' : '✗'}`);
        if (ref.depth) chk.push(`Tiefe ${m.depth >= -0.05 ? '✓' : '✗'}`);
        if (ref.bar && offs.length) chk.push(`Stange ≤ ${ref.bar} % US vom Mittelfuß ${Math.max(...offs.map(Math.abs)) <= ref.bar ? '✓' : '✗'}`);
        txt += ` · Richtwerte: ${chk.join(', ')}`;
      }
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
  // Ausreißer entfernen: Schritte < 0,3 s auseinander oder zweimal derselbe Fuß → den deutlicheren behalten
  const mag = (i) => Math.abs(metrics[i].ankDiff), sideOf = (i) => Math.sign(metrics[i].ankDiff);
  for (let changed = true; changed;) {
    changed = false;
    for (let k = 1; k < ev.length; k++) {
      if (frames[ev[k]].t - frames[ev[k - 1]].t < 0.3 || sideOf(ev[k]) === sideOf(ev[k - 1])) {
        ev.splice(mag(ev[k]) >= mag(ev[k - 1]) ? k - 1 : k, 1); changed = true; break;
      }
    }
  }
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
  gait = gaitTiming(ev);
  box.innerHTML = '';
  const sum = document.createElement('p');
  sum.className = 'summary';
  sum.textContent = `${ev.length} Schritte · Kadenz ${cad} · Spurbreite Ø ${avg('width').toFixed(0)} % Hüftbreite · `
    + `Becken max. links tiefer ${maxDir('pelvis', 1).toFixed(0)}° / rechts tiefer ${maxDir('pelvis', -1).toFixed(0)}° · `
    + `Rumpf max. links ${maxDir('trunk', 1).toFixed(0)}° / rechts ${maxDir('trunk', -1).toFixed(0)}° · `
    + `Knie innen (Standphase) max. L ${kneeMax(true).toFixed(0)}° / R ${kneeMax(false).toFixed(0)}°`;
  box.appendChild(sum);
  if (gait.text) { const g = document.createElement('p'); g.className = 'summary'; g.textContent = gait.text; box.appendChild(g); }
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

// Schrittzeiten links/rechts, Symmetrie, auf dem Laufband auch Schrittlänge.
// Schrittzeit eines Beins = Zeit vom Aufsetzen des anderen Fußes bis zum Aufsetzen dieses Fußes.
let gait = { text: '' };
function gaitTiming(ev) {
  const st = { L: [], R: [] };
  for (let k = 1; k < ev.length; k++) {
    const side = leadLeft(metrics[ev[k]].ankDiff) ? 'L' : 'R';
    st[side].push(frames[ev[k]].t - frames[ev[k - 1]].t);
  }
  const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  const L = mean(st.L), Rt = mean(st.R);
  const out = { stepL: L, stepR: Rt, nL: st.L.length, nR: st.R.length, si: null, belt: null, lenL: null, lenR: null, text: '' };
  if (L == null || Rt == null) { out.text = 'Für Schrittzeiten links/rechts braucht es mindestens 3 erkannte Schritte.'; return out; }
  out.si = Math.abs(L - Rt) / ((L + Rt) / 2) * 100;
  out.text = `Schrittzeit L ${L.toFixed(2)} s / R ${Rt.toFixed(2)} s · Doppelschritt ${(L + Rt).toFixed(2)} s · Symmetrie-Abweichung ${out.si.toFixed(0)} %`;
  const kmh = parseFloat(String($('belt').value).replace(',', '.'));
  if (kmh > 0) {
    const v = kmh / 3.6;
    out.belt = kmh; out.lenL = v * L; out.lenR = v * Rt;
    out.text += ` · Schrittlänge (berechnet aus ${kmh} km/h × Schrittzeit) L ${(out.lenL * 100).toFixed(0)} cm / R ${(out.lenR * 100).toFixed(0)} cm`;
  }
  return out;
}

// ---------- Maßstab und Stangengeschwindigkeit ----------
// Maßstab aus der Körpergröße: Unterschenkel (Knie–Sprunggelenk) ≈ 24,6 % der Körpergröße (anthropometrische Mittelwerte).
function pxPerMeter() {
  const H = parseFloat(String($('height').value).replace(',', '.'));
  if (!(H > 100 && H < 230)) return null;
  const sh = frames.map((_, i) => { const k = px(pos(i, 'knee')), a = px(pos(i, 'ank')); return k && a ? Math.hypot(k.x - a.x, k.y - a.y) : null; });
  const med = pct(sh, 0.5);
  return med ? med / (0.246 * H / 100) : null;
}
function barVelocity() {
  if (!barKeys().length) return null;
  const ppm = pxPerMeter();
  if (!ppm) return { reps: [], missing: 'Für die Stangengeschwindigkeit unter „Einstellungen“ die Körpergröße eintragen.' };
  const n = frames.length, y = frames.map((_, i) => { const b = px(pos(i, 'bar')); return b ? b.y : null; });
  if (y.filter((v) => v != null).length < n * 0.5) return { reps: [], missing: 'Stangenpunkt fehlt: vor der Analyse auf die Mitte des Stangenendes tippen.' };
  // Geglättete Geschwindigkeit (nach oben positiv) in m/s
  const v = y.map((_, i) => {
    const a = Math.max(0, i - 2), b = Math.min(n - 1, i + 2);
    if (y[a] == null || y[b] == null) return null;
    return (y[a] - y[b]) / ppm / (frames[b].t - frames[a].t);
  });
  const out = reps.map((r) => {
    if (y[r.bottom] == null) return null;
    const lim = Math.min(n - 1, r.end + Math.round(rate));
    let top = r.bottom;
    for (let i = r.bottom; i <= lim; i++) if (y[i] != null && y[i] < y[top]) top = i;
    const rom = (y[r.bottom] - y[top]) / ppm;
    if (rom < 0.1) return null;
    // Ende der konzentrischen Phase: 98 % des Weges erreicht
    let end = top;
    for (let i = r.bottom; i <= top; i++) if (y[i] != null && (y[r.bottom] - y[i]) / ppm >= 0.98 * rom) { end = i; break; }
    // Beginn: Stange bewegt sich nach dem tiefsten Punkt sichtbar nach oben
    let beg = r.bottom;
    for (let i = r.bottom; i < end; i++) if (v[i] != null && v[i] > 0.05) { beg = Math.max(r.bottom, i - 1); break; }
    const conc = frames[end].t - frames[beg].t;
    if (conc <= 0) return null;
    const vs = v.slice(beg, end + 1).filter((x) => x != null);
    // Exzentrisch (nur Kniebeuge): vom Start der Wiederholung bis zum tiefsten Punkt
    let ecc = null;
    if (mode === 'squat') { let st = r.start; for (let i = r.start; i >= Math.max(0, r.start - 2 * rate); i--) { if (y[i] != null && v[i] != null && v[i] > -0.05) { st = i; break; } } ecc = frames[r.bottom].t - frames[st].t; }
    return { mcv: (y[beg] - y[end]) / ppm / conc, peak: Math.max(...vs), rom: rom * 100, conc, ecc };
  });
  return { reps: out, scaleNote: 'Maßstab aus Körpergröße geschätzt' };
}

// ---------- Knie-zur-Wand-Test (Sprunggelenk-Beweglichkeit) ----------
// Schienbeinwinkel gegen die Senkrechte, während die Ferse am Boden bleibt. Ergebnis je Bein wird für den Seitenvergleich gemerkt.
const ktwResult = { left: null, right: null };
function findKneeToWall() {
  const box = $('reps'), n = frames.length;
  const heelY = frames.map((_, i) => { const h = px(pos(i, 'heel')); return h ? h.y : null; });
  const ground = pct(heelY, 0.9);
  const shankPx = pct(frames.map((_, i) => { const k = px(pos(i, 'knee')), a = px(pos(i, 'ank')); return k && a ? Math.hypot(k.x - a.x, k.y - a.y) : null; }), 0.5) || 1;
  let best = -1, bestLift = -1;
  metrics.forEach((m, i) => {
    if (!m) return;
    m.heelLift = ground != null && heelY[i] != null ? Math.max(0, (ground - heelY[i]) / shankPx) : null;
    const down = m.heelLift == null || m.heelLift < 0.04;
    if (down && (best < 0 || m.shank > metrics[best].shank)) best = i;
    if (!down && (bestLift < 0 || m.shank > metrics[bestLift].shank)) bestLift = i;
  });
  if (best < 0) { box.textContent = frames.length ? 'Kein auswertbares Bild gefunden.' : 'Noch keine Analyse.'; return; }
  const m = metrics[best];
  const ppm = pxPerMeter();
  const toe = px(pos(best, 'toe')), knee = px(pos(best, 'knee'));
  // Abstand Zehenspitze–Wand ≈ waagerechter Abstand Zehen → Knievorderseite (Kniegelenk + ca. 5 cm)
  const dist = ppm && toe && knee ? Math.max(0, (Math.abs(knee.x - toe.x) / ppm + (Math.sign(knee.x - toe.x) === m.facing ? 0.05 : -0.05)) * 100) : null;
  ktwResult[side] = { angle: m.shank, dist, t: frames[best].t };
  reps = [{ start: best, end: best, bottom: best }];
  const verdict = (a) => (a >= 38 ? 'normal' : a >= 30 ? 'leicht eingeschränkt' : 'eingeschränkt');
  box.innerHTML = '';
  const p = document.createElement('p'); p.className = 'summary';
  p.textContent = `${side === 'left' ? 'Links' : 'Rechts'}: Schienbeinwinkel max. ${m.shank.toFixed(0)}° (${verdict(m.shank)})`
    + (dist != null ? ` · Abstand Zehen–Wand ca. ${dist.toFixed(0)} cm (geschätzt)` : '')
    + (bestLift >= 0 && metrics[bestLift].shank > m.shank + 2 ? ` · mit abgehobener Ferse wären es ${metrics[bestLift].shank.toFixed(0)}°, zählt nicht` : '');
  box.appendChild(p);
  const L = ktwResult.left, Rr = ktwResult.right;
  if (L && Rr) {
    const q = document.createElement('p'); q.className = 'summary';
    q.textContent = `Seitenvergleich: links ${L.angle.toFixed(0)}° / rechts ${Rr.angle.toFixed(0)}° · Unterschied ${Math.abs(L.angle - Rr.angle).toFixed(0)}°`
      + (L.dist != null && Rr.dist != null ? ` (${Math.abs(L.dist - Rr.dist).toFixed(0)} cm)` : '') + (Math.abs(L.angle - Rr.angle) > 5 ? ' · auffällig (> 5°)' : ' · symmetrisch');
    box.appendChild(q);
  } else {
    const q = document.createElement('p'); q.className = 'legend';
    q.textContent = `Für den Seitenvergleich anschließend das ${side === 'left' ? 'rechte' : 'linke'} Bein filmen, unter „Einstellungen“ das Bein umstellen und analysieren. Das Ergebnis dieses Beins bleibt gespeichert.`;
    box.appendChild(q);
  }
  const d = document.createElement('div'); d.textContent = `Bestes Bild @ ${frames[best].t.toFixed(2)} s · Ferse am Boden`;
  d.addEventListener('click', async () => { video.pause(); await seekTo(frames[best].t); render(); });
  box.appendChild(d);
}

// ---------- Sprünge ----------
// Boden = tiefster Fußpunkt im Clip (Kamera muss fest stehen). In der Luft = tiefster Fuß deutlich über dem Boden.
// Zeiten werden zwischen den Bildern interpoliert und mit der Fußgeschwindigkeit auf den Bodenkontakt zurückgerechnet.
const G = 9.81;
function footY(i) {
  const f = frames[i];
  if (f.lm) { const y = (k) => f.lm[k][1] * vh; return { L: Math.max(y(29), y(31)), R: Math.max(y(30), y(32)) }; }
  const p = (k) => { const q = pos(i, k); return q ? q.y * vh : null; };
  if (frontal()) return { L: p('toeL'), R: p('toeR') };
  const v = Math.max(p('heel') ?? -1, p('toe') ?? -1); return { L: v, R: v };
}
const pct = (a, q) => { const v = a.filter((x) => x != null && Number.isFinite(x)).sort((x, y) => x - y); return v.length ? v[Math.min(v.length - 1, Math.floor(q * v.length))] : null; };
function findJumps() {
  const box = $('reps'), n = frames.length;
  if (!n) return;
  if (frontal() && !plausible) { box.textContent = 'Das Video sieht nicht nach Front- oder Rückansicht aus. Bitte Ansicht prüfen.'; return; }
  const slow = +$('slow').value || 1;
  const real = (i) => frames[i].t / slow;                // echte Sekunden
  const fy = frames.map((_, i) => footY(i));
  const low = fy.map((f) => (f.L == null || f.R == null ? null : Math.max(f.L, f.R)));
  const legs = frames.map((f) => (f.lm ? (Math.hypot(f.lm[23][0] * vw - f.lm[27][0] * vw, f.lm[23][1] * vh - f.lm[27][1] * vh)
    + Math.hypot(f.lm[24][0] * vw - f.lm[28][0] * vw, f.lm[24][1] * vh - f.lm[28][1] * vh)) / 2 : null));
  const leg = pct(legs, 0.5) || vh * 0.4;
  const ground = pct(low, 0.98);
  if (ground == null) { box.textContent = 'Füße nicht erkannt.'; return; }
  const thr = 0.035 * leg;
  const air = low.map((y) => y != null && y < ground - thr);
  metrics.forEach((m, i) => { if (m) m.air = air[i]; });
  // Übergang mit Interpolation + Rückrechnung auf Bodenkontakt (Fuß braucht thr/v, um die Schwelle zu erreichen)
  const cross = (a, b, ys) => {
    const ya = ys[a], yb = ys[b], lv = ground - thr;
    const u = Math.abs(yb - ya) > 1e-6 ? Math.min(1, Math.max(0, (ya - lv) / (ya - yb))) : 0.5;
    const dt = real(b) - real(a), t = real(a) + u * dt;
    const v = Math.abs(yb - ya) / (dt || 1);
    return { t, comp: Math.min(dt, v > 0 ? thr / v : dt) };
  };
  const segs = []; // Luft-Abschnitte [start, end] (Bildindizes)
  for (let i = 0; i < n; i++) if (air[i]) { let j = i; while (j + 1 < n && air[j + 1]) j++; segs.push([i, j]); i = j; }
  const jumps = [];
  segs.forEach(([a, b], k) => {
    if (a === 0 || b === n - 1) return;                   // angeschnitten
    const off = cross(a - 1, a, low), on = cross(b, b + 1, low);
    const takeoff = off.t - off.comp, landing = on.t + on.comp, flight = landing - takeoff;
    if (flight < 0.08 || flight > 1.0) return;            // kein Sprung (z. B. Stehen auf der Box)
    // Absprungbein(e): welche Füße kurz vor dem Abheben am Boden waren
    const pre = Math.max(0, a - Math.max(1, Math.round(0.05 * slow * rate)));
    const onL = fy[pre].L > ground - thr * 1.5, onR = fy[pre].R > ground - thr * 1.5;
    const legSide = onL && onR ? 'beide' : onL ? 'links' : onR ? 'rechts' : 'beide';
    // Kontaktzeit: wenn davor ein Luft-Abschnitt endete (Drop von der Box oder vorheriger Sprung) und < 1 s
    let contact = null;
    if (k > 0) {
      const [pa, pb] = segs[k - 1];
      if (pb < n - 1) { const prevOn = cross(pb, pb + 1, low); const c = takeoff - (prevOn.t + prevOn.comp); if (c > 0.05 && c < 1.0) contact = c; }
    }
    const h = G * flight * flight / 8;
    const win = (from, sec) => { const out = []; const fr = Math.round(sec * slow * rate); for (let i = Math.max(0, from); i <= Math.min(n - 1, from + fr); i++) if (metrics[i]) out.push(i); return out; };
    const landWin = win(b + 1, 0.4), prepWin = win(a - Math.round(0.6 * slow * rate), 0.6).filter((i) => i < a);
    const j = { a, b, takeoff, landing, flight, h, contact, rsi: contact ? h / contact : null, legSide };
    if (frontal()) {
      const mx = (idx, key) => (idx.length ? Math.max(...idx.map((i) => metrics[i][key])) : null);
      j.valgLandL = mx(landWin, 'valgL'); j.valgLandR = mx(landWin, 'valgR');
      j.valgPrepL = mx(prepWin, 'valgL'); j.valgPrepR = mx(prepWin, 'valgR');
      // welcher Fuß setzt zuerst auf (nur beidbeinig)
      if (legSide === 'beide') {
        const ys = (side) => fy.map((f) => f[side]);
        const firstGround = (side) => { const y = ys(side); for (let i = b; i < Math.min(n - 1, b + 3 * slow * rate); i++) if (y[i] < ground - thr && y[i + 1] >= ground - thr) { const c = cross(i, i + 1, y); return c.t + c.comp; } return null; };
        const tl = firstGround('L'), tr = firstGround('R');
        if (tl != null && tr != null) j.landDiff = (tl - tr) * 1000; // ms, + = rechts zuerst
      }
      j.bottom = landWin.length ? landWin.reduce((best, i) => (Math.max(metrics[i].valgL, metrics[i].valgR) > Math.max(metrics[best].valgL, metrics[best].valgR) ? i : best), landWin[0]) : b + 1;
    } else {
      const mn = (idx) => (idx.length ? idx.reduce((best, i) => (metrics[i].knee < metrics[best].knee ? i : best), idx[0]) : null);
      const li = mn(landWin), pi = mn(prepWin);
      j.kneeLand = li != null ? metrics[li].knee : null; j.kneePrep = pi != null ? metrics[pi].knee : null;
      j.hipLand = li != null ? metrics[li].hip : null;
      j.bottom = li ?? b + 1;
    }
    jumps.push(j);
  });
  reps = jumps.map((j) => ({ start: j.a, end: j.b, bottom: Math.min(n - 1, j.bottom) }));
  if (!jumps.length) { box.textContent = 'Kein Sprung erkannt. Stehen Kamera und Füße die ganze Zeit ruhig im Bild?'; return; }
  box.innerHTML = '';
  const cm = (h) => `${(h * 100).toFixed(1)} cm`, ms = (t) => `${(t * 1000).toFixed(0)} ms`, f0 = (v) => (v == null ? '–' : `${v.toFixed(0)}°`);
  const best = jumps.reduce((a, j) => (j.h > a.h ? j : a), jumps[0]);
  let sum = `${jumps.length} Sprung${jumps.length > 1 ? 'e' : ''} · beste Höhe ${cm(best.h)} (Flugzeit ${ms(best.flight)})`;
  const ct = jumps.filter((j) => j.contact);
  if (ct.length) sum += ` · Kontaktzeit Ø ${ms(ct.reduce((a, j) => a + j.contact, 0) / ct.length)} · RSI max. ${Math.max(...ct.map((j) => j.rsi)).toFixed(2)}`;
  // Asymmetrie einbeinig: Höhe links vs. rechts
  const sideJ = (s) => jumps.filter((j) => j.legSide === s);
  const avgH = (a) => a.reduce((x, j) => x + j.h, 0) / a.length;
  let asym = '';
  if (sideJ('links').length && sideJ('rechts').length) {
    const hl = avgH(sideJ('links')), hr = avgH(sideJ('rechts'));
    asym = `Einbeinig: links Ø ${cm(hl)}, rechts Ø ${cm(hr)} · LSI ${(Math.min(hl, hr) / Math.max(hl, hr) * 100).toFixed(0)} %`;
    const cl = sideJ('links').filter((j) => j.contact), cr = sideJ('rechts').filter((j) => j.contact);
    if (cl.length && cr.length) asym += ` · Kontaktzeit L ${ms(cl.reduce((a, j) => a + j.contact, 0) / cl.length)} / R ${ms(cr.reduce((a, j) => a + j.contact, 0) / cr.length)}`;
  } else if (frontal()) {
    const two = jumps.filter((j) => j.valgLandL != null);
    if (two.length) {
      const l = Math.max(...two.map((j) => j.valgLandL)), r = Math.max(...two.map((j) => j.valgLandR));
      asym = `Landung: Knie nach innen max. L ${Math.max(0, l).toFixed(0)}° / R ${Math.max(0, r).toFixed(0)}° · Unterschied ${Math.abs(l - r).toFixed(0)}°`;
      const ld = two.filter((j) => j.landDiff != null);
      if (ld.length) { const d = ld.reduce((a, j) => a + j.landDiff, 0) / ld.length; asym += Math.abs(d) < 10 ? ' · Füße landen gleichzeitig' : ` · ${d > 0 ? 'rechter' : 'linker'} Fuß landet Ø ${Math.abs(d).toFixed(0)} ms früher`; }
    }
  }
  if (slow === 1 && rate * 1 < 60) sum += ' · Hinweis: Für genaue Höhen Zeitlupe filmen';
  for (const t of [sum, asym].filter(Boolean)) { const p = document.createElement('p'); p.className = 'summary'; p.textContent = t; box.appendChild(p); }
  jumps.forEach((j, k) => {
    let txt = `#${k + 1} @ ${frames[j.a].t.toFixed(2)} s · ${j.legSide === 'beide' ? 'beidbeinig' : 'einbeinig ' + j.legSide} · Höhe ${cm(j.h)} · Flug ${ms(j.flight)}`
      + (j.contact ? ` · Kontakt ${ms(j.contact)} · RSI ${j.rsi.toFixed(2)}` : '');
    if (frontal()) txt += ` · Landung Knie innen L ${f0(Math.max(0, j.valgLandL ?? 0))} / R ${f0(Math.max(0, j.valgLandR ?? 0))}`
      + (j.landDiff != null && Math.abs(j.landDiff) >= 10 ? ` · ${j.landDiff > 0 ? 'rechts' : 'links'} ${Math.abs(j.landDiff).toFixed(0)} ms früher` : '');
    else txt += ` · Knie beim Ausholen ${f0(j.kneePrep)}, nach Landung ${f0(j.kneeLand)}`;
    const d = document.createElement('div'); d.textContent = txt;
    d.addEventListener('click', async () => { video.pause(); await seekTo(frames[Math.min(n - 1, j.bottom)].t); render(); });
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
  const has = metrics.some(Boolean), dpr = window.devicePixelRatio || 1;
  $('chartbox').hidden = !has;
  if (!has) return;
  const rr = chart.getBoundingClientRect();
  if (chart.width !== Math.round(rr.width * dpr)) { chart.width = Math.round(rr.width * dpr); chart.height = Math.round(rr.height * dpr); }
  const W = chart.width, H = chart.height;
  cctx.clearRect(0, 0, W, H);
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

// ---------- Bericht (zum Drucken bzw. als PDF teilen) ----------
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
$('report').addEventListener('click', makeReport);
async function makeReport() {
  if (!frames.length || analyzing || exporting) return;
  // Fenster sofort öffnen (sonst blockt Safari das Pop-up), Inhalt danach füllen
  const w = window.open('', '_blank');
  if (!w) { setStatus('Bitte Pop-ups für diese Seite erlauben, um den Bericht zu öffnen.'); return; }
  w.document.write('<p style="font-family:sans-serif">Bericht wird erstellt …</p>');
  video.pause(); setEdit(false);
  const back = video.currentTime;
  const snap = () => {
    const c = document.createElement('canvas'), k = Math.min(1, 520 / view.height);
    c.width = Math.round(view.width * k); c.height = Math.round(view.height * k);
    c.getContext('2d').drawImage(view, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.82);
  };
  const shots = [];
  for (const r of reps.slice(0, 8)) {
    await seekTo(frames[r.bottom].t); render();
    const vals = panelRows().map(([n, fn]) => [n, metrics[r.bottom] && plausible ? fn(metrics[r.bottom]) : '–']);
    shots.push({ t: frames[r.bottom].t, img: snap(), vals });
  }
  await seekTo(back); render();
  const chartImg = chart.toDataURL('image/png');
  const title = { squat: 'Kniebeuge', deadlift: 'Kreuzheben', gait: 'Ganganalyse', jump: 'Sprunganalyse', mobility: 'Knie-zur-Wand-Test' }[mode]
    + (VARIANTS[mode] ? ` – ${VARIANTS[mode].find(([v]) => v === variant())[1]}` : '');
  const viewName = { side: 'Seite', front: 'von vorn', back: 'von hinten' }[camView()];
  const who = $('patient').value.trim();
  const items = [...$('reps').children];
  const summary = items.filter((e) => e.tagName === 'P').map((e) => `<p class="sum">${esc(e.textContent)}</p>`).join('')
    || (items.length ? '' : `<p>${esc($('reps').textContent)}</p>`);
  const list = items.filter((e) => e.tagName === 'DIV').map((e) => `<li>${esc(e.textContent)}</li>`).join('');
  const label = mode === 'gait' ? 'Schritt' : mode === 'jump' ? 'Sprung' : mode === 'mobility' ? 'Messung' : 'Wiederholung';
  const html = `<!DOCTYPE html><html lang="de"><head><meta charset="utf-8"><title>${esc(title)} – Bericht</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${new URL('fonts/fonts.css', location.href).href}">
<style>
 body{font:14px/1.45 Lato,sans-serif;color:#1d1b19;margin:24px;}
 h1{font:400 20px Michroma,sans-serif;letter-spacing:.05em;text-transform:uppercase;margin:0 0 4px;}
 h2{font:400 13px Michroma,sans-serif;text-transform:uppercase;letter-spacing:.06em;color:#857545;margin:22px 0 8px;border-bottom:1px solid #e3dfd3;padding-bottom:4px;}
 .meta{color:#625c51;margin-bottom:8px}.sum{font-weight:700}
 .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:14px;}
 figure{margin:0;border:1px solid #e3dfd3;border-radius:10px;padding:8px;break-inside:avoid;}
 figure img{width:100%;border-radius:6px;display:block} figcaption{font-weight:700;margin:6px 0 4px}
 table{width:100%;border-collapse:collapse;font-size:12px} td{padding:2px 0;border-bottom:1px solid #f2f0ea} td:last-child{text-align:right;font-weight:700}
 .chart{width:100%;border-radius:8px;background:#1d1b19} .legend{color:#625c51;font-size:12px}
 .bar{display:flex;gap:10px;margin-bottom:16px} .bar button{font:700 14px Lato;border:1px solid #9f8f5b;background:#9f8f5b;color:#fff;border-radius:48px;padding:8px 18px}
 @media print{.bar{display:none} body{margin:10mm}}
</style></head><body>
<div class="bar"><button onclick="print()">Drucken / als PDF sichern</button></div>
<h1>${esc(title)}</h1>
<div class="meta">${esc(new Date().toLocaleString('de-DE'))} · Ansicht ${esc(viewName)}${who ? ' · ' + esc(who) : ''} · Video ${esc(fileName)} (${trimA.toFixed(1)}–${trimB.toFixed(1)} s)</div>
<h2>Ergebnis</h2>${summary}${list ? `<ol>${list}</ol>` : ''}
${shots.length ? `<h2>${mode === 'gait' ? 'Schritte' : mode === 'jump' ? 'Sprünge (Landung)' : 'Wiederholungen'} im Bild</h2><div class="grid">${shots.map((s, k) => `<figure><img src="${s.img}"><figcaption>${label} ${k + 1} · ${s.t.toFixed(2)} s</figcaption><table>${s.vals.map(([n, v]) => `<tr><td>${esc(n)}</td><td>${esc(v)}</td></tr>`).join('')}</table></figure>`).join('')}</div>` : ''}
<h2>Verlauf</h2><img class="chart" src="${chartImg}">
<h2>Erläuterung</h2><p class="legend">${$('legend').innerHTML}</p>
<p class="legend">Automatische 2D-Auswertung (MediaPipe) eines Prototyps. Werte sind Orientierungswerte und ersetzen keine Befundung.</p>
</body></html>`;
  w.document.open(); w.document.write(html); w.document.close();
}

// ---------- Direkt aufnehmen mit Hilfslinien ----------
let cam = null;
$('record').addEventListener('click', openCam);
async function openCam() {
  if (analyzing || exporting) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { setStatus('Kamera wird von diesem Browser nicht unterstützt.'); return; }
  // Neigungssensor (iOS fragt hier einmal nach Erlaubnis)
  try { if (window.DeviceMotionEvent && DeviceMotionEvent.requestPermission) await DeviceMotionEvent.requestPermission(); } catch (_) { /* ohne Wasserwaage */ }
  const ui = $('cam'); ui.hidden = false;
  cam = { facing: 'environment', rec: null, chunks: [], roll: null, raf: 0 };
  await startStream();
  window.addEventListener('devicemotion', onMotion);
  drawGuides();
}
async function startStream() {
  if (cam.stream) cam.stream.getTracks().forEach((t) => t.stop());
  try {
    cam.stream = await navigator.mediaDevices.getUserMedia({ audio: false,
      video: { facingMode: cam.facing, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 } } });
  } catch (err) { $('camInfo').textContent = 'Kamera nicht verfügbar: ' + err.message; return; }
  const v = $('camVideo'); v.srcObject = cam.stream; await v.play().catch(() => {});
  const st = cam.stream.getVideoTracks()[0].getSettings();
  $('camInfo').textContent = `${st.width || '?'}×${st.height || '?'} · ${Math.round(st.frameRate || 0) || '?'} Bilder/s`;
}
function onMotion(e) {
  const g = e.accelerationIncludingGravity; if (!g || g.x == null) return;
  const ang = (screen.orientation && screen.orientation.angle) || window.orientation || 0;
  let roll = Math.atan2(g.x, -g.y) * 180 / Math.PI + ang; // 0° = Gerät gerade
  roll = ((roll + 540) % 360) - 180;
  if (Math.abs(roll) > 90) roll = ((roll + 360) % 180) - (roll > 0 ? 180 : 0); // Querformat
  cam.roll = roll;
}
function drawGuides() {
  if (!cam) return;
  const c = $('camGuide'), v = $('camVideo'), r = v.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  const sr = c.parentElement.getBoundingClientRect();
  c.style.left = (r.left - sr.left) + 'px'; c.style.top = (r.top - sr.top) + 'px';
  if (c.width !== Math.round(r.width * dpr)) { c.width = Math.round(r.width * dpr); c.height = Math.round(r.height * dpr); c.style.width = r.width + 'px'; c.style.height = r.height + 'px'; }
  const x = c.getContext('2d'), W = c.width, H = c.height;
  x.clearRect(0, 0, W, H);
  const level = cam.roll != null && Math.abs(cam.roll) < 2;
  const col = cam.roll == null ? 'rgba(227,223,211,.85)' : level ? '#52b788' : '#ff6b6b';
  x.lineWidth = 2 * dpr; x.setLineDash([10 * dpr, 8 * dpr]); x.strokeStyle = 'rgba(227,223,211,.7)';
  x.beginPath(); x.moveTo(W / 2, 0); x.lineTo(W / 2, H); x.stroke();
  x.setLineDash([]); x.strokeStyle = col; x.lineWidth = 3 * dpr;
  x.beginPath(); x.moveTo(0, H / 2); x.lineTo(W, H / 2); x.stroke();
  x.font = `700 ${14 * dpr}px Lato, sans-serif`; x.fillStyle = col;
  x.fillText('Hüfthöhe: Kamera auf Höhe der Hüfte, Hüfte auf dieser Linie', 12 * dpr, H / 2 - 8 * dpr);
  x.strokeStyle = 'rgba(159,143,91,.9)'; x.lineWidth = 2 * dpr;
  if (mode === 'gait') {
    // Laufweg: zwei Linien, die zur Bildmitte zusammenlaufen
    x.beginPath(); x.moveTo(W * 0.2, H); x.lineTo(W * 0.46, H / 2); x.moveTo(W * 0.8, H); x.lineTo(W * 0.54, H / 2); x.stroke();
  } else {
    x.strokeRect(W * 0.25, H * 0.06, W * 0.5, H * 0.9); // ganzer Körper inkl. Füße und Stange im Rahmen
  }
  if (cam.roll != null) { x.fillStyle = col; x.fillText(`Neigung ${cam.roll.toFixed(1)}°${level ? ' ✓' : ''}`, 12 * dpr, 24 * dpr); }
  const tip = mode === 'jump'
    ? 'Stativ, Kamera auf Hüfthöhe, Füße und Boden immer im Bild. Für genaue Sprunghöhen besser mit der Kamera-App in Zeitlupe (120 Bilder/s) filmen.'
    : mode === 'gait'
    ? 'Kamera fest (Stativ). Person läuft mittig auf die Kamera zu oder von ihr weg, 8–10 m bzw. mind. 8 Schritte.'
    : camView() === 'side' ? 'Seitlich, Kamera 3–4 m entfernt, Körper und Füße komplett im Rahmen.' : 'Gerade von vorn/hinten, Körper und Füße komplett im Rahmen.';
  $('camTip').textContent = tip;
  cam.raf = requestAnimationFrame(drawGuides);
}
$('camFlip').addEventListener('click', async () => { cam.facing = cam.facing === 'environment' ? 'user' : 'environment'; await startStream(); });
$('camRec').addEventListener('click', () => {
  if (!cam || !cam.stream) return;
  if (cam.rec) { cam.rec.stop(); return; }
  const mime = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'].find((t) => MediaRecorder.isTypeSupported(t));
  cam.rec = new MediaRecorder(cam.stream, mime ? { mimeType: mime, videoBitsPerSecond: 12e6 } : undefined);
  cam.chunks = []; const started = performance.now();
  cam.rec.ondataavailable = (e) => { if (e.data && e.data.size) cam.chunks.push(e.data); };
  cam.rec.onstop = () => {
    const blob = new Blob(cam.chunks, { type: cam.rec.mimeType || mime || 'video/webm' });
    const name = `aufnahme_${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}`;
    closeCam();
    // Aufnahme kann über „Aufnahme speichern“ gesichert werden
    const save = $('saveRec'); save.href = URL.createObjectURL(blob);
    save.download = `${name}.${blob.type.includes('mp4') ? 'mp4' : 'webm'}`; save.hidden = false;
    loadVideo(blob, name);
  };
  cam.rec.start(500);
  $('camRec').textContent = '■ Stopp'; $('camRec').classList.add('rec');
  const tick = () => { if (cam && cam.rec && cam.rec.state === 'recording') { $('camInfo').textContent = `Aufnahme ${((performance.now() - started) / 1000).toFixed(1)} s`; setTimeout(tick, 200); } };
  tick();
});
$('camClose').addEventListener('click', () => { if (cam && cam.rec && cam.rec.state === 'recording') { cam.rec.onstop = null; cam.rec.stop(); } closeCam(); });
function closeCam() {
  if (!cam) return;
  cancelAnimationFrame(cam.raf);
  window.removeEventListener('devicemotion', onMotion);
  if (cam.stream) cam.stream.getTracks().forEach((t) => t.stop());
  $('camVideo').srcObject = null;
  $('cam').hidden = true; $('camRec').textContent = '● Aufnahme'; $('camRec').classList.remove('rec');
  cam = null;
}

// ---------- Hilfen ----------
const BUTTONS = ['analyze', 'manual', 'play', 'seek', 'file', 'prev', 'next', 'edit', 'trimIn', 'trimOut', 'trimReset', 'export', 'camView', 'exercise', 'report', 'record'];
function disableAll() { [...BUTTONS, 'csv', 'retrack', 'clearEdit'].forEach((id) => ($(id).disabled = true)); document.querySelectorAll('#tabs .tab').forEach((b) => (b.disabled = true)); }
function enable() {
  BUTTONS.forEach((id) => ($(id).disabled = false));
  document.querySelectorAll('#tabs .tab').forEach((b) => (b.disabled = false));
  $('edit').disabled = !frames.length;
  $('csv').disabled = !frames.length;
  $('report').disabled = !frames.length;
  $('camView').disabled = mode === 'mobility';
  updateEditInfo();
}
function setStatus(t) { $('status').textContent = t; }
function setHint(t) { $('hint').textContent = t; }

applyView();
if (window.innerWidth >= 1100) $('settings').open = true;

// ---------- Offline (Service Worker) ----------
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('sw.js').then(() => navigator.serviceWorker.ready).then(() => { $('offline').hidden = false; })
    .catch((err) => console.warn('Offline-Modus nicht verfügbar', err));
}
