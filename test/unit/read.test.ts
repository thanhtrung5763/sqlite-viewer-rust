import * as assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { decodeBatch } from '../../src/shared/columnar';
import type { DbSession } from '../../src/core/session';
import { FIXTURE, makeDb, openSession } from './helpers';

describe('read path', () => {
  let s: DbSession;
  before(async () => { s = await openSession(await makeDb(FIXTURE)); });
  after(() => s.close());

  it('reads tables, views, keys and foreign keys', async () => {
    const tables = await s.schema();
    const by = Object.fromEntries(tables.map((t) => [t.name, t]));
    assert.deepEqual(tables.filter((t) => t.type === 'view').map((t) => t.name), ['top_users']);
    assert.equal(by.users.rowidAlias, 'rowid');
    assert.deepEqual(by.users.pk, ['id']);
    assert.equal(by.pairs.rowidAlias, null, 'WITHOUT ROWID has no rowid');
    assert.deepEqual(by.pairs.pk, ['a', 'b']);
    assert.equal(by['odd "name"'].rowidAlias, '_rowid_', 'real column named rowid shadows the alias');
    assert.deepEqual(by.posts.foreignKeys, [{ from: ['user_id'], table: 'users', to: ['id'] }]);
  });

  it('counts with and without a filter, escaping LIKE wildcards', async () => {
    assert.equal(await s.count('users'), 2003);
    assert.equal(await s.count('users', '100%'), 1, '% is literal');
    assert.equal(await s.count('users', 'c_t'), 1, '_ is literal');
    assert.equal(await s.count('users', 'user19'), 111); // user19, user190-199, user1900-1999
  });

  it('keyset paging returns the same rows as OFFSET paging', async () => {
    const p1 = decodeBatch(await s.page('users', { limit: 500, offset: 0 }));
    const lastKey = p1.rows[499][0] as number;
    const viaOffset = decodeBatch(await s.page('users', { limit: 500, offset: 500 }));
    const viaKeyset = decodeBatch(await s.page('users', { limit: 500, offset: 500, after: [lastKey] }));
    assert.deepEqual(viaKeyset.rows, viaOffset.rows);
    assert.equal(viaOffset.columns[0].name, '__rowid__');
  });

  it('keyset paging works with a composite primary key', async () => {
    const all = decodeBatch(await s.page('pairs', { limit: 10 })).rows;
    const rest = decodeBatch(await s.page('pairs', { limit: 10, after: ['x', 1] })).rows;
    assert.deepEqual(rest, all.slice(1));
  });

  it('sorts, and pages through tables with odd names', async () => {
    const top = decodeBatch(await s.page('users', { limit: 2, sort: { column: 'score', dir: 'desc' } }));
    assert.equal(top.rows[0][2], 'user2000');
    const odd = decodeBatch(await s.page('odd "name"', { limit: 10 }));
    assert.deepEqual(odd.rows.map((r) => r[1]), ['r1', 'r2']);
  });

  it('keeps integers beyond 2^53 exact and decodes blobs', async () => {
    const big = decodeBatch(await s.page('big', { limit: 10 }));
    assert.equal(big.rows[0][1], 9007199254740993n);
    assert.equal(big.rows[1][1], -5);
    const u = decodeBatch(await s.page('users', { limit: 1 }));
    assert.deepEqual(u.rows[0][5], new Uint8Array([0xca, 0xfe]));
  });

  it('pages a view (no key)', async () => {
    assert.equal(await s.count('top_users'), 67);
    const v = decodeBatch(await s.page('top_users', { limit: 5 }));
    assert.deepEqual(v.columns.map((c) => c.name), ['name', 'score']);
  });
});
