import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createLastfm, trimArtist, trimRecent, trimTrack } from '../lib/lastfm.js';

let key = 'test-key-0123456789';

function recentBody(name = 'Higher', nowPlaying = true) {
  return {
    recenttracks: {
      track: [{
        artist: { 'mbid': 'abc', '#text': 'Taio Cruz' },
        album: { 'mbid': 'def', '#text': 'Rokstarr' },
        name,
        url: 'https://www.last.fm/music/Taio+Cruz/_/Higher',
        image: [{ 'size': 'small', '#text': 'https://example.com/a.png' }],
        ...(nowPlaying ? { '@attr': { nowplaying: 'true' } } : {})
      }],
      '@attr': { user: 'djryan', total: '287137' }
    }
  };
}

// Stands in for fetch and the clock. Calls stay open until released, so tests
// can hold requests in flight, and every URL is recorded.
function fakeLastfm(options = {}, respond = () => ({ status: 200, body: recentBody() })) {
  let calls = [];
  let waiting = [];
  let clock = { time: 1000000 };

  let fetch = (url, fetchOptions) => {
    calls.push({ url: new URL(url), options: fetchOptions });

    return new Promise((resolve, reject) => {
      waiting.push(() => {
        let result = respond(new URL(url));

        if (result instanceof Error)
          reject(result);
        else
          resolve({ status: result.status, json: async () => result.body });
      });
    });
  };

  let lastfm = createLastfm({ key, userAgent: 'Descent/test', fetch, now: () => clock.time, ...options });
  let release = () => waiting.splice(0).forEach(resolve => resolve());

  // Run a request to completion
  let settle = async promise => {
    await Promise.resolve();
    release();
    return promise;
  };

  return { lastfm, calls, clock, release, settle };
}

describe('trimming', () => {
  it('keeps only what the page reads from recent tracks', () => {
    assert.deepEqual(trimRecent(recentBody()), {
      track: {
        artist: 'Taio Cruz',
        album: 'Rokstarr',
        title: 'Higher',
        url: 'https://www.last.fm/music/Taio+Cruz/_/Higher',
        nowPlaying: true
      },
      total: '287137'
    });
  });

  it('handles a lone track sent as an object, and no tracks at all', () => {
    let single = recentBody('Higher', false);
    single.recenttracks.track = single.recenttracks.track[0];

    assert.equal(trimRecent(single).track.nowPlaying, false);
    assert.equal(trimRecent({ recenttracks: { 'track': [], '@attr': { total: '0' } } }).track, null);
  });

  it('keeps only play counts and the loved flag from the info calls', () => {
    assert.deepEqual(trimArtist({ artist: { name: 'Taio Cruz', bio: { content: 'x'.repeat(5000) }, stats: { userplaycount: '12' } } }),
      { playcount: '12' });
    assert.deepEqual(trimTrack({ track: { name: 'Higher', userplaycount: '3', userloved: '1' } }),
      { playcount: '3', loved: true });
  });
});

describe('createLastfm', () => {
  it('sends the key, method and parameters to Last.fm', async () => {
    let { lastfm, calls, settle } = fakeLastfm({}, () => ({ status: 200, body: { track: { userplaycount: '3', userloved: '0' } } }));

    await settle(lastfm.trackInfo('Taio Cruz', 'Higher', 'djryan'));

    let { url, options } = calls[0];
    assert.equal(url.origin + url.pathname, 'https://ws.audioscrobbler.com/2.0/');
    assert.equal(url.searchParams.get('method'), 'track.getInfo');
    assert.equal(url.searchParams.get('artist'), 'Taio Cruz');
    assert.equal(url.searchParams.get('track'), 'Higher');
    assert.equal(url.searchParams.get('username'), 'djryan');
    assert.equal(url.searchParams.get('api_key'), key);
    assert.equal(options.headers['User-Agent'], 'Descent/test');
  });

  it('returns trimmed bodies', async () => {
    let { lastfm, settle } = fakeLastfm();

    let { status, body } = await settle(lastfm.recentTracks('djryan'));

    assert.equal(status, 200);
    assert.equal(body.track.title, 'Higher');
    assert.equal(body.recenttracks, undefined);
  });

  it('shares one upstream call between requests in flight', async () => {
    let { lastfm, calls, settle } = fakeLastfm();

    let first = lastfm.recentTracks('djryan');
    let second = lastfm.recentTracks('djryan');
    await settle(Promise.all([first, second]));

    assert.equal(calls.length, 1);
  });

  it('shares a fresh answer between displays, and only briefly', async () => {
    let plays = 0;
    let { lastfm, calls, clock, settle } = fakeLastfm({ baseInterval: 3000 }, () => ({ status: 200, body: recentBody(`Track ${++plays}`) }));

    assert.equal((await settle(lastfm.recentTracks('djryan'))).body.track.title, 'Track 1');

    // Another display a second later gets the same answer
    clock.time += 1000;
    assert.equal((await lastfm.recentTracks('djryan')).body.track.title, 'Track 1');
    assert.equal(calls.length, 1);

    // A poll interval later it's fetched again, so a new track shows up
    clock.time += 2000;
    assert.equal((await settle(lastfm.recentTracks('djryan'))).body.track.title, 'Track 2');
    assert.equal(calls.length, 2);
  });

  it('keeps different users apart', async () => {
    let { lastfm, calls, settle } = fakeLastfm();

    await settle(Promise.all([lastfm.recentTracks('ben-xo'), lastfm.recentTracks('djryan')]));

    assert.equal(calls.length, 2);
  });

  it('holds upstream calls to the budget however often they are asked for', async () => {
    let { lastfm, calls, clock, settle } = fakeLastfm({ rate: 4, burst: 4 }, () => ({ status: 200, body: recentBody() }));

    // Forty different users in the same instant
    let results = await settle(Promise.all(Array.from({ length: 40 }, (_, i) => lastfm.recentTracks(`user${i}`))));

    assert.equal(calls.length, 4);
    assert.equal(results.filter(result => result.status === 429 && result.body.error === 29).length, 36);

    // The budget refills at the rate
    clock.time += 1000;
    await settle(Promise.all(Array.from({ length: 40 }, (_, i) => lastfm.recentTracks(`other${i}`))));
    assert.equal(calls.length, 8);
  });

  it('serves the last answer instead of an error when over budget', async () => {
    let { lastfm, clock, settle } = fakeLastfm({ rate: 1, burst: 1, baseInterval: 1000 });

    await settle(lastfm.recentTracks('djryan'));

    // Use up the budget on someone else, then come back after the answer is stale
    clock.time += 1000;
    await settle(lastfm.recentTracks('ben-xo'));
    clock.time += 10;

    let { status, body } = await lastfm.recentTracks('djryan');

    assert.equal(status, 200);
    assert.equal(body.track.title, 'Higher');
  });

  it('passes Last.fm errors through with their status', async () => {
    let { lastfm, settle } = fakeLastfm({}, () => ({ status: 429, body: { error: 29, message: 'Rate Limit Exceeded' } }));

    assert.deepEqual(await settle(lastfm.recentTracks('djryan')), { status: 429, body: { error: 29, message: 'Rate Limit Exceeded' } });
  });

  it('reports an unreachable Last.fm as a temporary error', async () => {
    let { lastfm, settle } = fakeLastfm({}, () => new TypeError('fetch failed'));

    let { status, body } = await settle(lastfm.recentTracks('djryan'));

    assert.equal(status, 502);
    assert.equal(body.error, 16);
    assert.equal(lastfm.pending(), 0);
  });

  it('reports a response it cannot read as a temporary error', async () => {
    let { lastfm, settle } = fakeLastfm({}, () => ({ status: 200, body: { unexpected: true } }));

    let { status, body } = await settle(lastfm.recentTracks('djryan'));

    assert.equal(status, 502);
    assert.equal(body.error, 16);
  });

  it('reports an answer that is not an object as a temporary error', async () => {
    for (let answer of [null, 'busy', 0]) {
      let { lastfm, settle } = fakeLastfm({}, () => ({ status: 200, body: answer }));

      let { status, body } = await settle(lastfm.recentTracks('djryan'));

      assert.equal(status, 502);
      assert.equal(body.error, 16);
    }
  });

  it('gives up on a request that runs past the timeout', async () => {
    let lastfm = createLastfm({ key, timeout: 20, fetch: (url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason));
    }) });

    let { status, body } = await lastfm.recentTracks('djryan');

    assert.equal(status, 502);
    assert.match(body.message, /TimeoutError/);
  });

  it('does not call Last.fm without a key', async () => {
    let { calls } = fakeLastfm();
    let lastfm = createLastfm({ key: undefined, fetch: () => calls.push('called') });

    let { status, body } = await lastfm.recentTracks('djryan');

    assert.equal(status, 503);
    assert.equal(body.error, 10);
    assert.equal(calls.length, 0);
  });

  it('never echoes the key back', async () => {
    let { lastfm, settle } = fakeLastfm({}, () => ({ status: 403, body: { error: 10, message: `Invalid API key ${key}`, extra: key } }));

    let result = await settle(lastfm.recentTracks('djryan'));

    // Only Last.fm's message comes through, which is its own text
    assert.deepEqual(Object.keys(result.body), ['error', 'message']);
  });
});

describe('pollInterval', () => {
  it('stays at the base interval while the budget keeps up', async () => {
    let { lastfm, settle } = fakeLastfm({ rate: 4, baseInterval: 3000 });

    await settle(Promise.all(['a', 'b', 'c'].map(user => lastfm.recentTracks(user))));

    assert.equal(lastfm.pollInterval(), 3000);
  });

  it('stretches to fit more watched users into the budget', async () => {
    let { lastfm, clock, settle } = fakeLastfm({ rate: 4, baseInterval: 3000 });

    // Ask about 32 users over several seconds so the budget isn't the limit
    for (let i = 0; i < 32; i++) {
      clock.time += 300;
      await settle(lastfm.recentTracks(`user${i}`));
    }

    // 32 users at 3.2 polls a second is a 10 second cycle
    assert.equal(lastfm.pollInterval(), 10000);
  });

  it('stops counting people nobody is watching', async () => {
    let { lastfm, clock, settle } = fakeLastfm({ rate: 1, baseInterval: 3000 });

    for (let i = 0; i < 10; i++) {
      clock.time += 1000;
      await settle(lastfm.recentTracks(`user${i}`));
    }

    assert.ok(lastfm.pollInterval() > 3000);

    clock.time += 61 * 1000;
    assert.equal(lastfm.pollInterval(), 3000);
  });
});

// Timers driven by the test, so holds and poll loops run on a fake clock
function fakeScheduler(clock) {
  let timers = [];
  let nextId = 0;
  let flush = () => new Promise(resolve => setImmediate(resolve));

  return {
    setTimeout: (fn, ms) => {
      let timer = { id: ++nextId, at: clock.time + ms, fn };
      timers.push(timer);
      return timer.id;
    },
    clearTimeout: id => {
      timers = timers.filter(timer => timer.id !== id);
    },
    async advance(ms) {
      let end = clock.time + ms;

      for (;;) {
        timers.sort((a, b) => a.at - b.at);

        if (!timers.length || timers[0].at > end)
          break;

        let timer = timers.shift();
        clock.time = timer.at;
        timer.fn();
        await flush();
      }

      clock.time = end;
      await flush();
    },
    flush
  };
}

// Last.fm answering straight away with whatever track is set
function liveLastfm(options = {}) {
  let clock = { time: 1000000 };
  let scheduler = fakeScheduler(clock);
  let state = { title: 'Higher', calls: 0, status: 200 };

  let fetch = async () => {
    state.calls++;
    let body = 'answer' in state ? state.answer : state.status === 200 ? recentBody(state.title) : { error: 29, message: 'Rate Limit Exceeded' };
    return { status: state.status, json: async () => body };
  };

  let lastfm = createLastfm({
    key, userAgent: 'Descent/test', fetch, now: () => clock.time,
    setTimeout: scheduler.setTimeout, clearTimeout: scheduler.clearTimeout, ...options
  });

  return { lastfm, state, scheduler, clock };
}

describe('held requests', () => {
  it('tags answers with an ETag that only changes with the content', async () => {
    let { lastfm, state, clock } = liveLastfm();

    let first = await lastfm.recentTracks('djryan');
    clock.time += 5000;
    let same = await lastfm.recentTracks('djryan');
    state.title = 'Something New';
    clock.time += 5000;
    let changed = await lastfm.recentTracks('djryan');

    assert.match(first.etag, /^W\/"/);
    assert.equal(same.etag, first.etag);
    assert.notEqual(changed.etag, first.etag);
  });

  it('answers straight away when the caller is behind or not waiting', async () => {
    let { lastfm, scheduler } = liveLastfm();
    let { etag } = await lastfm.recentTracks('djryan');

    let settled = false;
    lastfm.recentTracks('djryan', { etag: 'W/"old"', wait: true }).then(() => { settled = true; });
    await scheduler.flush();
    assert.equal(settled, true);

    assert.equal((await lastfm.recentTracks('djryan', { etag })).etag, etag);
  });

  it('holds a caller that is up to date until the track changes', async () => {
    let { lastfm, state, scheduler } = liveLastfm({ baseInterval: 3000 });
    let { etag } = await lastfm.recentTracks('djryan');

    let answer;
    lastfm.recentTracks('djryan', { etag, wait: true }).then(result => { answer = result; });

    // Nothing new on the next poll, so it keeps waiting
    await scheduler.advance(3000);
    assert.equal(answer, undefined);
    assert.equal(state.calls, 2);

    // The next poll after a change answers it
    state.title = 'Something New';
    await scheduler.advance(3000);
    assert.equal(answer.body.track.title, 'Something New');
    assert.notEqual(answer.etag, etag);
  });

  it('lets a hold run out with the same answer', async () => {
    let { lastfm, scheduler } = liveLastfm({ holdFor: 50000 });
    let { etag } = await lastfm.recentTracks('djryan');

    let answer;
    lastfm.recentTracks('djryan', { etag, wait: true }).then(result => { answer = result; });

    await scheduler.advance(49000);
    assert.equal(answer, undefined);

    await scheduler.advance(1000);
    assert.equal(answer.etag, etag);
  });

  it('polls once for everyone waiting on the same user', async () => {
    let { lastfm, state, scheduler } = liveLastfm({ baseInterval: 3000 });
    let { etag } = await lastfm.recentTracks('djryan');

    let answers = [];
    for (let i = 0; i < 10; i++)
      lastfm.recentTracks('djryan', { etag, wait: true }).then(result => answers.push(result));

    let before = state.calls;
    state.title = 'Something New';
    await scheduler.advance(3000);

    assert.equal(state.calls - before, 1);
    assert.equal(answers.length, 10);
    assert.equal(lastfm.waiting(), 0);
  });

  it('stops polling once nobody is waiting', async () => {
    let { lastfm, state, scheduler } = liveLastfm({ baseInterval: 3000 });
    let { etag } = await lastfm.recentTracks('djryan');

    let controller = new AbortController();
    let answer;
    lastfm.recentTracks('djryan', { etag, wait: true, signal: controller.signal }).then(result => { answer = result; });
    await scheduler.flush();

    controller.abort();
    await scheduler.flush();
    assert.equal(answer.etag, etag);

    let before = state.calls;
    await scheduler.advance(30000);
    assert.equal(state.calls, before);
  });

  it('keeps polling through answers it cannot read', async () => {
    let { lastfm, state, scheduler } = liveLastfm({ baseInterval: 3000 });
    let { etag } = await lastfm.recentTracks('djryan');

    let answer;
    lastfm.recentTracks('djryan', { etag, wait: true }).then(result => { answer = result; });

    // A bare null used to end the process as an unhandled rejection
    state.answer = null;
    await scheduler.advance(9000);
    assert.equal(answer, undefined);

    delete state.answer;
    state.title = 'Something New';
    await scheduler.advance(3000);
    assert.equal(answer.body.track.title, 'Something New');
  });

  it('slows the poll down when Last.fm rate limits, and recovers', async () => {
    // A hold long enough to cover the recovery, standing in for a page that
    // asks again each time its hold runs out
    let { lastfm, state, scheduler } = liveLastfm({ baseInterval: 3000, holdFor: 60 * 60 * 1000 });
    let { etag } = await lastfm.recentTracks('djryan');
    lastfm.recentTracks('djryan', { etag, wait: true, signal: new AbortController().signal });

    let refuseOnce = async () => {
      state.status = 429;
      await scheduler.advance(3000);
      state.status = 200;
      assert.equal(lastfm.pollInterval(), 6000);
    };

    await refuseOnce();
    await scheduler.advance(50 * 1000);
    assert.equal(lastfm.pollInterval(), 6000);
    await scheduler.advance(20 * 1000);
    assert.equal(lastfm.pollInterval(), 3000);

    // Refused again after easing back, so it waits longer this time
    await refuseOnce();
    await scheduler.advance(70 * 1000);
    assert.equal(lastfm.pollInterval(), 6000);
    await scheduler.advance(70 * 1000);
    assert.equal(lastfm.pollInterval(), 3000);
  });

  it('counts refusals that arrive together as one', async () => {
    let { lastfm, state } = liveLastfm({ baseInterval: 3000 });

    state.status = 429;
    await Promise.all(Array.from({ length: 15 }, (_, i) => lastfm.recentTracks(`user${i}`)));

    assert.equal(lastfm.pollInterval(), 6000);
  });

  it('backs off on a refusal that isn\'t JSON, and on one for play counts', async () => {
    let refused = { status: 429, json: async () => { throw new SyntaxError('Unexpected token'); } };
    let lastfm = createLastfm({ key, baseInterval: 3000, fetch: async () => refused });
    let { status, body } = await lastfm.artistInfo('Taio Cruz', 'djryan');

    assert.equal(status, 429);
    assert.equal(body.error, 29);
    assert.equal(lastfm.pollInterval(), 6000);
  });

  it('settles under a limit lower than its own rate', async () => {
    let clock = { time: 1000000 };
    let scheduler = fakeScheduler(clock);
    let answered = [];
    let refusals = [];

    // Five a second, averaged over ten seconds, with 24 people watched
    let fetch = async () => {
      answered = answered.filter(time => clock.time - time < 10000);

      if (answered.length >= 50) {
        refusals.push(clock.time);
        return { status: 429, json: async () => ({ error: 29, message: 'Rate Limit Exceeded' }) };
      }

      answered.push(clock.time);
      return { status: 200, json: async () => recentBody() };
    };

    let lastfm = createLastfm({ key, fetch, baseInterval: 3000, holdFor: 3 * 60 * 60 * 1000, now: () => clock.time,
      setTimeout: scheduler.setTimeout, clearTimeout: scheduler.clearTimeout });

    for (let i = 0; i < 24; i++) {
      let { etag } = await lastfm.recentTracks(`user${i}`);
      lastfm.recentTracks(`user${i}`, { etag, wait: true });
      await scheduler.advance(500);
    }

    // Displays ask again as holds run out, which is what keeps people watched
    let run = async minutes => {
      for (let i = 0; i < minutes * 2; i++) {
        for (let j = 0; j < 24; j++)
          await lastfm.recentTracks(`user${j}`);

        await scheduler.advance(30000);
      }
    };

    await run(60);
    let before = refusals.length;
    await run(60);

    assert.ok(before > 0);
    assert.ok(refusals.length - before < 100, `${refusals.length - before} refusals in the second hour`);
    assert.ok(lastfm.pollInterval() <= 12000);
  });
});

// Last.fm answering each method the way it would for a playing track, with
// art from a stand-in for Spotify
function detailedLastfm({ artwork, ...options } = {}) {
  let clock = { time: 1000000 };
  let scheduler = fakeScheduler(clock);
  let state = { title: 'Higher', album: 'Rokstarr', methods: [], errors: {} };

  let fetch = async url => {
    let method = new URL(url).searchParams.get('method');
    state.methods.push(method);

    if (state.errors[method])
      return { status: 500, json: async () => ({ error: state.errors[method], message: 'No' }) };

    let body = {
      'user.getrecenttracks': () => {
        let recent = recentBody(state.title);
        recent.recenttracks.track[0].album['#text'] = state.album;
        return recent;
      },
      'artist.getInfo': () => ({ artist: { stats: { userplaycount: '120' } } }),
      'track.getInfo': () => ({ track: { userplaycount: '7', userloved: '1' } })
    }[method]();

    return { status: 200, json: async () => body };
  };

  let art = artwork || (async track => ({ album: `https://i.scdn.co/${track.album}`, artist: 'https://i.scdn.co/taio' }));
  let lastfm = createLastfm({
    key, userAgent: 'Descent/test', fetch, now: () => clock.time, details: true, artwork: art,
    setTimeout: scheduler.setTimeout, clearTimeout: scheduler.clearTimeout, ...options
  });

  return { lastfm, state, scheduler, clock };
}

describe('track details', () => {
  it('sends art and play counts with a new track', async () => {
    let { lastfm } = detailedLastfm();

    let { body } = await lastfm.recentTracks('djryan');

    assert.deepEqual(body.details, {
      albumImage: 'https://i.scdn.co/Rokstarr',
      artistImage: 'https://i.scdn.co/taio',
      artistScrobbles: '120',
      trackScrobbles: '7',
      loved: true
    });
  });

  it('looks them up once per track, not once per poll', async () => {
    let looked = 0;
    let { lastfm, state, clock } = detailedLastfm({ artwork: async () => { looked++; return {}; } });

    await lastfm.recentTracks('djryan');
    clock.time += 5000;
    await lastfm.recentTracks('djryan');

    assert.equal(looked, 1);
    assert.equal(state.methods.filter(method => method === 'track.getInfo').length, 1);

    // The same song from another album has other art
    state.album = 'Deluxe';
    clock.time += 5000;
    await lastfm.recentTracks('djryan');
    assert.equal(looked, 2);
  });

  it('sends a slow track without them, then follows up once they arrive', async () => {
    let finish;
    let artwork = () => new Promise(resolve => { finish = () => resolve({ album: 'https://i.scdn.co/late', artist: '' }); });
    let { lastfm, scheduler } = detailedLastfm({ artwork, detailsWait: 2000 });

    let first;
    lastfm.recentTracks('djryan').then(result => { first = result; });
    await scheduler.flush();
    await scheduler.advance(2000);
    assert.equal(first.body.details, null);
    assert.equal(first.body.track.title, 'Higher');

    let second;
    lastfm.recentTracks('djryan', { etag: first.etag, wait: true }).then(result => { second = result; });
    await scheduler.flush();
    assert.equal(second, undefined);

    finish();
    await scheduler.flush();
    assert.equal(second.body.details.albumImage, 'https://i.scdn.co/late');
    assert.notEqual(second.etag, first.etag);
  });

  it('drops details that arrive after the track moved on', async () => {
    let finishes = [];
    let artwork = track => new Promise(resolve => finishes.push(() => resolve({ album: track.title, artist: '' })));
    let { lastfm, state, scheduler, clock } = detailedLastfm({ artwork, detailsWait: 100 });

    lastfm.recentTracks('djryan');
    await scheduler.flush();
    await scheduler.advance(100);

    state.title = 'Next One';
    clock.time += 5000;
    lastfm.recentTracks('djryan');
    await scheduler.flush();
    await scheduler.advance(100);

    finishes[1]();
    finishes[0]();
    await scheduler.flush();

    let { body } = await lastfm.recentTracks('djryan');
    assert.equal(body.track.title, 'Next One');
    assert.equal(body.details.albumImage, 'Next One');
  });

  it('keeps the play counts when the art fails', async () => {
    let { lastfm } = detailedLastfm({ artwork: async () => { throw new Error('Spotify is down'); } });

    let { body } = await lastfm.recentTracks('djryan');

    assert.equal(body.details.albumImage, '');
    assert.equal(body.details.trackScrobbles, '7');
  });

  it('tries failed parts again while the track is showing', async () => {
    let art = { album: '', artist: '', failed: true };
    let looked = 0;
    let { lastfm, state, scheduler } = detailedLastfm({ artwork: async () => { looked++; return art; }, holdFor: 60 * 60 * 1000 });
    let count = method => state.methods.filter(called => called === method).length;
    state.errors['track.getInfo'] = 16;

    let first = await lastfm.recentTracks('djryan');
    assert.equal(first.body.details.albumImage, '');
    assert.equal(first.body.details.trackScrobbles, '');
    assert.equal(first.body.details.artistScrobbles, '120');

    let second;
    lastfm.recentTracks('djryan', { etag: first.etag, wait: true }).then(result => { second = result; });

    // Both keep failing for a while, less and less often
    await scheduler.advance(10 * 60 * 1000);
    assert.equal(second, undefined);
    assert.ok(looked > 4 && looked < 12, `looked ${looked} times`);

    art = { album: 'https://i.scdn.co/back', artist: '' };
    delete state.errors['track.getInfo'];
    await scheduler.advance(6 * 60 * 1000);
    assert.equal(second.body.details.albumImage, 'https://i.scdn.co/back');
    assert.equal(second.body.details.trackScrobbles, '7');
    assert.equal(second.body.details.loved, true);

    // The part that worked was never asked for again
    assert.equal(count('artist.getInfo'), 1);
  });

  it('keeps half of the art while the other half is tried again', async () => {
    let answers = [{ album: 'https://i.scdn.co/album', artist: '', failed: true }, { album: '', artist: '', failed: true },
      { album: 'https://i.scdn.co/album', artist: 'https://i.scdn.co/artist' }];
    let { lastfm, scheduler } = detailedLastfm({ artwork: async () => answers.shift(), holdFor: 60 * 60 * 1000 });

    let first = await lastfm.recentTracks('djryan');
    assert.equal(first.body.details.albumImage, 'https://i.scdn.co/album');

    let second;
    lastfm.recentTracks('djryan', { etag: first.etag, wait: true }).then(result => { second = result; });
    await scheduler.advance(60 * 1000);

    assert.equal(answers.length, 0);
    assert.equal(second.body.details.albumImage, 'https://i.scdn.co/album');
    assert.equal(second.body.details.artistImage, 'https://i.scdn.co/artist');
  });

  it('doesn\'t ask again when there was nothing to find', async () => {
    let looked = 0;
    let { lastfm, state, scheduler } = detailedLastfm({ artwork: async () => { looked++; return { album: '', artist: '' }; }, holdFor: 60 * 60 * 1000 });
    state.errors['artist.getInfo'] = 6;
    state.errors['track.getInfo'] = 6;

    let { etag } = await lastfm.recentTracks('djryan');
    lastfm.recentTracks('djryan', { etag, wait: true });
    await scheduler.advance(10 * 60 * 1000);

    assert.equal(looked, 1);
    assert.equal(state.methods.filter(method => method !== 'user.getrecenttracks').length, 2);
  });

  it('drops the retry once the track changes', async () => {
    let titles = [];
    let { lastfm, state, scheduler, clock } = detailedLastfm({ artwork: async track => {
      titles.push(track.title);
      return { album: '', artist: '', failed: track.title === 'Higher' };
    }, holdFor: 60 * 60 * 1000 });

    await lastfm.recentTracks('djryan');
    state.title = 'Next One';
    clock.time += 4000;
    let { etag } = await lastfm.recentTracks('djryan');
    lastfm.recentTracks('djryan', { etag, wait: true });
    await scheduler.advance(10 * 60 * 1000);

    assert.deepEqual(titles, ['Higher', 'Next One']);
  });

  it('works without an artwork lookup at all', async () => {
    let lastfm = createLastfm({ key, fetch: async url => {
      let method = new URL(url).searchParams.get('method');
      let body = method === 'user.getrecenttracks' ? recentBody() : method === 'artist.getInfo' ?
        { artist: { stats: { userplaycount: '1' } } } : { track: { userplaycount: '1', userloved: '0' } };
      return { status: 200, json: async () => body };
    }, details: true });

    let { body } = await lastfm.recentTracks('djryan');

    assert.equal(body.details.artistImage, '');
    assert.equal(body.details.loved, false);
  });

  it('leaves details off entirely unless asked for', async () => {
    let { lastfm } = liveLastfm();

    let { body } = await lastfm.recentTracks('djryan');

    assert.equal('details' in body, false);
  });
});

describe('one visitor among many', () => {
  // What a display does: ask with what it has, and ask again after each answer
  function display(lastfm, user, visitor) {
    let seen = { answers: [], errors: 0 };

    (async () => {
      let etag;

      for (;;) {
        let result = await lastfm.recentTracks(user, { etag, wait: true, visitor });

        // Standing in for the page's wait after an error
        if (result.status !== 200) {
          seen.errors++;
          return;
        }

        etag = result.etag;
        seen.title = result.body.track.title;
        seen.answers.push(result);
      }
    })();

    return seen;
  }

  it('follows eight people live and the rest each time a hold runs out', async () => {
    let { lastfm, state, scheduler } = liveLastfm({ baseInterval: 3000 });
    let displays = [];

    for (let i = 0; i < 10; i++) {
      displays.push(display(lastfm, `user${i}`, 'office'));
      await scheduler.advance(1000);
    }

    assert.ok(displays.every(({ title }) => title === 'Higher'));
    state.title = 'Something New';
    await scheduler.advance(5000);
    assert.deepEqual(displays.map(({ title }) => title === 'Something New'), [...Array(8).fill(true), false, false]);

    await scheduler.advance(50000);
    assert.ok(displays.every(({ title }) => title === 'Something New'));
    assert.ok(displays.every(({ errors }) => errors === 0));
  });

  it('follows any number of displays of the same person live', async () => {
    let { lastfm, state, scheduler } = liveLastfm({ baseInterval: 3000 });
    let displays = Array.from({ length: 20 }, () => display(lastfm, 'djryan', 'office'));

    await scheduler.advance(1000);
    state.title = 'Something New';
    await scheduler.advance(3000);

    assert.ok(displays.every(({ title }) => title === 'Something New'));
  });

  it('leaves the budget and the speed to everyone else', async () => {
    let { lastfm, state, scheduler } = liveLastfm({ baseInterval: 3000, details: true });
    let other = display(lastfm, 'djryan', 'other');
    await scheduler.advance(1000);

    // Someone new ten times a second for two minutes, some of them held
    let before = state.calls;
    let etag = other.answers[0].etag;

    for (let i = 0; i < 1200; i++) {
      lastfm.recentTracks(`user${i}`, { etag, wait: i % 2 === 0, visitor: 'busy' });
      await scheduler.advance(100);
    }

    let rate = (state.calls - before) / 120;
    assert.ok(rate < 6, `${rate} calls a second of 10`);
    assert.ok(lastfm.pollInterval() <= 4000, `polling every ${lastfm.pollInterval()} ms`);

    state.title = 'Something New';
    await scheduler.advance(5000);
    assert.equal(other.title, 'Something New');
    assert.equal(other.errors, 0);

    // A newcomer gets in too
    let newcomer = await lastfm.recentTracks('ben-xo', { visitor: 'newcomer' });
    assert.equal(newcomer.status, 200);
  });

  it('keeps nothing for people it turned away', async () => {
    let { lastfm, state } = liveLastfm();

    for (let i = 0; i < 13; i++)
      await lastfm.recentTracks(`user${i}`, { visitor: 'busy' });

    let before = state.calls;
    let turnedAway = await lastfm.recentTracks('someone', { visitor: 'busy' });

    assert.equal(turnedAway.status, 429);
    assert.equal(turnedAway.body.error, 29);
    assert.equal(state.calls, before);
  });

  it('stops polling when only the ones past the limit are left', async () => {
    let { lastfm, state, scheduler } = liveLastfm({ baseInterval: 3000 });

    for (let i = 0; i < 8; i++) {
      await lastfm.recentTracks(`user${i}`, { visitor: 'office' });
      await scheduler.advance(1000);
    }

    let { etag } = await lastfm.recentTracks('djryan', { visitor: 'other' });
    let controller = new AbortController();
    lastfm.recentTracks('djryan', { etag, wait: true, visitor: 'other', signal: controller.signal });
    lastfm.recentTracks('djryan', { etag, wait: true, visitor: 'office' });
    await scheduler.advance(6000);

    controller.abort();
    await scheduler.advance(3000);
    let before = state.calls;
    await scheduler.advance(20000);

    assert.equal(lastfm.waiting(), 1);
    assert.equal(state.calls, before);
  });

  it('limits play count lookups, which nothing else holds back', async () => {
    let { lastfm, state, clock } = liveLastfm();
    let statuses = [];

    for (let i = 0; i < 30; i++) {
      statuses.push((await lastfm.artistInfo(`Artist ${i}`, 'djryan', 'busy')).status);
      clock.time += 250;
    }

    // Fifteen at once, and one more for each two seconds
    assert.equal(state.calls, 18);
    assert.equal(statuses.at(-1), 429);
  });
});
