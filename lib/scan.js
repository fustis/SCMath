'use strict';
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { detectGrid, detectTradeGrid, segmentTiles } = require('./grid');
const { loadCatalog, loadIconDescs, matchTile, ROOT, loadCustomItems, addCustomItem } = require('./recognize');
const { DATA_DIR } = require('./paths');

// ---------- OCR pool ----------
let ocrPoolPromise = null;
function createPool(size) {
  const { createWorker } = require('tesseract.js');
  const cacheDir = path.join(DATA_DIR, 'tess-cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const workers = [];
  const idle = [];
  const queue = [];
  let creating = 0;
  async function spawn() {
    creating++;
    try {
      const w = await createWorker('rus+eng', 1, { cachePath: cacheDir, logger: () => {} });
      workers.push(w);
      idle.push(w);
      drain();
    } finally { creating--; }
  }
  function drain() {
    while (queue.length && idle.length) {
      const job = queue.shift();
      const w = idle.shift();
      job.w.then(async () => {
        try { const r = await w.recognize(job.buf, job.opts, job.full ? { text: true, blocks: true } : { text: true }); job.resolve(job.full ? r.data : (r.data.text || '')); }
        catch (e) { job.reject(e); }
        finally { idle.push(w); drain(); }
      });
    }
  }
  const ready = (async () => { for (let i = 0; i < size; i++) await spawn(); })();
  return {
    ready,
    recognize(buf, opts) {
      return new Promise((resolve, reject) => { queue.push({ buf, opts, resolve, reject, w: ready, full: false }); drain(); });
    },
    recognizeData(buf, opts) {
      return new Promise((resolve, reject) => { queue.push({ buf, opts, resolve, reject, w: ready, full: true }); drain(); });
    },
    async terminate() { await Promise.all(workers.map(w => w.terminate())); },
  };
}
function getPool() {
  if (!ocrPoolPromise) ocrPoolPromise = createPool(Number(process.env.OCR_WORKERS || 3));
  return ocrPoolPromise;
}

async function ocrRegion(pngBuf, region, scale, mode, psm, whitelist) {
  const { x, y, w, h } = region;
  if (w < 3 || h < 3) return '';
  let s = sharp(pngBuf).extract({ left: x, top: y, width: w, height: h }).resize(w * scale, h * scale, { kernel: 'lanczos3' }).grayscale();
  if (mode === 'count') s = s.threshold(120).negate();
  else if (/^thr\d+$/.test(mode)) s = s.threshold(parseInt(mode.slice(3), 10)).negate();
  else if (mode === 'weight') s = s.linear(1.6, -70);
  else if (mode === 'wthr') s = s.threshold(150).negate();
  else if (mode === 'name') s = s.linear(1.8, -90);
  else s = s.normalise();
  const buf = await s.png().toBuffer();
  const opts = {};
  if (psm) opts.tessedit_pageseg_mode = String(psm);
  if (whitelist) opts.tessedit_char_whitelist = whitelist;
  const pool = await getPool();
  const text = await pool.recognize(buf, opts);
  return text.replace(/\s+/g, ' ').trim();
}

// ---------- parsers ----------
function parseCount(text) {
  const raw = text || '';
  const t = raw.replace(/\s+/g, '');
  if (!t) return { qty: 1, durability: null, raw, valid: true, empty: true };
  const xm = t.match(/(\d{1,4})[xхXХ×]/);
  if (xm) {
    const q = parseInt(xm[1], 10);
    if (q >= 1 && q < 10000) return { qty: q, durability: null, raw, valid: true, empty: false };
  }
  if (/%/.test(t)) {
    const pm = t.match(/(\d{1,3})/);
    if (pm) {
      let p = parseInt(pm[1], 10);
      if (p > 100 && p < 1000) p = Math.floor(p / 10);
      if (p >= 1 && p <= 100) return { qty: 1, durability: p, raw, valid: true, empty: false };
    }
  }
  return { qty: 1, durability: null, raw, valid: false, empty: false };
}

function parseWeight(text) {
  const raw = text || '';
  const t = raw.replace(/\s+/g, '').replace(/,/g, '.');
  const m = t.match(/(\d+(?:\.\d+)?)(кг|kg|к|k|г|g)?/i);
  if (!m) return { kg: null, raw };
  const v = parseFloat(m[1]);
  const unit = (m[2] || '').toLowerCase();
  if (!isFinite(v) || v <= 0) return { kg: null, raw };
  if (unit === 'кг' || unit === 'kg' || unit === 'к' || unit === 'k') return { kg: v, raw };
  if (unit === 'г' || unit === 'g') {
    if (v < 10 && /\./.test(t)) return { kg: v, raw }; // "1,6 г" = 1,6 кг
    return { kg: v / 1000, raw };
  }
  // "200 г"/"800 г" is often OCR-read as "2007"/"8007": unit letter г -> 7/9/1
  if (/^[1-9]\d{2}[179]$/.test(t) && v >= 1000 && v <= 9999) return { kg: v / 10000, raw };
  if (v >= 30) return { kg: v / 1000, raw };
  return { kg: v, raw };
}

// ---------- quantity refinement ----------
const COUNT_VARIANTS = [
  { w: 36, dy: 1, h: 19, scale: 4, mode: 'thr120' },
  { w: 32, dy: 0, h: 16, scale: 4, mode: 'thr140' },
  { w: 28, dy: 0, h: 16, scale: 5, mode: 'thr160' },
  { w: 26, dy: 0, h: 16, scale: 4, mode: 'thr160' },
  { w: 24, dy: 0, h: 16, scale: 4, mode: 'thr120' },
  { w: 20, dy: 0, h: 16, scale: 4, mode: 'thr120' },
];
const WEIGHT_VARIANTS = [
  { w: 50, h: 14, dy: 18, scale: 4, mode: 'weight' },
  { w: 50, h: 14, dy: 18, scale: 5, mode: 'wthr' },
  { w: 52, h: 13, dy: 18, scale: 4, mode: 'weight' },
  { w: 52, h: 13, dy: 18, scale: 4, mode: 'wthr' },
  { w: 42, h: 13, dy: 15, scale: 4, mode: 'weight' },
  { w: 42, h: 14, dy: 16, scale: 4, mode: 'weight' },
];

async function ocrCountVariant(pngBuf, tile, idx, scale = 1, up = null) {
  const v = COUNT_VARIANTS[idx];
  const w = tile.x1 - tile.x0 + 1, h = tile.y1 - tile.y0 + 1;
  const ew = Math.max(8, Math.round(v.w * scale));
  const eh = Math.max(6, Math.round(v.h * scale));
  const dy = Math.round(v.dy * scale);
  const us = up || v.scale;
  try {
    return await ocrRegion(pngBuf, { x: Math.max(tile.x0, tile.x1 - ew + 1), y: tile.y0 + dy, w: Math.min(ew, w), h: Math.min(eh, h) }, us, v.mode, 7, '0123456789xXхХ%');
  } catch (e) { return ''; }
}
async function ocrWeightVariant(pngBuf, tile, idx, scale = 1, up = null) {
  const v = WEIGHT_VARIANTS[idx];
  const w = tile.x1 - tile.x0 + 1;
  const ew = Math.max(10, Math.round(v.w * scale));
  const eh = Math.max(6, Math.round(v.h * scale));
  const dy = Math.round(v.dy * scale);
  const us = up || v.scale;
  try {
    return await ocrRegion(pngBuf, { x: tile.x0 + Math.max(1, Math.round(scale)), y: tile.y1 - dy, w: Math.min(ew, w - 2), h: eh }, us, v.mode, 7, '0123456789,. кг');
  } catch (e) { return ''; }
}

function fitItemQty(weightKg, unitWeight) {
  if (!(weightKg > 0) || !(unitWeight > 0)) return null;
  const exact = weightKg / unitWeight;
  const q = Math.round(exact);
  if (q < 1 || q > 99999) return null;
  const residual = Math.abs(weightKg - q * unitWeight) / (q * unitWeight);
  return { q, residual };
}

function medianNum(arr) {
  const s = arr.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function consensusQty(countVals, weightVals, unitWeight) {
  const counts = countVals.filter(c => c.cnt.valid && !c.cnt.empty).map(c => c.cnt.qty);
  // unanimous count across multiple OCR variants is reliable
  if (counts.length >= 2 && new Set(counts).size === 1) return counts[0];
  const score = new Map();
  const add = (q, pts) => { if (q >= 1 && q <= 9999) score.set(q, (score.get(q) || 0) + pts); };
  for (const q of counts) add(q, 1);
  const wByQ = new Map();
  let primaryQ = null, primaryRes = Infinity;
  for (let i = 0; i < weightVals.length; i++) {
    const wv = weightVals[i];
    if (wv.kg == null || !(wv.kg > 0) || !(unitWeight > 0)) continue;
    const f = fitItemQty(wv.kg, unitWeight);
    if (!f || f.q > 9999 || f.residual > 0.035) continue;
    if (i === 0) { primaryQ = f.q; primaryRes = f.residual; }
    const pts = (f.residual <= 0.015 ? 2 : 1) * (wv.w || 1);
    const e = wByQ.get(f.q) || { votes: 0, n: 0 };
    e.votes += pts; e.n += 1; wByQ.set(f.q, e);
  }
  let bestWeight = null;
  for (const [q, e] of wByQ) {
    // A single stray weight reading must not beat several agreeing count readings.
    const trusted = (primaryQ === q && primaryRes <= 0.035) || e.n >= 2;
    if (!trusted) continue;
    add(q, e.votes);
    if (!bestWeight || e.n > bestWeight.n) bestWeight = { q, residual: e.n >= 2 ? 0.01 : primaryRes, n: e.n };
  }
  if (!score.size) return null;
  let bestQ = null, bestScore = -1;
  for (const [q, sc] of score) {
    if (sc > bestScore) { bestQ = q; bestScore = sc; }
  }
  // tie-break using the closest weight fit
  const tied = [...score.entries()].filter(([, sc]) => sc === bestScore).map(([q]) => q);
  if (tied.length > 1 && bestWeight && tied.includes(bestWeight.q)) return bestWeight.q;
  return tied.length ? Math.min(...tied) : bestQ;
}

// ---------- names ----------
function normalizeName(s) {
  return (s || '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/g, ' ').trim();
}

function levenshtein(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n; if (!n) return m;
  let prev = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

function similarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const d = levenshtein(a, b);
  return 1 - d / Math.max(a.length, b.length);
}

function resolveNameCandidates(nameText, catalogItems) {
  let t = normalizeName(nameText).replace(/\bс\.{0,2}$/, '').trim();
  t = t.replace(/\s+/g, ' ');
  if (!t || t.length < 3) return [];
  const out = [];
  for (const it of catalogItems) {
    const n = normalizeName(it.name);
    let score = 0;
    if (n === t) score = 1;
    else if (n.startsWith(t) || t.startsWith(n)) score = 0.95;
    else if (n.includes(t)) score = 0.9;
    else {
      const s = similarity(n, t);
      // token containment
      const tt = t.split(' ').filter(x => x.length > 1);
      const nn = n.split(' ');
      let hit = 0;
      for (const tok of tt) if (nn.some(w => (w.length >= 3 && tok.length >= 3) ? (w.startsWith(tok) || tok.startsWith(w)) : w === tok)) hit++;
      const frac = tt.length ? hit / tt.length : 0;
      score = Math.max(s, frac * 0.85);
    }
    if (score >= 0.62) out.push({ it, score });
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, 6);
}

function itemById(id) {
  const { byId } = loadCatalog();
  return byId.get(id) || null;
}


// ---------- trade window OCR parser ----------
const GIFT_ADJ = [
  ['огромн', 'Огромный подарок'],
  ['больш', 'Большой подарок'],
  ['маленьк', 'Маленький подарок'],
  ['обычн', 'Обычный подарок'],
  ['скромн', 'Скрытный подарок'],
  ['средн', 'Средний подарок'],
];
function matchGiftAdj(word) {
  const n = normalizeName(word);
  if (!n) return null;
  for (const [stem, name] of GIFT_ADJ) {
    if (name === 'Скрытный подарок') continue;
    if (n.startsWith(stem)) return name;
  }
  let best = null, bs = 0;
  for (const [stem, name] of GIFT_ADJ) {
    if (name === 'Скрытный подарок') continue;
    const s = similarity(n, stem + 'ый');
    if (s > bs) { bs = s; best = name; }
  }
  return bs >= 0.62 ? best : null;
}
function isWeightWord(w) {
  const t = w.text.replace(/\s+/g, '');
  if (!/^\d+[.,]?\d*[^\d\s]{0,3}$/.test(t)) return false;
  if (!/[гrкгkg]/i.test(t)) return false;
  return parseWeight(t).kg != null;
}
async function ocrWordsPass(pngBuf, W, H, scale, mode, psm) {
  let s = sharp(pngBuf).resize(W * scale, H * scale, { kernel: 'lanczos3' }).grayscale();
  s = mode === 'thr' ? s.threshold(150).negate() : s.normalise();
  const buf = await s.png().toBuffer();
  const pool = await getPool();
  const data = await pool.recognizeData(buf, { tessedit_pageseg_mode: String(psm) });
  const words = [];
  const add = (w) => {
    const text = (w.text || '').trim();
    if (!text) return;
    if (w.confidence != null && w.confidence < 35) return;
    const b = w.bbox;
    if (!b) return;
    words.push({ text, x: b.x0 / scale, y: b.y0 / scale, x1: b.x1 / scale, y1: b.y1 / scale, conf: w.confidence || 50 });
  };
  for (const bl of data.blocks || []) for (const p of bl.paragraphs || []) for (const l of p.lines || []) for (const w of l.words || []) add(w);
  if (!words.length && Array.isArray(data.words)) for (const w of data.words) add(w);
  return words;
}

async function parseTradePass(words, pngBuf, W, H) {
  const countRe = /^(\d{1,4})[xхXХ×]$/;
  const counts = [];
  for (const w of words) {
    const t = w.text.replace(/\s+/g, '');
    const m = t.match(countRe);
    if (!m) continue;
    const q = parseInt(m[1], 10);
    if (q >= 1 && q <= 9999) counts.push({ ...w, qty: q, used: false });
  }
  const entries = [];
  // named gifts (e.g. "Большой подарок")
  const podWords = words.filter(w => normalizeName(w.text).includes('подар'));
  for (const pw of podWords) {
    let adj = null, name = null;
    const py = (pw.y + pw.y1) / 2;
    for (const w of words) {
      if (w === pw) continue;
      const wy = (w.y + w.y1) / 2;
      if (Math.abs(wy - py) > 16) continue;
      if (w.x1 > pw.x + 8) continue;
      const gap = pw.x - w.x1;
      if (gap < -8 || gap > 48) continue;
      const nm = matchGiftAdj(w.text);
      if (nm && (!adj || gap < pw.x - adj.x1)) { adj = w; name = nm; }
    }
    if (!adj) continue;
    let best = null, bs = 1e9;
    for (const c of counts) {
      if (c.used) continue;
      const cx = (c.x + c.x1) / 2, cy = (c.y + c.y1) / 2;
      if (cx < adj.x + 25) continue;
      if (cx < (adj.x + pw.x1) / 2) continue;
      if (cx > pw.x1 + 35) continue;
      if (cy > pw.y + 10 || cy < pw.y - 60) continue;
      const dist = Math.abs(cy - (Math.min(adj.y, pw.y) - 15)) + Math.abs(cx - (pw.x1 - 10)) * 0.4;
      if (dist < bs) { bs = dist; best = c; }
    }
    let qty = 1;
    if (best) { qty = best.qty; best.used = true; }
    entries.push({
      name, qty, named: true, conf: Math.max(pw.conf, adj.conf),
      cx: (adj.x + pw.x1) / 2, cy: Math.min(adj.y, pw.y) + 55,
      bbox: { x0: adj.x - 8, y0: (best ? best.y : adj.y) - 8, x1: pw.x1 + 12, y1: pw.y + 120 },
    });
  }
  // unnamed gift tiles (icon + count + weight)
  for (const c of counts) {
    if (c.used) continue;
    if (c.x < 55 || c.x > W - 5) continue; // ignore clipped left strip
    let wb = null, bd = 1e9;
    for (const w of words) {
      if (!isWeightWord(w)) continue;
      if (w.y < c.y + 15) continue;
      if (w.x > c.x + 10) continue;
      const dx = c.x - w.x, dy = w.y - c.y1;
      if (dx > 150 || dx < -120) continue;
      if (dy > 85) continue;
      const wy = (w.y + w.y1) / 2;
      const d = Math.abs(wy - (c.y + 55)) + Math.abs(dx - 60) * 0.5;
      if (d < bd) { bd = d; wb = w; }
    }
    if (!wb) continue;
    const y0 = Math.round(c.y - 7), y1 = Math.round(wb.y1 + 6);
    const h = y1 - y0;
    if (h < 55 || h > 100) continue;
    const x1 = Math.round(c.x1 + 3), x0 = x1 - Math.round(h * 1.96);
    if (x0 < 0 || x1 > W || y0 < 0 || y1 > H) continue;
    const wkg = parseWeight(wb.text).kg;
    const perUnit = (wkg != null && c.qty > 0) ? wkg / c.qty : null;
    if (perUnit != null && Math.abs(perUnit - 0.2) > 0.05) continue;
    const tile = { c0: 0, c1: 1, r0: 0, r1: 0, x0, y0, x1, y1, partial: false, fullY1: y1 };
    let res = [];
    try { res = await matchTile(pngBuf, tile, it => /подарок/i.test(it.name), 3); } catch (e) { res = []; }
    if (!res.length) continue;
    const top = res[0];
    if (!(top.score >= 0.62)) continue;
    c.used = true;
    entries.push({
      name: top.it.name, qty: c.qty, named: false, conf: c.conf, item: top.it, score: top.score,
      cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, bbox: { x0, y0, x1, y1 },
    });
  }
  return entries;
}

async function scanTradeImage(pngBuf, W, H) {
  let all = [];
  for (const [mode, psm] of [['norm', 11], ['thr', 11]]) {
    try {
      const words = await ocrWordsPass(pngBuf, W, H, 2, mode, psm);
      const es = await parseTradePass(words, pngBuf, W, H);
      all = all.concat(es);
    } catch (e) { /* ignore pass */ }
  }
  if (!all.length) return null;
  // merge duplicates from the two passes
  const merged = [];
  for (const e of all) {
    const ex = merged.find(m => normalizeName(m.name) === normalizeName(e.name) && Math.abs(m.cx - e.cx) < 80 && Math.abs(m.cy - e.cy) < 80);
    if (!ex) { merged.push({ ...e }); continue; }
    if (e.named && !ex.named) { ex.named = true; ex.bbox = e.bbox; }
    if ((e.conf || 0) > (ex.conf || 0)) { ex.conf = e.conf; if (!ex.qty || ex.qty === 1) ex.qty = e.qty; }
    if ((e.score || 0) > (ex.score || 0)) ex.score = e.score;
  }
  const catalog = loadCatalog().items;
  const custom = loadCustomItems();
  const tiles = [];
  let idx = 0;
  for (const e of merged) {
    const nn = normalizeName(e.name);
    const cat = catalog.find(c => normalizeName(c.name) === nn);
    const cus = custom.find(c => normalizeName(c.name) === nn);
    const item = {
      id: cat ? cat.id : (cus ? cus.id : 'gift:' + nn),
      name: e.name,
      weight: cat && cat.weight != null ? cat.weight : 0.2,
      custom: !!cus,
    };
    tiles.push({
      c0: idx, r0: 0, c1: idx, r1: 0,
      x0: e.bbox.x0, y0: e.bbox.y0, x1: e.bbox.x1, y1: e.bbox.y1,
      partial: false, fullY1: e.bbox.y1,
      qty: e.qty, durability: null, countText: e.qty + 'x', weightText: '', weightKg: null,
      nameText: e.name, catText: '', item, score: e.score || 1, alternatives: [],
    });
    idx++;
  }
  return tiles;
}

function gridPlausible(g) {
  if (!g || !g.cols || !g.rows || g.cols.length < 3 || g.rows.length < 3) return false;
  const ratio = g.rowPitch / g.colPitch;
  return ratio >= 0.78 && ratio <= 1.32;
}
function detectBestGrid(rgb, W, H) {
  const gi = detectGrid(rgb, W, H);
  if (gridPlausible(gi)) return gi;
  const gt = detectTradeGrid(rgb, W, H);
  return gridPlausible(gt) ? gt : null;
}

// ---------- main ----------
async function scanInventory(imageBuf, opts = {}) {
  const meta = await sharp(imageBuf).metadata();
  const W = meta.width, H = meta.height;
  const { data } = await sharp(imageBuf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  // ensure raw RGB for grid detection
  const rgb = Buffer.alloc(W * H * 3);
  for (let i = 0, j = 0; i < W * H * 4; i += 4, j += 3) {
    rgb[j] = Math.round(data[i] * (data[i + 3] / 255));
    rgb[j + 1] = Math.round(data[i + 1] * (data[i + 3] / 255));
    rgb[j + 2] = Math.round(data[i + 2] * (data[i + 3] / 255));
  }
  const pngBuf0 = await sharp(imageBuf).png().toBuffer();
  let grid = detectBestGrid(rgb, W, H);
  if (!grid) {
    const tradeTiles = await scanTradeImage(pngBuf0, W, H);
    if (tradeTiles && tradeTiles.length) return { width: W, height: H, grid: null, tiles: tradeTiles, mode: 'trade' };
    throw new Error('Не нашёл сетку инвентаря на скриншоте');
  }
  let curRgb = rgb, curW = W, curH = H;
  let baseCol = grid.type === 'trade' ? 74 : 64;
  let baseRow = grid.type === 'trade' ? 76 : 66;
  let scale = ((grid.colPitch / baseCol) + (grid.rowPitch / baseRow)) / 2;
  let pngBuf = pngBuf0;
  let tiles;
  if (scale < 0.9 || scale > 1.35) {
    // Normalize non-standard UI scale (HiDPI 125-250%, tiny screenshots) to baseline 1x.
    const nw = Math.max(1, Math.round(W / scale));
    const nh = Math.max(1, Math.round(H / scale));
    pngBuf = await sharp(imageBuf).resize(nw, nh, { kernel: 'lanczos3' }).png().toBuffer();
    const f = 1 / scale;
    const sc = (v) => Math.round(v * f);
    tiles = segmentTiles(rgb, W, H, grid).tiles.map(t => ({ ...t, x0: sc(t.x0), y0: sc(t.y0), x1: sc(t.x1), y1: sc(t.y1), fullY1: sc(t.fullY1) }));
    scale = 1;
  } else {
    tiles = segmentTiles(rgb, W, H, grid).tiles;
  }
  // drop empty locked slots in a clipped partial row
  tiles = tiles.filter(tile => {
    if (!tile.partial) return true;
    let mean = 0, sum2 = 0, n = 0;
    for (let y = tile.y0 + 2; y <= tile.y1 - 2; y++) {
      for (let x = tile.x0 + 3; x <= tile.x1 - 3; x++) {
        const i = (y * curW + x) * 3;
        const b = (curRgb[i] + curRgb[i + 1] + curRgb[i + 2]) / 3;
        mean += b; sum2 += b * b; n++;
      }
    }
    mean /= n; const sd = Math.sqrt(Math.max(0, sum2 / n - mean * mean));
    return sd >= 22;
  });
  const ocrUp = Math.max(4, Math.round(4 / scale));
  const S = (v) => Math.max(1, Math.round(v * scale));
  const { items: catalogItems } = loadCatalog();
  const customItems = loadCustomItems().map(c => ({ id: c.id, name: c.name, category: 'custom', weight: c.weight != null ? c.weight : null, custom: true }));
  const allNamedItems = catalogItems.concat(customItems);
  await loadIconDescs();
  const out = [];
  for (const tile of tiles) {
    const w = tile.x1 - tile.x0 + 1, h = tile.y1 - tile.y0 + 1;
    const cols = tile.c1 - tile.c0 + 1;
    // Count & weight OCR
    let countText = '', cnt = { qty: 1, durability: null, valid: true, empty: true };
    let weightText = '', weightKg = null;
    try {
      countText = await ocrCountVariant(pngBuf, tile, 0, scale, ocrUp);
      cnt = parseCount(countText);
    } catch (e) { /* ignore */ }
    if (!cnt.valid || cnt.empty) {
      // a quick second look before identification
      for (let i = 1; i < COUNT_VARIANTS.length; i++) {
        const t = await ocrCountVariant(pngBuf, tile, i, scale, ocrUp);
        const p = parseCount(t);
        if (p.valid && !p.empty) { countText = t; cnt = p; break; }
      }
    }
    if (!tile.partial) {
      try {
        weightText = await ocrWeightVariant(pngBuf, tile, 0, scale, ocrUp);
        weightKg = parseWeight(weightText).kg;
      } catch (e) { /* ignore */ }
    }
    let nameText = '', catText = '';
    if (!tile.partial && h >= S(90) && w >= S(90)) {
      try {
        const nw = w - S(6);
        if (nw >= 8) nameText = await ocrRegion(pngBuf, { x: tile.x0 + S(2), y: tile.y0 + S(19), w: nw, h: S(22) }, ocrUp, 'name', 7, '');
        const cw = Math.min(S(110), w - S(45));
        if (cw >= 8) catText = await ocrRegion(pngBuf, { x: tile.x0 + S(2), y: tile.y0 + S(2), w: cw, h: S(17) }, Math.max(2, Math.round(3 / scale)), 'text', 7, '');
      } catch (e) { /* ignore */ }
    }
    if (!tile.partial && !countText.trim() && weightKg == null && !nameText.trim() && !/\d/.test(weightText)) {
      continue; // empty locked slot
    }
    let item = null, score = 0, alternatives = [];
    const perUnit = (weightKg != null && cnt.qty > 0) ? weightKg / cnt.qty : null;
    const nameCands = cols >= 2 ? resolveNameCandidates(nameText, allNamedItems) : [];
    try {
      if (nameCands.length) {
        const bestScore = nameCands[0].score;
        const close = nameCands.filter(n => n.score >= bestScore - 0.05);
        if (close.length === 1) {
          item = close[0].it; score = close[0].score;
        } else {
          const set = new Set(close.map(n => n.it.id));
          const res = await matchTile(pngBuf, tile, it => set.has(it.id), 4);
          if (res.length) {
            item = res[0].it; score = res[0].score;
            alternatives = res.map(r => ({ id: r.it.id, name: r.it.name, score: r.score }));
          } else {
            item = close[0].it; score = close[0].score;
          }
        }
      } else {
        const perUnit = (weightKg != null && cnt.qty > 0) ? weightKg / cnt.qty : null;
        let candFilter = null;
        if (perUnit != null) {
          const tol = Math.max(0.012, perUnit * 0.15);
          candFilter = it => {
            if (it.custom) return true; // span already checked; count OCR can be wrong
            if (it.weight == null) return false;
            if (Math.abs(it.weight - perUnit) <= tol) return true;
            if (!(weightKg > 0) || !(it.weight > 0)) return false;
            const q = Math.round(weightKg / it.weight);
            if (q < 1 || q > 9999) return false;
            return Math.abs(weightKg - q * it.weight) / (q * it.weight) <= 0.05;
          };
        }
        let res = await matchTile(pngBuf, tile, candFilter, 4);
        if (res.length) alternatives = res.map(r => ({ id: r.it.id, name: r.it.name, score: r.score }));
        let accepted = false;
        if (res.length) {
          const top = res[0];
          if (top.score >= 0.55 && (top.score >= 0.75 || (top.score - (res[1]?.score ?? 0) >= 0.06 && !top.it.custom))) {
            item = top.it; score = top.score; accepted = true;
          } else if (top.it.custom && top.score >= 0.75) {
            item = top.it; score = top.score; accepted = true;
          }
        }
        if (!accepted) {
          const resAll = await matchTile(pngBuf, tile, null, 4);
          if (resAll.length) {
            const top = resAll[0];
            if (top.score >= 0.72 || (top.it.custom && top.score >= 0.75)) {
              item = top.it; score = top.score;
              alternatives = resAll.map(r => ({ id: r.it.id, name: r.it.name, score: r.score }));
            } else if (!alternatives.length) {
              alternatives = resAll.map(r => ({ id: r.it.id, name: r.it.name, score: r.score }));
            }
          }
        }
      }
    } catch (e) { /* ignore */ }
    // Refine quantity using weight/count consensus
    let finalQty = cnt.qty;
    if (!cnt.durability) {
      const unitW = item && item.weight > 0 ? item.weight : null;
      if (unitW != null && !tile.partial) {
        const f0 = weightKg != null ? fitItemQty(weightKg, unitW) : null;
        const cValid = cnt.valid && !cnt.empty;
        if (cValid && f0 && f0.q === cnt.qty && f0.residual <= 0.04) {
          finalQty = cnt.qty;
        } else if (!cValid && cnt.empty && f0 && f0.q === 1 && f0.residual <= 0.03) {
          finalQty = 1;
        } else {
          const countVals = [{ text: countText, cnt }];
          for (let i = 1; i < COUNT_VARIANTS.length; i++) {
            const t = await ocrCountVariant(pngBuf, tile, i, scale, ocrUp);
            countVals.push({ text: t, cnt: parseCount(t) });
          }
          const weightVals = [{ text: weightText, kg: weightKg, w: 1 }];
          for (let i = 1; i < WEIGHT_VARIANTS.length; i++) {
            const t = await ocrWeightVariant(pngBuf, tile, i, scale, ocrUp);
            weightVals.push({ text: t, kg: parseWeight(t).kg, w: i >= 4 ? 2 : 1 });
          }
          const q = consensusQty(countVals, weightVals, unitW);
          if (q != null) finalQty = q;
          else if (cValid) finalQty = cnt.qty;
          else if (f0 && f0.residual <= 0.04) finalQty = f0.q;
          else finalQty = 1;
        }
      } else if (!cnt.valid || cnt.empty) {
        // no usable unit weight (custom/unknown item/partial row): count variants only
        const vals = [{ text: countText, cnt }];
        for (let i = 1; i < COUNT_VARIANTS.length; i++) {
          const t = await ocrCountVariant(pngBuf, tile, i, scale, ocrUp);
          vals.push({ text: t, cnt: parseCount(t) });
        }
        const counts = vals.filter(v => v.cnt.valid && !v.cnt.empty).map(v => v.cnt.qty);
        if (counts.length) {
          const freq = new Map();
          for (const q of counts) freq.set(q, (freq.get(q) || 0) + 1);
          let bestN = 0, bestQ = null;
          for (const [q, n] of freq) if (n > bestN || (n === bestN && q < bestQ)) { bestN = n; bestQ = q; }
          finalQty = bestQ;
        }
      }
    }

    if (cnt.durability != null && item && /подарок/i.test(item.name)) {
      const rawDigits = String(cnt.raw || '').replace(/\D+/g, '');
      let num = parseInt(rawDigits, 10);
      // Gifts never have durability: "99x" misread as "93%" is a count OCR error.
      // Prefer the quantity implied by total weight when it fits the unit weight.
      const unitW = item.weight > 0 ? item.weight : null;
      if (unitW && weightKg > 0) {
        const f = fitItemQty(weightKg, unitW);
        if (f && f.q >= 1 && f.q <= 9999 && f.residual <= 0.03) num = f.q;
      }
      finalQty = (Number.isFinite(num) && num >= 1 && num < 10000) ? num : 1;
    }
    out.push({
      c0: tile.c0, r0: tile.r0, c1: tile.c1, r1: tile.r1,
      x0: tile.x0, y0: tile.y0, x1: tile.x1, y1: tile.y1,
      partial: tile.partial, fullY1: tile.fullY1,
      qty: finalQty, durability: cnt.durability,
      countText, weightText, weightKg, nameText: nameText.trim(), catText: catText.trim(),
      item: item ? { id: item.id, name: item.name, weight: item.weight, custom: !!item.custom } : null,
      score, alternatives,
    });
  }
  // A full trade window shows the player's empty inventory above and the
  // counterparty's offered items below: when the whole image yields no tiles,
  // retry on the lower half (another grid) and shift tile coordinates back.
  // Full trade window: the player's empty inventory is above and the offered
  // items are below. When the whole image yields no tiles, retry the lower half.
  if (!opts.noSplit && out.length === 0 && H >= 320) {
    const hHalf = Math.floor(H / 2);
    try {
      const cropBuf = await sharp(imageBuf).extract({ left: 0, top: hHalf, width: W, height: H - hHalf }).png().toBuffer();
      const sub = await scanInventory(cropBuf, { noSplit: true });
      if (sub && sub.tiles && sub.tiles.length) {
        sub.tiles = sub.tiles.map(t => ({ ...t, y0: t.y0 + hHalf, y1: t.y1 + hHalf, fullY1: t.fullY1 + hHalf }));
        sub.width = W; sub.height = H;
        return sub;
      }
    } catch (e) { /* fall through */ }
  }
  // Cropped trade fragments (a row of tiles without a full grid frame) can
  // produce a bogus tiny grid. If gift tiles lack a valid count, compare with
  // the word-level trade parser and prefer it when it finds more gifts.
  const isGiftTile = (t) => t && t.item && /подарок/i.test(t.item.name || '');
  const validCount = (t) => { const p = parseCount(t.countText || ''); return p.valid && !p.empty; };
  const gridGifts = out.filter(isGiftTile);
  const badGridGift = gridGifts.some(t => !validCount(t));
  if (!opts.noSplit && (out.length === 0 || badGridGift)) {
    try {
      const alt = await scanTradeImage(pngBuf0, W, H);
      const altGifts = (alt || []).filter(isGiftTile);
      const goodGridGifts = gridGifts.filter(validCount).length;
      if (altGifts.length && (out.length === 0 ? altGifts.length > 0 : altGifts.length > goodGridGifts)) {
        return { width: W, height: H, grid: null, tiles: alt, mode: 'trade' };
      }
    } catch (e) { /* ignore fallback errors */ }
  }
  return { width: W, height: H, grid, tiles: out };
}

async function scanFromFile(file) {
  const buf = await fs.promises.readFile(file);
  return scanInventory(buf);
}

module.exports = { scanInventory, scanFromFile, parseCount, parseWeight, normalizeName, similarity, resolveNameCandidates, ocrRegion, getPool, scanTradeImage };

if (require.main === module) {
  (async () => {
    const t0 = Date.now();
    const res = await scanFromFile(process.argv[2]);
    for (const t of res.tiles) {
      const it = t.item ? `${t.item.name} [${t.item.id}]` : '???';
      console.log(`c${t.c0}r${t.r0} ${t.c1 - t.c0 + 1}x${t.r1 - t.r0 + 1} qty=${t.qty}${t.durability ? ' dur=' + t.durability + '%' : ''} w=${t.weightKg} (${JSON.stringify(t.weightText)}) cnt=${JSON.stringify(t.countText)} name=${JSON.stringify(t.nameText)} -> ${it} score=${Number(t.score).toFixed(2)}`);
    }
    console.log('elapsed', ((Date.now() - t0) / 1000).toFixed(1), 's');
    process.exit(0);
  })().catch(e => { console.error(e); process.exit(1); });
}
