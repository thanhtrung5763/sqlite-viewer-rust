// One open database: schema cache, paging queries. No VS Code imports (unit-testable).
import type { WireValue } from '../shared/columnar';
import type { TableInfo } from '../shared/schema';
import { Engine } from './engine';
import { readSchema } from './schema';
import { selectCount, selectPage, type PageQuery } from './sql';

export class DbSession {
  private schemaCache: Promise<TableInfo[]> | null = null;

  constructor(readonly engine: Engine, readonly readonly: boolean) {}

  static open(file: string, opts: { readonly?: boolean; distDir?: string } = {}): DbSession {
    return new DbSession(Engine.open(file, { ...opts, create: false }), !!opts.readonly);
  }

  schema(): Promise<TableInfo[]> {
    return (this.schemaCache ??= readSchema(this.engine).catch((e) => { this.schemaCache = null; throw e; }));
  }
  invalidateSchema() { this.schemaCache = null; }

  async table(name: string): Promise<TableInfo> {
    const t = (await this.schema()).find((x) => x.name === name);
    if (!t) throw new Error(`No such table: ${name}`);
    return t;
  }

  async count(table: string, filter?: string): Promise<number> {
    const { sql, params } = selectCount(await this.table(table), filter);
    return Number((await this.engine.query(sql, params)).rows[0][0]);
  }

  /** One page as a raw columnar batch (forwarded to the webview without decoding). */
  async page(table: string, q: PageQuery): Promise<Uint8Array> {
    const { sql, params } = selectPage(await this.table(table), q);
    return plain(await this.engine.queryRaw(sql, params));
  }

  close() { this.engine.close(); }
}

/** Node Buffers JSON-encode via toJSON in webview postMessage; a plain Uint8Array is sent as binary. */
export const plain = (b: Uint8Array) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength);

export type { PageQuery, WireValue };
