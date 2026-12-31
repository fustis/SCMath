'use strict';
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { detectGrid, segmentTiles } = require('./grid');

const { ROOT, DATA_DIR, DB_DIR } = require('./paths');
const DB = DB_DIR;
const S = 32;

let catalogCache = null;
function loadCatalog() {
  if (catalogCache) return catalogCache;
  const catalog = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'catalog.json'), 'utf8'));
  const items = catalog.filter(c => !c.icon || fs.existsSync(path.join(DB, c.icon)));
  catalogCache = { items, byId: new Map(items.map(i => [i.id, i])) };
  return catalogCache;
}

function buildMask() {
  const m = new Uint8Array(S * S);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const fx = x / S, fy = y / S;
    let ig = false;
    if (fy < 0.30 && fx < 0.34) ig = true;
    if (fy < 0.26 && fx > 0.55) ig = true;
    if (fy > 0.74 && fx < 0.72) ig = true;
    if (fy > 0.94) ig = true;
    m[y * S + x] = ig ? 1 : 0;
  }
  return m;
}
const MASK = buildMask();

function zeroMean(buf, mask) {
  const out = new Float32Array(buf.length);
  let mr = 0, mg = 0, mb = 0, n = 0;
  for (let p = 0; p < S * S; p++) {
    if (mask[p]) continue;
    const i = p * 3;
    mr += buf[i]; mg += buf[i + 1]; mb += buf[i + 2]; n++;
  }
  mr /= n; mg /= n; mb /= n;
  for (let p = 0; p < S * S; p++) {
    const i = p * 3;
    out[i] = buf[i] - mr; out[i + 1] = buf[i + 1] - mg; out[i + 2] = buf[i + 2] - mb;
  }
  return out;
}
function dot(a, b, mask) {
  let s = 0;
  for (let p = 0; p < S * S; p++) {
    if (mask[p]) continue;
    const i = p * 3;
    s += a[i] * b[i] + a[i + 1] * b[i + 1] + a[i + 2] * b[i + 2];
  }
  return s;
}
function norm(a, mask) { return Math.sqrt(dot(a, a, mask)); }

function shiftedCorr(a, b, mask, dx, dy) {
  let s = 0, nb = 0;
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const p = y * S + x;
      if (mask[p]) continue;
      let sx = x + dx, sy = y + dy;
      if (sx < 0 || sx >= S || sy < 0 || sy >= S) { sx = x; sy = y; }
      const ai = p * 3, bi = (sy * S + sx) * 3;
      s += a[ai] * b[bi] + a[ai + 1] * b[bi + 1] + a[ai + 2] * b[bi + 2];
      nb += b[bi] * b[bi] + b[bi + 1] * b[bi + 1] + b[bi + 2] * b[bi + 2];
    }
  }
  return s / (Math.sqrt(nb) + 1e-6);
}

// Descriptor of an icon asset (composited over the dark tile background).
async function iconDescriptor(file, topFraction) {
  const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const W = info.width, H = info.height;
  const useH = topFraction ? Math.max(4, Math.round(H * topFraction)) : H;
  const bg = 38;
  const rgb = Buffer.alloc(W * useH * 3);
  for (let y = 0; y < useH; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4, j = (y * W + x) * 3;
      const a = data[i + 3] / 255;
      rgb[j] = Math.round(data[i] * a + bg * (1 - a));
      rgb[j + 1] = Math.round(data[i + 1] * a + bg * (1 - a));
      rgb[j + 2] = Math.round(data[i + 2] * a + bg * (1 - a));
    }
  }
  const out = await sharp(rgb, { raw: { width: W, height: useH, channels: 3 } }).resize(S, S, { fit: 'fill', kernel: 'lanczos3' }).raw().toBuffer();
  return zeroMean(out, MASK);
}

let descCache = null;
async function loadIconDescs() {
  if (descCache) return descCache;
  const { items: allItems } = loadCatalog();
  const items = allItems.filter(it => it.icon && fs.existsSync(path.join(DB, it.icon)));
  const byId = new Map(items.map(it => [it.id, it]));
  const cachePath = path.join(DATA_DIR, 'icon_zm32.json');
  const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  const ids = [], zms = [], entries = [];
  for (let i = 0; i < raw.ids.length; i++) {
    const it = byId.get(raw.ids[i]);
    if (!it) continue;
    ids.push(it.id); zms.push(Float32Array.from(raw.zms[i])); entries.push(it);
  }
  const seen = new Set(ids);
  for (const it of items) {
    if (seen.has(it.id)) continue;
    try {
      const z = await iconDescriptor(path.join(DB, it.icon));
      ids.push(it.id); zms.push(z); entries.push(it); seen.add(it.id);
    } catch (e) { /* ignore broken icon */ }
  }
  // custom learned items
  const customPath = path.join(DATA_DIR, 'custom_items.json');
  let customList = [];
  if (fs.existsSync(customPath)) {
    try { customList = JSON.parse(fs.readFileSync(customPath, 'utf8')).items || []; } catch (e) { customList = []; }
  }
  for (const c of customList) {
    const file = path.join(ROOT, 'data', 'custom_icons', c.id + '.png');
    if (!fs.existsSync(file)) continue;
    try {
      const z = await iconDescriptor(file);
      ids.push(c.id); zms.push(z);
      entries.push({ id: c.id, name: c.name, category: c.category || 'custom', weight: c.weight != null ? c.weight : null, color: c.color || '', icon: null, custom: true, span: c.span || null });
    } catch (e) { /* ignore */ }
  }
  const norms = zms.map(z => norm(z, MASK));
  descCache = { ids, zms, norms, items: entries, byId: new Map(entries.map(e => [e.id, e])) };
  return descCache;
}

const partialDescCache = new Map();
async function getIconDesc(id, topFraction) {
  const { ids, zms, items, byId } = await loadIconDescs();
  if (!topFraction || topFraction >= 0.999) {
    const idx = ids.indexOf(id);
    return idx >= 0 ? { z: zms[idx], n: norm(zms[idx], MASK) } : null;
  }
  const key = id + '@' + topFraction.toFixed(2);
  if (partialDescCache.has(key)) return partialDescCache.get(key);
  const it = byId.get(id);
  if (!it || !it.icon) return null;
  try {
    const z = await iconDescriptor(path.join(DB, it.icon), topFraction);
    const r = { z, n: norm(z, MASK) };
    partialDescCache.set(key, r);
    return r;
  } catch (e) { return null; }
}

// Extract tile pixels as descriptor (whole tile resized to SxS).
async function tileDescriptor(pngBuf, tile) {
  const w = tile.x1 - tile.x0 + 1, h = tile.y1 - tile.y0 + 1;
  const raw = await sharp(pngBuf).extract({ left: tile.x0, top: tile.y0, width: w, height: h })
    .resize(S, S, { fit: 'fill', kernel: 'lanczos3' }).removeAlpha().raw().toBuffer();
  return zeroMean(raw, MASK);
}

// Rank catalog items for a tile. filters(it) optional; returns [{it, score, shift}].
async function matchTile(pngBuf, tile, filters, limit = 5) {
  const { ids, zms, norms, items } = await loadIconDescs();
  const zt = await tileDescriptor(pngBuf, tile);
  const nt = norm(zt, MASK) || 1;
  const cand = [];
  const topFrac = tile.partial ? (tile.y1 - tile.y0 + 1) / (tile.fullY1 - tile.y0 + 1) : null;
  const spanC = tile.c1 - tile.c0 + 1, spanR = tile.r1 - tile.r0 + 1;
  for (let i = 0; i < ids.length; i++) {
    const it = items[i];
    if (it.custom && (!it.span || it.span[0] !== spanC || it.span[1] !== spanR)) continue;
    if (filters && !filters(it)) continue;
    const corr = dot(zt, zms[i], MASK) / (nt * norms[i] + 1e-6);
    cand.push({ it, corr0: corr });
  }
  if (!cand.length) return [];
  cand.sort((a, b) => b.corr0 - a.corr0);
  const top = cand.slice(0, Math.min(120, cand.length));
  let topFracMiss = new Set();
  for (const c of top) {
    let zi = null;
    if (topFrac) {
      const d = await getIconDesc(c.it.id, topFrac);
      if (!d) topFracMiss.add(c.it.id);
      else zi = d;
    } else {
      const idx = ids.indexOf(c.it.id);
      zi = { z: zms[idx], n: norms[idx] };
    }
    if (!zi) { c.score = -1; continue; }
    let best = -1, bd = [0, 0];
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const val = shiftedCorr(zt, zi.z, MASK, dx, dy) / nt;
      if (val > best) { best = val; bd = [dx, dy]; }
    }
    c.score = Math.max(best, -1);
    c.shift = bd;
  }
  top.sort((a, b) => b.score - a.score);
  return top.slice(0, limit).map(c => ({ it: c.it, score: c.score, shift: c.shift }));
}

function invalidateDescs() { descCache = null; partialDescCache.clear(); }

function loadCustomItems() {
  const p = path.join(DATA_DIR, 'custom_items.json');
  if (!fs.existsSync(p)) return [];
  try { return JSON.parse(fs.readFileSync(p, 'utf8')).items || []; } catch (e) { return []; }
}

function addCustomItem(name, pngBuf, span, weight) {
  const dir = path.join(DATA_DIR, 'custom_icons');
  fs.mkdirSync(dir, { recursive: true });
  const items = loadCustomItems();
  let maxN = 0;
  for (const it of items) { const m = /^c(\d+)$/.exec(it.id); if (m) maxN = Math.max(maxN, parseInt(m[1], 10)); }
  const id = 'c' + (maxN + 1);
  fs.writeFileSync(path.join(dir, id + '.png'), pngBuf);
  items.push({ id, name, span: span || null, weight: weight != null ? weight : null, added: new Date().toISOString() });
  fs.writeFileSync(path.join(DATA_DIR, 'custom_items.json'), JSON.stringify({ items }, null, 1));
  invalidateDescs();
  return { id, name, span: span || null, weight: weight != null ? weight : null };
}

module.exports = { loadCatalog, loadIconDescs, matchTile, iconDescriptor, tileDescriptor, buildMask, zeroMean, norm, dot, MASK, S, DB, ROOT, invalidateDescs, loadCustomItems, addCustomItem };
