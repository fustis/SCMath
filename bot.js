'use strict';
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { Client, GatewayIntentBits, Partials } = require('discord.js');
const { scanInventory, getPool } = require('./lib/scan');
const { parsePrices, compute, fmt, setDefaultPrice, loadDefaultPrices, loadAuctionPrices } = require('./lib/prices');
const { addCustomItem, loadCustomItems } = require('./lib/recognize');
const auction = require('./lib/auction');

const { DATA_DIR, TOKEN_PATH } = require('./lib/paths');
const ROOT = __dirname;
const ACTIVE_CHANNEL_ID = '1587910243755491500'; // #mathe
const STATE_PATH = path.join(DATA_DIR, 'state.json');
const OWNER_PATH = path.join(DATA_DIR, 'owner.json');
let bindCode = String(process.env.SCMATH_BIND_CODE || '').trim();
try { if (!bindCode) bindCode = fs.readFileSync(path.join(DATA_DIR, 'bind_code.txt'), 'utf8').trim(); } catch (e) {}
function loadOwner() {
  try {
    const o = JSON.parse(fs.readFileSync(OWNER_PATH, 'utf8'));
    if (o && (o.id || o.username)) return o;
  } catch (e) {}
  return null;
}
let owner = loadOwner();
function ownerNames() {
  if (!owner) return [];
  return [owner.id, owner.username, owner.globalName].filter(Boolean).map(x => String(x).replace(/^@/, '').toLowerCase());
}
function matchesOwner(user) {
  if (!user) return false;
  if (!owner) return false;
  const id = String(user.id || '');
  const names = [user.username, user.globalName, user.displayName, user.tag].filter(Boolean).map(x => String(x).replace(/^@/, '').toLowerCase());
  return (owner.id && id === String(owner.id)) || names.some(n => ownerNames().includes(n));
}
function isBindCode(text) {
  if (!bindCode) return false;
  const norm = String(text || '').toUpperCase().replace(/\s+/g, '');
  return norm.includes(bindCode.toUpperCase());
}
function saveOwner(user) {
  owner = { id: String(user.id), username: user.username || '', globalName: user.globalName || user.displayName || '', boundAt: new Date().toISOString() };
  try { fs.writeFileSync(OWNER_PATH, JSON.stringify(owner, null, 2)); } catch (e) {}
}
async function processBindIfNeeded(msg) {
  if (owner) return false;
  if (!msg || msg.author.bot) return false;
  if (!isBindCode(msg.content)) return false;
  saveOwner(msg.author);
  console.log(`[bind] привязано к ${msg.author.username} (${msg.author.id})`);
  try { await replySafe(msg, `✅ Приложение привязано к аккаунту ${msg.author.username}. Теперь на твои скриншоты отвечает это приложение с его ценами.`); } catch (e) {}
  return true;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function retry(fn, tries = 5, base = 1200) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); }
    catch (e) {
      last = e;
      if (e && e.permanent) throw e;
      console.error(`[retry ${i + 1}/${tries}]`, e && e.message ? e.message : e);
      if (i + 1 < tries) await sleep(base * (i + 1));
    }
  }
  throw last;
}
let state = { lastSeenId: null };
try { Object.assign(state, JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'))); } catch (e) {}
function saveState() { try { fs.writeFileSync(STATE_PATH, JSON.stringify(state)); } catch (e) {} }
function rememberSeen(id) {
  if (!state.lastSeenId || BigInt(id) > BigInt(state.lastSeenId)) { state.lastSeenId = id; saveState(); }
}
const processed = new Set();
const ownReplyIds = new Set();

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.DirectMessages],
  partials: [Partials.Channel],
});

// channelId -> { ts, pngBuf, scan, unknowns: [{ idx, tile, crop }] }
const contexts = new Map();
const CTX_TTL_MS = 60 * 60 * 1000;

function getContext(channelId) {
  const c = contexts.get(channelId);
  if (!c) return null;
  if (Date.now() - c.ts > CTX_TTL_MS) { contexts.delete(channelId); return null; }
  return c;
}

function imageAttachments(msg) {
  return [...msg.attachments.values()].filter(a => {
    const ct = (a.contentType || '').toLowerCase();
    if (ct.startsWith('image/')) return true;
    return /\.(png|jpe?g|webp|bmp|gif)$/i.test(a.name || a.url || '');
  });
}

async function downloadAttachment(att) {
  return retry(async () => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 25000);
    try {
      const res = await fetch(att.url, { signal: ctrl.signal });
      if (!res.ok) throw new Error('Не удалось скачать картинку (' + res.status + ')');
      const ab = await res.arrayBuffer();
      return Buffer.from(ab);
    } finally { clearTimeout(t); }
  }, 5, 1500);
}
async function replySafe(msg, content) {
  const r = await retry(() => msg.reply(content), 5, 1500);
  if (r && r.id) ownReplyIds.add(r.id);
  return r;
}
async function editSafe(msg, content) {
  try {
    return await retry(() => msg.edit(content).catch(e => {
      if (e && (e.code === 10008 || /Unknown Message/i.test(e.message || ''))) e.permanent = true;
      throw e;
    }), 5, 1500);
  } catch (e) {
    if (e && e.permanent) return null;
    throw e;
  }
}

async function cropTile(pngBuf, tile) {
  const w = tile.x1 - tile.x0 + 1, h = tile.y1 - tile.y0 + 1;
  return sharp(pngBuf).extract({ left: tile.x0, top: tile.y0, width: w, height: h }).png().toBuffer();
}

async function buildUnknownSheet(unknowns) {
  if (!unknowns.length) return null;
  const cols = Math.min(4, unknowns.length);
  const cw = 120, ch = 132;
  const rows = Math.ceil(unknowns.length / cols);
  const parts = [];
  for (let i = 0; i < unknowns.length; i++) {
    const u = unknowns[i];
    const x = (i % cols) * cw, y = Math.floor(i / cols) * ch;
    const crop = await sharp(u.crop).resize(104, 108, { fit: 'contain', background: { r: 25, g: 25, b: 25 } }).png().toBuffer();
    parts.push({ input: crop, left: x + 8, top: y + 4 });
    const svg = `<svg width="40" height="26"><rect x="0" y="0" width="40" height="26" rx="5" fill="#111"/><text x="20" y="19" text-anchor="middle" font-size="17" font-weight="bold" fill="#ffd54a" font-family="sans-serif">${u.idx}</text></svg>`;
    parts.push({ input: Buffer.from(svg), left: x + 4, top: y + 2 });
  }
  return sharp({ create: { width: cols * cw, height: rows * ch, channels: 3, background: { r: 20, g: 20, b: 22 } } })
    .composite(parts).png().toBuffer();
}

function formatRecognizedLines(scan) {
  const groups = new Map();
  for (const t of scan.tiles) {
    if (!t.item) continue;
    const k = t.item.id;
    if (!groups.has(k)) groups.set(k, { id: k, name: t.item.name, qty: 0 });
    groups.get(k).qty += t.qty || 1;
  }
  return [...groups.values()].sort((a, b) => b.qty - a.qty || a.name.localeCompare(b.name, 'ru'));
}

async function formatResult(scan, prices) {
  const res = compute(scan, prices);
  const lines = [];
  if (res.priced.length) {
    lines.push('🧮 **Расчёт по подаркам:**');
    for (const p of res.priced) {
      for (const g of p.targets) {
        let line = `• ${g.name} — ${g.qty} шт: скуп ${fmt(p.price)} ₽/шт = **${fmt(g.qty * p.price)} ₽**`;
        const si = (p.sellItems || []).find(x => x.g === g);
        if (si) line += ` | аукцион ${fmt(si.price)} ₽/шт = **${fmt(si.gross)} ₽** (на руки ${fmt(si.net)} ₽)`;
        lines.push(line);
      }
    }
    lines.push('');
    lines.push(`💰 **Скуп:** ${fmt(res.total)} ₽`);
    if (res.sellGrossTotal > 0) {
      lines.push(`📈 **Аукцион:** выставить на ${fmt(res.sellGrossTotal)} ₽ → на руки ${fmt(res.sellNetTotal)} ₽ (комиссия 5%: ${fmt(res.sellFeeTotal)} ₽)`);
      lines.push(`💵 **Прибыль:** ${fmt(res.sellNetTotal - res.total)} ₽`);
    }
  } else {
    lines.push('Подарков на скриншоте не нашёл.');
  }
  return lines.join('\n').slice(0, 1900);
}

function parseLearn(text) {
  const clean = text.replace(/^\s*(?:запомни|обучи|learn)\b/i, '').trim();
  if (!clean) return [];
  const out = [];
  for (const seg of clean.split(/[\n;,]+/)) {
    const s = seg.trim();
    if (!s) continue;
    const m = s.match(/^(\d+)\s*[=:\-—–.]?\s*(.+)$/);
    if (!m) continue;
    const idx = parseInt(m[1], 10);
    const name = m[2].trim();
    if (idx > 0 && name) out.push({ idx, name });
  }
  return out;
}

async function doScan(pngBuf) {
  let timer;
  const scan = await Promise.race([
    scanInventory(pngBuf),
    new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('SCAN_TIMEOUT')), 90000); }),
  ]).finally(() => clearTimeout(timer));
  const unknowns = [];
  let idx = 0;
  for (const t of scan.tiles) {
    if (t.item) continue;
    const crop = await cropTile(pngBuf, t);
    unknowns.push({ idx: ++idx, tile: t, crop });
  }
  return { scan, unknowns };
}

function normPriceName(s) {
  return String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/g, ' ').trim();
}
function currentPriceLists() {
  return { defaults: loadDefaultPrices(), auction: loadAuctionPrices() };
}
function replyPriceScore(content, prices) {
  const defMap = new Map(prices.defaults.map(x => [normPriceName(x.name), x.price]));
  const aucMap = new Map(prices.auction.map(x => [normPriceName(x.name), x.price]));
  let matched = 0, score = 0;
  for (const line of String(content || '').split('\n')) {
    const m = line.match(/^•\s+(.+?)\s+—\s+\d+\s+шт:\s*скуп\s+([\d\s\u00a0]+)\s*₽\/шт(?:.*?аукцион\s+([\d\s\u00a0]+)\s*₽\/шт)?/);
    if (!m) continue;
    const name = normPriceName(m[1]);
    const buy = parseInt(m[2].replace(/[\s\u00a0]/g, ''), 10);
    const sell = m[3] ? parseInt(m[3].replace(/[\s\u00a0]/g, ''), 10) : null;
    if (defMap.has(name)) { matched++; score += defMap.get(name) === buy ? 1 : -1; }
    if (sell != null && aucMap.has(name)) { matched++; score += aucMap.get(name) === sell ? 1 : -1; }
  }
  return { matched, score };
}
async function ownRepliesTo(msg) {
  const fetched = await msg.channel.messages.fetch({ after: msg.id, limit: 50 });
  return [...fetched.values()]
    .filter(m => m.author && client.user && m.author.id === client.user.id && m.reference && m.reference.messageId === msg.id)
    .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
}
// If the same bot token runs on multiple devices, only the most up-to-date reply
// should remain. Stale-price replies are replaced and duplicate messages are removed.
async function claimMessage(msg) {
  // Bound instance is authoritative for its own Discord account: answer at once
  // without waiting for stale copies on other devices; cleanup removes duplicates.
  if (owner && matchesOwner(msg.author)) return true;
  const check = async () => {
    let replies;
    try { replies = await ownRepliesTo(msg); } catch (e) { return 'none'; }
    if (!replies.length) return 'none';
    if (replies.some(r => /^⏳/.test((r.content || '').trim()))) return 'pending';
    const prices = await currentPriceLists();
    for (const r of replies) {
      const c = (r.content || '').trim();
      if (!c || /^⚠️/.test(c)) continue;
      const sc = replyPriceScore(c, prices);
      if (sc.matched > 0 && sc.score === sc.matched) return 'answered';
    }
    // Existing replies are stale, unparseable or "не нашёл": answer so cleanup
    // can keep the up-to-date result.
    return 'stale';
  };
  let st = await check();
  if (st === 'answered') return false;
  if (st === 'none' || st === 'stale') {
    await sleep(180 + Math.floor(Math.random() * 600));
    st = await check();
    if (st === 'answered') return false;
    if (st === 'none' || st === 'stale') return true;
  }
  // Another instance is scanning. Wait briefly: if it produces an up-to-date
  // result we skip; if it stays stuck or finishes with stale prices we answer.
  for (let i = 0; i < 16; i++) {
    await sleep(500);
    st = await check();
    if (st === 'answered') return false;
    if (st === 'none' || st === 'stale') return true;
  }
  return true;
}
async function pruneReplyGroup(replies) {
  try {
    if (!replies || !replies.length) return;
    const now = Date.now();
    const sorted = replies.slice().sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    const finals = sorted.filter(m => {
      const c = (m.content || '').trim();
      return c && !/^⏳/.test(c) && !/^⚠️/.test(c);
    });
    if (!finals.length) {
      // Remove stuck placeholders/errors from dead instances.
      for (const r of sorted) {
        const c = (r.content || '').trim();
        if (/^(?:⏳|⚠️)/.test(c) && r.createdTimestamp && now - r.createdTimestamp > 90000) {
          try { await r.delete(); } catch (e) {}
        }
      }
      return;
    }
    const prices = await currentPriceLists();
    const ranked = finals.map(m => {
      const sc = replyPriceScore(m.content, prices);
      return { m, matched: sc.matched, score: sc.score, ratio: sc.matched ? sc.score / sc.matched : -1 };
    });
    ranked.sort((a, b) => b.ratio - a.ratio || b.score - a.score || b.matched - a.matched ||
      (BigInt(a.m.id) < BigInt(b.m.id) ? -1 : 1));
    const keep = ranked[0];
    const perfect = keep.matched > 0 && keep.score === keep.matched;
    const hasFreshPending = sorted.some(r => /^⏳/.test((r.content || '').trim()) && r.createdTimestamp && now - r.createdTimestamp < 45000);
    if (hasFreshPending && !perfect) return;
    for (const r of sorted) {
      if (r.id === keep.m.id) continue;
      try { await r.delete(); } catch (e) { /* already gone */ }
    }
  } catch (e) { /* ignore cleanup errors */ }
}
async function isOwnerMessageId(userMsgId, channel) {
  if (!owner) return true;
  try {
    const um = await channel.messages.fetch(userMsgId);
    return matchesOwner(um.author);
  } catch (e) { return false; }
}
async function cleanupReplies(userMsgId, channel) {
  try {
    if (!(await isOwnerMessageId(userMsgId, channel))) return;
    const fetched = await channel.messages.fetch({ after: userMsgId, limit: 50 });
    const replies = [...fetched.values()].filter(m => m.author && client.user && m.author.id === client.user.id && m.reference && m.reference.messageId === userMsgId);
    if (replies.length >= 2) await pruneReplyGroup(replies);
  } catch (e) { /* ignore cleanup errors */ }
}
function scheduleCleanup(msg, delays = [1200, 4000]) {
  for (const d of delays) setTimeout(() => { cleanupReplies(msg.id, msg.channel).catch(() => {}); }, d);
}
async function sweepDuplicates() {
  try {
    const ch = await client.channels.fetch(ACTIVE_CHANNEL_ID);
    const msgs = await ch.messages.fetch({ limit: 50 });
    const groups = new Map();
    const userById = new Map();
    for (const m of msgs.values()) {
      if (!m.author) continue;
      if (m.author.id !== client.user.id) userById.set(m.id, m);
      if (m.author.id !== client.user.id) continue;
      const refId = m.reference && m.reference.messageId;
      if (!refId) continue;
      if (!groups.has(refId)) groups.set(refId, []);
      groups.get(refId).push(m);
    }
    for (const [refId, arr] of groups) {
      if (owner) {
        const um = userById.get(refId);
        if (um && !matchesOwner(um.author)) continue;
        if (!um) {
          try { const fetched = await ch.messages.fetch(refId); if (!matchesOwner(fetched.author)) continue; } catch (e) { continue; }
        }
      }
      await pruneReplyGroup(arr);
    }
  } catch (e) { /* ignore sweep errors */ }
}

let catchingUp = false;
async function catchUp() {
  if (catchingUp) return;
  catchingUp = true;
  try {
    const ch = await retry(() => client.channels.fetch(ACTIVE_CHANNEL_ID), 5, 1500);
    const msgs = await retry(() => ch.messages.fetch({ limit: 50 }), 5, 1500);
    const arr = [...msgs.values()].filter(m => m.author && !m.author.bot)
      .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    if (!state.lastSeenId) {
      if (arr.length) { state.lastSeenId = arr[arr.length - 1].id; saveState(); }
      return;
    }
    const last = BigInt(state.lastSeenId);
    const fresh = arr.filter(m => BigInt(m.id) > last && !processed.has(m.id));
    if (fresh.length) console.log('[catchUp] пропущено сообщений:', fresh.length);
    for (const m of fresh) {
      if (processed.has(m.id)) continue;
      processed.add(m.id);
      rememberSeen(m.id);
      if (await processBindIfNeeded(m)) continue;
      if (!matchesOwner(m.author)) continue;
      console.log(`[catchUp msg] ${m.author.tag} att=${imageAttachments(m).length} text=${JSON.stringify((m.content || '').slice(0, 60))}`);
      if (!(await claimMessage(m))) { console.log('[dup] ответ уже есть, пропускаю', m.id); continue; }
      try { await handleMessage(m); } catch (e) { console.error('catchUp handle error:', e && e.message ? e.message : e); }
      scheduleCleanup(m);
      await sleep(1200);
    }
  } catch (e) { console.error('catchUp error:', e && e.message ? e.message : e); }
  finally { catchingUp = false; }
}

client.on('error', (e) => console.error('client error:', e && e.message ? e.message : e));
client.on('shardError', (e) => console.error('shard error:', e && e.message ? e.message : e));
client.on('shardDisconnect', (e) => console.error('shard disconnect:', e && e.code, e && e.reason));
client.on('shardReconnecting', () => console.error('shard reconnecting...'));
client.on('shardResume', () => { console.error('shard resumed'); setTimeout(() => catchUp().catch(() => {}), 2000); });
client.on('invalidated', () => { console.error('session invalidated'); process.exit(1); });

const startedAt = Date.now();
let lastReadyAt = startedAt;
let lastPingOkAt = startedAt;
setInterval(() => {
  try {
    const shard = client.ws && client.ws.shards && client.ws.shards.get(0);
    if (!shard) return;
    if (shard.status !== 0) {
      if (Date.now() - Math.max(lastReadyAt, startedAt) > 90000) {
        console.error('WS watchdog: shard status', shard.status, '→ перезапуск');
        process.exit(1);
      }
    } else {
      const ping = shard.ping;
      if (ping >= 0) lastPingOkAt = Date.now();
      else if (Date.now() - Math.max(lastReadyAt, startedAt) > 180000) {
        console.error('WS watchdog: нет heartbeat ack → перезапуск');
        process.exit(1);
      }
    }
  } catch (e) { console.error('watchdog error', e && e.message); }
}, 30000);

client.once('clientReady', () => {
  lastReadyAt = Date.now(); lastPingOkAt = Date.now();
  console.log(`SCMath готов: ${client.user.tag}, серверов: ${client.guilds.cache.size}`);
  Promise.resolve(getPool().ready).then(() => console.log('OCR готов')).catch(e => console.error('OCR init error', e));
  setTimeout(() => { sweepDuplicates().catch(() => {}); }, 5000);
  setInterval(() => { sweepDuplicates().catch(() => {}); }, 5 * 60 * 1000);
  setTimeout(() => catchUp().catch(() => {}), 1500);
});

client.on('messageCreate', async (msg) => {
  if (client.user && msg.author && msg.author.id === client.user.id) {
    const refId = msg.reference && msg.reference.messageId;
    if (refId) {
      setTimeout(async () => {
        if (ownReplyIds.has(msg.id)) return;
        // Another copy of the bot answered a message owned by this bound account:
        // remove its reply immediately so only this app's calculation is visible.
        if (owner) {
          try {
            const um = await msg.channel.messages.fetch(refId);
            if (um && matchesOwner(um.author)) {
              try { await msg.delete(); return; } catch (e) {}
            }
          } catch (e) {}
        }
        cleanupReplies(refId, msg.channel).catch(() => {});
      }, 650);
      setTimeout(() => { cleanupReplies(refId, msg.channel).catch(() => {}); }, 2500);
    }
    return;
  }
  if (msg.author.bot) return;
  if (msg.channelId !== ACTIVE_CHANNEL_ID) return;
  if (processed.has(msg.id)) return;
  processed.add(msg.id);
  rememberSeen(msg.id);
  if (await processBindIfNeeded(msg)) return;
  if (!matchesOwner(msg.author)) return;
  const content = (msg.content || '').trim();
  const images = imageAttachments(msg);
  console.log(`[msg] ${msg.author.tag} att=${images.length} text=${JSON.stringify(content.slice(0, 80))}`);
  if (!(await claimMessage(msg))) { console.log('[dup] ответ уже есть, пропускаю', msg.id); return; }
  await handleMessage(msg);
  scheduleCleanup(msg);
});
client.on('messageUpdate', async (_oldMsg, newMsg) => {
  try {
    let m = newMsg;
    if (!m || m.partial || !m.author || !m.content) m = await m.fetch().catch(() => null);
    if (!m || !m.author || !client.user || m.author.id !== client.user.id) return;
    const c = (m.content || '').trim();
    if (!c || /^⏳/.test(c)) return;
    const refId = m.reference && m.reference.messageId;
    if (!refId) return;
    setTimeout(() => { cleanupReplies(refId, m.channel).catch(() => {}); }, 700);
    setTimeout(() => { cleanupReplies(refId, m.channel).catch(() => {}); }, 3000);
  } catch (e) { /* ignore */ }
});

async function handleMessage(msg) {
  try {
    if (msg.author.bot) return;
    if (msg.channelId !== ACTIVE_CHANNEL_ID) return;
    const content = (msg.content || '').trim();
    const images = imageAttachments(msg);
    const channelId = msg.channelId;
    const ctx = getContext(channelId);

    // 0) Remember default price: "цена Название 5000"
    const priceCmd = content.match(/^\s*(?:цена|запомни\s+цену)\s+(.+?)\s*[:=—-]?\s*(\d[\d\s\u00a0]*)\s*(?:₽|руб\.?|р\.?)?\s*$/i);
    if (priceCmd) {
      const name = priceCmd[1].trim();
      const price = parseInt(priceCmd[2].replace(/[\s\u00a0]/g, ''), 10);
      if (name && price > 0) {
        setDefaultPrice(name, price);
        await replySafe(msg, `✅ Запомнил цену: ${name} — ${fmt(price)} ₽ по умолчанию.`);
        return;
      }
    }

    // 1) Learn unknown tiles: "запомни 1 Название"
    const isLearn = /^\s*(?:запомни|обучи|learn)\b/i.test(content);
    if (isLearn) {
      if (!ctx) { await replySafe(msg, 'Сначала пришли скриншот инвентаря.'); return; }
      const pairs = parseLearn(content);
      if (!pairs.length) { await replySafe(msg, 'Формат: `запомни 1 Название предмета` (несколько — через запятую).'); return; }
      const added = [], failed = [];
      for (const p of pairs) {
        const u = ctx.unknowns.find(x => x.idx === p.idx);
        if (!u) { failed.push(p.idx); continue; }
        try {
          const sp = [u.tile.c1 - u.tile.c0 + 1, u.tile.r1 - u.tile.r0 + 1];
          const it = addCustomItem(p.name, u.crop, sp);
          added.push(`#${p.idx} — ${it.name}`);
        } catch (e) { failed.push(p.idx); }
      }
      if (!added.length) { await replySafe(msg, 'Не понял номера плиток: ' + failed.join(', ')); return; }
      // rescan with updated custom icons
      try {
        const fresh = await doScan(ctx.pngBuf);
        contexts.set(channelId, { ts: Date.now(), pngBuf: ctx.pngBuf, scan: fresh.scan, unknowns: fresh.unknowns });
      } catch (e) { /* keep old ctx */ }
      const tail = failed.length ? `\nНе нашёл номера: ${failed.join(', ')}` : '';
      await replySafe(msg, `✅ Запомнил: ${added.join(', ')}${tail}\nТеперь эти предметы будут распознаваться. Пришли цены для расчёта.`);
      return;
    }

    // 2) Image message -> scan
    if (images.length) {
      const att = images[0];
      const placeholder = await replySafe(msg, '⏳ Сканирую инвентарь…');
      let pngBuf;
      try { pngBuf = await downloadAttachment(att); }
      catch (e) { await editSafe(placeholder, 'Не удалось скачать картинку: ' + e.message); return; }
      let result;
      try { result = await doScan(pngBuf); }
      catch (e) {
        if (e && e.message === 'SCAN_TIMEOUT') await editSafe(placeholder, '⏳ Сканирование заняло слишком долго — попробуй прислать скрин ещё раз.');
        else await editSafe(placeholder, 'Подарков на скриншоте не нашёл.');
        return;
      }
      contexts.set(channelId, { ts: Date.now(), pngBuf, scan: result.scan, unknowns: result.unknowns });
      let priceText = content;
      if (msg.reference && msg.reference.messageId) {
        try {
          const ref = await msg.channel.messages.fetch(msg.reference.messageId);
          if (ref && ref.content) priceText = (priceText + '\n' + ref.content).trim();
        } catch (e) { /* ignore */ }
      }
      const prices = parsePrices(priceText);
      const text = await formatResult(result.scan, prices);
      await editSafe(placeholder, { content: text, files: [] });
      return;
    }

    // 3) Reply to an image message -> scan that image
    if (msg.reference && msg.reference.messageId) {
      try {
        const ref = await msg.channel.messages.fetch(msg.reference.messageId);
        const refImages = ref ? imageAttachments(ref) : [];
        if (refImages.length) {
          const placeholder = await replySafe(msg, '⏳ Сканирую инвентарь…');
          const pngBuf = await downloadAttachment(refImages[0]);
          const result = await doScan(pngBuf);
          contexts.set(channelId, { ts: Date.now(), pngBuf, scan: result.scan, unknowns: result.unknowns });
          const priceText = content + (ref.content ? '\n' + ref.content : '');
          const prices = parsePrices(priceText);
          const text = await formatResult(result.scan, prices);
          await editSafe(placeholder, { content: text, files: [] });
          return;
        }
      } catch (e) { /* fallthrough */ }
    }

    // 4) Text-only price message using last scan in channel
    if (content && ctx) {
      const prices = parsePrices(content);
      if (prices.length) {
        const text = await formatResult(ctx.scan, prices);
        await replySafe(msg, text);
        return;
      }
    }
    if (/^!?\s*help\b|^помощь$/i.test(content)) {
      await replySafe(msg, 'Пришли скриншот инвентаря STALZONE. В подписи или следующим сообщением напиши цены, например: `Аптечка ученых 1000, Мультитул 500`. Неизвестные предметы нумеруются на картинке — научить можно так: `запомни 1 Название`.');
      return;
    }
  } catch (e) {
    console.error('Ошибка обработки сообщения:', e);
    try { await replySafe(msg, '⚠️ Не получилось обработать (сбой сети или сканирования). Попробуй ещё раз.'); } catch (_) {}
  }
}

process.on('unhandledRejection', (e) => console.error('unhandledRejection', e));

function readBotToken() {
  if (process.env.SCMATH_TOKEN_STDIN === '1') {
    return new Promise((resolve, reject) => {
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (d) => { buf += d; });
      process.stdin.on('end', () => resolve(buf.trim()));
      process.stdin.on('error', reject);
    });
  }
  try { return Promise.resolve(fs.readFileSync(TOKEN_PATH, 'utf8').trim()); }
  catch (e) { return Promise.resolve(''); }
}
readBotToken().then((token) => {
  if (!token) { console.error('Ошибка входа: токен не указан'); process.exit(1); }
  return client.login(token);
}).catch(e => { console.error('Ошибка входа:', e && e.message ? e.message : e); process.exit(1); });
