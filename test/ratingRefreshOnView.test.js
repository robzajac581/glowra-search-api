// GLO-145: a clinic's Google rating is refreshed only when somebody views it,
// with a 30-day per-clinic cooldown, a daily cap and no bots.
//
// No network, no database, no Google: every collaborator is a fake.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const {
  createRatingRefreshOnView,
  createRatingStore,
  isBotUserAgent,
  parseDailyCap
} = require('../utils/ratingRefreshOnView');

const DAY = 24 * 60 * 60 * 1000;
const START = Date.UTC(2026, 11, 24, 12, 0, 0);
const BROWSER = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const quiet = { log() {}, warn() {} };

function clinic(id, ageDays = 40) {
  return {
    ClinicID: id,
    PlaceID: `place-${id}`,
    LastRatingUpdate: ageDays === null ? null : new Date(START - ageDays * DAY)
  };
}

function setup({ dailyCap = 100, stored = {}, rating = { rating: 4.7, reviewCount: 31 }, ...extra } = {}) {
  const state = { time: START, fetched: [], saved: [], marked: [] };
  const refresher = createRatingRefreshOnView({
    dailyCap,
    loadClinic: async (id) => ({ PlaceID: `place-${id}`, ...stored[id] }),
    markAttempt: async (id) => { state.marked.push(id); },
    fetchRating: async (placeId) => {
      state.fetched.push(placeId);
      if (rating instanceof Error) throw rating;
      return rating;
    },
    saveRating: async (id, details) => { state.saved.push([id, details.rating]); },
    now: () => state.time,
    log: quiet,
    ...extra
  });
  const view = (c, userAgent = BROWSER) => refresher.request(c, { userAgent });
  return { refresher, state, view };
}

describe('rating refresh on view', () => {
  test('a rating older than 30 days is refreshed', async () => {
    const { state, view } = setup();
    assert.equal(await view(clinic(1, 31)), 'refreshed');
    assert.deepEqual(state.fetched, ['place-1']);
    assert.deepEqual(state.saved, [[1, 4.7]]);
    assert.deepEqual(state.marked, [1]);
  });

  test('a missing rating is refreshed', async () => {
    const { view } = setup();
    assert.equal(await view(clinic(1, null)), 'refreshed');
  });

  test('a fresh rating makes no call', async () => {
    const { state, view } = setup();
    assert.equal(await view(clinic(1, 29)), 'fresh');
    assert.deepEqual(state.fetched, []);
  });

  test('a clinic without a PlaceID makes no call', async () => {
    const { state, view } = setup();
    assert.equal(await view({ ...clinic(1), PlaceID: null }), 'no-place-id');
    assert.deepEqual(state.fetched, []);
  });

  test('bots, crawlers and scripts make no call', async () => {
    const { state, view } = setup();
    const agents = [
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
      'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (compatible; GPTBot/1.2)',
      'Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/131.0 Safari/537.36',
      'facebookexternalhit/1.1',
      'curl/8.4.0',
      'python-requests/2.32',
      'axios/1.12.2',
      ''
    ];
    for (const ua of agents) assert.equal(await view(clinic(1), ua), 'bot', ua);
    assert.equal(await view(clinic(1), null), 'bot');
    assert.deepEqual(state.fetched, []);
    assert.equal(isBotUserAgent(BROWSER), false);
    assert.equal(isBotUserAgent('Mozilla/5.0 (Linux; Android 10; CUBOT NOTE 20) Chrome/131.0 Mobile Safari/537.36'), false);
  });

  test('the daily cap stops further calls and frees up after 24h', async () => {
    const { state, view, refresher } = setup({ dailyCap: 2 });
    assert.equal(await view(clinic(1)), 'refreshed');
    assert.equal(await view(clinic(2)), 'refreshed');
    assert.equal(await view(clinic(3)), 'cap');
    assert.equal(state.fetched.length, 2);
    assert.equal(refresher.stats().remaining, 0);
    state.time += DAY + 1;
    assert.equal(await view(clinic(3)), 'refreshed');
  });

  test('simultaneous views cannot overshoot the cap or call twice for one clinic', async () => {
    const { state, view } = setup({ dailyCap: 2 });
    const outcomes = await Promise.all([1, 1, 1, 2, 3, 4].map((id) => view(clinic(id))));
    assert.deepEqual(state.fetched, ['place-1', 'place-2']);
    assert.deepEqual(outcomes, ['refreshed', 'cooldown', 'cooldown', 'refreshed', 'cap', 'cap']);
  });

  for (const [label, rating, outcome] of [
    ['Google has no rating', { rating: null, reviewCount: 0 }, 'no-rating'],
    ['Google does not know the place', null, 'no-rating'],
    ['Google errors', new Error('quota exceeded'), 'failed']
  ]) {
    test(`when ${label}, nothing is saved and the clinic waits 30 days`, async () => {
      const { state, view } = setup({ rating });
      assert.equal(await view(clinic(1)), outcome);
      state.time += 29 * DAY;
      assert.equal(await view(clinic(1)), 'cooldown');
      assert.equal(state.fetched.length, 1);
      assert.deepEqual(state.saved, []);
      state.time += 2 * DAY;
      assert.equal(await view(clinic(1)), outcome);
      assert.equal(state.fetched.length, 2);
    });
  }

  test('a stored attempt from before a restart still counts', async () => {
    const { state, view, refresher } = setup({
      stored: { 1: { LastRatingAttempt: new Date(START - 5 * DAY) } }
    });
    assert.equal(await view(clinic(1)), 'cooldown');
    assert.deepEqual(state.fetched, []);
    assert.equal(refresher.stats().usedLast24h, 0, 'no call, so no cap slot used');
  });

  test('a stored attempt starts the 30 days, not the view that found it', async () => {
    const { state, view } = setup({
      stored: { 1: { LastRatingAttempt: new Date(START - 29 * DAY) } }
    });
    assert.equal(await view(clinic(1)), 'cooldown');
    state.time += 2 * DAY; // 31 days after the stored attempt
    assert.equal(await view(clinic(1)), 'refreshed');
    assert.deepEqual(state.fetched, ['place-1']);
  });

  test('if the attempt cannot be recorded, Google is not called', async () => {
    const { state, view, refresher } = setup({ markAttempt: async () => { throw new Error('db down'); } });
    assert.equal(await view(clinic(1)), 'failed');
    assert.deepEqual(state.fetched, []);
    assert.equal(refresher.stats().usedLast24h, 0);
  });

  test('hydrate() counts the last 24h against the cap', async () => {
    const { state, view, refresher } = setup({ dailyCap: 3, loadRecentAttemptCount: async () => 3 });
    assert.equal(await refresher.hydrate(), 3);
    assert.equal(await view(clinic(1)), 'cap');
    assert.deepEqual(state.fetched, []);
  });

  test('disabled, a zero cap or a missing API key make no call', async () => {
    for (const [options, outcome] of [
      [{ disabled: true }, 'disabled'],
      [{ dailyCap: 0 }, 'disabled'],
      [{ hasApiKey: () => false }, 'no-api-key']
    ]) {
      const { state, view } = setup(options);
      assert.equal(await view(clinic(1)), outcome);
      assert.deepEqual(state.fetched, []);
    }
  });

  test('the cap defaults to 100 and ignores junk', () => {
    assert.equal(parseDailyCap(undefined), 100);
    assert.equal(parseDailyCap(''), 100);
    assert.equal(parseDailyCap('-5'), 100);
    assert.equal(parseDailyCap('0'), 0);
    assert.equal(parseDailyCap('25'), 25);
  });
});

describe('rating store', () => {
  function fakeStore({ hasColumn }) {
    const statements = [];
    const db = {
      getConnection: async () => ({
        request() {
          const req = {
            input() { return req; },
            async query(text) {
              const q = text.replace(/\s+/g, ' ').trim();
              statements.push(q);
              if (q.includes('INFORMATION_SCHEMA.COLUMNS')) return { recordset: hasColumn ? [{ ok: 1 }] : [] };
              return { recordset: [] };
            }
          };
          return req;
        }
      })
    };
    const sql = { Int: 'int', DateTime: 'datetime', Decimal: () => 'decimal' };
    return { store: createRatingStore({ sql, db }), statements };
  }

  test('without the LastRatingAttempt column it never reads or writes it', async () => {
    const { store, statements } = fakeStore({ hasColumn: false });
    await store.markAttempt(1, new Date());
    await store.loadClinic(1);
    await store.loadRecentAttemptCount();
    const touching = statements.filter((q) => !q.includes('INFORMATION_SCHEMA') && q.includes('LastRatingAttempt'));
    assert.deepEqual(touching, ['SELECT PlaceID, LastRatingUpdate, CAST(NULL AS DATETIME) AS LastRatingAttempt FROM Clinics WHERE ClinicID = @clinicId']);
    assert.ok(!statements.some((q) => q.startsWith('UPDATE')));
  });

  test('with the column it records and counts attempts', async () => {
    const { store, statements } = fakeStore({ hasColumn: true });
    await store.markAttempt(1, new Date());
    await store.loadRecentAttemptCount();
    assert.ok(statements.includes('UPDATE Clinics SET LastRatingAttempt = @attemptedAt WHERE ClinicID = @clinicId'));
    assert.match(statements.at(-1), /OR LastRatingAttempt > @since/);
  });

  test('saving a rating leaves stored reviews alone', async () => {
    const { store, statements } = fakeStore({ hasColumn: true });
    await store.saveRating(1, { rating: 4.5, reviewCount: 9 }, new Date());
    assert.equal(statements.length, 1);
    assert.doesNotMatch(statements[0], /GoogleReviewsJSON/);
  });
});
