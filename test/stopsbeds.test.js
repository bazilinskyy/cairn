'use strict';
// Stays at their hotel's own spot, and a bus stop the map does not know placed at your bed that night. No network:
// fetch is a stand-in for Photon. Made-up names and places.
const { test } = require('node:test');
const assert = require('node:assert');
const g = require('../ground.js');

const feature = (name, lat, lon, extra = {}) => ({ type: 'Feature', properties: { name, osm_key: 'place', osm_value: 'town', ...extra }, geometry: { type: 'Point', coordinates: [lon, lat] } });
const answer = features => new Response(JSON.stringify({ features }), { status: 200 });

test('a hotel is its own only when the names share their own words', () => {
  assert.ok(g.sameHotel('Rosehip Garden Hotel Larchford', 'Rosehip Garden Hotel', 'Larchford'));
  assert.ok(g.sameHotel("Mira's Homestay", "Mira's Homestay"));
  assert.ok(!g.sameHotel('Rosehip Garden Hotel', 'Garden Sky Hotel'));    // one word of two
  assert.ok(!g.sameHotel('Larchford Central Hostel', 'Larchford Hotel', 'Larchford'));  // only the town and "hotel"
});

test('the bed of the night before and of the night of a day', () => {
  const stays = [{ start: '2030-05-01', end: '2030-05-02', lat: 10, lon: 100 }, { start: '2030-05-02', end: '2030-05-04', lat: 11, lon: 101 },
    { what: 'car', start: '2030-05-01', end: '2030-05-05', lat: 50, lon: 5 }];
  assert.deepStrictEqual(g.bedOn(stays, '2030-05-02', 'before'), [10, 100]);
  assert.deepStrictEqual(g.bedOn(stays, '2030-05-02', 'night'), [11, 101]);
  assert.strictEqual(g.bedOn(stays, '2030-05-06', 'night'), null);
});

test('a street and a hotel the map does not know or puts far off: the beds of those nights', async () => {
  global.fetch = async url => {
    const q = new URL(url).searchParams.get('q');
    if (/^12 Elm/.test(q)) return answer([feature('Elm', 14.5, 101.5, { osm_value: 'village' })]);  // a namesake 300 km off
    return answer([]);  // "Rosehip Hotel": nothing
  };
  const stays = [{ start: '2030-05-01', end: '2030-05-02', lat: 12.0, lon: 100.0 }, { start: '2030-05-02', end: '2030-05-03', lat: 13.0, lon: 100.5 }];
  const trip = { date: '2030-05-02 09:30:00', arrival: '2030-05-02 13:00:00', mode: 'bus', from: 'Rosehip Hotel', to: '12 Elm Road' };
  const log = console.log; console.log = () => {};
  try { await g.place(trip, [], [], {}, () => null, stays); } finally { console.log = log; }
  assert.deepStrictEqual([trip.from_lat, trip.from_lon, trip.to_lat, trip.to_lon], [12.0, 100.0, 13.0, 100.5]);
  assert.deepStrictEqual(trip.bed_ends, ['from', 'to']);
  assert.ok(!trip.unplaced);
});

test('a town by its name is trusted even far from the bed (a day out)', async () => {
  global.fetch = async () => answer([feature('Oakmere', 14.5, 101.5)]);
  const stays = [{ start: '2030-05-01', end: '2030-05-03', lat: 12.0, lon: 100.0 }];
  const trip = { date: '2030-05-02 09:30:00', mode: 'bus', from: 'Oakmere', to: 'Oakmere' };
  const known = name => (name === 'Oakmere' ? { lat: 14.5, lon: 101.5, pop: 50000 } : null);
  await g.place(trip, [], [], {}, known, stays);
  assert.deepStrictEqual([trip.from_lat, trip.from_lon], [14.5, 101.5]);
  assert.strictEqual(trip.bed_ends, undefined);
});

test('a stay from a booking email goes to its hotel when the map knows it near the town', async () => {
  global.fetch = async url => {
    const u = new URL(url), q = u.searchParams.get('q');
    if (u.searchParams.getAll('osm_tag').includes('tourism')) return answer([feature('Garden Sky Hotel', 12.01, 100.0), feature('Rosehip Garden Hotel', 12.02, 100.01)]);
    return answer(q.startsWith('Larchford') ? [feature('Larchford', 12.0, 100.0)] : []);
  };
  const stay = { start: '2030-05-01', end: '2030-05-02', place: 'Larchford', hotel: 'Rosehip Garden Hotel Larchford' };
  await g.placeStay(stay, [], [], {});
  assert.deepStrictEqual([stay.lat, stay.lon, stay.spot], [12.02, 100.01, 'hotel']);
  const host = { start: '2030-05-01', end: '2030-05-02', place: 'Larchford', hotel: 'Rosehip Garden Hotel', source: 'couchsurfing' };  // "hotel" a host's name there
  await g.placeStay(host, [], [], {});
  assert.deepStrictEqual([host.lat, host.lon, host.spot], [12.0, 100.0, undefined]);
});
