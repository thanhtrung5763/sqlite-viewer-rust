import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { decodeBatch } from '../../src/shared/columnar';
import type { DbSession } from '../../src/core/session';
import { ENGINE, FIXTURE, makeDb, openSession } from './helpers';

describe('query runner and export', () => {
  let file: string;
  let s: DbSession;
  before(async () => { file = await makeDb(FIXTURE); s = await openSession(file); });
  after(() => s.close());

  it('returns rows for read-only queries, capped with a truncation flag', async () => {
    const r = await s.runQuery('SELECT id, name FROM users ORDER BY id;', 100);
    assert.equal(r.kind, 'rows');
    if (r.kind !== 'rows') return;
    assert.equal(r.truncated, true);
    assert.equal(decodeBatch(r.batch).rows.length, 100);
    const small = await s.runQuery("WITH x AS (SELECT 1 AS a) SELECT * FROM x", 100);
    assert.ok(small.kind === 'rows' && !small.truncated);
  });

  it('runs EXPLAIN QUERY PLAN and PRAGMA as queries', async () => {
    const r = await s.runQuery('EXPLAIN QUERY PLAN SELECT * FROM users WHERE id = 5', 100);
    assert.ok(r.kind === 'rows' && decodeBatch(r.batch).columns.some((c) => c.name === 'detail'));
    const p = await s.runQuery('PRAGMA table_info(users)', 100);
    assert.ok(p.kind === 'rows' && decodeBatch(p.batch).rows.length === 5);
  });

  it('turns writes and scripts into undoable edits and counts changes', async () => {
    const r = await s.runQuery("UPDATE users SET score = 1 WHERE id <= 10", 100);
    assert.ok(r.kind === 'edit' && r.changes === 10);
    const script = await s.runQuery('CREATE TABLE t2(x); INSERT INTO t2 VALUES (1), (2);', 100);
    assert.ok(script.kind === 'edit');
    assert.ok((await s.schema()).some((t) => t.name === 't2'), 'schema cache refreshed');
    if (script.kind === 'edit') await s.undo(script.edit);
    if (r.kind === 'edit') await s.undo(r.edit);
    assert.ok(!(await s.schema()).some((t) => t.name === 't2'));
    assert.equal((await s.engine.query('SELECT score FROM users WHERE id = 1')).rows[0][0], 9.5);
  });

  it('reports SQL errors', async () => {
    await assert.rejects(s.runQuery('SELEC 1', 10), /syntax error/);
  });

  it('can interrupt a long-running query', { skip: ENGINE === 'wasm' && 'sql.js runs synchronously' }, async () => {
    const slow = s.runQuery('WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c) SELECT count(*) FROM c', 10);
    setTimeout(() => s.interrupt(), 100);
    await assert.rejects(slow, /interrupt/i);
    assert.equal((await s.runQuery('SELECT 1', 10)).kind, 'rows', 'connection still usable');
  });

  it('exports a filtered, sorted table as csv, json and sql', async () => {
    const dir = path.dirname(file);
    const target = { table: 'users', filter: 'user19', sort: { column: 'score', dir: 'desc' as const } };
    assert.equal(await s.export(target, path.join(dir, 'u.csv'), 'csv'), 111);
    const csv = fs.readFileSync(path.join(dir, 'u.csv'), 'utf8').split('\n');
    assert.equal(csv[0], 'id,name,email,score,avatar');
    assert.match(csv[1], /^\d+,user1999,/);
    await s.export({ table: 'users', filter: '100%' }, path.join(dir, 'u.json'), 'json');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'u.json'), 'utf8')), [{ id: 3, name: '100% "Cat"', email: 'c_t@x.io', score: null, avatar: null }]);
    await s.export({ table: 'users', filter: 'Ada' }, path.join(dir, 'u.sql'), 'sql');
    const sql = fs.readFileSync(path.join(dir, 'u.sql'), 'utf8');
    assert.match(sql, /INSERT INTO "users" \("id","name","email","score","avatar"\) VALUES \(1,'Ada','ada@x\.io',9\.5,X'cafe'\);/);
  });

  it('exports a query result, and the SQL dump round-trips', async () => {
    const dir = path.dirname(file);
    const out = path.join(dir, 'q.sql');
    await s.export({ sql: "SELECT * FROM pairs" }, out, 'sql');
    await s.runQuery("CREATE TABLE query_result (a, b, v)", 10);
    await s.engine.exec(fs.readFileSync(out, 'utf8').replace(/BEGIN TRANSACTION;|COMMIT;/g, ''));
    assert.equal((await s.engine.query('SELECT count(*) FROM query_result')).rows[0][0], 3);
    await assert.rejects(s.export({ sql: 'DELETE FROM users' }, out, 'csv'), /read-only/);
    await s.revert();
  });
});
