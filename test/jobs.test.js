'use strict';
// Background jobs (jobs.js): a failure shows after 6 hours, is posted once after a day; tripmail's run when late.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

test('a job failing for 6 hours shows, after a day it is posted once, and a success clears it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-jobs-')), posts = [];
  const jobs = require('../jobs').create({ dir, discord: async t => { posts.push(t); }, log: () => {} });
  jobs.mark('music', 'Fetching scrobbles', new Error('Pro Required'), 'Turn it off');
  const since = JSON.parse(fs.readFileSync(path.join(dir, 'jobs-cairn.json'), 'utf8')).music.since;
  jobs.mark('music', 'Fetching scrobbles', new Error('Pro Required'), 'Turn it off');  // still failing: the same since
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'jobs-cairn.json'), 'utf8')).music.since, since);
  assert.deepStrictEqual(jobs.failing(since + 3600e3), []);
  assert.deepStrictEqual(jobs.failing(since + 7 * 3600e3).map(j => [j.what, j.error, j.fix]), [['Fetching scrobbles', 'Pro Required', 'Turn it off']]);
  assert.deepStrictEqual(await jobs.alert(new Set(), since + 7 * 3600e3), []);
  assert.strictEqual((await jobs.alert(new Set(), since + 25 * 3600e3)).length, 1);
  assert.strictEqual((await jobs.alert(new Set(), since + 26 * 3600e3)).length, 0);  // posted once
  assert.match(posts[0], /Fetching scrobbles.*Pro Required[\s\S]*Fix: Turn it off/);
  jobs.mark('music', 'Fetching scrobbles');
  assert.deepStrictEqual(jobs.failing(since + 30 * 3600e3), []);
});

test("tripmail's failures and its run when it is late", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-jobs-')), t0 = Date.parse('2030-01-01T00:00:00Z');
  fs.writeFileSync(path.join(dir, 'jobs-tripmail.json'), JSON.stringify({
    run: { what: "tripmail's hourly run", ok: true, at: t0, last_ok: t0 },
    suggestions: { what: 'Suggestions', ok: false, at: t0, since: t0 - 864e5, error: 'OAuth session expired', fix: 'claude setup-token' } }));
  const jobs = require('../jobs').create({ dir, log: () => {} });
  assert.deepStrictEqual(jobs.failing(t0 + 3600e3).map(j => j.what), ['Suggestions']);
  assert.deepStrictEqual(jobs.failing(t0 + 4 * 3600e3).map(j => j.what), ['Suggestions', "tripmail's hourly run"]);
});
