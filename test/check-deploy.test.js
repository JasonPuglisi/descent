import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { BlockedError, checkDeploy } from '../scripts/check-deploy.js';

// A site serving one version, with a clock that only moves while waiting
function fakeSite(replies = {}) {
  let state = { serving: '1.1.0', time: 0, waits: 0, onWait: () => {} };

  let fetch = async url => {
    let { pathname } = new URL(url);
    let script = `/app/static/${state.serving}/javascripts/now.js`;
    let reply = replies[pathname] || {
      '/app/poll/interval': { body: JSON.stringify({ version: state.serving }) },
      '/djryan': { body: `<script type="module" src="${script}"></script>` },
      [script]: { body: 'import "./utility/general.js";', type: 'text/javascript' }
    }[pathname] || { status: 404 };

    return new Response(reply.body || '', { status: reply.status || 200, headers: { 'Content-Type': reply.type || 'text/html', ...reply.headers } });
  };

  let run = () => checkDeploy({
    site: 'https://example.com', version: '1.1.0', fetch, now: () => state.time, log: () => {},
    sleep: async ms => {
      state.time += ms;
      state.onWait(++state.waits);
    }
  });

  return { state, run };
}

describe('checkDeploy', () => {
  it('passes straight away when everything loads', async () => {
    let { state, run } = fakeSite();

    await run();
    assert.equal(state.waits, 0);
  });

  it('waits for the new version to take over', async () => {
    let { state, run } = fakeSite();
    state.serving = '1.0.0';
    state.onWait = waits => { if (waits === 3) state.serving = '1.1.0'; };

    await run();
    assert.equal(state.waits, 3);
  });

  it('fails and says why when the old version stays', async () => {
    let { state, run } = fakeSite();
    state.serving = '1.0.0';

    await assert.rejects(run(), /serving 1\.0\.0, not 1\.1\.0/);
    assert.ok(state.time <= 5 * 60 * 1000);
  });

  it('stops straight away when Cloudflare blocks it', async () => {
    let challenge = { status: 403, headers: { 'cf-mitigated': 'challenge' } };

    for (let path of ['/app/poll/interval', '/djryan']) {
      let { state, run } = fakeSite({ [path]: challenge });

      await assert.rejects(run(), BlockedError);
      assert.equal(state.waits, 0);
    }
  });

  it('treats any other 403 as a failure', async () => {
    await assert.rejects(fakeSite({ '/djryan': { status: 403 } }).run(), e => !(e instanceof BlockedError) && /answered 403/.test(e.message));
  });

  it('fails when a part of the site does', async () => {
    let script = '/app/static/1.1.0/javascripts/now.js';

    await assert.rejects(fakeSite({ '/app/poll/interval': { status: 503 } }).run(), /interval answered 503/);
    await assert.rejects(fakeSite({ '/djryan': { status: 500 } }).run(), /djryan answered 500/);
    await assert.rejects(fakeSite({ '/djryan': { body: 'Something else' } }).run(), /doesn't load/);
    await assert.rejects(fakeSite({ [script]: { body: '<h1>Hi</h1>' } }).run(), /came back as text\/html/);
  });
});
