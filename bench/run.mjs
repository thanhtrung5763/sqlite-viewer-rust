// Runs each variant in its own process (so peak RSS is per-engine) and writes bench/RESULTS.md.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { ALL } from './variants.mjs';

const dbPath = new URL('./data/mixed.db', import.meta.url).pathname;
if (!fs.existsSync(dbPath)) { console.error('run `npm run bench:data` first'); process.exit(1); }
const out = {};
for (const key of Object.keys(ALL)) {
  process.stderr.write(`running ${ALL[key].label}…\n`);
  const raw = execFileSync(process.execPath, ['--expose-gc', '--no-warnings', new URL('./one.mjs', import.meta.url).pathname, key], { maxBuffer: 1 << 26 });
  out[key] = JSON.parse(raw.toString().trim().split('\n').pop());
}
const keys = Object.keys(ALL);
const cases = [...new Set(keys.flatMap((k) => Object.keys(out[k].results)))];
const fmt = (r) => (r ? `${r.median.toFixed(1)} / ${r.p95.toFixed(1)}` : '—');
let md = `# Benchmark results\n\nMachine: ${os.cpus()[0].model}, ${(os.totalmem() / 2 ** 30).toFixed(0)} GB, Node ${process.version}, ${os.platform()}-${os.arch()}\n`;
md += `Dataset: ${(fs.statSync(dbPath).size / 1e6).toFixed(0)} MB, 1M rows × 8 mixed columns (int, real, text, blob, null)\n\n`;
md += 'Times in ms, median / p95 (warm OS page cache). "columnar" = rows packed into one binary buffer ready for postMessage; "json" = row objects + JSON.stringify (what a naive webview RPC does).\n\n';
md += `| case | ${keys.map((k) => ALL[k].label).join(' | ')} |\n|---|${keys.map(() => '---:').join('|')}|\n`;
for (const c of cases) md += `| ${c} | ${keys.map((k) => fmt(out[k].results[c])).join(' | ')} |\n`;
md += `| peak RSS (MB) | ${keys.map((k) => out[k].maxRssMB.toFixed(0)).join(' | ')} |\n`;
fs.writeFileSync(new URL('./RESULTS.md', import.meta.url), md);
fs.writeFileSync(new URL('./results.json', import.meta.url), JSON.stringify(out, null, 2));
console.log(md);
