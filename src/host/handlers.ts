// RPC handlers for one webview. Kept free of `vscode` imports so the browser
// preview harness (test/preview) can serve the exact same API.
import type { Edit } from '../core/edits';
import type { DbSession } from '../core/session';
import type { ExportFormat, HostEvent, Methods } from '../shared/protocol';

export type Handlers = { [K in keyof Methods]: (args: Methods[K][0]) => Promise<Methods[K][1]> | Methods[K][1] };

export interface HostEnv {
  fileName: string;
  pageSize(): number;
  emit(e: HostEvent): void;
  /** Registers an applied edit with the editor's undo stack. */
  pushEdit(edit: Edit): void;
  queryRowLimit(): number;
  /** Asks where to save an export; null when cancelled. */
  pickExportFile(defaultName: string, format?: ExportFormat): Promise<{ file: string; format: ExportFormat } | null>;
  exported(rows: number, file: string): void;
  /** Shows text in an editor tab beside the database. */
  openText(content: string, language: string): Promise<void>;
}

const hex = (s: string) => s.match(/.{1,32}/g)?.map((line, i) => `${(i * 16).toString(16).padStart(8, '0')}  ${line.replace(/(..)/g, '$1 ').trim()}`).join('\n') ?? '';

/** Picks an editor language for a cell from its column type and content. */
export function languageFor(type: string, text: string): string {
  if (/MARKDOWN|\bMD\b/i.test(type)) return 'markdown';
  if (/JSON/i.test(type)) return 'json';
  const t = text.trim();
  if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
    try { JSON.parse(t); return 'json'; } catch { /* not JSON */ }
  }
  if (/^\s*<\?xml|^\s*<[a-z][\s\S]*>\s*$/i.test(t)) return 'xml';
  if (/^#{1,6} |\n#{1,6} |\n[-*] |\]\(http/.test(t)) return 'markdown';
  return 'plaintext';
}

export function createHandlers(s: DbSession, env: HostEnv): Handlers {
  /** Schema changes: register the edit, then broadcast the new schema. */
  const ddlHandler = <A>(f: (a: A) => Promise<Edit>) => async (a: A) => {
    env.pushEdit(await f(a));
    env.emit({ name: 'schema', tables: await s.schema() });
  };
  return {
    init: async () => ({ fileName: env.fileName, readonly: s.readonly, tables: await s.schema(), pageSize: env.pageSize() }),
    count: ({ table, filter }) => s.count(table, filter),
    page: ({ table, ...q }) => s.page(table, q),
    setCells: async ({ table, keys, column, value }) => env.pushEdit(await s.updateCells(table, keys, column, value)),
    insertRow: async ({ table }) => env.pushEdit(await s.insertRow(table)),
    deleteRows: async ({ table, keys }) => env.pushEdit(await s.deleteRows(table, keys)),
    runQuery: async ({ sql }) => {
      const t0 = performance.now();
      const r = await s.runQuery(sql, env.queryRowLimit());
      const ms = Math.round(performance.now() - t0);
      if (r.kind === 'rows') return { kind: 'rows', batch: r.batch, truncated: r.truncated, ms };
      env.pushEdit(r.edit);
      env.emit({ name: 'schema', tables: await s.schema() });
      return { kind: 'edit', changes: r.changes, ms };
    },
    cancel: () => s.interrupt(),
    getRow: ({ table, key }) => s.getRow(table, key),
    fkTarget: ({ table, column, value }) => s.fkTarget(table, column, value),
    openCell: async ({ value, type }) => {
      if (value !== null && typeof value === 'object' && '$blob' in value) return env.openText(hex(value.$blob), 'plaintext');
      const text = value === null ? '' : typeof value === 'object' ? value.$int : String(value);
      const lang = languageFor(type, text);
      return env.openText(lang === 'json' ? JSON.stringify(JSON.parse(text), null, 2) : text, lang);
    },
    createTable: ddlHandler(({ name, body }) => s.createTable(name, body)),
    dropTable: ddlHandler(({ name }) => s.dropTable(name)),
    renameTable: ddlHandler(({ name, to }) => s.renameTable(name, to)),
    addColumn: ddlHandler(({ table, name, def }) => s.addColumn(table, name, def)),
    editColumn: ddlHandler(({ table, column, name, def }) => s.editColumn(table, column, name, def)),
    dropColumn: ddlHandler(({ table, column }) => s.dropColumn(table, column)),
    columnDefs: ({ table }) => s.columnDefs(table),
    pragmas: () => s.pragmas(),
    setPragma: async ({ name, value }) => { const e = await s.setPragma(name, value); if (e) env.pushEdit(e); },
    pragmaAction: ({ action }) => s.pragmaAction(action as never),
    export: async ({ target, format }) => {
      const base = 'sql' in target ? 'query' : target.table;
      const pick = await env.pickExportFile(base.replace(/[^\w.-]+/g, '_'), format);
      if (!pick) return null;
      const rows = await s.export(target, pick.file, pick.format);
      env.exported(rows, pick.file);
      return { rows, file: pick.file };
    },
  };
}

export async function dispatch(h: Handlers, method: string, args: unknown): Promise<unknown> {
  const fn = (h as Record<string, (a: unknown) => unknown>)[method];
  if (!fn) throw new Error(`unknown method ${method}`);
  return fn(args);
}
