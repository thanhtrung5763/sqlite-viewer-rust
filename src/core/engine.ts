// The database engine interface used by DbSession (implemented natively and in WASM).
import type { Batch, WireValue } from '../shared/columnar';

export interface RunResult { changes: number; lastInsertRowid: number }
export interface StatementInfo { multiple: boolean; readonly: boolean; columns: number }
export type ExportFormat = 'csv' | 'json' | 'sql';

export interface SqlEngine {
  /** Rows as a columnar batch (see shared/columnar.ts), optionally capped. */
  queryRaw(sql: string, params?: WireValue[], maxRows?: number): Promise<Uint8Array>;
  query(sql: string, params?: WireValue[]): Promise<Batch>;
  run(sql: string, params?: WireValue[]): Promise<RunResult>;
  exec(sql: string): Promise<void>;
  describe(sql: string): Promise<StatementInfo>;
  /** Streams a query's rows to `file` (whatever the engine's writer understands). */
  export(sql: string, params: WireValue[], file: string, format: ExportFormat, table: string): Promise<number>;
  interrupt(): void;
  /** True when no transaction is open (null if unknown right now). */
  isAutocommit(): boolean | null;
  /** Called after COMMIT: engines that hold the database in memory write it back. */
  persist(): Promise<void>;
  /** Writes a copy of the committed database to `file`. */
  saveCopy(file: string): Promise<void>;
  close(): void;
}
