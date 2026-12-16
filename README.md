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

The engine was chosen by benchmark: see `bench/RESULTS.md` in the source repository. On a 1M-row database, Rust exports 3.3× faster and returns large results 5× faster than the JavaScript drivers, and uses half the memory.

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
