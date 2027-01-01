'use strict';
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { Client, GatewayIntentBits, Partials } = require('discord.js');
const { scanInventory, getPool } = require('./lib/scan');
const { parsePrices, compute, fmt, setDefaultPrice } = require('./lib/prices');
const { addCustomItem, loadCustomItems } = require('./lib/recognize');
const auction = require('./lib/auction');

const { DATA_DIR, TOKEN_PATH } = require('./lib/paths');
const ROOT = __dirname;
const ACTIVE_CHANNEL_ID = '1587910243755491500'; // #mathe
const STATE_PATH = path.join(DATA_DIR, 'state.json');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function retry(fn, tries = 5, base = 1200) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); }
    catch (e) {
      last = e;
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
async function replySafe(msg, content) { return retry(() => msg.reply(content), 5, 1500); }
async function editSafe(msg, content) { return retry(() => msg.edit(content), 5, 1500); }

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

async function hasOwnReply(msg) {
  try {
    const fetched = await msg.channel.messages.fetch({ after: msg.id, limit: 50 });
    for (const m of fetched.values()) {
      if (m.author && client.user && m.author.id === client.user.id && m.reference && m.reference.messageId === msg.id) return true;
    }
  } catch (e) { /* ignore network/cache errors */ }
  return false;
}
// If the same bot token is running on more than one device/process, only the first
// responder should answer: wait a short random moment and check for an existing reply.
async function claimMessage(msg) {
  if (await hasOwnReply(msg)) return false;
  await sleep(120 + Math.floor(Math.random() * 500));
  if (await hasOwnReply(msg)) return false;
  return true;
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
      console.log(`[catchUp msg] ${m.author.tag} att=${imageAttachments(m).length} text=${JSON.stringify((m.content || '').slice(0, 60))}`);
      if (!(await claimMessage(m))) { console.log('[dup] ответ уже есть, пропускаю', m.id); continue; }
      try { await handleMessage(m); } catch (e) { console.error('catchUp handle error:', e && e.message ? e.message : e); }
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
  setTimeout(() => catchUp().catch(() => {}), 1500);
});

client.on('messageCreate', async (msg) => {
  if (msg.author.bot) return;
  if (msg.channelId !== ACTIVE_CHANNEL_ID) return;
  if (processed.has(msg.id)) return;
  processed.add(msg.id);
  rememberSeen(msg.id);
  const content = (msg.content || '').trim();
  const images = imageAttachments(msg);
  console.log(`[msg] ${msg.author.tag} att=${images.length} text=${JSON.stringify(content.slice(0, 80))}`);
  if (!(await claimMessage(msg))) { console.log('[dup] ответ уже есть, пропускаю', msg.id); return; }
  await handleMessage(msg);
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
