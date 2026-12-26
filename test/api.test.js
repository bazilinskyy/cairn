'use strict';
// Runs a copy of app.js in a temp dir with its own config and data, so the real data/ is never touched.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');

const ROOT = path.join(__dirname, '..');
const PORT = 39123;
const BASE = `http://127.0.0.1:${PORT}`;
const AIRPORTS = [
  '580,"Amsterdam Airport Schiphol","Amsterdam","Netherlands","AMS","EHAM",52.308601,4.76389,-11,1,"E","Europe/Amsterdam","airport","OurAirports"',
  '1229,"Adolfo Suárez Madrid–Barajas Airport","Madrid","Spain","MAD","LEMD",40.471926,-3.56264,1998,1,"E","Europe/Madrid","airport","OurAirports"',
  '1638,"Humberto Delgado Airport (Lisbon Portela Airport)","Lisbon","Portugal","LIS","LPPT",38.7813,-9.13592,374,0,"E","Europe/Lisbon","airport","OurAirports"',
].join('\n');

let dir, server;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-test-'));
  fs.copyFileSync(path.join(ROOT, 'app.js'), path.join(dir, 'app.js'));
  fs.copyFileSync(path.join(ROOT, 'ground.js'), path.join(dir, 'ground.js'));
  fs.copyFileSync(path.join(ROOT, 'strava.js'), path.join(dir, 'strava.js'));
  fs.copyFileSync(path.join(ROOT, 'cities.js'), path.join(dir, 'cities.js'));
  fs.copyFileSync(path.join(ROOT, 'activities.js'), path.join(dir, 'activities.js'));
  fs.copyFileSync(path.join(ROOT, 'regions.js'), path.join(dir, 'regions.js'));
  fs.copyFileSync(path.join(ROOT, 'country-lists.json'), path.join(dir, 'country-lists.json'));
  ['auth.js', 'climbs.js', 'ascents.js', 'efforts.js', 'climbs.json', 'climbs_extra.json', 'photos.js', 'climb_records.json', 'trips.js', 'weather.js', 'stats.js', 'lastfm.js', 'suggestions.js', 'backup.js', 'albums.js', 'things.js', 'todotrips.js', 'prep.js', 'spending.js', 'review.js', 'bases.js', 'books.js', 'uploads.js', 'report.js', 'onthisday.js', 'tripexport.js', 'wallet.js', 'code.js', 'activitypage.js', 'sites.js', 'jobs.js', 'todaypage.js', 'itinerary.js', 'sights.js', 'unesco.json', 'parks.json'].forEach(f => fs.copyFileSync(path.join(ROOT, f), path.join(dir, f)));
  fs.copyFileSync(path.join(ROOT, 'default.config'), path.join(dir, 'default.config'));
  fs.cpSync(path.join(ROOT, 'public'), path.join(dir, 'public'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'data'));
  fs.writeFileSync(path.join(dir, 'data', 'airports.dat'), AIRPORTS);
  fs.writeFileSync(path.join(dir, 'data', 'airlines.dat'), '137,"Air France",\\N,"AF","AFR","AIRFRANS","France","Y"\n3090,"KLM Royal Dutch Airlines","KLM","KL","KLM","KLM","Netherlands","Y"\n');
  fs.writeFileSync(path.join(dir, 'data', 'flights.json'), JSON.stringify([
    { id: 1, date: '2026-11-16 16:10:00', from: 'AMS', to: 'LIS', flight_number: 'KL1234', airline: 'KLM', distance: 1, duration: '02:55' },
    { id: 2, date: '2026-11-20 10:00:00', from: 'LIS', to: 'AMS', flight_number: 'KL1235', airline: 'KLM', distance: 1, duration: '02:45' },
  ]));
  const square = (iso, code, lat, lon) => ({ type: 'Feature', properties: { iso_a2: iso, adm0_a3: '', iso_3166_2: code, adm1_code: code },
    geometry: { type: 'Polygon', coordinates: [[[lon - 1, lat - 1], [lon + 1, lat - 1], [lon + 1, lat + 1], [lon - 1, lat + 1], [lon - 1, lat - 1]]] } });
  fs.writeFileSync(path.join(dir, 'data', 'admin1.geojson'), JSON.stringify({ type: 'FeatureCollection', features: [
    square('NL', 'NL-NH', 52.3, 4.8), square('PT', 'PT-11', 38.8, -9.1), square('ES', 'ES-TF', 28.4, -16.5)] }));
  const town = (id, name, lat, lon, cc, pop) => [id, name, name, '', lat, lon, 'P', 'PPLA', cc, '', '', '', '', '', pop, '', '', 'Europe/X', '2024-01-01'].join('\t');
  fs.writeFileSync(path.join(dir, 'data', 'cities1000.txt'), [town(710735, 'Chernihiv', 51.505, 31.287, 'UA', 282747),
    town(710719, 'Chernivtsi', 48.292, 25.936, 'UA', 264298), town(2756253, 'Eindhoven', 51.441, 5.478, 'NL', 235691)].join('\n'));
  fs.writeFileSync(path.join(dir, 'config'), JSON.stringify({ port: PORT, ground_lookups: false, photos_write_back: false, wallet_dir: path.join(dir, 'passes') }));
  fs.writeFileSync(path.join(dir, 'secret'), '{}');
  server = spawn(process.execPath, ['app.js'], {
    cwd: dir, env: { ...process.env, NODE_PATH: path.join(ROOT, 'node_modules'), CAIRN_TODAY: '2030-01-01' }, stdio: 'ignore',  // the fixtures' days have been
  });
  for (let i = 0; i < 300; i++) {  // up to 30 s: a busy machine starts it slowly
    try { await fetch(`${BASE}/api/flights`); return; } catch (_) { await new Promise(r => setTimeout(r, 100)); }
  }
  throw new Error('server did not start');
});

after(() => {
  server.kill();
  fs.rmSync(dir, { recursive: true, force: true });
});

const call = (method, p, body) => fetch(BASE + p, {
  method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
});

test('PUT merges fields and keeps id', async () => {
  const res = await call('PUT', '/api/flights/1', { id: 99, flight_number: 'KL1236', to: 'MAD' });
  assert.strictEqual(res.status, 200);
  const f = await res.json();
  assert.strictEqual(f.id, 1);
  assert.strictEqual(f.to, 'MAD');
  assert.strictEqual(f.flight_number, 'KL1236');
  assert.ok(f.distance > 1000, `distance recomputed, got ${f.distance}`);
  const all = await (await call('GET', '/api/flights')).json();
  assert.strictEqual(all.find(x => x.id === 1).to, 'MAD');
});

test('DELETE removes the flight', async () => {
  const res = await call('DELETE', '/api/flights/2');
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(await res.json(), { deleted: 2 });
  const all = await (await call('GET', '/api/flights')).json();
  assert.strictEqual(all.length, 1);
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'flights.json'), 'utf8'));
  assert.strictEqual(onDisk.length, 1);
});

test('each tab has its own address: the page there too, an unknown one is not found', async () => {
  for (const p of ['/', '/stats', '/sports', '/trips', '/flights', '/add?fix']) {
    const res = await call('GET', p);
    assert.strictEqual(res.status, 200, p);
    assert.match(await res.text(), /data-tab="sports"/, p);
  }
  assert.strictEqual((await call('GET', '/nowhere')).status, 404);
});

test('the Today page: itself, its data, and all it loads its own (it has to open offline)', async () => {
  const html = await (await call('GET', '/today')).text();
  assert.match(html, /src="\/today\.js"/);
  assert.doesNotMatch(html, /(?:src|href)="https?:/);
  const d = await call('GET', '/api/today');
  assert.strictEqual(d.headers.get('cache-control'), 'no-store');
  assert.ok(Array.isArray((await d.json()).trips));
  // what it loads is what the worker keeps for when there is no connection, to the letter
  const kept = eval(/const SHELL = (\[.*?\]);/s.exec(await (await call('GET', '/today-sw.js')).text())[1]);
  const loads = [...html.matchAll(/(?:src|href)="(\/[^"]*)"/g)].map(m => m[1]).filter(u => u !== '/trips');
  assert.deepStrictEqual(loads.filter(u => !kept.includes(u)), []);
  for (const p of kept) assert.strictEqual((await call('GET', p)).status, 200, p);
});

test('as an app on a phone: one app for the whole site, and the bar on both pages leads to places that are there', async () => {
  const app = await (await call('GET', '/today.webmanifest')).json();
  assert.deepStrictEqual([app.start_url, app.scope, app.display], ['/today', '/', 'standalone']);
  const bar = await (await call('GET', '/phonebar.js')).text();
  const places = [...bar.matchAll(/\['[\w-]+', '(\/[^']*)'/g)].map(m => m[1]);
  assert.ok(places.length >= 9, places.join(' '));
  for (const p of places) assert.strictEqual((await call('GET', p.replace(/#.*/, ''))).status, 200, p);
  for (const p of ['/', '/today']) {
    const html = await (await call('GET', p)).text();
    for (const part of [/rel="manifest" href="\/today\.webmanifest"/, /viewport-fit=cover/, /src="\/phonebar\.js/, /href="\/phone\.css/]) assert.match(html, part, p);
  }
});

test('every page over a tab opens with Back in mind: its address goes through pageAddress, and Back knows how to open it', () => {
  const read = f => fs.readFileSync(path.join(ROOT, 'public', f), 'utf8');
  const pages = /const PAGES = (\[\[[\s\S]*?\]\]);/.exec(read('index.html'))[1];
  for (const [file, open] of Object.entries({ trips: 'openTrip', city: 'openCityReport', airport: 'openAirport', airline: 'openAirline', country: 'openCountry', activity: 'openActivity', climb: 'openClimb', review: 'openYear', wish: 'openWish', placephotos: 'openPlacePhotos' })) {
    assert.match(read(file + '.js'), /pageAddress\(/, file);
    assert.ok(pages.includes(open + '('), open);
  }
});

test('the airlines flown: their codes from the flight numbers, the rest from airlines.dat by the code', async () => {
  const d = await (await call('GET', '/api/airlines')).json();
  assert.deepStrictEqual(d.KLM, { iata: 'KL', icao: 'KLM', callsign: 'KLM', country: 'Netherlands', active: true });
  assert.strictEqual((await call('GET', '/api/airline-logo/not-a-code')).status, 400);
});

test('unknown id gives 404', async () => {
  assert.strictEqual((await call('PUT', '/api/flights/999', { to: 'AMS' })).status, 404);
  assert.strictEqual((await call('DELETE', '/api/flights/999')).status, 404);
});

test('a flight already there is added only when asked again', async () => {
  const again = { date: '2026-11-16', from: 'AMS', to: 'MAD', flight_number: '' };
  const res = await call('POST', '/api/flights', again);
  assert.strictEqual(res.status, 409);
  assert.strictEqual((await res.json()).same.id, 1);
  assert.strictEqual((await call('POST', '/api/flights', { date: '2026-11-16', from: 'AMS', to: 'BCN', flight_number: 'KL1236' })).status, 409);
  const forced = await call('POST', '/api/flights', { ...again, force: true });
  assert.strictEqual(forced.status, 200);
  const added = await forced.json();
  assert.ok(!('force' in added));
  assert.strictEqual((await call('DELETE', `/api/flights/${added.id}`)).status, 200);
});

test('a flight gets its airline\'s current name by the code of its number, not a defunct airline\'s', async () => {
  const f = await (await call('POST', '/api/flights', { date: '2026-12-01 10:00', from: 'LIS', to: 'MAD', flight_number: 'VJ123', airline: 'Royal Air Cambodge' })).json();
  assert.strictEqual(f.airline, 'VietJet Air');
  const g = await (await call('PUT', `/api/flights/${f.id}`, { flight_number: 'PC 77', airline: 'Air Fiji' })).json();
  assert.strictEqual(g.airline, 'Pegasus Airlines');
  const k = await (await call('PUT', `/api/flights/${f.id}`, { flight_number: 'KL77', airline: 'KLM' })).json();
  assert.strictEqual(k.airline, 'KLM');  // a code not in the list keeps what it has
  assert.strictEqual((await call('DELETE', `/api/flights/${f.id}`)).status, 200);
});

test('ground trips: added, updated in place when posted again, edited and deleted', async () => {
  const bus = { date: '2026-10-24 13:15:00', mode: 'bus', from: 'Albufeira', to: 'Vila Nova de Milfontes', event_id: 'E1', source: 'flightmail' };
  const a = await (await call('POST', '/api/ground', bus)).json();
  assert.strictEqual(a.id, 1);
  assert.strictEqual((await call('POST', '/api/ground', { mode: 'bus', from: 'Faro' })).status, 400);

  // the same event again, renamed: one trip, its old place forgotten
  await call('PUT', '/api/ground/1', { from_lat: 37.09, from_lon: -8.25, to_lat: 37.72, to_lon: -8.78, path_source: 'straight' });
  const b = await (await call('POST', '/api/ground', { ...bus, from: 'Albufeira (Terminal)' })).json();
  assert.strictEqual(b.id, 1);
  assert.strictEqual(b.from_lat, undefined);
  assert.strictEqual(b.to_lat, 37.72);
  assert.strictEqual(b.path_source, undefined);

  // the same minute and mode is the same trip
  const train = { date: '2026-12-14 13:42:00', mode: 'train', service: 'EC9236', from: 'Breda', to: 'Bruxelles Midi', source: 'flightmail' };
  const c = await (await call('POST', '/api/ground', train)).json();
  const d = await (await call('POST', '/api/ground', { ...train, to: 'Brussel-Zuid', event_id: 'E2' })).json();
  assert.strictEqual(d.id, c.id);
  assert.strictEqual(d.to, 'Brussel-Zuid');
  assert.strictEqual(d.event_id, 'E2');
  // the same bus from the calendar and from its email, an hour apart (two time zones): kept once
  const cal = await (await call('POST', '/api/ground', { date: '2022-04-12 12:55:00', mode: 'bus', from: 'Faro', to: 'Huelva', source: 'calendar' })).json();
  const mail = await (await call('POST', '/api/ground', { date: '2022-04-12 11:55:00', mode: 'bus', from: 'Faro', to: 'Huelva (Bus Station)', source: 'flightmail' })).json();
  assert.strictEqual(mail.id, cal.id);
  await call('DELETE', `/api/ground/${cal.id}`);
  // two trains on one day with only the day known: two trips, not one
  const one = await (await call('POST', '/api/ground', { date: '2023-08-06', mode: 'train', from: 'Köln', to: 'Mannheim' })).json();
  const two = await (await call('POST', '/api/ground', { date: '2023-08-06', mode: 'train', from: 'Mannheim', to: 'Zürich' })).json();
  assert.notStrictEqual(two.id, one.id);
  await call('DELETE', `/api/ground/${one.id}`);
  await call('DELETE', `/api/ground/${two.id}`);

  assert.strictEqual((await (await call('GET', '/api/ground')).json()).length, 2);
  assert.deepStrictEqual(await (await call('DELETE', `/api/ground/${c.id}`)).json(), { deleted: c.id });
  assert.strictEqual((await call('PUT', `/api/ground/${c.id}`, { to: 'X' })).status, 404);
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'ground.json'), 'utf8'));
  assert.deepStrictEqual(onDisk.map(t => t.id), [1]);
});

test('stays: one per booking code, a new place forgets the old position', async () => {
  const faro = { code: 'B1', what: 'stay', provider: 'Booking.com', place: 'Faro', country: 'Portugal', start: '2026-10-22', end: '2026-10-23', type: 'Hostel' };
  const a = await (await call('POST', '/api/stays', faro)).json();
  await call('PUT', `/api/stays/${a.id}`, { lat: 37.02, lon: -7.93 });
  const b = await (await call('POST', '/api/stays', { ...faro, end: '2026-10-24' })).json();
  assert.strictEqual(b.id, a.id);
  assert.strictEqual(b.lat, 37.02);  // same place: position kept
  // whether it is paid: kept when a later mail does not say, never a word Cairn does not know
  assert.strictEqual((await (await call('POST', '/api/stays', { ...faro, end: '2026-10-24', paid: 'property' })).json()).paid, 'property');
  assert.strictEqual((await (await call('POST', '/api/stays', { ...faro, end: '2026-10-24', paid: '' })).json()).paid, 'property');
  assert.strictEqual((await call('POST', '/api/stays', { ...faro, paid: 'maybe' })).status, 400);
  // said by hand (the Paid column): a later mail does not change it, and taking it back gives the mail's last word
  const hand = await (await call('PUT', `/api/stays/${a.id}`, { paid: 'paid' })).json();
  assert.deepStrictEqual([hand.paid, hand.paid_by, hand.paid_mail], ['paid', 'you', 'property']);
  const mailed = await (await call('POST', '/api/stays', { ...faro, end: '2026-10-24', paid: 'due', cancel_by: '2026-10-20 23:59' })).json();
  assert.deepStrictEqual([mailed.paid, mailed.paid_by, mailed.paid_mail, mailed.cancel_by], ['paid', 'you', 'due', '2026-10-20 23:59']);
  const back = await (await call('PUT', `/api/stays/${a.id}`, { paid: '' })).json();
  assert.deepStrictEqual([back.paid, back.paid_by, back.paid_mail], ['due', undefined, undefined]);
  assert.strictEqual((await (await call('POST', '/api/stays', { ...faro, end: '2026-10-24', cancel_by: '' })).json()).cancel_by, '2026-10-20 23:59');  // kept when a mail does not say
  assert.strictEqual((await call('PUT', `/api/stays/${a.id}`, { cancel_by: 'soon' })).status, 400);
  assert.strictEqual((await (await call('PUT', `/api/stays/${a.id}`, { paid_by: 'you' })).json()).paid_by, undefined);  // Cairn's own, not a caller's
  const c = await (await call('POST', '/api/stays', { ...faro, place: 'Olhão' })).json();
  assert.strictEqual(c.lat, undefined);
  assert.strictEqual((await call('POST', '/api/stays', { code: 'X' })).status, 400);
  assert.strictEqual((await (await call('GET', '/api/stays')).json()).length, 1);
  assert.deepStrictEqual(await (await call('DELETE', `/api/stays/${a.id}`)).json(), { deleted: a.id });
  assert.strictEqual((await call('DELETE', `/api/stays/${a.id}`)).status, 404);
});

test('photos and Timeline come from the import files, read again when they change', async () => {
  assert.deepStrictEqual(await (await call('GET', '/api/photos')).json(), []);
  assert.deepStrictEqual(await (await call('GET', '/api/timeline')).json(), { visits: [], paths: [] });
  const cells = [{ lat: 51.44, lon: 5.47, year: 2024, count: 2, days: ['2024-06-01'] }];
  fs.writeFileSync(path.join(dir, 'data', 'photos.json'), JSON.stringify(cells));
  assert.deepStrictEqual(await (await call('GET', '/api/photos')).json(), cells);
  assert.deepStrictEqual(await (await call('GET', '/api/settings')).json(), { home_airports: ['AMS', 'EIN', 'RTM'], home: { hometown: null, residence: null, work: null }, commutes: true, onthisday_discord: false });
});

test('activities: Strava not set up, then the Garmin file read when it appears, gzipped and cached', async () => {
  const strava = { configured: false, connected: false, athlete: '', count: 0, last_sync: '', error: '' };
  assert.deepStrictEqual(await (await call('GET', '/api/strava/status')).json(), strava);
  assert.deepStrictEqual(await (await call('GET', '/api/activities')).json(), []);
  assert.strictEqual((await fetch(BASE + '/auth/strava', { redirect: 'manual' })).status, 503);
  const ride = { id: 1, name: 'Ride', sport: 'Ride', date: '2024-06-01 09:00:00', start: 1717225200, distance: 15, moving_time: 2900,
    elevation: 42, path: '', at: null, tiles: [] };
  fs.writeFileSync(path.join(dir, 'data', 'garmin.json'), JSON.stringify({ activities: [ride], last_sync: '2024-06-01T10:00:00Z' }));
  const res = await fetch(BASE + '/api/activities', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.deepStrictEqual(await res.json(), [ride]);
  const again = await fetch(BASE + '/api/activities', { headers: { 'If-None-Match': res.headers.get('etag') } });
  assert.strictEqual(again.status, 304);
  assert.deepStrictEqual((await (await call('GET', '/api/activities/status')).json()).garmin,
    { count: 1, last_sync: '2024-06-01T10:00:00Z', error: '', error_at: '' });
});

test('climbs: none without rides', async () => {
  assert.deepStrictEqual(await (await call('GET', '/api/climbs')).json(), []);
});

test('cities: the towns of the period, from the town list (the ride above started in Eindhoven)', async () => {
  assert.deepStrictEqual((await (await call('GET', '/api/cities?from=2024-01-01&to=2024-12-31')).json()).map(c => [c.name, c.days]), [['Eindhoven', 1]]);
  assert.deepStrictEqual(await (await call('GET', '/api/cities?from=2025-01-01&to=2025-12-31')).json(), []);
});

test('stays: a mail for a stay from the Booking.com export takes it over and keeps the hotel position', async () => {
  const hotel = await (await call('POST', '/api/stays', { code: 'bk-1', what: 'stay', place: 'Ixelles', country: 'BE', start: '2025-04-29',
    end: '2025-04-30', hotel: 'Hotel X', lat: 50.83, lon: 4.37, source: 'booking' })).json();
  for (let i = 0; i < 2; i++) {  // the confirmation, then a reminder for the same booking
    const s = await (await call('POST', '/api/stays', { code: '5555555555', what: 'stay', provider: 'Booking.com', place: 'Brussels',
      country: 'Belgium', start: '2025-04-29', end: '2025-04-30', price: '€ 90' })).json();
    assert.deepStrictEqual([s.id, s.code, s.place, s.lat, s.hotel, s.price], [hotel.id, '5555555555', 'Ixelles', 50.83, 'Hotel X', '€ 90']);
  }
  const all = await (await call('GET', '/api/stays')).json();
  assert.strictEqual(all.filter(s => s.start === '2025-04-29').length, 1);
  await call('DELETE', `/api/stays/${hotel.id}`);
});

test('stays: a mailed rental car takes over the one added by hand for its days; a counter contract joins it', async () => {
  const mine = await (await call('POST', '/api/stays', { code: 'manual-car-1', what: 'car', place: 'Faro', country: 'PT', start: '2021-03-01',
    end: '2021-03-05', type: 'a road trip along the coast', source: 'manual', lat: 37.02, lon: -7.93 })).json();
  const s = await (await call('POST', '/api/stays', { code: 'XX123456', what: 'car', provider: 'Test Cars', place: 'Faro - Airport',
    start: '2021-03-01', end: '2021-03-06', type: 'Rental car', price: '50€' })).json();
  assert.deepStrictEqual([s.id, s.code, s.provider, s.place, s.end, s.type, s.price],
    [mine.id, 'XX123456', 'Test Cars', 'Faro - Airport', '2021-03-06', 'a road trip along the coast', '50€']);
  const desk = await (await call('POST', '/api/stays', { code: '99887766', what: 'car', provider: 'Goldcar', place: 'FAO', start: '2021-03-01', end: '2021-03-01' })).json();
  assert.deepStrictEqual(desk, { ignored: 'the counter contract of a car already there', car: mine.id });
  const other = await (await call('POST', '/api/stays', { code: 'XX654321', what: 'car', provider: 'Test Cars', place: 'Faro - Airport',
    start: '2021-03-01', end: '2021-03-06' })).json();
  assert.notStrictEqual(other.id, mine.id, 'a second booking for those days is a car of its own');
  const all = await (await call('GET', '/api/stays')).json();
  assert.deepStrictEqual(all.filter(x => x.start === '2021-03-01').map(x => x.code).sort(), ['XX123456', 'XX654321']);
  for (const x of [mine, other]) await call('DELETE', `/api/stays/${x.id}`);
});

test('stays: one deleted stays deleted when its booking is sent again', async () => {
  const s = await (await call('POST', '/api/stays', { code: 'GONE1', what: 'stay', place: 'Split', start: '2020-04-03', end: '2020-04-05' })).json();
  await call('DELETE', `/api/stays/${s.id}`);
  const again = await (await call('POST', '/api/stays', { code: 'GONE1', what: 'stay', place: 'Split', start: '2020-04-03', end: '2020-04-05' })).json();
  assert.strictEqual(again.ignored, 'deleted before');
  assert.ok(!(await (await call('GET', '/api/stays')).json()).some(x => x.code === 'GONE1'));
});

test('a side trip from a base stay: its nights come off the base, and the pair is not a double booking', async () => {
  const base = await (await call('POST', '/api/stays', { code: 'BASE1', what: 'stay', place: 'Lyon', start: '2019-05-01', end: '2019-05-08', lat: 45.76, lon: 4.84 })).json();
  const side = await (await call('POST', '/api/stays', { code: 'SIDE1', what: 'stay', place: 'Grenoble', start: '2019-05-03', end: '2019-05-05', lat: 45.19, lon: 5.72 })).json();
  const all = await (await call('GET', '/api/stays')).json();
  assert.strictEqual(all.find(s => s.id === base.id).away, 2);
  assert.strictEqual(all.find(s => s.id === side.id).away, undefined);
  const h = await (await call('GET', '/api/health')).json();
  assert.ok(!h.twice.some(t => t.stays.some(s => s.id === base.id)));
  for (const s of [base, side]) await call('DELETE', `/api/stays/${s.id}`);
});

test('flights without their airline\'s code: set aside all at once', async () => {
  const made = [];
  for (const [date, n] of [['2004-02-03', '151'], ['2004-02-09', '152']])
    made.push(await (await call('POST', '/api/flights', { date, from: 'AMS', to: 'BCN', flight_number: n })).json());
  const bare = async () => (await (await call('GET', '/api/health')).json()).flights.filter(f => made.some(m => m.id === f.id)).length;
  assert.strictEqual(await bare(), 2);
  const r = await (await call('POST', '/api/suggestions/dismiss', { keys: made.map(f => `health|flight|${f.id}`) })).json();
  assert.deepStrictEqual(r, { ok: true, dismissed: 2 });
  assert.strictEqual(await bare(), 0);
  assert.strictEqual((await call('POST', '/api/suggestions/dismiss', { keys: [] })).status, 400);
  for (const f of made) await call('DELETE', `/api/flights/${f.id}`);
});

test('a book from the Goodreads export is where you slept the night you finished it; a book without the day is nowhere', async () => {
  const stay = await (await call('POST', '/api/stays', { code: 'book-stay', what: 'stay', place: 'Chernivtsi', start: '2019-03-01', end: '2019-03-04', lat: 48.29, lon: 25.94 })).json();
  const csv = 'Book Id,Title,Author,My Rating,Date Read,Date Added,Exclusive Shelf\n7,"Read, On The Road",Ann Example,4,2019/03/02,2019/01/01,read\n8,Undated,Bo Sample,0,,2019/01/01,read\n';
  const r = await fetch(`${BASE}/api/books/import`, { method: 'POST', headers: { 'Content-Type': 'text/csv' }, body: csv });
  assert.deepStrictEqual(await r.json(), { books: 2, dated: 1, imported: (await (await call('GET', '/api/books/status')).json()).imported });
  const [book] = await (await call('GET', '/api/books')).json();
  assert.deepStrictEqual([book.title, book.finished, book.at, book.town?.name], ['Read, On The Road', '2019-03-02', [48.29, 25.94], 'Chernivtsi']);
  assert.strictEqual((await (await call('GET', '/api/city/710719')).json()).books.length, 1);
  assert.strictEqual((await fetch(`${BASE}/api/books/import`, { method: 'POST', headers: { 'Content-Type': 'text/csv' }, body: 'a,b\n1,2\n' })).status, 400);
  // the same export uploaded from Settings' imports
  const put = await fetch(`${BASE}/api/imports/goodreads/testbatch1?name=export.csv`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: csv });
  assert.deepStrictEqual(await put.json(), { name: 'export.csv', bytes: Buffer.byteLength(csv) });
  assert.deepStrictEqual(await (await call('POST', '/api/imports/goodreads/testbatch1')).json(), { started: true });
  let row;
  for (let i = 0; i < 50 && !(row = (await (await call('GET', '/api/imports')).json()).find(s => s.key === 'goodreads')).last; i++) await new Promise(r => setTimeout(r, 100));
  assert.deepStrictEqual([row.last.ok, row.last.message, row.last.files], [true, '2 books read, 1 with the day finished', ['export.csv']]);
  await call('DELETE', `/api/stays/${stay.id}`);
});

test('flights that do not follow on: the same flight twice, and one leaving from far from where the last landed', async () => {
  const add = async f => (await (await call('POST', '/api/flights', f)).json()).id;
  const one = await add({ date: '2031-03-01 08:00:00', from: 'AMS', to: 'MAD', flight_number: 'XX101' });
  const far = await add({ date: '2031-03-01 18:00:00', from: 'LIS', to: 'MAD', flight_number: 'XX202' });
  const on = await add({ date: '2031-03-05 08:00:00', from: 'AMS', to: 'LIS', flight_number: 'XX303' });
  const leg = await add({ date: '2031-03-05 13:00:00', from: 'LIS', to: 'MAD', flight_number: 'XX303' });  // one number, two legs
  const clashes = (await (await call('GET', '/api/health')).json()).clashes.filter(x => x.flights.some(f => [one, far, on, leg].includes(f.id)));
  assert.deepStrictEqual(clashes.map(x => [x.why, x.flights.map(f => f.id)]), [['far', [one, far]]]);
  for (const id of [one, far, on, leg]) await call('DELETE', `/api/flights/${id}`);
});

test('two stays for the same night: a host comes first, marked as the one kept before a booking', async () => {
  const hotel = await (await call('POST', '/api/stays', { code: 'HOTEL1', what: 'stay', place: 'Porto', start: '2018-06-01', end: '2018-06-03', lat: 41.15, lon: -8.61, provider: 'Booking.com' })).json();
  const host = await (await call('POST', '/api/stays', { code: 'cs-someone-20180601', what: 'stay', place: 'Matosinhos', start: '2018-06-01', end: '2018-06-03', lat: 41.18, lon: -8.69, provider: 'Couchsurfing' })).json();
  const pair = (await (await call('GET', '/api/health')).json()).twice.find(t => t.stays.some(s => s.id === host.id));
  assert.deepStrictEqual(pair.stays.map(s => [s.id, s.host]), [[host.id, true], [hotel.id, false]]);
  for (const s of [hotel, host]) await call('DELETE', `/api/stays/${s.id}`);
});

test('a photo index run that failed is on the health page until it runs well again', async () => {
  const file = path.join(dir, 'data', 'photo_index_status.json');
  fs.writeFileSync(file, JSON.stringify({ at: 1793389744, ok: false, error: 'osxphotos is missing' }));
  const h = await (await call('GET', '/api/health')).json();
  assert.deepStrictEqual(h.photoJobs.map(x => [x.key, x.error]), [['health|photos|index|1793389744', 'osxphotos is missing']]);
  await new Promise(r => setTimeout(r, 20));
  fs.writeFileSync(file, JSON.stringify({ at: 1793389800, ok: true, points: 3 }));
  assert.deepStrictEqual((await (await call('GET', '/api/health')).json()).photoJobs, []);
  fs.rmSync(file);
});

test('countries as each list counts them: a stay on Tenerife is Spain, or the Canary Islands', async () => {
  const stay = await (await call('POST', '/api/stays', { code: 'TF1', what: 'stay', place: 'Adeje', start: '2026-11-17', end: '2026-11-19', lat: 28.12, lon: -16.73 })).json();
  const names = async scheme => {
    const r = await (await call('GET', `/api/regions?scheme=${scheme}`)).json();
    return [r.total, r.places.map(p => p.name).sort()];
  };
  assert.deepStrictEqual(await names('iso'), [250, ['Netherlands', 'Portugal', 'Spain']]);
  assert.deepStrictEqual(await names('un'), [200, ['Netherlands', 'Portugal', 'Spain']]);
  assert.deepStrictEqual(await names('tcc'), [330, ['Canary Islands', 'Netherlands', 'Portugal']]);
  const r = await (await call('GET', '/api/regions?scheme=tcc&from=2026-11-17&to=2026-11-19')).json();
  const canary = r.places.find(p => p.name === 'Canary Islands');
  assert.deepStrictEqual([r.places.length, canary.days, canary.first, canary.shape.type], [1, 3, '2026-11-17', 'MultiPolygon']);
  await call('DELETE', `/api/stays/${stay.id}`);
});

test('your places: picked by name, kept by Cairn, cleared one at a time', async () => {
  assert.deepStrictEqual((await (await call('GET', '/api/towns?q=cherni')).json()).map(t => t.name), ['Chernihiv', 'Chernivtsi']);
  assert.deepStrictEqual((await (await call('GET', '/api/settings')).json()).home, { hometown: null, residence: null, work: null });
  let r = await call('PUT', '/api/home', { hometown: 710719, work: 2756253 });
  assert.deepStrictEqual(Object.entries(await r.json()).map(([k, t]) => [k, t?.name ?? null]), [['hometown', 'Chernivtsi'], ['residence', null], ['work', 'Eindhoven']]);
  assert.strictEqual((await call('PUT', '/api/home', { residence: 1 })).status, 400);  // no such town: nothing changes
  r = await call('PUT', '/api/home', { work: null });
  const home = (await (await call('GET', '/api/settings')).json()).home;
  assert.deepStrictEqual([home.hometown.name, home.hometown.cc, home.work], ['Chernivtsi', 'UA', null]);
});

test('check-ins count for their town; payments abroad that no trip explains are listed until dismissed', async () => {
  fs.writeFileSync(path.join(dir, 'data', 'checkins.json'), JSON.stringify([
    { t: Date.UTC(2023, 4, 2, 12) / 1000, lat: 51.44, lon: 5.48, name: 'Market square', source: 'facebook', kind: 'check-in' },
    // a place you were tagged in, found by its name: a namesake 7,000 km from the check-in that day is left out, one
    // on a day nothing else knows counts
    { t: Date.UTC(2023, 4, 2, 15) / 1000, lat: 21.3, lon: -157.8, name: 'Market Square', source: 'facebook', kind: 'tagged' },
    { t: Date.UTC(2023, 6, 9, 15) / 1000, lat: 51.44, lon: 5.47, name: 'Eindhoven station', source: 'facebook', kind: 'tagged' }]));
  assert.deepStrictEqual((await (await call('GET', '/api/checkins')).json()).map(c => c.name), ['Market square', 'Eindhoven station']);
  assert.deepStrictEqual((await (await call('GET', '/api/cities?from=2023-01-01&to=2023-12-31')).json()).map(c => [c.name, c.days]), [['Eindhoven', 2]]);
  fs.writeFileSync(path.join(dir, 'data', 'transactions.json'), JSON.stringify([
    { date: '2022-02-02', amount: -30, currency: 'EUR', description: 'RESTAURANT X MADRID ESP', country: 'ES' },
    { date: '2022-02-03', amount: -12, currency: 'EUR', description: 'MUSEO DEL PRADO MADRID ESP', country: 'ES' },
    { date: '2022-02-03', amount: -5, currency: 'EUR', description: 'BAKERY LEIDEN NLD', country: 'NL' }]));
  const list = await (await call('GET', '/api/suggestions/payments')).json();
  assert.deepStrictEqual(list.map(r => [r.country, r.first, r.last, r.payments, r.amounts.EUR]), [['NL', '2022-02-03', '2022-02-03', 1, 5], ['ES', '2022-02-02', '2022-02-03', 2, 42]]);
  await call('POST', '/api/suggestions/dismiss', { key: list[1].key });
  assert.deepStrictEqual((await (await call('GET', '/api/suggestions/payments')).json()).map(r => r.country), ['NL']);
  fs.rmSync(path.join(dir, 'data', 'checkins.json'));
  fs.rmSync(path.join(dir, 'data', 'transactions.json'));
});

test('a country page counts as the chosen list does: under the TCC a stay on Tenerife is the Canary Islands\' page', async () => {
  const stay = await (await call('POST', '/api/stays', { code: 'TF3', what: 'stay', place: 'Adeje', start: '2026-11-17', end: '2026-11-19', lat: 28.12, lon: -16.73 })).json();
  const iso = await (await call('GET', '/api/country/ES')).json(), tcc = await (await call('GET', '/api/country/ES?scheme=tcc')).json();
  assert.deepStrictEqual([iso.id, iso.name, iso.days], ['ES', 'Spain', 3]);
  assert.deepStrictEqual([tcc.scheme, tcc.name, tcc.cc, tcc.days, tcc.visits.length], ['tcc', 'Canary Islands', 'ES', 3, 1]);
  assert.strictEqual((await (await call('GET', `/api/country/${tcc.id}?scheme=tcc`)).json()).name, 'Canary Islands', 'by its own id too');
  await call('DELETE', `/api/stays/${stay.id}`);
});

test('a country you are booked to go to is not one you have been to, until the day comes', async () => {
  const stay = await (await call('POST', '/api/stays', { code: 'TF2', what: 'stay', place: 'Adeje', start: '2031-05-01', end: '2031-05-03', lat: 28.12, lon: -16.73 })).json();
  const places = (await (await call('GET', '/api/regions?scheme=iso')).json()).places.map(p => p.name);
  const countries = (await (await call('GET', '/api/countries')).json()).map(c => c.cc);
  assert.ok(!places.includes('Spain') && !countries.includes('ES'), `${places} / ${countries}`);
  await call('DELETE', `/api/stays/${stay.id}`);
});

test('photos taken from a plane do not count as places you went', async () => {
  // AMS 16:10 (15:10 UTC) to LIS, 2 h 55 (fixture flight 1): a photo at 16:30 UTC, far from both airports, was taken in
  // the air; one after landing counts
  fs.writeFileSync(path.join(dir, 'data', 'photo_points.json'), JSON.stringify([
    [Date.UTC(2026, 10, 16, 16, 30) / 1000, 48.292, 25.936, '/photos/a.jpg'],
    [Date.UTC(2026, 10, 16, 20, 0) / 1000, 51.505, 31.287, '/photos/b.jpg']]));
  const names = (await (await call('GET', '/api/cities?from=2026-11-16&to=2026-11-16')).json()).map(c => c.name);
  assert.ok(names.includes('Chernihiv') && !names.includes('Chernivtsi'), names.join());
  fs.rmSync(path.join(dir, 'data', 'photo_points.json'));
});

test('a data file not there: each asks for its own empty value (the timeline still has its lists)', async () => {
  const file = path.join(dir, 'data', 'timeline.json');
  fs.writeFileSync(file, JSON.stringify({ visits: [], paths: [] }));
  await call('GET', '/api/timeline');
  fs.rmSync(file);  // gone again: what Cairn kept of it is dropped
  await call('GET', '/api/checkins');  // reads the missing timeline as {} first
  assert.deepStrictEqual(await (await call('GET', '/api/timeline')).json(), { visits: [], paths: [] });
});

test('photos with no place: listed with their albums, placed by hand (on the map at once), and taken back', async () => {
  const lib = '/Pictures/Photos Library.photoslibrary/originals/1/';
  fs.writeFileSync(path.join(dir, 'data', 'photo_unplaced.json'), JSON.stringify([
    [Date.UTC(2013, 7, 3, 10) / 1000, lib + 'A1B2C3D4-0000-0000-0000-000000000001.jpeg', 'IMG_1.jpg', ['Summer trip'], 0],
    [Date.UTC(2013, 7, 3, 11) / 1000, lib + 'A1B2C3D4-0000-0000-0000-000000000002.jpeg', 'IMG_2.jpg', [], 0],
    [Date.UTC(2013, 7, 4, 9) / 1000, lib + 'A1B2C3D4-0000-0000-0000-000000000003.jpeg', 'IMG_3.jpg', ['To delete: older copies (Cairn)'], 0]]));
  let d = await (await call('GET', '/api/photos/unplaced')).json();
  assert.deepStrictEqual([d.photos.length, d.albums], [2, ['Summer trip']]);  // not the copies waiting to be deleted
  assert.deepStrictEqual(d.photos[0].albums, [0]);
  const ids = d.photos.map(p => p.id);
  assert.strictEqual((await call('POST', '/api/photos/place', { ids, lat: 999, lon: 0 })).status, 400);
  assert.deepStrictEqual(await (await call('POST', '/api/photos/place', { ids, lat: 53.9, lon: 27.56, name: 'Minsk' })).json(), { placed: 2, removed: 0 });
  d = await (await call('GET', '/api/photos/unplaced')).json();
  assert.deepStrictEqual([d.photos.length, d.placed], [0, 2]);
  const points = await (await call('GET', '/api/photos/points')).json();
  assert.strictEqual(points.filter(p => p[2] === 53.9 && p[3] === 27.56).length, 2);  // on the map, as photos with their own place
  assert.deepStrictEqual(await (await call('POST', '/api/photos/place', { ids, undo: true })).json(), { placed: 0, removed: 2 });
  assert.strictEqual((await (await call('GET', '/api/photos/unplaced')).json()).photos.length, 2);
  fs.rmSync(path.join(dir, 'data', 'photo_unplaced.json'));
  fs.rmSync(path.join(dir, 'data', 'photo_places.json'));
});

test('photos with no place taken out of Cairn: not listed, not placed by Cairn itself, and brought back', async () => {
  const lib = '/Pictures/Photos Library.photoslibrary/originals/4/', t = Date.UTC(2019, 4, 10, 12) / 1000;
  fs.writeFileSync(path.join(dir, 'data', 'photo_points.json'), JSON.stringify([[t + 600, 45.07, 7.69, '/photos/phone.jpg']]));
  fs.writeFileSync(path.join(dir, 'data', 'photo_unplaced.json'), JSON.stringify([
    [t, lib + 'D1B2C3D4-0000-0000-0000-000000000001.jpeg', 'Screenshot.png', [], 0],
    [t + 60, lib + 'D1B2C3D4-0000-0000-0000-000000000002.jpeg', 'DSC_2.jpg', [], 0]]));
  let d = await (await call('GET', '/api/photos/unplaced')).json();
  const shot = d.photos.find(p => p.name === 'Screenshot.png').id;
  assert.strictEqual((await call('POST', '/api/photos/remove', {})).status, 400);
  assert.deepStrictEqual(await (await call('POST', '/api/photos/remove', { ids: [shot] })).json(), { removed: 1, back: 0 });
  d = await (await call('GET', '/api/photos/unplaced')).json();
  assert.deepStrictEqual([d.photos.map(p => p.name), d.removed], [['DSC_2.jpg'], 1]);
  assert.strictEqual((await (await call('GET', '/api/photos/auto')).json()).total, 1);  // only the one still there
  assert.deepStrictEqual(await (await call('POST', '/api/photos/remove', { ids: [shot], undo: true })).json(), { removed: 0, back: 1 });
  assert.strictEqual((await (await call('GET', '/api/photos/unplaced')).json()).photos.length, 2);
  await call('POST', '/api/photos/remove', { ids: d.photos.map(p => p.id).concat(shot) });
  assert.deepStrictEqual(await (await call('POST', '/api/photos/remove', { all: true, undo: true })).json(), { removed: 0, back: 2 });
  ['photo_points.json', 'photo_unplaced.json', 'photo_removed.json'].forEach(f => fs.rmSync(path.join(dir, 'data', f)));
});

test('a photo with no place taken near in time to one with a place: that spot offered, and placed there in one go', async () => {
  const lib = '/Pictures/Photos Library.photoslibrary/originals/2/', t = Date.UTC(2019, 4, 10, 12) / 1000;
  fs.writeFileSync(path.join(dir, 'data', 'photo_points.json'), JSON.stringify([[t + 600, 45.07, 7.69, '/photos/phone.jpg']]));
  fs.writeFileSync(path.join(dir, 'data', 'photo_unplaced.json'), JSON.stringify([
    [t, lib + 'B1B2C3D4-0000-0000-0000-000000000001.jpeg', 'DSC_1.jpg', [], 0],          // 10 minutes before
    [t + 3 * 3600, lib + 'B1B2C3D4-0000-0000-0000-000000000002.jpeg', 'DSC_2.jpg', [], 0]]));  // hours away: none
  const d = await (await call('GET', '/api/photos/unplaced')).json();
  assert.deepStrictEqual(d.photos.map(p => p.near), [[45.07, 7.69, 10], null]);
  assert.deepStrictEqual(await (await call('POST', '/api/photos/place', { ids: d.photos.map(p => p.id), near: true })).json(), { placed: 1, removed: 0 });
  const left = (await (await call('GET', '/api/photos/unplaced')).json()).photos;
  assert.deepStrictEqual(left.map(p => p.name), ['DSC_2.jpg']);
  ['photo_points.json', 'photo_unplaced.json', 'photo_places.json'].forEach(f => fs.rmSync(path.join(dir, 'data', f)));
});

test('placed by Cairn itself: near a photo with a place, not a batch copied at once nor an album of another year; taken back', async () => {
  const lib = '/Pictures/Photos Library.photoslibrary/originals/3/', t = Date.UTC(2019, 4, 10, 12) / 1000;
  const file = n => lib + `C1B2C3D4-0000-0000-0000-0000000000${String(n).padStart(2, '0')}.jpeg`;
  fs.writeFileSync(path.join(dir, 'data', 'photo_points.json'), JSON.stringify([[t + 600, 45.07, 7.69, '/photos/phone.jpg']]));
  fs.writeFileSync(path.join(dir, 'data', 'photo_unplaced.json'), JSON.stringify([
    [t, file(1), 'DSC_1.jpg', [], 0],
    [t + 900, file(2), 'DSC_2.jpg', ['Holidays 2016'], 0],                                     // its album says another year
    ...Array.from({ length: 10 }, (_, i) => [t + 1200 + i * 5, file(10 + i), `IMG_${i}.jpg`, [], 0])]));  // ten 5 s apart: a batch
  assert.deepStrictEqual(await (await call('GET', '/api/photos/auto')).json(), { near: 1, day: 0, between: 0, home: 0, total: 1, placed: 0 });
  assert.deepStrictEqual(await (await call('POST', '/api/photos/auto', {})).json(), { placed: 1 });
  assert.deepStrictEqual(await (await call('GET', '/api/photos/auto')).json(), { near: 0, day: 0, between: 0, home: 0, total: 0, placed: 1 });
  const points = await (await call('GET', '/api/photos/points')).json();
  assert.deepStrictEqual(points.filter(p => p[5] === 'c').map(p => [p[2], p[3]]), [[45.07, 7.69]]);  // on the map, marked a guess
  assert.deepStrictEqual(await (await call('POST', '/api/photos/auto', { undo: true })).json(), { removed: 1 });
  ['photo_points.json', 'photo_unplaced.json', 'photo_places.json'].forEach(f => fs.rmSync(path.join(dir, 'data', f)));
});

test('placed by Cairn itself on a day with no trip near it: where you lived then', async () => {
  const lib = '/Pictures/Photos Library.photoslibrary/originals/5/', file = n => lib + `E1B2C3D4-0000-0000-0000-00000000000${n}.jpeg`;
  const home = path.join(dir, 'data', 'home.json'), was = fs.existsSync(home) ? fs.readFileSync(home) : null;
  fs.writeFileSync(home, JSON.stringify({ ...(was ? JSON.parse(was) : {}), lived: [{ name: 'Eindhoven', cc: 'NL', lat: 51.441, lon: 5.478, from: '2001-01-01', to: '2005-06-30' }] }));
  fs.writeFileSync(path.join(dir, 'data', 'photo_unplaced.json'), JSON.stringify([
    [Date.UTC(2003, 4, 10, 12) / 1000, file(1), 'DSC_1.jpg', [], 0],      // lived in Eindhoven then, no trip
    [Date.UTC(2012, 4, 10, 12) / 1000, file(2), 'DSC_2.jpg', [], 0]]));   // after: where you live now (none in this test)
  const list = await (await call('GET', '/api/photos/auto?list=1')).json();
  assert.deepStrictEqual(list.map(x => [x.name, x.how, x.at]), [['Eindhoven', 'home', [51.441, 5.478]]]);
  if (was) fs.writeFileSync(home, was); else fs.rmSync(home);
  fs.rmSync(path.join(dir, 'data', 'photo_unplaced.json'));
});

test('backup: out as a .tar.gz with its manifest, and back in (what changed since is undone, the data before kept)', async () => {
  const { execFileSync } = require('child_process');
  const res = await call('GET', '/api/backup');
  assert.strictEqual(res.status, 200);
  assert.match(res.headers.get('content-type'), /gzip/);
  const backup = Buffer.from(await res.arrayBuffer());
  const file = path.join(dir, 'b.tar.gz');
  fs.writeFileSync(file, backup);
  const names = execFileSync('tar', ['-tzf', file]).toString().split('\n');
  assert.ok(names.includes('manifest.json') && names.includes('flights.json') && names.includes('ground.json'), names.join(','));
  const added = await (await call('POST', '/api/flights', { from: 'AMS', to: 'LIS', date: '2027-01-01 10:00:00' })).json();
  const back = await fetch(BASE + '/api/backup/restore', { method: 'POST', headers: { 'Content-Type': 'application/gzip' }, body: backup });
  assert.strictEqual(back.status, 200);
  const done = await back.json();
  assert.ok(done.files.includes('flights.json') && !done.restarting);
  assert.ok(fs.readdirSync(path.join(dir, 'data', 'backups')).some(n => n.startsWith('before-restore-')));
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'flights.json'), 'utf8'));
  assert.ok(!onDisk.some(f => f.id === added.id), 'the flight added after the backup is gone from the file');
});

test('backup: without the sports activities when asked', async () => {
  const { execFileSync } = require('child_process');
  const file = path.join(dir, 'n.tar.gz');
  fs.writeFileSync(file, Buffer.from(await (await call('GET', '/api/backup?activities=0')).arrayBuffer()));
  const names = execFileSync('tar', ['-tzf', file]).toString().split('\n');
  assert.ok(names.includes('flights.json') && !names.includes('garmin.json') && !names.some(n => n.startsWith('tracks')), names.join(','));
  assert.strictEqual(JSON.parse(execFileSync('tar', ['-xzOf', file, 'manifest.json']).toString()).activities, false);
});

test('backup: what is not a Cairn backup is refused, and nothing changes', async () => {
  const { execFileSync } = require('child_process');
  const bad = await fetch(BASE + '/api/backup/restore', { method: 'POST', headers: { 'Content-Type': 'application/gzip' }, body: Buffer.from('not a backup') });
  assert.strictEqual(bad.status, 400);
  const src = fs.mkdtempSync(path.join(require('os').tmpdir(), 'cairn-evil-'));
  fs.writeFileSync(path.join(src, 'manifest.json'), JSON.stringify({ app: 'cairn' }));
  fs.writeFileSync(path.join(src, 'secret'), '{"rapidapi_key": "x"}');
  execFileSync('tar', ['-czf', path.join(src, 'x.tar.gz'), '-C', src, 'manifest.json', 'secret']);
  const evil = await fetch(BASE + '/api/backup/restore', { method: 'POST', headers: { 'Content-Type': 'application/gzip' }, body: fs.readFileSync(path.join(src, 'x.tar.gz')) });
  assert.strictEqual(evil.status, 400);
  assert.match((await evil.json()).error, /not a Cairn backup/);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'secret'), 'utf8'), '{}');
});

test('answers only for this computer, and nothing another site sends changes anything', async () => {
  const ask = (method, headers, body) => new Promise((resolve, reject) => {
    const r = require('node:http').request({ host: '127.0.0.1', port: PORT, path: '/api/health/dedupe', method, headers }, res => {
      res.resume(); res.on('end', () => resolve({ status: res.statusCode, frame: res.headers['x-frame-options'] }));
    });
    r.on('error', reject);
    r.end(body);
  });
  assert.strictEqual((await ask('POST', { Host: 'evil.example:39123' })).status, 403);  // a name pointed at 127.0.0.1
  assert.strictEqual((await ask('POST', { Host: `127.0.0.1:${PORT}`, Origin: 'https://evil.example' })).status, 403);
  assert.strictEqual((await ask('POST', { Host: `localhost:${PORT}`, 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'text/plain' }, 'x')).status, 403);
  const own = await ask('POST', { Host: `localhost:${PORT}`, Origin: `http://localhost:${PORT}`, 'Sec-Fetch-Site': 'same-origin' });
  assert.deepStrictEqual(own, { status: 200, frame: 'DENY' });
  const r = await fetch(`${BASE}/api/tripit/import-ical`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'https://evil.example/?tripit.com' }) });
  assert.strictEqual(r.status, 400);  // only TripIt's own feed
});

test('a flight, trip or stay with odd fields is refused: codes as codes, dates as dates, no markup kept', async () => {
  const status = async (url, body, method = 'POST') => (await fetch(`${BASE}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).status;
  assert.strictEqual(await status('/api/flights', { from: '<img src=x onerror=alert(1)>', to: 'LIS', date: '2026-01-01 10:00:00' }), 400);
  assert.strictEqual(await status('/api/flights', { from: 'AMS', to: 'LIS', date: '<svg onload=f()>' }), 400);
  assert.strictEqual(await status('/api/ground', { mode: '<b>x</b>', from: 'A', to: 'B', date: '2026-01-01 10:00:00' }), 400);
  assert.strictEqual(await status('/api/ground', { mode: 'bus', from: { x: 1 }, to: 'B', date: '2026-01-01 10:00:00' }), 400);
  assert.strictEqual(await status('/api/stays', { code: 'X1', place: 'Faro', start: 'tomorrow' }), 400);
  assert.strictEqual(await status('/api/flights/1', { airline: 'KLM', from: 'AMS' }, 'PUT'), 200);
});

test('listens on 127.0.0.1 only', async (t) => {
  const lan = Object.values(os.networkInterfaces()).flat().find(a => a && a.family === 'IPv4' && !a.internal);
  if (!lan) return t.skip('no non-loopback IPv4 address');
  const connected = await new Promise(resolve => {
    const s = net.connect(PORT, lan.address);
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
  assert.strictEqual(connected, false, `port ${PORT} reachable on ${lan.address}`);
});

test('the years side by side; gaps; a climb route needs a climb and a place near it', async () => {
  const years = await (await fetch(`${BASE}/api/review/by-year`)).json();
  assert.ok(Array.isArray(years));
  years.forEach(y => assert.deepStrictEqual(Object.keys(y).sort(),
    ['away', 'climbs', 'countries', 'days', 'distance', 'eur', 'newCountries', 'newTowns', 'nights', 'photos', 'towns', 'trips', 'year']));
  const gaps = await (await fetch(`${BASE}/api/suggestions/gaps`)).json();
  assert.ok(Array.isArray(gaps.unreached) && Array.isArray(gaps.quiet));
  for (const q of ['from=abc', 'from=91,0', 'from=1,2,3', '']) {
    assert.strictEqual((await fetch(`${BASE}/api/climbs/nothing/gpx?${q}`)).status, 400, q);
  }
});

test('the report: a page to print, with a "Save as PDF" button', async () => {
  const res = await fetch(`${BASE}/report?from=2020&photos=0`);
  assert.strictEqual(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const html = await res.text();
  assert.match(html, /<h1>Your travels<\/h1>/);
  assert.match(html, /Save as PDF/);
});

test('Apple Health: workouts Garmin does not have, and steps on the days Garmin has none', async () => {
  const known = (await (await call('GET', '/api/activities')).json()).map(a => a.id);
  const run = { id: 900000000000 + 1717400000, name: 'Run (Watch)', sport: 'Run', source: 'health', date: '2024-06-03 09:33:20', start: 1717400000, distance: 5,
    moving_time: 1800, elapsed_time: 1800, elevation: 0, heartrate: null, trainer: true, path: '', at: null, tiles: [] };
  const again = { ...run, id: 900000000000 + 1717225260, sport: 'Ride', date: '2024-06-01 09:01:00', start: 1717225260 };  // Garmin's ride, from Health
  // Garmin's ride again, written to Health two hours off (the wrong time zone), as long; and one from Garmin Connect
  const shifted = { ...run, id: 900000000000 + 1717218000, sport: 'Ride', start: 1717218000, distance: 15.1, app: 'Strava' };
  const connect = { ...run, id: 900000000000 + 1717500000, sport: 'Swim', start: 1717500000, distance: 1, app: 'Connect' };
  fs.writeFileSync(path.join(dir, 'data', 'health.json'), JSON.stringify({ activities: [run, again, shifted, connect], days: { '2024-06-03': { steps: 9000, floors: 4 } } }));
  assert.deepStrictEqual((await (await call('GET', '/api/activities')).json()).map(a => a.id).sort(), [...known, run.id].sort());
  assert.deepStrictEqual((await (await call('GET', '/api/wellness?from=2024-06-03&to=2024-06-03')).json()), { '2024-06-03': { steps: 9000, floors: 4 } });
  fs.rmSync(path.join(dir, 'data', 'health.json'));
});

test('Spotify: its songs on the days Last.fm has none; days abroad on it that no trip explains, until dismissed', async () => {
  fs.writeFileSync(path.join(dir, 'data', 'spotify.json'), JSON.stringify({ plays: [[Date.UTC(2021, 4, 5, 20) / 1000, 'Band', 'Song', 'LP']],
    countries: { '2021-05-05': { PT: 5 }, '2021-05-06': { PT: 1, UA: 9 } } }));  // Ukraine: home (the hometown set above)
  const m = await (await call('GET', '/api/music?from=2021-05-05&to=2021-05-05')).json();
  assert.deepStrictEqual([m.plays, m.tracks[0].name], [1, 'Song']);
  const list = await (await call('GET', '/api/suggestions/spotify')).json();
  assert.deepStrictEqual(list.map(r => [r.country, r.first, r.last, r.days, r.plays]), [['PT', '2021-05-05', '2021-05-05', 1, 5]]);
  await call('POST', '/api/suggestions/dismiss', { key: list[0].key });
  assert.deepStrictEqual(await (await call('GET', '/api/suggestions/spotify')).json(), []);
  fs.rmSync(path.join(dir, 'data', 'spotify.json'));
});

test('on this day: the years before on that date; to the alerts channel only when turned on', async () => {
  const list = await (await call('GET', '/api/onthisday?date=2027-11-16')).json();
  assert.deepStrictEqual(list.map(x => [x.day, x.years, x.flights.map(f => f.from)]), [['2026-11-16', 1, ['AMS']]]);
  assert.deepStrictEqual(await (await call('GET', '/api/onthisday?date=2027-01-05')).json(), []);
  assert.strictEqual((await (await call('GET', '/api/settings')).json()).onthisday_discord, false);
  await call('PUT', '/api/home', { onthisday_discord: true });
  assert.strictEqual((await (await call('GET', '/api/settings')).json()).onthisday_discord, true);
  await call('PUT', '/api/home', { onthisday_discord: false });
  assert.strictEqual((await (await call('GET', '/api/settings')).json()).onthisday_discord, false);
});

test('days per country per year, and the Schengen count; a trip as KML, GPX and a page to share without its private things', async () => {
  const stay = await (await call('POST', '/api/stays', { code: 'export-stay', what: 'stay', place: 'Eindhoven', hotel: 'Hotel Hidden', start: '2018-07-01', end: '2018-07-04', lat: 51.44, lon: 5.48 })).json();
  const y = await (await call('GET', '/api/countries/years')).json();
  assert.ok(y.rows.find(r => r.cc === 'NL' && !r.home).byYear['2018'] >= 3 && y.abroad['2018'] >= 3, JSON.stringify(y.rows));
  assert.deepStrictEqual([y.schengen.limit, y.schengen.window, typeof y.schengen.today], [90, 180, 'number']);
  const trip = (await (await call('GET', '/api/trips')).json()).find(t => t.start === '2018-07-01');
  const kml = await (await call('GET', `/api/trips/${trip.id}/export/kml`)).text();
  assert.match(kml, /<kml[^]*Hotel Hidden[^]*<coordinates>5\.48,51\.44,0<\/coordinates>/);
  const gpx = await call('GET', `/api/trips/${trip.id}/export/gpx`);
  assert.match(gpx.headers.get('content-disposition'), /attachment; filename="2018-07-01-.*\.gpx"/);
  assert.match(await gpx.text(), /<wpt lat="51\.44" lon="5\.48"><name>Hotel Hidden<\/name>/);
  const page = await (await call('GET', `/api/trips/${trip.id}/export/html`)).text();
  assert.ok(page.includes('<title>') && page.includes('Night in') && !page.includes('Hotel Hidden'));
  assert.strictEqual((await call('GET', `/api/trips/${trip.id}/export/pdf`)).status, 404);
  // its cover: chosen, then Cairn's own choice again (none: no photos); its route, the town of each day
  assert.deepStrictEqual([trip.cover, trip.route], [null, [[51.44, 5.48]]]);
  assert.deepStrictEqual(await (await call('PUT', `/api/trips/${trip.id}/cover`, { photo: 'abc123' })).json(), { cover: 'abc123' });
  assert.strictEqual((await (await call('GET', '/api/trips')).json()).find(t => t.id === trip.id).cover, 'abc123');
  assert.strictEqual((await call('PUT', `/api/trips/${trip.id}/cover`, { photo: '<x>' })).status, 400);
  await call('PUT', `/api/trips/${trip.id}/cover`, { photo: null });
  assert.strictEqual((await (await call('GET', '/api/trips')).json()).find(t => t.id === trip.id).cover, null);
  await call('DELETE', `/api/stays/${stay.id}`);
});

test('Wallet: boarding passes give their flights seats and booking codes, list the flights and trips missing; tickets on their days', async () => {
  const pass = (name, d, enc) => {
    const p = path.join(dir, 'passes', `${name}.pkpass`);
    fs.mkdirSync(p, { recursive: true });
    fs.writeFileSync(path.join(p, 'pass.json'), Buffer.from(JSON.stringify(d), enc || 'utf8'));
  };
  // IATA's barcode: name, booking, from, to, airline, flight, day of the year, cabin, seat, ...
  const bcbp = (pnr, from, to, num, julian, seat) => `M1${'EXAMPLE/ANN'.padEnd(20)}E${pnr.padEnd(7)}${from}${to}KL ${num.padStart(4, '0')} ${julian}Y${seat}0012 100`;
  const air = (date, msg) => ({ formatVersion: 1, serialNumber: msg.slice(22, 36) + (date || ''), passTypeIdentifier: 'pass.test', organizationName: 'KLM',
    ...(date && { relevantDate: date }), barcode: { message: msg, format: 'PKBarcodeFormatAztec' }, boardingPass: { transitType: 'PKTransitTypeAir' } });
  const there = await (await call('POST', '/api/flights', { date: '2031-11-16 16:10:00', from: 'MAD', to: 'LIS', flight_number: 'KL1234' })).json();
  const back = await (await call('POST', '/api/flights', { date: '2031-11-20 10:00:00', from: 'LIS', to: 'MAD', flight_number: 'KL1235' })).json();
  pass('kl1234', air('2031-11-16T16:10:00+01:00', bcbp('ABC123', 'MAD', 'LIS', '1234', '320', '012A')));
  pass('kl1235', air('', bcbp('DEF456', 'LIS', 'MAD', '1235', '324', '003C')), 'utf16le');  // no date: its day of the year; UTF-16
  pass('later', air('2031-11-18T16:10:00+01:00', bcbp('GHI789', 'MAD', 'LIS', '1234', '322', '014B')));  // Cairn has it two days off
  pass('missing', air('2030-03-01T08:00:00+01:00', bcbp('JKL012', 'MAD', 'AMS', '0601', '060', '021F')));
  pass('train', { formatVersion: 1, serialNumber: 't1', passTypeIdentifier: 'pass.rail', organizationName: 'Comboios', relevantDate: '2030-03-02T10:00:00+00:00',
    boardingPass: { transitType: 'PKTransitTypeTrain', primaryFields: [{ key: 'origin', label: 'origin_label', value: 'LISBOA ORIENTE' }, { key: 'destination', label: 'PORTO', value: '13:00' }] } });
  pass('fado', { formatVersion: 1, serialNumber: 'e1', passTypeIdentifier: 'pass.event', organizationName: 'Casa', relevantDate: '2031-11-17T20:00:00+00:00',
    eventTicket: { primaryFields: [{ key: 'event', value: 'Fado night' }], secondaryFields: [{ key: 'venue', value: 'Casa do Fado\nRua 1' }] } });
  const d = await (await call('GET', '/api/suggestions/wallet')).json();
  assert.deepStrictEqual([d.passes, d.matched, d.fill], [6, 2, { flights: 2, seats: 2, bookings: 2 }]);
  assert.deepStrictEqual(d.flights.map(x => [x.day, x.time, x.flight_number, x.seat, x.close?.id ?? null]), [['2031-11-18', '16:10', 'KL1234', '14B', there.id], ['2030-03-01', '08:00', 'KL601', '21F', null]]);
  assert.deepStrictEqual(d.ground.map(x => [x.day, x.mode, x.from, x.to]), [['2030-03-02', 'train', 'Lisboa Oriente', 'Porto']]);
  assert.deepStrictEqual((await (await call('GET', '/api/wallet/tickets?from=2031-11-16&to=2031-11-20')).json()).map(t => [t.day, t.time, t.title, t.venue]),
    [['2031-11-17', '20:00', 'Fado night', 'Casa do Fado']]);
  await call('POST', '/api/suggestions/dismiss', { key: d.flights[1].key });
  assert.strictEqual((await (await call('GET', '/api/suggestions/wallet')).json()).flights.length, 1);
  assert.deepStrictEqual(await (await call('POST', '/api/wallet/fill', {})).json(), { flights: 2 });
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'flights.json'), 'utf8'));
  assert.deepStrictEqual([there, back].map(x => onDisk.find(f => f.id === x.id)).map(f => [f.seat, f.class, f.booking]), [['12A', 'Y', 'ABC123'], ['3C', 'Y', 'DEF456']]);
  assert.ok(fs.readdirSync(path.join(dir, 'data', 'backups')).some(n => n.startsWith('flights.before-wallet.')));
  assert.strictEqual((await (await call('GET', '/api/suggestions/wallet')).json()).fill.flights, 0);  // never over what is there
  fs.rmSync(path.join(dir, 'passes'), { recursive: true });
  for (const f of [there, back]) await call('DELETE', `/api/flights/${f.id}`);
});

test('code: your commits by place, once imported', async () => {
  assert.strictEqual(await (await call('GET', '/api/code')).json(), null);
  fs.writeFileSync(path.join(dir, 'data', 'github.json'), JSON.stringify({ login: 'me', commits: [[Date.UTC(2026, 10, 17, 9) / 1000, 0, 'me/app', 'Fix']] }));
  const c = await (await call('GET', '/api/code')).json();
  assert.deepStrictEqual([c.commits, c.repos, c.first, c.hours[9]], [1, 1, '2026-11-17', 1]);
  fs.rmSync(path.join(dir, 'data', 'github.json'));
});

test('a big answer is gzipped for a browser that takes it, a small one and one for another client not', async () => {
  const made = [];
  for (let i = 0; i < 150; i++)  // enough flights for /api/flights to pass 16 kB
    made.push(await (await call('POST', '/api/flights', { date: `2003-0${1 + (i % 9)}-1${i % 10}`, from: 'AMS', to: 'BCN', flight_number: `XX${100 + i}`, notes: 'a made-up flight '.repeat(8) })).json());
  const http = require('http');
  const get = (p, enc) => new Promise((ok, no) => http.get(BASE + p, { headers: enc ? { 'Accept-Encoding': enc } : {} }, res => {
    const parts = []; res.on('data', c => parts.push(c)); res.on('end', () => ok({ res, body: Buffer.concat(parts) }));
  }).on('error', no));
  const big = await get('/api/flights', 'gzip, deflate');
  assert.strictEqual(big.res.headers['content-encoding'], 'gzip');
  const flights = JSON.parse(require('zlib').gunzipSync(big.body));
  assert.ok(flights.length > 50);
  assert.strictEqual((await get('/api/flights')).res.headers['content-encoding'], undefined);
  assert.deepStrictEqual(JSON.parse((await get('/api/flights')).body), flights);
  assert.strictEqual((await get('/api/settings', 'gzip')).res.headers['content-encoding'], undefined);
  for (const f of made) await call('DELETE', `/api/flights/${f.id}`);
});

test('World Heritage sites and national parks: all of them, none been to from flights alone', async () => {
  const d = await (await fetch(`${BASE}/api/sites`)).json();
  assert.ok(d.unesco.length > 1000 && d.park.length > 3000, `${d.unesco.length} sites, ${d.park.length} parks`);
  assert.ok(d.unesco.every(s => s.id && s.name && s.pts.length && Array.isArray(s.days)));
  // the fixtures only fly AMS → LIS → AMS: no site from those days (sites.test.js has a site at an airport)
  assert.deepStrictEqual(d.unesco.filter(s => s.days.some(x => x.startsWith('2026-11-16') || x.startsWith('2026-11-20'))).map(s => s.name), []);
});
