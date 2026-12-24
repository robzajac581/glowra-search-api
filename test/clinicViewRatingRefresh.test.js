// GLO-145: GET /api/clinics/:clinicId queues the rating refresh, and never
// waits for Google.
//
// No network, no database, no Google: db.getConnection and the refresher's
// collaborators are fakes, and app.listen is a no-op.

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.DISABLE_SCHEDULED_JOBS = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'clinic-view-rating-test-secret';

const express = require('express');
const { db } = require('../db');
const { photoBudget } = require('../utils/googlePhotoBudget');
const ratingModule = require('../utils/ratingRefreshOnView');

express.application.listen = function noopListen() { return { close() {} }; };
photoBudget.hydrate = async () => 0;

const BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36';

let fetched = [];
// Google never answers: the response must arrive anyway.
const refresher = ratingModule.createRatingRefreshOnView({
  dailyCap: 100,
  loadClinic: async (id) => ({ PlaceID: `place-${id}` }),
  markAttempt: async () => {},
  fetchRating: (placeId) => { fetched.push(placeId); return new Promise(() => {}); },
  saveRating: async () => {},
  log: { log() {}, warn() {} }
});
ratingModule.ratingRefreshOnView = () => refresher;

let clinicRow;
db.getConnection = async () => ({
  request() {
    const req = {
      input() { return req; },
      async query(text) {
        if (text.includes('FROM Clinics c')) return { recordset: clinicRow ? [clinicRow] : [] };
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

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('viewing a clinic', () => {
  let nextId = 500;
  beforeEach(() => {
    fetched = [];
    nextId += 1;
    clinicRow = {
      ClinicID: nextId, ClinicName: 'Test', PlaceID: `place-${nextId}`,
      GoogleRating: 4.2, GoogleReviewCount: 10,
      LastRatingUpdate: new Date('2020-01-01T00:00:00Z')
    };
  });

  const view = (options = {}) => fetch(`${baseUrl}/api/clinics/${clinicRow.ClinicID}`, {
    headers: { 'user-agent': BROWSER },
    signal: AbortSignal.timeout(5000),
    ...options
  });

  test('a stale rating is served at once and refreshed in the background', async () => {
    const res = await view();
    assert.equal(res.status, 200);
    assert.equal((await res.json()).rating, 4.2);
    await settle();
    assert.deepEqual(fetched, [`place-${clinicRow.ClinicID}`]);
  });

  test('a fresh rating is not refreshed', async () => {
    clinicRow.LastRatingUpdate = new Date();
    assert.equal((await view()).status, 200);
    await settle();
    assert.deepEqual(fetched, []);
  });

  test('a bot or a HEAD request does not refresh', async () => {
    await view({ headers: { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)' } });
    await view({ method: 'HEAD' });
    await settle();
    assert.deepEqual(fetched, []);
  });

  test('an unknown clinic does not refresh', async () => {
    clinicRow = null;
    const res = await fetch(`${baseUrl}/api/clinics/1`, { headers: { 'user-agent': BROWSER } });
    assert.equal(res.status, 404);
    await settle();
    assert.deepEqual(fetched, []);
  });
});
