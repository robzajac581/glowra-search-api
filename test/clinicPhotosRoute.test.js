/**
 * GLO-80: GET /api/clinics/:clinicId/photos orders by the shared primary-photo
 * ordering, and ?primary=true is the top row of that list. No DB, no Google.
 */
process.env.DISABLE_SCHEDULED_JOBS = 'true';
process.env.GOOGLE_PLACES_API_KEY = 'test-fake-key-not-real';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'clinic-photos-route-test-secret';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const { db } = require('../db');
const photoBudget = require('../utils/googlePhotoBudget');
const { COLUMNS } = require('../utils/photoProvenance');
const { primaryPhotoOrderSql } = require('../services/primaryPhoto');

// app.js calls app.listen() at load; keep it from binding a real port.
express.application.listen = function noopListen() { return { close() {} }; };
photoBudget.hydrate = async () => 0;

let statements = [];
db.getConnection = async () => ({
  request() {
    const req = {
      input() { return req; },
      async query(text) {
        const q = text.replace(/\s+/g, ' ').trim();
        statements.push(q);
        if (q.includes('INFORMATION_SCHEMA.COLUMNS')) {
          return { recordset: COLUMNS.map((COLUMN_NAME) => ({ COLUMN_NAME })) };
        }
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

async function photoQuery(search) {
  statements = [];
  const response = await fetch(`${baseUrl}/api/clinics/5/photos${search}`);
  assert.equal(response.status, 200);
  return statements.find((q) => q.includes('FROM ClinicPhotos'));
}

test('the list is ordered best photo first', async () => {
  const q = await photoQuery('');
  assert.ok(q.endsWith(`ORDER BY ${primaryPhotoOrderSql(true)}`), q);
  assert.doesNotMatch(q, /TOP /);
});

test('primary=true returns the top row of that ordering, not IsPrimary = 1', async () => {
  for (const search of ['?primary=true', '?primary=1&limit=5']) {
    const q = await photoQuery(search);
    assert.match(q, /^SELECT TOP 1 /);
    assert.doesNotMatch(q, /IsPrimary = 1/);
    assert.ok(q.endsWith(`ORDER BY ${primaryPhotoOrderSql(true)}`), q);
  }
});
