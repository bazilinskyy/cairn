'use strict';
// A suggested day for each day of a trip (the Today page): a few things to see near where you sleep, in the order of a
// walk that starts at the door (the hotel's spot, else its address, else the middle of the town: sights.js) and comes
// back to it. A day with nothing booked gets a whole day; a day you arrive early, the afternoon after you land; a day
// you leave late, the morning before. The best-known places first (your own saved places before all), each day of a
// longer stay the next ones (also after a change of beds in the same town), a rainy day indoors first. Only
// suggestions: nothing here is booked.

const { norm } = require('./sights');

const FULL = 4, HALF = 2;   // stops in a whole day, in half of one (3 when there is more of it)
const REACH_KM = { day: 3, half: 2 };  // how far from the door a day goes (as the crow flies)
const STEP_KM = 1.5;        // and from one stop to the next
const SAVED_KM = 5;         // your saved places near the door count
const WALK = 1.3;           // streets are not straight: walking is about this much longer
const SAVED_SCORE = 100;    // a place you saved comes before any other
const PER_KM = 2.5;         // a stop a kilometre further must be worth this much more
const AS_GOOD = 0.35;       // the other stops of a day at least this good next to its best sight
const SAME_KM = 0.3;        // places of one kind this close are one stop (three night markets in one street)
const SAME_SPOT_KM = 0.03;  // and a place you saved this close to a sight is that sight, whatever its name
const MINOR = new Set(['monument', 'memorial']);  // statues and plaques: only the well-known ones

const dayAdd = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const hhmm = s => (String(s || '').length > 10 ? s.slice(11, 16) : '');
const r1 = x => Math.round(x * 10) / 10;
// rain or showers or storms (weather codes), or more than a few mm that day
const rainy = w => !!w && (w.rain >= 5 || (w.code >= 61 && w.code <= 82) || w.code >= 95);

const sameName = (a, b) => !!norm(a.name) && norm(a.name) === norm(b.name);
const usedKey = x => `${norm(x.name) || x.name}|${x.at.map(v => (+v).toFixed(3)).join(',')}`;  // a place already suggested on this trip

function orders(list) {  // every order of a few stops
  if (list.length <= 1) return [list];
  return list.flatMap((x, i) => orders([...list.slice(0, i), ...list.slice(i + 1)]).map(rest => [x, ...rest]));
}

// trip: { start, end, rides: [{ at, arrival }] (todaypage.js), stays: the trip's beds with lat, lon, place, hotel,
// start, end, weather: [{ day, rain, code }] }; saved: your saved places [{ name, lat, lon, note, list, url }];
// near(at): the sights kept around a place (null while not looked up); door(stay): { at, hotel } or null; km(a, b);
// days: what was suggested on each day (sights.js), so that a day gone by stays as it was shown
function plan(trip, { near, door, km, saved = [], days = null }) {
  // a night at the airport is no place to walk from: the day before it is spent elsewhere (your trip doc says where)
  const beds = (trip.stays || []).filter(s => s.what !== 'car' && s.lat != null && !/^airport-[A-Z]{3}-/.test(s.code || ''));
  const rides = trip.rides || [];
  const pools = new Map(), used = new Set(), today = days ? days.today() : '';
  const samePlace = (a, b) => { const far = km(a.at, b.at); return far <= SAME_SPOT_KM || (far <= SAME_KM && sameName(a, b)); };
  const startOf = s => {
    const d = door(s);
    return d ? { at: d.at, hotel: true, name: s.hotel || s.type || 'your stay' } : { at: [+s.lat, +s.lon], hotel: false, name: s.place || 'the town' };
  };
  function poolOf(s) {
    if (pools.has(s)) return pools.get(s);
    const from = startOf(s);
    let list = near(from.at);  // around the door; the town's while those are not looked up
    if (!list?.length) list = near([s.lat, s.lon]) || list;
    const own = saved.filter(p => p.lat != null && km(from.at, [p.lat, p.lon]) <= SAVED_KM)
      .map(p => ({ name: p.name, kind: 'saved', at: [+p.lat, +p.lon], score: SAVED_SCORE, saved: true, ...(p.note || p.list ? { about: p.note || p.list } : {}), ...(p.url ? { url: p.url } : {}) }))
      .filter((x, i, all) => !all.slice(0, i).some(y => samePlace(y, x)));  // in two of your lists: once
    let pool = list || own.length ? [...own, ...(list || []).filter(x => !own.some(o => samePlace(o, x)))] : null;
    if (pool) {  // the better of two of a kind (or of one name) side by side; no minor statue
      pool = pool.sort((a, b) => b.score - a.score).filter((x, i, all) => !(MINOR.has(x.kind) && x.score < 8) &&
        !all.slice(0, i).some(y => !x.saved && (y.kind === x.kind || sameName(y, x)) && km(y.at, x.at) < SAME_KM));
    }
    pools.set(s, pool);
    return pools.get(s);
  }

  // a day's stops: the best one within reach, then those worth it close to the ones already in
  function choose(list, from, part, n, wet) {
    const worth = x => x.score + (wet ? (x.indoor || x.saved ? 5 : -5) : 0);
    const reach = part === 'day' ? REACH_KM.day : REACH_KM.half;
    const open = list.filter(x => !used.has(usedKey(x)) && km(from.at, x.at) <= reach);
    if (!open.length) return [];
    const chosen = [open.reduce((a, x) => (worth(x) > worth(a) ? x : a))];
    // measured by the best sight, not by a place you saved: nothing else would be good enough next to one
    const top = Math.max(...open.filter(x => !x.saved).map(worth)), bar = top > 0 ? AS_GOOD * top : top;
    while (chosen.length < n) {
      let best = null, bestValue = -Infinity;
      for (const x of open) {
        if (chosen.includes(x) || (!x.saved && worth(x) < bar)) continue;
        const step = Math.min(...chosen.map(c => km(c.at, x.at)));
        if (step > STEP_KM) continue;
        const value = worth(x) - PER_KM * step;
        if (value > bestValue) [best, bestValue] = [x, value];
      }
      if (!best) break;
      chosen.push(best);
    }
    return chosen;
  }

  const out = {};
  for (let d = trip.start; d && d <= trip.end; d = dayAdd(d, 1)) {
    const leave = rides.filter(r => r.at.slice(0, 10) === d), come = rides.filter(r => (r.arrival || '').slice(0, 10) === d);
    const morning = beds.find(s => s.start < d && (s.end || s.start) >= d), night = beds.find(s => s.start <= d && (s.end || s.start) > d);
    let part = null, stay = null, n = 0;
    if (!leave.length && !come.length) {
      if (night) [part, stay, n] = !morning || morning === night ? ['day', night, FULL] : ['afternoon', night, HALF];  // moving with nothing booked
    } else {
      const arrive = come.map(r => hhmm(r.arrival)), last = arrive.sort().pop() || '';
      const first = leave.map(r => hhmm(r.at)).sort()[0] || '';
      const later = leave.some(r => !hhmm(r.at) || hhmm(r.at) > last);  // off again after landing
      if (night && come.length && arrive.every(Boolean) && last <= '15:00' && !later && leave.every(r => come.includes(r) || hhmm(r.at))) {
        [part, stay, n] = ['afternoon', night, last <= '11:00' ? 3 : HALF];
      } else if (morning && leave.length && leave.every(r => hhmm(r.at)) && first >= '13:00') {
        [part, stay, n] = ['morning', morning, first >= '16:00' ? 3 : HALF];
      }
    }
    if (!stay) continue;
    const weather = (trip.weather || []).find(w => w.day === d), had = days && days.get(d, stay);
    // a day gone by as it was last shown; today as it was first shown today
    const shown = had && (d < today || (d === today && had.on === today && had.part === part)) ? had : null;
    const from = startOf(stay), wet = shown ? shown.wet : rainy(weather);
    const chosen = shown ? shown.stops : choose(poolOf(stay) || [], from, part, n, wet);
    if (!chosen.length) continue;
    chosen.forEach(x => used.add(usedKey(x)));  // the next day, the next places
    if (days && !shown && weather && d >= today) days.put(d, stay, { on: today, part, wet, stops: chosen });
    // the order of the shortest walk from the door, round them and back
    const walk = o => o.reduce((sum, x, i) => sum + km(i ? o[i - 1].at : from.at, x.at), 0) + km(o[o.length - 1].at, from.at);
    const order = orders(chosen).reduce((a, o) => (walk(o) < walk(a) ? o : a));
    const stops = order.map((x, i) => {
      const { score, indoor, ...shown } = x;
      return { ...shown, km: r1(km(i ? order[i - 1].at : from.at, x.at) * WALK) };
    });
    const back = r1(km(order[order.length - 1].at, from.at) * WALK);
    out[d] = { part, place: stay.place || '', from: from, stops, back, walk: r1(stops.reduce((s, x) => s + x.km, 0) + back), ...(wet ? { rain: true } : {}) };
    out[d].route = routeUrl(out[d]);
  }
  return out;
}

// a walk on Google Maps: from the door through the stops (Google takes three stops between on a phone, so the last is
// where it ends; the way back is short)
function routeUrl(p) {
  const pt = at => at.join(',');
  const q = new URLSearchParams({ api: '1', origin: pt(p.from.at), destination: pt(p.stops[p.stops.length - 1].at), travelmode: 'walking' });
  if (p.stops.length > 1) q.set('waypoints', p.stops.slice(0, -1).slice(0, 3).map(s => pt(s.at)).join('|'));
  return `https://www.google.com/maps/dir/?${q}`;
}

// the points of a day's walk: from the door, round the stops, back to it
const walkPoints = p => [p.from.at, ...p.stops.map(s => s.at), p.from.at];

module.exports = { plan, routeUrl, rainy, walkPoints };
