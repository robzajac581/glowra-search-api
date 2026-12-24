# Google Places Rating System - Architecture Diagram

**Last Updated:** December 24, 2026

No scheduled job calls Google. Ratings follow traffic (GLO-145); limits and
costs are in [GOOGLE_PLACES_COSTS.md](GOOGLE_PLACES_COSTS.md).

```
GET /api/clinics/:clinicId
        │
        ▼
Read clinic from SQL Server ──► send JSON response (never waits on Google)
                                        │
                                        ▼  after the response
                          utils/ratingRefreshOnView.js
                          skip if: bot, rating < 30 days old, tried in the
                          last 30 days, daily cap used, or disabled
                                        │
                                        ▼
                          Google Place Details (rating, review count)
                                        │
                                        ▼
                          UPDATE Clinics: GoogleRating,
                          GoogleReviewCount, LastRatingUpdate
```

| Component | Calls Google? |
|---|---|
| `GET /api/clinics/:clinicId` response | No |
| Rating refresh on view (background) | Yes, capped |
| `POST /api/admin/refresh-ratings` (manual) | Yes, one call per clinic |

A failed call leaves the stored rating in place; users see the cached value.
