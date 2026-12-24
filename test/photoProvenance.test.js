/**
 * GLO-80: photo provenance. No DB, no Google.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  COLUMNS,
  tableHasPhotoProvenance,
  provenanceSql,
  provenanceOfRow,
  googleProvenance,
  _resetPhotoProvenanceCache
} = require('../utils/photoProvenance');
const {
  SOURCE_RUNGS,
  primaryPhotoSubquery,
  resolveClinicPrimaryPhotoUrl
} = require('../services/primaryPhoto');
const { clinicsSql, CLINICS_SQL } = require('../services/indexableClinics');

function fakePool(state) {
  return {
    request() {
      const req = {
        input() { return req; },
        async query() {
          state.queries += 1;
          if (state.fail) throw new Error('db down');
          return { recordset: state.columns.map((COLUMN_NAME) => ({ COLUMN_NAME })) };
        }
      };
      return req;
    }
  };
}

function fakeRequest() {
  const inputs = {};
  return { inputs, input(name, _type, value) { inputs[name] = value; return this; } };
}

test.beforeEach(() => _resetPhotoProvenanceCache());

test('before the migration: reads cache "no", writes keep checking and pick it up', async () => {
  const state = { queries: 0, columns: [] };
  const pool = fakePool(state);

  assert.equal(await tableHasPhotoProvenance(pool), false);
  assert.equal(await tableHasPhotoProvenance(pool), false);
  assert.equal(state.queries, 1);

  state.columns = COLUMNS; // migration runs
  assert.equal(await tableHasPhotoProvenance(pool, 'ClinicPhotos', { forWrite: true }), true);
  assert.equal(await tableHasPhotoProvenance(pool), true);
  assert.equal(state.queries, 2);
});

test('a partial set of columns does not count', async () => {
  assert.equal(await tableHasPhotoProvenance(fakePool({ queries: 0, columns: ['Source'] })), false);
});

test('a failed check throws on writes and reads as "no"', async () => {
  const pool = fakePool({ queries: 0, columns: [], fail: true });
  await assert.rejects(tableHasPhotoProvenance(pool, 'ClinicPhotos', { forWrite: true }), /db down/);
  assert.equal(await tableHasPhotoProvenance(pool), false);
});

test('writes add nothing before the migration', () => {
  const request = fakeRequest();
  assert.deepEqual(provenanceSql(request, false, googleProvenance(null)), { columns: '', values: '', assignments: '' });
  assert.deepEqual(request.inputs, {});
});

test('a Google write records the fetched URL without the API key', () => {
  const request = fakeRequest();
  const fragments = provenanceSql(request, true, googleProvenance(
    'https://maps.googleapis.com/maps/api/place/photo?key=secret123&photoreference=abc'
  ));
  assert.equal(request.inputs.source, 'google');
  assert.equal(request.inputs.licenceBasis, 'google_live');
  assert.ok(!request.inputs.sourceUrl.includes('secret123'));
  for (const column of COLUMNS) assert.ok(fragments.columns.includes(column));
  assert.ok(fragments.values.includes('GETDATE()'));
});

test('restoring a row keeps its provenance; unmarked rows are classified', () => {
  const stored = provenanceOfRow({
    Source: 'site_og', LicenceBasis: 'implied_og', SourceURL: 'https://spa.example/hero.jpg',
    FetchedAt: null, PhotoReference: 'x'
  });
  assert.equal(stored.source, 'site_og');
  assert.equal(stored.sourceUrl, 'https://spa.example/hero.jpg');
  assert.equal(stored.fetchedAt, null);

  assert.equal(provenanceOfRow({ PhotoReference: 'user-upload-1-0' }).licenceBasis, 'explicit_grant');
  assert.equal(provenanceOfRow({ PhotoReference: 'google-1-0' }).source, 'google');
});

test('the best rung wins once Source exists; admin order only before that', () => {
  assert.deepEqual(SOURCE_RUNGS, ['owner', 'site_og', 'site_logo', 'mapillary', 'stock', 'google']);
  assert.doesNotMatch(primaryPhotoSubquery(false), /Source/);
  assert.match(primaryPhotoSubquery(true), /CASE Source WHEN 'owner' THEN 0 .*WHEN 'google' THEN 5 .*IsPrimary DESC/);
  assert.equal(CLINICS_SQL, clinicsSql(false));
  assert.match(clinicsSql(true), /CASE Source/);
});

test('the resolver builds the proxy URL for a Google row and null for nothing', () => {
  const url = resolveClinicPrimaryPhotoUrl(
    { PrimaryPhotoID: 7, PrimaryPhotoReference: 'A'.repeat(60) },
    { baseURL: 'https://api.test', size: 'medium' }
  );
  assert.equal(url, 'https://api.test/api/photos/proxy/7?size=medium');
  assert.equal(resolveClinicPrimaryPhotoUrl({}, { baseURL: 'https://api.test' }), null);
});

test('no file picks a primary photo with its own ordering', () => {
  const root = path.join(__dirname, '..');
  for (const file of ['app.js', 'services/indexableClinics.js', 'clinic-management/services/clinicCreationService.js', 'scripts/backfillGooglePlacesPhoto.js']) {
    assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'), /ORDER BY IsPrimary/, file);
  }
});

test('a clinic photo submitted as a URL records it as SourceURL', async () => {
  const { sql } = require('../db');
  const creation = require('../clinic-management/services/clinicCreationService');
  const inserts = [];
  function request() {
    const inputs = {};
    return {
      input(name, _type, value) { inputs[name] = value; return this; },
      async query(q) {
        if (/INFORMATION_SCHEMA/.test(q)) return { recordset: COLUMNS.map((COLUMN_NAME) => ({ COLUMN_NAME })) };
        if (/INSERT INTO ClinicPhotos/.test(q)) inserts.push(inputs);
        return { recordset: [] };
      }
    };
  }
  const RealRequest = sql.Request;
  sql.Request = function FakeRequest() { return request(); };
  try {
    await creation.handlePhotos(1, {
      photos: [
        { source: 'user', photoUrl: 'https://spa.example/front.jpg' },
        { source: 'user', photoUrl: 'data:image/png;base64,AAAA' }
      ]
    }, 'user', { request });
  } finally {
    sql.Request = RealRequest;
  }

  assert.deepEqual(inserts.map((i) => [i.source, i.sourceUrl]), [
    ['owner', 'https://spa.example/front.jpg'],
    ['owner', null]
  ]);
});

test('the migration only adds and fills', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', 'migrations', 'addPhotoProvenance.sql'), 'utf8')
    .replace(/--.*$/gm, '');
  assert.doesNotMatch(text, /\b(DROP|DELETE|TRUNCATE|ALTER\s+COLUMN)\b(?!ClinicPhotos)/i);
  for (const match of text.matchAll(/\bSET\s+(\w+)\s*=/g)) {
    assert.ok(['Source', 'SourceURL', 'FetchedAt'].includes(match[1]), `unexpected UPDATE of ${match[1]}`);
  }
});
