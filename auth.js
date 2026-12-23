'use strict';
// A password for Cairn when it is reached from another machine (a Cloudflare tunnel, the local network): secret's
// "password". Requests from this computer itself (127.0.0.1, ::1: the imports, tripmail, an ssh tunnel) need none.
// One login is a signed cookie for this host name only; it lasts `days` after the last visit (renewed at most once an
// hour) and ends when the password changes (the signing key comes from it). Too many wrong passwords from one address
// (or in all) block further tries for 15 minutes; 20 wrong in all within a day block every login from elsewhere until
// they are a day old, Cairn restarts, or this computer asks `curl -X POST localhost:PORT/login/unlock` (a short
// password, as four digits, would otherwise fall to guessing in days). Nothing here is stored on disk. The form has a
// username field ("Cairn", out of sight) so a phone's password manager saves the password and fills it in.
const crypto = require('crypto');

const COOKIE = 'cairn_auth';
const WINDOW_MS = 15 * 60e3, PER_IP = 5, IN_ALL = 30;
const DAY_MS = 86400e3, PER_DAY = 20;
const RENEW_S = 3600;
// Cairn's icons and name for a phone's home screen, which the phone may ask for without the login: nothing private
const OPEN = new Set(['/today-icon.png', '/apple-touch-icon.png', '/favicon.png', '/today.webmanifest']);

const local = addr => /^(127\.|::1$|::ffff:127\.)/.test(String(addr || ''));
const digest = s => crypto.createHash('sha256').update(String(s)).digest();
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
// only a path on this site to go back to after the login, never another site's (//evil.example, /\evil.example)
const safeNext = n => (typeof n === 'string' && /^\/(?![/\\])/.test(n) ? n : '/');

function cookieOf(header) {
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
  }
  return '';
}

function create({ password, days = 30, now = () => Date.now(), log = () => {} }) {
  const on = typeof password === 'string' && password.length > 0;
  const key = on ? crypto.createHmac('sha256', 'cairn login').update(password).digest() : null;
  const sign = exp => crypto.createHmac('sha256', key).update(String(exp)).digest('base64url');
  const tries = new Map();  // address -> times of wrong passwords in the window
  let all = [], day = [];  // wrong passwords in the 15-minute window, and in the last day

  const valid = value => {
    const m = /^(\d+)\.([\w-]+)$/.exec(value || '');
    if (!m || Number(m[1]) * 1000 < now()) return 0;
    const want = Buffer.from(sign(m[1])), got = Buffer.from(m[2]);
    return want.length === got.length && crypto.timingSafeEqual(want, got) ? Number(m[1]) : 0;
  };
  const setCookie = (req, res) => {
    const max = Math.round(days * 86400), exp = Math.floor(now() / 1000) + max;
    const secure = req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    res.append('Set-Cookie', `${COOKIE}=${exp}.${sign(exp)}; Path=/; Max-Age=${max}; HttpOnly; SameSite=Lax${secure}`);
  };
  // the visitor's address: the tunnel says whom it passes on (Cf-Connecting-Ip); a forged one only splits the count per
  // address, the count in all still holds
  const who = req => String(req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '?');
  const lockedForDay = () => (day = day.filter(x => x > now() - DAY_MS)).length >= PER_DAY;
  const blocked = ip => {
    const t = now() - WINDOW_MS;
    all = all.filter(x => x > t);
    const mine = (tries.get(ip) || []).filter(x => x > t);
    if (mine.length) tries.set(ip, mine); else tries.delete(ip);
    return mine.length >= PER_IP || all.length >= IN_ALL;
  };

  const page = (next, error = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Cairn</title><meta name="robots" content="noindex">
<link rel="manifest" href="/today.webmanifest"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><link rel="icon" type="image/png" href="/favicon.png">
<meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Cairn">
<style>:root{color-scheme:light dark}body{font:16px system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#f1f5f9;color:#0f172a}
form{background:#fff;padding:28px 24px;border-radius:14px;box-shadow:0 2px 12px #0002;width:min(320px,calc(100vw - 32px));box-sizing:border-box}
h1{font-size:20px;margin:0 0 16px}input{font:inherit;width:100%;box-sizing:border-box;padding:10px;border:1px solid #cbd5e1;border-radius:8px;margin-bottom:12px}
button{font:inherit;width:100%;padding:10px;border:0;border-radius:8px;background:#0f172a;color:#fff;cursor:pointer}p{color:#b91c1c;margin:0 0 12px}
@media (prefers-color-scheme:dark){body{background:#0f172a;color:#e2e8f0}form{background:#1e293b}input{background:#0f172a;color:#e2e8f0;border-color:#334155}button{background:#38bdf8;color:#0f172a}}</style></head>
<body><form method="post" action="/login"><h1>Cairn</h1>${error ? `<p>${esc(error)}</p>` : ''}
<input type="hidden" name="next" value="${esc(next)}">
<input type="text" name="username" value="Cairn" autocomplete="username" readonly tabindex="-1" aria-hidden="true" style="position:absolute;left:-9999px;width:1px;height:1px;opacity:0">
<input type="password" name="password" placeholder="Password" autocomplete="current-password" autofocus required>
<button>Sign in</button></form></body></html>`;

  // before every other route: the login page and form, then nothing else without a login
  function middleware(req, res, next) {
    if (on && req.path === '/login/unlock' && req.method === 'POST' && local(req.socket.remoteAddress)) {
      day = []; all = []; tries.clear();
      log('[login] unlocked from this computer');
      return res.type('text').send('Logins from elsewhere unlocked\n');
    }
    if (!on || local(req.socket.remoteAddress)) return next();
    if (req.method === 'GET' && OPEN.has(req.path)) return next();
    if (req.path === '/login' && req.method === 'GET') {
      return res.set('Cache-Control', 'no-store').type('html').send(page(safeNext(req.query.next)));
    }
    if (req.path === '/login' && req.method === 'POST') {
      const ip = who(req), body = req.body || {}, back = safeNext(body.next);
      if (lockedForDay()) {
        log(`[login] ${ip} refused: ${PER_DAY} wrong passwords within a day, logins locked`);
        return res.status(429).set('Cache-Control', 'no-store').type('html').send(page(back, 'Too many wrong passwords today: logins are locked. Try again tomorrow.'));
      }
      if (blocked(ip)) {
        log(`[login] ${ip} blocked: too many wrong passwords`);
        return res.status(429).set('Cache-Control', 'no-store').type('html').send(page(back, 'Too many wrong passwords. Try again in 15 minutes.'));
      }
      const ok = crypto.timingSafeEqual(digest(body.password || ''), digest(password));
      if (!ok) {
        const t = now();
        tries.set(ip, [...(tries.get(ip) || []), t]);
        all.push(t);
        day.push(t);
        log(`[login] ${ip} wrong password (${day.length} of ${PER_DAY} today)`);
        if (day.length >= PER_DAY) log(`[login] ${PER_DAY} wrong passwords within a day: logins from elsewhere locked`);
        return res.status(401).set('Cache-Control', 'no-store').type('html').send(page(back, 'Wrong password.'));
      }
      log(`[login] ${ip} signed in`);
      setCookie(req, res);
      return res.redirect(303, back);
    }
    if (req.path === '/logout') {
      res.append('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
      res.set('Clear-Site-Data', '"storage"');  // and the Today page's copy of your trip in this browser
      return res.redirect(303, '/login');
    }
    const exp = valid(cookieOf(req.headers.cookie));
    if (exp) {
      if (exp - now() / 1000 < days * 86400 - RENEW_S) setCookie(req, res);  // a visit renews it, at most once an hour
      return next();
    }
    // a page opened: to the login, back here after it; anything the page asks for (/api): 401, the page reloads to log in
    const navigate = req.method === 'GET' && (req.headers['sec-fetch-mode'] === 'navigate' || /text\/html/.test(req.headers.accept || ''));
    if (navigate) return res.redirect(302, `/login?next=${encodeURIComponent(req.originalUrl)}`);
    return res.status(401).set('X-Cairn-Login', '1').type('text').send('Sign in to Cairn first');
  }

  return { on, middleware, local };
}

module.exports = { create, local, safeNext };
