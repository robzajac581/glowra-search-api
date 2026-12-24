// GLO-154: failed Google photos of clinics with their own photos are hidden at
// read time; refresh-on-failure bookkeeping. No database, no Google.

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const googlePlaces = require('../utils/googlePlaces');
let googleCalls = 0;
googlePlaces.fetchPlacePhotos = async () => { googleCalls++; return []; };

const { createPhotoRefreshOnFailure } = require('../utils/photoRefreshOnFailure');
const { isPhotoHidden, visiblePhotoSql, _resetHiddenPhotos } = require('../utils/hiddenPhotos');
const { primaryPhotoSubquery } = require('../services/primaryPhoto');
const { refreshClinicPhotos } = require('../jobs/scheduledRefresh');

const DAY = 24 * 60 * 60 * 1000;
const quietLog = { log() {}, warn() {} };
const clinic = (extra = {}) => ({ ClinicID: 1, PlaceID: 'p', HasOwnPhotos: 0, LastGooglePhotoUpdate: null, ...extra });

function refresher(deps) {
  return createPhotoRefreshOnFailure({
    dailyCap: 50,
    log: quietLog,
    refreshClinic: async () => ({ photos: 1 }),
    ...deps
  });
}

describe('hiding failed Google photos', () => {
  beforeEach(_resetHiddenPhotos);

  test('hides every photo of a burst when the clinic has its own photos, without refreshing', async () => {
    let refreshes = 0;
    const r = refresher({
      loadClinic: async () => clinic({ HasOwnPhotos: 1 }),
      refreshClinic: async () => { refreshes++; return { photos: 1 }; }
    });
    const outcomes = await Promise.all([11, 12, 13].map((photoId) => r.request(1, { photoId })));
    assert.deepEqual(outcomes, ['own-photos', 'in-progress', 'in-progress']);
    assert.deepEqual([11, 12, 13].map(isPhotoHidden), [true, true, true]);
    assert.equal(refreshes, 0);

    // A later failure of another photo is hidden too: no cooldown was set
    assert.equal(await r.request(1, { photoId: 14 }), 'own-photos');
    assert.equal(isPhotoHidden(14), true);
  });

  test('hides even when the daily cap is used up', async () => {
    const r = refresher({ dailyCap: 1, loadClinic: async (id) => clinic({ HasOwnPhotos: id === 2 ? 1 : 0 }) });
    assert.equal(await r.request(1, { photoId: 11 }), 'refreshed');
    assert.equal(await r.request(2, { photoId: 21 }), 'own-photos');
    assert.equal(isPhotoHidden(21), true);
  });

  test('does not hide photos of a clinic without its own', async () => {
    const r = refresher({ loadClinic: async () => clinic() });
    await r.request(1, { photoId: 11 });
    assert.equal(isPhotoHidden(11), false);
  });

  test('primary photo query leaves hidden rows out', async () => {
    assert.equal(visiblePhotoSql(), '1 = 1');
    const r = refresher({ loadClinic: async () => clinic({ HasOwnPhotos: 1 }) });
    await r.request(1, { photoId: 11 });
    assert.match(primaryPhotoSubquery(true), /WHERE PhotoID NOT IN \(11\)/);
  });
});

describe('cooldown starts only when a refresh starts', () => {
  test('a database error does not start it', async () => {
    let fail = true;
    const r = refresher({ loadClinic: async () => { if (fail) throw new Error('db down'); return clinic(); } });
    assert.equal(await r.request(1), 'failed');
    fail = false;
    assert.equal(await r.request(1), 'refreshed');
    assert.equal(await r.request(1), 'cooldown');
  });

  test('losing the cap race does not start it', async () => {
    let t = 0;
    const r = refresher({ dailyCap: 1, now: () => t, loadClinic: async (id) => clinic({ ClinicID: id }) });
    const outcomes = await Promise.all([r.request(1), r.request(2)]);
    assert.deepEqual(outcomes, ['refreshed', 'cap']);
    t += DAY + 1;
    assert.equal(await r.request(2), 'refreshed');
  });
});

describe('reloaded refresh times', () => {
  test('expire in order with refreshes made before the reload finished', async () => {
    let t = 0;
    const r = refresher({
      now: () => t,
      loadClinic: async () => clinic(),
      loadRecentRefreshCount: async () => 1
    });
    await r.request(1); // at 0
    t = 1000;
    await r.hydrate(); // one more, at 1000
    t = DAY + 1;
    assert.equal(r.stats().usedLast24h, 1);
  });
});

describe('concurrent refreshes of one clinic', () => {
  test('share one Google call, and a later one makes its own', async () => {
    const pool = {
      request() {
        const req = { input() { return req; }, async query() { return { recordset: [] }; } };
        return req;
      }
    };
    googleCalls = 0;
    await Promise.all([refreshClinicPhotos(pool, clinic()), refreshClinicPhotos(pool, clinic())]);
    assert.equal(googleCalls, 1);
    await refreshClinicPhotos(pool, clinic());
    assert.equal(googleCalls, 2);
  });
});
