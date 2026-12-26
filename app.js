'use strict';
process.env.PWD = process.cwd();

const express = require('express');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { randomBytes, createHmac } = require('crypto');
const ground = require('./ground');
const stravaSync = require('./strava');
const activitySources = require('./activities');
const cities = require('./cities');
const regionLists = require('./regions');
const zlib = require('zlib');

// --- Config & Secret ---

function loadJSON(filePath, label) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (_) {
    console.error(`[error] ${label} not found: ${filePath}`);
    process.exit(1);
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    console.error(`[error] ${label} is not valid JSON: ${e.message}`);
    process.exit(1);
  }
}

const defaults = loadJSON(path.join(__dirname, 'default.config'), 'default.config');
const overrides = loadJSON(path.join(__dirname, 'config'), 'config');
const config = { ...defaults, ...overrides };

const secret = loadJSON(path.join(__dirname, 'secret'), 'secret');

const DATA_DIR      = path.join(__dirname, config.data_dir);
// tripmail's section of config and secret (called flightmail before, which still works)
const mailSection = c => ({ ...(c?.flightmail || {}), ...(c?.tripmail || {}) });
const homeAirports = () => mailSection(config).home_airports || ['AMS', 'EIN', 'RTM'];
const AIRPORTS_FILE = path.join(__dirname, config.airports_file);
const FLIGHTS_FILE  = path.join(__dirname, config.flights_file);
const GROUND_FILE   = path.join(__dirname, config.ground_file);
const STAYS_FILE    = path.join(__dirname, config.stays_file);
const PHOTOS_FILE   = path.join(__dirname, config.photos_file);
const TIMELINE_FILE = path.join(__dirname, config.timeline_file);
const GARMIN_FILE   = path.join(__dirname, config.garmin_file);

// Strava: the keys are read from secret each time, so adding them needs no restart
const strava = stravaSync.create({
  tokenFile: path.join(__dirname, config.strava_token_file), dataFile: path.join(__dirname, config.strava_file),
  redirectUri: `http://localhost:${config.port}/auth/strava/callback`,
  keys() {
    let s = secret;  // what was read at startup, while the file is being edited
    try { s = JSON.parse(fs.readFileSync(path.join(__dirname, 'secret'), 'utf8')); } catch (_) {}
    return { id: String(s.strava_client_id || ''), secret: s.strava_client_secret || '' };
  }
});
const AIRPORTS_URL  = 'https://raw.githubusercontent.com/jpatokal/openflights/master/data/airports.dat';

// --- In-memory stores ---

let airports = {}; // IATA -> {name, city, country, lat, lon}
let flights  = [];
let trips    = []; // trains, buses and ferries (ground.js)
let stays    = []; // hotels, Airbnbs and rental cars

// --- Helpers ---

function httpsGet(url) {
  return new Promise((resolve, reject) => {
    https.get(url, res => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        return httpsGet(res.headers.location).then(resolve).catch(reject);
      }
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve(data));
    }).on('error', reject);
  });
}


function parseCSVLine(line) {
  const fields = [];
  let cur = '';
  let inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') { inQuote = !inQuote; }
    else if (c === ',' && !inQuote) { fields.push(cur); cur = ''; }
    else { cur += c; }
  }
  fields.push(cur);
  return fields;
}

// airports opened since OpenFlights' list was last updated (2017): a flight there has no distance or line otherwise
const NEWER_AIRPORTS = {
  BER: { name: 'Berlin Brandenburg Airport', city: 'Berlin', country: 'Germany', lat: 52.3667, lon: 13.5033, tz: 'Europe/Berlin' },
  YIA: { name: 'Yogyakarta International Airport', city: 'Yogyakarta', country: 'Indonesia', lat: -7.9047, lon: 110.0573, tz: 'Asia/Jakarta' }
};

// airports.dat has no time zone ("\\N") for these, so their times could not be read
const MISSING_TZ = { IST: 'Europe/Istanbul', SAW: 'Europe/Istanbul', OGU: 'Europe/Istanbul', DOH: 'Asia/Qatar', PKX: 'Asia/Shanghai' };

// an airline by the code its flight numbers start with, as it is called now: airlines.dat and the lookups still give
// a defunct airline that once had the code (VJ was Royal Air Cambodge, PC Air Fiji, PS Pacific Southwest), an old
// name, or none; a flight's airline is set from this when it is loaded, added or changed
const AIRLINE_NOW = { VJ: 'VietJet Air', '9G': 'Sun PhuQuoc Airways', PC: 'Pegasus Airlines', PS: 'Ukraine International Airlines',
  S4: 'Azores Airlines', HV: 'Transavia' };
function airlineNow(f) {
  const m = /^([A-Z0-9]{2})\s?\d/.exec((f.flight_number || '').toUpperCase()), now = m && AIRLINE_NOW[m[1]];
  if (!now || f.airline === now) return false;
  f.airline = now;
  return true;
}

function parseAirports(dat) {
  const result = {};
  for (const line of dat.split('\n')) {
    if (!line.trim()) continue;
    const f = parseCSVLine(line);
    if (f.length < 8) continue;
    const iata = f[4].replace(/"/g, '').trim();
    if (!iata || iata === '\\N' || iata === '-') continue;
    result[iata] = {
      name:    f[1].replace(/"/g, '').trim(),
      city:    f[2].replace(/"/g, '').trim(),
      country: f[3].replace(/"/g, '').trim(),
      lat:     parseFloat(f[6]),
      lon:     parseFloat(f[7]),
      tz:      (f[11] || '').replace(/"/g, '').trim()
    };
  }
  return result;
}

function parseFlightsCSV(csv) {
  const lines = csv.trim().split('\n');
  const headers = lines[0].split(',').map(h => h.trim().toLowerCase());
  return lines.slice(1).map((line, idx) => {
    if (!line.trim()) return null;
    const f = parseCSVLine(line);
    const obj = {};
    headers.forEach((h, i) => { obj[h] = (f[i] || '').trim(); });
    return {
      id:            idx + 1,
      date:          obj['date'] || '',
      from:          obj['from'] || '',
      to:            obj['to'] || '',
      flight_number: obj['flight_number'] || '',
      airline:       obj['airline'] || '',
      // openflights CSV exports distance in statute miles; convert to km
      distance:      Math.round((parseInt(obj['distance']) || 0) * 1.60934),
      duration:      obj['duration'] || '',
      seat:          obj['seat'] || '',
      seat_type:     obj['seat_type'] || '',
      class:         obj['class'] || '',
      reason:        obj['reason'] || '',
      plane:         obj['plane'] || '',
      registration:  obj['registration'] || '',
      trip:          obj['trip'] || '',
      note:          obj['note'] || ''
    };
  }).filter(Boolean);
}

function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const toRad = x => x * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 +
            Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

// bumped on every save: what is worked out from the data (placesAndDays) is worked out again
let dataVersion = 0;
function saveFlights() {
  fs.writeFileSync(FLIGHTS_FILE, JSON.stringify(flights, null, 2));
  dataVersion++;
}

function nextId(list = flights) {
  return list.reduce((max, f) => Math.max(max, f.id || 0), 0) + 1;
}

function saveTrips() {
  fs.writeFileSync(GROUND_FILE, JSON.stringify(trips, null, 2));
  dataVersion++;
}

function saveStays() {
  fs.writeFileSync(STAYS_FILE, JSON.stringify(stays, null, 2));
  dataVersion++;
}

// Booking codes of stays you deleted (a cancelled booking, a plan that did not happen): a mail sending one again, such as
// the history import, does not bring it back. Next to the stays file, as <name>.removed.json.
const REMOVED_FILE = STAYS_FILE.replace(/(\.json)?$/, '.removed.json');
let removedStays = new Set();
try { removedStays = new Set(JSON.parse(fs.readFileSync(REMOVED_FILE, 'utf8'))); } catch (_) {}
function removeStayCode(code) {
  if (!code) return;
  removedStays.add(code);
  fs.writeFileSync(REMOVED_FILE, JSON.stringify([...removedStays], null, 2));
}

// A file an import script wrote (photos, Timeline), read again when it changes; [] or {} when there is none
const imported = {};
function readImport(file, empty) {
  try {
    const mtime = fs.statSync(file).mtimeMs;
    if (imported[file]?.mtime !== mtime) imported[file] = { mtime, data: JSON.parse(fs.readFileSync(file, 'utf8')) };
    return imported[file].data;
  } catch (_) {  // no such file: the same empty value each time, so what is worked out from it is kept (one per shape asked)
    if (imported[file]?.mtime !== 'missing') imported[file] = { mtime: 'missing', empties: {} };
    const shape = JSON.stringify(empty);
    return imported[file].empties[shape] ??= empty;
  }
}

// Places and tracks of new ground trips and places of stays, one pass at a time, when ground_lookups is on
let lookingUp = false, lookAgain = false;
// Where your photos and Timeline put you during a car journey, in time order (ground.js routes it through them): from
// leaving until arriving, or with no arrival time as long as the road would take and two hours more; a journey that
// knows only its day (noon, no arrival) the whole day. Up to the first one at the far end.
function journeyClues(t, a, b) {
  // local times in the zone of the town at each end (cities.js), so photos with their UTC times fall in the trip's hours
  const unix = (s, at) => cities.localUnix(loadTowns(), s, at[0], at[1]);
  const dayOnly = !t.arrival && /12:00:00$/.test(t.date || ''), start = unix(dayOnly ? `${t.date.slice(0, 10)} 00:00` : t.date, a);
  if (start == null) return [];
  const end = t.arrival ? unix(t.arrival, b) : start + (dayOnly ? 30 : ground.km(a, b) / 50 + 2) * 3600;
  const flying = flyingSpans().filter(([off, on]) => on > start && off < end);  // a flight home after the drive: its photos are no road
  const seen = ownPlacePhotos().filter(p => p[1] >= start && p[1] <= end && !flying.some(([off, on]) => p[1] > off && p[1] < on)).map(p => [p[1], p[2], p[3]]);
  (readImport(TIMELINE_FILE, {}).visits || []).forEach(v => { const s = unix(v.start, [v.lat, v.lon]); if (s >= start && s <= end) seen.push([s, v.lat, v.lon]); });
  // nor one too far from the last to have been driven to (over 200 km/h: a flight with no times, its photos the plane's)
  const out = [];
  let last = [start, ...a];
  for (const [t, lat, lon] of seen.sort((x, y) => x[0] - y[0])) {
    if (ground.km([lat, lon], last.slice(1)) > 200 * Math.max(t - last[0], 60) / 3600) continue;
    out.push([lat, lon]);
    last = [t, lat, lon];
    if (ground.km([lat, lon], b) < 10) break;
  }
  return out;
}

function lookUpTrips() {
  if (!config.ground_lookups) return;
  if (lookingUp) { lookAgain = true; return; }
  lookingUp = true;
  // seen: where everything but the stays puts you on those days, to place a stay by
  const seen = (from, to) => placesAndDays(from, to, { stays: false }).map(p => p.at);
  loadTowns();
  const known = name => (towns ? cities.biggestNamed(towns, name) : null);
  const store = { trips, stays, flights: () => flights, airports: () => airports, save: saveTrips, saveStays, seen, known, clues: journeyClues };
  ground.enrich(store).then(r => { if (r?.later) setTimeout(lookUpTrips, 6 * 60e3).unref(); })  // trains waiting for Overpass or BRouter
    .catch(e => console.warn('[ground]', e.message)).finally(() => {
    lookingUp = false;
    if (lookAgain) { lookAgain = false; lookUpTrips(); }
  });
}

// --- AeroDataBox lookup ---

function actualTimes(f) {
  const live = x => (x?.quality || []).includes('Live') && x?.revisedTime?.local;
  const at = t => (t || '').slice(0, 16).replace(' ', 'T');
  const dep = f.departure || {}, arr = f.arrival || {};
  return {
    status: f.status || '',
    departure_actual: at(live(dep) ? dep.revisedTime.local : dep.runwayTime?.local),
    arrival_actual: at(live(arr) ? arr.revisedTime.local : arr.runwayTime?.local),
    arrival_actual_kind: live(arr) ? 'gate' : arr.runwayTime?.local ? 'runway' : ''
  };
}

function lookupFlightAPI(flightNumber, date) {
  const fn = flightNumber.replace(/\s+/g, '').toUpperCase();
  const options = {
    hostname: 'aerodatabox.p.rapidapi.com',
    path: `/flights/number/${fn}/${date}?dateLocalRole=Departure`,  // the flight leaving that day, not one arriving then
    method: 'GET',
    headers: {
      'x-rapidapi-key':  secret.rapidapi_key,
      'x-rapidapi-host': 'aerodatabox.p.rapidapi.com'
    }
  };

  return new Promise((resolve, reject) => {
    const req = https.request(options, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (!Array.isArray(json) || json.length === 0) return reject(new Error('Flight not found'));
          const f = json[0];
          const fromIata = f.departure?.airport?.iata || '';
          const toIata   = f.arrival?.airport?.iata   || '';

          let distance = Math.round(f.greatCircleDistance?.km || 0);
          if (!distance && airports[fromIata] && airports[toIata]) {
            const a = airports[fromIata], b = airports[toIata];
            distance = haversine(a.lat, a.lon, b.lat, b.lon);
          }

          let duration = '';
          const depTime = f.departure?.scheduledTime?.utc || f.departure?.scheduledTime?.local;
          const arrTime = f.arrival?.scheduledTime?.utc   || f.arrival?.scheduledTime?.local;
          if (depTime && arrTime) {
            const mins = Math.round((new Date(arrTime) - new Date(depTime)) / 60000);
            const h = Math.floor(Math.abs(mins) / 60);
            const m = Math.abs(mins) % 60;
            duration = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
          }

          resolve({
            from:           fromIata,
            to:             toIata,
            airline:        f.airline?.name  || '',
            plane:          f.aircraft?.model || '',
            distance,
            duration,
            departure_time: f.departure?.scheduledTime?.local || '',
            arrival_time:   f.arrival?.scheduledTime?.local   || '',
            // what happened, for a flight that has been (tripmail's compensation check): off and on the gate when
            // tracked live, else the runway times; status as AeroDataBox has it ("Arrived", "Canceled", ...)
            ...actualTimes(f)
          });
        } catch (e) {
          reject(new Error('Failed to parse API response: ' + e.message));
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

// --- Startup ---

async function init() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

  if (!fs.existsSync(AIRPORTS_FILE)) {
    console.log('[init] Downloading airports.dat from OpenFlights...');
    try {
      const dat = await httpsGet(AIRPORTS_URL);
      fs.writeFileSync(AIRPORTS_FILE, dat);
      console.log('[init] airports.dat saved');
    } catch (e) {
      console.warn('[warn] Could not download airports.dat:', e.message);
    }
  }

  if (fs.existsSync(AIRPORTS_FILE)) {
    airports = parseAirports(fs.readFileSync(AIRPORTS_FILE, 'utf8'));
    for (const [iata, a] of Object.entries(NEWER_AIRPORTS)) if (!airports[iata]) airports[iata] = a;
    for (const [iata, tz] of Object.entries(MISSING_TZ)) if (airports[iata] && !/\//.test(airports[iata].tz)) airports[iata].tz = tz;
    console.log(`[init] Loaded ${Object.keys(airports).length} airports`);
  }

  if (fs.existsSync(FLIGHTS_FILE)) {
    flights = JSON.parse(fs.readFileSync(FLIGHTS_FILE, 'utf8'));
    console.log(`[init] Loaded ${flights.length} flights from ${config.flights_file}`);
    const renamed = flights.filter(airlineNow).length;
    if (renamed) { saveFlights(); console.log(`[init] ${renamed} flights given their airline's current name`); }
  } else {
    const csvFile = path.join(__dirname, config.csv_backup);
    if (fs.existsSync(csvFile)) {
      console.log('[init] Importing flights from CSV backup...');
      flights = parseFlightsCSV(fs.readFileSync(csvFile, 'utf8'));
      // Fill in missing distances using airport coordinates
      flights.forEach(f => {
        if (!f.distance && airports[f.from] && airports[f.to]) {
          const a = airports[f.from], b = airports[f.to];
          f.distance = haversine(a.lat, a.lon, b.lat, b.lon);
        }
      });
      saveFlights();
      console.log(`[init] Imported and saved ${flights.length} flights`);
    } else {
      console.log('[init] No CSV backup found — starting with empty flight list');
    }
  }

  if (fs.existsSync(GROUND_FILE)) {
    trips = JSON.parse(fs.readFileSync(GROUND_FILE, 'utf8'));
    console.log(`[init] Loaded ${trips.length} ground trips from ${config.ground_file}`);
  }
  if (fs.existsSync(STAYS_FILE)) {
    stays = JSON.parse(fs.readFileSync(STAYS_FILE, 'utf8'));
    console.log(`[init] Loaded ${stays.length} stays and rental cars from ${config.stays_file}`);
  }
}

// --- Express ---

const app = express();
// Who may ask. Cairn listens on this computer only (config.host), or, with a password in secret, on the network too
// (config.host "0.0.0.0": a Cloudflare tunnel, auth.js; this computer itself needs no password). It answers only
// requests for its own names (not for a site whose name was pointed at 127.0.0.1 to read your data: DNS rebinding); config.hosts adds
// names (a reverse proxy's). Another site's page in your browser may not change anything nor read through Cairn (CSRF):
// only following a link to Cairn from elsewhere is let through (a Strava sign-in coming back). Nor may another site
// show Cairn in a frame (clicks made for you there). Other sites are told only Cairn's address, not its pages: the
// OpenStreetMap tile servers refuse requests without a Referer.
const HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', ...(config.hosts || [])].map(h => String(h).toLowerCase()));
const hostOf = h => String(h || '').toLowerCase().replace(/:\d+$/, '');
const foreignOrigin = o => { try { return !HOSTS.has(hostOf(new URL(o).host)); } catch (_) { return true; } };
app.use((req, res, next) => {
  if (!HOSTS.has(hostOf(req.headers.host))) return res.status(403).type('text').send('Cairn answers only for this computer');
  const site = req.headers['sec-fetch-site'], origin = req.headers.origin;
  const foreign = site === 'cross-site' || (origin != null && foreignOrigin(origin));
  const followed = req.method === 'GET' && req.headers['sec-fetch-mode'] === 'navigate';
  if (foreign && !followed) return res.status(403).type('text').send('Not from another site');
  res.set({ 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'", 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin' });
  next();
});
const login = require('./auth').create({ password: secret.password, days: config.login_days || 30, log: m => console.log(m) });
app.use('/login', express.urlencoded({ extended: false, limit: '10kb' }));
app.use(login.middleware);
app.use(express.json({ limit: '10mb' }));
// the bigger answers (the trains' tracks are megabytes) gzipped for a browser that takes it: a tenth as much through
// the ssh tunnel or to a phone
app.use('/api', (req, res, next) => {
  if (!/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return next();
  const json = res.json.bind(res);
  res.json = body => {
    const text = JSON.stringify(body);
    if (text === undefined || text.length < 16384) return json(body);
    zlib.gzip(text, { level: 6 }, (err, buf) => {
      if (err || res.headersSent) return err && !res.headersSent ? json(body) : undefined;
      res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
      res.send(buf);
    });
    return res;
  };
  next();
});
app.use(express.static(path.join(__dirname, 'public')));
// each tab has its own address (public/index.html): the page itself there too, so a link to /sports opens Sports
app.get(['/stats', '/sports', '/trips', '/flights', '/add'], (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.get('/api/flights', (_req, res) => {
  res.json(flights);
});

app.get('/api/airports', (_req, res) => {
  const used = new Set(flights.flatMap(f => [f.from, f.to]).filter(Boolean));
  const result = {};
  used.forEach(iata => { if (airports[iata]) result[iata] = airports[iata]; });
  res.json(result);
});

// The airlines you flew (an airline's page, public/airline.js): { name: { iata, icao, callsign, country, active } },
// the codes from OpenFlights' airlines.dat (next to airports.dat) by the airline's name, else the two-letter code most
// of its flight numbers start with
let airlineList = null;
function loadAirlineList() {
  if (airlineList) return airlineList;
  airlineList = { byName: new Map(), byCode: new Map() };
  const file = path.join(path.dirname(path.resolve(__dirname, config.airports_file || 'data/airports.dat')), 'airlines.dat');
  if (!fs.existsSync(file)) return airlineList;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const f = (line.match(/("([^"]|"")*"|[^,]*)(,|$)/g) || []).map(x => x.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"'));
    if (f.length < 8) continue;
    const a = { name: f[1], iata: /^[A-Z0-9]{2}$/.test(f[3]) ? f[3] : '', icao: /^[A-Z]{3}$/.test(f[4]) ? f[4] : '', callsign: f[5] === '\\N' ? '' : f[5],
      country: f[6] === '\\N' ? '' : f[6], active: f[7] === 'Y' };
    const better = (old, b) => !old || (b.active && !old.active) || (b.iata && !old.iata && b.active === old.active);
    const k = a.name.toLowerCase();
    if (better(airlineList.byName.get(k), a)) airlineList.byName.set(k, a);
    if (a.iata && better(airlineList.byCode.get(a.iata), a)) airlineList.byCode.set(a.iata, a);
  }
  return airlineList;
}
app.get('/api/airlines', (_req, res) => {
  const list = loadAirlineList(), codes = new Map();
  flights.forEach(f => {
    const m = /^([A-Z0-9]{2})\s?\d/.exec(f.flight_number || '');
    if (!f.airline || !m) return;
    const c = codes.get(f.airline) || new Map();
    c.set(m[1], (c.get(m[1]) || 0) + 1);
    codes.set(f.airline, c);
  });
  const out = {};
  new Set(flights.map(f => f.airline).filter(Boolean)).forEach(name => {
    const voted = [...(codes.get(name) || [])].sort((a, b) => b[1] - a[1])[0]?.[0];
    const a = list.byName.get(name.toLowerCase()) || (voted && list.byCode.get(voted)) || {};
    out[name] = { iata: voted || a.iata || '', icao: a.icao || '', callsign: a.callsign || '', country: a.country || '', active: a.active ?? null };
  });
  res.json(out);
});
// an airline's logo by its two-letter code, from pics.avs.io once and kept in data/airline_logos (a miss is not asked
// again for a month)
const LOGOS = path.join(DATA_DIR, 'airline_logos');
app.get('/api/airline-logo/:code', async (req, res) => {
  const code = String(req.params.code).toUpperCase();
  if (!/^[A-Z0-9]{2}$/.test(code)) return res.status(400).end();
  const file = path.join(LOGOS, `${code}.png`), miss = path.join(LOGOS, `${code}.none`);
  if (fs.existsSync(file)) return res.set('Cache-Control', 'max-age=604800').type('png').sendFile(file);
  if (fs.existsSync(miss) && Date.now() - fs.statSync(miss).mtimeMs < 30 * 864e5) return res.status(404).end();
  fs.mkdirSync(LOGOS, { recursive: true });
  try {
    const r = await fetch(`https://pics.avs.io/240/80/${code}.png`, { signal: AbortSignal.timeout(15000) });
    if (!r.ok || !/^image\//.test(r.headers.get('content-type') || '')) throw new Error(`HTTP ${r.status}`);
    fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
    res.set('Cache-Control', 'max-age=604800').type('png').sendFile(file);
  } catch (_) {
    fs.writeFileSync(miss, '');
    res.status(404).end();
  }
});

app.post('/api/flights/lookup', async (req, res) => {
  const { flight_number, date } = req.body;
  if (!flight_number || !date) return res.status(400).json({ error: 'flight_number and date required' });
  if (!secret.rapidapi_key) return res.status(503).json({ error: 'No RapidAPI key in secret file' });
  try {
    const result = await lookupFlightAPI(flight_number, date);
    res.json(result);
  } catch (e) {
    res.status(404).json({ error: e.message });
  }
});

// What a flight, a trip or a stay sent from the browser or an import may hold: airport codes as codes, dates as dates,
// a known way of travel; other fields text or numbers (what is shown is escaped too, but nothing odd is kept)
const WHEN = /^\d{4}-\d\d-\d\d( \d\d:\d\d(:\d\d)?)?$/, DAY = /^\d{4}-\d\d-\d\d$/, CODE = /^[A-Z0-9]{3,4}$/;
const RULES = {
  flight: { from: CODE, to: CODE, date: WHEN, arrival: WHEN },
  ground: { date: WHEN, arrival: WHEN, mode: /^(train|bus|ferry|hitch|drive|cable)$/ },
  stay: { start: DAY, end: DAY, what: /^(stay|car)$/, vehicle: /^(car|scooter)$/,  // a rental: a car, or a scooter (or moped)
    paid: /^(paid|property|later|due)$/,  // whether you still pay (tripmail, mail/stays.py PAID)
    cancel_by: /^(no|\d{4}-\d\d-\d\d( \d\d:\d\d)?)$/ }  // until when cancelling is free, where the stay is; "no": never
};
// Whether a stay is paid, said by hand (the Paid column): it stays when a later mail says otherwise (paid_by), and what
// the mail said is kept beside it (paid_mail), for the day you take your word back (paid: '')
function paidByHand(s, changes) {
  delete changes.paid_by, delete changes.paid_mail;  // Cairn's own
  if (!('paid' in changes)) return;
  if (changes.paid) { if (s.paid_by !== 'you') s.paid_mail = s.paid || ''; changes.paid_by = 'you'; }
  else { changes.paid = s.paid_mail || ''; delete s.paid_by, delete s.paid_mail; }
}
// and the mail's word on a stay you spoke for goes beside yours
function paidByMail(s, changes) {
  delete changes.paid_by, delete changes.paid_mail;
  if (s && s.paid_by === 'you' && changes.paid) { s.paid_mail = changes.paid; delete changes.paid; }
}
function badField(kind, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'a JSON object is needed';
  for (const [k, v] of Object.entries(body)) {
    const rule = RULES[kind][k];
    if (rule && v != null && v !== '' && !(typeof v === 'string' && rule.test(v))) return `${k} is not valid`;
    if (v != null && typeof v === 'object' && !(k === 'stops' && Array.isArray(v) && v.every(x => typeof x === 'string'))) return `${k} must be text or a number`;
  }
  return null;
}

app.post('/api/flights', (req, res) => {
  const f = req.body, bad = badField('flight', f);
  if (bad) return res.status(400).json({ error: bad });
  if (!f.from || !f.to || !f.date) return res.status(400).json({ error: 'from, to, and date are required' });
  // the same flight again (same day, and the same route or flight number, as tripmail checks): refused unless asked twice
  const same = !f.force && flights.find(x => (x.date || '').slice(0, 10) === f.date.slice(0, 10)
    && ((x.from === f.from && x.to === f.to) || (f.flight_number && x.flight_number === f.flight_number)));
  if (same) return res.status(409).json({ error: 'already there', same });
  delete f.force;
  airlineNow(f);
  spellAirports([f.from, f.to]);
  if (!f.distance && airports[f.from] && airports[f.to]) {
    const a = airports[f.from], b = airports[f.to];
    f.distance = haversine(a.lat, a.lon, b.lat, b.lon);
  }
  f.id = nextId();
  flights.unshift(f);
  saveFlights();
  res.json(f);
});

app.put('/api/flights/:id', (req, res) => {
  const f = flights.find(x => x.id === Number(req.params.id));
  if (!f) return res.status(404).json({ error: 'no such flight' });
  const bad = badField('flight', req.body);
  if (bad) return res.status(400).json({ error: bad });
  const { id, ...changes } = req.body;
  const moved = ('from' in changes && changes.from !== f.from) || ('to' in changes && changes.to !== f.to);
  Object.assign(f, changes);
  airlineNow(f);
  if (moved && !('distance' in changes) && airports[f.from] && airports[f.to]) {
    const a = airports[f.from], b = airports[f.to];
    f.distance = haversine(a.lat, a.lon, b.lat, b.lon);
  }
  saveFlights();
  res.json(f);
});

app.delete('/api/flights/:id', (req, res) => {
  const i = flights.findIndex(x => x.id === Number(req.params.id));
  if (i < 0) return res.status(404).json({ error: 'no such flight' });
  const [f] = flights.splice(i, 1);
  saveFlights();
  res.json({ deleted: f.id });
});

// --- Ground trips (trains, buses, ferries) ---

const { stayKind, groundKind, commuteSince, sideTrip, awayNights, sleptNights } = require('./stats');

// each train between the towns you live and work in marked commute: true (stats.js), for the map
app.get('/api/ground', (_req, res) => {
  const home = homePlaces(), since = commuteSince(trips, home);
  res.json(trips.map(t => (groundKind(t, home, since) === 'commute' ? { ...t, commute: true } : t)));
});

// One trip per calendar event, and one per departure minute and mode: posting the same trip again updates it
app.post('/api/ground', (req, res) => {
  const t = req.body, bad = badField('ground', t);
  if (bad) return res.status(400).json({ error: bad });
  if (!t.mode || !t.from || !t.to || !t.date) return res.status(400).json({ error: 'mode, from, to and date are required' });
  // the same trip again: by its calendar event, the same departure minute, or the same towns that day within three
  // hours (a calendar's time and an email's, in two time zones); not for ones added by hand with only a year or a
  // month known: several trips can share it (nor two with only their day: a day can have several)
  const town = n => (n || '').toLowerCase().replace(/\s*\(.*?\)/g, '').split(/[\s,-]+/)[0];
  const hours = (a, b) => Math.abs(Date.parse(a.replace(' ', 'T')) - Date.parse(b.replace(' ', 'T'))) / 36e5;
  const same = trips.find(x => (t.event_id && x.event_id === t.event_id)
    || (!t.approx && !x.approx && x.mode === t.mode && ((t.date.length >= 16 && (x.date || '').slice(0, 16) === t.date.slice(0, 16))
      || ((x.date || '').slice(0, 10) === t.date.slice(0, 10) && town(x.from) === town(t.from) && town(x.to) === town(t.to) && hours(x.date, t.date) <= 3))));
  if (same) {
    const { id, ...changes } = t;
    ground.forget(same, changes);
    Object.assign(same, changes);
    saveTrips();
    lookUpTrips();
    return res.json(same);
  }
  t.id = nextId(trips);
  trips.push(t);
  saveTrips();
  lookUpTrips();
  res.json(t);
});

// The car journeys' roads again (after new photos or Timeline came in): { mode: 'drive' } by default; { ids: [..] }
// those trips
app.post('/api/ground/reroute', (req, res) => {
  const { mode = 'drive', ids } = req.body || {};
  const again = trips.filter(t => (ids ? ids.includes(t.id) : t.mode === mode) && t.path_source);
  again.forEach(t => ground.forget(t, { from_lat: null }));
  saveTrips();
  lookUpTrips();
  res.json({ rerouting: again.length });
});

app.put('/api/ground/:id', (req, res) => {
  const t = trips.find(x => x.id === Number(req.params.id));
  if (!t) return res.status(404).json({ error: 'no such trip' });
  const bad = badField('ground', req.body);
  if (bad) return res.status(400).json({ error: bad });
  const { id, ...changes } = req.body;
  ground.forget(t, changes);
  Object.assign(t, changes);
  saveTrips();
  lookUpTrips();
  res.json(t);
});

app.delete('/api/ground/:id', (req, res) => {
  const i = trips.findIndex(x => x.id === Number(req.params.id));
  if (i < 0) return res.status(404).json({ error: 'no such trip' });
  const [t] = trips.splice(i, 1);
  saveTrips();
  res.json({ deleted: t.id });
});

// --- Stays and rental cars (from tripmail), photos and Timeline (from the import scripts) ---

// each with its kind of bed (stats.js: Hostel, Friend's place, ...), for the map, and the nights spent away on side
// trips (stats.js awayNights)
app.get('/api/stays', (_req, res) => {
  const away = awayNights(stays);
  res.json(stays.map(s => (s.what === 'car' ? s : { ...s, kind: stayKind(s), ...(away.has(s) && { away: away.get(s).nights }) })));
});

// One per booking code: posting the same booking again updates it
app.post('/api/stays', (req, res) => {
  const s = req.body, bad = badField('stay', s);
  if (bad) return res.status(400).json({ error: bad });
  if (!s.code || !s.place || !s.start) return res.status(400).json({ error: 'code, place and start are required' });
  if (!s.hotel) delete s.hotel;  // a mail without the hotel's name or address leaves the one Cairn has
  if (!s.address) delete s.address;
  if (!s.paid) delete s.paid;  // a mail that does not say leaves what an earlier one said
  if (!s.cancel_by) delete s.cancel_by;
  if (removedStays.has(s.code)) return res.json({ ignored: 'deleted before', code: s.code });
  const same = stays.find(x => x.code === s.code);
  // the same stay from Booking.com's data export (other numbers, same dates): it takes the mail's code and keeps its
  // hotel's position, which a mail does not give
  const exported = !same && stays.find(x => x.source === 'booking' && x.what === s.what && x.start === s.start && (x.end || '') === (s.end || ''));
  paidByMail(same || exported, s);
  if (exported) {
    Object.assign(exported, { code: s.code, price: s.price || exported.price, type: s.type || exported.type, hotel: exported.hotel || s.hotel, ...(s.address && { address: s.address }), ...(s.paid && { paid: s.paid }), ...(s.cancel_by && { cancel_by: s.cancel_by }) });
    saveStays();
    return res.json(exported);
  }
  const car = !same && !exported && s.what === 'car' && sameCar(s);
  if (car && car.contract) return res.json({ ignored: 'the counter contract of a car already there', car: car.contract });
  if (car) {  // the booking of a car added by hand (or from a trip doc or the calendar): it takes the booking's details
    const { id, ...changes } = s;
    paidByMail(car, changes);
    if (/^rental car$/i.test(changes.type || '') && car.type) delete changes.type;  // what you wrote of it stays
    ground.forgetStay(car, changes, inCountry);
    Object.assign(car, changes);
    saveStays();
    lookUpTrips();
    return res.json(car);
  }
  if (same) {
    const { id, ...changes } = s;
    if (same.source === 'booking') delete changes.place, delete changes.country;  // the hotel's place beats the mail's town
    ground.forgetStay(same, changes, inCountry);
    Object.assign(same, changes);
  } else {
    s.id = nextId(stays);
    stays.push(s);
  }
  saveStays();
  lookUpTrips();
  res.json(same || s);
});

// a mailed rental car that is one Cairn has already: one added by hand, from a trip doc or the calendar for the same
// days (a day either way), when it is the only one; or, for a contract signed at the counter (Goldcar's: one day, no
// return date), any car that covers its day ({contract}: that car)
const HANDMADE = /^(drive|calendar|manual)-|^$/;
function sameCar(s) {
  const day = d => Date.parse((d || '').slice(0, 10)), near = (a, b) => Math.abs(day(a) - day(b)) <= 864e5;
  const cars = stays.filter(x => x.what === 'car');
  if (s.provider === 'Goldcar') {
    const has = cars.find(x => x.provider !== 'Goldcar' && day(x.start) <= day(s.start) + 864e5 && day(s.start) <= day(x.end || x.start) + 864e5);
    return has && { contract: has.id };
  }
  const hand = cars.filter(x => HANDMADE.test(String(x.code || '')) && near(x.start, s.start) && near(x.end || x.start, s.end || s.start));
  return hand.length === 1 ? hand[0] : null;
}

// whether a spot lies in a country (a code, or its English name): the country of the town nearest it
let countryCodes = null;
function inCountry(lat, lon, country) {
  if (!countryCodes) {
    countryCodes = new Map();
    try {
      const dn = new Intl.DisplayNames(['en'], { type: 'region' });
      for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) { const cc = String.fromCharCode(a, b), name = dn.of(cc); if (name && name !== cc) countryCodes.set(name.toLowerCase(), cc); }
    } catch (_) {}
  }
  const c = String(country || '').trim(), cc = /^[A-Za-z]{2}$/.test(c) ? c.toUpperCase() : countryCodes.get(c.toLowerCase());
  if (!cc) return false;
  loadTowns();
  return !!towns && cities.townAt(towns, lat, lon)?.cc === cc;
}

app.put('/api/stays/:id', (req, res) => {
  const s = stays.find(x => x.id === Number(req.params.id));
  if (!s) return res.status(404).json({ error: 'no such stay' });
  const bad = badField('stay', req.body);
  if (bad) return res.status(400).json({ error: bad });
  const { id, ...changes } = req.body;
  paidByHand(s, changes);
  ground.forgetStay(s, changes, inCountry);
  Object.assign(s, changes);
  if (!s.paid) delete s.paid;
  saveStays();
  lookUpTrips();
  res.json(s);
});

app.delete('/api/stays/:id', (req, res) => {
  const i = stays.findIndex(x => x.id === Number(req.params.id));
  if (i < 0) return res.status(404).json({ error: 'no such stay' });
  const [s] = stays.splice(i, 1);
  saveStays();
  removeStayCode(s.code);
  res.json({ deleted: s.id });
});

app.get('/api/photos', (_req, res) => res.json(readImport(PHOTOS_FILE, [])));

// Every photo with its place and time (photos.js): [[id, unix time, lat, lon, video 1/0]], gzipped, with an ETag
// the photo index, with the photos you placed by hand (#place-photos, below) and those of Google Photos albums that
// have no place of their own at the album's (albums.js)
const PHOTO_PLACES = path.join(DATA_DIR, 'photo_places.json'), PHOTO_UNPLACED = path.join(DATA_DIR, 'photo_unplaced.json');
// the photos with no place you took out of Cairn (#place-photos): { file: { t, name, at } }; left alone in Apple Photos
const PHOTO_REMOVED = path.join(DATA_DIR, 'photo_removed.json');
// Days of photos placed by hand whose date is when they were copied or scanned, not taken (a few years of prints
// scanned on one evening, a friend's photos copied in one go): two or more jumps of over BATCH_JUMP_KM within an hour,
// or BATCH_SAME photos or more within BATCH_SAME_S over BATCH_JUMP_KM apart. A flight has one such jump at most
const BATCH_JUMP_KM = 300, BATCH_JUMPS = 2, BATCH_SAME = 10, BATCH_SAME_S = 600;
function copiedDays(places) {
  const byDay = new Map();
  for (const v of Object.values(places)) {
    if (v.auto || v.t == null) continue;
    const d = new Date(v.t * 1000).toISOString().slice(0, 10);
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d).push(v);
  }
  const out = new Set();
  byDay.forEach((vs, d) => {
    if (vs.length < 3) return;
    const s = [...vs].sort((a, b) => a.t - b.t), far = (a, b) => ground.km([a.lat, a.lon], [b.lat, b.lon]) > BATCH_JUMP_KM;
    let jumps = 0;
    for (let i = 1; i < s.length; i++) if (s[i].t - s[i - 1].t < 3600 && far(s[i - 1], s[i])) jumps++;
    const tight = s.length >= BATCH_SAME && s[s.length - 1].t - s[0].t <= BATCH_SAME_S && s.some(x => far(s[0], x));
    if (jumps >= BATCH_JUMPS || tight) out.add(d);
  });
  return out;
}
let placedMemo = { places: null, albums: null, out: [], copied: new Set() };
function placedPhotos() {
  const places = readImport(PHOTO_PLACES, {}), al = typeof albums !== 'undefined' ? albums.photoEntries() : [];
  if (placedMemo.places !== places || placedMemo.albums !== al) {
    // a photo placed here, by you or by itself, is not also at its album's place
    // (a 'c': placed by Cairn itself, a guess: not for what needs the exact spot, nor for placing more; a 'y': its
    // camera's date is wrong (undated): on the map, not counted for its day)
    // (and a 'y' for a day of photos copied or scanned in one go: copiedDays)
    const copied = copiedDays(places), copiedOn = v => !v.auto && v.t != null && copied.has(new Date(v.t * 1000).toISOString().slice(0, 10));
    placedMemo = { places, albums: al, copied, out: [...Object.entries(places).map(([file, v]) => [v.t, v.lat, v.lon, file, v.undated || copiedOn(v) ? 'y' : v.auto ? 'c' : '']), ...al.filter(e => !places[e[3]])] };
  }
  return placedMemo.out;
}
const photoIndex = require('./photos').create({ file: path.join(DATA_DIR, 'photo_points.json'), cache: path.join(DATA_DIR, 'photo_cache'), readImport,
  extra: placedPhotos });
// the photos as each use wants them: with a date of their own (not only an album's year: those make no day), and with
// a place of their own (not their album's: for what needs the exact spot, the climbs and the photo suggestions)
const photosBy = test => { let seen = null, out = []; return () => { const l = photoIndex.list(); if (l !== seen) { seen = l; out = l.filter(test); } return out; }; };
const datedPhotos = photosBy(p => p[5] !== 'y'), ownPlacePhotos = photosBy(p => !p[5]);
app.get('/api/photos/points', (req, res) => {
  const { json, gz, etag } = photoIndex.payload();
  res.set({ ETag: etag, 'Cache-Control': 'no-cache', Vary: 'Accept-Encoding', 'Content-Type': 'application/json' });
  if (req.headers['if-none-match'] === etag) return res.status(304).end();
  if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return res.set('Content-Encoding', 'gzip').send(gz);
  res.send(json);
});
// one photo: a thumbnail (/thumb) or the whole of it (/full), from the file on this Mac
app.get('/api/photos/:id/:size(thumb|small|full)', async (req, res) => {
  const made = await ({ thumb: photoIndex.thumb, small: photoIndex.small, full: photoIndex.full })[req.params.size](req.params.id);
  if (!made) return res.status(404).json({ error: 'no such photo here (or it could not be converted)' });
  res.set('Cache-Control', 'max-age=604800').type(made.type).sendFile(made.file);
});

// --- Placing photos by hand (#place-photos): the library's photos with no place (data/photo_unplaced.json, from
// imports/photos.py --unplaced), placed in a town or at a spot on the map; kept in data/photo_places.json
// ({file: {lat, lon, t, name, at, written}}) and so on the map and in your days at once, and written into the Photos
// library itself in the background (imports/photos_place.py), one run at a time and never while another job drives
// Photos ---

const photoId = file => require('crypto').createHash('sha1').update(file).digest('hex').slice(0, 12);
let unplacedMemo = { raw: null, byId: new Map() };
function unplacedById() {
  const raw = readImport(PHOTO_UNPLACED, []);
  if (unplacedMemo.raw !== raw) unplacedMemo = { raw, byId: new Map(raw.map(r => [photoId(r[1]), r])) };
  return unplacedMemo.byId;
}
// A photo with no place taken within NEAR_MIN minutes of one with a place (a camera beside the phone): that one's
// spot, [lat, lon, minutes from it (+: the photo with the place was taken after)], else null
const NEAR_MIN = 30;
let nearMemo = { list: null, sorted: [] };
function nearSpot(t) {
  const list = ownPlacePhotos();
  if (nearMemo.list !== list) nearMemo = { list, sorted: list.filter(p => p[1]).sort((a, b) => a[1] - b[1]) };
  const g = nearMemo.sorted;
  if (!t || !g.length) return null;
  let lo = 0, hi = g.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (g[m][1] < t) lo = m + 1; else hi = m; }
  const best = [g[lo - 1], g[lo]].filter(Boolean).sort((a, b) => Math.abs(a[1] - t) - Math.abs(b[1] - t))[0];
  return Math.abs(best[1] - t) <= NEAR_MIN * 60 ? [best[2], best[3], Math.round((best[1] - t) / 60)] : null;
}
// Placing the rest without you (POST /api/photos/auto): each photo not placed yet, by what else puts you somewhere then.
// near: a photo with a place within NEAR_MIN (nearSpot); day: a day when all your places (flights, trips, stays,
// activities, other photos) lie within DAY_KM of one town, at that town; between: a day with none of them, between days
// at most NO_DATA_DAYS before and after spent in the same town (a week at home with no photo placed). A photo taken near
// midnight (UTC: the day may be the next or the one before where you were) needs that day to agree too. Travel days
// are left to you, and so are photos whose time is not when they were taken: one of BURST or more within an hour, or
// of a run of RUN or more each at most RUN_S seconds after the one before (a batch copied or uploaded at once, the
// time of that), in an album named for another year ("Rome 2011" photos dated 2012), or in one of photos posted
// again later (profile and cover pictures). home: a day with none of them and no trip within a day of it, at the place
// you lived then (data/home.json: lived, else where you live now): the trips are whole by now (the health list's gaps),
// so a day away from all of them was a day at home. [{ id, file, t, at: [lat, lon], name, how }]
const DAY_KM = 20, NO_DATA_DAYS = 3, MIDNIGHT_H = 3, BURST = 40, RUN = 10, RUN_S = 30;
const REPOSTED = /(profile pictures|cover photos|instagram photos|bitstrips photos|mobile uploads|timeline photos)$/i;
function autoPlaces() {
  // each day's town (as dayTownMap) and how far from it the day's places go, from places that are not guesses of this
  loadTowns();
  const places = readImport(PHOTO_PLACES, {}), mine = placesAndDays('', '').filter(p => !p.guess), count = new Map(), spread = new Map();
  mine.forEach(p => { const t = townOfAt(p.at, p.city); if (!t) return; const m = count.get(p.day) || new Map(); m.set(t, (m.get(t) || 0) + 1); count.set(p.day, m); });
  const where = new Map([...count].map(([d, m]) => [d, [...m].sort((x, y) => y[1] - x[1])[0][0]]));
  for (const p of mine) {
    const t = where.get(p.day);
    if (t) spread.set(p.day, Math.max(spread.get(p.day) || 0, ground.km([t.lat, t.lon], p.at)));
  }
  const addDays = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
  const oneTown = d => where.has(d) && spread.get(d) <= DAY_KM ? where.get(d) : null;
  const townOn = d => {
    if (where.has(d)) return oneTown(d);
    let before = null, after = null;
    for (let i = 1; i <= NO_DATA_DAYS && before === null; i++) if (where.has(addDays(d, -i))) before = oneTown(addDays(d, -i)) || false;
    for (let i = 1; i <= NO_DATA_DAYS && after === null; i++) if (where.has(addDays(d, i))) after = oneTown(addDays(d, i)) || false;
    return before && after && before.id === after.id ? { ...before, between: true } : null;
  };
  // home: no trip within a day, and where you lived then (its town)
  const away = new Set();
  for (const t of tripStore.list()) for (let d = addDays(t.start, -1); d <= addDays(t.end, 1); d = addDays(d, 1)) away.add(d);
  const lived = readImport(HOME_FILE, {}).lived || [], now = homePlaces().residence;
  const last = lived.reduce((m, l) => (l.to && l.to > m ? l.to : m), '');
  const homeOn = d => {
    if (away.has(d)) return null;
    const l = lived.find(x => x.from <= d && d < (x.to || '9999') && x.lat != null);
    const at = l ? [l.lat, l.lon] : d >= last && now?.lat != null ? [now.lat, now.lon] : null;
    const town = at && cities.townAt(towns, at[0], at[1]);
    return town ? { ...town, lat: at[0], lon: at[1], id: `home|${town.name}`, home: true } : null;
  };
  const removed = readImport(PHOTO_REMOVED, {});
  const all = [...unplacedById()].filter(([, [t, file, , al]]) => t && !removed[file] && !(al || []).some(a => /^To delete/.test(a)));
  const rows = all.filter(([, [, file]]) => !places[file]);
  const times = all.map(([, r]) => r[0]).sort((a, b) => a - b), burst = new Set();  // all of them, placed or not
  for (let i = 0, j = 0; j < times.length; j++) {
    while (times[j] - times[i] > 3600) i++;
    if (j - i + 1 >= BURST) for (let k = i; k <= j; k++) burst.add(times[k]);
  }
  for (let i = 0, j = 1; j <= times.length; j++) {
    if (j < times.length && times[j] - times[j - 1] <= RUN_S) continue;
    if (j - i >= RUN) for (let k = i; k < j; k++) burst.add(times[k]);
    i = j;
  }
  const otherYear = (t, al) => {
    const y = new Date(t * 1000).getUTCFullYear();
    return (al || []).some(a => { const named = (a.match(/\b(19|20)\d\d\b/g) || []).map(Number); return named.length && !named.includes(y); })
      || (al || []).some(a => REPOSTED.test(a));
  };
  const out = [];
  for (const [id, [t, file, , albumList]] of rows) {
    if (burst.has(t) || otherYear(t, albumList)) continue;
    const near = nearSpot(t);
    if (near) { out.push({ id, file, t, at: [near[0], near[1]], name: 'near a photo with a place', how: 'near' }); continue; }
    const day = new Date(t * 1000).toISOString().slice(0, 10), h = new Date(t * 1000).getUTCHours();
    const town = townOn(day) || (!where.has(day) && homeOn(day));
    if (!town) continue;
    const edge = h < MIDNIGHT_H ? addDays(day, -1) : h >= 24 - MIDNIGHT_H ? addDays(day, 1) : null, other = edge && townOn(edge);
    if (edge && where.has(edge) && other?.id !== town.id && !(town.home && other && ground.km([other.lat, other.lon], [town.lat, town.lon]) <= DAY_KM)) continue;
    out.push({ id, file, t, at: [town.lat, town.lon], name: town.name, how: town.home ? 'home' : town.between ? 'between' : 'day' });
  }
  return out;
}
app.get('/api/photos/auto', (req, res) => {
  const list = autoPlaces(), count = { near: 0, day: 0, between: 0, home: 0 };
  if (req.query.list) return res.json(list.map(({ file, ...x }) => ({ ...x, albums: unplacedById().get(x.id)[3] || [] })));
  list.forEach(x => count[x.how]++);
  const places = readImport(PHOTO_PLACES, {});
  res.json({ ...count, total: list.length, placed: Object.values(places).filter(v => v.auto).length });
});
// places them all, marked auto (kept in Cairn: not written into Photos, a guess at the town); { undo: true } takes all
// the auto ones back
app.post('/api/photos/auto', (req, res) => {
  const places = { ...readImport(PHOTO_PLACES, {}) };
  let n = 0;
  if (req.body?.undo) for (const [f, v] of Object.entries(places)) { if (v.auto) { delete places[f]; n++; } }
  else for (const x of autoPlaces()) {
    places[x.file] = { lat: Math.round(x.at[0] * 1e6) / 1e6, lon: Math.round(x.at[1] * 1e6) / 1e6, t: x.t, name: x.name, at: new Date().toISOString(), auto: x.how };
    n++;
  }
  fs.writeFileSync(PHOTO_PLACES, JSON.stringify(places));
  res.json(req.body?.undo ? { removed: n } : { placed: n });
});
// [{ id, t, name, albums: [index], video, near }], the ones not placed yet, by time; the albums' names; and per day
// where Cairn has you that day (the town most of the day's places are in), to place a day's photos there in one go
const UNLIKELY_RANK = 0.2;  // a photo's landmark rank (photos_landmarks.py --rank) below which a landmark is unlikely
app.get('/api/photos/unplaced', (_req, res) => {
  const places = readImport(PHOTO_PLACES, {}), removed = readImport(PHOTO_REMOVED, {}), names = [], index = new Map(), photos = [], days = {};
  const where = dayTownMap();
  // what Google's landmark detection made of each (imports/photos_landmarks.py): google 'none' when it found nothing,
  // 'found' when it found a landmark not placed (unsure, or the photo's date is an upload); unlikely: not sent yet and
  // CLIP finds a landmark unlikely (UNLIKELY_RANK: of those sent, Google found one in 7 of 100), for doing by hand
  const answers = readImport(path.join(DATA_DIR, 'photo_landmarks.json'), {}), ranks = readImport(path.join(DATA_DIR, 'photo_landmark_rank.json'), {});
  for (const [id, [t, file, name, albumList, video]] of unplacedById()) {
    if (places[file] || removed[file] || (albumList || []).some(a => /^To delete/.test(a))) continue;  // nor the copies waiting to be deleted
    const albumIdx = (albumList || []).map(a => { if (!index.has(a)) { index.set(a, names.length); names.push(a); } return index.get(a); });
    const g = answers[file], google = g ? (g.landmarks?.length ? 'found' : 'none') : undefined;
    const unlikely = !g && file in ranks && ranks[file] < UNLIKELY_RANK;
    photos.push({ id, t, name, albums: albumIdx, video: video ? 1 : 0, near: nearSpot(t), ...(google && { google }), ...(unlikely && { unlikely: 1 }) });
    const day = t ? new Date(t * 1000).toISOString().slice(0, 10) : '';
    if (day && !(day in days)) days[day] = where.get(day) || null;
  }
  photos.sort((a, b) => (a.t || 0) - (b.t || 0));
  // per day the places to choose from in one click (choices) and the trip it falls in (trips), to go through them trip by trip
  const { choices, tripList } = placeChoices(Object.keys(days));
  res.json({ photos, albums: names, days, choices, trips: tripList, placed: Object.keys(places).length, removed: Object.keys(removed).length });
});
// For each day: the towns Cairn has you in (dayTownsRanked) and the stops of that day's ground legs (Gori on a drive to
// Kutaisi), at most CHOICES; a day with none gets those of the day before and after (marked side), as a photo's UTC
// day can be a day off. And the trips (trips.js) those days fall in, with their towns, to place a trip's photos in
const CHOICES = 6, CHOICE_KM = 5;
function placeChoices(dayList) {
  loadTowns();
  const ranked = dayTownsRanked(), stopsOn = new Map();
  trips.forEach(t => {
    if (t.approx || !t.stops_at?.length) return;
    const d = (t.date || '').slice(0, 10);
    t.stops_at.forEach((at, i) => { if (at && t.stops?.[i]) { if (!stopsOn.has(d)) stopsOn.set(d, []); stopsOn.get(d).push({ name: t.stops[i], lat: at[0], lon: at[1], cc: townOfAt(at)?.cc || '' }); } });
  });
  const addDays = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
  const of = d => {
    const out = [];
    for (const c of [...(ranked.get(d) || []), ...(stopsOn.get(d) || [])]) {
      if (!out.some(o => o.name === c.name || ground.km([o.lat, o.lon], [c.lat, c.lon]) < CHOICE_KM)) out.push({ name: c.name, cc: c.cc || '', lat: c.lat, lon: c.lon });
    }
    return out;
  };
  const choices = {};
  for (const d of dayList) {
    let list = of(d);
    if (!list.length) list = [...of(addDays(d, -1)), ...of(addDays(d, 1))].filter((c, i, a) => a.findIndex(o => o.name === c.name) === i).map(c => ({ ...c, side: 1 }));
    if (list.length) choices[d] = list.slice(0, CHOICES);
  }
  const sorted = [...dayList].sort(), tripList = [];
  let all = [];
  try { all = tripStore.list(); } catch (_) {}
  for (const t of all) {
    const i = sorted.findIndex(d => d >= t.start);
    if (i < 0 || sorted[i] > t.end) continue;
    tripList.push({ id: t.id, name: t.name, start: t.start, end: t.end, towns: (t.towns || []).map(x => ({ name: x.name, cc: x.country || '', lat: x.lat, lon: x.lon })) });
  }
  return { choices, tripList: tripList.sort((a, b) => a.start.localeCompare(b.start)) };
}
app.get('/api/photos/unplaced/:id/:size(thumb|full)', async (req, res) => {
  const row = unplacedById().get(req.params.id);
  if (!row) return res.status(404).json({ error: 'no such photo' });
  const made = await (req.params.size === 'thumb' ? photoIndex.thumbOfFile(row[1]) : photoIndex.fullOfFile(row[1]));
  if (!made) return res.status(404).json({ error: 'could not be converted' });
  res.set('Cache-Control', 'max-age=604800').type(made.type).sendFile(made.file);
});
// { ids, lat, lon, name }: these photos taken there (name: the town, or empty for a spot on the map); { ids, near: true }
// each at the spot of the photo with a place taken nearest in time (nearSpot; those with none are left); { ids, undo:
// true } takes the places back
app.post('/api/photos/place', (req, res) => {
  const { ids, lat, lon, name, near, undo } = req.body || {};
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'ids required' });
  if (!undo && !near && !(Number.isFinite(+lat) && Number.isFinite(+lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) return res.status(400).json({ error: 'lat and lon required' });
  const places = { ...readImport(PHOTO_PLACES, {}) }, rows = unplacedById();
  let n = 0;
  for (const id of ids) {
    const row = rows.get(id);
    if (!row) continue;
    if (undo) { if (places[row[1]]) { delete places[row[1]]; n++; } continue; }
    const at = near ? nearSpot(row[0]) : [+lat, +lon];
    if (!at) continue;
    places[row[1]] = { lat: Math.round(at[0] * 1e6) / 1e6, lon: Math.round(at[1] * 1e6) / 1e6, t: row[0], name: near ? 'near a photo with a place' : String(name || ''), at: new Date().toISOString() };
    n++;
  }
  fs.writeFileSync(PHOTO_PLACES, JSON.stringify(places));
  if (!undo) writePlacesSoon();
  res.json({ placed: undo ? 0 : n, removed: undo ? n : 0 });
});
// { ids }: these photos out of Cairn, not to be placed (a screenshot, a scan, a photo of nothing); Apple Photos keeps
// them as they are. { ids, undo: true } brings them back; { all: true, undo: true } brings back every one
app.post('/api/photos/remove', (req, res) => {
  const { ids, undo, all } = req.body || {};
  const removed = { ...readImport(PHOTO_REMOVED, {}) }, rows = unplacedById();
  let n = 0;
  if (undo && all) { n = Object.keys(removed).length; fs.writeFileSync(PHOTO_REMOVED, '{}'); return res.json({ removed: 0, back: n }); }
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'ids required' });
  for (const id of ids) {
    const row = rows.get(id);
    if (!row) continue;
    if (undo) { if (removed[row[1]]) { delete removed[row[1]]; n++; } continue; }
    if (!removed[row[1]]) { removed[row[1]] = { t: row[0], name: row[2], at: new Date().toISOString() }; n++; }
  }
  fs.writeFileSync(PHOTO_REMOVED, JSON.stringify(removed));
  res.json({ removed: undo ? 0 : n, back: undo ? n : 0 });
});
// imports/photos_place.py, a while after the last change, one run at a time; a photo it set is marked written
let placesTimer = null, placesRunning = false;
const PLACES_STALL_MS = 5 * 60e3;
let placesStatus = null;  // how the last write into Photos went, for the health page: { at, ok, error?, written? }
const placesFailed = error => {
  placesRunning = false;
  placesStatus = { at: Date.now(), ok: false, error };
  console.log(`[photos] could not write places into Photos: ${error}`);
  writePlacesSoon(3600e3);  // again in an hour
};
function writePlacesSoon(ms = 30000) {
  if (config.photos_write_back === false || process.platform !== 'darwin') return;
  clearTimeout(placesTimer);
  placesTimer = setTimeout(writePlaces, ms);
}
function writePlaces() {
  if (placesRunning) return writePlacesSoon();
  placesRunning = true;
  const uv = config.uv || path.join(require('os').homedir(), '.local/bin/uv');
  const child = require('child_process').spawn(uv, ['run', '-q', '--with', 'osxphotos', '--with', 'pyobjc<13', 'python', path.join(__dirname, 'imports', 'photos_place.py'), PHOTO_PLACES]);
  let out = '', err = '', failed = false, stall = null;
  // Photos that does not answer (started under the lock screen, it waits for ever): stopped after PLACES_STALL_MS with
  // nothing written, and tried again later
  const watch = () => { clearTimeout(stall); stall = setTimeout(() => { failed = true; child.kill(); placesFailed('Photos did not answer (started while the screen was locked?)'); }, PLACES_STALL_MS); };
  watch();
  child.stdout.on('data', d => { out += d; watch(); });
  child.stderr.on('data', d => { err += d; });
  child.on('error', e => { clearTimeout(stall); failed = true; placesFailed(e.message); });
  child.on('close', code => {
    clearTimeout(stall);
    if (failed) return;
    placesRunning = false;
    const done = new Set(), lines = out.split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch (_) { return {}; } });
    if (code !== 0 && !lines.some(l => l.path || l.busy)) return placesFailed(err.trim().split('\n').pop() || `ended with code ${code}`);
    const bad = lines.filter(l => l.ok === false);
    if (lines.some(l => l.path)) placesStatus = bad.length ? { at: Date.now(), ok: false, error: `${bad.length} photo${bad.length > 1 ? 's' : ''} not written: ${bad[0].error}`, written: lines.length - bad.length }
      : { at: Date.now(), ok: true, written: lines.length };
    lines.forEach(l => { if (l.ok) done.add(l.path); });
    if (done.size) {
      const places = { ...readImport(PHOTO_PLACES, {}) };
      done.forEach(f => { if (places[f]) places[f] = { ...places[f], written: true }; });
      fs.writeFileSync(PHOTO_PLACES, JSON.stringify(places));
      console.log(`[photos] ${done.size} places written into Photos`);
    }
    if (lines.some(l => l.busy || l.ok === false)) writePlacesSoon(10 * 60000);  // Photos busy or a photo failed: later
  });
}
setTimeout(() => writePlacesSoon(60000), 0);  // what was left at the last stop
app.get('/api/timeline', (_req, res) => res.json(readImport(TIMELINE_FILE, { visits: [], paths: [] })));
// places you were at a known time from data downloads: Facebook, Instagram, VK, Maps reviews, Uber, Bolt
const CHECKINS_FILE = path.join(DATA_DIR, 'checkins.json');
// check-ins you said you were not at (a page's posts about an event you joined from afar): ["<unix time>|<name>"]
const CHECKINS_NOT_THERE = path.join(DATA_DIR, 'checkins.not-there.json');
let checkinsMemo = { raw: null, skip: null, list: [] };
function ownCheckins() {
  const raw = readImport(CHECKINS_FILE, []), skip = readImport(CHECKINS_NOT_THERE, []);
  if (checkinsMemo.raw !== raw || checkinsMemo.skip !== skip) {
    const no = new Set(skip);
    checkinsMemo = { raw, skip, list: no.size ? raw.filter(c => !no.has(`${c.t}|${c.name}`)) : raw };
  }
  return checkinsMemo.list;
}
// the check-ins, without the places you were tagged in that your other data says you were not at (see allPlacesAndDays)
app.get('/api/checkins', (_req, res) => {
  placesAndDays('', '');
  const all = ownCheckins(), batch = batchPosted(all);
  res.json(all.filter(c => !untrusted.has(c)).map(c => (batch.has(c) ? { ...c, batch: true } : c)));
});

// --- Strava ---

// --- Sports activities: Garmin, Strava and Apple Health (activities.js) ---

const NO_GARMIN = { activities: [] };
const HEALTH_FILE = path.join(DATA_DIR, 'health.json');  // Apple Health's workouts and steps (imports/health.py)
const activities = activitySources.create({ garmin: () => readImport(GARMIN_FILE, NO_GARMIN), strava, health: () => readImport(HEALTH_FILE, {}) });

// Thousands of activities: gzipped, and nothing at all when the browser already has this version
app.get('/api/activities', (req, res) => {
  const { json, gz, etag } = activities.payload();
  res.set({ ETag: etag, 'Cache-Control': 'no-cache', Vary: 'Accept-Encoding' });
  if (req.headers['if-none-match'] === etag) return res.status(304).end();
  res.type('json');
  if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return res.set('Content-Encoding', 'gzip').send(gz);
  res.send(json);
});
app.get('/api/activities/status', (_req, res) => res.json(activities.status()));

// Famous cycling climbs and which your rides went over (climbs.js); [] when there are no rides
const climbs = require('./climbs').create({
  activities: () => activities.list(), key: () => activities.payload().etag, file: path.join(DATA_DIR, 'climb_ascents.json'),
  profile: () => readImport(GARMIN_FILE, NO_GARMIN).profile, trackDir: path.join(DATA_DIR, 'tracks'), photos: ownPlacePhotos,
  towns: loadTowns
});
app.get('/api/climbs', (_req, res) => res.json(climbs.list()));

// UNESCO World Heritage sites and national parks, and the days you were at each (sites.js): { unesco: [...], park: [...] }
const sites = require('./sites').create({
  places: () => placesBeen().filter(p => !p.guess), activities: () => activities.list(), ccAt: (lat, lon) => townOfAt([lat, lon])?.cc
});
app.get('/api/sites', (_req, res) => res.json(sites.list()));
// One activity in full, for its page (activitypage.js)
const activityPage = require('./activitypage').create({
  list: () => activities.list(), track: require('./efforts').tracks(path.join(DATA_DIR, 'tracks')), weather: () => weather.all(),
  climbs: () => climbs.list(), photos: () => datedPhotos(), plays: (from, to) => music.between(from, to),
  townAt: (lat, lon) => (loadTowns() ? cities.townAt(towns, lat, lon) : null), trips: () => tripStore.list(), day: d => wellnessDays()[d] || null
});
app.get('/api/activity/:id', (req, res) => {
  const a = activityPage.get(req.params.id);
  a ? res.json(a) : res.status(404).json({ error: 'no such activity' });
});
// A ride to a climb's top and back (a GPX file for the bike computer): ?from=lat,lon (a stay), &name= its name. The
// route is FOSSGIS's bicycle routing on OpenStreetMap; it does not know which side of the climb is the famous one
const bikeRoutes = new Map();
app.get('/api/climbs/:id/gpx', async (req, res) => {
  const c = climbs.list().find(x => x.id === req.params.id), from = String(req.query.from || '').split(',').map(Number);
  if (!c || from.length !== 2 || !from.every(Number.isFinite) || Math.abs(from[0]) > 90 || Math.abs(from[1]) > 180) return res.status(400).json({ error: 'climb and from=lat,lon needed' });
  if (ground.km(from, [c.lat, c.lon]) > 150) return res.status(400).json({ error: 'too far for a ride' });
  const key = `${c.id}|${from.map(n => n.toFixed(4)).join(',')}`;
  try {
    if (!bikeRoutes.has(key)) bikeRoutes.set(key, await ground.bikeRoute([from, [c.lat, c.lon], from]));
  } catch (e) {
    return res.status(502).json({ error: `no route now (${e.message})` });
  }
  const route = bikeRoutes.get(key);
  if (!route) return res.status(404).json({ error: 'no route found' });
  const x = s => String(s).replace(/[<>&"']/g, ch => `&#${ch.charCodeAt(0)};`), start = String(req.query.name || 'start').slice(0, 80);
  const name = `${c.name} from ${start}`;
  res.type('application/gpx+xml').set('Content-Disposition', `attachment; filename="${c.name.replace(/[^\w.-]+/g, '_').slice(0, 60)}.gpx"`).send(
    `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Cairn" xmlns="http://www.topografix.com/GPX/1/1">\n` +
    `<metadata><name>${x(name)}</name><desc>${x(`${Math.round(route.km)} km there and back; the top at ${c.ele ? `${c.ele} m` : 'its marker'}`)}</desc></metadata>\n` +
    `<wpt lat="${c.lat}" lon="${c.lon}">${c.ele ? `<ele>${c.ele}</ele>` : ''}<name>${x(c.name)}</name></wpt>\n` +
    `<trk><name>${x(name)}</name><trkseg>\n${route.path.map(([lat, lon]) => `<trkpt lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}"/>`).join('\n')}\n</trkseg></trk>\n</gpx>\n`);
});
app.get('/api/climbs/:id/photos', (req, res) => {
  const list = climbs.photos(req.params.id);
  return list ? res.json(list) : res.status(404).json({ error: 'no such climb' });
});
// one effort up a climb, point by point: /api/climbs/Q209064/efforts/<activity id>?from=Bédoin
app.get('/api/climbs/:id/efforts/:ride', (req, res) => {
  const e = climbs.effort(req.params.id, req.params.ride, req.query.from || '');
  e ? res.json(e) : res.status(404).json({ error: 'no such effort (or no timed track for it)' });
});
app.get('/api/strava/status', (_req, res) => res.json(strava.status()));

// Where you ride, run and so on: start towns and countries per kind of sport (as the Sports tab groups them)
const SPORT_KINDS = { ride: /Ride|Velomobile|Handcycle|Wheelchair/, run: /Run/, walk: /Walk|Hike|Snowshoe/ };
app.get('/api/activities/places', (_req, res) => {
  loadTowns();
  if (!towns) return res.json({});
  const kindOf = s => Object.keys(SPORT_KINDS).find(k => SPORT_KINDS[k].test(s || '')) || 'sport';
  const acts = activities.list().filter(a => a.at && !a.trainer)
    .map(a => ({ at: a.at, km: a.distance || 0, date: (a.date || '').slice(0, 10), kind: kindOf(a.sport) }));
  const out = { all: cities.starts(towns, acts) };
  ['ride', 'run', 'walk', 'sport'].forEach(k => { out[k] = cities.starts(towns, acts.filter(a => a.kind === k)); });
  res.json(out);
});
app.post('/api/strava/sync', (_req, res) => { strava.sync(); res.json({ started: true }); });

app.get('/auth/strava', (_req, res) => {
  if (!strava.status().configured) return res.status(503).send('Strava is not configured: put strava_client_id and strava_client_secret in secret.');
  res.redirect(strava.authorizeUrl());
});

app.get('/auth/strava/callback', async (req, res) => {
  if (req.query.error) return res.redirect('/?strava=denied');
  try {
    await strava.connect(req.query.code, req.query.scope);
    res.redirect('/?strava=ok');
  } catch (e) {
    res.status(502).send(e.message);
  }
});

// --- Most visited cities ---

let towns;  // GeoNames towns, read on first use (tripmail downloads data/cities1000.txt)
function loadTowns() {
  if (towns === undefined) towns = cities.load(path.join(DATA_DIR, 'cities1000.txt'));
  return towns;
}

// Each day and place you were somewhere, in the period ?from=YYYY-MM-DD&to=YYYY-MM-DD (both optional)
// The town of a place (to about 1 km; an airport's by its city's name), and its ISO country: looked up once for every
// request (the towns and the countries do not change while Cairn runs)
const townMemo = new Map(), isoMemo = new Map();
function townOfAt(at, city) {
  if (!at || !loadTowns()) return null;
  const key = at[0].toFixed(2) + ',' + at[1].toFixed(2) + (city ? '|' + city : '');
  if (!townMemo.has(key)) townMemo.set(key, (city && cities.townNamed(towns, city, at[0], at[1])) || cities.townAt(towns, at[0], at[1]));
  return townMemo.get(key);
}

// Every place you were on every day, worked out once and kept until anything it comes from changes (a save, a file
// read again, the photo index); a period is a cut of it
const placesMemo = new Map();
function placesAndDays(from, to, { stays: withStays = true } = {}) {
  const refs = [dataVersion, flights.length, trips.length, stays.length, activities.list(), readImport(PHOTOS_FILE, []), readImport(TIMELINE_FILE, {}),
    ownCheckins(), datedPhotos()];
  let m = placesMemo.get(withStays);
  if (!m || m.refs.some((r, i) => r !== refs[i])) placesMemo.set(withStays, m = { refs, list: allPlacesAndDays(withStays) });
  return from || to ? m.list.filter(p => (!from || p.day >= from) && (!to || p.day <= to)) : m.list.slice();
}
// the places of the days that have been, for where you have been (countries, towns, their visits): a coming trip's
// booked days count once they come
// (CAIRN_TODAY: another day as today, for the tests)
const placesBeen = (from, to) => { const now = process.env.CAIRN_TODAY || new Date().toISOString().slice(0, 10); return placesAndDays(from, !to || to > now ? now : to); };
// Unix seconds of a local time ("2017-02-12 06:25") in a time zone (an airport's); null without a time or zone
// Each flight's time in the air, [unix take-off, unix landing, [lat, lon] of the airports], a quarter of an hour short at
// each end (taxiing): photos then were taken from the plane
function flyingSpans() {
  const at = code => airports[code] && [airports[code].lat, airports[code].lon];
  return flights.filter(f => f.date && at(f.from) && at(f.to)).map(f => {
    const off = localTime(f.date, airports[f.from].tz);
    if (off == null) return null;
    const [h, m] = (f.duration || '').split(':').map(Number), landed = localTime(f.arrival, airports[f.to].tz);
    const on = landed > off ? landed : off + (h * 60 + m > 0 ? (h * 60 + m) * 60 : ((f.distance || 0) / 800 + 0.5) * 3600);
    return [off + 900, on - 900, at(f.from), at(f.to)];
  }).filter(Boolean);
}
function localTime(s, tz) {
  const m = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)/.exec(s || '');
  if (!m || !tz || tz === '\\N') return null;
  const guess = Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5]);
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric' }).formatToParts(guess).map(x => [x.type, x.value]));
    return (2 * guess - Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute)) / 1000;
  } catch (_) { return null; }
}

// Photos that cannot have been taken where they are placed at their time: over JUMP_KM from the photo taken just
// before or after, faster than JUMP_KMH (a plane flies about 900 km/h). Scans and old photos placed by hand keep the
// day they were scanned or put up (a tour's photos from three countries all on the scanning day): on the map,
// not counted for their day
const JUMP_KM = 100, JUMP_KMH = 1000;
function jumpyPhotos(shot) {
  const by = [...shot].sort((a, b) => a[1] - b[1]), out = new Set();
  for (let i = 1; i < by.length; i++) {
    const a = by[i - 1], b = by[i], d = ground.km([a[2], a[3]], [b[2], b[3]]);
    if (d > JUMP_KM && d / Math.max((b[1] - a[1]) / 3600, 1 / 60) > JUMP_KMH) out.add(a), out.add(b);
  }
  return out;
}

const TAGGED_KM = 300;
let untrusted = new Set();  // the check-ins left out (allPlacesAndDays)
// posts with a place added later in one go, as a list of the places you had been (Moscow, Zürich and Lviv within
// minutes): three or more of one source within BATCH_S, over TAGGED_KM apart. On the map, not counted for their day
const BATCH_POSTS = 3, BATCH_S = 3600;
let batchMemo = { checkins: null, out: new Set() };
function batchPosted(checkins) {
  if (batchMemo.checkins === checkins) return batchMemo.out;
  const out = new Set(), posts = checkins.filter(c => c.kind !== 'tagged').sort((a, b) => a.t - b.t);
  const bySource = new Map();
  posts.forEach(c => { if (!bySource.has(c.source)) bySource.set(c.source, []); bySource.get(c.source).push(c); });
  bySource.forEach(list => list.forEach((c, i) => {
    const w = [];
    for (let j = i; j < list.length && list[j].t - c.t <= BATCH_S; j++) w.push(list[j]);
    if (w.length >= BATCH_POSTS && w.some(a => w.some(b => ground.km([a.lat, a.lon], [b.lat, b.lon]) > TAGGED_KM))) w.forEach(x => out.add(x));
  }));
  batchMemo = { checkins, out };
  return out;
}
function allPlacesAndDays(withStays) {
  const from = '', to = '';
  const pts = [], inPeriod = d => d && (!from || d >= from) && (!to || d <= to);
  const add = (at, d, city, guess, air) => { if (at && inPeriod(d)) pts.push(guess ? { at, day: d, city, guess } : air ? { at, day: d, city, air } : { at, day: d, city }); };
  const eachDay = (a, b, fn) => {  // a stay or Timeline visit: every day from the first to the last, at most 90
    for (let t = Date.parse(a), n = 0; t <= Date.parse(b || a) && n < 90; t += 864e5, n++) fn(new Date(t).toISOString().slice(0, 10));
  };
  const at = code => airports[code] && [airports[code].lat, airports[code].lon];
  const fl = flights.filter(f => f.date && at(f.from) && at(f.to)).sort((a, b) => a.date.localeCompare(b.date));
  const change = (a, b) => a && b && a.to === b.from && Math.abs(Date.parse(b.date.replace(' ', 'T')) - Date.parse(a.date.replace(' ', 'T'))) < 864e5;
  fl.forEach((f, i) => {  // airports where you only changed planes do not count
    if (!change(fl[i - 1], f)) add(at(f.from), f.date.slice(0, 10), airports[f.from].city, false, true);
    if (!change(f, fl[i + 1])) add(at(f.to), f.date.slice(0, 10), airports[f.to].city, false, true);
  });
  trips.forEach(t => {
    if (t.approx) return;  // only its year or month known: no day
    if (t.from_lat != null) add([t.from_lat, t.from_lon], (t.date || '').slice(0, 10));
    if (t.to_lat != null) add([t.to_lat, t.to_lon], (t.date || '').slice(0, 10));
  });
  const away = withStays ? awayNights(stays) : new Map();
  if (withStays) stays.forEach(s => {  // not a base's days spent wholly on a side trip
    if (s.lat == null) return;
    if (s.what === 'car') add([s.lat, s.lon], s.start);
    else eachDay(s.start, s.end, d => { if (!away.get(s)?.days.has(d)) add([s.lat, s.lon], d); });
  });
  // photos: each from the photo index, where and when it was taken (once per place and day); without the index, the
  // older photo places file. Not those taken from a plane (between a flight's take-off and landing, over 100 km from
  // both airports, or nearer but in neither airport's country: an island passed on the way down): they show what you
  // flew over, not where you went
  const flying = flyingSpans(), ccOf = at => townOfAt(at)?.cc;
  const inAir = (t, p) => flying.some(([a, b, x, y]) => t > a && t < b && ((ground.km(p, x) > 100 && ground.km(p, y) > 100)
    || (ground.km(p, x) > 10 && ground.km(p, y) > 10 && ccOf(p) && ccOf(p) !== ccOf(x) && ccOf(p) !== ccOf(y))));
  const shot = datedPhotos(), jumpy = jumpyPhotos(shot);
  if (shot.length) {
    const seen = new Set();
    shot.forEach(p => {
      if (inAir(p[1], [p[2], p[3]]) || jumpy.has(p)) return;
      const d = new Date(p[1] * 1000).toISOString().slice(0, 10), key = `${d}|${p[2].toFixed(2)}|${p[3].toFixed(2)}`;
      if (!seen.has(key)) { seen.add(key); add([p[2], p[3]], d, undefined, p[5] === 'c'); }
    });
  } else readImport(PHOTOS_FILE, []).forEach(c => (c.days || []).forEach(d => add([c.lat, c.lon], d)));
  // check-ins, posts with a place, reviews and rides (imports/checkins.py): where you were that day
  const dayOf = c => new Date(c.t * 1000).toISOString().slice(0, 10), checkins = ownCheckins();
  const batch = batchPosted(checkins);
  checkins.filter(c => c.kind !== 'tagged' && !batch.has(c)).forEach(c => add([c.lat, c.lon], dayOf(c)));
  (readImport(TIMELINE_FILE, {}).visits || []).forEach(v => eachDay(v.start.slice(0, 10), v.end.slice(0, 10), d => add([v.lat, v.lon], d)));
  activities.list().forEach(a => add(a.at, (a.date || '').slice(0, 10)));
  // places Facebook tagged you in were found by their name ("School of Computer Science"), which can be a namesake far
  // away: one counts unless the rest of your data, that day or the day either side, is all over TAGGED_KM from it
  const byDay = new Map();
  pts.forEach(p => { if (!byDay.has(p.day)) byDay.set(p.day, []); byDay.get(p.day).push(p.at); });
  const out = new Set();
  checkins.filter(c => c.kind === 'tagged').forEach(c => {
    const t = Date.parse(dayOf(c)), near = [-1, 0, 1].flatMap(k => byDay.get(new Date(t + k * 864e5).toISOString().slice(0, 10)) || []);
    if (near.length && near.every(at => ground.km(at, [c.lat, c.lon]) > TAGGED_KM)) out.add(c);
    else add([c.lat, c.lon], dayOf(c));
  });
  if (withStays) untrusted = out;
  return pts;
}

// --- Countries as a list counts them: ISO codes, sovereign countries, Travelers' Century Club (regions.js) ---

const regions = regionLists.create({ file: path.join(DATA_DIR, 'admin1.geojson'), download: httpsGet });

// Per country (of the town each place belongs to): days there, separate visits, towns, first and last day, from every
// source; and what happened there: nights in stays, flights in, trains, buses and ferries (from or to it), rental
// cars, sports activities and their km, photos
app.get('/api/countries', async (req, res) => {
  // ?scheme=iso|un|tcc: countries as that list counts them (regions.js); otherwise the town's country code
  const scheme = regions.SCHEMES.includes(req.query.scheme) ? req.query.scheme : null;
  if (scheme) {
    try { await regions.ready(); } catch (e) { return res.status(502).json({ error: `Country map: ${e.message}` }); }
  }
  res.json(countryStats({ scheme, from: req.query.from || '', to: req.query.to || '' }));
});
function countryStats({ scheme = null, from = '', to = '' } = {}) {
  loadTowns();
  if (!towns) return [];
  const inPeriod = d => d && (!from || d >= from) && (!to || d <= to);
  const townOf = townOfAt;
  const all = {};
  const of = (at, city) => {
    if (!at) return null;
    const place = scheme ? regions.placeNow(scheme, at[0], at[1]) : townOf(at, city);
    if (!place) return null;
    const id = scheme ? place.id : place.cc;
    // cc: the country code, for its flag (a list's place: its own, or the country it is part of)
    return all[id] = all[id] || { country: id, name: scheme ? place.name : undefined, cc: scheme ? place.cc || (/^[A-Z]{2}$/.test(place.id) ? place.id : undefined) : place.cc, days: new Set(), towns: new Set(), nights: 0,
      flights: 0, train: 0, bus: 0, ferry: 0, hitch: 0, drive: 0, cable: 0, cars: 0, activities: 0, km: 0, photos: 0 };
  };
  placesBeen(from, to).forEach(p => {
    const v = of(p.at, p.city), t = townOf(p.at, p.city);
    if (v) { v.days.add(p.day); if (t) v.towns.add(t.id); }
  });
  flights.forEach(f => {
    const ap = airports[f.to];
    if (ap && inPeriod((f.date || '').slice(0, 10))) { const v = of([ap.lat, ap.lon], ap.city); if (v) v.flights++; }
  });
  trips.forEach(t => {
    if (!inPeriod((t.date || '').slice(0, 10)) || !['train', 'bus', 'ferry', 'hitch', 'drive', 'cable'].includes(t.mode)) return;
    new Set([of(t.from_lat != null && [t.from_lat, t.from_lon]), of(t.to_lat != null && [t.to_lat, t.to_lon])]).forEach(v => { if (v) v[t.mode]++; });
  });
  const away = awayNights(stays);
  stays.forEach(s => {
    const v = s.lat != null && inPeriod(s.start) && of([s.lat, s.lon]);
    if (!v) return;
    if (s.what === 'car') v.cars++;
    else v.nights += sleptNights(s, away);
  });
  activities.list().forEach(a => {
    const v = inPeriod((a.date || '').slice(0, 10)) && of(a.at);
    if (v) { v.activities++; v.km += a.distance || 0; }
  });
  const dated = datedPhotos();  // the photo index, else the photos' grid cells
  if (dated.length) dated.forEach(p => { const v = inPeriod(new Date(p[1] * 1000).toISOString().slice(0, 10)) && of([p[2], p[3]]); if (v) v.photos++; });
  else readImport(PHOTOS_FILE, []).forEach(c => {
    const v = (c.days || []).some(inPeriod) && of([c.lat, c.lon]);
    if (v) v.photos += c.count || 0;
  });
  return Object.values(all).filter(v => v.days.size).map(v => {
    const days = [...v.days].sort();
    const visits = days.filter((d, i) => !i || (Date.parse(d) - Date.parse(days[i - 1])) / 864e5 > 1).length;
    return { ...v, days: days.length, visits, towns: v.towns.size, km: Math.round(v.km), first: days[0], last: days[days.length - 1] };
  }).sort((a, b) => b.days - a.days);
}

app.get('/api/regions', async (req, res) => {
  const scheme = regions.SCHEMES.includes(req.query.scheme) ? req.query.scheme : 'iso';
  try {
    const json = Buffer.from(JSON.stringify(await regions.visited(scheme, placesBeen(req.query.from || '', req.query.to || ''))));
    res.set('Vary', 'Accept-Encoding');
    if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return res.set({ 'Content-Encoding': 'gzip', 'Content-Type': 'application/json' }).send(zlib.gzipSync(json));
    res.type('json').send(json);
  } catch (e) {
    res.status(502).json({ error: `Country map: ${e.message}` });
  }
});

// One country (ISO code), for its page: its days and visits, its towns, the trips that went there, flights in and
// out, trains, buses and ferries, stays, sports, photos, the famous climbs in it you rode, music, and its outline
// (?scheme=: as that list counts countries, iso, un or tcc; :cc its place's id, or an ISO code: then that list's place
// with most of your days in that country, Japan rather than Okinawa)
app.get('/api/country/:cc', async (req, res) => {
  const scheme = regions.SCHEMES.includes(req.query.scheme) ? req.query.scheme : 'iso';
  let id = String(req.params.cc || '');
  if (/^[a-z]{2}$/i.test(id)) id = id.toUpperCase();
  else if (!/^\d+$/.test(id)) return res.status(400).json({ error: "a two-letter country code or a list's place id" });
  const away = awayNights(stays);
  try { await regions.ready(); } catch (e) { return res.status(503).json({ error: `no country map: ${e.message}` }); }
  loadTowns();
  const placeOf = at => {
    if (!at || at[0] == null) return null;
    const k = scheme + ':' + (+at[0]).toFixed(2) + ',' + (+at[1]).toFixed(2);
    if (!isoMemo.has(k)) isoMemo.set(k, regions.placeNow(scheme, +at[0], +at[1]));
    return isoMemo.get(k);
  };
  const been = placesBeen('', '');
  if (scheme !== 'iso' && /^[A-Z]{2}$/.test(id)) {
    const days = new Map();
    been.forEach(p => { const pl = placeOf(p.at); if (pl?.cc === id) days.set(String(pl.id), (days.get(String(pl.id)) || 0) + 1); });
    const most = [...days].sort((a, b) => b[1] - a[1])[0];
    if (most) id = most[0];
  }
  const here = at => String(placeOf(at)?.id) === id;
  const points = been.filter(p => here(p.at));
  const place = points.length ? placeOf(points[0].at) : null, cc = place?.cc || (/^[A-Z]{2}$/.test(id) ? id : '');
  const days = [...new Set(points.map(p => p.day))].sort(), visits = [];
  days.forEach(d => {
    const v = visits[visits.length - 1];
    if (v && (Date.parse(d) - Date.parse(v.end)) / 864e5 <= 1) { v.end = d; v.days++; } else visits.push({ start: d, end: d, days: 1 });
  });
  const ap = code => airports[code] && [airports[code].lat, airports[code].lon];
  const shape = points.length ? (await regions.visited(scheme, [points[0]])).places[0]?.shape || null : null;
  const climbsHere = climbs.list().filter(c => c.country === cc && (scheme === 'iso' || here([c.lat, c.lon])));
  const acts = activities.list().filter(a => a.at && here(a.at));
  const photosHere = datedPhotos().filter(p => here([p[2], p[3]]));
  res.json({
    id, scheme, cc, name: place?.name || cc, shape, days: days.length, first: days[0], last: days[days.length - 1], visits: visits.reverse(),
    towns: towns ? cities.rank(towns, points).filter(t => t.country === cc).slice(0, 60) : [],
    trips: tripStore.list().map(t => ({ t, n: days.filter(d => d >= t.start && d <= t.end).length })).filter(x => x.n)
      .map(({ t, n }) => ({ id: t.id, name: t.name, start: t.start, end: t.end, days: t.days, here: n, countries: t.countries })),
    flights: flights.map(f => ({ f, into: here(ap(f.to)), out: here(ap(f.from)) })).filter(x => x.into || x.out)
      .map(({ f, into }) => ({ date: f.date, flight_number: f.flight_number, airline: f.airline, from: f.from, to: f.to,
        from_city: airports[f.from]?.city, to_city: airports[f.to]?.city, direction: into ? 'in' : 'out' })).sort((a, b) => b.date.localeCompare(a.date)),
    ground: trips.filter(t => here([t.from_lat, t.from_lon]) || here([t.to_lat, t.to_lon]))
      .map(t => ({ id: t.id, date: t.date, approx: t.approx, mode: t.mode, from: t.from, to: t.to, distance: t.distance })).sort((a, b) => b.date.localeCompare(a.date)),
    stays: stays.filter(s => s.lat != null && here([s.lat, s.lon])).map(s => ({ id: s.id, what: s.what, start: s.start, end: s.end, place: s.place,
      hotel: s.hotel, type: s.type, provider: s.provider, away: away.get(s)?.nights })).sort((a, b) => b.start.localeCompare(a.start)),
    activities: { count: acts.length, km: Math.round(acts.reduce((n, a) => n + (a.distance || 0), 0)), ids: acts.map(a => a.id) },
    photos: photosHere.length, photo_ids: photosHere.map(p => p[0]),
    climbs: { total: climbsHere.length, ids: climbsHere.map(c => c.id), done: climbsHere.filter(c => c.times).map(c => ({ id: c.id, name: c.name, ele: c.ele, times: c.times })) },
    code: scheme === 'iso' ? code.inCountry(cc) : code.inPlace(t => here([t.lat, t.lon])),
    music: music.top({ days: new Set(days) })
  });
});

// A town's flag (or its coat of arms when it has none), from Wikidata by its GeoNames id: the Wikimedia Commons file,
// looked up once and kept in data/town_flags.json ({ id: { flag, arms } or null })
const FLAGS_FILE = path.join(DATA_DIR, 'town_flags.json');
let townFlags = null;
app.get('/api/city/:id/flag', async (req, res) => {
  const id = String(Number(req.params.id));
  if (!townFlags) { try { townFlags = JSON.parse(fs.readFileSync(FLAGS_FILE, 'utf8')); } catch (_) { townFlags = {}; } }
  if (!(id in townFlags)) {
    const q = `SELECT ?flag ?arms WHERE { ?item wdt:P1566 "${id}" . OPTIONAL { ?item wdt:P41 ?flag } OPTIONAL { ?item wdt:P94 ?arms } } LIMIT 1`;
    try {
      const r = await fetch(`https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(q)}`,
        { headers: { 'User-Agent': 'cairn (personal travel log; https://github.com/bazilinskyy/cairn)', Accept: 'application/sparql-results+json' }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(`Wikidata: HTTP ${r.status}`);
      const b = (await r.json()).results.bindings[0] || {};
      const file = u => (u ? decodeURIComponent(u.value.split('/').pop()) : null);
      townFlags[id] = b.flag || b.arms ? { flag: file(b.flag), arms: file(b.arms) } : null;
      fs.writeFileSync(FLAGS_FILE, JSON.stringify(townFlags));
    } catch (e) {
      return res.status(502).json({ error: e.message });
    }
  }
  const f = townFlags[id];
  res.json(f ? { ...f, url: `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(f.flag || f.arms)}?width=160`, kind: f.flag ? 'flag' : 'coat of arms' } : null);
});

// One town, for its report page: the days and separate visits there, and everything done there in the period (?from=
// &to=): stays and rental cars, flights in and out, trains, buses and ferries from or to it, sports activities that
// started there, photos per day, Timeline places. A place belongs to a town as for the most visited cities.
app.get('/api/city/:id', (req, res) => {
  loadTowns();
  if (!towns) return res.status(503).json({ error: 'no town list (data/cities1000.txt)' });
  const id = Number(req.params.id);
  const town = cities.byId(towns, id);
  if (!town) return res.status(404).json({ error: 'no such town' });
  const from = req.query.from || '', to = req.query.to || '';
  const inPeriod = d => d && (!from || d >= from) && (!to || d <= to);
  const here = (at, city) => !!at && at[0] != null && townOfAt([+at[0], +at[1]], city) === town;
  const days = [...new Set(placesBeen(from, to).filter(p => here(p.at, p.city)).map(p => p.day))].sort();
  const visits = [];
  days.forEach(d => {
    const v = visits[visits.length - 1];
    if (v && (Date.parse(d) - Date.parse(v.end)) / 864e5 <= 1) { v.end = d; v.days++; } else visits.push({ start: d, end: d, days: 1 });
  });
  const ap = code => airports[code] && [airports[code].lat, airports[code].lon];
  const flightsHere = flights.filter(f => inPeriod((f.date || '').slice(0, 10)))
    .map(f => ({ f, into: here(ap(f.to), airports[f.to]?.city), out: here(ap(f.from), airports[f.from]?.city) }))
    .filter(x => x.into || x.out)
    .map(({ f, into }) => ({ date: f.date, flight_number: f.flight_number, airline: f.airline, from: f.from, to: f.to,
      from_city: airports[f.from]?.city, to_city: airports[f.to]?.city, direction: into ? 'in' : 'out' }));
  const groundHere = trips.filter(t => inPeriod((t.date || '').slice(0, 10)) && (here([t.from_lat, t.from_lon]) || here([t.to_lat, t.to_lon])))
    .map(t => ({ id: t.id, date: t.date, mode: t.mode, from: t.from, to: t.to, distance: t.distance }));
  const away = awayNights(stays);
  const staysHere = stays.filter(s => s.lat != null && (inPeriod(s.start) || inPeriod(s.end)) && here([s.lat, s.lon]))
    .map(s => ({ id: s.id, what: s.what, start: s.start, end: s.end, place: s.place, hotel: s.hotel, type: s.type, provider: s.provider, price: s.price, away: away.get(s)?.nights }));
  const activitiesHere = activities.list().filter(a => a.at && inPeriod((a.date || '').slice(0, 10)) && here(a.at))
    .map(a => ({ id: a.id, date: a.date, name: a.name, sport: a.sport, distance: a.distance, moving_time: a.moving_time, elevation: a.elevation, trainer: a.trainer }));
  // the photos of the photo index taken in the town (as its days count them), for its gallery and its days; without
  // the index, the photos' grid cells (a cell knows its days and its total: spread evenly)
  const near = p => Math.abs(p[2] - town.lat) < 0.3 && Math.abs(p[3] - town.lon) < 0.5, dayOf = p => new Date(p[1] * 1000).toISOString().slice(0, 10);
  const photosIn = datedPhotos().filter(p => near(p) && inPeriod(dayOf(p)) && here([p[2], p[3]])), photoIds = photosIn.map(p => p[0]);
  const photoDays = new Map();
  if (photoIndex.list().length) photosIn.forEach(p => photoDays.set(dayOf(p), (photoDays.get(dayOf(p)) || 0) + 1));
  else readImport(PHOTOS_FILE, []).forEach(c => {
    const ds = (c.days || []).filter(inPeriod);
    if (!ds.length || !here([c.lat, c.lon])) return;
    const each = (c.count || 0) / (c.days || []).length;
    ds.forEach(d => photoDays.set(d, (photoDays.get(d) || 0) + each));
  });
  const timelineHere = (readImport(TIMELINE_FILE, {}).visits || [])
    .filter(v => inPeriod(v.start.slice(0, 10)) && here([v.lat, v.lon])).map(v => ({ start: v.start, end: v.end, name: v.name }));
  const sortBy = k => (a, b) => (b[k] || '').localeCompare(a[k] || '');  // newest first
  res.json({
    town: { id: town.id, name: town.name, country: town.cc, lat: town.lat, lon: town.lon, population: town.pop },
    days: days.length, first: days[0], last: days[days.length - 1], visits: visits.reverse(),
    stays: staysHere.sort(sortBy('start')), flights: flightsHere.sort(sortBy('date')), ground: groundHere.sort(sortBy('date')),
    activities: activitiesHere.sort(sortBy('date')),
    photos: [...photoDays].map(([day, n]) => ({ day, count: Math.max(1, Math.round(n)) })).sort(sortBy('day')), photo_ids: photoIds,
    timeline: timelineHere.sort(sortBy('start')),
    books: booksRead(from, to).filter(b => b.town?.id === town.id),
    code: from || to ? null : code.inTown(town.id),
    music: music.top({ days: new Set(days) })
  });
});

// --- Weather on the rides (weather.js) and the days' sleep and resting heart rate (Garmin, data/wellness.json) ---

const weather = require('./weather').create({ activities: () => activities.list(), file: path.join(DATA_DIR, 'weather.json'), log: m => console.log(m) });
app.get('/api/weather', (_req, res) => res.json(weather.all()));
const WELLNESS_FILE = path.join(DATA_DIR, 'wellness.json');
// Every day's sleep, resting heart rate and more (imports/garmin.py). A night whose sleep was not measured is left
// out of it: older watches give no sleep stages and call the whole time the watch lay still "deep" (12-13 hours,
// also when it lay on a table), as garmin.py now leaves them out too. Apple Health's steps and floors (imports/health.py)
// fill the days Garmin has no steps for
const measuredSleep = d => d.sleep && !(!d.rem && (d.deep || 0) >= 0.9 * d.sleep);
const SLEEP_KEYS = ['sleep', 'deep', 'light', 'rem', 'awake', 'bed', 'wake', 'score'];
const wellnessSeen = new WeakMap();
const wellnessDays = () => {
  const raw = readImport(WELLNESS_FILE, { days: {} }).days || {}, health = readImport(HEALTH_FILE, { days: {} }).days || {};
  const seen = wellnessSeen.get(raw);
  if (!seen || seen.health !== health) {
    const days = Object.fromEntries(Object.entries(raw).map(([d, x]) => [d, !x.sleep || measuredSleep(x) ? x
      : Object.fromEntries(Object.entries(x).filter(([k]) => !SLEEP_KEYS.includes(k)))]));
    Object.entries(health).forEach(([d, h]) => {
      if (h.steps && !days[d]?.steps) days[d] = { ...days[d], steps: h.steps, ...(h.floors && { floors: h.floors }) };
    });
    wellnessSeen.set(raw, { health, days });
  }
  return wellnessSeen.get(raw).days;
};
app.get('/api/wellness', (req, res) => {
  const from = req.query.from || '', to = req.query.to || '';
  res.json(Object.fromEntries(Object.entries(wellnessDays()).filter(([d]) => (!from || d >= from) && (!to || d <= to))));
});

// --- Music (lastfm.js): your Last.fm scrobbles, and Spotify's streaming history (imports/spotify.py) on the days
// Last.fm has none, for the towns' and trips' pages ---

// how the background jobs went (jobs.js): failing ones on the health page and, after a day, to the alerts channel
const jobs = require('./jobs').create({ dir: DATA_DIR, discord, log: m => console.log(m) });
const SPOTIFY_FILE = path.join(DATA_DIR, 'spotify.json');
const music = require('./lastfm').create({
  file: path.join(DATA_DIR, 'lastfm.json'), log: m => console.log(m), more: () => readImport(SPOTIFY_FILE, { plays: [] }).plays || [],
  on: () => config.lastfm_sync !== false,  // off: the scrobbles kept are still shown, no new ones fetched
  report: e => jobs.mark('lastfm', 'Fetching your Last.fm scrobbles', e, e && /Pro Required/i.test(e.message)
    ? 'Last.fm lets only a Pro account\'s API key read scrobbles (since December 2026): Last.fm Pro, or "lastfm_sync": false in config.' : ''),
  keys: () => {  // read each time, so adding them needs no restart
    let s = secret;
    try { s = JSON.parse(fs.readFileSync(path.join(__dirname, 'secret'), 'utf8')); } catch (_) {}
    return { key: s.lastfm_api_key || '', user: s.lastfm_user || config.lastfm_user || '' };
  }
});
app.get('/api/music/status', (_req, res) => res.json(music.status()));
app.post('/api/music/sync', (_req, res) => { music.sync(); res.json(music.status()); });
app.get('/api/music', (req, res) => res.json(music.top({ from: req.query.from || '', to: req.query.to || '' })));
// for the map: each day's plays in the town you were in that day: [{ day, id, name, cc, lat, lon, n, artists }]
app.get('/api/music/places', (_req, res) => {
  const towns = dayTownMap(), out = [];
  for (const [day, x] of Object.entries(music.byDay())) {
    const t = towns.get(day);
    if (t && t.lat != null) out.push({ day, id: t.id, name: t.name, cc: t.cc, lat: t.lat, lon: t.lon, n: x.n, artists: x.artists });
  }
  res.json(out);
});

// --- Books (books.js): your Goodreads library export, each book where you were the day you finished it ---

const bookshelf = require('./books').create({ file: path.join(DATA_DIR, 'books.json'), log: m => console.log(m) });
// Where you were on a day: the stay you slept in that night (the shortest, so a side trip and not the room kept at
// its base), else the town you were seen in most that day (photos, rides, Timeline, ...); null without either
function whereOn(day, byDay) {
  const bed = stays.filter(s => s.what !== 'car' && s.lat != null && s.start <= day && (s.end || s.start) > day)
    .sort((a, b) => Date.parse(a.end) - Date.parse(a.start) - (Date.parse(b.end) - Date.parse(b.start)))[0];
  if (bed) return { at: [bed.lat, bed.lon], town: townOfAt([bed.lat, bed.lon]), stay: bed.hotel || bed.place || '' };
  const seen = new Map();
  for (const p of byDay.get(day) || []) {
    const t = townOfAt(p.at, p.city);
    if (t) seen.set(t, [(seen.get(t)?.[0] || 0) + 1, seen.get(t)?.[1] || p.at]);
  }
  const best = [...seen].sort((a, b) => b[1][0] - a[1][0])[0];
  return best ? { at: best[1][1], town: best[0] } : null;
}
// The books read (from one day to another, both optional), each with where you finished it
function booksRead(from = '', to = '') {
  const list = bookshelf.list().filter(b => b.finished && (!from || b.finished >= from) && (!to || b.finished <= to));
  const wanted = new Set(list.map(b => b.finished)), byDay = new Map();
  if (list.length) placesAndDays(from, to).forEach(p => { if (wanted.has(p.day)) { if (!byDay.has(p.day)) byDay.set(p.day, []); byDay.get(p.day).push(p); } });
  return list.map(b => {
    const w = whereOn(b.finished, byDay);
    return { ...b, at: w?.at || null, stay: w?.stay || '', town: w?.town ? { id: w.town.id, name: w.town.name, country: w.town.cc } : null };
  }).sort((a, b) => b.finished.localeCompare(a.finished));
}
app.get('/api/books', (req, res) => res.json(booksRead(req.query.from || '', req.query.to || '')));
app.get('/api/books/status', (_req, res) => res.json(bookshelf.status()));
app.post('/api/books/import', express.raw({ type: () => true, limit: '50mb' }), (req, res) => {  // the CSV or the data download's zip
  try {
    res.json(bookshelf.importExport(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// --- Imports from Settings (uploads.js): a data download's files uploaded, then read by its import script ---

const { script } = require('./uploads');
const py = (name, args, withs) => script(config.uv || path.join(require('os').homedir(), '.local/bin/uv'), path.join(__dirname, 'imports', name), args, withs);
const outTo = name => ['--out', path.join(DATA_DIR, name)];
const imports = require('./uploads').create({
  dir: path.join(DATA_DIR, 'uploads'), statusFile: path.join(DATA_DIR, 'uploads.json'), log: m => console.log(m),
  sources: {
    garmin: { file: path.join(DATA_DIR, 'garmin.json'), label: '⌚ Garmin', accept: '.zip', what: 'Garmin\'s data export (garmin.com → Account → Data Management → Export your data): the zip, as it came',
      note: 'Adds to the activities kept; also sleep and resting heart rate. Takes a while for years of activities.',
      run: files => py('garmin.py', ['export', ...files, ...outTo('garmin.json')], ['fitdecode']) },
    timeline: { file: path.join(DATA_DIR, 'timeline.json'), label: '🧭 Google Timeline', accept: '.json', what: 'Timeline.json from the phone (Settings → Location → Timeline → Export), or Takeout\'s Location History files',
      note: 'Replaces the Timeline kept: give all of it at once.', run: files => py('timeline.py', [...files, ...outTo('timeline.json')]) },
    saved: { file: path.join(DATA_DIR, 'saved_places.json'), label: '⭐ Google Maps saved places', accept: '.zip,.json,.csv', what: 'Google Takeout with "Maps (your places)" and "Saved": the zip(s)',
      note: 'Replaces the saved places kept.', run: files => py('saved_places.py', [...files, ...outTo('saved_places.json')]) },
    checkins: { file: path.join(DATA_DIR, 'checkins.json'), label: '📍 Check-ins, posts and rides', accept: '.zip,.json,.csv', what: 'Data downloads of Facebook, Instagram, VK, Google Maps reviews (Takeout), Foursquare Swarm, Uber or Bolt: the zips or CSVs, mixed',
      note: 'Replaces only the services in the files given.', run: files => py('checkins.py', [...files, ...outTo('checkins.json')]) },
    calendar: { file: path.join(DATA_DIR, 'calendar.json'), label: '📅 Calendars', accept: '.ics,.zip,.json', what: 'Google Takeout\'s Calendar, or .ics files from Outlook or Apple Calendar',
      note: 'Replaces the events kept: give all your calendars at once.', run: files => py('calendar_events.py', [...files, ...outTo('calendar.json')]) },
    bank: { file: path.join(DATA_DIR, 'transactions.json'), label: '💳 Bank and card payments', accept: '.csv', what: 'CSV statements: Revolut, N26, ING, ABN AMRO, Rabobank, bunq, or any with a date, amount and description',
      note: 'Adds to the payments kept, each once.', run: files => py('bank.py', [...files, ...outTo('transactions.json')]) },
    spotify: { file: path.join(DATA_DIR, 'spotify.json'), label: '🎧 Spotify', accept: '.zip,.json', what: 'Account → Privacy → Download your data → Extended streaming history (it comes within 30 days): my_spotify_data.zip, as it came',
      note: 'Replaces the history kept. Each day\'s country lists the days abroad no trip explains; its songs fill the days Last.fm has none.',
      run: files => py('spotify.py', [...files, ...outTo('spotify.json')]) },
    health: { file: path.join(DATA_DIR, 'health.json'), label: '❤️ Apple Health', accept: '.zip', what: 'Health app → your picture → Export All Health Data: export.zip, as it came',
      note: 'Replaces what was kept. Workouts Garmin or Strava do not have, with their routes; steps on the days Garmin has none.',
      run: files => py('health.py', [files.find(f => /\.zip$/i.test(f)) || files[0], ...outTo('health.json')]) },
    wallet: { label: '🎫 Apple Wallet', accept: '.pkpass,.zip', changed: () => wallet.changed(),
      get what() { return wallet.available() ? `This Mac's Wallet is read by itself (iCloud keeps every pass there, the expired ones too): ${wallet.list().length} passes. For a phone that shares no Wallet with this Mac: a pass → ⋯ → Share, the .pkpass files`
        : 'A pass → ⋯ → Share: the .pkpass files (or a zip of them)'; },
      note: 'Boarding passes give the flights their seats and booking codes, and with train and bus tickets list what may be missing (+ Add → 💡 To check); tickets to events go to their days.',
      run: async files => {
        let n = 0;
        files.forEach(f => (/\.zip$/i.test(f) ? Object.entries(require('./books').unzip(fs.readFileSync(f))).filter(([k]) => /\.pkpass$/i.test(k))
          .map(([k, buf]) => { const tmp = path.join(require('os').tmpdir(), path.basename(k)); fs.writeFileSync(tmp, buf); return tmp; }) : [f])
          .forEach(x => { wallet.keep(x); n++; }));
        return `${n} pass${n !== 1 ? 'es' : ''} kept; ${wallet.list().length} in all`;
      } },
    ov: { label: '🚆 OV-chipkaart', accept: '.csv', what: 'ov-chipkaart.nl → Mijn OV-chip → card → Reishistorie, as CSV (18 months back at most, per card)',
      note: 'Updates the routes\' counts; adds nothing twice.', run: files => py('ovchipkaart.py', [...files, '--cairn', `http://127.0.0.1:${config.port}`]) },
    goodreads: { file: path.join(DATA_DIR, 'books.json'), label: '📚 Goodreads', accept: '.csv,.zip', what: 'My Books → Import and export → Export library: goodreads_library_export.csv; or Account settings → Download your data: the zip, as it came',
      note: 'Replaces the books kept; each is placed where you were the day you finished it. The CSV has the authors and pages, the zip the days you started: give both to have all.',
      run: async files => { const s = files.map(f => bookshelf.importExport(fs.readFileSync(f))).pop(); return `${s.books} books read, ${s.dated} with the day finished`; } }
  }
});
app.get('/api/imports', (_req, res) => res.json(imports.list()));
app.put('/api/imports/:key/:batch', (req, res) => {  // ?name=: one file of the batch, as the body
  imports.receive(req.params.key, req.params.batch, req.query.name, req).then(r => res.json(r), e => res.status(e.status || 500).json({ error: e.message }));
});
app.post('/api/imports/:key/:batch', (req, res) => {  // the batch uploaded: read it
  const r = imports.start(req.params.key, req.params.batch);
  res.status(r.status || 200).json(r);
});

// --- Trips (trips.js): the runs of days away, each with its story and its moves ---

const tripStore = require('./trips').create({
  towns: loadTowns,
  cities, days: (from, to) => placesAndDays(from, to), flights: () => flights, airports: () => airports, groundTrips: () => trips,
  stays: () => stays, activities: () => activities.list(), photos: datedPhotos,
  homeAirports, file: path.join(DATA_DIR, 'drives.json'),
  wellness: wellnessDays, weather: () => weather.all(), calendar: () => readImport(path.join(DATA_DIR, 'calendar.json'), []),
  lived: () => readImport(HOME_FILE, {}).lived || [],
  log: m => console.log(m)
});
// each trip with its cover photo (the one chosen on its page, else the middle one of its day with the most photos) and
// its route (the town of each of its days, in order), for the cards of the Trips tab
const COVERS_FILE = path.join(DATA_DIR, 'trip_covers.json');
let tripsMemo = { key: null, list: [] };
app.get('/api/trips', (_req, res) => {
  const list = tripStore.list(), shots = datedPhotos(), chosen = readImport(COVERS_FILE, {}), towns_ = dayTownMap();
  if (tripsMemo.key?.[0] !== list || tripsMemo.key[1] !== shots || tripsMemo.key[2] !== chosen || tripsMemo.key[3] !== towns_) {
    const sorted = shots.filter(p => !p[4]).sort((a, b) => a[1] - b[1]);
    const from = t => { let lo = 0, hi = sorted.length; while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m][1] < t) lo = m + 1; else hi = m; } return lo; };
    tripsMemo = { key: [list, shots, chosen, towns_], list: list.map(t => {
      const a = from(Date.parse(t.start) / 1000), b = from(Date.parse(t.end) / 1000 + 86400), days = new Map();
      for (let i = a; i < b; i++) { const d = new Date(sorted[i][1] * 1000).toISOString().slice(0, 10); if (!days.has(d)) days.set(d, []); days.get(d).push(sorted[i][0]); }
      const best = [...days.values()].sort((x, y) => y.length - x.length)[0];
      const route = [];
      for (let d = t.start; d <= t.end; d = new Date(Date.parse(d) + 864e5).toISOString().slice(0, 10)) {
        const w = towns_.get(d);
        if (w && !(route.length && route[route.length - 1][0] === +w.lat.toFixed(2) && route[route.length - 1][1] === +w.lon.toFixed(2))) route.push([+w.lat.toFixed(2), +w.lon.toFixed(2)]);
      }
      return { ...t, cover: chosen[t.id] ?? (best ? best[Math.floor(best.length / 2)] : null), route };
    }) };
  }
  res.json(tripsMemo.list);
});
// { photo }: the trip's cover (a photo id), or null for Cairn's own choice again
app.put('/api/trips/:id/cover', (req, res) => {
  if (!tripStore.list().some(t => t.id === req.params.id)) return res.status(404).json({ error: 'no such trip' });
  const photo = req.body?.photo, covers = { ...readImport(COVERS_FILE, {}) };
  if (photo === null || photo === undefined) delete covers[req.params.id];
  else if (/^[\w.-]{1,80}$/.test(String(photo))) covers[req.params.id] = photo;
  else return res.status(400).json({ error: 'photo: a photo id, or null' });
  fs.writeFileSync(COVERS_FILE, JSON.stringify(covers, null, 1));
  res.json({ cover: covers[req.params.id] ?? null });
});

// The drives Cairn worked out (trips.js: along the roads, on the days of a rental car) as car journeys for the map,
// from town to town; not on a day that has a car journey of your own
function derivedDrives(list = tripStore.drives()) {
  loadTowns();
  // your own drives replace the day's when known only by the day; one with its times only its own hours (the worked-out
  // moves leave those out already), so the rest of the day's driving stays (to the start of a drive you entered)
  const timed = t => !t.approx && (t.arrival || /^\d{4}-\d\d-\d\d \d\d:\d\d/.test(t.date || '') && !/ 12:00(:00)?$/.test(t.date));
  const own = new Set(trips.filter(t => t.mode === 'drive' && !timed(t)).map(t => (t.date || '').slice(0, 10)));
  const name = at => (towns && cities.townAt(towns, at[0], at[1])?.name) || `${at[0].toFixed(2)}, ${at[1].toFixed(2)}`;
  // the towns it stopped at on the way, each once, not its ends
  const via = d => [...new Set((d.via || []).map(name))].filter(n => n !== name(d.from) && n !== name(d.to) && !/^-?\d/.test(n));
  return list.filter(d => !own.has(d.day)).map((d, i) => ({ id: `drive-${i}`, mode: 'drive', derived: true, date: `${d.day} 12:00:00`,
    from: name(d.from), to: name(d.to), from_lat: d.from[0], from_lon: d.from[1], to_lat: d.to[0], to_lon: d.to[1], via: via(d), ...(d.by && { vehicle: d.by }),
    path: d.path || '', distance: Math.round(d.km), path_source: d.path ? 'osrm' : 'straight' }));
}
app.get('/api/drives', async (_req, res) => res.json(derivedDrives(await tripStore.drivesReady())));
// a worked-out drive put right (through stops you name: back through another town): the day's worked-out drives become your own
// (each with its road; the one put right looked up again through its stops), as your own drives replace the day's
app.post('/api/drives/keep', async (req, res) => {
  const { day, from, to, stops } = req.body || {};
  if (!/^\d{4}-\d\d-\d\d$/.test(day || '') || !Array.isArray(from) || !Array.isArray(to)) return res.status(400).json({ error: 'day, from and to are required' });
  if (trips.some(t => t.mode === 'drive' && (t.date || '').slice(0, 10) === day)) return res.status(409).json({ error: 'that day has drives of your own already' });
  const list = (await tripStore.drivesReady()).filter(d => d.day === day);
  const pick = list.find(d => ground.km(d.from, from) < 0.5 && ground.km(d.to, to) < 0.5);
  if (!pick) return res.status(404).json({ error: 'no such drive that day' });
  const named = (Array.isArray(stops) ? stops : []).map(x => String(x).trim()).filter(Boolean);
  const name = at => (loadTowns() && cities.townAt(towns, at[0], at[1])?.name) || `${at[0].toFixed(2)}, ${at[1].toFixed(2)}`;
  const made = list.map((d, i) => {
    const t = { id: nextId(trips), mode: 'drive', date: `${day} ${String(8 + Math.min(i, 15)).padStart(2, '0')}:00:00`, from: name(d.from), to: name(d.to),
      from_lat: d.from[0], from_lon: d.from[1], to_lat: d.to[0], to_lon: d.to[1], source: 'manual', note: 'by car: worked out from your photos, kept as your own when one was put right; times a guess' };
    if (d === pick && named.length) t.stops = named;
    else if (d.path) Object.assign(t, { path: d.path, distance: Math.round(d.km), path_source: 'osrm', route_v: ground.ROUTE_VERSION });
    trips.push(t);
    return t;
  });
  saveTrips();
  lookUpTrips();
  res.json(made);
});

// Curiosities (stats.js): days by the sea and up in the mountains, the extremes, capitals, distances, beds, ...
const curiosities = require('./stats').create({
  days: (from, to) => placesAndDays(from, to), towns: loadTowns,
  cities, activities: () => activities.list(), stays: () => stays, flights: () => flights, airports: () => airports, groundTrips: () => trips,
  trips: () => tripStore.list(), weather: () => weather.all(), wellness: wellnessDays,
  homeAirports, places: homePlaces, commutes: commutesCounted, drives: () => derivedDrives(),
  heightsFile: path.join(DATA_DIR, 'heights.json'), coastFile: path.join(DATA_DIR, 'coastline.geojson'), download: httpsGet, log: m => console.log(m)
});
// --- Backup (backup.js): everything you imported or added, out as one .tar.gz and back in ---

// ferries with no terminal on the map leave from their island's coast nearest the other end (ground.js): Natural
// Earth's closed coastlines, each with its box
let coastRingsOnce;
ground.setRailCache(path.join(DATA_DIR, 'rail'));  // the railways along trains no timetable knows, from Overpass
ground.setCoast(() => {
  if (coastRingsOnce === undefined) {
    try {
      const geo = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'coastline.geojson'), 'utf8'));
      coastRingsOnce = geo.features.flatMap(f => (f.geometry.type === 'MultiLineString' ? f.geometry.coordinates : [f.geometry.coordinates]))
        .filter(l => l.length > 3 && l[0][0] === l[l.length - 1][0] && l[0][1] === l[l.length - 1][1])
        .map(pts => ({ pts, box: [Math.min(...pts.map(p => p[0])), Math.min(...pts.map(p => p[1])), Math.max(...pts.map(p => p[0])), Math.max(...pts.map(p => p[1]))] }));
    } catch (_) { coastRingsOnce = []; }
  }
  return coastRingsOnce;
});

const backups = require('./backup').create({
  files: () => [
    ['flights.json', FLIGHTS_FILE], ['ground.json', GROUND_FILE], ['stays.json', STAYS_FILE], ['stays.removed.json', REMOVED_FILE],
    ['garmin.json', GARMIN_FILE], ['strava.json', path.join(__dirname, config.strava_file)], ['wellness.json', WELLNESS_FILE],
    ['photos.json', PHOTOS_FILE], ['photo_points.json', path.join(DATA_DIR, 'photo_points.json')], ['timeline.json', TIMELINE_FILE],
    ['weather.json', path.join(DATA_DIR, 'weather.json')], ['lastfm.json', path.join(DATA_DIR, 'lastfm.json')], ['books.json', path.join(DATA_DIR, 'books.json')],
    ['climb_ascents.json', path.join(DATA_DIR, 'climb_ascents.json')], ['drives.json', path.join(DATA_DIR, 'drives.json')],
    ['suggestions.dismissed.json', path.join(DATA_DIR, 'suggestions.dismissed.json')], ['saved_places.json', path.join(DATA_DIR, 'saved_places.json')],
    ['tripdoc_rows.json', path.join(DATA_DIR, 'tripdoc_rows.json')], ['albums.json', path.join(DATA_DIR, 'albums.json')],
    ['home.json', path.join(DATA_DIR, 'home.json')], ['album_places.json', path.join(DATA_DIR, 'album_places.json')],
    ['photo_places.json', PHOTO_PLACES], ['photo_removed.json', PHOTO_REMOVED],
    ['checkins.json', path.join(DATA_DIR, 'checkins.json')], ['calendar.json', path.join(DATA_DIR, 'calendar.json')],
    ['spotify.json', SPOTIFY_FILE], ['health.json', HEALTH_FILE], ['trip_covers.json', path.join(DATA_DIR, 'trip_covers.json')],
    ['github.json', path.join(DATA_DIR, 'github.json')],
    ['transactions.json', path.join(DATA_DIR, 'transactions.json')]
  ].map(([name, file]) => ({ name, file })),
  tracks: path.join(DATA_DIR, 'tracks'), backupsDir: path.join(DATA_DIR, 'backups'), log: m => console.log(m)
});
app.get('/api/backup/summary', (_req, res) => res.json(backups.summary()));
app.get('/api/backup', (req, res) => {  // ?activities=0: without the sports activities and their tracks
  const activities = req.query.activities !== '0';
  res.set({ 'Content-Type': 'application/gzip',
    'Content-Disposition': `attachment; filename="cairn-backup-${backups.stamp()}${activities ? '' : '-no-activities'}.tar.gz"` });
  backups.stream(res, undefined, { activities });
});
// a backup back in place; then Cairn starts again to read it (its service brings it back; run by hand, start it again)
app.post('/api/backup/restore', express.raw({ type: () => true, limit: '2gb' }), async (req, res) => {
  if (!req.body?.length) return res.status(400).json({ error: 'no file' });
  try {
    const done = await backups.restore(req.body);
    const supervised = process.env.XPC_SERVICE_NAME === 'nl.tue.cairn';  // its LaunchAgent (mail/cairn.plist.template) starts it again
    res.json({ ...done, restarting: supervised });
    if (supervised) setTimeout(() => process.exit(0), 500);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
// a backup kept in a folder of your choice (a synced one: OneDrive, iCloud Drive, Dropbox) every backup_copy_days
// days, the newest only: written beside the old one first, which then goes
const BACKUP_COPY = /^cairn-backup-[\d-]+\.tar\.gz$/;
async function copyBackup() {
  const dir = (config.backup_copy_dir || '').replace(/^~(?=\/|$)/, require('os').homedir());
  if (!dir) return;
  let old = [];
  try { old = fs.readdirSync(dir).filter(n => BACKUP_COPY.test(n)); } catch (_) {}
  const newest = Math.max(0, ...old.map(n => fs.statSync(path.join(dir, n)).mtimeMs));
  if (Date.now() - newest < (config.backup_copy_days || 14) * 864e5) return;
  const name = `cairn-backup-${backups.stamp()}.tar.gz`, part = path.join(dir, `.${name}.part`);
  try {
    await backups.toFile(part);
    fs.renameSync(part, path.join(dir, name));
  } catch (e) {
    fs.rmSync(part, { force: true });
    return console.log(`[backup] no copy in ${dir}: ${e.message}`);
  }
  old.forEach(n => fs.rmSync(path.join(dir, n), { force: true }));
  console.log(`[backup] ${name} in ${dir}${old.length ? `, instead of ${old.join(', ')}` : ''}`);
}
setTimeout(copyBackup, 5 * 60e3).unref();
setInterval(copyBackup, 3600e3).unref();

// --- Suggestions (suggestions.js): journeys your photos show and nothing else does ---
// stays your runs show: nights away with no stay, where your loops start (bases.js), in the health list
const bases = require('./bases').create({
  activities: () => activities.list(), stays: () => stays, km: ground.km, decode: ground.decode,
  homes: () => Object.values(homePlaces()).filter(Boolean).map(t => [t.lat, t.lon]),
  townAt: at => (loadTowns() && cities.townAt(towns, at[0], at[1])) || null,
  departures: () => [
    ...flights.filter(f => airports[f.from]).map(f => ({ date: f.date, at: [airports[f.from].lat, airports[f.from].lon] })),
    ...trips.filter(t => t.from_lat != null).map(t => ({ date: t.date, at: [t.from_lat, t.from_lon] }))]
});
// A photo taken from a plane, for the journeys photos suggest: within PLANE_SLACK_S of a flight's time in the air (a
// camera's clock can be a few hours out), over PLANE_AIRPORT_KM from both airports, and on the way between them
// (at most PLANE_DETOUR times the flight's length, plus PLANE_WIDE_KM): looser than the rule for your days, as a
// journey suggested from a photo of the land below is worse than one left out
const PLANE_SLACK_S = 3 * 3600, PLANE_AIRPORT_KM = 60, PLANE_DETOUR = 1.1, PLANE_WIDE_KM = 100;
let planeMemo = { n: '', spans: [] };
function fromPlane(t, p) {
  if (planeMemo.n !== `${flights.length}|${dataVersion}`) planeMemo = { n: `${flights.length}|${dataVersion}`, spans: flyingSpans() };
  return planeMemo.spans.some(([off, on, x, y]) => t > off - PLANE_SLACK_S && t < on + PLANE_SLACK_S
    && ground.km(p, x) > PLANE_AIRPORT_KM && ground.km(p, y) > PLANE_AIRPORT_KM
    && ground.km(x, p) + ground.km(p, y) <= ground.km(x, y) * PLANE_DETOUR + PLANE_WIDE_KM);
}
const suggestions = require('./suggestions').create({
  towns: loadTowns, cities,
  photos: ownPlacePhotos, flights: () => flights, airports: () => airports, groundTrips: () => trips, activities: () => activities.list(),
  stays: () => stays, homeAirports, fromPlane,
  dismissedFile: path.join(DATA_DIR, 'suggestions.dismissed.json')
});
app.get('/api/suggestions', (_req, res) => res.json(suggestions.list()));

// albums with no places whose names say where and when (albums.js)
const albums = require('./albums').create({
  dir: () => (fs.existsSync(path.join(DATA_DIR, 'photo_albums.json')) ? path.join(DATA_DIR, 'photo_albums.json')
    : config.takeout_photos_dir ? config.takeout_photos_dir.replace(/^~/, require('os').homedir()) : ''),
  cacheFile: path.join(DATA_DIR, 'albums.json'), placesFile: path.join(DATA_DIR, 'album_places.json'), km: ground.km,
  towns: loadTowns,
  near: year => {  // the middle of where your data puts you that year (the median place)
    const pts = placesAndDays(`${year}-01-01`, `${year}-12-31`).map(p => p.at).filter(Boolean);
    if (!pts.length) return null;
    const mid = k => pts.map(p => p[k]).sort((a, b) => a - b)[Math.floor(pts.length / 2)];
    return [mid(0), mid(1)];
  },
  flights: () => flights, airports: () => airports, groundTrips: () => trips, stays: () => stays,
  dismissed: () => { try { return new Set(JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'suggestions.dismissed.json'), 'utf8'))); } catch (_) { return new Set(); } },
  log: m => console.log(m)
});
// trips your Things to-dos say you made, that nothing else knows (things.js, todotrips.js)
const things = require('./things').create({ db: () => config.things_db || '', log: m => console.log(m) });
const dismissedSet = () => { try { return new Set(JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'suggestions.dismissed.json'), 'utf8'))); } catch (_) { return new Set(); } };
const todoTrips = require('./todotrips').create({
  things, locate: (name, year) => albums.locate(name, year), days: (from, to) => placesAndDays(from, to), km: ground.km,
  townAt: at => loadTowns() && cities.townAt(towns, at[0], at[1]),
  dismissed: dismissedSet, log: m => console.log(m)
});
app.get('/api/suggestions/todos', (_req, res) => { const list = todoTrips.list(); res.json(list || { pending: true }); });
// trains, buses and ferries in your trip docs that are not on the map (data/tripdoc_rows.json, from the trip docs)
app.get('/api/suggestions/tripdocs', (_req, res) => {
  const rows = readImport(path.join(DATA_DIR, 'tripdoc_rows.json'), []), no = dismissedSet();
  const have = new Set(trips.map(t => `${(t.date || '').slice(0, 10)}|${t.mode}`));
  res.json(rows.filter(r => !no.has(r.key) && !have.has(`${r.date}|${r.mode}`)));
});

// --- Getting ready for the coming trips (prep.js), and every morning what is still missing to the alerts channel ---
function discord(text) {  // tripmail's Discord webhook (secret), the alerts channel
  let s = secret;
  try { s = JSON.parse(fs.readFileSync(path.join(__dirname, 'secret'), 'utf8')); } catch (_) {}
  const url = mailSection(s).discord_webhook;
  if (!url) return Promise.reject(new Error('no discord_webhook in secret'));
  return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'cairn' }, body: JSON.stringify({ content: text.slice(0, 1900) }),
    signal: AbortSignal.timeout(20000) }).then(r => { if (!r.ok) throw new Error(`Discord: HTTP ${r.status}`); });
}
const prep = require('./prep').create({
  trips: () => tripStore.list(), flights: () => flights, airports: () => airports, stays: () => stays, groundTrips: () => trips,
  climbs: () => climbs.list(), saved: () => readImport(path.join(DATA_DIR, 'saved_places.json'), []), things,
  homeAirports, km: ground.km,
  sentFile: path.join(DATA_DIR, 'prep_alerts.json'), dismissed: dismissedSet, discord, log: m => console.log(m)
});
app.get('/api/coming', async (_req, res) => res.json(await prep.coming()));
// the trip you are on (or the next) for your phone (public/today.html), which keeps it for when there is no connection
// with a suggested day for each day: what to see near that night's bed (sights.js, looked up ahead in the background)
const sights = require('./sights').create({ file: path.join(DATA_DIR, 'sights.json'), getJSON: ground.getJSON, overpass: ground.overpass, km: ground.km,
  simplify: ground.simplify, log: m => console.log(m) });
const todayBundle = coming => require('./todaypage').bundle(coming, { flights, groundTrips: trips, airports,
  sights, saved: readImport(path.join(DATA_DIR, 'saved_places.json'), []), km: ground.km, euros: p => spending.euros(p) });
// the streets of each day's walk, then the sights around the coming stays (Overpass is slow), then the walks they make
// (off with the other lookups)
const walksOf = coming => todayBundle(coming).trips.flatMap(t => Object.values(t.plans || {}).map(require('./itinerary').walkPoints));
const lookAround = coming => (!config.ground_lookups ? Promise.resolve() : sights.prefetchWalks(walksOf(coming))
  .then(() => sights.prefetch(coming.flatMap(t => t.stays))).then(() => sights.prefetchWalks(walksOf(coming)))
  .catch(e => console.warn('[sights]', e.message)));
app.get('/api/today', async (_req, res) => {
  const coming = await prep.coming();
  res.set('Cache-Control', 'no-store').json(todayBundle(coming));
  lookAround(coming);  // a stay booked since: its sights for the next time
});
app.get('/today', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'today.html')));

// --- On this day (onthisday.js): where you were on today's date in the years before; to the alerts channel every
// morning when turned on in the settings (off unless turned on) ---
const onThisDay = require('./onthisday').create({
  towns: loadTowns, cities, days: (from, to) => placesAndDays(from, to), trips: () => tripStore.list(), flights: () => flights,
  airports: () => airports, groundTrips: () => trips, stays: () => stays, activities: () => activities.list(), photos: datedPhotos,
  music: range => music.top(range), books: booksRead, tickets: (from, to) => walletTickets(from, to), enabled: () => readImport(HOME_FILE, {}).onthisday_discord === true,
  discord, sentFile: path.join(DATA_DIR, 'onthisday_sent.json'), log: m => console.log(m)
});
app.get('/api/onthisday', (req, res) => {  // ?date=YYYY-MM-DD: that day instead of today (the browser's own date)
  const d = /^\d{4}-\d\d-\d\d$/.test(req.query.date || '') ? req.query.date : new Date().toISOString().slice(0, 10);
  res.json(onThisDay.get(d));
});

// --- Spending (spending.js): what the stays cost, in euros ---
// the town of each day: of the places Cairn knows that day, the town most of them are in; worked out again only when
// the places change
let dayTowns = { list: null, map: new Map() };
function dayTownMap() {
  placesAndDays('9999-01-01', '9999-01-01');  // the places up to date (an empty period: nothing copied)
  const list = placesMemo.get(true).list;
  if (dayTowns.list !== list) {
    const count = new Map();
    list.forEach(p => { const t = townOfAt(p.at, p.city); if (!t) return; const m = count.get(p.day) || new Map(); m.set(t, (m.get(t) || 0) + 1); count.set(p.day, m); });
    const brief = t => ({ id: t.id, name: t.name, cc: t.cc, lat: t.lat, lon: t.lon, tz: t.tz });
    const ranked = new Map([...count].map(([d, m]) => [d, [...m].sort((x, y) => y[1] - x[1]).map(([t, n]) => ({ ...brief(t), n }))]));
    dayTowns = { list, ranked, map: new Map([...ranked].map(([d, r]) => { const { n, ...t } = r[0]; return [d, t]; })) };
  }
  return dayTowns.map;
}
// Every town Cairn has you in on a day (flights, ground legs, stays, placed photos, check-ins, rides), most places first
function dayTownsRanked() { dayTownMap(); return dayTowns.ranked; }
const spending = require('./spending').create({
  stays: () => stays, file: path.join(DATA_DIR, 'rates.json'), log: m => console.log(m),
  transactions: () => readImport(path.join(DATA_DIR, 'transactions.json'), []), dayTowns: dayTownMap, trips: () => tripStore.list(),
  townAt: at => loadTowns() && cities.townAt(towns, at[0], at[1])
});
app.get('/api/spending', (_req, res) => res.json(spending.summary()));

// --- Wish list: saved places (Google Maps, imports/saved_places.py), climbs to ride near where you go, countries ---
const SAVED_FILE = path.join(DATA_DIR, 'saved_places.json');
const NEAR_HOME_KM = 60;
app.get('/api/wishlist', (_req, res) => {
  loadTowns();
  const saved = readImport(SAVED_FILE, []);
  const pts = placesAndDays('', new Date().toISOString().slice(0, 10));
  const favourite = towns ? cities.rank(towns, pts, 20) : [];
  const climbsToRide = climbs.list().filter(c => !c.times).map(c => {
    let best = null;
    for (const t of favourite) { const d = ground.km([t.lat, t.lon], [c.lat, c.lon]); if (d <= NEAR_HOME_KM && (!best || d < best.km)) best = { km: Math.round(d), near: t.name, nearId: t.id }; }
    return best && { id: c.id, name: c.name, country: c.country, ele: c.ele, lat: c.lat, lon: c.lon, ...best };
  }).filter(Boolean).sort((a, b) => a.km - b.km).slice(0, 60);
  const visited = new Set();
  for (const p of pts) { const t = townOfAt(p.at); if (t) visited.add(t.cc); }
  const dn = new Intl.DisplayNames(['en'], { type: 'region' }), OLD = new Set(['AN', 'BU', 'CS', 'DD', 'DY', 'EU', 'EZ', 'FX', 'HV', 'NH', 'NT', 'QO', 'RH', 'SU', 'TP', 'UK', 'UN', 'VD', 'YD', 'YU', 'ZR', 'AC', 'CP', 'DG', 'EA', 'IC', 'TA', 'CQ']);
  const all = [];
  for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) {
    const cc = String.fromCharCode(a, b), name = dn.of(cc);
    if (name && name !== cc && !OLD.has(cc) && !/^X[A-Z]$/.test(cc) || cc === 'XK') all.push({ cc, name });
  }
  res.json({ saved, climbs: climbsToRide, near: favourite.slice(0, 10).map(t => ({ id: t.id, name: t.name, cc: t.country })),
    countries: { visited: [...visited].length, total: all.length, missing: all.filter(c => !visited.has(c.cc)).sort((a, b) => a.name.localeCompare(b.name)) } });
});

// --- A year in review (review.js) ---
const yearReview = require('./review').create({
  days: (from, to) => placesAndDays(from, to),
  townOf: p => loadTowns() && ((p.city && cities.townNamed(towns, p.city, p.at[0], p.at[1])) || cities.townAt(towns, p.at[0], p.at[1])),
  trips: () => tripStore.list(), flights: () => flights, groundTrips: () => trips, stays: () => stays, activities: () => activities.list(),
  climbs: () => climbs.list(), photos: datedPhotos, music: range => music.top(range), wellness: wellnessDays, weather: () => weather.all(),
  spending: () => spending.summary(), places: homePlaces, commutes: commutesCounted, drives: () => derivedDrives()
});
app.get('/api/review/years', (_req, res) => res.json(yearReview.years()));
app.get('/api/review/by-year', (_req, res) => res.json(yearReview.byYear()));  // every year side by side
app.get('/api/review/:year', (req, res) => {
  if (!/^\d{4}$/.test(req.params.year)) return res.status(400).json({ error: 'a year, like 2025' });
  res.json(yearReview.review(+req.params.year));
});

// --- A report of everything, to print or keep as a PDF (report.js) ---
// /report: the page itself (the browser's Save as PDF makes it one); /api/report.pdf: the same printed by the Chrome or
// Chromium of this computer (config.chrome, else where it usually is), one at a time. ?from=&to= years, ?photos=0
const report = require('./report');
const reportBook = report.create({
  trips: () => tripStore.list(), flights: () => flights, airports: () => airports, groundTrips: () => trips, drives: () => derivedDrives(),
  stays: () => stays, activities: () => activities.list(), photos: datedPhotos, curiosities: () => curiosities.get(), years: () => yearReview.byYear(),
  countries: () => countryStats(), climbs: () => climbs.list(), music: range => music.top(range), spending: (from, to) => spending.forTrip(from, to),
  books: booksRead, nearTown: (lat, lon) => (loadTowns() && towns ? cities.nearest(towns, lat, lon, 150) : null),
  coastFile: path.join(DATA_DIR, 'coastline.geojson')
});
const reportOpts = q => ({ from: /^\d{4}$/.test(q.from || '') ? +q.from : 0, to: /^\d{4}$/.test(q.to || '') ? +q.to : 0, photos: q.photos !== '0' });
app.get('/report', (req, res) => res.type('html').send(reportBook.html(reportOpts(req.query))));
let printing = false;
app.get('/api/report.pdf', async (req, res) => {
  const browser = report.findBrowser(config.chrome);
  if (!browser) return res.status(501).json({ error: 'No Chrome or Chromium on this computer to make the PDF: open the report and save it as a PDF from the browser', page: '/report' });
  if (printing) return res.status(409).json({ error: 'A report is being made already' });
  printing = true;
  const o = reportOpts(req.query), q = new URLSearchParams({ ...(o.from && { from: o.from }), ...(o.to && { to: o.to }), ...(!o.photos && { photos: '0' }) });
  const local = ['0.0.0.0', '::', '', undefined].includes(config.host) ? '127.0.0.1' : config.host;
  try {
    // the drives and the records worked out first (a few minutes after a start), else the report leaves them out
    await Promise.race([tripStore.drivesReady().then(() => curiosities.ready()), new Promise(r => setTimeout(r, 5 * 60e3).unref())]);
    const { file, dir } = await report.pdf(`http://${local.includes(':') ? `[${local}]` : local}:${config.port}/report?${q}`, { browser });
    res.download(file, `cairn-${new Date().toISOString().slice(0, 10)}.pdf`, () => fs.rmSync(dir, { recursive: true, force: true }));
  } catch (e) {
    console.warn('[report]', e.message);
    res.status(e.status || 500).json({ error: `The PDF could not be made: ${e.message}` });
  } finally { printing = false; }
});

// --- Data health: what looks wrong, to fix with a click ---
// stays booked for the same nights (a booking and a trip doc's line, two sites; not a side trip from a base, which is
// counted as nights away: stats.js awayNights), trips and stays not placed, trains and
// buses drawn straight, flights without their airline's code; each can be fixed or said to be fine (dismissed)
// stays that are copies of each other: the same nights and the same place ("Houston (Texas)" is Houston); the one that
// knows most is kept (its position, the hotel, the price, Booking.com's own record)
const placeKey = p => (p || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s*\(.*?\)/g, '').replace(/[^a-z]/g, '');
function stayCopies() {
  const groups = new Map();
  stays.filter(s => s.what !== 'car' && s.start).forEach(s => {
    const k = `${s.start}|${s.end || s.start}|${placeKey(s.place)}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(s);
  });
  const score = s => (s.lat != null) * 8 + !!s.hotel * 4 + !!s.price * 2 + (s.source === 'booking') * 1;
  return [...groups.values()].filter(g => g.length > 1).map(g => { const keep = [...g].sort((a, b) => score(b) - score(a))[0]; return { keep, drop: g.filter(s => s !== keep) }; });
}
app.post('/api/health/dedupe', (_req, res) => {
  const copies = stayCopies(), gone = [];
  for (const { drop } of copies) for (const s of drop) {
    const i = stays.indexOf(s);
    if (i >= 0) { stays.splice(i, 1); removeStayCode(s.code); gone.push(s.id); }
  }
  saveStays();
  res.json({ removed: gone.length });
});

// a night with a host (Couchsurfing, BeWelcome, Trustroots): kept before a hotel or Airbnb booked for the same night
const HOSTED = /^(couchsurfing|bewelcome|trustroots)$/i, hosted = s => HOSTED.test(s.provider || '') || /^(cs|bw|tr)-/.test(s.code || '');
// Flights that cannot both have been flown: the same flight twice on a day (booked twice, or a copy), and a flight
// leaving from far (CLASH_KM) from where the one before it landed, within CLASH_H, with no train, bus or drive in
// between (a rebooking whose old flight stayed, or one not taken)
const CLASH_KM = 300, CLASH_H = 36;
function flightClashes(no) {
  const card = f => ({ id: f.id, date: f.date, flight_number: f.flight_number || '', from: f.from, to: f.to, airline: f.airline || '' });
  const same = new Map(), out = [];
  for (const f of flights) {
    const n = (f.flight_number || '').replace(/\s+/g, '').toUpperCase();
    const k = `${n}|${(f.date || '').slice(0, 10)}|${f.from}|${f.to}`;  // one number for two legs (a stop on the way) is not twice
    if (n && f.date) same.set(k, [...(same.get(k) || []), f]);
  }
  const twins = new Set();
  for (const list of same.values()) {
    if (list.length < 2) continue;
    list.forEach(f => twins.add(f.id));
    out.push({ key: `health|flighttwin|${list.map(f => f.id).sort((a, b) => a - b).join('|')}`, why: 'twice', flights: list.map(card) });
  }
  // the take-off in unix seconds (at noon when only the day is known), in order
  const when = f => localTime(/\d\d:\d\d/.test(f.date) ? f.date : `${f.date.slice(0, 10)} 12:00`, airports[f.from].tz) ?? Date.parse(`${f.date.slice(0, 10)}T12:00:00Z`) / 1000;
  const sorted = flights.filter(f => f.date && airports[f.from] && airports[f.to]).map(f => [when(f), f]).sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < sorted.length; i++) {
    const [t0, a] = sorted[i - 1], [t1, b] = sorted[i];
    if (a.to === b.from || twins.has(a.id) || twins.has(b.id) || t1 - t0 > CLASH_H * 3600) continue;
    const timed = f => /\d\d:\d\d/.test(f.date);
    if (b.to === a.from && !(timed(a) && timed(b))) continue;  // a day without times: they may have been the other way round
    const km = haversine(airports[a.to].lat, airports[a.to].lon, airports[b.from].lat, airports[b.from].lon);
    if (km < CLASH_KM || trips.some(t => t.date && t.date > a.date && t.date < b.date)) continue;
    out.push({ key: `health|flightgap|${a.id}|${b.id}`, why: b.to === a.from ? 'order' : 'far', km, flights: [card(a), card(b)] });
  }
  return out.filter(x => !no.has(x.key)).sort((a, b) => b.flights[0].date.localeCompare(a.flights[0].date));
}

app.get('/api/health', (_req, res) => {
  const no = dismissedSet(), beds = stays.filter(s => s.what !== 'car' && s.start && s.end && s.end > s.start).sort((a, b) => a.start.localeCompare(b.start));
  const twice = [];
  for (let i = 0; i < beds.length; i++) {
    for (let j = i + 1; j < beds.length && beds[j].start < beds[i].end; j++) {
      const a = beds[i], b = beds[j], key = `health|twice|${Math.min(a.id, b.id)}|${Math.max(a.id, b.id)}`;
      const nights = Math.round((Date.parse(a.end < b.end ? a.end : b.end) - Date.parse(b.start > a.start ? b.start : a.start)) / 864e5);
      if (nights > 0 && !no.has(key) && !sideTrip(a, b) && !sideTrip(b, a) && !(a.start === b.start && (a.end || a.start) === (b.end || b.start) && placeKey(a.place) === placeKey(b.place))) twice.push({ key, nights, stays: (hosted(b) && !hosted(a) ? [b, a] : [a, b]).map(s => ({ id: s.id, start: s.start, end: s.end, place: s.place, hotel: s.hotel || s.type || '', provider: s.provider || '', source: s.source || 'email', host: hosted(s) && !(hosted(a) && hosted(b)) })) });
    }
  }
  const unplaced = [...trips.filter(t => t.unplaced).map(t => ({ kind: 'ground', id: t.id, date: t.date, text: `${t.mode}: ${t.from} → ${t.to}`, from: t.from, to: t.to })),
    ...stays.filter(s => s.unplaced || (s.lat == null && s.place)).map(s => ({ kind: 'stay', id: s.id, date: s.start, text: `${s.what === 'car' ? 'rental car' : 'stay'}: ${s.place}`, place: s.place }))]
    .filter(x => !no.has(`health|unplaced|${x.kind}|${x.id}`)).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  const straight = trips.filter(t => t.path_source === 'straight' && t.mode !== 'ferry' && !no.has(`health|straight|${t.id}`))
    .map(t => ({ id: t.id, date: t.date, mode: t.mode, from: t.from, to: t.to, distance: t.distance }));
  // an airline's code has a letter in it (S4, 3U, W6): "151" alone is not one
  const flightsBare = flights.filter(f => !/^([A-Z][A-Z0-9]|\d[A-Z])\s?\d/i.test((f.flight_number || '').trim()) && !no.has(`health|flight|${f.id}`))
    .map(f => ({ id: f.id, date: f.date, flight_number: f.flight_number || '', from: f.from, to: f.to, airline: f.airline || '' }));
  // the photo jobs that failed last time: the photo index (imports/photos.py writes how its run went) and writing the
  // places you gave photos into Photos
  const index = readImport(path.join(DATA_DIR, 'photo_index_status.json'), {});
  const photoJobs = [index.ok === false && { key: `health|photos|index|${index.at}`, what: 'Updating the photo index (imports/photos.py)', at: index.at * 1000, error: index.error },
    placesStatus?.ok === false && { key: `health|photos|write|${placesStatus.at}`, what: 'Writing the places you gave photos into Photos', at: placesStatus.at, error: placesStatus.error, again: true }]
    .filter(x => x && !no.has(x.key));
  res.json({ copies: stayCopies().reduce((n, g) => n + g.drop.length, 0), twice, unplaced, straight, flights: flightsBare, clashes: flightClashes(no), photoJobs,
    jobs: jobs.failing().filter(x => !no.has(x.key)),
    bases: bases.list().filter(x => !no.has(x.key)) });
});
// a train, bus or ferry looked up again from its names (its places and track)
app.post('/api/ground/:id/retry', (req, res) => {
  const t = trips.find(x => x.id === Number(req.params.id));
  if (!t) return res.status(404).json({ error: 'no such trip' });
  // ?keep=1: the track only, from the places it has (else the places too, from the names)
  (req.query.keep ? ['path', 'path_source', 'route_v', 'distance', 'ports'] : ['from_lat', 'from_lon', 'to_lat', 'to_lon', 'path', 'path_source', 'route_v', 'unplaced', 'bed_ends', 'distance', 'ports'])
    .forEach(k => delete t[k]);
  saveTrips();
  lookUpTrips();
  res.json(t);
});
app.post('/api/stays/:id/retry', (req, res) => {  // a stay's place looked up again
  const s = stays.find(x => x.id === Number(req.params.id));
  if (!s) return res.status(404).json({ error: 'no such stay' });
  ['lat', 'lon', 'unplaced', 'spot', 'spot_v'].forEach(k => delete s[k]);
  saveStays();
  lookUpTrips();
  res.json(s);
});

app.get('/api/suggestions/albums', (_req, res) => { const list = albums.list(); res.json(albums.ready() ? list : { pending: true }); });
// Payments abroad (your bank's, imports/bank.py) on days when nothing in Cairn puts you in that country: trips that
// may be missing. Per country, the payments a few days apart make one run; a run with no day of yours in that
// country around it (a day either side) is listed, unless you said it was none (an online purchase)
let paidCache = { key: '', list: [] };
// paid online, wherever you were: services, shops, conferences, visas, and tickets and rooms booked ahead (the merchant's
// country is the company's, not where you were)
const ONLINE = /heroku|github|openai|anthropic|google|apple\.com|itunes|amzn|amazon|paypal|ebay|allegro|planszomania|booking\.com|bkg\*|hotel (at|on) booking|edreams|tripsta|travelgenio|agent fee|discovercars|vipcars|gotrentalcars|westendrent|\bacm\b|conferen|cvent|even3|figure eight|e-?visa|visaonline|visaarr|\beta\b|nzeta|k-eta|citizen&imm|travelstack|recreation\.gov|rws online|ryanair|wizz ?air|easyjet|jetstar|spirit\d|turkish airlines|flydubai|vivaaerobus|^american\b|southwes|hawaiian\d/i;
app.get('/api/suggestions/payments', (_req, res) => {
  const tx = readImport(path.join(DATA_DIR, 'transactions.json'), []), no = dismissedSet();
  if (!tx.length) return res.json([]);
  loadTowns();
  if (!towns) return res.json([]);
  const key = [tx.length, flights.length, trips.length, stays.length, no.size, dataVersion].join('|');
  if (paidCache.key !== key) {
    const memo = new Map(), ccAt = at => { const k = at[0].toFixed(2) + ',' + at[1].toFixed(2); if (!memo.has(k)) memo.set(k, cities.townAt(towns, at[0], at[1])?.cc || null); return memo.get(k); };
    const home = new Set(homeAirports().map(c => airports[c]).filter(Boolean).map(a => ccAt([a.lat, a.lon])).filter(Boolean));
    Object.values(homePlaces()).forEach(t => { if (t) home.add(t.cc); });
    const there = new Set();  // 'cc|day' of every day Cairn puts you in a country
    placesAndDays('', '').forEach(p => { const cc = p.at && ccAt(p.at); if (cc) there.add(`${cc}|${p.day}`); });
    const near = (cc, d) => [-1, 0, 1].some(n => there.has(`${cc}|${new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10)}`));
    const runs = [];
    tx.filter(t => t.country && !home.has(t.country) && !livedIn(t.country, t.date) && t.amount < 0 && !ONLINE.test(t.description || '')).sort((a, b) => a.date.localeCompare(b.date)).forEach(t => {
      const r = runs.findLast(x => x.country === t.country);
      if (r && (Date.parse(t.date) - Date.parse(r.last)) / 864e5 <= 3) { r.last = t.date; r.items.push(t); } else runs.push({ country: t.country, first: t.date, last: t.date, items: [t] });
    });
    // (not a run on a trip Cairn has, or within 3 days of one: the bank's country is often wrong, read from a shop's
    // shortened name ("... AUT" for a ticket machine), and a payment can be booked a day or two late)
    const day = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
    const onTrip = d => tripStore.list().some(t => day(t.start, -3) <= d && d <= day(t.end, 3));
    paidCache = { key, list: runs.filter(r => !r.items.some(t => near(r.country, t.date) || onTrip(t.date))).map(r => {
      const amounts = {};
      r.items.forEach(t => { amounts[t.currency] = Math.round(((amounts[t.currency] || 0) - t.amount) * 100) / 100; });
      return { key: `payments|${r.country}|${r.first}`, country: r.country, first: r.first, last: r.last, payments: r.items.length, amounts,
        examples: r.items.slice(0, 3).map(t => t.description) };
    }).filter(r => !no.has(r.key)).reverse() };
  }
  res.json(paidCache.list);
});

// Days Spotify played abroad (imports/spotify.py: the country each play was connected from) when nothing in Cairn
// puts you in that country: trips that may be missing, as for payments. Days with fewer than SPOTIFY_MIN_PLAYS plays
// there are left out (a VPN, a song on someone else's account)
let spotifyCache = { key: '', list: [] };
const SPOTIFY_MIN_PLAYS = 3;
app.get('/api/suggestions/spotify', (_req, res) => {
  const byDay = readImport(SPOTIFY_FILE, { countries: {} }).countries || {}, no = dismissedSet();
  if (!Object.keys(byDay).length) return res.json([]);
  loadTowns();
  if (!towns) return res.json([]);
  const key = [Object.keys(byDay).length, dataVersion, flights.length, trips.length, stays.length, no.size].join('|');
  if (spotifyCache.key !== key) {
    const { home, there } = countryDays();
    const near = (cc, d) => [-1, 0, 1].some(n => there.has(`${cc}|${new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10)}`));
    const runs = [];
    Object.keys(byDay).sort().forEach(d => Object.entries(byDay[d]).forEach(([cc, n]) => {
      if (home.has(cc) || livedIn(cc, d) || n < SPOTIFY_MIN_PLAYS) return;
      const r = runs.findLast(x => x.country === cc);
      if (r && (Date.parse(d) - Date.parse(r.last)) / 864e5 <= 3) { r.last = d; r.days.push(d); r.plays += n; } else runs.push({ country: cc, first: d, last: d, days: [d], plays: n });
    }));
    // (not on a trip Cairn has, or a day either side: a change of planes, a phone on the next country's network)
    const day = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
    const onTrip = d => tripStore.list().some(t => day(t.start, -1) <= d && d <= day(t.end, 1));
    spotifyCache = { key, list: runs.filter(r => !r.days.some(d => near(r.country, d) || onTrip(d)))
      .map(r => ({ key: `spotify|${r.country}|${r.first}`, country: r.country, first: r.first, last: r.last, days: r.days.length, plays: r.plays }))
      .filter(r => !no.has(r.key)).reverse() };
  }
  res.json(spotifyCache.list);
});
// --- Code (code.js): your GitHub commits (imports/github.py) in the towns and countries you wrote them in ---
const GITHUB_FILE = path.join(DATA_DIR, 'github.json');
const code = require('./code').create({
  read: () => readImport(GITHUB_FILE, { commits: [] }), dayTowns: dayTownMap, trips: () => tripStore.list(), flights: () => flights,
  airports: () => airports, home: () => homePlaces().residence || homePlaces().hometown, km: ground.km
});
app.get('/api/code', (_req, res) => res.json(code.summary()));
app.get('/api/code/places', (_req, res) => res.json(code.places()));
// every night, once you have imported your commits: the new ones (the GitHub CLI signed in on this Mac; its cache in
// ~/.cache/cairn-github makes it a fetch of each repository)
setInterval(() => {
  let age = 0;
  try { age = Date.now() - fs.statSync(GITHUB_FILE).mtimeMs; } catch (_) { return; }
  if (new Date().getHours() === 4 && age > 20 * 3600e3) py('github.py', outTo('github.json')).then(m => console.log(`[github] ${m}`), e => console.log(`[github] ${e.message}`));
}, 15 * 60e3);

// --- Apple Wallet (wallet.js): boarding passes, train and bus tickets and tickets to events, read from this Mac ---
const WALLET_DIR = path.join(DATA_DIR, 'wallet');
const walletPasses = require('./wallet');
const wallet = walletPasses.create({ dir: () => config.wallet_dir ?? 'auto', uploads: WALLET_DIR,
  names: () => config.tripmail?.passenger_names || [], log: m => console.log(m) });
// Each pass against what Cairn has: a boarding pass with its flight (the same route, a day either side; one with only
// its day of the year on that day of any year), a train or bus ticket with a trip that day of the same kind or between
// the same towns. Yours that match nothing are the flights and trips that may be missing (the passes of the people you
// travelled with only match); tickets to events go to their days
let walletMemo = { passes: null, version: -1, value: null };
function walletMatched() {
  const passes = wallet.list();
  if (walletMemo.passes === passes && walletMemo.version === dataVersion) return walletMemo.value;
  const byRoute = new Map();
  flights.forEach(f => { const k = `${f.from}|${f.to}`; if (!byRoute.has(k)) byRoute.set(k, []); byRoute.get(k).push(f); });
  const town = n => (n || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s*\(.*?\)/g, '').split(/[\s,/-]+/)[0];
  const onDay = new Map();
  trips.forEach(t => { const d = (t.date || '').slice(0, 10); if (!onDay.has(d)) onDay.set(d, []); onDay.get(d).push(t); });
  // the flight Cairn has a week or less from a pass's day with its number or route: a wrong day there, or a rebooking
  const fn = x => (x || '').replace(/\s+/g, '').toUpperCase();
  const closeFlight = p => {
    const f = flights.filter(x => Math.abs(Date.parse((x.date || '').slice(0, 10)) - Date.parse(p.day)) <= 7 * 864e5
      && ((p.flight_number && fn(x.flight_number) === fn(p.flight_number)) || (x.from === p.from && x.to === p.to)))
      .sort((a, b) => Math.abs(Date.parse(a.date.slice(0, 10)) - Date.parse(p.day)) - Math.abs(Date.parse(b.date.slice(0, 10)) - Date.parse(p.day)))[0];
    return f ? { id: f.id, date: f.date, flight_number: f.flight_number || '', from: f.from, to: f.to } : null;
  };
  const matched = [], missing = new Map(), ground = new Map();
  for (const p of passes) {
    if (p.kind === 'flight') {
      // (the pass's own day, else its printed day of the year: the day it carries can be a day or two off, as when
      // iCloud brought it again)
      const near = x => { const t = Date.parse((x.date || '').slice(0, 10)); return (p.day && Math.abs(t - Date.parse(p.day)) <= 864e5)
        || (p.julian > 0 && (!p.day || p.day.slice(0, 4) === String(new Date(t).getUTCFullYear()))
          && Math.abs(t - walletPasses.dayOfYear(new Date(t).getUTCFullYear(), p.julian)) <= 864e5); };
      const f = (byRoute.get(`${p.from}|${p.to}`) || []).find(near);
      if (f) matched.push({ pass: p, flight: f });
      else if (p.yours) {
        const key = `wallet|flight|${p.day || `day${p.julian}`}|${p.from}|${p.to}`;  // no year on the pass: its day of the year
        if (!missing.has(key)) missing.set(key, { key, day: p.day, julian: p.julian, time: p.date.slice(11, 16), from: p.from, to: p.to,
          from_city: airports[p.from]?.city || p.from, to_city: airports[p.to]?.city || p.to, flight_number: p.flight_number, seat: p.seat, class: p.class, booking: p.booking, org: p.org,
          close: p.day ? closeFlight(p) : null });
      }
    } else if (p.kind !== 'event' && p.yours && p.day) {
      const same = (onDay.get(p.day) || []).some(t => t.mode === p.kind || [t.from, t.to].some(x => [p.from, p.to].some(y => town(x) && town(x) === town(y))));
      const key = `wallet|ground|${p.day}|${town(p.from)}|${town(p.to)}`;
      if (!same && !ground.has(key)) ground.set(key, { key, day: p.day, time: p.date.slice(11, 16), mode: p.kind, from: p.from, to: p.to, org: p.org });
    }
  }
  walletMemo = { passes, version: dataVersion, value: { passes, matched, missing: [...missing.values()], ground: [...ground.values()] } };
  return walletMemo.value;
}
// what your passes add to the flights Cairn has: the seat, the cabin and the booking code where a flight has none
const walletFills = () => walletMatched().matched.filter(m => m.pass.yours).map(({ pass: p, flight: f }) => ({ f,
  changes: Object.fromEntries([['seat', p.seat], ['class', p.class], ['booking', p.booking]].filter(([k, v]) => v && !(f[k] || '').trim())) }))
  .filter(x => Object.keys(x.changes).length);
// the tickets to events of a period: [{ day, time, title, venue, org, at }]
const walletTickets = (from, to) => {
  const seen = new Set();
  return wallet.list().filter(p => p.kind === 'event' && (!from || p.day >= from) && (!to || p.day <= to))
    .filter(p => { const k = `${p.date}|${p.title}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .map(p => ({ day: p.day, time: p.date.slice(11, 16), title: p.title, venue: p.venue, org: p.org, at: p.at })).sort((a, b) => a.day.localeCompare(b.day));
};
app.get('/api/suggestions/wallet', (_req, res) => {
  const m = walletMatched(), no = dismissedSet(), fills = walletFills();
  res.json({ available: wallet.available(), passes: m.passes.length, matched: m.matched.length, flights: m.missing.filter(x => !no.has(x.key)),
    ground: m.ground.filter(x => !no.has(x.key)), fill: { flights: fills.length, seats: fills.filter(x => x.changes.seat).length, bookings: fills.filter(x => x.changes.booking).length } });
});
// the seats, cabins and booking codes of your boarding passes into the flights that have none (never over what is there)
app.post('/api/wallet/fill', (_req, res) => {
  const fills = walletFills();
  if (fills.length) {
    fs.mkdirSync(path.join(DATA_DIR, 'backups'), { recursive: true });
    fs.copyFileSync(FLIGHTS_FILE, path.join(DATA_DIR, 'backups', `flights.before-wallet.${new Date().toISOString().replace(/[:.]/g, '-')}.json`));
    fills.forEach(({ f, changes }) => Object.assign(f, changes));
    saveFlights();
  }
  res.json({ flights: fills.length });
});
app.get('/api/wallet/tickets', (req, res) => res.json(walletTickets(req.query.from || '', req.query.to || '')));

// Your home countries, and every 'cc|day' Cairn puts you in a country (from every place of every day)
function countryDays() {
  const memo = new Map(), ccAt = at => { const k = at[0].toFixed(2) + ',' + at[1].toFixed(2); if (!memo.has(k)) memo.set(k, cities.townAt(towns, at[0], at[1])?.cc || null); return memo.get(k); };
  const home = new Set(homeAirports().map(c => airports[c]).filter(Boolean).map(a => ccAt([a.lat, a.lon])).filter(Boolean));
  Object.values(homePlaces()).forEach(t => { if (t) home.add(t.cc); });
  const there = new Set();
  placesAndDays('', '').forEach(p => { const cc = p.at && ccAt(p.at); if (cc) there.add(`${cc}|${p.day}`); });
  return { home, there };
}

// Days per country per year (a day in two countries counts in both), and the Schengen area's 90 days in any 180: the
// days in its countries other than your home countries (where you live, which do not count), today and at the most
// in the days booked ahead
const SCHENGEN = new Set('AT BE BG CH CZ DE DK EE ES FI FR GR HR HU IS IT LI LT LU LV MT NL NO PL PT RO SE SI SK'.split(' '));
const SCHENGEN_DAYS = 90, SCHENGEN_WINDOW = 180;
let yearsCache = { key: '', value: null };
app.get('/api/countries/years', (_req, res) => {
  loadTowns();
  if (!towns) return res.json({ years: [], rows: [], abroad: {}, schengen: null });
  const today = new Date().toISOString().slice(0, 10);
  const key = [dataVersion, flights.length, trips.length, stays.length, activities.list().length, today].join('|');
  if (yearsCache.key !== key) yearsCache = { key, value: countryYears(today) };
  res.json(yearsCache.value);
});
function countryYears(today) {
  const { home, there } = countryDays();
  const per = new Map(), abroad = {}, years = new Set(), out = new Map();  // out: day -> countries abroad
  there.forEach(k => {
    const [cc, d] = k.split('|');
    if (d > today) return;
    const y = d.slice(0, 4);
    years.add(y);
    if (!per.has(cc)) per.set(cc, {});
    per.get(cc)[y] = (per.get(cc)[y] || 0) + 1;
    if (!home.has(cc)) { if (!out.has(d)) out.set(d, new Set()); out.get(d).add(cc); }
  });
  out.forEach((_, d) => { abroad[d.slice(0, 4)] = (abroad[d.slice(0, 4)] || 0) + 1; });
  const rows = [...per].map(([cc, byYear]) => ({ cc, home: home.has(cc), total: Object.values(byYear).reduce((a, b) => a + b, 0), byYear }))
    .sort((a, b) => b.total - a.total);
  // the Schengen days of each day, booked days ahead included
  const inSchengen = new Set();
  there.forEach(k => { const [cc, d] = k.split('|'); if (SCHENGEN.has(cc) && !home.has(cc)) inSchengen.add(d); });
  const day = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
  const used = d => { let n = 0; for (let i = 0; i < SCHENGEN_WINDOW; i++) if (inSchengen.has(day(d, -i))) n++; return n; };
  const ahead = [...inSchengen].filter(d => d > today).sort();
  let peak = { day: today, days: used(today) };
  ahead.forEach(d => { const n = used(d); if (n > peak.days) peak = { day: d, days: n }; });
  const schengen = { today: used(today), limit: SCHENGEN_DAYS, window: SCHENGEN_WINDOW, peak, home: [...home].filter(c => SCHENGEN.has(c)),
    since: day(today, 1 - SCHENGEN_WINDOW), booked: ahead.length };
  return { years: [...years].sort(), rows, abroad, schengen };
}

// whether you lived in that country then (data/home.json's lived: the places you lived before)
const livedIn = (cc, day) => tripStore.homeOn(day).cc.has(cc);

// Gaps (To check): trips abroad with no flight, train, bus or ferry around their first or last day (how did you get
// there or back?), and long runs of days nothing in Cairn has a place for. Each can be dismissed
let gapsCache = { key: '', value: null };
app.get('/api/suggestions/gaps', (_req, res) => {
  loadTowns();
  const no = dismissedSet(), today = new Date().toISOString().slice(0, 10);
  const key = [dataVersion, flights.length, trips.length, stays.length, no.size, today].join('|');
  if (gapsCache.key !== key) {
    const day = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
    const moved = new Set();  // every day with a flight, train, bus or ferry, and the days around it (a trip's first
    // and last days are those something shows you away: the way there can be a few days before, back a few days after)
    [...flights, ...trips].forEach(t => { const d = (t.date || '').slice(0, 10); if (d && t.approx !== 'year' && t.approx !== 'month') [-3, -2, -1, 0, 1, 2, 3].forEach(n => moved.add(day(d, n))); });
    // a ride, run or walk that day (a trip on your own power), or a rental car picked up or brought back
    activities.list().filter(x => !x.trainer && (x.distance || 0) >= 20).forEach(x => moved.add((x.date || '').slice(0, 10)));
    stays.filter(x => x.what === 'car').forEach(x => [x.start, x.end].forEach(d => d && [-1, 0, 1].forEach(n => moved.add(day(d.slice(0, 10), n)))));
    const home = new Set(Object.values(homePlaces()).filter(Boolean).map(t => t.cc));
    homeAirports().map(c => airports[c]).filter(Boolean).forEach(a => { const t = towns && cities.townAt(towns, a.lat, a.lon); if (t) home.add(t.cc); });
    const unreached = tripStore.list().filter(t => t.end < today && t.countries.some(c => !home.has(c.cc) && !tripStore.homeOn(t.start).cc.has(c.cc)))
      .map(t => ({ key: `gap-trip|${t.id}`, id: t.id, name: t.name, start: t.start, end: t.end, days: t.days, there: moved.has(t.start), back: moved.has(t.end) }))
      .filter(t => (!t.there || !t.back) && !no.has(t.key));
    const days = [...new Set(placesAndDays('', '').map(p => p.day).filter(d => d && d <= today))].sort(), quiet = [];
    for (let i = 1; i < days.length; i++) {
      const n = Math.round((Date.parse(days[i]) - Date.parse(days[i - 1])) / 864e5) - 1;
      if (n >= GAP_DAYS) quiet.push({ key: `gap-days|${day(days[i - 1], 1)}`, first: day(days[i - 1], 1), last: day(days[i], -1), days: n });
    }
    // (not a stretch wholly in a time you lived somewhere before: days with nothing to show there were days at home)
    const lived = readImport(HOME_FILE, {}).lived || [], atHome = g => lived.some(l => l.from <= g.first && g.last < (l.to || '9999'));
    gapsCache = { key, value: { unreached: unreached.sort((a, b) => b.start.localeCompare(a.start)), quiet: quiet.filter(g => !no.has(g.key) && !atHome(g)).reverse() } };
  }
  res.json(gapsCache.value);
});
const GAP_DAYS = 30;

// The albums with photos that have no place of their own, where they are put, and your choices (albums.js)
app.get('/api/albums', (_req, res) => res.json(albums.ready() ? albums.albums() : { pending: true }));
app.get('/api/albums/photos', (req, res) => {  // ?album=: its photos with no place of their own
  const list = albums.albumPhotos(String(req.query.album || ''));
  return list ? res.json(list) : res.status(404).json({ error: 'no such album' });
});
app.get('/api/albums/thumb', async (req, res) => {  // ?album=&file=: only a photo that album has
  const file = albums.albumFile(String(req.query.album || ''), String(req.query.file || ''));
  const made = file && await photoIndex.thumbOfFile(file);
  if (!made) return res.status(404).end();
  res.set('Cache-Control', 'max-age=86400').type(made.type).sendFile(made.file);
});
// a place as the browser sends it ({ name, lat, lon }), false (not a place) or null (back to what the name gives)
const placeOfBody = p => (p === false || p === null ? p
  : p && Number.isFinite(+p.lat) && Number.isFinite(+p.lon) ? { at: [+p.lat, +p.lon], name: String(p.name || '').slice(0, 120) } : undefined);
app.put('/api/albums/place', (req, res) => {  // { album, place }
  const place = placeOfBody(req.body?.place), album = String(req.body?.album || '');
  if (place === undefined || !albums.albumPhotos(album)) return res.status(400).json({ error: 'album and place (or false, or null) needed' });
  albums.chooseAlbum(album, place);
  res.json({ ok: true });
});
app.put('/api/albums/photos', (req, res) => {  // { album, files, place }: place false is not allowed here
  const place = placeOfBody(req.body?.place), album = String(req.body?.album || ''), have = albums.albumPhotos(album);
  const files = (req.body?.files || []).map(String).filter(f => have?.some(x => x.file === f));
  if (place === undefined || place === false || !files.length) return res.status(400).json({ error: 'album, files and place (or null) needed' });
  albums.choosePhotos(album, files, place);
  res.json({ ok: true, files: files.length });
});
app.get('/api/suggestions/albums/cover', async (req, res) => {  // ?key=album|<name>: only an album's own cover
  const file = albums.cover(String(req.query.key || ''));
  const made = file && await photoIndex.thumbOfFile(file);
  if (!made) return res.status(404).end();
  res.set('Cache-Control', 'max-age=86400').type(made.type).sendFile(made.file);
});
app.post('/api/suggestions/dismiss', (req, res) => {  // { key } or { keys: [..] } (a whole list set aside at once)
  const keys = Array.isArray(req.body?.keys) ? req.body.keys.map(String).filter(Boolean) : req.body?.key ? [String(req.body.key)] : [];
  if (!keys.length) return res.status(400).json({ error: 'key is required' });
  keys.forEach(k => suggestions.dismiss(k));
  res.json({ ok: true, dismissed: keys.length });
});

app.get('/api/curiosities', (_req, res) => res.json(curiosities.get() || { pending: true }));
app.get('/api/trips/:id', (req, res) => {
  const t = tripStore.get(req.params.id);
  return t ? res.json({ ...t, music: music.top({ from: t.start, to: t.end }), spending: spending.forTrip(t.start, t.end), owed: spending.owed(t.start, t.end), books: booksRead(t.start, t.end), tickets: walletTickets(t.start, t.end), code: code.between(t.start, t.end) })
    : res.status(404).json({ error: 'no such trip' });
});

// A trip as KML, GPX or a page to share (tripexport.js), downloaded as a file
const tripExport = require('./tripexport');
app.get('/api/trips/:id/export/:format(kml|gpx|html)', (req, res) => {
  const t = tripStore.get(req.params.id);
  if (!t) return res.status(404).json({ error: 'no such trip' });
  const sh = tripExport.shapes(t, { groundTrips: trips, activities: activities.list(), airports });
  const f = req.params.format, base = `${t.start} ${t.name}`.normalize('NFKD').replace(/[^\w -]+/g, '').trim().replace(/\s+/g, '-').slice(0, 80) || t.start;
  const [body, type] = f === 'kml' ? [tripExport.kml(t, sh), 'application/vnd.google-earth.kml+xml'] : f === 'gpx' ? [tripExport.gpx(t, sh), 'application/gpx+xml']
    : [tripExport.sharePage(t, sh), 'text/html; charset=utf-8'];
  res.set({ 'Content-Type': type, 'Content-Disposition': `attachment; filename="${base}.${f}"` }).send(body);
});

app.get('/api/cities', (req, res) => {
  loadTowns();
  if (!towns) return res.json([]);
  res.json(cities.rank(towns, placesBeen(req.query.from || '', req.query.to || '')));
});

// Your places: the town you grew up in, the one you live in and the one you work in (data/home.json), each a GeoNames
// town { id, name, cc, lat, lon } or null; set in the settings, marked apart on the map
const HOME_FILE = path.join(DATA_DIR, 'home.json');
const HOME_ROLES = ['hometown', 'residence', 'work'];
// whether the trains between them count as 🔁 commutes in the distances and on the map (the settings; yes unless
// turned off)
function commutesCounted() {
  return readImport(HOME_FILE, {}).commutes !== false;
}

function homePlaces() {
  const h = readImport(HOME_FILE, {});
  return Object.fromEntries(HOME_ROLES.map(r => [r, h[r] || null]));
}

// What the map needs: the airports trips start from and return to (config), and your places
app.get('/api/settings', (_req, res) => {
  res.json({ home_airports: homeAirports(), home: homePlaces(), commutes: commutesCounted(), onthisday_discord: readImport(HOME_FILE, {}).onthisday_discord === true });
});

// Towns by name, for picking your places: ?q=Chern
app.get('/api/towns', (req, res) => {
  loadTowns();
  if (!towns) return res.json([]);
  res.json(cities.search(towns, String(req.query.q || '')).map(t => ({ id: t.id, name: t.name, cc: t.cc, lat: t.lat, lon: t.lon, pop: t.pop })));
});

// { hometown, residence, work }: each a town id, or null to clear it; a role left out stays as it was; commutes: false
// leaves the commutes out; onthisday_discord: true sends On this day to the alerts channel every morning
app.put('/api/home', (req, res) => {
  loadTowns();
  if (!towns) return res.status(503).json({ error: 'no town list (data/cities1000.txt)' });
  const home = homePlaces(), counted = 'commutes' in (req.body || {}) ? req.body.commutes !== false : commutesCounted();
  const daily = 'onthisday_discord' in (req.body || {}) ? req.body.onthisday_discord === true : readImport(HOME_FILE, {}).onthisday_discord === true;
  for (const r of HOME_ROLES) {
    if (!(r in (req.body || {}))) continue;
    const id = req.body[r];
    if (id === null || id === '') { home[r] = null; continue; }
    const t = cities.byId(towns, Number(id));
    if (!t) return res.status(400).json({ error: `no town ${id}` });
    home[r] = { id: t.id, name: t.name, cc: t.cc, lat: t.lat, lon: t.lon };
  }
  const lived = readImport(HOME_FILE, {}).lived;  // where you lived before (edited in the file): kept
  fs.writeFileSync(HOME_FILE, JSON.stringify({ ...home, ...(!counted && { commutes: false }), ...(daily && { onthisday_discord: true }), ...(lived && { lived }) }, null, 1));
  res.json(home);
});

// --- TripIt iCal import ---

function parseTripItIcal(text) {
  const segments = [];
  const unfolded = text.replace(/\r?\n[ \t]/g, ''); // unfold continuation lines
  const blocks = unfolded.split(/BEGIN:VEVENT/);
  for (const block of blocks.slice(1)) {
    const field = key => {
      const m = block.match(new RegExp(`^${key}(?:;[^:]*)?:(.+)$`, 'm'));
      return m ? m[1].trim() : '';
    };
    const summary = field('SUMMARY');
    const dtstart = field('DTSTART');
    const dtend   = field('DTEND');

    // Extract IATA codes: "... (AMS) to ... (LHR)"
    const iata = summary.match(/\(([A-Z]{3})\)\s+to\s+[^(]+\(([A-Z]{3})\)/);
    if (!iata) continue;
    const [, from, to] = iata;

    const dateM = dtstart.match(/^(\d{4})(\d{2})(\d{2})/);
    if (!dateM) continue;
    const date = `${dateM[1]}-${dateM[2]}-${dateM[3]}`;

    const fnM = summary.match(/^([A-Z]{2,3})\s*(\d{1,4})\b/);
    const flight_number = fnM ? `${fnM[1]}${fnM[2]}` : '';

    let duration = '';
    const s = dtstart.match(/T(\d{2})(\d{2})(\d{2})/);
    const e = dtend.match(/(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/);
    const d = dtstart.match(/(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/);
    if (d && e) {
      const dep = new Date(`${d[1]}-${d[2]}-${d[3]}T${d[4]}:${d[5]}:${d[6]}Z`);
      const arr = new Date(`${e[1]}-${e[2]}-${e[3]}T${e[4]}:${e[5]}:${e[6]}Z`);
      const m = Math.round((arr - dep) / 60000);
      if (m > 0) duration = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    }

    segments.push({ date, from, to, flight_number, duration });
  }
  return segments;
}

app.post('/api/tripit/import-ical', async (req, res) => {  // { url }: your TripIt calendar feed
  const url = String(req.body?.url || '');
  let u = null;
  try { u = new URL(url); } catch (_) { /* not a URL */ }
  if (!u || u.protocol !== 'https:' || !(u.hostname === 'tripit.com' || u.hostname.endsWith('.tripit.com'))) {
    return res.status(400).json({ error: 'Provide a valid tripit.com iCal URL' });
  }
  let ical;
  try { ical = await httpsGet(url); } catch (e) { return res.status(502).json({ error: `Fetch failed: ${e.message}` }); }

  const segments = parseTripItIcal(ical);
  let imported = 0;
  for (const { date, from, to, flight_number, duration } of segments) {
    if (!from || !to || !date) continue;
    if (flights.some(f => f.date === date && f.from === from && f.to === to && f.flight_number === flight_number)) continue;
    const distance = (airports[from] && airports[to]) ? haversine(airports[from].lat, airports[from].lon, airports[to].lat, airports[to].lon) : 0;
    flights.push({ id: nextId(), date, from, to, flight_number, airline: '', distance, duration, seat: '', seat_type: '', class: '', plane: '', reason: '', registration: '', trip: '', note: '' });
    imported++;
  }
  if (imported > 0) {
    flights.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    saveFlights();
  }
  res.json({ imported, total: segments.length });
});

// --- TripIt OAuth 1.0a (optional — requires tripit_client_key + tripit_client_secret in secret) ---

const pendingTokens = new Map();

function oauthSign(method, url, params, cs, ts = '') {
  const base = Object.keys(params).sort().map(k => `${encodeURIComponent(k)}=${encodeURIComponent(params[k])}`).join('&');
  const sigBase = `${method.toUpperCase()}&${encodeURIComponent(url)}&${encodeURIComponent(base)}`;
  return createHmac('sha1', `${encodeURIComponent(cs)}&${encodeURIComponent(ts)}`).update(sigBase).digest('base64');
}

function oauthHeader(method, url, extra, ck, cs, tk = '', ts = '') {
  const p = { oauth_consumer_key: ck, oauth_nonce: randomBytes(16).toString('hex'), oauth_signature_method: 'HMAC-SHA1', oauth_timestamp: String(Math.floor(Date.now() / 1000)), oauth_version: '1.0', ...extra };
  if (tk) p.oauth_token = tk;
  p.oauth_signature = oauthSign(method, url, p, cs, ts);
  return 'OAuth ' + Object.keys(p).map(k => `${encodeURIComponent(k)}="${encodeURIComponent(p[k])}"`).join(', ');
}

function httpsPost(url, authHeader) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({ hostname: u.hostname, path: u.pathname, method: 'POST', headers: { Authorization: authHeader, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': 0 } }, res => {
      let data = ''; res.on('data', c => data += c); res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject); req.end();
  });
}

app.get('/api/tripit/oauth-configured', (_req, res) => {
  res.json({ configured: !!(secret.tripit_client_key && secret.tripit_client_secret) });
});

app.get('/auth/tripit', async (_req, res) => {
  const ck = secret.tripit_client_key, cs = secret.tripit_client_secret;
  if (!ck || !cs) return res.status(503).send('TripIt OAuth not configured.');
  const cbUrl = `http://localhost:${config.port}/auth/tripit/callback`;
  const reqUrl = 'https://api.tripit.com/oauth/request_token';
  try {
    const { status, body } = await httpsPost(reqUrl, oauthHeader('POST', reqUrl, { oauth_callback: cbUrl }, ck, cs));
    if (status !== 200) return res.status(502).send(`TripIt error (${status}): ${body}`);
    const p = Object.fromEntries(new URLSearchParams(body));
    pendingTokens.set(p.oauth_token, p.oauth_token_secret);
    res.redirect(`https://www.tripit.com/oauth/authorize?oauth_token=${p.oauth_token}`);
  } catch (e) { res.status(500).send(`OAuth error: ${e.message}`); }
});

app.get('/auth/tripit/callback', async (req, res) => {
  const { oauth_token, oauth_verifier } = req.query;
  const reqSecret = pendingTokens.get(oauth_token);
  pendingTokens.delete(oauth_token);
  if (!reqSecret) return res.status(400).send('OAuth session expired — please try again.');
  const ck = secret.tripit_client_key, cs = secret.tripit_client_secret;
  const accUrl = 'https://api.tripit.com/oauth/access_token';
  try {
    const { status, body } = await httpsPost(accUrl, oauthHeader('POST', accUrl, { oauth_verifier }, ck, cs, oauth_token, reqSecret));
    if (status !== 200) return res.status(502).send(`TripIt token error (${status}): ${body}`);
    const acc = Object.fromEntries(new URLSearchParams(body));

    const apiUrl  = 'https://api.tripit.com/v1/list/object/type/air/format/json';
    const apiAuth = oauthHeader('GET', apiUrl, {}, ck, cs, acc.oauth_token, acc.oauth_token_secret);
    const apiData = await httpsGet(apiUrl + '?format=json', apiAuth);
    // httpsGet doesn't support headers; fetch via https.request
    const apiResult = await new Promise((resolve, reject) => {
      https.get({ hostname: 'api.tripit.com', path: '/v1/list/object/type/air/format/json', headers: { Authorization: apiAuth } }, r => {
        let d = ''; r.on('data', c => d += c); r.on('end', () => resolve({ status: r.statusCode, body: d }));
      }).on('error', reject);
    });
    if (apiResult.status !== 200) return res.status(502).send(`TripIt API error (${apiResult.status}): ${apiResult.body}`);

    const toArr = v => !v ? [] : Array.isArray(v) ? v : [v];
    const CLASS_MAP = { Economy: 'Y', PremiumEconomy: 'W', Business: 'C', BusinessClass: 'C', First: 'F', FirstClass: 'F' };
    const SEAT_MAP  = { Window: 'window', Aisle: 'aisle', Middle: 'middle' };
    const data = JSON.parse(apiResult.body);
    let imported = 0;
    for (const airObj of toArr(data.AirObject)) {
      for (const seg of toArr(airObj.AirSegment)) {
        const startDate = seg.StartDateTime?.date || seg.start_date || '';
        const startTime = seg.StartDateTime?.time || seg.start_time || '';
        const endDate   = seg.EndDateTime?.date   || seg.end_date   || '';
        const endTime   = seg.EndDateTime?.time   || seg.end_time   || '';
        const from = (seg.start_airport_code || '').toUpperCase();
        const to   = (seg.end_airport_code   || '').toUpperCase();
        const fn   = `${seg.marketing_airline_code || ''}${seg.marketing_flight_number || ''}`.trim();
        if (!from || !to || !startDate) continue;
        if (flights.some(f => f.date === startDate && f.from === from && f.to === to && f.flight_number === fn)) continue;
        let duration = '';
        try {
          const dep = new Date(`${startDate}T${startTime || '00:00'}:00`), arr = new Date(`${endDate}T${endTime || '00:00'}:00`);
          const m = Math.round((arr - dep) / 60000);
          if (m > 0) duration = `${String(Math.floor(m/60)).padStart(2,'0')}:${String(m%60).padStart(2,'0')}`;
        } catch (_) {}
        const distance = (airports[from] && airports[to]) ? haversine(airports[from].lat, airports[from].lon, airports[to].lat, airports[to].lon) : 0;
        const seat = toArr(seg.Seats?.Seat)[0];
        flights.push({ id: nextId(), date: startDate, from, to, flight_number: fn, airline: seg.marketing_airline || '', distance, duration, seat: seat?.seat_assignment || '', seat_type: SEAT_MAP[seat?.seat_section] || '', class: CLASS_MAP[seg.service_class] || '', plane: seg.aircraft_display_name || '', reason: '', registration: '', trip: '', note: '' });
        imported++;
      }
    }
    if (imported > 0) { flights.sort((a, b) => (b.date || '').localeCompare(a.date || '')); saveFlights(); }
    res.redirect(`/?tripit=ok&imported=${imported}`);
  } catch (e) { res.status(500).send(`Import error: ${e.message}`); }
});

// --- Start ---

// The server's own code changed (an edit, a git pull): it stops, and the LaunchAgent (KeepAlive) starts it again on
// the new code, so the code running is never older than the code on disk. 10 s after the last change, and only if
// every changed file parses (a half-saved file waits for the next change); process.exit runs between two
// statements, never in the middle of a data file being written. The pages in public/ need no restart.
function restartOnCodeChange() {
  if (process.env.CAIRN_NO_RESTART) return;
  const changed = new Set();
  let timer = null;
  try {
    fs.watch(__dirname, (ev, name) => {
      if (!name || !/^[\w-]+\.js$/.test(name)) return;
      changed.add(name);
      clearTimeout(timer);
      timer = setTimeout(() => {
        const files = [...changed].filter(f => fs.existsSync(path.join(__dirname, f)));
        changed.clear();
        const bad = files.filter(f => require('child_process').spawnSync(process.execPath, ['--check', path.join(__dirname, f)]).status !== 0);
        if (bad.length) return console.warn(`[restart] not restarting: ${bad.join(', ')} does not parse`);
        if (!files.length) return;
        console.log(`[restart] ${files.join(', ')} changed: restarting on the new code`);
        process.exit(0);
      }, 10e3);
    });
  } catch (e) { console.warn('[restart] cannot watch the code:', e.message); }
}

// an airport's town as GeoNames spells it, where airports.dat runs it together or capitalises it otherwise ("Phuquoc"
// is Phu Quoc, "Cluj-napoca" Cluj-Napoca): the airports of your flights, once the towns are read
function spellAirports(codes) {
  if (!loadTowns()) return;
  for (const iata of codes) {
    const a = airports[iata], name = a && a.city && cities.spelling(towns, a.city, a.lat, a.lon);
    if (name && name !== a.city) a.city = name;
  }
}

init().then(() => {
  spellAirports(new Set(flights.flatMap(f => [f.from, f.to])));
  // on the network only behind a password: without one, this computer only
  if (!login.on && !['127.0.0.1', '::1', 'localhost'].includes(config.host || '127.0.0.1')) {
    console.warn(`[warn] config.host ${config.host} but no "password" in secret: listening on 127.0.0.1 only`);
    config.host = '127.0.0.1';
  }
  const server = app.listen(config.port, config.host, () => {
    console.log(`Cairn running at http://${config.host}:${config.port}`);
    lookUpTrips();
    setInterval(lookUpTrips, 3600e3).unref();  // retries what a service that was down left over
    // the slow lists worked out now, not while the first page waits for them
    setTimeout(() => { try { activities.payload(); climbs.list(); tripStore.list(); sites.list(); } catch (e) { console.warn('[warm-up]', e.message); } }, 500);
    setTimeout(() => weather.fill(), 60e3);
    setTimeout(() => curiosities.get(), 90e3);
    setTimeout(() => albums.list(), 100e3);  // the albums read and their places looked up before anyone asks
    setTimeout(() => { tripStore.list(); yearReview.byYear(); }, 20e3);  // trips and the years side by side, worked out before anyone asks
    // the photos' thumbnails made ahead, in quiet moments (a page of them then opens at once); again every 6 hours for new ones
    setTimeout(() => photoIndex.warm(m => console.log(m)), 5 * 60e3);
    setInterval(() => photoIndex.warm(m => console.log(m)), 6 * 3600e3).unref();
    setInterval(() => prep.morning().catch(e => console.warn('[prep]', e.message)), 10 * 60e3).unref();  // once a day, after 07:30
    setInterval(() => jobs.alert(dismissedSet()).catch(e => console.warn('[jobs]', e.message)), 10 * 60e3).unref();  // a job failing for a day
    setInterval(() => onThisDay.morning().catch(e => console.warn('[onthisday]', e.message)), 10 * 60e3).unref();  // after 08:00, when turned on
    setTimeout(() => music.sync(), 120e3);
    // what there is to see around the coming stays, for the Today page's suggested days
    const sightsAhead = () => prep.coming({ withForecast: false }).then(lookAround).catch(e => console.warn('[sights]', e.message));
    setTimeout(sightsAhead, 150e3);
    setInterval(sightsAhead, 3600e3).unref();  // hourly: a pass that stopped while Overpass was down goes on
    setInterval(() => music.sync(), 6 * 3600e3).unref();
    setInterval(() => weather.fill(), 6 * 3600e3).unref();  // new rides, once the weather history has them
    if (strava.connected()) strava.sync();
    setInterval(() => { if (strava.connected()) strava.sync(); }, 3600e3).unref();
    restartOnCodeChange();
  });
  server.on('error', e => {
    if (e.code === 'EADDRINUSE') {
      console.error(`[error] Port ${config.port} is already in use. Stop the other process or change port in config.`);
    } else {
      console.error('[error]', e.message);
    }
    process.exit(1);
  });
}).catch(e => {
  console.error('[fatal]', e);
  process.exit(1);
});
