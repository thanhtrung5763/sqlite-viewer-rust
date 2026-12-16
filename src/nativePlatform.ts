// Desktop: the Rust engine for local files, sql.js for anything else (remote file systems).
import * as fs from 'node:fs';
import * as vscode from 'vscode';
import { Engine, openNativeSession } from './core/nativeEngine';
import type { Platform } from './platform';
import { wasmPlatform } from './wasmPlatform';

export function nativePlatform(context: vscode.ExtensionContext): Platform {
  const wasm = wasmPlatform(context);
  return {
    async open(uri) {
      if (uri.scheme !== 'file') return wasm.open(uri);
      let readonly = false;
      try { fs.accessSync(uri.fsPath, fs.constants.W_OK); } catch { readonly = true; }
      return openNativeSession(uri.fsPath, { readonly, distDir: context.asAbsolutePath('dist') });
    },
    fileArg: (session, uri) => (session.engine instanceof Engine && uri.scheme === 'file' ? uri.fsPath : wasm.fileArg(session, uri)),
  };
}
