# Google Places costs: how they work and how they're controlled

Read this before adding, changing, or running anything that calls Google Places
(jobs, scripts, admin endpoints, the photo proxy, ingestion). Google is the only
part of Glowra that bills per request, and it has cost real money by surprise.

Last verified: 2026-11-12. Photo refresh controls updated 2026-12-24 (GLO-144),
rating refresh controls updated 2026-12-24 (GLO-145).

## Accounts and where to look

| What | Value |
|---|---|
| Google account that owns billing | **rob.glowra@gmail.com**. NOT rzajac581@gmail.com, which only sees personal projects. |
| Cloud project | `serious-hall-474015-p6` (named "My First Project"; project number 511828631489) |
| Billing account | `0115AC-53B429-05C3AC` ("My Billing Account") |
| API in use | Legacy **Places API**: `places-backend.googleapis.com` (`maps.googleapis.com/maps/api/place/...`). "Places API (New)" is enabled but unused. |
| Real invoice | Console → Billing → Reports / Cost table, signed in as rob.glowra (`?authuser=` the right index) |
| CLI | `gcloud`, signed in as rob.glowra@gmail.com, default project set. Re-auth with `gcloud auth login`. |

## What actually costs money

From the **October 2026 invoice ($253.41, incl. $33.05 tax)**:

| SKU | Calls | Cost | Source in code |
|---|---|---|---|
| Places Details | 14,060 | $154.02 | rating refresh + weekly photo refresh |
| Atmosphere Data | 13,362 | $61.81 | `rating,user_ratings_total` fields on the rating refresh |
| Places Photo | 1,480 | $3.36 | photo proxy cache misses |
| Contact Data | 1,391 | $1.17 | old field set, since trimmed |

Prices and **monthly free allowances**, derived exactly from that invoice:

| SKU | Price | Free per month |
|---|---|---|
| Details | $0.017/call | 5,000 |
| Atmosphere | $0.005/call | 1,000 |
| Photo | $0.007/call | 1,000 |

**The October cost was the rating refresh running daily for every clinic**
(~443 Details+Atmosphere calls a night). Photos were negligible. Assumptions
made before 2026-11-12 that photos were the main cost were wrong.

## Controls in place

| Layer | Control | Where |
|---|---|---|
| Code | **No scheduled rating refresh** (GLO-145). A clinic's rating is refreshed only when someone views it (`GET /api/clinics/:clinicId`, after the response is sent) and `LastRatingUpdate` is >30 days old or missing: one Details + Atmosphere call, no retries, **once per clinic per 30 days** whatever the outcome, **max 100 per rolling 24h** (both have limits across restarts, see below) (`RATING_REFRESH_ON_VIEW_DAILY_CAP`), never for bots, crawlers or scripts (by user agent), never with `DISABLE_SCHEDULED_JOBS=true`. Live counters: `ratingRefreshOnView` in `/api/health/photo-status`. | `utils/ratingRefreshOnView.js` |
| Code | **No scheduled photo refresh** (GLO-144). The weekly refresh of every clinic (~450 Details calls each Sunday, ~75% of ongoing cost) and the startup "photo refresh overdue" full pass are gone. When the photo proxy gets a 400/404/410 from Google for a stored reference, it refreshes **that clinic only**: once per clinic per 7 days, **max 50 clinics per rolling 24h** (`PHOTO_REFRESH_ON_FAILURE_DAILY_CAP`, reloaded at boot), never for clinics with photos of their own (user uploads; their failed Google photos are hidden from responses in memory instead, rows untouched, GLO-154), never with `DISABLE_SCHEDULED_JOBS=true`. Live counters: `photoRefreshOnFailure` in `/api/health/photo-status`. | `utils/photoRefreshOnFailure.js`, `jobs/scheduledRefresh.js` |
| Code | Photo proxy stops calling Google after **500 fetches per rolling 24h** (`GOOGLE_PHOTO_FETCH_LIMIT`), serving stale cache or a 503 placeholder. The count is persisted hourly in `dbo.GooglePhotoFetchBuckets`, so deploys don't reset it. | `utils/googlePhotoBudget.js`, `utils/googlePhotoBudgetStore.js` |
| Code | **Who triggers photo fetches:** each billed photo fetch logs one `[photo-fetch]` line with the caller's user agent and `Sec-Fetch-Dest` header (no IP). Search the Render application logs for `[photo-fetch]`. `/robots.txt` on the API host asks crawlers to stay out of `/api/photos/`. | `utils/photoCallerLog.js`, `app.js` |
| Code | **No billed photo fetches for outdated desktop browsers:** callers claiming desktop Chrome or Edge below version 132 get saved photos or the placeholder, never a Google call. This targets a scraper seen 2026-12-24. Each refusal logs a `[photo-blocked]` line. Raise or turn off with `PHOTO_MIN_CHROME_VERSION` (0 = off). | `utils/outdatedBrowser.js` |
| Code | **Photo cache:** fetched images are kept 7 days, so repeat views cost nothing. Kept under **1.5 GB** (`PHOTO_CACHE_MAX_MB`, default 1536) by deleting the least recently used images. On Render the folder is wiped on every deploy unless `PHOTO_CACHE_DIR` points at a persistent disk, see "Keeping the photo cache across deploys" below (GLO-77). | `utils/photoCache.js` |
| Google | **Daily quota: 600 requests/day** on legacy Places (`billable_default`, `1/d/{project}`). Was unlimited, then 1,200. Over it, Google returns errors and the site degrades. Sundays used to land near it (593 on 2026-12-13) because of the weekly photo refresh; that refresh is gone (GLO-144), so a worst day is now 100 ratings + 50 photo refreshes + 500 photo fetches, which is over the quota only if both caps and the photo budget all max out together. | Consumer quota override on the project (set via Cloud Quotas) |
| Google | **Budget alert $60/month**, emailing billing admins at 50/90/100/150% ($30/$54/$60/$90). | Billing → Budgets & caps |
| Ops | **Weekly report** every Monday ~9am: call counts, month-to-date cost estimate, flags. Read-only. | `scripts/googleSpendReport.py`; scheduled task `glowra-google-spend-weekly` on Rob's Mac |

**Hard monthly dollar caps are not available for Places API.** Google's
"spend cap enforcement" only supports Cloud Run, Cloud Run Functions, Gemini API
and Vertex AI. The daily quota is the hard stop.

## Expected steady state (after 2026-12-24, GLO-144 and GLO-145)

- **Ratings follow traffic.** At most one Details + Atmosphere call per viewed
  clinic per 30 days, so never more than ~450 a month (~$10 at list price) with
  today's catalogue, and fewer if clinics go unviewed. Hard ceiling 100/day.
- **No weekly photo refresh.** Photo refreshes happen only for clinics whose
  stored Google reference stopped working: usually a handful a day, hard
  ceiling 50/day (~$0.85/day worst case). Was ~450 Details calls every Sunday
  (~1,950 a month, ~$33/month at list price).
- Up to 500 photo fetches a day, usually far fewer.
- Details calls a month should now sit well under the 5,000 free allowance.

**Across restarts:** until `migrations/addClinicsLastRatingAttempt.sql` is run,
a clinic Google has *no rating* for (or whose call failed) is remembered in
memory only, and the daily count reloaded at boot includes successful refreshes
only. So each deploy allows one more try per such clinic, and those earlier
calls no longer count toward the 100/day cap. The hard stop is then the Google
quota (600/day). With the column, both the cooldown and the count persist.

## Known risks and traps

- **`POST /api/admin/refresh-ratings` and `POST /api/admin/refresh-photos`**
  require the `X-API-Key` header (`CLINIC_MANAGEMENT_API_KEY`) since 2026-11-12
  (GLO-93; before that they were anonymous). Without a `clinicId`,
  refresh-ratings refreshes every clinic: ~$8–10 of Google calls per request.
- **Starting the API locally against prod without `DISABLE_SCHEDULED_JOBS=true`**
  turns on the rating refresh on view and photo refresh-on-failure (Details
  calls and writes to prod rows while you browse) and schedules the deleted
  clinics cleanup. The
  startup check no longer runs a full photo refresh (GLO-144). The root
  `.claude/launch.json` `search-api` entry sets the flag.
- **`POST /api/admin/refresh-photos` is now the only full photo pass**: one
  Details call per clinic without its own photos (~450, ~$8). Manual only; do
  not put it on an external scheduler.
- **New scripts or jobs that loop over all clinics** cost ~$0.022 per clinic per
  pass (Details + Atmosphere). Estimate before running; Rob's rule is approval
  before any spend over $50.
- **Lowering a quota** through the Service Usage API needs `?force=true`; Google
  rejects reductions over 10% by default.
- `/api/clinics/:id` still emits a blank-key Google URL in its `photo` field
  (no key leaked; the URL just doesn't load).

## How to check spend

```bash
python3 -I scripts/googleSpendReport.py 7
```

Exact daily call counts come from Cloud Monitoring
(`serviceruntime.googleapis.com/api/request_count`, grouped by method). The
month-to-date estimate applies the free allowances and matched the console
within $0.02 on 2026-11-12. The upper bound assumes every Details call also
billed Atmosphere.

Live photo-budget usage: `GET https://glowra-search-api.onrender.com/api/health/photo-status`
→ `googlePhotoBudget`.

## How to change a control

- **Rating refresh on view**: `RATING_REFRESH_ON_VIEW_DAILY_CAP` env var on Render (default 100, 0 disables all rating calls). The 30-day per-clinic cooldown is `COOLDOWN_DAYS` in `utils/ratingRefreshOnView.js`.
- **Photo refresh on failure**: `PHOTO_REFRESH_ON_FAILURE_DAILY_CAP` env var on Render (default 50, 0 disables). The 7-day per-clinic cooldown is `COOLDOWN_DAYS` in `utils/photoRefreshOnFailure.js`.
- **Photo budget**: `GOOGLE_PHOTO_FETCH_LIMIT` / `GOOGLE_PHOTO_FETCH_WINDOW_HOURS` env vars on Render.
- **Daily quota**: Console → APIs & Services → Places API → Quotas, or the
  Service Usage API (`consumerQuotaMetrics/places-backend.googleapis.com%2Fbillable_default/limits/%2Fd%2Fproject/consumerOverrides`).
- **Budget**: Console → Billing → Budgets & caps → "$60 Monthly Budget Alert".

## Keeping the photo cache across deploys (GLO-77)

**Not set up as of 2026-12-24.** The code supports it; the disk needs Rob. Until
then every deploy empties the cache and photos are fetched from Google again as
people view them.

1. **Decide first:** Google's Places terms don't permit storing photo content.
   The existing 7-day cache is already outside that, and a disk makes the copies
   durable. The disk doesn't change the 7-day lifetime, though expired copies
   stay on it as a fallback until they are evicted.
2. Check Render's docs on whether a service with a disk has short downtime
   during deploys.
3. Render → `glowra-search-api` → Disks: add a 2 GB disk, for example at
   `/var/data/photo-cache`. Estimated at about $0.50/month; check the price shown.
4. Set the env var `PHOTO_CACHE_DIR` to exactly that mount path. A path outside
   the mount is still wiped on deploy.
5. Leave `PHOTO_CACHE_MAX_MB` unset for a 2 GB disk. For another size, keep it
   at about 75% of the disk.
6. To confirm: view a clinic page in a browser and note a photo with
   `X-Cache: HIT` in the network tab. Redeploy and reload with the browser cache
   off; it should still be a `HIT`.

If a save fails (disk full or missing) visitors still get the photo, but it is
fetched from Google again next time. Search the Render logs for `[photo-cache]`.
Eviction only deletes files this cache wrote, directly inside `PHOTO_CACHE_DIR`.

## History

- 2026-10-07: API key leak via stored photo URLs; key rotated (GLO-88).
- 2026-11-12: real invoice read for the first time. Daily rating refresh found
  to be ~85% of cost and moved to monthly per clinic. Photo budget breaker
  shipped (GLO-76). 1,200/day quota and $60 alert set. Weekly report scheduled.
- 2026-11-26: daily quota lowered from 1,200 to 600 (Cloud Quotas, Rob's account).
- 2026-12-24: weekly photo refresh of every clinic removed; photos refresh per
  clinic only when a reference breaks, capped at 50/day (GLO-144).
- 2026-12-24: nightly rating refresh removed; ratings refresh when a clinic is
  viewed, at most once per 30 days, capped at 100/day (GLO-145).
- 2026-12-24: photo cache folder configurable and size-limited, ready for a
  persistent disk (GLO-77). The disk itself is not set up.
