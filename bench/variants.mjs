// One adapter per engine, all with the same surface:
// open(path) -> { rows(sql) -> row objects, wire(sql) -> bytes ready for webview postMessage,
//                 exportCsv(sql, out), updateMany(n), close() }
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

// ---- shared JS helpers ------------------------------------------------------
const csvCell = (v) => {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number' || typeof v === 'bigint') return String(v);
  if (v instanceof Uint8Array) return `x'${Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('hex')}'`;
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};
function exportCsvFromIter(cols, iter, out) {
  const fd = fs.openSync(out, 'w');
  let buf = cols.join(',') + '\n', n = 0;
  for (const r of iter) {
    let line = '';
    for (let c = 0; c < r.length; c++) line += (c ? ',' : '') + csvCell(r[c]);
    buf += line + '\n'; n++;
    if (buf.length > 1 << 20) { fs.writeSync(fd, buf); buf = ''; }
  }
  fs.writeSync(fd, buf); fs.closeSync(fd);
  return n;
}
// Columnar encoder in plain JS (same layout as the Rust one) from array-rows.
const enc = new TextEncoder();
function columnarFromArrays(cols, rows) {
  const n = rows.length, nc = cols.length;
  let size = 8; const names = cols.map((c) => enc.encode(c));
  for (const nm of names) size += 4 + nm.length;
  // first pass for size
  const textCache = new Array(nc);
  for (let c = 0; c < nc; c++) {
    let s = 4 + n; const tc = new Array(n);
    for (let r = 0; r < n; r++) {
      const v = rows[r][c];
      if (v === null) continue;
      if (typeof v === 'number' || typeof v === 'bigint') s += 8;
      else if (typeof v === 'string') { const b = enc.encode(v); tc[r] = b; s += 4 + b.length; }
      else s += 4 + v.length;
    }
    textCache[c] = tc; size += s;
  }
  const out = new Uint8Array(size), dv = new DataView(out.buffer);
  let o = 0;
  dv.setUint32(o, nc, true); o += 4; dv.setUint32(o, n, true); o += 4;
  for (const nm of names) { dv.setUint32(o, nm.length, true); o += 4; out.set(nm, o); o += nm.length; }
  for (let c = 0; c < nc; c++) {
    const lenAt = o; o += 4; const tagsAt = o; o += n; const valsStart = o;
    for (let r = 0; r < n; r++) {
      const v = rows[r][c];
      if (v === null) { out[tagsAt + r] = 0; }
      else if (typeof v === 'number') {
        if (Number.isInteger(v)) { out[tagsAt + r] = 1; dv.setBigInt64(o, BigInt(v), true); }
        else { out[tagsAt + r] = 2; dv.setFloat64(o, v, true); }
        o += 8;
      } else if (typeof v === 'bigint') { out[tagsAt + r] = 1; dv.setBigInt64(o, v, true); o += 8; }
      else if (typeof v === 'string') { const b = textCache[c][r]; out[tagsAt + r] = 3; dv.setUint32(o, b.length, true); o += 4; out.set(b, o); o += b.length; }
      else { out[tagsAt + r] = 4; dv.setUint32(o, v.length, true); o += 4; out.set(v, o); o += v.length; }
    }
    dv.setUint32(lenAt, o - valsStart, true);
  }
  return out;
}
// What VS Code's webview.postMessage does with plain objects: JSON.
const jsonWire = (rows) => JSON.stringify(rows, (k, v) =>
  v instanceof Uint8Array ? Buffer.from(v).toString('base64') : typeof v === 'bigint' ? Number(v) : v);

const UPDATE_SQL = 'UPDATE t SET name = ? WHERE id = ?';
const updArgs = (i) => [`x${i}`, (i * 97) % 1_000_000 + 1];

// ---- A: node:sqlite ----------------------------------------------------------
export const nodeSqlite = {
  label: 'A node:sqlite',
  open(path) {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path);
    const cache = new Map();
    const prep = (sql) => { let s = cache.get(sql); if (!s) { s = db.prepare(sql); cache.set(sql, s); } return s; };
    const prepArr = (sql) => { const k = 'A:' + sql; let s = cache.get(k); if (!s) { s = db.prepare(sql); s.setReturnArrays(true); cache.set(k, s); } return s; };
    return {
      rows: (sql) => prep(sql).all(),
      wireJson: (sql) => jsonWire(prep(sql).all()),
      wireColumnar: (sql) => { const s = prepArr(sql); const rows = s.all(); return columnarFromArrays(s.columns().map((c) => c.name), rows); },
      exportCsv: (sql, out) => { const s = db.prepare(sql); s.setReturnArrays(true); return exportCsvFromIter(s.columns().map((c) => c.name), s.iterate(), out); },
      updateMany: (n) => { db.exec('SAVEPOINT b'); const st = prep(UPDATE_SQL); for (let i = 0; i < n; i++) st.run(...updArgs(i)); db.exec('ROLLBACK TO b; RELEASE b'); },
      close: () => db.close(),
    };
  },
};

// ---- B: better-sqlite3 -------------------------------------------------------
export const betterSqlite = {
  label: 'B better-sqlite3',
  open(path) {
    const Database = require('better-sqlite3');
    const db = new Database(path);
    const cache = new Map();
    const prep = (sql) => { let s = cache.get(sql); if (!s) { s = db.prepare(sql); cache.set(sql, s); } return s; };
    const prepRaw = (sql) => { const k = 'R:' + sql; let s = cache.get(k); if (!s) { s = db.prepare(sql).raw(true); cache.set(k, s); } return s; };
    return {
      rows: (sql) => prep(sql).all(),
      wireJson: (sql) => jsonWire(prep(sql).all()),
      wireColumnar: (sql) => { const s = prepRaw(sql); return columnarFromArrays(s.columns().map((c) => c.name), s.all()); },
      exportCsv: (sql, out) => { const s = db.prepare(sql).raw(true); return exportCsvFromIter(s.columns().map((c) => c.name), s.iterate(), out); },
      updateMany: (n) => { db.exec('SAVEPOINT b'); const st = prep(UPDATE_SQL); for (let i = 0; i < n; i++) st.run(...updArgs(i)); db.exec('ROLLBACK TO b; RELEASE b'); },
      close: () => db.close(),
    };
  },
};

// ---- C: Rust (napi-rs + rusqlite) -------------------------------------------
export const rust = {
  label: 'C rust (napi-rs)',
  open(path) {
    const { RustDb } = require('./rust_engine.node');
    const db = new RustDb(path);
    return {
      rows: null, // Rust path intentionally skips JS row objects
      wireJson: null,
      wireColumnar: (sql) => db.queryColumnar(sql),
      exportCsv: (sql, out) => db.exportCsv(sql, out),
      updateMany: (n) => db.updateMany(n),
      close: () => db.close(),
    };
  },
};

// ---- D: sql.js (WASM, whole file in memory) ----------------------------------
let SQL;
export const sqljs = {
  label: 'D sql.js (wasm)',
  async init() { SQL = await require('sql.js')(); },
  open(path) {
    const db = new SQL.Database(fs.readFileSync(path));
    const cache = new Map();
    const prep = (sql) => { let s = cache.get(sql); if (!s) { s = db.prepare(sql); cache.set(sql, s); } return s; };
    const allArrays = (sql) => { const s = prep(sql); const rows = []; while (s.step()) rows.push(s.get()); s.reset(); return [s.getColumnNames(), rows]; };
    const allObjs = (sql) => { const s = prep(sql); const rows = []; while (s.step()) rows.push(s.getAsObject()); s.reset(); return rows; };
    return {
      rows: allObjs,
      wireJson: (sql) => jsonWire(allObjs(sql)),
      wireColumnar: (sql) => { const [c, r] = allArrays(sql); return columnarFromArrays(c, r); },
      exportCsv: (sql, out) => {
        const s = db.prepare(sql);
        const it = { *[Symbol.iterator]() { while (s.step()) yield s.get(); } };
        const n = exportCsvFromIter(s.getColumnNames(), it, out); s.free(); return n;
      },
      updateMany: (n) => { db.exec('SAVEPOINT b'); const st = prep(UPDATE_SQL); for (let i = 0; i < n; i++) { st.run(updArgs(i)); } db.exec('ROLLBACK TO b; RELEASE b'); },
      close: () => db.close(),
    };
  },
};

export const ALL = { nodeSqlite, betterSqlite, rust, sqljs };
