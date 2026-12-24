/**
 * Callers we don't pay Google for.
 *
 * On 2026-12-24 every logged billed photo fetch came from clients claiming
 * desktop Chrome or Edge 101-131, a different photo each time, around the
 * clock: a scraper with an old list of user agents. Real visitors on versions
 * that old are close to none. They still get any photo we have saved; only the
 * billed Google fetch is refused.
 *
 * Phones, tablets and TVs are exempt: Samsung Internet, for one, reports a
 * Chrome version well behind Chrome's own.
 *
 * Config (read once at boot):
 *   PHOTO_MIN_CHROME_VERSION  oldest desktop Chrome/Edge that may trigger a
 *                             billed fetch (default 132; 0 turns the block off)
 */

const { parseNonNegativeInt } = require('./googlePhotoBudget');

const DEFAULT_MIN_CHROME_VERSION = 132;
const NOT_DESKTOP = /Android|Mobile|SamsungBrowser|Tizen|Web0S|TV/i;

function isOutdatedDesktopBrowser(userAgent, minVersion) {
  const ua = String(userAgent || '');
  // Edge sends both tokens with the same major version, so Chrome/ covers it.
  const match = /\bChrome\/(\d{1,5})\b/.exec(ua);
  return Boolean(match) && Number(match[1]) < minVersion && !NOT_DESKTOP.test(ua);
}

const minChromeVersion = parseNonNegativeInt(process.env.PHOTO_MIN_CHROME_VERSION, DEFAULT_MIN_CHROME_VERSION);

/** True if this request must not trigger a billed Google photo fetch. */
function mayNotBillPhoto(req) {
  return isOutdatedDesktopBrowser(req.get('user-agent'), minChromeVersion);
}

module.exports = { isOutdatedDesktopBrowser, mayNotBillPhoto, DEFAULT_MIN_CHROME_VERSION };
