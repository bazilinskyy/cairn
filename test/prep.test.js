'use strict';
// Getting ready (prep.js): a check-in to-do counts for its flight by number or by date, connections share one, a night
// without a bed is missing, an open to-do about it means it is not reported; spending (spending.js) reads prices and
// counts card payments where you were that day, away on a trip or at home

const { test } = require('node:test');
const assert = require('node:assert');
const { parsePrice, create: spendingOf } = require('../spending');
const fs = require('fs');
const os = require('os');
const path = require('path');
const prep = require('../prep');

const km = (a, b) => Math.hypot(a[0] - b[0], (a[1] - b[1]) * Math.cos(a[0] * Math.PI / 180)) * 111.2;
const airports = { AMS: { lat: 52.3, lon: 4.76, city: 'Amsterdam' }, LIS: { lat: 38.77, lon: -9.13, city: 'Lisbon' }, HOR: { lat: 38.52, lon: -28.72, city: 'Horta' } };
function make({ flights, stays = [], todos }) {
  const d = new Date(Date.now() + 10 * 864e5).toISOString().slice(0, 10), end = new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10);
  return { start: d, end, p: prep.create({ trips: () => [{ id: d, name: 'Portugal', start: d, end, days: 5, countries: [{ cc: 'PT', days: 5 }], towns: [] }],
    flights: () => flights(d, end), airports: () => airports, stays: () => stays, groundTrips: () => [], climbs: () => [],
    things: { todos: async () => todos(d) }, homeAirports: () => ['AMS'], km, sentFile: '/dev/null', dismissed: () => new Set(), discord: async () => {} }) };
}

test('check-ins: by number for one flight, the connection shares it; the way back without one is missing', async () => {
  const { p } = make({
    flights: (d, end) => [{ id: 1, date: `${d} 08:00:00`, from: 'AMS', to: 'LIS', flight_number: 'TP661' }, { id: 2, date: `${d} 13:00:00`, from: 'LIS', to: 'HOR', flight_number: 'S4151' },
      { id: 3, date: `${end} 10:00:00`, from: 'LIS', to: 'AMS', flight_number: 'TP662' }],
    stays: [], todos: () => [{ title: 'check in TP 661', notes: '', status: 'open', checklist: [] }] });
  const [t] = await p.coming({ withForecast: false });
  assert.deepStrictEqual(t.flights.map(f => !!f.checkin), [true, true, false]);
  assert.deepStrictEqual(t.missing.filter(m => m.kind === 'checkin').map(m => m.flight), ['TP662']);
});

test('nights without a bed are missing, unless an open to-do is about them', async () => {
  const flights = (d, end) => [{ id: 1, date: `${d} 08:00:00`, from: 'AMS', to: 'LIS', flight_number: 'TP661' }, { id: 3, date: `${end} 10:00:00`, from: 'LIS', to: 'AMS', flight_number: 'TP662' }];
  const checkins = () => [{ title: 'check in TP661', notes: '', status: 'done', checklist: [] }, { title: 'check in TP662', notes: '', status: 'open', checklist: [] }];
  const [bare] = await make({ flights, todos: checkins }).p.coming({ withForecast: false });
  const stay = bare.missing.find(m => m.kind === 'stay');
  assert.ok(stay && !stay.todo && stay.text.includes('4 nights') && stay.text.includes('Lisbon'), stay && stay.text);
  const [covered] = await make({ flights, todos: d => [...checkins(d), { title: 'trip to Portugal', notes: '', status: 'open', checklist: ['book hostel in Lisbon'] }] }).p.coming({ withForecast: false });
  assert.ok(covered.missing.find(m => m.kind === 'stay').todo);
});

test('a long flight\'s nights are on board, and a flight in a run of nights without a bed parts it by town', async () => {
  airports.QLA = { lat: 34.0, lon: -118.4, city: 'Quill Harbor', tz: 'America/Los_Angeles' };  // made-up airports and towns
  airports.QHK = { lat: 22.3, lon: 113.9, city: 'Jade Bay', tz: 'Asia/Hong_Kong' };
  airports.QHA = { lat: 20.0, lon: 110.3, city: 'Palm Cove', tz: 'Asia/Shanghai' };
  const flights = d => [{ id: 1, date: `${d} 22:45:00`, from: 'QLA', to: 'QHK', duration: '15:45', flight_number: 'QQ1' },  // lands two days on
    { id: 2, date: `${dayAfter(d, 3)} 14:00:00`, from: 'QHK', to: 'QHA', duration: '01:35', flight_number: 'QQ2' },
    { id: 3, date: `${dayAfter(d, 4)} 10:00:00`, from: 'QHA', to: 'QLA', duration: '12:00', flight_number: 'QQ3' }];
  const done = () => ['QQ1', 'QQ2', 'QQ3'].map(n => ({ title: `check in ${n}`, notes: '', status: 'done', checklist: [] }));
  const [t] = await make({ flights, todos: done }).p.coming({ withForecast: false });
  assert.deepStrictEqual(t.missing.filter(m => m.kind === 'stay').map(m => m.text.replace(/ from .*/, '')), ['Book a place to stay in Jade Bay: 1 night', 'Book a place to stay in Palm Cove: 1 night']);
  ['QLA', 'QHK', 'QHA'].forEach(c => delete airports[c]);
});
const dayAfter = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);

test('prices in their many spellings', () => {
  assert.deepStrictEqual(parsePrice('43.50€'), { amount: 43.5, currency: 'EUR' });
  assert.deepStrictEqual(parsePrice('€ 1.234,50'), { amount: 1234.5, currency: 'EUR' });
  assert.deepStrictEqual(parsePrice('4105.50 DKK'), { amount: 4105.5, currency: 'DKK' });
  assert.deepStrictEqual(parsePrice('2 000 KZT'), { amount: 2000, currency: 'KZT' });
  assert.strictEqual(parsePrice(''), null);
});

test('card spending: each payment where you were that day, on its trip or at home, with the trip\'s stays', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cairn-rates-')), 'rates.json');
  fs.writeFileSync(file, JSON.stringify({ 'PLN|2024-06-18': 0.25 }));
  const krakow = { id: 1, name: 'Kraków', cc: 'PL' }, delft = { id: 2, name: 'Delft', cc: 'NL' };
  const s = spendingOf({ file, log: () => {},
    stays: () => [{ id: 9, what: 'stay', start: '2024-06-18', end: '2024-06-19', price: '30€', lat: 50, lon: 20 }],
    townAt: () => krakow, dayTowns: () => new Map([['2024-06-18', krakow], ['2024-06-19', krakow], ['2024-06-20', delft], ['2024-06-21', delft]]),
    trips: () => [{ id: '2024-06-18', start: '2024-06-18', end: '2024-06-19', name: 'Poland', days: 2 }],
    transactions: () => [{ date: '2024-06-18', amount: -100, currency: 'PLN' }, { date: '2024-06-20', amount: -12.5, currency: 'EUR' },
      { date: '2024-06-21', amount: 2000, currency: 'EUR' }, { date: '2024-06-19', amount: 5, currency: 'EUR', refund: true }] });
  const c = s.summary().card;
  assert.deepStrictEqual([c.eur, c.away, c.payments, c.refunds], [33, 20, 2, 5]);  // the salary is no spending, a refund takes off
  assert.deepStrictEqual(c.byCountry.map(x => [x.id, x.eur]), [['PL', 20]]);
  assert.deepStrictEqual(c.byTown.map(x => [x.name, x.eur]), [['Kraków', 20], ['Delft', 13]]);
  assert.deepStrictEqual(c.byTrip.map(x => [x.name, x.eur, x.stays, x.all]), [['Poland', 20, 30, 50]]);
});
