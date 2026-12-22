'use strict';
// The bar at the bottom on a phone, the same on Cairn's page and the Today page: Today, Map, Trips, Stats, and the
// rest under More. In index.html a tap changes the tab in place (goPlace there); from Today it opens that address.
// Also keeps the Today page for when there is no connection (today-sw.js).
(() => {
  const svg = d => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
  const BAR = [
    ['today', '/today', 'Today', '<rect x="4" y="5" width="16" height="15" rx="3"/><path d="M4 10h16M8.5 3v4M15.5 3v4"/>'],
    ['map', '/', 'Map', '<path d="M9 4 3.5 6.5v13L9 17l6 3 5.5-2.5v-13L15 7 9 4zM9 4v13M15 7v13"/>'],
    ['trips', '/trips', 'Trips', '<rect x="3.5" y="8" width="17" height="12" rx="2.5"/><path d="M8.5 8V5.5A1.5 1.5 0 0 1 10 4h4a1.5 1.5 0 0 1 1.5 1.5V8M8 8v12M16 8v12"/>'],
    ['stats', '/stats', 'Stats', '<path d="M5 20v-7M12 20V5M19 20v-10"/>']];
  const MORE = [['sports', '/sports', '🚴', 'Sports'], ['flights', '/flights', '✈️', 'Flights'], ['add', '/add', '<b style="color: var(--accent)">＋</b>', 'Add'],
    ['wish', '/trips#wish', '⭐', 'Wish list'], ['place-photos', '/trips#place-photos', '📍', 'Place photos']];

  const bar = document.createElement('div'), more = document.createElement('dialog');
  bar.className = 'appbar';
  bar.setAttribute('role', 'navigation');
  bar.setAttribute('aria-label', 'Cairn');
  bar.innerHTML = BAR.map(([k, href, name, d]) => `<a href="${href}" data-place="${k}">${svg(d)}${name}</a>`).join('') +
    `<button type="button" data-more aria-haspopup="dialog">${svg('<circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/>')}More</button>`;
  more.className = 'appmore';
  more.setAttribute('aria-label', 'More of Cairn');
  more.innerHTML = '<div class="appmore-list">' + MORE.map(([k, href, icon, name]) => `<a href="${href}" data-place="${k}"><i>${icon}</i>${name}</a>`).join('') +
    (/^(localhost|127\.)/.test(location.hostname) ? '' : '<a href="/logout"><i>🔒</i>Sign out</a>') +  // this computer needs no login
    '<button type="button" data-reload><i>🔄</i>Reload</button></div>';
  document.body.append(bar, more);

  // the place you are at: its button lit, or More when it is one of those
  window.markPlace = place => {
    const known = BAR.some(b => b[0] === place);
    bar.querySelectorAll('[data-place]').forEach(a => {
      const on = a.dataset.place === place;
      a.classList.toggle('on', on);
      if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    bar.querySelector('[data-more]').classList.toggle('on', !known);
  };
  if (location.pathname === '/today') window.markPlace('today'); else window.pageShown?.();

  more.tabIndex = -1;
  bar.querySelector('[data-more]').addEventListener('click', () => { more.showModal(); more.focus(); });
  more.addEventListener('click', e => {
    if (e.target.closest('[data-reload]')) return location.reload();
    if (e.target === more || e.target.closest('a')) more.close();  // beside the list, or a place chosen
  });
  [bar, more].forEach(el => el.addEventListener('click', e => {
    const a = e.target.closest('[data-place]');
    if (a && typeof window.goPlace === 'function' && window.goPlace(a.dataset.place)) e.preventDefault();
  }));

  // for the whole site, so that Cairn's icon opens on Today when there is no connection; the earlier one, for /today
  // alone, goes
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/today-sw.js', { scope: '/' })
      .then(() => navigator.serviceWorker.getRegistration('/today'))
      .then(r => { if (r && new URL(r.scope).pathname === '/today') return r.unregister(); }).catch(() => {});
  }
})();
