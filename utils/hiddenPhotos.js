/**
 * Google photos hidden at read time (GLO-154).
 *
 * A clinic with photos of its own is never refreshed from Google (GLO-144), so
 * once one of its Google references breaks it would show as broken for good.
 * Such photos are left out of API responses instead. No row is changed or
 * deleted: the list is in memory, so after a restart a broken photo shows until
 * it fails once more.
 */

const hidden = new Set(); // PhotoID

function hidePhoto(photoId) {
  if (Number.isInteger(photoId)) hidden.add(photoId);
}

function unhidePhoto(photoId) {
  hidden.delete(photoId);
}

function isPhotoHidden(photoId) {
  return hidden.has(photoId);
}

/** SQL condition on ClinicPhotos leaving out hidden rows. Only integers get in. */
function visiblePhotoSql() {
  return hidden.size ? `PhotoID NOT IN (${[...hidden].join(', ')})` : '1 = 1';
}

/** Tests only. */
function _resetHiddenPhotos() {
  hidden.clear();
}

module.exports = { hidePhoto, unhidePhoto, isPhotoHidden, visiblePhotoSql, _resetHiddenPhotos };
