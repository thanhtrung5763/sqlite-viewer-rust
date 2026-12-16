// Black-box comparison of SQLite editor extensions inside a real VS Code.
// For each extension and database: launch an isolated VS Code (own user data and
// extensions dir) with Chrome DevTools enabled, open the file via Quick Open, and
// time until a known cell value (row 1) is visible in any frame. Memory is the
// summed RSS of all processes of that VS Code instance.
//
// Usage: node bench/compare.mjs <vscode.app> <workspaceDir> <name=extensionsDir>... [-- idle file.db ...]
// Env: RUNS (default 3), MARKER (text of row 1 to wait for), CMP_TMP (short dir for user data).
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const args = process.argv.slice(2);
const sep = args.indexOf('--');
const [app, ws, ...extArgs] = sep < 0 ? args : args.slice(0, sep);
const files = sep < 0 ? fs.readdirSync(ws).filter((f) => f.endsWith('.db')) : args.slice(sep + 1);
const exts = extArgs.map((a) => a.split('='));
const RUNS = Number(process.env.RUNS ?? 3);
const MARKER = process.env.MARKER ?? 'kilo.1@example.com';
const OUT = path.join(ws, '..', 'results');
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Summed RSS (MB) of every process whose command line contains `tag`. */
function rssMB(tag) {
  const ps = execFileSync('ps', ['-axww', '-o', 'rss=,command='], { maxBuffer: 1 << 26 }).toString();
  let kb = 0;
  for (const line of ps.split('\n')) if (line.includes(tag)) kb += Number(line.trim().split(/\s+/, 1)[0]) || 0;
  return kb / 1024;
}

async function frameHas(page, text) {
  for (const f of page.frames()) {
    try { if (await f.evaluate((t) => document.body?.innerText.includes(t), text)) return true; } catch { /* detached / navigating */ }
  }
  return false;
}

async function runOnce(name, extDir, file, run) {
  // Short path: VS Code's IPC socket lives in the user data dir and must stay under 103 chars.
  const userDir = fs.mkdtempSync(path.join(process.env.CMP_TMP ?? '/tmp', 'u'));
  fs.mkdirSync(path.join(userDir, 'User'), { recursive: true });
  fs.writeFileSync(path.join(userDir, 'User', 'settings.json'), JSON.stringify({
    'workbench.startupEditor': 'none', 'telemetry.telemetryLevel': 'off', 'extensions.autoUpdate': false,
    'extensions.autoCheckUpdates': false, 'update.mode': 'none', 'security.workspace.trust.enabled': false,
    'chat.disableAIFeatures': true, 'workbench.tips.enabled': false,
    'sqliteViewer.maxFileSize': 4000, // let the original open files above its 200 MB default
  }));
  const port = 9300 + Math.floor(Math.random() * 500);
  const bin = path.join(app, 'Contents/MacOS/Code');
  const proc = spawn(bin, [`--user-data-dir=${userDir}`, `--extensions-dir=${extDir}`, `--remote-debugging-port=${port}`,
    '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--new-window', ws], { stdio: 'ignore' });
  let browser;
  try {
    // Connect only once the workbench window exists (earlier connections miss it).
    for (let i = 0; i < 300; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        if (list.some((t) => t.type === 'page' && t.url.includes('workbench'))) break;
      } catch { /* not listening yet */ }
      await sleep(200);
    }
    browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null });
    let page;
    for (let i = 0; i < 100 && !page; i++) {
      page = (await browser.pages()).find((p) => p.url().includes('workbench'));
      if (!page) await sleep(200);
    }
    await page.waitForSelector('.monaco-workbench', { timeout: 60000 });
    await sleep(6000); // let startup work settle
    const before = rssMB(userDir);
    if (file === 'idle') { await sleep(4500); return { ms: null, before, after: rssMB(userDir) }; }
    await page.keyboard.down('Meta'); await page.keyboard.press('p'); await page.keyboard.up('Meta');
    await sleep(700);
    await page.keyboard.type(path.basename(file));
    await sleep(1500);
    const t0 = performance.now();
    await page.keyboard.press('Enter');
    let ms = null;
    while (performance.now() - t0 < 120000) {
      if (await frameHas(page, MARKER)) { ms = performance.now() - t0; break; }
      await sleep(25);
    }
    await sleep(3000);
    const after = rssMB(userDir);
    await page.screenshot({ path: path.join(OUT, `${name}-${path.basename(file, '.db')}-${run}.png`) });
    return { ms, before, after };
  } finally {
    try { await browser?.disconnect(); } catch { /* ignore */ }
    proc.kill('SIGTERM');
    await sleep(1500);
    try { process.kill(proc.pid, 'SIGKILL'); } catch { /* already gone */ }
    await sleep(500);
  }
}

const median = (xs) => { const s = xs.filter((x) => x !== null).sort((a, b) => a - b); return s.length ? s[(s.length - 1) >> 1] : null; };
const results = [];
for (const file of files) {
  for (let run = 1; run <= RUNS; run++) {
    for (const [name, dir] of run % 2 ? exts : [...exts].reverse()) { // alternate order between runs
      const r = await runOnce(name, dir, file, run);
      console.log(`${file}  ${name.padEnd(8)} run ${run}: first row ${r.ms === null ? 'TIMEOUT' : r.ms.toFixed(0) + ' ms'}, memory +${(r.after - r.before).toFixed(0)} MB (total ${r.after.toFixed(0)} MB)`);
      results.push({ file, name, run, ...r });
    }
  }
}
// Memory is reported against an idle instance (same extensions, no file opened), measured at the same point.
const idle = (name) => median(results.filter((r) => r.file === 'idle' && r.name === name).map((r) => r.after));
console.log('\n| file | extension | first row visible (median) | total memory (median) | over idle |\n|---|---|---:|---:|---:|');
for (const file of files.filter((f) => f !== 'idle')) for (const [name] of exts) {
  const rs = results.filter((r) => r.file === file && r.name === name);
  const m = median(rs.map((r) => r.ms));
  const total = median(rs.map((r) => r.after));
  const base = idle(name);
  console.log(`| ${file} | ${name} | ${m === null ? 'timeout' : `${m.toFixed(0)} ms`} | ${total.toFixed(0)} MB | ${base === null ? '?' : `+${(total - base).toFixed(0)} MB`} |`);
}
fs.writeFileSync(path.join(OUT, 'compare.json'), JSON.stringify(results, null, 2));
