const crypto = require('crypto');
const fs = require('fs').promises;
const path = require('path');

// On-disk cache shared by the photo proxy endpoint and the refresh job.
// Both must derive cache keys the same way, otherwise the refresh job
// silently fails to invalidate entries the proxy is still serving.
//
// Config (read once at boot):
//   PHOTO_CACHE_DIR     where images are kept (default: .photo-cache in the app
//                       folder, which Render wipes on every deploy)
//   PHOTO_CACHE_MAX_MB  size limit (default 1536, i.e. 1.5 GB). Past it, the
//                       least recently used images are deleted.
const APP_DIR = path.join(__dirname, '..');
const DEFAULT_PHOTO_CACHE_MAX_MB = 1536;

/** Blank means the default; a relative path is relative to the app folder. */
function resolvePhotoCacheDir(raw) {
  return path.resolve(APP_DIR, String(raw || '').trim() || '.photo-cache');
}

/** Anything but a positive number means the default, never "no limit". */
function resolvePhotoCacheMaxBytes(raw) {
  const mb = Number(raw);
  return (Number.isFinite(mb) && mb > 0 ? mb : DEFAULT_PHOTO_CACHE_MAX_MB) * 1024 * 1024;
}

const PHOTO_CACHE_DIR = resolvePhotoCacheDir(process.env.PHOTO_CACHE_DIR);
const PHOTO_CACHE_DURATION = 7 * 24 * 60 * 60 * 1000; // 7 days in milliseconds
const PHOTO_SIZES = ['thumbnail', 'medium', 'large'];

function cacheKeyForPhoto(photoId, size) {
  return crypto.createHash('md5').update(`${photoId}-${size}`).digest('hex');
}

/**
 * Mark every cached size of a photo as expired, without deleting the image.
 *
 * Used when a photo's underlying Google reference changes. The next request
 * revalidates against Google, but the previously cached image stays on disk so
 * it can still be served as a fallback if that fetch fails (e.g. rate limiting).
 */
async function expirePhotoCache(photoId) {
  const expiredAt = new Date(Date.now() - PHOTO_CACHE_DURATION - 1000);

  await Promise.all(PHOTO_SIZES.map(async (size) => {
    const cacheFilePath = path.join(PHOTO_CACHE_DIR, `${cacheKeyForPhoto(photoId, size)}.jpg`);
    try {
      await fs.utimes(cacheFilePath, expiredAt, expiredAt);
    } catch (error) {
      // Nothing cached for this size - nothing to expire
    }
  }));
}

// Eviction deletes files, and the cache folder may be a disk holding other
// things. A file is only a candidate if it is a regular file directly in the
// folder with exactly the name this module writes, and an image is only deleted
// if its .meta.json also reads like one of ours (see isOwnMeta).
const ENTRY_NAME = /^([0-9a-f]{32})\.(jpg|meta\.json)$/;
const TEMP_NAME = /^[0-9a-f]{32}\.[0-9a-f]{16}\.glowra-photo-tmp$/;
const ABANDONED_TEMP_MS = 60 * 60 * 1000;
// Evict a little past the limit so a full cache isn't rescanned on every write.
const EVICT_TO = 0.9;

function isOwnMeta(text) {
  try {
    const meta = JSON.parse(text);
    return typeof meta.contentType === 'string' && typeof meta.cachedAt === 'string' && 'clinicId' in meta;
  } catch (error) {
    return false;
  }
}

/** lstat that returns null for anything missing or not a regular file. */
async function statFile(file) {
  try {
    const stats = await fs.lstat(file);
    return stats.isFile() ? stats : null;
  } catch (error) {
    return null;
  }
}

/**
 * Writes, "last used" marks and the size limit for one cache folder. No method
 * throws or rejects: a cache problem must never cost a visitor their photo.
 *
 * An image's own mtime says when it was fetched and decides the 7-day expiry,
 * so last use is recorded as the mtime of its .meta.json instead.
 */
function createPhotoCacheStore({ dir, maxBytes, logger = console }) {
  let knownBytes = null; // null: not measured yet
  let bytesSinceScan = 0;
  let sweeping = null;

  const pathsFor = (key) => ({
    image: path.join(dir, `${key}.jpg`),
    meta: path.join(dir, `${key}.meta.json`)
  });

  async function scan() {
    const entries = new Map();
    for (const name of await fs.readdir(dir)) {
      const file = path.join(dir, name);
      if (TEMP_NAME.test(name)) {
        // Left behind by a process that died mid-write.
        const stats = await statFile(file);
        if (stats && Date.now() - stats.mtimeMs > ABANDONED_TEMP_MS) await fs.unlink(file).catch(() => {});
        continue;
      }
      const match = ENTRY_NAME.exec(name);
      const stats = match && await statFile(file);
      if (!stats) continue;
      const entry = entries.get(match[1]) || { key: match[1], bytes: 0, lastUsed: null };
      entry.bytes += stats.size;
      if (match[2] === 'meta.json') entry.lastUsed = stats.mtimeMs;
      entries.set(entry.key, entry);
    }
    // No meta file: can't be shown to be ours, so neither counted nor deleted.
    return [...entries.values()].filter((entry) => entry.lastUsed !== null);
  }

  /** @returns {Promise<'evicted'|'kept'|'foreign'>} */
  async function evict({ key, lastUsed }) {
    const { image, meta } = pathsFor(key);
    try {
      if (!isOwnMeta(await fs.readFile(meta, 'utf-8'))) return 'foreign';
      const stats = await statFile(meta);
      if (!stats || stats.mtimeMs !== lastUsed) return 'kept'; // used since the scan
      if (await statFile(image)) await fs.unlink(image);
      await fs.unlink(meta);
      return 'evicted';
    } catch (error) {
      return 'kept';
    }
  }

  async function sweep() {
    bytesSinceScan = 0;
    const entries = await scan();
    let total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    if (total > maxBytes) {
      let evicted = 0;
      entries.sort((a, b) => a.lastUsed - b.lastUsed);
      for (const entry of entries) {
        if (total <= maxBytes * EVICT_TO) break;
        const outcome = await evict(entry);
        if (outcome === 'evicted') evicted += 1;
        if (outcome !== 'kept') total -= entry.bytes;
      }
      logger.log(`[photo-cache] over the size limit: deleted ${evicted} least recently used images`);
    }
    knownBytes = total + bytesSinceScan;
  }

  /** Bring the cache under its limit if it is, or may be, over it. */
  function enforceLimit() {
    if (sweeping) return sweeping;
    if (knownBytes !== null && knownBytes <= maxBytes) return Promise.resolve();
    sweeping = sweep()
      .catch((error) => {
        knownBytes = null;
        logger.error('[photo-cache] could not enforce the size limit:', error.message);
      })
      .finally(() => { sweeping = null; });
    return sweeping;
  }

  /**
   * Save an image. Resolves true if it was cached, false if not. Written to
   * temporary files first, so a full disk can't leave half an image to be served.
   */
  async function store(key, imageBuffer, meta) {
    const { image, meta: metaPath } = pathsFor(key);
    const temp = () => path.join(dir, `${key}.${crypto.randomBytes(8).toString('hex')}.glowra-photo-tmp`);
    const imageTemp = temp();
    const metaTemp = temp();
    let stored = false;
    try {
      const metaText = JSON.stringify(meta);
      await fs.writeFile(imageTemp, imageBuffer);
      await fs.writeFile(metaTemp, metaText);
      await fs.rename(metaTemp, metaPath);
      await fs.rename(imageTemp, image);
      stored = true;
      const bytes = imageBuffer.length + Buffer.byteLength(metaText);
      bytesSinceScan += bytes;
      if (knownBytes !== null) knownBytes += bytes;
    } catch (error) {
      logger.error('[photo-cache] could not save an image, serving it uncached:', error.message);
      await Promise.all([imageTemp, metaTemp].map((file) => fs.unlink(file).catch(() => {})));
      knownBytes = null; // re-measure: the disk may be full
    }
    enforceLimit(); // in the background; never rejects
    return stored;
  }

  /** Record that an image was just served. */
  async function touch(key) {
    const now = new Date();
    await fs.utimes(pathsFor(key).meta, now, now).catch(() => {});
  }

  return { store, touch, enforceLimit };
}

const photoCacheStore = createPhotoCacheStore({
  dir: PHOTO_CACHE_DIR,
  maxBytes: resolvePhotoCacheMaxBytes(process.env.PHOTO_CACHE_MAX_MB)
});

module.exports = {
  PHOTO_CACHE_DIR,
  PHOTO_CACHE_DURATION,
  PHOTO_SIZES,
  DEFAULT_PHOTO_CACHE_MAX_MB,
  cacheKeyForPhoto,
  expirePhotoCache,
  resolvePhotoCacheDir,
  resolvePhotoCacheMaxBytes,
  createPhotoCacheStore,
  photoCacheStore
};
