// Server side Last.fm calls, so the API key never reaches the browser. A key
// handed to every visitor gets copied into other projects and rate limited along
// with them.
//
// Track changes should reach the page as soon as Last.fm reports them, without
// every open display polling on its own. So:
//
// - A page asks for someone's recent track with the ETag of what it already
//   shows, and the server holds that request until the answer changes or about
//   50 seconds pass. App Engine standard can't keep WebSockets or streams
//   open, but it can sit on an ordinary request.
// - While anyone is waiting on a user, one loop polls Last.fm for that user and
//   answers every waiting page the moment something changes. Ten displays of
//   the same person cost the same as one.
// - Upstream calls draw from one budget across every user, which keeps the key
//   under Last.fm's rate limit however the routes get used. When it runs dry
//   the last known answer stands. The loop slows down evenly when more people
//   are watched than the budget covers at the base rate. If Last.fm starts rate
//   limiting, every call backs off until it stops.
// - Each visitor can follow a few people live. Anyone past that still loads, but
//   only updates when a held request runs out, and those updates come from the
//   visitor's own small budget. So nobody can slow everyone else down much.
// - Answers are trimmed to the few fields the page reads and sent with an ETag,
//   so nothing goes over the wire twice
// - When the track changes, the server looks up its art and play counts once
//   and sends them with it, rather than every display asking for them
//   separately after the track arrives

import { createHash } from 'node:crypto';
import { createBudget, createVisitorBudgets, createVisitorPlaces } from './budget.js';

let endpoint = 'https://ws.audioscrobbler.com/2.0/';

// Last.fm's own codes, so the browser handles these like any other error.
// 16 is a temporary failure and 29 is rate limiting.
let unavailable = 16;
let rateLimited = 29;

// Codes worth asking again about: a failed backend, the service being offline,
// a temporary failure and rate limiting. Anything else, like an artist it
// doesn't know, is an answer.
let temporary = [8, 11, unavailable, rateLimited];

// Last.fm doesn't publish a limit. This checks 24 people every 3 seconds, about
// as many as are watched at the busiest times, and lets twice as many calls
// through at once for when every display reconnects after a deploy. The backoff
// finds the real limit if this is over it.
let defaultRate = 10;

// Share of the budget that steady polling may use, leaving the rest for the
// play count lookups that follow each track change
let pollingShare = 0.8;

// People nobody has asked about in this long stop counting as watched, and
// their state is dropped
let watchedFor = 60 * 1000;
let forgetAfter = 10 * 60 * 1000;

// How many people one visitor can follow live, which takes about a third of the
// budget at the default interval
let visitorPeople = 8;

// Everything else a visitor asks for that needs a call. Someone new costs one
// for their track and two for its play counts.
let visitorRate = 1 / 2;
let visitorBurst = 15;
let newPersonCost = 3;

// When Last.fm rate limits, call it half as often, down to this many times less.
// Refusals close together are all about the same moment, so they count once.
let maxBackoff = 8;
let backoffEvery = 5 * 1000;

// Ease back a step after this long without a refusal. When easing back gets
// refused again, wait twice as long the next time, so a limit below the rate
// is only bumped into now and then. A good hour starts it over.
let recoverAfterMin = 60 * 1000;
let recoverAfterMax = 30 * 60 * 1000;
let recoverForget = 60 * 60 * 1000;

// How long a new track waits for its art and play counts before going out
// without them. They follow in a second answer if they take longer, so a slow
// Spotify never holds up the track itself for more than this.
let defaultDetailsWait = 2000;

// How long to wait before looking up the parts that failed again, doubling
// each time while the same track is showing
let detailsRetryMin = 5000;
let detailsRetryMax = 5 * 60 * 1000;

// With details on, every recent tracks answer carries a details field: the
// track's art, from the artwork function when there is one, and the user's play
// counts. It's null until they're known. The artwork function answers with album
// and artist URLs, either of which may be empty, and sets failed when it
// couldn't find out.
export function createLastfm({ key, userAgent, timeout = 4000, rate = defaultRate, burst = rate * 2,
  baseInterval = 3000, holdFor = 50000, details = false, artwork, detailsWait = defaultDetailsWait,
  fetch = globalThis.fetch, now = Date.now,
  setTimeout: schedule = globalThis.setTimeout, clearTimeout: unschedule = globalThis.clearTimeout }) {
  let inFlight = new Map();
  let users = new Map();
  let budget = createBudget({ rate, burst, name: 'Last.fm', now });
  let visitors = createVisitorBudgets({ rate: visitorRate, burst: visitorBurst, now });
  let following = createVisitorPlaces({ limit: visitorPeople, keepFor: watchedFor, now });
  let backoff = 1;
  let backoffChanged = -Infinity;
  let lastRefused = -Infinity;
  let recoverAfter = recoverAfterMin;
  let eased = false;

  function overBudget() {
    return { status: 429, body: { error: rateLimited, message: 'Descent is over its Last.fm budget' } };
  }

  function call(method, params, trim) {
    if (!key)
      return Promise.resolve({ status: 503, body: { error: 10, message: 'No Last.fm API key is configured' } });

    let query = new URLSearchParams({ method, ...params, 'api_key': key, 'format': 'json' });
    let url = `${endpoint}?${query}`;

    if (inFlight.has(url))
      return inFlight.get(url);

    if (!budget.take())
      return Promise.resolve(overBudget());

    let request = forward(url, trim).then(result => {
      if (result.body.error === rateLimited)
        slowDown();
      else if (result.status === 200)
        speedUp();

      return result;
    }).finally(() => inFlight.delete(url));
    inFlight.set(url, request);

    return request;
  }

  function callFor(visitor, method, params, trim) {
    return visitors.take(visitor) ? call(method, params, trim) : Promise.resolve(overBudget());
  }

  // Errors pass through with Last.fm's status and code. Successful bodies are
  // trimmed.
  async function forward(url, trim) {
    let status;
    let body;

    try {
      let response = await fetch(url, {
        'headers': { 'User-Agent': userAgent },
        'signal': AbortSignal.timeout(timeout)
      });

      status = response.status;
      body = await response.json();
    } catch (e) {
      // A refusal from in front of the API might not be JSON
      if (status !== 429)
        return { status: 502, body: { error: unavailable, message: `Last.fm could not be reached: ${e.name}` } };
    }

    if (status === 429)
      return { status, body: { error: rateLimited, message: body?.message || 'Last.fm is rate limiting Descent' } };

    // Reading a field off a bare null would throw, and nothing here may
    if (!body || typeof body !== 'object')
      return { status: 502, body: { error: unavailable, message: 'Last.fm sent an unexpected response' } };

    if (body.error)
      return { status: status >= 400 ? status : 502, body: { error: body.error, message: body.message } };

    try {
      return { status: 200, body: trim(body) };
    } catch {
      return { status: 502, body: { error: unavailable, message: 'Last.fm sent an unexpected response' } };
    }
  }

  function stateFor(user, live) {
    let state = users.get(user);

    if (!state) {
      state = { waiters: new Set(), polling: false };
      users.set(user, state);
    }

    state.requested = now();

    if (live)
      state.watched = now();

    return state;
  }

  // One upstream call per user at a time. A changed answer goes straight out
  // to everyone waiting on it.
  function refresh(user, state) {
    if (state.refreshing)
      return state.refreshing;

    state.refreshing = call('user.getrecenttracks', { user, 'limit': 1 }, trimRecent).then(async result => {
      if (result.status !== 200)
        return result;

      if (details)
        await describe(user, state, result.body.track);

      state.body = result.body;
      state.fetched = now();
      publish(state);

      return state.result;
    }).catch(e => {
      // Nobody listens for a rejection in the polling loop, and an unhandled
      // one ends the whole server
      console.warn(`Error refreshing recent tracks: ${e.message}`);

      return { status: 502, body: { error: unavailable, message: 'Descent could not read the latest track' } };
    }).finally(() => {
      state.refreshing = undefined;
    });

    return state.refreshing;
  }

  // Tag what's known for a user and answer anyone waiting if it changed
  function publish(state) {
    let body = details ? { ...state.body, details: state.details || null } : state.body;
    let etag = tag(body);
    let changed = etag !== state.result?.etag;

    state.result = { status: 200, body, etag };

    if (changed)
      release(state);
  }

  // Look up a new track's details, waiting a little for them. Anything that
  // lands later is published on its own, as long as the track is still the
  // one showing. While it is, each poll also checks whether parts that failed
  // are due another try, which nothing waits for.
  async function describe(user, state, track) {
    let described = trackKey(track);

    if (described === state.described) {
      if (now() >= state.lookup?.retryAt)
        lookUpDetails(user, state, track).catch(e => console.warn(`Error looking up track details: ${e.message}`));

      return;
    }

    state.described = described;
    state.details = null;
    state.lookup = undefined;

    if (!track)
      return;

    state.lookup = {
      missing: ['art', 'artist', 'track'],
      found: { albumImage: '', artistImage: '', artistScrobbles: '', trackScrobbles: '', loved: false },
      retryDelay: detailsRetryMin
    };

    let lookup = lookUpDetails(user, state, track);

    let timer;
    let waited = new Promise(resolve => {
      timer = schedule(resolve, detailsWait);
    });

    await Promise.race([lookup, waited]);
    unschedule(timer);
  }

  // Ask for whatever is still missing and publish what comes back. Each part is
  // optional, so a failure in one leaves the rest showing.
  async function lookUpDetails(user, state, track) {
    let lookup = state.lookup;
    lookup.retryAt = undefined;

    let failed = await Promise.all(lookup.missing.map(part => lookUpPart(part, user, track, lookup.found)));

    // The track changed in the meantime, and has a lookup of its own
    if (state.lookup !== lookup)
      return;

    lookup.missing = lookup.missing.filter((part, i) => failed[i]);

    if (lookup.missing.length) {
      lookup.retryAt = now() + lookup.retryDelay * backoff;
      lookup.retryDelay = Math.min(detailsRetryMax, lookup.retryDelay * 2);
    }

    state.details = { ...lookup.found };

    if (state.body && trackKey(state.body.track) === state.described)
      publish(state);
  }

  // Adds one part to what's been found, and resolves to whether it failed.
  // Finding nothing isn't a failure.
  async function lookUpPart(part, user, track, found) {
    if (part === 'art') {
      if (!artwork)
        return false;

      let art;

      try {
        art = await artwork(track);
      } catch {
        return true;
      }

      // The album can be found when the artist isn't, so keep what there is
      found.albumImage = art?.album || found.albumImage;
      found.artistImage = art?.artist || found.artistImage;

      return Boolean(art?.failed);
    }

    let { status, body } = part === 'artist' ?
      await call('artist.getInfo', { 'artist': track.artist, 'username': user }, trimArtist) :
      await call('track.getInfo', { 'artist': track.artist, 'track': track.title, 'username': user }, trimTrack);

    if (status !== 200)
      return temporary.includes(body.error);

    if (part === 'artist')
      found.artistScrobbles = body.playcount;
    else
      Object.assign(found, { trackScrobbles: body.playcount, loved: body.loved });

    return false;
  }

  // The latest answer for a user. With wait set and an ETag matching what the
  // caller already has, it resolves only once that changes, the hold runs
  // out, or the signal aborts, and then with whatever is current. The visitor is
  // whoever's asking, when that's known.
  async function recentTracks(user, { etag, wait = false, signal, visitor } = {}) {
    let live = following.claim(visitor, user);
    let staleAfter = interval() * pollingShare;
    let known = users.get(user);
    let due = !known?.result || now() - known.fetched >= staleAfter;

    // A call that's already on its way costs nothing to share
    if (due && !live && !known?.refreshing && !visitors.take(visitor, known?.result ? 1 : newPersonCost)) {
      if (!known?.result)
        return overBudget();

      due = false;
    }

    let state = stateFor(user, live);

    if (due) {
      let result = await refresh(user, state);

      // An error only matters when there's nothing good to fall back on
      if (!state.result)
        return result;
    }

    if (wait && etag && etag === state.result.etag && !signal?.aborted)
      return hold(user, state, signal, live);

    return state.result;
  }

  // Only live waiters keep the polling going. The rest hear about a change if
  // someone else's polling finds it.
  function hold(user, state, signal, live) {
    return new Promise(resolve => {
      let timer;
      let waiter = () => {
        unschedule(timer);
        signal?.removeEventListener('abort', waiter);
        state.waiters.delete(waiter);
        resolve(state.result);
      };

      waiter.live = live;
      timer = schedule(waiter, holdFor);
      signal?.addEventListener('abort', waiter, { once: true });
      state.waiters.add(waiter);

      if (live)
        startPolling(user, state);
    });
  }

  function release(state) {
    for (let waiter of [...state.waiters])
      waiter();
  }

  // Poll a user only while someone is waiting on them live
  function startPolling(user, state) {
    if (state.polling)
      return;

    state.polling = true;

    let tick = async () => {
      if (![...state.waiters].some(waiter => waiter.live)) {
        state.polling = false;
        return;
      }

      await refresh(user, state);
      schedule(tick, interval());
    };

    schedule(tick, interval());
  }

  function slowDown() {
    lastRefused = now();

    if (backoff === maxBackoff || now() - backoffChanged < backoffEvery)
      return;

    if (eased)
      recoverAfter = Math.min(recoverAfterMax, recoverAfter * 2);

    eased = false;
    setBackoff(backoff * 2);
    console.warn(`Last.fm rate limited, calling it ${backoff}x less`);
  }

  function speedUp() {
    let clean = now() - Math.max(lastRefused, backoffChanged);

    if (backoff === 1) {
      if (clean >= recoverForget) {
        eased = false;
        recoverAfter = recoverAfterMin;
      }

      return;
    }

    if (clean < recoverAfter)
      return;

    eased = true;
    setBackoff(backoff / 2);
    console.info(backoff === 1 ? 'Last.fm recovered, back to full speed' : `Last.fm recovering, calling it ${backoff}x less`);
  }

  function setBackoff(value) {
    backoff = value;
    backoffChanged = now();
    budget.scale(1 / backoff);
  }

  function watched() {
    let time = now();
    let count = 0;

    for (let [user, state] of users) {
      let idle = !state.waiters.size && !state.polling;

      if (idle && time - state.requested > forgetAfter)
        users.delete(user);
      else if (time - state.watched <= watchedFor)
        count++;
    }

    return count;
  }

  // Slow everyone down evenly once there are more people being watched than
  // the budget can refresh at the base interval, and further while Last.fm is
  // rate limiting
  function interval() {
    let needed = Math.ceil(watched() * 1000 / (rate * pollingShare));

    return Math.max(baseInterval, needed) * backoff;
  }

  return {
    recentTracks,
    artistInfo: (artist, user, visitor) => callFor(visitor, 'artist.getInfo', { artist, 'username': user }, trimArtist),
    trackInfo: (artist, track, user, visitor) =>
      callFor(visitor, 'track.getInfo', { artist, track, 'username': user }, trimTrack),
    pollInterval: interval,
    pending: () => inFlight.size,
    waiting: () => [...users.values()].reduce((sum, state) => sum + state.waiters.size, 0)
  };
}

// The same song on another album has different art
function trackKey(track) {
  return track ? JSON.stringify([track.artist, track.title, track.album]) : '';
}

// Weak, so Cloudflare passes it through untouched when it compresses the body
function tag(body) {
  return `W/"${createHash('sha1').update(JSON.stringify(body)).digest('base64url')}"`;
}

// Only what the page reads. Last.fm returns the now playing track first and
// the last scrobble after it, as an object rather than an array when there's
// only one.
export function trimRecent(body) {
  let tracks = [].concat(body.recenttracks.track || []);
  let track = tracks[0];

  return {
    track: track ? {
      artist: track.artist['#text'],
      album: track.album ? track.album['#text'] : '',
      title: track.name,
      url: track.url,
      nowPlaying: track['@attr']?.nowplaying === 'true'
    } : null,
    total: body.recenttracks['@attr']?.total || ''
  };
}

export function trimArtist(body) {
  return { playcount: body.artist.stats?.userplaycount ?? '' };
}

export function trimTrack(body) {
  return { playcount: body.track.userplaycount ?? '', loved: body.track.userloved === '1' };
}
