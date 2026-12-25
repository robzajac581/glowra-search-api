/**
 * Website photos (GLO-158): attach one to a draft, and take one down for good.
 * Both are admin-only. The public submission route cannot reach either.
 */

const crypto = require('crypto');
const { db, sql } = require('../../db');
const {
  siteImageHash,
  imageType,
  parseWebUrl,
  urlKey,
  siteHost,
  sitePhotosReady
} = require('../../utils/sitePhoto');

/** The pipeline sends an 800px JPEG, usually around 100 KB. The database holds 2 GB. */
const MAX_IMAGE_BYTES = 600 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const CLOSED_STATUSES = ['approved', 'merged', 'rejected'];

/** An error with the HTTP status and code the route should answer with. */
class SitePhotoError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'SitePhotoError';
    this.status = status;
    this.code = code;
  }
}

const invalid = (message) => new SitePhotoError(400, 'invalid_photo', message);

function optionalText(value, name, maxLength) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > maxLength) {
    throw invalid(`${name} must be text of at most ${maxLength} characters`);
  }
  return value;
}

function requiredUrl(value, name, maxLength) {
  const url = parseWebUrl(value);
  if (!url || url.href.length > maxLength) {
    throw invalid(`${name} must be an http(s) URL of at most ${maxLength} characters`);
  }
  return url.href;
}

function optionalSize(value, name) {
  if (value === undefined || value === null) return null;
  if (!Number.isInteger(value) || value < 1 || value > 20000) throw invalid(`${name} must be a whole number of pixels`);
  return value;
}

/** Check the request body and return the photo to store. Throws a 400. */
function parseSitePhoto(body) {
  const { photoData, sourceUrl, pageUrl, fetchedAt, etag, lastModified, width, height } = body || {};

  const prefix = typeof photoData === 'string' && photoData.match(/^data:image\/(?:jpeg|png|webp);base64,/);
  if (!prefix) throw invalid('photoData must be a base64 data URL of a JPEG, PNG or WebP image');
  const image = Buffer.from(photoData.slice(prefix[0].length), 'base64');
  if (image.length > MAX_IMAGE_BYTES) throw invalid(`Image too large. Maximum is ${MAX_IMAGE_BYTES / 1024} KB`);
  const contentType = imageType(image);
  if (!contentType) throw invalid('photoData is not a JPEG, PNG or WebP image');

  const fetched = typeof fetchedAt === 'string' ? new Date(fetchedAt) : new Date(NaN);
  if (Number.isNaN(fetched.getTime()) || fetched.getTime() > Date.now() + DAY_MS || fetched.getUTCFullYear() < 2000) {
    throw invalid('fetchedAt must be the ISO time the image was downloaded');
  }

  return {
    image,
    contentType,
    imageHash: crypto.createHash('sha256').update(image).digest('hex'),
    sourceUrl: requiredUrl(sourceUrl, 'sourceUrl', 2000),
    pageUrl: requiredUrl(pageUrl, 'pageUrl', 1000),
    fetchedAt: fetched,
    sourceETag: optionalText(etag, 'etag', 500),
    sourceLastModified: optionalText(lastModified, 'lastModified', 100),
    width: optionalSize(width, 'width'),
    height: optionalSize(height, 'height')
  };
}

/** Throw a 409 if a takedown covers this photo. Call only when sitePhotosReady. */
async function assertNotBlocked(transaction, { imageHash = null, sourceUrl = null, pageUrl = null }) {
  const { recordset } = await transaction.request()
    .input('imageHash', sql.Char(64), imageHash)
    .input('urlKey', sql.NVarChar(2000), urlKey(sourceUrl))
    .input('siteHost', sql.NVarChar(255), siteHost(pageUrl))
    .query(`
      SELECT TOP 1 BlockID FROM ClinicPhotoBlocks
      WHERE ImageHash = @imageHash OR UrlKey = @urlKey OR SiteHost = @siteHost
    `);
  if (recordset.length > 0) {
    throw new SitePhotoError(409, 'photo_blocked',
      `This photo was taken down and can't be added again (block ${recordset[0].BlockID}). Remove it from the draft.`);
  }
}

async function inTransaction(work) {
  const pool = await db.getConnection();
  if (!(await sitePhotosReady(pool, { fresh: true }))) {
    throw new SitePhotoError(503, 'site_photos_not_set_up',
      'Website photos are not set up: migrations/addSitePhotos.sql has not been run');
  }
  const transaction = new sql.Transaction(pool);
  await transaction.begin();
  try {
    const result = await work(transaction);
    await transaction.commit();
    return result;
  } catch (error) {
    // The first error is the useful one; SQL Server may already have rolled back.
    await transaction.rollback().catch(() => {});
    throw error;
  }
}

/** Attach the clinic's website photo to an open draft, replacing any earlier one. */
async function attachToDraft(draftId, body) {
  const photo = parseSitePhoto(body);

  return inTransaction(async (transaction) => {
    const draft = await transaction.request()
      .input('draftId', sql.Int, draftId)
      .query('SELECT Status FROM ClinicDrafts WHERE DraftID = @draftId');
    if (draft.recordset.length === 0) throw new SitePhotoError(404, 'draft_not_found', 'Draft not found');
    if (CLOSED_STATUSES.includes(draft.recordset[0].Status)) {
      throw new SitePhotoError(409, 'draft_closed', `Draft is already ${draft.recordset[0].Status}`);
    }
    await assertNotBlocked(transaction, photo);

    await transaction.request()
      .input('imageHash', sql.Char(64), photo.imageHash)
      .input('imageData', sql.VarBinary(sql.MAX), photo.image)
      .input('contentType', sql.NVarChar(50), photo.contentType)
      .query(`
        INSERT INTO ClinicPhotoImages (ImageHash, ImageData, ContentType)
        SELECT @imageHash, @imageData, @contentType
        WHERE NOT EXISTS (
          SELECT 1 FROM ClinicPhotoImages WITH (UPDLOCK, HOLDLOCK) WHERE ImageHash = @imageHash
        )
      `);

    await transaction.request()
      .input('draftId', sql.Int, draftId)
      .query('DELETE FROM DraftPhotos WHERE DraftID = @draftId AND ImageHash IS NOT NULL');

    await transaction.request()
      .input('draftId', sql.Int, draftId)
      .input('mimeType', sql.NVarChar(100), photo.contentType)
      .input('fileSize', sql.Int, photo.image.length)
      .input('sourceUrl', sql.NVarChar(2000), photo.sourceUrl)
      .input('pageUrl', sql.NVarChar(1000), photo.pageUrl)
      .input('fetchedAt', sql.DateTime, photo.fetchedAt)
      .input('sourceETag', sql.NVarChar(500), photo.sourceETag)
      .input('sourceLastModified', sql.NVarChar(100), photo.sourceLastModified)
      .input('width', sql.Int, photo.width)
      .input('height', sql.Int, photo.height)
      .input('imageHash', sql.Char(64), photo.imageHash)
      .query(`
        INSERT INTO DraftPhotos (
          DraftID, PhotoType, MimeType, FileSize, IsPrimary, DisplayOrder, Source,
          SourceURL, SourcePageURL, FetchedAt, SourceETag, SourceLastModified, Width, Height, ImageHash
        ) VALUES (
          @draftId, 'clinic', @mimeType, @fileSize, 1, 0, 'site_og',
          @sourceUrl, @pageUrl, @fetchedAt, @sourceETag, @sourceLastModified, @width, @height, @imageHash
        )
      `);

    return { draftId, imageHash: photo.imageHash, bytes: photo.image.length };
  });
}

/**
 * Booking, social, directory and site-builder domains where different
 * businesses can share one host. All their subdomains count too, even where
 * each is one business: refusing there only means one takedown per photo.
 */
const SHARED_DOMAINS = [
  // Booking
  'vagaro.com', 'booksy.com', 'fresha.com', 'styleseat.com', 'schedulicity.com', 'mindbodyonline.com',
  'mindbody.io', 'glossgenius.com', 'joinblvd.com', 'zenoti.com', 'janeapp.com', 'acuityscheduling.com',
  'as.me', 'calendly.com', 'setmore.com', 'simplybook.me', 'squareup.com', 'square.site', 'zocdoc.com',
  'aestheticrecord.com', 'patientnow.com', 'myaestheticspro.com', 'mangomint.com', 'phorest.com', 'genbook.com',
  // Social, link pages and directories
  'facebook.com', 'fb.com', 'instagram.com', 'tiktok.com', 'linkedin.com', 'youtube.com', 'twitter.com', 'x.com',
  'linktr.ee', 'beacons.ai', 'bio.site', 'about.me', 'yelp.com', 'google.com', 'goo.gl', 'realself.com',
  'healthgrades.com', 'groupon.com',
  // Site builders
  'wixsite.com', 'wix.com', 'squarespace.com', 'weebly.com', 'wordpress.com', 'godaddysites.com', 'business.site',
  'myshopify.com', 'webflow.io', 'blogspot.com', 'canva.site', 'carrd.co', 'jimdosite.com', 'webador.com',
  'site123.me', 'strikingly.com', 'duda.co', 'github.io', 'netlify.app', 'vercel.app', 'web.app'
];

function isSharedHost(host) {
  return SHARED_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

// Everywhere a website photo is recorded.
const HOLDINGS = [
  {
    table: 'ClinicPhotos',
    id: 'PhotoID',
    columns: 'PhotoID AS RowID, SourceURL, AttributionURL AS PageURL, PhotoReference, ClinicID',
    where: "PhotoReference LIKE 'site-image-%'"
  },
  {
    table: 'DeletedClinicPhotos',
    id: 'DeletedPhotoID',
    columns: 'DeletedPhotoID AS RowID, SourceURL, AttributionURL AS PageURL, PhotoReference, OriginalClinicID AS ClinicID',
    where: "PhotoReference LIKE 'site-image-%'"
  },
  {
    table: 'DraftPhotos',
    id: 'DraftPhotoID',
    columns: 'DraftPhotoID AS RowID, SourceURL, SourcePageURL AS PageURL, ImageHash',
    where: 'ImageHash IS NOT NULL'
  }
];

/**
 * Remove a website photo everywhere we hold it (live clinics, deleted clinics
 * that could be restored, drafts) and block it from being added again.
 *
 * Name it by `photoId`, or by `sourceUrl` when it is no longer live.
 * `blockSite` also removes and blocks every photo from that clinic's website.
 * It is refused on hosts that many businesses share, and where it would delete
 * other clinics' photos unless `includeOtherClinics` says that is meant.
 */
async function takeDown(
  { photoId, sourceUrl, blockSite = false, includeOtherClinics = false, reason, requestedBy } = {}, blockedBy
) {
  const why = optionalText(reason, 'reason', 1000);
  if (!why || !why.trim()) throw invalid('reason is required');
  const complainant = optionalText(requestedBy, 'requestedBy', 255);
  const byId = photoId !== undefined && photoId !== null;
  if (byId === Boolean(sourceUrl)) throw invalid('Give either photoId or sourceUrl');
  if (byId && (!Number.isInteger(photoId) || photoId < 1)) throw invalid('photoId must be a whole number');
  if (typeof blockSite !== 'boolean') throw invalid('blockSite must be true or false');
  if (typeof includeOtherClinics !== 'boolean') throw invalid('includeOtherClinics must be true or false');
  if (blockSite && !byId) throw invalid('blockSite needs a photoId');
  const givenUrl = byId ? null : requiredUrl(sourceUrl, 'sourceUrl', 2000);

  return inTransaction(async (transaction) => {
    const held = [];
    for (const { table, id, columns, where } of HOLDINGS) {
      const { recordset } = await transaction.request().query(`SELECT ${columns} FROM ${table} WHERE ${where}`);
      for (const row of recordset) {
        held.push({ ...row, table, id, hash: row.ImageHash || siteImageHash(row.PhotoReference) });
      }
    }

    const target = byId ? held.find((row) => row.table === 'ClinicPhotos' && row.RowID === photoId) : null;
    if (byId && !target) throw new SitePhotoError(404, 'photo_not_found', 'No website photo with that photoId');

    const address = urlKey(target ? target.SourceURL : givenUrl);
    const host = blockSite ? siteHost(target.PageURL) : null;
    if (blockSite && !host) throw invalid("This photo's website is not known, so the site can't be blocked");
    if (host && isSharedHost(host)) {
      throw new SitePhotoError(409, 'shared_site',
        `${host} hosts many businesses, so it can't be blocked as a site. Repeat without blockSite to take down this photo.`);
    }
    // No list of shared hosts is complete, and a removal can't be undone.
    if (host && !includeOtherClinics) {
      const others = held.filter((row) => siteHost(row.PageURL) === host
        && row.hash !== target.hash && row.ClinicID !== target.ClinicID);
      if (others.length > 0) {
        throw new SitePhotoError(409, 'site_has_other_photos',
          `Blocking ${host} would also delete ${others.length} other photo(s) from it, on other clinics or drafts. ` +
          'If they all belong to this business, repeat with includeOtherClinics: true.');
      }
    }

    // One file can sit at several addresses, and one address can have served
    // several files: match by address (or site), then by every file that finds.
    const sameSource = (row) => urlKey(row.SourceURL) === address || (host && siteHost(row.PageURL) === host);
    const hashes = new Set(held.filter((row) => row === target || sameSource(row)).map((row) => row.hash));
    const matches = held.filter((row) => hashes.has(row.hash));
    const count = (table) => matches.filter((row) => row.table === table).length;
    const clinicIds = [...new Set(matches.filter((row) => row.table === 'ClinicPhotos').map((row) => row.ClinicID))];

    for (const row of matches) {
      await transaction.request()
        .input('rowId', sql.Int, row.RowID)
        .query(`DELETE FROM ${row.table} WHERE ${row.id} = @rowId`);
    }

    for (const hash of hashes.size ? hashes : [null]) {
      await transaction.request()
        .input('imageHash', sql.Char(64), hash)
        .input('urlKey', sql.NVarChar(2000), address)
        .input('siteHost', sql.NVarChar(255), host)
        .input('clinicId', sql.Int, target ? target.ClinicID : clinicIds[0] ?? null)
        .input('reason', sql.NVarChar(1000), why.trim())
        .input('requestedBy', sql.NVarChar(255), complainant)
        .input('blockedBy', sql.NVarChar(255), blockedBy)
        .query(`
          INSERT INTO ClinicPhotoBlocks (ImageHash, UrlKey, SiteHost, ClinicID, Reason, RequestedBy, BlockedBy)
          VALUES (@imageHash, @urlKey, @siteHost, @clinicId, @reason, @requestedBy, @blockedBy)
        `);
      // Every row that used this file was just deleted.
      if (hash) {
        await transaction.request()
          .input('imageHash', sql.Char(64), hash)
          .query('DELETE FROM ClinicPhotoImages WHERE ImageHash = @imageHash');
      }
    }

    return {
      clinicIds,
      removed: {
        live: count('ClinicPhotos'),
        deletedClinics: count('DeletedClinicPhotos'),
        drafts: count('DraftPhotos')
      },
      blockedSite: host
    };
  });
}

/** The stored image for a hash, or null. */
async function getImage(pool, imageHash) {
  const { recordset } = await pool.request()
    .input('imageHash', sql.Char(64), imageHash)
    .query('SELECT ImageData, ContentType FROM ClinicPhotoImages WHERE ImageHash = @imageHash');
  return recordset[0] || null;
}

module.exports = {
  MAX_IMAGE_BYTES,
  CLOSED_STATUSES,
  SitePhotoError,
  parseSitePhoto,
  assertNotBlocked,
  attachToDraft,
  takeDown,
  getImage
};
