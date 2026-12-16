// One open database: schema cache, paging queries. No VS Code imports (unit-testable).
import type { WireValue } from '../shared/columnar';
import type { TableInfo } from '../shared/schema';
import { Engine } from './engine';
import * as ddl from './ddl';
import { PRAGMA_ACTIONS, pragmaDef, readPragmas, setPragmaSql, type PragmaAction } from './pragmas';
import { deleteRows, insertRow, rawSql, updateCell, type Edit, type Stmt } from './edits';
import { readSchema } from './schema';
import { quoteIdent, selectAll, selectCount, selectPage, visibleColumns, whereKey, type PageQuery, type Sort } from './sql';

export class DbSession {
  private schemaCache: Promise<TableInfo[]> | null = null;

  constructor(readonly engine: Engine, readonly readonly: boolean) {}

  static open(file: string, opts: { readonly?: boolean; distDir?: string } = {}): DbSession {
    return new DbSession(Engine.open(file, { ...opts, create: false }), !!opts.readonly);
  }

  schema(): Promise<TableInfo[]> {
    return (this.schemaCache ??= readSchema(this.engine).catch((e) => { this.schemaCache = null; throw e; }));
  }
  invalidateSchema() { this.schemaCache = null; }

  async table(name: string): Promise<TableInfo> {
    const t = (await this.schema()).find((x) => x.name === name);
    if (!t) throw new Error(`No such table: ${name}`);
    return t;
  }

  async count(table: string, filter?: string): Promise<number> {
    const { sql, params } = selectCount(await this.table(table), filter);
    return Number((await this.engine.query(sql, params)).rows[0][0]);
  }

  /** One page as a raw columnar batch (forwarded to the webview without decoding). */
  async page(table: string, q: PageQuery): Promise<Uint8Array> {
    const { sql, params } = selectPage(await this.table(table), q);
    return plain(await this.engine.queryRaw(sql, params));
  }

  // ---- row detail -------------------------------------------------------------

  /** One row by key, with a leading __rowid__ column for rowid tables. */
  async getRow(table: string, key: WireValue[]): Promise<Uint8Array> {
    const t = await this.table(table);
    const w = whereKey(t, key);
    const cols = [...(t.rowidAlias ? [`${t.rowidAlias} AS __rowid__`] : []), ...visibleColumns(t).map((c) => quoteIdent(c.name))];
    return plain(await this.engine.queryRaw(`SELECT ${cols.join(', ')} FROM ${quoteIdent(t.name)} WHERE ${w.sql}`, w.params));
  }

  /** Resolves a single-column foreign key value to the referenced row's table and key. */
  async fkTarget(table: string, column: string, value: WireValue): Promise<{ table: string; key: WireValue[] } | null> {
    if (value === null) return null;
    const t = await this.table(table);
    const fk = t.foreignKeys.find((f) => f.from.length === 1 && f.from[0] === column);
    if (!fk) return null;
    const target = (await this.schema()).find((x) => x.name.toLowerCase() === fk.table.toLowerCase());
    if (!target) return null;
    const toCol = fk.to[0] ?? target.pk[0];
    if (!toCol) return null;
    const keySel = target.rowidAlias ? target.rowidAlias : target.pk.map(quoteIdent).join(', ');
    if (!keySel) return null;
    const r = await this.engine.query(`SELECT ${keySel} FROM ${quoteIdent(target.name)} WHERE ${quoteIdent(toCol)} = ? LIMIT 1`, [value]);
    if (!r.rows.length) return null;
    return { table: target.name, key: r.rows[0].map((v) => (typeof v === 'bigint' ? { $int: v.toString() } : (v as WireValue))) };
  }

  // ---- pragmas ----------------------------------------------------------------

  pragmas() { return readPragmas(this.engine); }

  /** Connection pragmas apply now; persistent ones are edits; 'idle' ones need no pending changes. */
  async setPragma(name: string, value: string): Promise<Edit | null> {
    const sql = setPragmaSql(name, value);
    const kind = pragmaDef(name).kind;
    if (kind === 'persistent') return this.serial(() => this.apply({ label: `Set ${name}`, forward: [{ sql, params: [], batch: true }], inverse: null }));
    return this.serial(async () => {
      if (kind === 'idle' && this.engine.isAutocommit() === false) throw new Error(`Save or revert your changes before changing ${name}.`);
      if (kind === 'idle') this.assertWritable();
      await this.engine.exec(sql);
      return null;
    });
  }

  /** Maintenance pragmas; results come back as a batch. */
  async pragmaAction(action: PragmaAction): Promise<Uint8Array> {
    if (!PRAGMA_ACTIONS.includes(action)) throw new Error(`Unknown action: ${action}`);
    if (action === 'vacuum' || action === 'analyze') {
      return this.serial(async () => {
        this.assertWritable();
        if (this.engine.isAutocommit() === false) throw new Error(`Save or revert your changes before running ${action.toUpperCase()}.`);
        await this.engine.exec(action.toUpperCase());
        return plain(await this.engine.queryRaw(`SELECT '${action} done' AS result`));
      });
    }
    return plain(await this.engine.queryRaw(`PRAGMA ${action}`));
  }

  // ---- query runner & export -------------------------------------------

  /**
   * Runs SQL typed by the user. Read-only statements return (up to maxRows)
   * rows; anything that writes, and multi-statement scripts, run as an
   * undoable edit.
   */
  async runQuery(sql: string, maxRows: number): Promise<
    { kind: 'rows'; batch: Uint8Array; truncated: boolean } | { kind: 'edit'; edit: Edit; changes: number }
  > {
    const text = sql.trim().replace(/;\s*$/, '');
    if (!text) throw new Error('Nothing to run.');
    const info = await this.engine.describe(text);
    if (!info.multiple && info.readonly) {
      const buf = await this.engine.queryRaw(text, [], maxRows + 1);
      const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const truncated = view.getUint32(4, true) > maxRows;
      return { kind: 'rows', batch: plain(truncated ? await this.engine.queryRaw(text, [], maxRows) : buf), truncated };
    }
    const before = Number((await this.engine.query('SELECT total_changes()')).rows[0][0]);
    const edit = await this.runSqlEdit(text);
    const after = Number((await this.engine.query('SELECT total_changes()')).rows[0][0]);
    return { kind: 'edit', edit, changes: after - before };
  }

  /** Cancels the running statement (long query, count or export). */
  interrupt() { this.engine.interrupt(); }

  /** Streams a table (current filter/sort) or a query's full result to a file. */
  async export(target: { table: string; filter?: string; sort?: Sort | null } | { sql: string }, file: string, format: 'csv' | 'json' | 'sql'): Promise<number> {
    if ('sql' in target) {
      const text = target.sql.trim().replace(/;\s*$/, '');
      const info = await this.engine.describe(text);
      if (info.multiple || !info.readonly) throw new Error('Only a single read-only query can be exported.');
      return this.engine.export(text, [], file, format, 'query_result');
    }
    const t = await this.table(target.table);
    const { sql, params } = selectAll(t, target.filter, target.sort);
    return this.engine.export(sql, params, file, format, t.name);
  }

  // ---- editing ------------------------------------------------------------
  //
  // All edits since the last save live in one open transaction. Each edit gets
  // its own SAVEPOINT, so undo is ROLLBACK TO that savepoint: exact, and it
  // works for arbitrary SQL. Once a save commits the transaction the savepoints
  // are gone; undoing older edits then runs their inverse statements instead.

  private active: { edit: Edit | null; sp: string; mark: number }[] = [];
  /** Every statement run since the last save, in order: used for hot-exit backups. */
  private journal: Stmt[] = [];
  private spCounter = 0;

  get dirtyJournal(): readonly Stmt[] { return this.journal; }

  /** Serialises editing operations: savepoint bookkeeping must not interleave. */
  private chain: Promise<unknown> = Promise.resolve();
  private serial<T>(f: () => Promise<T>): Promise<T> {
    const run = this.chain.then(f, f);
    this.chain = run.catch(() => {});
    return run;
  }

  private assertWritable() {
    if (this.readonly) throw new Error('This database is open read-only.');
  }

  private async begin() {
    if (this.engine.isAutocommit() !== false) await this.engine.exec('BEGIN');
  }

  private async runStmt(s: Stmt) {
    const r = s.batch ? (await this.engine.exec(s.sql), { changes: 0, lastInsertRowid: 0 }) : await this.engine.run(s.sql, s.params);
    this.journal.push(s);
    return r;
  }

  /** Runs statements inside a new savepoint; on failure nothing is left applied. */
  private async inSavepoint<T>(edit: Edit | null, body: () => Promise<T>): Promise<T> {
    this.assertWritable();
    await this.begin();
    const sp = `ss_${++this.spCounter}`;
    await this.engine.exec(`SAVEPOINT ${sp}`);
    const mark = this.journal.length;
    try {
      const out = await body();
      this.active.push({ edit, sp, mark });
      return out;
    } catch (e) {
      await this.engine.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`);
      this.journal.length = mark;
      throw e;
    }
  }

  private async afterChange(edit: Edit | null) {
    if (!edit || edit.schema) this.invalidateSchema();
  }

  /** Applies an edit built from the current state; returns it for the undo stack. */
  async apply(edit: Edit): Promise<Edit> {
    await this.inSavepoint(edit, async () => { for (const s of edit.forward) await this.runStmt(s); });
    await this.afterChange(edit);
    return edit;
  }

  undo(edit: Edit): Promise<void> { return this.serial(() => this.undoNow(edit)); }

  private async undoNow(edit: Edit): Promise<void> {
    const top = this.active[this.active.length - 1];
    if (top && top.edit === edit) {
      await this.engine.exec(`ROLLBACK TO ${top.sp}; RELEASE ${top.sp}`);
      this.journal.length = top.mark;
      this.active.pop();
    } else if (edit.inverse) {
      const inv = edit.inverse;
      await this.inSavepoint(null, async () => { for (const s of inv) await this.runStmt(s); });
    } else {
      throw new Error(`"${edit.label}" can't be undone after the database was saved.`);
    }
    await this.afterChange(edit.schema ? edit : null);
  }

  redo(edit: Edit): Promise<Edit> { return this.serial(() => this.apply(edit)); }

  updateCell(table: string, key: WireValue[], column: string, value: WireValue) {
    return this.updateCells(table, [key], column, value);
  }

  /** Sets one column on several rows as a single undoable edit. */
  updateCells(table: string, keys: WireValue[][], column: string, value: WireValue): Promise<Edit> {
    return this.serial(async () => {
      const t = await this.table(table);
      const parts: Edit[] = [];
      for (const k of keys) parts.push(await updateCell(this.engine, t, k, column, value));
      return this.apply(combine(parts, keys.length === 1 ? parts[0].label : `Edit ${t.name}.${column} on ${keys.length} rows`));
    });
  }

  deleteRows(table: string, keys: WireValue[][]) {
    return this.serial(async () => this.apply(await deleteRows(this.engine, await this.table(table), keys)));
  }

  insertRow(table: string): Promise<Edit> { return this.serial(() => this.insertRowNow(table)); }

  private async insertRowNow(table: string): Promise<Edit> {
    const t = await this.table(table);
    let edit!: Edit;
    await this.inSavepoint(null, async () => {
      edit = await insertRow(this.engine, t, (s) => this.runStmt(s));
    });
    // Re-label the savepoint entry with the finished edit so undo can roll it back.
    this.active[this.active.length - 1].edit = edit;
    return edit;
  }

  // ---- schema changes --------------------------------------------------------

  /**
   * Runs a schema change built step by step inside one savepoint. Statements
   * are recorded as the edit's forward script (for redo); a failure anywhere,
   * including the foreign key check, rolls everything back.
   */
  private ddl(label: string, build: (run: (sql: string) => Promise<void>) => Promise<void>): Promise<Edit> {
    return this.serial(async () => {
      const forward: Stmt[] = [];
      const edit: Edit = { label, forward, inverse: null, schema: true };
      try {
        const before = await ddl.foreignKeyViolations(this.engine);
        await this.inSavepoint(edit, async () => {
          await build(async (sql) => { const s = { sql, params: [], batch: true }; await this.runStmt(s); forward.push(s); });
          // Only fail on problems this change introduced, not pre-existing ones.
          if (before !== null) {
            const after = await ddl.foreignKeyViolations(this.engine);
            if (after === null) throw new Error('This change breaks a foreign key: a referenced column would no longer be a primary key or unique.');
            if (after > before) throw new Error(`This change would break ${after - before} foreign key reference(s).`);
          }
        });
      } finally {
        await this.engine.exec('PRAGMA legacy_alter_table = OFF');
        this.invalidateSchema();
      }
      return edit;
    });
  }

  createTable(name: string, body: string) { const c = ddl.createTable(name, body); return this.ddl(c.label, (run) => run(c.sql)); }
  dropTable(name: string) { const c = ddl.dropTable(name); return this.ddl(c.label, (run) => run(c.sql)); }
  renameTable(name: string, to: string) { const c = ddl.renameTable(name, to); return this.ddl(c.label, (run) => run(c.sql)); }
  columnDefs(table: string) { return ddl.columnDefs(this.engine, table); }

  addColumn(table: string, name: string, def: string) {
    return this.ddl(`Add column ${table}.${name}`, async (run) => {
      try { await run((await ddl.addColumn(this.engine, table, name, def)).sql); }
      catch (e) {
        if (/NOT NULL constraint failed/i.test(String(e))) throw new Error(`Existing rows have no value for "${name}": add a DEFAULT, or allow NULL.`);
        throw e;
      }
    });
  }

  /** Renames and/or redefines a column (rename via ALTER, definition via rebuild). */
  editColumn(table: string, column: string, name: string, def: string) {
    return this.ddl(`Edit column ${table}.${column}`, async (run) => {
      let changed = false;
      if (name !== column) { await run(ddl.renameColumn(table, column, name).sql); changed = true; }
      const rebuild = await ddl.changeColumnDef(this.engine, table, name, def);
      if (rebuild) { await run(rebuild); changed = true; }
      if (!changed) throw new Error('Nothing changed.');
    });
  }

  /** ALTER TABLE DROP COLUMN, falling back to a rebuild when SQLite refuses. */
  dropColumn(table: string, column: string) {
    return this.ddl(`Drop column ${table}.${column}`, async (run) => {
      const { simple, rebuild } = await ddl.dropColumn(this.engine, table, column);
      await this.engine.exec('SAVEPOINT drop_try');
      try {
        await this.engine.exec(simple.sql);
        await this.engine.exec('ROLLBACK TO drop_try; RELEASE drop_try');
        await run(simple.sql);
      } catch {
        await this.engine.exec('ROLLBACK TO drop_try; RELEASE drop_try');
        await run((await rebuild()).sql);
      }
    });
  }

  runSqlEdit(sql: string): Promise<Edit> { return this.serial(() => this.apply(rawSql(sql))); }

  save(): Promise<void> { return this.serial(() => this.saveNow()); }

  private async saveNow(): Promise<void> {
    if (this.engine.isAutocommit() === false) await this.engine.exec('COMMIT');
    this.active = [];
    this.journal = [];
  }

  /** Commits, then writes a compacted copy to `file`. */
  saveAs(file: string): Promise<void> {
    return this.serial(async () => { await this.saveNow(); await this.engine.run('VACUUM INTO ?', [file]); });
  }

  revert(): Promise<void> {
    return this.serial(async () => {
      if (this.engine.isAutocommit() === false) await this.engine.exec('ROLLBACK');
      this.active = [];
      this.journal = [];
      this.invalidateSchema();
    });
  }

  /** Re-applies statements from a hot-exit backup as one (non-reversible) edit. */
  restore(stmts: Stmt[]): Promise<Edit> {
    return this.serial(() => this.apply({ label: 'Restore unsaved changes', forward: stmts, inverse: null, schema: true }));
  }

  close() {
    // Closing a connection rolls back any open (unsaved) transaction.
    this.engine.close();
  }
}

/** Joins edits into one; the inverse runs the parts' inverses in reverse order. */
function combine(parts: Edit[], label: string): Edit {
  if (parts.length === 1) return { ...parts[0], label };
  const inverse = parts.every((p) => p.inverse) ? parts.slice().reverse().flatMap((p) => p.inverse!) : null;
  return { label, forward: parts.flatMap((p) => p.forward), inverse, schema: parts.some((p) => p.schema) };
}

/** Node Buffers JSON-encode via toJSON in webview postMessage; a plain Uint8Array is sent as binary. */
export const plain = (b: Uint8Array) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength);

export type { PageQuery, WireValue };
