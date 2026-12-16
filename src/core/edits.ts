// Builders for reversible edits. Each edit carries the statements that apply it
// and, where possible, the statements that undo it once its savepoint is gone
// (i.e. after a save).
import { toWire, type WireValue } from '../shared/columnar';
import { keyColumns, type TableInfo } from '../shared/schema';
import type { SqlEngine as Engine } from './engine';
import { quoteIdent, visibleColumns, whereKey } from './sql';

/** `batch` statements may contain several SQL statements and take no parameters. */
export interface Stmt { sql: string; params: WireValue[]; batch?: boolean }
export interface Edit {
  label: string;
  forward: Stmt[];
  /** Null when the edit can only be undone while its savepoint still exists. */
  inverse: Stmt[] | null;
  /** True when the edit may change the schema (forces a schema reload). */
  schema?: boolean;
}

const writableColumns = (t: TableInfo) => visibleColumns(t).filter((c) => c.hidden !== 2 && c.hidden !== 3);

function assertTable(t: TableInfo) {
  if (t.type !== 'table') throw new Error(`"${t.name}" is a view and can't be edited.`);
  if (!keyColumns(t)) throw new Error(`Rows of "${t.name}" have no rowid or primary key, so they can't be edited.`);
}

/** True when `column` is the INTEGER PRIMARY KEY, i.e. the rowid itself. */
const isRowidColumn = (t: TableInfo, column: string) =>
  !!t.rowidAlias && t.pk.length === 1 && t.pk[0] === column && t.columns.find((c) => c.name === column)?.type.toUpperCase() === 'INTEGER';

export async function updateCell(e: Engine, t: TableInfo, key: WireValue[], column: string, value: WireValue): Promise<Edit> {
  assertTable(t);
  const col = t.columns.find((c) => c.name === column);
  if (!col) throw new Error(`No column "${column}" in "${t.name}".`);
  if (col.hidden === 2 || col.hidden === 3) throw new Error(`"${column}" is a generated column.`);
  const w = whereKey(t, key);
  const cur = await e.query(`SELECT ${quoteIdent(column)} FROM ${quoteIdent(t.name)} WHERE ${w.sql}`, w.params);
  if (!cur.rows.length) throw new Error('The row no longer exists.');
  const old = toWire(cur.rows[0][0]);
  // If the key itself changes, the inverse must find the row by its new key.
  const kcols = keyColumns(t)!;
  const newKey = key.map((k, i) => (kcols[i] === column || (t.rowidAlias && isRowidColumn(t, column)) ? value : k));
  const w2 = whereKey(t, newKey);
  const set = `UPDATE ${quoteIdent(t.name)} SET ${quoteIdent(column)} = ? WHERE `;
  return {
    label: `Edit ${t.name}.${column}`,
    forward: [{ sql: set + w.sql, params: [value, ...w.params] }],
    inverse: [{ sql: set + w2.sql, params: [old, ...w2.params] }],
  };
}

/** Full-row INSERT (including rowid) that recreates `row` exactly. */
function insertStmt(t: TableInfo, cols: string[], row: WireValue[]): Stmt {
  const names = [...(t.rowidAlias ? [t.rowidAlias] : []), ...cols.map(quoteIdent)];
  return { sql: `INSERT INTO ${quoteIdent(t.name)} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`, params: row };
}

async function readRows(e: Engine, t: TableInfo, keys: WireValue[][]): Promise<{ cols: string[]; rows: WireValue[][] }> {
  const cols = writableColumns(t).map((c) => c.name);
  const sel = [...(t.rowidAlias ? [t.rowidAlias] : []), ...cols.map(quoteIdent)].join(', ');
  const rows: WireValue[][] = [];
  for (const key of keys) {
    const w = whereKey(t, key);
    const b = await e.query(`SELECT ${sel} FROM ${quoteIdent(t.name)} WHERE ${w.sql}`, w.params);
    for (const r of b.rows) rows.push(r.map(toWire));
  }
  return { cols, rows };
}

export async function deleteRows(e: Engine, t: TableInfo, keys: WireValue[][]): Promise<Edit> {
  assertTable(t);
  const { cols, rows } = await readRows(e, t, keys);
  const kcols = keyColumns(t)!;
  const keyOf = (row: WireValue[]) => (t.rowidAlias ? [row[0]] : kcols.map((k) => row[cols.indexOf(k)]));
  return {
    label: `Delete ${rows.length} row${rows.length === 1 ? '' : 's'} from ${t.name}`,
    forward: rows.map((r) => { const w = whereKey(t, keyOf(r)); return { sql: `DELETE FROM ${quoteIdent(t.name)} WHERE ${w.sql}`, params: w.params }; }),
    inverse: rows.map((r) => insertStmt(t, cols, r)),
  };
}

/** Inserts a row of defaults, then rewrites the edit so redo/undo address that exact row. */
export async function insertRow(e: Engine, t: TableInfo, run: (s: Stmt) => Promise<{ lastInsertRowid: number }>): Promise<Edit> {
  assertTable(t);
  if (!t.rowidAlias) throw new Error(`Adding empty rows to WITHOUT ROWID table "${t.name}" isn't supported yet; use the query panel.`);
  const { lastInsertRowid } = await run({ sql: `INSERT INTO ${quoteIdent(t.name)} DEFAULT VALUES`, params: [] });
  const { cols, rows } = await readRows(e, t, [[lastInsertRowid]]);
  const w = whereKey(t, [lastInsertRowid]);
  return {
    label: `Insert row into ${t.name}`,
    forward: [insertStmt(t, cols, rows[0])],
    inverse: [{ sql: `DELETE FROM ${quoteIdent(t.name)} WHERE ${w.sql}`, params: w.params }],
  };
}

export function rawSql(sql: string): Edit {
  return { label: 'Run SQL', forward: [{ sql, params: [], batch: true }], inverse: null, schema: true };
}
