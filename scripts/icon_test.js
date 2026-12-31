const fs = require('fs');
const path = require('path');
const sharp = require('/home/Fusty/Projects/SCMathBot/node_modules/sharp');
const { detectGrid, segmentTiles } = require('/home/Fusty/Projects/SCMathBot/lib/grid');

const ROOT = '/home/Fusty/Projects/SCMathBot';
const DB = path.join(ROOT, 'data', 'stalzone-database');
const S = 24; // descriptor size

async function iconDesc(file) {
  const img = sharp(file).ensureAlpha();
  const { data, info } = await img.raw().toBuffer({ resolveWithObject: true });
  const W = info.width, H = info.height;
  // composite on dark bg
  const bg = 38;
  const rgb = Buffer.alloc(W * H * 3);
  for (let i = 0, j = 0; i < W * H * 4; i += 4, j += 3) {
    const a = data[i + 3] / 255;
    rgb[j] = Math.round(data[i] * a + bg * (1 - a));
    rgb[j + 1] = Math.round(data[i + 1] * a + bg * (1 - a));
    rgb[j + 2] = Math.round(data[i + 2] * a + bg * (1 - a));
  }
  const out = await sharp(rgb, { raw: { width: W, height: H, channels: 3 } }).resize(S, S, { fit: 'fill', kernel: 'lanczos3' }).raw().toBuffer();
  return out;
}

async function tileDesc(png, x0, y0, w, h) {
  return sharp(png).extract({ left: x0, top: y0, width: w, height: h }).resize(S, S, { fit: 'fill', kernel: 'lanczos3' }).removeAlpha().raw().toBuffer();
}

function score(a, b, ignore) {
  const n = S * S;
  const ds = [];
  for (let p = 0; p < n; p++) {
    if (ignore[p]) continue;
    const i = p * 3;
    const d = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    ds.push(d);
  }
  ds.sort((x, y) => x - y);
  const keep = Math.floor(ds.length * 0.72);
  let s = 0;
  for (let i = 0; i < keep; i++) s += ds[i];
  return s / keep;
}

// ignore mask for 1x1 tiles: lock top-left, count top-right, weight bottom-left, bottom rarity line
function mask1x1() {
  const m = new Uint8Array(S * S);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const fx = x / S, fy = y / S;
    let ig = false;
    if (fy < 0.30 && fx < 0.34) ig = true;      // lock
    if (fy < 0.26 && fx > 0.55) ig = true;      // count
    if (fy > 0.74 && fx < 0.72) ig = true;      // weight
    if (fy > 0.94) ig = true;                   // bottom line
    m[y * S + x] = ig ? 1 : 0;
  }
  return m;
}

(async () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'catalog.json'), 'utf8'));
  const withIcons = catalog.filter(c => c.icon && fs.existsSync(path.join(DB, c.icon)));
  console.log('icons', withIcons.length);
  const cachePath = path.join(ROOT, 'data', 'icon_desc_24.bin');
  let descs = null;
  const descSize = S * S * 3;
  if (fs.existsSync(cachePath) && fs.statSync(cachePath).size === withIcons.length * descSize) {
    const buf = fs.readFileSync(cachePath);
    descs = withIcons.map((_, i) => buf.subarray(i * descSize, (i + 1) * descSize));
    console.log('loaded cache');
  } else {
    descs = [];
    const t0 = Date.now();
    for (let i = 0; i < withIcons.length; i++) {
      try { descs.push(await iconDesc(path.join(DB, withIcons[i].icon))); }
      catch (e) { descs.push(Buffer.alloc(descSize)); console.error('bad', withIcons[i].id, e.message); }
      if (i % 400 === 0) process.stderr.write(i + ' ');
    }
    fs.writeFileSync(cachePath, Buffer.concat(descs));
    console.log('built in', ((Date.now() - t0) / 1000).toFixed(1), 's');
  }

  const png = path.join(ROOT, 'samples', 'full1.png');
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  const g = detectGrid(data, info.width, info.height);
  const tiles = segmentTiles(data, info.width, info.height, g);
  const mask = mask1x1();
  let tested = 0;
  for (const t of tiles) {
    const cols = t.c1 - t.c0 + 1, rows = t.r1 - t.r0 + 1;
    if (cols !== 1 || rows !== 1) continue;
    if (t.y1 >= info.height) continue;
    const td = await tileDesc(png, t.x0, t.y0, t.x1 - t.x0 + 1, t.y1 - t.y0 + 1);
    const res = [];
    for (let i = 0; i < withIcons.length; i++) res.push({ i, s: score(td, descs[i], mask) });
    res.sort((a, b) => a.s - b.s);
    console.log(`cell c${t.c0} r${t.r0}: ` + res.slice(0, 3).map(r => `${withIcons[r.i].name} [${withIcons[r.i].id}] ${r.s.toFixed(0)}`).join(' | '));
    tested++;
  }
  console.log('tested', tested);
})();
