import * as vscode from 'vscode';
import { Engine } from './core/engine';

/** Phase 1 placeholder: opens the database and lists its tables. */
class SqliteDocument implements vscode.CustomDocument {
  constructor(readonly uri: vscode.Uri, readonly engine: Engine) {}
  dispose() { this.engine.close(); }
}

export class SqliteEditorProvider implements vscode.CustomReadonlyEditorProvider<SqliteDocument> {
  static register(context: vscode.ExtensionContext) {
    const provider = new SqliteEditorProvider(context);
    for (const viewType of ['sqliteStudio.editor', 'sqliteStudio.editorAnyFile']) {
      context.subscriptions.push(vscode.window.registerCustomEditorProvider(viewType, provider, { supportsMultipleEditorsPerDocument: false }));
    }
  }
  constructor(private readonly context: vscode.ExtensionContext) {}

  openCustomDocument(uri: vscode.Uri): SqliteDocument {
    return new SqliteDocument(uri, Engine.open(uri.fsPath, { distDir: this.context.asAbsolutePath('dist') }));
  }

  async resolveCustomEditor(doc: SqliteDocument, panel: vscode.WebviewPanel) {
    const tables = await doc.engine.query("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name");
    panel.webview.html = `<!DOCTYPE html><html><body><ul>${tables.rows.map((r) => `<li>${String(r[0]).replace(/</g, '&lt;')}</li>`).join('')}</ul></body></html>`;
  }
}
