import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { DbSession } from './core/session';
import { createHandlers, dispatch } from './host/handlers';
import type { ToHost, ToWebview } from './shared/protocol';

export class SqliteDocument implements vscode.CustomDocument {
  constructor(readonly uri: vscode.Uri, readonly session: DbSession) {}
  dispose() { this.session.close(); }
}

export class SqliteEditorProvider implements vscode.CustomReadonlyEditorProvider<SqliteDocument> {
  static register(context: vscode.ExtensionContext) {
    const provider = new SqliteEditorProvider(context);
    for (const viewType of ['sqliteStudio.editor', 'sqliteStudio.editorAnyFile']) {
      context.subscriptions.push(vscode.window.registerCustomEditorProvider(viewType, provider, {
        supportsMultipleEditorsPerDocument: false,
        webviewOptions: { retainContextWhenHidden: true },
      }));
    }
  }

  constructor(private readonly context: vscode.ExtensionContext) {}

  openCustomDocument(uri: vscode.Uri): SqliteDocument {
    if (uri.scheme !== 'file') throw new Error('SQLite Studio can only open files on the local file system for now.');
    let readonly = false;
    try { fs.accessSync(uri.fsPath, fs.constants.W_OK); } catch { readonly = true; }
    return new SqliteDocument(uri, DbSession.open(uri.fsPath, { readonly, distDir: this.context.asAbsolutePath('dist') }));
  }

  async resolveCustomEditor(doc: SqliteDocument, panel: vscode.WebviewPanel) {
    const webview = panel.webview;
    const dist = vscode.Uri.joinPath(this.context.extensionUri, 'dist');
    webview.options = { enableScripts: true, localResourceRoots: [dist] };
    webview.html = this.html(webview, dist);

    const post = (m: ToWebview) => webview.postMessage(m);
    const cfg = () => vscode.workspace.getConfiguration('sqliteStudio');
    const handlers = createHandlers(doc.session, {
      fileName: path.basename(doc.uri.fsPath),
      pageSize: () => cfg().get('pageSize', 500),
      emit: (event) => void post({ type: 'event', event }),
    });

    webview.onDidReceiveMessage(async (m: ToHost) => {
      if (m?.type !== 'req') return;
      try {
        const result = await dispatch(handlers, m.method, m.args);
        post({ type: 'res', id: m.id, result });
      } catch (e) {
        post({ type: 'res', id: m.id, error: e instanceof Error ? e.message : String(e) });
      }
    });
  }

  private html(webview: vscode.Webview, dist: vscode.Uri): string {
    const nonce = Array.from({ length: 32 }, () => Math.random().toString(36)[2]).join('');
    const script = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'webview.js'));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'webview.css'));
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${style}" rel="stylesheet"></head>
<body><div id="app"></div><script nonce="${nonce}" src="${script}"></script></body></html>`;
  }
}
