'use strict';
// The Trips tab and a page per trip (#trip=<first day>): the runs of days away that Cairn finds in all its data
// (trips.js on the server), listed by year; a trip's page has its map (flights, trains, buses and ferries, stays,
// activities, photos and the moves between them, along the roads where they were long enough), its numbers, day by
// day what happened, and links to the towns' and climbs' pages. Uses the page's and layers.js's globals.

let tripList = null, tripShown = null, tripMap = null;

// Whether a stay is paid, as its booking email said (tripmail: mail/stays.py PAID); the words carry it, not a colour
const PAID = { paid: ['✅', 'Paid'], property: ['💵', 'Pay at the property'], later: ['⏳', 'Charged later'], due: ['⚠️', 'Not paid yet'] };
const todayStr = () => { const n = new Date(); return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`; };
// "773760 VND" as 773,760 VND
const money = p => String(p == null ? '' : p).replace(/\d{4,}/, n => Number(n).toLocaleString('en-GB'));
// A stay's cell of the Paid column. After a stay only "paid" still says something; a host is not paid. One not over
// has a list: what the booking's email said, or what you say (kept when a later email says otherwise, until you give
// the email its word back); under it the price still to pay, and until when cancelling is free
function paidCell(s) {
  const p = PAID[s.paid], today = todayStr();
  if (s.hosted) return '';
  if ((s.end || s.start) < today) return s.paid === 'paid' ? `${p[0]} ${p[1]}` : '';
  const yours = s.paid_by === 'you';
  const pick = `<select class="paid-pick" data-stay="${s.id}" aria-label="Whether it is paid" title="${yours ? 'Set by you' : p ? 'As the booking email says' : 'The booking email does not say'}: change it here">` +
    (yours ? '<option value="">↩ As the email says</option>' : p ? '' : '<option value="" selected>Not known</option>') +
    Object.entries(PAID).map(([k, v]) => `<option value="${k}"${k === s.paid ? ' selected' : ''}>${v[0]} ${v[1]}</option>`).join('') + '</select>';
  const free = /^\d{4}/.test(s.cancel_by || '') && s.cancel_by.slice(0, 10) >= today && s.start >= today;
  return pick + (s.price && p && s.paid !== 'paid' ? `<small>${escapeHTML(money(s.price))}</small>` : '') + (yours ? '<small>set by you</small>' : '') +
    (free ? `<small>Free to cancel until ${fmtDayName(s.cancel_by)}${s.cancel_by.length > 10 ? ` ${s.cancel_by.slice(11, 16)}` : ''}</small>` : '');
}
// what is still to pay for a trip's stays from today on (spending.js owed): at the door in each currency, the rest in euros
function owedNote(o) {
  if (!o) return '';
  const eur = n => `€${n.toLocaleString('en-GB')}`, about = k => (o[k].eur ? `about ${eur(o[k].eur)}` : plural(o[k].stays, 'stay'));
  const plural = (n, w) => `${n} ${w}${n !== 1 ? 's' : ''}`;
  const cash = o.property.cash.map(c => (c.currency === 'EUR' ? eur(c.amount) : `${c.amount.toLocaleString('en-GB')} ${c.currency}`)).join(' + ');
  const parts = [o.property.stays && `💵 at the door ${cash || plural(o.property.stays, 'stay')}${cash && o.property.eur && o.property.cash.some(c => c.currency !== 'EUR') ? ` (about ${eur(o.property.eur)})` : ''}`,
    o.due.stays && `⚠️ not paid yet ${about('due')}`, o.later.stays && `⏳ charged later ${about('later')}`].filter(Boolean);
  return `<p class="sp-note owed">Still to pay for the stays from today on: ${parts.join(' · ')}.` +
    `${o.unpriced ? ` ${plural(o.unpriced, 'stay')} without a price not counted.` : ''}${o.rough ? ' Some not in euros yet.' : ''} Euros on today's rate.</p>`;
}
const paidNote = s => (PAID[s.paid] ? ` · ${PAID[s.paid][0]} ${PAID[s.paid][1]}` : '');

function loadTrips() {
  if (!tripList) tripList = fetch('/api/trips').then(r => (r.ok ? r.json() : [])).catch(() => []);
  return tripList;
}
// the trip a day belongs to (for links from other pages), once the list has loaded
let tripsByDay = [];
loadTrips().then(list => { tripsByDay = list; });
const tripOn = d => d && tripsByDay.find(t => d.slice(0, 10) >= t.start && d.slice(0, 10) <= t.end);
const tripLink = (t, text) => `<a href="#trip=${dayId(t.id)}" class="sp-link inline" onclick="event.preventDefault(); openTrip('${dayId(t.id)}')">${text || escapeHTML(t.name)}</a>`;

const hm = sec => `${Math.floor(sec / 3600)}:${String(Math.round(sec % 3600 / 60)).padStart(2, '0')}`;
const fmtDayName = d => new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });  // "Mon 11 Jan"
const tripRange = (a, b) => (b && b !== a ? `${fmtDate(a)} – ${fmtDate(b)}` : fmtDate(a));
const tripFlags = t => t.countries.map(c => (typeof countryLink === 'function' ? countryLink(c.cc, flagOf(c.cc).trim()) : flagOf(c.cc).trim())).join(' ');

async function renderTrips() {
  const box = document.getElementById('trips-body');
  const list = await loadTrips();
  if (!list.length) { box.innerHTML = '<p class="sp-note">No trips yet: they come from flights, trains, stays, activities and photos away from home.</p>'; return; }
  const years = {};
  list.forEach(t => (years[t.start.slice(0, 4)] = years[t.start.slice(0, 4)] || []).push(t));
  const abroad = list.filter(t => t.countries.length);
  let html = '<div class="stat-cards">' +
    `<div class="stat-card"><div class="label">Trips</div><div class="value">${list.length.toLocaleString()}</div><div class="sub">${abroad.length} abroad</div></div>` +
    `<div class="stat-card"><div class="label">Days away</div><div class="value">${list.reduce((n, t) => n + t.days, 0).toLocaleString()}</div>` +
    `<div class="sub">${list.reduce((n, t) => n + t.nights, 0).toLocaleString()} nights in stays</div></div>` +
    `<div class="stat-card"><div class="label">Longest</div><div class="value">${Math.max(...list.map(t => t.days))} days</div>` +
    `<div class="sub">${escapeHTML(list.reduce((a, b) => (b.days > a.days ? b : a)).name)}</div></div></div>`;
  const cards = prefs.tripsView !== 'table';
  html += `<div class="view-switch" role="group" aria-label="Show trips as"><button class="${cards ? 'on' : ''}" data-view="cards">▦ Cards</button>` +
    `<button class="${cards ? '' : 'on'}" data-view="table">☰ Table</button></div>`;
  Object.keys(years).sort().reverse().forEach(y => {
    const ts = years[y];
    const head = `<h3>${y} · ${ts.length} trip${ts.length !== 1 ? 's' : ''}, ${ts.reduce((n, t) => n + t.days, 0)} days` +
      ` <a href="#year=${dayId(y)}" class="sp-link inline" style="text-transform:none;font-weight:400" onclick="event.preventDefault(); openYear(${dayId(y) || 0})">the year in review →</a></h3>`;
    if (cards) { html += `<div class="chart-section">${head}<div class="trip-cards">${ts.map(tripCard).join('')}</div></div>`; return; }
    html += `<div class="chart-section">${head}<div class="sp-scroll">` +
      `<table class="sp-table"><thead><tr><th>When</th><th>Trip</th><th>Days</th><th>Towns</th><th></th></tr></thead><tbody>` +
      ts.map(t => `<tr><th>${tripRange(t.start, t.end)}</th><td>${tripFlags(t)} ${tripLink(t)}${t.work?.length ? ` <span title="For work: ${escapeHTML(t.work.join('; '))}">💼</span>` : ''}</td><td>${t.days}${t.nights ? `<small>${t.nights} night${t.nights !== 1 ? 's' : ''} in stays</small>` : ''}</td>` +
        `<td>${t.towns.slice(0, 3).map(c => `<a href="#" class="sp-link inline" onclick="event.preventDefault(); openCityReport(${c.id})">${escapeHTML(c.name)}</a>`).join(', ')}</td>` +
        `<td>${[[t.flights, '✈️'], [t.ground, '🚆'], [t.activities, '🏃'], [t.photos, '📷']].filter(([n]) => n).map(([n, i]) => `${i} ${n}`).join(' · ')}</td></tr>`).join('') +
      '</tbody></table></div></div>';
  });
  box.innerHTML = '<div id="coming-trips"></div><div id="on-this-day"></div>' + html;
  box.querySelectorAll('[data-view]').forEach(b => b.addEventListener('click', () => { savePrefs({ tripsView: b.dataset.view }); renderTrips(); }));
  paginateTables('trips-body');
  renderComing();
  renderOnThisDay();
}

// --- On this day (onthisday.js on the server): where you were on today's date in the years before ---

async function renderOnThisDay() {
  const box = document.getElementById('on-this-day'), now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const list = await fetch(`/api/onthisday?date=${today}`).then(r => (r.ok ? r.json() : [])).catch(() => []);
  if (!box || !list.length) return;
  box.innerHTML = `<div class="chart-section otd"><h3>📅 On this day · ${now.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })}</h3>` + list.map(x => {
    const bits = [
      ...x.flights.map(f => `${modeTag('flight')}<b>${escapeHTML(f.from_city)} → ${escapeHTML(f.to_city)}</b> <small>${escapeHTML(f.flight_number)}</small>`),
      ...x.ground.map(g => `${modeTag(g.mode)}<b>${escapeHTML(g.from)} → ${escapeHTML(g.to)}</b>`),
      ...x.activities.map(a => `${modeTag(sportOf(a.sport))}${linkTo(a)}${a.distance ? ` <small>${fmtDist(a.distance, 1)}</small>` : ''}`),
      x.stay && `${modeTag('stay')}${escapeHTML(x.stay.hotel || x.stay.type || x.stay.place || 'Stay')}${x.stay.hotel && x.stay.place ? ` <small>${escapeHTML(x.stay.place)}</small>` : ''}`,
      x.song && `${modeTag('song')}${escapeHTML(x.song.artist)} – ${escapeHTML(x.song.name)}`,
      ...x.books.map(b => `${modeTag('book')}finished <i>${escapeHTML(b.title)}</i>`),
      ...(x.tickets || []).map(e => `${modeTag('ticket')}${escapeHTML(e.title)}${e.venue ? ` <small>${escapeHTML(e.venue)}</small>` : ''}`)
    ].filter(Boolean);
    const pics = x.photo_ids.length ? `<div class="story-strip">${x.photo_ids.map(id => `<a href="/api/photos/${id}/full" target="_blank" rel="noopener"><img src="/api/photos/${id}/thumb" alt="" loading="lazy"></a>`).join('')}` +
      `${x.photos > x.photo_ids.length ? `<small>${x.photos} photos</small>` : ''}</div>` : '';
    return `<div class="story-day"><h4>${x.day.slice(0, 4)} <small class="otd-ago">${x.years} year${x.years !== 1 ? 's' : ''} ago</small>` +
      ` <span>${x.towns.map(c => `${flagOf(c.country)}<a href="#" class="sp-link" onclick="event.preventDefault(); openCityReport(${c.id})">${escapeHTML(c.name)}</a>`).join(' · ')}</span>` +
      (x.trip ? `<small>${tripLink(x.trip)}</small>` : '') + `</h4>` +
      (bits.length ? `<ul>${bits.map(b => `<li>${b}</li>`).join('')}</ul>` : '') + pics + '</div>';
  }).join('') + '<p class="sp-note">Where you were on this date in the years before. It can go to the alerts channel every morning: ⚙️ Settings → On this day.</p></div>';
  hookLinks('on-this-day');
}

// A trip as a card: its cover photo (or its flags on a colour of its own), a sketch of its route, its name and numbers
function tripCard(t) {
  const hue = [...t.id].reduce((n, c) => n * 31 + c.charCodeAt(0), 7) % 360;
  const cover = t.cover != null ? `<img src="/api/photos/${encodeURIComponent(t.cover)}/thumb" alt="" loading="lazy">`
    : `<div class="tc-blank" style="--h:${hue}"><span>${t.countries.slice(0, 4).map(c => flagOf(c.cc).trim()).join(' ') || '🧭'}</span></div>`;
  const counts = [[t.flights, '✈️'], [t.ground, '🚆'], [t.activities, '🏃'], [t.photos, '📷']].filter(([n]) => n).map(([n, i]) => `${i} ${n}`).join(' · ');
  return `<a class="trip-card" href="#trip=${dayId(t.id)}" onclick="event.preventDefault(); openTrip('${dayId(t.id)}')">` +
    `<div class="tc-pic">${cover}${routeSketch(t.route)}<span class="tc-days">${t.days} day${t.days !== 1 ? 's' : ''}</span></div>` +
    `<div class="tc-body"><b>${t.countries.length ? t.countries.slice(0, 4).map(c => flagOf(c.cc).trim()).join('') + ' ' : ''}${escapeHTML(t.name)}${t.work?.length ? ' 💼' : ''}</b>` +
    `<small>${tripRange(t.start, t.end)}</small><small>${t.towns.slice(0, 3).map(c => escapeHTML(c.name)).join(' · ')}</small>${counts ? `<small class="tc-counts">${counts}</small>` : ''}</div></a>`;
}

// the route as a small drawing: the town of each day, joined, in the trip's own shape
function routeSketch(route) {
  if (!route?.length) return '';
  const W = 84, H = 56, P = 6, k = Math.cos((route.reduce((n, p) => n + p[0], 0) / route.length) * Math.PI / 180);
  const xs = route.map(p => p[1] * k), ys = route.map(p => -p[0]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)], span = Math.max(x1 - x0, y1 - y0, 1e-6);
  const f = Math.min((W - 2 * P) / span, (H - 2 * P) / span);
  const pt = i => [P + (xs[i] - x0) * f + (W - 2 * P - (x1 - x0) * f) / 2, P + (ys[i] - y0) * f + (H - 2 * P - (y1 - y0) * f) / 2].map(v => v.toFixed(1));
  const pts = route.map((_, i) => pt(i));
  return `<svg class="tc-route" viewBox="0 0 ${W} ${H}" aria-hidden="true">` +
    (pts.length > 1 ? `<polyline points="${pts.map(p => p.join(',')).join(' ')}"/>` : '') +
    `<circle cx="${pts[0][0]}" cy="${pts[0][1]}" r="2.6"/>${pts.length > 1 ? `<circle cx="${pts[pts.length - 1][0]}" cy="${pts[pts.length - 1][1]}" r="2.6" class="end"/>` : ''}</svg>`;
}

async function openTrip(id) {
  const [d, list] = await Promise.all([fetch(`/api/trips/${id}`).then(r => (r.ok ? r.json() : null)).catch(() => null), loadTrips()]);
  tripsByDay = list;
  if (!d) return toast('No such trip', 'error');
  tripShown = d;
  document.querySelectorAll('.tab[data-tab]').forEach(b => b.classList.toggle('active', b.dataset.tab === 'trips'));
  document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
  document.getElementById('tab-trip').classList.add('active');
  pageAddress(`#trip=${id}`);
  renderTrip();
  window.scrollTo(0, 0);
  if (d.roads_pending) setTimeout(() => tripShown === d && location.hash === `#trip=${id}` && refreshTripMap(id), 20000);
}

// --- getting ready for the coming trips (prep.js on the server) ---

let comingAsked = null;
const loadComing = (fresh = false) => (comingAsked = !fresh && comingAsked ? comingAsked : fetch('/api/coming').then(r => (r.ok ? r.json() : [])).catch(() => []));

async function renderComing() {
  const box = document.getElementById('coming-trips');
  const list = await loadComing(true);
  if (!box || !list.length) return;
  box.innerHTML = `<div class="chart-section"><h3>Coming trips <a class="sp-link inline" style="font-size:13px;font-weight:400" href="/today" title="Today and tomorrow with booking codes and addresses, for your phone; opens without a connection">📱 Today page</a></h3>${list.map(t => prepBlock(t, true)).join('')}` +
    '<p class="sp-note">What is booked, and what is still missing: a check-in to-do for a flight (one per journey; done or set aside counts), a bed for every night, the way there and back. ' +
    'Every morning at 07:30 what is missing and not yet a to-do goes to the alerts channel. Weather: Open-Meteo\'s forecast, once the trip is within 16 days.</p></div>';
  hookPrep(box);
}

async function renderTripPrep(id) {
  const box = document.getElementById('trip-prep');
  const t = (await loadComing(true)).find(x => x.id === id);
  if (!box || !t) return;
  box.innerHTML = `<div class="chart-section"><h3>Getting ready</h3>${prepBlock(t, false)}</div>`;
  hookPrep(box);
}

// one coming trip: its bookings, what is missing (with a link that makes the Things to-do, in ✈️ Travel), its open
// to-dos, the weather and the climbs near where you stay
function prepBlock(t, withTitle) {
  const today = new Date().toISOString().slice(0, 10), days = Math.round((Date.parse(t.start) - Date.parse(today)) / 864e5);
  const when = days > 0 ? `in ${days} day${days > 1 ? 's' : ''}` : 'now';
  const thingsLink = m => `things:///add?${new URLSearchParams({ title: m.text, when: m.when > today ? m.when : 'today', list: '✈️ Travel',
    notes: `${t.name}, ${tripRange(t.start, t.end)} (from Cairn)` }).toString().replace(/\+/g, '%20')}`;
  const badge = f => (!f.checkin ? '<span class="prep-bad">no check-in to-do</span>'
    : `<span class="prep-ok" title="${escapeHTML(f.checkin.title)}">${f.checkin.status === 'done' ? '✓ checked in' : f.checkin.status === 'open' ? 'check-in to-do' : 'check-in set aside'}${f.checkin.with ? ` (with ${escapeHTML(f.checkin.with)})` : ''}</span>`);
  const ahead = d => (d || '').slice(0, 10) >= today;  // a trip under way: only what is still to come
  // one list by day: the day's flights and rides by time, then where you sleep from that night (and a car picked up)
  const nights = (a, b) => Math.round((Date.parse(b || a) - Date.parse(a)) / 864e5);
  const hhmm = d => /\d\d:\d\d/.test(d.slice(11, 16)) ? `<small class="prep-time">${d.slice(11, 16)}</small> ` : '';
  const items = [
    ...t.flights.filter(f => ahead(f.date)).map(f => [f.date, `✈️ ${hhmm(f.date)}<b>${escapeHTML(f.flight_number || '')}</b> ${escapeHTML(f.from_city || f.from)} → ${escapeHTML(f.to_city || f.to)} ${badge(f)}`]),
    ...t.ground.filter(g => ahead(g.date)).map(g => [g.date, `${modeTag(g.mode)}${hhmm(g.date)}${escapeHTML(g.from)} → ${escapeHTML(g.to)}`]),
    ...t.stays.filter(x => ahead(x.end || x.start)).map(s => { const n = nights(s.start, s.end);
      return [`${s.start} 99`, `🏨 <b>${escapeHTML(s.hotel || s.type || 'Stay')}</b> ${escapeHTML(s.place || '')} <small>${n ? `${n} night${n > 1 ? 's' : ''}` : ''}${s.provider ? ` · ${escapeHTML(s.provider)}` : ''}${paidNote(s)}</small>`]; }),
    ...t.cars.filter(c => ahead(c.end || c.start)).map(c => [`${c.start} 98`, `${rentalIcon(c)} ${rentalName(c)} <small>${escapeHTML(c.place || '')} · until ${fmtDayName(c.end || c.start)}${c.provider ? ` · ${escapeHTML(c.provider)}` : ''}</small>`])]
    .sort((a, b) => a[0].localeCompare(b[0]));
  const byDay = [];
  for (const [when, html] of items) {
    const day = when.slice(0, 10), last = byDay[byDay.length - 1];
    if (last && last.day === day) last.items.push(html); else byDay.push({ day, items: [html] });
  }
  const dayRow = d => `<li class="prep-day"><span class="prep-date">${fmtDayName(d.day)}</span><span class="prep-items">${d.items.map(x => `<span>${x}</span>`).join('')}</span></li>`;
  const SHOWN = withTitle ? 4 : 8;  // the rest folded: the coming trips' list stays short
  const rows = [...byDay.slice(0, SHOWN).map(dayRow),
    ...(byDay.length > SHOWN ? [`<li><details class="prep-more"><summary>${byDay.length - SHOWN} more day${byDay.length - SHOWN > 1 ? 's' : ''}</summary><ul class="prep-list">${byDay.slice(SHOWN).map(dayRow).join('')}</ul></details></li>`] : [])];
  const missing = t.missing.map(m => `<li class="prep-missing" data-key="${escapeHTML(m.key)}">⚠️ ${escapeHTML(m.text)} ` +
    (m.todo ? '<span class="prep-ok">already a to-do</span>' : `<a href="${thingsLink(m)}">Add to Things</a>`) +
    ` <button class="btn btn-ghost" data-prep-no title="Not needed (staying with friends, booked elsewhere)">Not needed</button></li>`).join('');
  const weather = t.weather.length ? `<div class="prep-weather">${t.weather.slice(0, 16).map(w => { const [icon, word] = skyOf(w.code);
    return `<span title="${escapeHTML(w.place)}: ${word}, ${fmtTemp(w.tmin)}–${fmtTemp(w.tmax)}${w.rain ? `, ${w.rain} mm` : ''}"><small>${new Date(w.day + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric' })}</small>${icon}<b>${fmtTemp(w.tmax)}</b>${w.rain >= 1 ? `<small>${Math.round(w.rain)} mm</small>` : ''}</span>`; }).join('')}</div>` : '';
  const climbs = t.climbs.length ? `<p class="prep-line">⛰️ Climbs near your stays you have not ridden: ${t.climbs.map(c =>
    `<a href="#" class="sp-link inline" onclick="event.preventDefault(); openClimb('${c.id}')">${escapeHTML(c.name)}</a> <small>${c.km} km` +
    (c.from ? ` · <a href="/api/climbs/${encodeURIComponent(c.id)}/gpx?${new URLSearchParams({ from: c.from.at.join(','), name: c.from.name || '' })}" download ` +
      `title="A bike route from ${escapeHTML(c.from.name || 'your stay')} to the top and back (OpenStreetMap), for your bike computer">GPX</a>` : '') + '</small>').join(' · ')}</p>` : '';
  const saved = t.saved?.length ? `<p class="prep-line">⭐ Saved places nearby: ${t.saved.map(p =>
    `${safeUrl(p.url) ? `<a href="${safeUrl(p.url)}" target="_blank" rel="noopener">${escapeHTML(p.name)}</a>` : escapeHTML(p.name)} <small>${p.km} km${p.list && p.list !== 'Starred' ? ` · ${escapeHTML(p.list)}` : ''}</small>`).join(' · ')}</p>` : '';
  const todos = t.todos.length ? `<p class="prep-line">✅ To-dos: ${t.todos.map(td => escapeHTML(td.title)).join(' · ')}</p>` : '';
  return `<div class="prep-trip">${withTitle ? `<h4>${tripFlags(t)} ${tripLink(t)} <small>${tripRange(t.start, t.end)} · ${when}</small></h4>` : ''}` +
    `${missing ? `<ul class="prep-list">${missing}</ul>` : '<p class="prep-line prep-ok">Nothing missing</p>'}` +
    `<ul class="prep-list">${rows.join('')}</ul>${weather}${todos}${saved}${climbs}</div>`;
}

function hookPrep(box) {
  box.querySelectorAll('[data-prep-no]').forEach(b => b.addEventListener('click', () => {
    const li = b.closest('[data-key]');
    fetch('/api/suggestions/dismiss', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: li.dataset.key }) }).then(() => li.remove());
  }));
}

// The cover: one of the trip's photos, picked from all of them (or Cairn's own choice again)
function pickCover() {
  const d = tripShown, id = dayId(d.id);
  let box = document.getElementById('cover-pick');
  if (!box) { box = Object.assign(document.createElement('div'), { id: 'cover-pick', className: 'modal-backdrop' }); document.body.appendChild(box); }
  const ids = (d.photos || []).filter(p => !p[4]).map(p => p[0]);
  box.innerHTML = `<div class="modal cover-modal"><h3>Cover photo</h3><p>Pick the photo for the top of the trip's page and its card.</p>` +
    `<div class="cover-grid">${ids.map(p => `<button data-photo="${escapeHTML(String(p))}"><img src="/api/photos/${encodeURIComponent(p)}/thumb" alt="" loading="lazy"></button>`).join('')}</div>` +
    '<div class="modal-actions"><button class="btn btn-ghost" data-auto>Let Cairn choose</button><button class="btn btn-ghost" data-close>Close</button></div></div>';
  box.classList.add('open');
  const set = async photo => {
    const r = await fetch(`/api/trips/${id}/cover`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ photo }) });
    if (!r.ok) return toast('The cover was not saved', 'error');
    box.classList.remove('open');
    tripList = null;
    tripsByDay = await loadTrips();
    renderTrip();
  };
  box.querySelectorAll('[data-photo]').forEach(b => b.addEventListener('click', () => set(b.dataset.photo)));
  box.querySelector('[data-auto]').addEventListener('click', () => set(null));
  box.querySelector('[data-close]').addEventListener('click', () => box.classList.remove('open'));
  box.onclick = e => { if (e.target === box) box.classList.remove('open'); };
}

// the roads looked up meanwhile: the map again
async function refreshTripMap(id) {
  const d = await fetch(`/api/trips/${id}`).then(r => (r.ok ? r.json() : null)).catch(() => null);
  if (!d || tripShown?.id !== id) return;
  tripShown = d;
  drawTripMap(d, true);
  if (d.roads_pending) setTimeout(() => location.hash === `#trip=${id}` && refreshTripMap(id), 30000);
}

function closeTrip() {
  history.replaceState(null, '', location.pathname + location.search);
  document.querySelector('.tab[data-tab="trips"]').click();
}

// The trip on the big map: its period chosen there
function tripOnMap() {
  const d = tripShown;
  document.querySelector('.tab[data-tab="map"]').click();
  const sel = document.getElementById('p-trip'), i = journeys.findIndex(j => j.start === d.start);
  if (sel && i >= 0) { sel.value = i; sel.dispatchEvent(new Event('change')); }
}

function renderTrip() {
  const d = tripShown;
  const plural = (n, w) => `${n.toLocaleString()} ${w}${n !== 1 ? 's' : ''}`;
  document.getElementById('trip-title').innerHTML = `${tripFlags(d)} ${escapeHTML(d.name)}`;
  const cover = tripsByDay.find(t => t.id === d.id)?.cover;
  const id = dayId(d.id);
  document.getElementById('trip-export').innerHTML = [['kml', '🌍 KML', 'For Google Earth and Google My Maps: every line and stay'],
    ['gpx', '🧭 GPX', 'For a GPS, a bike computer or a map app: a track per line'],
    ['html', '🔗 Page to share', 'One web page with the map and day by day; no stays\' names, bookings, prices, health or photos']]
    .map(([f, t, sub]) => `<a href="/api/trips/${id}/export/${f}" download>${t}<small>${sub}</small></a>`).join('');
  document.getElementById('trip-sub').textContent = `${tripRange(d.start, d.end)} · ${plural(d.days, 'day')}` +
    (d.countries.length ? ` · ${d.countries.map(c => `${c.cc} ${c.days} d`).join(', ')}` : '') +
    (d.work?.length ? ` · 💼 ${d.work.join('; ')}` : '');  // from your calendars
  const card = (label, value, sub = '') => (!value || value === '0' ? '' : `<div class="stat-card"><div class="label">${label}</div><div class="value">${value}</div>` +
    (sub ? `<div class="sub">${sub}</div>` : '') + '</div>');
  const section = (title, body, note = '', cls = '') => `<div class="chart-section ${cls}"><h3>${title}</h3><div class="sp-scroll">${body}</div>` +
    (note ? `<p class="sp-note">${note}</p>` : '') + '</div>';
  const table = (head, rows) => `<table class="sp-table"><thead><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>`;
  const city = c => `<a href="#" class="sp-link inline" onclick="event.preventDefault(); openCityReport(${c.id})">${escapeHTML(c.name)}</a>`;
  const stays = d.stays.filter(s => s.what !== 'car'), cars = d.stays.filter(s => s.what === 'car');
  const road = d.moves.filter(m => m.kind !== 'move').reduce((n, m) => n + m.km, 0);
  const flownKm = d.flights.reduce((n, f) => n + (f.distance || 0), 0), groundKm = d.ground.reduce((n, g) => n + (g.distance || 0), 0);
  const actKm = d.activities.reduce((n, a) => n + (a.distance || 0), 0);
  const climbed = allClimbs.map(c => ({ c, rides: (c.rides || []).filter(r => r.date >= d.start && r.date <= d.end) })).filter(x => x.rides.length);

  let html = (cover != null ? `<div class="trip-hero"><img src="/api/photos/${encodeURIComponent(cover)}/full" alt="">` +
      `<div class="th-text"><h1>${escapeHTML(d.name)}</h1><p>${tripFlags(d)} ${tripRange(d.start, d.end)} · ${plural(d.days, 'day')}</p></div>` +
      (d.photo_ids.length ? '<button class="btn btn-ghost th-change" onclick="pickCover()">🖼️ Change cover</button>' : '') + '</div>'
      : (d.photo_ids.length ? '<p class="sp-note" style="margin-top:-8px"><a href="#" class="sp-link" onclick="event.preventDefault(); pickCover()">🖼️ Choose a cover photo</a></p>' : '')) +
    `<div class="chart-section" style="padding:0;overflow:hidden"><div id="trip-map" class="mini-map" style="height:440px"></div></div>` +
    '<div class="stat-cards">' +
    card('Days', d.days, `${plural(d.nights, 'night')} in stays`) +
    card('Towns', d.towns.length ? d.towns.length + (d.towns.length >= 6 ? '+' : '') : '', d.towns.slice(0, 3).map(c => escapeHTML(c.name)).join(', ')) +
    card('Flights', d.flights.length, `${Math.round(dist(flownKm)).toLocaleString()} ${DU()}`) +
    card('Trains, buses, ferries', d.ground.length, `${Math.round(dist(groundKm)).toLocaleString()} ${DU()}`) +
    card(cars.length ? 'Driven' : 'By road', road ? `${Math.round(dist(road)).toLocaleString()} ${DU()}` : '', cars.length ? plural(cars.length, 'rental car') : 'between photos and stays') +
    card('Activities', d.activities.length, `${Math.round(dist(actKm)).toLocaleString()} ${DU()}`) +
    card('Photos', d.photo_ids.length.toLocaleString()) +
    (d.spending?.priced ? card('Spent on stays', `€${d.spending.eur.toLocaleString()}`, `€${d.spending.perNight} a night · ${d.spending.priced} of ${d.spending.stays} stays with a price`) : '') +
    (d.spending?.card ? card('Paid by card and cash', `€${d.spending.card.eur.toLocaleString()}`, `${d.spending.card.payments} payment${d.spending.card.payments !== 1 ? 's' : ''} on the trip's days (your bank)`) : '') +
    card('Sleep', d.body?.sleep ? hm(d.body.sleep) : '', [d.body.score ? `score ${Number(d.body.score)}` : '', d.body.sleep_before ? `${hm(d.body.sleep_before)} the month before` : ''].filter(Boolean).join(' · ')) +
    card('Resting heart rate', d.body?.rhr ? `${Number(d.body.rhr)} bpm` : '', d.body.rhr_before ? `${Number(d.body.rhr_before)} the month before` : '') + '</div>';

  const byId = (list, id) => list.find(x => x.id === id);
  const bodyOf = b => (b ? [b.sleep ? `😴 ${hm(b.sleep)}${b.score ? ` <small>score ${b.score}</small>` : ''}` : '', b.rhr ? `❤️ ${b.rhr} bpm` : ''].filter(Boolean).join('<br>') : '');
  const withBody = d.dayList.some(x => x.body);
  html += tripStory(d);
  html += section('Days at a glance', table(['Day', 'Where', 'How you moved', 'What you did', 'Slept', ...(withBody ? ['Sleep, heart'] : [])], d.dayList.map(x => {
    const moved = [
      ...x.flights.map(id => byId(d.flights, id)).map(f => `${modeTag('flight')}${escapeHTML(f.from)} → ${escapeHTML(f.to)}`),
      ...x.ground.map(id => byId(d.ground, id)).map(g => `${modeTag(g.mode)}${escapeHTML(g.from)} → ${escapeHTML(g.to)}`),
      x.road ? `${(c => (c ? rentalIcon(c) : '🛣️'))(cars.find(c => x.day >= c.start && x.day <= (c.end || c.start)))} ${Math.round(dist(x.road))} ${DU()}` : ''
    ].filter(Boolean).join('<br>');
    const did = [...x.activities.map(id => byId(d.activities, id)).map(a => linkTo(a) + (a.weather ? `<small>${weatherText(a.weather, true)}</small>` : '')),
      ...(d.tickets || []).filter(e => e.day === x.day).map(e => `🎟️ ${escapeHTML(e.title)}`),
      d.code?.byDay[x.day] ? `💻 ${d.code.byDay[x.day]} commit${d.code.byDay[x.day] !== 1 ? 's' : ''}` : '',
      x.photos ? `📷 ${x.photos}` : ''].filter(Boolean).join('<br>');
    const s = x.stay != null && byId(d.stays, x.stay);
    return `<tr><th>${fmtDate(x.day)}<small>${new Date(x.day + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short' })}</small></th>` +
      `<td>${x.towns.map(c => `${flagOf(c.country)}${city(c)}`).join('<br>')}</td><td>${moved}</td><td>${did}</td>` +
      `<td>${s ? `🏨 ${escapeHTML(s.hotel || s.type || s.place || '')}<small>${escapeHTML(s.provider || '')}</small>` : ''}</td>` +
      (withBody ? `<td>${bodyOf(x.body)}</td>` : '') + '</tr>';
  })), 'Where: the towns your flights, trains, stays, activities, photos and Timeline put you in that day. 🛣️ moves between photos, activities and stays of 10 km or more, along the roads (🚗 with a rental car). ' +
    'Weather on rides: Open-Meteo\'s history at the start, over the ride\'s hours. Sleep, heart: from Garmin, the night before that day and the day\'s resting heart rate.', 'glance');
  if (d.towns.length) html += section('Towns', `<p>${d.towns.map(c => `${flagOf(c.country)}${city(c)} <small>${plural(c.days, 'day')}</small>`).join(' · ')}</p>`);
  if (stays.length || cars.length) {
    // whether you still pay (tripmail reads it from the booking email, or you say): only when a row has something
    const paidCol = d.stays.some(s => paidCell(s));
    html += section('Stays and rental cars', table(['When', 'Nights', 'Where', 'Booked', ...(paidCol ? ['Paid'] : [])], d.stays.map(s =>
      `<tr><th>${s.what === 'car' ? rentalIcon(s) : '🏨'} ${tripRange(s.start, s.end)}</th><td>${nights(s)}${awayNote(s)}</td>` +
      `<td><b>${escapeHTML(s.hotel || s.type || (s.what === 'car' ? rentalName(s) : 'Stay'))}</b><small>${escapeHTML(s.place || '')}</small></td>` +
      `<td>${escapeHTML(s.provider || '')}</td>${paidCol ? `<td>${paidCell(s)}</td>` : ''}</tr>`)) + owedNote(d.owed));
  }
  if (d.flights.length) {
    html += section('Flights', table(['When', 'Flight', 'Route', DU()], d.flights.map(f =>
      `<tr><th>${fmtDate(f.date)}</th><td><b>${escapeHTML(f.flight_number || '')}</b><small>${airlineLink(f.airline)}</small></td>` +
      `<td>${escapeHTML(f.from_city || f.from)} (${escapeHTML(f.from)}) → ${escapeHTML(f.to_city || f.to)} (${escapeHTML(f.to)})</td><td>${f.distance ? Math.round(dist(f.distance)).toLocaleString() : ''}</td></tr>`)));
  }
  if (d.ground.length) {
    html += section('Trains, buses and ferries', table(['When', '', 'Route', DU()], d.ground.map(g =>
      `<tr><th>${fmtDate(g.date)}</th><td>${modeTag(g.mode)}</td>` +
      `<td>${escapeHTML(g.from)} → ${escapeHTML(g.to)}</td><td>${g.distance ? Math.round(dist(g.distance)).toLocaleString() : ''}</td></tr>`)));
  }
  if (d.activities.length) {
    html += section('Sports activities', table(['When', 'Activity', DU(), 'Climb'], d.activities.map(a =>
      `<tr><th>${fmtDate(a.date)}</th><td>${linkTo(a)}<small>${escapeHTML(a.sport || '')}</small></td>` +
      `<td>${(Math.round(dist(a.distance || 0) * 10) / 10).toLocaleString()}</td><td>${a.elevation ? fmtHeight(a.elevation) : ''}</td></tr>`)));
  }
  if (d.music?.plays) html += musicSection(d.music, 'Soundtrack', 'what you played on Last.fm from the first day to the last');
  if (d.tickets?.length) {
    html += section('Tickets', table(['When', 'What', 'Where'], d.tickets.map(e =>
      `<tr><th>${fmtDate(e.day)}${e.time ? ` <small>${e.time}</small>` : ''}</th><td><b>${escapeHTML(e.title)}</b><small>${escapeHTML(e.org || '')}</small></td>` +
      `<td>${escapeHTML(e.venue || '')}</td></tr>`)), 'From your Apple Wallet: concerts, films, museums and events');
  }
  html += codeSection(d.code, 'Code', 'Your GitHub commits on the trip\'s days, by repository');
  if (d.books?.length) html += booksSection(d.books, 'Books finished', 'From your Goodreads export: where you slept that night, or the town you were in most that day');
  if (climbed.length) {
    html += section('Famous climbs', `<p>${climbed.map(({ c, rides }) => `⛰️ <a href="#" class="sp-link" onclick="event.preventDefault(); openClimb('${c.id}')">${escapeHTML(c.name)}</a>` +
      ` <small>${rides.map(r => fmtDate(r.date)).join(', ')}</small>`).join('<br>')}</p>`);
  }
  if (d.end >= new Date().toISOString().slice(0, 10)) html = '<div id="trip-prep"></div>' + html;  // a coming trip: getting ready first
  document.getElementById('trip-body').innerHTML = html;
  // whether a stay is paid, said by hand: kept, and the page drawn again with it
  document.querySelectorAll('#trip-body .paid-pick').forEach(pick => pick.addEventListener('change', async () => {
    const r = await fetch(`/api/stays/${pick.dataset.stay}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paid: pick.value }) }).catch(() => null);
    if (!r || !r.ok) return toast('Not saved', 'error');
    const again = await fetch(`/api/trips/${d.id}`).then(x => (x.ok ? x.json() : null)).catch(() => null);
    if (again && tripShown?.id === d.id) { tripShown = again; renderTrip(); }
  }));
  if (document.getElementById('trip-prep')) renderTripPrep(d.id);
  hookLinks('trip-body');
  paginateTables('trip-body');
  drawTripMap(d);
}

// The trip as a story, day after day, in the order things happened: flights, trains, buses and ferries, activities
// (with the weather), drives, and the photos taken in between as strips of thumbnails; then where you slept. Times are
// local: as booked for flights and trains, as recorded for activities, and for photos and drives from the clock in
// UTC, the zone guessed from the longitude.
const STRIP = 10;
function tripStory(d) {
  const local = (t, lon) => new Date((t + Math.round((lon || 0) / 15) * 3600) * 1000).toISOString().slice(0, 16);
  const at = s => (s || '').replace(' ', 'T').slice(0, 16);
  const ev = [];
  d.flights.forEach(f => ev.push({ at: at(f.date), html: `${modeTag('flight')}<b>${escapeHTML(f.from_city || f.from)} → ${escapeHTML(f.to_city || f.to)}</b> ` +
    `<small>${escapeHTML(f.flight_number || '')} ${escapeHTML(f.from)}–${escapeHTML(f.to)}${f.distance ? ` · ${fmtDist(f.distance)}` : ''}</small>` }));
  d.ground.forEach(g => ev.push({ at: at(g.date), html: `${modeTag(g.mode)}<b>${escapeHTML(g.from)} → ${escapeHTML(g.to)}</b> ` +
    `<small>${[g.service, g.arrival ? `until ${g.arrival.slice(11, 16)}` : '', g.distance ? fmtDist(g.distance) : ''].filter(Boolean).map(escapeHTML).join(' · ')}</small>` }));
  d.activities.forEach(a => ev.push({ at: at(a.date), html: `${modeTag(sportOf(a.sport))}${linkTo(a)} <small>${[a.distance ? fmtDist(a.distance, 1) : '',
    a.elevation ? '↑' + fmtHeight(a.elevation) : '', a.moving_time ? hm(a.moving_time) : ''].filter(Boolean).join(' · ')}` +
    `${a.weather ? ` · ${weatherText(a.weather, true)}` : ''}</small>` }));
  d.moves.filter(m => m.kind !== 'move').forEach(m => ev.push({ at: local(m.t0, m.from[1]), html: `${m.kind === 'drive' ? (m.by === 'scooter' ? `${modeTag('scooter')}Rode` : `${modeTag('car')}Drove`) : `${modeTag('road')}By road`} <small>${fmtDist(m.km)}</small>` }));
  (d.photos || []).forEach(p => ev.push({ at: local(p[1], p[3]), photo: p }));
  const stays = d.stays.filter(s => s.what !== 'car');
  const days = {};
  ev.forEach(e => (days[e.at.slice(0, 10)] = days[e.at.slice(0, 10)] || []).push(e));
  const strip = list => `<div class="story-strip">${list.map((p, i) => `<a href="/api/photos/${p[0]}/full" target="_blank" rel="noopener"${i >= STRIP ? ' hidden' : ''} ` +
    `title="${p[4] ? 'Video' : 'Photo'}, ${local(p[1], p[3]).slice(11)}"><img src="/api/photos/${p[0]}/thumb" alt="" loading="lazy">${p[4] ? '<span>🎬</span>' : ''}</a>`).join('')}` +
    (list.length > STRIP ? `<button class="btn btn-ghost" onclick="this.parentNode.querySelectorAll('a[hidden]').forEach(a => a.hidden = false); this.remove()">+${list.length - STRIP} more</button>` : '') + '</div>';
  let html = '';
  d.dayList.forEach(x => {
    const items = (days[x.day] || []).sort((a, b) => a.at.localeCompare(b.at));
    const night = stays.find(s => s.start <= x.day && (s.end || s.start) > x.day);
    if (!items.length && !night) return;
    let body = '', photos = [];
    const flush = () => { if (photos.length) body += `<li class="story-photos"><span class="story-time">${photos[0][5]}</span>${strip(photos)}</li>`; photos = []; };
    items.forEach(e => {
      if (e.photo) { photos.push([...e.photo.slice(0, 5), e.at.slice(11)]); return; }
      flush();
      body += `<li><span class="story-time">${escapeHTML(e.at.slice(11))}</span>${e.html}</li>`;
    });
    flush();
    if (night) body += `<li><span class="story-time">night</span>${modeTag('stay')}${escapeHTML(night.hotel || night.type || night.place || 'Stay')} <small>${escapeHTML([night.place, night.provider].filter(Boolean).join(' · '))}</small></li>`;
    const b = x.body;
    html += `<div class="story-day"><h4>${new Date(x.day + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })}` +
      ` <span>${x.towns.map(c => `${flagOf(c.country)}<a href="#" class="sp-link" onclick="event.preventDefault(); openCityReport(${c.id})">${escapeHTML(c.name)}</a>`).join(' · ')}</span>` +
      (b || d.music?.days?.[x.day] ? `<small>${[d.music?.days?.[x.day] ? `🎵 ${escapeHTML(d.music.days[x.day].top.artist)} – ${escapeHTML(d.music.days[x.day].top.name)}` : '',
        b?.sleep ? `😴 ${hm(b.sleep)}${b.score ? ` (${b.score})` : ''}` : '', b?.rhr ? `❤️ ${b.rhr}` : ''].filter(Boolean).join(' · ')}</small>` : '') +
      `</h4><ul>${body}</ul></div>`;
  });
  return html ? `<div class="chart-section"><h3>Day by day</h3>${html}<p class="sp-note">In the order it happened. Times are local: as booked for flights and trains, ` +
    `as recorded for activities; for photos and drives guessed from the longitude. Click a photo for the whole of it. 🎵 the track you played most that day (Last.fm), 😴 sleep the night before (Garmin's score), ❤️ resting heart rate.</p></div>` : '';
}

// The trip's journal: its page on white, light theme, every photo of the day by day shown (up to JOURNAL_PHOTOS a
// stretch) and loaded, then the browser's print dialog (where it can be saved as a PDF); all as it was afterwards
const JOURNAL_PHOTOS = 24;
async function printJournal() {
  const root = document.documentElement, theme = root.dataset.theme, shown = [];
  document.querySelectorAll('#trip-body .story-strip').forEach(s => [...s.querySelectorAll('a[hidden]')].slice(0, JOURNAL_PHOTOS - STRIP).forEach(a => { a.hidden = false; shown.push(a); }));
  const imgs = [...document.querySelectorAll('#trip-body img')];
  imgs.forEach(i => { i.loading = 'eager'; });
  toast('Getting the journal ready…');
  await Promise.race([Promise.all(imgs.map(i => (i.complete ? null : new Promise(r => { i.onload = i.onerror = r; })))), new Promise(r => setTimeout(r, 15000))]);
  root.dataset.theme = 'light';
  const box = document.getElementById('trip-map');
  Object.assign(box.style, { width: '680px', height: '360px' });  // as wide as the paper: its tiles loaded before the dialog
  drawTripMap(tripShown);
  await new Promise(r => setTimeout(r, 2500));
  const done = () => {
    window.removeEventListener('afterprint', done);
    if (theme) root.dataset.theme = theme; else delete root.dataset.theme;
    shown.forEach(a => { a.hidden = true; });
    Object.assign(box.style, { width: '', height: '' });
    drawTripMap(tripShown);
  };
  window.addEventListener('afterprint', done);
  setTimeout(() => window.print(), 300);
}

// printing (the 🖨️ button or the browser's): the map as wide as the paper, around the trip again
const refitTripMap = () => { if (tripMap && document.getElementById('tab-trip').classList.contains('active')) { tripMap.invalidateSize(); if (tripMap.fitTo) tripMap.fitBounds(tripMap.fitTo, { padding: [24, 24], maxZoom: 12 }); } };
window.addEventListener('beforeprint', refitTripMap);
window.addEventListener('afterprint', refitTripMap);

// The books you finished (Goodreads), for a trip's or a town's page: when, the book, where
function booksSection(books, title, what) {
  return `<div class="chart-section"><h3>${title} · ${books.length}</h3><div class="sp-scroll"><table class="sp-table"><thead><tr><th>Finished</th><th>Book</th><th>Where</th></tr></thead><tbody>` +
    books.map(b => `<tr><th>${fmtDate(b.finished)}${b.started && b.started < b.finished ? `<small>started ${fmtDate(b.started)}</small>` : ''}</th><td><b>${escapeHTML(b.title)}</b><small>${escapeHTML(b.author || '')}${b.rating ? ' · ' + '★'.repeat(b.rating) : ''}</small></td>` +
      `<td>${b.town ? `${flagOf(b.town.country)}${escapeHTML(b.town.name)}` : ''}${b.stay ? `<small>${escapeHTML(b.stay)}</small>` : ''}</td></tr>`).join('') +
    `</tbody></table></div><p class="sp-note">${what}</p></div>`;
}

// Top artists and tracks (Last.fm), for a trip's or a town's page
function musicSection(m, title, what) {
  const list = rows => `<ol class="music-list">${rows.join('')}</ol>`;
  return `<div class="chart-section"><h3>${title} · ${m.plays.toLocaleString()} plays</h3><div class="music-cols">` +
    `<div><h4>Artists</h4>${list(m.artists.map(a => `<li>${escapeHTML(a.name)} <small>${a.plays}</small></li>`))}</div>` +
    `<div><h4>Tracks</h4>${list(m.tracks.map(t => `<li>${escapeHTML(t.name)} <small>${escapeHTML(t.artist)} · ${t.plays}</small></li>`))}</div>` +
    `</div><p class="sp-note">${what}.</p></div>`;
}

function drawTripMap(d, keepView = false) {
  const view = keepView && tripMap ? { c: tripMap.getCenter(), z: tripMap.getZoom() } : null;
  if (tripMap) { tripMap.remove(); tripMap = null; }
  const box = document.getElementById('trip-map');
  if (!box) return;
  box.dataset.basemap = BASEMAPS[prefs.basemap] ? prefs.basemap : 'auto';
  tripMap = L.map(box, { zoomControl: true, attributionControl: true, worldCopyJump: true });
  toneMap(tripMap);
  addBasemap(tripMap, box, { latin: true });
  const st = lineStyle(), col = k => mapVar('--' + k), bounds = [], local = [];  // local: the trip's own area, without the flights there
  // moves first, under the rest: along the roads solid, the short ones dotted
  d.moves.forEach(m => {
    const pts = m.path ? decodePath(m.path) : [m.from, m.to];
    const drive = m.kind === 'drive', roadway = !!m.path;
    L.polyline(pts, { color: drive ? col('car') : roadway ? col('timeline') : col('photo'), weight: (roadway ? 3 : 1.5) * st.w,
      opacity: roadway ? 0.85 : 0.6, dashArray: roadway ? null : '2 6' })
      .bindPopup(`<b>${drive ? (m.by === 'scooter' ? '🛵 Ride' : '🚗 Drive') : roadway ? '🛣️ By road' : '📍 Moved'}</b> · ${Math.round(dist(m.km) * 10) / 10} ${DU()}<br>` +
        `<small>${fmtDate(new Date(m.t0 * 1000).toISOString().slice(0, 10))} ${new Date(m.t0 * 1000).toISOString().slice(11, 16)}–${new Date(m.t1 * 1000).toISOString().slice(11, 16)} UTC` +
        `${roadway ? ', the likeliest road route' : ''}</small>`).addTo(tripMap);
    pts.forEach(p => bounds.push(p));
    if (m.km < 300) pts.forEach(p => local.push(p));
  });
  d.flights.forEach(f => {
    const a = allAirports[f.from], z = allAirports[f.to];
    if (!a || !z) return;
    L.polyline(greatCircle(a.lat, a.lon, z.lat, z.lon), { color: col('accent'), weight: 2 * st.w, opacity: 0.8 })
      .bindPopup(`<b>✈️ ${escapeHTML(f.flight_number || '')} ${f.from} → ${f.to}</b><br><small>${fmtDate(f.date)}</small>`).addTo(tripMap);
    bounds.push([a.lat, a.lon], [z.lat, z.lon]);
  });
  const gids = new Set(d.ground.map(g => g.id));
  allTrips.filter(g => gids.has(g.id) && g.from_lat != null && g.to_lat != null).forEach(g => {
    const pts = g.path ? decodePath(g.path) : [[g.from_lat, g.from_lon], [g.to_lat, g.to_lon]];
    L.polyline(pts, { color: col(['train', 'bus', 'ferry', 'hitch', 'drive', 'cable'].includes(g.mode) ? g.mode : 'bus'), weight: 3 * st.w, opacity: 0.9, dashArray: g.path ? null : '6 6' })
      .bindPopup(`<b>${(groundModes[g.mode] || '🚌').split(' ')[0]} ${escapeHTML(g.from)} → ${escapeHTML(g.to)}</b><br><small>${fmtDate(g.date)}</small>`).addTo(tripMap);
    pts.forEach(p => { bounds.push(p); local.push(p); });
  });
  const aids = new Set(d.activities.map(a => a.id));
  allActivities.filter(a => aids.has(a.id) && a.pts).forEach(a => {
    const pts = [];
    for (let i = 0; i < a.pts.length; i += 2) pts.push([a.pts[i], a.pts[i + 1]]);
    L.polyline(pts, { color: col(a.kind || 'sport'), weight: 2.5 * st.w, opacity: Math.min(1, 0.85 * st.o) })
      .bindPopup(`<b>${escapeHTML(a.name || a.sport || '')}</b><br><small>${fmtDate(a.date)}</small><br>` +
        `<a href="#activity=${a.id}" class="popup-link" onclick="event.preventDefault(); openActivity('${a.id}')">Open its page →</a>`).addTo(tripMap);
    bounds.push(pts[0], pts[pts.length - 1]); local.push(pts[0], pts[pts.length - 1]);
  });
  d.stays.filter(s => s.lat != null).forEach(s => {
    L.circleMarker([s.lat, s.lon], { radius: 7 * st.r, color: '#fff', weight: 1.5, fillColor: col(s.what === 'car' ? 'car' : 'stay'), fillOpacity: 0.95 })
      .bindPopup(`<b>${s.what === 'car' ? rentalIcon(s) : '🏨'} ${escapeHTML(s.hotel || s.type || s.place || '')}</b><br><small>${tripRange(s.start, s.end)} · ${escapeHTML(s.provider || '')}</small>`)
      .addTo(tripMap);
    bounds.push([s.lat, s.lon]); local.push([s.lat, s.lon]);
  });
  const ids = new Set(d.photo_ids), photos = (allPhotoPoints || []).filter(p => ids.has(p[0]));
  if (photos.length) {
    const group = L.markerClusterGroup({ showCoverageOnHover: false, maxClusterRadius: 40,
      iconCreateFunction: c => L.divIcon({ html: `<span>${c.getChildCount().toLocaleString()}</span>`, className: 'photo-cluster', iconSize: [30, 30] }) });
    const icon = L.divIcon({ className: 'photo-dot', iconSize: [10, 10] });
    group.addLayers(photos.map(p => L.marker([p[2], p[3]], { icon }).bindPopup(() => photoPopup(p), { maxWidth: 260, minWidth: 240 })));
    tripMap.addLayer(group);
  } else if (ids.size && allPhotoPoints === null) {
    loadPhotoPoints().then(() => tripShown === d && drawTripMap(d, true));
  }
  tripMap.fitTo = local.length || bounds.length ? L.latLngBounds(local.length ? local : bounds) : null;  // again for the page's width on paper
  if (view) tripMap.setView(view.c, view.z);
  else if (local.length || bounds.length) tripMap.fitBounds(L.latLngBounds(local.length ? local : bounds), { padding: [24, 24], maxZoom: 12 });
  else if (d.towns[0]) tripMap.setView([d.towns[0].lat || 0, d.towns[0].lon || 0], 8);
  setTimeout(() => tripMap && tripMap.invalidateSize(), 50);
}

window.addEventListener('load', () => {
  document.querySelectorAll('.tab[data-tab]').forEach(b => b.addEventListener('click', () => {
    if (location.hash.startsWith('#trip=')) history.replaceState(null, '', location.pathname + location.search);
    if (b.dataset.tab === 'trips') renderTrips();
  }));
  // /trips opened or reloaded: the tab may have been shown before this listener was there
  if (document.querySelector('.tab[data-tab="trips"]').classList.contains('active')) renderTrips();
  const m = /^#trip=(\d{4}-\d\d-\d\d)$/.exec(location.hash);
  if (m) setTimeout(() => openTrip(m[1]), 300);
});
