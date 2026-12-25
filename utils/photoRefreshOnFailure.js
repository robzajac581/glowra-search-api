/**
 * Refresh a clinic's Google photo references only when one of them breaks.
 * (GLO-144)
 *
 * Replaces the weekly refresh of every clinic, which was ~75% of ongoing
 * Google cost: one Place Details call per clinic per week whether or not its
 * photos had expired. Now the photo proxy calls request(clinicId) when Google
 * rejects a photo reference (400/404/410: expired or invalid), and this module
 * decides whether to spend one Details call refreshing that clinic.
 *
 * Limits, in the order they are checked:
 *   1. At most one attempt per clinic per COOLDOWN (7 days). In memory for
 *      attempts in this process; across restarts, the clinic's newest Google
 *      ClinicPhotos.LastUpdated (stamped by a successful refresh) also counts.
 *   2. At most `dailyCap` refreshes per rolling 24h
 *      (PHOTO_REFRESH_ON_FAILURE_DAILY_CAP, default 50; 0 disables). hydrate()
 *      reloads the count of clinics refreshed in the last 24h at boot, so a
 *      deploy does not reset it.
 *   3. Never for a clinic with any photo of its own (uploaded, or
 *      from its website): see ownPhotoSql in utils/sitePhoto.js. Its failed
 *      Google photos are hidden from responses instead (utils/hiddenPhotos.js).
 *   4. Never with DISABLE_SCHEDULED_JOBS=true, so a local run against the
 *      production database makes no Google calls and writes no photo rows.
 *
 * A failed Google call never deletes stored photos (refreshClinicPhotos
 * throws before touching any row; GLO-74).
 */

const { hidePhoto: hidePhotoFromResponses } = require('./hiddenPhotos');

const DEFAULT_DAILY_CAP = 50;
const COOLDOWN_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Google statuses that mean "this photo reference is expired or invalid". */
const BROKEN_REFERENCE_STATUSES = new Set([400, 404, 410]);

/**
 * True when a failed Google photo fetch means the stored reference is broken.
 * 403 (key or billing), 429 (rate limit), timeouts and 5xx are not the
 * reference's fault, and a refresh would not fix them.
 */
function isBrokenReferenceError(error) {
  return BROKEN_REFERENCE_STATUSES.has(error?.response?.status);
}

function parseDailyCap(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_DAILY_CAP;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_DAILY_CAP;
}

/**
 * @param {object} deps
 * @param {number} deps.dailyCap          max refreshes per rolling 24h (0 disables)
 * @param {boolean} [deps.disabled]       true: never refresh (local runs)
 * @param {() => Promise<object|null>} deps.loadClinic   (clinicId) =>
 *        { ClinicID, ClinicName, PlaceID, HasOwnPhotos, LastGooglePhotoUpdate } | null
 * @param {(clinic) => Promise<{photos:number}>} deps.refreshClinic  one Details call
 * @param {() => Promise<number>} [deps.loadRecentRefreshCount]  clinics refreshed in last 24h
 * @param {(photoId) => void} [deps.hidePhoto]  stop serving a failed photo
 */
function createPhotoRefreshOnFailure({
  dailyCap,
  disabled = false,
  loadClinic,
  refreshClinic,
  loadRecentRefreshCount = async () => 0,
  hidePhoto = hidePhotoFromResponses,
  cooldownMs = COOLDOWN_DAYS * DAY_MS,
  now = Date.now,
  log = console
}) {
  const lastAttemptAt = new Map(); // clinicId -> ms a refresh started
  const inFlight = new Map(); // clinicId -> Set of PhotoIDs that failed
  let refreshTimes = []; // ascending, inside the last 24h

  function pruneWindow() {
    const cutoff = now() - DAY_MS;
    while (refreshTimes.length && refreshTimes[0] <= cutoff) refreshTimes.shift();
  }

  return {
    /**
     * Ask for a clinic's Google photos to be refreshed because one failed.
     * Never throws; resolves to the outcome, for logs and tests:
     * 'disabled' | 'cooldown' | 'in-progress' | 'cap' | 'not-found' |
     * 'no-place-id' | 'own-photos' | 'refreshed' | 'failed'
     *
     * `photoId` is the photo that failed and has no cached copy to show. It is
     * hidden if the clinic turns out to have photos of its own.
     */
    async request(clinicId, { photoId } = {}) {
      const id = Number(clinicId);
      if (disabled || dailyCap === 0) return 'disabled';
      if (!Number.isInteger(id)) return 'not-found';

      const last = lastAttemptAt.get(id);
      if (last !== undefined && now() - last < cooldownMs) return 'cooldown';

      // One lookup per clinic at a time, so the burst of failing photos one
      // gallery page produces turns into a single attempt.
      const waiting = inFlight.get(id);
      if (waiting) {
        if (photoId !== undefined) waiting.add(photoId);
        return 'in-progress';
      }
      const failedPhotos = new Set(photoId === undefined ? [] : [photoId]);
      inFlight.set(id, failedPhotos);

      try {
        const clinic = await loadClinic(id);
        if (!clinic) return 'not-found';
        if (clinic.HasOwnPhotos) {
          failedPhotos.forEach(hidePhoto);
          return 'own-photos';
        }
        if (!clinic.PlaceID) return 'no-place-id';
        if (clinic.LastGooglePhotoUpdate) {
          const updatedAt = new Date(clinic.LastGooglePhotoUpdate).getTime();
          if (now() - updatedAt < cooldownMs) {
            lastAttemptAt.set(id, updatedAt);
            return 'cooldown';
          }
        }

        pruneWindow();
        if (refreshTimes.length >= dailyCap) return 'cap';
        // The cooldown starts only now that a Google call is going to be made.
        refreshTimes.push(now());
        lastAttemptAt.set(id, now());

        const { photos } = await refreshClinic(clinic);
        log.log(`[GLO-144] refreshed Google photos for clinic ${id} after a broken reference (${photos} photos)`);
        return 'refreshed';
      } catch (error) {
        log.warn(`[GLO-144] photo refresh for clinic ${id} failed: ${error.message}`);
        return 'failed';
      } finally {
        inFlight.delete(id);
      }
    },

    /** Reload today's refresh count at boot. Never throws. */
    async hydrate() {
      try {
        const count = Math.min(Number(await loadRecentRefreshCount()) || 0, dailyCap);
        const t = now();
        // Appended: the window is pruned from the front, so it stays ascending.
        refreshTimes = refreshTimes.concat(Array(count).fill(t));
        return count;
      } catch (error) {
        log.warn(`[GLO-144] could not load recent photo refresh count, starting from 0: ${error.message}`);
        return 0;
      }
    },

    stats() {
      pruneWindow();
      return {
        disabled: disabled || dailyCap === 0,
        dailyCap,
        usedLast24h: refreshTimes.length,
        remaining: Math.max(0, dailyCap - refreshTimes.length),
        cooldownDays: cooldownMs / DAY_MS
      };
    }
  };
}

/** The production instance, wired to the database and the refresh job. */
function createDefault() {
  const { sql, db } = require('../db');
  const { refreshClinicPhotos } = require('../jobs/scheduledRefresh');
  const { ownPhotoSql } = require('./sitePhoto');

  return createPhotoRefreshOnFailure({
    dailyCap: parseDailyCap(process.env.PHOTO_REFRESH_ON_FAILURE_DAILY_CAP),
    disabled: String(process.env.DISABLE_SCHEDULED_JOBS).toLowerCase() === 'true',

    async loadClinic(clinicId) {
      const pool = await db.getConnection();
      const result = await pool.request()
        .input('clinicId', sql.Int, clinicId)
        .query(`
          SELECT c.ClinicID, c.ClinicName, c.PlaceID,
            CASE WHEN EXISTS (
              SELECT 1 FROM ClinicPhotos own
              WHERE own.ClinicID = c.ClinicID AND ${ownPhotoSql('own')}
            ) THEN 1 ELSE 0 END AS HasOwnPhotos,
            (SELECT MAX(g.LastUpdated) FROM ClinicPhotos g
             WHERE g.ClinicID = c.ClinicID AND NOT ${ownPhotoSql('g')}) AS LastGooglePhotoUpdate
          FROM Clinics c
          WHERE c.ClinicID = @clinicId
        `);
      return result.recordset[0] || null;
    },

    async refreshClinic(clinic) {
      const pool = await db.getConnection();
      return refreshClinicPhotos(pool, clinic);
    },

    async loadRecentRefreshCount() {
      const pool = await db.getConnection();
      const result = await pool.request().query(`
        SELECT COUNT(DISTINCT ClinicID) AS Refreshed
        FROM ClinicPhotos
        WHERE LastUpdated > DATEADD(hour, -24, GETDATE())
          AND NOT ${ownPhotoSql()}
      `);
      return result.recordset[0]?.Refreshed || 0;
    }
  });
}

let defaultInstance = null;

/** Lazily built so requiring this module (e.g. in tests) touches nothing. */
function photoRefreshOnFailure() {
  if (!defaultInstance) defaultInstance = createDefault();
  return defaultInstance;
}

module.exports = {
  createPhotoRefreshOnFailure,
  photoRefreshOnFailure,
  isBrokenReferenceError,
  parseDailyCap,
  DEFAULT_DAILY_CAP,
  COOLDOWN_DAYS
};
