const fs = require('fs');
const path = require('path');
const sharp = require('/home/Fusty/Projects/SCMathBot/node_modules/sharp');
const { detectGrid, segmentTiles } = require('/home/Fusty/Projects/SCMathBot/lib/grid');

const ROOT = '/home/Fusty/Projects/SCMathBot';
const DB = path.join(ROOT, 'data', 'stalzone-database');
const S = 32;

async function iconDesc(file) {
  const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const W = info.width, H = info.height;
  const bg = 38;
  const rgb = Buffer.alloc(W * H * 3);
  for (let i = 0, j = 0; i < W * H * 4; i += 4, j += 3) {
    const a = data[i + 3] / 255;
    rgb[j] = Math.round(data[i] * a + bg * (1 - a));
    rgb[j + 1] = Math.round(data[i + 1] * a + bg * (1 - a));
    rgb[j + 2] = Math.round(data[i + 2] * a + bg * (1 - a));
  }
  return sharp(rgb, { raw: { width: W, height: H, channels: 3 } })
    .resize(S, S, { fit: 'fill', kernel: 'lanczos3' }).raw().toBuffer();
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

function norm(a, mask) {
  return Math.sqrt(dot(a, a, mask));
}

function shiftedMSE(a, b, mask, dx, dy) {
  const ds = [];
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const p = y * S + x;
      if (mask[p]) continue;
      const sx = x + dx, sy = y + dy;
      let bi = (sy * S + sx) * 3;
      const ai = p * 3;
      if (sx < 0 || sx >= S || sy < 0 || sy >= S) { bi = (y * S + x) * 3; } // clamp
      const d = Math.abs(a[ai] - b[bi]) + Math.abs(a[ai + 1] - b[bi + 1]) + Math.abs(a[ai + 2] - b[bi + 2]);
      ds.push(d);
    }
  }
  ds.sort((x, y) => x - y);
  const keep = Math.floor(ds.length * 0.75);
  let s = 0;
  for (let i = 0; i < keep; i++) s += ds[i];
  return s / keep;
}

(async () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'catalog.json'), 'utf8'));
  const withIcons = catalog.filter(c => c.icon && fs.existsSync(path.join(DB, c.icon)));
  const cachePath = path.join(ROOT, 'data', 'icon_zm32.json');
  let zms;
  if (fs.existsSync(cachePath)) {
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (raw.ids.length === withIcons.length && raw.ids.every((id, i) => id === withIcons[i].id)) {
      zms = raw.zms.map(s => Float32Array.from(s));
      console.log('cache hit');
    }
  }
  if (!zms) {
    const mask = buildMask();
    zms = [];
    for (const it of withIcons) {
      const d = await iconDesc(path.join(DB, it.icon));
      const z = zeroMean(d, mask);
      zms.push(Array.from(z).map(v => Math.round(v)));
    }
    fs.writeFileSync(cachePath, JSON.stringify({ ids: withIcons.map(c => c.id), zms }));
    console.log('built');
  }
  zms = zms.map(s => Float32Array.from(s));

  const png = path.join(ROOT, 'samples', 'full1.png');
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  const g = detectGrid(data, info.width, info.height);
  const tiles = segmentTiles(data, info.width, info.height, g);
  const mask = buildMask();
  const norms = zms.map(z => norm(z, mask));

  // build contact sheet: each 1x1 tile + top-1 icon
  const sheetParts = [];
  let sheetIdx = 0;
  for (const t of tiles) {
    const cw = t.c1 - t.c0 + 1, rh = t.r1 - t.r0 + 1;
    if (cw !== 1 || rh !== 1) continue;
    const tw = t.x1 - t.x0 + 1, th = t.y1 - t.y0 + 1;
    const tb = await sharp(png).extract({ left: t.x0, top: t.y0, width: tw, height: th }).resize(S, S, { fit: 'fill', kernel: 'lanczos3' }).removeAlpha().raw().toBuffer();
    const zt = zeroMean(tb, mask);
    const nt = norm(zt, mask);
    const pre = [];
    for (let i = 0; i < withIcons.length; i++) {
      const corr = dot(zt, zms[i], mask) / (nt * norms[i] + 1e-6);
      pre.push({ i, corr });
    }
    pre.sort((a, b) => b.corr - a.corr);
    const cands = pre.slice(0, 60).map(c => {
      let best = 1e9, bdx = 0, bdy = 0;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const m = shiftedMSE(zt, zms[c.i], mask, dx, dy);
        if (m < best) { best = m; bdx = dx; bdy = dy; }
      }
      return { ...c, mse: best, bdx, bdy };
    });
    cands.sort((a, b) => a.mse - b.mse);
    const top = cands.slice(0, 3).map(c => `${withIcons[c.i].name} [${withIcons[c.i].id}] mse=${c.mse.toFixed(1)} corr=${c.corr.toFixed(2)} d=${c.bdx},${c.bdy}`);
    console.log(`c${t.c0} r${t.r0}: ` + top.join(' || '));
    // contact sheet pair: tile and top1 icon
    const top1 = withIcons[cands[0].i];
    const tileBig = await sharp(png).extract({ left: t.x0, top: t.y0, width: tw, height: th }).resize(128, 132, { kernel: 'nearest' }).png().toBuffer();
    const iconBig = await sharp(path.join(DB, top1.icon)).resize(128, 132, { fit: 'fill' }).flatten({ background: { r: 38, g: 38, b: 38 } }).png().toBuffer();
    const x = (sheetIdx % 6) * 270, y = Math.floor(sheetIdx / 6) * 140;
    sheetParts.push({ input: tileBig, left: x, top: y });
    sheetParts.push({ input: iconBig, left: x + 132, top: y });
    sheetIdx++;
  }
  await sharp({ create: { width: 6 * 270, height: Math.ceil(sheetIdx / 6) * 140, channels: 3, background: { r: 20, g: 20, b: 20 } } })
    .composite(sheetParts).png().toFile(path.join(ROOT, 'samples', 'sheet.png'));
  console.log('sheet tiles', sheetIdx);
})();
