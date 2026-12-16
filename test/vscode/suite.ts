// Runs inside VS Code's extension host (Electron's Node), so it proves the
// napi addon loads there and that the custom editor opens a real database.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';

export async function run(): Promise<void> {
  const ext = vscode.extensions.all.find((e) => e.packageJSON.name === 'sqlite-studio');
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
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  fs.rmSync(tmp, { recursive: true, force: true });
}
