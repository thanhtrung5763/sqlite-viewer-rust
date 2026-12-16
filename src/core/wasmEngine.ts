// SQLite compiled to WebAssembly (sql.js), for VS Code for the Web and for
// files that aren't on the local disk. The whole database lives in memory and
// is written back on save.
import type { BindParams, Database, SqlJsStatic, SqlValue } from 'sql.js';
import { decodeBatch, encodeBatch, type Batch, type Cell, type WireValue } from '../shared/columnar';
import type { ExportFormat, RunResult, SqlEngine, StatementInfo } from './engine';

/** Writes bytes to a location given as the engine's file string (a URI on the web). */
export type FileWriter = (file: string, bytes: Uint8Array) => Promise<void>;

const MAX = BigInt(Number.MAX_SAFE_INTEGER), MIN = BigInt(Number.MIN_SAFE_INTEGER);
const toCell = (v: SqlValue | bigint): Cell => (typeof v === 'bigint' ? (v <= MAX && v >= MIN ? Number(v) : v) : v);

function bindValue(v: WireValue): SqlValue | bigint {
  if (v === null || typeof v === 'number' || typeof v === 'string') return v;
  if ('$int' in v) return BigInt(v.$int);
  const hex = v.$blob;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
const bind = (params: WireValue[]) => params.map(bindValue) as BindParams;

// Opcodes that only appear in statements that write (cf. sqlite3_stmt_readonly).
const WRITE_OPCODES = new Set(['AutoCommit', 'Savepoint', 'VBegin', 'Vacuum', 'JournalMode']);

export class WasmEngine implements SqlEngine {
  private constructor(private db: Database, private readonly source: string, private readonly write: FileWriter, private readonly readonly: boolean) {
    db.run('PRAGMA foreign_keys = OFF');
  }

  static open(SQL: SqlJsStatic, bytes: Uint8Array, source: string, write: FileWriter, readonly = false): WasmEngine {
    return new WasmEngine(new SQL.Database(bytes.length ? bytes : undefined), source, write, readonly);
  }

  private rows(sql: string, params: WireValue[], maxRows?: number): Batch {
    const st = this.db.prepare(sql);
    try {
      st.bind(bind(params));
      const columns = st.getColumnNames().map((name) => ({ name, type: '' }));
      const rows: Cell[][] = [];
      while ((maxRows === undefined || rows.length < maxRows) && st.step()) {
        // useBigInt keeps integers beyond 2^53 exact (missing from @types/sql.js).
        const get = st as unknown as { get(p: null, o: { useBigInt: boolean }): (SqlValue | bigint)[] };
        rows.push(get.get(null, { useBigInt: true }).map(toCell));
      }
      return { columns, rows };
    } finally {
      st.free();
    }
  }

  async queryRaw(sql: string, params: WireValue[] = [], maxRows?: number): Promise<Uint8Array> {
    const { columns, rows } = this.rows(sql, params, maxRows);
    return encodeBatch(columns, rows);
  }

  async query(sql: string, params: WireValue[] = []): Promise<Batch> {
    return decodeBatch(await this.queryRaw(sql, params));
  }

  async run(sql: string, params: WireValue[] = []): Promise<RunResult> {
    if (this.readonly && !(await this.describe(sql)).readonly) throw new Error('attempt to write a readonly database');
    this.db.run(sql, bind(params));
    const changes = this.db.getRowsModified();
    const id = this.db.exec('SELECT last_insert_rowid()')[0].values[0][0];
    return { changes, lastInsertRowid: Number(id) };
  }

  async exec(sql: string): Promise<void> {
    if (this.readonly && !/^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|PRAGMA)\b/i.test(sql)) {
      // Statements may depend on earlier ones, so only the first can be checked up front.
      if (!(await this.describe(sql).catch(() => ({ readonly: false }))).readonly) throw new Error('attempt to write a readonly database');
    }
    this.db.exec(sql);
  }

  async describe(sql: string): Promise<StatementInfo> {
    // The iterator frees each statement when it advances, so read it in the loop.
    let count = 0, columns = 0, text = '';
    try {
      for (const st of this.db.iterateStatements(sql)) {
        if (count++ === 0) { columns = st.getColumnNames().length; text = st.getSQL(); }
      }
    } catch (e) {
      // A later statement may depend on an earlier one (CREATE then INSERT) and
      // fail to prepare now; that still means it's a multi-statement script.
      if (count === 0) throw e;
      count++;
    }
    if (count !== 1) return { multiple: count > 1, readonly: false, columns: 0 };
    if (/^\s*EXPLAIN\b/i.test(text)) return { multiple: false, readonly: true, columns };
    // EXPLAIN shows the bytecode: a Transaction opcode with p2 != 0 starts a write.
    const plan = this.db.exec(`EXPLAIN ${text}`)[0]?.values ?? [];
    const writes = plan.some(([, op, , p2]) => (op === 'Transaction' && p2 !== 0) || WRITE_OPCODES.has(String(op)));
    return { multiple: false, readonly: !writes, columns };
  }

  async export(sql: string, params: WireValue[], file: string, format: ExportFormat, table: string): Promise<number> {
    const { columns, rows } = this.rows(sql, params);
    const names = columns.map((c) => c.name);
    const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
    const parts: string[] = [];
    if (format === 'csv') {
      const cell = (v: Cell) => v === null ? '' : v instanceof Uint8Array ? `x'${hex(v)}'` : typeof v === 'string' && /[",\n\r]/.test(v) ? `"${v.replaceAll('"', '""')}"` : String(v);
      parts.push(names.map((n) => cell(n)).join(','));
      for (const r of rows) parts.push(r.map(cell).join(','));
      parts.push('');
    } else if (format === 'json') {
      const val = (v: Cell) => v instanceof Uint8Array ? JSON.stringify(hex(v)) : typeof v === 'bigint' ? v.toString() : JSON.stringify(v);
      parts.push(rows.length ? '[' : '[]');
      rows.forEach((r, i) => parts.push(`  {${r.map((v, c) => `${JSON.stringify(names[c])}: ${val(v)}`).join(', ')}}${i < rows.length - 1 ? ',' : ''}`));
      if (rows.length) parts.push(']');
      parts.push('');
    } else {
      const q = (s: string) => `"${s.replaceAll('"', '""')}"`;
      const val = (v: Cell) => v === null ? 'NULL' : v instanceof Uint8Array ? `X'${hex(v)}'` : typeof v === 'string' ? `'${v.replaceAll("'", "''")}'` : String(v);
      parts.push('BEGIN TRANSACTION;');
      for (const r of rows) parts.push(`INSERT INTO ${q(table)} (${names.map(q).join(',')}) VALUES (${r.map(val).join(',')});`);
      parts.push('COMMIT;', '');
    }
    await this.write(file, new TextEncoder().encode(parts.join('\n')));
    return rows.length;
  }

  interrupt(): void { /* sql.js runs synchronously; nothing to interrupt */ }

  isAutocommit(): boolean {
    // No sqlite3_get_autocommit in sql.js: BEGIN fails exactly when a transaction is open.
    try { this.db.exec('BEGIN'); } catch { return false; }
    this.db.exec('ROLLBACK');
    return true;
  }

  async persist(): Promise<void> {
    if (this.readonly) return;
    await this.write(this.source, this.db.export());
  }

  async saveCopy(file: string): Promise<void> { await this.write(file, this.db.export()); }

  close(): void { this.db.close(); }
}
