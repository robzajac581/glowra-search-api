-- Migration: website photos (GLO-158)
-- Purpose: let a draft carry a photo from the clinic's own website, keep the
--          image in our database, and block a taken-down photo from coming back.
--
-- Adds nullable columns and two new tables. Changes no existing data. Safe to
-- run twice. The code works before and after: until this runs, attaching a
-- website photo answers 503 and everything else behaves as before.
--
-- Run:  node scripts/runMigration.js migrations/addSitePhotos.sql

SET XACT_ABORT ON;
BEGIN TRANSACTION;

-- The images, stored once per distinct file (sha256 of the bytes).
IF OBJECT_ID('dbo.ClinicPhotoImages', 'U') IS NULL
  CREATE TABLE dbo.ClinicPhotoImages (
    ImageHash CHAR(64) NOT NULL CONSTRAINT PK_ClinicPhotoImages PRIMARY KEY,
    ImageData VARBINARY(MAX) NOT NULL,
    ContentType NVARCHAR(50) NOT NULL,
    CreatedAt DATETIME NOT NULL CONSTRAINT DF_ClinicPhotoImages_CreatedAt DEFAULT GETDATE()
  );

-- One row per takedown: what may not be added again, who asked, and why.
IF OBJECT_ID('dbo.ClinicPhotoBlocks', 'U') IS NULL
  CREATE TABLE dbo.ClinicPhotoBlocks (
    BlockID INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_ClinicPhotoBlocks PRIMARY KEY,
    ImageHash CHAR(64) NULL,        -- blocks this exact file
    UrlKey NVARCHAR(2000) NULL,     -- blocks this image address (no scheme or fragment)
    SiteHost NVARCHAR(255) NULL,    -- blocks every photo from this website
    ClinicID INT NULL,
    Reason NVARCHAR(1000) NOT NULL,
    RequestedBy NVARCHAR(255) NULL, -- who complained
    BlockedBy NVARCHAR(255) NOT NULL,
    CreatedAt DATETIME NOT NULL CONSTRAINT DF_ClinicPhotoBlocks_CreatedAt DEFAULT GETDATE()
  );

IF COL_LENGTH('dbo.DraftPhotos', 'SourceURL') IS NULL
  ALTER TABLE dbo.DraftPhotos ADD SourceURL NVARCHAR(2000) NULL;
IF COL_LENGTH('dbo.DraftPhotos', 'SourcePageURL') IS NULL
  ALTER TABLE dbo.DraftPhotos ADD SourcePageURL NVARCHAR(1000) NULL;
IF COL_LENGTH('dbo.DraftPhotos', 'FetchedAt') IS NULL
  ALTER TABLE dbo.DraftPhotos ADD FetchedAt DATETIME NULL;
IF COL_LENGTH('dbo.DraftPhotos', 'SourceETag') IS NULL
  ALTER TABLE dbo.DraftPhotos ADD SourceETag NVARCHAR(500) NULL;
IF COL_LENGTH('dbo.DraftPhotos', 'SourceLastModified') IS NULL
  ALTER TABLE dbo.DraftPhotos ADD SourceLastModified NVARCHAR(100) NULL;
IF COL_LENGTH('dbo.DraftPhotos', 'Width') IS NULL
  ALTER TABLE dbo.DraftPhotos ADD Width INT NULL;
IF COL_LENGTH('dbo.DraftPhotos', 'Height') IS NULL
  ALTER TABLE dbo.DraftPhotos ADD Height INT NULL;
IF COL_LENGTH('dbo.DraftPhotos', 'ImageHash') IS NULL
  ALTER TABLE dbo.DraftPhotos ADD ImageHash CHAR(64) NULL;

COMMIT TRANSACTION;
GO
