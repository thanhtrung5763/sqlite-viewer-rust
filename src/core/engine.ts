// Thin typed wrapper over the native database: decodes batches and encodes params.
import { decodeBatch, paramsJson, type Batch, type WireValue } from '../shared/columnar';
import { loadNative, type NativeDatabase, type RunResult, type StatementInfo } from './native';

export class Engine {
  private constructor(private readonly db: NativeDatabase) {}

  static open(file: string, opts: { readonly?: boolean; create?: boolean; distDir?: string } = {}): Engine {
    return new Engine(loadNative(opts.distDir).Database.open(file, !!opts.readonly, !!opts.create));
  }

  /** Raw columnar bytes (cheap to forward to the webview). */
  queryRaw(sql: string, params: WireValue[] = [], maxRows?: number): Promise<Uint8Array> {
    return this.db.query(sql, params.length ? paramsJson(params) : null, maxRows ?? null);
  }
  describe(sql: string): Promise<StatementInfo> { return this.db.describe(sql); }
  async query(sql: string, params: WireValue[] = []): Promise<Batch> {
    return decodeBatch(await this.queryRaw(sql, params));
  }
  run(sql: string, params: WireValue[] = []): Promise<RunResult> {
    return this.db.run(sql, params.length ? paramsJson(params) : null);
  }
  exec(sql: string): Promise<void> { return this.db.exec(sql); }
  export(sql: string, params: WireValue[], file: string, format: 'csv' | 'json' | 'sql', table: string): Promise<number> {
    return this.db.export(sql, params.length ? paramsJson(params) : null, file, format, table);
  }
  interrupt(): void { this.db.interrupt(); }
  isAutocommit(): boolean | null { return this.db.isAutocommit(); }
  close(): void { this.db.close(); }
}
