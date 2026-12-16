// Messages between the extension host and the webview.
import type { WireValue } from './columnar';
import type { TableInfo } from './schema';

export interface Sort { column: string; dir: 'asc' | 'desc' }

export interface InitResult { fileName: string; readonly: boolean; tables: TableInfo[]; pageSize: number }

export interface PageArgs { table: string; filter: string; sort: Sort | null; offset: number; limit: number; after?: WireValue[] }

/** Request methods the webview can call on the host: name -> [args, result]. */
export interface Methods {
  init: [void, InitResult];
  count: [{ table: string; filter: string }, number];
  page: [PageArgs, Uint8Array];
  setCells: [{ table: string; keys: WireValue[][]; column: string; value: WireValue }, void];
  insertRow: [{ table: string }, void];
  deleteRows: [{ table: string; keys: WireValue[][] }, void];
  runQuery: [{ sql: string }, QueryResult];
  cancel: [void, void];
  export: [{ target: ExportTarget; format?: ExportFormat }, { rows: number; file: string } | null];
  getRow: [{ table: string; key: WireValue[] }, Uint8Array];
  fkTarget: [{ table: string; column: string; value: WireValue }, { table: string; key: WireValue[] } | null];
  openCell: [{ table: string; column: string; value: WireValue; type: string }, void];
  createTable: [{ name: string; body: string }, void];
  dropTable: [{ name: string }, void];
  renameTable: [{ name: string; to: string }, void];
  addColumn: [{ table: string; name: string; def: string }, void];
  editColumn: [{ table: string; column: string; name: string; def: string }, void];
  dropColumn: [{ table: string; column: string }, void];
  columnDefs: [{ table: string }, { name: string; def: string }[]];
  pragmas: [void, PragmaRow[]];
  setPragma: [{ name: string; value: string }, void];
  pragmaAction: [{ action: string }, Uint8Array];
}

export interface PragmaRow { name: string; value: string | number | null; kind: 'connection' | 'persistent' | 'idle' | 'info'; options?: string[]; help: string }

export type ExportFormat = 'csv' | 'json' | 'sql';
export type ExportTarget = { table: string; filter: string; sort: Sort | null } | { sql: string };
export type QueryResult =
  | { kind: 'rows'; batch: Uint8Array; truncated: boolean; ms: number }
  | { kind: 'edit'; changes: number; ms: number };

export type HostEvent =
  | { name: 'reload' } // data changed outside the grid (undo/redo/revert)
  | { name: 'schema'; tables: TableInfo[] } // schema changed
  | { name: 'command'; command: string };

export type ToHost = { type: 'req'; id: number; method: keyof Methods; args: unknown };
export type ToWebview = { type: 'res'; id: number; result?: unknown; error?: string } | { type: 'event'; event: HostEvent };
