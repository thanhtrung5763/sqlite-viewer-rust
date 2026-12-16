// Reads tables, views, columns and foreign keys from a database.
import type { SqlEngine as Engine } from './engine';
import { quoteIdent } from './sql';
import type { ColumnInfo, ForeignKey, TableInfo } from '../shared/schema';

export async function readSchema(engine: Engine): Promise<TableInfo[]> {
  const objs = await engine.query(
    "SELECT type, name, sql FROM sqlite_schema WHERE type IN ('table','view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type DESC, name COLLATE NOCASE",
  );
  const tables: TableInfo[] = [];
  for (const [type, name, sql] of objs.rows as [string, string, string | null][]) {
    const info = await engine.query(`PRAGMA table_xinfo(${quoteIdent(name)})`);
    const columns: ColumnInfo[] = info.rows
      .map(([, cname, ctype, notnull, dflt, pk, hidden]) => ({
        name: String(cname), type: String(ctype ?? ''), notnull: notnull === 1,
        dflt: dflt === null ? null : String(dflt), pk: Number(pk), hidden: Number(hidden),
      }))
      .filter((c) => c.hidden !== 1);
    const pk = columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
    const isVirtual = /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(sql ?? '');
    const withoutRowid = /\)\s*(STRICT\s*,\s*)?WITHOUT\s+ROWID(\s*,\s*STRICT)?\s*;?\s*$/i.test(sql ?? '');
    let rowidAlias: string | null = null;
    if (type === 'table' && !withoutRowid && !isVirtual) {
      const names = new Set(columns.map((c) => c.name.toLowerCase()));
      // A real column named "rowid" shadows the alias, unless it IS the integer primary key.
      const ipk = pk.length === 1 && columns.find((c) => c.name === pk[0])?.type.toUpperCase() === 'INTEGER';
      rowidAlias = ['rowid', '_rowid_', 'oid'].find((a) => !names.has(a) || (ipk && pk[0].toLowerCase() === a)) ?? null;
    }
    const foreignKeys: ForeignKey[] = [];
    if (type === 'table') {
      const fks = await engine.query(`PRAGMA foreign_key_list(${quoteIdent(name)})`);
      const byId = new Map<number, ForeignKey>();
      for (const [id, , table, from, to] of fks.rows) {
        let fk = byId.get(Number(id));
        if (!fk) byId.set(Number(id), (fk = { from: [], table: String(table), to: [] }));
        fk.from.push(String(from));
        fk.to.push(to === null ? null : String(to));
      }
      foreignKeys.push(...byId.values());
    }
    tables.push({ name, type: type as 'table' | 'view', sql, rowidAlias, columns, pk, foreignKeys });
  }
  return tables;
}
