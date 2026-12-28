'use strict';
// The Today page (today.html): today and tomorrow of the trip you are on, or the first days of the next one, then the
// rest of it a day at a time. The whole trip comes at once (/api/today) and is kept in this browser, so the page shows
// the right day without a connection, by the phone's own clock. today-sw.js keeps the page itself.

const DATA_KEY = 'cairn-today';
const dayAdd = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const nightsOf = b => Math.round((Date.parse(b.end) - Date.parse(b.start)) / 864e5);
const localDay = (now = new Date()) => `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
const localMinute = (now = new Date()) => `${localDay(now)} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

// the trip under way on this day, else the next one
const tripOn = (trips, day) => (trips || []).filter(t => t.end >= day).sort((a, b) => a.start.localeCompare(b.start))[0] || null;

// what a day of the trip holds: { out: beds left, rides, landings: rides of the day before that arrive, cars, returns,
// beds: where you sleep, onBoard: the ride you spend the night on, noBed, weather, todos }
function dayOf(trip, day, today = day) {
  const rides = trip.rides.filter(r => r.at.slice(0, 10) === day);
  const beds = trip.beds.filter(b => (b.start <= day && b.end > day) || (b.start === day && b.end === day));
  const onBoard = beds.length ? null : trip.rides.find(r => r.at.slice(0, 10) <= day && r.arrival && r.arrival.slice(0, 10) > day) || null;
  return {
    day, rides, beds, onBoard,
    out: trip.beds.filter(b => b.end === day && b.start < day && !b.airport),  // no checking out of an airport
    landings: trip.rides.filter(r => r.at.slice(0, 10) < day && (r.arrival || '').slice(0, 10) === day),
    cars: trip.cars.filter(c => c.start === day), returns: trip.cars.filter(c => c.end === day && c.start < day),
    noBed: !beds.length && !onBoard && trip.missing.some(m => m.kind === 'stay' && m.from <= day && day <= m.to),
    weather: trip.weather.find(w => w.day === day) || null,
    plan: (trip.plans || {})[day] || null,  // what to see, as a walk from your bed (itinerary.js)
    // today also those from before still open, as in Things' Today
    todos: trip.todos.filter(t => (day === today ? (t.start && t.start <= day) || (t.deadline && t.deadline <= day) : t.start === day || t.deadline === day))
  };
}

const mapUrl = q => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}`;
// where a bed is, for the map: its name and address, else its name and town, else its own spot; '' when only a town is known
function bedQuery(b) {
  if (b.address) return [b.name, b.address].filter(Boolean).join(', ');
  if (b.name) return [b.name, b.place, b.country].filter(Boolean).join(', ');
  return b.at ? b.at.join(',') : '';
}

// A small map of a suggested walk, all in one SVG (no map library): OpenStreetMap's tiles at the zoom where the walk
// fits, the walk along the streets (a dashed straight line while they are not looked up), the door and the numbered
// stops. Without a connection the tiles stay away and the rest is still drawn. W x H: its own units, scaled to the card.
const OSM_TILE = (z, x, y) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
function routeSvg(p, W = 400, H = 240) {
  const PAD = 24, T = 256, R = Math.PI / 180;
  const stops = p.stops.map(s => s.at), line = p.path || [p.from.at, ...stops, p.from.at];
  const all = [...line, p.from.at, ...stops];
  // east and west of the date line are side by side: every point within half a turn of the door (179.99 and -179.99)
  const lon0 = p.from.at[1], near = lon => lon0 + ((((lon - lon0) % 360) + 540) % 360) - 180;
  const wx = (a, z) => ((near(a[1]) + 180) / 360) * T * 2 ** z;
  const wy = (a, z) => { const s = Math.sin(a[0] * R); return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * T * 2 ** z; };
  const span = (f, z) => { const v = all.map(a => f(a, z)); return [Math.min(...v), Math.max(...v)]; };
  // the zoom where the walk just fits (between the map's own steps: their tiles drawn a little larger or smaller)
  const [a0, a1] = span(wx, 0), [b0, b1] = span(wy, 0);
  const z = Math.max(3, Math.min(17, Math.log2(Math.min((W - 2 * PAD) / Math.max(a1 - a0, 1e-9), (H - 2 * PAD) / Math.max(b1 - b0, 1e-9)))));
  const zt = Math.round(z), ts = T * 2 ** (z - zt), n = 2 ** zt;  // the tiles' zoom, and how big one is drawn
  const [x0, x1] = span(wx, z), [y0, y1] = span(wy, z), ox = (x0 + x1) / 2 - W / 2, oy = (y0 + y1) / 2 - H / 2;
  const X = a => (wx(a, z) - ox).toFixed(1), Y = a => (wy(a, z) - oy).toFixed(1);
  let tiles = '';
  for (let tx = Math.floor(ox / ts); tx * ts < ox + W; tx++) {
    for (let ty = Math.max(0, Math.floor(oy / ts)); ty * ts < oy + H && ty < n; ty++) {
      tiles += `<image href="${OSM_TILE(zt, ((tx % n) + n) % n, ty)}" x="${(tx * ts - ox).toFixed(1)}" y="${(ty * ts - oy).toFixed(1)}" width="${(ts + 0.5).toFixed(1)}" height="${(ts + 0.5).toFixed(1)}"/>`;
    }
  }
  const pts = line.map(a => `${X(a)},${Y(a)}`).join(' ');
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Map of the walk">` +
    `<g class="tiles">${tiles}</g>` +
    `<polyline class="case" points="${pts}"/><polyline class="walk${p.path ? '' : ' guess'}" points="${pts}"/>` +
    `<circle class="door" cx="${X(p.from.at)}" cy="${Y(p.from.at)}" r="10"/><text class="n door" x="${X(p.from.at)}" y="${Y(p.from.at)}">${p.from.hotel ? '⌂' : '•'}</text>` +
    stops.map((a, i) => `<circle class="stop" cx="${X(a)}" cy="${Y(a)}" r="10"/><text class="n" x="${X(a)}" y="${Y(a)}">${i + 1}</text>`).join('') +
    `<text class="credit" x="${W - 4}" y="${H - 4}">© OpenStreetMap</text></svg>`;
}

if (typeof module !== 'undefined') module.exports = { tripOn, dayOf, bedQuery, mapUrl, dayAdd, localDay, routeSvg };

if (typeof document !== 'undefined') {
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const ICON = { flight: '✈️', train: '🚆', bus: '🚌', ferry: '⛴️', hitch: '👍', drive: '🚙', cable: '🚡' };
  const WORD = { flight: 'Flight', train: 'Train', bus: 'Bus', ferry: 'Ferry', hitch: 'Hitchhiking', drive: 'Drive', cable: 'Cable car' };
  const SKY = [[0, '☀️', 'clear'], [2, '🌤️', 'partly cloudy'], [3, '☁️', 'overcast'], [48, '🌫️', 'fog'], [57, '🌦️', 'drizzle'], [67, '🌧️', 'rain'],
    [77, '🌨️', 'snow'], [82, '🌧️', 'showers'], [86, '🌨️', 'snow showers'], [99, '⛈️', 'thunderstorm']];
  const dayName = d => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  const time = s => (s || '').slice(11, 16);
  const flag = cc => (/^[A-Z]{2}$/.test(cc || '') ? String.fromCodePoint(...[...cc].map(c => 0x1f1a5 + c.charCodeAt(0))) : '');
  const copy = (label, code) => (code ? `<button class="btn" type="button" data-copy="${esc(code)}">${label} <code>${esc(code)}</code></button>` : '');
  const mapLink = (q, label = 'Map') => (q ? `<a class="btn" href="${esc(mapUrl(q))}" target="_blank" rel="noopener">📍 ${esc(label)}</a>` : '');
  const row = (...x) => (x.some(Boolean) ? `<div class="row">${x.filter(Boolean).join('')}</div>` : '');

  function rideCard(r, now) {
    const plus = r.arrival ? Math.round((Date.parse(r.arrival.slice(0, 10)) - Date.parse(r.at.slice(0, 10))) / 864e5) : 0;
    const flight = r.mode === 'flight', from = flight ? `${r.from.city} ${r.from.code}` : r.from.name, to = flight ? `${r.to.city} ${r.to.code}` : r.to.name;
    const past = (r.arrival || '').length > 10 && r.arrival < now;
    const info = [`${WORD[r.mode] || 'Ride'}${r.number ? ` ${r.number}` : ''}`, r.airline, r.seat && `seat ${r.seat}`, r.checkin === 'done' && 'checked in'].filter(Boolean).join(' · ');
    // rescheduled (tripmail read the airline's notice): the time first booked struck through, and said in words
    const was = r.was ? `<s class="dim">${esc(r.was.slice(0, 10) === r.at.slice(0, 10) ? time(r.was) : `${dayName(r.was.slice(0, 10))} ${time(r.was)}`)}</s> ` : '';
    return `<div class="card${past ? ' past' : ''}${r.was ? ' moved' : ''}"><div class="when">${ICON[r.mode] || '🚌'} ${was}${time(r.at) || 'Time not known'}${time(r.arrival) ? ` → ${time(r.arrival)}` : ''}${plus > 0 ? ` <small class="dim">+${plus}</small>` : ''}</div>` +
      (r.was ? `<div class="warn">🔄 Rescheduled: now departs ${esc(time(r.at))}${r.was.slice(0, 10) !== r.at.slice(0, 10) ? ` on ${esc(dayName(r.at.slice(0, 10)))}` : ''}, was ${esc(time(r.was))}</div>` : '') +
      `<div><b>${esc(from)} → ${esc(to)}</b></div><div class="dim">${esc(info)}</div>` +
      row(...r.booking.split(', ').map((c, i) => copy(i ? 'Also' : 'Booking', c)), mapLink(flight ? r.from.name || `${r.from.code} airport` : r.from.at ? r.from.at.join(',') : r.from.name, flight ? 'Airport' : r.mode === 'train' ? 'Station' : 'Start')) + '</div>';
  }
  // whether you still pay for a bed, as its booking email said (tripmail)
  const PAID = { paid: '✅ Paid', property: '💵 Pay at the property', later: '⏳ Charged later by the site', due: '⚠️ Not paid yet' };
  const money = p => String(p == null ? '' : p).replace(/\d{4,}/, n => Number(n).toLocaleString('en-GB'));  // 773,760 VND
  // What is still to pay for the beds from this day on: at the door in each currency (the cash to have) and about that
  // in euros (the server's rate of the day the page was fetched); what is not paid yet and what the site will charge
  function owedLine(trip, today) {
    const sum = { property: 0, due: 0, later: 0 }, n = { property: 0, due: 0, later: 0 }, cash = new Map();
    for (const b of trip.beds) {
      if (b.start < today || !(b.paid in sum)) continue;
      n[b.paid]++;
      sum[b.paid] += b.eur || 0;
      const m = /^([\d.]+)\s*(€|[A-Z]{3})$/.exec(String(b.price || '').trim());
      if (b.paid === 'property' && m) cash.set(m[2], (cash.get(m[2]) || 0) + +m[1]);
    }
    const eur = x => `€${Math.round(x).toLocaleString('en-GB')}`, about = k => (sum[k] ? ` about ${eur(sum[k])}` : `: ${n[k]} stay${n[k] > 1 ? 's' : ''}`);
    const door = [...cash].map(([c, a]) => (c === '€' ? eur(a) : `${(Math.round(a * 100) / 100).toLocaleString('en-GB')} ${c}`)).join(' + ');
    const parts = [n.property && `💵 Still to pay at the door: ${door || `${n.property} stay${n.property > 1 ? 's' : ''}`}${door && sum.property && [...cash.keys()].some(c => c !== '€') ? ` (about ${eur(sum.property)})` : ''}`,
      n.due && `⚠️ Not paid yet${about('due')}`, n.later && `⏳ Charged later${about('later')}`].filter(Boolean);
    return parts.length ? `<p class="dim owed">${parts.map(esc).join('<br>')}</p>` : '';
  }
  function bedCard(b, day) {
    const n = nightsOf(b), i = Math.round((Date.parse(day) - Date.parse(b.start)) / 864e5) + 1;
    const paid = (PAID[b.paid] ? `<div class="${b.paid === 'due' ? 'warn' : ''}">${PAID[b.paid]}${b.price && b.paid !== 'paid' ? `: ${esc(money(b.price))}` : ''}</div>` : '') +
      (b.cancel && b.start > day && b.cancel.slice(0, 10) >= day ? `<div class="dim">Free to cancel until ${dayName(b.cancel.slice(0, 10))}${b.cancel.length > 10 ? ` ${b.cancel.slice(11, 16)}` : ''}</div>` : '');
    if (b.airport) {  // a night at the airport: where to sleep there (tripmail asked Claude)
      return `<div class="card"><div>🛋️ <b>${esc(b.type || 'Night at the airport')}</b></div><div class="dim">${esc(b.name)}</div>` +
        (b.tip ? `<div>${esc(b.tip)}</div>` : '') + row(mapLink(bedQuery(b), 'Terminal')) + '</div>';
    }
    return `<div class="card"><div>🏨 <b>${esc(b.name || b.type || 'Stay')}</b></div>` +
      `<div class="dim">${esc([b.name && b.type, b.place, n > 1 ? `night ${i} of ${n}` : ''].filter(Boolean).join(' · '))}</div>` +
      (b.address ? `<div>${esc(b.address)}</div>` : '') + paid +
      row(mapLink(bedQuery(b)), b.address && `<button class="btn" type="button" data-copy="${esc(b.address)}">Copy address</button>`, copy(esc(b.provider || 'Booking'), b.code)) + '</div>';
  }
  // the suggested day: a few things to see near the bed, in the order of a walk from it, and that walk on Google Maps
  function planCard(p) {
    const title = p.part === 'day' ? `A day in ${p.place}` : p.part === 'morning' ? `Before you leave ${p.place}` : `After you arrive in ${p.place}`;
    const from = p.from.hotel ? 'from your stay' : `from the middle of ${p.from.name}`;  // the hotel's name is in the card above
    const about = s => (s.about || s.kind || '').replace(/^saved$/, 'saved place');
    return `<div class="card plan"><div>🗺️ <b>${esc(title)}</b></div>` +
      `<div class="dim">Suggested walk ${esc(from)}, ${p.path ? '' : 'about '}${p.walk} km${p.rain ? ' · rain likely: indoors first' : ''}</div>` +
      `<a class="routemap" href="${esc(p.route)}" target="_blank" rel="noopener" aria-label="The walk in Google Maps">${routeSvg(p)}</a>` +
      `<ol class="stops">${p.stops.map(s => `<li><a href="${esc(s.url || mapUrl(`${s.name}, ${p.place}`))}" target="_blank" rel="noopener">${esc(s.name)}</a>${s.saved ? ' ⭐' : ''}` +
        `<span class="dim">${esc([about(s).slice(0, 70), `${s.km} km`].filter(Boolean).join(' · '))}</span></li>`).join('')}</ol>` +
      `<div class="dim">Back ${p.from.hotel ? 'to your stay' : 'to the start'}: ${p.back} km</div>` +
      row(`<a class="btn" href="${esc(p.route)}" target="_blank" rel="noopener">🚶 Walk it in Google Maps</a>`) + '</div>';
  }
  function dayHtml(d, now) {
    const line = x => `<div class="card">${x}</div>`;
    // a rental car's pick-up or drop-off: its time, desk and the desk's street address when the booking gave them
    // (tripmail), a map to it and the address to copy
    const carLine = (c, back) => {
      const at = time(back ? c.dropoff : c.pickup), desk = (back ? c.dropoff_at : c.pickup_at) || '', address = (back ? c.dropoff_address : c.pickup_address) || '';
      const where = desk && c.place && !desk.toLowerCase().includes(c.place.toLowerCase()) ? `${desk}, ${c.place}` : desk || c.place;
      return line(`🚗 ${back ? 'Return' : 'Pick up'} the car${at ? ` at <b>${esc(at)}</b>` : ''}: <b>${esc(c.name)}</b>, ${esc(where)}` +
        (address ? `<div>${esc(address)}</div>` : '') +
        row(mapLink(address || where, back ? 'Drop-off' : 'Pick-up'), address && `<button class="btn" type="button" data-copy="${esc(address)}">Copy address</button>`,
          copy(esc(c.provider || 'Booking'), c.code)));
    };
    const cards = [
      ...d.landings.map(r => line(`${ICON[r.mode] || '🚌'} Arrive ${esc(time(r.arrival))} in <b>${esc(r.to.city || r.to.name)}</b>`)),
      ...d.out.map(b => line(`Check out of <b>${esc(b.name || b.type || 'your stay')}</b>`)),
      ...d.returns.map(c => carLine(c, true)),
      d.plan?.part === 'morning' ? planCard(d.plan) : '',  // before the ride away
      ...d.rides.map(r => rideCard(r, now)),
      ...d.cars.map(c => carLine(c, false)),
      ...d.beds.map(b => bedCard(b, d.day)),
      d.plan && d.plan.part !== 'morning' ? planCard(d.plan) : '',
      d.onBoard ? line(`🌙 Tonight on the way to <b>${esc(d.onBoard.to.city || d.onBoard.to.name)}</b>`) : '',
      d.noBed ? '<div class="card warnbox">⚠️ No bed booked for this night</div>' : '',
      d.todos.length ? line(`<ul>${d.todos.map(t => `<li>☐ ${esc(t.title)}</li>`).join('')}</ul>`) : ''
    ].filter(Boolean);
    return cards.join('') || '<div class="card dim">Nothing booked</div>';
  }
  function weatherText(w) {
    if (!w || w.tmax == null) return '';
    const [, icon, word] = SKY.find(([max]) => w.code <= max) || SKY[SKY.length - 1];
    return `<small title="${esc(`${w.place}: ${word}`)}">${icon} ${Math.round(w.tmin)}–${Math.round(w.tmax)}°C${w.rain >= 1 ? ` · ${Math.round(w.rain)} mm` : ''}</small>`;
  }

  let data = null, state = 'loading', drawn = '';
  function draw() {
    const today = localDay(), now = localMinute();
    const trip = data && tripOn(data.trips, today);
    const made = data && new Date(data.made), hhmm = made && made.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    const at = made && (localDay(made) === today ? hhmm : `${dayName(localDay(made))} ${hhmm}`);
    const status = $('status');
    status.className = `status${state === 'ok' || (state === 'loading' && data) ? '' : ' warn'}`;
    status.innerHTML = state === 'login' ? `${data ? `Copy from ${esc(at)}. ` : ''}<a href="/login?next=%2Ftoday">Sign in to update</a>`
      : state === 'offline' ? (data ? `Cairn cannot be reached: copy from ${esc(at)}` : 'Cairn cannot be reached, and there is no copy on this device yet')
      : state === 'loading' ? (data ? `Copy from ${esc(at)}, updating…` : 'Loading…') : `Updated ${esc(at)}`;
    if (!trip) { $('title').textContent = 'Today'; $('days').innerHTML = data ? '<div class="card">No trip booked ahead.</div>' : ''; drawn = ''; return; }
    const on = trip.start <= today, first = on ? today : trip.start, away = Math.round((Date.parse(trip.start) - Date.parse(today)) / 864e5);
    const total = Math.round((Date.parse(trip.end) - Date.parse(trip.start)) / 864e5) + 1;
    $('title').textContent = `${trip.countries.slice(0, 4).map(flag).join('')} ${trip.name}`;
    const label = d => (d === today ? 'Today' : d === dayAdd(today, 1) ? 'Tomorrow' : '');
    const heading = d => `<h2><span>${label(d) ? `${label(d)} · ` : ''}${dayName(d)}</span>${weatherText(dayOf(trip, d, today).weather)}</h2>`;
    const days = [];
    for (let d = first; d <= trip.end && days.length < 120; d = dayAdd(d, 1)) days.push(d);
    const peek = d => { const x = dayOf(trip, d, today);
      return [...new Set(x.rides.map(r => ICON[r.mode] || '🚌'))].join('') + ` ${esc(x.beds[0]?.place || (x.onBoard ? 'on the way' : x.noBed ? '⚠️ no bed' : ''))}`; };
    const missing = trip.missing.filter(m => m.kind !== 'stay' || m.to >= today);
    const html = `<p class="dim">${on ? `Day ${total - days.length + 1} of ${total}` : `In ${away} day${away !== 1 ? 's' : ''}, ${total} days`}</p>` + owedLine(trip, today) +
      days.slice(0, 2).map(d => `<section>${heading(d)}${dayHtml(dayOf(trip, d, today), now)}</section>`).join('') +
      (missing.length ? `<section><h2>Still missing</h2><div class="card warnbox"><ul>${missing.map(m => `<li>⚠️ ${esc(m.text)}${m.todo ? ' <small>(has a to-do)</small>' : ''}</li>`).join('')}</ul></div></section>` : '') +
      (days.length > 2 ? `<section><h2>Later</h2>${days.slice(2).map(d => `<details data-day="${d}"><summary><b>${dayName(d)}</b> <span class="dim">${peek(d)}</span></summary><div>${dayHtml(dayOf(trip, d, today), now)}</div></details>`).join('')}</section>` : '');
    if (html === drawn) return;  // the minute's redraw leaves what you are reading alone
    const open = new Set([...document.querySelectorAll('details[open]')].map(x => x.dataset.day));
    $('days').innerHTML = drawn = html;
    document.querySelectorAll('details').forEach(x => { x.open = open.has(x.dataset.day); });
  }

  let asking = false, forgotten = false;
  async function refresh() {
    if (asking || forgotten) return;
    asking = true;
    state = 'loading';
    draw();
    try {
      const r = await fetch('/api/today', { signal: AbortSignal.timeout(30000) });
      if (r.status === 401) state = 'login';
      else if (!r.ok) state = 'offline';
      else {
        const got = await r.json();
        if (!forgotten) {
          data = got;
          state = 'ok';
          try { localStorage.setItem(DATA_KEY, JSON.stringify(data)); } catch (_) {}  // storage full or off: this visit only
        }
      }
    } catch (_) { state = 'offline'; }
    asking = false;
    if (!forgotten) draw();
  }

  document.addEventListener('click', async e => {
    const b = e.target.closest('[data-copy]');
    if (!b) return;
    const was = b.innerHTML;
    if (b.dataset.busy) return;
    try {
      await navigator.clipboard.writeText(b.dataset.copy);
      b.dataset.busy = '1';
      b.textContent = 'Copied ✓';
      setTimeout(() => { b.innerHTML = was; delete b.dataset.busy; }, 1200);
    } catch (_) {  // not over https: selected, to copy by hand
      const c = b.querySelector('code');
      if (c) getSelection().selectAllChildren(c);
    }
  });
  $('forget').addEventListener('click', async () => {
    forgotten = true;
    try { localStorage.removeItem(DATA_KEY); } catch (_) {}
    if (navigator.serviceWorker) (await navigator.serviceWorker.getRegistrations()).forEach(r => r.unregister());
    if (window.caches) await Promise.all((await caches.keys()).filter(k => k.startsWith('cairn-today')).map(k => caches.delete(k)));
    $('title').textContent = 'Today';
    $('days').innerHTML = '';
    $('status').className = 'status';
    $('status').textContent = 'The copy is gone from this device. Opening this page again makes a new one.';
  });

  try { data = JSON.parse(localStorage.getItem(DATA_KEY) || 'null'); } catch (_) {}
  refresh();
  setInterval(() => { if (!forgotten && !asking) draw(); }, 60e3);  // midnight passes, a train leaves
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || forgotten) return;
    if (state !== 'ok' || Date.now() - Date.parse(data?.made || 0) > 10 * 60e3) refresh(); else draw();
  });
  window.addEventListener('online', refresh);
  if ('serviceWorker' in navigator) {  // (phonebar.js starts it)
    $('offline-note').textContent = 'This trip, with its booking codes, is kept on this device so the page opens without a connection. ' +
      (navigator.standalone || matchMedia('(display-mode: standalone)').matches ? '' : 'For all of Cairn as an app on an iPhone: Share → Add to Home Screen, then open it once from there.');
  } else $('offline-note').textContent = 'Opened over plain http, this page cannot open offline: use Cairn\'s https address for that.';
}
