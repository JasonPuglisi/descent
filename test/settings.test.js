import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { fromAnotherSite, readSettings } from '../lib/settings.js';

describe('readSettings', () => {
  it('keeps valid settings and leaves the rest out', () => {
    assert.deepEqual(readSettings({
      units: 'metric', blur: 'maybe', hueRooms: 'a,b', shuffle: 'true', hueAccessToken: 'secret', background: ''
    }), { units: 'metric', hueRooms: 'a,b', shuffle: 'true' });
  });

  it('passes on an empty value, which clears a setting that takes any text', () => {
    assert.deepEqual(readSettings({ latitude: '', hueRooms: '' }), { latitude: '', hueRooms: '' });
  });

  it('ignores repeated fields and values that will not fit in a cookie', () => {
    assert.deepEqual(readSettings({ units: ['metric', 'imperial'], defaultBackground: 'é'.repeat(1000), lastUser: '\ud800' }), {});
  });
});

describe('fromAnotherSite', () => {
  let host = 'descent.live';

  it('allows our own pages, forms and things that are not browsers', () => {
    assert.equal(fromAnotherSite({ host }), false);
    assert.equal(fromAnotherSite({ host, fetchSite: 'same-origin' }), false);
    assert.equal(fromAnotherSite({ host, fetchSite: 'none' }), false);
    assert.equal(fromAnotherSite({ host, origin: 'https://descent.live' }), false);
  });

  it('allows our own pages behind a proxy that changes the host', () => {
    assert.equal(fromAnotherSite({ host: '127.0.0.1:3000', origin: 'https://descent.live', requestedWith: 'fetch' }), false);
  });

  it('refuses other sites, with or without fetch metadata', () => {
    assert.equal(fromAnotherSite({ host, fetchSite: 'cross-site' }), true);
    assert.equal(fromAnotherSite({ host, fetchSite: 'same-site', origin: 'https://descent.live' }), true);
    assert.equal(fromAnotherSite({ host, origin: 'https://example.com' }), true);
    assert.equal(fromAnotherSite({ host, origin: 'null' }), true);
  });
});
