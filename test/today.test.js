'use strict';
// The Today page: what the server gives it (todaypage.js) and what a day shows (public/today.js)
const { test } = require('node:test');
const assert = require('node:assert');
const { bundle, bookingCode } = require('../todaypage');
const { landsAt } = require('../prep');
const { tripOn, dayOf, bedQuery } = require('../public/today');

const airports = { QLA: { name: 'Quill Field', city: 'Quill Harbor', tz: 'America/Los_Angeles' }, QHK: { name: 'Jade International', city: 'Jade Bay', tz: 'Asia/Hong_Kong' } };
const flights = [{ id: 1, date: '2027-03-10 22:45:00', from: 'QLA', to: 'QHK', duration: '15:45', booking: 'ABC123', seat: '12A' }];
const groundTrips = [{ id: 7, date: '2027-03-14 09:48:00', arrival: '2027-03-14 10:42:00', mode: 'train', service: 'T1', from_lat: 1.234567, from_lon: 2, booking: '99' },
  { id: 8, date: '2027-03-15', mode: 'bus', from_lat: 1, from_lon: 2, bed_ends: ['from'] }];
const coming = [{ id: '2027-03-10', name: 'Trip', start: '2027-03-10', end: '2027-03-16', countries: [{ cc: 'HK', days: 5 }],
  flights: [{ id: 1, date: flights[0].date, from: 'QLA', to: 'QHK', flight_number: 'ZZ1', airline: 'Zed', checkin: { title: 'check in ZZ1', status: 'done' } }],
  ground: [{ id: 7, date: groundTrips[0].date, mode: 'train', from: 'Larchford', to: 'Oakmere' }, { id: 8, date: '2027-03-15', mode: 'bus', from: 'Oakmere', to: 'Elmstead' }],
  stays: [{ start: '2027-03-12', end: '2027-03-14', hotel: 'Rosehip House', place: 'Jade Bay', code: '5000000001', address: '1 Elm Road, Jade Bay', lat: 1, lon: 2, spot: 'hotel', paid: 'property', price: '700 HKD', cancel_by: '2027-03-10 23:59' },
    { start: '2027-03-14', end: '2027-03-15', place: 'Oakmere', code: 'manual-oakmere', lat: 3, lon: 4 }],
  cars: [{ start: '2027-03-12', end: '2027-03-14', place: 'Jade Bay', type: 'Small car', pickup: '2027-03-12 10:30', pickup_at: 'Harbour desk', pickup_address: '3 Quay Lane, Jade Bay' }],
  missing: [{ kind: 'stay', key: 'k', text: 'Book a place to stay in Elmstead', when: '2027-03-01', from: '2027-03-15', to: '2027-03-15' }],
  todos: [{ title: 'arrival form', start: '2027-03-11', deadline: '2027-03-12' }, { title: 'some day', start: null, deadline: null }],
  weather: [{ day: '2027-03-12', place: 'Jade Bay', tmin: 10, tmax: 20, rain: 0, code: 0 }] }];
const got = bundle(coming, { flights, groundTrips, airports, euros: p => (p === '700 HKD' ? 82 : null) });
const [trip] = got.trips;

test('a flight lands in its own time zone, with its booking code and seat', () => {
  assert.strictEqual(landsAt(flights[0], airports), '2027-03-12 06:30');
  const [f, train, bus] = trip.rides;
  assert.deepStrictEqual([f.at, f.arrival, f.booking, f.seat, f.checkin, f.from.name], ['2027-03-10 22:45', '2027-03-12 06:30', 'ABC123', '12A', 'done', 'Quill Field']);
  assert.deepStrictEqual([train.booking, train.arrival, train.from.at], ['99', '2027-03-14 10:42', [1.23457, 2]]);
  assert.deepStrictEqual([bus.at, bus.from.at], ['2027-03-15', null]);  // no time known; a stop put at your bed is no address
});

test('a code made up for a stay without one is not shown', () => {
  assert.deepStrictEqual(trip.beds.map(b => b.code), ['5000000001', '']);
  assert.deepStrictEqual(trip.beds.map(b => [b.paid, b.price, b.eur, b.cancel]), [['property', '700 HKD', 82, '2027-03-10 23:59'], ['', '', null, '']]);  // whether you still pay there
  assert.deepStrictEqual(['HMTEST1', '12345-678901', 'cs-someone-20270301', '2027-03-01'].map(code => bookingCode({ code })), ['HMTEST1', '12345-678901', '', '']);
  assert.ok(!JSON.stringify(got).includes('manual-'));
});

test('each day: on board, arriving, checking out, sleeping, and a night without a bed', () => {
  assert.strictEqual(dayOf(trip, '2027-03-11').onBoard.number, 'ZZ1');  // in the air all day
  const there = dayOf(trip, '2027-03-12');
  assert.deepStrictEqual([there.landings.length, there.beds[0].name, there.cars.length, there.weather.tmax, there.onBoard], [1, 'Rosehip House', 1, 20, null]);
  const on = dayOf(trip, '2027-03-14');
  assert.deepStrictEqual([on.out.map(b => b.name), on.returns.length, on.rides.length, on.beds.map(b => b.place), on.noBed], [['Rosehip House'], 1, 1, ['Oakmere'], false]);
  assert.strictEqual(dayOf(trip, '2027-03-15').noBed, true);
  assert.strictEqual(dayOf(trip, '2027-03-16').noBed, false);
});

test('a to-do shows on its day, and today while it is still open', () => {
  assert.strictEqual(dayOf(trip, '2027-03-13', '2027-03-10').todos.length, 0);
  assert.strictEqual(dayOf(trip, '2027-03-13', '2027-03-13').todos.length, 1);
  assert.strictEqual(trip.todos.length, 1);  // one with no day is not taken along
});

test('the trip of a day: the one under way, else the next, else none', () => {
  const trips = [{ start: '2027-05-01', end: '2027-05-09' }, { start: '2027-03-10', end: '2027-03-16' }];
  assert.strictEqual(tripOn(trips, '2027-03-16').start, '2027-03-10');
  assert.strictEqual(tripOn(trips, '2027-03-17').start, '2027-05-01');
  assert.strictEqual(tripOn(trips, '2027-06-01'), null);
});

test('the map gets an address, else a name and town, else the hotel\'s own spot; a town alone is no place to go', () => {
  assert.strictEqual(bedQuery(trip.beds[0]), 'Rosehip House, 1 Elm Road, Jade Bay');
  assert.strictEqual(bedQuery({ name: 'Rosehip House', place: 'Jade Bay', country: 'Quillland' }), 'Rosehip House, Jade Bay, Quillland');
  assert.strictEqual(bedQuery(trip.beds[1]), '');
});

test('a rental car carries when and where it is picked up and dropped off', () => {
  assert.deepStrictEqual(['pickup', 'pickup_at', 'pickup_address', 'dropoff', 'dropoff_at', 'dropoff_address'].map(k => trip.cars[0][k]),
    ['2027-03-12 10:30', 'Harbour desk', '3 Quay Lane, Jade Bay', '', '', '']);
});

test('a rescheduled flight carries the time first booked, and only when it differs', () => {
  const moved = [{ ...flights[0], date: '2027-03-10 23:30:00', rescheduled_from: '2027-03-10 22:45' }];
  const c = [{ ...coming[0], flights: [{ ...coming[0].flights[0], date: moved[0].date }] }];
  assert.strictEqual(bundle(c, { flights: moved, groundTrips, airports }).trips[0].rides[0].was, '2027-03-10 22:45');
  const back = [{ ...moved[0], rescheduled_from: '2027-03-10 23:30' }];  // moved back, or Cairn's own time edited to match
  assert.strictEqual(bundle(c, { flights: back, groundTrips, airports }).trips[0].rides[0].was, '');
  assert.strictEqual(trip.rides[0].was, '');
});

test('the map of a walk across the date line keeps its stops side by side', () => {
  const svg = require('../public/today').routeSvg({ from: { at: [-16.5, 179.99] }, stops: [{ at: [-16.5, -179.99] }, { at: [-16.49, 179.995] }] });
  const xs = [...svg.matchAll(/<circle class="(?:door|stop)" cx="([-\d.]+)"/g)].map(m => +m[1]);
  assert.strictEqual(xs.length, 3);
  assert.ok(xs.every(x => x >= 0 && x <= 400), `on the map: ${xs}`);
});

test('a night at the airport: a bed with where to sleep, no checking out, no walk from it', () => {
  const t = { ...coming[0], stays: [{ start: '2027-03-15', end: '2027-03-16', hotel: 'Jade International, Terminal 1', place: 'QHK', type: 'Night at the airport',
    code: 'airport-QHK-2027-03-15', tip: 'Sleep landside on level 5.', lat: 1, lon: 2 }], missing: [] };
  const [x] = bundle([t], { flights, groundTrips, airports }).trips;
  assert.deepStrictEqual([x.beds[0].airport, x.beds[0].tip, x.beds[0].code], [true, 'Sleep landside on level 5.', '']);
  assert.strictEqual(x.beds[0].place, 'Jade Bay airport');  // the day's label: not the code
  assert.deepStrictEqual([dayOf(x, '2027-03-15').beds.length, dayOf(x, '2027-03-16').out.length], [1, 0]);
  assert.ok(!trip.beds[0].airport && !('tip' in trip.beds[0]));  // a hotel is no airport
});
