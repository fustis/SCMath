'use strict';
const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./paths');

const REMOTE = {
  'default_prices.json': 'https://raw.githubusercontent.com/fustis/SCMath/main/data/default_prices.json',
  'auction_prices.json': 'https://raw.githubusercontent.com/fustis/SCMath/main/data/auction_prices.json',
};
let cache = { ts: 0, ok: false, defaults: [], auction: [] };

function validate(d) {
  if (!d || !Array.isArray(d.items)) return null;
  const items = [];
  for (const it of d.items) {
    const name = String(it && it.name || '').trim();
    const price = Number(it && it.price);
    if (name && Number.isFinite(price) && price > 0) items.push({ name, price: Math.round(price) });
  }
  return items.length ? items : null;
}

async function fetchItems(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const res = await fetch(url + '?t=' + Date.now(), { signal: ctrl.signal, headers: { 'User-Agent': 'SCMath-price-sync' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const items = validate(await res.json());
    if (!items) throw new Error('bad price format');
    return items;
  } finally { clearTimeout(timer); }
}

function writeIfChanged(file, items) {
  const text = JSON.stringify({ items }, null, 2);
  let old = '';
  try { old = fs.readFileSync(file, 'utf8'); } catch (e) {}
  if (old.trim() === text.trim()) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp';
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

async function syncPrices(opts = {}) {
  const dir = opts.dataDir || process.env.SCMATH_DATA_DIR || DATA_DIR;
  const now = Date.now();
  if (!opts.force && now - cache.ts < (opts.ttlMs || 15000)) return cache;
  const got = {};
  await Promise.all(Object.entries(REMOTE).map(async ([name, url]) => {
    try {
      const items = await fetchItems(url);
      writeIfChanged(path.join(dir, name), items);
      got[name] = items;
    } catch (e) {
      console.error('[price-sync]', name, e && e.message ? e.message : e);
    }
  }));
  const names = Object.keys(got);
  if (names.length) {
    cache = {
      ts: now,
      ok: true,
      defaults: got['default_prices.json'] || cache.defaults || [],
      auction: got['auction_prices.json'] || cache.auction || [],
    };
  } else {
    cache = { ...cache, ts: now };
  }
  return cache;
}

module.exports = { syncPrices, getSyncedPrices: () => cache };
