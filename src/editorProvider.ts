import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Edit, Stmt } from './core/edits';
import { DbSession } from './core/session';
import { createHandlers, dispatch, type Handlers } from './host/handlers';
import type { HostEvent, ToHost, ToWebview } from './shared/protocol';

export class SqliteDocument implements vscode.CustomDocument {
  /** Webviews showing this document (one, as multiple editors per document are disabled). */
  readonly listeners = new Set<(e: HostEvent) => void>();
  /** RPC handlers of the open editor (also used by integration tests). */
  handlers: Handlers | undefined;

  constructor(readonly uri: vscode.Uri, readonly session: DbSession) {}

  emit(e: HostEvent) { for (const l of this.listeners) l(e); }

  /** Tells webviews to re-read data, and the schema when it may have changed. */
  async refresh(schema: boolean) {
    if (schema) this.emit({ name: 'schema', tables: await this.session.schema() });
    else this.emit({ name: 'reload' });
  }

  dispose() { this.session.close(); }
}

export class SqliteEditorProvider implements vscode.CustomEditorProvider<SqliteDocument> {
  static readonly viewTypes = ['sqliteStudio.editor', 'sqliteStudio.editorAnyFile'];
  /** The document whose editor is focused, for commands. */
  static active: { doc: SqliteDocument; panel: vscode.WebviewPanel } | undefined;

  static register(context: vscode.ExtensionContext) {
    // One provider per view type: VS Code subscribes to each registration's
    // onDidChangeCustomDocument and looks documents up by that view type.
    for (const viewType of SqliteEditorProvider.viewTypes) {
      const provider = new SqliteEditorProvider(context);
      context.subscriptions.push(vscode.window.registerCustomEditorProvider(viewType, provider, {
        supportsMultipleEditorsPerDocument: false,
        webviewOptions: { retainContextWhenHidden: true },
      }));
    }
  }

  private readonly changes = new vscode.EventEmitter<vscode.CustomDocumentEditEvent<SqliteDocument>>();
  readonly onDidChangeCustomDocument = this.changes.event;

  constructor(private readonly context: vscode.ExtensionContext) {}

  async openCustomDocument(uri: vscode.Uri, open: vscode.CustomDocumentOpenContext): Promise<SqliteDocument> {
    if (uri.scheme !== 'file') throw new Error('SQLite Studio can only open files on the local file system for now.');
    let readonly = false;
    try { fs.accessSync(uri.fsPath, fs.constants.W_OK); } catch { readonly = true; }
    const doc = new SqliteDocument(uri, DbSession.open(uri.fsPath, { readonly, distDir: this.context.asAbsolutePath('dist') }));
    if (open.backupId) {
      const stmts = JSON.parse(await fs.promises.readFile(vscode.Uri.parse(open.backupId).fsPath, 'utf8')) as Stmt[];
      if (stmts.length) await doc.session.restore(stmts);
    }
    return doc;
  }

  /** Puts an applied edit on VS Code's undo stack (this also marks the document dirty). */
  private pushEdit(doc: SqliteDocument, edit: Edit) {
    this.changes.fire({
      document: doc,
      label: edit.label,
      undo: async () => { await doc.session.undo(edit); await doc.refresh(!!edit.schema); },
      redo: async () => { await doc.session.redo(edit); await doc.refresh(!!edit.schema); },
    });
  }

  async resolveCustomEditor(doc: SqliteDocument, panel: vscode.WebviewPanel) {
    const webview = panel.webview;
    const dist = vscode.Uri.joinPath(this.context.extensionUri, 'dist');
    webview.options = { enableScripts: true, localResourceRoots: [dist] };
    webview.html = this.html(webview, dist);

    const post = (m: ToWebview) => webview.postMessage(m);
    const listener = (event: HostEvent) => void post({ type: 'event', event });
    doc.listeners.add(listener);
    panel.onDidDispose(() => {
      doc.listeners.delete(listener);
      if (SqliteEditorProvider.active?.panel === panel) SqliteEditorProvider.active = undefined;
    });
    const track = () => { if (panel.active) SqliteEditorProvider.active = { doc, panel }; };
    panel.onDidChangeViewState(track);
    track();

    const cfg = () => vscode.workspace.getConfiguration('sqliteStudio');
    const handlers = doc.handlers = createHandlers(doc.session, {
      fileName: path.basename(doc.uri.fsPath),
      pageSize: () => cfg().get('pageSize', 500),
      emit: (e) => doc.emit(e),
      pushEdit: (edit) => this.pushEdit(doc, edit),
      queryRowLimit: () => cfg().get('queryRowLimit', 10000),
      pickExportFile: async (name, format) => {
        const filters: Record<string, string[]> = { CSV: ['csv'], JSON: ['json'], 'SQL (INSERT statements)': ['sql'] };
        const ordered = format ? Object.fromEntries(Object.entries(filters).sort(([, a]) => (a[0] === format ? -1 : 1))) : filters;
        const uri = await vscode.window.showSaveDialog({
          defaultUri: vscode.Uri.joinPath(vscode.Uri.file(path.dirname(doc.uri.fsPath)), `${name}.${format ?? 'csv'}`),
          filters: ordered,
          title: 'Export',
        });
        if (!uri) return null;
        const ext = path.extname(uri.fsPath).slice(1).toLowerCase();
        return { file: uri.fsPath, format: ext === 'json' || ext === 'sql' ? ext : 'csv' };
      },
      openText: async (content, language) => {
        const d = await vscode.workspace.openTextDocument({ content, language });
        await vscode.window.showTextDocument(d, { viewColumn: vscode.ViewColumn.Beside, preview: true });
      },
      exported: (rows, file) => {
        void vscode.window.showInformationMessage(`Exported ${rows.toLocaleString()} rows to ${path.basename(file)}.`, 'Open').then((a) => {
          if (a === 'Open') void vscode.commands.executeCommand('vscode.open', vscode.Uri.file(file));
        });
      },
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

  async saveCustomDocument(doc: SqliteDocument): Promise<void> {
    await doc.session.save();
  }

  async saveCustomDocumentAs(doc: SqliteDocument, destination: vscode.Uri): Promise<void> {
    if (destination.scheme !== 'file') throw new Error('Save As only supports local files.');
    await fs.promises.rm(destination.fsPath, { force: true });
    await doc.session.saveAs(destination.fsPath);
  }

  async revertCustomDocument(doc: SqliteDocument): Promise<void> {
    await doc.session.revert();
    await doc.refresh(true);
  }

  /** Hot exit: stores the statements run since the last save; they are replayed on reopen. */
  async backupCustomDocument(doc: SqliteDocument, ctx: vscode.CustomDocumentBackupContext): Promise<vscode.CustomDocumentBackup> {
    const file = ctx.destination.fsPath;
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, JSON.stringify(doc.session.dirtyJournal));
    return { id: ctx.destination.toString(), delete: () => fs.promises.rm(file, { force: true }) };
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
