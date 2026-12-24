/**
 * Who triggers our billed Google photo fetches.
 *
 * Render's request logs (user agents) need a paid plan, so the photo routes log
 * one line per billed fetch with the caller's user agent. No IP address and no
 * referrer (our own pages request photos with no-referrer, so it can't tell a
 * visitor from a bot).
 *
 * sec-fetch is the Sec-Fetch-Dest header, which real browsers add to every
 * request ("image" for a photo on a page) and page scripts can't change. A
 * caller that claims to be a current browser but sends none is not one.
 */

const MAX_USER_AGENT = 200;

/** One-line, length-capped, quoted: a header must not be able to forge log lines. */
function quoted(value) {
  return JSON.stringify(String(value).replace(/[^\x20-\x7e]/g, '?').slice(0, MAX_USER_AGENT));
}

function describePhotoCaller(req) {
  const userAgent = req.get('user-agent');
  const fetchDest = req.get('sec-fetch-dest');
  return `ua=${userAgent ? quoted(userAgent) : 'none'} sec-fetch=${fetchDest ? quoted(fetchDest) : 'none'}`;
}

function logPhotoCaller(tag, req, photoId, log) {
  try {
    log.log(`[${tag}] photo=${photoId} ${describePhotoCaller(req)}`);
  } catch {
    // Logging must never cost a visitor their photo.
  }
}

/** Call only when a billed Google fetch is about to happen. Never throws. */
function logBilledPhotoFetch(req, photoId, log = console) {
  logPhotoCaller('photo-fetch', req, photoId, log);
}

/** Call when a caller was refused a billed fetch. Never throws. */
function logBlockedPhotoFetch(req, photoId, log = console) {
  logPhotoCaller('photo-blocked', req, photoId, log);
}

module.exports = { describePhotoCaller, logBilledPhotoFetch, logBlockedPhotoFetch, MAX_USER_AGENT };
