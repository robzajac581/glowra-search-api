const cron = require('node-cron');
const { sql, db } = require('../db');
const { fetchPlacePhotos } = require('../utils/googlePlaces');
const { expirePhotoCache } = require('../utils/photoCache');
const { requireGooglePlacesApiKey } = require('../utils/photoUrl');
const { unhidePhoto } = require('../utils/hiddenPhotos');
const { tableHasPhotoProvenance, provenanceSql, googleProvenance } = require('../utils/photoProvenance');
const clinicDeletionService = require('../clinic-management/services/clinicDeletionService');

// Photos are no longer refreshed on a schedule. The weekly refresh of every
// clinic was ~75% of ongoing Google cost (one Place Details call per clinic per
// week). A clinic's Google photo references are now refreshed only when the
// photo proxy sees one fail; see utils/photoRefreshOnFailure.js. (GLO-144)
// Ratings are not refreshed on a schedule either: a clinic's rating is
// refreshed when someone views the clinic; see utils/ratingRefreshOnView.js.
// (GLO-145)

/**
 * Initialize scheduled jobs. None of them calls Google.
 * - Deleted clinics cleanup: Daily at 3 AM
 *
 * A startup check logs photo freshness.
 */
function initScheduledJobs() {
  console.log('Initializing scheduled jobs...');
  console.log('  - Ratings: not scheduled; refreshed when a clinic is viewed (GLO-145)');
  console.log('  - Photos: not scheduled; refreshed only when a photo fails (GLO-144)');

  // Initialize deleted clinics cleanup job (runs at 3 AM)
  initDeletedClinicsCleanupJob();

  // Run startup check for overdue jobs (delayed to allow DB connection to establish)
  setTimeout(() => {
    checkAndRunOverdueJobs().catch(error => {
      console.error('Error in startup overdue job check:', error);
    });
  }, 10000); // 10 second delay after startup
}

/**
 * Check if any refresh jobs are overdue and run them
 * This handles the case where the server was down during scheduled times
 * or was redeployed and missed scheduled jobs
 */
async function checkAndRunOverdueJobs() {
  console.log('\n=== Checking for overdue refresh jobs ===');
  
  let pool;
  try {
    pool = await db.getConnection();
    
    // Check when photos were last updated
    const photoResult = await pool.request().query(`
      SELECT TOP 1 LastUpdated 
      FROM ClinicPhotos 
      ORDER BY LastUpdated DESC
    `);
    
    const lastPhotoUpdate = photoResult.recordset[0]?.LastUpdated;
    const now = new Date();
    
    console.log(`Last photo update: ${lastPhotoUpdate ? lastPhotoUpdate.toISOString() : 'Never'}`);

    // Informational only. This used to run refreshAllClinicPhotos() when the
    // newest photo row was >7 days old, i.e. a full Google pass over every
    // clinic triggered by a deploy. Photos now refresh per clinic on failure
    // (GLO-144); the full pass is manual only (POST /api/admin/refresh-photos).
    if (lastPhotoUpdate) {
      const daysSincePhotoUpdate = (now - new Date(lastPhotoUpdate)) / (1000 * 60 * 60 * 24);
      console.log(`Days since last photo update: ${daysSincePhotoUpdate.toFixed(1)} (no automatic full refresh)`);
    }

    console.log('=== Overdue job check completed ===\n');
    
  } catch (error) {
    console.error('Error checking for overdue jobs:', error);
    throw error;
  }
}

/**
 * Delete the given ClinicPhotos rows by PhotoID
 */
async function deletePhotoRows(pool, rows) {
  for (const row of rows) {
    await pool.request()
      .input('photoId', sql.Int, row.PhotoID)
      .query(`DELETE FROM ClinicPhotos WHERE PhotoID = @photoId`);
  }
}

// A clinic "has its own photos" when it has any ClinicPhotos row that did not
// come from Google. Today that is a user upload; website photos (GLO-80/83)
// should be added here once they have a marker. Such clinics are never
// refreshed from Google. (GLO-144)
const OWN_PHOTO_SQL = `PhotoReference LIKE 'user-upload%'`;

/**
 * Refresh one clinic's Google photo references from Google Places.
 * One billable Place Details call. Throws on a Google error before touching
 * any row, so a failed call can never wipe stored photos (GLO-73/GLO-74).
 * Preserves user-uploaded photos and updates Google rows in place so PhotoIDs
 * stay stable across refreshes.
 *
 * A call for a clinic already being refreshed joins that run, so a manual and a
 * refresh-on-failure at the same moment cannot insert duplicate rows. (GLO-154)
 *
 * @returns {Promise<{photos: number}>}
 */
function refreshClinicPhotos(pool, clinic) {
  let running = refreshesInProgress.get(clinic.ClinicID);
  if (!running) {
    running = replaceGooglePhotos(pool, clinic)
      .finally(() => refreshesInProgress.delete(clinic.ClinicID));
    refreshesInProgress.set(clinic.ClinicID, running);
  }
  return running;
}

const refreshesInProgress = new Map(); // ClinicID -> Promise

async function replaceGooglePhotos(pool, clinic) {
  const photos = await fetchPlacePhotos(clinic.PlaceID);

  // Existing Google photo rows, in display order. These are updated in
  // place rather than deleted and re-inserted, so PhotoIDs stay stable -
  // photo URLs already served to browsers/crawlers keep working, and the
  // photo cache (keyed on PhotoID) is not orphaned on every refresh.
  const existingResult = await pool.request()
    .input('clinicId', sql.Int, clinic.ClinicID)
    .query(`
      SELECT PhotoID, PhotoReference
      FROM ClinicPhotos
      WHERE ClinicID = @clinicId AND PhotoReference NOT LIKE 'user-upload%'
      ORDER BY DisplayOrder ASC
    `);
  const existingPhotos = existingResult.recordset;
  const hasProvenance = await tableHasPhotoProvenance(pool, 'ClinicPhotos', { forWrite: true });

  if (!photos || photos.length === 0) {
    console.log(`   ⊘ No photos available for ${clinic.ClinicName}`);
    // Still remove Google photos even if no new ones (preserves user uploads)
    await deletePhotoRows(pool, existingPhotos);
    return { photos: 0 };
  }

  // Get current max display order for user photos (to append Google photos after them)
  const maxOrderResult = await pool.request()
    .input('clinicId', sql.Int, clinic.ClinicID)
    .query(`SELECT ISNULL(MAX(DisplayOrder), -1) as MaxOrder FROM ClinicPhotos WHERE ClinicID = @clinicId AND PhotoReference LIKE 'user-upload%'`);
  const startDisplayOrder = (maxOrderResult.recordset[0]?.MaxOrder ?? -1) + 1;

  // Store Google photos (limit to 20 per clinic)
  const photosToStore = photos.slice(0, 20);

  for (let i = 0; i < photosToStore.length; i++) {
    const photo = photosToStore[i];

    // Extract attribution text from HTML attributions array
    const attributionText = photo.attributions && photo.attributions.length > 0
      ? photo.attributions.join('; ').replace(/<[^>]*>/g, '') // Strip HTML tags
      : null;

    const isPrimary = (startDisplayOrder === 0 && i === 0) ? 1 : 0; // First photo is primary only if no user photos
    const displayOrder = startDisplayOrder + i;
    const existingPhoto = existingPhotos[i];

    if (existingPhoto) {
      const request = pool.request();
      const provenance = provenanceSql(request, hasProvenance, googleProvenance(photo.urls.large));
      await request
        .input('photoId', sql.Int, existingPhoto.PhotoID)
        .input('photoReference', sql.NVarChar(1000), photo.reference)
        // Keyless by construction (parsePhotos). PhotoURL is NOT NULL so it
        // cannot be cleared, but nothing reads it for Google-referenced
        // rows any more - PhotoReference is the authoritative column and
        // the key is spliced in at serve time. See utils/photoUrl.js.
        .input('photoURL', sql.NVarChar(2000), photo.urls.large)
        .input('width', sql.Int, photo.width)
        .input('height', sql.Int, photo.height)
        .input('attributionText', sql.NVarChar(500), attributionText)
        .input('isPrimary', sql.Bit, isPrimary)
        .input('displayOrder', sql.Int, displayOrder)
        .query(`
          UPDATE ClinicPhotos
          SET PhotoReference = @photoReference,
              PhotoURL = @photoURL,
              Width = @width,
              Height = @height,
              AttributionText = @attributionText,
              IsPrimary = @isPrimary,
              DisplayOrder = @displayOrder,
              LastUpdated = GETDATE()${provenance.assignments}
          WHERE PhotoID = @photoId
        `);

      // The row now points at a different Google photo, so anything
      // cached under this PhotoID is out of date. Expire it (rather than
      // delete) so it is refetched but remains usable as a fallback.
      if (existingPhoto.PhotoReference !== photo.reference) {
        await expirePhotoCache(existingPhoto.PhotoID);
        unhidePhoto(existingPhoto.PhotoID);
      }
    } else {
      const request = pool.request();
      const provenance = provenanceSql(request, hasProvenance, googleProvenance(photo.urls.large));
      await request
        .input('clinicId', sql.Int, clinic.ClinicID)
        .input('photoReference', sql.NVarChar(1000), photo.reference)
        // Keyless by construction (parsePhotos); see the UPDATE above.
        .input('photoURL', sql.NVarChar(2000), photo.urls.large)
        .input('width', sql.Int, photo.width)
        .input('height', sql.Int, photo.height)
        .input('attributionText', sql.NVarChar(500), attributionText)
        .input('isPrimary', sql.Bit, isPrimary)
        .input('displayOrder', sql.Int, displayOrder)
        .query(`
          INSERT INTO ClinicPhotos (
            ClinicID, PhotoReference, PhotoURL, Width, Height,
            AttributionText, IsPrimary, DisplayOrder, LastUpdated${provenance.columns}
          ) VALUES (
            @clinicId, @photoReference, @photoURL, @width, @height,
            @attributionText, @isPrimary, @displayOrder, GETDATE()${provenance.values}
          )
        `);
    }
  }

  // Google returned fewer photos than we had stored - drop the leftovers
  await deletePhotoRows(pool, existingPhotos.slice(photosToStore.length));

  return { photos: photosToStore.length };
}

/**
 * Refresh photos for all clinics with PlaceIDs. MANUAL ONLY since GLO-144:
 * reachable from POST /api/admin/refresh-photos (key-protected), never from a
 * schedule or startup. One Place Details call per clinic (~450 calls, ~$8).
 * Clinics with their own (non-Google) photos are skipped.
 */
async function refreshAllClinicPhotos() {
  let pool;

  // Preflight: refuse to start without a usable API key.
  //
  // This is the guard the 2026-10-07 outage needed. The job ran for the first
  // time in a process whose GOOGLE_PLACES_API_KEY was blank, and because
  // nothing checked, it "succeeded" its way through all 3,909 photo rows
  // writing "?key=&photoreference=..." into every one. This makes the check
  // explicit and up front, so the job aborts before touching any row.
  try {
    requireGooglePlacesApiKey('refreshAllClinicPhotos');
  } catch (error) {
    console.error(
      '   ✗ ABORTING photo refresh: GOOGLE_PLACES_API_KEY is empty or unset. ' +
      'No photo rows were touched. Set the environment variable and re-run.'
    );
    return { total: 0, updated: 0, failed: 0, totalPhotos: 0, aborted: 'missing-api-key' };
  }

  try {
    pool = await db.getConnection();

    // Clinics with PlaceIDs and no photos of their own
    const result = await pool.request().query(`
      SELECT c.ClinicID, c.ClinicName, c.PlaceID
      FROM Clinics c
      WHERE c.PlaceID IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM ClinicPhotos own
          WHERE own.ClinicID = c.ClinicID AND own.${OWN_PHOTO_SQL}
        )
      ORDER BY c.ClinicID ASC;
    `);

    const clinics = result.recordset;

    if (clinics.length === 0) {
      console.log('   No clinics with PlaceIDs found');
      return { total: 0, updated: 0, failed: 0 };
    }

    console.log(`   Found ${clinics.length} clinic(s) to refresh photos for`);

    let successCount = 0;
    let failCount = 0;
    let totalPhotosStored = 0;

    for (const clinic of clinics) {
      try {
        // A throw (Google or DB error) is counted as a failure and never
        // reaches the deletion branch, so stored photos survive it.
        const { photos } = await refreshClinicPhotos(pool, clinic);
        if (photos > 0) {
          successCount++;
          totalPhotosStored += photos;
          console.log(`   ✓ Refreshed ${photos} photos for ${clinic.ClinicName}`);
        }

        // Rate limiting delay (200ms between clinics to avoid API rate limits)
        await new Promise(resolve => setTimeout(resolve, 200));
      } catch (error) {
        failCount++;
        console.error(`   ✗ Error refreshing photos for ${clinic.ClinicName}:`, error.message);
      }
    }

    const summary = {
      total: clinics.length,
      updated: successCount,
      failed: failCount,
      totalPhotos: totalPhotosStored
    };

    console.log('\n--- Photo Refresh Summary ---');
    console.log(`Total clinics: ${summary.total}`);
    console.log(`Successfully updated: ${summary.updated}`);
    console.log(`Failed: ${summary.failed}`);
    console.log(`Total photos stored: ${summary.totalPhotos}`);
    console.log('----------------------------\n');

    return summary;

  } catch (error) {
    console.error('Fatal error in refreshAllClinicPhotos:', error);
    throw error;
  }
}

/**
 * Initialize scheduled job to permanently delete clinics older than 30 days
 * Runs daily at 3 AM
 */
function initDeletedClinicsCleanupJob() {
  // Schedule: Run every day at 3 AM (0 3 * * *)
  const cronSchedule = '0 3 * * *';
  
  console.log('Initializing deleted clinics cleanup cron job...');
  console.log(`Schedule: Daily at 3:00 AM (${cronSchedule})`);
  console.log('  - Permanently deletes clinics deleted more than 30 days ago');
  
  const job = cron.schedule(cronSchedule, async () => {
    console.log('\n=== Starting deleted clinics cleanup ===');
    console.log(`Time: ${new Date().toISOString()}`);
    
    try {
      const result = await clinicDeletionService.permanentlyDeleteOldClinics();
      console.log(`✓ ${result.message}`);
      console.log('=== Deleted clinics cleanup completed ===\n');
    } catch (error) {
      console.error('Error in deleted clinics cleanup:', error);
      // Don't crash the app, just log the error
    }
  }, {
    scheduled: true,
    timezone: process.env.TZ || 'America/New_York'
  });
  
  console.log('Deleted clinics cleanup cron job initialized successfully');
  
  return job;
}

module.exports = {
  initScheduledJobs,
  refreshAllClinicPhotos,
  refreshClinicPhotos,
  OWN_PHOTO_SQL,
  checkAndRunOverdueJobs,
  initDeletedClinicsCleanupJob
};

