// GLO-154: the daily cap count is reloaded before the server listens.

const { test } = require('node:test');
const assert = require('node:assert/strict');

process.env.DISABLE_SCHEDULED_JOBS = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'boot-hydrate-test-secret';

const express = require('express');
const { photoBudget } = require('../utils/googlePhotoBudget');
const refresherModule = require('../utils/photoRefreshOnFailure');

const events = [];
let listened;
const listening = new Promise((resolve) => { listened = resolve; });
express.application.listen = function fakeListen() { events.push('listen'); listened(); return { close() {} }; };
photoBudget.hydrate = async () => 0;
refresherModule.photoRefreshOnFailure = () => ({
  async request() { return 'disabled'; },
  async hydrate() {
    await new Promise((resolve) => setTimeout(resolve, 50));
    events.push('hydrated');
    return 2;
  },
  stats() { return { disabled: false, dailyCap: 50 }; }
});

require('../app');

test('listens only after the refresh count is reloaded', async () => {
  await listening;
  assert.deepEqual(events, ['hydrated', 'listen']);
});
