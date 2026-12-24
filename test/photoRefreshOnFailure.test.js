const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const {
  createPhotoRefreshOnFailure,
  isBrokenReferenceError,
  parseDailyCap,
  DEFAULT_DAILY_CAP
} = require('../utils/photoRefreshOnFailure');

const DAY = 24 * 60 * 60 * 1000;
const quietLog = { log() {}, warn() {} };

function clinicRow(id, extra = {}) {
  return { ClinicID: id, ClinicName: `Clinic ${id}`, PlaceID: `place-${id}`, HasOwnPhotos: 0, LastGooglePhotoUpdate: null, ...extra };
}

/** A refresher with a fake clock, an in-memory clinic table and a mocked Google refresh. */
function setup({ dailyCap = 50, clinics = {}, refreshImpl, disabled = false, recentCount = 0 } = {}) {
  let t = Date.UTC(2026, 11, 24, 12);
  const refreshed = [];
  const refresher = createPhotoRefreshOnFailure({
    dailyCap,
    disabled,
    now: () => t,
    log: quietLog,
    loadClinic: async (id) => clinics[id] || null,
    refreshClinic: async (clinic) => {
      refreshed.push(clinic.ClinicID);
      if (refreshImpl) return refreshImpl(clinic);
      return { photos: 3 };
    },
    loadRecentRefreshCount: async () => recentCount
  });
  return { refresher, refreshed, advance: (ms) => { t += ms; }, now: () => t };
}

describe('isBrokenReferenceError', () => {
  test('400/404/410 from Google mean the reference is broken', () => {
    for (const status of [400, 404, 410]) {
      assert.equal(isBrokenReferenceError({ response: { status } }), true, String(status));
    }
  });

  test('key, rate-limit, server and network errors do not trigger a refresh', () => {
    for (const status of [403, 429, 500, 503]) {
      assert.equal(isBrokenReferenceError({ response: { status } }), false, String(status));
    }
    assert.equal(isBrokenReferenceError(new Error('timeout of 15000ms exceeded')), false);
    assert.equal(isBrokenReferenceError(undefined), false);
  });
});

describe('parseDailyCap', () => {
  test('defaults to 50, accepts 0 and positive integers, rejects junk', () => {
    assert.equal(DEFAULT_DAILY_CAP, 50);
    assert.equal(parseDailyCap(undefined), 50);
    assert.equal(parseDailyCap(''), 50);
    assert.equal(parseDailyCap('0'), 0);
    assert.equal(parseDailyCap('12'), 12);
    assert.equal(parseDailyCap('-3'), 50);
    assert.equal(parseDailyCap('abc'), 50);
  });
});

describe('photo refresh on failure', () => {
  test('refreshes a clinic whose Google photo failed', async () => {
    const { refresher, refreshed } = setup({ clinics: { 7: clinicRow(7) } });
    assert.equal(await refresher.request(7), 'refreshed');
    assert.deepEqual(refreshed, [7]);
  });

  test('at most once per clinic per 7 days', async () => {
    const { refresher, refreshed, advance } = setup({ clinics: { 7: clinicRow(7) } });
    assert.equal(await refresher.request(7), 'refreshed');
    advance(6 * DAY);
    assert.equal(await refresher.request(7), 'cooldown');
    advance(1 * DAY + 1);
    assert.equal(await refresher.request(7), 'refreshed');
    assert.deepEqual(refreshed, [7, 7]);
  });

  test('a burst of failures from one page makes a single Google call', async () => {
    const { refresher, refreshed } = setup({ clinics: { 7: clinicRow(7) } });
    const outcomes = await Promise.all([1, 2, 3, 4, 5].map(() => refresher.request(7)));
    assert.equal(outcomes.filter((o) => o === 'refreshed').length, 1);
    assert.deepEqual(refreshed, [7]);
  });

  test('respects a refresh stamped by an earlier process (survives deploys)', async () => {
    // Clinic whose Google photos were refreshed 2 days ago, before a restart
    const twoDaysAgo = new Date(Date.UTC(2026, 11, 24, 12) - 2 * DAY);
    const { refresher, refreshed } = setup({
      clinics: { 7: clinicRow(7, { LastGooglePhotoUpdate: twoDaysAgo }) }
    });
    assert.equal(await refresher.request(7), 'cooldown');
    assert.deepEqual(refreshed, []);
    assert.equal(refresher.stats().usedLast24h, 0);
  });

  test('daily cap stops refreshes, then frees up as the 24h window rolls', async () => {
    const clinics = {};
    for (let i = 1; i <= 5; i++) clinics[i] = clinicRow(i);
    const { refresher, refreshed, advance } = setup({ dailyCap: 3, clinics });

    assert.equal(await refresher.request(1), 'refreshed');
    assert.equal(await refresher.request(2), 'refreshed');
    assert.equal(await refresher.request(3), 'refreshed');
    assert.equal(await refresher.request(4), 'cap');
    assert.deepEqual(refreshed, [1, 2, 3]);
    assert.equal(refresher.stats().remaining, 0);

    advance(DAY + 1);
    assert.equal(await refresher.request(5), 'refreshed');
  });

  test('a capped clinic can try again later the same week', async () => {
    const { refresher, advance } = setup({ dailyCap: 1, clinics: { 1: clinicRow(1), 2: clinicRow(2) } });
    assert.equal(await refresher.request(1), 'refreshed');
    assert.equal(await refresher.request(2), 'cap');
    advance(DAY + 1);
    assert.equal(await refresher.request(2), 'refreshed');
  });

  test('a failed Google call still counts toward the cap', async () => {
    const { refresher } = setup({
      dailyCap: 1,
      clinics: { 1: clinicRow(1), 2: clinicRow(2) },
      refreshImpl: async () => { throw new Error('OVER_QUERY_LIMIT'); }
    });
    assert.equal(await refresher.request(1), 'failed');
    assert.equal(await refresher.request(2), 'cap');
  });

  test('cap 0 disables refreshes', async () => {
    const { refresher, refreshed } = setup({ dailyCap: 0, clinics: { 1: clinicRow(1) } });
    assert.equal(await refresher.request(1), 'disabled');
    assert.deepEqual(refreshed, []);
  });

  test('disabled (local runs) never calls Google', async () => {
    const { refresher, refreshed } = setup({ disabled: true, clinics: { 1: clinicRow(1) } });
    assert.equal(await refresher.request(1), 'disabled');
    assert.deepEqual(refreshed, []);
  });

  test('never refreshes a clinic that has photos of its own', async () => {
    const { refresher, refreshed } = setup({ clinics: { 9: clinicRow(9, { HasOwnPhotos: 1 }) } });
    assert.equal(await refresher.request(9), 'own-photos');
    assert.deepEqual(refreshed, []);
    assert.equal(refresher.stats().usedLast24h, 0, 'a skip uses none of the cap');
  });

  test('skips clinics with no PlaceID or that do not exist', async () => {
    const { refresher, refreshed } = setup({ clinics: { 3: clinicRow(3, { PlaceID: null }) } });
    assert.equal(await refresher.request(3), 'no-place-id');
    assert.equal(await refresher.request(404), 'not-found');
    assert.equal(await refresher.request('abc'), 'not-found');
    assert.deepEqual(refreshed, []);
  });

  test('never throws, even when the database lookup fails', async () => {
    const refresher = createPhotoRefreshOnFailure({
      dailyCap: 50,
      log: quietLog,
      loadClinic: async () => { throw new Error('db down'); },
      refreshClinic: async () => { throw new Error('should not be called'); }
    });
    assert.equal(await refresher.request(1), 'failed');
  });

  test('hydrate reloads the last 24h of refreshes so a deploy does not reset the cap', async () => {
    const { refresher } = setup({ dailyCap: 3, recentCount: 3, clinics: { 1: clinicRow(1) } });
    assert.equal(await refresher.hydrate(), 3);
    assert.equal(await refresher.request(1), 'cap');
  });
});
