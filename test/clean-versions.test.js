import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { findOld } from '../scripts/clean-versions.js';

function version(id, day) {
  return { id, createTime: `2026-12-${day}T00:00:00Z` };
}

let versions = [version('v1', '01'), version('v4', '04'), version('v2', '02'), version('v5', '05'), version('v3', '03')];
let ids = found => found.map(({ id }) => id);

describe('findOld', () => {
  it('keeps the three newest, whatever order they come in', () => {
    assert.deepEqual(ids(findOld(versions, { v5: 1 })), ['v2', 'v1']);
  });

  it('keeps one with traffic, even when it\'s old', () => {
    assert.deepEqual(ids(findOld(versions, { v1: 1 })), ['v2']);
    assert.deepEqual(ids(findOld(versions, { v1: 0.5, v2: 0.5 })), []);
  });

  it('finds nothing with only a few versions', () => {
    assert.deepEqual(findOld(versions.slice(0, 3), { v4: 1 }), []);
  });
});
