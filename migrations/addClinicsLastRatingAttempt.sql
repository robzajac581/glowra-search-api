-- GLO-145: remember when a clinic's Google rating was last *tried*.
--
-- Ratings are refreshed when a clinic is viewed (utils/ratingRefreshOnView.js),
-- at most once per clinic per 30 days. LastRatingUpdate only advances when
-- Google returns a rating, so an attempt that found none (or failed) was only
-- remembered in memory and could repeat after a restart. This column persists it.
--
-- Safe to deploy the code BEFORE running this: without the column the app uses
-- the in-memory cooldown, and picks the column up within ~5 minutes of it
-- appearing (no restart needed).
--
-- MANUAL STEP: run once against the prod database, e.g.
--   sqlcmd -S glowra.database.windows.net -d glowra -U <user> -i migrations/addClinicsLastRatingAttempt.sql
--
-- Rollback: ALTER TABLE dbo.Clinics DROP COLUMN LastRatingAttempt;

IF COL_LENGTH(N'dbo.Clinics', N'LastRatingAttempt') IS NULL
BEGIN
  ALTER TABLE dbo.Clinics ADD LastRatingAttempt DATETIME NULL;
END
