'use strict';
const fs = require('fs');
const { scanInventory } = require('./scan');
const { compute } = require('./prices');

(async () => {
  const file = process.argv[2];
  let out;
  try {
    const buf = await fs.promises.readFile(file);
    const scan = await scanInventory(buf);
    const res = compute(scan, []);
    const items = [];
    for (const p of res.priced) {
      for (const g of p.targets) {
        const si = (p.sellItems || []).find(x => x.g === g);
        items.push({
          name: g.name,
          qty: g.qty,
          buyPrice: p.price,
          buySum: g.qty * p.price,
          sellPrice: si ? si.price : null,
          sellGross: si ? si.gross : null,
          sellNet: si ? si.net : null,
        });
      }
    }
    out = {
      ok: true,
      items,
      totalBuy: res.total,
      sellGross: res.sellGrossTotal,
      sellNet: res.sellNetTotal,
      profit: res.sellNetTotal - res.total,
    };
  } catch (e) {
    out = { ok: false, error: e && e.message ? e.message : String(e) };
  }
  process.stdout.write('\n___SCMATH_JSON___' + JSON.stringify(out) + '\n');
  process.exit(0);
})();
