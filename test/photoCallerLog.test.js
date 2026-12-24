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
const { isOutdatedDesktopBrowser } = require('../utils/outdatedBrowser');
const { PHOTO_CACHE_DIR, PHOTO_CACHE_DURATION, cacheKeyForPhoto } = require('../utils/photoCache');

express.application.listen = function noopListen() { return { close() {} }; };
photoBudget.hydrate = async () => 0;
let budgetLeft = true;
let budgetSpent = 0;
photoBudget.tryAcquire = () => { if (budgetLeft) budgetSpent += 1; return budgetLeft; };
let googleCalls = 0;
axios.get = async () => { googleCalls += 1; return { data: Buffer.from('img'), headers: { 'content-type': 'image/jpeg' } }; };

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
    if (/^\[photo-(fetch|blocked)\]/.test(String(args[0]))) lines.push(args[0]);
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
  budgetSpent = 0;
  googleCalls = 0;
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
    assert.equal(res.headers.get('x-photo-budget'), 'exhausted');
    assert.notEqual(res.headers.get('retry-after'), null);
    assert.equal((await res.json()).reason, 'photo_budget_exhausted');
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

describe('outdated desktop browsers do not trigger billed fetches', () => {
  const chrome = (version, os = 'Macintosh; Intel Mac OS X 10_15_7') =>
    `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version}.0.0.0 Safari/537.36`;
  const OLD = { 'user-agent': chrome(131) };
  const CURRENT = { 'user-agent': chrome(159) };
  const routes = () => [
    ['proxy', `${baseUrl}/api/photos/proxy/${PHOTO_ID}?size=large`],
    ['clinic', `${baseUrl}/api/photos/clinic/${clinicRow.ClinicID}`]
  ];

  test('refused on both routes: no Google call, no budget used, one log line', async () => {
    for (const [name, url] of routes()) {
      lines = [];
      const res = await fetch(url, { headers: OLD });
      assert.equal(res.status, 503, name);
      assert.equal(res.headers.get('cache-control'), 'no-store', name);
      assert.equal(res.headers.get('x-photo-blocked'), 'outdated-browser', name);
      assert.equal(res.headers.get('x-photo-budget'), null, name);
      assert.equal((await res.json()).reason, 'outdated_browser', name);
      assert.deepEqual(lines, [`[photo-blocked] photo=${PHOTO_ID} ua="${chrome(131)}" sec-fetch=none`], name);
    }
    assert.equal(googleCalls, 0);
    assert.equal(budgetSpent, 0);
  });

  test('still served a saved photo, fresh or expired', async () => {
    for (const [name, url] of routes()) {
      await clearCache();
      assert.equal((await fetch(url, { headers: CURRENT })).status, 200, name);
      const fresh = await fetch(url, { headers: OLD });
      assert.equal(fresh.status, 200, name);
      assert.equal(fresh.headers.get('x-cache'), 'HIT', name);

      const file = path.join(PHOTO_CACHE_DIR, `${cacheKeyForPhoto(PHOTO_ID, 'large')}.jpg`);
      const expired = new Date(Date.now() - PHOTO_CACHE_DURATION - 60000);
      await fs.utimes(file, expired, expired);
      const calls = googleCalls;
      const stale = await fetch(url, { headers: OLD });
      assert.equal(stale.status, 200, name);
      assert.equal(stale.headers.get('x-cache'), 'STALE', name);
      assert.equal(googleCalls, calls, name);
    }
  });

  test('a current browser is billed and logged as before', async () => {
    assert.equal((await fetch(routes()[0][1], { headers: CURRENT })).status, 200);
    assert.equal(googleCalls, 1);
    assert.equal(budgetSpent, 1);
    assert.match(lines[0], /^\[photo-fetch\]/);
  });

  test('which user agents count as outdated', () => {
    const old = (ua, min = 132) => isOutdatedDesktopBrowser(ua, min);
    // The user agents seen on 2026-12-24.
    for (const v of [116, 119, 120, 123, 131]) assert.equal(old(chrome(v)), true, `Chrome ${v}`);
    assert.equal(old('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/101.0.4951.64 Safari/537.36 Edg/101.0.1210.47'), true);

    assert.equal(old(chrome(132)), false);
    assert.equal(old(chrome(159)), false);
    assert.equal(old('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Safari/605.1.15'), false);
    assert.equal(old('Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:115.0) Gecko/20100101 Firefox/115.0'), false);
    assert.equal(old('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0.0.0 Mobile/15E148 Safari/604.1'), false);
    assert.equal(old('Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36'), false);
    assert.equal(old('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/27.0 Chrome/125.0.0.0 Safari/537.36'), false);
    assert.equal(old(undefined), false);
    assert.equal(old('TestBot/1.0'), false);
    assert.equal(old(chrome(101), 0), false, '0 turns the block off');
  });
});
