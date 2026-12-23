# Descent

A now playing display for Last.fm with album art, local weather and Philips Hue lights, meant to be left open on a
screen. An Express server renders Pug templates and proxies every API; the browser code is plain JavaScript. It runs at
[descent.live](https://descent.live) on Google App Engine, behind Cloudflare.

Open work is in [GitHub Issues](https://github.com/JasonPuglisi/descent/issues). Read an issue's comments before
starting it.

## What matters, in order

1. **Keys and tokens stay on the server.** The browser never calls Last.fm, Spotify, Hue or the weather provider. Hue
   tokens live in httpOnly cookies; the page only sees the `hueAccess` and `hueLinked` flags.
2. **An open display keeps working** for weeks without anyone touching it: through deploys, API outages and lost
   connections. Weather, art and lights can each fail without taking the page down.
3. **It stays inside the free tiers and rate limits,** however many displays are open. `lib/budget.js` has the shared
   and per-visitor budgets, and `lib/lastfm.js` explains how one Last.fm budget is shared.

## Checking your work

```bash
npm ci                                            # install
npm test                                          # build, lint, unit tests: what CI runs
npx gulp build && npm run smoke                   # the real server in Chromium and WebKit, with fake APIs
npm run dev                                       # rebuild and reload on save, on port 3333
```

| Change | Also passes when |
|---|---|
| One module | `node --test test/<name>.test.js` |
| Anything a page shows or loads | `npm run smoke`. Once per machine: `npx playwright install chromium webkit` |
| A new environment variable | it's in `.github/workflows/deploy-app-engine.yaml` and the README. Otherwise it's silently missing in production |
| `scripts/clean-registry.js` or `scripts/clean-versions.js` | a run with `DRY_RUN=1` lists only what you expect |

Tests use `node:test` with no framework. Put logic worth testing in a module that imports without a server, a DOM or
keys, and pass in what it depends on, as `lib/spotify.js` does.

## Releasing

**Merging to `main` deploys to production.** There is no staging. The deploy waits for the `build` and `smoke` jobs,
and then `scripts/check-deploy.js` checks the live site. If only that step fails, the new version is already out.
Cloudflare usually blocks that check on GitHub, which shows as a warning, so also run it yourself after a release.

To undo a release, send traffic back to an earlier one. Each release is an App Engine version named after it, and the
last three are kept. Open displays reload themselves onto it within a minute or so. The next deploy takes traffic again,
so fix or revert on `main` before merging anything else.

```bash
gcloud app versions list --project "$PROJECT"                                  # find the one to go back to
gcloud app services set-traffic default --splits v2-13-14=1 --project "$PROJECT"
```

`PROJECT` is `GCP_PROJECT_ID` in the repository's Actions variables.

Bump `version` in `package.json` only when a PR changes what runs: patch for fixes and runtime dependencies, minor for
features, major for breaking cookies, stored settings or self-hosting. Tests, docs, CI and dev dependencies get no bump.

**A change to anything in `source/` needs the bump to reach people.** Static files are cached for a year under
`/app/static/<version>/`, so without one, visitors keep the old file. Open displays check the version every minute and
reload themselves when it changes.

Dependabot's patch and minor updates merge themselves once a month, and security fixes right away. Those merges don't
deploy, so give your next PR a patch bump if any of them touched `dependencies`. A security fix also opens an issue
asking for a release. New major versions are taken by hand during maintenance, along with the copies in `source/vendor/`,
which Dependabot can't see.

## Traps

- **Don't add a `build` or `gcp-build` script to `package.json`.** App Engine runs either one during a deploy, where it
  fails.
- **Every `script` tag needs `nonce=nonce`,** or the Content-Security-Policy blocks it. Keep both the nonce and
  `'strict-dynamic'`: Cloudflare's injected script needs them.
- **Nothing on a page loads from another site.** Fonts, icons and libraries come from npm or `source/vendor/`, and gulp
  copies them into `public/vendor/`. Styles and fonts from elsewhere are blocked.
- **Browser files are native modules, with no bundler.** Import by relative path with the `.js` extension.
- **Save settings with `saveSettings`,** and list new ones in `lib/settings.js`. Safari deletes cookies that only a
  script has set after 7 days without a visit.
- **Kiosk browsers are old.** Stick to what shipped around 2020: `??` and optional chaining are fine;
  `AbortSignal.timeout` and top-level `await` aren't.
- **Pass server values to the page as `data-` attributes,** never inline script. Links that act like keys use
  `data-key`.
- **Turning off Cloudflare's proxy takes the site down.** App Engine's firewall only allows
  [Cloudflare's addresses](https://www.cloudflare.com/ips/). If Cloudflare adds any, the firewall needs them too.
- **Per-visitor budgets need the `CF-Connecting-IP` header.** Without it only the shared budgets apply, so leave
  Cloudflare's "Remove visitor IP headers" off.
- **Held requests count toward App Engine's concurrency limit,** which is why `app.yaml` raises it.
- **Weather needs location permission,** so it looks broken in a headless browser.
- The landing page picks from real Last.fm accounts listed in `server.js`. `ben-xo` has loved tracks, which helps when
  testing them.
