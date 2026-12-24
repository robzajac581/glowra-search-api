// GLO-144: the photo proxy asks for a clinic's Google photos to be refreshed
// when Google rejects a stored reference, and only then.
//
// No network, no database, no Google: axios.get, db.getConnection and the
// refresher are stubbed, and app.listen is a no-op.

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.DISABLE_SCHEDULED_JOBS = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'photo-proxy-refresh-test-secret';
process.env.GOOGLE_PLACES_API_KEY = process.env.GOOGLE_PLACES_API_KEY || 'test-fake-key-not-real';

const express = require('express');
const axios = require('axios');
const { db } = require('../db');
const { photoBudget } = require('../utils/googlePhotoBudget');
const refresherModule = require('../utils/photoRefreshOnFailure');

express.application.listen = function noopListen() { return { close() {} }; };
photoBudget.hydrate = async () => 0;

// Record refresh requests instead of making them.
let refreshRequests = [];
const fakeRefresher = {
  async request(clinicId) { refreshRequests.push(clinicId); return 'refreshed'; },
  async hydrate() { return 0; },
  stats() { return { disabled: true, dailyCap: 0, usedLast24h: 0, remaining: 0, cooldownDays: 7 }; }
};
refresherModule.photoRefreshOnFailure = () => fakeRefresher;

// Google answers every photo fetch with this status.
let googleStatus = 400;
axios.get = async () => {
  const error = new Error(`Request failed with status code ${googleStatus}`);
  error.response = { status: googleStatus };
  throw error;
};

const GOOGLE_REF = 'AcJnMuF' + 'x'.repeat(60); // looks like a real reference (>40 chars)
let photoRow;
let clinicRow;

db.getConnection = async () => ({
  request() {
    const req = {
      input() { return req; },
      async query(text) {
        if (text.includes('FROM ClinicPhotos') && text.includes('WHERE PhotoID = @photoId')) {
          return { recordset: photoRow ? [photoRow] : [] };
        }
        if (text.includes('PrimaryPhotoReference')) return { recordset: clinicRow ? [clinicRow] : [] };
        return { recordset: [] };
      }
    };
    return req;
  }
});

const app = require('../app');

let server;
let baseUrl;

before(async () => {
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('photo proxy refresh on failure', () => {
  let nextPhotoId = 991000;
  beforeEach(() => {
    refreshRequests = [];
    // Fresh PhotoIDs/ClinicIDs so no on-disk cache entry can short-circuit Google.
    nextPhotoId += 1;
    photoRow = { PhotoID: nextPhotoId, PhotoReference: GOOGLE_REF, PhotoURL: 'x', ClinicID: 42 };
    clinicRow = {
      ClinicID: 990000 + (nextPhotoId % 1000), ClinicName: 'Test',
      PrimaryPhotoID: nextPhotoId, PrimaryPhotoReference: GOOGLE_REF, PrimaryPhotoURL: 'x', GooglePhoto: null
    };
  });

  test('/api/photos/proxy/:photoId requests a refresh when Google rejects the reference (400)', async () => {
    googleStatus = 400;
    const res = await fetch(`${baseUrl}/api/photos/proxy/${photoRow.PhotoID}`);
    await settle();
    assert.equal(res.status, 404);
    assert.deepEqual(refreshRequests, [42]);
  });

  test('/api/photos/clinic/:clinicId requests a refresh on 404 from Google', async () => {
    googleStatus = 404;
    const res = await fetch(`${baseUrl}/api/photos/clinic/${clinicRow.ClinicID}`);
    await settle();
    assert.equal(res.status, 404);
    assert.deepEqual(refreshRequests, [clinicRow.ClinicID]);
  });

  test('no refresh for a key problem (403) or rate limit (429)', async () => {
    for (const status of [403, 429]) {
      googleStatus = status;
      await fetch(`${baseUrl}/api/photos/proxy/${photoRow.PhotoID}`);
      await fetch(`${baseUrl}/api/photos/clinic/${clinicRow.ClinicID}`);
    }
    await settle();
    assert.deepEqual(refreshRequests, []);
  });

  test('no refresh for a user-uploaded photo', async () => {
    googleStatus = 400;
    photoRow = { ...photoRow, PhotoReference: 'user-upload-1', PhotoURL: 'https://cdn.example.com/a.jpg' };
    await fetch(`${baseUrl}/api/photos/proxy/${photoRow.PhotoID}`);
    await settle();
    assert.deepEqual(refreshRequests, []);
  });
});
