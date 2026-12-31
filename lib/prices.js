'use strict';
const fs = require('fs');
const path = require('path');
const { normalizeName, similarity } = require('./scan');

const { DATA_DIR } = require('./paths');
const DEFAULTS_PATH = path.join(DATA_DIR, 'default_prices.json');
const AUCTION_PATH = path.join(DATA_DIR, 'auction_prices.json');
function loadDefaultPrices() {
  try { return JSON.parse(fs.readFileSync(DEFAULTS_PATH, 'utf8')).items || []; }
  catch (e) { return []; }
}
function loadAuctionPrices() {
  try { return JSON.parse(fs.readFileSync(AUCTION_PATH, 'utf8')).items || []; }
  catch (e) { return []; }
}
function findAuctionPrice(name, list) {
  const n = normalizeName(name);
  let best = 0, price = null;
  for (const d of list) {
    const sc = scoreName(normalizeName(d.name), n);
    if (sc > best) { best = sc; price = d.price; }
  }
  return best >= 0.86 ? price : null;
}
function saveDefaultPrices(items) {
  fs.writeFileSync(DEFAULTS_PATH, JSON.stringify({ items }, null, 2));
}
function setDefaultPrice(name, price) {
  const items = loadDefaultPrices();
  const n = normalizeName(name);
  const ex = items.find(x => normalizeName(x.name) === n);
  if (ex) ex.price = price; else items.push({ name: name.trim(), price });
  saveDefaultPrices(items);
  return items;
}

function parsePriceNumber(s) {
  const clean = s.replace(/[\s\u00a0]/g, '').replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(clean)) return null;
  const v = Math.round(parseFloat(clean));
  return isFinite(v) && v > 0 ? v : null;
}

// Parse lines like "Аптечка ученых 1000", "Аптечка ученых: 1 000 ₽", "аптечка по 500"
function parsePrices(text) {
  if (!text) return [];
  const chunks = String(text)
    .replace(/\r/g, '\n')
    .replace(/[•*-]\s+/g, '\n')
    .split(/[\n;,]+/)
    .map(s => s.trim())
    .filter(Boolean);
  const out = [];
  for (const chunk of chunks) {
    // trailing price: optional preposition, number (with spaces), optional currency
    let m = chunk.match(/^(.*?)[\s:—–-]+(?:по\s+|за\s+)?(\d[\d\s\u00a0]*(?:[.,]\d{1,2})?)\s*(?:₽|руб\.?|р\.?|рублей)?\s*$/i);
    if (!m) continue;
    const name = m[1].replace(/[\s:—–-]+$/, '').trim();
    const price = parsePriceNumber(m[2]);
    if (!name || !price) continue;
    const nn = normalizeName(name);
    if (!nn || nn.length < 2) continue;
    out.push({ raw: chunk, name, norm: nn, price });
  }
  return out;
}

function scoreName(priceNorm, itemNorm) {
  if (!priceNorm || !itemNorm) return 0;
  if (priceNorm === itemNorm) return 1;
  if (itemNorm.startsWith(priceNorm) || priceNorm.startsWith(itemNorm)) return 0.95;
  if (itemNorm.includes(priceNorm)) return 0.92;
  const pt = priceNorm.split(' ').filter(Boolean);
  const it = itemNorm.split(' ').filter(Boolean);
  let hits = 0;
  for (const tok of pt) {
    if (fulfills(tok, it)) hits++;
  }
  const frac = pt.length ? hits / pt.length : 0;
  if (frac === 1 && hits > 0) return 0.88;
  const sim = similarity(priceNorm, itemNorm);
  return Math.max(sim, frac * 0.85);
}
function fulfills(tok, itemTokens) {
  if (tok.length < 3) return itemTokens.includes(tok);
  for (const w of itemTokens) {
    if (w.startsWith(tok)) return true;
    if (tok.startsWith(w.slice(0, Math.max(3, w.length - 2)))) return true;
  }
  return false;
}

function fmt(n) { return Math.round(n).toLocaleString('ru-RU').replace(/\u00a0/g, ' '); }

// compute totals: scan tiles grouped by item
function compute(scan, prices) {
  const groups = new Map();
  for (const t of scan.tiles) {
    if (!t.item) continue;
    const key = t.item.id;
    if (!groups.has(key)) groups.set(key, { id: t.item.id, name: t.item.name, qty: 0, custom: !!t.item.custom });
    groups.get(key).qty += t.qty || 1;
  }
  const groupList = [...groups.values()].filter(g => /подарок/i.test(g.name)).sort((a, b) => b.qty - a.qty || a.name.localeCompare(b.name, 'ru'));
  const priced = [];
  const unmatchedPrices = [];
  const usedKeys = new Set();
  for (const p of prices) {
    if (!groupList.length) { unmatchedPrices.push(p); continue; }
    let best = 0;
    const scored = groupList.map(g => ({ g, s: scoreName(p.norm, normalizeName(g.name)) }));
    for (const x of scored) if (x.s > best) best = x.s;
    const chosen = scored.filter(x => x.s >= Math.max(0.8, best - 0.02)).map(x => x.g);
    if (!chosen.length || best < 0.75) { unmatchedPrices.push(p); continue; }
    for (const g of chosen) usedKeys.add(g.id);
    const qty = chosen.reduce((s, g) => s + g.qty, 0);
    priced.push({ priceName: p.name, targets: chosen, qty, price: p.price, sum: qty * p.price, source: 'explicit' });
  }
  // default prices for items not explicitly priced
  const defaults = loadDefaultPrices();
  for (const g of groupList) {
    if (usedKeys.has(g.id)) continue;
    const gn = normalizeName(g.name);
    let bestDef = 0, bestItem = null;
    for (const d of defaults) {
      const sc = scoreName(normalizeName(d.name), gn);
      if (sc > bestDef) { bestDef = sc; bestItem = d; }
    }
    if (bestItem && bestDef >= 0.86) {
      usedKeys.add(g.id);
      priced.push({ priceName: bestItem.name, targets: [g], qty: g.qty, price: bestItem.price, sum: g.qty * bestItem.price, source: 'default' });
    }
  }
  const unpriced = groupList.filter(g => !usedKeys.has(g.id));
  const total = priced.reduce((s, x) => s + x.sum, 0);
  // Auction sell estimate for priced gift groups
  const auctionPrices = loadAuctionPrices();
  let sellGrossTotal = 0, sellFeeTotal = 0, sellNetTotal = 0;
  for (const p of priced) {
    p.sellItems = [];
    let gross = 0, fee = 0, net = 0;
    for (const g of p.targets) {
      const sp = findAuctionPrice(g.name, auctionPrices);
      if (sp == null) continue;
      const itGross = g.qty * sp;
      const itFee = Math.round(itGross * 5 / 100);
      const itNet = itGross - itFee;
      p.sellItems.push({ g, price: sp, gross: itGross, fee: itFee, net: itNet });
      gross += itGross; fee += itFee; net += itNet;
    }
    p.sellGross = gross; p.sellFee = fee; p.sellNet = net;
    sellGrossTotal += gross; sellFeeTotal += fee; sellNetTotal += net;
  }
  const unknownTiles = scan.tiles.filter(t => !t.item);
  return { groupList, priced, unpriced, unmatchedPrices, total, unknownTiles, sellGrossTotal, sellFeeTotal, sellNetTotal };
}

module.exports = { parsePrices, compute, scoreName, fmt, loadDefaultPrices, setDefaultPrice, loadAuctionPrices, findAuctionPrice };
