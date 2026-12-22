// Everything a visitor can set, all kept in cookies. The server sets them
// because Safari deletes cookies set by scripts after 7 days without anyone
// using the page, which is how a display spends its life.

let toggle = ['true', 'false'];

// A setting without a list of options takes any text, and an empty value
// clears it
let settings = {
  'scrobbleMode': ['lastScrobbled', 'currentlyPlaying'],
  'background': ['artist', 'album', 'transparent', 'none'],
  'blur': toggle,
  'defaultBackground': undefined,
  'latitude': undefined,
  'longitude': undefined,
  'units': ['imperial', 'metric'],
  '24hr': toggle,
  'weekday': toggle,
  'seconds': toggle,
  'lastUser': undefined,
  'weatherOn': toggle,
  'datetimeOn': toggle,
  'extendedOn': toggle,
  'hueRooms': undefined,
  'hueEnabled': toggle,
  'shuffle': toggle
};

// Browsers drop a cookie past about 4 KB, name and encoding included
let maxLength = 3500;

// The longest browsers keep a cookie, whatever it asks for. Loading any page
// starts it over.
export let settingOptions = { maxAge: 400 * 24 * 60 * 60 * 1000, secure: true };

// The valid settings among some fields, whether posted or read from cookies.
// Anything else is left out.
export function readSettings(fields) {
  let found = {};

  for (let [name, options] of Object.entries(settings)) {
    let value = fields[name];

    // Half of a surrogate pair can't be encoded at all
    if (typeof value !== 'string' || !value.isWellFormed() || encodeURIComponent(value).length > maxLength)
      continue;

    if (!options || options.includes(value))
      found[name] = value;
  }

  return found;
}

// Whether a request could have come from another site's page. Our own pages
// send a header that no other site can add without asking us first. A plain
// form can't, so go by what the browser says about where it came from.
// Something that isn't a browser says nothing, and has no cookies to change.
export function fromAnotherSite({ requestedWith, fetchSite, origin, host }) {
  if (requestedWith)
    return false;

  if (fetchSite)
    return fetchSite !== 'same-origin' && fetchSite !== 'none';

  if (!origin)
    return false;

  try {
    return new URL(origin).host !== host;
  } catch {
    return true;
  }
}
