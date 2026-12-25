/**
 * Website photos (GLO-158): a clinic's own photo, copied from its website.
 *
 * The image lives in ClinicPhotoImages under the sha256 of its bytes. A
 * ClinicPhotos row points at it with PhotoReference `site-image-<hash>` and an
 * empty PhotoURL, so nothing can hot-link the clinic's site by accident, and
 * the link survives a delete and restore, which gives rows new PhotoIDs.
 */

const REFERENCE_PREFIX = 'site-image-';
const HASH = /^[0-9a-f]{64}$/;
const RECHECK_MS = 5 * 60 * 1000;

function siteImageReference(hash) {
  return `${REFERENCE_PREFIX}${hash}`;
}

/** The image hash in a PhotoReference, or null if it is not a website photo. */
function siteImageHash(reference) {
  if (typeof reference !== 'string' || !reference.startsWith(REFERENCE_PREFIX)) return null;
  const hash = reference.slice(REFERENCE_PREFIX.length);
  return HASH.test(hash) ? hash : null;
}

/** Is this draft photo a website photo? Only the attach route sets imageHash. */
function isSiteDraftPhoto(photo) {
  return photo?.source === 'site_og' && HASH.test(photo.imageHash || '');
}

/**
 * SQL condition: the clinic's own photos (its upload, or from its website), as
 * opposed to Google's. Goes by PhotoReference, so it also works on rows that
 * predate the Source column.
 */
function ownPhotoSql(alias) {
  const column = alias ? `${alias}.PhotoReference` : 'PhotoReference';
  return `(${column} LIKE 'user-upload%' OR ${column} LIKE '${REFERENCE_PREFIX}%')`;
}

/** The image type, read from the bytes. Null for anything that isn't a photo. */
function imageType(body) {
  if (!Buffer.isBuffer(body) || body.length < 12) return null;
  if (body.readUIntBE(0, 3) === 0xffd8ff) return 'image/jpeg';
  if (body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (body.toString('latin1', 0, 4) === 'RIFF' && body.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/** An http(s) URL, or null. */
function parseWebUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value.trim());
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

/** An image address with the parts that don't change the image left out. */
function urlKey(value) {
  const url = parseWebUrl(value);
  return url && (url.host + url.pathname + url.search).slice(0, 2000);
}

/** The website a page is on: its host without www. */
function siteHost(value) {
  const url = parseWebUrl(value);
  return url && url.hostname.replace(/^www\./, '');
}

let ready = { value: false, expiresAt: 0 };

/**
 * Has migrations/addSitePhotos.sql been run? "Yes" is remembered for good, "no"
 * for 5 minutes, or not at all with `fresh`. A failed check throws: treating it
 * as "no" could publish a clinic without its photo.
 */
async function sitePhotosReady(poolOrTransaction, { fresh = false } = {}) {
  if (ready.value || (!fresh && Date.now() < ready.expiresAt)) return ready.value;
  const { recordset } = await poolOrTransaction.request().query(`
    SELECT CASE WHEN COL_LENGTH('dbo.DraftPhotos', 'ImageHash') IS NOT NULL
      AND OBJECT_ID('dbo.ClinicPhotoImages', 'U') IS NOT NULL
      AND OBJECT_ID('dbo.ClinicPhotoBlocks', 'U') IS NOT NULL
    THEN 1 ELSE 0 END AS SitePhotosReady
  `);
  ready = { value: recordset[0]?.SitePhotosReady === 1, expiresAt: Date.now() + RECHECK_MS };
  return ready.value;
}

/** Tests only. */
function _resetSitePhotosReady() {
  ready = { value: false, expiresAt: 0 };
}

module.exports = {
  siteImageReference,
  siteImageHash,
  isSiteDraftPhoto,
  ownPhotoSql,
  imageType,
  parseWebUrl,
  urlKey,
  siteHost,
  sitePhotosReady,
  _resetSitePhotosReady
};
