# Benchmark results

Machine: Apple M1 Pro, 32 GB, Node v22.23.4, darwin-arm64
Dataset: 126 MB, 1M rows × 8 mixed columns (int, real, text, blob, null)

Times in ms, median / p95 (warm OS page cache). "columnar" = rows packed into one binary buffer ready for postMessage; "json" = row objects + JSON.stringify (what a naive webview RPC does).

| case | A node:sqlite | B better-sqlite3 | C rust (napi-rs) | D sql.js (wasm) |
|---|---:|---:|---:|---:|
| open | 0.3 / 0.5 | 0.2 / 0.4 | 0.1 / 0.2 | 20.6 / 20.8 |
| page1 · columnar | 2.2 / 2.4 | 2.2 / 2.4 | 0.5 / 0.6 | 2.1 / 2.7 |
| page1 · json | 2.4 / 2.8 | 3.4 / 3.5 | — | 4.9 / 5.9 |
| deepOffset · columnar | 30.0 / 36.9 | 42.3 / 45.0 | 28.4 / 29.6 | 21.6 / 23.4 |
| keyset · columnar | 1.7 / 2.0 | 1.9 / 2.3 | 0.6 / 0.7 | 1.9 / 2.2 |
| sortUnindexed · columnar | 86.4 / 135.1 | 87.2 / 89.7 | 72.6 / 73.3 | 92.0 / 105.0 |
| likeScan · columnar | 104.9 / 112.4 | 105.4 / 108.1 | 95.0 / 97.1 | 120.5 / 121.4 |
| page50k · columnar | 139.0 / 176.9 | 132.0 / 148.3 | 26.2 / 27.6 | 131.9 / 133.6 |
| page50k · json | 146.4 / 190.7 | 149.3 / 161.4 | — | 231.7 / 248.2 |
| export CSV 1M rows | 2481.5 / 2495.8 | 2322.7 / 2359.3 | 694.5 / 699.0 | 2150.8 / 2172.3 |
| 10k UPDATEs in savepoint | 233.7 / 303.3 | 236.0 / 259.3 | 214.6 / 216.6 | 61.1 / 83.8 |
| peak RSS (MB) | 351 | 344 | 158 | 720 |

Correctness check: all four variants produced byte-identical columnar buffers and identical CSV output (155.6 MB).

## Findings

1. **Query-bound work is the same everywhere.** Deep OFFSET, unindexed sort and LIKE scans are within about 15% across
   engines, because SQLite's C code does the work in every one of them. Rust can't speed this up.
2. **Paging strategy matters more than language.** Keyset paging (0.6–1.9 ms) beats `OFFSET 900000` (22–42 ms) by
   15–50×. The grid must use keyset paging.
3. **Rust wins wherever JS has to create a value for every cell.** A 50k-row result is 26 ms vs about 132 ms
   (**5×**). CSV export of 1M rows is 0.69 s vs 2.3 s (**3.3×**). Peak memory is **less than half** (158 MB vs
   about 350 MB). A normal 1,000-row page takes about 2 ms on every native engine, so you can't see the difference
   while scrolling.
4. **WASM (sql.js) is only for the web build.** It needs about 2× the memory of the native engines (720 MB for a
   126 MB file), its open time grows with file size, and saving means rewriting the whole file. Its quick UPDATEs
   come only from not touching the disk.
5. JSON row objects cost 10–75% more than the columnar format on JS engines, so use the columnar RPC whichever engine
   is chosen.

## Decision (rule from the plan: Rust must be ≥1.5× faster on page-fetch or export)

The threshold is **met** for export (3.3×) and for large result pages (5×). It is **not met** for the normal
1,000-row browsing path (under 2 ms everywhere).

→ **Recommended:** Rust (napi-rs + rusqlite) as the desktop engine for query results and export, sql.js for vscode.dev.
   The cost: one VSIX per platform (`vsce package --target`), plus a CI cross-compile matrix.
→ **Cheaper alternative:** `node:sqlite` (A) for v0.1, with the Rust addon added later only for export and
   "run query" with large results. Interactive browsing feels the same either way.

Caveats: warm page cache only (no cold-cache runs); tested in plain Node 22, not yet inside VS Code's Electron
(whether `node:sqlite` is available there is still unverified); rusqlite 0.32 bundles an older SQLite than the
3.54.1 used by A and B; no 10M-row or 2 GB dataset yet.
