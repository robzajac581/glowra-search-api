/**
 * Refresh a clinic's Google rating only when someone views the clinic. (GLO-145)
 *
 * Replaces the nightly job that refreshed every clinic's rating monthly whether
 * or not anybody looked at it. GET /api/clinics/:clinicId calls request() after
 * it has sent the response, so Google never holds up a page.
 *
 * A view triggers one Place Details call (rating fields only, no retries) when
 * all of these hold, checked in this order:
 *   1. DISABLE_SCHEDULED_JOBS is not true and the daily cap is not 0.
 *   2. The request does not come from a known bot, crawler or script.
 *   3. The clinic has a PlaceID and its rating was last written more than
 *      30 days ago (or never).
 *   4. No attempt for this clinic in the last 30 days, whatever its outcome
 *      (rating, no rating, error). Kept in memory, and in
 *      Clinics.LastRatingAttempt once migrations/addClinicsLastRatingAttempt.sql
 *      has run, so that it also survives restarts.
 *   5. Fewer than `dailyCap` calls in the last 24h
 *      (RATING_REFRESH_ON_VIEW_DAILY_CAP, default 100). hydrate() reloads the
 *      count at boot.
 *
 * Only GoogleRating, GoogleReviewCount and LastRatingUpdate are written. Stored
 * reviews are left alone: the rating field mask does not return them.
 *
 * To stop all rating calls (e.g. GLO-82 rules out storing Google ratings), set
 * RATING_REFRESH_ON_VIEW_DAILY_CAP=0.
 */

const DEFAULT_DAILY_CAP = 100;
const COOLDOWN_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const COLUMN_CHECK_TTL_MS = 5 * 60 * 1000;

const BOT_USER_AGENT = /(?<!cu)bot|crawl|spider|slurp|mediapartners|google-inspectiontool|googleother|headless|lighthouse|pagespeed|preview|facebookexternalhit|embedly|pingdom|uptime|monitor|scrape|phantomjs|puppeteer|playwright|selenium|prerender|archiver/i;

/**
 * True for crawlers and scripts. Every real browser identifies as "Mozilla/...",
 * so anything else (no user agent, curl, python-requests, axios) counts too.
 */
function isBotUserAgent(userAgent) {
  const ua = String(userAgent || '');
  return !ua.startsWith('Mozilla/') || BOT_USER_AGENT.test(ua);
}

function parseDailyCap(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_DAILY_CAP;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_DAILY_CAP;
}

/**
 * @param {object} deps
 * @param {number} deps.dailyCap        max Google calls per rolling 24h (0 disables)
 * @param {boolean} [deps.disabled]     true: never refresh (local runs)
 * @param {() => boolean} [deps.hasApiKey]
 * @param {(clinicId) => Promise<object|null>} deps.loadClinic
 *        { PlaceID, LastRatingUpdate, LastRatingAttempt }
 * @param {(clinicId, at: Date) => Promise<void>} deps.markAttempt
 * @param {(placeId) => Promise<object|null>} deps.fetchRating  one Details call
 * @param {(clinicId, {rating, reviewCount}, at: Date) => Promise<void>} deps.saveRating
 * @param {() => Promise<number>} [deps.loadRecentAttemptCount]  clinics tried in last 24h
 */
function createRatingRefreshOnView({
  dailyCap,
  disabled = false,
  hasApiKey = () => true,
  loadClinic,
  markAttempt,
  fetchRating,
  saveRating,
  loadRecentAttemptCount = async () => 0,
  cooldownMs = COOLDOWN_DAYS * DAY_MS,
  now = Date.now,
  log = console
}) {
  const lastAttemptAt = new Map(); // clinicId -> ms
  let callTimes = []; // ascending, inside the last 24h

  function pruneWindow() {
    const cutoff = now() - DAY_MS;
    while (callTimes.length && callTimes[0] <= cutoff) callTimes.shift();
  }

  const isRecent = (date) => Boolean(date) && now() - new Date(date).getTime() < cooldownMs;

  return {
    /**
     * A clinic was viewed. Never throws; resolves to the outcome, for logs and
     * tests: 'disabled' | 'bot' | 'no-place-id' | 'fresh' | 'no-api-key' |
     * 'cooldown' | 'cap' | 'not-found' | 'no-rating' | 'refreshed' | 'failed'
     *
     * @param {object} clinic  { ClinicID, PlaceID, LastRatingUpdate }
     * @param {{userAgent?: string}} viewer
     */
    async request(clinic, { userAgent } = {}) {
      if (disabled || dailyCap === 0) return 'disabled';
      if (isBotUserAgent(userAgent)) return 'bot';

      const id = Number(clinic?.ClinicID);
      if (!Number.isInteger(id)) return 'not-found';
      if (!clinic.PlaceID) return 'no-place-id';
      if (isRecent(clinic.LastRatingUpdate)) return 'fresh';
      if (!hasApiKey()) return 'no-api-key';

      const last = lastAttemptAt.get(id);
      if (last !== undefined && now() - last < cooldownMs) return 'cooldown';

      pruneWindow();
      if (callTimes.length >= dailyCap) return 'cap';

      // Claim the clinic and a slot under the cap before any await, so that
      // simultaneous views cannot produce a second call or overshoot the cap.
      const claimedAt = now();
      lastAttemptAt.set(id, claimedAt);
      callTimes.push(claimedAt);

      const releaseSlot = () => {
        const i = callTimes.indexOf(claimedAt);
        if (i !== -1) callTimes.splice(i, 1);
      };

      let calledGoogle = false;
      try {
        const stored = await loadClinic(id);
        if (!stored || !stored.PlaceID) {
          releaseSlot();
          return 'not-found';
        }
        const recent = [stored.LastRatingAttempt, stored.LastRatingUpdate].filter(isRecent);
        if (recent.length) {
          // The cooldown runs from the stored attempt, not from this view
          lastAttemptAt.set(id, Math.max(...recent.map((d) => new Date(d).getTime())));
          releaseSlot();
          return 'cooldown';
        }

        // Recorded before the call, so a timeout or crash still counts. If this
        // write fails, Google is not called.
        await markAttempt(id, new Date(now()));

        calledGoogle = true;
        const details = await fetchRating(stored.PlaceID);

        // No rating (unreviewed business, street-address PlaceID, unknown
        // place): leave the stored rating alone. (GLO-73)
        if (!details || details.rating === null || details.rating === undefined) {
          log.log(`[GLO-145] Google has no rating for clinic ${id}; next try in ${cooldownMs / DAY_MS} days`);
          return 'no-rating';
        }

        await saveRating(id, details, new Date(now()));
        log.log(`[GLO-145] refreshed rating for clinic ${id}: ${details.rating} (${details.reviewCount} reviews)`);
        return 'refreshed';
      } catch (error) {
        // Nothing was billed, so give the clinic and the slot back.
        if (!calledGoogle) {
          releaseSlot();
          lastAttemptAt.delete(id);
        }
        log.warn(`[GLO-145] rating refresh for clinic ${id} failed: ${error.message}`);
        return 'failed';
      }
    },

    /** Reload the last 24h of calls at boot. Never throws. */
    async hydrate() {
      try {
        const count = Math.min(Number(await loadRecentAttemptCount()) || 0, dailyCap);
        callTimes = Array(count).fill(now()).concat(callTimes);
        return count;
      } catch (error) {
        log.warn(`[GLO-145] could not load recent rating refresh count, starting from 0: ${error.message}`);
        return 0;
      }
    },

    stats() {
      pruneWindow();
      return {
        disabled: disabled || dailyCap === 0,
        dailyCap,
        usedLast24h: callTimes.length,
        remaining: Math.max(0, dailyCap - callTimes.length),
        cooldownDays: cooldownMs / DAY_MS
      };
    }
  };
}

/**
 * The database side. Works with or without Clinics.LastRatingAttempt: without
 * it, only successful refreshes are remembered across restarts.
 */
function createRatingStore({ sql, db, now = Date.now }) {
  let columnExists = false;
  let checkedAt = null;

  async function hasAttemptColumn(pool) {
    if (columnExists) return true;
    if (checkedAt !== null && now() - checkedAt < COLUMN_CHECK_TTL_MS) return false;
    const result = await pool.request().query(`
      SELECT 1 AS ok
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_NAME = 'Clinics' AND COLUMN_NAME = 'LastRatingAttempt'
    `);
    columnExists = result.recordset.length > 0;
    checkedAt = now();
    return columnExists;
  }

  return {
    async loadClinic(clinicId) {
      const pool = await db.getConnection();
      const attempt = await hasAttemptColumn(pool)
        ? 'LastRatingAttempt'
        : 'CAST(NULL AS DATETIME) AS LastRatingAttempt';
      const result = await pool.request()
        .input('clinicId', sql.Int, clinicId)
        .query(`
          SELECT PlaceID, LastRatingUpdate, ${attempt}
          FROM Clinics
          WHERE ClinicID = @clinicId
        `);
      return result.recordset[0] || null;
    },

    async markAttempt(clinicId, at) {
      const pool = await db.getConnection();
      if (!(await hasAttemptColumn(pool))) return;
      await pool.request()
        .input('clinicId', sql.Int, clinicId)
        .input('attemptedAt', sql.DateTime, at)
        .query(`UPDATE Clinics SET LastRatingAttempt = @attemptedAt WHERE ClinicID = @clinicId`);
    },

    async saveRating(clinicId, { rating, reviewCount }, at) {
      const pool = await db.getConnection();
      await pool.request()
        .input('clinicId', sql.Int, clinicId)
        .input('rating', sql.Decimal(2, 1), rating)
        .input('reviewCount', sql.Int, reviewCount)
        .input('lastUpdate', sql.DateTime, at)
        .query(`
          UPDATE Clinics
          SET GoogleRating = @rating,
              GoogleReviewCount = @reviewCount,
              LastRatingUpdate = @lastUpdate
          WHERE ClinicID = @clinicId
        `);
    },

    async loadRecentAttemptCount() {
      const pool = await db.getConnection();
      const attempted = await hasAttemptColumn(pool) ? 'OR LastRatingAttempt > @since' : '';
      const result = await pool.request()
        .input('since', sql.DateTime, new Date(now() - DAY_MS))
        .query(`
          SELECT COUNT(*) AS Attempted
          FROM Clinics
          WHERE LastRatingUpdate > @since ${attempted}
        `);
      return result.recordset[0]?.Attempted || 0;
    }
  };
}

/** The production instance, wired to the database and Google. */
function createDefault() {
  const { sql, db } = require('../db');
  const googlePlaces = require('./googlePlaces');
  const { requireGooglePlacesApiKey } = require('./photoUrl');

  return createRatingRefreshOnView({
    dailyCap: parseDailyCap(process.env.RATING_REFRESH_ON_VIEW_DAILY_CAP),
    disabled: String(process.env.DISABLE_SCHEDULED_JOBS).toLowerCase() === 'true',
    hasApiKey() {
      try {
        requireGooglePlacesApiKey('ratingRefreshOnView');
        return true;
      } catch {
        return false;
      }
    },
    // Not the WithRetry variant: one view is at most one billable call.
    fetchRating: (placeId) =>
      googlePlaces.fetchGooglePlaceDetails(placeId, false, googlePlaces.RATING_ONLY_FIELDS),
    ...createRatingStore({ sql, db })
  });
}

let defaultInstance = null;

/** Lazily built so requiring this module (e.g. in tests) touches nothing. */
function ratingRefreshOnView() {
  if (!defaultInstance) defaultInstance = createDefault();
  return defaultInstance;
}

module.exports = {
  createRatingRefreshOnView,
  createRatingStore,
  ratingRefreshOnView,
  isBotUserAgent,
  parseDailyCap,
  DEFAULT_DAILY_CAP,
  COOLDOWN_DAYS
};
