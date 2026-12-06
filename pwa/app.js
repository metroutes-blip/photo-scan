'use strict';

// ---------- Configuration ----------
const RINGS = [
  { name: 'Low', sectors: 24, maxDown: 22, tip: 'camera almost level, 5–20° down' },
  { name: 'Mid', sectors: 24, maxDown: 45, tip: 'tilt down about 30°' },
  { name: 'High', sectors: 12, maxDown: 91, tip: 'look down steeply, about 60°' },
];
const JPEG_QUALITY = 0.92;
const THUMB_SIZE = 160;
const ANALYSIS_W = 256;          // width of the image used for blur detection
const SHARP_OK = 0.55;           // fraction of the recent best sharpness that counts as sharp
const STEADY_DEG_S = 25;         // rotation speed (deg/s) below which the phone counts as steady
const MAX_PART_BYTES = 150e6;    // split exports into ZIPs of at most this size
const AUTO_MIN_GAP_MS = 700;

// ---------- Helpers ----------
const $ = (s) => document.querySelector(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deg = (r) => (r * 180) / Math.PI;
const rad = (d) => (d * Math.PI) / 180;
const mod = (a, n) => ((a % n) + n) % n;

function toast(msg, ms = 2200) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.hidden = true), ms);
}

function canvasToBlob(canvas, quality) {
  return new Promise((res, rej) =>
    canvas.toBlob((b) => (b ? res(b) : rej(new Error('Could not encode image'))), 'image/jpeg', quality));
}

function nextFrame(video) {
  return new Promise((res) => {
    if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(() => res());
    else requestAnimationFrame(() => res());
  });
}

// ---------- Storage (IndexedDB) ----------
const db = {
  _db: null,
  open() {
    return new Promise((res, rej) => {
      const req = indexedDB.open('photoscan', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('shots', { keyPath: 'id', autoIncrement: true });
      req.onsuccess = () => { this._db = req.result; res(); };
      req.onerror = () => rej(req.error);
    });
  },
  _tx(mode, fn) {
    return new Promise((res, rej) => {
      const tx = this._db.transaction('shots', mode);
      const r = fn(tx.objectStore('shots'));
      tx.oncomplete = () => res(r && r.result);
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error || new Error('Storage aborted (is the phone out of space?)'));
    });
  },
  put(rec) { return this._tx('readwrite', (s) => s.put(rec)); },
  get(id) { return this._tx('readonly', (s) => s.get(id)); },
  del(id) { return this._tx('readwrite', (s) => s.delete(id)); },
  clear() { return this._tx('readwrite', (s) => s.clear()); },
  // Reads everything except the full-size photo so memory stays low.
  allMeta() {
    return new Promise((res, rej) => {
      const out = [];
      const tx = this._db.transaction('shots', 'readonly');
      const req = tx.objectStore('shots').openCursor();
      req.onsuccess = () => {
        const c = req.result;
        if (!c) return;
        const { blob, ...meta } = c.value;
        out.push(meta);
        c.continue();
      };
      tx.oncomplete = () => res(out);
      tx.onerror = () => rej(tx.error);
    });
  },
};

// ---------- State ----------
const state = {
  stream: null,
  shots: [],                 // metadata only: {id, thumb, ts, heading, pitchDown, ring, sector, sharp, blurry, w, h}
  covered: RINGS.map(() => new Set()),
  heading: null,             // camera direction, degrees clockwise (relative frame of the device)
  pitchDown: null,           // degrees below horizontal
  heading0: null,            // heading of the first shot; coverage is relative to this
  pass: 0,                   // 0 = upright; 1, 2… = after flipping the object to shoot its underside
  rotRate: 0,                // smoothed rotation speed, deg/s
  hasMotion: false,
  sharpNow: 0,
  sharpHist: [],
  sharpRef: 0,
  busy: false,
  auto: false,
  lastShotAt: 0,
  mode: localStorage.getItem('mode') || 'walk',
  thumbURLs: new Map(),
};

const video = $('#video');
const full = document.createElement('canvas');      // full-resolution capture
const full2 = document.createElement('canvas');     // second buffer for best-of-N capture
const ana = document.createElement('canvas');       // small analysis canvas
const anaCtx = ana.getContext('2d', { willReadFrequently: true });

// ---------- Orientation ----------
// Direction the back camera points, from the W3C Z-X'-Y'' Euler angles.
function onOrientation(e) {
  if (e.alpha == null || e.beta == null || e.gamma == null) return;
  const a = rad(e.alpha), b = rad(e.beta), g = rad(e.gamma);
  const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b), cg = Math.cos(g), sg = Math.sin(g);
  const x = -ca * sg - sa * sb * cg;   // east
  const y = -sa * sg + ca * sb * cg;   // north
  const z = -cb * cg;                  // up
  state.pitchDown = -deg(Math.asin(Math.max(-1, Math.min(1, z))));
  if (Math.hypot(x, y) > 0.15) state.heading = mod(deg(Math.atan2(x, y)), 360);
}

function onMotion(e) {
  const r = e.rotationRate;
  if (!r || r.alpha == null) return;
  state.hasMotion = true;
  const mag = Math.hypot(r.alpha || 0, r.beta || 0, r.gamma || 0);
  state.rotRate = state.rotRate * 0.7 + mag * 0.3;
}

async function requestSensors() {
  try {
    if (typeof DeviceOrientationEvent !== 'undefined' && DeviceOrientationEvent.requestPermission) {
      await DeviceOrientationEvent.requestPermission();
    }
    if (typeof DeviceMotionEvent !== 'undefined' && DeviceMotionEvent.requestPermission) {
      await DeviceMotionEvent.requestPermission();
    }
  } catch (err) {
    console.warn('Motion permission', err);
  }
  window.addEventListener('deviceorientation', onOrientation);
  window.addEventListener('devicemotion', onMotion);
}

// After a flip the top is already covered, so only the Low and Mid rings are needed.
const ringsNeeded = () => (state.pass > 0 ? [0, 1] : [0, 1, 2]);
const ringTotal = (r) => RINGS[r].sectors;

const hasOrientation = () => state.heading != null && state.pitchDown != null;
const isSteady = () => !state.hasMotion || state.rotRate < STEADY_DEG_S;

function ringFor(pitchDown) {
  if (pitchDown == null) return 0;
  return RINGS.findIndex((r) => pitchDown < r.maxDown);
}

function relHeading() {
  if (state.heading == null) return null;
  return mod(state.heading - (state.heading0 ?? state.heading), 360);
}

function sectorFor(ring, rel) {
  const n = RINGS[ring].sectors;
  if (state.mode === 'turntable' || rel == null) {
    // The object turns, the phone doesn't: fill sectors in order.
    for (let i = 0; i < n; i++) if (!state.covered[ring].has(i)) return i;
    return n - 1;
  }
  return Math.floor(mod(rel + 180 / n, 360) / (360 / n)) % n;
}

// ---------- Camera ----------
async function startCamera(deviceId) {
  if (state.stream) state.stream.getTracks().forEach((t) => t.stop());
  const video_ = { width: { ideal: 3840 }, height: { ideal: 2160 } };
  if (deviceId) video_.deviceId = { exact: deviceId };
  else video_.facingMode = { ideal: 'environment' };
  state.stream = await navigator.mediaDevices.getUserMedia({ video: video_, audio: false });
  video.srcObject = state.stream;
  await video.play().catch(() => {});
  await new Promise((r) => (video.videoWidth ? r() : video.addEventListener('loadedmetadata', r, { once: true })));
  updateCamInfo();
}

async function setupLenses() {
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  const sel = $('#selLens');
  sel.innerHTML = '';
  const current = state.stream.getVideoTracks()[0].getSettings().deviceId;
  devices.forEach((d, i) => {
    const o = document.createElement('option');
    o.value = d.deviceId;
    o.textContent = d.label || `Camera ${i + 1}`;
    sel.appendChild(o);
  });
  // iPhone "Dual/Triple" virtual cameras switch lenses on their own, which confuses photogrammetry.
  // Prefer the plain wide "Back Camera" unless the user picked something else before.
  const saved = localStorage.getItem('lens');
  const preferred =
    devices.find((d) => d.deviceId === saved) ||
    devices.find((d) => /^back camera$/i.test(d.label)) ||
    devices.find((d) => d.deviceId === current);
  if (preferred && preferred.deviceId !== current) {
    try { await startCamera(preferred.deviceId); } catch (e) { console.warn(e); }
  }
  sel.value = state.stream.getVideoTracks()[0].getSettings().deviceId || current;
}

function updateCamInfo() {
  const t = state.stream && state.stream.getVideoTracks()[0];
  if (!t) return;
  $('#camInfo').textContent = `${t.label || 'Camera'} · ${video.videoWidth}×${video.videoHeight}`;
}

// ---------- Sharpness ----------
// Variance of the Laplacian over the centre of the frame: higher = sharper.
function sharpness(source, sw, sh) {
  const cw = sw * 0.6, chh = sh * 0.6;
  const w = ANALYSIS_W, h = Math.round((ANALYSIS_W * chh) / cw);
  if (ana.width !== w || ana.height !== h) { ana.width = w; ana.height = h; }
  anaCtx.drawImage(source, (sw - cw) / 2, (sh - chh) / 2, cw, chh, 0, 0, w, h);
  const d = anaCtx.getImageData(0, 0, w, h).data;
  const g = new Float32Array(w * h);
  for (let i = 0, j = 0; j < g.length; i += 4, j++) g[j] = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
  let sum = 0, sum2 = 0, n = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const k = y * w + x;
      const l = g[k - 1] + g[k + 1] + g[k - w] + g[k + w] - 4 * g[k];
      sum += l; sum2 += l * l; n++;
    }
  }
  const mean = sum / n;
  return sum2 / n - mean * mean;
}

function sharpScore(v) {
  return state.sharpRef > 0 ? v / state.sharpRef : 1;
}

function sampleSharpness() {
  if (!video.videoWidth || state.busy) return;
  const v = sharpness(video, video.videoWidth, video.videoHeight);
  state.sharpNow = v;
  state.sharpHist.push(v);
  if (state.sharpHist.length > 60) state.sharpHist.shift();
  const sorted = [...state.sharpHist].sort((a, b) => a - b);
  state.sharpRef = sorted[Math.floor(sorted.length * 0.9)] || v;
}

// ---------- Capture ----------
async function capture({ frames = 4, silent = false } = {}) {
  if (state.busy || !video.videoWidth) return;
  state.busy = true;
  $('#btnShutter').classList.add('busy');
  try {
    // Keep the sharpest of a few consecutive frames.
    const w = video.videoWidth, h = video.videoHeight;
    let best = full, cand = full2, bestSharp = -1;
    for (const c of [full, full2]) if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    for (let i = 0; i < frames; i++) {
      if (i) await nextFrame(video);
      cand.getContext('2d').drawImage(video, 0, 0, w, h);
      const s = sharpness(cand, w, h);
      if (s > bestSharp) { bestSharp = s; [best, cand] = [cand, best]; }
    }

    flash();
    const ring = ringFor(state.pitchDown);
    if (state.heading0 == null && state.heading != null && state.mode === 'walk') state.heading0 = state.heading;
    const rel = state.mode === 'walk' ? relHeading() : null;
    const sector = sectorFor(ring, rel);

    const goodSharps = state.shots.filter((s) => !s.blurry).map((s) => s.sharp).sort((a, b) => a - b);
    const median = goodSharps.length >= 5 ? goodSharps[goodSharps.length >> 1] : 0;
    const blurry = (median > 0 && bestSharp < median * 0.5) || sharpScore(bestSharp) < 0.35;

    const blob = await canvasToBlob(best, JPEG_QUALITY);
    const tc = document.createElement('canvas');
    const scale = THUMB_SIZE / Math.max(w, h);
    tc.width = Math.round(w * scale); tc.height = Math.round(h * scale);
    tc.getContext('2d').drawImage(best, 0, 0, tc.width, tc.height);
    const thumb = await canvasToBlob(tc, 0.7);

    const meta = {
      ts: Date.now(), w, h, ring, sector, blurry,
      heading: rel, pitchDown: state.pitchDown, sharp: bestSharp, mode: state.mode, pass: state.pass, thumb,
    };
    const id = await db.put({ ...meta, blob });
    meta.id = id;
    state.shots.push(meta);
    if (!blurry) state.covered[ring].add(sector);
    state.lastShotAt = Date.now();
    if (navigator.vibrate) navigator.vibrate(15);
    if (blurry && !silent) toast('That one looked blurry. Hold still and take it again.');
    renderCounts();
  } catch (err) {
    console.error(err);
    toast('Capture failed: ' + err.message, 4000);
  } finally {
    state.busy = false;
    $('#btnShutter').classList.remove('busy');
  }
}

function flash() {
  const f = $('#flash');
  f.classList.add('on');
  requestAnimationFrame(() => requestAnimationFrame(() => f.classList.remove('on')));
}

// ---------- Auto capture ----------
function autoTick() {
  if (!state.auto || state.busy || $('#camera').hidden) return;
  if (Date.now() - state.lastShotAt < AUTO_MIN_GAP_MS) return;
  const sharp = sharpScore(state.sharpNow) >= SHARP_OK && state.sharpHist.length > 5;
  if (state.mode === 'turntable') {
    const interval = +$('#selInterval').value;
    if (Date.now() - state.lastShotAt >= interval && sharp) capture({ frames: 2, silent: true });
    return;
  }
  if (!hasOrientation()) return;
  if (!isSteady() || !sharp) return;
  const ring = ringFor(state.pitchDown);
  const sector = sectorFor(ring, relHeading());
  if (state.heading0 == null || !state.covered[ring].has(sector)) capture({ frames: 2, silent: true });
}

// ---------- UI rendering ----------
function renderCounts() {
  $('#shotCount').textContent = state.shots.length;
  $('#passLabel').textContent = state.pass > 0 ? `Flip ${state.pass}` : '';
  $('#passLabel').hidden = state.pass === 0;
  const current = ringFor(state.pitchDown);
  document.querySelectorAll('.chip').forEach((chip) => {
    const r = +chip.dataset.ring;
    const n = state.covered[r].size, total = RINGS[r].sectors;
    chip.hidden = !ringsNeeded().includes(r);
    chip.querySelector('b').textContent = n;
    chip.querySelector('i').textContent = total;
    chip.classList.toggle('done', n >= total);
    chip.classList.toggle('active', r === current && n < total);
  });
  const last = state.shots[state.shots.length - 1];
  const img = $('#lastThumb');
  if (last) img.src = thumbURL(last); else img.removeAttribute('src');
}

function thumbURL(shot) {
  if (!state.thumbURLs.has(shot.id)) state.thumbURLs.set(shot.id, URL.createObjectURL(shot.thumb));
  return state.thumbURLs.get(shot.id);
}

function hintText() {
  if (!video.videoWidth) return 'Starting camera…';
  if (!isSteady()) return 'Hold still';
  if (state.sharpHist.length > 5 && sharpScore(state.sharpNow) < SHARP_OK) return 'Blurry: hold steady, step back a little';
  const ring = ringFor(state.pitchDown);
  const nextRing = ringsNeeded().find((i) => state.covered[i].size < ringTotal(i)) ?? -1;
  if (nextRing === -1) {
    return state.pass === 0
      ? 'All rings covered. For the bottom: flip the object, then tap FLIP'
      : 'Underside covered. Export, or FLIP again for another side';
  }
  if (state.mode === 'turntable') {
    if (state.covered[ring].size >= RINGS[ring].sectors) return `${RINGS[ring].name} done. Next: ${RINGS[nextRing].name} (${RINGS[nextRing].tip})`;
    if (!state.shots.some((s) => (s.pass || 0) === state.pass)) return 'Plain backdrop behind the object? Then take the first shot';
    return state.auto ? 'Auto: turn the object a little after each flash' : 'Turn the object ~15° between shots';
  }
  if (!hasOrientation()) return 'No motion sensors: coverage is counted per shot';
  if (state.covered[ring].size >= RINGS[ring].sectors) return `${RINGS[ring].name} done. Next: ${RINGS[nextRing].name} (${RINGS[nextRing].tip})`;
  if (state.heading0 == null) return `Start the ${RINGS[ring].name} ring: take the first shot`;
  const sector = sectorFor(ring, relHeading());
  return state.covered[ring].has(sector) ? 'Walk around to an empty slot' : 'Ready: take the shot';
}

function drawRadar() {
  const c = $('#radar'), ctx = c.getContext('2d');
  const W = c.width, cx = W / 2, cy = W / 2;
  ctx.clearRect(0, 0, W, W);
  // Outer ring = Low (camera far out at the side), inner = High (camera above).
  const bands = [[86, 112], [58, 82], [30, 54]];
  const rel = state.mode === 'walk' ? relHeading() : null;
  const currentRing = ringFor(state.pitchDown);
  RINGS.forEach((ring, r) => {
    const [r0, r1] = bands[r];
    const n = ring.sectors, step = (Math.PI * 2) / n;
    for (let i = 0; i < n; i++) {
      // Sector i is centred on heading i*360/n; the camera stands opposite the direction it looks.
      const centre = rad(i * (360 / n) + 180) - Math.PI / 2;
      ctx.beginPath();
      ctx.arc(cx, cy, r1, centre - step / 2 + 0.02, centre + step / 2 - 0.02);
      ctx.arc(cx, cy, r0, centre + step / 2 - 0.02, centre - step / 2 + 0.02, true);
      ctx.closePath();
      const done = state.covered[r].has(i);
      ctx.fillStyle = done ? '#30d158' : r === currentRing ? 'rgba(255,255,255,0.28)' : 'rgba(255,255,255,0.12)';
      ctx.fill();
    }
  });
  // Object in the middle
  ctx.fillStyle = '#fff';
  ctx.beginPath(); ctx.arc(cx, cy, 8, 0, Math.PI * 2); ctx.fill();
  // Where the camera is now
  if (rel != null && currentRing >= 0) {
    const [r0, r1] = bands[currentRing];
    const a = rad(rel + 180) - Math.PI / 2, rr = (r0 + r1) / 2;
    ctx.fillStyle = '#ffd60a';
    ctx.strokeStyle = '#000';
    ctx.lineWidth = 3;
    ctx.beginPath(); ctx.arc(cx + Math.cos(a) * rr, cy + Math.sin(a) * rr, 11, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
  }
}

function renderLive() {
  const score = Math.min(1, sharpScore(state.sharpNow));
  const bar = $('#sharpBar');
  bar.style.width = `${Math.round(score * 100)}%`;
  bar.style.background = score >= SHARP_OK ? 'var(--ok)' : score >= 0.35 ? 'var(--warn)' : 'var(--bad)';
  $('#hint').textContent = hintText();
  drawRadar();
}

let lastRingShown = -2;
function loop() {
  const ring = ringFor(state.pitchDown);
  if (ring !== lastRingShown) { lastRingShown = ring; renderCounts(); }
  renderLive();
  requestAnimationFrame(loop);
}

// ---------- Review ----------
const marked = new Set();
function openReview() {
  marked.clear();
  const grid = $('#grid');
  grid.innerHTML = '';
  state.shots.forEach((s, i) => {
    const cell = document.createElement('div');
    cell.className = 'cell' + (s.blurry ? ' blurry' : '');
    const img = document.createElement('img');
    img.src = thumbURL(s);
    img.loading = 'lazy';
    const label = document.createElement('span');
    label.textContent = `${i + 1} · ${RINGS[s.ring].name}${s.pass ? ` · F${s.pass}` : ''}`;
    cell.append(img, label);
    cell.onclick = () => {
      if (marked.has(s.id)) marked.delete(s.id); else marked.add(s.id);
      cell.classList.toggle('marked', marked.has(s.id));
    };
    grid.appendChild(cell);
  });
  $('#reviewCount').textContent = `${state.shots.length} shots`;
  $('#menu').hidden = true;
  $('#review').hidden = false;
}

async function deleteMarked() {
  if (!marked.size) return;
  for (const id of marked) {
    await db.del(id);
    const u = state.thumbURLs.get(id);
    if (u) { URL.revokeObjectURL(u); state.thumbURLs.delete(id); }
  }
  state.shots = state.shots.filter((s) => !marked.has(s.id));
  rebuildCoverage();
  renderCounts();
  openReview();
}

function rebuildCoverage() {
  state.covered = RINGS.map(() => new Set());
  for (const s of state.shots) if (!s.blurry && (s.pass || 0) === state.pass) state.covered[s.ring].add(s.sector);
}

// ---------- Export ----------
function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

async function exportZip() {
  $('#menu').hidden = true;
  $('#exporter').hidden = false;
  const status = $('#exportStatus'), parts = $('#exportParts');
  parts.innerHTML = '';
  const skip = $('#chkSkipBlurry').checked;
  const shots = state.shots.filter((s) => !(skip && s.blurry));
  if (!shots.length) { status.textContent = 'No shots to export yet.'; return; }

  const name = `scan-${stamp()}`;
  const manifest = {
    app: 'PhotoScan', created: new Date().toISOString(), mode: state.mode,
    camera: $('#camInfo').textContent,
    shots: shots.map((s, i) => ({
      file: `IMG_${String(i + 1).padStart(4, '0')}.jpg`, pass: s.pass || 0, ring: RINGS[s.ring].name, sector: s.sector,
      heading: s.heading, pitchDown: s.pitchDown, width: s.w, height: s.h, blurry: s.blurry, time: new Date(s.ts).toISOString(),
    })),
  };

  const blobs = [];
  let zip = new ZipWriter();
  const finishPart = async () => {
    await zip.add('capture.json', new TextEncoder().encode(JSON.stringify(manifest, null, 2)));
    blobs.push(zip.finish());
    zip = new ZipWriter();
  };
  for (let i = 0; i < shots.length; i++) {
    status.textContent = `Packing photo ${i + 1} of ${shots.length}…`;
    const rec = await db.get(shots[i].id);
    if (!rec || !rec.blob) continue;
    if (zip.count && zip.size + rec.blob.size > MAX_PART_BYTES) await finishPart();
    await zip.add(manifest.shots[i].file, rec.blob, new Date(rec.ts));
  }
  if (zip.count) await finishPart();

  const total = blobs.reduce((a, b) => a + b.size, 0);
  status.textContent = `${shots.length} photos · ${(total / 1e6).toFixed(0)} MB${blobs.length > 1 ? ` in ${blobs.length} parts` : ''}`;
  blobs.forEach((blob, i) => {
    const fname = blobs.length > 1 ? `${name}-part${i + 1}.zip` : `${name}.zip`;
    const file = new File([blob], fname, { type: 'application/zip' });
    const label = blobs.length > 1 ? ` part ${i + 1}` : '';
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      const b = document.createElement('button');
      b.className = 'primary';
      b.textContent = `Share / AirDrop${label}`;
      b.onclick = () => navigator.share({ files: [file], title: fname }).catch((e) => {
        if (e.name !== 'AbortError') toast('Share failed: ' + e.message, 4000);
      });
      parts.appendChild(b);
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = fname;
    a.textContent = `Save to Files${label} (${(blob.size / 1e6).toFixed(0)} MB)`;
    a.className = 'btnlink';
    a.style.cssText = 'background:#3a3a3c;color:#fff;border-radius:12px;padding:12px 16px';
    parts.appendChild(a);
  });
}

function flipPass() {
  if (!state.shots.some((s) => (s.pass || 0) === state.pass)) {
    toast('Take the upright rings first, then flip the object.');
    return;
  }
  state.pass += 1;
  state.heading0 = null;          // the new rings start from wherever you take the first flipped shot
  rebuildCoverage();
  renderCounts();
  toast('Flipped: lay the object upside down or on its side, then do the Low and Mid rings again.', 4000);
}

async function newScan() {
  if (!confirm(`Delete all ${state.shots.length} shots and start a new scan?`)) return;
  await db.clear();
  state.thumbURLs.forEach((u) => URL.revokeObjectURL(u));
  state.thumbURLs.clear();
  state.shots = [];
  state.heading0 = null;
  state.pass = 0;
  rebuildCoverage();
  renderCounts();
  $('#menu').hidden = true;
  toast('New scan started');
}

// ---------- Wake lock ----------
let wakeLock = null;
async function keepAwake() {
  try { if ('wakeLock' in navigator && document.visibilityState === 'visible') wakeLock = await navigator.wakeLock.request('screen'); }
  catch (e) { /* not supported */ }
}

// ---------- Wiring ----------
function setMode(m) {
  state.mode = m;
  localStorage.setItem('mode', m);
  $('#selMode').value = m;
  $('#rowInterval').hidden = m !== 'turntable';
}

async function start() {
  const btn = $('#btnStart');
  btn.disabled = true;
  btn.textContent = 'Starting…';
  await requestSensors();   // must run inside the tap on iOS
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('Camera needs HTTPS and a recent Safari/Chrome.');
    await startCamera();
    $('#start').hidden = true;
    $('#camera').hidden = false;
    await setupLenses();
    keepAwake();
    setInterval(sampleSharpness, 120);
    setInterval(autoTick, 100);
    requestAnimationFrame(loop);
  } catch (err) {
    console.error(err);
    btn.disabled = false;
    btn.textContent = 'Start camera';
    alert('Could not start the camera: ' + err.message);
  }
}

async function init() {
  await db.open();
  state.shots = await db.allMeta();
  state.pass = state.shots.reduce((m, s) => Math.max(m, s.pass || 0), 0);
  rebuildCoverage();
  if (state.shots.length) {
    const note = $('#resumeNote');
    note.hidden = false;
    note.textContent = `${state.shots.length} shots from your last scan are kept. The coverage map may be rotated after a restart; use Menu → New scan to start over.`;
  }
  setMode(state.mode);
  renderCounts();

  $('#btnStart').onclick = start;
  $('#btnShutter').onclick = () => capture();
  $('#btnAuto').onclick = () => {
    state.auto = !state.auto;
    $('#btnAuto').setAttribute('aria-pressed', state.auto);
    $('#btnShutter').classList.toggle('auto', state.auto);
    state.lastShotAt = Date.now();
    toast(state.auto
      ? (state.mode === 'turntable' ? 'Auto: a shot every interval when sharp' : 'Auto: shoots when you reach an empty slot and hold still')
      : 'Auto off');
  };
  $('#btnMenu').onclick = () => { updateCamInfo(); $('#menu').hidden = false; };
  $('#btnCloseMenu').onclick = () => ($('#menu').hidden = true);
  $('#btnReview').onclick = openReview;
  $('#btnReview2').onclick = openReview;
  $('#btnCloseReview').onclick = () => ($('#review').hidden = true);
  $('#btnDeleteMarked').onclick = deleteMarked;
  $('#btnExport').onclick = exportZip;
  $('#btnCloseExport').onclick = () => ($('#exporter').hidden = true);
  $('#btnNew').onclick = newScan;
  $('#btnFlip').onclick = flipPass;
  $('#selMode').onchange = (e) => {
    setMode(e.target.value);
    if (e.target.value === 'turntable') {
      toast('Turntable needs a plain, solid-colour backdrop behind the object. Anything still in the background confuses the 3D model. Put the newspaper on the turntable so it turns with the object.', 7000);
    }
  };
  $('#selLens').onchange = async (e) => {
    localStorage.setItem('lens', e.target.value);
    try { await startCamera(e.target.value); } catch (err) { toast('Could not switch camera: ' + err.message, 4000); }
  };
  document.querySelectorAll('.sheet').forEach((s) => s.addEventListener('click', (e) => { if (e.target === s) s.hidden = true; }));
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && state.stream) keepAwake(); });

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW', e));
  }
}

init().catch((e) => { console.error(e); alert('Startup failed: ' + e.message); });
