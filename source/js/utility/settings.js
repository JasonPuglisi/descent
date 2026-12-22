import { cookieEnabled, removeCookie, setCookie } from './cookies.js';
import { postForm } from './request.js';

// Settings are cookies the server sets, since Safari deletes ones set by
// scripts after 7 days without anyone using the page. They're also written
// here first, so a change shows at once and survives until the server has it.
let unsent = {};
let sending = false;

let timeout = 10000;
let retryMin = 5000;
let retryMax = 10 * 60 * 1000;

// An empty value clears the setting
export function saveSettings(values) {
  for (let [name, value] of Object.entries(values))
    unsent[name] = String(value);

  writeCookies(unsent);
  send();
}

export function toggleSetting(name) {
  saveSettings({ [name]: !cookieEnabled(name) });
}

function writeCookies(values) {
  for (let [name, value] of Object.entries(values)) {
    if (value)
      setCookie(name, value);
    else
      removeCookie(name);
  }
}

// One request at a time, so answers can't arrive out of order and leave an
// older value behind
async function send() {
  if (sending)
    return;

  sending = true;
  let retryIn = retryMin;

  while (Object.keys(unsent).length) {
    let batch = unsent;
    unsent = {};

    // keepalive lets it finish when someone changes a setting and then leaves
    let answer = await postForm('/app/config/set', batch, timeout,
      { 'headers': { 'X-Requested-With': 'fetch' }, 'keepalive': true });
    let saved = Boolean(answer && answer.success);

    if (!saved)
      unsent = { ...batch, ...unsent };

    // The answer just set this batch's cookies, over anything changed since
    writeCookies(unsent);

    if (saved) {
      retryIn = retryMin;
    } else {
      await new Promise(resolve => setTimeout(resolve, retryIn));
      retryIn = Math.min(retryMax, retryIn * 2);
    }
  }

  sending = false;
}
