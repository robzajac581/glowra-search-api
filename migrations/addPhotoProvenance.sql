-- Migration: photo provenance (GLO-80)
-- Purpose: record where each clinic photo came from, under what licence, and
--          from which URL, so a takedown can be honoured.
--
-- Adds columns and fills them. Never drops, deletes or changes existing photo
-- data. Safe to run twice.
--
-- Run:  node scripts/runMigration.js migrations/addPhotoProvenance.sql
--
-- "Every photo sourced from domain X":
--   SELECT * FROM ClinicPhotos WHERE SourceURL LIKE '%://X/%' OR SourceURL LIKE '%://%.X/%';
--
-- One batch and one transaction, so no reader sees a half-filled table.
-- Statements that use the new columns go through EXEC because the columns do
-- not exist when the batch is compiled.
--
-- The 'google' default covers inserts by code that does not know the columns
-- (the previous deploy). Re-running this file reclassifies any user upload
-- that landed that way.

SET XACT_ABORT ON;
BEGIN TRANSACTION;

IF COL_LENGTH('dbo.ClinicPhotos', 'Source') IS NULL
  ALTER TABLE dbo.ClinicPhotos ADD Source NVARCHAR(20) NOT NULL
    CONSTRAINT DF_ClinicPhotos_Source DEFAULT 'google'
    CONSTRAINT CK_ClinicPhotos_Source
      CHECK (Source IN ('owner', 'site_og', 'site_logo', 'mapillary', 'stock', 'google'));

IF COL_LENGTH('dbo.ClinicPhotos', 'LicenceBasis') IS NULL
  ALTER TABLE dbo.ClinicPhotos ADD LicenceBasis NVARCHAR(20) NOT NULL
    CONSTRAINT DF_ClinicPhotos_LicenceBasis DEFAULT 'google_live'
    CONSTRAINT CK_ClinicPhotos_LicenceBasis
      CHECK (LicenceBasis IN ('explicit_grant', 'implied_og', 'cc_by_sa', 'licensed_stock', 'google_live'));

IF COL_LENGTH('dbo.ClinicPhotos', 'SourceURL') IS NULL
  ALTER TABLE dbo.ClinicPhotos ADD SourceURL NVARCHAR(2000) NULL;

IF COL_LENGTH('dbo.ClinicPhotos', 'FetchedAt') IS NULL
  ALTER TABLE dbo.ClinicPhotos ADD FetchedAt DATETIME NULL;

IF COL_LENGTH('dbo.ClinicPhotos', 'SourceETag') IS NULL
  ALTER TABLE dbo.ClinicPhotos ADD SourceETag NVARCHAR(500) NULL;

IF COL_LENGTH('dbo.ClinicPhotos', 'SourceLastModified') IS NULL
  ALTER TABLE dbo.ClinicPhotos ADD SourceLastModified NVARCHAR(100) NULL;

-- Backfill, no network calls: user uploads are the owner's; all else is Google.
EXEC(N'
  UPDATE dbo.ClinicPhotos
  SET Source = ''owner'', LicenceBasis = ''explicit_grant''
  WHERE PhotoReference LIKE ''user-upload%'' AND Source = ''google'';

  UPDATE dbo.ClinicPhotos
  SET SourceURL = PhotoURL
  WHERE Source = ''owner'' AND SourceURL IS NULL
    AND PhotoURL LIKE ''http%'' AND PhotoURL NOT LIKE ''%key=%'';

  UPDATE dbo.ClinicPhotos SET FetchedAt = LastUpdated WHERE FetchedAt IS NULL;
');

-- Soft-deleted clinics keep their provenance too (restore copies it back).
IF OBJECT_ID('dbo.DeletedClinicPhotos', 'U') IS NOT NULL
BEGIN
  IF COL_LENGTH('dbo.DeletedClinicPhotos', 'Source') IS NULL
    ALTER TABLE dbo.DeletedClinicPhotos ADD Source NVARCHAR(20) NULL;
  IF COL_LENGTH('dbo.DeletedClinicPhotos', 'LicenceBasis') IS NULL
    ALTER TABLE dbo.DeletedClinicPhotos ADD LicenceBasis NVARCHAR(20) NULL;
  IF COL_LENGTH('dbo.DeletedClinicPhotos', 'SourceURL') IS NULL
    ALTER TABLE dbo.DeletedClinicPhotos ADD SourceURL NVARCHAR(2000) NULL;
  IF COL_LENGTH('dbo.DeletedClinicPhotos', 'FetchedAt') IS NULL
    ALTER TABLE dbo.DeletedClinicPhotos ADD FetchedAt DATETIME NULL;
  IF COL_LENGTH('dbo.DeletedClinicPhotos', 'SourceETag') IS NULL
    ALTER TABLE dbo.DeletedClinicPhotos ADD SourceETag NVARCHAR(500) NULL;
  IF COL_LENGTH('dbo.DeletedClinicPhotos', 'SourceLastModified') IS NULL
    ALTER TABLE dbo.DeletedClinicPhotos ADD SourceLastModified NVARCHAR(100) NULL;

  EXEC(N'
    UPDATE dbo.DeletedClinicPhotos
    SET Source = CASE WHEN PhotoReference LIKE ''user-upload%'' THEN ''owner'' ELSE ''google'' END,
        LicenceBasis = CASE WHEN PhotoReference LIKE ''user-upload%'' THEN ''explicit_grant'' ELSE ''google_live'' END,
        SourceURL = CASE WHEN PhotoReference LIKE ''user-upload%''
                          AND PhotoURL LIKE ''http%'' AND PhotoURL NOT LIKE ''%key=%''
                         THEN PhotoURL END,
        FetchedAt = LastUpdated
    WHERE Source IS NULL;
  ');
END

COMMIT TRANSACTION;
GO
