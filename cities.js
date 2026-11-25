'use strict';
// Your most visited cities: every place you were on a day (an airport you landed at or left from, a station, a stay,
// photos, a Timeline visit, the start of a Strava activity) is put in the town it belongs to, from GeoNames' towns
// over 1,000 people (data/cities1000.txt, which tripmail downloads), and the days are counted per town.

const fs = require('fs');

const SKIP = new Set(['PPLX', 'PPLH', 'PPLQ', 'PPLW', 'PPLCH']);  // parts of a town, historical, abandoned, destroyed
const REACH_KM = 25;
const norm = s => (s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

function km(a, b) {
  const r = x => x * Math.PI / 180, dLat = r(b[0] - a[0]), dLon = r(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a[0])) * Math.cos(r(b[0])) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

// The towns in a grid of 1-degree cells; null when the file is not there
function load(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (_) { return null; }
  const grid = new Map();
  for (const line of text.split('\n')) {
    const f = line.split('\t');
    if (f.length < 15 || SKIP.has(f[7])) continue;
    const town = { id: +f[0], name: f[1], cc: f[8], lat: +f[4], lon: +f[5], pop: +f[14] || 1000, fc: f[7], tz: f[17] || '', own: [norm(f[1]), norm(f[2])] };
    // its names to match an airport's city by: other spellings only for towns over 50,000 ("Kiev" is Kyiv)
    town.names = new Set([f[1], f[2], ...(town.pop >= 50000 ? f[3].split(',') : [])].map(norm).filter(Boolean));
    const key = Math.floor(town.lat) + ',' + Math.floor(town.lon);
    if (!grid.has(key)) grid.set(key, []);
    grid.get(key).push(town);
  }
  return grid;
}

// The town a place belongs to: the one that pulls hardest, population over distance squared, within 25 km
// (Veldhoven's station is Veldhoven, not Eindhoven next door; a hamlet next to a city goes to the city)
const DEG_KM = 111.2;  // km in a degree of latitude: a box around the place, before the exact distance
// Only towns of the country the nearest town is in: a village by a border is not the big town across it, 20 km
// away in the next country
function townAt(grid, lat, lon) {
  const dLat = REACH_KM / DEG_KM, dLon = REACH_KM / (DEG_KM * Math.max(0.01, Math.cos(lat * Math.PI / 180)));
  const near = [];
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    for (const t of grid.get((Math.floor(lat) + dy) + ',' + (Math.floor(lon) + dx)) || []) {
      if (Math.abs(t.lat - lat) > dLat || Math.abs(t.lon - lon) > dLon) continue;
      const d = km([lat, lon], [t.lat, t.lon]);
      if (d <= REACH_KM) near.push([t, d]);
    }
  }
  if (!near.length) return null;
  const cc = near.reduce((a, b) => (b[1] < a[1] ? b : a))[0].cc;
  let best = null, pull = 0;
  for (const [t, d] of near) {
    const p = t.pop / (d + 2) ** 2;
    if (t.cc === cc && p > pull) { pull = p; best = t; }
  }
  return best;
}

// A local clock time ("2023-08-29 18:05") as unix seconds, in the time zone of the town nearest the place (summer
// time included: Germany in August is two hours ahead, not the none its longitude gives); by the longitude when no
// town is near
function localUnix(grid, s, lat, lon) {
  const m = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d)/.exec(s || '');
  if (!m) return null;
  const wall = Date.parse(`${m[1]}T${m[2]}:00Z`), tz = grid && (nearest(grid, lat, lon, 50) || townAt(grid, lat, lon))?.tz;
  if (!tz) return wall / 1000 - Math.round(lon / 15) * 3600;
  const offset = at => {  // the zone's clock minus UTC at that moment, ms
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(at)).map(x => [x.type, x.value]));
    return Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - at;
  };
  try {
    const first = wall - offset(wall);
    return (wall - offset(first)) / 1000;  // once more: the offset at the moment itself (a time near a clock change)
  } catch (_) { return wall / 1000 - Math.round(lon / 15) * 3600; }  // a zone Intl does not know
}

// The town nearest a place within maxKm, whatever its size (not the one that pulls hardest, as townAt: a climb's
// foot is in little Sault, not in Bédoin); null when none is
function nearest(grid, lat, lon, maxKm = 10) {
  let best = null, dist = maxKm;
  const dLat = maxKm / DEG_KM, dLon = maxKm / (DEG_KM * Math.max(0.01, Math.cos(lat * Math.PI / 180)));
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    for (const t of grid.get((Math.floor(lat) + dy) + ',' + (Math.floor(lon) + dx)) || []) {
      if (Math.abs(t.lat - lat) > dLat || Math.abs(t.lon - lon) > dLon) continue;
      const d = km([lat, lon], [t.lat, t.lon]);
      if (d < dist) { dist = d; best = t; }
    }
  }
  return best;
}

// The town of that name nearest a place, within 80 km: an airport is in its city, not in the suburb it stands in
// (Boryspil airport is Kyiv's, Vantaa is Helsinki's)
function townNamed(grid, name, lat, lon) {
  const n = norm(name);
  let best = null, dist = 80;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    for (const t of grid.get((Math.floor(lat) + dy) + ',' + (Math.floor(lon) + dx)) || []) {
      const d = km([lat, lon], [t.lat, t.lon]);
      if (d < dist && t.names.has(n)) { dist = d; best = t; }
    }
  }
  return best;
}

// points: [{ at: [lat, lon], day: 'YYYY-MM-DD', city? }] (city: an airport's city) -> the towns by days there, with
// the number of separate visits (a gap of more than a day starts a new one), the first and the last day
function rank(grid, points, limit = Infinity) {
  const cache = new Map(), days = new Map();
  for (const { at, day, city } of points) {
    if (!at || !day) continue;
    const key = at[0].toFixed(2) + ',' + at[1].toFixed(2) + (city ? '|' + city : '');
    if (!cache.has(key)) cache.set(key, (city && townNamed(grid, city, at[0], at[1])) || townAt(grid, at[0], at[1]));
    const t = cache.get(key);
    if (!t) continue;
    if (!days.has(t)) days.set(t, new Set());
    days.get(t).add(day);
  }
  return [...days].map(([t, set]) => {
    const list = [...set].sort();
    let visits = 0, last = null;
    for (const d of list) {
      if (!last || (Date.parse(d) - Date.parse(last)) / 864e5 > 1) visits++;
      last = d;
    }
    return { id: t.id, name: t.name, country: t.cc, lat: t.lat, lon: t.lon, days: list.length, visits, first: list[0], last: list[list.length - 1] };
  }).sort((a, b) => b.days - a.days || b.visits - a.visits || a.name.localeCompare(b.name)).slice(0, limit);
}

// Where activities start, per town and per country: [{ at, km, date }] -> the 25 towns with most activities, and
// the countries, each with the number of activities, km, first and last day
function starts(grid, activities) {
  const cache = new Map(), towns = new Map(), countries = new Map();
  const tally = (m, key, base, a) => {
    const v = m.get(key) || { ...base, count: 0, km: 0, first: a.date, last: a.date };
    v.count++;
    v.km += a.km;
    if (a.date < v.first) v.first = a.date;
    if (a.date > v.last) v.last = a.date;
    m.set(key, v);
  };
  for (const a of activities) {
    if (!a.at) continue;
    const key = a.at[0].toFixed(2) + ',' + a.at[1].toFixed(2);
    if (!cache.has(key)) cache.set(key, townAt(grid, a.at[0], a.at[1]));
    const t = cache.get(key);
    if (!t) continue;
    tally(towns, t, { name: t.name, country: t.cc, lat: t.lat, lon: t.lon }, a);
    tally(countries, t.cc, { country: t.cc }, a);
  }
  const order = (a, b) => b.count - a.count || b.km - a.km;
  const round = v => ({ ...v, km: Math.round(v.km) });
  return { towns: [...towns.values()].sort(order).slice(0, 200).map(round), countries: [...countries.values()].sort(order).map(round) };
}

// A town by its GeoNames id, or null
function byId(grid, id) {
  for (const list of grid.values()) {
    const t = list.find(x => x.id === id);
    if (t) return t;
  }
  return null;
}

// Towns whose name (or, for towns over 50,000, another spelling) starts with q, the biggest first: for picking one
// by name ("Chern" finds Chernihiv, Chernivtsi, ...)
function search(grid, q, limit = 10) {
  const n = norm(q);
  if (n.length < 2) return [];
  const hits = [];
  for (const list of grid.values()) {
    for (const t of list) {
      if ([...t.names].some(x => x.startsWith(n))) hits.push(t);
    }
  }
  const own = t => (norm(t.name).startsWith(n) ? 1 : 0);  // its own name before another spelling
  return hits.sort((a, b) => own(b) - own(a) || b.pop - a.pop).slice(0, limit);
}

// The biggest town of exactly that name, or null; by another spelling (for towns over 50,000: "Kiev") only when no
// town is called so itself ("Bethlehem" is Bethlehem, not Belém, whose other names include it)
function biggestNamed(grid, name) {
  const n = norm(name);
  if (!n) return null;
  let own = null, other = null;
  for (const list of grid.values()) for (const t of list) {
    if (t.own.includes(n)) { if (!own || t.pop > own.pop) own = t; } else if (t.names.has(n) && (!other || t.pop > other.pop)) other = t;
  }
  return own || other;
}

// The usual spelling of a name written run together or in other capitals ("Phuquoc", "Nhatrang", "Cluj-napoca", as
// airports.dat has them): a town within maxKm whose name is the same letters; null when there is none
function spelling(grid, name, lat, lon, maxKm = 40) {
  const squash = s => norm(s).replace(/[^\p{L}\p{N}]/gu, ''), want = squash(name);
  if (!grid || !want) return null;
  let best = null;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    for (const t of grid.get((Math.floor(lat) + dy) + ',' + (Math.floor(lon) + dx)) || []) {
      if (squash(t.name) === want && km([lat, lon], [t.lat, t.lon]) <= maxKm && (!best || t.pop > best.pop)) best = t;
    }
  }
  return best && best.name;
}

module.exports = { load, townAt, nearest, townNamed, rank, starts, byId, search, biggestNamed, localUnix, spelling };
