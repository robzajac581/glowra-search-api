/**
 * GLO-155: GET /api/clinics/nearby-top-rated only ranks by Google rating when
 * the clinic has 10+ reviews. No DB, no Google.
 */
process.env.DISABLE_SCHEDULED_JOBS = 'true';
process.env.GOOGLE_PLACES_API_KEY = 'test-fake-key-not-real';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'nearby-top-rated-test-secret';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const { db } = require('../db');
const photoBudget = require('../utils/googlePhotoBudget');

// app.js calls app.listen() at load; keep it from binding a real port.
express.application.listen = function noopListen() { return { close() {} }; };
photoBudget.hydrate = async () => 0;

const statements = [];
db.getConnection = async () => ({
  request() {
    const req = {
      input() { return req; },
      async query(text) {
        statements.push(text.replace(/--.*$/gm, '').replace(/\s+/g, ' ').trim());
        return { recordset: [] };
      }
    };
    return req;
  }
});

const app = require('../app');

test('rating ranks only clinics with 10+ reviews; the rest follow by priced procedures', async (t) => {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/api/clinics/nearby-top-rated?lat=25.79&lng=-80.13`
  );
  assert.equal(response.status, 200);

  const q = statements.find((s) => s.includes('DistanceMiles'));
  assert.ok(q.includes('SELECT ClinicID, COUNT(*) AS PricedProcedures FROM Procedures WHERE AverageCost > 0'), q);
  assert.ok(q.endsWith(
    'ORDER BY CASE WHEN c.GoogleReviewCount >= 10 THEN 0 ELSE 1 END, ' +
    'CASE WHEN c.GoogleReviewCount >= 10 THEN c.GoogleRating END DESC, ' +
    'CASE WHEN c.GoogleReviewCount >= 10 THEN NULL ELSE COALESCE(priced.PricedProcedures, 0) END DESC, ' +
    'DistanceMiles ASC'
  ), q);
});
