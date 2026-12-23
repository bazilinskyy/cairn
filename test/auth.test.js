'use strict';
// The password for Cairn reached from another machine (auth.js): an express app on a port, asked as if from elsewhere
// by marking this computer's address as not local (the requests really come from 127.0.0.1).
const { test } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const auth = require('../auth');

async function serve(opts, { remote = true } = {}) {
  let t = 0;
  const login = auth.create({ now: () => 1_800_000_000_000 + t, ...opts });
  const app = express();
  if (remote) app.use((req, _res, next) => { Object.defineProperty(req.socket, 'remoteAddress', { value: '203.0.113.9', configurable: true }); next(); });
  app.use('/login', express.urlencoded({ extended: false }));
  app.use(login.middleware);
  app.get('/api/x', (_req, res) => res.json({ ok: 1 }));
  app.get('/', (_req, res) => res.type('html').send('home'));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => server.close(), later: ms => { t += ms; } };
}
const post = (base, password, next = '/') => fetch(`${base}/login`, { method: 'POST', redirect: 'manual',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ password, next }) });

test('without a password everything is open', async () => {
  const s = await serve({ password: '' });
  try { assert.strictEqual((await fetch(`${s.base}/api/x`)).status, 200); } finally { s.close(); }
});

test('the home screen icon of the Today page needs no login, its page and data do; signing out clears its copy', async () => {
  const s = await serve({ password: 'pw' });
  try {
    for (const p of ['/today-icon.png', '/apple-touch-icon.png', '/favicon.png', '/today.webmanifest']) assert.strictEqual((await fetch(`${s.base}${p}`)).status, 404, p);  // past the login (this test's app has no such file)
    for (const p of ['/today', '/today.js', '/today-sw.js', '/api/today']) assert.strictEqual((await fetch(`${s.base}${p}`)).status, 401, p);
    assert.strictEqual((await fetch(`${s.base}/logout`, { redirect: 'manual' })).headers.get('clear-site-data'), '"storage"');
  } finally { s.close(); }
});

test('this computer itself needs no password', async () => {
  const s = await serve({ password: 'pw' }, { remote: false });
  try { assert.strictEqual((await fetch(`${s.base}/api/x`)).status, 200); } finally { s.close(); }
});

test('from elsewhere: pages go to the login, the API answers 401, the right password lets in', async () => {
  const s = await serve({ password: 'correct horse' });
  try {
    const page = await fetch(`${s.base}/?a=1`, { redirect: 'manual', headers: { Accept: 'text/html' } });
    assert.strictEqual(page.status, 302);
    assert.strictEqual(page.headers.get('location'), '/login?next=%2F%3Fa%3D1');
    const api = await fetch(`${s.base}/api/x`);
    assert.strictEqual(api.status, 401);
    assert.strictEqual(api.headers.get('x-cairn-login'), '1');
    assert.match(await (await fetch(`${s.base}/login?next=/x"><script>`)).text(), /name="next" value="\/x&#34;&#62;&#60;script&#62;"/);

    assert.strictEqual((await post(s.base, 'wrong')).status, 401);
    const ok = await post(s.base, 'correct horse', '/trips');
    assert.strictEqual(ok.status, 303);
    assert.strictEqual(ok.headers.get('location'), '/trips');
    const cookie = ok.headers.get('set-cookie').split(';')[0];
    assert.match(ok.headers.get('set-cookie'), /HttpOnly; SameSite=Lax/);
    assert.strictEqual((await fetch(`${s.base}/api/x`, { headers: { Cookie: cookie } })).status, 200);
    assert.strictEqual((await fetch(`${s.base}/api/x`, { headers: { Cookie: cookie.replace(/.$/, c => (c === 'A' ? 'B' : 'A')) } })).status, 401);
    // only a path here to go back to, never another site
    assert.strictEqual((await post(s.base, 'correct horse', '//evil.example')).headers.get('location'), '/');
    // 30 days after the last visit it has ended
    s.later(31 * 86400e3);
    assert.strictEqual((await fetch(`${s.base}/api/x`, { headers: { Cookie: cookie } })).status, 401);
  } finally { s.close(); }
});

test('a cookie made with another password does not let in', async () => {
  const a = await serve({ password: 'one' }), b = await serve({ password: 'two' });
  try {
    const cookie = (await post(a.base, 'one')).headers.get('set-cookie').split(';')[0];
    assert.strictEqual((await fetch(`${b.base}/api/x`, { headers: { Cookie: cookie } })).status, 401);
  } finally { a.close(); b.close(); }
});

test('five wrong passwords block even the right one for 15 minutes', async () => {
  const s = await serve({ password: 'pw' });
  try {
    for (let i = 0; i < 5; i++) assert.strictEqual((await post(s.base, 'no')).status, 401);
    assert.strictEqual((await post(s.base, 'pw')).status, 429);
    s.later(15 * 60e3 + 1);
    assert.strictEqual((await post(s.base, 'pw')).status, 303);
  } finally { s.close(); }
});

test('20 wrong passwords in a day lock every login from elsewhere, until a day has passed or this computer unlocks', async () => {
  const s = await serve({ password: '1234' });
  try {
    for (let i = 0; i < 20; i++) {
      assert.strictEqual((await post(s.base, String(i))).status, 401);
      s.later(16 * 60e3);  // past the 15-minute limits
    }
    assert.strictEqual((await post(s.base, '1234')).status, 429);
    s.later(18 * 3600e3);  // the first wrong one 23.3 h old (20 tries x 16 min = 5.3 h before)
    assert.strictEqual((await post(s.base, '1234')).status, 429);
    s.later(3600e3);  // now a day old: 19 left
    assert.strictEqual((await post(s.base, '1234')).status, 303);
  } finally { s.close(); }
});

test('only this computer can unlock', async () => {
  const s = await serve({ password: 'pw' });
  try { assert.strictEqual((await fetch(`${s.base}/login/unlock`, { method: 'POST' })).status, 401); } finally { s.close(); }
  const l = await serve({ password: 'pw' }, { remote: false });
  try { assert.strictEqual((await fetch(`${l.base}/login/unlock`, { method: 'POST' })).status, 200); } finally { l.close(); }
});
