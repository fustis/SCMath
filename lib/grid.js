'use strict';
// Detect STALZONE inventory grid (base cells) from black separator lines.

function isBlack(data, i) {
  return data[i] < 12 && data[i + 1] < 12 && data[i + 2] < 12;
}

function clusters(arr, thr) {
  const out = [];
  let s = -1, mx = 0;
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] > thr) {
      if (s < 0) { s = i; mx = arr[i]; } else if (arr[i] > mx) mx = arr[i];
    } else if (s >= 0) {
      out.push({ start: s, end: i - 1, max: mx, center: Math.round((s + i - 1) / 2), width: i - s });
      s = -1;
    }
  }
  if (s >= 0) out.push({ start: s, end: arr.length - 1, max: mx, center: Math.round((s + arr.length - 1) / 2), width: arr.length - s });
  return out;
}

function axisLines(counts) {
  const max = Math.max(...counts);
  if (max < 40) return [];
  const cs = clusters(counts, Math.max(40, max * 0.2));
  // Real grid separators are thin (1-4 px). Wide dark bands are UI borders/backgrounds.
  return cs.filter(c => c.width <= 12).map(c => c.center);
}

// Find the dominant arithmetic progression among candidate line positions.
function fitPitch(lines) {
  if (lines.length < 3) return null;
  const sorted = [...new Set(lines)].sort((a, b) => a - b);
  const diffs = [];
  for (let i = 1; i < sorted.length; i++) diffs.push(sorted[i] - sorted[i - 1]);
  if (!diffs.length) return null;
  const cands = [...new Set(diffs)].filter(d => d >= 24 && d <= 200);
  let best = null;
  for (const d of cands) {
    // how many consecutive diffs are (approximately) multiples of d
    let covered = 0;
    for (const df of diffs) {
      const k = Math.round(df / d);
      if (k >= 1 && Math.abs(df - k * d) <= 2) covered++;
    }
    if (covered < 2) continue;
    // pick anchor maximizing matched lines
    let bestChain = null;
    for (const anchor of sorted) {
      const matched = sorted.filter(l => Math.abs(((l - anchor) % d + d) % d) <= 2 || Math.abs(((l - anchor) % d + d) % d) >= d - 2);
      if (!bestChain || matched.length > bestChain.matched.length || (matched.length === bestChain.matched.length && anchor < bestChain.anchor)) {
        bestChain = { anchor, matched };
      }
    }
    if (!bestChain || bestChain.matched.length < 3) continue;
    const first = Math.min(...bestChain.matched), last = Math.max(...bestChain.matched);
    const bounds = [];
    for (let p = first; p <= last + 1; p += d) bounds.push(p);
    // re-align bounds to anchor residue
    const shift = ((bestChain.anchor - bounds[0]) % d + d) % d;
    const aligned = bounds.map(b => b + shift).filter(b => b <= last);
    const score = covered * 100 + aligned.length;
    if (!best || score > best.score) {
      best = { pitch: d, first, last, bounds: aligned, score, covered };
    }
  }
  return best;
}

function detectGrid(data, W, H) {
  const cc = new Array(W).fill(0), rc = new Array(H).fill(0);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 3;
      if (isBlack(data, i)) { cc[x]++; rc[y]++; }
    }
  }
  const colFit = fitPitch(axisLines(cc));
  const rowFit = fitPitch(axisLines(rc));
  if (!colFit || !rowFit) return null;
  if (colFit.bounds.length < 3 || rowFit.bounds.length < 3) return null;
  // The outer grid border can be a dark background strip instead of a black line
  // (e.g. rightmost column clipped against the UI panel), so extend the lattice
  // when the expected edge position is a continuous dark strip distinct from content.
  const L = new Uint8Array(W * H);
  for (let i = 0, p = 0; i < W * H * 3; i += 3, p++) L[p] = (data[i] + data[i + 1] + data[i + 2]) / 3;
  function edgeSupportAt(axis, pos, a, b) {
    let dark = 0, contrast = 0, n = 0;
    for (let t = a; t <= b; t++) {
      const x = axis === 'v' ? pos : t, y = axis === 'v' ? t : pos;
      if (x < 0 || x >= W || y < 0 || y >= H) continue;
      n++;
      const v = L[y * W + x];
      if (v >= 55) continue;
      dark++;
      for (const d of [-6, -5, -4, 4, 5, 6]) {
        const nx = axis === 'v' ? x + d : x, ny = axis === 'v' ? y : y + d;
        if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
        if (Math.abs(L[ny * W + nx] - v) > 12) { contrast++; break; }
      }
    }
    return n > 0 && dark / n >= 0.85 && contrast / n >= 0.07;
  }
  function edgeSupport(axis, pos, a, b) {
    for (let o = -2; o <= 2; o++) {
      const p = pos + o;
      if (p < 0 || p >= (axis === 'v' ? W : H)) continue;
      if (edgeSupportAt(axis, p, a, b)) return true;
    }
    return false;
  }
  function extend(bounds, pitch, len, axis, a, b) {
    const out = bounds.slice();
    while (out[0] - pitch >= 1 && edgeSupport(axis, out[0] - pitch, a, b)) out.unshift(out[0] - pitch);
    while (out[out.length - 1] + pitch <= len - 2 && edgeSupport(axis, out[out.length - 1] + pitch, a, b)) out.push(out[out.length - 1] + pitch);
    return out;
  }
  let colBounds = extend(colFit.bounds, colFit.pitch, W, 'v', rowFit.bounds[0], rowFit.bounds[rowFit.bounds.length - 1]);
  let rowBounds = extend(rowFit.bounds, rowFit.pitch, H, 'h', colBounds[0], colBounds[colBounds.length - 1]);
  colBounds = extend(colBounds, colFit.pitch, W, 'v', rowBounds[0], rowBounds[rowBounds.length - 1]);
  return { type: 'inv', cols: colBounds, rows: rowBounds, colPitch: colFit.pitch, rowPitch: rowFit.pitch };
}

function lineBlackFraction(data, W, H, fn, fixed, a, b, mode) {
  if (mode === 'seam') {
    // First the strict check for crisp screenshots.
    let oldHit = 0, oldN = 0;
    for (let t = a; t <= b; t++) {
      let mn = 255;
      for (let off = -3; off <= 3; off++) {
        const x = fn === 'v' ? fixed + off : t;
        const y = fn === 'v' ? t : fixed + off;
        if (x < 0 || x >= W || y < 0 || y >= H) continue;
        const i = (y * W + x) * 3;
        const l = (data[i] + data[i + 1] + data[i + 2]) / 3;
        if (l < mn) mn = l;
      }
      if (mn < 30) oldHit++;
      oldN++;
    }
    if (oldN && oldHit / oldN >= 0.7) return oldHit / oldN;
    // Blurred/downscaled trade seams: compare the aligned line's average darkness,
    // continuity and immediate-neighbour contrast; dark icon artwork is rejected.
    const lum = (x, y) => {
      if (x < 0 || x >= W || y < 0 || y >= H) return 255;
      const i = (y * W + x) * 3;
      return (data[i] + data[i + 1] + data[i + 2]) / 3;
    };
    let bestAvg = 999, bestDark = 0, bestSide = 0;
    for (let sh = -2; sh <= 2; sh++) {
      const pos = fixed + sh;
      let sum = 0, dark = 0, side = 0, n = 0;
      for (let t = a; t <= b; t++) {
        let minL = 255;
        for (let off = -1; off <= 1; off++) {
          const x = fn === 'v' ? pos + off : t;
          const y = fn === 'v' ? t : pos + off;
          const l = lum(x, y);
          if (l < minL) minL = l;
        }
        // line must be slightly darker than the immediate areas on both sides;
        // a broad dark icon (red gift artwork) has similar widths and is rejected
        let s1 = 0, s2 = 0;
        for (let k = 4; k <= 6; k++) {
          s1 += fn === 'v' ? lum(pos - k, t) : lum(t, pos - k);
          s2 += fn === 'v' ? lum(pos + k, t) : lum(t, pos + k);
        }
        const mnSide = Math.min(s1 / 3, s2 / 3);
        sum += minL;
        side += mnSide - minL;
        if (minL < 45) dark++;
        n++;
      }
      if (!n) continue;
      const avg = sum / n, df = dark / n, sd = side / n;
      if (df > bestDark || (df === bestDark && avg < bestAvg)) { bestDark = df; bestAvg = avg; bestSide = sd; }
    }
    return bestAvg < 44 && bestDark >= 0.78 && bestSide >= 1.0 ? bestDark : 0;
  }
  let hit = 0, total = 0;
  for (let t = a; t <= b; t++) {
    let ok = false;
    {
      for (let off = -2; off <= 2; off++) {
        const x = fn === 'v' ? fixed + off : t;
        const y = fn === 'v' ? t : fixed + off;
        if (x < 0 || x >= W || y < 0 || y >= H) continue;
        const i = (y * W + x) * 3;
        if ((data[i] + data[i + 1] + data[i + 2]) / 3 < 32) { ok = true; break; }
      }
    }
    if (ok) hit++;
    total++;
  }
  return total ? hit / total : 0;
}

// Trade window grid: thin dark seams with bright neighbours (not pure black).
function detectTradeGrid(data, W, H) {
  const L = new Uint8Array(W * H);
  for (let i = 0, p = 0; i < W * H * 3; i += 3, p++) L[p] = (data[i] + data[i + 1] + data[i + 2]) / 3;
  const fC = new Float64Array(W), fR = new Float64Array(H);
  for (let x = 0; x < W; x++) {
    let c = 0;
    for (let y = 0; y < H; y++) {
      const v = L[y * W + x];
      if (v >= 32) continue;
      let mx = 0;
      for (let d = 2; d <= 5; d++) {
        if (x - d >= 0 && L[y * W + x - d] > mx) mx = L[y * W + x - d];
        if (x + d < W && L[y * W + x + d] > mx) mx = L[y * W + x + d];
      }
      if (mx - v >= 9) c++;
    }
    fC[x] = c / H;
  }
  for (let y = 0; y < H; y++) {
    let c = 0;
    for (let x = 0; x < W; x++) {
      const v = L[y * W + x];
      if (v >= 32) continue;
      let mx = 0;
      for (let d = 2; d <= 5; d++) {
        if (y - d >= 0 && L[(y - d) * W + x] > mx) mx = L[(y - d) * W + x];
        if (y + d < H && L[(y + d) * W + x] > mx) mx = L[(y + d) * W + x];
      }
      if (mx - v >= 9) c++;
    }
    fR[y] = c / W;
  }
  function fit(f, len, range) {
    let best = null;
    const pMin = range ? range[0] : 64, pMax = range ? range[1] : 260;
    for (let p = pMin; p <= pMax; p++) {
      for (let ph = 0; ph < p; ph++) {
        let sum = 0, pos = 0, strong = 0;
        for (let b = ph; b < len; b += p) {
          let mx = 0;
          for (let d = -2; d <= 2; d++) { const q = b + d; if (q >= 0 && q < len && f[q] > mx) mx = f[q]; }
          if (mx > 0.12) { sum += Math.min(mx, 0.7) - 0.12; strong++; }
          pos++;
        }
        if (strong < 3 || pos < 2) continue;
        const score = sum;
        if (!best || score > best.score + 0.01) best = { p, ph, score, strong };
      }
    }
    if (!best) return null;
    const strong = [];
    for (let b = best.ph; b < len; b += best.p) {
      let mx = 0, mb = b;
      for (let d = -2; d <= 2; d++) { const q = b + d; if (q >= 0 && q < len && f[q] > mx) { mx = f[q]; mb = q; } }
      if (mx >= 0.16) strong.push(mb);
    }
    if (strong.length < 3) return null;
    // refine pitch from consecutive strong seams (removes quantization drift)
    const sd = [];
    for (let i = 1; i < strong.length; i++) sd.push(strong[i] - strong[i - 1]);
    sd.sort((a, b) => a - b);
    let p2 = best.p;
    if (sd.length) {
      const minD = sd[0];
      const small = sd.filter(d => d <= minD * 1.5);
      p2 = small[Math.floor(small.length / 2)];
    }
    if (p2 < 20 || p2 > 260) p2 = best.p;
    const first = strong[0], last = strong[strong.length - 1];
    let bounds = [];
    for (let b = first; b <= last + 2; b += p2) bounds.push(b);
    // Validate that every strong seam really sits on this lattice. Hidden seams
    // under multi-cell tiles and thick borders can skew consecutive diffs; then
    // re-fit the pitch by minimizing integer-multiple residuals.
    let maxRes = 0;
    for (const sp of strong) {
      const r = sp - first;
      maxRes = Math.max(maxRes, Math.abs(r - Math.round(r / p2) * p2));
    }
    if (bounds.length < 3 || maxRes > 3) {
      const rel = strong.map(x => x - first);
      let bestPitch = best.p, bestErr = Infinity;
      for (let p = 20; p <= 260; p++) {
        const steps = Math.round((last - first) / p);
        if (steps < 2) continue;
        let err = 0;
        for (const r of rel) {
          const k = Math.round(r / p);
          err += Math.abs(r - k * p);
          if (err > bestErr) break;
        }
        if (err < bestErr - 1e-9 || (Math.abs(err - bestErr) < 1e-9 && p > bestPitch)) { bestErr = err; bestPitch = p; }
      }
      if (bestErr < 1e9) p2 = bestPitch;
      bounds = [];
      for (let b = first; b <= last + 2; b += p2) {
        let mb = b, mv = f[b] || 0;
        for (let d = -2; d <= 2; d++) {
          const q = b + d;
          if (q >= 0 && q < len && f[q] > mv) { mv = f[q]; mb = q; }
        }
        bounds.push(mv >= 0.16 ? mb : b);
      }
    }
    if (bounds.length < 3) return null;
    return { pitch: p2, bounds };
  }
  let cols = fit(fC, W);
  let rows = null;
  if (cols) {
    const expRow = cols.pitch * 1.027;
    rows = fit(fR, H, [Math.max(64, Math.round(expRow * 0.92)), Math.round(expRow * 1.14)]);
  }
  if (!cols || !rows) {
    // Small/downscaled screenshots can have cell pitch below 64px (or a harmonic
    // double-pitch fit for columns); retry both axes on the small-pitch range.
    const c2 = fit(fC, W, [28, 260]);
    if (c2) {
      const er = c2.pitch * 1.027;
      const r2 = fit(fR, H, [Math.max(24, Math.round(er * 0.92)), Math.round(er * 1.14)]);
      if (r2) { cols = c2; rows = r2; }
    }
  }
  if (!cols || !rows) return null;
  // Outer grid frame can be a bright line instead of a dark seam (cropped trade window),
  // so the lattice fit may miss the first/last column or row. Extend it when a bright
  // continuous border is present at the expected pitch.
  function supportAt(axis, pos, a, b) {
    // Either a continuous bright outer frame or a continuous dark background strip
    // distinct from tile content (cropped trade window edges); compare to
    // immediate neighbours only so adjacent UI bars are not mistaken for a border.
    let bright = 0, dark = 0, contrast = 0, n = 0;
    for (let t = a; t <= b; t++) {
      const x = axis === 'v' ? pos : t, y = axis === 'v' ? t : pos;
      if (x < 0 || x >= W || y < 0 || y >= H) continue;
      n++;
      const v = L[y * W + x];
      if (v > 80) {
        let nb = 255;
        for (let d = -3; d <= 3; d++) {
          if (!d) continue;
          const nx = axis === 'v' ? x + d : x, ny = axis === 'v' ? y : y + d;
          if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
          const q = L[ny * W + nx];
          if (q < nb) nb = q;
        }
        if (nb < 90) bright++;
      }
      if (v < 55) {
        dark++;
        for (const d of [-6, -5, -4, 4, 5, 6]) {
          const nx = axis === 'v' ? x + d : x, ny = axis === 'v' ? y : y + d;
          if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
          if (Math.abs(L[ny * W + nx] - v) > 12) { contrast++; break; }
        }
      }
    }
    if (!n) return false;
    return bright / n >= 0.55 || (dark / n >= 0.85 && contrast / n >= 0.07);
  }
  function lineSupport(axis, pos, a, b) {
    for (let o = -2; o <= 2; o++) {
      const p = pos + o;
      if (p < 0 || p >= (axis === 'v' ? W : H)) continue;
      if (supportAt(axis, p, a, b)) return true;
    }
    return false;
  }
  function extend(bounds, pitch, len, axis, a, b) {
    const out = bounds.slice();
    while (out[0] - pitch >= 1 && lineSupport(axis, out[0] - pitch, a, b)) out.unshift(out[0] - pitch);
    while (out[out.length - 1] + pitch < len - 1 && lineSupport(axis, out[out.length - 1] + pitch, a, b)) out.push(out[out.length - 1] + pitch);
    return out;
  }
  let colBounds = extend(cols.bounds, cols.pitch, W, 'v', rows.bounds[0], rows.bounds[rows.bounds.length - 1]);
  let rowBounds = extend(rows.bounds, rows.pitch, H, 'h', colBounds[0], colBounds[colBounds.length - 1]);
  colBounds = extend(colBounds, cols.pitch, W, 'v', rowBounds[0], rowBounds[rowBounds.length - 1]);
  return { type: 'trade', cols: colBounds, rows: rowBounds, colPitch: cols.pitch, rowPitch: rows.pitch };
}

// Find where visible tile content ends below the last full grid line.
// Rows below the clipping point are uniform (very low pixel-to-pixel change).
function findContentBottom(data, W, H, x0, x1, yStart, yLimit) {
  const res = []; // 1 - uniform(image) => small diff
  let uniformRun = 0;
  for (let y = yStart; y <= yLimit; y++) {
    let d = 0, n = 0;
    for (let x = x0; x <= x1; x += 2) {
      const i = (y * W + x) * 3, j = ((y - 1) * W + x) * 3;
      d += Math.abs(data[i] - data[j]) + Math.abs(data[i + 1] - data[j + 1]) + Math.abs(data[i + 2] - data[j + 2]);
      n++;
    }
    const diff = d / n;
    if (diff < 1.2) { uniformRun++; }
    else { uniformRun = 0; res.push(y); }
    if (uniformRun >= 4) return y - uniformRun - 1;
  }
  return yLimit;
}

// Segment grid cells into item tiles using separator lines.
function segmentTiles(data, W, H, grid, opts = {}) {
  const { cols, colPitch, rowPitch } = grid;
  const sepMode = grid.type === 'trade' ? 'seam' : 'black';
  const nC = cols.length - 1;
  let rows = grid.rows.slice();
  const xGrid0 = cols[0], xGrid1 = cols[cols.length - 1];
  // partial last row below the last full boundary
  let partial = null;
  const lastLine = rows[rows.length - 1];
  const candBottom = Math.min(H - 1, lastLine + rowPitch);
  if (grid.type !== 'trade' && lastLine + 8 < H) {
    const contentBottom = findContentBottom(data, W, H, xGrid0 + 4, xGrid1 - 4, lastLine + 3, candBottom);
    if (contentBottom - lastLine >= 8) {
      partial = { rowIndex: rows.length - 1, visibleBottom: contentBottom, fullBottom: Math.min(H - 1, candBottom) };
      rows.push(Math.min(H - 1, candBottom));
    }
  }
  const nR = rows.length - 1;
  const maxR = partial ? partial.rowIndex : nR - 1;
  const parent = new Map();
  const key = (c, r) => c + ',' + r;
  function find(k) { while (parent.get(k) !== k) { parent.set(k, parent.get(parent.get(k))); k = parent.get(k); } return k; }
  function union(a, b) { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); }
  for (let r = 0; r <= maxR; r++) for (let c = 0; c < nC; c++) parent.set(key(c, r), key(c, r));
  const rowBottom = r => (partial && r === partial.rowIndex) ? partial.visibleBottom : rows[r + 1];
  for (let r = 0; r <= maxR; r++) {
    for (let c = 0; c < nC - 1; c++) {
      const bx = cols[c + 1];
      const y0 = rows[r] + 4, y1 = rowBottom(r) - 3;
      if (y1 <= y0) continue;
      const frac = lineBlackFraction(data, W, H, 'v', bx, y0, y1, sepMode);
      if (frac < 0.7) union(key(c, r), key(c + 1, r));
    }
  }
  for (let r = 0; r < maxR; r++) {
    const by = rows[r + 1];
    for (let c = 0; c < nC; c++) {
      const x0 = cols[c] + 4, x1 = cols[c + 1] - 4;
      const frac = lineBlackFraction(data, W, H, 'h', by, x0, x1, sepMode);
      if (frac < 0.7) union(key(c, r), key(c, r + 1));
    }
  }
  const groups = new Map();
  for (let r = 0; r <= maxR; r++) for (let c = 0; c < nC; c++) {
    const root = find(key(c, r));
    if (!groups.has(root)) groups.set(root, { c0: c, c1: c, r0: r, r1: r });
    const g = groups.get(root);
    g.c0 = Math.min(g.c0, c); g.c1 = Math.max(g.c1, c);
    g.r0 = Math.min(g.r0, r); g.r1 = Math.max(g.r1, r);
  }
  const tiles = [];
  for (const g of groups.values()) {
    const isPartial = partial && g.r1 === partial.rowIndex;
    const fullY1 = rows[g.r1 + 1] - 1;
    const y1 = isPartial ? Math.min(fullY1, partial.visibleBottom) : fullY1;
    tiles.push({
      ...g,
      x0: cols[g.c0] + 1, y0: rows[g.r0] + 1,
      x1: cols[g.c1 + 1] - 1, y1,
      fullY1,
      partial: !!isPartial,
    });
  }
  tiles.sort((a, b) => a.r0 - b.r0 || a.c0 - b.c0);
  return { tiles, cols, rows, colPitch, rowPitch };
}

module.exports = { detectGrid, detectTradeGrid, segmentTiles };
