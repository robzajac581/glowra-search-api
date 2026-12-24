// GLO-144: nothing scheduled refreshes every clinic's Google photos any more:
// not a cron job on a Sunday, and not the startup "overdue" check.
// GLO-145: nothing scheduled refreshes ratings either.
const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

// Stub collaborators before requiring the job, which destructures them on load
const cron = require('node-cron');
const googlePlaces = require('../utils/googlePlaces');
const { db } = require('../db');

let googleCalls = 0;
googlePlaces.fetchPlacePhotos = async () => { googleCalls++; return []; };
googlePlaces.batchFetchPlaceDetails = async () => { googleCalls++; return []; };

let scheduled = [];
cron.schedule = (expr, fn) => { scheduled.push({ expr, fn }); return { stop() {} }; };

let statements = [];
const STALE = new Date('2026-01-01T00:00:00Z'); // newest photo row, ~1 year old

db.getConnection = async () => ({
  request() {
    const req = {
      input() { return req; },
      async query(text) {
        statements.push(text.replace(/\s+/g, ' ').trim());
        if (text.includes('SELECT TOP 1 LastUpdated')) return { recordset: [{ LastUpdated: STALE }] };
        return { recordset: [] }; // no clinics
      }
    };
    return req;
  }
});

const job = require('../jobs/scheduledRefresh');

describe('no scheduled full photo refresh', () => {
  beforeEach(() => {
    googleCalls = 0;
    statements = [];
    scheduled = [];
  });

  test('startup check with photos a year old makes no Google calls', async () => {
    await job.checkAndRunOverdueJobs();
    assert.equal(googleCalls, 0);
    assert.ok(!statements.some((s) => s.includes('FROM Clinics')), 'must not list clinics for a refresh');
  });

  test('startup check with no photos at all makes no Google calls', async () => {
    const original = db.getConnection;
    db.getConnection = async () => ({
      request() {
        const req = { input() { return req; }, async query() { return { recordset: [] }; } };
        return req;
      }
    });
    try {
      await job.checkAndRunOverdueJobs();
    } finally {
      db.getConnection = original;
    }
    assert.equal(googleCalls, 0);
  });

  test('no cron job calls Google or lists clinics, even on a Sunday', async () => {
    // Freeze "now" at Sunday 2026-12-27 02:00 local, and swallow the 10s
    // startup timer, by hand: node:test's mock.timers API differs across the
    // Node versions CI and laptops run.
    const RealDate = global.Date;
    const realSetTimeout = global.setTimeout;
    const sunday = new RealDate(2026, 11, 27, 2, 0, 0).getTime();
    global.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [sunday])); }
      static now() { return sunday; }
    };
    global.setTimeout = () => 0;
    try {
      assert.equal(new Date().getDay(), 0, 'test clock should be a Sunday');

      job.initScheduledJobs();
      // The 2 AM rating refresh is gone; only the 3 AM cleanup is left
      assert.deepEqual(scheduled.map((s) => s.expr), ['0 3 * * *']);
    } finally {
      global.Date = RealDate;
      global.setTimeout = realSetTimeout;
    }

    assert.equal(googleCalls, 0);
    assert.ok(
      !statements.some((s) => /ORDER BY (c\.)?ClinicID ASC/.test(s)),
      'refreshAllClinicPhotos must not run'
    );
  });

  test('the job module no longer exposes a photo interval', () => {
    assert.equal(job.PHOTO_REFRESH_INTERVAL_DAYS, undefined);
    assert.equal(typeof job.refreshClinicPhotos, 'function');
  });
});

describe('manual full refresh skips clinics with their own photos', () => {
  test('refreshAllClinicPhotos excludes clinics with user uploads', async () => {
    const originalKey = process.env.GOOGLE_PLACES_API_KEY;
    process.env.GOOGLE_PLACES_API_KEY = 'test-fake-key-not-real';
    statements = [];
    try {
      await job.refreshAllClinicPhotos();
    } finally {
      if (originalKey === undefined) delete process.env.GOOGLE_PLACES_API_KEY;
      else process.env.GOOGLE_PLACES_API_KEY = originalKey;
    }
    const listQuery = statements.find((s) => s.includes('FROM Clinics c'));
    assert.ok(listQuery, 'should list clinics');
    assert.match(listQuery, /NOT EXISTS \( SELECT 1 FROM ClinicPhotos own WHERE own\.ClinicID = c\.ClinicID AND \(own\.PhotoReference LIKE 'user-upload%' OR own\.PhotoReference LIKE 'site-image-%'\) \)/);
  });
});
