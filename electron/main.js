'use strict';
const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, shell, dialog, safeStorage, powerMonitor } = require('electron');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFileSync } = require('child_process');

app.setName('SCMath');
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) app.quit();
const isDev = !app.isPackaged;
const userData = app.getPath('userData');
const dataDir = path.join(userData, 'data');
const tokenPath = path.join(userData, 'token');
let win = null, tray = null, botProc = null, quitting = false, restartTimer = null;
let status = { online: false, username: '', ocr: false, restartedAt: 0, error: '', invalidToken: false };
let logs = [];
let pendingUpdate = null;

function nodeRuntime() {
  const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
  const bundledNode = path.join(process.resourcesPath || '', 'node', nodeName);
  if (fs.existsSync(bundledNode)) return bundledNode;
  if (process.env.SCMATH_NODE) return process.env.SCMATH_NODE;
  if (process.platform === 'linux' && fs.existsSync('/usr/bin/node')) return '/usr/bin/node';
  return nodeName;
}
const OWNER_FILE = path.join(dataDir, 'owner.json');
const BIND_CODE_FILE = path.join(dataDir, 'bind_code.txt');
function ensureBindCode() {
  try {
    const c = fs.readFileSync(BIND_CODE_FILE, 'utf8').trim();
    if (c) return c;
  } catch (e) {}
  const code = 'SCM-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(BIND_CODE_FILE, code, { mode: 0o600 });
  } catch (e) {}
  return code;
}
function rotateBindCode() {
  try { fs.unlinkSync(BIND_CODE_FILE); } catch (e) {}
  return ensureBindCode();
}
function readOwnerInfo() {
  try {
    const o = JSON.parse(fs.readFileSync(OWNER_FILE, 'utf8'));
    if (o && (o.id || o.username)) return o;
  } catch (e) {}
  return null;
}
function botEnv() {
  const env = { ...process.env, SCMATH_DATA_DIR: dataDir, SCMATH_TOKEN_PATH: tokenPath, OCR_WORKERS: '3', SCMATH_BIND_CODE: ensureBindCode() };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

function runLocalScan(imagePath) {
  return new Promise((resolve) => {
    let done = false;
    let out = '', err = '';
    const proc = spawn(nodeRuntime(), [path.join(app.getAppPath(), 'lib', 'local-scan.js'), imagePath], { env: botEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { try { proc.kill(); } catch (e) {} finish({ ok: false, error: 'Сканирование заняло слишком долго' }); }, 120000);
    function finish(res) { if (done) return; done = true; clearTimeout(timer); resolve(res); }
    proc.stdout.on('data', (d) => { out += d.toString(); });
    proc.stderr.on('data', (d) => { err += d.toString(); });
    proc.on('error', (e) => finish({ ok: false, error: e && e.message ? e.message : String(e) }));
    proc.on('close', (code, signal) => {
      const MARKER = '___SCMATH_JSON___';
      const i = out.lastIndexOf(MARKER);
      if (i >= 0) {
        try {
          const line = out.slice(i + MARKER.length).trim().split('\n')[0];
          finish(JSON.parse(line));
          return;
        } catch (e) { /* fallthrough */ }
      }
      console.error('local scan failed', { code, signal, out: out.slice(-300), err: err.slice(-600) });
      finish({ ok: false, error: 'Ошибка сканирования' + (err ? ': ' + err.trim().slice(-200) : '') });
    });
  });
}

function readPriceItems(fileName) {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(dataDir, fileName), 'utf8'));
    return Array.isArray(d.items) ? d.items : [];
  } catch (e) { return []; }
}
const nameNorm = (x) => String(x || '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/g, ' ').trim();
function iconDataUrl(file) {
  try { return 'data:image/png;base64,' + fs.readFileSync(file).toString('base64'); }
  catch (e) { return null; }
}
function buildIconIndex() {
  const display = new Map(), custom = new Map(), catalog = new Map();
  try {
    const di = JSON.parse(fs.readFileSync(path.join(dataDir, 'display_icons.json'), 'utf8')).items || [];
    for (const d of di) if (d.name && d.file) display.set(nameNorm(d.name), path.join(dataDir, 'display_icons', d.file));
  } catch (e) {}
  try {
    const ci = JSON.parse(fs.readFileSync(path.join(dataDir, 'custom_items.json'), 'utf8')).items || [];
    for (const c of ci) custom.set(nameNorm(c.name), path.join(dataDir, 'custom_icons', c.id + '.png'));
  } catch (e) {}
  try {
    const cat = JSON.parse(fs.readFileSync(path.join(dataDir, 'catalog.json'), 'utf8'));
    for (const c of cat) if (c.icon) catalog.set(nameNorm(c.name), path.join(dataDir, 'stalzone-database', c.icon));
  } catch (e) {}
  return { display, custom, catalog };
}
function iconForName(name, index) {
  const n = nameNorm(name);
  if (!n) return null;
  if (index.display.has(n)) return iconDataUrl(index.display.get(n));
  if (index.custom.has(n)) return iconDataUrl(index.custom.get(n));
  if (index.catalog.has(n)) return iconDataUrl(index.catalog.get(n));
  return null;
}
function getPriceList() {
  const buy = readPriceItems('default_prices.json');
  const sell = readPriceItems('auction_prices.json');
  const map = new Map();
  for (const b of buy) {
    const name = String(b.name || '').trim();
    if (name) map.set(name, { name, buy: Number(b.price) || '', sell: '' });
  }
  for (const s of sell) {
    const name = String(s.name || '').trim();
    if (!name) continue;
    if (!map.has(name)) map.set(name, { name, buy: '', sell: Number(s.price) || '' });
    else map.get(name).sell = Number(s.price) || '';
  }
  const icons = buildIconIndex();
  return [...map.values()].map(x => ({ ...x, icon: iconForName(x.name, icons) }));
}
function savePriceList(items) {
  if (!Array.isArray(items)) return { ok: false, error: 'Неверный формат' };
  const buy = [], sell = [];
  const seen = new Set();
  for (const it of items) {
    const name = String(it && it.name || '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const b = Math.round(Number(it.buy));
    const sl = Math.round(Number(it.sell));
    if (Number.isFinite(b) && b > 0) buy.push({ name, price: b });
    if (Number.isFinite(sl) && sl > 0) sell.push({ name, price: sl });
  }
  if (!buy.length && !sell.length) return { ok: false, error: 'Укажи хотя бы одну цену' };
  try {
    fs.writeFileSync(path.join(dataDir, 'default_prices.json'), JSON.stringify({ items: buy }, null, 2));
    fs.writeFileSync(path.join(dataDir, 'auction_prices.json'), JSON.stringify({ items: sell }, null, 2));
    return { ok: true, items: getPriceList() };
  } catch (e) { return { ok: false, error: e && e.message ? e.message : String(e) }; }
}

// ---- STALZONE gift auction analyzer ----
const STALZONE_API = 'https://eapi.stalzone.com';
const STALZONE_TOKEN_URL = 'https://exbo.net/oauth/token';
const STALZONE_UA = 'SCMath/' + app.getVersion() + ' (STALZONE auction analyzer; local)';
const GIFT_IDS = { 'Огромный подарок': 'j0gv7', 'Большой подарок': '465r' };
let stTokenCache = { token: '', expiresAt: 0, key: '' };
let analyzerCredsCache = undefined;
let auctionCache = { ts: 0, data: null };

function readSecretFile(fileName) {
  try { return decryptToken(fs.readFileSync(path.join(userData, fileName), 'utf8')).trim(); } catch (e) { return ''; }
}
function writeSecretFile(fileName, value) {
  const clean = String(value || '').trim();
  if (!clean) return false;
  const fp = path.join(userData, fileName);
  fs.writeFileSync(fp, encryptToken(clean), { mode: 0o600 });
  try { fs.chmodSync(fp, 0o600); } catch (e) {}
  return true;
}
function getStalzoneCreds() {
  const id = readSecretFile('st-id.enc'), secret = readSecretFile('st-secret.enc');
  if (id && secret) return { clientId: id, clientSecret: secret, source: 'app' };
  if (process.platform === 'linux') {
    if (analyzerCredsCache !== undefined) return analyzerCredsCache;
    try {
      const p = path.join(os.homedir(), '.local', 'share', 'FustyMarketAnalyzer', 'client.cred');
      if (fs.existsSync(p)) {
        const out = execFileSync('/usr/bin/systemd-creds', ['--user', '--no-ask-password', '--name=fusty-market-exbo', '--refuse-null', 'decrypt', '-', '-'], { input: fs.readFileSync(p), timeout: 8000 });
        const c = JSON.parse(out.toString('utf8'));
        if (c && c.ClientID && c.Secret) { analyzerCredsCache = { clientId: String(c.ClientID), clientSecret: String(c.Secret), source: 'analyzer' }; return analyzerCredsCache; }
      }
    } catch (e) { /* ignore */ }
    analyzerCredsCache = null;
  }
  return null;
}
async function stalzoneToken(creds) {
  const key = crypto.createHash('sha256').update(creds.clientId + ':' + creds.clientSecret).digest('hex');
  if (stTokenCache.token && stTokenCache.key === key && stTokenCache.expiresAt > Date.now() + 60000) return stTokenCache.token;
  const form = new URLSearchParams({ client_id: creds.clientId, client_secret: creds.clientSecret, scope: '', grant_type: 'client_credentials' });
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 35000);
  let res;
  try { res = await fetch(STALZONE_TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'User-Agent': STALZONE_UA }, body: form.toString(), signal: ctrl.signal }); }
  finally { clearTimeout(t); }
  if (!res.ok) throw new Error('Вход EXBO не удался (HTTP ' + res.status + '). Проверь ключи STALZONE API.');
  const j = await res.json();
  if (!j.access_token) throw new Error('Неожиданный ответ EXBO при авторизации');
  stTokenCache = { token: j.access_token, key, expiresAt: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  return stTokenCache.token;
}
async function stalzoneGet(pathQuery, token) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 50000);
  let res;
  try {
    res = await fetch(STALZONE_API + pathQuery, { headers: { Authorization: 'Bearer ' + token, Accept: 'application/json', 'User-Agent': STALZONE_UA }, signal: ctrl.signal });
  } finally { clearTimeout(t); }
  if (res.status === 429) throw new Error('Аукцион EXBO: превышен лимит запросов (429), попробуй позже');
  if (!res.ok) throw new Error('Аукцион EXBO вернул HTTP ' + res.status);
  return res.json();
}
function weightedMedianUnits(pairs) {
  const valid = pairs.filter(x => x.unit > 0 && x.amount > 0);
  if (!valid.length) return null;
  valid.sort((a, b) => a.unit - b.unit);
  let total = 0; for (const x of valid) total += x.amount;
  const half = total / 2;
  let acc = 0;
  for (const x of valid) { acc += x.amount; if (acc >= half) return x.unit; }
  return valid[valid.length - 1].unit;
}
async function fetchGiftMarket(id, token) {
  const [lotsResp, histResp] = await Promise.all([
    stalzoneGet('/RU/auction/' + id + '/lots?limit=200&offset=0&additional=true&sort=buyout_price&order=asc', token),
    stalzoneGet('/RU/auction/' + id + '/history?limit=200&offset=0&additional=true', token),
  ]);
  const lotsRaw = Array.isArray(lotsResp.lots) ? lotsResp.lots : [];
  const lotUnits = lotsRaw.filter(l => l.amount > 0 && l.buyoutPrice > 0).map(l => ({ unit: l.buyoutPrice / l.amount, amount: l.amount, total: l.buyoutPrice }));
  let minLot = null;
  for (const l of lotUnits) if (!minLot || l.unit < minLot.unit) minLot = l;
  const salesRaw = Array.isArray(histResp.prices) ? histResp.prices : [];
  const now = Date.now();
  const sales = salesRaw.filter(x => x.amount > 0 && x.price > 0).map(x => ({ unit: x.price / x.amount, amount: x.amount, time: Date.parse(x.time) || 0 })).filter(x => x.time <= now + 10 * 60000);
  const s2h = sales.filter(x => x.time >= now - 2 * 3600 * 1000);
  const s24h = sales.filter(x => x.time >= now - 24 * 3600 * 1000);
  const medAll = weightedMedianUnits(sales);
  const med2h = weightedMedianUnits(s2h);
  const med24h = weightedMedianUnits(s24h);
  const qty2h = s2h.reduce((a, x) => a + x.amount, 0);
  const qty24h = s24h.reduce((a, x) => a + x.amount, 0);
  const minAsk = minLot ? minLot.unit : null;
  const medRef = med24h != null ? med24h : (med2h != null ? med2h : medAll);
  let recommended = null;
  if (minAsk != null && medRef != null) recommended = Math.max(1, Math.min(Math.floor(minAsk) - 1, Math.round(medRef)));
  else if (minAsk != null) recommended = Math.max(1, Math.floor(minAsk) - 1);
  else if (medRef != null) recommended = Math.max(1, Math.round(medRef));
  return {
    lotsCount: Number(lotsResp.total) || lotUnits.length,
    minAsk: minAsk != null ? Math.round(minAsk) : null,
    minLotAmount: minLot ? minLot.amount : null,
    minLotTotal: minLot ? minLot.total : null,
    medianAll: medAll != null ? Math.round(medAll) : null,
    median2h: med2h != null ? Math.round(med2h) : null,
    median24h: med24h != null ? Math.round(med24h) : null,
    qty2h, qty24h,
    recentRows: sales.length,
    recommended,
    checkedAt: now,
  };
}
async function getGiftAuction(force) {
  if (!force && auctionCache.data && Date.now() - auctionCache.ts < 60000) return auctionCache.data;
  const prices = getPriceList();
  const icons = buildIconIndex();
  const giftsBase = prices.map(g => ({ name: g.name, icon: g.icon || iconForName(g.name, icons), buyPrice: g.buy || null, auctionPrice: g.sell || null }));
  const creds = getStalzoneCreds();
  if (!creds) {
    const data = { ok: false, needKeys: true, error: 'Нужны ключи STALZONE API', gifts: giftsBase, credsSource: null };
    auctionCache = { ts: Date.now(), data };
    return data;
  }
  let token;
  try { token = await stalzoneToken(creds); }
  catch (e) {
    const data = { ok: false, error: e && e.message ? e.message : String(e), gifts: giftsBase, credsSource: creds.source };
    return data;
  }
  const gifts = await Promise.all(giftsBase.map(async (g) => {
    const id = GIFT_IDS[g.name] || null;
    const out = { ...g, id };
    if (id) {
      try { out.market = await fetchGiftMarket(id, token); }
      catch (e) { out.marketError = e && e.message ? e.message : String(e); }
    }
    return out;
  }));
  const data = { ok: true, gifts, credsSource: creds.source, checkedAt: Date.now() };
  auctionCache = { ts: Date.now(), data };
  return data;
}

function seedData() {
  const seed = path.join(app.getAppPath(), 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const copyRec = (rel, always) => {
    const src = path.join(seed, rel);
    const dst = path.join(dataDir, rel);
    if (!fs.existsSync(src)) return;
    const st = fs.statSync(src);
    if (st.isDirectory()) {
      fs.mkdirSync(dst, { recursive: true });
      for (const name of fs.readdirSync(src)) copyRec(path.join(rel, name), always);
      return;
    }
    if (!always && fs.existsSync(dst)) return;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  };
  // Always refresh static reference data on app updates
  for (const rel of ['catalog.json', 'icon_zm32.json']) copyRec(rel, true);
  copyRec('stalzone-database', true);
  copyRec('display_icons', true);
  copyRec('display_icons.json', true);
  copyRec('tess-cache', false);
  // Prices ship with the app: update bundled items on every app update, but keep
  // prices the user changed manually in the app (compare against previous bundle).
  const basePath = path.join(dataDir, 'price_base.json');
  let bases = {};
  try { bases = JSON.parse(fs.readFileSync(basePath, 'utf8')) || {}; } catch (e) { bases = {}; }
  const mergePrices = (rel) => {
    let bundled = [];
    try {
      const d = JSON.parse(fs.readFileSync(path.join(seed, rel), 'utf8'));
      bundled = Array.isArray(d.items) ? d.items : [];
    } catch (e) { return; }
    if (!bundled.length) return;
    const dst = path.join(dataDir, rel);
    let current = [];
    try {
      const d = JSON.parse(fs.readFileSync(dst, 'utf8'));
      current = Array.isArray(d.items) ? d.items : [];
    } catch (e) { current = []; }
    const prevBase = bases[rel] && typeof bases[rel] === 'object' ? bases[rel] : null;
    const curMap = new Map();
    for (const it of current) {
      const name = String(it && it.name || '').trim();
      const price = Number(it && it.price);
      if (name && Number.isFinite(price) && price > 0) curMap.set(name, price);
    }
    const out = [], seen = new Set(), newBase = {};
    for (const it of bundled) {
      const name = String(it && it.name || '').trim();
      const price = Number(it && it.price);
      if (!name || !Number.isFinite(price) || price <= 0) continue;
      seen.add(name);
      newBase[name] = price;
      let use = price;
      if (prevBase && curMap.has(name) && prevBase[name] != null && Number(curMap.get(name)) !== Number(prevBase[name])) use = curMap.get(name);
      out.push({ name, price: use });
    }
    for (const [name, price] of curMap) if (!seen.has(name)) out.push({ name, price });
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, JSON.stringify({ items: out }, null, 2));
    bases[rel] = newBase;
  };
  mergePrices('default_prices.json');
  mergePrices('auction_prices.json');
  try { fs.writeFileSync(basePath, JSON.stringify(bases, null, 2)); } catch (e) {}
  // Other user-editable files: seed only if absent
  for (const rel of ['custom_items.json', 'custom_icons']) copyRec(rel, false);
}

const TOKEN_FILE = path.join(userData, 'token.enc');
const LEGACY_TOKEN_FILE = path.join(userData, 'token');

function machineKey(salt) {
  let id = '';
  try { id = fs.readFileSync('/etc/machine-id', 'utf8').trim(); } catch (e) { id = os.hostname(); }
  let user = '';
  try { user = os.userInfo().username; } catch (e) { user = ''; }
  return crypto.scryptSync(id + '|' + user + '|SCMath', salt, 32);
}
function encryptToken(token) {
  try {
    if (safeStorage && safeStorage.isEncryptionAvailable()) {
      const buf = safeStorage.encryptString(token);
      return JSON.stringify({ v: 1, mode: 'os', data: buf.toString('base64') });
    }
  } catch (e) { /* fallback */ }
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', machineKey(salt), iv);
  const enc = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({ v: 1, mode: 'aes', salt: salt.toString('base64'), iv: iv.toString('base64'), tag: tag.toString('base64'), data: enc.toString('base64') });
}
function decryptToken(blob) {
  const o = JSON.parse(blob);
  if (o.mode === 'os') {
    if (!safeStorage || !safeStorage.isEncryptionAvailable()) throw new Error('safeStorage unavailable');
    return safeStorage.decryptString(Buffer.from(o.data, 'base64'));
  }
  if (o.mode === 'aes') {
    const salt = Buffer.from(o.salt, 'base64'), iv = Buffer.from(o.iv, 'base64'), tag = Buffer.from(o.tag, 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', machineKey(salt), iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(Buffer.from(o.data, 'base64')), d.final()]).toString('utf8');
  }
  throw new Error('unknown token format');
}
function writeToken(t) {
  const clean = String(t || '').trim();
  if (!clean) return;
  fs.writeFileSync(TOKEN_FILE, encryptToken(clean), { mode: 0o600 });
  try { fs.chmodSync(TOKEN_FILE, 0o600); } catch (e) {}
  try { if (fs.existsSync(LEGACY_TOKEN_FILE)) fs.unlinkSync(LEGACY_TOKEN_FILE); } catch (e) {}
}
function readToken() {
  try {
    if (fs.existsSync(TOKEN_FILE)) {
      const t = decryptToken(fs.readFileSync(TOKEN_FILE, 'utf8')).trim();
      if (t) return t;
    }
  } catch (e) { console.error('token decrypt error:', e && e.message ? e.message : e); }
  // migrate legacy plaintext token
  try {
    if (fs.existsSync(LEGACY_TOKEN_FILE)) {
      const legacy = fs.readFileSync(LEGACY_TOKEN_FILE, 'utf8').trim();
      if (legacy) {
        writeToken(legacy);
        console.log('token migrated to encrypted storage');
        return legacy;
      }
      try { fs.unlinkSync(LEGACY_TOKEN_FILE); } catch (e) {}
    }
  } catch (e) { /* ignore */ }
  return '';
}

const OPENCODE_FILE = path.join(userData, 'opencode.enc');
const LEGACY_OPENCODE_FILE = path.join(userData, 'opencode');
function writeOpencodeKey(t) {
  const clean = String(t || '').trim();
  if (!clean) return false;
  fs.writeFileSync(OPENCODE_FILE, encryptToken(clean), { mode: 0o600 });
  try { fs.chmodSync(OPENCODE_FILE, 0o600); } catch (e) {}
  try { if (fs.existsSync(LEGACY_OPENCODE_FILE)) fs.unlinkSync(LEGACY_OPENCODE_FILE); } catch (e) {}
  return true;
}
function readOpencodeKey() {
  try {
    if (fs.existsSync(OPENCODE_FILE)) {
      const k = decryptToken(fs.readFileSync(OPENCODE_FILE, 'utf8')).trim();
      if (k) return k;
    }
  } catch (e) { console.error('opencode key decrypt error:', e && e.message ? e.message : e); }
  try {
    if (fs.existsSync(LEGACY_OPENCODE_FILE)) {
      const legacy = fs.readFileSync(LEGACY_OPENCODE_FILE, 'utf8').trim();
      if (legacy) { writeOpencodeKey(legacy); return legacy; }
    }
  } catch (e) { /* ignore */ }
  return '';
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}
function logLine(line) {
  const clean = String(line).replace(/\r/g, '').replace(/\x1b\[[0-9;]*m/g, '');
  if (!clean.trim()) return;
  logs.push(clean);
  if (logs.length > 800) logs = logs.slice(-800);
  if (/SCMath готов:/.test(clean)) {
    status.online = true; status.ocr = false; status.error = '';
    const m = clean.match(/SCMath готов: ([^\s,]+)/); if (m) status.username = m[1];
    pushStatus();
  } else if (/OCR готов/.test(clean)) {
    status.ocr = true; pushStatus();
  } else if (/An invalid token was provided|Invalid token/i.test(clean)) {
    if (!status.invalidToken) {
      status.invalidToken = true;
      status.online = false; status.ocr = false;
      status.error = 'Токен не подошёл. Вставьте новый токен из Developer Portal → вкладка «Бот» → «Сбросить токен».';
      pushStatus();
    }
  }
  send('log', clean);
}
function pushStatus() { send('status', { ...status, version: app.getVersion(), tokenSet: !!readToken(), opencodeSet: !!readOpencodeKey(), stalzoneSource: (getStalzoneCreds() || {}).source || null }); }

function startBot() {
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  if (botProc) {
    try { botProc.kill(); } catch (e) {}
    botProc = null;
  }
  status.online = false; status.ocr = false; status.error = '';
  if (!readToken()) {
    status.error = 'Токен не указан';
    pushStatus();
    return;
  }
  pushStatus();
  const token = readToken();
  if (!token) { status.online = false; status.error = 'Токен не указан'; pushStatus(); return; }
  const botJs = path.join(app.getAppPath(), 'bot.js');
  const nodeBin = nodeRuntime();
  console.log('bot runtime:', nodeBin);
  const env = botEnv();
  delete env.SCMATH_TOKEN_PATH;
  env.SCMATH_TOKEN_STDIN = '1';
  const proc = spawn(nodeBin, [botJs], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  botProc = proc;
  try { proc.stdin.write(token + '\n'); proc.stdin.end(); } catch (e) {}
  const pipe = (stream) => {
    let buf = '';
    stream.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { logLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
    });
    stream.on('end', () => { if (buf.trim()) logLine(buf); });
  };
  pipe(proc.stdout); pipe(proc.stderr);
  proc.on('exit', (code, signal) => {
    if (botProc !== proc) return;
    botProc = null;
    status.online = false; status.ocr = false;
    if (!quitting) {
      if (status.invalidToken) {
        pushStatus();
      } else {
        status.error = `Бот остановился (код ${code === null ? signal : code}), перезапуск…`;
        pushStatus();
        restartTimer = setTimeout(() => startBot(), 4000);
      }
    }
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 900, height: 680, minWidth: 720, minHeight: 520,
    backgroundColor: '#15161a', show: false,
    icon: path.join(__dirname, 'build', 'icon.png'),
    title: 'SCMath',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => {
    win.show();
    if (process.env.SCMATH_SECRETS_TEST) {
      setTimeout(async () => {
        try {
          const out = await win.webContents.executeJavaScript(`(async()=>{const s=await window.scmath.getState();const r=await window.scmath.saveOpencodeKey('test-opencode-key-1234567890');const s2=await window.scmath.getState();return JSON.stringify({before:!!s.opencodeSet,ok:r.ok,after:!!s2.opencodeSet,leak:JSON.stringify(s2).includes('test-opencode-key')});})()`);
          console.log('secrets test:', out);
        } catch (e) { console.error('secrets test error', e); }
      }, 2600);
    }
    if (process.env.SCMATH_AUCTION_TEST) {
      setTimeout(async () => {
        try {
          const r = await getGiftAuction(true);
          console.log('auction test:', JSON.stringify({ ok: r.ok, err: r.error, source: r.credsSource, gifts: (r.gifts || []).map(g => ({ name: g.name, id: g.id, m: g.market, e: g.marketError })) }));
        } catch (e) { console.error('auction test error', e); }
      }, 1500);
    }
    if (process.env.SCMATH_OPEN_AUCTION) {
      setTimeout(() => { if (win && !win.isDestroyed()) win.webContents.send('open-auction'); }, 1200);
    }
    if (process.env.SCMATH_OPEN_PRICES) {
      setTimeout(() => { if (win && !win.isDestroyed()) win.webContents.send('open-prices'); }, 1200);
    }
    if (process.env.SCMATH_PRICES_TEST) {
      setTimeout(async () => {
        try {
          const out = await win.webContents.executeJavaScript(`(async()=>{const p=await window.scmath.getPrices();if(!p.items.length)return 'empty';p.items[0].buy=Number(p.items[0].buy||0)+11;p.items[0].sell=Number(p.items[0].sell||0)+22;const r=await window.scmath.savePrices(p.items);const p2=await window.scmath.getPrices();return JSON.stringify({ok:r.ok,first:p2.items[0]});})()`);
          console.log('prices test:', out);
        } catch (e) { console.error('prices test error', e); }
      }, 2600);
    }
    if (process.env.SCMATH_SCAN_TEST) {
      setTimeout(async () => {
        try {
          const res = await runLocalScan(process.env.SCMATH_SCAN_TEST);
          win.webContents.send('local-scan-result', res);
        } catch (e) { console.error('scan test error', e); }
      }, 1500);
    }
    if (process.env.SCMATH_SHOT) {
      setTimeout(async () => {
        try {
          const img = await win.webContents.capturePage();
          fs.writeFileSync(process.env.SCMATH_SHOT, img.toPNG());
        } catch (e) { console.error('shot error', e); }
        quitting = true;
        app.quit();
      }, Number(process.env.SCMATH_SHOT_MS || 3500));
    }
  });
  win.on('close', (e) => {
    if (!quitting) { e.preventDefault(); win.hide(); }
  });
}

function createTray() {
  try {
    const img = nativeImage.createFromPath(path.join(__dirname, 'build', 'icon.png'));
    tray = new Tray(img.resize({ width: 22, height: 22 }));
    tray.setToolTip('SCMath — Discord-бот расчёта подарков');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Открыть SCMath', click: () => { if (win) { win.show(); win.focus(); } } },
      { label: 'Перезапустить бота', click: () => startBot() },
      { type: 'separator' },
      { label: 'Выход', click: () => { quitting = true; app.quit(); } },
    ]));
    tray.on('click', () => { if (win) { win.show(); win.focus(); } });
  } catch (e) { console.error('tray error', e); }
}

function setupUpdater() {
  let autoUpdater;
  try { autoUpdater = require('electron-updater').autoUpdater; } catch (e) { return; }
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  const sendUpdate = (st) => { pendingUpdate = st; send('update', st); };
  autoUpdater.on('checking-for-update', () => sendUpdate({ status: 'checking' }));
  autoUpdater.on('update-available', (info) => sendUpdate({ status: 'available', version: info.version }));
  autoUpdater.on('update-not-available', () => sendUpdate({ status: 'none' }));
  autoUpdater.on('error', (err) => sendUpdate({ status: 'error', message: err && err.message ? err.message : String(err) }));
  autoUpdater.on('download-progress', (p) => sendUpdate({ status: 'downloading', percent: Math.round(p.percent || 0) }));
  autoUpdater.on('update-downloaded', (info) => sendUpdate({ status: 'downloaded', version: info.version }));

  ipcMain.handle('check-update', async () => {
    if (!app.isPackaged) {
      const st = { status: 'dev', version: app.getVersion() };
      send('update', st); return st;
    }
    try {
      const r = await autoUpdater.checkForUpdates();
      return { status: 'checking', version: r && r.updateInfo ? r.updateInfo.version : app.getVersion() };
    } catch (e) {
      const st = { status: 'error', message: e && e.message ? e.message : String(e) };
      send('update', st); return st;
    }
  });
  ipcMain.handle('download-update', async () => {
    try { await autoUpdater.downloadUpdate(); return true; }
    catch (e) { send('update', { status: 'error', message: e && e.message ? e.message : String(e) }); return false; }
  });
  ipcMain.handle('install-update', () => {
    setImmediate(() => { quitting = true; autoUpdater.quitAndInstall(); });
    return true;
  });
  ipcMain.handle('dismiss-update', () => { pendingUpdate = null; return true; });

  if (app.isPackaged) {
    setTimeout(() => { autoUpdater.checkForUpdates().catch(() => {}); }, 6000);
    setInterval(() => { autoUpdater.checkForUpdates().catch(() => {}); }, 6 * 60 * 60 * 1000);
  }
}

ipcMain.handle('get-state', () => ({ ...status, version: app.getVersion(), tokenSet: !!readToken(), opencodeSet: !!readOpencodeKey(), stalzoneSource: (getStalzoneCreds() || {}).source || null, logs, packaged: app.isPackaged, dataDir }));
ipcMain.handle('get-bind', () => ({ code: ensureBindCode(), owner: readOwnerInfo() }));
ipcMain.handle('unbind-device', () => {
  try { fs.unlinkSync(OWNER_FILE); } catch (e) {}
  rotateBindCode();
  startBot();
  return { ok: true, code: ensureBindCode(), owner: null };
});
ipcMain.handle('save-token', (_e, token) => {
  const t = String(token || '').trim();
  if (!t) return { ok: false, error: 'Пустой токен' };
  writeToken(t);
  status.invalidToken = false; status.error = '';
  startBot();
  return { ok: true };
});
ipcMain.handle('restart-bot', () => { startBot(); return true; });
ipcMain.handle('open-data', () => { shell.openPath(dataDir); return true; });
ipcMain.handle('open-repo', () => { shell.openExternal('https://github.com/fustis/SCMath'); return true; });

ipcMain.handle('scan-image', async (_e, data, filename) => {
  try {
    const buf = Buffer.from(data);
    let ext = (path.extname(filename || '') || '.png').toLowerCase();
    if (!['.png', '.jpg', '.jpeg', '.webp', '.bmp'].includes(ext)) ext = '.png';
    const tmp = path.join(os.tmpdir(), 'scmath-scan-' + Date.now() + '-' + Math.random().toString(36).slice(2) + ext);
    fs.writeFileSync(tmp, buf);
    const res = await runLocalScan(tmp);
    try { fs.unlinkSync(tmp); } catch (e) {}
    return res;
  } catch (e) { return { ok: false, error: e && e.message ? e.message : String(e) }; }
});
ipcMain.handle('get-prices', () => ({ ok: true, items: getPriceList() }));
ipcMain.handle('save-prices', (_e, items) => savePriceList(items));

ipcMain.handle('save-opencode-key', (_e, key) => {
  const k = String(key || '').trim();
  if (!k) return { ok: false, error: 'Пустой ключ' };
  try { writeOpencodeKey(k); pushStatus(); return { ok: true }; }
  catch (e) { return { ok: false, error: e && e.message ? e.message : String(e) }; }
});

ipcMain.handle('gift-auction', (_e, force) => getGiftAuction(!!force));
ipcMain.handle('save-stalzone-keys', (_e, id, secret) => {
  const a = String(id || '').trim(), b = String(secret || '').trim();
  if (!a || !b) return { ok: false, error: 'Укажи Client ID и Client Secret' };
  try {
    writeSecretFile('st-id.enc', a); writeSecretFile('st-secret.enc', b);
    analyzerCredsCache = undefined; stTokenCache = { token: '', expiresAt: 0, key: '' }; auctionCache = { ts: 0, data: null };
    return { ok: true, source: 'app' };
  } catch (e) { return { ok: false, error: e && e.message ? e.message : String(e) }; }
});

ipcMain.handle('pick-image', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'Изображения', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }] });
  if (!r || r.canceled || !r.filePaths.length) return { cancelled: true };
  return runLocalScan(r.filePaths[0]);
});

if (gotSingleInstanceLock) {
  app.on('second-instance', () => {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });
  app.whenReady().then(() => {
    seedData();
    createWindow();
    createTray();
    setupUpdater();
    startBot();
    powerMonitor.on('resume', () => {
      logLine('Система проснулась — перезапускаю бота для восстановления связи…');
      setTimeout(() => { if (!quitting) startBot(); }, 1500);
    });
  });
}
app.on('before-quit', () => { quitting = true; if (botProc) { try { botProc.kill(); } catch (e) {} } });
app.on('window-all-closed', () => { if (process.platform !== 'darwin') { /* stay in tray */ } });
process.on('uncaughtException', (e) => { console.error('main error', e); });
