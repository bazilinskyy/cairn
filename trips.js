'use strict';
// Trips: the runs of days you were away, from everything Cairn knows (flights, trains, buses and ferries, stays,
// activities, photos, Timeline). A day is away when something puts you outside your home countries (those of your
// home airports; before, those of where you lived then: lived) or you slept in a stay; days in a row make a trip when it has a night in a stay, a flight or a
// train, bus or ferry, or lasts three days or more (a ride over the border and back is not a trip). Each trip gets
// its day-by-day story and its moves, as Polarsteps draws them: where you were from photo to photo, activity to
// activity and stay to stay, when no flight, ground trip or activity of your own already shows how you got there.
// Moves of 10 km or more go along the roads (OSRM's car route, looked up in the background, kept in
// data/drives.json); with a rental car (or scooter) on that day they count as drives (rides).

const fs = require('fs');
const ground = require('./ground');
const { awayNights } = require('./stats');

const OSRM = 'https://router.project-osrm.org/route/v1/driving/';
const WORK = /conferen|congress|symposi|workshop|summit|seminar|colloqui|summer school|winter school|meeting|kick-?off|defen[cs]e|viva|keynote|invited talk|panel|committee|review|project|hackathon|expo\b|trade fair|training|course\b|lecture|visit to|site visit|retreat|plenary/i;
const LIVED_KM = 25;  // a stay this close to where you lived then is at home
const MIN_DAYS = 3, MAX_REST_DAYS = 2, MAX_FLOWN_DAYS = 90, ABROAD_GAP_DAYS = 31, ABROAD_KM = 800, MOVE_KM = 1, ROAD_KM = 10, HOP_KM = 2, CAR_HOP_KM = 5, WALK_KMH = 7, PICKUP_KM = 30, AT_CAR_KM = 5, ROAD_MAX_KM = 900, CAR_KMH = 140, FERRY_KM = 20, ROAD_V = 2;
const regionName = (() => {
  try { const n = new Intl.DisplayNames(['en'], { type: 'region' }); return cc => { try { return n.of(cc); } catch (_) { return cc; } }; } catch (_) { return cc => cc; }
})();
const dayNames = new Map();  // day number since 1970 -> 'YYYY-MM-DD' (made once: tens of thousands of photos share a few thousand days)
const dayOf = t => {
  const n = Math.floor(t / 86400);
  let d = dayNames.get(n);
  if (!d) dayNames.set(n, d = new Date(n * 864e5).toISOString().slice(0, 10));
  return d;
};
const addDays = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
// local clock time ("2026-10-24 15:53") at a longitude as unix seconds: the zone guessed from the longitude (without
// the town list; with it, cities.localUnix reads the zone of the town nearby)
const localToUnix = (s, lon) => {
  const m = /^(\d{4}-\d\d-\d\d)[ T]?(\d\d:\d\d)?/.exec(s || '');
  return m ? Date.parse(`${m[1]}T${m[2] || '12:00'}:00Z`) / 1000 - Math.round((lon || 0) / 15) * 3600 : null;
};

// sources: getters for the server's lists; towns() the town grid (cities.js), or null without the town list
// wellness: () => { day: { rhr, sleep, score, ... } } (Garmin); weather: () => { activity id: the ride's weather }
// calendar: () => [{ start, end, title, location }] (imports/calendar_events.py): what a trip was for (workOf)
// lived: () => [{ name, cc, from, to, airports }] (data/home.json): where you lived before (from that day until the day
// before to): on those days that country is home, and those airports are the ones trips start from and end at
function create({ towns, cities, days, flights, airports, groundTrips, stays, activities, photos, homeAirports, file,
  wellness = () => ({}), weather = () => ({}), calendar = () => [], lived = () => [], log = console.log }) {
  let memo = { key: null, list: [] };
  let drives = null;
  const loadDrives = () => {
    if (!drives) { try { drives = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { drives = {}; } }
    return drives;
  };

  function homeCountries(grid) {
    const ap = airports();
    return new Set(homeAirports().map(c => ap[c] && cities.townAt(grid, ap[c].lat, ap[c].lon)?.cc).filter(Boolean));
  }
  // where you lived on a day: { cc: home countries, ap: home airports } (the place you lived then, else home now)
  function homesBy(grid) {
    const now = { cc: homeCountries(grid), ap: new Set(homeAirports()) };
    const then = (lived() || []).filter(l => l && l.from && l.cc).sort((a, b) => a.from.localeCompare(b.from))
      .map(l => ({ from: l.from, to: l.to || '9999', cc: new Set([l.cc]), ap: new Set(l.airports || []), at: l.lat != null ? [l.lat, l.lon] : null }));
    // the day you moved: both homes (you left one and reached the other)
    const both = (a, b) => ({ cc: new Set([...a.cc, ...b.cc]), ap: new Set([...a.ap, ...b.ap]), at: b.at });
    const memo = new Map();
    return day => {
      const d = (day || '').slice(0, 10);
      if (!memo.has(d)) {
        const i = then.findIndex(l => l.from <= d && d < l.to), h = i < 0 ? now : then[i];
        const before = i > 0 ? then[i - 1] : i < 0 && then.length && then[then.length - 1].to === d ? then[then.length - 1] : null;
        memo.set(d, before && before.to === d ? both(before, h) : h);
      }
      return memo.get(d);
    };
  }
  const homeOn = day => homesBy(towns())(day);

  function list() {
    const grid = towns();
    if (!grid) return [];
    const fl = flights(), gt = groundTrips(), st = stays(), acts = activities(), ph = photos();
    // (a stay's or a trip's dates changed, as well as how many there are)
    const sig = list => { let h = 0; for (const x of list) for (const v of [x.start, x.end, x.date, x.lat]) { const t = String(v ?? ''); for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) | 0; } return h; };
    const key = [fl.length, gt.length, st.length, acts.length, ph.length, acts[0]?.id, st[st.length - 1]?.id, (calendar() || []).length, sig(st), sig(gt), sig(fl), JSON.stringify(lived() || []), new Date().toISOString().slice(0, 10)].join('|');  // the day too: coming flights' gaps (below)
    if (memo.key === key) return memo.list;
    const homeAt = homesBy(grid), ap = airports();
    const cache = new Map(), townOf = (at, city) => {
      const k = at[0].toFixed(2) + ',' + at[1].toFixed(2) + (city ? '|' + city : '');
      if (!cache.has(k)) cache.set(k, (city && cities.townNamed(grid, city, at[0], at[1])) || cities.townAt(grid, at[0], at[1]));
      return cache.get(k);
    };
    const away = new Map();  // day -> { cc -> points }
    const mark = (d, cc) => { if (!away.has(d)) away.set(d, new Map()); if (cc) away.get(d).set(cc, (away.get(d).get(cc) || 0) + 1); };
    const pts = days('', ''), atHome = new Set();  // days something puts you in a home country
    for (const p of pts) {
      const t = p.at && townOf(p.at, p.city);
      if (t && !homeAt(p.day).cc.has(t.cc)) mark(p.day, t.cc); else if (t) atHome.add(p.day);
    }
    for (const p of ph) if (p[2] != null) { const d = dayOf(p[1]), t = townOf([p[2], p[3]]); if (t && !homeAt(d).cc.has(t.cc)) mark(d, t.cc); else if (t) atHome.add(d); }
    const nights = new Set();
    for (const s of st) {
      if (s.what === 'car' || !s.start) continue;
      for (let d = s.start, n = 0; d < (s.end || s.start) && n < 120; d = addDays(d, 1), n++) {
        const lived = homeAt(d).at;  // a room in the town you lived in then: home, not a night away
        if (lived && s.lat != null && ground.km(lived, [s.lat, s.lon]) < LIVED_KM) continue;
        nights.add(d); mark(d); mark(addDays(d, 1));
      }
    }
    const travel = new Set([...fl.map(f => (f.date || '').slice(0, 10)), ...gt.filter(t => !t.approx).map(t => (t.date || '').slice(0, 10))]);
    // flights from a home airport until landing at one again: all those days are away
    const homeAp = { has: (code, day) => homeAt(day).ap.has(code) };
    let leftOn = null, leftFrom = null;
    for (const f of [...fl].filter(f => f.date).sort((a, b) => a.date.localeCompare(b.date))) {
      if (homeAp.has(f.from, f.date) && !leftOn) leftOn = f.date.slice(0, 10), leftFrom = f.from;
      if (leftOn && homeAp.has(f.to, f.date)) {  // (not over months with no flight home: you came back some other way)
        // (not from one home airport to another the same day: the day you moved, or a change of planes on the way)
        const moved = leftOn === f.date.slice(0, 10) && leftFrom !== f.to;
        if (!moved && (Date.parse(f.date.slice(0, 10)) - Date.parse(leftOn)) / 864e5 <= MAX_FLOWN_DAYS) {
          for (let d = leftOn; d <= f.date.slice(0, 10); d = addDays(d, 1)) mark(d);
        }
        leftOn = null;
      }
    }
    // coming trips: landing abroad and flying on within a month from near there (the same city a few days
    // later, or a town a few hundred km on), with no flight home between: the days between are away too, as nothing else says
    // so before beds are booked. Only flights to come: the past has Timeline and photos for those days
    const today = new Date().toISOString().slice(0, 10);
    const dated = [...fl].filter(f => f.date).sort((a, b) => a.date.localeCompare(b.date));
    for (let i = 0; i + 1 < dated.length; i++) {
      const a = dated[i], b = dated[i + 1], A = ap[a.to], B = ap[b.from], d1 = a.date.slice(0, 10), d2 = b.date.slice(0, 10);
      if (!A || !B || d1 < today || homeAp.has(a.to, a.date) || homeAp.has(b.from, b.date)) continue;
      const gap = (Date.parse(d2) - Date.parse(d1)) / 864e5;
      if (gap < 1 || gap > ABROAD_GAP_DAYS || ground.km([A.lat, A.lon], [B.lat, B.lon]) > ABROAD_KM) continue;
      const t = townOf([A.lat, A.lon]), between = [];
      for (let d = addDays(d1, 1); d < d2; d = addDays(d, 1)) between.push(d);
      if (!t || homeAt(d1).cc.has(t.cc) || between.some(d => atHome.has(d))) continue;
      [d1, ...between, d2].forEach(d => { if (!away.has(d)) mark(d, t.cc); });  // the flights' days too: abroad at either end, and the day you fly home from there
    }
    // how many flights, rides, activities and photos each day: a trip's are those of its days (each run is every day
    // from its start to its end)
    const perDay = list => { const m = new Map(); list.forEach(d => { if (d) m.set(d, (m.get(d) || 0) + 1); }); return m; };
    const flownOn = perDay(fl.map(f => (f.date || '').slice(0, 10))), rodeOn = perDay(gt.map(t => (t.date || '').slice(0, 10)));
    const activeOn = perDay(acts.map(a => (a.date || '').slice(0, 10))), shotOn = perDay(ph.map(p => dayOf(p[1])));
    const count = (m, r) => r.days.reduce((n, d) => n + (m.get(d) || 0), 0);
    // a rest day or two with nothing to show (no photo, no ride) in the same country does not end a trip: unless
    // something puts you at home then, or a flight brought you home
    const sorted = [...away.keys()].sort(), ccOf = d => [...(away.get(d) || new Map()).keys()];
    const ccNear = (i, step) => { for (let j = i, n = 0; j >= 0 && j < sorted.length && n < 4; j += step, n++) if (ccOf(sorted[j]).length) return ccOf(sorted[j]); return []; };
    const homeLanding = new Set(fl.filter(f => homeAp.has(f.to, f.date)).map(f => (f.date || '').slice(0, 10)));
    const rest = (r, i) => {
      const gap = [];
      for (let d = addDays(r.end, 1); d < sorted[i]; d = addDays(d, 1)) gap.push(d);
      if (gap.length > MAX_REST_DAYS || [r.end, ...gap].some(d => atHome.has(d) || homeLanding.has(d))) return null;
      const before = ccNear(i - 1, -1), after = ccNear(i, 1);
      return before.some(c => after.includes(c)) ? gap : null;
    };
    const runs = [];
    sorted.forEach((d, i) => {
      const r = runs[runs.length - 1], gap = r && addDays(r.end, 1) < d && rest(r, i);
      if (r && (addDays(r.end, 1) >= d || gap)) r.end = d, r.days.push(...(gap || []), d); else runs.push({ start: d, end: d, days: [d] });
    });
    const out = runs.filter(r => r.days.length >= MIN_DAYS || r.days.some(d => nights.has(d) || travel.has(d))).map(r => {
      const cc = new Map();
      r.days.forEach(d => (away.get(d) || new Map()).forEach((n, c) => cc.set(c, (cc.get(c) || 0) + 1)));
      const countries = [...cc].sort((a, b) => b[1] - a[1]).map(([c, n]) => ({ cc: c, days: n }));
      const home = homeAt(r.start).cc;
      const townList = cities.rank(grid, pts.filter(p => p.day >= r.start && p.day <= r.end)).filter(t => !home.has(t.country) || !countries.length);
      const name = countries.length ? countries.slice(0, 3).map(c => regionName(c.cc)).join(' · ') + (countries.length > 3 ? ' …' : '')
        : (townList[0]?.name || 'Trip');
      return { id: r.start, start: r.start, end: r.end, name, days: r.days.length, countries, work: workOf(r.start, r.end, townList),
        towns: townList.slice(0, 6).map(t => ({ id: t.id, name: t.name, country: t.country, lat: t.lat, lon: t.lon, days: t.days })),
        nights: r.days.filter(d => nights.has(d)).length, flights: count(flownOn, r), ground: count(rodeOn, r),
        activities: count(activeOn, r), photos: count(shotOn, r) };
    }).reverse();
    memo = { key, list: out };
    return out;
  }

  // One trip in full: its flights, trains, stays, activities and photos, day by day, and the moves between them
  function get(id) {
    const trip = list().find(t => t.id === id);
    if (!trip) return null;
    const grid = towns(), ap = airports();
    // a local clock time in the zone of the town nearby (summer time included); by the longitude without the town list
    const unix = (when, lat, lon) => (grid && lat != null && cities.localUnix(grid, when, lat, lon)) || localToUnix(when, lon);
    const inTrip = d => d && d.slice(0, 10) >= trip.start && d.slice(0, 10) <= trip.end;
    const fl = flights().filter(f => inTrip(f.date) && ap[f.from] && ap[f.to]).sort((a, b) => a.date.localeCompare(b.date));
    const gt = groundTrips().filter(t => inTrip(t.date)).sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    const away = awayNights(stays());
    const st = stays().filter(s => s.start && s.start <= trip.end && (s.end || s.start) >= trip.start).sort((a, b) => a.start.localeCompare(b.start));
    const acts = activities().filter(a => inTrip(a.date)).sort((a, b) => (a.start || 0) - (b.start || 0));
    const from = Date.parse(trip.start) / 1000, to = Date.parse(trip.end) / 1000 + 86400;  // its days, as dayOf counts them (UTC)
    const ph = photos().filter(p => p[2] != null && p[1] >= from && p[1] < to).sort((a, b) => a[1] - b[1]);
    const pts = days(trip.start, trip.end);

    // the events of the trip in time, each where it happened; flights, ground trips and activities cover the time
    // from their start to their end (they are drawn themselves)
    const ev = [];
    for (const p of ph) ev.push({ t: p[1], at: [p[2], p[3]], what: 'photo' });
    for (const a of acts) {
      const path = a.path ? ground.decode(a.path) : [];
      if (!a.start || !path.length) continue;
      ev.push({ t: a.start, at: path[0], what: 'activity', cover: 'a' + a.id });
      ev.push({ t: a.start + (a.elapsed_time || a.moving_time || 0), at: path[path.length - 1], what: 'activity', cover: 'a' + a.id });
    }
    // a ferry with its times is to a rental car what a flight is (an island's car left at the port, the next island's
    // picked up there); one known only by its day (at noon) is not
    const timed = t => !t.approx && (t.arrival || (/^\d{4}-\d\d-\d\d \d\d:\d\d/.test(t.date || '') && !/ 12:00(:00)?$/.test(t.date)));
    // a trip without its arrival: guessed from its length (60 km/h), but never after the next trip leaves (a train
    // to the town where the rental car's first drive starts: guessed later than that drive, the way joined the two
    // by car)
    const leaves = gt.filter(t => t.from_lat != null && t.to_lat != null).map(t => unix(t.date, t.from_lat, t.from_lon)).sort((a, b) => a - b);
    for (const t of gt) {
      if (t.from_lat == null || t.to_lat == null) continue;
      const t0 = unix(t.date, t.from_lat, t.from_lon), next = leaves.find(x => x > t0);
      let t1 = t.arrival ? unix(t.arrival, t.to_lat, t.to_lon) : t0 + Math.max(1800, (t.distance || 50) / 60 * 3600);
      if (!t.arrival && next != null && t1 >= next) t1 = Math.max(t0 + 60, next - 60);
      const ferry = t.mode === 'ferry' && timed(t);
      ev.push({ t: t0, at: [t.from_lat, t.from_lon], what: 'ground', cover: 'g' + t.id, ...(ferry && { off: true }) });
      ev.push({ t: t1, at: [t.to_lat, t.to_lon], what: 'ground', cover: 'g' + t.id, ...(ferry && { on: true, from: [t.from_lat, t.from_lon] }) });
    }
    for (const f of fl) {
      const a = ap[f.from], b = ap[f.to], t0 = unix(f.date, a.lat, a.lon);
      const [h, m] = (f.duration || '').split(':').map(Number);
      ev.push({ t: t0, at: [a.lat, a.lon], what: 'flight', cover: 'f' + f.id, off: true });
      ev.push({ t: t0 + ((h || 0) * 60 + (m || 0) || 120) * 60, at: [b.lat, b.lon], what: 'flight', cover: 'f' + f.id, on: true, from: [a.lat, a.lon], home: homeOn(f.date).ap.has(f.to) });
    }
    // a stay you kept while away (a room in town, nights elsewhere on a road trip): its check-in or check-out on a day a
    // shorter stay elsewhere has you sleeping there (the night after, the night before) is not where you were
    const beds = st.filter(s => s.lat != null && s.what !== 'car' && s.start), nightsOf = s => Date.parse(s.end || s.start) - Date.parse(s.start);
    const elsewhere = (s, day, before) => beds.some(o => o !== s && nightsOf(o) < nightsOf(s) && ground.km([o.lat, o.lon], [s.lat, s.lon]) >= ROAD_KM
      && (before ? o.start < day && (o.end || o.start) >= day : o.start <= day && (o.end || o.start) > day));
    for (const s of beds) {
      if (!elsewhere(s, s.start, false)) ev.push({ t: unix(s.start + ' 18:00', s.lat, s.lon), at: [s.lat, s.lon], what: 'stay', in: s.start });
      if (s.end && !elsewhere(s, s.end, true)) ev.push({ t: unix(s.end + ' 10:00', s.lat, s.lon), at: [s.lat, s.lon], what: 'stay', out: s.end });
    }
    // a check-out (10:00) after that morning's photos or rides elsewhere was earlier, before them; a check-in (18:00)
    // before that evening's elsewhere was later, after them: else the way goes back to the stay and out again
    const seen = ev.filter(e => e.what !== 'stay'), far = (e, x) => ground.km(e.at, x.at) >= ROAD_KM;
    for (const x of ev) {
      if (x.out) {
        const from = unix(x.out + ' 00:00', ...x.at), before = seen.filter(e => e.t >= from && e.t < x.t && far(e, x));
        if (before.length) x.t = Math.min(...before.map(e => e.t)) - 60;
      } else if (x.in) {
        const to = unix(x.in + ' 23:59', ...x.at), after = seen.filter(e => e.t > x.t && e.t <= to && far(e, x));
        if (after.length) x.t = Math.max(...after.map(e => e.t)) + 60;
      }
    }
    // a rental car: where it was picked up, just before the first place on its days more than PICKUP_KM from there
    // (the drive starts at the airport, not at the first photo on the way). You had it from its first day (from your
    // landing near it, when you flew in or came off a ferry that day) until a flight or a ferry, and again after one landing near it (within
    // ROAD_MAX_KM, or nearer than where it left: a domestic flight while you kept it, or a second car there); not
    // after one home (it was returned before: the moves at home that evening were not by car)
    const carHours = [];
    for (const c of st) {
      if (c.what !== 'car' || !c.start) continue;
      const from = unix(c.start + ' 00:00', c.lat, c.lon), to = unix((c.end || c.start) + ' 23:59', c.lat, c.lon);
      // not before you landed near it that day (the way to the airport at home that morning was not by car)
      const near = e => c.lat == null || (!(e.home && ground.km(e.at, [c.lat, c.lon]) > PICKUP_KM)
        && (ground.km(e.at, [c.lat, c.lon]) <= ROAD_MAX_KM || ground.km(e.at, [c.lat, c.lon]) < ground.km(e.from, [c.lat, c.lon])));
      // (from afar: a car ferry near it that day is crossed with the car, a day trip to an island)
      const since = Math.max(from, ...ev.filter(e => e.on && e.t >= from && e.t < from + 86400 && near(e)
        && !(c.lat != null && ground.km(e.from, [c.lat, c.lon]) <= PICKUP_KM)).map(e => e.t));
      const legs = ev.filter(e => (e.off || e.on) && e.t > since && e.t <= to).sort((a, b) => a.t - b.t);
      const until = legs.find(e => e.off)?.t ?? to;
      let open = since;
      for (const e of legs) {
        if (e.off && open != null) { carHours.push([open, e.t, c.vehicle]); open = null; }
        else if (e.on && open == null && c.lat != null && near(e)) open = e.t;
      }
      if (open != null) carHours.push([open, to, c.vehicle]);
      if (c.lat != null) {  // the first place by land (not the next airport: on a small island nothing else is that far)
        const first = seen.filter(e => e.what !== 'flight' && e.t >= since && e.t <= until && ground.km(e.at, [c.lat, c.lon]) > PICKUP_KM).sort((a, b) => a.t - b.t)[0];
        // only a place you were near that day or the one before (a car placed in a whole country is not)
        const there = ev.some(e => e.t >= from - 86400 && e.t < (first?.t ?? to) && ground.km(e.at, [c.lat, c.lon]) <= PICKUP_KM);
        // and not when you were seen at it already, once you could have it (off the ferry it waited at)
        const at = ev.some(e => e.t >= since && e.t < (first?.t ?? to) && ground.km(e.at, [c.lat, c.lon]) <= AT_CAR_KM);
        if (first && there && !at) ev.push({ t: first.t - 60, at: [c.lat, c.lon], what: 'car' });
      }
    }
    // a photo or a stay's check-in during a flight, train or activity is on the way (or its clock is off): left out,
    // also one at the very minute it leaves (a check-in at 18:00, the bus at 18:00)
    const spans = {};
    ev.filter(e => e.cover).forEach(e => { const x = spans[e.cover] = spans[e.cover] || [e.t, e.t]; x[0] = Math.min(x[0], e.t); x[1] = Math.max(x[1], e.t); });
    const during = e => !e.cover && Object.values(spans).some(([a, b]) => e.t >= a && e.t < b);
    ev.splice(0, ev.length, ...ev.filter(e => !during(e)).sort((a, b) => a.t - b.t));
    const carOn = t => { const h = carHours.find(([a, b]) => t >= a && t <= b); return h ? h[2] || 'car' : null; };  // 'car' or 'scooter'
    const moves = [];
    let last = null, left = null, aboard = false;  // left: the last time you were seen at last's place (you left it after that)
    for (const e of ev) {
      // drawn by its own line; a train, bus or ferry between two drives parts them (no line over the water)
      if (last && last.cover && e.cover === last.cover) { last = e; left = null; aboard = aboard || e.cover[0] === 'g'; continue; }
      if (last) {
        const km = ground.km(last.at, e.at);
        if (km >= MOVE_KM) {
          // how fast, and whether by car: from when you left (the last photo there), not from when you came (a
          // morning's photos at a hotel, then a short drive on; an evening there, then a car the next morning)
          const gone = Math.max(last.t, left ?? last.t), hours = Math.max((e.t - gone) / 3600, 0.01), car = carOn(gone);
          // on a car day a shorter hop faster than a walk was driven too (a photo by the road between two drives),
          // so the drive goes on through it instead of breaking there; and one of CAR_HOP_KM or more however slow (a
          // walk that long is an activity of its own, which covers its time: the next village, an hour on)
          const road = (km >= ROAD_KM && km <= ROAD_MAX_KM && (car || km / hours <= CAR_KMH))
            || (car && km >= HOP_KM && (km / hours >= WALK_KMH || km >= CAR_HOP_KM));
          moves.push({ from: last.at, to: e.at, t0: gone, t1: e.t, km: Math.round(km * 10) / 10, kind: road ? (car ? 'drive' : 'road') : 'move',
            ...(road && car === 'scooter' && { by: 'scooter' }), ...(aboard && { aboard: true }) });
          aboard = false;
        } else if (!e.cover) { left = e.t; continue; }  // a few steps on: keep the earlier place as where you were
      }
      last = e;
      left = null;
    }
    const known = loadDrives(), missing = [];
    for (const m of moves) {
      if (m.kind === 'move') continue;
      const k = driveKey(m.from, m.to);
      if (known[k]) m.path = known[k].path, m.km = known[k].km;
      else if (k in known) m.kind = 'move';  // no road there: no drive either
      // a drive's road from before the ferry check (ROAD_V) is looked up again (kept until then)
      if (!(k in known) || (m.kind === 'drive' && known[k] && known[k].v !== ROAD_V)) missing.push(m);
    }
    if (missing.length) lookUp(missing);

    // day by day: where (towns), where you slept, how you moved, what you did, photos
    const well = wellness() || {}, wx = weather() || {};
    const pick = (x, keys) => (x ? Object.fromEntries(keys.filter(k => x[k] != null).map(k => [k, x[k]])) : null);
    const dayList = [];
    for (let d = trip.start; d <= trip.end; d = addDays(d, 1)) {
      const towns_ = grid ? cities.rank(grid, pts.filter(p => p.day === d)).slice(0, 4).map(t => ({ id: t.id, name: t.name, country: t.country })) : [];
      dayList.push({ day: d, towns: towns_,
        stay: st.find(s => s.what !== 'car' && s.start <= d && (s.end || s.start) > d)?.id ?? null,
        flights: fl.filter(f => f.date.slice(0, 10) === d).map(f => f.id), ground: gt.filter(t => (t.date || '').slice(0, 10) === d).map(t => t.id),
        activities: acts.filter(a => (a.date || '').slice(0, 10) === d).map(a => a.id),
        photos: ph.filter(p => dayOf(p[1]) === d).length,
        road: Math.round(moves.filter(m => m.kind !== 'move' && dayOf(m.t0) === d).reduce((n, m) => n + m.km, 0)),
        body: pick(well[d], ['rhr', 'sleep', 'score', 'deep', 'rem', 'bb_max', 'steps']) });
    }
    // sleep and resting heart rate on the trip, and in the 30 days before it (at home, mostly)
    const mean = (from, to, k) => {
      const v = Object.entries(well).filter(([d, x]) => d >= from && d <= to && x[k]).map(([, x]) => x[k]);
      return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : null;
    };
    const before = [addDays(trip.start, -30), addDays(trip.start, -1)];
    const body = { rhr: mean(trip.start, trip.end, 'rhr'), sleep: mean(trip.start, trip.end, 'sleep'), score: mean(trip.start, trip.end, 'score'),
      rhr_before: mean(...before, 'rhr'), sleep_before: mean(...before, 'sleep'), score_before: mean(...before, 'score') };
    return { ...trip,
      flights: fl.map(f => ({ id: f.id, date: f.date, from: f.from, to: f.to, flight_number: f.flight_number, airline: f.airline, distance: f.distance,
        from_city: ap[f.from]?.city, to_city: ap[f.to]?.city })),
      ground: gt.map(t => ({ id: t.id, date: t.date, arrival: t.arrival, mode: t.mode, service: t.service, from: t.from, to: t.to, distance: t.distance })),
      stays: st.map(s => ({ id: s.id, what: s.what, start: s.start, end: s.end, place: s.place, hotel: s.hotel, type: s.type, provider: s.provider, lat: s.lat, lon: s.lon, away: away.get(s)?.nights,
        // whether you still pay (tripmail, or you: paid_by) and until when cancelling is free, for the Paid column
        ...(s.price != null && s.price !== '' ? { price: String(s.price) } : {}), ...(s.paid ? { paid: s.paid } : {}), ...(s.paid_by ? { paid_by: s.paid_by } : {}),
        ...(s.cancel_by ? { cancel_by: s.cancel_by } : {}), ...(/^(cs|bw|tr)-/.test(s.code || '') || /^(couchsurfing|bewelcome|trustroots)$/i.test(s.provider || '') ? { hosted: true } : {}) })),  // a host: nothing to pay
      activities: acts.map(a => ({ id: a.id, date: a.date, name: a.name, sport: a.sport, distance: a.distance, moving_time: a.moving_time, elevation: a.elevation,
        weather: wx[a.id] || null })), body,
      photo_ids: ph.map(p => p[0]), photos: ph.map(p => [p[0], p[1], p[2], p[3], p[4] || 0]), moves,
      roads_pending: missing.length, dayList };
  }

  // the car route of a move, in the background, one a second (OSRM's demo server), kept for good
  const driveKey = (a, b) => `${a[0].toFixed(3)},${a[1].toFixed(3)}|${b[0].toFixed(3)},${b[1].toFixed(3)}`;
  let queue = [], running = false;
  function lookUp(moves) {
    const known = loadDrives(), have = new Set(queue.map(m => driveKey(m.from, m.to)));
    queue.push(...moves.filter(m => !have.has(driveKey(m.from, m.to))));
    if (running) return;
    running = true;
    (async () => {
      while (queue.length) {
        const m = queue.shift(), k = driveKey(m.from, m.to);
        try {
          await new Promise(r => setTimeout(r, 1100));
          const res = await fetch(`${OSRM}${m.from[1]},${m.from[0]};${m.to[1]},${m.to[0]}?overview=full&geometries=polyline6&steps=true`,
            { headers: { 'User-Agent': 'cairn (personal travel log; https://github.com/bazilinskyy/cairn)' }, signal: AbortSignal.timeout(30000) });
          if (res.status === 429 || res.status >= 500) throw new Error('OSRM: HTTP ' + res.status);
          const d = await res.json(), pts = d.code === 'Ok' && d.routes?.[0] ? ground.decode(d.routes[0].geometry, 6) : [];
          // a route much longer than the way there (across water, a closed border), or over the sea by ferry (more than
          // FERRY_KM: across to another island or country): no road; the move stays a line
          const ferry = (d.routes?.[0]?.legs || []).flatMap(l => l.steps || []).filter(s => s.mode === 'ferry').reduce((n, s) => n + s.distance, 0) / 1000;
          known[k] = ground.plausible(pts, m.from, m.to) && ground.km(pts[0], m.from) < 2 && ground.km(pts[pts.length - 1], m.to) < 2 && ferry <= FERRY_KM
            ? { path: ground.encode(ground.simplify(pts)), km: Math.round(d.routes[0].distance / 100) / 10, v: ROAD_V } : null;
          fs.writeFileSync(file, JSON.stringify(known));
        } catch (e) {
          log(`[trips] road lookups paused: ${e.message}`);
          queue = [];
        }
      }
      running = false;
    })();
  }

  // The events of your calendars that say a trip was for work: during it, and either named so (a conference, a
  // workshop, a project meeting) or of several days in one of its towns; their titles, the longest first
  function workOf(start, end, townList) {
    const names = townList.map(t => t.name.toLowerCase());
    return (calendar() || []).filter(e => e.start <= end && e.end >= start && (WORK.test(`${e.title} ${e.location}`)
      || (e.end > e.start && names.some(n => (e.location || '').toLowerCase().includes(n)))))
      .sort((a, b) => (Date.parse(b.end) - Date.parse(b.start)) - (Date.parse(a.end) - Date.parse(a.start)))
      .map(e => e.title).filter((t, i, all) => t && all.indexOf(t) === i).slice(0, 3);
  }

  // Every drive of every trip with a rental car (its moves along the roads on the car's days), for the distance by car
  // and the map: a day's drives that follow on (a stop at a viewpoint, a short walk between) are one, its road
  // joined and the places it stopped at kept (via), as a day's road trip is one; the next day's starts where it ended. Working them out takes a minute:
  // done in the background, a trip at a time (the server answers meanwhile), again when the data changed or ten
  // minutes passed (the road routes come in meanwhile); until then the last ones
  let driveMemo = { at: 0, key: null, list: [] }, driving = null;
  const driveKey_ = () => `${memo.key}|${stays().filter(s => s.what === 'car').length}`;
  function refreshDrives() {
    if (driving) return driving;
    driving = (async () => {
      try {
        list();
        const key = driveKey_(), cars = stays().filter(s => s.what === 'car' && s.start), out = [];
        for (const t of list()) {
          if (!cars.some(c => c.start <= t.end && (c.end || c.start) >= t.start)) continue;
          await new Promise(r => setImmediate(r));
          const mine = [];
          for (const m of get(t.id)?.moves || []) {
            if (m.kind !== 'drive') continue;
            const day = dayOf(m.t0 + Math.round(m.from[1] / 15) * 3600), road = m.path ? ground.decode(m.path) : [m.from, m.to], last = mine[mine.length - 1];
            if (last && !m.aboard && last.day === day && last.by === m.by && ground.km(last.to, m.from) <= AT_CAR_KM) {
              Object.assign(last, { to: m.to, km: last.km + m.km, roads: last.roads || !!m.path });
              last.pts.push(...road);
              last.via.push(m.from);
            } else if (last && !m.aboard && last.by === m.by && ground.km(last.to, m.from) <= AT_CAR_KM) {  // on from where the day before's ended (the car slept there)
              mine.push({ day, from: last.to, to: m.to, km: m.km, pts: [last.to, ...road], roads: !!m.path, via: [], by: m.by });
            } else mine.push({ day, from: m.from, to: m.to, km: m.km, pts: road, roads: !!m.path, via: [], by: m.by });
          }
          out.push(...mine.map(({ pts, roads, km, ...d }) => ({ ...d, km: Math.round(km * 10) / 10, path: roads ? ground.encode(pts) : null })));
        }
        driveMemo = { at: Date.now(), key, list: out };
      } catch (e) {
        log(`[trips] drives: ${e.message}`);
      } finally {
        driving = null;
      }
      return driveMemo.list;
    })();
    return driving;
  }
  function allDrives() {
    if (driveMemo.key !== driveKey_() || Date.now() - driveMemo.at > 10 * 60e3) refreshDrives();
    return driveMemo.list;
  }
  // the drives, waiting for the first working out
  const drivesReady = () => (driveMemo.key ? Promise.resolve(allDrives()) : refreshDrives());

  return { list, get, drives: allDrives, drivesReady, homeOn };
}

module.exports = { create, localToUnix };
