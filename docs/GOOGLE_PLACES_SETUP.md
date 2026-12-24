# Google Places API Rating System - Setup Guide

## ✅ Implementation Complete

All components have been successfully implemented for the Google Places API rating system with database caching.

## 📋 What Was Implemented

### 1. Database Schema Updates
**File:** `schema/add_google_ratings.sql`

Added the following columns to the Clinics table:
- `PlaceID` - Google Place ID
- `GoogleRating` - Cached rating (DECIMAL 2,1)
- `GoogleReviewCount` - Number of reviews (INT)
- `GoogleReviewsJSON` - Full review data (NVARCHAR MAX)
- `LastRatingUpdate` - Last refresh timestamp (DATETIME)

### 2. Google Places API Integration
**File:** `utils/googlePlaces.js`

Features:
- ✅ Fetch place details from Google Places API
- ✅ Retry logic with exponential backoff
- ✅ Rate limiting for batch operations
- ✅ Comprehensive error handling
- ✅ Cache freshness checking
- ✅ Structured review parsing

### 3. Updated Clinic Endpoint
**File:** `app.js` - GET `/api/clinics/:clinicId`

Features:
- ✅ Responds from the database; a stale rating is refreshed in the background after the response
- ✅ Fast, consistent response times for users
- ✅ No risk of API timeouts affecting user experience
- ✅ Returns real rating/review data from database cache

### 4. Admin Refresh Endpoint
**File:** `app.js` - POST `/api/admin/refresh-ratings`

Features:
- ✅ Refresh single clinic or all clinics
- ✅ Batch processing with rate limiting
- ✅ Detailed response with success/failure counts
- ✅ Individual clinic update tracking

### 5. Rating Refresh on View
**File:** `utils/ratingRefreshOnView.js`

No scheduled job calls Google. Viewing a clinic whose rating is more than 30 days
old (or missing) queues one Place Details call. Limits and costs:
[GOOGLE_PLACES_COSTS.md](GOOGLE_PLACES_COSTS.md).

### 6. Dependencies Installed
- ✅ `node-cron` - Job scheduling
- ✅ `axios` - HTTP requests

### 7. Documentation
- ✅ Comprehensive README.md
- ✅ Environment variables documented
- ✅ API endpoint documentation
- ✅ Troubleshooting guide

## 🚀 Setup Instructions

### Step 1: Run Database Schema Update

Execute the SQL script to add required columns:

```sql
-- Connect to your database and run:
-- File: schema/add_google_ratings.sql
```

The script includes checks to prevent duplicate columns if re-run.

### Step 2: Update Environment Variables

Add to your `.env` file:

```env
# Google Places API Key (REQUIRED)
GOOGLE_PLACES_API_KEY=your_api_key_here

# Max rating refresh calls per 24h (OPTIONAL, default: 100, 0 disables)
RATING_REFRESH_ON_VIEW_DAILY_CAP=100
# Set for local runs: no scheduled jobs and no Google calls while serving
DISABLE_SCHEDULED_JOBS=true

# Timezone for scheduled jobs (OPTIONAL, default: America/Chicago)
TZ=America/Chicago
```

### Step 3: Obtain Google Places API Key

1. Go to [Google Cloud Console](https://console.cloud.google.com/)
2. Create a new project or select existing
3. Enable **Places API** (New)
4. Create credentials → API Key
5. Restrict the API key to Places API for security
6. Copy the key to your `.env` file

### Step 4: Populate PlaceID Column

For each clinic, you need to obtain its Google Place ID:

**Option A: Manual Lookup**
1. Search for the clinic on [Google Maps](https://maps.google.com)
2. Copy the Place ID from the URL or use the [Place ID Finder](https://developers.google.com/maps/documentation/javascript/examples/places-placeid-finder)

**Option B: Bulk Update SQL**
```sql
-- Example: Update PlaceIDs for clinics
UPDATE Clinics 
SET PlaceID = 'ChIJN1t_tDeuEmsRUsoyG83frY4' 
WHERE ClinicID = 1;

-- Add more updates as needed
```

### Step 5: Restart Server

```bash
node app.js
```

You should see:
```
Connected to MSSQL
Scheduled jobs disabled via DISABLE_SCHEDULED_JOBS — no rating/photo refresh or cleanup will run.
Server running on port 3001
```

## 🧪 Testing

### Test 1: Individual Clinic Rating Fetch

```bash
# Visit a clinic with a valid PlaceID
curl http://localhost:3001/api/clinics/1
```

Expected behavior:
- Returns cached data from the database immediately
- The response never waits on Google
- In production, a rating older than 30 days is refreshed in the background
- Use the admin endpoint to manually refresh if needed

### Test 2: Manual Refresh (Single Clinic)

```bash
curl -X POST http://localhost:3001/api/admin/refresh-ratings \
  -H "Content-Type: application/json" \
  -d '{"clinicId": 1}'
```

Expected response:
```json
{
  "message": "Rating refresh completed",
  "total": 1,
  "updated": 1,
  "failed": 0,
  "details": [
    {
      "clinicId": 1,
      "clinicName": "Example Clinic",
      "status": "success",
      "rating": 4.5,
      "reviewCount": 42
    }
  ]
}
```

### Test 3: Manual Refresh (All Clinics)

```bash
curl -X POST http://localhost:3001/api/admin/refresh-ratings \
  -H "Content-Type: application/json" \
  -d '{}'
```

### Test 4: Verify Database Updates

```sql
-- Check cached rating data
SELECT 
  ClinicID,
  ClinicName,
  PlaceID,
  GoogleRating,
  GoogleReviewCount,
  LastRatingUpdate
FROM Clinics
WHERE PlaceID IS NOT NULL;
```

### Test 5: Verify Fast Response Times

1. Request clinic endpoint: `curl http://localhost:3001/api/clinics/1`
2. Check response time - should be very fast (< 100ms)
3. With `DISABLE_SCHEDULED_JOBS=true`, viewing a clinic makes no Google calls
4. In production, rating calls happen only when:
   - A clinic with a stale or missing rating is viewed
   - The manual admin refresh endpoint is called

## 📊 Monitoring

`GET /api/health/photo-status` → `ratingRefreshOnView` shows calls used in the
last 24h against the cap. Each refresh logs a `[GLO-145]` line.

Check your Google Cloud Console (or `python3 -I scripts/googleSpendReport.py 7`)
for request counts, quota usage and costs.

## 🔧 Configuration Options

- `RATING_REFRESH_ON_VIEW_DAILY_CAP`: calls per 24h (default 100, `0` disables).
- The 30-day per-clinic cooldown is `COOLDOWN_DAYS` in `utils/ratingRefreshOnView.js`.

## ⚠️ Important Notes

### API Costs

- Google Places API is **not free** after certain limits
- Check [current pricing](https://developers.google.com/maps/billing-and-pricing/pricing)
- Place Details requests typically cost $0.017 per request
- Monitor usage in Google Cloud Console

### Security

- **Never commit** `.env` file to version control
- Restrict API key to specific IPs or domains in production
- Consider implementing authentication on admin endpoints
- Use HTTPS in production

### Database Maintenance

- Consider adding indexes for performance:
  ```sql
  CREATE INDEX IX_Clinics_LastRatingUpdate ON Clinics(LastRatingUpdate);
  ```
- Archive old review data if needed
- Monitor `GoogleReviewsJSON` column size

## 🐛 Troubleshooting

### Issue: No ratings showing up

**Check:**
1. Does the clinic have a `PlaceID` in the database?
2. Is `GOOGLE_PLACES_API_KEY` set in `.env`?
3. Check server logs for API errors
4. Verify the Place ID is valid on Google Maps

### Issue: "REQUEST_DENIED" error

**Solutions:**
1. Verify Places API is enabled in Google Cloud Console
2. Check API key restrictions
3. Ensure billing is enabled on Google Cloud project

### Issue: Ratings not updating

**Check:**
1. `LastRatingUpdate` timestamp in database (younger than 30 days is not refreshed)
2. `ratingRefreshOnView` in `/api/health/photo-status` (disabled, or cap used up)
3. Server logs for `[GLO-145]` errors
4. That the clinic was viewed in a browser (bots and `curl` are ignored)

### Issue: High API costs

**Solutions:**
1. Lower `RATING_REFRESH_ON_VIEW_DAILY_CAP` (`0` stops rating calls)
2. See [GOOGLE_PLACES_COSTS.md](GOOGLE_PLACES_COSTS.md)

## 📞 Support

If you encounter issues:

1. Check server logs for detailed error messages
2. Verify all environment variables are set correctly
3. Test Google API key with curl:
   ```bash
   curl "https://maps.googleapis.com/maps/api/place/details/json?place_id=YOUR_PLACE_ID&fields=rating&key=YOUR_API_KEY"
   ```
4. Review this setup guide and README.md

## ✨ Next Steps

Consider implementing:

- [ ] Authentication for admin endpoints
- [ ] Webhooks to notify when ratings change significantly
- [ ] Analytics dashboard for rating trends
- [ ] Email alerts for failed refreshes
- [ ] Review sentiment analysis

---

**Implementation Date:** September 29, 2025
**Version:** 1.0.0

