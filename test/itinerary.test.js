'use strict';
// The Today page's suggested days: what to see around a stay (sights.js) and a walk from the door (itinerary.js).
// Made-up places, no network.
const { test } = require('node:test');
const assert = require('node:assert');
const { sightsOf, centreOf, question } = require('../sights');
const { plan, routeUrl, rainy } = require('../itinerary');
const { km } = require('../ground');
const { dayOf } = require('../public/today');
const { bundle } = require('../todaypage');

const D = 0.009;  // about a kilometre north (latitude)
const at = (n, e = 0) => [10 + n * D, 20 + e * D];

test('sights: the better known first, one per Wikidata item, a minor place only with Wikidata', () => {
  const el = (id, tags, p, type = 'node') => (type === 'node' ? { type, id, lat: p[0], lon: p[1], tags } : { type, id, center: { lat: p[0], lon: p[1] }, tags });
  const list = sightsOf([
    el(1, { tourism: 'museum', name: 'Larchford Museum', 'name:en': 'Larchford Museum', wikidata: 'Q1' }, at(1)),
    el(2, { tourism: 'museum', name: 'Larchford Museum', wikidata: 'Q1' }, at(1.01), 'way'),  // the same museum as a building
    el(3, { amenity: 'place_of_worship', religion: 'buddhist', name: 'Wat Oakmere', wikidata: 'Q2' }, at(0, 1)),
    el(4, { historic: 'memorial', name: 'A plaque' }, at(0.5)),  // no Wikidata: not a sight
    el(5, { amenity: 'marketplace', name: 'Fish market' }, at(2)),
    el(6, { shop: 'bakery', name: 'Not a sight' }, at(3))
  ], { Q1: { n: 30, d: 'museum of the town' }, Q2: { n: 3 } });
  assert.deepStrictEqual(list.map(s => [s.name, s.kind]), [['Larchford Museum', 'museum'], ['Wat Oakmere', 'temple'], ['Fish market', 'market']]);
  assert.strictEqual(list[0].about, 'museum of the town');
  assert.deepStrictEqual(list.map(s => s.indoor), [true, true, true]);
  // Overpass hears of a point rounded to about a kilometre, never the bed's own
  assert.deepStrictEqual(centreOf([10.123456, 20.987654]), [10.12, 20.99]);
  assert.match(question(centreOf([10.123456, 20.987654])), /around:3500,10\.12,20\.99\)/);
});

const sightsAt = [
  { name: 'Big Museum', kind: 'museum', at: at(1), score: 20, indoor: true },
  { name: 'Old Castle', kind: 'castle', at: at(1.5), score: 15 },
  { name: 'Viewpoint Hill', kind: 'viewpoint', at: at(2), score: 12 },
  { name: 'Night Market', kind: 'market', at: at(0, 1), score: 9, indoor: true },
  { name: 'New Night Market', kind: 'market', at: at(0.1, 1), score: 8, indoor: true },  // next door: the same stop
  { name: 'Small Statue', kind: 'monument', at: at(0.2), score: 4 },  // minor: never
  { name: 'Grand Temple', kind: 'temple', at: at(-1), score: 14, indoor: true },
  { name: 'Riverside Park', kind: 'park', at: at(-1.5), score: 6 },
  { name: 'Far Waterfall', kind: 'waterfall', at: at(9), score: 30 }  // beyond a walk
];
const stays = [
  { start: '2027-05-01', end: '2027-05-04', place: 'Larchford', hotel: 'Rosehip House', lat: 10, lon: 20, address: '1 Elm Road' },
  { start: '2027-05-04', end: '2027-05-05', place: 'Oakmere', lat: 40, lon: 50 }
];
const helpers = (doors = {}) => ({ near: p => (p[0] === 10 ? sightsAt : null), door: s => doors[s.place] || null, km });

test('a whole free day: the best known places near the bed, as a walk from it and back', () => {
  const p = plan({ start: '2027-05-02', end: '2027-05-02', rides: [], stays }, helpers({ Larchford: { at: [10.0005, 20], hotel: true } }))['2027-05-02'];
  assert.strictEqual(p.part, 'day');
  assert.deepStrictEqual(p.from, { at: [10.0005, 20], hotel: true, name: 'Rosehip House' });
  const names = p.stops.map(s => s.name);
  assert.ok(names.includes('Big Museum') && names.includes('Old Castle'), names.join());
  assert.ok(!names.includes('Far Waterfall') && !names.includes('Small Statue') && !(names.includes('Night Market') && names.includes('New Night Market')), names.join());
  assert.ok(p.stops.length <= 4 && p.stops.every(s => s.km > 0 && s.score === undefined));
  assert.ok(Math.abs(p.walk - (p.stops.reduce((a, s) => a + s.km, 0) + p.back)) < 0.2);
  // the route: from the door, the stops between, the last one the end; walking
  const u = new URL(p.route);
  assert.deepStrictEqual([u.searchParams.get('origin'), u.searchParams.get('travelmode'), u.searchParams.get('destination')], ['10.0005,20', 'walking', p.stops[p.stops.length - 1].at.join(',')]);
  assert.strictEqual(u.searchParams.get('waypoints').split('|').length, p.stops.length - 1);
});

test('each day of a longer stay the next places; without the hotel\'s spot, from the middle of the town', () => {
  const ps = plan({ start: '2027-05-02', end: '2027-05-03', rides: [], stays }, helpers());
  const [a, b] = [ps['2027-05-02'], ps['2027-05-03']].map(p => p.stops.map(s => s.name));
  assert.ok(a.length && b.length && !a.some(n => b.includes(n)), `${a} | ${b}`);
  assert.deepStrictEqual(ps['2027-05-02'].from, { at: [10, 20], hotel: false, name: 'Larchford' });
});

test('arriving early: the afternoon; leaving late: the morning; leaving early: nothing; a town not looked up yet: nothing', () => {
  const rides = [{ at: '2027-05-01 06:00', arrival: '2027-05-01 10:30' }, { at: '2027-05-04 17:00', arrival: '2027-05-04 19:00' }];
  const ps = plan({ start: '2027-05-01', end: '2027-05-05', rides, stays }, helpers());
  assert.deepStrictEqual([ps['2027-05-01']?.part, ps['2027-05-01']?.stops.length], ['afternoon', 3]);
  const leaving = plan({ start: '2027-05-04', end: '2027-05-04', rides, stays }, helpers());
  assert.deepStrictEqual([leaving['2027-05-04']?.part, leaving['2027-05-04']?.place], ['morning', 'Larchford']);
  assert.strictEqual(ps['2027-05-05'], undefined);  // Oakmere: its sights not looked up
  const early = plan({ start: '2027-05-04', end: '2027-05-04', rides: [{ at: '2027-05-04 08:00', arrival: '2027-05-04 20:00' }], stays }, helpers());
  assert.strictEqual(early['2027-05-04'], undefined);
  const late = plan({ start: '2027-05-01', end: '2027-05-01', rides: [{ at: '2027-05-01 09:00', arrival: '2027-05-01 18:00' }], stays }, helpers());
  assert.strictEqual(late['2027-05-01'], undefined);
});

test('a rainy day indoors first; a place you saved before any other', () => {
  const weather = [{ day: '2027-05-02', rain: 12, code: 63 }];
  assert.ok(rainy(weather[0]) && !rainy({ rain: 0, code: 1 }));
  const wet = plan({ start: '2027-05-02', end: '2027-05-02', rides: [], stays, weather }, helpers())['2027-05-02'];
  const dry = plan({ start: '2027-05-02', end: '2027-05-02', rides: [], stays }, helpers())['2027-05-02'];
  assert.ok(wet.rain && !dry.rain);
  assert.ok(wet.stops.some(s => s.name === 'Big Museum') && !wet.stops.some(s => s.name === 'Viewpoint Hill'), wet.stops.map(s => s.name).join());
  const saved = [{ name: 'Tiny Cafe', lat: at(0.5)[0], lon: 20, note: 'the cake', url: 'https://maps.example/cafe' }];
  const p = plan({ start: '2027-05-02', end: '2027-05-02', rides: [], stays }, { ...helpers(), saved })['2027-05-02'];
  const cafe = p.stops.find(s => s.name === 'Tiny Cafe');
  assert.deepStrictEqual([cafe?.saved, cafe?.about, cafe?.url], [true, 'the cake', 'https://maps.example/cafe']);
});

test('Today: the bundle carries the suggested days when the sights are known, and a day shows its own', () => {
  const coming = [{ id: 't', name: 'Trip', start: '2027-05-01', end: '2027-05-05', countries: [], flights: [], ground: [], stays, cars: [], missing: [], todos: [], weather: [] }];
  const base = { flights: [], groundTrips: [], airports: {} };
  assert.strictEqual(bundle(coming, base).trips[0].plans, undefined);
  const trip = bundle(coming, { ...base, sights: helpers(), km }).trips[0];
  assert.deepStrictEqual(Object.keys(trip.plans), ['2027-05-01', '2027-05-02']);  // then Larchford's sights are all seen; Oakmere's not looked up
  assert.strictEqual(dayOf(trip, '2027-05-02').plan.part, 'day');
  assert.strictEqual(dayOf(trip, '2027-05-05').plan, null);
  assert.match(routeUrl(trip.plans['2027-05-02']), /^https:\/\/www\.google\.com\/maps\/dir\/\?api=1/);
});

test('the walk along the streets, once looked up: its line for the map, and each step\'s real length', () => {
  const coming = [{ id: 't', name: 'Trip', start: '2027-05-02', end: '2027-05-02', countries: [], flights: [], ground: [], stays, cars: [], missing: [], todos: [], weather: [] }];
  const base = { flights: [], groundTrips: [], airports: {}, km };
  const before = bundle(coming, { ...base, sights: helpers() }).trips[0].plans['2027-05-02'];
  assert.strictEqual(before.path, undefined);
  const legs = [...before.stops.map((_, i) => 0.5 + i), 0.7];
  const walk = { line: [[10, 20], [10.01, 20], [10, 20]], km: 9.9, legs };
  const after = bundle(coming, { ...base, sights: { ...helpers(), walk: pts => (pts.length === before.stops.length + 2 ? walk : null) } }).trips[0].plans['2027-05-02'];
  assert.deepStrictEqual([after.path, after.walk, after.stops.map(s => s.km), after.back], [walk.line, 9.9, legs.slice(0, -1), 0.7]);
});

test('the map of a walk: the tiles around it, its line, the door and a number for each stop', () => {
  const { routeSvg } = require('../public/today');
  const p = { from: { at: at(0), hotel: true }, stops: [{ at: at(1) }, { at: at(1, 1) }, { at: at(0, 1) }] };
  const guess = routeSvg(p);
  assert.match(guess, /class="walk guess"/);  // the streets not looked up yet: a dashed straight line
  assert.deepStrictEqual([...guess.matchAll(/class="n" x="[^"]*" y="[^"]*">(\d)</g)].map(m => m[1]), ['1', '2', '3']);
  const tiles = [...guess.matchAll(/tile\.openstreetmap\.org\/(\d+)\/\d+\/\d+\.png/g)];
  assert.ok(tiles.length >= 1 && tiles.length <= 12, tiles.length);
  assert.ok(tiles.every(m => +m[1] >= 12 && +m[1] <= 17), tiles.map(m => m[1]).join());  // a walk of a few km: a town's streets
  // every point inside the frame
  for (const m of guess.matchAll(/c[xy]="(-?[\d.]+)"/g)) assert.ok(+m[1] >= 0 && +m[1] <= 400, m[0]);
  assert.match(routeSvg({ ...p, path: [at(0), at(1), at(1, 1), at(0, 1), at(0)] }), /class="walk"/);
});

const stopsOf = p => (p ? p.stops.map(s => s.name) : []);
const oneDay = (h, from = '2027-05-02', to = from, more = {}) => plan({ start: from, end: to, rides: [], stays, ...more }, { ...helpers(), ...h });

test('a place you saved leaves room for the sights, replaces only itself, and is one stop when saved twice', () => {
  const cafe = { name: 'Tiny Cafe', lat: at(1.05)[0], lon: 20 };  // 50 m from the museum
  const names = stopsOf(oneDay({ saved: [cafe, { ...cafe, list: 'Another list' }] })['2027-05-02']);
  assert.strictEqual(names.filter(n => n === 'Tiny Cafe').length, 1);
  assert.ok(names.includes('Big Museum') && names.length === 4, names.join());
  // the museum itself saved, a little off: once, as yours
  const own = oneDay({ saved: [{ name: 'Big museum', lat: at(1.1)[0], lon: 20 }] })['2027-05-02'].stops.filter(s => /big museum/i.test(s.name));
  assert.deepStrictEqual(own.map(s => s.saved), [true]);
});

test('another bed in the same town: the next places, not the same ones again', () => {
  const two = [{ ...stays[0], end: '2027-05-03' }, { ...stays[0], start: '2027-05-03', end: '2027-05-06', hotel: 'Foxglove Inn' }];
  const all = Object.values(oneDay({}, '2027-05-02', '2027-05-05', { stays: two })).flatMap(stopsOf);
  assert.ok(all.length > 4);
  assert.strictEqual(new Set(all).size, all.length, all.join());
});

test('the sights around the door, the town\'s while those are not looked up; one name under two kinds once', () => {
  const door = () => ({ at: at(-7), hotel: true });
  const mill = { name: 'Old Mill', kind: 'castle', at: at(-7.5), score: 9 };
  const near = p => (p[0] === at(-7)[0] ? [mill, { ...mill, kind: 'sight', at: at(-7.6), score: 5 }] : sightsAt);
  assert.deepStrictEqual(Object.values(oneDay({ door, near }, '2027-05-02', '2027-05-03')).map(stopsOf), [['Old Mill']]);
  const close = () => ({ at: at(0.5), hotel: true });
  assert.ok(stopsOf(oneDay({ door: close, near: p => (p[0] === 10 ? sightsAt : null) })['2027-05-02']).length);
});

test('a rainy day gone by stays as it was shown, though the forecast no longer has it; a later forecast changes the days ahead', t => {
  const dir = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'days-'));
  t.after(() => require('fs').rmSync(dir, { recursive: true, force: true }));
  let now = Date.parse('2027-05-01T08:00:00Z');
  const open = () => require('../sights').create({ file: `${dir}/sights.json`, km, log: () => {}, now: () => now }).days;
  const wet = { day: '2027-05-02', rain: 12, code: 63 }, dry = { day: '2027-05-02', rain: 0, code: 1 }, next = { day: '2027-05-03', rain: 0, code: 1 };
  const see = weather => oneDay({ days: open() }, '2027-05-02', '2027-05-03', { weather });
  assert.ok(!see([dry, next])['2027-05-02'].rain);
  now += 864e5;  // the day itself: rain after all, and then it stays so
  const shown = see([wet, next]);
  assert.ok(shown['2027-05-02'].rain);
  assert.deepStrictEqual(see([dry, next]), shown);
  assert.deepStrictEqual(see([]), shown);  // the hourly pass, without a forecast
  now += 864e5;  // the day after: the forecast starts today
  const after = see([next]);
  assert.deepStrictEqual(after, shown);
  assert.ok(!stopsOf(after['2027-05-03']).some(n => stopsOf(after['2027-05-02']).includes(n)));
});

test('a night at the airport is no bed to walk from', () => {
  const airport = stays.map(s => ({ ...s, code: 'airport-QQQ-2027-05-02', hotel: 'Quill Field, Terminal 1' }));
  assert.deepStrictEqual(plan({ start: '2027-05-02', end: '2027-05-02', rides: [], stays: airport }, helpers({}))['2027-05-02'], undefined);
});
