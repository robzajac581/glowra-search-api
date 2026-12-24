// Billed Google photo fetches log who asked for them, and crawlers are told to
// stay out of the photo routes.
//
// No network, no database, no Google: axios.get and db.getConnection are
// stubbed, and app.listen is a no-op.

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');

process.env.DISABLE_SCHEDULED_JOBS = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'photo-caller-log-test-secret';
process.env.GOOGLE_PLACES_API_KEY = process.env.GOOGLE_PLACES_API_KEY || 'test-fake-key-not-real';

const express = require('express');
const axios = require('axios');
const { db } = require('../db');
const { photoBudget } = require('../utils/googlePhotoBudget');
const { describePhotoCaller, logBilledPhotoFetch, MAX_USER_AGENT } = require('../utils/photoCallerLog');
const { PHOTO_CACHE_DIR, cacheKeyForPhoto } = require('../utils/photoCache');

express.application.listen = function noopListen() { return { close() {} }; };
photoBudget.hydrate = async () => 0;
let budgetLeft = true;
photoBudget.tryAcquire = () => budgetLeft;
axios.get = async () => ({ data: Buffer.from('img'), headers: { 'content-type': 'image/jpeg' } });

const PHOTO_ID = 992001;
const GOOGLE_REF = 'AcJnMuF' + 'x'.repeat(60);
const photoRow = { PhotoID: PHOTO_ID, PhotoReference: GOOGLE_REF, PhotoURL: 'x', ClinicID: 42 };
const clinicRow = {
  ClinicID: 990042, ClinicName: 'Test', PrimaryPhotoID: PHOTO_ID,
  PrimaryPhotoReference: GOOGLE_REF, PrimaryPhotoURL: 'x', GooglePhoto: null
};
db.getConnection = async () => ({
  request() {
    const req = {
      input() { return req; },
      async query(text) {
        if (text.includes('FROM ClinicPhotos') && text.includes('WHERE PhotoID = @photoId')) return { recordset: [photoRow] };
        if (text.includes('PrimaryPhotoReference')) return { recordset: [clinicRow] };
        return { recordset: [] };
      }
    };
    return req;
  }
});

const app = require('../app');

const fakeReq = (headers) => ({ get: (name) => headers[name] });

async function clearCache() {
  for (const size of ['thumbnail', 'medium', 'large']) {
    const base = path.join(PHOTO_CACHE_DIR, cacheKeyForPhoto(PHOTO_ID, size));
    await fs.rm(`${base}.jpg`, { force: true });
    await fs.rm(`${base}.meta.json`, { force: true });
  }
}

let server;
let baseUrl;
let lines;
const realLog = console.log;

before(async () => {
  await fs.mkdir(PHOTO_CACHE_DIR, { recursive: true });
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  console.log = (...args) => {
    if (String(args[0]).startsWith('[photo-fetch]')) lines.push(args[0]);
    else realLog(...args);
  };
});

after(async () => {
  console.log = realLog;
  await clearCache();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(async () => {
  lines = [];
  budgetLeft = true;
  await clearCache();
});

const HEADERS = { 'user-agent': 'TestBot/1.0', 'sec-fetch-dest': 'image' };
const EXPECTED = `[photo-fetch] photo=${PHOTO_ID} ua="TestBot/1.0" sec-fetch="image"`;

describe('billed photo fetch logging', () => {
  test('/api/photos/proxy logs one line for a billed fetch and none for a cache hit', async () => {
    const url = `${baseUrl}/api/photos/proxy/${PHOTO_ID}`;
    assert.equal((await fetch(url, { headers: HEADERS })).status, 200);
    assert.deepEqual(lines, [EXPECTED]);
    const second = await fetch(url, { headers: HEADERS });
    assert.equal(second.headers.get('x-cache'), 'HIT');
    assert.equal(lines.length, 1);
  });

  test('/api/photos/clinic logs a billed fetch', async () => {
    const res = await fetch(`${baseUrl}/api/photos/clinic/${clinicRow.ClinicID}`, { headers: HEADERS });
    assert.equal(res.status, 200);
    assert.deepEqual(lines, [EXPECTED]);
  });

  test('made-up sizes and photo ID suffixes share one cache entry, so they bill once', async () => {
    const base = `${baseUrl}/api/photos/proxy/${PHOTO_ID}`;
    for (const url of [base, `${base}?size=medium`, `${base}?size=a`, `${base}?size=constructor`,
      `${base}?size=large&size=large`, `${base}abc?size=medium`, `${baseUrl}/api/photos/proxy/0${PHOTO_ID}`]) {
      assert.equal((await fetch(url, { headers: HEADERS })).status, 200, url);
    }
    assert.equal(lines.length, 1);
    // The three real sizes stay separate images.
    await fetch(`${base}?size=large`, { headers: HEADERS });
    await fetch(`${base}?size=thumbnail`, { headers: HEADERS });
    assert.equal(lines.length, 3);
  });

  test('a photo ID that is not a number is a 400', async () => {
    assert.equal((await fetch(`${baseUrl}/api/photos/proxy/abc`)).status, 400);
    assert.deepEqual(lines, []);
  });

  test('nothing is logged when the budget refuses the fetch', async () => {
    budgetLeft = false;
    const res = await fetch(`${baseUrl}/api/photos/proxy/${PHOTO_ID}`, { headers: HEADERS });
    assert.equal(res.status, 503);
    assert.deepEqual(lines, []);
  });

  test('missing headers are handled', () => {
    assert.equal(describePhotoCaller(fakeReq({})), 'ua=none sec-fetch=none');
  });

  test('a user agent cannot forge log lines or flood the log', () => {
    const line = describePhotoCaller(fakeReq({ 'user-agent': 'a\n[photo-fetch] "b\u001b[31m' + 'z'.repeat(5000) }));
    assert.doesNotMatch(line, /[\n\u001b]/);
    assert.ok(line.includes('\\"b'));
    assert.ok(line.length < MAX_USER_AGENT * 2 + 50);
  });

  test('a logging failure never throws', () => {
    logBilledPhotoFetch(fakeReq({}), 1, { log() { throw new Error('boom'); } });
  });
});

test('robots.txt blocks the photo routes and nothing else', async () => {
  const res = await fetch(`${baseUrl}/robots.txt`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/plain/);
  assert.equal(await res.text(), 'User-agent: *\nDisallow: /api/photos/\n');
});
