// app.js
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { sql, db } = require('./db');
const { batchFetchPlaceDetails } = require('./utils/googlePlaces');
const { initScheduledJobs, refreshAllClinicPhotos } = require('./jobs/scheduledRefresh');
const clinicManagementRouter = require('./clinic-management');
const { checkApiKeyConfig, apiKeyAuth } = require('./clinic-management/middleware/auth');
const { calculateDistance, geocodeLocation, parseLocationInput, isLikelyGeographicLocationString, findMetroArea, stateMatches } = require('./utils/locationUtils');
const { normalizeCategory } = require('./utils/categoryNormalizer');
const { mergeAddressForResponse } = require('./utils/addressUtils');
const { fetchIndexableClinics } = require('./services/indexableClinics');
const {
  proceduresTableHasPriceUnitColumn,
  innerProcedurePriceUnitSelectSql
} = require('./utils/procedurePriceUnitColumn');
const {
  proceduresTableHasIsPromotionalColumn,
  innerProcedureIsPromotionalSelectSql
} = require('./utils/procedureIsPromotionalColumn');
const { matchesProcedureSearch, matchesClinicNameSearch, calculateRelevanceScore } = require('./utils/searchUtils');
const app = express();
const port = process.env.PORT || 3001;

// Load environment configuration
require('dotenv').config();

// Determine allowed origins based on environment
const allowedOrigins = process.env.NODE_ENV === 'production'
  ? [
      'https://glowra.com',
      'https://www.glowra.com',
      'https://glowra-fe.vercel.app',
      'https://glowra-search-api.onrender.com', // Allow Swagger UI from production
    ]
  : [
      'http://localhost:3000',
      'http://localhost:3001',
      'http://localhost:5173', // Vite default
      'https://glowra.com',
      'https://www.glowra.com',
      'https://glowra-fe.vercel.app',
      'https://glowra-search-api.onrender.com', // Allow production testing
    ];

const corsOptions = {
  origin: function (origin, callback) {
    // Allow requests with no origin (like mobile apps, Postman, curl)
    if (!origin) return callback(null, true);
    
    if (allowedOrigins.indexOf(origin) !== -1 || origin.includes('vercel.app')) {
      callback(null, true);
    } else {
      console.log('Blocked by CORS:', origin);
      callback(new Error('Not allowed by CORS'));
    }
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-API-Key', 'X-Submitted-By', 'X-Reviewed-By'],
  credentials: true,
};

// Trust proxy headers (required for proper protocol detection behind proxies like Render, Heroku, etc.)
app.set('trust proxy', true);

app.use(cors(corsOptions));

// Crawl rules for this host (www.glowra.com has its own robots.txt). Photo URLs
// are off limits because an uncached one is a billed Google call. The rest of the
// API stays open: search engines need it to render our clinic pages.
app.get('/robots.txt', (req, res) => {
  res.set('Cache-Control', 'public, max-age=3600');
  res.type('text/plain').send('User-agent: *\nDisallow: /api/photos/\n');
});

// Increase JSON body size limit to support base64 image uploads
// Base64 encoding increases file size by ~33%, so 15MB covers 10MB files
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ limit: '15mb', extended: true }));

// Photo cache configuration (shared with the refresh job so cache keys match)
const { PHOTO_CACHE_DIR, PHOTO_CACHE_DURATION, PHOTO_SIZES, cacheKeyForPhoto, photoCacheStore } = require('./utils/photoCache');
const { photoBudget } = require('./utils/googlePhotoBudget');
const { logBilledPhotoFetch, logBlockedPhotoFetch } = require('./utils/photoCallerLog');
const { mayNotBillPhoto } = require('./utils/outdatedBrowser');
// GLO-144: Google photo references are refreshed only when one breaks.
const { photoRefreshOnFailure, isBrokenReferenceError } = require('./utils/photoRefreshOnFailure');
const { isPhotoHidden, visiblePhotoSql } = require('./utils/hiddenPhotos');
const { siteImageHash, imageType } = require('./utils/sitePhoto');
const { getImage: getSiteImage } = require('./clinic-management/services/sitePhotoService');

/**
 * A Google photo fetch failed. If the reference itself is broken (expired or
 * invalid), ask for the clinic's references to be refreshed. Fire and forget:
 * the refresher enforces the per-clinic cooldown, the daily cap and the
 * own-photos skip, and never throws.
 */
function requestPhotoRefreshIfBroken(clinicId, fetchError, photoId) {
  if (clinicId == null || !isBrokenReferenceError(fetchError)) return;
  photoRefreshOnFailure().request(clinicId, { photoId })
    .then((outcome) => console.log(`[GLO-144] broken photo reference for clinic ${clinicId}: ${outcome}`))
    .catch(() => {});
}

// GLO-145: Google ratings are refreshed only when a clinic is viewed.
const { ratingRefreshOnView } = require('./utils/ratingRefreshOnView');

/**
 * Queue a background rating refresh for a viewed clinic. Call after the response
 * is sent: fire and forget, never throws. Freshness, bots, the 30-day cooldown
 * and the daily cap are all enforced by the refresher.
 */
function requestRatingRefresh(clinic, req) {
  if (req.method !== 'GET') return; // Express also routes HEAD here
  ratingRefreshOnView()
    .request(clinic, { userAgent: req.get('user-agent') })
    .catch(() => {});
}

// Serve-time photo URL construction. The Google Places API key is a credential
// read from the environment per request, never a value stored in a column and
// never a value serialised into a response. See utils/photoUrl.js.
const {
  MissingPlacesApiKeyError,
  isGooglePhotoReference,
  buildGooglePhotoUrl,
  isDirectlyServablePhotoUrl,
  redactApiKey
} = require('./utils/photoUrl');
// Which photo is a clinic's primary one is decided in one place (GLO-80).
const {
  primaryPhotoOrderSql,
  primaryPhotoSubquery,
  resolveClinicPrimaryPhotoUrl,
  tableHasPhotoProvenance
} = require('./services/primaryPhoto');

// Ensure cache directory exists
(async () => {
  try {
    await fs.mkdir(PHOTO_CACHE_DIR, { recursive: true });
    console.log('Photo cache directory initialized');
  } catch (error) {
    console.error('Failed to create photo cache directory:', error);
  }
})();

/**
 * Optional procedure price unit suffix (e.g. "/unit", "/session"). Omit when empty.
 * @param {unknown} raw
 * @returns {Record<string, string>}
 */
function optionalPriceUnit(raw) {
  if (raw == null) return {};
  const s = String(raw).trim();
  return s ? { priceUnit: s } : {};
}

/**
 * GLO-72 promotional flag, as a spreadable fragment.
 *
 * THREE states, and the encoding preserves all three:
 *
 *   isPromotional: true   -- assessed, the price is conditional
 *   isPromotional: false  -- assessed, the price is the standard rate
 *   (key absent)          -- NOT ASSESSED
 *
 * Absence is the "unknown" state rather than a fourth encoding, matching
 * optionalPriceUnit() above and keeping the ~444 pre-extractor clinics from
 * paying any payload cost at all for a field that says nothing about them.
 * That matters most on /api/clinics/search-index, which carries one object per
 * procedure across the whole catalogue and took search down on 2026-09-30 by
 * being too wide (GLO-69) -- only the handful of assessed rows add bytes here.
 *
 * Consumers must badge on `=== true` only. Treating a missing key as false is
 * the exact error the nullable column exists to prevent.
 *
 * @param {unknown} raw - BIT column value: true, false, or null
 * @returns {Record<string, boolean>}
 */
function optionalIsPromotional(raw) {
  if (raw === null || raw === undefined) return {};
  return { isPromotional: raw === true || raw === 1 };
}

/**
 * Provider Photo Endpoint - Serves provider photos from database
 * GET /api/provider-photos/:providerId
 * 
 * This endpoint:
 * - Serves provider photos stored as binary data in the database
 * - Works in production without requiring filesystem access
 * - Caches photos for 7 days for better performance
 * - Returns actual image binary data with proper content type
 */
app.get('/api/provider-photos/:providerId', async (req, res) => {
  let pool;
  try {
    const { providerId } = req.params;
    
    // Validate provider ID
    if (!providerId || isNaN(parseInt(providerId))) {
      return res.status(400).json({ error: 'Invalid provider ID' });
    }

    pool = await db.getConnection();
    if (!pool) {
      throw new Error('Could not establish database connection');
    }

    const request = pool.request();
    request.input('providerId', sql.Int, parseInt(providerId));

    const result = await request.query(`
      SELECT 
        PhotoData,
        PhotoContentType,
        ProviderName
      FROM Providers
      WHERE ProviderID = @providerId AND PhotoData IS NOT NULL
    `);

    if (result.recordset.length === 0 || !result.recordset[0].PhotoData) {
      return res.status(404).json({ error: 'Photo not found for this provider' });
    }

    const photo = result.recordset[0];
    const contentType = photo.PhotoContentType || 'image/jpeg';
    
    // Set cache headers (7 days)
    res.set({
      'Content-Type': contentType,
      'Cache-Control': 'public, max-age=604800', // 7 days
      'ETag': `"${Buffer.from(photo.PhotoData).toString('base64', 0, 32)}"`,
      'Content-Length': photo.PhotoData.length
    });

    // Send binary image data
    res.send(photo.PhotoData);
  } catch (error) {
    console.error('Error serving provider photo:', error);
    res.status(500).json({ error: 'Failed to retrieve photo' });
  }
});

/**
 * Response when we won't call Google for a photo: an expired cached copy if
 * there is one, otherwise a 503 the frontend renders as its placeholder. The
 * 503 is never cached downstream, so photos return once the reason is gone.
 */
async function sendPhotoWithoutGoogle(res, { cacheFilePath, staleCache, cacheKey }, { headers, reason, retryAfter }) {
  if (staleCache) {
    try {
      const stalePhoto = await fs.readFile(cacheFilePath);
      res.set({
        'Content-Type': staleCache.meta.contentType || 'image/jpeg',
        'Cache-Control': 'public, max-age=300',
        'X-Cache': 'STALE',
        ...headers,
        'Last-Modified': staleCache.stats.mtime.toUTCString(),
        'ETag': `"${cacheKey}-stale"`
      });
      photoCacheStore.touch(cacheKey);
      return res.send(stalePhoto);
    } catch (staleReadError) {
      // Fall through to the 503.
    }
  }
  if (retryAfter !== undefined) res.set('Retry-After', String(retryAfter));
  return res.status(503)
    .set({ 'Cache-Control': 'no-store', ...headers })
    .json({ error: 'Photo temporarily unavailable', reason });
}

/** A website photo (GLO-158), from our own database. Cached a day, so a takedown reaches browsers soon. */
async function sendSitePhoto(res, pool, imageHash) {
  const image = await getSiteImage(pool, imageHash);
  if (!image) return res.status(404).json({ error: 'Photo not found' });
  res.set({
    'Content-Type': image.ContentType,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'public, max-age=86400',
    'ETag': `"${imageHash}"`
  });
  return res.send(image.ImageData);
}

/**
 * The type to serve a non-Google photo URL's response as. Throws if it isn't an
 * image, so a web page (or an SVG, which can carry script) is never cached or
 * served from this host.
 */
function fetchedImageType(header, body) {
  if (/^image\/(jpe?g|png|webp|gif|avif)\s*(;|$)/i.test(header || '')) return header;
  const type = imageType(body); // some hosts send images as application/octet-stream
  if (!type) throw new Error(`photo URL returned "${header}", not an image`);
  return type;
}

/** The Google photo budget (GLO-76) is spent. */
function sendPhotoBudgetExhausted(res, cache) {
  return sendPhotoWithoutGoogle(res, cache, {
    headers: { 'X-Photo-Budget': 'exhausted' },
    reason: 'photo_budget_exhausted',
    retryAfter: photoBudget.retryAfterSeconds()
  });
}

/** The caller is not one we pay Google for (utils/outdatedBrowser.js). */
function sendPhotoBlocked(req, res, photoId, cache) {
  logBlockedPhotoFetch(req, photoId);
  return sendPhotoWithoutGoogle(res, cache, {
    headers: { 'X-Photo-Blocked': 'outdated-browser' },
    reason: 'outdated_browser'
  });
}

/**
 * Photo Proxy Endpoint - Handles a clinic's primary photo with caching
 * GET /api/photos/clinic/:clinicId
 *
 * This endpoint:
 * - Resolves the clinic's primary photo and proxies it, so the frontend never
 *   talks to Google directly and never sees the API key
 * - Builds the Google URL from PhotoReference *at request time*; it used to
 *   fetch whatever full URL was stored in PhotoURL, which is why it returned
 *   403 for every clinic after the GLO-73 refresh wrote a blank key into the
 *   stored URLs
 * - Caches images locally for 7 days, under the same PhotoID+size key the
 *   /api/photos/proxy/:photoId endpoint uses, so the two share cache entries
 *   instead of each holding a private copy
 * - Returns actual image binary data with proper headers
 */
app.get('/api/photos/clinic/:clinicId', async (req, res) => {
  let pool;
  try {
    const { clinicId } = req.params;
    
    // Validate clinic ID
    if (!clinicId || isNaN(parseInt(clinicId))) {
      return res.status(400).json({ error: 'Invalid clinic ID' });
    }

    pool = await db.getConnection();
    if (!pool) {
      throw new Error('Could not establish database connection');
    }

    const request = pool.request();
    request.input('clinicId', sql.Int, parseInt(clinicId));
    const hasProvenance = await tableHasPhotoProvenance(pool);

    // Fetch the photo *inputs* for this clinic's primary photo. Note what is
    // not selected: a ready-made URL. PhotoURL is still read, but only as the
    // authoritative value for rows that have no Google reference (user
    // uploads); for Google rows the reference is what matters.
    const result = await request.query(`
      SELECT
        c.ClinicID,
        c.ClinicName,
        cp.PhotoID as PrimaryPhotoID,
        cp.PhotoReference as PrimaryPhotoReference,
        cp.PhotoURL as PrimaryPhotoURL,
        g.Photo as GooglePhoto
      FROM Clinics c
      LEFT JOIN GooglePlacesData g ON c.ClinicID = g.ClinicID
      LEFT JOIN ${primaryPhotoSubquery(hasProvenance)} cp ON c.ClinicID = cp.ClinicID AND cp.RowNum = 1
      WHERE c.ClinicID = @clinicId
    `);

    if (result.recordset.length === 0) {
      return res.status(404).json({ error: 'Clinic not found' });
    }

    const clinic = result.recordset[0];

    // Resolve what to fetch, in the same preference order the search-index
    // payload uses: Google reference -> directly servable stored URL -> none.
    const imageHash = siteImageHash(clinic.PrimaryPhotoReference);
    if (imageHash) return await sendSitePhoto(res, pool, imageHash);

    let photoURL = null;
    let isGooglePhoto = false;
    // The PhotoID the resolved photo actually came from, or null when it came
    // from GooglePlacesData.Photo (which has no ClinicPhotos row behind it).
    let cachePhotoId = null;

    if (isGooglePhotoReference(clinic.PrimaryPhotoReference)) {
      try {
        photoURL = buildGooglePhotoUrl(clinic.PrimaryPhotoReference, {
          size: 'large',
          context: `clinic ${clinic.ClinicID} primary photo`
        });
        isGooglePhoto = true;
      } catch (error) {
        // The guard in utils/photoUrl.js has already logged loudly. A blank
        // key is an operator problem, not a missing photo, so say 503 rather
        // than pretending the clinic has no picture.
        if (error instanceof MissingPlacesApiKeyError) {
          return res.status(503).json({
            error: 'Photo service not configured',
            message: 'GOOGLE_PLACES_API_KEY is not set on this server'
          });
        }
        throw error;
      }
    } else if (isDirectlyServablePhotoUrl(clinic.PrimaryPhotoURL)) {
      photoURL = clinic.PrimaryPhotoURL.trim();
    } else if (isDirectlyServablePhotoUrl(clinic.GooglePhoto)) {
      photoURL = clinic.GooglePhoto.trim();
    }

    if (!photoURL) {
      // The defined fallback for a row with neither a usable reference nor a
      // usable URL. A 404 lets the frontend render its placeholder; serving a
      // URL we know is broken would render a broken-image tile instead.
      return res.status(404).json({ error: 'No photo available for this clinic' });
    }

    // Cache key: PhotoID + size for a ClinicPhotos-backed photo, so this
    // endpoint shares entries with /api/photos/proxy/:photoId and so the
    // refresh job's expirePhotoCache(photoId) actually invalidates what we
    // serve. It used to be md5 of the full URL, which embedded the API key -
    // meaning every key rotation silently orphaned the entire cache, and the
    // two endpoints never shared a byte. Clinics whose photo comes from
    // GooglePlacesData.Photo have no PhotoID, so they fall back to hashing
    // the (keyless, by isDirectlyServablePhotoUrl) URL.
    const cacheKey = clinic.PrimaryPhotoID != null
      ? cacheKeyForPhoto(clinic.PrimaryPhotoID, 'large')
      : crypto.createHash('md5').update(photoURL).digest('hex');
    const cacheFilePath = path.join(PHOTO_CACHE_DIR, `${cacheKey}.jpg`);
    const cacheMetaPath = path.join(PHOTO_CACHE_DIR, `${cacheKey}.meta.json`);

    // Check if cached version exists and is fresh
    let cachedPhoto = null;
    let staleCache = null; // expired copy, served if the photo budget is exhausted
    try {
      const stats = await fs.stat(cacheFilePath);
      const meta = JSON.parse(await fs.readFile(cacheMetaPath, 'utf-8'));

      const cacheAge = Date.now() - stats.mtimeMs;

      if (cacheAge < PHOTO_CACHE_DURATION) {
        cachedPhoto = await fs.readFile(cacheFilePath);

        // Serve cached image
        res.set({
          'Content-Type': meta.contentType || 'image/jpeg',
          'Cache-Control': 'public, max-age=604800', // 7 days
          'X-Cache': 'HIT',
          'Last-Modified': stats.mtime.toUTCString(),
          'ETag': `"${cacheKey}"`
        });

        photoCacheStore.touch(cacheKey);
        return res.send(cachedPhoto);
      }
      staleCache = { stats, meta };
    } catch (error) {
      // Cache miss or expired - continue to fetch from Google
    }

    if (isGooglePhoto && mayNotBillPhoto(req)) {
      return sendPhotoBlocked(req, res, clinic.PrimaryPhotoID, { cacheFilePath, staleCache, cacheKey });
    }
    // GLO-76: every Google fetch is billed; stop at the configured budget.
    if (isGooglePhoto && !photoBudget.tryAcquire()) {
      return sendPhotoBudgetExhausted(res, { cacheFilePath, staleCache, cacheKey });
    }
    if (isGooglePhoto) logBilledPhotoFetch(req, clinic.PrimaryPhotoID);

    // Fetch from Google Places API with authentication
    // The photoURL already contains the photo reference and API key
    try {
      const response = await axios.get(photoURL, {
        responseType: 'arraybuffer',
        timeout: 15000, // 15 second timeout
        maxRedirects: 5
      });

      const imageBuffer = Buffer.from(response.data);
      const contentType = isGooglePhoto
        ? response.headers['content-type'] || 'image/jpeg'
        : fetchedImageType(response.headers['content-type'], imageBuffer);

      // Cache the image. Never throws: if the save fails, the image is still sent.
      await photoCacheStore.store(cacheKey, imageBuffer, {
        contentType,
        clinicId: clinic.ClinicID,
        clinicName: clinic.ClinicName,
        cachedAt: new Date().toISOString()
      });

      // Serve the image
      res.set({
        'Content-Type': contentType,
        'Cache-Control': 'public, max-age=604800', // 7 days
        'X-Cache': 'MISS',
        'ETag': `"${cacheKey}"`
      });

      return res.send(imageBuffer);

    } catch (fetchError) {
      console.error(`Failed to fetch photo for clinic ${clinicId}:`, fetchError.message);
      // A photo with a stale cached copy still shows elsewhere, so it is not
      // reported as hideable.
      if (isGooglePhoto) {
        requestPhotoRefreshIfBroken(clinic.ClinicID, fetchError,
          staleCache ? undefined : clinic.PrimaryPhotoID);
      }

      // Check for specific error types
      if (fetchError.response?.status === 429) {
        // Rate limited by Google
        return res.status(503).set({
          'Retry-After': '60',
          'X-Error': 'Rate limited'
        }).json({ 
          error: 'Service temporarily unavailable due to rate limiting',
          retryAfter: 60
        });
      }

      if (fetchError.response?.status === 403) {
        return res.status(403).json({ 
          error: 'Access denied by photo provider',
          message: 'API key may be invalid or photo access is restricted'
        });
      }

      // For other errors, return 404 (photo not available)
      return res.status(404).json({ 
        error: 'Photo could not be retrieved',
        message: process.env.NODE_ENV === 'development' ? fetchError.message : undefined
      });
    }

  } catch (error) {
    console.error('Error in /api/photos/clinic/:clinicId:', error);
    res.status(500).json({ 
      error: 'Internal server error',
      message: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

/**
 * Photo Proxy Endpoint for Individual Photos - Handles Google Places and user-uploaded photos by PhotoID with caching
 * GET /api/photos/proxy/:photoId
 * 
 * This endpoint:
 * - Proxies photos from ClinicPhotos table (Google Places or user-uploaded)
 * - User-uploaded photos: uses PhotoURL directly (PhotoReference starts with "user-upload" or "google-")
 * - Google photos: constructs Places API URL from PhotoReference
 * - Supports size parameter for Google photos: thumbnail (400px), medium (800px), large (1600px)
 * - Caches images locally for 7 days
 * - Returns actual image binary data with proper headers
 */
app.get('/api/photos/proxy/:photoId', async (req, res) => {
  let pool;
  try {
    // Normalise both inputs before they reach the cache key. An unknown size is
    // served as medium and "12abc" is read as photo 12, so if the raw strings made
    // the key, every made-up variant would be a cache miss and a billed fetch.
    const photoId = parseInt(req.params.photoId, 10);
    if (isNaN(photoId)) {
      return res.status(400).json({ error: 'Invalid photo ID' });
    }
    const size = PHOTO_SIZES.includes(req.query.size) ? req.query.size : 'medium';

    // Validate and map size parameter to maxwidth
    const sizeMap = {
      'thumbnail': 400,
      'medium': 800,
      'large': 1600
    };
    
    const maxWidth = sizeMap[size];

    pool = await db.getConnection();
    if (!pool) {
      throw new Error('Could not establish database connection');
    }

    const request = pool.request();
    request.input('photoId', sql.Int, photoId);

    // Get the photo reference and URL from ClinicPhotos table
    const result = await request.query(`
      SELECT 
        PhotoID,
        PhotoReference,
        PhotoURL,
        ClinicID
      FROM ClinicPhotos
      WHERE PhotoID = @photoId
    `);

    if (result.recordset.length === 0) {
      return res.status(404).json({ error: 'Photo not found' });
    }

    const photo = result.recordset[0];
    const imageHash = siteImageHash(photo.PhotoReference);
    if (imageHash) return await sendSitePhoto(res, pool, imageHash);

    // Which of the two kinds of row is this?
    //
    // A real Google reference means the key-bearing URL is built here, per
    // request, from the live environment — never read from PhotoURL. That
    // column holds 3,874 strings poisoned by the 2026-10-07 outage (a blank
    // key baked in by the refresh job), and the fix is precisely that nothing
    // reads them any more. See utils/photoUrl.js.
    //
    // Anything else — a user upload, or an older import whose synthetic
    // `google-<id>-<n>` reference is not valid at Google — has PhotoURL as
    // its authoritative value.
    let photoURL;
    if (isGooglePhotoReference(photo.PhotoReference)) {
      try {
        photoURL = buildGooglePhotoUrl(photo.PhotoReference, {
          maxWidth,
          context: `photo proxy, PhotoID ${photoId}`
        });
      } catch (keyError) {
        // The guard in utils/photoUrl.js has already logged loudly with the
        // remedy. A missing credential is an operator problem, not "this
        // clinic has no photo", so it is a 503 rather than a 404 — and a
        // stale cached copy below is still better than an error, which is
        // why this falls through rather than returning immediately.
        if (keyError.code !== 'MISSING_PLACES_API_KEY') throw keyError;
        photoURL = null;
      }
    } else if (isDirectlyServablePhotoUrl(photo.PhotoURL)) {
      photoURL = photo.PhotoURL.trim();
    } else {
      return res.status(404).json({
        error: 'Photo not available',
        message: 'No valid photo reference or URL'
      });
    }

    // Generate cache key based on photo ID and size
    const cacheKey = cacheKeyForPhoto(photoId, size);
    const cacheFilePath = path.join(PHOTO_CACHE_DIR, `${cacheKey}.jpg`);
    const cacheMetaPath = path.join(PHOTO_CACHE_DIR, `${cacheKey}.meta.json`);

    // Check if cached version exists and is fresh
    let cachedPhoto = null;
    let staleCache = null; // Fallback if a cached copy exists but is past PHOTO_CACHE_DURATION
    try {
      const stats = await fs.stat(cacheFilePath);
      const meta = JSON.parse(await fs.readFile(cacheMetaPath, 'utf-8'));

      const cacheAge = Date.now() - stats.mtimeMs;

      if (cacheAge < PHOTO_CACHE_DURATION) {
        cachedPhoto = await fs.readFile(cacheFilePath);

        // Serve cached image
        res.set({
          'Content-Type': meta.contentType || 'image/jpeg',
          'Cache-Control': 'public, max-age=604800', // 7 days
          'X-Cache': 'HIT',
          'Last-Modified': stats.mtime.toUTCString(),
          'ETag': `"${cacheKey}"`
        });

        photoCacheStore.touch(cacheKey);
        return res.send(cachedPhoto);
      }

      // Cache exists but is expired - keep it around as a fallback in case
      // the live Google fetch below fails (e.g. rate limiting)
      staleCache = { stats, meta };
    } catch (error) {
      // No cache file at all - continue to fetch from Google
    }

    // GLO-76: every Google fetch is billed; stop at the configured budget.
    // (A null photoURL means the key is missing; that path fails below anyway.)
    const isBilledFetch = Boolean(photoURL) && isGooglePhotoReference(photo.PhotoReference);
    if (isBilledFetch && mayNotBillPhoto(req)) {
      return sendPhotoBlocked(req, res, photo.PhotoID, { cacheFilePath, staleCache, cacheKey });
    }
    if (isBilledFetch && !photoBudget.tryAcquire()) {
      return sendPhotoBudgetExhausted(res, { cacheFilePath, staleCache, cacheKey });
    }
    if (isBilledFetch) logBilledPhotoFetch(req, photo.PhotoID);

    // Fetch from Google Places API with authentication
    try {
      const response = await axios.get(photoURL, {
        responseType: 'arraybuffer',
        timeout: 15000, // 15 second timeout
        maxRedirects: 5
      });

      const imageBuffer = Buffer.from(response.data);
      const contentType = isBilledFetch
        ? response.headers['content-type'] || 'image/jpeg'
        : fetchedImageType(response.headers['content-type'], imageBuffer);

      // Cache the image. Never throws: if the save fails, the image is still sent.
      await photoCacheStore.store(cacheKey, imageBuffer, {
        contentType,
        photoId: photo.PhotoID,
        clinicId: photo.ClinicID,
        size: size,
        maxWidth: maxWidth,
        cachedAt: new Date().toISOString()
      });

      // Serve the image
      res.set({
        'Content-Type': contentType,
        'Cache-Control': 'public, max-age=604800', // 7 days
        'X-Cache': 'MISS',
        'ETag': `"${cacheKey}"`
      });

      return res.send(imageBuffer);

    } catch (fetchError) {
      console.error(`Failed to fetch photo ${photoId}:`, fetchError.message);
      if (isGooglePhotoReference(photo.PhotoReference)) {
        requestPhotoRefreshIfBroken(photo.ClinicID, fetchError,
          staleCache ? undefined : photo.PhotoID);
      }

      // Live fetch failed but we have an expired cached copy on disk -
      // serve it rather than showing the user a broken image. A short
      // Cache-Control encourages clients/CDN to retry soon for a fresh copy.
      if (staleCache) {
        try {
          const stalePhoto = await fs.readFile(cacheFilePath);
          console.warn(`Serving stale cached photo ${photoId} after fetch error`);
          res.set({
            'Content-Type': staleCache.meta.contentType || 'image/jpeg',
            'Cache-Control': 'public, max-age=60',
            'X-Cache': 'STALE',
            'Last-Modified': staleCache.stats.mtime.toUTCString(),
            'ETag': `"${cacheKey}-stale"`
          });
          photoCacheStore.touch(cacheKey);
          return res.send(stalePhoto);
        } catch (staleReadError) {
          console.error(`Failed to read stale cache for photo ${photoId}:`, staleReadError.message);
          // Fall through to normal error handling below
        }
      }

      // Check for specific error types
      if (fetchError.response?.status === 429) {
        // Rate limited by Google
        return res.status(503).set({
          'Retry-After': '60',
          'X-Error': 'Rate limited'
        }).json({
          error: 'Service temporarily unavailable due to rate limiting',
          retryAfter: 60
        });
      }

      if (fetchError.response?.status === 403) {
        return res.status(403).json({
          error: 'Access denied by photo provider',
          message: 'API key may be invalid or photo access is restricted'
        });
      }

      // For other errors, return 404 (photo not available)
      return res.status(404).json({
        error: 'Photo could not be retrieved',
        message: process.env.NODE_ENV === 'development' ? fetchError.message : undefined
      });
    }

  } catch (error) {
    console.error('Error in /api/photos/proxy/:photoId:', error);
    res.status(500).json({ 
      error: 'Internal server error',
      message: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

// Get specific clinic details
app.get('/api/procedures', async (req, res) => {
  let pool;
  try {
    const { searchQuery, location, minPrice, maxPrice, category, page = 1, limit = 100 } = req.query;
    
    pool = await db.getConnection();
    if (!pool) {
      throw new Error('Could not establish database connection');
    }

    let query = `
      SELECT 
        p.ProcedureID,
        p.ProcedureName,
        p.AverageCost,
        COALESCE(l.City, cl.City) AS City,
        COALESCE(l.State, cl.State) AS State,
        c.Category,
        pr.ProviderName,
        cl.ClinicID,
        cl.ClinicName,
        cl.Address,
        cl.Website
      FROM Procedures p
      LEFT JOIN Locations l ON p.LocationID = l.LocationID
      JOIN Categories c ON p.CategoryID = c.CategoryID
      LEFT JOIN Providers pr ON p.ProviderID = pr.ProviderID
      JOIN Clinics cl ON p.ClinicID = cl.ClinicID
      WHERE 1=1
    `;
    
    const conditions = [];
    const parameters = {};

    // Add improved fuzzy matching for search query
    if (searchQuery && searchQuery.trim()) {
      // Break the search query into individual words
      const terms = searchQuery.trim().split(/\s+/).filter(term => term.length > 1);
      
      if (terms.length > 0) {
        // Create pattern for each word - search in multiple fields
        const termConditions = terms.map((term, index) => {
          // Create a parameter for this term
          const paramName = `term${index}`;
          parameters[paramName] = `%${term}%`;
          
          // Search across multiple fields
          return `(
            p.ProcedureName LIKE @${paramName} OR 
            cl.ClinicName LIKE @${paramName} OR 
            pr.ProviderName LIKE @${paramName} OR
            c.Category LIKE @${paramName}
          )`;
        });
        
        // Combine with OR - a result matches if any term is found
        // You could use AND instead to require all terms to match
        conditions.push(`(${termConditions.join(' OR ')})`);
      }
    }

    // Add other filter conditions as before
    if (location) {
      conditions.push(
        `(COALESCE(l.City, cl.City) LIKE @location OR COALESCE(l.State, cl.State) LIKE @location)`
      );
      parameters.location = `%${location}%`;
    }

    // Handle min price if provided
    if (minPrice) {
      conditions.push(`p.AverageCost >= @minPrice`);
      parameters.minPrice = Number(minPrice);
    }

    // Handle max price if provided
    if (maxPrice) {
      conditions.push(`p.AverageCost <= @maxPrice`);
      parameters.maxPrice = Number(maxPrice);
    }

    if (category) {
      conditions.push(`c.Category LIKE @category`);
      parameters.category = `%${category}%`;
    }

    if (conditions.length > 0) {
      query += ' AND ' + conditions.join(' AND ');
    }
    

    // Add ORDER BY to prioritize exact matches first
    if (searchQuery && searchQuery.trim()) {
      // This ordering will prioritize exact matches in the name
      query += `
        ORDER BY 
          CASE WHEN p.ProcedureName LIKE @exactMatch THEN 0
               WHEN p.ProcedureName LIKE @startMatch THEN 1
               WHEN p.ProcedureName LIKE @containsMatch THEN 2
               ELSE 3
          END,
          p.ProcedureName
      `;
      parameters.exactMatch = searchQuery.trim();
      parameters.startMatch = searchQuery.trim() + '%';
      parameters.containsMatch = '%' + searchQuery.trim() + '%';
    } else {
      query += ` ORDER BY p.ProcedureID`;
    }

    // Add pagination
    query += `
      OFFSET @offset ROWS
      FETCH NEXT @limit ROWS ONLY
    `;
    
    const offset = (Number(page) - 1) * Number(limit);
    parameters.offset = offset;
    parameters.limit = Number(limit);

    // Create count query
    const countQuery = `
      SELECT COUNT(*) as total
      FROM Procedures p
      LEFT JOIN Locations l ON p.LocationID = l.LocationID
      JOIN Categories c ON p.CategoryID = c.CategoryID
      LEFT JOIN Providers pr ON p.ProviderID = pr.ProviderID
      JOIN Clinics cl ON p.ClinicID = cl.ClinicID
      WHERE ${conditions.length > 0 ? conditions.join(' AND ') : '1=1'}
    `;

    // Execute queries
    const request = pool.request();
    Object.entries(parameters).forEach(([key, value]) => {
      request.input(key, value);
    });

    // Execute both queries
    const [results, countResult] = await Promise.all([
      request.query(query),
      request.query(countQuery)
    ]);

    const total = countResult.recordset[0].total;
    const totalPages = Math.ceil(total / limit);

    res.json({
      procedures: results.recordset,
      pagination: {
        total,
        totalPages,
        currentPage: Number(page),
        limit: Number(limit)
      }
    });
  } catch (error) {
    console.error('Error in /api/procedures:', error);
    res.status(500).json({ 
      error: 'Internal server error',
      message: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

app.get('/api/procedures/search-index', async (req, res) => {
  let pool;
  try {
    pool = await db.getConnection();
    const result = await pool.request().query(`
      SELECT 
        p.ProcedureID,
        p.ProcedureName,
        p.AverageCost,
        COALESCE(l.City, cl.City) AS City,
        COALESCE(l.State, cl.State) AS State,
        c.Category,
        pr.ProviderName,
        cl.ClinicID,
        cl.ClinicName,
        cl.Address,
        cl.Website
      FROM Procedures p
      LEFT JOIN Locations l ON p.LocationID = l.LocationID
      JOIN Categories c ON p.CategoryID = c.CategoryID        
      LEFT JOIN Providers pr ON p.ProviderID = pr.ProviderID
      JOIN Clinics cl ON p.ClinicID = cl.ClinicID
    `);
    
    res.json(result.recordset);
  } catch (error) {
    console.error('Error in /api/procedures/search-index:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Get all clinics with their procedures for clinic-based search
// This endpoint returns a clinic-centric data structure for client-side search
// Supports optional filtering by location, procedure, and clinic name
// Query parameters:
//   - location: city name, state abbreviation, or zip code
//   - lat, lng: optional center for radius search (miles); when both set, they take precedence over `location` for geo filtering
//   - procedure: procedure name (case-insensitive, partial match)
//   - radius: radius in miles for location searches (default: 20-30 for cities, 20 for zip)
//   - clinicName: matches clinic name OR any listed procedure (case-insensitive; DB + JS)
app.get('/api/clinics/search-index', async (req, res) => {
  let pool;
  try {
    const { location, procedure, radius, clinicName, lat, lng } = req.query;
    
    
    pool = await db.getConnection();
    if (!pool) {
      throw new Error('Could not establish database connection');
    }

    const proceduresHasPriceUnit = await proceduresTableHasPriceUnitColumn(pool);
    const procPriceUnitSql = innerProcedurePriceUnitSelectSql(proceduresHasPriceUnit);

    // GLO-72. One BIT per procedure row, added to the narrow procedures query
    // only -- never to the clinic query, where it would be duplicated across
    // every procedure of every clinic. That duplication is precisely what made
    // this endpoint 4.69 MB and took search down on 2026-09-30 (GLO-69), so
    // the split is preserved deliberately. The JSON cost is bounded further by
    // optionalIsPromotional(), which omits the key for unassessed rows.
    const proceduresHasIsPromotional = await proceduresTableHasIsPromotionalColumn(pool);
    const procIsPromotionalSql = innerProcedureIsPromotionalSelectSql(proceduresHasIsPromotional);

    // Build the SQL query with optional clinicName filtering
    // Address: street only - prefer GooglePlacesData.Street when available
    // City/State/Zip: prefer Clinics columns, then GooglePlacesData, then Locations
    // Two queries, not one wide one.
    //
    // The original SELECT joined Procedures and returned one row per procedure,
    // which meant every clinic-level column — including a PhotoURL that runs to
    // ~1.1 KB — was repeated across all ~21 of that clinic's rows. For 400
    // clinics that is 8,419 rows and 4.7 MB to render a page that only ever
    // shows 400 clinics. Splitting the clinic columns away from the procedure
    // columns removes the duplication entirely: same response shape, ~1.2 MB.
    //
    // It also matters for the query plan. On 2026-09-30 the unfiltered form of
    // the old query started timing out in production (500 after 15s, mssql's
    // default requestTimeout) while the *same* result set returned fine when a
    // clinicName filter was present — a plan flip, almost certainly a spill on
    // the 5-DTU Basic tier this database runs on. Two narrow queries give the
    // optimiser a much easier problem than one six-way join.
    //
    // The shared predicate: not deleted, has a usable photo, and has at least
    // one procedure. That last one is what the old INNER JOIN to Procedures was
    // really expressing, so it becomes an EXISTS here rather than a join.
    const sharedWhere = `
      WHERE NOT EXISTS (
        SELECT 1 FROM DeletedClinics dc WHERE dc.OriginalClinicID = c.ClinicID
      )
        AND (g.Photo IS NOT NULL OR cp.PhotoURL IS NOT NULL)`;

    // PhotoID and PhotoReference come along because the primary photo URL is
    // now built at serve time rather than read out of PhotoURL - see
    // resolveClinicPrimaryPhotoUrl below and utils/photoUrl.js for why.
    const hasProvenance = await tableHasPhotoProvenance(pool);
    const primaryPhotoJoin = `
      LEFT JOIN GooglePlacesData g ON c.ClinicID = g.ClinicID
      LEFT JOIN ${primaryPhotoSubquery(hasProvenance)} cp ON c.ClinicID = cp.ClinicID AND cp.RowNum = 1`;

    const clinicNameSearch = clinicName && clinicName.trim() ? clinicName.trim() : null;

    // --- Query 1: one row per clinic ---
    // Address: street only - prefer GooglePlacesData.Street when available
    // City/State/Zip: prefer Clinics columns, then GooglePlacesData, then Locations
    const clinicRequest = pool.request();
    let clinicQuery = `
      SELECT
        c.ClinicID,
        c.ClinicName,
        COALESCE(g.Street, c.Address) as Address,
        COALESCE(c.City, g.City, l.City) as City,
        COALESCE(c.State, g.State, l.State) as State,
        COALESCE(c.PostalCode, g.PostalCode) as PostalCode,
        c.Latitude,
        c.Longitude,
        c.GoogleRating,
        c.GoogleReviewCount,
        COALESCE(g.Category, 'Medical Spa') as ClinicCategory,
        -- Photo inputs, not a photo URL. The COALESCE that used to live here
        -- served GooglePlacesData.Photo / ClinicPhotos.PhotoURL verbatim, and
        -- those stored strings carry a baked-in API key - blank on 3,874 rows
        -- after the GLO-73 refresh, and a live production key on 35 more.
        -- Both are resolved in JS below instead.
        cp.PhotoID as PrimaryPhotoID,
        cp.PhotoReference as PrimaryPhotoReference,
        cp.PhotoURL as PrimaryPhotoURL,
        g.Photo as GooglePhoto
      FROM Clinics c
      LEFT JOIN Locations l ON c.LocationID = l.LocationID${primaryPhotoJoin}
      ${sharedWhere}`;

    // The clinicName predicate spans both tables (clinic name OR procedure
    // name), so at clinic level it has to be asked as "does this clinic have
    // any procedure row that satisfies it". A clinic matching on its own name
    // satisfies the clause for every one of its procedures, so EXISTS is still
    // true — and a clinic with no procedures is excluded either way, which is
    // exactly what the old INNER JOIN did.
    clinicQuery += clinicNameSearch
      ? ` AND EXISTS (
            SELECT 1 FROM Procedures p
             WHERE p.ClinicID = c.ClinicID
               AND ${bindClinicNameOrProcedureSearchSql(clinicRequest, clinicNameSearch)}
          )`
      : ` AND EXISTS (SELECT 1 FROM Procedures p WHERE p.ClinicID = c.ClinicID)`;

    clinicQuery += ` ORDER BY c.ClinicID`;

    // --- Query 2: procedures, carrying only the clinic id to join on ---
    const procedureRequest = pool.request();
    let procedureQuery = `
      SELECT
        p.ClinicID,
        p.ProcedureID,
        p.ProcedureName,
        p.AverageCost,
        ${procPriceUnitSql},
        ${procIsPromotionalSql},
        cat.Category as ProcedureCategory
      FROM Procedures p
      JOIN Clinics c ON c.ClinicID = p.ClinicID
      JOIN Categories cat ON p.CategoryID = cat.CategoryID${primaryPhotoJoin}
      ${sharedWhere}`;

    if (clinicNameSearch) {
      procedureQuery += ` AND ${bindClinicNameOrProcedureSearchSql(procedureRequest, clinicNameSearch)}`;
    }

    procedureQuery += ` ORDER BY p.ClinicID, p.ProcedureName`;

    const [clinicResult, procedureResult] = await Promise.all([
      clinicRequest.query(clinicQuery),
      procedureRequest.query(procedureQuery)
    ]);

    // Query to get gallery photos for all clinics (up to 5 photos per clinic)
    // Filter by clinicName if provided for efficiency
    let photosQuery = `
      SELECT 
        ClinicID,
        PhotoID,
        DisplayOrder
      FROM ClinicPhotos
      WHERE ClinicID IN (
        SELECT DISTINCT c.ClinicID
        FROM Clinics c
        WHERE NOT EXISTS (
            SELECT 1
            FROM DeletedClinics dc
            WHERE dc.OriginalClinicID = c.ClinicID
          )
    `;
    
    const photosRequest = pool.request();
    if (clinicName && clinicName.trim()) {
      const clinicNameSearch = clinicName.trim();
      // Must join Procedures so procedure-only matches get gallery photos
      photosQuery = `
      SELECT 
        ClinicID,
        PhotoID,
        DisplayOrder
      FROM ClinicPhotos
      WHERE ClinicID IN (
        SELECT DISTINCT c.ClinicID
        FROM Clinics c
        JOIN Procedures p ON p.ClinicID = c.ClinicID
        WHERE NOT EXISTS (
          SELECT 1
          FROM DeletedClinics dc
          WHERE dc.OriginalClinicID = c.ClinicID
        )
        AND ${bindClinicNameOrProcedureSearchSql(photosRequest, clinicNameSearch)}
      )
      ORDER BY ClinicID, DisplayOrder ASC
    `;
    } else {
      photosQuery += `
      )
      ORDER BY ClinicID, DisplayOrder ASC
    `;
    }
    
    const photosResult = await photosRequest.query(photosQuery);

    // Build a map of clinic gallery photos
    const galleryPhotosMap = new Map();
    const baseURL = process.env.API_BASE_URL || `${req.protocol}://${req.get('host')}`;
    
    photosResult.recordset.forEach(photo => {
      if (isPhotoHidden(photo.PhotoID)) return;
      if (!galleryPhotosMap.has(photo.ClinicID)) {
        galleryPhotosMap.set(photo.ClinicID, []);
      }
      const photos = galleryPhotosMap.get(photo.ClinicID);
      // Limit to 5 photos per clinic for efficiency
      if (photos.length < 5) {
        photos.push(`${baseURL}/api/photos/proxy/${photo.PhotoID}?size=thumbnail`);
      }
    });

    // Assemble: clinics first, then hang procedures off them by ClinicID.
    const clinicsMap = new Map();

    clinicResult.recordset.forEach(row => {
      clinicsMap.set(row.ClinicID, {
        clinicId: row.ClinicID,
        clinicName: row.ClinicName,
        address: row.Address,
        city: row.City,
        state: row.State,
        zipCode: row.PostalCode || null,
        latitude: row.Latitude || null,
        longitude: row.Longitude || null,
        rating: row.GoogleRating || 0,
        reviewCount: row.GoogleReviewCount || 0,
        clinicCategory: normalizeCategory(row.ClinicCategory),
        // Built per request from PhotoReference: a URL on our own photo proxy
        // for Google photos, the stored URL for user uploads and keyless
        // Street View thumbnails, null when there is neither. The API key
        // never appears in this payload.
        photoURL: resolveClinicPrimaryPhotoUrl(row, { baseURL, size: 'medium' }),
        galleryPhotos: galleryPhotosMap.get(row.ClinicID) || null,
        procedures: []
      });
    });

    procedureResult.recordset.forEach(row => {
      const clinic = clinicsMap.get(row.ClinicID);
      // Both queries apply the same predicate, so a procedure without a clinic
      // should not happen — but the two run as separate statements, so a write
      // landing between them could produce one. Skipping is correct: a
      // procedure with no clinic has nothing to attach to.
      if (!clinic) return;

      // Deduplicate procedures by name AND category to avoid showing the same procedure multiple times
      // This handles cases where multiple providers at the same clinic offer the same procedure
      const procedureExists = clinic.procedures.some(
        proc => proc.procedureName === row.ProcedureName && proc.category === row.ProcedureCategory
      );

      if (!procedureExists) {
        clinic.procedures.push({
          procedureId: row.ProcedureID,
          procedureName: row.ProcedureName,
          price: row.AverageCost || 0,
          category: row.ProcedureCategory,
          ...optionalPriceUnit(row.PriceUnit),
          ...optionalIsPromotional(row.IsPromotional)
        });
      }
    });
    // Convert map to array
    let clinics = Array.from(clinicsMap.values());
    
    // Track if location parameter was converted to procedure search
    let locationConvertedToProcedure = false;
    let convertedProcedureTerm = null;
    let geoCenterFromQuery = null;

    // Apply clinicName filtering: clinic name OR any procedure (abbreviations via filterByProcedure)
    if (clinicName && clinicName.trim()) {
      const term = clinicName.trim();
      clinics = clinics.filter((clinic) => clinicMatchesClinicNameOrProcedureSearch(clinic, term));

      clinics.sort((a, b) => {
        const scoreA = bestClinicSearchRelevanceScore(a, term);
        const scoreB = bestClinicSearchRelevanceScore(b, term);
        return scoreB - scoreA;
      });
    }

    const centerLat = parseSearchCoordinate(lat, -90, 90);
    const centerLng = parseSearchCoordinate(lng, -180, 180);
    if (centerLat !== null && centerLng !== null) {
      clinics = filterClinicsByLatLngRadius(clinics, centerLat, centerLng, radius);
      geoCenterFromQuery = { lat: centerLat, lng: centerLng };
      clinics.sort((a, b) => {
        const da = (a.latitude && a.longitude)
          ? calculateDistance(centerLat, centerLng, a.latitude, a.longitude)
          : null;
        const db = (b.latitude && b.longitude)
          ? calculateDistance(centerLat, centerLng, b.latitude, b.longitude)
          : null;
        const na = da ?? Infinity;
        const nb = db ?? Infinity;
        return na - nb;
      });
    } else if (location) {
      // If this looks like a place (zip, state, "City, ST"), never reinterpret it as a procedure —
      // e.g. "Chicago, IL" must not match procedures via the token "il".
      const treatAsLocationOnly = isLikelyGeographicLocationString(location);
      const locationInfo = parseLocationInput(location);

      if (treatAsLocationOnly || locationInfo.type === 'zip' || locationInfo.type === 'state') {
        clinics = await filterByLocation(clinics, location, radius);
      } else if (locationInfo.type === 'city') {
        const testFiltered = filterByProcedure(clinics, location);
        if (testFiltered.length > 0) {
          clinics = testFiltered;
          locationConvertedToProcedure = true;
          convertedProcedureTerm = location;

          clinics.sort((a, b) => {
            const bestMatchA = a.procedures
              .map(proc => calculateRelevanceScore(proc.procedureName, location))
              .reduce((max, score) => Math.max(max, score), 0);
            const bestMatchB = b.procedures
              .map(proc => calculateRelevanceScore(proc.procedureName, location))
              .reduce((max, score) => Math.max(max, score), 0);
            return bestMatchB - bestMatchA;
          });
        } else {
          clinics = await filterByLocation(clinics, location, radius);
        }
      } else if (!locationInfo.type || !locationInfo.value) {
        const testFiltered = filterByProcedure(clinics, location);
        if (testFiltered.length > 0) {
          clinics = testFiltered;
          locationConvertedToProcedure = true;
          convertedProcedureTerm = location;

          clinics.sort((a, b) => {
            const bestMatchA = a.procedures
              .map(proc => calculateRelevanceScore(proc.procedureName, location))
              .reduce((max, score) => Math.max(max, score), 0);
            const bestMatchB = b.procedures
              .map(proc => calculateRelevanceScore(proc.procedureName, location))
              .reduce((max, score) => Math.max(max, score), 0);
            return bestMatchB - bestMatchA;
          });
        } else {
          clinics = await filterByLocation(clinics, location, radius);
        }
      }
    }

    // Apply procedure filtering if provided
    if (procedure && procedure.trim()) {
      const procedureSearchTerm = procedure.trim();
      clinics = filterByProcedure(clinics, procedureSearchTerm);
      
      // Sort by procedure relevance if procedure filter is applied
      clinics.sort((a, b) => {
        // Find best matching procedure in each clinic
        const bestMatchA = a.procedures
          .map(proc => calculateRelevanceScore(proc.procedureName, procedureSearchTerm))
          .reduce((max, score) => Math.max(max, score), 0);
        const bestMatchB = b.procedures
          .map(proc => calculateRelevanceScore(proc.procedureName, procedureSearchTerm))
          .reduce((max, score) => Math.max(max, score), 0);
        return bestMatchB - bestMatchA; // Higher score first
      });
    }

    // Build response with correct filter metadata
    // If location was converted to procedure search, reflect that in the response
    const responseFilters = {
      location: geoCenterFromQuery ? null : (locationConvertedToProcedure ? null : (location || null)),
      procedure: locationConvertedToProcedure ? convertedProcedureTerm : (procedure || null),
      radius: radius || null,
      clinicName: clinicName || null,
      latitude: geoCenterFromQuery ? geoCenterFromQuery.lat : null,
      longitude: geoCenterFromQuery ? geoCenterFromQuery.lng : null
    };
    
    const response = {
      clinics,
      meta: {
        totalClinics: clinics.length,
        timestamp: new Date().toISOString(),
        filters: responseFilters
      }
    };
    
    res.json(response);
  } catch (error) {
    console.error('[ENDPOINT DEBUG] Error in /api/clinics/search-index:', error);
    console.error('[ENDPOINT DEBUG] Error stack:', error.stack);
    res.status(500).json({ 
      error: 'Internal server error',
      message: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

/**
 * @param {string|number|undefined} raw
 * @param {number} min
 * @param {number} max
 * @returns {number|null}
 */
function parseSearchCoordinate(raw, min, max) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = typeof raw === 'number' ? raw : parseFloat(String(raw).trim());
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

/**
 * @param {Array} clinics
 * @param {number} centerLat
 * @param {number} centerLng
 * @param {string|number|undefined} radiusQuery
 * @returns {Array}
 */
function filterClinicsByLatLngRadius(clinics, centerLat, centerLng, radiusQuery) {
  const r = radiusQuery !== undefined && radiusQuery !== null && radiusQuery !== ''
    ? parseFloat(String(radiusQuery))
    : 25;
  const maxMiles = Number.isFinite(r) && r > 0 ? r : 25;
  return clinics.filter((c) => {
    if (!c.latitude || !c.longitude) return false;
    const d = calculateDistance(centerLat, centerLng, c.latitude, c.longitude);
    return d !== null && d <= maxMiles;
  });
}

/**
 * Filter clinics by location (city, state, or zip)
 * @param {Array} clinics - Array of clinic objects
 * @param {string} location - Location string (city, state, or zip)
 * @param {string|number} radius - Optional radius in miles
 * @returns {Promise<Array>} Filtered clinics array
 */
async function filterByLocation(clinics, location, radius) {
  const locationInfo = parseLocationInput(location);
  
  if (!locationInfo.type || !locationInfo.value) {
    return [];
  }

  const searchRadius = radius ? parseFloat(radius) : null;

  switch (locationInfo.type) {
    case 'state':
      // State search: matches both abbreviations (FL) and full names (Florida)
      return clinics.filter(clinic => 
        stateMatches(clinic.state, locationInfo.value)
      );

    case 'zip':
      // ZIP code search
      if (searchRadius && searchRadius > 0) {
        // Use radius-based search
        return await filterByZipRadius(clinics, locationInfo.value, searchRadius);
      } else {
        // Exact zip match or same first 3 digits (nearby zip codes)
        const zipPrefix = locationInfo.value.substring(0, 3);
        return clinics.filter(clinic => {
          if (!clinic.zipCode) return false;
          const clinicZip = clinic.zipCode.toString().trim();
          return clinicZip === locationInfo.value || clinicZip.startsWith(zipPrefix);
        });
      }

    case 'city':
      // City search: exact city + metro area + nearby cities
      return await filterByCity(clinics, locationInfo.value, searchRadius);

    default:
      return [];
  }
}

/**
 * Filter clinics by city, including metro area and nearby cities
 * @param {Array} clinics - Array of clinic objects
 * @param {string} cityName - City name
 * @param {number|null} radius - Optional radius override
 * @returns {Promise<Array>} Filtered clinics array
 */
async function filterByCity(clinics, locationString, radius) {
  const parsed = parseLocationInput(locationString);
  if (!parsed.type || parsed.value == null) {
    return [];
  }

  const cityPart = (parsed.cityPart || parsed.value).trim();
  const stateHint = parsed.stateAbbr || null;
  const lowerCityName = cityPart.toLowerCase();
  const matchedClinics = new Set();
  let primaryState = stateHint ? stateHint.toUpperCase() : null;

  // Step 1: Find exact city matches and determine primary state
  const exactMatches = [];
  clinics.forEach(clinic => {
    if (!clinic.city || clinic.city.toLowerCase().trim() !== lowerCityName) {
      return;
    }
    if (stateHint && !stateMatches(clinic.state, stateHint)) {
      return;
    }
    exactMatches.push(clinic);
    matchedClinics.add(clinic.clinicId);
    if (!primaryState && clinic.state) {
      primaryState = clinic.state.toUpperCase();
    }
  });

  // If we found exact matches, prefer clinics in the same state to prevent false positives
  // (e.g., "Palo Alto" in CA should not match "Palo Alto" in other states)
  if (primaryState && exactMatches.length > 0 && !stateHint) {
    const sameStateMatches = exactMatches.filter(c => c.state && c.state.toUpperCase() === primaryState);
    if (sameStateMatches.length > 0) {
      matchedClinics.clear();
      sameStateMatches.forEach(clinic => matchedClinics.add(clinic.clinicId));
    }
  }

  // Step 2: Check if city is in a defined metro area
  const metroArea = findMetroArea(cityPart);
  let searchRadius = radius || (metroArea ? metroArea.radius : 25); // Default 25 miles
  let centerLat = null;
  let centerLng = null;

  if (metroArea) {
    // Use metro area center coordinates
    centerLat = metroArea.lat;
    centerLng = metroArea.lng;
    searchRadius = radius || metroArea.radius;

    // Include all cities in the metro area (metro areas are typically single-state)
    metroArea.cities.forEach(metroCity => {
      clinics.forEach(clinic => {
        if (clinic.city && clinic.city.toLowerCase().trim() === metroCity.toLowerCase()) {
          if (!primaryState || !clinic.state || clinic.state.toUpperCase() === primaryState) {
            matchedClinics.add(clinic.clinicId);
          }
        }
      });
    });
  } else {
    const geocodeQuery = parsed.value;
    const geocoded = await geocodeLocation(geocodeQuery);
    if (geocoded) {
      centerLat = geocoded.lat;
      centerLng = geocoded.lng;
    } else {
      const cityClinic = clinics.find(c =>
        c.city && c.city.toLowerCase().trim() === lowerCityName &&
        c.latitude && c.longitude &&
        (!primaryState || !c.state || c.state.toUpperCase() === primaryState)
      ) || clinics.find(c =>
        c.city && c.city.toLowerCase().trim() === lowerCityName && c.latitude && c.longitude
      );
      if (cityClinic) {
        centerLat = cityClinic.latitude;
        centerLng = cityClinic.longitude;
        if (!primaryState && cityClinic.state) {
          primaryState = cityClinic.state.toUpperCase();
        }
      }
    }
  }

  // Step 3: Include clinics within radius using coordinates
  // Prefer clinics in the same state to prevent false positives
  if (centerLat && centerLng) {
    clinics.forEach(clinic => {
      if (clinic.latitude && clinic.longitude) {
        const distance = calculateDistance(
          centerLat,
          centerLng,
          clinic.latitude,
          clinic.longitude
        );
        
        if (distance !== null && distance <= searchRadius) {
          // If we have a primary state, prefer same-state matches
          // But still include nearby clinics even if different state (for border cities)
          // Only exclude if it's clearly a false positive (very far and different state)
          const isSameState = primaryState && clinic.state && clinic.state.toUpperCase() === primaryState;
          const isFarAway = distance > searchRadius * 0.8; // More than 80% of radius
          
          if (isSameState || !isFarAway || !primaryState) {
            matchedClinics.add(clinic.clinicId);
          }
        }
      }
    });
  }

  // Return filtered clinics
  return clinics.filter(clinic => matchedClinics.has(clinic.clinicId));
}

/**
 * Filter clinics by ZIP code with radius
 * @param {Array} clinics - Array of clinic objects
 * @param {string} zipCode - ZIP code
 * @param {number} radius - Radius in miles
 * @returns {Promise<Array>} Filtered clinics array
 */
async function filterByZipRadius(clinics, zipCode, radius) {
  // First, find a clinic with this zip code to get coordinates
  let zipClinic = clinics.find(c => 
    c.zipCode && c.zipCode.toString().trim() === zipCode && c.latitude && c.longitude
  );

  // If no clinic found with exact zip, try geocoding
  let centerLat = null;
  let centerLng = null;

  if (zipClinic) {
    centerLat = zipClinic.latitude;
    centerLng = zipClinic.longitude;
  } else {
    const geocoded = await geocodeLocation(zipCode);
    if (geocoded) {
      centerLat = geocoded.lat;
      centerLng = geocoded.lng;
    } else {
      // Fallback: return clinics with same first 3 digits
      const zipPrefix = zipCode.substring(0, 3);
      return clinics.filter(clinic => {
        if (!clinic.zipCode) return false;
        const clinicZip = clinic.zipCode.toString().trim();
        return clinicZip.startsWith(zipPrefix);
      });
    }
  }

  // Filter clinics within radius
  const matchedClinics = new Set();

  // Include exact zip matches first
  clinics.forEach(clinic => {
    if (clinic.zipCode && clinic.zipCode.toString().trim() === zipCode) {
      matchedClinics.add(clinic.clinicId);
    }
  });

  // Include clinics within radius
  if (centerLat && centerLng) {
    clinics.forEach(clinic => {
      if (clinic.latitude && clinic.longitude) {
        const distance = calculateDistance(
          centerLat,
          centerLng,
          clinic.latitude,
          clinic.longitude
        );
        
        if (distance !== null && distance <= radius) {
          matchedClinics.add(clinic.clinicId);
        }
      }
    });
  }

  return clinics.filter(clinic => matchedClinics.has(clinic.clinicId));
}

/** Common procedure nicknames → canonical phrases (also used for SQL pre-filtering) */
const PROCEDURE_ABBREVIATIONS = {
  bbl: 'brazilian butt lift',
  'tummy tuck': 'abdominoplasty',
  'nose job': 'rhinoplasty',
  'boob job': 'breast augmentation',
  botox: 'botulinum toxin',
  filler: 'dermal filler'
};

/**
 * Adds inputs and returns SQL AND fragment: clinic name OR procedure matches search text.
 * Coarse SQL filter; JS refines with matchesClinicNameSearch / filterByProcedure.
 * @param {import('mssql').Request} request
 * @param {string} clinicNameTrimmed
 * @returns {string}
 */
function bindClinicNameOrProcedureSearchSql(request, clinicNameTrimmed) {
  const clinicNamePattern = `%${clinicNameTrimmed.toLowerCase()}%`;
  const clinicNameNormalized = `%${clinicNameTrimmed.toLowerCase().replace(/\s+/g, '')}%`;
  const lowerSearch = clinicNameTrimmed.toLowerCase();
  const expandedFull = PROCEDURE_ABBREVIATIONS[lowerSearch];
  const expandedProcPattern = expandedFull ? `%${expandedFull}%` : null;

  request.input('clinicNamePattern', sql.NVarChar, clinicNamePattern);
  request.input('clinicNameNormalized', sql.NVarChar, clinicNameNormalized);
  if (expandedProcPattern) {
    request.input('expandedProcPattern', sql.NVarChar, expandedProcPattern);
  }

  let clause = `(
      LOWER(c.ClinicName) LIKE @clinicNamePattern
      OR LOWER(REPLACE(c.ClinicName, ' ', '')) LIKE @clinicNameNormalized
      OR LOWER(p.ProcedureName) LIKE @clinicNamePattern
      OR LOWER(REPLACE(p.ProcedureName, ' ', '')) LIKE @clinicNameNormalized`;
  if (expandedProcPattern) {
    clause += `
      OR LOWER(p.ProcedureName) LIKE @expandedProcPattern`;
  }
  clause += `
    )`;
  return clause;
}

/**
 * Best relevance score for a clinic when user text may match name or any procedure.
 * @param {{ clinicName: string, procedures: { procedureName: string }[] }} clinic
 * @param {string} term
 */
function bestClinicSearchRelevanceScore(clinic, term) {
  const nameScore = calculateRelevanceScore(clinic.clinicName, term);
  const procScores = (clinic.procedures || []).map((p) =>
    calculateRelevanceScore(p.procedureName, term)
  );
  const bestProc = procScores.length ? Math.max(...procScores) : 0;
  return Math.max(nameScore, bestProc);
}

/**
 * True if clinic name matches OR any procedure matches (including abbreviation expansion).
 */
function clinicMatchesClinicNameOrProcedureSearch(clinic, term) {
  if (matchesClinicNameSearch(clinic.clinicName, term)) {
    return true;
  }
  return filterByProcedure([clinic], term).length > 0;
}

/**
 * Filter clinics by procedure name with fuzzy matching
 * Supports word splits (e.g., "micro blading" matches "microblading")
 * @param {Array} clinics - Array of clinic objects
 * @param {string} procedureName - Procedure name to search for (case-insensitive, fuzzy match)
 * @returns {Array} Filtered clinics array
 */
function filterByProcedure(clinics, procedureName) {
  const lowerProcedure = procedureName.toLowerCase().trim();

  // Check if search term is an abbreviation
  const expandedTerm = PROCEDURE_ABBREVIATIONS[lowerProcedure] || null;

  return clinics.filter(clinic => {
    // Check if clinic has any procedure matching the search term
    return clinic.procedures.some(proc => {
      // Use fuzzy matching utility (handles word splits like "micro blading" vs "microblading")
      if (matchesProcedureSearch(proc.procedureName, procedureName)) {
        return true;
      }
      
      // Abbreviation match (e.g., "BBL" matches "Brazilian Butt Lift")
      if (expandedTerm && matchesProcedureSearch(proc.procedureName, expandedTerm)) {
        return true;
      }
      
      // Reverse: if search term is full name, check if procedure name contains abbreviation
      // (e.g., "Brazilian Butt Lift" matches "BBL")
      for (const [abbr, fullName] of Object.entries(PROCEDURE_ABBREVIATIONS)) {
        if (lowerProcedure.includes(fullName) && matchesProcedureSearch(proc.procedureName, abbr)) {
          return true;
        }
      }
      
      return false;
    });
  });
}

/**
 * Simple Clinic Search Endpoint
 * GET /api/clinics/search?q={query}
 * 
 * Used by:
 * - List Your Clinic wizard → "Edit Existing" flow
 * - Quick clinic lookup by name/address
 * 
 * Returns a simplified list of clinics matching the search query.
 */
app.get('/api/clinics/search', async (req, res) => {
  let pool;
  try {
    const { q } = req.query;
    
    if (!q || q.trim().length < 2) {
      return res.json({ results: [] });
    }
    
    const searchTerm = q.trim();
    
    pool = await db.getConnection();
    if (!pool) {
      throw new Error('Could not establish database connection');
    }
    
    const request = pool.request();
    request.input('searchTerm', sql.NVarChar, `%${searchTerm}%`);
    
    // Search clinics by name, address, city, or state
    const result = await request.query(`
      SELECT TOP 20
        c.ClinicID as id,
        c.ClinicName as clinicName,
        c.Address as address,
        COALESCE(g.City, l.City) as city,
        COALESCE(g.State, l.State) as state,
        COALESCE(g.Category, 'Medical Spa') as category,
        c.GoogleRating as rating,
        c.GoogleReviewCount as reviewCount
      FROM Clinics c
      LEFT JOIN GooglePlacesData g ON c.ClinicID = g.ClinicID
      LEFT JOIN Locations l ON c.LocationID = l.LocationID
      WHERE
        NOT EXISTS (
          SELECT 1
          FROM DeletedClinics dc
          WHERE dc.OriginalClinicID = c.ClinicID
        )
        AND (
        c.ClinicName LIKE @searchTerm
        OR c.Address LIKE @searchTerm
        OR g.City LIKE @searchTerm
        OR l.City LIKE @searchTerm
        OR g.State LIKE @searchTerm
        OR l.State LIKE @searchTerm
        )
      ORDER BY 
        CASE 
          WHEN c.ClinicName LIKE @searchTerm THEN 0
          ELSE 1
        END,
        c.GoogleRating DESC,
        c.ClinicName
    `);
    
    res.json({
      results: result.recordset
    });
  } catch (error) {
    console.error('Error in /api/clinics/search:', error);
    res.status(500).json({ 
      error: 'Internal server error',
      message: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

// Get top-rated clinics near a location with one review each
// Optimized for homepage "Book with Local Doctors" section
// IMPORTANT: This must be defined BEFORE /api/clinics/:clinicId to avoid route collision
app.get('/api/clinics/nearby-top-rated', async (req, res) => {
  let pool;
  try {
    const { lat, lng, limit = 3 } = req.query;

    // Validate required parameters
    if (!lat || !lng) {
      return res.status(400).json({ 
        error: 'Missing required parameters',
        message: 'Both lat and lng are required'
      });
    }

    const latitude = parseFloat(lat);
    const longitude = parseFloat(lng);

    if (isNaN(latitude) || isNaN(longitude)) {
      return res.status(400).json({ 
        error: 'Invalid coordinates',
        message: 'lat and lng must be valid numbers'
      });
    }

    if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
      return res.status(400).json({ 
        error: 'Invalid coordinates',
        message: 'Coordinates out of valid range'
      });
    }

    const clinicLimit = Math.min(Math.max(parseInt(limit) || 3, 1), 20); // Max 20 clinics

    pool = await db.getConnection();
    if (!pool) {
      throw new Error('Could not establish database connection');
    }

    const request = pool.request();
    request.input('latitude', sql.Float, latitude);
    request.input('longitude', sql.Float, longitude);
    request.input('limit', sql.Int, clinicLimit);

    // Query to get top-rated clinics with distance calculation
    // Uses Haversine formula for distance calculation
    // Excludes clinics without photos from any source (temporary filter until photo data is complete)
    const hasProvenance = await tableHasPhotoProvenance(pool);
    const result = await request.query(`
      SELECT TOP (@limit)
        c.ClinicID,
        c.ClinicName,
        COALESCE(g.Street, c.Address) as Address,
        COALESCE(c.City, g.City, l.City) as City,
        COALESCE(c.State, g.State, l.State) as State,
        COALESCE(c.PostalCode, g.PostalCode) as PostalCode,
        c.Latitude,
        c.Longitude,
        c.GoogleRating,
        c.GoogleReviewCount,
        c.GoogleReviewsJSON,
        c.Phone,
        c.Website,
        -- Photo inputs, not a URL: stored Photo/PhotoURL strings carry a
        -- stale baked-in API key, so Google answers with its "map error"
        -- image. Resolved in JS via resolveClinicPrimaryPhotoUrl, same as search-index.
        cp.PhotoID as PrimaryPhotoID,
        cp.PhotoReference as PrimaryPhotoReference,
        cp.PhotoURL as PrimaryPhotoURL,
        g.Photo as GooglePhoto,
        g.Category as ClinicCategory,
        g.Description,
        
        -- Calculate distance in miles using Haversine formula
        (
          3959 * ACOS(
            CASE
              WHEN COS(RADIANS(@latitude)) * COS(RADIANS(c.Latitude)) * 
                   COS(RADIANS(c.Longitude) - RADIANS(@longitude)) + 
                   SIN(RADIANS(@latitude)) * SIN(RADIANS(c.Latitude)) > 1
              THEN 1
              WHEN COS(RADIANS(@latitude)) * COS(RADIANS(c.Latitude)) * 
                   COS(RADIANS(c.Longitude) - RADIANS(@longitude)) + 
                   SIN(RADIANS(@latitude)) * SIN(RADIANS(c.Latitude)) < -1
              THEN -1
              ELSE COS(RADIANS(@latitude)) * COS(RADIANS(c.Latitude)) * 
                   COS(RADIANS(c.Longitude) - RADIANS(@longitude)) + 
                   SIN(RADIANS(@latitude)) * SIN(RADIANS(c.Latitude))
            END
          )
        ) AS DistanceMiles
      FROM Clinics c
      LEFT JOIN GooglePlacesData g ON c.ClinicID = g.ClinicID
      LEFT JOIN Locations l ON c.LocationID = l.LocationID
      LEFT JOIN ${primaryPhotoSubquery(hasProvenance)} cp ON c.ClinicID = cp.ClinicID AND cp.RowNum = 1
      LEFT JOIN (
        SELECT ClinicID, COUNT(*) AS PricedProcedures
        FROM Procedures
        WHERE AverageCost > 0
        GROUP BY ClinicID
      ) priced ON priced.ClinicID = c.ClinicID
      WHERE
        c.GoogleRating >= 4.0
        AND c.Latitude IS NOT NULL
        AND c.Longitude IS NOT NULL
        AND (g.Photo IS NOT NULL OR cp.PhotoURL IS NOT NULL)
      -- A rating only ranks a clinic with 10+ reviews (the FE's MIN_GOOGLE_REVIEWS,
      -- below which it hides the rating). The rest follow, by priced procedures;
      -- every row already has a photo.
      ORDER BY
        CASE WHEN c.GoogleReviewCount >= 10 THEN 0 ELSE 1 END,
        CASE WHEN c.GoogleReviewCount >= 10 THEN c.GoogleRating END DESC,
        CASE WHEN c.GoogleReviewCount >= 10 THEN NULL ELSE COALESCE(priced.PricedProcedures, 0) END DESC,
        DistanceMiles ASC
    `);

    const baseURL = process.env.API_BASE_URL || `${req.protocol}://${req.get('host')}`;

    // Process results to include one quality review per clinic
    const clinics = result.recordset.map(clinic => {
      let selectedReview = null;
      
      // Parse and select a quality review
      if (clinic.GoogleReviewsJSON) {
        try {
          const reviews = JSON.parse(clinic.GoogleReviewsJSON);
          
          // Filter for high-rated reviews (4-5 stars) with substantial text
          const qualityReviews = reviews.filter(review => 
            review.rating >= 4 && 
            review.text && 
            review.text.trim().length >= 50 // At least 50 characters
          );
          
          if (qualityReviews.length > 0) {
            // Sort by text length (prefer more detailed reviews) and pick randomly from top ones
            qualityReviews.sort((a, b) => b.text.length - a.text.length);
            
            // Pick one from the top 3 most detailed reviews (random if multiple available)
            const topReviews = qualityReviews.slice(0, Math.min(3, qualityReviews.length));
            selectedReview = topReviews[Math.floor(Math.random() * topReviews.length)];
          } else {
            // Fallback: pick any 4-5 star review even if short
            const highRatedReviews = reviews.filter(review => review.rating >= 4);
            if (highRatedReviews.length > 0) {
              selectedReview = highRatedReviews[Math.floor(Math.random() * highRatedReviews.length)];
            }
          }
        } catch (parseError) {
          console.error(`Error parsing reviews for clinic ${clinic.ClinicID}:`, parseError);
        }
      }

      // Calculate distance in km as well
      const distanceKm = clinic.DistanceMiles * 1.60934;

      return {
        clinicId: clinic.ClinicID,
        clinicName: clinic.ClinicName,
        address: clinic.Address,
        city: clinic.City,
        state: clinic.State,
        zipCode: clinic.PostalCode,
        phone: clinic.Phone,
        website: clinic.Website,
        rating: clinic.GoogleRating,
        reviewCount: clinic.GoogleReviewCount,
        category: normalizeCategory(clinic.ClinicCategory),
        description: clinic.Description,
        photoURL: resolveClinicPrimaryPhotoUrl(clinic, { baseURL, size: 'medium' }),
        location: {
          latitude: clinic.Latitude,
          longitude: clinic.Longitude
        },
        distance: {
          miles: Math.round(clinic.DistanceMiles * 10) / 10, // Round to 1 decimal
          km: Math.round(distanceKm * 10) / 10
        },
        review: selectedReview ? {
          author: selectedReview.author_name || selectedReview.author,
          rating: selectedReview.rating,
          text: selectedReview.text,
          time: selectedReview.time || selectedReview.relative_time_description
        } : null
      };
    });

    res.json({
      success: true,
      count: clinics.length,
      query: {
        latitude,
        longitude,
        limit: clinicLimit
      },
      clinics
    });

  } catch (error) {
    console.error('Error in /api/clinics/nearby-top-rated:', error);
    res.status(500).json({ 
      error: 'Internal server error',
      message: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

/**
 * Get specific clinic details with cached Google Places ratings and rich metadata
 * GET /api/clinics/:clinicId
 * 
 * Query Parameters:
 *   - include: Comma-separated list of related data to include
 *              Options: 'providers', 'procedures', or 'providers,procedures'
 * 
 * Note: The response is read from the database only and never waits on Google.
 * A rating older than 30 days (or missing) is refreshed in the background after
 * the response is sent; see utils/ratingRefreshOnView.js (billable, capped).
 */
/**
 * Indexable clinics for static prerendering (GLO-98)
 * GET /api/clinics/indexable
 *
 * Every clinic meeting the complete-data bar (>=3 priced procedures, a photo,
 * a Google rating), with address, procedures and prices. glowra-FE reads it
 * once per build to write static HTML for /clinic/:id. DB only: no Google
 * calls. See services/indexableClinics.js.
 *
 * Must stay above /api/clinics/:clinicId, which would otherwise shadow it.
 */
app.get('/api/clinics/indexable', async (req, res) => {
  try {
    const pool = await db.getConnection();
    const baseURL = process.env.API_BASE_URL || `${req.protocol}://${req.get('host')}`;
    const clinics = await fetchIndexableClinics(pool, { baseURL });
    res.set('Cache-Control', 'public, max-age=300');
    res.json({ count: clinics.length, generatedAt: new Date().toISOString(), clinics });
  } catch (error) {
    console.error('Error in /api/clinics/indexable:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/clinics/:clinicId', async (req, res) => {
  let pool;
  try {
    const { clinicId } = req.params;
    const { include } = req.query;
    
    // Parse include parameter
    const includeProviders = include && include.includes('providers');
    const includeProcedures = include && include.includes('procedures');
    
    pool = await db.getConnection();

    const request = pool.request();
    request.input('clinicId', sql.Int, clinicId);

    // Query clinic with cached Google Places data + rich metadata from GooglePlacesData table
    const result = await request.query(`
      SELECT 
        c.ClinicID,
        c.ClinicName,
        c.Address,
        c.City,
        c.State,
        c.PostalCode,
        c.Phone,
        c.Website,
        c.Latitude,
        c.Longitude,
        c.LocationID,
        c.PlaceID,
        c.GoogleRating,
        c.GoogleReviewCount,
        c.GoogleReviewsJSON,
        c.LastRatingUpdate,
        
        -- Google Places Data fields (LEFT JOIN handles clinics without this data)
        g.Photo,
        g.Logo,
        g.Street,
        g.StreetView,
        g.Description,
        g.WorkingHours,
        g.AboutJSON,
        g.Verified,
        g.Facebook,
        g.Instagram,
        g.LinkedIn,
        g.Twitter,
        g.YouTube,
        g.GoogleProfileLink,
        g.ReviewsLink,
        g.BookingAppointmentLink,
        g.MenuLink,
        g.BusinessStatus,
        g.Category,
        g.Subtypes,
        g.BusinessName,
        g.Email,
        g.City as GpCity,
        g.State as GpState,
        g.PostalCode as GpPostalCode,
        
        l.City as LCity,
        l.State as LState
      FROM Clinics c
      LEFT JOIN GooglePlacesData g ON c.ClinicID = g.ClinicID
      LEFT JOIN Locations l ON c.LocationID = l.LocationID
      WHERE c.ClinicID = @clinicId;
    `);

    if (result.recordset.length === 0) {
      return res.status(404).json({ error: 'Clinic not found' });
    }

    const clinic = result.recordset[0];
    
    // Parse stored reviews if available
    let reviews = [];
    if (clinic.GoogleReviewsJSON) {
      try {
        reviews = JSON.parse(clinic.GoogleReviewsJSON);
      } catch (parseError) {
        console.error('Error parsing reviews JSON:', parseError);
      }
    }
    
    // Parse WorkingHours if available
    let workingHours = clinic.WorkingHours;
    if (workingHours && typeof workingHours === 'string') {
      try {
        workingHours = JSON.parse(workingHours);
      } catch (e) {
        // Keep as string if parsing fails
      }
    }
    
    // Parse AboutJSON if available
    let about = null;
    if (clinic.AboutJSON) {
      try {
        about = JSON.parse(clinic.AboutJSON);
      } catch (e) {
        // Keep as null if parsing fails
      }
    }

    // Merge address components: prefer GooglePlacesData.Street for street; Clinics/GooglePlacesData/Locations for city/state/zip
    const { address, city, state, zipCode } = mergeAddressForResponse(
      { Address: clinic.Address, City: clinic.City, State: clinic.State, PostalCode: clinic.PostalCode },
      { Street: clinic.Street, City: clinic.GpCity, State: clinic.GpState, PostalCode: clinic.GpPostalCode },
      { City: clinic.LCity, State: clinic.LState }
    );

    // Build base response with camelCase field names
    const response = {
      // Core clinic data (camelCase)
      clinicId: clinic.ClinicID,
      clinicName: clinic.ClinicName,
      address,
      phone: clinic.Phone,
      website: clinic.Website,
      latitude: clinic.Latitude,
      longitude: clinic.Longitude,
      locationId: clinic.LocationID,
      placeId: clinic.PlaceID,
      city,
      state,
      zipCode,
      
      // Google ratings (camelCase)
      googleRating: clinic.GoogleRating || 0,
      googleReviewCount: clinic.GoogleReviewCount || 0,
      
      // Convenience aliases
      rating: clinic.GoogleRating || 0,
      reviewCount: clinic.GoogleReviewCount || 0,
      reviews: reviews,
      lastRatingUpdate: clinic.LastRatingUpdate,
      
      // Rich Google Places data (camelCase)
      photo: clinic.Photo,
      logo: clinic.Logo,
      streetView: clinic.StreetView,
      description: clinic.Description,
      workingHours: workingHours,
      about: about,
      verified: clinic.Verified,
      
      // Social media links (camelCase)
      facebook: clinic.Facebook,
      instagram: clinic.Instagram,
      linkedin: clinic.LinkedIn,
      twitter: clinic.Twitter,
      youtube: clinic.YouTube,
      
      // Google links (camelCase)
      googleProfileLink: clinic.GoogleProfileLink,
      reviewsLink: clinic.ReviewsLink,
      bookingAppointmentLink: clinic.BookingAppointmentLink,
      menuLink: clinic.MenuLink,
      
      // Business info (camelCase)
      businessStatus: clinic.BusinessStatus,
      category: normalizeCategory(clinic.Category),
      subtypes: clinic.Subtypes,
      businessName: clinic.BusinessName,
      email: clinic.Email
    };
    
    // Optionally include providers
    if (includeProviders) {
      const providersResult = await pool.request()
        .input('clinicId', sql.Int, clinicId)
        .query(`
          SELECT DISTINCT
            p.ProviderID,
            p.ProviderName,
            CASE WHEN p.PhotoData IS NOT NULL THEN 1 ELSE 0 END as HasPhotoData
          FROM Providers p
          WHERE p.ClinicID = @clinicId
            AND p.ProviderName NOT LIKE '%Please Request Consult%'
        `);
      
      const apiBaseUrl = process.env.API_BASE_URL || `${req.protocol}://${req.get('host')}`;
      
      response.providers = providersResult.recordset.map(p => ({
        providerId: p.ProviderID,
        providerName: p.ProviderName,
        photoUrl: p.HasPhotoData ? `${apiBaseUrl}/api/provider-photos/${p.ProviderID}` : null,
        hasPhoto: !!p.HasPhotoData
      }));
    }
    
    // Optionally include procedures
    if (includeProcedures) {
      const proceduresHasPriceUnit = await proceduresTableHasPriceUnitColumn(pool);
      const procPriceUnitInner = innerProcedurePriceUnitSelectSql(proceduresHasPriceUnit);
      // GLO-72 promotional flag; see optionalIsPromotional().
      const proceduresHasIsPromotional = await proceduresTableHasIsPromotionalColumn(pool);
      const procIsPromotionalInner = innerProcedureIsPromotionalSelectSql(proceduresHasIsPromotional);

      const proceduresResult = await pool.request()
        .input('clinicId', sql.Int, clinicId)
        .query(`
          SELECT 
            ProcedureID,
            ProcedureName,
            AverageCost,
            Category,
            CategoryID,
            PriceUnit,
            IsPromotional
          FROM (
            SELECT 
              p.ProcedureID,
              p.ProcedureName,
              p.AverageCost,
              ${procPriceUnitInner},
              ${procIsPromotionalInner},
              c.Category,
              c.CategoryID,
              ROW_NUMBER() OVER (PARTITION BY p.ProcedureName, c.Category ORDER BY p.ProcedureID) as RowNum
            FROM Procedures p
            JOIN Categories c ON p.CategoryID = c.CategoryID
            WHERE p.ClinicID = @clinicId
          ) AS RankedProcedures
          WHERE RowNum = 1
          ORDER BY Category, ProcedureName
        `);
      
      response.procedures = proceduresResult.recordset.map(p => ({
        procedureId: p.ProcedureID,
        procedureName: p.ProcedureName,
        price: p.AverageCost,
        averageCost: p.AverageCost,
        category: p.Category,
        categoryId: p.CategoryID,
        ...optionalPriceUnit(p.PriceUnit),
        ...optionalIsPromotional(p.IsPromotional)
      }));
    }

    res.json(response);
    requestRatingRefresh(clinic, req); // never awaited
  } catch (error) {
    console.error('Error in /api/clinics/:clinicId:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Get photos for a specific clinic
app.get('/api/clinics/:clinicId/photos', async (req, res) => {
  let pool;
  try {
    const { clinicId } = req.params;
    const { limit, primary } = req.query;
    
    pool = await db.getConnection();
    const request = pool.request();
    request.input('clinicId', sql.Int, clinicId);
    const hasProvenance = await tableHasPhotoProvenance(pool);
    // "Primary" is the top row of the same ordering the list uses (GLO-80).
    const primaryOnly = primary === 'true' || primary === '1';
    let top = limit && !isNaN(parseInt(limit)) ? 'TOP ' + parseInt(limit) : '';
    if (primaryOnly) top = 'TOP 1';
    
    let query = `
      SELECT ${top}
        PhotoID,
        PhotoReference,
        PhotoURL,
        Width,
        Height,
        AttributionText,
        AttributionURL,
        IsPrimary,
        DisplayOrder,
        LastUpdated
      FROM ClinicPhotos
      WHERE ClinicID = @clinicId AND ${visiblePhotoSql()}
    `;
    
    query += ` ORDER BY ${primaryPhotoOrderSql(hasProvenance)}`;
    
    const result = await request.query(query);
    
    // Transform data to include optimized URLs for different sizes
    // Use backend proxy URLs instead of direct Google Places API URLs
    // Construct base URL from the request to automatically work in any environment
    const baseURL = process.env.API_BASE_URL || `${req.protocol}://${req.get('host')}`;
    
    const photos = result.recordset.map(photo => {
      // Use backend proxy endpoint with size parameter
      const photoId = photo.PhotoID;
      
      return {
        photoId: photo.PhotoID,
        url: `${baseURL}/api/photos/proxy/${photoId}?size=large`, // Full size (1600px)
        urls: {
          thumbnail: `${baseURL}/api/photos/proxy/${photoId}?size=thumbnail`,
          medium: `${baseURL}/api/photos/proxy/${photoId}?size=medium`,
          large: `${baseURL}/api/photos/proxy/${photoId}?size=large`
        },
        width: photo.Width,
        height: photo.Height,
        attribution: photo.AttributionText,
        // Set on website photos: the clinic page to link the credit to (GLO-158).
        attributionUrl: photo.AttributionURL || null,
        isPrimary: photo.IsPrimary,
        displayOrder: photo.DisplayOrder,
        lastUpdated: photo.LastUpdated
      };
    });
    
    res.json({
      clinicId: parseInt(clinicId),
      count: photos.length,
      photos: photos
    });
    
  } catch (error) {
    console.error('Error in /api/clinics/:clinicId/photos:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * Get providers/doctors for a specific clinic
 * GET /api/clinics/:clinicId/providers
 * 
 * Returns camelCase field names: providerId, providerName, photoUrl, hasPhoto
 */
app.get('/api/clinics/:clinicId/providers', async (req, res) => {
  let pool;
  try {
    const { clinicId } = req.params;
    pool = await db.getConnection();

    const request = pool.request();
    request.input('clinicId', sql.Int, clinicId);

    // Query providers with photo data availability
    const result = await request.query(`
      SELECT DISTINCT
        p.ProviderID,
        p.ProviderName,
        CASE WHEN p.PhotoData IS NOT NULL THEN 1 ELSE 0 END as HasPhotoData
      FROM Providers p
      WHERE p.ClinicID = @clinicId;
    `);

    // Check if this clinic only has "Please Request Consult" providers
    const hasRealProviders = result.recordset.some(p => 
      !p.ProviderName.includes('Please Request Consult')
    );
    
    // Map providers with photo URLs pointing to database-served endpoint
    // Construct base URL from the request to automatically work in any environment
    const apiBaseUrl = process.env.API_BASE_URL || `${req.protocol}://${req.get('host')}`;
    
    // Return camelCase field names for consistency with other endpoints
    const providers = result.recordset
      .filter(p => !p.ProviderName.includes('Please Request Consult')) // Filter out placeholder providers
      .map(provider => ({
        providerId: provider.ProviderID,
        providerName: provider.ProviderName,
        photoUrl: provider.HasPhotoData 
          ? `${apiBaseUrl}/api/provider-photos/${provider.ProviderID}`
          : null,
        hasPhoto: !!provider.HasPhotoData
      }));
    
    // Return response with flag indicating if clinic requires consult request
    res.json({
      providers,
      requiresConsultRequest: !hasRealProviders || providers.length === 0,
      message: !hasRealProviders || providers.length === 0 
        ? 'Please request a consult for more info'
        : null
    });
  } catch (error) {
    console.error('Error in /api/clinics/:clinicId/providers:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * Get procedures for a specific clinic
 * GET /api/clinics/:clinicId/procedures
 * 
 * Query Parameters:
 *   - flat: If 'true', returns a flat array of procedures instead of grouped by category
 * 
 * Response Formats:
 *   Grouped (default): { "Face": { categoryId: 1, procedures: [{ id, name, price, priceUnit?, isPromotional? }] }, ... }
 *   Flat (?flat=true): [{ procedureId, procedureName, price, category, categoryId, priceUnit?, isPromotional? }, ...]
 *
 * priceUnit is optional (e.g. "/session", "/unit") when stored on the procedure; omitted when empty.
 *
 * isPromotional (GLO-72) is three-state and the key's ABSENCE is one of the
 * three: true = assessed and the price is conditional ("new clients only",
 * "package of three", "limited time"); false = assessed and it is the standard
 * rate; key absent = never assessed, which is the case for every clinic loaded
 * before the extractor existed. Clients must badge on `=== true` and must not
 * read an absent key as false.
 */
app.get('/api/clinics/:clinicId/procedures', async (req, res) => {
  let pool;
  try {
    const { clinicId } = req.params;
    const { flat } = req.query;
    
    pool = await db.getConnection();

    const proceduresHasPriceUnit = await proceduresTableHasPriceUnitColumn(pool);
    const procPriceUnitInner = innerProcedurePriceUnitSelectSql(proceduresHasPriceUnit);
    // GLO-72 promotional flag; see optionalIsPromotional().
    const proceduresHasIsPromotional = await proceduresTableHasIsPromotionalColumn(pool);
    const procIsPromotionalInner = innerProcedureIsPromotionalSelectSql(proceduresHasIsPromotional);

    const request = pool.request();
    request.input('clinicId', sql.Int, clinicId);

    const result = await request.query(`
      SELECT 
        ProcedureID,
        ProcedureName,
        AverageCost,
        Category,
        CategoryID,
        PriceUnit,
        IsPromotional
      FROM (
        SELECT 
          p.ProcedureID,
          p.ProcedureName,
          p.AverageCost,
          ${procPriceUnitInner},
          ${procIsPromotionalInner},
          c.Category,
          c.CategoryID,
          ROW_NUMBER() OVER (PARTITION BY p.ProcedureName, c.Category ORDER BY p.ProcedureID) as RowNum
        FROM Procedures p
        JOIN Categories c ON p.CategoryID = c.CategoryID
        WHERE p.ClinicID = @clinicId
      ) AS RankedProcedures
      WHERE RowNum = 1
      ORDER BY Category, ProcedureName;
    `);

    // Return flat array if requested
    if (flat === 'true' || flat === '1') {
      const flatProcedures = result.recordset.map(proc => ({
        procedureId: proc.ProcedureID,
        procedureName: proc.ProcedureName,
        price: proc.AverageCost,
        averageCost: proc.AverageCost, // Include both for compatibility
        category: proc.Category,
        categoryId: proc.CategoryID,
        ...optionalPriceUnit(proc.PriceUnit),
        ...optionalIsPromotional(proc.IsPromotional)
      }));
      return res.json(flatProcedures);
    }

    // Group procedures by category (default behavior)
    const groupedProcedures = result.recordset.reduce((acc, proc) => {
      if (!acc[proc.Category]) {
        acc[proc.Category] = {
          categoryId: proc.CategoryID,
          procedures: []
        };
      }
      acc[proc.Category].procedures.push({
        id: proc.ProcedureID,
        name: proc.ProcedureName,
        price: proc.AverageCost,
        ...optionalPriceUnit(proc.PriceUnit),
        ...optionalIsPromotional(proc.IsPromotional)
      });
      return acc;
    }, {});

    res.json(groupedProcedures);
  } catch (error) {
    console.error('Error in /api/clinics/:clinicId/procedures:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * Health/status endpoint for photo refresh monitoring
 * GET /api/health/photo-status
 *
 * Returns last photo refresh time and whether refresh is overdue.
 * Useful for monitoring and external schedulers (e.g., cron-job.org).
 */
app.get('/api/health/photo-status', async (req, res) => {
  let pool;
  try {
    pool = await db.getConnection();
    if (!pool) {
      return res.status(503).json({
        status: 'unavailable',
        error: 'Database connection failed'
      });
    }

    const photoResult = await pool.request().query(`
      SELECT TOP 1 LastUpdated 
      FROM ClinicPhotos 
      ORDER BY LastUpdated DESC
    `);

    const lastPhotoUpdate = photoResult.recordset[0]?.LastUpdated;
    const now = new Date();
    const daysSinceUpdate = lastPhotoUpdate
      ? (now - new Date(lastPhotoUpdate)) / (1000 * 60 * 60 * 24)
      : null;

    // No "overdue" any more (GLO-144): photos are not refreshed on a schedule,
    // only per clinic when a Google reference breaks, so an old newest-row
    // timestamp is expected and not a problem.
    res.json({
      status: 'ok',
      lastPhotoRefresh: lastPhotoUpdate ? lastPhotoUpdate.toISOString() : null,
      daysSinceRefresh: daysSinceUpdate !== null ? Math.round(daysSinceUpdate * 10) / 10 : null,
      googlePhotoBudget: photoBudget.stats(),
      photoRefreshOnFailure: photoRefreshOnFailure().stats(),
      ratingRefreshOnView: ratingRefreshOnView().stats(),
      message: 'Google photos refresh per clinic only when a reference breaks (GLO-144)'
    });
  } catch (error) {
    console.error('Error in /api/health/photo-status:', error);
    res.status(500).json({
      status: 'error',
      error: 'Internal server error'
    });
  }
});

/**
 * Admin endpoint to manually trigger photo refresh
 * POST /api/admin/refresh-photos
 *
 * For use by external schedulers (cron-job.org, GitHub Actions) when in-process
 * cron may not run reliably (e.g., serverless, frequent restarts).
 *
 * Requires the X-API-Key header (CLINIC_MANAGEMENT_API_KEY). Each call refreshes
 * every clinic without photos of its own and bills ~1 Google Place Details call
 * per clinic, so it must never be anonymous. (GLO-93, docs/GOOGLE_PLACES_COSTS.md)
 * Manual use only: nothing schedules it since GLO-144.
 */
app.post('/api/admin/refresh-photos', apiKeyAuth, async (req, res) => {
  try {
    const result = await refreshAllClinicPhotos();
    res.json({
      message: 'Photo refresh completed',
      ...result
    });
  } catch (error) {
    console.error('Error in /api/admin/refresh-photos:', error);
    res.status(500).json({
      error: 'Internal server error',
      message: error.message
    });
  }
});

// Admin endpoint to manually refresh ratings for one or all clinics
// TODO: add auth to this (once we have auth)
// Requires the X-API-Key header. Without a clinicId this refreshes every clinic
// (~$8-10 of Google calls), so it must never be anonymous. (GLO-93)
app.post('/api/admin/refresh-ratings', apiKeyAuth, async (req, res) => {
  let pool;
  try {
    const { clinicId } = req.body;
    pool = await db.getConnection();

    let clinicsToUpdate = [];

    if (clinicId) {
      // Refresh specific clinic
      const request = pool.request();
      request.input('clinicId', sql.Int, clinicId);
      
      const result = await request.query(`
        SELECT ClinicID, ClinicName, PlaceID
        FROM Clinics
        WHERE ClinicID = @clinicId AND PlaceID IS NOT NULL;
      `);

      if (result.recordset.length === 0) {
        return res.status(404).json({ 
          error: 'Clinic not found or missing PlaceID' 
        });
      }

      clinicsToUpdate = result.recordset;
    } else {
      // Refresh all clinics with PlaceIDs
      const result = await pool.request().query(`
        SELECT ClinicID, ClinicName, PlaceID
        FROM Clinics
        WHERE PlaceID IS NOT NULL;
      `);

      clinicsToUpdate = result.recordset;
    }

    if (clinicsToUpdate.length === 0) {
      return res.json({
        message: 'No clinics with PlaceIDs found to update',
        updated: 0,
        failed: 0
      });
    }

    // Extract place IDs
    const placeIds = clinicsToUpdate.map(c => c.PlaceID);

    // Batch fetch with rate limiting (5 concurrent, 200ms delay between batches)
    const results = await batchFetchPlaceDetails(placeIds, 5, 200);

    // Update database with results
    const updatePromises = [];
    let successCount = 0;
    let failCount = 0;
    const updateDetails = [];

    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      const clinic = clinicsToUpdate[i];

      if (result.data && !result.error) {
        const reviewsJSON = JSON.stringify(result.data.reviews);
        
        const updateRequest = pool.request();
        updateRequest.input('clinicId', sql.Int, clinic.ClinicID);
        updateRequest.input('rating', sql.Decimal(2, 1), result.data.rating);
        updateRequest.input('reviewCount', sql.Int, result.data.reviewCount);
        updateRequest.input('reviewsJSON', sql.NVarChar(sql.MAX), reviewsJSON);
        updateRequest.input('lastUpdate', sql.DateTime, new Date());

        updatePromises.push(
          updateRequest.query(`
            UPDATE Clinics 
            SET GoogleRating = @rating,
                GoogleReviewCount = @reviewCount,
                GoogleReviewsJSON = @reviewsJSON,
                LastRatingUpdate = @lastUpdate
            WHERE ClinicID = @clinicId;
          `).then(() => {
            successCount++;
            updateDetails.push({
              clinicId: clinic.ClinicID,
              clinicName: clinic.ClinicName,
              status: 'success',
              rating: result.data.rating,
              reviewCount: result.data.reviewCount
            });
          }).catch(err => {
            failCount++;
            console.error(`Failed to update clinic ${clinic.ClinicID}:`, err);
            updateDetails.push({
              clinicId: clinic.ClinicID,
              clinicName: clinic.ClinicName,
              status: 'database_error',
              error: err.message
            });
          })
        );
      } else {
        failCount++;
        updateDetails.push({
          clinicId: clinic.ClinicID,
          clinicName: clinic.ClinicName,
          status: 'api_error',
          error: result.error
        });
        console.error(`Failed to fetch data for clinic ${clinic.ClinicID}:`, result.error);
      }
    }

    // Wait for all updates to complete
    await Promise.all(updatePromises);

    res.json({
      message: 'Rating refresh completed',
      total: clinicsToUpdate.length,
      updated: successCount,
      failed: failCount,
      details: updateDetails
    });
  } catch (error) {
    console.error('Error in /api/admin/refresh-ratings:', error);
    res.status(500).json({ 
      error: 'Internal server error',
      message: error.message
    });
  }
});

// Blog (public HTML + sitemap at root; JSON under /api/blog; admin under /api/admin/blog)
const blogAdminRoutes = require('./routes/blogAdminRoutes');
const blogPublicRoutes = require('./routes/blogPublicRoutes');
const blogSeoRoutes = require('./routes/blogSeoRoutes');
app.use(blogSeoRoutes);
app.use('/api/blog', blogPublicRoutes);
app.use('/api/blog-posts', blogPublicRoutes);

// Admin routes (mounted directly for cleaner frontend access)
const adminRoutes = require('./clinic-management/routes/adminRoutes');
app.use('/api/admin/blog', blogAdminRoutes);
app.use('/api/admin/blog-posts', blogAdminRoutes);
app.use('/api/admin', adminRoutes);

// Clinic Management API routes
app.use('/api/clinic-management', clinicManagementRouter);

// Global error handler
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({ 
    error: 'Internal server error',
    message: process.env.NODE_ENV === 'development' ? err.message : undefined
  });
});

// Initialize scheduled jobs.
//
// Guarded because these jobs delete old clinics, so a local process against the
// production database should run none. DISABLE_SCHEDULED_JOBS=true also turns
// off the Google calls made while serving: the photo proxy's refresh-on-failure
// (utils/photoRefreshOnFailure.js) and the rating refresh on view
// (utils/ratingRefreshOnView.js).
// Set DISABLE_SCHEDULED_JOBS=true in a local .env; Render leaves it unset.
if (String(process.env.DISABLE_SCHEDULED_JOBS).toLowerCase() === 'true') {
  console.log('Scheduled jobs disabled via DISABLE_SCHEDULED_JOBS — no rating/photo refresh or cleanup will run.');
} else try {
  initScheduledJobs();
} catch (error) {
  console.error('Failed to initialize scheduled jobs:', error);
  // Continue without scheduled jobs rather than crashing
}

// Start server
//
// Validate deploy-time configuration before listening so a missing
// CLINIC_MANAGEMENT_API_KEY shows up in the deploy log rather than as a
// runtime failure the first time someone hits /bulk-import, /drafts or
// /duplicates. Non-fatal by default (the public search endpoints do not need
// the key); set CLINIC_MANAGEMENT_STRICT_CONFIG=true to make it fatal.
checkApiKeyConfig();

// GLO-29: admin JWTs have no fallback secret. Refuse to start without
// JWT_SECRET rather than run with admin auth broken or forgeable.
require('./clinic-management/middleware/adminAuth').assertJwtSecretConfigured();

// GLO-76: reload the Google photo budget before serving, so a deploy does not
// reset it. Capped at 10s so a slow database can never block startup.
// GLO-144/154: the same for today's on-failure refresh count, capped at 3s, so
// the daily cap is in place before the first photo can fail. Read-only, and
// skipped when refreshes are disabled.
const orNullAfter = (promise, ms) => Promise.race([
  promise,
  new Promise((resolve) => setTimeout(() => resolve(null), ms))
]);
const refresher = photoRefreshOnFailure();
Promise.all([
  orNullAfter(photoBudget.hydrate(), 10000),
  refresher.stats().disabled ? undefined : orNullAfter(refresher.hydrate(), 3000)
]).then(([loaded, refreshCount]) => {
  if (loaded === null) console.warn('[GLO-76] photo budget reload timed out; starting from 0');
  else console.log(`[GLO-76] photo budget: ${photoBudget.stats().used}/${photoBudget.stats().limit} used in window`);
  if (refreshCount === null) console.warn('[GLO-144] photo refresh count reload timed out; serving without it');
  else if (refreshCount !== undefined) {
    console.log(`[GLO-144] photo refresh on failure: ${refreshCount}/${refresher.stats().dailyCap} used in last 24h`);
  }
  // GLO-145: same for the rating refresh on view.
  const ratings = ratingRefreshOnView();
  if (!ratings.stats().disabled) {
    ratings.hydrate().then((n) =>
      console.log(`[GLO-145] rating refresh on view: ${n}/${ratings.stats().dailyCap} used in last 24h`));
  }
  app.listen(port, () => {
    console.log(`Server running on port ${port}`);
  });
});

// Exported so tests can mount the routes on an ephemeral server with the DB
// stubbed (see test/searchIndexShape.test.js). Startup behaviour is unchanged.
module.exports = app;
