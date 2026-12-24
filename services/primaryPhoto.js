/**
 * The one place that decides which photo is a clinic's primary photo (GLO-80).
 *
 * Two halves, used together:
 *   - primaryPhotoSubquery(): which ClinicPhotos row wins. Best source rung
 *     first (the ladder in "Automatic clinic photo sourcing"), then the
 *     IsPrimary / DisplayOrder choice within that rung.
 *   - resolveClinicPrimaryPhotoUrl(): which URL a client gets for that row,
 *     falling back to GooglePlacesData.Photo (see utils/photoUrl.js).
 */

const { resolvePrimaryPhotoUrl } = require('../utils/photoUrl');
const { tableHasPhotoProvenance } = require('../utils/photoProvenance');
const { visiblePhotoSql } = require('../utils/hiddenPhotos');

// Best first.
const SOURCE_RUNGS = ['owner', 'site_og', 'site_logo', 'mapillary', 'stock', 'google'];

/**
 * ORDER BY terms for ClinicPhotos rows, best photo first. Before the
 * provenance migration there is no Source column, so only the admin ordering
 * applies.
 */
function primaryPhotoOrderSql(hasProvenance) {
  const rung = hasProvenance
    ? `CASE Source ${SOURCE_RUNGS.map((s, i) => `WHEN '${s}' THEN ${i}`).join(' ')} ELSE ${SOURCE_RUNGS.length} END, `
    : '';
  return `${rung}IsPrimary DESC, DisplayOrder ASC, PhotoID ASC`;
}

/** Derived table ranking each clinic's photos; join on RowNum = 1. */
function primaryPhotoSubquery(hasProvenance) {
  return `(
        SELECT ClinicID, PhotoID, PhotoReference, PhotoURL,
          ROW_NUMBER() OVER (PARTITION BY ClinicID ORDER BY ${primaryPhotoOrderSql(hasProvenance)}) as RowNum
        FROM ClinicPhotos
        WHERE ${visiblePhotoSql()}
      )`;
}

/**
 * Best photo URL for a clinic row carrying PrimaryPhotoID,
 * PrimaryPhotoReference, PrimaryPhotoURL and GooglePhoto. Null if none.
 */
function resolveClinicPrimaryPhotoUrl(clinic, { baseURL, size } = {}) {
  return resolvePrimaryPhotoUrl({
    baseURL,
    photoId: clinic.PrimaryPhotoID,
    photoReference: clinic.PrimaryPhotoReference,
    photoUrl: clinic.PrimaryPhotoURL,
    googlePhoto: clinic.GooglePhoto,
    size
  });
}

module.exports = {
  SOURCE_RUNGS,
  primaryPhotoOrderSql,
  primaryPhotoSubquery,
  resolveClinicPrimaryPhotoUrl,
  tableHasPhotoProvenance
};
