import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { languageFor } from '../../src/host/handlers';

describe('languageFor', () => {
  it('uses the declared column type first', () => {
    assert.equal(languageFor('TEXT MARKDOWN', 'plain'), 'markdown');
    assert.equal(languageFor('JSON', 'x'), 'json');
  });
  it('detects content', () => {
    assert.equal(languageFor('TEXT', '{"a": 1}'), 'json');
    assert.equal(languageFor('TEXT', '{not json}'), 'plaintext');
    assert.equal(languageFor('TEXT', '# Title\nbody'), 'markdown');
    assert.equal(languageFor('TEXT', '<?xml version="1.0"?><a/>'), 'xml');
    assert.equal(languageFor('', 'hello'), 'plaintext');
  });
});
