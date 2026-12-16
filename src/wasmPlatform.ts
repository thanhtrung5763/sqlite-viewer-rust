// Opens databases with sql.js: used on the web, and on desktop for non-file URIs.
import initSqlJs, { type SqlJsStatic } from 'sql.js';
import * as vscode from 'vscode';
import { DbSession } from './core/session';
import { WasmEngine } from './core/wasmEngine';
import type { Platform } from './platform';

let SQL: Promise<SqlJsStatic> | undefined;

export function wasmPlatform(context: vscode.ExtensionContext): Platform {
  const sql = () => (SQL ??= Promise.resolve(vscode.workspace.fs.readFile(vscode.Uri.joinPath(context.extensionUri, 'dist', 'sql-wasm.wasm')))
    .then((b) => initSqlJs({ wasmBinary: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer })));
  const write = (file: string, bytes: Uint8Array) => Promise.resolve(vscode.workspace.fs.writeFile(vscode.Uri.parse(file), bytes));
  return {
    async open(uri) {
      const readonly = vscode.workspace.fs.isWritableFileSystem(uri.scheme) === false;
      const bytes = await vscode.workspace.fs.readFile(uri);
      return new DbSession(WasmEngine.open(await sql(), bytes, uri.toString(), write, readonly), readonly);
    },
    fileArg: (_session, uri) => uri.toString(),
  };
}
