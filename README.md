# SQLite Studio for VS Code

View, edit and query SQLite databases inside VS Code. Everything is included: no paid tier, no license key.

## Features

- **Opens any size**: on desktop a native engine (Rust + SQLite) reads the file directly; nothing is loaded into memory up front.
- **Fast grid**: virtual scrolling over millions of rows. Sorting, filtering and paging run in SQL, with keyset paging where possible.
- **Editing**: edit cells inline, press Backspace to set NULL, insert and delete rows. Changes stay in a transaction until you save. Undo and redo are exact, because each edit has its own savepoint. Save As, Revert and hot exit work too.
- **Query panel**: run any SQL (⌘/Ctrl+Enter), use EXPLAIN QUERY PLAN, and cancel long queries. Writes become undoable edits.
- **Export**: tables (with the current filter and sort) or query results to CSV, JSON or SQL `INSERT`s. Export is streamed, so it handles millions of rows.
- **Schema editing**: create, rename and drop tables; add, rename, redefine and drop columns. Changes ALTER TABLE can't make use SQLite's 12-step rebuild, which keeps constraints, indexes, triggers and data. A change that would break foreign keys is rolled back.
- **Row details**: every field of a row in a side panel. Foreign keys expand inline, nested, and can be edited there. Any cell opens in a VS Code tab, with JSON and Markdown detected.
- **Pragma editor**: change settings such as `foreign_keys`, `journal_mode` and `user_version`, and run `integrity_check`, `foreign_key_check`, `optimize`, `analyze` and `vacuum`.
- **Works in VS Code for the Web** (vscode.dev) with a WebAssembly engine.

## Shortcuts (grid)

| Key | Action |
|---|---|
| Enter / F2 / double-click | Edit cell |
| Backspace | Set selected rows' cell to NULL |
| Delete, ⌘/Ctrl+Backspace | Delete selected rows |
| Shift+arrows / Shift+click / ⌘/Ctrl+click | Select rows |
| ⌘/Ctrl+C | Copy cell, or selected rows as TSV |
| ⌘/Ctrl+Z / ⌘/Ctrl+Shift+Z | Undo / redo |

## How it's built

| Part | Technology |
|---|---|
| Desktop engine | Rust (`napi-rs` + `rusqlite`, bundled SQLite), queries off the main thread, results as one columnar binary buffer |
| Web engine | `sql.js` (SQLite compiled to WebAssembly) |
| UI | Dependency-free TypeScript webview |

The desktop engine was chosen by benchmark (below).

## Benchmark: Rust or not?

Before writing the extension we measured four ways to run SQLite from a VS Code extension. Each one covered the full
path from SQL text to the bytes sent to the webview:

| | Engine | How it runs |
|---|---|---|
| A | `node:sqlite` | SQLite built into Node |
| B | `better-sqlite3` | Native Node addon (C++) |
| C | **Rust** (`napi-rs` + `rusqlite`) | Native addon that packs results into one binary buffer in Rust |
| D | `sql.js` | SQLite compiled to WebAssembly; whole file in memory |

**Setup:** Apple M1 Pro with 32 GB, Node 22.23. The database is 126 MB: 1,000,000 rows × 8 columns of mixed types
(integer, real, text, blob, NULL). Each engine ran in its own process. Times are the median over 10 runs (3–5 for the
slow cases), with the OS file cache warm. All four produced byte-identical output, so the comparison is fair.

| Case | A `node:sqlite` | B `better-sqlite3` | **C Rust** | D `sql.js` |
|---|---:|---:|---:|---:|
| Open database | 0.3 ms | 0.2 ms | **0.1 ms** | 20.6 ms |
| First page (1,000 rows) | 2.2 ms | 2.2 ms | **0.5 ms** | 2.1 ms |
| Page at row 900,000 via `OFFSET` | 30.0 ms | 42.3 ms | 28.4 ms | **21.6 ms** |
| Page at row 900,000 via keyset (`WHERE id > ?`) | 1.7 ms | 1.9 ms | **0.6 ms** | 1.9 ms |
| Sort 1M rows on an unindexed column | 86.4 ms | 87.2 ms | **72.6 ms** | 92.0 ms |
| `LIKE '%…%'` scan over 1M rows | 104.9 ms | 105.4 ms | **95.0 ms** | 120.5 ms |
| 50,000-row result | 139.0 ms | 132.0 ms | **26.2 ms** | 131.9 ms |
| Export 1M rows to CSV (156 MB) | 2.48 s | 2.32 s | **0.69 s** | 2.15 s |
| 10,000 single-cell UPDATEs | 234 ms | 236 ms | 215 ms | **61 ms**¹ |
| Peak memory | 351 MB | 344 MB | **158 MB** | 720 MB |

¹ sql.js works on an in-memory copy and doesn't touch the disk until save, so this isn't a like-for-like comparison.

**What we learned**

- **The queries themselves aren't faster in Rust.** Every engine runs the same SQLite C code, so sorts, scans and
  `OFFSET` are within about 15% of each other.
- **Rust wins wherever JavaScript would create a value for every cell.** It's **5×** faster on a 50k-row result,
  **3.3×** faster on CSV export, and uses **less than half the memory**. It also skips building JS objects and JSON:
  turning rows into objects and `JSON.stringify` adds 10–75% on the JS engines.
- **How you page matters more than the language.** Keyset paging is 15–50× faster than `OFFSET` deep into a table,
  so the grid uses keyset paging whenever it can.
- **WebAssembly is only for the web.** sql.js has to load the whole file, needs about 2× the memory of the native
  engines, and opening takes longer as the file grows. It's used on vscode.dev and for files that aren't on disk.
- **For a normal 1,000-row page you can't see a difference** (about 2 ms on any native engine). Rust pays off when
  you export, run queries with large results, and open big files.

**Caveats:** single machine, warm cache only, plain Node rather than VS Code's Electron. The Rust build bundles SQLite
3.46, while A and B use 3.54.

Reproduce: `npm run bench:data && npm run bench`. Full results, including p95 times and the JSON-encoding cases, are in
`bench/RESULTS.md`.

## Development

```sh
npm install
npm run build:native     # Rust engine for this machine (needs cargo)
npm run build            # extension, webview, web bundle
npm test                 # unit tests against the native AND the WASM engine
npm run test:vscode      # integration tests inside VS Code
npm run preview -- some.db   # the editor UI in a browser at http://127.0.0.1:5177
npm run package          # VSIX for this platform
```

Release builds run one platform-specific VSIX per target (see `.github/workflows/release.yml`).

## Credits

This extension was inspired by [**SQLite Viewer for VS Code**](https://github.com/qwtel/sqlite-viewer-vscode) by
**Florian Klampfer** ([@qwtel](https://github.com/qwtel)), which showed how good a SQLite editor inside VS Code can
be. Its feature set was our checklist.

SQLite Studio is an **independent implementation**: it contains no code, assets or text from SQLite Viewer, and it isn't
affiliated with or endorsed by its author. If you'd like to support the original work, consider
[SQLite Viewer PRO](https://vscode.sqliteviewer.app).

Built on [SQLite](https://sqlite.org) (public domain), [rusqlite](https://github.com/rusqlite/rusqlite),
[napi-rs](https://napi.rs) and [sql.js](https://github.com/sql-js/sql.js).
