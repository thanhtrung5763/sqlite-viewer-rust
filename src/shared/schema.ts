// Schema description shared by host and webview.

export interface ColumnInfo {
  name: string;
  type: string;
  notnull: boolean;
  dflt: string | null;
  /** 1-based position in the primary key, 0 if not part of it. */
  pk: number;
  /** 0 normal, 2 virtual generated, 3 stored generated (hidden=1 columns are dropped). */
  hidden: number;
}

export interface ForeignKey { from: string[]; table: string; to: (string | null)[] }

export interface TableInfo {
  name: string;
  type: 'table' | 'view';
  sql: string | null;
  /** Expression used for the rowid (rowid, _rowid_ or oid), or null for WITHOUT ROWID tables and views. */
  rowidAlias: string | null;
  columns: ColumnInfo[];
  /** Primary-key column names in key order. */
  pk: string[];
  foreignKeys: ForeignKey[];
}

/** Columns that identify a row, or null when rows can't be addressed (views, keyless WITHOUT ROWID). */
export function keyColumns(t: TableInfo): string[] | null {
  if (t.type === 'view') return null;
  if (t.rowidAlias) return [t.rowidAlias];
  return t.pk.length ? t.pk : null;
}
