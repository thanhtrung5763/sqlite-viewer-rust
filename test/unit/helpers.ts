import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Engine } from '../../src/core/engine';
import { DbSession } from '../../src/core/session';

export const DIST = path.resolve(__dirname, '../dist');

/** Creates a fresh database file from SQL and returns its path. */
export async function makeDb(sql: string): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-studio-test-'));
  const file = path.join(dir, 'test.db');
  const e = Engine.open(file, { create: true, distDir: DIST });
  await e.exec(sql);
  e.close();
  return file;
}

export function openSession(file: string) {
  return DbSession.open(file, { distDir: DIST });
}

export const FIXTURE = `
  CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT, score REAL, avatar BLOB);
  INSERT INTO users (name, email, score, avatar) VALUES
    ('Ada', 'ada@x.io', 9.5, x'cafe'), ('Bob', NULL, 7, NULL), ('100% "Cat"', 'c_t@x.io', NULL, NULL);
  WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
    INSERT INTO users (name, email, score) SELECT 'user' || i, 'u' || i || '@x.io', i * 1.5 FROM n;
  CREATE TABLE "odd ""name""" (rowid TEXT, val INTEGER);
  INSERT INTO "odd ""name""" VALUES ('r1', 1), ('r2', 2);
  CREATE TABLE pairs (a TEXT, b INTEGER, v TEXT, PRIMARY KEY (a, b)) WITHOUT ROWID;
  INSERT INTO pairs VALUES ('x', 1, 'one'), ('x', 2, 'two'), ('y', 1, 'three');
  CREATE TABLE big (n INTEGER);
  INSERT INTO big VALUES (9007199254740993), (-5);
  CREATE VIEW top_users AS SELECT name, score FROM users WHERE score > 2900;
  CREATE TABLE posts (id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id), title TEXT);
`;
