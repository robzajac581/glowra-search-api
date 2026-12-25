const { db, sql } = require('../../db');
const { primaryPhotoOrderSql } = require('../../services/primaryPhoto');
const {
  tableHasPhotoProvenance,
  provenanceSql,
  ownerProvenance,
  siteProvenance,
  googleProvenance
} = require('../../utils/photoProvenance');
const {
  siteImageReference,
  isSiteDraftPhoto,
  ownPhotoSql,
  siteHost,
  sitePhotosReady
} = require('../../utils/sitePhoto');
const { isPhotoProxyUrl, proxiedPhotoId } = require('../../utils/photoUrl');
const { visiblePhotoSql } = require('../../utils/hiddenPhotos');
const { assertNotBlocked, SitePhotoError } = require('./sitePhotoService');
const draftService = require('./draftService');
const duplicateDetectionService = require('./duplicateDetectionService');
const { normalizeCategory } = require('../../utils/categoryNormalizer');
const { fetchGooglePlaceDetails, fetchPlacePhotos } = require('../../utils/googlePlaces');
const { normalizeAddressForStorage } = require('../../utils/addressUtils');
const { proceduresTableHasPriceUnitColumn } = require('../../utils/procedurePriceUnitColumn');
const { loadProceduresClinicFkMeta } = require('../../utils/proceduresClinicFkShape');
const { normalizePriceUnitForStorage } = require('../../utils/priceUnitNormalizer');
const { canonicalStateForStorage } = require('../../utils/addressUtils');
const {
  normalizePromotionalFlagForStorage,
  readPromotionalFlagField
} = require('../../utils/promotionalFlagNormalizer');
const {
  proceduresTableHasIsPromotionalColumn
} = require('../../utils/procedureIsPromotionalColumn');

/**
 * A draft's photos, without echoes of photos already live: a link to our own
 * photo proxy would go dead as soon as the row behind it is replaced.
 */
function publishablePhotos(draft) {
  return (draft.photos || []).filter((photo) => !isPhotoProxyUrl(photo.photoUrl));
}

/**
 * Service to convert approved drafts into actual Clinics, Providers, and Procedures
 */
class ClinicCreationService {
  /**
   * Create clinic from approved draft
   * @param {number} draftId - Draft ID to approve
   * @param {Object} options - Approval options
   * @param {string} options.reviewedBy - User who approved
   * @param {string} options.photoSource - 'user' | 'google' | 'both'
   * @param {string} options.ratingSource - 'google' | 'manual'
   * @param {number} options.manualRating - Manual rating (if ratingSource is 'manual')
   * @param {number} options.manualReviewCount - Manual review count (if ratingSource is 'manual')
   * @returns {Promise<Object>} Created clinic data
   */
  async createClinicFromDraft(draftId, options = {}) {
    const {
      reviewedBy = null,
      photoSource = 'user',
      ratingSource = 'google',
      manualRating = null,
      manualReviewCount = null
    } = typeof options === 'string' ? { reviewedBy: options } : options;

    const draft = await draftService.getDraftById(draftId);
    if (!draft) {
      throw new Error('Draft not found');
    }

    // Validate draft has all required fields
    const validation = await draftService.validateForApproval(draftId);
    if (!validation.isValid) {
      throw new Error(`Draft missing required fields: ${validation.errors.join(', ')}`);
    }

    const pool = await db.getConnection();
    const transaction = new sql.Transaction(pool);

    try {
      await transaction.begin();
      await draftService.lockOpenDraft(draftId, transaction);

      // Check if this is an update to existing clinic (merge scenario)
      // Note: draft is now normalized to camelCase by draftService.getDraftById
      if (draft.duplicateClinicId) {
        const result = await this.updateExistingClinic(draft, transaction, reviewedBy, { photoSource, ratingSource, manualRating, manualReviewCount });
        await transaction.commit();
        return result;
      }

      // Hard guard: if PlaceID already exists, force merge instead of creating a new clinic.
      if (draft.placeId) {
        const placeIdDuplicate = await duplicateDetectionService.findExactPlaceIdDuplicate(draft.placeId);
        if (placeIdDuplicate?.clinicId) {
          const mergeDraft = {
            ...draft,
            duplicateClinicId: placeIdDuplicate.clinicId
          };
          const result = await this.updateExistingClinic(
            mergeDraft,
            transaction,
            reviewedBy,
            { photoSource, ratingSource, manualRating, manualReviewCount }
          );
          await transaction.commit();
          return result;
        }
      }

      // Fetch Google data if needed for ratings
      // Note: draft is now normalized to camelCase by draftService.getDraftById
      let googleRating = null;
      let googleReviewCount = null;
      let googleReviews = null;
      
      if (ratingSource === 'google' && draft.placeId) {
        try {
          const googleData = await fetchGooglePlaceDetails(draft.placeId, false);
          if (googleData) {
            googleRating = googleData.rating;
            googleReviewCount = googleData.reviewCount;
            googleReviews = googleData.reviews;
          }
        } catch (error) {
          console.warn('Failed to fetch Google rating, using draft values:', error.message);
          googleRating = draft.googleRating;
          googleReviewCount = draft.googleReviewCount;
        }
      } else if (ratingSource === 'manual') {
        googleRating = manualRating;
        googleReviewCount = manualReviewCount;
      }

      // Create new clinic
      // Note: ClinicID is NOT an IDENTITY column, so we need to manually get the next ID
      const maxIdRequest = new sql.Request(transaction);
      const maxIdResult = await maxIdRequest.query(`
        SELECT ISNULL(MAX(ClinicID), 0) + 1 AS NextID FROM Clinics
      `);
      const clinicId = maxIdResult.recordset[0].NextID;

      // Normalize address: store street only in Address, city/state/postalCode in separate columns
      const addr = normalizeAddressForStorage({
        address: draft.address,
        city: draft.city,
        state: draft.state,
        zipCode: draft.zipCode
      });

      const clinicRequest = new sql.Request(transaction);
      clinicRequest.input('clinicID', sql.Int, clinicId);
      clinicRequest.input('clinicName', sql.NVarChar, draft.clinicName);
      clinicRequest.input('address', sql.NVarChar, addr.street);
      clinicRequest.input('city', sql.NVarChar, addr.city || null);
      clinicRequest.input('state', sql.NVarChar, addr.state || null);
      clinicRequest.input('postalCode', sql.NVarChar, addr.postalCode || null);
      clinicRequest.input('phone', sql.NVarChar, draft.phone || null);
      clinicRequest.input('website', sql.NVarChar, draft.website || null);
      clinicRequest.input('latitude', sql.Decimal(10, 7), draft.latitude || null);
      clinicRequest.input('longitude', sql.Decimal(11, 7), draft.longitude || null);
      clinicRequest.input('placeID', sql.NVarChar, draft.placeId || null);
      clinicRequest.input('googleRating', sql.Decimal(2, 1), googleRating);
      clinicRequest.input('googleReviewCount', sql.Int, googleReviewCount);
      clinicRequest.input('googleReviewsJSON', sql.NVarChar(sql.MAX), googleReviews ? JSON.stringify(googleReviews) : null);

      await clinicRequest.query(`
        INSERT INTO Clinics (
          ClinicID, ClinicName, Address, City, State, PostalCode, Phone, Website,
          Latitude, Longitude, PlaceID, GoogleRating, GoogleReviewCount,
          GoogleReviewsJSON, LastRatingUpdate
        )
        VALUES (
          @clinicID, @clinicName, @address, @city, @state, @postalCode, @phone, @website,
          @latitude, @longitude, @placeID, @googleRating, @googleReviewCount,
          @googleReviewsJSON, GETDATE()
        )
      `);

      // Get or create LocationID
      const locationId = await this.getOrCreateLocation(addr.city || draft.city, addr.state || draft.state, transaction);

      // Update clinic with LocationID
      await transaction.request()
        .input('clinicID', sql.Int, clinicId)
        .input('locationID', sql.Int, locationId)
        .query('UPDATE Clinics SET LocationID = @locationID WHERE ClinicID = @clinicID');

      // Create GooglePlacesData entry
      await this.createGooglePlacesData(clinicId, draft, transaction);

      // Handle photos based on photoSource
      await this.handlePhotos(clinicId, draft, photoSource, transaction);

      // Create providers and store their IDs
      // Note: draft.providers is now normalized to camelCase
      const providerMap = new Map(); // Maps provider name to provider ID
      if (draft.providers && draft.providers.length > 0) {
        for (const providerData of draft.providers) {
          const providerId = await this.createProvider(clinicId, providerData, transaction);
          const mapKey = providerData.providerName || providerData.ProviderName;
          if (mapKey) {
            providerMap.set(mapKey, providerId);
          }
        }
      }

      // Create procedures (clinic is canonical; ProviderID optional when resolvable)
      // Note: draft.procedures is now normalized to camelCase
      if (draft.procedures && draft.procedures.length > 0) {
        for (const procedureData of draft.procedures) {
          const providerId = this.resolveProviderIdForProcedure(procedureData, providerMap);
          await this.createProcedure(clinicId, providerId || null, procedureData, transaction);
        }
      }

      // Update draft status
      await draftService.updateStatus(draftId, 'approved', reviewedBy, transaction);

      await transaction.commit();

      return {
        clinicId,
        clinicName: draft.clinicName,
        status: 'approved'
      };
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }

  /**
   * Extract photo reference from Google photo URL
   * @param {string} photoUrl - Google photo URL
   * @returns {string|null} - Photo reference or null if not found
   */
  extractPhotoReference(photoUrl) {
    if (!photoUrl) return null;
    try {
      const url = new URL(photoUrl);
      const photoRef = url.searchParams.get('photoreference');
      return photoRef || null;
    } catch {
      // If URL parsing fails, try regex extraction
      const match = photoUrl.match(/[?&]photoreference=([^&]+)/);
      return match ? match[1] : null;
    }
  }

  /**
   * Handle photos based on photoSource option
   * @param {number} clinicId - Clinic ID
   * @param {Object} draft - Draft object with photos (now normalized to camelCase)
   * @param {string} photoSource - 'user' | 'google' | 'both'
   * @param {Object} transaction - SQL transaction
   */
  async handlePhotos(clinicId, draft, photoSource, transaction) {
    // Note: draft.photos is now normalized to camelCase
    const photos = publishablePhotos(draft);
    const sitePhoto = photos.find(isSiteDraftPhoto);
    const userPhotos = photos.filter(p => p.source !== 'google' && p !== sitePhoto);
    const googlePhotosFromDraft = photos.filter(p => p.source === 'google');

    // Photos already on the clinic keep their place: new ones follow them, and
    // one becomes primary only if the clinic has no primary left.
    const { recordset: [onClinic] } = await transaction.request()
      .input('clinicId', sql.Int, clinicId)
      .query(`
        SELECT COUNT(*) AS Photos, MAX(DisplayOrder) AS LastOrder, MAX(CAST(IsPrimary AS INT)) AS HasPrimary
        FROM ClinicPhotos WHERE ClinicID = @clinicId
      `);
    const alreadyThere = onClinic?.Photos || 0;
    const firstOrder = alreadyThere > 0 ? (onClinic.LastOrder ?? -1) + 1 : 0;
    let added = 0;
    const nextOrder = () => firstOrder + added;
    const nextIsPrimary = () => (added === 0 && !onClinic?.HasPrimary ? 1 : 0);

    const hasProvenance = await tableHasPhotoProvenance(transaction, 'ClinicPhotos', { forWrite: true });
    const checkBlocks = await sitePhotosReady(transaction);

    // Add user photos first if using 'user' or 'both'
    if ((photoSource === 'user' || photoSource === 'both') && userPhotos.length > 0) {
      for (const photo of userPhotos) {
        if (checkBlocks && photo.photoUrl) await assertNotBlocked(transaction, { sourceUrl: photo.photoUrl });
        const request = new sql.Request(transaction);
        request.input('clinicId', sql.Int, clinicId);
        // User photos don't have Google photo references, use placeholder
        request.input('photoReference', sql.NVarChar(1000), `user-upload-${Date.now()}-${nextOrder()}`);
        request.input('photoURL', sql.NVarChar(2000), photo.photoUrl);
        request.input('isPrimary', sql.Bit, nextIsPrimary());
        request.input('displayOrder', sql.Int, nextOrder());
        request.input('photoType', sql.NVarChar(50), photo.photoType || 'clinic');

        const provenance = provenanceSql(request, hasProvenance, ownerProvenance(photo.photoUrl));

        await request.query(`
          INSERT INTO ClinicPhotos (ClinicID, PhotoReference, PhotoURL, IsPrimary, DisplayOrder, LastUpdated${provenance.columns})
          VALUES (@clinicId, @photoReference, @photoURL, @isPrimary, @displayOrder, GETDATE()${provenance.values})
        `);

        added++;
      }
    }

    // The clinic's website photo is published whatever photoSource says: it is
    // on the draft only because an admin put it there. (GLO-158)
    if (sitePhoto) {
      const place = { displayOrder: nextOrder(), isPrimary: nextIsPrimary() };
      await this.publishSitePhoto(clinicId, sitePhoto, place, hasProvenance, transaction);
      added++;
    }

    // Add Google photos if using 'google' or 'both'
    if (photoSource === 'google' || photoSource === 'both') {
      // First try to use Google photos from draft
      if (googlePhotosFromDraft.length > 0) {
        // Limit Google photos based on source
        const maxGooglePhotos = photoSource === 'both' ? Math.max(0, 5 - added) : 10;
        const photosToAdd = googlePhotosFromDraft.slice(0, maxGooglePhotos);

        for (const photo of photosToAdd) {
          const request = new sql.Request(transaction);
          request.input('clinicId', sql.Int, clinicId);
          // Extract photo reference from URL or use photo.reference if available
          const photoReference = photo.reference || this.extractPhotoReference(photo.photoUrl) || `google-${Date.now()}-${nextOrder()}`;
          request.input('photoReference', sql.NVarChar(1000), photoReference);
          request.input('photoURL', sql.NVarChar(2000), photo.photoUrl);
          request.input('width', sql.Int, photo.width || null);
          request.input('height', sql.Int, photo.height || null);
          request.input('isPrimary', sql.Bit, nextIsPrimary());
          request.input('displayOrder', sql.Int, nextOrder());

          const provenance = provenanceSql(request, hasProvenance, googleProvenance(photo.photoUrl));

          await request.query(`
            INSERT INTO ClinicPhotos (ClinicID, PhotoReference, PhotoURL, Width, Height, IsPrimary, DisplayOrder, LastUpdated${provenance.columns})
            VALUES (@clinicId, @photoReference, @photoURL, @width, @height, @isPrimary, @displayOrder, GETDATE()${provenance.values})
          `);
          
          added++;
        }
      } else if (draft.placeId && alreadyThere + added === 0) {
        // Fallback: fetch from Google API (billed), only for a clinic that would
        // otherwise have no photo at all. Its own photos count (GLO-144).
        try {
          const googlePhotos = await fetchPlacePhotos(draft.placeId);
          
          // Limit Google photos based on source
          const maxGooglePhotos = photoSource === 'both' ? Math.max(0, 5 - added) : 10;
          const photosToAdd = googlePhotos.slice(0, maxGooglePhotos);

          for (const photo of photosToAdd) {
            const request = new sql.Request(transaction);
            request.input('clinicId', sql.Int, clinicId);
            // Google photos from API have reference field
            const photoReference = photo.reference || this.extractPhotoReference(photo.urls?.large || photo.url) || `google-${Date.now()}-${nextOrder()}`;
            request.input('photoReference', sql.NVarChar(1000), photoReference);
            request.input('photoURL', sql.NVarChar(2000), photo.urls?.large || photo.url);
            request.input('width', sql.Int, photo.width || null);
            request.input('height', sql.Int, photo.height || null);
            request.input('isPrimary', sql.Bit, nextIsPrimary());
            request.input('displayOrder', sql.Int, nextOrder());

            const provenance = provenanceSql(request, hasProvenance, googleProvenance(photo.urls?.large || photo.url));

            await request.query(`
              INSERT INTO ClinicPhotos (ClinicID, PhotoReference, PhotoURL, Width, Height, IsPrimary, DisplayOrder, LastUpdated${provenance.columns})
              VALUES (@clinicId, @photoReference, @photoURL, @width, @height, @isPrimary, @displayOrder, GETDATE()${provenance.values})
            `);
            
            added++;
          }
        } catch (error) {
          console.warn('Failed to fetch Google photos:', error.message);
          // Continue without Google photos
        }
      }
    }

    // The primary photo was removed and nothing new took its place.
    if (added === 0 && alreadyThere > 0 && !onClinic.HasPrimary) {
      await transaction.request()
        .input('clinicId', sql.Int, clinicId)
        .query(`
          UPDATE ClinicPhotos SET IsPrimary = 1
          WHERE PhotoID = (
            SELECT TOP 1 PhotoID FROM ClinicPhotos
            WHERE ClinicID = @clinicId
            ORDER BY ${primaryPhotoOrderSql(hasProvenance)}
          )
        `);
    }

    // Update GooglePlacesData.Photo with primary photo URL
    if (added > 0) {
      const primaryPhotoResult = await transaction.request()
        .input('clinicId', sql.Int, clinicId)
        .query(`
          SELECT TOP 1 PhotoURL FROM ClinicPhotos 
          WHERE ClinicID = @clinicId 
          ORDER BY ${primaryPhotoOrderSql(hasProvenance)}
        `);

      // A website photo has no PhotoURL: it is served by PhotoID only.
      if (primaryPhotoResult.recordset[0]?.PhotoURL) {
        await transaction.request()
          .input('clinicId', sql.Int, clinicId)
          .input('photoURL', sql.NVarChar(2000), primaryPhotoResult.recordset[0].PhotoURL)
          .query(`
            UPDATE GooglePlacesData SET Photo = @photoURL WHERE ClinicID = @clinicId
          `);
      }
    }
  }

  /** Write the ClinicPhotos row for a draft's website photo. The image is already stored. */
  async publishSitePhoto(clinicId, photo, { displayOrder, isPrimary }, hasProvenance, transaction) {
    if (!hasProvenance) {
      throw new SitePhotoError(503, 'site_photos_not_set_up', 'Website photos need migrations/addPhotoProvenance.sql');
    }
    await assertNotBlocked(transaction, {
      imageHash: photo.imageHash, sourceUrl: photo.sourceURL, pageUrl: photo.sourcePageURL
    });

    const request = new sql.Request(transaction);
    request.input('clinicId', sql.Int, clinicId);
    request.input('photoReference', sql.NVarChar(1000), siteImageReference(photo.imageHash));
    request.input('width', sql.Int, photo.width || null);
    request.input('height', sql.Int, photo.height || null);
    request.input('attributionText', sql.NVarChar(500), `Photo from ${siteHost(photo.sourcePageURL)}`);
    request.input('attributionURL', sql.NVarChar(1000), photo.sourcePageURL);
    request.input('isPrimary', sql.Bit, isPrimary);
    request.input('displayOrder', sql.Int, displayOrder);
    const provenance = provenanceSql(request, hasProvenance, siteProvenance(photo));

    await request.query(`
      INSERT INTO ClinicPhotos (ClinicID, PhotoReference, PhotoURL, Width, Height, AttributionText, AttributionURL, IsPrimary, DisplayOrder, LastUpdated${provenance.columns})
      VALUES (@clinicId, @photoReference, '', @width, @height, @attributionText, @attributionURL, @isPrimary, @displayOrder, GETDATE()${provenance.values})
    `);
  }

  /**
   * Replace an existing clinic's photos with the ones an approved draft brings.
   *
   * The clinic's own photos (uploads, website photo) go only when the draft
   * brings new ones of the same kind. Google photos go when the draft brings
   * Google photos, when 'user' uploads take over, or when the PlaceID changed
   * and they show another business. (GLO-158)
   *
   * An edit also sends back links to the live photos it wants to keep. If it
   * lists any, that list decides about uploads and Google photos: listed ones
   * stay, even next to new uploads, and unlisted ones were removed by the
   * editor. A photo the editor can't have seen is not theirs to remove, so it
   * stays: one written after the draft was submitted, or one we hide. New
   * Google photos still replace all the old ones, which they would otherwise
   * duplicate.
   *
   * @param {boolean} placeIdChanged - the draft gives the clinic another PlaceID
   */
  async replacePhotos(clinicId, draft, photoSource, placeIdChanged, transaction) {
    const photos = publishablePhotos(draft);
    const hasSitePhoto = photos.some(isSiteDraftPhoto);
    const usesUserPhotos = photoSource !== 'google' && photos.some(p => p.source !== 'google' && !isSiteDraftPhoto(p));
    const usesGooglePhotos = photoSource === 'google' || photoSource === 'both';
    const keptIds = await this.keptPhotoIds(clinicId, draft, transaction);
    const listsKept = keptIds.length > 0;
    if (!hasSitePhoto && !usesUserPhotos && !usesGooglePhotos && !listsKept) return;

    const bringsGooglePhotos = usesGooglePhotos && photos.some(p => p.source === 'google');
    // Another business's photos go only when something can take their place:
    // 'user' with nothing new would leave the clinic with no photo at all.
    const replacesAllGoogle = bringsGooglePhotos
      || (placeIdChanged && (usesGooglePhotos || usesUserPhotos || hasSitePhoto));
    const replacesGoogle = replacesAllGoogle || listsKept || (usesUserPhotos && !usesGooglePhotos);
    // The IDs are integers read from the database, so safe to write into the
    // SQL. Both dates are GETDATE() on the database server; if either is NULL
    // the comparison is not true and the photo stays.
    const unlisted = listsKept
      ? ` AND PhotoID NOT IN (${keptIds.join(', ')}) AND ${visiblePhotoSql()}`
        + ' AND LastUpdated <= (SELECT SubmittedAt FROM ClinicDrafts WHERE DraftID = @draftId)'
      : '';

    const replaced = [
      hasSitePhoto && "PhotoReference LIKE 'site-image-%'",
      (usesUserPhotos || listsKept) && `(PhotoReference LIKE 'user-upload%'${unlisted})`,
      replacesGoogle && `(NOT ${ownPhotoSql()}${replacesAllGoogle ? '' : unlisted})`
    ].filter(Boolean);
    if (replaced.length > 0) {
      await transaction.request()
        .input('clinicId', sql.Int, clinicId)
        .input('draftId', sql.Int, draft.draftId)
        .query(`DELETE FROM ClinicPhotos WHERE ClinicID = @clinicId AND (${replaced.join(' OR ')})`);
    }

    await this.handlePhotos(clinicId, draft, photoSource, transaction);
  }

  /** PhotoIDs of this clinic's live photos that the draft links to. Other clinics' IDs don't count. */
  async keptPhotoIds(clinicId, draft, transaction) {
    const linked = new Set((draft.photos || []).map((photo) => proxiedPhotoId(photo.photoUrl)));
    linked.delete(null);
    if (linked.size === 0) return [];
    const { recordset } = await transaction.request()
      .input('clinicId', sql.Int, clinicId)
      .query('SELECT PhotoID FROM ClinicPhotos WHERE ClinicID = @clinicId');
    return recordset.map((row) => row.PhotoID).filter((id) => linked.has(id));
  }

  /** Would this draft give the clinic a different PlaceID? Call before updating Clinics. */
  async changesPlaceId(clinicId, draft, transaction) {
    if (!draft.placeId) return false;
    const { recordset } = await transaction.request()
      .input('clinicId', sql.Int, clinicId)
      .query('SELECT PlaceID FROM Clinics WHERE ClinicID = @clinicId');
    return (recordset[0]?.PlaceID || '').trim() !== String(draft.placeId).trim();
  }

  /**
   * Update existing clinic (for merge scenarios)
   * Note: draft is now normalized to camelCase by draftService.getDraftById
   */
  async updateExistingClinic(draft, transaction, reviewedBy, options = {}) {
    const {
      photoSource = 'user',
      ratingSource = 'google',
      manualRating = null,
      manualReviewCount = null
    } = options;
    
    const clinicId = draft.duplicateClinicId;
    const placeIdChanged = await this.changesPlaceId(clinicId, draft, transaction);
    const request = new sql.Request(transaction);

    // Update clinic fields (using camelCase from normalized draft)
    const updates = [];
    if (draft.phone) {
      updates.push('Phone = @phone');
      request.input('phone', sql.NVarChar, draft.phone);
    }
    if (draft.website) {
      updates.push('Website = @website');
      request.input('website', sql.NVarChar, draft.website);
    }
    if (draft.address) {
      const addr = normalizeAddressForStorage({
        address: draft.address,
        city: draft.city,
        state: draft.state,
        zipCode: draft.zipCode
      });
      updates.push('Address = @address');
      updates.push('City = @city');
      updates.push('State = @state');
      updates.push('PostalCode = @postalCode');
      request.input('address', sql.NVarChar, addr.street);
      request.input('city', sql.NVarChar, addr.city || null);
      request.input('state', sql.NVarChar, addr.state || null);
      request.input('postalCode', sql.NVarChar, addr.postalCode || null);
    }
    if (draft.placeId) {
      updates.push('PlaceID = @placeID');
      request.input('placeID', sql.NVarChar, draft.placeId);
    }
    if (draft.latitude) {
      updates.push('Latitude = @latitude');
      request.input('latitude', sql.Decimal(10, 7), draft.latitude);
    }
    if (draft.longitude) {
      updates.push('Longitude = @longitude');
      request.input('longitude', sql.Decimal(11, 7), draft.longitude);
    }

    // Update ratings if provided
    if (ratingSource === 'google' && draft.placeId) {
      try {
        const googleData = await fetchGooglePlaceDetails(draft.placeId, false);
        if (googleData) {
          updates.push('GoogleRating = @googleRating');
          updates.push('GoogleReviewCount = @googleReviewCount');
          request.input('googleRating', sql.Decimal(2, 1), googleData.rating);
          request.input('googleReviewCount', sql.Int, googleData.reviewCount);
        }
      } catch (error) {
        console.warn('Failed to fetch Google rating, using draft values:', error.message);
        if (draft.googleRating) {
          updates.push('GoogleRating = @googleRating');
          request.input('googleRating', sql.Decimal(2, 1), draft.googleRating);
        }
        if (draft.googleReviewCount) {
          updates.push('GoogleReviewCount = @googleReviewCount');
          request.input('googleReviewCount', sql.Int, draft.googleReviewCount);
        }
      }
    } else if (ratingSource === 'manual') {
      if (manualRating !== null) {
        updates.push('GoogleRating = @googleRating');
        request.input('googleRating', sql.Decimal(2, 1), manualRating);
      }
      if (manualReviewCount !== null) {
        updates.push('GoogleReviewCount = @googleReviewCount');
        request.input('googleReviewCount', sql.Int, manualReviewCount);
      }
    }

    if (updates.length > 0) {
      request.input('clinicID', sql.Int, clinicId);
      await request.query(`
        UPDATE Clinics
        SET ${updates.join(', ')}
        WHERE ClinicID = @clinicID
      `);
    }

    await this.replacePhotos(clinicId, draft, photoSource, placeIdChanged, transaction);

    // Add new providers if they don't exist (using camelCase from normalized draft)
    if (draft.providers && draft.providers.length > 0) {
      for (const providerData of draft.providers) {
        // Check if provider already exists
        const existingProvider = await transaction.request()
          .input('clinicID', sql.Int, clinicId)
          .input('providerName', sql.NVarChar, providerData.providerName)
          .query(`
            SELECT ProviderID FROM Providers
            WHERE ClinicID = @clinicID AND ProviderName = @providerName
          `);

        if (existingProvider.recordset.length === 0) {
          await this.createProvider(clinicId, providerData, transaction);
        }
      }
    }

    // Add new procedures (using camelCase from normalized draft)
    if (draft.procedures && draft.procedures.length > 0) {
      // Get existing providers for this clinic
      const existingProviders = await transaction.request()
        .input('clinicID', sql.Int, clinicId)
        .query('SELECT ProviderID, ProviderName FROM Providers WHERE ClinicID = @clinicID');

      const providerMap = new Map();
      existingProviders.recordset.forEach(p => providerMap.set(p.ProviderName, p.ProviderID));

      for (const procedureData of draft.procedures) {
        const providerId = this.resolveProviderIdForProcedure(procedureData, providerMap);
        await this.createProcedure(clinicId, providerId || null, procedureData, transaction);
      }
    }

    // Update draft status
    await draftService.updateStatus(draft.draftId, 'merged', reviewedBy, transaction);

    return {
      clinicId,
      clinicName: draft.clinicName,
      status: 'merged'
    };
  }

  /**
   * Map a draft procedure to a ProviderID using providerName, ProviderNames (array / JSON),
   * trim-aware key lookup, then the first provider in the map (merge path relies on this).
   * @param {Object} procedureData
   * @param {Map<string, number>} providerMap ProviderName -> ProviderID
   * @returns {number|null}
   */
  resolveProviderIdForProcedure(procedureData, providerMap) {
    const getFromMap = (name) => {
      if (name == null || name === '') return null;
      const s = String(name).trim();
      if (!s) return null;
      if (providerMap.has(s)) return providerMap.get(s);
      for (const [k, v] of providerMap) {
        if (k != null && String(k).trim() === s) return v;
      }
      return null;
    };

    let providerId = getFromMap(procedureData.providerName || procedureData.ProviderName);

    if (!providerId && procedureData.providerNames != null) {
      let names = procedureData.providerNames;
      if (typeof names === 'string') {
        try {
          names = JSON.parse(names);
        } catch {
          names = [];
        }
      }
      if (Array.isArray(names)) {
        for (const n of names) {
          providerId = getFromMap(n);
          if (providerId) break;
        }
      }
    }

    if (!providerId && providerMap.size > 0) {
      providerId = Array.from(providerMap.values())[0];
    }

    return providerId || null;
  }

  /**
   * Get or create location
   * Note: LocationID is NOT an IDENTITY column in production, so we assign the next ID manually
   * (same pattern as getOrCreateCategory).
   */
  async getOrCreateLocation(city, rawState, transaction) {
    // Locations.State is compared against Clinics.State with a plain
    // case-insensitive equality test in duplicateDetectionService.js:401-402,
    // so it has to be stored in the same canonical form or that check misses.
    const state = canonicalStateForStorage(rawState) || null;
    // Try to find existing location
    const findRequest = new sql.Request(transaction);
    findRequest.input('city', sql.NVarChar, city);
    findRequest.input('state', sql.NVarChar, state);

    const findResult = await findRequest.query(`
      SELECT TOP 1 LocationID
      FROM Locations
      WHERE City = @city AND State = @state
    `);

    if (findResult.recordset.length > 0) {
      return findResult.recordset[0].LocationID;
    }

    const maxIdRequest = new sql.Request(transaction);
    const maxIdResult = await maxIdRequest.query(`
      SELECT ISNULL(MAX(LocationID), 0) + 1 AS NextID FROM Locations
    `);
    const nextLocationId = maxIdResult.recordset[0].NextID;

    const createRequest = new sql.Request(transaction);
    createRequest.input('locationId', sql.Int, nextLocationId);
    createRequest.input('city', sql.NVarChar, city);
    createRequest.input('state', sql.NVarChar, state);

    await createRequest.query(`
      INSERT INTO Locations (LocationID, City, State)
      VALUES (@locationId, @city, @state)
    `);

    return nextLocationId;
  }

  /**
   * Create provider
   * Note: ProviderID is NOT an IDENTITY column in production; assign next ID manually (same as ClinicID / Locations).
   * Accepts both camelCase (from normalized draft) and PascalCase (for backward compatibility)
   */
  async createProvider(clinicId, providerData, transaction) {
    const maxIdRequest = new sql.Request(transaction);
    const maxIdResult = await maxIdRequest.query(`
      SELECT ISNULL(MAX(ProviderID), 0) + 1 AS NextID FROM Providers
    `);
    const nextProviderId = maxIdResult.recordset[0].NextID;

    const request = new sql.Request(transaction);
    request.input('providerID', sql.Int, nextProviderId);
    request.input('clinicID', sql.Int, clinicId);
    // Support both camelCase and PascalCase for backward compatibility
    request.input('providerName', sql.NVarChar, providerData.providerName || providerData.ProviderName);
    request.input('photoURL', sql.NVarChar, providerData.photoUrl || providerData.PhotoURL || null);

    await request.query(`
      INSERT INTO Providers (ProviderID, ClinicID, ProviderName, PhotoURL)
      VALUES (@providerID, @clinicID, @providerName, @photoURL)
    `);

    return nextProviderId;
  }

  /**
   * Create procedure
   * Note: ProcedureID is NOT an IDENTITY column, so we need to manually get the next ID
   * Accepts both camelCase (from normalized draft) and PascalCase (for backward compatibility)
   * @param {number} clinicId - Owning clinic (canonical)
   * @param {number|null} providerId - Optional provider attribution (same clinic)
   * @param {Object} procedureData - Procedure data
   * @param {Object} transaction - SQL transaction
   */
  async createProcedure(clinicId, providerId, procedureData, transaction) {
    // Support both camelCase and PascalCase for backward compatibility
    const category = procedureData.category || procedureData.Category;
    const procedureName = procedureData.procedureName || procedureData.ProcedureName;
    const averageCost = procedureData.averageCost || procedureData.AverageCost;
    const rawUnit =
      procedureData.priceUnit ?? procedureData.PriceUnit ?? procedureData.unit ?? null;
    // Previously this stored String(rawUnit).trim() verbatim, so anything the
    // caller sent landed in Procedures.PriceUnit -- this path runs on draft
    // approval and has no validateProcedure() in front of it. Normalising here
    // resolves known spellings and drops junk (logged, not stored) rather than
    // failing the approval, since a bad unit must not block a clinic going live.
    const priceUnit = normalizePriceUnitForStorage(
      rawUnit,
      `createProcedure clinic=${clinicId} procedure=${JSON.stringify(procedureName)}`
    );

    // GLO-72. This is the path that puts a price in front of patients, so it
    // is the one that most needs to preserve "not assessed" rather than invent
    // "standard rate". readPromotionalFlagField() covers the camelCase and
    // PascalCase spellings this method already accepts for every other field;
    // absent -> null, junk -> null and logged. As with priceUnit, a bad value
    // must not block an approval.
    const isPromotional = normalizePromotionalFlagForStorage(
      readPromotionalFlagField(procedureData),
      `createProcedure clinic=${clinicId} procedure=${JSON.stringify(procedureName)}`
    );

    // Get or create CategoryID
    const categoryId = await this.getOrCreateCategory(category, transaction);

    const fkMeta = await loadProceduresClinicFkMeta(transaction);
    let locationID;
    if (fkMeta.locationIdUseNull) {
      locationID = null;
    } else if (fkMeta.locationIdReferencesClinicId) {
      locationID = clinicId;
    } else {
      const locResult = await transaction
        .request()
        .input('clinicID', sql.Int, clinicId)
        .query('SELECT LocationID FROM Clinics WHERE ClinicID = @clinicID');
      locationID = locResult.recordset[0]?.LocationID ?? null;
    }

    // ProcedureID is NOT an IDENTITY column, so we need to manually get the next ID
    const maxIdRequest = new sql.Request(transaction);
    const maxIdResult = await maxIdRequest.query(`
      SELECT ISNULL(MAX(ProcedureID), 0) + 1 AS NextID FROM Procedures
    `);
    const procedureId = maxIdResult.recordset[0].NextID;

    const request = new sql.Request(transaction);
    request.input('procedureID', sql.Int, procedureId);
    request.input('clinicID', sql.Int, clinicId);
    request.input('providerID', sql.Int, providerId);
    request.input('procedureName', sql.NVarChar, procedureName);
    request.input('categoryID', sql.Int, categoryId);
    request.input('averageCost', sql.Decimal(10, 2), averageCost || null);
    request.input('locationID', sql.Int, locationID);

    // Optional columns are appended by name rather than branching the whole
    // INSERT per combination: with PriceUnit and IsPromotional both guarded,
    // the literal-SQL approach would need four copies of the same statement.
    const columns = [
      'ProcedureID', 'ClinicID', 'ProviderID', 'ProcedureName', 'CategoryID',
      'AverageCost', 'LocationID'
    ];
    const values = [
      '@procedureID', '@clinicID', '@providerID', '@procedureName', '@categoryID',
      '@averageCost', '@locationID'
    ];

    const hasPriceUnitCol = await proceduresTableHasPriceUnitColumn(transaction);
    if (hasPriceUnitCol) {
      request.input('priceUnit', sql.NVarChar(50), priceUnit);
      columns.push('PriceUnit');
      values.push('@priceUnit');
    }

    const hasIsPromotionalCol = await proceduresTableHasIsPromotionalColumn(transaction);
    if (hasIsPromotionalCol) {
      request.input('isPromotional', sql.Bit, isPromotional);
      columns.push('IsPromotional');
      values.push('@isPromotional');
    }

    await request.query(`
      INSERT INTO Procedures (
        ${columns.join(', ')}
      )
      VALUES (
        ${values.join(', ')}
      )
    `);
  }

  /**
   * Get or create category
   * Note: CategoryID may NOT be an IDENTITY column, so we handle both cases
   */
  async getOrCreateCategory(categoryName, transaction) {
    const findRequest = new sql.Request(transaction);
    findRequest.input('category', sql.NVarChar, categoryName);

    const findResult = await findRequest.query(`
      SELECT TOP 1 CategoryID
      FROM Categories
      WHERE Category = @category
    `);

    if (findResult.recordset.length > 0) {
      return findResult.recordset[0].CategoryID;
    }

    // CategoryID may not be an IDENTITY column, so we manually get the next ID
    const maxIdRequest = new sql.Request(transaction);
    const maxIdResult = await maxIdRequest.query(`
      SELECT ISNULL(MAX(CategoryID), 0) + 1 AS NextID FROM Categories
    `);
    const nextCategoryId = maxIdResult.recordset[0].NextID;

    // Create new category with manually generated ID
    const createRequest = new sql.Request(transaction);
    createRequest.input('categoryId', sql.Int, nextCategoryId);
    createRequest.input('category', sql.NVarChar, categoryName);

    await createRequest.query(`
      INSERT INTO Categories (CategoryID, Category)
      VALUES (@categoryId, @category)
    `);

    return nextCategoryId;
  }

  /**
   * Create GooglePlacesData entry
   * Note: draft is now normalized to camelCase by draftService.getDraftById
   * Stores Street (street only), City, State, PostalCode separately to prevent duplication
   */
  async createGooglePlacesData(clinicId, draft, transaction) {
    const addr = normalizeAddressForStorage({
      address: draft.address,
      city: draft.city,
      state: draft.state,
      zipCode: draft.zipCode
    });

    const fullAddress = [addr.street, addr.city, addr.state, addr.postalCode]
      .filter(Boolean)
      .join(', ');

    const request = new sql.Request(transaction);
    request.input('clinicID', sql.Int, clinicId);
    // The column is NOT NULL, and a clinic can have no PlaceID (GLO-158).
    request.input('placeID', sql.NVarChar, draft.placeId || '');
    request.input('businessName', sql.NVarChar, draft.clinicName);
    request.input('fullAddress', sql.NVarChar, fullAddress || draft.address);
    request.input('street', sql.NVarChar, addr.street || null);
    request.input('city', sql.NVarChar, addr.city || null);
    request.input('state', sql.NVarChar, addr.state || null);
    request.input('postalCode', sql.NVarChar, addr.postalCode || null);
    request.input('website', sql.NVarChar, draft.website || null);
    request.input('email', sql.NVarChar, draft.email || null);
    request.input('category', sql.NVarChar, normalizeCategory(draft.category));

    await request.query(`
      INSERT INTO GooglePlacesData (
        ClinicID, PlaceID, BusinessName, FullAddress,
        Street, City, State, PostalCode, Website, Email, Category
      )
      VALUES (
        @clinicID, @placeID, @businessName, @fullAddress,
        @street, @city, @state, @postalCode, @website, @email, @category
      )
    `);
  }
}

module.exports = new ClinicCreationService();

