// GLO-77: the photo cache folder is configurable, stays under a size limit, and
// a failed cache write never costs a visitor their photo.
//
// No network, no database, no Google: axios.get and db.getConnection are
// stubbed, and app.listen is a no-op. Every file lives in a temporary folder.

const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');

const ROOT = fsSync.mkdtempSync(path.join(os.tmpdir(), 'glowra-photo-cache-'));
const CACHE_DIR = path.join(ROOT, 'from-env');
process.env.PHOTO_CACHE_DIR = CACHE_DIR;
process.env.DISABLE_SCHEDULED_JOBS = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'photo-cache-store-test-secret';
process.env.GOOGLE_PLACES_API_KEY = process.env.GOOGLE_PLACES_API_KEY || 'test-fake-key-not-real';

const express = require('express');
const axios = require('axios');
const { db } = require('../db');
const { photoBudget } = require('../utils/googlePhotoBudget');
const {
  PHOTO_CACHE_DIR, PHOTO_CACHE_DURATION, DEFAULT_PHOTO_CACHE_MAX_MB, cacheKeyForPhoto,
  resolvePhotoCacheDir, resolvePhotoCacheMaxBytes, createPhotoCacheStore
} = require('../utils/photoCache');

const exists = (file) => fs.access(file).then(() => true, () => false);
const META = { contentType: 'image/jpeg', clinicId: 1, cachedAt: '2026-12-24T00:00:00.000Z' };
const quiet = { log() {}, error() {} };

after(() => fs.rm(ROOT, { recursive: true, force: true }));

describe('configuration', () => {
  const appDir = path.join(__dirname, '..');

  test('PHOTO_CACHE_DIR sets the folder; the default is unchanged', () => {
    assert.equal(PHOTO_CACHE_DIR, CACHE_DIR);
    for (const blank of [undefined, '', '  ']) {
      assert.equal(resolvePhotoCacheDir(blank), path.join(appDir, '.photo-cache'));
    }
    assert.equal(resolvePhotoCacheDir('elsewhere'), path.join(appDir, 'elsewhere'));
  });

  test('PHOTO_CACHE_MAX_MB sets the limit; bad values mean the default', () => {
    assert.equal(DEFAULT_PHOTO_CACHE_MAX_MB, 1536);
    assert.equal(resolvePhotoCacheMaxBytes('10'), 10 * 1024 * 1024);
    for (const bad of [undefined, '', '0', '-5', 'lots', 'Infinity']) {
      assert.equal(resolvePhotoCacheMaxBytes(bad), 1536 * 1024 * 1024, String(bad));
    }
  });
});

describe('size limit', () => {
  let dir;
  let photo = 0;
  beforeEach(async () => { dir = await fs.mkdtemp(path.join(ROOT, 'store-')); });

  const file = (key, ext = 'jpg') => path.join(dir, `${key}.${ext}`);
  const ago = (minutes) => new Date(Date.now() - minutes * 60000);

  /** Put a 1000-byte image on disk, last used `minutes` ago. */
  async function seed(minutes, meta = JSON.stringify(META)) {
    const key = cacheKeyForPhoto(photo += 1, 'medium');
    await fs.writeFile(file(key), Buffer.alloc(1000));
    await fs.writeFile(file(key, 'meta.json'), meta);
    await fs.utimes(file(key, 'meta.json'), ago(minutes), ago(minutes));
    return key;
  }
  const storeWith = (maxBytes) => createPhotoCacheStore({ dir, maxBytes, logger: quiet });

  test('deletes the least recently used images and their meta files', async () => {
    const [oldest, older, newest] = [await seed(30), await seed(20), await seed(10)];
    await storeWith(2500).enforceLimit();
    for (const ext of ['jpg', 'meta.json']) {
      assert.equal(await exists(file(oldest, ext)), false);
      assert.equal(await exists(file(older, ext)), true);
      assert.equal(await exists(file(newest, ext)), true);
    }
  });

  test('deletes nothing under the limit', async () => {
    await seed(30);
    await seed(20);
    await storeWith(1e6).enforceLimit();
    assert.equal((await fs.readdir(dir)).length, 4);
  });

  test('being served protects an image without extending its 7-day lifetime', async () => {
    const [viewed, other] = [await seed(30), await seed(20)];
    const fetchedAt = ago(5 * 24 * 60);
    await fs.utimes(file(viewed), fetchedAt, fetchedAt);
    const store = storeWith(1500);
    const before = (await fs.stat(file(viewed))).mtimeMs;
    await store.touch(viewed);
    await store.enforceLimit();
    assert.equal((await fs.stat(file(viewed))).mtimeMs, before);
    assert.equal(await exists(file(other)), false);
  });

  test('storing past the limit evicts, across several writes', async () => {
    const store = storeWith(5000);
    const keys = [];
    for (let i = 0; i < 12; i += 1) {
      const key = cacheKeyForPhoto(photo += 1, 'medium');
      keys.push(key);
      assert.equal(await store.store(key, Buffer.alloc(1000), META), true);
      await store.enforceLimit();
      // Distinct last-used times whatever the filesystem's resolution.
      await fs.utimes(file(key, 'meta.json'), ago(60 - i), ago(60 - i));
    }
    let total = 0;
    for (const name of await fs.readdir(dir)) total += (await fs.stat(path.join(dir, name))).size;
    assert.ok(total <= 5000, `${total} bytes`);
    assert.equal(await exists(file(keys[0])), false);
    assert.equal(await exists(file(keys[11])), true);
  });

  test("never deletes files that aren't the cache's own", async () => {
    const hex = 'a'.repeat(32);
    const others = [
      'notes.txt', 'photo.jpg', 'package.json', '.env', `${hex}.png`, `${hex.toUpperCase()}.jpg`,
      `${hex}.jpg.bak`, `x${hex}.jpg`, `${hex}.tmp`,
      `${'b'.repeat(32)}.jpg` // our name, but no meta file to show it is ours
    ];
    for (const name of others) {
      await fs.writeFile(path.join(dir, name), Buffer.alloc(5000));
      await fs.utimes(path.join(dir, name), ago(9999), ago(9999));
    }
    // Our naming scheme, somebody else's contents.
    const foreign = [await seed(9000, '{"some":"other app"}'), await seed(9000, 'not json'), await seed(9000, 'null')];
    // Our naming scheme, but folders; and a real entry in a subfolder.
    await fs.mkdir(path.join(dir, `${'c'.repeat(32)}.jpg`));
    await fs.mkdir(path.join(dir, `${'c'.repeat(32)}.meta.json`));
    await fs.mkdir(path.join(dir, 'sub'));
    await fs.writeFile(path.join(dir, 'sub', `${hex}.jpg`), 'x');
    await fs.writeFile(path.join(dir, 'sub', `${hex}.meta.json`), JSON.stringify(META));
    const own = await seed(5);

    await storeWith(1).enforceLimit();

    assert.equal(await exists(file(own)), false, 'the limit was enforced');
    for (const name of others) assert.equal(await exists(path.join(dir, name)), true, name);
    for (const key of foreign) {
      assert.equal(await exists(file(key)), true);
      assert.equal(await exists(file(key, 'meta.json')), true);
    }
    assert.equal(await exists(path.join(dir, `${'c'.repeat(32)}.jpg`)), true);
    assert.equal((await fs.readdir(path.join(dir, 'sub'))).length, 2);
  });

  test("another app's files don't push out the cache's own", async () => {
    await seed(9000, '{"some":"other app"}');
    await seed(9000, '{"some":"other app"}');
    const own = await seed(5);
    await storeWith(1500).enforceLimit();
    assert.equal(await exists(file(own)), true);
  });

  test('clears abandoned temporary files, not ones being written', async () => {
    const key = cacheKeyForPhoto(1, 'medium');
    const abandoned = path.join(dir, `${key}.${'1'.repeat(16)}.glowra-photo-tmp`);
    const inUse = path.join(dir, `${key}.${'2'.repeat(16)}.glowra-photo-tmp`);
    await fs.writeFile(abandoned, 'x');
    await fs.writeFile(inUse, 'x');
    await fs.utimes(abandoned, ago(120), ago(120));
    await storeWith(1e6).enforceLimit();
    assert.equal(await exists(abandoned), false);
    assert.equal(await exists(inUse), true);
  });

  test('a missing folder makes every operation a no-op, never an error', async () => {
    const store = createPhotoCacheStore({ dir: path.join(dir, 'gone'), maxBytes: 1, logger: quiet });
    assert.equal(await store.store(cacheKeyForPhoto(1, 'medium'), Buffer.from('x'), META), false);
    await store.touch(cacheKeyForPhoto(1, 'medium'));
    await store.enforceLimit();
  });
});

describe('photo routes', () => {
  const PHOTO_ID = 993001;
  const CLINIC_ID = 990043;
  const GOOGLE_REF = 'AcJnMuF' + 'x'.repeat(60);
  const realWriteFile = fs.writeFile;
  const realUnlink = fs.unlink;
  const realReaddir = fs.readdir;
  const realError = console.error;
  let server;
  let routes;
  let googleCalls;

  before(async () => {
    express.application.listen = function noopListen() { return { close() {} }; };
    photoBudget.hydrate = async () => 0;
    photoBudget.tryAcquire = () => true;
    axios.get = async () => {
      googleCalls += 1;
      return { data: Buffer.from('fresh-image'), headers: { 'content-type': 'image/png' } };
    };
    db.getConnection = async () => ({
      request() {
        const req = {
          input() { return req; },
          async query(text) {
            if (text.includes('FROM ClinicPhotos') && text.includes('WHERE PhotoID = @photoId')) {
              return { recordset: [{ PhotoID: PHOTO_ID, PhotoReference: GOOGLE_REF, PhotoURL: 'x', ClinicID: CLINIC_ID }] };
            }
            if (text.includes('PrimaryPhotoReference')) {
              return { recordset: [{ ClinicID: CLINIC_ID, ClinicName: 'Test', PrimaryPhotoID: PHOTO_ID, PrimaryPhotoReference: GOOGLE_REF, PrimaryPhotoURL: 'x', GooglePhoto: null }] };
            }
            return { recordset: [] };
          }
        };
        return req;
      }
    });
    const app = require('../app');
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/photos`;
    routes = [`${base}/proxy/${PHOTO_ID}?size=large`, `${base}/clinic/${CLINIC_ID}`];
  });

  const base = path.join(CACHE_DIR, cacheKeyForPhoto(PHOTO_ID, 'large'));
  beforeEach(async () => {
    googleCalls = 0;
    await fs.rm(CACHE_DIR, { recursive: true, force: true });
    await fs.mkdir(CACHE_DIR, { recursive: true });
  });
  afterEach(() => {
    fs.writeFile = realWriteFile;
    fs.unlink = realUnlink;
    fs.readdir = realReaddir;
    console.error = realError;
  });
  after(() => new Promise((resolve) => server.close(resolve)));

  test('images are saved in PHOTO_CACHE_DIR and served from it', async () => {
    for (const url of routes) {
      await fs.rm(`${base}.jpg`, { force: true });
      googleCalls = 0;
      assert.equal((await fetch(url)).headers.get('x-cache'), 'MISS', url);
      assert.equal(await exists(`${base}.jpg`), true, url);
      const hit = await fetch(url);
      assert.equal(hit.headers.get('x-cache'), 'HIT', url);
      assert.equal(hit.headers.get('content-type'), 'image/png', url);
      assert.equal(await hit.text(), 'fresh-image', url);
      assert.equal(googleCalls, 1, url);
    }
  });

  test('a full disk still sends the fetched image and leaves no partial file', async () => {
    console.error = () => {};
    fs.writeFile = async (target, data, ...rest) => {
      if (!String(target).startsWith(CACHE_DIR)) return realWriteFile(target, data, ...rest);
      await realWriteFile(target, Buffer.from(data).subarray(0, 3)); // what ENOSPC leaves behind
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    };
    for (const url of routes) {
      const res = await fetch(url);
      assert.equal(res.status, 200, url);
      assert.equal(res.headers.get('x-cache'), 'MISS', url);
      assert.equal(await res.text(), 'fresh-image', url);
      assert.deepEqual(await fs.readdir(CACHE_DIR), [], url);
    }
  });

  test('a failed save keeps the expired copy as the fallback, still expired', async () => {
    console.error = () => {};
    const expired = new Date(Date.now() - PHOTO_CACHE_DURATION - 60000);
    await fs.writeFile(`${base}.jpg`, 'old-image');
    await fs.writeFile(`${base}.meta.json`, JSON.stringify(META));
    await fs.utimes(`${base}.jpg`, expired, expired);
    fs.writeFile = async () => { throw new Error('ENOSPC'); };
    for (const url of routes) assert.equal(await (await fetch(url)).text(), 'fresh-image', url);
    assert.equal(googleCalls, 2);
    assert.equal(await fs.readFile(`${base}.jpg`, 'utf-8'), 'old-image');
  });

  test('a failing eviction never breaks a response', async () => {
    console.error = () => {};
    fs.readdir = async () => { throw new Error('EIO'); };
    fs.unlink = async () => { throw new Error('EPERM'); };
    for (const url of routes) {
      await fs.rm(`${base}.jpg`, { force: true });
      const res = await fetch(url);
      assert.equal(res.status, 200, url);
      assert.equal(await res.text(), 'fresh-image', url);
    }
  });
});
