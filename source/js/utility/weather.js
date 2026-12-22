import { cookieEnabled, cookieExists, getCookie } from './cookies.js';
import { toggleDisplay } from './general.js';
import { postForm } from './request.js';
import { resources } from './state.js';

let refreshInterval = 5 * 60 * 1000;

// After a failed update, ask again sooner than usual and double the wait each
// time. Weather older than an hour comes down until there's a good answer.
let updateRetryMin = 30 * 1000;
let hideAfter = 60 * 60 * 1000;

// Finding a location can fail for a while on a display that starts before its
// network does
let locationTimeout = 30 * 1000;
let locationRetryMin = 10 * 1000;
let locationRetryMax = 10 * 60 * 1000;

export async function initWeather() {
  let coords = await getCoordinates();

  if (!coords)
    return;

  let updated;
  let retryIn = updateRetryMin;

  for (;;) {
    let success = await updateWeather(coords);
    let wait = refreshInterval;

    if (success) {
      updated = Date.now();
      retryIn = updateRetryMin;
    } else {
      wait = retryIn;
      retryIn = Math.min(refreshInterval, retryIn * 2);

      if (Date.now() - updated >= hideAfter)
        hideWeather();
    }

    await delay(wait);
  }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Coordinates saved on the settings page win over asking the browser. Resolves
// to nothing when there's no way to get any.
async function getCoordinates() {
  let latitude = getCookie('latitude');
  let longitude = getCookie('longitude');

  if (latitude && longitude)
    return { latitude, longitude };

  if (!navigator.geolocation)
    return undefined;

  for (let retryIn = locationRetryMin; ; retryIn = Math.min(locationRetryMax, retryIn * 2)) {
    try {
      let { coords } = await getPosition();

      return { latitude: coords.latitude, longitude: coords.longitude };
    } catch (e) {
      // Someone said no, so leave them alone. Every other error is temporary.
      if (e.code === 1)
        return undefined;

      console.warn(`No location for the weather yet, trying again in ${retryIn / 1000} seconds`);
    }

    await delay(retryIn);
  }
}

// The timeout only covers finding the location, not waiting for permission
function getPosition() {
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(resolve, reject, { 'timeout': locationTimeout });
  });
}

function hideWeather() {
  // The shortcut can't bring back a reading this old either
  resources.features.weather = false;
  toggleDisplay('.weather', false);
}

// Resolves to whether there was a new reading
async function updateWeather(coords) {
  let units = cookieExists('units') ? getCookie('units') : 'imperial';
  let data = await postForm('/app/weather', { ...coords, units }, 5000);

  if (!data || !data.success)
    return false;

  resources.features.weather = true;

  let weather = document.querySelector('.weather');
  weather.querySelector('.summary').textContent = data.summary;
  weather.querySelector('.conditions .temperature').textContent = data.temperature;
  weather.querySelector('.conditions .apparentTemperature').textContent = data.apparentTemperature;

  for (let unit of weather.querySelectorAll('.conditions .unit'))
    unit.textContent = data.unit;

  // Replace the icon classes outright. This used to remove the classes of
  // `this`, which inside an arrow function was never the icon, so every
  // condition seen since the page loaded stayed on the element.
  weather.querySelector('.conditions .icon').className = `icon ${data.icon}`;

  if (cookieEnabled('weatherOn') || !cookieExists('weatherOn'))
    toggleDisplay('.weather', true);

  return true;
}
