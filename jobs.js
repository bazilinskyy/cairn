'use strict';
// How the background jobs went, so one that keeps failing is seen (it used to be only in the logs): Cairn's own in
// data/jobs-cairn.json (written here) and tripmail's in data/jobs-tripmail.json (written by mail/jobs.py), both
// { key: { what, ok, at, since, last_ok, error, fix } } with times in ms. A job that has failed for 6 hours goes on the
// health page; one that has failed for a day is posted to the alerts channel once. tripmail's "run" is the hourly run
// itself: when its last one is over 3 hours old, tripmail has stopped running.

const fs = require('fs');
const path = require('path');

const SHOW_AFTER = 6 * 3600e3, ALERT_AFTER = 24 * 3600e3, RUN_LATE = 3 * 3600e3;

function create({ dir, discord = null, log = console.log }) {
  const own = path.join(dir, 'jobs-cairn.json'), tripmail = path.join(dir, 'jobs-tripmail.json'), told = path.join(dir, 'jobs-alerted.json');
  const read = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) || {}; } catch (_) { return {}; } };
  const write = (f, d) => { fs.writeFileSync(f + '.tmp', JSON.stringify(d, null, 1)); fs.renameSync(f + '.tmp', f); };

  // a run of job `key` went well (error null) or failed with error; fix: what would make it work again
  function mark(key, what, error = null, fix = '') {
    const d = read(own), was = d[key] || {}, now = Date.now();
    d[key] = error == null ? { what, ok: true, at: now, last_ok: now }
      : { what, ok: false, at: now, since: was.ok === false && was.since ? was.since : now, last_ok: was.last_ok || null,
        error: String(error && error.message || error).slice(-300), fix };
    try { write(own, d); } catch (e) { log(`[jobs] ${e.message}`); }
  }

  // the jobs failing for 6 hours or more (and tripmail when it stopped running), oldest failure first
  function failing(now = Date.now()) {
    const out = [];
    for (const [from, file] of [['cairn', own], ['tripmail', tripmail]]) {
      for (const [key, j] of Object.entries(read(file))) {
        if (key === 'run' && from === 'tripmail' && j.ok && now - j.at > RUN_LATE) {
          out.push({ key: `health|job|tripmail|late|${j.at}`, what: "tripmail's hourly run", since: j.at, last_ok: j.at,
            error: 'It has not finished a run since then.', fix: 'Look at ~/.flightmail/run.log and whether the LaunchAgent nl.tue.tripmail is loaded.' });
        } else if (j.ok === false && j.since && now - j.since >= SHOW_AFTER) {
          out.push({ key: `health|job|${from}|${key}|${j.since}`, what: j.what || key, since: j.since, last_ok: j.last_ok || null, error: j.error || '', fix: j.fix || '' });
        }
      }
    }
    return out.sort((a, b) => a.since - b.since);
  }

  // every 10 minutes: a job failing for a day, posted once (dismissed ones not)
  async function alert(dismissed = new Set(), now = Date.now()) {
    if (!discord) return [];
    const sent = read(told), fresh = failing(now).filter(j => now - j.since >= ALERT_AFTER && !sent[j.key] && !dismissed.has(j.key));
    if (!fresh.length) return [];
    const day = t => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
    const text = '⚠️ Cairn: background jobs failing for a day or more:\n' +
      fresh.map(j => `• ${j.what}, since ${day(j.since)}: ${j.error}${j.fix ? `\n  Fix: ${j.fix}` : ''}`).join('\n');
    try {
      await discord(text);
      fresh.forEach(j => { sent[j.key] = new Date(now).toISOString().slice(0, 10); });
      write(told, sent);
    } catch (e) { log(`[jobs] alert not sent: ${e.message}`); }
    return fresh;
  }

  return { mark, failing, alert };
}

module.exports = { create, SHOW_AFTER, ALERT_AFTER, RUN_LATE };
