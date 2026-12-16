import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { Engine } from '../../src/core/nativeEngine';
import type { DbSession } from '../../src/core/session';
import { DIST, FIXTURE, makeDb, openSession } from './helpers';

/** Reads a value through a *separate* connection: sees only committed data. */
async function committed(file: string, sql: string) {
  const e = Engine.open(file, { readonly: true, distDir: DIST });
  try { return (await e.query(sql)).rows; } finally { e.close(); }
}
const one = async (s: DbSession, sql: string) => (await s.engine.query(sql)).rows[0]?.[0];

describe('editing', () => {
  let file: string;
  let s: DbSession;
  before(async () => { file = await makeDb(FIXTURE); s = await openSession(file); });
  after(() => s.close());

  it('updates a cell inside a transaction; save commits it', async () => {
    await s.updateCell('users', [1], 'name', 'Ada L.');
    assert.equal(await one(s, 'SELECT name FROM users WHERE id = 1'), 'Ada L.');
    assert.deepEqual(await committed(file, 'SELECT name FROM users WHERE id = 1'), [['Ada']], 'not visible before save');
    await s.save();
    assert.deepEqual(await committed(file, 'SELECT name FROM users WHERE id = 1'), [['Ada L.']]);
  });

  it('undo/redo via savepoints, including arbitrary SQL', async () => {
    const e1 = await s.updateCell('users', [2], 'email', 'bob@x.io');
    const e2 = await s.runSqlEdit("UPDATE users SET score = 0 WHERE id <= 3; CREATE TABLE tmp(x)");
    assert.equal(await one(s, "SELECT count(*) FROM sqlite_schema WHERE name = 'tmp'"), 1);
    await s.undo(e2);
    assert.equal(await one(s, "SELECT count(*) FROM sqlite_schema WHERE name = 'tmp'"), 0);
    assert.equal(await one(s, 'SELECT score FROM users WHERE id = 1'), 9.5);
    await s.undo(e1);
    assert.equal(await one(s, 'SELECT email FROM users WHERE id = 2'), null);
    await s.redo(e1);
    assert.equal(await one(s, 'SELECT email FROM users WHERE id = 2'), 'bob@x.io');
    await s.revert();
    assert.equal(await one(s, 'SELECT email FROM users WHERE id = 2'), null, 'revert discards unsaved edits');
  });

  it('undo after save uses inverse statements', async () => {
    const e = await s.updateCell('users', [3], 'score', 42);
    await s.save();
    await s.undo(e);
    assert.equal(await one(s, 'SELECT score FROM users WHERE id = 3'), null);
    await s.redo(e);
    assert.equal(await one(s, 'SELECT score FROM users WHERE id = 3'), 42);
    await s.save();
    const sqlEdit = await s.runSqlEdit('DELETE FROM big');
    await s.save();
    await assert.rejects(s.undo(sqlEdit), /can't be undone after the database was saved/);
  });

  it('changing the integer primary key keeps undo working', async () => {
    const e = await s.updateCell('users', [5], 'id', 50000);
    await s.save();
    await s.undo(e);
    assert.equal(await one(s, 'SELECT name FROM users WHERE id = 5'), 'user2');
    assert.equal(await one(s, 'SELECT count(*) FROM users WHERE id = 50000'), 0);
  });

  it('deletes rows and restores them exactly (rowid, blob) on undo after save', async () => {
    const before = (await s.engine.query('SELECT rowid, * FROM users WHERE id IN (1, 2)')).rows;
    const e = await s.deleteRows('users', [[1], [2]]);
    assert.equal(await one(s, 'SELECT count(*) FROM users WHERE id IN (1, 2)'), 0);
    await s.save();
    await s.undo(e);
    assert.deepEqual((await s.engine.query('SELECT rowid, * FROM users WHERE id IN (1, 2)')).rows, before);
  });

  it('edits WITHOUT ROWID tables by composite key, and tables with odd names', async () => {
    const e = await s.updateCell('pairs', ['x', 2], 'v', 'TWO');
    assert.equal(await one(s, "SELECT v FROM pairs WHERE a = 'x' AND b = 2"), 'TWO');
    await s.undo(e);
    assert.equal(await one(s, "SELECT v FROM pairs WHERE a = 'x' AND b = 2"), 'two');
    const odd = await s.updateCell('odd "name"', [1], 'val', 10);
    assert.equal(await one(s, 'SELECT val FROM "odd ""name""" WHERE _rowid_ = 1'), 10);
    await s.undo(odd);
  });

  it('inserts a row; undo removes it and redo recreates the same rowid', async () => {
    const n = await one(s, 'SELECT count(*) FROM posts');
    const e = await s.insertRow('posts');
    const id = await one(s, 'SELECT max(id) FROM posts');
    await s.undo(e);
    assert.equal(await one(s, 'SELECT count(*) FROM posts'), n);
    await s.redo(e);
    assert.equal(await one(s, 'SELECT max(id) FROM posts'), id);
  });

  it('a failing edit leaves nothing applied', async () => {
    await assert.rejects(s.runSqlEdit("UPDATE users SET name = 'zzz' WHERE id = 3; INSERT INTO nope VALUES (1)"), /no such table/);
    assert.notEqual(await one(s, 'SELECT name FROM users WHERE id = 3'), 'zzz');
    await assert.rejects(s.updateCell('users', [3], 'name', null), /NOT NULL/);
  });

  it('journals unsaved statements for hot-exit backup and restores them', async () => {
    await s.save();
    await s.updateCell('users', [4], 'name', 'journaled');
    const journal = [...s.dirtyJournal];
    await s.revert();
    const fresh = await openSession(file);
    await fresh.restore(journal);
    assert.equal(await one(fresh, 'SELECT name FROM users WHERE id = 4'), 'journaled');
    await fresh.revert();
    fresh.close();
  });

  it('save as writes a copy with the committed data', async () => {
    await s.updateCell('users', [4], 'name', 'copied');
    const dest = file.replace(/test\.db$/, 'copy.db');
    await s.saveAs(dest);
    assert.deepEqual(await committed(dest, 'SELECT name FROM users WHERE id = 4'), [['copied']]);
    fs.rmSync(dest);
  });
});
