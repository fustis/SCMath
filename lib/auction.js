'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const { normalizeName, similarity } = require('./scan');
const { scoreName, fmt } = require('./prices');

const ANALYZER_DIR = path.join(os.homedir(), '.local', 'share', 'FustyMarketAnalyzer');
const CLOUD_PATH = path.join(ANALYZER_DIR, 'cloud.json');
const LOCAL_LATEST = path.join(ANALYZER_DIR, 'latest.json');
const MARKET_DB = path.join(ANALYZER_DIR, 'market.db');

let cloudCache = { ts: 0, data: null };
const CLOUD_TTL_MS = 60 * 1000;

function cloudConfig() {
  try {
    const c = JSON.parse(fs.readFileSync(CLOUD_PATH, 'utf8'));
    if (!c.url || !c.token) return null;
    return c;
  } catch (e) { return null; }
}

async function getLatest(force) {
  const now = Date.now();
  if (!force && cloudCache.data && now - cloudCache.ts < CLOUD_TTL_MS) return cloudCache.data;
  const cfg = cloudConfig();
  if (cfg) {
    try {
      const url = cfg.url.replace(/\/api\/sync\/?$/, '/api/latest');
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 12000);
      let res;
      try {
        res = await fetch(url, { headers: { Authorization: 'Bearer ' + cfg.token, 'User-Agent': 'SCMath/1.0' }, signal: ctrl.signal });
      } finally { clearTimeout(t); }
      if (res.ok) {
        const data = await res.json();
        cloudCache = { ts: now, data: { items: data.items || [], generatedAt: data.generated_at || 0, source: 'cloud' } };
        return cloudCache.data;
      }
    } catch (e) { /* fall through to local */ }
  }
  try {
    const d = JSON.parse(fs.readFileSync(LOCAL_LATEST, 'utf8'));
    const data = { items: d.items || [], generatedAt: d.generated_at || 0, source: 'local' };
    cloudCache = { ts: now, data };
    return data;
  } catch (e) {
    return { items: [], generatedAt: 0, source: 'none' };
  }
}

function tsMsk(sec) {
  if (!sec) return 'нет данных';
  const d = new Date(sec * 1000);
  return d.toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

// Find rows in latest.json for a name or id.
function findRows(items, query) {
  const q = String(query || '').trim();
  if (!q) return [];
  const qn = normalizeName(q);
  const byId = items.filter(x => x.id.toLowerCase() === q.toLowerCase());
  if (byId.length) return byId;
  const names = new Map();
  for (const it of items) {
    if (!names.has(it.id)) names.set(it.id, it.name);
  }
  const scored = [];
  for (const [id, name] of names) {
    const s = scoreName(qn, normalizeName(name));
    if (s >= 0.78) scored.push({ id, s });
  }
  scored.sort((a, b) => b.s - a.s);
  if (!scored.length) return [];
  const best = scored[0].s;
  const chosen = new Set(scored.filter(x => x.s >= best - 0.03).map(x => x.id));
  return items.filter(x => chosen.has(x.id));
}

// Recommendation to sell qty units of an item using latest.json rows.
function sellFromLatest(rows, qty) {
  if (!rows || !rows.length) return null;
  const valid = rows.filter(r => r.trade && r.trade.resell > 0);
  if (!valid.length) return null;
  let row = valid.find(r => r.pack === qty);
  if (!row) {
    // choose row with pack closest to qty; prefer pack >= qty? closest absolute
    row = valid.slice().sort((a, b) => Math.abs(a.pack - qty) - Math.abs(b.pack - qty) || a.pack - b.pack)[0];
  }
  const resell = Math.round(row.trade.resell);
  const feePct = 5;
  const gross = resell * qty;
  const fee = Math.round(gross * feePct / 100);
  const net = gross - fee;
  return {
    id: row.id, name: row.name, qty, pack: row.pack, listPrice: resell,
    ask: row.ask, median: row.median, gross, fee, net, feePct,
    sales: row.sales, hours: row.hours, stock: row.stock, offers: row.offers,
    qualifies: !!row.trade.qualifies, source: 'cloud',
    checked: Math.max(row.checked || 0, row.lot_checked || 0, row.last_sale || 0),
  };
}

// Fallback: compute a simple recommendation from local market.db snapshot.
function loadCatalogByNames() {
  try {
    const { DATA_DIR } = require('./paths');
    const cat = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'catalog.json'), 'utf8'));
    return cat;
  } catch (e) { return []; }
}

function resolveCatalogItems(query) {
  const q = String(query || '').trim();
  if (!q) return [];
  const qn = normalizeName(q);
  const cat = loadCatalogByNames();
  const scored = [];
  for (const it of cat) {
    const s = scoreName(qn, normalizeName(it.name));
    if (it.id.toLowerCase() === q.toLowerCase()) return [it];
    if (s >= 0.78) scored.push({ it, s });
  }
  scored.sort((a, b) => b.s - a.s);
  if (!scored.length) return [];
  const best = scored[0].s;
  return scored.filter(x => x.s >= best - 0.03).map(x => x.it);
}

function snapshotFromDb(itemId) {
  if (!fs.existsSync(MARKET_DB)) return null;
  if (!/^[a-zA-Z0-9_-]{1,60}$/.test(itemId)) return null;
  try {
    const out = execFileSync('sqlite3', [MARKET_DB, `SELECT hex(body) FROM snapshots WHERE region='RU' AND item='${itemId}';`], { encoding: 'utf8', timeout: 5000 }).trim();
    if (!out) return null;
    const buf = Buffer.from(out, 'hex');
    const json = JSON.parse(zlib.gunzipSync(buf).toString('utf8'));
    return json;
  } catch (e) { return null; }
}

function median(arr) {
  if (!arr.length) return null;
  const s = arr.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Compute recommendation from raw snapshot (Sales/Lots).
function sellFromSnapshot(snap, item, qty) {
  if (!snap) return null;
  const now = Math.floor(Date.now() / 1000);
  const lots = Array.isArray(snap.Lots) ? snap.Lots : [];
  const sales = Array.isArray(snap.Sales) ? snap.Sales : [];
  const freshCut = now - 24 * 3600;
  const recentSales = sales.filter(s => (s.Time || 0) >= freshCut && s.Amount > 0 && s.Price > 0);
  const useSales = recentSales.length ? recentSales : sales.filter(s => s.Amount > 0 && s.Price > 0).slice(-200);
  const saleUnits = useSales.map(s => s.Price / s.Amount);
  const med = median(saleUnits);
  const activeLots = lots.filter(l => l.Amount > 0 && l.Price > 0 && (!l.End || l.End > now));
  const lotUnits = activeLots.map(l => l.Price / l.Amount);
  const minAsk = lotUnits.length ? Math.min(...lotUnits) : null;
  let listPrice = null;
  if (minAsk != null && med != null) listPrice = Math.min(Math.round(minAsk) - 1, Math.round(med));
  else if (minAsk != null) listPrice = Math.max(1, Math.round(minAsk) - 1);
  else if (med != null) listPrice = Math.round(med);
  if (!listPrice || listPrice <= 0) return null;
  const feePct = 5;
  const gross = listPrice * qty;
  const fee = Math.round(gross * feePct / 100);
  const net = gross - fee;
  const sales2h = sales.filter(s => (now - (s.Time || 0)) <= 7200).reduce((a, s) => a + (s.Amount || 0), 0);
  const checked = Math.max(snap.Checked || 0, snap.LotChecked || 0, snap.HistoryAsOf || 0, snap.LotsAsOf || 0);
  return {
    id: item.id, name: item.name, qty, pack: null, listPrice, ask: minAsk ? Math.round(minAsk) : null,
    median: med ? Math.round(med) : null, gross, fee, net, feePct,
    sales: sales2h || null, hours: null, stock: activeLots.length, offers: activeLots.length,
    qualifies: false, source: 'local-db', stale: checked ? (now - checked) : null,
    checked,
  };
}

async function recommendByName(query, qty) {
  const latest = await getLatest();
  let rows = findRows(latest.items, query);
  if (rows.length) {
    const rec = sellFromLatest(rows, qty);
    if (rec) { rec.generatedAt = latest.generatedAt; return { rec, rows, source: 'cloud', latest }; }
  }
  // fallback to local market.db
  const items = resolveCatalogItems(query);
  for (const it of items) {
    const snap = snapshotFromDb(it.id);
    const rec = sellFromSnapshot(snap, it, qty);
    if (rec) return { rec, rows: [], source: 'local-db', item: it };
  }
  return { rec: null, rows, source: 'none', latest };
}

function describeSell(rec) {
  const parts = [];
  const netStr = fmt(rec.net);
  parts.push(`• ${rec.name} — ${rec.qty} шт: выставить по ~${fmt(rec.listPrice)} ₽/шт → на руки **${netStr} ₽** (комиссия ${rec.feePct}%: ${fmt(rec.fee)} ₽)`);
  return parts.join('\n');
}

function formatSellDetails(res, query) {
  if (!res.rec) return `Не нашёл данных аукциона по «${query}». Возможно, предмет не в отслеживаемом списке анализатора и нет свежего локального снимка.`;
  const r = res.rec;
  const lines = [];
  lines.push(`📈 **${r.name}** [${r.id}]`);
  lines.push(`Минимальный выкуп: ${r.ask != null ? fmt(r.ask) + ' ₽/шт' : 'нет лотов'}`);
  if (r.median != null) lines.push(`Медиана продаж: ${fmt(r.median)} ₽/шт`);
  lines.push(`Рекомендуемая цена выставления: **${fmt(r.listPrice)} ₽/шт**`);
  const q = r.qty || 1;
  lines.push(`За ${q} шт: ${fmt(r.gross)} ₽ − комиссия ${r.feePct}% (${fmt(r.fee)} ₽) = **${fmt(r.net)} ₽** на руки`);
  if (r.sales != null) lines.push(`Продаж: ${r.sales}${r.hours ? ' за ' + r.hours + ' ч' : ' за 2 ч'}; лотов: ${r.stock != null ? r.stock : '?'}`);
  if (res.source === 'cloud') lines.push(`Данные облака: ${tsMsk(res.latest.generatedAt)} МСК`);
  else if (res.source === 'local-db') {
    const age = r.stale != null ? Math.round(r.stale / 60) : null;
    lines.push(`Локальная база анализатора${age != null ? ', данные ' + age + ' мин назад' : ''}${age != null && age > 30 ? ' (устарели — запусти анализатор)' : ''}`);
  }
  return lines.join('\n');
}

async function buyOpportunities(limit = 10) {
  const latest = await getLatest();
  const rows = latest.items.filter(x => x.trade && x.trade.qty > 0 && x.trade.gain > 0);
  rows.sort((a, b) => (b.trade.qualifies ? 1 : 0) - (a.trade.qualifies ? 1 : 0) || b.trade.gain - a.trade.gain);
  const seen = new Set();
  const lines = [];
  for (const r of rows) {
    const t = r.trade;
    const key = r.id + '|' + r.pack;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(`• ${r.name} — пачка ${r.pack} шт: купить за ${fmt(t.cost)} ₽ (${fmt(r.ask)} ₽/шт), продать по ${fmt(t.resell)} ₽/шт → прибыль **${fmt(t.gain)} ₽** (${t.roi.toFixed(1)}%)${t.qualifies ? ' ✅' : ''}`);
    if (lines.length >= limit) break;
  }
  return { lines, generatedAt: latest.generatedAt, total: rows.length };
}

module.exports = { getLatest, findRows, sellFromLatest, recommendByName, describeSell, formatSellDetails, buyOpportunities, tsMsk, snapshotFromDb, sellFromSnapshot, resolveCatalogItems };
