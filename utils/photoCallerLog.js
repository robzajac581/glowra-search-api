/**
 * Who triggers our billed Google photo fetches.
 *
 * Render's request logs (user agents) need a paid plan, so the photo routes log
 * one line per billed fetch with the caller's user agent. No IP address and no
 * referrer (our own pages request photos with no-referrer, so it can't tell a
 * visitor from a bot).
 */

const MAX_USER_AGENT = 200;

/** One-line, length-capped, quoted: a header must not be able to forge log lines. */
function quoted(value) {
  return JSON.stringify(String(value).replace(/[^\x20-\x7e]/g, '?').slice(0, MAX_USER_AGENT));
}

function describePhotoCaller(req) {
  const userAgent = req.get('user-agent');
  return `ua=${userAgent ? quoted(userAgent) : 'none'}`;
}

/** Call only when a billed Google fetch is about to happen. Never throws. */
function logBilledPhotoFetch(req, photoId, log = console) {
  try {
    log.log(`[photo-fetch] photo=${photoId} ${describePhotoCaller(req)}`);
  } catch {
    // Logging must never cost a visitor their photo.
  }
}

module.exports = { describePhotoCaller, logBilledPhotoFetch, MAX_USER_AGENT };
