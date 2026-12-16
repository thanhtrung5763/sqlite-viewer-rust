import * as vscode from 'vscode';
import { SqliteEditorProvider } from './editorProvider';

export function activate(context: vscode.ExtensionContext) {
  SqliteEditorProvider.register(context);
}

export function deactivate() {}
