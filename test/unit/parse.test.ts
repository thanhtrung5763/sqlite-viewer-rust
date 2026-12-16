import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseInput } from '../../src/webview/parse';

describe('parseInput (type affinity)', () => {
  it('INTEGER columns get integers, keeping huge ones exact', () => {
    assert.equal(parseInput('42', 'INTEGER', null), 42);
    assert.deepEqual(parseInput('9007199254740993', 'BIGINT', null), { $int: '9007199254740993' });
    assert.equal(parseInput('1.5', 'INT', null), 1.5);
    assert.equal(parseInput('abc', 'INTEGER', null), 'abc');
  });
  it('TEXT columns keep numeric-looking text as text', () => {
    assert.equal(parseInput('007', 'TEXT', null), '007');
    assert.equal(parseInput('  spaced ', 'VARCHAR(20)', null), '  spaced ');
  });
  it('REAL/NUMERIC and untyped columns convert numbers', () => {
    assert.equal(parseInput('3.14', 'REAL', null), 3.14);
    assert.equal(parseInput('1e3', 'NUMERIC', null), 1000);
    assert.equal(parseInput('12', '', null), 12);
    assert.equal(parseInput('hello', '', null), 'hello');
  });
  it('blob cells are edited as hex', () => {
    assert.deepEqual(parseInput('CAFE', 'BLOB', new Uint8Array([1])), { $blob: 'cafe' });
    assert.equal(parseInput('not hex', 'BLOB', new Uint8Array([1])), 'not hex');
  });
});
