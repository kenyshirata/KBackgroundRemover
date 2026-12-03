'use strict';
/* global MaskOps */

const $ = (id) => document.getElementById(id);
const stage = $('stage');
const view = $('view');
const ctx = view.getContext('2d');

const S = {
  W: 0, H: 0,
  orig: null,       // Uint8ClampedArray RGBA, pixels originais intocados
  mask: null,       // Uint8Array W*H editável
  aiMask: null,     // última máscara da IA (para "Voltar à IA")
  origCanvas: null,
  comp: null, compCtx: null, compData: null,
  viewMode: 'result',
  compare: false,
  zoom: 1, ox: 0, oy: 0,
  tool: 'brush', mode: 'erase',
  alt: false, space: false, shift: false,
  mouse: null,      // posição do cursor em px CSS da view
  stroke: null, lasso: null, pan: null,
  lastStrokeEnd: null,
  cov: null,        // cobertura do traço atual
  history: [], redo: [], historyBytes: 0,
  previewBg: 'checker',
  adjust: null,
  busy: false,
};
const HISTORY_MAX = 50;
const HISTORY_MAX_BYTES = 900 * 1024 * 1024;

/* ---------------------------------------------------------- utilidades */
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
function msg(text) { $('stMsg').textContent = text || ''; }
// Dá tempo do overlay ser pintado (com fallback caso a janela esteja oculta e o rAF pausado)
const nextFrame = () => new Promise((r) => {
  let done = false;
  const fin = () => { if (!done) { done = true; setTimeout(r, 0); } };
  requestAnimationFrame(fin);
  setTimeout(fin, 60);
});

async function withBusy(text, fn) {
  S.busy = true;
  $('busyText').textContent = text;
  $('busyBar').style.width = '0%';
  $('busy').classList.remove('hidden');
  await nextFrame();
  try { return await fn(); }
  catch (err) { console.error(err); alert('Erro: ' + (err && err.message ? err.message : err)); }
  finally { $('busy').classList.add('hidden'); S.busy = false; }
}
window.api.onProgress(({ stage: st, value }) => {
  $('busyText').textContent = st;
  $('busyBar').style.width = Math.round(value * 100) + '%';
});

/* ---------------------------------------------------------- carregamento */
async function loadFromResult(res) {
  if (!res) return;
  S.W = res.width; S.H = res.height;
  S.orig = new Uint8ClampedArray(res.rgba.buffer, res.rgba.byteOffset, res.rgba.byteLength);
  S.mask = new Uint8Array(S.W * S.H).fill(255);
  S.aiMask = null;
  S.cov = new Uint8Array(S.W * S.H);
  S.history = []; S.redo = []; S.historyBytes = 0;
  S.adjust = null; resetAdjustSliders();
  S.lastStrokeEnd = null;

  S.origCanvas = document.createElement('canvas');
  S.origCanvas.width = S.W; S.origCanvas.height = S.H;
  S.origCanvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(S.orig), S.W, S.H), 0, 0);

  S.comp = document.createElement('canvas');
  S.comp.width = S.W; S.comp.height = S.H;
  S.compCtx = S.comp.getContext('2d');
  S.compData = S.compCtx.createImageData(S.W, S.H);
  updateComposite();

  $('empty').classList.add('hidden');
  $('stInfo').textContent = `${res.name} · ${S.W} × ${S.H} px`;
  document.title = `${res.name} – KBackgroundRemover`;
  ['btnAI', 'btnExport', 'btnExport2', 'btnExportMask', 'btnCopy', 'btnRefine', 'btnInvert', 'btnIslands']
    .forEach((id) => ($(id).disabled = false));
  $('btnResetAI').disabled = true;
  updateUndoButtons();
  fit();
}
async function afterLoad() {
  if (S.orig && $('autoRun').checked) await runAI();
}

async function openFile(p) {
  if (S.busy) return;
  const filePath = p || (await window.api.openDialog());
  if (!filePath) return;
  await withBusy('Abrindo imagem…', async () => loadFromResult(await window.api.loadImage(filePath)));
  await afterLoad();
}

async function pasteImage() {
  if (S.busy) return;
  const res = await window.api.pasteImage();
  if (!res) { msg('A área de transferência não contém imagem.'); return; }
  await loadFromResult(res);
  await afterLoad();
}

/* ---------------------------------------------------------- IA */
function refineParams() {
  const v = +$('gfR').value;
  const r = v > 0 ? v : Math.max(4, Math.round(Math.max(S.W, S.H) / 220));
  const eps = Math.pow(10, -1 - 0.4 * +$('gfE').value);
  return { r, eps };
}

async function runAI() {
  if (!S.orig || S.busy) return;
  commitAdjust();
  await withBusy('Removendo fundo…', async () => {
    const t0 = performance.now();
    const res = await window.api.segment({ model: $('model').value });
    let m = new Uint8Array(res.mask);
    if ($('autoRefine').checked) {
      $('busyText').textContent = 'Refinando bordas na resolução original…';
      await nextFrame();
      const { r, eps } = refineParams();
      m = MaskOps.guidedRefine(S.orig, m, S.W, S.H, r, eps);
    }
    S.aiMask = m.slice();
    replaceMask(m, 'IA');
    $('btnResetAI').disabled = false;
    msg(`Fundo removido em ${((performance.now() - t0) / 1000).toFixed(1)} s. Use as ferramentas para corrigir o que for preciso.`);
  });
}

/* ---------------------------------------------------------- composição */
function updateComposite(x0 = 0, y0 = 0, x1 = S.W, y1 = S.H) {
  if (!S.comp) return;
  x0 = clamp(Math.floor(x0), 0, S.W); y0 = clamp(Math.floor(y0), 0, S.H);
  x1 = clamp(Math.ceil(x1), 0, S.W); y1 = clamp(Math.ceil(y1), 0, S.H);
  if (x1 <= x0 || y1 <= y0) return;
  const d = S.compData.data, o = S.orig, m = S.mask, W = S.W;
  const mode = S.viewMode;
  for (let y = y0; y < y1; y++) {
    let i = y * W + x0, p = i * 4;
    for (let x = x0; x < x1; x++, i++, p += 4) {
      const mv = m[i];
      if (mode === 'mask') {
        d[p] = d[p + 1] = d[p + 2] = mv; d[p + 3] = 255;
      } else if (mode === 'overlay') {
        const k = ((255 - mv) / 255) * 0.62;
        d[p] = o[p] * (1 - k) + 255 * k;
        d[p + 1] = o[p + 1] * (1 - k) + 30 * k;
        d[p + 2] = o[p + 2] * (1 - k) + 60 * k;
        d[p + 3] = 255;
      } else {
        d[p] = o[p]; d[p + 1] = o[p + 1]; d[p + 2] = o[p + 2];
        d[p + 3] = (mv * o[p + 3] + 127) / 255;
      }
    }
  }
  S.compCtx.putImageData(S.compData, 0, 0, x0, y0, x1 - x0, y1 - y0);
  requestDraw();
}

/* ---------------------------------------------------------- desenho da tela */
let drawQueued = false;
function requestDraw() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => { drawQueued = false; draw(); });
}

let checkerPattern = null;
function getChecker() {
  if (checkerPattern) return checkerPattern;
  const c = document.createElement('canvas');
  c.width = c.height = 16;
  const g = c.getContext('2d');
  g.fillStyle = '#ffffff'; g.fillRect(0, 0, 16, 16);
  g.fillStyle = '#c9c9c9'; g.fillRect(0, 0, 8, 8); g.fillRect(8, 8, 8, 8);
  checkerPattern = ctx.createPattern(c, 'repeat');
  return checkerPattern;
}

function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  const r = stage.getBoundingClientRect();
  view.width = Math.max(1, Math.round(r.width * dpr));
  view.height = Math.max(1, Math.round(r.height * dpr));
  checkerPattern = null;
  requestDraw();
}

function draw() {
  const dpr = window.devicePixelRatio || 1;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#111215';
  ctx.fillRect(0, 0, view.width, view.height);
  if (!S.comp) return;

  const showOriginal = S.compare || S.viewMode === 'original';
  const sx = S.ox * dpr, sy = S.oy * dpr, sw = S.W * S.zoom * dpr, sh = S.H * S.zoom * dpr;

  // fundo (somente na visão "resultado")
  if (!showOriginal && S.viewMode === 'result') {
    if (S.previewBg === 'checker') {
      ctx.fillStyle = getChecker();
      ctx.save();
      ctx.beginPath(); ctx.rect(sx, sy, sw, sh); ctx.clip();
      ctx.fillRect(sx, sy, sw, sh);
      ctx.restore();
    } else {
      ctx.fillStyle = S.previewBg;
      ctx.fillRect(sx, sy, sw, sh);
    }
  }

  ctx.setTransform(dpr * S.zoom, 0, 0, dpr * S.zoom, sx, sy);
  ctx.imageSmoothingEnabled = S.zoom < 2;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(showOriginal ? S.origCanvas : S.comp, 0, 0);

  // sobreposições na tela
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.strokeStyle = 'rgba(255,255,255,.12)';
  ctx.lineWidth = 1;
  ctx.strokeRect(S.ox - 0.5, S.oy - 0.5, S.W * S.zoom + 1, S.H * S.zoom + 1);

  const mode = effectiveMode();
  const modeColor = mode === 'erase' ? '#ff5d5d' : '#3ecf8e';

  if (S.lasso && S.lasso.pts.length > 1) {
    ctx.beginPath();
    S.lasso.pts.forEach(([x, y], i) => {
      const px = S.ox + x * S.zoom, py = S.oy + y * S.zoom;
      i ? ctx.lineTo(px, py) : ctx.moveTo(px, py);
    });
    ctx.closePath();
    ctx.fillStyle = mode === 'erase' ? 'rgba(255,93,93,.18)' : 'rgba(62,207,142,.18)';
    ctx.fill();
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = modeColor; ctx.lineWidth = 1.5; ctx.stroke();
    ctx.setLineDash([]);
  }

  if (S.mouse && S.tool === 'brush' && !S.space && !S.pan) {
    const r = Math.max(1, (brushSize() / 2) * S.zoom);
    const { x, y } = S.mouse;
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(0,0,0,.7)'; ctx.lineWidth = 3; ctx.stroke();
    ctx.strokeStyle = modeColor; ctx.lineWidth = 1.5; ctx.stroke();
    const hard = +$('hardness').value / 100;
    if (hard < 1 && r > 6) {
      ctx.beginPath(); ctx.arc(x, y, r * hard, 0, Math.PI * 2);
      ctx.setLineDash([3, 3]); ctx.strokeStyle = 'rgba(255,255,255,.5)'; ctx.lineWidth = 1; ctx.stroke(); ctx.setLineDash([]);
    }
    if (S.shift && S.lastStrokeEnd) {
      ctx.beginPath();
      ctx.moveTo(S.ox + S.lastStrokeEnd.x * S.zoom, S.oy + S.lastStrokeEnd.y * S.zoom);
      ctx.lineTo(x, y);
      ctx.setLineDash([4, 4]); ctx.strokeStyle = modeColor; ctx.stroke(); ctx.setLineDash([]);
    }
  }
  $('stZoom').textContent = `${Math.round(S.zoom * 100)}%`;
}

/* ---------------------------------------------------------- navegação */
function fit() {
  if (!S.W) return;
  const r = stage.getBoundingClientRect();
  S.zoom = Math.min(r.width / S.W, r.height / S.H) * 0.92;
  S.ox = (r.width - S.W * S.zoom) / 2;
  S.oy = (r.height - S.H * S.zoom) / 2;
  requestDraw();
}
function zoomAt(newZoom, cx, cy) {
  newZoom = clamp(newZoom, 0.02, 64);
  const ix = (cx - S.ox) / S.zoom, iy = (cy - S.oy) / S.zoom;
  S.zoom = newZoom;
  S.ox = cx - ix * S.zoom;
  S.oy = cy - iy * S.zoom;
  requestDraw();
}
function actualSize() {
  const r = stage.getBoundingClientRect();
  zoomAt(1 / (window.devicePixelRatio || 1), r.width / 2, r.height / 2);
}
const toImage = (x, y) => ({ x: (x - S.ox) / S.zoom, y: (y - S.oy) / S.zoom });

/* ---------------------------------------------------------- histórico */
function extractRect(arr, x, y, w, h) {
  if (x === 0 && y === 0 && w === S.W && h === S.H) return arr.slice();
  const out = new Uint8Array(w * h);
  for (let r = 0; r < h; r++) out.set(arr.subarray((y + r) * S.W + x, (y + r) * S.W + x + w), r * w);
  return out;
}
function writeRect(arr, x, y, w, h, data) {
  if (x === 0 && y === 0 && w === S.W && h === S.H) { arr.set(data); return; }
  for (let r = 0; r < h; r++) arr.set(data.subarray(r * w, r * w + w), (y + r) * S.W + x);
}
function pushHistory(entry) {
  S.history.push(entry);
  S.historyBytes += entry.before.length * 2;
  for (const e of S.redo) S.historyBytes -= e.before.length * 2;
  S.redo = [];
  while (S.history.length > HISTORY_MAX || (S.historyBytes > HISTORY_MAX_BYTES && S.history.length > 1)) {
    const e = S.history.shift();
    S.historyBytes -= e.before.length * 2;
  }
  updateUndoButtons();
}
/** Registra alteração de uma região: beforeFull = cópia completa da máscara antes da edição. */
function recordRegion(beforeFull, x0, y0, x1, y1, label) {
  x0 = clamp(Math.floor(x0), 0, S.W); y0 = clamp(Math.floor(y0), 0, S.H);
  x1 = clamp(Math.ceil(x1), 0, S.W); y1 = clamp(Math.ceil(y1), 0, S.H);
  const w = x1 - x0, h = y1 - y0;
  if (w <= 0 || h <= 0) return;
  pushHistory({ x: x0, y: y0, w, h, label, before: extractRect(beforeFull, x0, y0, w, h), after: extractRect(S.mask, x0, y0, w, h) });
}
function replaceMask(newMask, label) {
  const before = S.mask.slice();
  S.mask.set(newMask);
  pushHistory({ x: 0, y: 0, w: S.W, h: S.H, label, before, after: S.mask.slice() });
  updateComposite();
}
function undo() {
  if (S.busy) return;
  if (S.adjust) { cancelAdjust(); return; }
  const e = S.history.pop();
  if (!e) return;
  writeRect(S.mask, e.x, e.y, e.w, e.h, e.before);
  S.redo.push(e);
  updateComposite(e.x, e.y, e.x + e.w, e.y + e.h);
  updateUndoButtons();
  msg(`Desfeito: ${e.label}`);
}
function redo() {
  if (S.busy) return;
  const e = S.redo.pop();
  if (!e) return;
  writeRect(S.mask, e.x, e.y, e.w, e.h, e.after);
  S.history.push(e);
  updateComposite(e.x, e.y, e.x + e.w, e.y + e.h);
  updateUndoButtons();
  msg(`Refeito: ${e.label}`);
}
function updateUndoButtons() {
  $('btnUndo').disabled = !S.history.length && !S.adjust;
  $('btnRedo').disabled = !S.redo.length;
}

/* ---------------------------------------------------------- ferramentas */
function effectiveMode() {
  return S.alt ? (S.mode === 'erase' ? 'restore' : 'erase') : S.mode;
}
function brushSize() { return +$('size').value; }

function setTool(t) {
  if (S.lasso) S.lasso = null;
  S.tool = t;
  document.querySelectorAll('#tools [data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === t));
  document.querySelectorAll('#toolPanel [data-for]').forEach((d) => d.classList.toggle('hidden', d.dataset.for !== t));
  updateCursor();
  requestDraw();
}
function setMode(m) {
  S.mode = m;
  document.querySelectorAll('#modeSwitch [data-mode]').forEach((b) => b.classList.toggle('active', b.dataset.mode === m));
  requestDraw();
}
function updateCursor() {
  let c = 'crosshair';
  if (S.pan) c = 'grabbing';
  else if (S.space || S.tool === 'pan') c = 'grab';
  else if (S.tool === 'brush') c = 'none';
  view.style.cursor = c;
}

/* --- pincel --- */
function beginStroke(pt, pressure) {
  commitAdjust();
  const smart = $('smart').checked;
  let smartColor = null;
  const sx = clamp(Math.floor(pt.x), 0, S.W - 1), sy = clamp(Math.floor(pt.y), 0, S.H - 1);
  if (smart) { const p = (sy * S.W + sx) * 4; smartColor = [S.orig[p], S.orig[p + 1], S.orig[p + 2]]; }
  S.stroke = {
    before: S.mask.slice(),
    target: effectiveMode() === 'erase' ? 0 : 255,
    strength: +$('strength').value / 100,
    hardness: +$('hardness').value / 100,
    smartColor, smartTol: +$('smartTol').value,
    x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity,
    last: null,
  };
  if (S.shift && S.lastStrokeEnd) {
    S.stroke.last = { ...S.lastStrokeEnd, p: pressure };
    strokeTo(pt, pressure);
  } else {
    stamp(pt.x, pt.y, pressure);
    S.stroke.last = { x: pt.x, y: pt.y, p: pressure };
  }
}
function strokeTo(pt, pressure) {
  const st = S.stroke;
  const l = st.last;
  const dx = pt.x - l.x, dy = pt.y - l.y;
  const dist = Math.hypot(dx, dy);
  const spacing = Math.max(0.5, brushSize() * 0.08);
  if (dist < spacing) return;
  const steps = Math.ceil(dist / spacing);
  for (let k = 1; k <= steps; k++) {
    const t = k / steps;
    stamp(l.x + dx * t, l.y + dy * t, l.p + (pressure - l.p) * t);
  }
  st.last = { x: pt.x, y: pt.y, p: pressure };
}
function stamp(cx, cy, pressure) {
  const st = S.stroke;
  const r = Math.max(0.5, (brushSize() / 2) * pressure);
  const x0 = clamp(Math.floor(cx - r), 0, S.W), x1 = clamp(Math.ceil(cx + r), 0, S.W);
  const y0 = clamp(Math.floor(cy - r), 0, S.H), y1 = clamp(Math.ceil(cy + r), 0, S.H);
  if (x1 <= x0 || y1 <= y0) return;
  const hr = r * st.hardness;
  const W = S.W, cov = S.cov, mask = S.mask, before = st.before, target = st.target, o = S.orig;
  const sc = st.smartColor, tol = st.smartTol;
  const amount = 255 * st.strength;
  for (let y = y0; y < y1; y++) {
    const dy = y + 0.5 - cy;
    for (let x = x0; x < x1; x++) {
      const dx = x + 0.5 - cx;
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d > r) continue;
      let a = d <= hr ? 1 : 1 - (d - hr) / (r - hr);
      if (a < 1) a = a * a * (3 - 2 * a);
      const i = y * W + x;
      if (sc) {
        const p = i * 4;
        const cd = Math.max(Math.abs(o[p] - sc[0]), Math.abs(o[p + 1] - sc[1]), Math.abs(o[p + 2] - sc[2]));
        const f = cd <= tol ? 1 : cd >= tol * 1.5 ? 0 : 1 - (cd - tol) / (tol * 0.5);
        a *= f;
      }
      const v = a * amount;
      if (v > cov[i]) {
        cov[i] = v;
        mask[i] = before[i] + ((target - before[i]) * v) / 255 + 0.5;
      }
    }
  }
  if (x0 < st.x0) st.x0 = x0; if (y0 < st.y0) st.y0 = y0;
  if (x1 > st.x1) st.x1 = x1; if (y1 > st.y1) st.y1 = y1;
  updateComposite(x0, y0, x1, y1);
}
function endStroke() {
  const st = S.stroke;
  S.stroke = null;
  if (!st || st.x1 < st.x0) return;
  recordRegion(st.before, st.x0, st.y0, st.x1, st.y1, st.target ? 'Pincel restaurar' : 'Pincel apagar');
  for (let y = st.y0; y < st.y1; y++) S.cov.fill(0, y * S.W + st.x0, y * S.W + st.x1);
  S.lastStrokeEnd = { x: st.last.x, y: st.last.y };
}

/* --- laço --- */
function finishLasso() {
  const L = S.lasso;
  S.lasso = null;
  if (!L || L.pts.length < 3) { requestDraw(); return; }
  commitAdjust();
  const xs = L.pts.map((p) => p[0]), ys = L.pts.map((p) => p[1]);
  const x0 = clamp(Math.floor(Math.min(...xs)) - 1, 0, S.W), x1 = clamp(Math.ceil(Math.max(...xs)) + 1, 0, S.W);
  const y0 = clamp(Math.floor(Math.min(...ys)) - 1, 0, S.H), y1 = clamp(Math.ceil(Math.max(...ys)) + 1, 0, S.H);
  const w = x1 - x0, h = y1 - y0;
  if (w <= 0 || h <= 0) { requestDraw(); return; }
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.beginPath();
  L.pts.forEach(([x, y], i) => (i ? g.lineTo(x - x0, y - y0) : g.moveTo(x - x0, y - y0)));
  g.closePath();
  g.fillStyle = '#fff';
  g.fill();
  const a = g.getImageData(0, 0, w, h).data;
  const before = S.mask.slice();
  const erase = L.mode === 'erase';
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c4 = a[(y * w + x) * 4 + 3];
      if (!c4) continue;
      const i = (y + y0) * S.W + x + x0;
      const m = S.mask[i];
      S.mask[i] = erase ? (m * (255 - c4)) / 255 : m + ((255 - m) * c4) / 255;
    }
  }
  recordRegion(before, x0, y0, x1, y1, erase ? 'Laço apagar' : 'Laço restaurar');
  updateComposite(x0, y0, x1, y1);
}

/* --- varinha --- */
function wandAt(pt) {
  const x = Math.floor(pt.x), y = Math.floor(pt.y);
  if (x < 0 || y < 0 || x >= S.W || y >= S.H) return;
  commitAdjust();
  const res = MaskOps.colorSelect(S.orig, S.W, S.H, x, y, +$('wandTol').value, $('wandContig').checked);
  if (!res) return;
  const before = S.mask.slice();
  const v = effectiveMode() === 'erase' ? 0 : 255;
  for (let yy = res.y0; yy <= res.y1; yy++) {
    for (let xx = res.x0; xx <= res.x1; xx++) {
      const i = yy * S.W + xx;
      if (res.sel[i]) S.mask[i] = v;
    }
  }
  recordRegion(before, res.x0, res.y0, res.x1 + 1, res.y1 + 1, v ? 'Varinha restaurar' : 'Varinha apagar');
  updateComposite(res.x0, res.y0, res.x1 + 1, res.y1 + 1);
}

/* ---------------------------------------------------------- eventos do mouse/caneta */
view.addEventListener('pointerdown', (e) => {
  if (!S.comp || S.busy) return;
  view.setPointerCapture(e.pointerId);
  const pos = { x: e.offsetX, y: e.offsetY };
  S.mouse = pos;
  S.alt = e.altKey; S.shift = e.shiftKey;
  if (e.button === 1 || S.space || S.tool === 'pan' || (e.button === 2)) {
    S.pan = { x: e.clientX, y: e.clientY, ox: S.ox, oy: S.oy };
    updateCursor();
    return;
  }
  if (e.button !== 0) return;
  const pt = toImage(pos.x, pos.y);
  const pressure = e.pointerType === 'pen' ? Math.max(0.05, e.pressure || 0.5) : 1;
  if (S.tool === 'brush') beginStroke(pt, pressure);
  else if (S.tool === 'lasso') S.lasso = { pts: [[pt.x, pt.y]], mode: effectiveMode() };
  else if (S.tool === 'wand') wandAt(pt);
  requestDraw();
});
view.addEventListener('pointermove', (e) => {
  S.mouse = { x: e.offsetX, y: e.offsetY };
  if (!S.comp) return;
  const pt = toImage(e.offsetX, e.offsetY);
  const ix = Math.floor(pt.x), iy = Math.floor(pt.y);
  if (ix >= 0 && iy >= 0 && ix < S.W && iy < S.H) {
    const m = S.mask[iy * S.W + ix];
    $('stPos').textContent = `x ${ix}, y ${iy} · opacidade ${Math.round((m / 255) * 100)}%`;
  } else $('stPos').textContent = '';
  if (S.pan) {
    S.ox = S.pan.ox + (e.clientX - S.pan.x);
    S.oy = S.pan.oy + (e.clientY - S.pan.y);
  } else if (S.stroke) {
    const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ce of events.length ? events : [e]) {
      const p = toImage(ce.offsetX, ce.offsetY);
      const pressure = ce.pointerType === 'pen' ? Math.max(0.05, ce.pressure || 0.5) : 1;
      strokeTo(p, pressure);
    }
  } else if (S.lasso) {
    const last = S.lasso.pts[S.lasso.pts.length - 1];
    if (Math.hypot(pt.x - last[0], pt.y - last[1]) * S.zoom > 2) S.lasso.pts.push([pt.x, pt.y]);
  }
  requestDraw();
});
function pointerEnd() {
  if (S.pan) { S.pan = null; updateCursor(); }
  if (S.stroke) endStroke();
  if (S.lasso) finishLasso();
  requestDraw();
}
view.addEventListener('pointerup', pointerEnd);
view.addEventListener('pointercancel', pointerEnd);
view.addEventListener('pointerleave', () => { S.mouse = null; requestDraw(); });
view.addEventListener('contextmenu', (e) => e.preventDefault());
view.addEventListener('wheel', (e) => {
  if (!S.comp) return;
  e.preventDefault();
  if (e.ctrlKey || !e.shiftKey) {
    const factor = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0018));
    zoomAt(S.zoom * factor, e.offsetX, e.offsetY);
  } else {
    S.ox -= e.deltaY; requestDraw();
  }
}, { passive: false });

/* ---------------------------------------------------------- teclado */
function isTyping(e) {
  const t = e.target;
  if (!t) return false;
  return (t.tagName === 'INPUT' && (t.type === 'number' || t.type === 'text')) || t.tagName === 'SELECT';
}
function setSize(v) {
  $('size').value = clamp(Math.round(v), 1, 800);
  $('sizeOut').textContent = $('size').value + ' px';
  requestDraw();
}
window.addEventListener('keydown', (e) => {
  if (e.key === 'Alt') { e.preventDefault(); S.alt = true; requestDraw(); }
  if (e.key === 'Shift') { S.shift = true; requestDraw(); }
  if (isTyping(e)) return;
  const k = e.key.toLowerCase();
  const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl) {
    if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
    else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); redo(); }
    else if (k === 'o') { e.preventDefault(); openFile(); }
    else if (k === 's') { e.preventDefault(); exportImage(); }
    else if (k === 'v') { e.preventDefault(); pasteImage(); }
    else if (k === 'c' && e.shiftKey) { e.preventDefault(); copyResult(); }
    else if (k === '1') { e.preventDefault(); actualSize(); }
    else if (k === '0') { e.preventDefault(); fit(); }
    return;
  }
  if (e.code === 'Space') { e.preventDefault(); if (!S.space) { S.space = true; updateCursor(); requestDraw(); } return; }
  if (e.repeat && k !== '[' && k !== ']') return;
  switch (k) {
    case 'b': setTool('brush'); break;
    case 'l': setTool('lasso'); break;
    case 'w': setTool('wand'); break;
    case 'h': setTool('pan'); break;
    case 'x': setMode(S.mode === 'erase' ? 'restore' : 'erase'); break;
    case 'e': setMode('erase'); break;
    case 'r': setMode('restore'); break;
    case '0': fit(); break;
    case '1': setView('result'); break;
    case '2': setView('overlay'); break;
    case '3': setView('mask'); break;
    case '4': setView('original'); break;
    case 'c': S.compare = true; $('btnCompare').classList.add('primary'); requestDraw(); break;
    case '[': case '{':
      if (e.shiftKey) { $('hardness').value = Math.max(0, +$('hardness').value - 10); $('hardOut').textContent = $('hardness').value + '%'; requestDraw(); }
      else setSize(brushSize() / 1.15 - 0.5);
      break;
    case ']': case '}':
      if (e.shiftKey) { $('hardness').value = Math.min(100, +$('hardness').value + 10); $('hardOut').textContent = $('hardness').value + '%'; requestDraw(); }
      else setSize(brushSize() * 1.15 + 1);
      break;
    case 'enter': if (S.adjust) applyAdjust(); break;
    case 'escape': if (S.lasso) { S.lasso = null; requestDraw(); } else if (S.adjust) cancelAdjust(); break;
  }
});
window.addEventListener('keyup', (e) => {
  if (e.key === 'Alt') { e.preventDefault(); S.alt = false; requestDraw(); }
  if (e.key === 'Shift') { S.shift = false; requestDraw(); }
  if (e.code === 'Space') { S.space = false; updateCursor(); requestDraw(); }
  if (e.key.toLowerCase() === 'c' && !e.ctrlKey) { S.compare = false; $('btnCompare').classList.remove('primary'); requestDraw(); }
});
window.addEventListener('blur', () => { S.alt = S.shift = S.space = S.compare = false; updateCursor(); requestDraw(); });

/* ---------------------------------------------------------- ajustes da máscara (pré-visualização ao vivo) */
const adjIds = ['low', 'high', 'shift', 'feather'];
function adjValues() {
  let low = +$('low').value, high = +$('high').value;
  if (high <= low) high = low + 1;
  return { low, high, shift: +$('shift').value, featherPx: +$('feather').value };
}
function updateAdjLabels() {
  $('lowOut').textContent = $('low').value;
  $('highOut').textContent = $('high').value;
  const s = +$('shift').value;
  $('shiftOut').textContent = (s > 0 ? '+' : '') + s + ' px';
  $('featherOut').textContent = $('feather').value + ' px';
}
function resetAdjustSliders() {
  $('low').value = 0; $('high').value = 255; $('shift').value = 0; $('feather').value = 0;
  updateAdjLabels();
  $('adjApply').disabled = $('adjCancel').disabled = true;
}
let adjTimer = null, adjRunning = false, adjPending = false;
function scheduleAdjust() {
  if (!S.mask) return;
  if (!S.adjust) S.adjust = { base: S.mask.slice() };
  $('adjApply').disabled = $('adjCancel').disabled = false;
  updateUndoButtons();
  clearTimeout(adjTimer);
  adjTimer = setTimeout(runAdjust, 40);
}
function runAdjust() {
  if (!S.adjust) return;
  if (adjRunning) { adjPending = true; return; }
  adjRunning = true;
  const t0 = performance.now();
  const m = MaskOps.adjust(S.adjust.base, S.W, S.H, adjValues());
  S.mask.set(m);
  updateComposite();
  msg(`Pré-visualização (${Math.round(performance.now() - t0)} ms) – Enter aplica, Esc cancela`);
  adjRunning = false;
  if (adjPending) { adjPending = false; setTimeout(runAdjust, 0); }
}
function applyAdjust() {
  if (!S.adjust) return;
  clearTimeout(adjTimer);
  runAdjust();
  const before = S.adjust.base;
  S.adjust = null;
  pushHistory({ x: 0, y: 0, w: S.W, h: S.H, label: 'Ajustes da máscara', before, after: S.mask.slice() });
  resetAdjustSliders();
  msg('Ajustes aplicados.');
}
function cancelAdjust() {
  if (!S.adjust) return;
  clearTimeout(adjTimer);
  S.mask.set(S.adjust.base);
  S.adjust = null;
  resetAdjustSliders();
  updateComposite();
  updateUndoButtons();
  msg('Ajustes cancelados.');
}
function commitAdjust() { if (S.adjust) applyAdjust(); }
adjIds.forEach((id) => $(id).addEventListener('input', () => { updateAdjLabels(); scheduleAdjust(); }));
$('adjApply').onclick = applyAdjust;
$('adjCancel').onclick = cancelAdjust;

/* ---------------------------------------------------------- operações globais */
async function globalOp(label, fn) {
  if (!S.mask || S.busy) return;
  commitAdjust();
  await withBusy(label + '…', async () => {
    const t0 = performance.now();
    const m = fn();
    replaceMask(m, label);
    msg(`${label} (${((performance.now() - t0) / 1000).toFixed(1)} s)`);
  });
}
$('btnRefine').onclick = () => globalOp('Refinar bordas', () => {
  const { r, eps } = refineParams();
  return MaskOps.guidedRefine(S.orig, S.mask, S.W, S.H, r, eps);
});
$('btnInvert').onclick = () => globalOp('Inverter máscara', () => S.mask.map((v) => 255 - v));
$('btnIslands').onclick = () => globalOp('Limpar ruído', () =>
  MaskOps.removeIslands(S.mask, S.W, S.H, Math.max(64, Math.round(S.W * S.H * 0.0004))));
$('btnResetAI').onclick = () => { if (S.aiMask) globalOp('Voltar à IA', () => S.aiMask.slice()); };
$('gfR').addEventListener('input', () => ($('gfROut').textContent = +$('gfR').value ? $('gfR').value + ' px' : 'auto'));
$('gfE').addEventListener('input', () => ($('gfEOut').textContent = $('gfE').value));

/* ---------------------------------------------------------- exportação */
function hexToRgb(h) { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }

function buildOutput() {
  commitAdjust();
  const W = S.W, H = S.H, N = W * H, m = S.mask;
  const format = $('format').value;
  let bg = $('expBgOn').checked ? hexToRgb($('expBg').value) : null;
  if (format === 'jpg' && !bg) bg = [255, 255, 255];
  const src = $('decontam').checked ? MaskOps.decontaminate(S.orig, m, W, H) : S.orig;

  // área de recorte
  let x0 = 0, y0 = 0, x1 = W, y1 = H;
  if ($('trim').checked) {
    x0 = W; y0 = H; x1 = 0; y1 = 0;
    for (let y = 0; y < H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        if (m[row + x] && S.orig[(row + x) * 4 + 3]) {
          if (x < x0) x0 = x; if (x >= x1) x1 = x + 1;
          if (y < y0) y0 = y; if (y >= y1) y1 = y + 1;
        }
      }
    }
    if (x1 <= x0) { x0 = 0; y0 = 0; x1 = W; y1 = H; }
    const pad = Math.max(0, +$('trimPad').value || 0);
    x0 -= pad; y0 -= pad; x1 += pad; y1 += pad;
  }
  const ow = x1 - x0, oh = y1 - y0;
  const out = new Uint8Array(ow * oh * 4);
  if (bg) for (let i = 0; i < ow * oh; i++) { out[i * 4] = bg[0]; out[i * 4 + 1] = bg[1]; out[i * 4 + 2] = bg[2]; out[i * 4 + 3] = 255; }
  for (let y = Math.max(0, y0); y < Math.min(H, y1); y++) {
    for (let x = Math.max(0, x0); x < Math.min(W, x1); x++) {
      const i = y * W + x, p = i * 4;
      const q = ((y - y0) * ow + (x - x0)) * 4;
      const a = (m[i] * S.orig[p + 3] + 127) / 255 | 0;
      if (bg) {
        const t = a / 255;
        out[q] = src[p] * t + bg[0] * (1 - t) + 0.5;
        out[q + 1] = src[p + 1] * t + bg[1] * (1 - t) + 0.5;
        out[q + 2] = src[p + 2] * t + bg[2] * (1 - t) + 0.5;
        out[q + 3] = 255;
      } else if (a) {
        out[q] = src[p]; out[q + 1] = src[p + 1]; out[q + 2] = src[p + 2]; out[q + 3] = a;
      }
    }
  }
  return { rgba: out, width: ow, height: oh, format, channels: 4 };
}

async function exportImage() {
  if (!S.mask || S.busy) return;
  let payload;
  await withBusy('Preparando exportação…', async () => { payload = buildOutput(); });
  if (!payload) return;
  const saved = await window.api.saveImage(payload);
  if (saved) msg(`Salvo: ${saved} (${payload.width} × ${payload.height} px)`);
}
async function exportMask() {
  if (!S.mask || S.busy) return;
  commitAdjust();
  const saved = await window.api.saveImage({ rgba: S.mask, width: S.W, height: S.H, channels: 1, format: 'png', suffix: '_mascara', title: 'Exportar máscara' });
  if (saved) msg(`Máscara salva: ${saved}`);
}
async function copyResult() {
  if (!S.mask || S.busy) return;
  await withBusy('Copiando…', async () => {
    const p = buildOutput();
    await window.api.copyImage({ ...p, format: 'png' });
  });
  msg('Resultado copiado para a área de transferência.');
}

/* ---------------------------------------------------------- UI: ligações */
$('btnOpen').onclick = () => openFile();
$('btnPaste').onclick = pasteImage;
$('btnAI').onclick = runAI;
$('btnUndo').onclick = undo;
$('btnRedo').onclick = redo;
$('btnFit').onclick = fit;
$('btn100').onclick = actualSize;
$('btnExport').onclick = exportImage;
$('btnExport2').onclick = exportImage;
$('btnExportMask').onclick = exportMask;
$('btnCopy').onclick = copyResult;

const cmp = $('btnCompare');
cmp.addEventListener('pointerdown', () => { S.compare = true; requestDraw(); });
['pointerup', 'pointerleave'].forEach((ev) => cmp.addEventListener(ev, () => { S.compare = false; requestDraw(); }));

function setView(v) {
  S.viewMode = v;
  document.querySelectorAll('#viewModes [data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === v));
  if (v !== 'original') updateComposite();
  requestDraw();
}
document.querySelectorAll('#viewModes [data-view]').forEach((b) => (b.onclick = () => setView(b.dataset.view)));
document.querySelectorAll('#tools [data-tool]').forEach((b) => (b.onclick = () => setTool(b.dataset.tool)));
document.querySelectorAll('#modeSwitch [data-mode]').forEach((b) => (b.onclick = () => setMode(b.dataset.mode)));

document.querySelectorAll('#previewBg [data-bg]').forEach((b) => (b.onclick = () => {
  S.previewBg = b.dataset.bg;
  document.querySelectorAll('#previewBg [data-bg]').forEach((x) => x.classList.toggle('active', x === b));
  requestDraw();
}));
$('previewColor').addEventListener('input', (e) => {
  S.previewBg = e.target.value;
  document.querySelectorAll('#previewBg [data-bg]').forEach((x) => x.classList.remove('active'));
  if (S.viewMode !== 'result') setView('result');
  requestDraw();
});

$('size').addEventListener('input', () => setSize(+$('size').value));
$('hardness').addEventListener('input', () => { $('hardOut').textContent = $('hardness').value + '%'; requestDraw(); });
$('strength').addEventListener('input', () => ($('strOut').textContent = $('strength').value + '%'));
$('smartTol').addEventListener('input', () => ($('smartTolOut').textContent = $('smartTol').value));
$('wandTol').addEventListener('input', () => ($('wandTolOut').textContent = $('wandTol').value));
const syncSmart = () => document.querySelectorAll('.smartOnly').forEach((el) => el.classList.toggle('hidden', !$('smart').checked));
$('smart').addEventListener('change', syncSmart);
syncSmart();

// arrastar e soltar
['dragenter', 'dragover'].forEach((ev) => stage.addEventListener(ev, (e) => { e.preventDefault(); stage.classList.add('dragover'); }));
['dragleave', 'drop'].forEach((ev) => stage.addEventListener(ev, (e) => { e.preventDefault(); stage.classList.remove('dragover'); }));
stage.addEventListener('drop', (e) => {
  const f = e.dataTransfer.files && e.dataTransfer.files[0];
  if (!f) return;
  const p = window.api.pathForFile(f);
  if (p) openFile(p);
});
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => e.preventDefault());

/* ---------------------------------------------------------- atualizações */
let manualCheck = false;
function renderUpdate(u) {
  if (!u) return;
  $('stVersion').textContent = 'v' + u.version;
  const banner = $('updateBanner'), text = $('updateText'), btn = $('updateAction');
  let show = false, label = '', action = null;
  switch (u.status) {
    case 'downloading':
      show = true;
      text.textContent = `Baixando versão ${u.newVersion}… ${Math.round(u.percent || 0)}%`;
      break;
    case 'ready':
      show = true;
      text.textContent = `Versão ${u.newVersion} pronta.`;
      label = 'Reiniciar e atualizar';
      action = () => window.api.installUpdate();
      break;
    case 'available-portable':
      show = true;
      text.textContent = `Nova versão ${u.newVersion} disponível.`;
      label = 'Baixar';
      action = () => window.api.openReleases();
      break;
    case 'latest':
      if (manualCheck) msg(`Você está na versão mais recente (v${u.version}).`);
      break;
    case 'error':
      if (manualCheck) msg('Não foi possível verificar atualizações: ' + u.message);
      break;
    case 'dev':
      if (manualCheck) msg('Atualizações automáticas só funcionam no app instalado.');
      break;
  }
  if (u.status !== 'checking') manualCheck = false;
  banner.classList.toggle('hidden', !show);
  btn.classList.toggle('hidden', !action);
  btn.textContent = label;
  btn.onclick = action;
}
window.api.onUpdate(renderUpdate);
window.api.getUpdate().then(renderUpdate);
$('stVersion').addEventListener('click', (e) => {
  e.preventDefault();
  manualCheck = true;
  msg('Verificando atualizações…');
  window.api.checkUpdate();
});

new ResizeObserver(resizeCanvas).observe(stage);
resizeCanvas();
setTool('brush');
updateAdjLabels();
