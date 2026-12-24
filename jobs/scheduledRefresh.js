const cron = require('node-cron');
const { sql, db } = require('../db');
const { batchFetchPlaceDetails, fetchPlacePhotos, RATING_ONLY_FIELDS } = require('../utils/googlePlaces');
const { expirePhotoCache } = require('../utils/photoCache');
const { requireGooglePlacesApiKey } = require('../utils/photoUrl');
const { tableHasPhotoProvenance, provenanceSql, googleProvenance } = require('../utils/photoProvenance');
const clinicDeletionService = require('../clinic-management/services/clinicDeletionService');

// Photos are no longer refreshed on a schedule. The weekly refresh of every
// clinic was ~75% of ongoing Google cost (one Place Details call per clinic per
// week). A clinic's Google photo references are now refreshed only when the
// photo proxy sees one fail; see utils/photoRefreshOnFailure.js. (GLO-144)
// Ratings: each clinic is refreshed once its LastRatingUpdate is older than
// this. Was 1 (every clinic, every day), which was ~$215/month of Place Details
// + Atmosphere Data on the October 2026 Google invoice. Ratings move slowly.
const RATING_REFRESH_INTERVAL_DAYS = 30;
// Hard ceiling on Places calls per nightly rating run. A steady state needs
// ~clinics/30 (about 15); the cap bounds the cost of a mass-stale event, e.g.
// many new clinics or a column reset, at ~50 calls/day.
const RATING_REFRESH_MAX_PER_RUN = Number.parseInt(process.env.RATING_REFRESH_MAX_PER_RUN, 10) > 0
  ? Number.parseInt(process.env.RATING_REFRESH_MAX_PER_RUN, 10)
  : 50;

/**
 * Scheduled job to refresh Google Places ratings
 * - Ratings: nightly at 2 AM, but only clinics whose rating is older than
 *   RATING_REFRESH_INTERVAL_DAYS (30), at most RATING_REFRESH_MAX_PER_RUN per night
 * - Photos: NOT scheduled. Refreshed per clinic only when a photo fails
 *   (utils/photoRefreshOnFailure.js, GLO-144)
 * - Deleted clinics cleanup: Daily at 3 AM
 *
 * A startup check logs photo freshness but makes no Google calls.
 */
function initRatingRefreshJob() {
  // Schedule: Run every day at 2 AM (0 2 * * *)
  // Format: minute hour day month dayOfWeek
  const cronSchedule = '0 2 * * *';
  
  console.log('Initializing rating refresh cron job...');
  console.log(`Schedule: Daily at 2:00 AM (${cronSchedule})`);
  console.log(`  - Ratings: clinics older than ${RATING_REFRESH_INTERVAL_DAYS} days, max ${RATING_REFRESH_MAX_PER_RUN}/night`);
  console.log('  - Photos: not scheduled; refreshed only when a photo fails (GLO-144)');
  
  // Initialize deleted clinics cleanup job (runs at 3 AM)
  initDeletedClinicsCleanupJob();

  // Run startup check for overdue jobs (delayed to allow DB connection to establish)
  setTimeout(() => {
    checkAndRunOverdueJobs().catch(error => {
      console.error('Error in startup overdue job check:', error);
    });
  }, 10000); // 10 second delay after startup

  const job = cron.schedule(cronSchedule, async () => {
    console.log('\n=== Starting scheduled rating refresh ===');
    console.log(`Time: ${new Date().toISOString()}`);

    try {
      // Only clinics whose rating has gone stale (monthly cadence per clinic)
      await refreshAllClinicRatings();
      // No weekly photo refresh (GLO-144): photos refresh on failure only.
    } catch (error) {
      console.error('Error in scheduled refresh:', error);
      // Don't crash the app, just log the error
    }

    console.log('=== Scheduled refresh completed ===\n');
  }, {
    scheduled: true,
    timezone: process.env.TZ || 'America/New_York' // Use environment timezone or default to EST
  });

  console.log('Rating refresh cron job initialized successfully');
  
  return job;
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

    // Ratings are NOT refreshed at startup. Deploys are frequent, and the
    // nightly run already picks up every clinic past its interval, so a boot
    // check would only re-spend on the same stale rows after each deploy.

    console.log('=== Overdue job check completed ===\n');
    
  } catch (error) {
    console.error('Error checking for overdue jobs:', error);
    throw error;
  }
}

/**
 * Main function to refresh ratings for all clinics
 */
async function refreshAllClinicRatings({
  staleAfterDays = RATING_REFRESH_INTERVAL_DAYS,
  maxClinics = RATING_REFRESH_MAX_PER_RUN
} = {}) {
  let pool;
  
  try {
    pool = await db.getConnection();
    
    // Clinics with a PlaceID whose rating is missing or older than the
    // interval, stalest first, capped per run.
    const result = await pool.request()
      .input('staleAfterDays', sql.Int, staleAfterDays)
      .input('maxClinics', sql.Int, maxClinics)
      .query(`
      SELECT TOP (@maxClinics) ClinicID, ClinicName, PlaceID, LastRatingUpdate
      FROM Clinics
      WHERE PlaceID IS NOT NULL
        AND (LastRatingUpdate IS NULL
             OR LastRatingUpdate < DATEADD(day, -@staleAfterDays, GETDATE()))
      -- T-SQL has no NULLS FIRST. This query previously used it, so it threw
      -- "Incorrect syntax near 'NULLS'" on every run and the whole rating
      -- refresh aborted here, before a single Places call. The error was
      -- swallowed by the caller's catch, so the job looked healthy. (GLO-73)
      ORDER BY CASE WHEN LastRatingUpdate IS NULL THEN 0 ELSE 1 END ASC,
               LastRatingUpdate ASC;
    `);

    const clinics = result.recordset;
    
    if (clinics.length === 0) {
      console.log(`No clinic ratings older than ${staleAfterDays} days - nothing to refresh`);
      return {
        total: 0,
        updated: 0,
        failed: 0
      };
    }

    console.log(`Found ${clinics.length} clinic(s) with ratings older than ${staleAfterDays} days (cap ${maxClinics})`);

    // Extract place IDs
    const placeIds = clinics.map(c => c.PlaceID);

    // Batch fetch with rate limiting
    // Process 10 at a time with 500ms delay to avoid rate limits
    console.log('Fetching data from Google Places API...');
    // RATING_ONLY_FIELDS: this job persists only the rating, review count and
    // reviews. opening_hours / business_status were being requested and then
    // discarded, which added the Contact Data SKU to every call for nothing.
    const results = await batchFetchPlaceDetails(placeIds, 10, 500, RATING_ONLY_FIELDS);

    // Track statistics
    let successCount = 0;
    let failCount = 0;
    let skippedCount = 0;
    let noRatingCount = 0;

    // Update database with results
    console.log('Updating database...');
    
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      const clinic = clinics[i];

      if (result.data && !result.error) {
        // A Place Details call can succeed and still carry no rating - an
        // unreviewed business, or a PlaceID that resolves to a street address
        // rather than a listing. Writing that through would blank an existing
        // rating AND stamp LastRatingUpdate, marking the clinic "freshly
        // refreshed" with no data, so nothing ever flags it. Treat it as a
        // no-data outcome instead: leave the row untouched and leave the
        // timestamp alone, so the gap stays visible. (GLO-73)
        if (result.data.rating === null || result.data.rating === undefined) {
          noRatingCount++;
          console.log(`⊘ No rating available from Google for clinic ${clinic.ClinicID} (${clinic.ClinicName})`);
          continue;
        }

        try {
          const reviewsJSON = JSON.stringify(result.data.reviews);

          const updateRequest = pool.request();
          updateRequest.input('clinicId', sql.Int, clinic.ClinicID);
          updateRequest.input('rating', sql.Decimal(2, 1), result.data.rating);
          updateRequest.input('reviewCount', sql.Int, result.data.reviewCount);
          updateRequest.input('reviewsJSON', sql.NVarChar(sql.MAX), reviewsJSON);
          updateRequest.input('lastUpdate', sql.DateTime, new Date());

          // LastRatingUpdate is set in the same statement as the rating, so it
          // can only advance on a successful write.
          await updateRequest.query(`
            UPDATE Clinics
            SET GoogleRating = @rating,
                GoogleReviewCount = @reviewCount,
                GoogleReviewsJSON = @reviewsJSON,
                LastRatingUpdate = @lastUpdate
            WHERE ClinicID = @clinicId;
          `);

          successCount++;
          console.log(`✓ Updated clinic ${clinic.ClinicID} (${clinic.ClinicName}): ${result.data.rating} stars, ${result.data.reviewCount} reviews`);
        } catch (dbError) {
          failCount++;
          console.error(`✗ Database error for clinic ${clinic.ClinicID}:`, dbError.message);
        }
      } else {
        // API fetch failed
        if (result.error && result.error.includes('NOT_FOUND')) {
          skippedCount++;
          console.log(`⊘ Skipped clinic ${clinic.ClinicID} (${clinic.ClinicName}): Place not found`);
        } else {
          failCount++;
          console.error(`✗ API error for clinic ${clinic.ClinicID} (${clinic.ClinicName}):`, result.error);
        }
      }
    }

    const summary = {
      total: clinics.length,
      updated: successCount,
      failed: failCount,
      skipped: skippedCount,
      noRatingAvailable: noRatingCount
    };

    console.log('\n--- Refresh Summary ---');
    console.log(`Total clinics: ${summary.total}`);
    console.log(`Successfully updated: ${summary.updated}`);
    console.log(`Failed: ${summary.failed}`);
    console.log(`Skipped (place not found): ${summary.skipped}`);
    console.log(`No rating available from Google: ${summary.noRatingAvailable}`);
    console.log('----------------------\n');

    return summary;
  } catch (error) {
    console.error('Fatal error in refreshAllClinicRatings:', error);
    throw error;
  }
}

/**
 * Manual trigger function (useful for testing or manual runs)
 */
async function manualRefresh() {
  console.log('Manual rating refresh triggered');
  try {
    const result = await refreshAllClinicRatings();
    return result;
  } catch (error) {
    console.error('Manual refresh failed:', error);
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
 * @returns {Promise<{photos: number}>}
 */
async function refreshClinicPhotos(pool, clinic) {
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
  initRatingRefreshJob,
  refreshAllClinicRatings,
  refreshAllClinicPhotos,
  refreshClinicPhotos,
  OWN_PHOTO_SQL,
  checkAndRunOverdueJobs,
  manualRefresh,
  initDeletedClinicsCleanupJob
};

