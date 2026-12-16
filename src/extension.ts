import * as vscode from 'vscode';
import { SqliteEditorProvider } from './editorProvider';

/** Returned API: lets integration tests reach the focused editor. */
export interface Api { active(): typeof SqliteEditorProvider.active }

export function activate(context: vscode.ExtensionContext): Api {
  SqliteEditorProvider.register(context);
  const sendToActive = (command: string) => {
    const active = SqliteEditorProvider.active;
    if (!active) return void vscode.window.showInformationMessage('Open a database with SQLite Studio first.');
    active.doc.emit({ name: 'command', command });
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('sqliteStudio.exportTable', () => sendToActive('export')),
    vscode.commands.registerCommand('sqliteStudio.runQuery', () => sendToActive('toggleQuery')),
  );
  return { active: () => SqliteEditorProvider.active };
}

export function deactivate() {}
