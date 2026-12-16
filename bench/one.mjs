// Runs every case for one engine variant and prints JSON results. Invoked by run.mjs.
import fs from 'node:fs';
import os from 'node:os';
import { ALL } from './variants.mjs';

const variant = ALL[process.argv[2]];
const DB = new URL('./data/mixed.db', import.meta.url).pathname;
const OUT = `${os.tmpdir()}/bench-export-${process.argv[2]}.csv`;
if (variant.init) await variant.init();

const stats = (xs) => { const s = [...xs].sort((a, b) => a - b); return { median: s[(s.length - 1) >> 1], p95: s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)], n: s.length }; };
function time(fn, runs = 10, warm = 2) {
  for (let i = 0; i < warm; i++) fn();
  const xs = [];
  for (let i = 0; i < runs; i++) { global.gc?.(); const t = process.hrtime.bigint(); fn(); xs.push(Number(process.hrtime.bigint() - t) / 1e6); }
  return stats(xs);
}

const results = {};
// open: fresh connection + first schema read
results.open = time(() => { const d = variant.open(DB); d.wireColumnar('SELECT name FROM sqlite_master'); d.close(); }, variant === ALL.sqljs ? 5 : 10, 1);

const db = variant.open(DB);
const Q = {
  page1: 'SELECT * FROM t LIMIT 1000',
  deepOffset: 'SELECT * FROM t LIMIT 1000 OFFSET 900000',
  keyset: 'SELECT * FROM t WHERE id > 900000 ORDER BY id LIMIT 1000',
  sortUnindexed: 'SELECT * FROM t ORDER BY score DESC LIMIT 1000',
  likeScan: "SELECT count(*) FROM t WHERE note LIKE '%juliet%kilo%'",
  page50k: 'SELECT * FROM t LIMIT 50000',
};
let bytes = {};
for (const [k, sql] of Object.entries(Q)) {
  results[`${k} · columnar`] = time(() => { bytes[k] = db.wireColumnar(sql).length; }, k === 'sortUnindexed' || k === 'likeScan' ? 5 : 10);
  if (db.wireJson && (k === 'page1' || k === 'page50k')) results[`${k} · json`] = time(() => db.wireJson(sql));
}
results['export CSV 1M rows'] = time(() => db.exportCsv('SELECT * FROM t', OUT), 3, 1);
const csvSize = fs.statSync(OUT).size; fs.rmSync(OUT);
results['10k UPDATEs in savepoint'] = time(() => db.updateMany(10000), 5, 1);
db.close();

console.log(JSON.stringify({ results, maxRssMB: process.resourceUsage().maxRSS / 1024, bytes, csvSize }));
