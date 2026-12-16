import * as assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { parseCreateTable } from '../../src/core/ddl';
import type { DbSession } from '../../src/core/session';
import { makeDb, openSession } from './helpers';

const SCHEMA = `
  CREATE TABLE authors (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL COLLATE NOCASE);
  CREATE TABLE books (
    id INTEGER PRIMARY KEY,
    "title, with comma" TEXT NOT NULL CHECK (length("title, with comma") > 0), -- a comment, with comma
    author_id INTEGER REFERENCES authors(id),
    price REAL DEFAULT (0.0),
    total REAL GENERATED ALWAYS AS (price * 2) VIRTUAL,
    UNIQUE (author_id, "title, with comma")
  );
  CREATE INDEX books_price ON books(price);
  CREATE TRIGGER books_trg AFTER UPDATE ON books BEGIN SELECT 1; END;
  CREATE VIEW cheap AS SELECT * FROM books WHERE price < 10;
  INSERT INTO authors (name) VALUES ('Le Guin'), ('Pratchett');
  INSERT INTO books (id, "title, with comma", author_id, price) VALUES (1, 'Earthsea', 1, 5), (2, 'Mort', 2, 12);
`;
const q = async (s: DbSession, sql: string) => (await s.engine.query(sql)).rows;
const tableSql = async (s: DbSession, t: string) => String((await q(s, `SELECT sql FROM sqlite_schema WHERE name = '${t}'`))[0][0]);

describe('schema editing', () => {
  let s: DbSession;
  before(async () => { s = await openSession(await makeDb(SCHEMA)); });
  after(() => s.close());

  it('parses column definitions and table constraints, respecting quotes and comments', async () => {
    const p = parseCreateTable(await tableSql(s, 'books'));
    assert.deepEqual(p.columns.map((c) => c.name), ['id', 'title, with comma', 'author_id', 'price', 'total']);
    assert.match(p.columns[1].def, /^TEXT NOT NULL CHECK \(length\("title, with comma"\) > 0\)/);
    assert.equal(p.constraints.length, 1);
    assert.match(p.constraints[0], /^UNIQUE/);
  });

  it('changes a column type via rebuild, keeping data, constraints, indexes, triggers and views', async () => {
    const e = await s.editColumn('books', 'price', 'price', 'NUMERIC NOT NULL DEFAULT 1');
    const sql = await tableSql(s, 'books');
    assert.match(sql, /"price" NUMERIC NOT NULL DEFAULT 1/);
    assert.match(sql, /CHECK \(length/);
    assert.match(sql, /UNIQUE \(author_id/);
    assert.match(sql, /GENERATED ALWAYS AS \(price \* 2\)/);
    assert.deepEqual(await q(s, 'SELECT id, price, total FROM books ORDER BY id'), [[1, 5, 10], [2, 12, 24]]);
    assert.deepEqual((await q(s, "SELECT name FROM sqlite_schema WHERE tbl_name = 'books' AND type IN ('index','trigger') AND name NOT LIKE 'sqlite%' ORDER BY name")).map((r) => r[0]),
      ['books_price', 'books_trg']);
    assert.deepEqual(await q(s, 'SELECT count(*) FROM cheap'), [[1]], 'view still works');
    assert.deepEqual(await q(s, 'PRAGMA integrity_check'), [['ok']]);
    await s.undo(e);
    assert.match(await tableSql(s, 'books'), /price REAL DEFAULT \(0\.0\)/, 'undo restores the old definition');
  });

  it('renames and redefines in one edit; indexes follow the rename', async () => {
    await s.editColumn('books', 'price', 'cost', 'REAL');
    assert.deepEqual(await q(s, 'SELECT cost FROM books ORDER BY id'), [[5], [12]]);
    assert.match(String((await q(s, "SELECT sql FROM sqlite_schema WHERE name = 'books_price'"))[0][0]), /cost/);
    await s.revert();
  });

  it('adds columns with ALTER when possible and by rebuild when not', async () => {
    await s.addColumn('books', 'isbn', 'TEXT');
    await s.addColumn('books', 'stock', 'INTEGER NOT NULL DEFAULT 0');
    assert.deepEqual((await q(s, 'PRAGMA table_info(books)')).map((r) => r[1]).slice(-2), ['isbn', 'stock']);
    await assert.rejects(s.addColumn('books', 'sku', 'TEXT NOT NULL'), /existing rows.*DEFAULT/i);
    await s.createTable('empty_t', 'a TEXT');
    await s.addColumn('empty_t', 'id', 'INTEGER PRIMARY KEY'); // ALTER can't add a PK: rebuild
    await s.addColumn('empty_t', 'sku', 'TEXT NOT NULL');
    assert.deepEqual((await q(s, 'PRAGMA table_info(empty_t)')).map((r) => [r[1], r[5]]), [['a', 0], ['id', 1], ['sku', 0]]);
    await s.revert();
  });

  it('refuses a drop that would break the table, and leaves nothing applied', async () => {
    await assert.rejects(s.dropColumn('books', 'price'));
    assert.ok((await q(s, 'PRAGMA table_info(books)')).some((r) => r[1] === 'price'));
    await assert.rejects(s.dropColumn('books', 'author_id'), /table constraint/);
  });

  it('drops an indexed column by rebuild', async () => {
    await s.createTable('t2', 'a INTEGER PRIMARY KEY, b TEXT, c TEXT');
    await s.runSqlEdit("CREATE INDEX t2_b ON t2(b); INSERT INTO t2 VALUES (1, 'x', 'y')");
    await s.dropColumn('t2', 'b');
    assert.deepEqual(await q(s, 'SELECT * FROM t2'), [[1, 'y']]);
    assert.deepEqual(await q(s, "SELECT count(*) FROM sqlite_schema WHERE name = 't2_b'"), [[0]]);
  });

  it('rejects a change that breaks foreign keys', async () => {
    await assert.rejects(s.editColumn('authors', 'id', 'id', 'INTEGER'), /foreign key|mismatch/i);
    assert.match(await tableSql(s, 'authors'), /AUTOINCREMENT/, 'rolled back');
  });

  it('creates, renames and drops tables with undo', async () => {
    const c = await s.createTable('notes', 'id INTEGER PRIMARY KEY, body TEXT');
    const r = await s.renameTable('notes', 'memos');
    assert.ok((await s.schema()).some((t) => t.name === 'memos'));
    await s.undo(r);
    await s.undo(c);
    assert.ok(!(await s.schema()).some((t) => t.name === 'notes' || t.name === 'memos'));
    const d = await s.dropTable('books');
    await s.undo(d);
    assert.deepEqual(await q(s, 'SELECT count(*) FROM books'), [[2]]);
  });
});
