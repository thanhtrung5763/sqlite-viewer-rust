// Native engine: SQLite via the Rust addon, reading and writing the file directly.
import { decodeBatch, paramsJson, type Batch, type WireValue } from '../shared/columnar';
import type { ExportFormat, RunResult, SqlEngine, StatementInfo } from './engine';
import { loadNative, type NativeDatabase } from './native';
import { DbSession } from './session';

/** Native engine: SQLite via the Rust addon, reading and writing the file directly. */
export class Engine implements SqlEngine {
  private constructor(private readonly db: NativeDatabase) {}

  static open(file: string, opts: { readonly?: boolean; create?: boolean; distDir?: string } = {}): Engine {
    return new Engine(loadNative(opts.distDir).Database.open(file, !!opts.readonly, !!opts.create));
  }

  queryRaw(sql: string, params: WireValue[] = [], maxRows?: number): Promise<Uint8Array> {
    return this.db.query(sql, params.length ? paramsJson(params) : null, maxRows ?? null);
  }
  async query(sql: string, params: WireValue[] = []): Promise<Batch> {
    return decodeBatch(await this.queryRaw(sql, params));
  }
  run(sql: string, params: WireValue[] = []): Promise<RunResult> {
    return this.db.run(sql, params.length ? paramsJson(params) : null);
  }
  exec(sql: string): Promise<void> { return this.db.exec(sql); }
  describe(sql: string): Promise<StatementInfo> { return this.db.describe(sql); }
  export(sql: string, params: WireValue[], file: string, format: ExportFormat, table: string): Promise<number> {
    return this.db.export(sql, params.length ? paramsJson(params) : null, file, format, table);
  }
  interrupt(): void { this.db.interrupt(); }
  isAutocommit(): boolean | null { return this.db.isAutocommit(); }
  async persist(): Promise<void> { /* writes go straight to the file */ }
  async saveCopy(file: string): Promise<void> { await this.run('VACUUM INTO ?', [file]); }
  close(): void { this.db.close(); }
}

export function openNativeSession(file: string, opts: { readonly?: boolean; distDir?: string } = {}): DbSession {
  return new DbSession(Engine.open(file, { ...opts, create: false }), !!opts.readonly);
}
