# Descent

[![Deploy to GCP App Engine](https://github.com/JasonPuglisi/descent/actions/workflows/deploy-app-engine.yaml/badge.svg?branch=main)](https://github.com/JasonPuglisi/descent/actions/workflows/deploy-app-engine.yaml)

An elegant now playing display for Last.fm, made to be left open on a screen.
It shows album art and song details along with local weather, the time, and
your play counts, and can match Philips Hue lights to the album's colors.

Use it at [descent.live](https://descent.live), or run your own.

## Running your own

You'll need a recent version of [Node.js](https://nodejs.org/en/),
[Yarn 1](https://classic.yarnpkg.com/en/docs/install), and a
[Last.fm API key](https://www.last.fm/api).

```bash
yarn                # install
yarn gulp build     # build the static files
LASTFM_API_KEY=your-key yarn start
```

Descent listens on port 3000. If it's reachable from the internet, put a proxy
such as [NGINX](https://nginx.org/) in front of it.

For development, `yarn dev` rebuilds and reloads on every change, on port 3333.
`yarn test` runs the same checks as CI.

### Settings

Only the Last.fm key is required. Everything else turns on a feature.

| Environment variable | What it's for |
|---|---|
| `LASTFM_API_KEY` | Your Last.fm API key. It stays on the server. |
| `LASTFM_POLL_INTERVAL` | How often to check for a new track, in milliseconds. Default 3000. Checks slow down when many people are being watched, to stay under Last.fm's rate limit. |
| `OPENWEATHERMAP_KEY` | Weather, from [OpenWeatherMap](https://openweathermap.org/api). Visitors also have to share their location. |
| `SPOTIFY_CLIENT`, `SPOTIFY_SECRET` | Album and artist art, from the [Spotify Web API](https://developer.spotify.com/documentation/web-api). |
| `HUE_CLIENT`, `HUE_SECRET` | Light control, from a registered [Philips Hue](https://developers.meethue.com/) application. |
| `DESCENT_PORT` | The port to listen on. Default 3000. |

## Preferences

Set the background, weather, and clock at
[`/app/config`](https://descent.live/app/config). They're saved in cookies, so
each browser has its own, and last until it hasn't opened Descent for 400 days.

To set up a browser without clicking through that page, send the same settings
as a POST request to `/app/config/set`:

| Parameter | Values |
|---|---|
| `scrobbleMode` | `lastScrobbled`, `currentlyPlaying` |
| `background` | `artist`, `album`, `transparent`, `none` |
| `blur` | `true`, `false` |
| `defaultBackground` | An image URL |
| `latitude`, `longitude` | Coordinates for the weather |
| `units` | `imperial` (default), `metric` |
| `24hr`, `weekday`, `seconds` | `true`, `false` |
| `weatherOn`, `datetimeOn`, `extendedOn` | `true`, `false` |
| `hueEnabled`, `shuffle` | `true`, `false`. Light control, and whether to shuffle the colors. |
| `lastUser` | The Last.fm username to open |

Browsers can't send this from a page on another site.

### Philips Hue

Connect your lights at [`/app/hue`](https://descent.live/app/hue). They follow
the three most prominent colors in the album art, repeating if you pick more
than three lights.

## Thanks

To [djryan](https://github.com/djryan) for donating the API key used on the
hosted site.
