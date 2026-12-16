// SQL text builders. Every identifier goes through quoteIdent; every value is a bound parameter.
import type { WireValue } from '../shared/columnar';
import { keyColumns, type TableInfo } from '../shared/schema';

export const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** Name of the hidden key column added in front of page results for rowid tables. */
export const ROWID_COL = '__rowid__';

export interface Sort { column: string; dir: 'asc' | 'desc' }

export interface PageQuery {
  filter?: string;
  sort?: Sort | null;
  offset?: number;
  limit: number;
  /** Key of the last row of the previous page: enables keyset paging (only without sort). */
  after?: WireValue[];
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => '\\' + c);

export function visibleColumns(t: TableInfo) {
  return t.columns.filter((c) => c.hidden !== 1);
}

function filterClause(t: TableInfo, filter: string | undefined, params: WireValue[]): string | null {
  const q = filter?.trim();
  if (!q) return null;
  const cols = visibleColumns(t);
  if (!cols.length) return null;
  const pattern = `%${escapeLike(q)}%`;
  return '(' + cols.map((c) => { params.push(pattern); return `${quoteIdent(c.name)} LIKE ? ESCAPE '\\'`; }).join(' OR ') + ')';
}

function keyExprs(t: TableInfo): string[] | null {
  const k = keyColumns(t);
  if (!k) return null;
  return t.rowidAlias ? [t.rowidAlias] : k.map(quoteIdent);
}

/** SELECT for one page of a table/view. Rowid tables get the rowid as a leading `__rowid__` column. */
export function selectPage(t: TableInfo, q: PageQuery): { sql: string; params: WireValue[] } {
  const params: WireValue[] = [];
  const cols = visibleColumns(t).map((c) => quoteIdent(c.name));
  const select = [...(t.rowidAlias ? [`${t.rowidAlias} AS ${ROWID_COL}`] : []), ...cols].join(', ') || '*';
  const where: string[] = [];
  const f = filterClause(t, q.filter, params);
  if (f) where.push(f);
  const key = keyExprs(t);
  const useKeyset = !q.sort && key && q.after && q.after.length === key.length;
  if (useKeyset) {
    where.push(key.length === 1 ? `${key[0]} > ?` : `(${key.join(', ')}) > (${key.map(() => '?').join(', ')})`);
    params.push(...q.after!);
  }
  const order: string[] = [];
  if (q.sort) order.push(`${quoteIdent(q.sort.column)} ${q.sort.dir === 'desc' ? 'DESC' : 'ASC'}`);
  if (key) order.push(...key);
  let sql = `SELECT ${select} FROM ${quoteIdent(t.name)}`;
  if (where.length) sql += ` WHERE ${where.join(' AND ')}`;
  if (order.length) sql += ` ORDER BY ${order.join(', ')}`;
  sql += ' LIMIT ?';
  params.push(q.limit);
  if (!useKeyset && q.offset) { sql += ' OFFSET ?'; params.push(q.offset); }
  return { sql, params };
}

export function selectCount(t: TableInfo, filter?: string): { sql: string; params: WireValue[] } {
  const params: WireValue[] = [];
  const f = filterClause(t, filter, params);
  return { sql: `SELECT count(*) FROM ${quoteIdent(t.name)}${f ? ` WHERE ${f}` : ''}`, params };
}

/** All rows (no paging, no rowid column) in the grid's current order: used for export. */
export function selectAll(t: TableInfo, filter?: string, sort?: Sort | null): { sql: string; params: WireValue[] } {
  const params: WireValue[] = [];
  const cols = visibleColumns(t).map((c) => quoteIdent(c.name)).join(', ') || '*';
  const f = filterClause(t, filter, params);
  const order = [...(sort ? [`${quoteIdent(sort.column)} ${sort.dir === 'desc' ? 'DESC' : 'ASC'}`] : []), ...(keyExprs(t) ?? [])];
  return { sql: `SELECT ${cols} FROM ${quoteIdent(t.name)}${f ? ` WHERE ${f}` : ''}${order.length ? ` ORDER BY ${order.join(', ')}` : ''}`, params };
}

/** WHERE clause matching one row by its key. */
export function whereKey(t: TableInfo, key: WireValue[]): { sql: string; params: WireValue[] } {
  const k = keyExprs(t);
  if (!k || k.length !== key.length) throw new Error(`Rows of "${t.name}" can't be addressed (no rowid or primary key).`);
  return { sql: k.map((e) => `${e} IS ?`).join(' AND '), params: key };
}
