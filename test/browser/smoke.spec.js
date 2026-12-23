import { expect, test } from '@playwright/test';
import { fakePort, port } from '../../playwright.config.js';

let fake = `http://127.0.0.1:${fakePort}`;

async function setTrack(request, track) {
  await request.post(`${fake}/track`, { data: track });
}

// Console errors include CSP violations and modules that fail to load, which
// is most of what goes wrong on a page with no bundler
function watchErrors(page) {
  let errors = [];

  page.on('console', message => {
    if (message.type() === 'error')
      errors.push(message.text());
  });
  page.on('pageerror', error => errors.push(error.message));

  return errors;
}

// Each font face, as family and weight, that has finished loading
async function expectFonts(page, fonts) {
  let loaded = () => page.evaluate(`document.fonts.ready.then(() =>
    [...document.fonts].filter(face => face.status === 'loaded').map(face => face.family.replace(/"/g, '') + ' ' + face.weight))`);

  for (let font of fonts)
    await expect.poll(loaded, font).toContain(font);
}

test.beforeEach(async ({ request }) => {
  await setTrack(request, { artist: 'Taio Cruz', title: 'Higher', album: 'Rokstarr', playing: true });
  await request.post(`${fake}/hue`, { data: { failure: 0, times: 0 } });
  await request.post(`${fake}/outage`, { data: { lastfm: false } });
});

test('the landing page offers a user to try', async ({ page }) => {
  let errors = watchErrors(page);

  await page.goto('/');

  await expect(page.locator('input[name=defaultUser]')).toHaveValue(/.+/);
  await expectFonts(page, ['Noto Serif 400', 'Open Sans 400', 'Oswald 700', 'Font Awesome 7 Brands 400']);
  expect(errors).toEqual([]);
});

test('the now playing page shows the track, art, counts and weather', async ({ page }) => {
  let errors = watchErrors(page);

  await page.goto('/djryan');

  await expect(page.locator('.music .title')).toHaveText('Higher');
  await expect(page.locator('.music .artist')).toHaveText('Taio Cruz');
  await expect(page).toHaveTitle('"Higher" by Taio Cruz');
  await expect(page.locator('.music .cover')).toHaveAttribute('src', /^data:image\/png/);
  await expect(page.locator('.artistScrobbleCount')).toHaveText('120');

  // Colors come from the art through Color Thief, so this fails if it didn't
  // load or the CSP blocked it. The fake album art is a solid red.
  await expect(page.locator('.music .title')).toHaveCSS('color', /^rgb\(2\d\d, \d+, \d+\)$/);
  await expect(page.locator('.music .title')).not.toHaveCSS('color', 'rgb(246, 245, 247)');

  // Every font comes from this server now, so make sure the ones this page
  // uses loaded
  await expectFonts(page, ['Open Sans 300', 'Source Code Pro 400', 'Font Awesome 7 Free 900', 'weathericons normal']);
  expect(errors).toEqual([]);
});

test('a track change reaches an open page within a few seconds', async ({ page, request }) => {
  await page.goto('/djryan');
  await expect(page.locator('.music .title')).toHaveText('Higher');

  await setTrack(request, { title: 'Dynamite' });

  // The server polls every three seconds and answers the held request at once
  await expect(page.locator('.music .title')).toHaveText('Dynamite', { timeout: 6000 });
});

test('the last track stays up through a Last.fm outage, then updates resume', async ({ page, request }) => {
  await page.goto('/djryan');
  await expect(page.locator('.music .title')).toHaveText('Higher');

  await request.post(`${fake}/outage`, { data: { lastfm: true } });
  await setTrack(request, { title: 'Dynamite' });

  // Long enough for a couple of polls to fail
  await page.waitForTimeout(7000);
  await expect(page.locator('.music .title')).toHaveText('Higher');

  await request.post(`${fake}/outage`, { data: { lastfm: false } });
  await expect(page.locator('.music .title')).toHaveText('Dynamite');
});

// Skips the page's clock ahead until something is true, since each timer is
// only set once the request before it has finished
async function skipUntil(page, step, check) {
  await expect(async () => {
    await page.clock.fastForward(step);
    await check({ timeout: 500 });
  }).toPass({ timeout: 15000 });
}

test('a new version reloads the page only once it loads', async ({ page }) => {
  let version = '0.0.0-next';
  let down = true;
  let asked = 0;
  let loads = 0;

  await page.route('**/app/poll/interval', route => route.fulfill({ json: { version } }));
  await page.clock.install();
  await page.goto('/djryan');
  await expect(page.locator('.music .title')).toHaveText('Higher');

  page.on('load', () => loads++);
  await page.route(url => url.pathname === '/djryan', route => {
    asked++;
    return down ? route.fulfill({ status: 503, body: 'Unavailable' }) : route.continue();
  });

  // It asks more than once, and stays on the working page
  await skipUntil(page, 60000, async () => expect(asked).toBeGreaterThan(1));
  expect(loads).toBe(0);
  await expect(page.locator('.music .title')).toHaveText('Higher');

  version = await page.locator('.pageData').getAttribute('data-version');
  down = false;
  await skipUntil(page, 60000, async () => expect(loads).toBe(1));
  await expect(page.locator('.music .title')).toHaveText('Higher');
});

test('the page goes idle when nothing is playing', async ({ page, request }) => {
  await page.goto('/djryan');
  await expect(page.locator('.music .title')).toHaveText('Higher');

  await setTrack(request, { playing: false });

  // Idle waits out a short timeout in case the next track is about to start
  await expect(page.locator('.music .artist')).toHaveText('Nothing in the air...', { timeout: 20000 });
  await expect(page).toHaveTitle('Descent');
});

test('shortcuts toggle parts of the display', async ({ page }) => {
  await page.goto('/djryan');
  await expect(page.locator('.weather')).toBeVisible();

  await page.keyboard.press('w');
  await expect(page.locator('.weather')).toBeHidden();

  await page.keyboard.press('w');
  await expect(page.locator('.weather')).toBeVisible();
});

test('weather hides once it is an hour old, and comes back', async ({ page }) => {
  let down = false;
  let failures = 0;
  await page.route('**/app/weather', route => {
    if (!down)
      return route.continue();

    failures++;
    return route.fulfill({ json: { success: false } });
  });

  await page.clock.install();
  await page.goto('/djryan');
  await expect(page.locator('.weather')).toBeVisible();

  // Forty minutes of failures isn't long enough
  down = true;
  await page.clock.fastForward(40 * 60 * 1000);
  await expect.poll(() => failures).toBeGreaterThan(0);
  await expect(page.locator('.weather')).toBeVisible();

  await skipUntil(page, 5 * 60 * 1000, options => expect(page.locator('.weather')).toBeHidden(options));

  // The shortcut doesn't bring the old reading back
  await page.keyboard.press('w');
  await page.waitForTimeout(200);
  await expect(page.locator('.weather')).toBeHidden();

  down = false;
  await skipUntil(page, 5 * 60 * 1000, options => expect(page.locator('.weather')).toBeVisible(options));
});

// Stands in for the browser's own location lookup, failing with each code in
// turn before it works
async function failLocation(page, codes) {
  await page.addInitScript(`
    window.locationsAsked = 0;
    navigator.geolocation.getCurrentPosition = (success, failure) => {
      let code = ${JSON.stringify(codes)}[window.locationsAsked++];

      if (code)
        failure({ code });
      else
        success({ coords: { latitude: 40.7128, longitude: -74.006 } });
    };
  `);
}

test('weather keeps asking for a location that is not ready yet', async ({ page }) => {
  await failLocation(page, [2, 3]);
  await page.clock.install();
  await page.goto('/djryan');
  await expect(page.locator('.music .title')).toHaveText('Higher');
  await expect(page.locator('.weather')).toBeHidden();

  await skipUntil(page, 60000, options => expect(page.locator('.weather')).toBeVisible(options));
  expect(await page.evaluate('window.locationsAsked')).toBe(3);
});

test('weather does not ask again after being refused a location', async ({ page }) => {
  await failLocation(page, [1]);
  await page.clock.install();
  await page.goto('/djryan');
  await expect(page.locator('.music .title')).toHaveText('Higher');

  for (let i = 0; i < 3; i++) {
    await page.clock.fastForward(20 * 60 * 1000);
    await page.waitForTimeout(100);
  }

  expect(await page.evaluate('window.locationsAsked')).toBe(1);
  await expect(page.locator('.weather')).toBeHidden();
});

test('settings save to cookies', async ({ page, context }) => {
  let errors = watchErrors(page);

  await page.goto('/app/config');
  await page.locator('#bg-album').click();
  await expect(page.locator('#bg-album')).toHaveClass(/selected/);
  await expect(page.locator('#bg-artist')).not.toHaveClass(/selected/);

  // The page writes it at once, and the next test covers the server's part
  expect(await page.evaluate('document.cookie')).toContain('background=album');
  let cookies = await context.cookies();
  expect(cookies.find(cookie => cookie.name === 'background')?.value).toBe('album');
  expect(errors).toEqual([]);
});

function isSave(response) {
  return response.url().endsWith('/app/config/set');
}

// Which cookies a response sets for as long as browsers allow. Playwright's
// WebKit splits the header at the comma in each date, so drop what's left over.
async function longCookies(response) {
  return (await response.headerValues('set-cookie'))
    .filter(cookie => cookie.includes('; Max-Age=34560000; Path=/;'))
    .map(cookie => cookie.split(';')[0]);
}

test('the server sets the cookie for each setting', async ({ page }) => {
  await page.goto('/app/config');

  let saved = page.waitForResponse(isSave);
  await page.locator('#units-metric').click();
  let response = await saved;

  expect(response.status()).toBe(200);
  expect(await longCookies(response)).toEqual(['units=metric']);
});

test('quick changes end on the last one, even when saving is slow or fails', async ({ page, context }) => {
  let saves = [];
  await page.route('**/app/config/set', async route => {
    saves.push(route.request().postData());

    // The first is slow, and the second never gets there
    if (saves.length === 2)
      return route.abort();

    if (saves.length === 1)
      await new Promise(resolve => setTimeout(resolve, 500));

    return route.continue();
  });

  await page.clock.install();
  await page.goto('/app/config');
  let weekday = page.locator('#datetime-weekday');
  let value = async () => (await context.cookies()).find(({ name }) => name === 'weekday')?.value;

  await weekday.click();
  await weekday.click();
  expect(await value()).toBe('false');

  await expect.poll(() => saves.length).toBe(2);
  await expect.poll(value).toBe('false');

  await skipUntil(page, 5000, async () => expect(saves).toEqual(['weekday=true', 'weekday=false', 'weekday=false']));
  await expect.poll(value).toBe('false');
});

test('opening a page renews its settings', async ({ page, request }) => {
  await page.goto('/app/config');
  await page.evaluate('document.cookie = \'units=metric; path=/; secure\'');
  await page.evaluate('document.cookie = \'unknown=1; path=/; secure\'');

  for (let path of ['/', '/djryan', '/app/config', '/app/hue']) {
    let response = await page.goto(path);
    let cookies = await longCookies(response);
    expect(cookies, path).toContain('units=metric');
    expect(cookies, path).not.toContain('unknown=1');
  }

  expect((await request.get('/app/config')).headers()['set-cookie']).toBeUndefined();
});

test('settings can be posted as a form, but not from another site', async ({ request }) => {
  let post = headers => request.post('/app/config/set', { form: { units: 'metric', lastUser: 'djryan' }, headers, maxRedirects: 0 });

  for (let headers of [{}, { 'Sec-Fetch-Site': 'same-origin' }, { 'Origin': 'https://localhost:' + port }]) {
    let response = await post(headers);
    expect(response.status()).toBe(302);
    expect(response.headers().location).toBe('/djryan');
    expect(response.headers()['set-cookie']).toContain('units=metric');
  }

  for (let headers of [{ 'Sec-Fetch-Site': 'cross-site' }, { 'Origin': 'https://example.com' }, { 'Origin': 'null' }]) {
    let response = await post(headers);
    expect(response.status()).toBe(403);
    expect(response.headers()['set-cookie']).toBeUndefined();
  }
});

test('the Hue page loads without an account connected', async ({ page }) => {
  let errors = watchErrors(page);

  await page.goto('/app/hue');

  await expect(page.locator('#connect')).toBeVisible();
  await expect(page.locator('.appAuth')).toHaveAttribute('href', '/app/hue/connect');
  expect(errors).toEqual([]);
});

// The state Hue would hand back, from the redirect that sends people there
async function startHueConnect(page) {
  let response = await page.request.get('/app/hue/connect', { maxRedirects: 0 });
  let location = new URL(response.headers().location);

  expect(location.origin + location.pathname).toBe('https://api.meethue.com/v2/oauth2/authorize');
  expect(location.searchParams.get('response_type')).toBe('code');

  return location.searchParams.get('state');
}

test('connecting a Hue account lists its rooms', async ({ page, context }) => {
  let state = await startHueConnect(page);
  let cookie = (await context.cookies()).find(({ name }) => name === 'hueState');
  expect(cookie).toMatchObject({ value: state, httpOnly: true, secure: true, sameSite: 'Lax' });

  await page.goto(`/app/hue/authorize?code=good-code&state=${state}`);

  await expect(page).toHaveURL('/app/hue');
  await expect(page.locator('#select-groups-rooms button', { hasText: 'Living Room' })).toBeVisible();
  expect((await context.cookies()).map(({ name }) => name)).not.toContain('hueState');
});

test('Hue tokens only come from a connection this browser started', async ({ page, context }) => {
  let hueCookies = async () => (await context.cookies()).filter(({ name }) => /^hue(?!State)/.test(name));
  let authorize = params => page.request.get(`/app/hue/authorize?${new URLSearchParams(params)}`);

  // No attempt under way, then one with the state missing or wrong
  await authorize({ code: 'good-code', state: 'made-up' });
  await startHueConnect(page);
  await authorize({ code: 'good-code' });
  await startHueConnect(page);
  await authorize({ code: 'good-code', state: 'made-up' });
  expect(await hueCookies()).toEqual([]);

  // Tokens in the query string or the body, even alongside a good state
  let tokens = { refreshToken: 'refresh-1', hueRefreshToken: 'refresh-1', username: 'bridge-key', hueUsername: 'bridge-key' };
  await authorize({ ...tokens, state: await startHueConnect(page) });
  let response = await page.request.post('/app/hue/authorize', { form: tokens });
  expect(await response.json()).toEqual({ success: false });
  expect(await hueCookies()).toEqual([]);
});

test('old /now addresses lead to the same display', async ({ request }) => {
  let get = path => request.get(path, { maxRedirects: 0 });
  let location = async path => (await get(path)).headers().location;

  expect(await location('/now')).toBe('/');
  expect(await location('/now/')).toBe('/');
  expect(await location('/now/djryan')).toBe('/djryan');

  // Never to another site
  expect((await get('/now//example.com/x')).status()).toBe(404);
  expect(await location('/now/%2Fexample.com')).toBe('/%2Fexample.com');
  expect(await location('/now/%5Cexample.com')).toBe('/%5Cexample.com');

  // Names that only start with "now" are displays of their own
  expect((await get('/nowhere')).status()).toBe(200);
});

// Cookies the way pages before 2.13.2 left them: readable by the page, but
// host-only and Secure like the server set them. WebKit keeps a cookie that
// differs in either beside the server's replacement instead of replacing it,
// so these go in through the page rather than Playwright's addCookies.
async function addOldHueCookies(page, extra = {}) {
  let cookies = { hueAccessToken: 'access-1', hueRefreshToken: 'refresh-1', hueUsername: 'bridge-key', ...extra };

  await page.goto('/app/config');

  for (let [name, value] of Object.entries(cookies))
    await page.evaluate(`document.cookie = '${name}=${value}; path=/; secure'`);
}

async function hueRequests(request) {
  return (await request.get(`${fake}/hue`)).json();
}

test('the Hue page reissues old readable tokens as httpOnly and lists rooms', async ({ page, context, request }) => {
  let errors = watchErrors(page);
  await addOldHueCookies(page);

  await page.goto('/app/hue');

  let room = page.locator('#select-groups-rooms button', { hasText: 'Living Room' });
  await expect(room).toBeVisible();

  let cookies = Object.fromEntries((await context.cookies()).map(cookie => [cookie.name, cookie]));
  expect(cookies.hueAccessToken).toMatchObject({ value: 'access-2', httpOnly: true });
  expect(cookies.hueRefreshToken.httpOnly).toBe(true);
  expect(cookies.hueUsername.httpOnly).toBe(true);
  expect(cookies.hueAccess.httpOnly).toBe(false);

  // The new access token never reaches the page. WebKit's in-page cookie
  // cache can keep returning the old values it had already read, even though
  // its cookie store, checked above, has only the httpOnly ones, so the old
  // values aren't what this checks.
  expect(await page.evaluate('document.cookie')).not.toContain('access-2');

  // The rooms came from the server using the reissued cookies
  let calls = await hueRequests(request);
  expect(calls.filter(call => call.path.endsWith('/room')).at(-1)).toMatchObject({ authorization: 'Bearer access-2', key: 'bridge-key' });

  await room.click();
  await expect(room).toHaveAttribute('aria-pressed', 'true');
  expect(errors).toEqual([]);
});

test('lights follow the art once Hue is on', async ({ page, request }) => {
  let errors = watchErrors(page);
  await addOldHueCookies(page, { hueRooms: 'room-1', hueEnabled: 'true' });

  await page.goto('/djryan');
  await expect(page.locator('.hueIndicator')).toHaveText('on');

  let lightRequests = async () => (await hueRequests(request))
    .filter(call => call.method === 'put' && call.path.endsWith('/light/light-1'));
  await expect.poll(async () => (await lightRequests()).length).toBeGreaterThan(0);

  let put = (await lightRequests()).at(-1);
  expect(put).toMatchObject({ authorization: 'Bearer access-2', key: 'bridge-key' });
  expect(JSON.parse(put.body).color.xy.x).toBeGreaterThan(0);
  expect(errors).toEqual([]);
});

// WebKit on Linux shows the page new cookies a few milliseconds after the
// answer that set them. This stretches that out so it happens every time.
test('lights come on when the new Hue cookies show up late', async ({ page }) => {
  await addOldHueCookies(page, { hueRooms: 'room-1', hueEnabled: 'true' });
  await page.addInitScript(`
    let { get, set } = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
    let showAt = Infinity;
    let realFetch = window.fetch;

    window.fetch = async (url, options) => {
      let response = await realFetch(url, options);

      if (url === '/app/hue/authorize')
        showAt = performance.now() + 200;

      return response;
    };

    Object.defineProperty(document, 'cookie', {
      get: () => get.call(document).split('; ')
        .filter(cookie => performance.now() >= showAt || !/^hue(Access|Linked)=/.test(cookie)).join('; '),
      set: value => set.call(document, value)
    });
  `);

  await page.goto('/djryan');
  await expect(page.locator('.hueIndicator')).toHaveText('on');
});

test('the Hue page asks to connect again when Hue rejects the saved bridge key', async ({ page, request }) => {
  let errors = watchErrors(page);
  await request.post(`${fake}/hue`, { data: { failure: 403, times: 100 } });
  await addOldHueCookies(page);

  await page.goto('/app/hue');

  await expect(page.locator('#connect-again')).toBeVisible();
  await expect(page.locator('.appAuth')).toBeVisible();
  await expect(page.locator('#hue-options')).toBeHidden();
  // The rejection shows up as a failed request, which isn't a page error
  expect(errors.filter(error => !error.includes('401'))).toEqual([]);
});

test('the Hue page refreshes an access token Hue says has expired', async ({ page, request }) => {
  await addOldHueCookies(page, { hueAccess: 'true' });
  await request.post(`${fake}/hue`, { data: { failure: 401, times: 1 } });

  await page.goto('/app/hue');

  await expect(page.locator('#select-groups-rooms button', { hasText: 'Living Room' })).toBeVisible();
  await expect(page.locator('#connect-again')).toBeHidden();
});

// The page has to hold its own ETag. The smoke tests reach the server through
// a self-signed certificate, which browsers won't cache responses from, so
// this is also what a browser with its cache off sees.
test('only images are served without a version', async ({ page, request }) => {
  let get = async path => (await request.get(path)).status();

  expect(await get('/app/static/javascripts/now.js')).toBe(404);
  expect(await get('/app/static/stylesheets/now.css')).toBe(404);

  // Every image and icon a page points to
  for (let path of ['/', '/djryan']) {
    await page.goto(path);
    let links = await page.locator('img[src*="/app/static/"], link[href*="/app/static/"]')
      .evaluateAll(elements => elements.map(element => element.src || element.href));

    expect(links.length).toBeGreaterThan(5);

    for (let link of links)
      expect(await get(link), link).toBe(200);
  }

  let { icons } = await (await request.get('/app/static/images/icons/site.webmanifest')).json();

  for (let { src } of icons)
    expect(await get(src), src).toBe(200);
});

test('an open page waits on the server instead of asking over and over', async ({ page }) => {
  let asked = 0;
  page.on('request', request => {
    if (request.url().includes('/app/lastfm/recent'))
      asked++;
  });

  await page.goto('/djryan');
  await expect(page.locator('.music .title')).toHaveText('Higher');
  await page.waitForTimeout(8000);

  // The first answer, maybe a second once the art and counts come in, and then
  // one request held open
  expect(asked).toBeLessThanOrEqual(4);
});

// Headless browsers never grant a wake lock, which is the case this covers: a
// refusal waits for the first key press, tries once more, and then stops
// rather than asking on every key press after
test('the wake lock asks again once after a key press, then gives up', async ({ page }) => {
  let messages = [];
  page.on('console', message => messages.push(message.text()));

  await page.goto('/djryan');
  await expect(page.locator('.music .title')).toHaveText('Higher');

  let waiting = () => messages.filter(text => text.includes('until the page is tapped')).length;
  let refused = () => messages.filter(text => text.includes('Error requesting wake lock')).length;
  let held = () => messages.filter(text => text.includes('Keeping the screen awake')).length;

  // A browser that grants it straight away has nothing to retry
  test.skip(held() > 0, 'This browser granted the wake lock without a gesture');

  await expect.poll(waiting).toBe(1);
  await page.keyboard.press('x');
  await expect.poll(() => refused() + held()).toBe(1);

  await page.keyboard.press('x');
  await page.keyboard.press('x');
  await page.waitForTimeout(500);
  expect(waiting()).toBe(1);
  expect(refused() + held()).toBe(1);
});
