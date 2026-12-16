// What differs between desktop (Node, native engine) and the web (WASM engine).
import type * as vscode from 'vscode';
import type { DbSession } from './core/session';

export interface Platform {
  /** Opens a database document. */
  open(uri: vscode.Uri): Promise<DbSession>;
  /** How an export/save-as destination is passed to the engine (path or URI string). */
  fileArg(session: DbSession, uri: vscode.Uri): string;
}

export const baseName = (uri: vscode.Uri) => uri.path.split('/').pop() ?? uri.path;
