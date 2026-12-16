// Entry point for VS Code for the Web: same editor, sql.js engine.
import type * as vscode from 'vscode';
import { activateWith, type Api } from '../activate';
import { wasmPlatform } from '../wasmPlatform';

export function activate(context: vscode.ExtensionContext): Api {
  return activateWith(context, wasmPlatform(context));
}

export function deactivate() {}
