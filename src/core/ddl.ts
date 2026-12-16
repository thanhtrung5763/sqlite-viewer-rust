// Schema changes. Simple changes use ALTER TABLE; anything ALTER can't do goes
// through SQLite's documented 12-step rebuild (https://sqlite.org/lang_altertable.html#otheralter),
// editing the original CREATE TABLE text so constraints the user didn't touch
// (CHECK, COLLATE, AUTOINCREMENT, table constraints…) are kept verbatim.
import type { SqlEngine as Engine } from './engine';
import { quoteIdent } from './sql';

export interface ColumnDef { name: string; /** Everything after the name: type and constraints, as written. */ def: string }
export interface ParsedTable {
  /** Text before the opening parenthesis, e.g. `CREATE TABLE "x"`. */
  head: string;
  columns: ColumnDef[];
  /** Table constraints (PRIMARY KEY (…), FOREIGN KEY …), as written. */
  constraints: string[];
  /** Text after the closing parenthesis, e.g. ` WITHOUT ROWID`. */
  tail: string;
}

const CONSTRAINT_START = /^(CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN)\b/i;

/** Splits a CREATE TABLE statement into column definitions and table constraints. */
export function parseCreateTable(sql: string): ParsedTable {
  let depth = 0, open = -1, close = -1;
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    // skip quoted strings/identifiers and comments
    if (c === "'" || c === '"' || c === '`' || c === '[') {
      const end = c === '[' ? ']' : c;
      i++;
      while (i < sql.length && !(sql[i] === end && sql[i + 1] !== end)) { if (sql[i] === end) i++; i++; }
      continue;
    }
    if (c === '-' && sql[i + 1] === '-') { while (i < sql.length && sql[i] !== '\n') i++; continue; }
    if (c === '/' && sql[i + 1] === '*') { i = sql.indexOf('*/', i + 2); if (i < 0) break; i++; continue; }
    if (c === '(') { if (depth === 0) { open = i; start = i + 1; } depth++; }
    else if (c === ')') { depth--; if (depth === 0) { close = i; parts.push(sql.slice(start, i)); break; } }
    else if (c === ',' && depth === 1) { parts.push(sql.slice(start, i)); start = i + 1; }
  }
  if (open < 0 || close < 0) throw new Error('Could not parse CREATE TABLE statement.');
  const columns: ColumnDef[] = [];
  const constraints: string[] = [];
  for (const raw of parts.map((p) => stripComments(p).trim()).filter(Boolean)) {
    if (CONSTRAINT_START.test(raw)) { constraints.push(raw); continue; }
    const m = /^("(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|'(?:[^']|'')*'|[^\s(]+)\s*([\s\S]*)$/.exec(raw);
    if (!m) throw new Error(`Could not parse column definition: ${raw}`);
    columns.push({ name: unquote(m[1]), def: m[2].trim() });
  }
  return { head: sql.slice(0, open).trimEnd(), columns, constraints, tail: sql.slice(close + 1) };
}

/**
 * Removes -- and /* *\/ comments outside quotes. Needed when re-emitting a
 * definition: a kept `--` comment would swallow the comma that follows it.
 */
function stripComments(sql: string): string {
  let out = '';
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (c === "'" || c === '"' || c === '`' || c === '[') {
      const end = c === '[' ? ']' : c;
      let j = i + 1;
      while (j < sql.length && !(sql[j] === end && sql[j + 1] !== end)) { if (sql[j] === end) j++; j++; }
      out += sql.slice(i, j + 1);
      i = j;
    } else if (c === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      out += ' ';
    } else if (c === '/' && sql[i + 1] === '*') {
      const j = sql.indexOf('*/', i + 2);
      i = j < 0 ? sql.length : j + 1;
      out += ' ';
    } else out += c;
  }
  return out;
}

function unquote(id: string): string {
  const q = id[0];
  if (q === '"' || q === '`' || q === "'") return id.slice(1, -1).replaceAll(q + q, q);
  if (q === '[') return id.slice(1, -1);
  return id;
}

export function buildCreateTable(name: string, p: Pick<ParsedTable, 'columns' | 'constraints' | 'tail'>): string {
  const body = [...p.columns.map((c) => `  ${quoteIdent(c.name)}${c.def ? ' ' + c.def : ''}`), ...p.constraints.map((c) => `  ${c}`)];
  return `CREATE TABLE ${quoteIdent(name)} (\n${body.join(',\n')}\n)${p.tail.replace(/;\s*$/, '')}`;
}

/** A schema change expressed as one SQL script (run inside the caller's savepoint). */
export interface DdlChange { label: string; sql: string }

async function tableSql(e: Engine, table: string): Promise<string> {
  const r = await e.query("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?", [table]);
  if (!r.rows.length) throw new Error(`No such table: ${table}`);
  return String(r.rows[0][0]);
}

/**
 * 12-step rebuild: create the new definition under a temporary name, copy the
 * surviving columns, drop the old table, rename, then recreate its indexes and
 * triggers. Runs with legacy_alter_table so views referencing the table don't
 * block the rename. `columnMap` maps new column name -> old column name.
 */
export async function rebuildTable(e: Engine, table: string, next: Pick<ParsedTable, 'columns' | 'constraints' | 'tail'>, columnMap: Map<string, string>, skipExtra: (sql: string) => boolean = () => false): Promise<string> {
  const fk = (await e.query('PRAGMA foreign_keys')).rows[0]?.[0];
  if (fk === 1) throw new Error('Rebuilding a table while foreign_keys is ON could cascade deletes. Turn foreign_keys off in Pragmas first.');
  const tmp = `${table}__sqlite_studio_new`;
  const extras = await e.query("SELECT sql FROM sqlite_schema WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL", [table]);
  extras.rows = extras.rows.filter((r) => !skipExtra(String(r[0])));
  const generated = new Set((await e.query(`SELECT name FROM pragma_table_xinfo(?) WHERE hidden IN (2, 3)`, [table])).rows.map((r) => String(r[0])));
  const copy = next.columns.filter((c) => columnMap.has(c.name) && !generated.has(columnMap.get(c.name)!) && !/\bGENERATED\s+ALWAYS\b|\bAS\s*\(/i.test(c.def));
  const steps = [
    'PRAGMA legacy_alter_table = ON',
    buildCreateTable(tmp, next),
    copy.length
      ? `INSERT INTO ${quoteIdent(tmp)} (${copy.map((c) => quoteIdent(c.name)).join(', ')}) SELECT ${copy.map((c) => quoteIdent(columnMap.get(c.name)!)).join(', ')} FROM ${quoteIdent(table)}`
      : '',
    `DROP TABLE ${quoteIdent(table)}`,
    `ALTER TABLE ${quoteIdent(tmp)} RENAME TO ${quoteIdent(table)}`,
    ...extras.rows.map((r) => String(r[0])),
    'PRAGMA legacy_alter_table = OFF',
  ].filter(Boolean);
  return steps.join(';\n') + ';';
}

/**
 * Number of foreign key violations in the whole database, or null when the
 * check itself fails (e.g. "foreign key mismatch": a reference to columns
 * without a unique index).
 */
export async function foreignKeyViolations(e: Engine): Promise<number | null> {
  try { return Number((await e.query('SELECT count(*) FROM pragma_foreign_key_check()')).rows[0][0]); }
  catch { return null; }
}

// ---- individual operations ---------------------------------------------------

export function createTable(name: string, body: string): DdlChange {
  if (!name.trim()) throw new Error('Table name is required.');
  if (!body.trim()) throw new Error('Define at least one column.');
  return { label: `Create table ${name}`, sql: `CREATE TABLE ${quoteIdent(name)} (\n${body.trim()}\n)` };
}

export function dropTable(name: string): DdlChange {
  return { label: `Drop table ${name}`, sql: `DROP TABLE ${quoteIdent(name)}` };
}

export function renameTable(name: string, to: string): DdlChange {
  return { label: `Rename table ${name} → ${to}`, sql: `ALTER TABLE ${quoteIdent(name)} RENAME TO ${quoteIdent(to)}` };
}

export function renameColumn(table: string, from: string, to: string): DdlChange {
  return { label: `Rename column ${table}.${from} → ${to}`, sql: `ALTER TABLE ${quoteIdent(table)} RENAME COLUMN ${quoteIdent(from)} TO ${quoteIdent(to)}` };
}

/** Add column: plain ALTER when SQLite allows it, otherwise a rebuild. */
export async function addColumn(e: Engine, table: string, name: string, def: string): Promise<DdlChange> {
  const label = `Add column ${table}.${name}`;
  const alterOk = !/\b(PRIMARY\s+KEY|UNIQUE)\b/i.test(def) && !(/\bNOT\s+NULL\b/i.test(def) && !/\bDEFAULT\b/i.test(def));
  if (alterOk) return { label, sql: `ALTER TABLE ${quoteIdent(table)} ADD COLUMN ${quoteIdent(name)} ${def}`.trim() };
  const p = parseCreateTable(await tableSql(e, table));
  const map = new Map(p.columns.map((c) => [c.name, c.name]));
  p.columns.push({ name, def });
  return { label, sql: await rebuildTable(e, table, p, map) };
}

/**
 * Rebuild that changes one column's definition (type + constraints). Renames are
 * done first with ALTER TABLE RENAME COLUMN (which also updates indexes,
 * triggers and views), so call this with the column's current name.
 */
export async function changeColumnDef(e: Engine, table: string, column: string, def: string): Promise<string | null> {
  const p = parseCreateTable(await tableSql(e, table));
  const col = p.columns.find((c) => c.name === column);
  if (!col) throw new Error(`No column "${column}" in "${table}".`);
  if (col.def.trim() === def.trim()) return null;
  col.def = def.trim();
  return rebuildTable(e, table, p, new Map(p.columns.map((c) => [c.name, c.name])));
}

/** Current column definitions of a table, for prefilling the editor. */
export async function columnDefs(e: Engine, table: string): Promise<ColumnDef[]> {
  return parseCreateTable(await tableSql(e, table)).columns;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** True when `sql` refers to `column`, bare or double-quoted. */
const mentions = (sql: string, column: string) =>
  new RegExp(`(^|\\W)("${escapeRe(column.replaceAll('"', '""'))}"|${escapeRe(column)})(\\W|$)`, 'i').test(sql);

/** Drop column: ALTER TABLE DROP COLUMN when possible, otherwise a rebuild. */
export async function dropColumn(e: Engine, table: string, column: string): Promise<{ simple: DdlChange; rebuild: () => Promise<DdlChange> }> {
  const label = `Drop column ${table}.${column}`;
  return {
    simple: { label, sql: `ALTER TABLE ${quoteIdent(table)} DROP COLUMN ${quoteIdent(column)}` },
    rebuild: async () => {
      const p = parseCreateTable(await tableSql(e, table));
      p.columns = p.columns.filter((c) => c.name !== column);
      if (!p.columns.length) throw new Error('A table needs at least one column.');
      const refs = p.constraints.filter((c) => mentions(c, column));
      if (refs.length) throw new Error(`"${column}" is used by a table constraint (${refs[0]}); edit the table's constraints first.`);
      // Indexes on the dropped column go with it (as they would in other databases).
      const skip = (sql: string) => /^\s*CREATE\s+(UNIQUE\s+)?INDEX/i.test(sql) && mentions(sql.slice(sql.indexOf('(')), column);
      return { label, sql: await rebuildTable(e, table, p, new Map(p.columns.map((c) => [c.name, c.name])), skip) };
    },
  };
}
