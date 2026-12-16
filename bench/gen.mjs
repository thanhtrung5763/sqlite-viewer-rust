// Generates bench/data/mixed.db (or $OUT): $ROWS (default 1M) rows of mixed types (int, real, text, blob, null).
import Database from 'better-sqlite3';
import fs from 'node:fs';
const ROWS = Number(process.env.ROWS ?? 1_000_000);
fs.mkdirSync(new URL('./data/', import.meta.url), { recursive: true });
const path = process.env.OUT ?? new URL('./data/mixed.db', import.meta.url).pathname;
fs.rmSync(path, { force: true });
const db = new Database(path);
db.pragma('journal_mode = WAL');
db.exec(`CREATE TABLE t (
  id INTEGER PRIMARY KEY, name TEXT, email TEXT, score REAL, qty INTEGER,
  note TEXT, data BLOB, created TEXT)`);
let seed = 42;
const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const words = ['alpha','bravo','charlie','delta','echo','foxtrot','golf','hotel','india','juliet','kilo','lima'];
const w = () => words[(rnd() * words.length) | 0];
const ins = db.prepare('INSERT INTO t VALUES (?,?,?,?,?,?,?,?)');
db.transaction(() => {
  for (let i = 1; i <= ROWS; i++) {
    const blob = Buffer.alloc(16); for (let j = 0; j < 16; j++) blob[j] = (rnd() * 256) | 0;
    ins.run(i, `${w()} ${w()}`, `${w()}.${i}@example.com`, rnd() * 1000, (rnd() * 10000) | 0,
      rnd() < 0.3 ? null : `${w()}, "${w()}" ${w()} ${w()} ${w()}`, blob,
      new Date(1.6e12 + i * 60000).toISOString());
  }
})();
db.pragma('wal_checkpoint(TRUNCATE)');
db.pragma('journal_mode = DELETE');
db.close();
console.log(`wrote ${path} (${(fs.statSync(path).size / 1e6).toFixed(1)} MB, ${ROWS} rows)`);
