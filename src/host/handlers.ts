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
}

export function createHandlers(s: DbSession, env: HostEnv): Handlers {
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
