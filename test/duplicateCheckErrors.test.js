/**
 * A duplicate check that could not run must never look like "no match".
 * It used to: a database error during the check let a second copy of a clinic go live.
 * No database and no network: every query is answered here.
 */
process.env.DISABLE_SCHEDULED_JOBS = 'true';
process.env.GOOGLE_PLACES_API_KEY = 'test-fake-key-not-real';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { db, sql } = require('../db');
const duplicates = require('../clinic-management/services/duplicateDetectionService');
const submissions = require('../clinic-management/services/submissionService');
const creation = require('../clinic-management/services/clinicCreationService');
const draftService = require('../clinic-management/services/draftService');

const CLINIC = {
  clinicName: 'Glow Spa', address: '1 Elm St', city: 'Atlanta', state: 'GA', phone: '404-555-0100',
  website: 'https://glow.example', placeID: 'place-1', category: 'Medspa / Aesthetics'
};
const ROW = {
  ClinicID: 7, ClinicName: 'Other Name', Address: '900 Far Rd', Phone: '999', Website: 'https://www.glow.example/',
  PlaceID: 'place-other', LocationID: null
};

let fails; // (query) => true when this query should fail
let clinics;
let inserted;
let events;

async function answer(text, p) {
  const q = text.replace(/\s+/g, ' ').trim();
  if (/FROM Clinics/.test(q) && fails(q)) throw new Error('Timeout: Request failed to complete in 15000ms');
  if (q.startsWith('INSERT INTO ClinicDrafts')) {
    inserted.push(p);
    return { recordset: [{ DraftID: 1 }] };
  }
  if (q.startsWith('INSERT')) events.push(q);
  if (q.includes('WHERE PlaceID = @placeID')) return { recordset: clinics.filter((c) => c.PlaceID === p.placeID) };
  if (q.includes('PricedProcedures') || q.includes('LEFT JOIN Locations')) return { recordset: [] };
  if (/FROM Clinics/.test(q)) return { recordset: clinics };
  return { recordset: [] };
}

class FakeRequest {
  constructor() { this.p = {}; }
  input(name, type, value) { this.p[name] = value; return this; }
  query(text) { return answer(text, this.p); }
}
class FakeTransaction {
  async begin() { events.push('begin'); }
  async commit() { events.push('commit'); }
  async rollback() { events.push('rollback'); }
}

const original = { getConnection: db.getConnection, Request: sql.Request, Transaction: sql.Transaction, error: console.error };
before(() => {
  db.getConnection = async () => ({ request: () => new FakeRequest() });
  sql.Request = FakeRequest;
  sql.Transaction = FakeTransaction;
  console.error = () => {};
});
after(() => {
  db.getConnection = original.getConnection;
  sql.Request = original.Request;
  sql.Transaction = original.Transaction;
  console.error = original.error;
});
beforeEach(() => {
  fails = () => false;
  clinics = [];
  inserted = [];
  events = [];
  duplicates._addressRowsCache = null;
});

const submit = () => submissions.processSubmission({
  flow: 'new_clinic',
  submitterKey: 'tester',
  clinic: CLINIC,
  providers: [],
  procedures: [{ procedureName: 'Botox', category: 'Injectables', priceMin: 12, priceMax: 12, priceUnit: '/unit' }],
  photos: []
});

test('a clean check is complete', async () => {
  const r = await duplicates.checkDuplicates(CLINIC);
  assert.deepEqual([r.hasDuplicates, r.incomplete, r.failedChecks], [false, false, []]);
});

test('when the database fails, every check is reported as failed', async () => {
  fails = () => true;
  const r = await duplicates.checkDuplicates(CLINIC);
  assert.equal(r.incomplete, true);
  assert.deepEqual(r.failedChecks, ['placeID', 'nameAddress', 'phone', 'website', 'nameLocation', 'sameAddress']);
});

test('one failed check does not hide what the others found', async () => {
  clinics = [ROW];
  fails = (q) => q.includes('WHERE Phone IS NOT NULL');
  const r = await duplicates.checkDuplicates(CLINIC);
  assert.deepEqual(r.failedChecks, ['phone']);
  assert.deepEqual(r.matches.map((m) => m.clinicId), [7]);
});

test('a phone number stored as a number can be compared', async () => {
  clinics = [{ ...ROW, Phone: '4045550100' }];
  const r = await duplicates.checkDuplicates({ phone: 4045550100 });
  assert.equal(r.incomplete, false);
  assert.equal(r.matches[0].clinicId, 7);
});

test('a submission whose check failed is saved, warned about and marked for a person', async () => {
  fails = (q) => q.includes('WHERE Website IS NOT NULL');
  const r = await submit();
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal(r.duplicateWarning.existingClinic, null);
  assert.match(r.duplicateWarning.message, /couldn't check/);
  assert.match(inserted[0].notes, /^Potential duplicate not ruled out/);
  assert.equal(inserted[0].duplicateClinicID, null);
  assert.ok(events.includes('commit'));
});

test('a submission whose PlaceID check failed is marked too', async () => {
  fails = (q) => q.includes('WHERE PlaceID = @placeID');
  const r = await submit();
  assert.equal(r.success, true, JSON.stringify(r));
  assert.ok(r.duplicateWarning);
});

test('normal submissions are unchanged', async () => {
  const fresh = await submit();
  assert.equal(fresh.duplicateWarning, null);
  assert.equal(inserted[0].notes, null);

  clinics = [ROW];
  const match = await submit();
  assert.equal(match.duplicateWarning.existingClinic.id, 7);
  assert.match(inserted[1].notes, /^Potential duplicate detected: /);
});

test('approving stops, and creates nothing, when the PlaceID check fails', async (t) => {
  t.mock.method(draftService, 'getDraftById', async () => ({ draftId: 1, placeId: 'place-1', duplicateClinicId: null, clinicName: 'Glow Spa' }));
  t.mock.method(draftService, 'validateForApproval', async () => ({ isValid: true, errors: [] }));
  t.mock.method(draftService, 'lockOpenDraft', async () => {});
  fails = (q) => q.includes('WHERE PlaceID = @placeID');
  await assert.rejects(creation.createClinicFromDraft(1, { reviewedBy: 'x', ratingSource: 'manual' }), /Timeout/);
  assert.deepEqual(events, ['begin', 'rollback']);
});
