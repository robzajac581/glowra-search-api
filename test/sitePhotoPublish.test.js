/**
 * GLO-158: publish a clinic with its own website photo, serve it ourselves,
 * and take it down for good. Runs the real routes against an in-memory stand-in
 * for the database. No database, no Google, no network.
 */
process.env.DISABLE_SCHEDULED_JOBS = 'true';
process.env.GOOGLE_PLACES_API_KEY = 'test-fake-key-not-real';
process.env.JWT_SECRET = 'site-photo-test-secret-' + 'x'.repeat(32);

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const axios = require('axios');
const jwt = require('jsonwebtoken');

const { db, sql } = require('../db');
const { photoBudget } = require('../utils/googlePhotoBudget');
const { COLUMNS, _resetPhotoProvenanceCache } = require('../utils/photoProvenance');
const { hidePhoto, unhidePhoto } = require('../utils/hiddenPhotos');
const sitePhoto = require('../utils/sitePhoto');
const { resolvePrimaryPhotoUrl, isGooglePhotoReference } = require('../utils/photoUrl');

express.application.listen = function noopListen() { return { close() {} }; };
photoBudget.hydrate = async () => 0;

const PAGE = 'https://www.spa.example/';
const IMAGE_URL = 'https://cdn.example/hero.jpg?w=800';
const jpeg = (text) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(text.padEnd(40, '.'))]);
const dataUrl = (body, type = 'jpeg') => `data:image/${type};base64,${body.toString('base64')}`;

let store;
let statements;
let outsideCalls;

/** Answers the statements these flows send, on plain arrays. */
function run(text, p) {
  const q = text.replace(/\s+/g, ' ').trim();
  statements.push({ q, p });
  const rows = (recordset) => ({ recordset, rowsAffected: [recordset.length] });

  if (q.includes('SitePhotosReady')) return rows([{ SitePhotosReady: store.migrated ? 1 : 0 }]);
  if (q.includes('provenanceTable')) return rows(COLUMNS.map((COLUMN_NAME) => ({ COLUMN_NAME })));
  if (q.includes('INFORMATION_SCHEMA')) return rows([]);

  // Drafts
  if (q.startsWith('SELECT Status FROM ClinicDrafts')) return rows(store.drafts.filter((d) => d.DraftID === (p.draftId ?? p.draftID)));
  if (q.startsWith('INSERT INTO ClinicDrafts')) {
    const DraftID = store.drafts.length + 1;
    store.drafts.push({ DraftID, Status: 'pending_review', ClinicName: p.clinicName, Category: 'Medical', PlaceID: p.placeID, DuplicateClinicID: p.duplicateClinicID, SubmittedAt: new Date() });
    return rows([{ DraftID }]);
  }
  if (/^SELECT DraftID, RequestID.* WHERE DraftID = @draftID/.test(q)) return rows(store.drafts.filter((d) => d.DraftID === p.draftID));
  if (q.startsWith('UPDATE ClinicDrafts') && p.status) {
    store.drafts.find((d) => d.DraftID === p.draftID).Status = p.status;
    return rows([]);
  }
  if (q.includes('FROM DraftPhotos dp')) {
    return rows(store.draftPhotos.filter((d) => d.DraftID === p.draftID).map((d) => {
      const image = q.includes('ClinicPhotoImages') && store.images.get(d.ImageHash);
      return { ...d, ...(image ? { ImageData: image.ImageData, ContentType: image.ContentType } : {}) };
    }));
  }
  if (q.startsWith('INSERT INTO DraftPhotos')) {
    const site = q.includes("'site_og'");
    store.draftPhotos.push(site
      ? {
        DraftPhotoID: store.nextId++, DraftID: p.draftId, PhotoType: 'clinic', Source: 'site_og', SourceURL: p.sourceUrl,
        SourcePageURL: p.pageUrl, FetchedAt: p.fetchedAt, SourceETag: p.sourceETag, SourceLastModified: p.sourceLastModified,
        Width: p.width, Height: p.height, ImageHash: p.imageHash
      }
      : { DraftPhotoID: store.nextId++, DraftID: p.draftID, PhotoType: p.photoType, PhotoURL: p.photoURL, Source: p.source });
    return rows([]);
  }
  if (q.startsWith('DELETE FROM DraftPhotos WHERE DraftID')) {
    const draftId = p.draftId ?? p.draftID;
    store.draftPhotos = store.draftPhotos.filter((d) => d.DraftID !== draftId
      || (q.includes('ImageHash IS NOT NULL') && !d.ImageHash) || (q.includes('ImageHash IS NULL') && d.ImageHash));
    return rows([]);
  }

  // Images and blocks
  if (q.startsWith('INSERT INTO ClinicPhotoImages')) {
    if (!store.images.has(p.imageHash)) store.images.set(p.imageHash, { ImageData: p.imageData, ContentType: p.contentType });
    return rows([]);
  }
  if (q.startsWith('SELECT ImageData')) return rows([store.images.get(p.imageHash)].filter(Boolean));
  if (q.startsWith('DELETE FROM ClinicPhotoImages')) { store.images.delete(p.imageHash); return rows([]); }
  if (q.startsWith('INSERT INTO ClinicPhotoBlocks')) { store.blocks.push({ BlockID: store.nextId++, ...p }); return rows([]); }
  if (q.includes('FROM ClinicPhotoBlocks')) {
    return rows(store.blocks.filter((b) => ['imageHash', 'urlKey', 'siteHost'].some((k) => b[k] && b[k] === p[k])));
  }

  // Takedown sweep
  const sweep = q.match(/AS RowID.* FROM (\w+) WHERE/);
  if (sweep) {
    if (sweep[1] === 'DraftPhotos') {
      return rows(store.draftPhotos.filter((d) => d.ImageHash).map((d) => ({ ...d, RowID: d.DraftPhotoID, PageURL: d.SourcePageURL })));
    }
    const from = sweep[1] === 'ClinicPhotos' ? store.photos : store.deletedPhotos;
    return rows(from.filter((r) => sitePhoto.siteImageHash(r.PhotoReference)).map((r) => ({ ...r, RowID: r.PhotoID, PageURL: r.AttributionURL })));
  }
  const removal = q.match(/^DELETE FROM (\w+) WHERE \w+ = @rowId/);
  if (removal) {
    if (removal[1] === 'DraftPhotos') store.draftPhotos = store.draftPhotos.filter((d) => d.DraftPhotoID !== p.rowId);
    if (removal[1] === 'ClinicPhotos') store.photos = store.photos.filter((r) => r.PhotoID !== p.rowId);
    if (removal[1] === 'DeletedClinicPhotos') store.deletedPhotos = store.deletedPhotos.filter((r) => r.PhotoID !== p.rowId);
    return rows([]);
  }

  // Live clinic photos
  const kind = (r) => (/^user-upload/.test(r.PhotoReference) ? 'user' : /^site-image-/.test(r.PhotoReference) ? 'site' : 'google');
  if (q.startsWith('INSERT INTO ClinicPhotos')) {
    store.photos.push({
      PhotoID: store.nextId++, ClinicID: p.clinicId, PhotoReference: p.photoReference, PhotoURL: p.photoURL ?? '',
      Width: p.width, Height: p.height, AttributionText: p.attributionText, AttributionURL: p.attributionURL,
      Source: p.source, LicenceBasis: p.licenceBasis, SourceURL: p.sourceUrl, FetchedAt: p.fetchedAt,
      SourceETag: p.sourceETag, SourceLastModified: p.sourceLastModified,
      IsPrimary: Boolean(p.isPrimary), DisplayOrder: p.displayOrder, LastUpdated: new Date()
    });
    return rows([]);
  }
  // Best first, as primaryPhotoOrderSql sorts them.
  const ranked = (clinicId) => store.photos.filter((r) => r.ClinicID === Number(clinicId)).sort((a, b) => (
    ['user', 'site', 'google'].indexOf(kind(a)) - ['user', 'site', 'google'].indexOf(kind(b))
    || b.IsPrimary - a.IsPrimary || a.DisplayOrder - b.DisplayOrder || a.PhotoID - b.PhotoID
  ));
  if (q.startsWith('SELECT COUNT(*) AS Photos, MAX(DisplayOrder)')) {
    const own = ranked(p.clinicId);
    if (!own.length) return rows([{ Photos: 0, LastOrder: null, HasPrimary: null }]);
    return rows([{
      Photos: own.length, LastOrder: Math.max(...own.map((r) => r.DisplayOrder)), HasPrimary: own.some((r) => r.IsPrimary) ? 1 : 0
    }]);
  }
  if (q.startsWith('UPDATE ClinicPhotos SET IsPrimary = 1 WHERE PhotoID = ( SELECT TOP 1')) {
    const [best] = ranked(p.clinicId);
    store.photos = store.photos.map((r) => (r === best ? { ...r, IsPrimary: true } : r));
    return rows([]);
  }
  if (q.startsWith('DELETE FROM ClinicPhotos WHERE ClinicID')) {
    // Evaluate the real condition, translated to JavaScript.
    const condition = q.slice(q.indexOf('AND (') + 4)
      .replaceAll("PhotoReference LIKE 'user-upload%'", "kind === 'user'")
      .replaceAll("PhotoReference LIKE 'site-image-%'", "kind === 'site'")
      .replace(/PhotoID NOT IN \(([\d, ]+)\)/g, '![$1].includes(id)')
      .replaceAll('LastUpdated <= (SELECT SubmittedAt FROM ClinicDrafts WHERE DraftID = @draftId)', 'seen')
      .replaceAll('1 = 1', 'true')
      .replaceAll(' AND ', ' && ').replaceAll(' OR ', ' || ').replaceAll('NOT ', '!');
    const goes = new Function('kind', 'id', 'seen', `return ${condition};`);
    const submittedAt = store.drafts.find((d) => d.DraftID === p.draftId).SubmittedAt;
    // As in SQL, a comparison with NULL is not true.
    const seen = (r) => Boolean(r.LastUpdated && submittedAt && r.LastUpdated <= submittedAt);
    store.photos = store.photos.filter((r) => r.ClinicID !== p.clinicId || !goes(kind(r), r.PhotoID, seen(r)));
    return rows([]);
  }
  if (q.startsWith('SELECT PlaceID FROM Clinics')) return rows([{ PlaceID: store.placeId }]);
  if (q.startsWith('UPDATE Clinics') && p.placeID) { store.placeId = p.placeID; return rows([]); }
  if (q.includes('WHERE PhotoID = @photoId')) return rows(store.photos.filter((r) => r.PhotoID === p.photoId));
  if (q.includes('PrimaryPhotoReference')) {
    return rows(store.photos.slice(0, 1).map((r) => ({ ClinicID: r.ClinicID, PrimaryPhotoID: r.PhotoID, PrimaryPhotoReference: r.PhotoReference, PrimaryPhotoURL: r.PhotoURL })));
  }
  if (/FROM ClinicPhotos WHERE ClinicID = @clinicId/.test(q)) return rows(ranked(p.clinicId));

  if (q.startsWith('INSERT INTO GooglePlacesData')) { store.places.push(p); return rows([]); }
  if (q.includes('AS NextID')) return rows([{ NextID: 77 }]);
  return rows([]);
}

/** `transaction` is the one the statement runs in, or undefined for the pool. */
function makeRequest(transaction) {
  const inputs = {};
  return {
    input(name, _type, value) { inputs[name] = value; return this; },
    async query(text) {
      if (/FROM ClinicDrafts WITH \(UPDLOCK/.test(text)) await transaction.lock();
      if (/UPDATE ClinicDrafts/.test(text) && lockHolder && lockHolder !== transaction) {
        throw new Error('self-deadlock: another connection updates the locked draft');
      }
      if (store.failOn?.test(text)) throw new Error('database error');
      return run(text, inputs);
    }
  };
}

// Stands in for the lock on a draft row, held until its transaction ends.
let lockHolder = null;
let lockFree = Promise.resolve();

/** A transaction that holds the draft lock and undoes its writes on rollback. */
function makeTransaction() {
  let before = null;
  let release = null;
  const end = () => { lockHolder = null; release?.(); };
  const transaction = {
    begin: async () => {},
    async lock() {
      const wait = lockFree;
      lockFree = new Promise((resolve) => { release = resolve; });
      await wait;
      lockHolder = transaction;
      before = { photos: [...store.photos], places: [...store.places], drafts: store.drafts.map((d) => ({ ...d })) };
    },
    commit: async () => end(),
    rollback: async () => { Object.assign(store, before); end(); },
    request: () => makeRequest(transaction)
  };
  return transaction;
}

const real = { Request: sql.Request, Transaction: sql.Transaction, getConnection: db.getConnection, get: axios.get, post: axios.post };
let server;
let base;
const adminToken = jwt.sign({ adminUserId: 1, email: 'admin@example.com', role: 'admin' }, process.env.JWT_SECRET);

before(async () => {
  sql.Request = function FakeRequest(transaction) { return makeRequest(transaction); };
  sql.Transaction = function FakeTransaction() { return makeTransaction(); };
  db.getConnection = async () => ({ request: () => makeRequest() });
  axios.get = axios.post = async (url) => {
    outsideCalls.push(url);
    if (store.remote) return store.remote;
    throw new Error('no network in tests');
  };
  const app = require('../app');
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  Object.assign(sql, { Request: real.Request, Transaction: real.Transaction });
  Object.assign(axios, { get: real.get, post: real.post });
  db.getConnection = real.getConnection;
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  store = {
    migrated: true, nextId: Math.floor(Math.random() * 1e6) + 5e6,
    drafts: [], draftPhotos: [], images: new Map(), blocks: [], photos: [], deletedPhotos: [], places: []
  };
  statements = [];
  outsideCalls = [];
  sitePhoto._resetSitePhotosReady();
  _resetPhotoProvenanceCache();
});

async function call(method, url, body, token = adminToken) {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body && JSON.stringify(body)
  });
  return { status: res.status, headers: res.headers, json: await res.json() };
}

const ADMIN = '/api/clinic-management/admin';
const photoBody = (over = {}) => ({
  photoData: dataUrl(jpeg('hero')), sourceUrl: IMAGE_URL, pageUrl: PAGE, fetchedAt: '2026-12-20T10:00:00.000Z',
  etag: '"abc"', lastModified: 'Sat, 19 Dec 2026 10:00:00 GMT', width: 800, height: 533, ...over
});
const submission = (photos, over = {}) => ({
  flow: 'new_clinic',
  clinic: { clinicName: 'Test Spa', address: '1 Main St', city: 'Miami', state: 'Florida', category: 'Medical', website: PAGE },
  photos,
  ...over
});

function addDraft(over = {}) {
  const DraftID = store.drafts.length + 1;
  store.drafts.push({ DraftID, Status: 'pending_review', ClinicName: 'Test Spa', City: 'Miami', State: 'FL', Category: 'Medical', PlaceID: null, SubmittedAt: new Date(), ...over });
  return DraftID;
}
const attach = (draftId, over) => call('PUT', `${ADMIN}/drafts/${draftId}/site-photo`, photoBody(over));
const approve = (draftId, body = {}) => call('POST', `${ADMIN}/drafts/${draftId}/approve`, body);

async function publish(over) {
  const draftId = addDraft();
  assert.equal((await attach(draftId, over)).status, 200);
  assert.equal((await approve(draftId)).status, 200);
  return store.photos.at(-1);
}

test('a draft with a website photo and no PlaceID is published with no outside calls', async () => {
  // The admin page sends photoSource 'google' for this draft today; it must not matter.
  for (const photoSource of ['user', 'google', 'both']) {
    const draftId = addDraft();
    assert.equal((await attach(draftId)).status, 200);
    assert.equal((await approve(draftId, { photoSource, ratingSource: 'google' })).status, 200, photoSource);

    const [row, ...rest] = store.photos;
    assert.equal(rest.length, 0);
    assert.equal(row.Source, 'site_og');
    assert.equal(row.LicenceBasis, 'implied_og');
    assert.equal(row.SourceURL, IMAGE_URL);
    assert.equal(row.FetchedAt.toISOString(), '2026-12-20T10:00:00.000Z');
    assert.equal(row.SourceETag, '"abc"');
    assert.equal(row.SourceLastModified, 'Sat, 19 Dec 2026 10:00:00 GMT');
    assert.equal(row.PhotoURL, '', 'nothing to hot-link');
    assert.equal(store.places.at(-1).placeID, '', 'GooglePlacesData.PlaceID is NOT NULL');
    store.photos = [];
  }
  assert.deepEqual(outsideCalls, []);
});

test('the photo is served from our database, with a credit', async () => {
  const row = await publish();

  for (const url of [`/api/photos/proxy/${row.PhotoID}?size=thumbnail`, `/api/photos/clinic/${row.ClinicID}`]) {
    const res = await fetch(base + url);
    assert.equal(res.status, 200, url);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), jpeg('hero'));
    // Not fetch(): it adds Cache-Control: no-cache, which rules out a 304.
    const again = await new Promise((resolve, reject) => {
      http.get(base + url, { headers: { 'If-None-Match': res.headers.get('etag') } }, (r) => resolve(r.resume())).on('error', reject);
    });
    assert.equal(again.statusCode, 304);
  }

  const { json } = await call('GET', `/api/clinics/${row.ClinicID}/photos`, undefined, null);
  assert.equal(json.photos[0].attribution, 'Photo from spa.example');
  assert.equal(json.photos[0].attributionUrl, PAGE);
  assert.match(json.photos[0].url, /\/api\/photos\/proxy\/\d+\?size=large$/);
  assert.equal(
    resolvePrimaryPhotoUrl({ baseURL: 'https://api.test', photoId: 9, photoReference: row.PhotoReference, photoUrl: '' }),
    'https://api.test/api/photos/proxy/9?size=medium'
  );
  assert.equal(isGooglePhotoReference(row.PhotoReference), false, 'never billed as a Google photo');
  assert.deepEqual(outsideCalls, []);
});

test('the public route can only submit photos as the owner', async () => {
  const claims = ['site_og', 'google', 'site_logo', 'stock', 'mapillary', 'existing', 'SITE_OG'];
  const photos = [...claims, 'user', 'owner', undefined].map((source, i) => ({
    photoUrl: `https://x.example/${i}.jpg`, source, imageHash: 'a'.repeat(64), sourceUrl: IMAGE_URL, licenceBasis: 'implied_og'
  }));
  const ownerToken = jwt.sign({ role: 'clinic_owner' }, process.env.JWT_SECRET);
  for (const token of [null, 'not-a-token', ownerToken]) {
    store.draftPhotos = [];
    const res = await call('POST', '/api/clinic-management/submissions', submission(photos), token);
    assert.equal(res.status, 201);
    assert.deepEqual(store.draftPhotos.map((d) => d.Source), ['user', 'user', 'user']);
  }
  store.photos = [];
  await approve(1);
  assert.deepEqual([...new Set(store.photos.map((r) => `${r.Source}/${r.LicenceBasis}`))], []);
  await approve(store.drafts.length);
  assert.deepEqual([...new Set(store.photos.map((r) => `${r.Source}/${r.LicenceBasis}`))], ['owner/explicit_grant']);
});

test('a signed-in admin may submit Google photos, but still not a website photo', async () => {
  const photos = ['google', 'site_og'].map((source) => ({ photoUrl: 'https://x.example/1.jpg', source }));
  await call('POST', '/api/clinic-management/submissions', submission(photos));
  assert.deepEqual(store.draftPhotos.map((d) => d.Source), ['google']);
});

test('attaching needs an admin, a real image and its source', async () => {
  const draftId = addDraft();
  assert.equal((await call('PUT', `${ADMIN}/drafts/${draftId}/site-photo`, photoBody(), null)).status, 401);

  const bad = [
    { photoData: dataUrl(Buffer.from('<html><script>alert(1)</script></html>')) },
    { photoData: 'data:image/svg+xml;base64,PHN2Zz4=' },
    { photoData: 'data:text/html;base64,PHN2Zz4=' },
    { photoData: undefined },
    { photoData: dataUrl(Buffer.concat([jpeg('big'), Buffer.alloc(600 * 1024)])) },
    { sourceUrl: undefined }, { sourceUrl: 'javascript:alert(1)' }, { sourceUrl: 'https://user:pw@x.example/a.jpg' },
    { pageUrl: 'ftp://spa.example' }, { pageUrl: `https://spa.example/${'a'.repeat(1000)}` },
    { fetchedAt: undefined }, { fetchedAt: 'yesterday' }, { fetchedAt: '2999-01-01' },
    { etag: 'x'.repeat(501) }, { width: '800' }
  ];
  for (const over of bad) {
    const res = await attach(draftId, over);
    assert.equal(res.status, 400, JSON.stringify(over).slice(0, 80));
    assert.equal(res.json.code, 'invalid_photo');
  }
  assert.equal(store.images.size, 0);

  assert.equal((await attach(999)).status, 404);
  assert.equal((await attach(addDraft({ Status: 'approved' }))).json.code, 'draft_closed');
});

test('the stored type is read from the bytes, not the label', async () => {
  const draftId = addDraft();
  assert.equal((await attach(draftId, { photoData: dataUrl(jpeg('x'), 'png') })).status, 200);
  assert.equal([...store.images.values()][0].ContentType, 'image/jpeg');
});

test('attaching twice replaces the photo; a draft edit keeps, drops, but cannot forge it', async () => {
  const draftId = addDraft();
  await attach(draftId);
  await attach(draftId, { photoData: dataUrl(jpeg('second')) });
  assert.equal(store.draftPhotos.length, 1);

  const draft = (await call('GET', `${ADMIN}/drafts/${draftId}`)).json;
  const shown = (draft.draft || draft).photos[0];
  assert.equal(shown.photoData, dataUrl(jpeg('second')));
  assert.equal(draft.defaults?.photoSource ?? draft.defaultPhotoSource ?? 'user', 'user');

  const edit = (photos) => call('PUT', `${ADMIN}/drafts/${draftId}`, { photos });
  await edit([{ ...shown, sourceURL: 'https://forged.example/x.jpg' }, { source: 'user', photoUrl: 'https://x.example/u.jpg' }]);
  assert.deepEqual(store.draftPhotos.map((d) => d.Source).sort(), ['site_og', 'user']);
  assert.equal(store.draftPhotos.find((d) => d.ImageHash).SourceURL, IMAGE_URL);

  await edit([]);
  assert.equal(store.draftPhotos.length, 0);
  await edit([{ source: 'site_og', photoUrl: 'https://forged.example/x.jpg', imageHash: 'a'.repeat(64) }]);
  assert.equal(store.draftPhotos.length, 0);
});

test('a takedown removes every copy and keeps the photo from coming back', async () => {
  const row = await publish();
  const otherDraft = addDraft();
  await attach(otherDraft);
  store.deletedPhotos.push({ ...row, PhotoID: 1 });
  const unrelated = await publish({ photoData: dataUrl(jpeg('other')), sourceUrl: 'https://b.example/b.jpg', pageUrl: 'https://b.example/' });

  const body = { photoId: row.PhotoID, reason: 'Photographer complaint', requestedBy: 'p@example.com' };
  assert.equal((await call('POST', `${ADMIN}/photo-takedowns`, body, null)).status, 401);
  assert.equal((await call('POST', `${ADMIN}/photo-takedowns`, { photoId: row.PhotoID })).status, 400);

  const res = await call('POST', `${ADMIN}/photo-takedowns`, body);
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.removed, { live: 1, deletedClinics: 1, drafts: 2 });
  assert.equal((await fetch(`${base}/api/photos/proxy/${row.PhotoID}`)).status, 404);
  assert.deepEqual(store.photos.map((r) => r.PhotoID), [unrelated.PhotoID]);
  assert.equal(store.images.size, 1);
  assert.equal(store.blocks[0].reason, 'Photographer complaint');
  assert.equal(store.blocks[0].requestedBy, 'p@example.com');
  assert.equal(store.blocks[0].blockedBy, 'admin@example.com');

  const draftId = addDraft();
  const sameFile = await attach(draftId, { sourceUrl: 'https://elsewhere.example/copy.jpg' });
  const sameAddress = await attach(draftId, { photoData: dataUrl(jpeg('recompressed')), sourceUrl: IMAGE_URL.replace('https', 'http') });
  for (const blocked of [sameFile, sameAddress]) {
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.code, 'photo_blocked');
  }
  assert.equal((await attach(draftId, { photoData: dataUrl(jpeg('new')), sourceUrl: 'https://cdn.example/new.jpg' })).status, 200);
});

test('blockSite covers every later photo from that website', async () => {
  const row = await publish();
  const res = await call('POST', `${ADMIN}/photo-takedowns`, { photoId: row.PhotoID, blockSite: true, reason: 'Owner asked' });
  assert.equal(res.json.blockedSite, 'spa.example');
  const later = await attach(addDraft(), { photoData: dataUrl(jpeg('new')), sourceUrl: 'https://cdn.example/new.jpg', pageUrl: 'https://spa.example/home' });
  assert.equal(later.json.code, 'photo_blocked');
});

test('blockSite never takes other businesses down with it', async () => {
  const takeDown = (body) => call('POST', `${ADMIN}/photo-takedowns`, { reason: 'Complaint', blockSite: true, ...body });
  const photoOn = (name, pageUrl) => publish({ photoData: dataUrl(jpeg(name)), sourceUrl: `https://cdn.example/${name}.jpg`, pageUrl });

  for (const [i, page] of ['https://www.vagaro.com/spa-one', 'https://book.squareup.com/x', 'https://spa.wixsite.com/home'].entries()) {
    const row = await photoOn(`shared${i}`, page);
    const res = await takeDown({ photoId: row.PhotoID });
    assert.equal(res.status, 409, page);
    assert.equal(res.json.code, 'shared_site');
  }
  assert.equal(store.photos.length, 3);
  assert.equal(store.blocks.length, 0);

  // Any other host with photos on another clinic needs a second, explicit yes.
  const first = await photoOn('one', 'https://unlisted-booking.example/one');
  const second = await photoOn('two', 'https://unlisted-booking.example/two');
  second.ClinicID = 78;
  const refused = await takeDown({ photoId: first.PhotoID });
  assert.equal(refused.json.code, 'site_has_other_photos');
  assert.equal(store.photos.length, 5);
  const meant = await takeDown({ photoId: first.PhotoID, includeOtherClinics: true });
  assert.deepEqual(meant.json.clinicIds, [first.ClinicID, 78]);
  assert.equal(store.photos.length, 3);
});

test('a photo that is not live can be blocked by its address', async () => {
  const res = await call('POST', `${ADMIN}/photo-takedowns`, { sourceUrl: IMAGE_URL, reason: 'Complaint' });
  assert.equal(res.status, 200);
  assert.equal((await attach(addDraft())).json.code, 'photo_blocked');
});

test('a block made after attaching still stops approval', async () => {
  const draftId = addDraft();
  await attach(draftId);
  store.blocks.push({ BlockID: 5, siteHost: 'spa.example' });
  const res = await approve(draftId);
  assert.equal(res.status, 409);
  assert.equal(res.json.code, 'photo_blocked');
  assert.equal(store.photos.length, 0);
});

// An existing clinic (5) with PlaceID "place-a" and one photo of each kind.
const LONG_AGO = new Date('2026-11-01T00:00:00Z');
const row5 = (PhotoID, PhotoReference, PhotoURL) => ({
  PhotoID, ClinicID: 5, PhotoReference, PhotoURL, IsPrimary: PhotoID === 1, DisplayOrder: PhotoID - 1, LastUpdated: LONG_AGO
});
const site = row5(1, sitePhoto.siteImageReference('b'.repeat(64)), '');
const google = row5(2, 'A'.repeat(60), 'x');
const upload = row5(3, 'user-upload-1-0', 'https://x.example/u.jpg');
const userPhoto = { Source: 'user', PhotoURL: 'https://x.example/new.jpg' };
const googlePhoto = { Source: 'google', PhotoURL: 'https://maps.googleapis.com/maps/api/place/photo?photoreference=abc' };

/** Approve an edit of clinic 5 and return which of its photos survived. */
async function approveEdit(existing, photoSource, { photos = [], placeId = 'place-a', attachSite = false } = {}) {
  store.photos = existing.map((r, i) => ({ ...r, IsPrimary: i === 0, DisplayOrder: i }));
  store.placeId = 'place-a';
  outsideCalls = [];
  const draftId = addDraft({ DuplicateClinicID: 5, PlaceID: placeId });
  photos.forEach((p) => store.draftPhotos.push({ DraftID: draftId, PhotoType: 'clinic', ...p }));
  if (attachSite) assert.equal((await attach(draftId)).status, 200);
  const res = await approve(draftId, { photoSource, ratingSource: 'manual' });
  assert.equal(res.status, 200);
  const live = store.photos.filter((r) => r.ClinicID === 5);
  assert.equal(live.filter((r) => r.IsPrimary).length, live.length ? 1 : 0, 'exactly one primary photo');
  assert.equal(new Set(live.map((r) => r.DisplayOrder)).size, live.length, 'no two photos share a place');
  return store.photos.map((r) => r.PhotoID).filter((id) => id < 10);
}

/** Load clinic 5 and save it unchanged, as the admin editor and the wizard do. */
async function saveAgain() {
  const { json } = await call('GET', '/api/clinics/5/photos', undefined, null);
  const asAdmin = json.photos.map((p) => ({ photoUrl: p.url, source: 'google', isPrimary: p.isPrimary || false }));
  const asWizard = asAdmin.map((p, i) => ({ ...p, isPrimary: p.isPrimary || i === 0 }));
  assert.equal(json.photos.filter((p) => p.isPrimary).length, 1);
  for (const photos of [asAdmin, asWizard]) {
    const body = submission(photos, { flow: 'add_to_existing', existingClinicId: 5, advanced: { placeID: 'place-a' } });
    const saved = await call('POST', '/api/clinic-management/submissions', body);
    assert.equal(saved.status, 201, JSON.stringify(saved.json));
    const was = store.photos;
    assert.equal((await approve(saved.json.draftId, { photoSource: 'google', ratingSource: 'manual' })).status, 200);
    assert.deepEqual(store.photos, was);
  }
}

test('approving an edit replaces only the kinds of photo it brings, and calls no one', async () => {
  const all = [site, google, upload];
  const cases = [
    ['google', {}, [1, 2, 3]],
    ['both', {}, [1, 2, 3]],
    ['user', {}, [1, 2, 3]],
    ['google', { photos: [googlePhoto] }, [1, 3]],
    ['both', { photos: [userPhoto] }, [1, 2]],
    ['user', { photos: [userPhoto] }, [1]],
    ['user', { attachSite: true }, [2, 3]]
  ];
  for (const [photoSource, options, kept] of cases) {
    const label = `${photoSource} ${JSON.stringify(options)}`;
    assert.deepEqual(await approveEdit(all, photoSource, options), kept, label);
    assert.deepEqual(outsideCalls, [], label);
  }
});

test('a clinic with only its own photo keeps it and costs no Google lookup', async () => {
  for (const own of [upload, site]) {
    for (const photoSource of ['google', 'both']) {
      assert.deepEqual(await approveEdit([own], photoSource), [own.PhotoID]);
      assert.deepEqual(outsideCalls, []);
    }
  }
  // A draft that brings the clinic's first own photo.
  await approveEdit([], 'both', { photos: [userPhoto] });
  await approveEdit([], 'google', { attachSite: true });
  assert.deepEqual(outsideCalls, []);

  // The same on a new clinic with a PlaceID.
  const draftId = addDraft({ PlaceID: 'place-new' });
  await attach(draftId);
  await approve(draftId, { photoSource: 'google', ratingSource: 'manual' });
  assert.deepEqual(outsideCalls, []);
});

test('a clinic with no photo at all is still looked up on Google when asked', async () => {
  await approveEdit([], 'google');
  assert.equal(outsideCalls.length, 1);
  // Uploads the reviewer chose not to publish don't count.
  await approveEdit([], 'google', { photos: [userPhoto] });
  assert.equal(outsideCalls.length, 1);
});

test("a changed PlaceID removes the old business's Google photos", async () => {
  const placeId = 'place-b';
  assert.deepEqual(await approveEdit([google, upload], 'google', { placeId }), [3]);
  assert.deepEqual(outsideCalls, [], 'it has its own photo');
  assert.deepEqual(await approveEdit([google], 'both', { placeId, photos: [userPhoto] }), []);
  assert.deepEqual(await approveEdit([google], 'user', { placeId, attachSite: true }), []);
  assert.deepEqual(await approveEdit([google], 'google', { placeId }), []);
  assert.equal(outsideCalls.length, 1, 'nothing left to show, so the new place is looked up');
  assert.deepEqual(await approveEdit([google], 'google', { placeId: null }), [2], 'no PlaceID in the draft is no change');
  assert.deepEqual(await approveEdit([google], 'user', { placeId, photos: liveLinks(2) }), [2], 'never down to no photo');
});

test('an admin edit that only sends back live photos leaves them alone', async () => {
  const echo = (id, source) => ({ photoUrl: `https://glowra-search-api.onrender.com/api/photos/proxy/${id}?size=large`, source });
  const photos = [echo(1, 'google'), echo(2, 'google'), echo(3, 'user'), { ...echo(3), photoURL: '/api/photos/clinic/5' }];
  const logo = { photoUrl: 'https://x.example/logo.png', source: 'existing' };
  for (const [token, extra] of [[adminToken, { photoUrl: googlePhoto.PhotoURL, source: 'google' }], [null, { photoUrl: 'https://x.example/n.jpg' }]]) {
    store.draftPhotos = [];
    const body = submission([...photos, logo, extra], { flow: 'add_to_existing', existingClinicId: 5 });
    const res = await call('POST', '/api/clinic-management/submissions', body, token);
    assert.equal(res.status, 201);
    assert.equal(res.json.droppedPhotos, 2, 'the logo and the link that names no photo');
    assert.deepEqual(store.draftPhotos.map((d) => d.Source), ['live', 'live', 'live', extra.source || 'user']);
  }

  store.photos = [site, google, upload];
  store.placeId = 'place-a';
  const body = submission(photos, { flow: 'add_to_existing', existingClinicId: 5, advanced: { placeID: 'place-a' } });
  const { json } = await call('POST', '/api/clinic-management/submissions', body);
  assert.equal((await approve(json.draftId, { photoSource: 'google', ratingSource: 'manual' })).status, 200);
  assert.deepEqual(store.photos, [site, google, upload]);
  assert.deepEqual(outsideCalls, []);

  // Drafts saved before this change hold the same links, labelled google.
  const stale = [1, 2, 3].map((id) => ({ Source: 'google', PhotoURL: echo(id).photoUrl }));
  assert.deepEqual(await approveEdit([site, google, upload], 'google', { photos: stale }), [1, 2, 3]);
  assert.equal(store.photos.length, 3);
});

test('an edit keeps the live photos it lists and removes the ones it leaves out', async () => {
  const uploads = [3, 4, 5].map((PhotoID) => ({ ...upload, PhotoID }));
  const live = (...ids) => ids.map((id) => ({ Source: 'live', PhotoURL: `https://api.test/api/photos/proxy/${id}?size=large` }));
  const elsewhere = { ...upload, PhotoID: 9, ClinicID: 6 };

  for (const photoSource of ['user', 'both']) {
    const added = await approveEdit([google, ...uploads], photoSource, { photos: [...live(2, 3, 4, 5), userPhoto] });
    assert.deepEqual(added, [2, 3, 4, 5], `add one, ${photoSource}`);
    assert.equal(store.photos.length, 5);
    assert.equal(store.photos.at(-1).PhotoURL, userPhoto.PhotoURL);
  }
  for (const photoSource of ['user', 'both', 'google']) {
    assert.deepEqual(await approveEdit([google, ...uploads], photoSource, { photos: live(2, 3, 5) }), [2, 3, 5], `remove one, ${photoSource}`);
    assert.deepEqual(await approveEdit([site, ...uploads], photoSource, { photos: live(3) }), [1, 3], 'the website photo leaves by takedown only');
  }
  assert.deepEqual(outsideCalls, []);

  // An ID from another clinic keeps nothing here and changes nothing there.
  assert.deepEqual(await approveEdit([...uploads, elsewhere], 'user', { photos: live(3, 9) }), [3, 9]);
  assert.deepEqual(await approveEdit([...uploads, elsewhere], 'user', { photos: live(9) }), [3, 4, 5, 9]);

  // Fresh Google photos replace the listed ones; another business's never stay.
  assert.deepEqual(await approveEdit([google, upload], 'both', { photos: [...live(2, 3), googlePhoto] }), [3]);
  assert.deepEqual(await approveEdit([google, upload], 'google', { photos: live(2, 3), placeId: 'place-b' }), [3]);
});

const liveLinks = (...ids) => ids.map((id) => ({ Source: 'live', PhotoURL: `https://api.test/api/photos/proxy/${id}?size=large` }));

test('new photos follow the kept ones, one photo stays primary, and the clinic can be edited again', async () => {
  const second = { ...upload, PhotoID: 4 };
  const placed = () => store.photos.map((r) => [r.PhotoID < 10 ? r.PhotoID : 'new', r.DisplayOrder, r.IsPrimary]);

  // Google photos fetched for a clinic with its own upload.
  await approveEdit([upload], 'google', { photos: [googlePhoto, googlePhoto] });
  assert.deepEqual(placed(), [[3, 0, true], ['new', 1, false], ['new', 2, false]]);
  await saveAgain();

  // An upload added next to kept ones.
  await approveEdit([google, upload, second], 'both', { photos: [...liveLinks(2, 3, 4), userPhoto] });
  assert.deepEqual(placed(), [[2, 0, true], [3, 1, false], [4, 2, false], ['new', 3, false]]);
  await saveAgain();

  // A website photo on a clinic with Google photos. It leads by source, not by flag.
  await approveEdit([google], 'user', { attachSite: true });
  assert.deepEqual(placed(), [[2, 0, true], ['new', 1, false]]);
  assert.equal((await call('GET', '/api/clinics/5/photos')).json.photos[0].attributionUrl, PAGE);
  await saveAgain();

  // A new website photo in place of the old one, which was primary.
  await approveEdit([site, google], 'user', { attachSite: true });
  assert.deepEqual(placed(), [[2, 1, false], ['new', 2, true]]);
  await saveAgain();

  // The primary photo removed: with a new one, and with nothing new.
  await approveEdit([upload, second], 'user', { photos: [...liveLinks(4), userPhoto] });
  assert.deepEqual(placed(), [[4, 1, false], ['new', 2, true]]);
  await saveAgain();
  await approveEdit([upload, google, second], 'google', { photos: liveLinks(2, 4) });
  assert.deepEqual(placed(), [[2, 1, false], [4, 2, true]]);
  await saveAgain();
});

test("'both' still adds at most 5 photos, however many are kept", async () => {
  const many = (photo, n) => Array.from({ length: n }, () => photo);
  const uploads = [3, 4, 5].map((PhotoID) => ({ ...upload, PhotoID }));
  await approveEdit(uploads, 'both', { photos: [...liveLinks(3, 4, 5), ...many(userPhoto, 2), ...many(googlePhoto, 9)] });
  assert.equal(store.photos.length, 3 + 2 + 3);
});

test('a photo the editor cannot have seen is not removed for being unlisted', async () => {
  const second = { ...upload, PhotoID: 4 };
  const later = new Date(Date.now() + 60000);
  for (const LastUpdated of [later, null]) {
    const unseen = [{ ...upload, PhotoID: 5, LastUpdated }, { ...google, PhotoID: 6, LastUpdated }];
    assert.deepEqual(await approveEdit([upload, second, ...unseen], 'user', { photos: liveLinks(3) }), [3, 5, 6]);
  }

  hidePhoto(2);
  try {
    assert.deepEqual(await approveEdit([upload, second, google], 'google', { photos: liveLinks(3) }), [2, 3].reverse());
  } finally {
    unhidePhoto(2);
  }
  assert.deepEqual(await approveEdit([upload, second, google], 'google', { photos: liveLinks(3) }), [3]);
});

test('a draft can be approved only once', async () => {
  const draftId = addDraft();
  await attach(draftId);
  // Both at the same time: the second waits for the first, then is refused.
  const both = await Promise.all([approve(draftId), approve(draftId)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  const again = await approve(draftId);
  assert.equal(again.status, 409);
  assert.equal(again.json.code, 'draft_closed');
  assert.equal(store.photos.length, 1);
  assert.equal(store.places.length, 1, 'one clinic');

  assert.equal((await approve(addDraft({ Status: 'rejected' }))).status, 409);
  const edit = addDraft({ DuplicateClinicID: 5 });
  assert.equal((await approve(edit)).json.status, 'merged');
  assert.equal((await approve(edit)).status, 409);
});

test('a failed approval leaves the draft approvable', async () => {
  for (const over of [{}, { DuplicateClinicID: 5 }]) {
    const draftId = addDraft(over);
    await attach(draftId);
    const photosBefore = store.photos.length;
    for (const failOn of [/INSERT INTO ClinicPhotos/, /UPDATE ClinicDrafts/]) {
      store.failOn = failOn;
      assert.equal((await approve(draftId)).status, 500);
      assert.equal(store.drafts.at(-1).Status, 'pending_review');
      assert.equal(store.photos.length, photosBefore);
    }
    store.failOn = null;
    assert.equal((await approve(draftId)).status, 200);
  }
});

test('before the migration: attaching says so, and approval works as before', async () => {
  store.migrated = false;
  const draftId = addDraft();
  const res = await attach(draftId);
  assert.equal(res.status, 503);
  assert.equal(res.json.code, 'site_photos_not_set_up');

  store.draftPhotos.push({ DraftID: draftId, Source: 'user', PhotoType: 'clinic', PhotoURL: 'https://x.example/u.jpg' });
  assert.equal((await approve(draftId)).status, 200);
  assert.equal(store.photos[0].Source, 'owner');
  assert.ok(!statements.some(({ q }) => /ClinicPhotoImages|ClinicPhotoBlocks|SourcePageURL/.test(q) && !q.includes('SitePhotosReady')));
});

test('a non-Google photo URL that returns a web page or SVG is not served', async () => {
  const shows = async (contentType, body) => {
    const PhotoID = store.nextId++;
    store.photos = [{ PhotoID, ClinicID: 5, PhotoReference: 'user-upload-1-0', PhotoURL: 'https://x.example/u' }];
    store.remote = { data: body, headers: { 'content-type': contentType } };
    const direct = await fetch(`${base}/api/photos/proxy/${PhotoID}?size=medium`);
    const clinic = await fetch(`${base}/api/photos/clinic/5`);
    return [direct.status, clinic.status, direct.headers.get('content-type')];
  };
  assert.deepEqual((await shows('text/html', Buffer.from('<html>not a photo</html>'))).slice(0, 2), [404, 404]);
  assert.deepEqual((await shows('image/svg+xml', Buffer.from('<svg onload="x()"/>'))).slice(0, 2), [404, 404]);
  assert.deepEqual(await shows('image/png', Buffer.from('png')), [200, 200, 'image/png']);
  assert.deepEqual(await shows('application/octet-stream', jpeg('x')), [200, 200, 'image/jpeg']);
});

test('the migration only adds', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', 'migrations', 'addSitePhotos.sql'), 'utf8').replace(/--.*$/gm, '');
  assert.doesNotMatch(text, /\b(DROP|DELETE|TRUNCATE|UPDATE|INSERT|ALTER\s+COLUMN)\b/i);
  for (const [, column] of text.matchAll(/ALTER TABLE dbo\.DraftPhotos ADD (\w+ [^;]+);/g)) assert.match(column, / NULL$/);
});
