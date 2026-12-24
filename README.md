# Glowra Search API

Backend API for the Glowra clinic search and rating system.

## Features

- Clinic search with filtering by location, price, specialty, and category
- Google Places API integration for clinic ratings, reviews, and photos
- Gallery photos included in search index (up to 5 photos per clinic)
- Automatic rating cache with configurable expiration
- Google ratings refreshed when a clinic is viewed (at most monthly); Google photos refreshed only when they break
- Admin endpoints for manual rating and photo updates
- Photo proxy with server-side caching to prevent rate limiting

## Setup

### Prerequisites

- Node.js (v14 or higher)
- SQL Server database
- Google Places API key

### Installation

1. Clone the repository
2. Install dependencies:
   ```bash
   npm install
   ```

3. Create a `.env` file in the root directory with the following variables:

   ```env
   # Database Configuration
   DB_DRIVER={ODBC Driver 17 for SQL Server}
   DB_SERVER=your_server.database.windows.net
   DB_NAME=your_database_name
   DB_USER=your_username
   DB_PASSWORD=your_password

   # Google Places API
   GOOGLE_PLACES_API_KEY=your_google_places_api_key_here

   # Rating Cache Configuration
   RATING_CACHE_HOURS=24

   # Server Configuration
   PORT=3001
   NODE_ENV=development
   
   # API Base URL (optional - for photo proxy URLs and provider photos)
   # If not set, automatically constructs from request (e.g., http://localhost:3001 or https://your-domain.com)
   # Only set this if you need to override the automatic detection
   # API_BASE_URL=https://glowra-search-api.onrender.com

   # Timezone for scheduled jobs (optional, defaults to America/New_York)
   TZ=America/Chicago
   ```

4. Run the database schema update script:
   ```sql
   -- Execute the SQL script in schema/add_google_ratings.sql
   -- This will add the necessary columns to your Clinics table
   ```

### Running the Server

```bash
node app.js
```

The server will start on port 3001 (or the port specified in your `.env` file).

## Database Schema

### Required Columns in Clinics Table

The following columns are required for the Google Places integration:

- `PlaceID` (NVARCHAR(255)): Google Place ID for the clinic
- `GoogleRating` (DECIMAL(2,1)): Cached Google rating (0.0 - 5.0)
- `GoogleReviewCount` (INT): Number of Google reviews
- `GoogleReviewsJSON` (NVARCHAR(MAX)): JSON array of review details
- `LastRatingUpdate` (DATETIME): Timestamp of last rating refresh

Run the provided SQL script in `schema/add_google_ratings.sql` to add these columns automatically.

**Procedures and clinic ownership** (`Procedures.ClinicID`, `Procedures.LocationID`, legacy vs geographic FKs): see `docs/PROCEDURES_CLINICS_LOCATIONS_SCHEMA.md`.

## Clinic Management API

The Clinic Management API provides a complete draft/approval workflow for bulk clinic imports and form submissions. This module is self-contained and can be accessed via Swagger UI.

### Quick Start

1. **Access Swagger UI**: `http://localhost:3001/api/clinic-management/docs`
2. **Set API Key**: Add `CLINIC_MANAGEMENT_API_KEY` to your `.env` file
3. **Run Migration**: `npm run migrate:clinic-management` (if not already done)

### Features

- ✅ Excel bulk import with validation
- ✅ Duplicate detection (PlaceID, fuzzy matching, phone, website)
- ✅ Draft/approval workflow
- ✅ Form integration endpoints
- ✅ Interactive Swagger documentation
- ✅ API key authentication

### Documentation

Complete documentation is available in the `clinic-management/` directory:

- **Quick Start**: `clinic-management/docs/QUICK_START.md`
- **API Documentation**: `clinic-management/docs/API_DOCUMENTATION.md`
- **Excel Template Guide**: `clinic-management/docs/EXCEL_TEMPLATE_GUIDE.md`
- **Duplicate Detection Guide**: `clinic-management/docs/DUPLICATE_DETECTION_GUIDE.md`
- **Integration Guide**: `clinic-management/docs/INTEGRATION_GUIDE.md`
- **Setup Guide**: `clinic-management/docs/SETUP_GUIDE.md`

### Key Endpoints

- `GET /api/clinic-management/docs` - Swagger UI
- `POST /api/clinic-management/bulk-import` - Upload Excel file
- `GET /api/clinic-management/drafts` - List drafts
- `POST /api/clinic-management/drafts/:id/approve` - Approve draft
- `POST /api/clinic-management/forms/submit` - Form submission

See `clinic-management/README.md` for complete details.

## API Endpoints

### Clinic Endpoints

#### Get Clinic Details
```
GET /api/clinics/:clinicId
```

Returns clinic details including cached Google ratings and reviews from the database. The response never waits on Google. If the stored rating is more than 30 days old or missing, a background refresh may be queued after the response is sent (see *Rating Refresh on View*).

**Response:**
```json
{
  "ClinicID": 1,
  "ClinicName": "Example Clinic",
  "Address": "123 Main St",
  "Website": "https://example.com",
  "PlaceID": "ChIJN1t_tDeuEmsRUsoyG83frY4",
  "rating": 4.5,
  "reviewCount": 42,
  "reviews": [...],
  "isOpen": true,
  "lastRatingUpdate": "2025-09-29T10:30:00.000Z"
}
```

#### Get Clinic Providers
```
GET /api/clinics/:clinicId/providers
```

Returns list of providers/doctors for the specified clinic.

#### Get Clinic Procedures
```
GET /api/clinics/:clinicId/procedures
```

Returns procedures offered by the clinic, grouped by category (or flat with `?flat=true`). Each procedure may include optional `priceUnit` (string suffix such as `/unit` or `/session`) when stored; otherwise the field is omitted.

#### Get Clinic Photo (Proxy)
```
GET /api/photos/clinic/:clinicId
```

**NEW:** Proxies Google Places photos with server-side caching to prevent rate limiting. This endpoint resolves the 429 (Too Many Requests) errors that occur when loading photos directly from Google Places API.

**Response:**
- Returns actual image binary data (`image/jpeg` or `image/png`)
- Includes caching headers for 7-day browser caching
- `X-Cache: HIT` header indicates cached image
- `X-Cache: MISS` header indicates freshly fetched from Google

**Error Handling:**
- `404`: Clinic not found or no photo available
- `503`: Rate limited (includes `Retry-After` header)
- `500`: Server error

**Documentation:** See `docs/FE communications/PHOTO_PROXY_ENDPOINT_GUIDE.md` for complete frontend integration guide.

**Usage:**
```html
<!-- Instead of using photoURL directly: -->
<img src="https://your-api.com/api/photos/clinic/42" alt="Clinic Photo" />
```

**Benefits:**
- ✅ No more 429 rate limit errors
- ✅ Fast performance with 7-day cache
- ✅ Reduced Google API costs
- ✅ Proper authentication and error handling

### Admin Endpoints

#### Manual Rating Refresh
```
POST /api/admin/refresh-ratings
```

Manually trigger a rating refresh for one or all clinics.

**Request Body:**
```json
{
  "clinicId": 1  // Optional: omit to refresh all clinics
}
```

**Response:**
```json
{
  "message": "Rating refresh completed",
  "total": 10,
  "updated": 8,
  "failed": 2,
  "details": [...]
}
```

#### Photo Refresh Status (Monitoring)
```
GET /api/health/photo-status
```

Returns the newest photo row's update time, the Google photo budget (GLO-76) and the
refresh-on-failure counters (GLO-144). Photos are not refreshed on a schedule, so an old
`lastPhotoRefresh` is expected.

**Response:**
```json
{
  "status": "ok",
  "lastPhotoRefresh": "2025-02-27T12:00:00.000Z",
  "daysSinceRefresh": 2.5,
  "googlePhotoBudget": { "limit": 500, "windowHours": 24, "used": 12, "remaining": 488, "exhausted": false },
  "photoRefreshOnFailure": { "disabled": false, "dailyCap": 50, "usedLast24h": 1, "remaining": 49, "cooldownDays": 7 },
  "message": "Google photos refresh per clinic only when a reference breaks (GLO-144)"
}
```

#### Manual Photo Refresh
```
POST /api/admin/refresh-photos
```

Manually trigger a photo refresh for every clinic that has no photos of its own. Requires `X-API-Key`. Costs one Google Place Details call per clinic (~$8 a run), so use it by hand only; do not schedule it. Day to day, a clinic's Google photo references are refreshed automatically only when the photo proxy finds one broken (at most once per clinic per 7 days, 50 clinics a day; see `docs/GOOGLE_PLACES_COSTS.md`).

**Response:**
```json
{
  "message": "Photo refresh completed",
  "total": 150,
  "updated": 148,
  "failed": 2,
  "totalPhotos": 2500
}
```

### Search Endpoints

#### Clinic Search Index (NEW - Recommended)
```
GET /api/clinics/search-index
```

Returns all clinics with their complete procedure lists for client-side search. This is the recommended endpoint for the search page.

**Response:**
```json
{
  "clinics": [
    {
      "clinicId": 1,
      "clinicName": "Chicago Cosmetic Surgery",
      "address": "123 N Michigan Ave",
      "city": "Chicago",
      "state": "IL",
      "rating": 4.8,
      "reviewCount": 245,
      "clinicCategory": "Plastic Surgery",
      "photoURL": "https://lh3.googleusercontent.com/places/ANXAkqF...",
      "galleryPhotos": [
        "https://api.yourdomain.com/api/photos/proxy/1?size=thumbnail",
        "https://api.yourdomain.com/api/photos/proxy/2?size=thumbnail",
        "https://api.yourdomain.com/api/photos/proxy/3?size=thumbnail"
      ],
      "procedures": [
        {
          "procedureId": 101,
          "procedureName": "Breast Augmentation",
          "price": 6500,
          "category": "Breast"
        }
      ]
    }
  ],
  "meta": {
    "totalClinics": 150,
    "timestamp": "2025-10-23T14:32:10.123Z"
  }
}
```

**Note:** The `galleryPhotos` field contains an array of up to 5 photo URLs (thumbnail size) served via backend proxy, or `null` if no gallery photos are available. See `docs/GALLERY_PHOTOS_IMPLEMENTATION.md` for details.

**Documentation:** See `docs/FE communications/CLINIC_SEARCH_API_GUIDE.md` for complete implementation guide.

#### Search Procedures (Legacy)
```
GET /api/procedures?searchQuery=botox&location=Miami&minPrice=100&maxPrice=500
```

Search for procedures with optional filters. *Note: This endpoint is maintained for backwards compatibility. New implementations should use `/api/clinics/search-index`.*

**Query Parameters:**
- `searchQuery`: Search term (searches across procedure name, clinic, provider, specialty, category)
- `location`: City or state
- `minPrice`: Minimum price
- `maxPrice`: Maximum price
- `specialty`: Medical specialty
- `category`: Procedure category
- `page`: Page number (default: 1)
- `limit`: Results per page (default: 100)

#### Procedure Search Index (Legacy)
```
GET /api/procedures/search-index
```

Returns all procedures in a flat structure. *Note: Use `/api/clinics/search-index` for new implementations.*

## Google Places Data Refresh

No scheduled job calls Google.

### Rating Refresh on View

`GET /api/clinics/:clinicId` asks `utils/ratingRefreshOnView.js` to refresh the clinic's rating
and review count (one Place Details call) after sending the response (GLO-145).

- **When:** the rating is more than 30 days old or missing, and the clinic has a PlaceID.
- **Limits:** once per clinic per 30 days, whatever the outcome; at most
  `RATING_REFRESH_ON_VIEW_DAILY_CAP` (default 100, 0 disables) calls per rolling 24h; never for
  bots, crawlers or scripts; never when `DISABLE_SCHEDULED_JOBS=true`.
- **Stored reviews** are not changed.

### Photo Refresh Job

There is **no scheduled photo refresh** (GLO-144). The weekly refresh of every clinic was
~75% of ongoing Google cost. Instead:

- **On failure:** when the photo proxy gets a 400/404/410 from Google for a stored reference, it
  asks `utils/photoRefreshOnFailure.js` to refresh that clinic (one Place Details call).
- **Limits:** once per clinic per 7 days; at most `PHOTO_REFRESH_ON_FAILURE_DAILY_CAP` (default 50)
  clinics per rolling 24h; never for clinics with photos of their own (user uploads); never when
  `DISABLE_SCHEDULED_JOBS=true`.
- **Processing:** up to 20 photos per clinic; a failed Google call never deletes stored photos.

**Manual Photo Refresh:**
```bash
# Refresh photos for all clinics
node scripts/fetchClinicPhotos.js

# Refresh photos for a specific clinic
node scripts/fetchClinicPhotos.js --clinic-id=5
```

## Google Places API Integration

### Architecture

The system uses a **cache-first** approach for optimal performance:

1. **User Requests** → Always return cached data from database (fast, no API calls)
2. **Background refresh** → Ratings on view (at most monthly) and photos on failure, via Google Places API
3. **Manual Refresh** → Admin endpoints and scripts for on-demand updates when needed

This ensures:
- ⚡ Fast, consistent response times for users
- 💰 Predictable API costs
- 🛡️ No user-facing timeouts or API errors

### Features

- Fetches rating, review count, reviews, and opening hours
- Automatic retry logic with exponential backoff
- Rate limiting to prevent quota exhaustion
- Viewed clinics are refreshed at most monthly

### API Cost Optimization

- Only requests necessary fields (`rating`, `user_ratings_total`, `reviews`, `opening_hours`)
- Implements caching with configurable expiration (default: 24 hours)
- Batch processing with rate limiting for bulk updates
- Automatic retry logic for transient failures

### Rate Limits

- Maximum 5 concurrent requests during live requests
- Maximum 10 concurrent requests during scheduled refreshes
- 200-500ms delay between batches
- Exponential backoff on failures

## Environment Variables Reference

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `DB_SERVER` | Yes | - | SQL Server hostname |
| `DB_NAME` | Yes | - | Database name |
| `DB_USER` | Yes | - | Database username |
| `DB_PASSWORD` | Yes | - | Database password |
| `DB_DRIVER` | No | `{ODBC Driver 17 for SQL Server}` | ODBC driver |
| `GOOGLE_PLACES_API_KEY` | Yes | - | Google Places API key |
| `RATING_CACHE_HOURS` | No | `24` | Hours before cache expires |
| `PORT` | No | `3001` | Server port |
| `NODE_ENV` | No | `development` | Environment (development/production) |
| `API_BASE_URL` | No | Auto-detected from request | Base URL for photo proxy and provider photo URLs. Auto-constructs from incoming request if not set (e.g., `http://localhost:3001` or `https://your-domain.com`). Only override if needed. |
| `RATING_REFRESH_ON_VIEW_DAILY_CAP` | No | `100` | Max rating refresh calls to Google per 24h; `0` disables |
| `PHOTO_CACHE_DIR` | No | `.photo-cache` | Folder for cached photos; set to a persistent disk's mount path to keep them across deploys |
| `PHOTO_CACHE_MAX_MB` | No | `1536` | Photo cache size limit; past it the least recently used images are deleted |
| `TZ` | No | `America/New_York` | Timezone for scheduled jobs |
| `CLINIC_MANAGEMENT_API_KEY` | Yes* | - | API key for clinic management endpoints (*required for clinic management features) |

## Error Handling

The API implements comprehensive error handling:

- **Database Errors:** Returns 500 with error details in development mode
- **API Failures:** Falls back to cached data when available
- **Missing PlaceID:** Returns default values (0 rating, 0 reviews)
- **Rate Limiting:** Implements exponential backoff and retry logic
- **Scheduled Job Errors:** Logs errors but continues processing

## Development

### Project Structure

```
glowra-search-api/
├── app.js                      # Main application file
├── db.js                       # Database connection manager
├── package.json                # Dependencies
├── .env                        # Environment variables (not in git)
├── .photo-cache/               # Photo cache directory (auto-created, not in git)
├── schema/
│   └── add_google_ratings.sql  # Database schema updates
├── utils/
│   └── googlePlaces.js         # Google Places API integration
├── jobs/
│   └── scheduledRefresh.js     # Deleted-clinic cleanup; manual photo refresh
├── services/
│   └── clinicSearchService.js  # Clinic search service
└── docs/
    └── FE communications/
        ├── CLINIC_SEARCH_API_GUIDE.md
        └── PHOTO_PROXY_ENDPOINT_GUIDE.md  # Photo proxy documentation
```

### Adding New Features

1. Follow existing patterns for error handling
2. Use connection pooling from `db.js`
3. Add appropriate logging for debugging
4. Document new endpoints in this README

## Testing

### Manual Testing Checklist

- [ ] Test with a clinic that has a valid PlaceID
- [ ] Test with a clinic missing a PlaceID (should handle gracefully)
- [ ] Test cache expiration logic (modify RATING_CACHE_HOURS)
- [ ] Test manual refresh endpoint
- [ ] Verify database updates are working
- [ ] Check that frontend displays ratings correctly
- [ ] Test scheduled job (can manually trigger via admin endpoint)
- [ ] Test error handling (invalid API key, network errors)

### Testing the Admin Endpoint

```bash
# Refresh a specific clinic
curl -X POST http://localhost:3001/api/admin/refresh-ratings \
  -H "Content-Type: application/json" \
  -d '{"clinicId": 1}'

# Refresh all clinics
curl -X POST http://localhost:3001/api/admin/refresh-ratings \
  -H "Content-Type: application/json" \
  -d '{}'
```

## Troubleshooting

### Common Issues

**"GOOGLE_PLACES_API_KEY is not configured"**
- Ensure your `.env` file contains the `GOOGLE_PLACES_API_KEY` variable
- Verify the API key is valid and has Places API enabled

**"Could not establish database connection"**
- Check database credentials in `.env`
- Verify SQL Server is accessible from your network
- Ensure firewall allows connections

**"Google Places API quota exceeded"**
- Check your Google Cloud Console for API usage
- Consider increasing `RATING_CACHE_HOURS` to reduce API calls
- Review rate limiting settings in `utils/googlePlaces.js`

**Scheduled job not running**
- Check server logs for initialization errors
- Verify `TZ` environment variable is set correctly
- Ensure node-cron is installed (`npm list node-cron`)

## License

Proprietary - All rights reserved

## Support

For issues or questions, please contact the development team.