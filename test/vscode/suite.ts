// Runs inside VS Code's extension host (Electron's Node), so it proves the
// napi addon loads there and that the custom editor opens a real database.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';

export async function run(): Promise<void> {
  const ext = vscode.extensions.all.find((e) => e.packageJSON.name === 'sqlite-viewer-rust');
  assert.ok(ext, 'extension present');
  const distDir = path.join(ext.extensionPath, 'dist');
  const native = require(path.join(distDir, 'native', `sqlite_studio.${process.platform}-${process.arch}.node`));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-studio-'));
  const file = path.join(tmp, 'smoke.db');
  const db = native.Database.open(file, false, true);
  await db.exec("CREATE TABLE t(a INTEGER, b TEXT); INSERT INTO t VALUES (1, 'x'), (2, 'y');");
  const buf: Uint8Array = await db.query('SELECT count(*) FROM t');
  assert.ok(buf.length > 8, 'native query returned a batch');
  db.close();
  console.log(`  ✓ native engine loads in VS Code ${vscode.version} (electron node ${process.versions.node})`);

  await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(file), 'sqliteStudio.editor');
  await new Promise((r) => setTimeout(r, 1500));
  const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
  assert.ok(tab?.input instanceof vscode.TabInputCustom, 'custom editor tab opened');
  assert.equal((tab.input as vscode.TabInputCustom).viewType, 'sqliteStudio.editor');
  console.log('  ✓ custom editor opens a .db file');

  // Edit lifecycle through VS Code: dirty -> save commits -> undo -> revert.
  const api = (await ext.activate()) as { active(): { doc: { handlers: any; session: any } } | undefined };
  const active = api.active();
  assert.ok(active?.doc.handlers, 'active editor exposes handlers');
  const r = await active.doc.handlers.runQuery({ sql: "UPDATE t SET b = 'changed' WHERE a = 1" });
  assert.equal(r.kind, 'edit');
  await new Promise((res) => setTimeout(res, 200));
  const isDirty = () => vscode.window.tabGroups.activeTabGroup.activeTab?.isDirty;
  assert.equal(isDirty(), true, 'edit marks the document dirty');
  const readCommitted = async () => {
    const c = native.Database.open(file, true);
    const buf: Uint8Array = await c.query("SELECT count(*) FROM t WHERE b = 'changed'");
    c.close();
    // last 8 bytes hold the single integer value
    return Number(Buffer.from(buf).readBigInt64LE(buf.length - 8));
  };
  assert.equal(await readCommitted(), 0, 'not committed before save');
  await vscode.commands.executeCommand('workbench.action.files.save');
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(isDirty(), false, 'saved');
  assert.equal(await readCommitted(), 1, 'committed after save');
  console.log('  ✓ edit → dirty → save commits to disk');

  // A cell edit carries inverse SQL, so it can be undone even after saving.
  await active.doc.handlers.setCells({ table: 't', keys: [[2]], column: 'b', value: 'changed' });
  await vscode.commands.executeCommand('workbench.action.files.save');
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(await readCommitted(), 2);
  await vscode.commands.executeCommand('undo');
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(isDirty(), true, 'undo after save makes it dirty again');
  assert.equal(Number((await active.doc.session.engine.query("SELECT count(*) FROM t WHERE b = 'changed'")).rows[0][0]), 1, 'undo applied');
  await vscode.commands.executeCommand('workbench.action.files.revert');
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(isDirty(), false, 'revert clears dirty state');
  assert.equal(await readCommitted(), 2, 'revert keeps the saved state');
  console.log('  ✓ undo after save, then revert');

  // Schema change is undoable through VS Code's undo stack.
  await active.doc.handlers.createTable({ name: 'made_in_test', body: 'id INTEGER PRIMARY KEY' });
  const hasTable = async () => (await active.doc.session.schema()).some((t: { name: string }) => t.name === 'made_in_test');
  assert.equal(await hasTable(), true);
  await vscode.commands.executeCommand('undo');
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(await hasTable(), false, 'undo removed the created table');
  console.log('  ✓ create table, undo');

  // Open a JSON cell in an editor tab.
  await active.doc.handlers.openCell({ table: 't', column: 'b', value: '{"a":[1,2]}', type: 'TEXT' });
  await new Promise((res) => setTimeout(res, 500));
  const ed = vscode.window.activeTextEditor;
  assert.equal(ed?.document.languageId, 'json');
  assert.equal(ed?.document.getText(), '{\n  "a": [\n    1,\n    2\n  ]\n}');
  console.log('  ✓ open cell in a JSON editor tab');
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  fs.rmSync(tmp, { recursive: true, force: true });
}
