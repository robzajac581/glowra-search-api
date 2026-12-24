/**
 * Photo provenance (GLO-80): where each ClinicPhotos row came from.
 *
 * Columns added by migrations/addPhotoProvenance.sql. The code deploys before
 * that migration runs, so every read and write asks tableHasPhotoProvenance()
 * first, the same way utils/procedureIsPromotionalColumn.js does.
 */

const sql = require('mssql');
const { redactApiKey } = require('./photoUrl');

const COLUMNS = ['Source', 'LicenceBasis', 'SourceURL', 'FetchedAt', 'SourceETag', 'SourceLastModified'];
const NEGATIVE_CACHE_TTL_MS = 5 * 60 * 1000;

// table name -> { exists, expiresAt }
const caches = new Map();

/**
 * Does `tableName` have the provenance columns?
 *
 * A "yes" is remembered for the life of the process. A "no" is remembered for
 * 5 minutes on reads and not at all on writes (`forWrite`), so a row written
 * just after the migration is never left on the column default.
 *
 * A failed check throws for writes (better than recording a wrong source) and
 * means "no" for reads (the page still renders).
 *
 * @param {import('mssql').ConnectionPool | import('mssql').Transaction} poolOrTransaction
 * @param {'ClinicPhotos'|'DeletedClinicPhotos'} [tableName]
 * @param {{ forWrite?: boolean }} [options]
 */
async function tableHasPhotoProvenance(poolOrTransaction, tableName = 'ClinicPhotos', { forWrite = false } = {}) {
  const cached = caches.get(tableName);
  if (cached && (cached.exists || (!forWrite && Date.now() < cached.expiresAt))) {
    return cached.exists;
  }

  let exists = false;
  try {
    const request = typeof poolOrTransaction.request === 'function'
      ? poolOrTransaction.request()
      : new sql.Request(poolOrTransaction);
    request.input('provenanceTable', sql.NVarChar(128), tableName);
    const result = await request.query(`
      SELECT COLUMN_NAME
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_NAME = @provenanceTable
        AND COLUMN_NAME IN (${COLUMNS.map((c) => `'${c}'`).join(', ')})
    `);
    const found = new Set(result.recordset.map((row) => row.COLUMN_NAME));
    exists = COLUMNS.every((column) => found.has(column));
  } catch (error) {
    if (forWrite) throw error;
  }

  caches.set(tableName, { exists, expiresAt: Date.now() + NEGATIVE_CACHE_TTL_MS });
  return exists;
}

/** The URL to record as SourceURL: the fetched URL, never with an API key. */
function toSourceUrl(url) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url.trim())) return null;
  return redactApiKey(url.trim()).slice(0, 2000);
}

/**
 * Provenance of a clinic's own photo. `url` is where it was submitted from,
 * when it was given as a URL rather than uploaded.
 */
function ownerProvenance(url) {
  return { source: 'owner', licenceBasis: 'explicit_grant', sourceUrl: toSourceUrl(url) };
}

/**
 * Provenance of a photo from the clinic's own website (GLO-158). The URL is
 * kept exactly as fetched, because takedowns are matched against it.
 */
function siteProvenance({ sourceURL, fetchedAt, sourceETag, sourceLastModified }) {
  return {
    source: 'site_og', licenceBasis: 'implied_og', sourceUrl: sourceURL, fetchedAt, sourceETag, sourceLastModified
  };
}

/** Provenance of a Google Places photo. */
function googleProvenance(url) {
  return { source: 'google', licenceBasis: 'google_live', sourceUrl: toSourceUrl(url) };
}

/**
 * Add the provenance of a row being written to `request` and return the SQL
 * fragments for it. All fragments are empty when the columns do not exist yet.
 *
 * `fetchedAt` defaults to now; pass a stored value to preserve it.
 */
function provenanceSql(request, hasColumns, provenance) {
  if (!hasColumns) return { columns: '', values: '', assignments: '' };

  const {
    source, licenceBasis, sourceUrl = null, fetchedAt, sourceETag = null, sourceLastModified = null
  } = provenance;

  request.input('source', sql.NVarChar(20), source);
  request.input('licenceBasis', sql.NVarChar(20), licenceBasis);
  request.input('sourceUrl', sql.NVarChar(2000), sourceUrl);
  request.input('sourceETag', sql.NVarChar(500), sourceETag);
  request.input('sourceLastModified', sql.NVarChar(100), sourceLastModified);
  let fetchedAtSql = 'GETDATE()';
  if (fetchedAt !== undefined) {
    request.input('fetchedAt', sql.DateTime, fetchedAt);
    fetchedAtSql = '@fetchedAt';
  }

  return {
    columns: `, ${COLUMNS.join(', ')}`,
    values: `, @source, @licenceBasis, @sourceUrl, ${fetchedAtSql}, @sourceETag, @sourceLastModified`,
    assignments: `,
              Source = @source,
              LicenceBasis = @licenceBasis,
              SourceURL = @sourceUrl,
              FetchedAt = ${fetchedAtSql},
              SourceETag = @sourceETag,
              SourceLastModified = @sourceLastModified`
  };
}

/** Provenance stored on a row (SELECT *), or classified from its reference. */
function provenanceOfRow(row) {
  if (row.Source) {
    return {
      source: row.Source,
      licenceBasis: row.LicenceBasis,
      sourceUrl: row.SourceURL,
      fetchedAt: row.FetchedAt,
      sourceETag: row.SourceETag,
      sourceLastModified: row.SourceLastModified
    };
  }
  const own = String(row.PhotoReference || '').startsWith('user-upload');
  return { ...(own ? ownerProvenance(row.PhotoURL) : googleProvenance(null)), fetchedAt: row.LastUpdated };
}

/** Reset the cache. Tests only. */
function _resetPhotoProvenanceCache() {
  caches.clear();
}

module.exports = {
  COLUMNS,
  tableHasPhotoProvenance,
  toSourceUrl,
  ownerProvenance,
  siteProvenance,
  googleProvenance,
  provenanceSql,
  provenanceOfRow,
  _resetPhotoProvenanceCache
};
