// Pragma editor model: which pragmas are shown, how they're changed, and when.
import type { SqlEngine as Engine } from './engine';

export type PragmaKind =
  | 'connection' // per-connection setting, applies immediately, not saved in the file
  | 'persistent' // stored in the file: changed as an undoable edit
  | 'idle' // can only change with no pending (unsaved) changes
  | 'info'; // read-only

export interface PragmaInfo { name: string; value: string | number | null; kind: PragmaKind; options?: string[]; help: string }

export const PRAGMAS: Omit<PragmaInfo, 'value'>[] = [
  { name: 'foreign_keys', kind: 'idle', options: ['0', '1'], help: 'Enforce foreign key constraints on this connection.' },
  { name: 'defer_foreign_keys', kind: 'connection', options: ['0', '1'], help: 'Check foreign keys at save (commit) instead of per statement.' },
  { name: 'recursive_triggers', kind: 'connection', options: ['0', '1'], help: 'Allow triggers to fire recursively.' },
  { name: 'cache_size', kind: 'connection', help: 'Page cache size (negative = KiB).' },
  { name: 'user_version', kind: 'persistent', help: 'Integer stored in the database header, free for applications.' },
  { name: 'application_id', kind: 'persistent', help: 'Integer identifying the file format of the application.' },
  { name: 'journal_mode', kind: 'idle', options: ['delete', 'truncate', 'persist', 'memory', 'wal', 'off'], help: 'Rollback journal mode. WAL persists in the file.' },
  { name: 'auto_vacuum', kind: 'idle', options: ['0', '1', '2'], help: '0 none, 1 full, 2 incremental. Takes effect after VACUUM.' },
  { name: 'page_size', kind: 'info', help: 'Bytes per page.' },
  { name: 'page_count', kind: 'info', help: 'Pages in the database file.' },
  { name: 'freelist_count', kind: 'info', help: 'Unused pages (reclaimed by VACUUM).' },
  { name: 'encoding', kind: 'info', help: 'Text encoding.' },
  { name: 'schema_version', kind: 'info', help: 'Incremented on every schema change.' },
];

export const PRAGMA_ACTIONS = ['integrity_check', 'quick_check', 'foreign_key_check', 'optimize', 'analyze', 'vacuum'] as const;
export type PragmaAction = (typeof PRAGMA_ACTIONS)[number];

export async function readPragmas(e: Engine): Promise<PragmaInfo[]> {
  const out: PragmaInfo[] = [];
  for (const p of PRAGMAS) {
    const r = await e.query(`PRAGMA ${p.name}`);
    out.push({ ...p, value: (r.rows[0]?.[0] ?? null) as string | number | null });
  }
  out.push({ name: 'sqlite_version', kind: 'info', help: 'SQLite library version.', value: String((await e.query('SELECT sqlite_version()')).rows[0][0]) });
  return out;
}

export function pragmaDef(name: string) {
  const p = PRAGMAS.find((x) => x.name === name);
  if (!p) throw new Error(`Unknown pragma: ${name}`);
  return p;
}

/** Validates a value and returns the SQL that sets it. */
export function setPragmaSql(name: string, value: string): string {
  const p = pragmaDef(name);
  if (p.kind === 'info') throw new Error(`${name} is read-only.`);
  const v = value.trim();
  if (p.options ? !p.options.includes(v.toLowerCase()) : !/^-?\d+$/.test(v)) {
    throw new Error(`Invalid value for ${name}: ${p.options ? `one of ${p.options.join(', ')}` : 'an integer'} expected.`);
  }
  return `PRAGMA ${name} = ${v.toLowerCase()}`;
}
