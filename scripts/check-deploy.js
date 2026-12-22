// Checks that the live site is serving the version that was just deployed, and
// that a display would work: the server answers with the new version, a now
// playing page loads, and so does the script it points to. The deploy workflow
// runs this last, since gcloud finishing says nothing about the site.
//
// Cloudflare's Bot Fight Mode challenges GitHub's machines and takes no
// exceptions, so there the check usually can't see the site at all. That says
// nothing about the deploy, so it ends in a warning rather than a failure. Run
// it from another machine for a real answer.
//
//   SITE      defaults to https://descent.live
//   VERSION   defaults to the one in package.json

import { readFileSync } from 'node:fs';

// Traffic can take a while to move to the new instance
let giveUpAfter = 5 * 60 * 1000;
let retryEvery = 10 * 1000;

let userAgent = 'Descent deploy check (+https://github.com/JasonPuglisi/descent)';

// Cloudflare answered instead of the site
export class BlockedError extends Error {}

// Runs every check until they all pass, and throws the last failure if that
// takes too long. Being blocked won't change by waiting, so that's thrown
// straight away. They all start over each time, because the old instance can
// still answer one request after the new one has answered another.
export async function checkDeploy({ site, version, fetch = globalThis.fetch, now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), log = console.info }) {
  let deadline = now() + giveUpAfter;

  for (;;) {
    try {
      await checkOnce({ site, version, fetch });
      return;
    } catch (e) {
      if (e instanceof BlockedError || now() + retryEvery > deadline)
        throw e;

      log(`Not yet: ${e.message}`);
    }

    await sleep(retryEvery);
  }
}

async function checkOnce({ site, version, fetch }) {
  let status = JSON.parse(await load(fetch, `${site}/app/poll/interval`));

  if (status.version !== version)
    throw new Error(`${site} is serving ${status.version}, not ${version}`);

  // Only ask for the script once a page points to it. Cloudflare could keep
  // the old instance's "not found" for a version it doesn't have.
  let script = `/app/static/${version}/javascripts/now.js`;
  let page = await load(fetch, `${site}/djryan`);

  if (!page.includes(script))
    throw new Error(`The display page doesn't load ${script}`);

  let { length } = await load(fetch, site + script, 'javascript');

  if (!length)
    throw new Error(`${script} is empty`);
}

async function load(fetch, url, type = '') {
  let response;

  try {
    response = await fetch(url, { 'headers': { 'User-Agent': userAgent }, 'signal': AbortSignal.timeout(15000) });
  } catch (e) {
    throw new Error(`${url} didn't answer: ${e.message}`, { cause: e });
  }

  // On every challenge page, and never on anything from the site itself
  if (response.headers.get('cf-mitigated') === 'challenge')
    throw new BlockedError(`Cloudflare challenged the request for ${url}`);

  let body = await response.text();

  if (response.status !== 200)
    throw new Error(`${url} answered ${response.status}`);

  if (!(response.headers.get('Content-Type') || '').includes(type))
    throw new Error(`${url} came back as ${response.headers.get('Content-Type')}`);

  return body;
}

async function main() {
  let site = process.env.SITE || 'https://descent.live';
  let version = process.env.VERSION ||
    JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version;

  await checkDeploy({ site, version });
  console.info(`${site} is serving ${version}, and a display page and its script load.`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(e => {
    if (e instanceof BlockedError) {
      // GitHub shows this on the run's summary page
      console.warn(`::warning title=Live site not checked::${e.message}. Run "node scripts/check-deploy.js" from another machine.`);
      return;
    }

    console.error(`The deploy didn't check out: ${e.message}`);
    process.exitCode = 1;
  });
}
