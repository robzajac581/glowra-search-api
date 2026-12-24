// GLO-154: a hidden photo is left out of the search-index gallery and the
// clinic photo list. Database stubbed; no network, no Google.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.DISABLE_SCHEDULED_JOBS = 'true';
process.env.API_BASE_URL = 'https://api.test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'hidden-photo-routes-test-secret';

const express = require('express');
const { db } = require('../db');
const { photoBudget } = require('../utils/googlePhotoBudget');
const { hidePhoto, _resetHiddenPhotos } = require('../utils/hiddenPhotos');

express.application.listen = function noopListen() { return { close() {} }; };
photoBudget.hydrate = async () => 0;

const photoRows = [555, 556].map((PhotoID, DisplayOrder) => ({ ClinicID: 101, PhotoID, DisplayOrder }));

// The photo list filters in SQL, so the stub honours the NOT IN clause.
function listedRows(sqlText) {
  const hidden = /PhotoID NOT IN \(([\d, ]+)\)/.exec(sqlText);
  const ids = hidden ? hidden[1].split(',').map(Number) : [];
  return photoRows.filter((row) => !ids.includes(row.PhotoID));
}

db.getConnection = async () => ({
  request() {
    const req = {
      input() { return req; },
      async query(text) {
        const q = text.replace(/\s+/g, ' ').trim();
        if (q.includes('INFORMATION_SCHEMA.COLUMNS')) return { recordset: [] };
        if (q.includes('FROM Procedures p JOIN Clinics c')) return { recordset: [] };
        if (q.includes('FROM Clinics c LEFT JOIN Locations l')) {
          return { recordset: [{ ClinicID: 101, ClinicName: 'Glow Med Spa' }] };
        }
        // search-index gallery: returns every row, so the route must filter
        if (q.startsWith('SELECT ClinicID, PhotoID, DisplayOrder FROM ClinicPhotos')) {
          return { recordset: photoRows };
        }
        if (q.includes('FROM ClinicPhotos WHERE ClinicID = @clinicId')) return { recordset: listedRows(q) };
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
  _resetHiddenPhotos();
  await new Promise((resolve) => server.close(resolve));
});

const getJson = async (route) => (await fetch(`${baseUrl}${route}`)).json();
const gallery = async () => (await getJson('/api/clinics/search-index')).clinics[0].galleryPhotos;
const listed = async () => (await getJson('/api/clinics/101/photos')).photos.map((p) => p.photoId);

describe('hidden photos in API responses', () => {
  test('a hidden photo is absent from the gallery and the photo list', async () => {
    const thumb = (id) => `https://api.test/api/photos/proxy/${id}?size=thumbnail`;
    assert.deepEqual(await gallery(), [thumb(555), thumb(556)]);
    assert.deepEqual(await listed(), [555, 556]);

    hidePhoto(555);

    assert.deepEqual(await gallery(), [thumb(556)]);
    assert.deepEqual(await listed(), [556]);
  });
});
