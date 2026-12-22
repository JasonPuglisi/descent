import { cookieEnabled, getCookie } from './utility/cookies.js';
import { hide, setPressed, show } from './utility/general.js';
import { hueAuthorized, hueRefreshable, refreshHueToken } from './utility/hue.js';
import { postForm } from './utility/request.js';
import { saveSettings } from './utility/settings.js';

let roomPrefix = 'select-group-rooms-';

loadAuthorization();
processOptions();

async function loadAuthorization() {
  // A failed refresh leaves no access token behind, and trying again would
  // just fail again, so fall through to connecting from scratch. This used to
  // retry with no limit, which left the page loading forever.
  // Cookies from before 2.13.2 have no access flag, so they get refreshed
  // here too, which is what reissues them as httpOnly
  if (!hueAuthorized() && hueRefreshable())
    await refreshHueToken();

  let rooms = hueAuthorized() ? await getRooms() : undefined;

  hide('#loading');

  if (Array.isArray(rooms)) {
    show('#hue-step-rooms');
    show('#hue-options');
    showRooms(rooms);
  } else {
    // Saved tokens that Hue turned down still count as connected by their
    // cookies, which used to leave this page offering options with no rooms.
    // Connecting again issues new tokens and registers a new bridge key.
    show('#connect');
    show('#connect-again', rooms !== undefined);
  }
}

// The rooms, or the error when Hue won't list them. An expired access token
// gets one refresh first.
async function getRooms() {
  let rooms = await postForm('/app/hue/api/rooms', {}, 10000);

  if (rooms && rooms.error === 'expired' && await refreshHueToken())
    rooms = await postForm('/app/hue/api/rooms', {}, 10000);

  return Array.isArray(rooms) ? rooms : rooms || { error: 'unavailable' };
}

function showRooms(rooms) {
  hide('#select-groups-loading-rooms');
  show('#no-rooms', !rooms.length);

  let container = document.querySelector('#select-groups-rooms');

  for (let existing of container.querySelectorAll('.groupRooms'))
    existing.remove();

  for (let room of rooms) {
    // Room names come from the user's Hue account, so they go in as text
    let element = document.createElement('button');
    element.type = 'button';
    element.className = 'selectGroup groupRooms';
    element.id = `${roomPrefix}${room.id}`;
    element.textContent = room.name;
    setPressed(element, false);
    element.addEventListener('click', () => {
      setPressed(element, !element.classList.contains('selected'));
      saveRooms();
    });

    container.append(element);
  }

  restoreRooms();
}

function saveRooms() {
  let selected = [...document.querySelectorAll('.groupRooms.selected')]
    .map(room => room.id.substring(roomPrefix.length));

  if (selected.length) {
    show('#hue-step-done');
    saveSettings({ 'hueRooms': selected.join(',') });
  } else {
    hide('#hue-step-done');
    saveSettings({ 'hueRooms': '', 'hueEnabled': false });
  }
}

function restoreRooms() {
  let rooms = (getCookie('hueRooms') || '').split(',').filter(room => room);

  for (let room of rooms) {
    let element = document.getElementById(`${roomPrefix}${room}`);

    if (element)
      setPressed(element, true);
  }

  if (rooms.length)
    show('#hue-step-done');
}

function processOptions() {
  for (let option of ['shuffle']) {
    let element = document.querySelector(`#hue-${option}`);
    let selected = cookieEnabled(option);

    setPressed(element, selected);
    element.addEventListener('click', () => {
      selected = !selected;
      setPressed(element, selected);
      saveSettings({ [option]: selected });
    });
  }
}
