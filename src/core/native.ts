// Loads the platform-specific Rust engine (dist/native/sqlite_studio.<platform>-<arch>.node).
import * as path from 'node:path';

export interface RunResult { changes: number; lastInsertRowid: number }
export interface StatementInfo { multiple: boolean; readonly: boolean; columns: number }

export interface NativeDatabase {
  query(sql: string, paramsJson?: string | null, maxRows?: number | null): Promise<Uint8Array>;
  describe(sql: string): Promise<StatementInfo>;
  run(sql: string, paramsJson?: string | null): Promise<RunResult>;
  exec(sql: string): Promise<void>;
  export(sql: string, paramsJson: string | null, path: string, format: 'csv' | 'json' | 'sql', table: string): Promise<number>;
  interrupt(): void;
  isAutocommit(): boolean | null;
  close(): void;
}

interface NativeModule {
  Database: { open(path: string, readonly: boolean, create?: boolean): NativeDatabase };
}

let cached: NativeModule | undefined;

/** `distDir` is the folder holding extension.js (the bundle's __dirname). */
export function loadNative(distDir: string = __dirname): NativeModule {
  if (cached) return cached;
  const file = path.join(distDir, 'native', `sqlite_studio.${process.platform}-${process.arch}.node`);
  try {
    cached = require(file) as NativeModule;
  } catch (e) {
    throw new Error(`SQLite Studio: no native engine for ${process.platform}-${process.arch} (${file}): ${(e as Error).message}`);
  }
  return cached;
}
