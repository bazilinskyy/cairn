'use strict';
// Looking up what there is to see around the coming stays (sights.js): what is kept, when it is asked again, what a
// service that is away does to it. Made-up places, no network: Overpass, Wikidata and Photon are stand-ins.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { create, sightsOf } = require('../sights');
const { km } = require('../ground');

const DAY = 864e5, HOUR = 3600e3;
const museum = { type: 'node', lat: 10.01, lon: 20.01, tags: { tourism: 'museum', name: 'Larchford Museum' } };
const stay = (x = {}) => ({ start: '2027-05-02', end: '2027-05-06', place: 'Larchford', lat: 10, lon: 20, ...x });
const house = (lat, lon, properties = { type: 'house' }) => ({ geometry: { coordinates: [lon, lat] }, properties });

// a sights.js with stand-in services: w.overpass and w.photon answer, w.now is the clock, w.asked what Overpass was asked about
function world(t, had = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sights-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const w = { file: path.join(dir, 'sights.json'), now: Date.parse('2027-05-01T08:00:00Z'), asked: [], addresses: 0,
    overpass: () => ({ elements: [museum] }), photon: () => ({ features: [] }) };
  if (had) fs.writeFileSync(w.file, JSON.stringify(had));
  w.open = () => create({ file: w.file, km, log: () => {}, now: () => w.now,
    getJSON: async () => { w.addresses++; return w.photon(); },
    overpass: async q => { const at = q.match(/around:\d+,([-\d.]+,[-\d.]+)\)/)[1]; w.asked.push(at); return w.overpass(at); } });
  w.sights = w.open();
  w.kept = () => JSON.parse(fs.readFileSync(w.file, 'utf8'));
  return w;
}
const names = list => list && list.map(s => s.name);

test('an answer of Overpass cut off is no answer: asked again hours later, the next place at once', async t => {
  for (const bad of [{ elements: [], remark: 'runtime error: Query timed out' }, { elements: [museum], remark: 'out of memory' }, {}]) {
    const w = world(t), both = [stay(), stay({ place: 'Oakmere', lat: 40, lon: 50 })];
    w.overpass = at => (at === '10,20' ? bad : { elements: [museum] });
    await w.sights.prefetch(both);
    assert.strictEqual(w.sights.near([10, 20]), null);
    assert.deepStrictEqual(names(w.sights.near([40, 50])), ['Larchford Museum']);
    w.overpass = () => ({ elements: [museum] });
    w.now += HOUR;
    await w.sights.prefetch(both);
    assert.strictEqual(w.sights.near([10, 20]), null);  // not every hour
    w.now += 6 * HOUR;
    await w.sights.prefetch(both);
    assert.deepStrictEqual(names(w.sights.near([10, 20])), ['Larchford Museum']);
  }
});

test('a place with nothing to see is asked again after a day, one with sights is not; a file of before is read', async t => {
  const at = Date.parse('2027-04-29T08:00:00Z'), list = [{ name: 'Old Mill', kind: 'sight', at: [40, 50], score: 5 }];
  const w = world(t, { places: { '10,20': { at, list: [] }, '40,50': { at, list } }, doors: {}, walks: {} });
  await w.sights.prefetch([stay(), stay({ lat: 40, lon: 50 })]);
  assert.deepStrictEqual(w.asked, ['10,20']);
  assert.deepStrictEqual(names(w.sights.near([10, 20])), ['Larchford Museum']);
  assert.deepStrictEqual(names(w.sights.near([40, 50])), ['Old Mill']);
});

test('a list that is old and cannot be looked up again is kept', async t => {
  const list = [{ name: 'Old Mill', kind: 'sight', at: [10, 20], score: 5 }];
  const w = world(t, { places: { '10,20': { at: Date.parse('2027-05-01') - 121 * DAY, list } }, doors: {}, walks: {} });
  w.overpass = () => { throw new Error('www.wikidata.org: HTTP 500'); };
  await w.sights.prefetch([stay()]);
  assert.deepStrictEqual(names(w.sights.near([10, 20])), ['Old Mill']);
  await w.sights.prefetch([stay()]);
  assert.strictEqual(w.asked.length, 1);  // and not asked again at once
  assert.deepStrictEqual(names(w.open().near([10, 20])), ['Old Mill']);  // also in the file
  w.now += 7 * HOUR;
  w.overpass = () => ({ elements: [museum] });
  await w.sights.prefetch([stay()]);
  assert.deepStrictEqual(names(w.sights.near([10, 20])), ['Larchford Museum']);
});

test('the door first, then the sights around it, asked about by a rounded point', async t => {
  const w = world(t), s = stay({ address: '1 Elm Road' });
  w.photon = () => ({ features: [house(10.061234, 20.012341)] });
  await w.sights.prefetch([s]);
  assert.deepStrictEqual(w.sights.door(s), { at: [10.06123, 20.01234], hotel: true });
  assert.deepStrictEqual(w.asked, ['10.06,20.01']);
  assert.deepStrictEqual(names(w.sights.near(w.sights.door(s).at)), ['Larchford Museum']);
});

test('the door is a house, a street or a building, never the town; one kept from before is looked up once more', async t => {
  const s = stay({ address: '1 Elm Road' }), town = house(10.02, 20, { type: 'city', osm_key: 'place' });
  for (const [features, at] of [[[town], null], [[town, house(10.03, 20)], [10.03, 20]], [[house(10.03, 20, { type: 'street' })], [10.03, 20]],
    [[house(10.03, 20, { type: 'other', osm_key: 'building' })], [10.03, 20]], [[house(11, 20)], null]]) {
    const w = world(t);
    w.photon = () => ({ features });
    await w.sights.prefetch([s]);
    assert.deepStrictEqual(w.sights.door(s)?.at || null, at);
  }
  const w = world(t, { places: {}, doors: { '1 elm road|10,20': { at: [10.02, 20], found: true, when: 1 } }, walks: {} });
  w.photon = () => { throw new Error('photon.komoot.io: HTTP 503'); };
  await w.sights.prefetch([s]);
  assert.deepStrictEqual(w.sights.door(s).at, [10.02, 20]);  // kept until Photon answers
  w.photon = () => ({ features: [town] });
  w.now += 7 * HOUR;
  await w.sights.prefetch([s]);
  assert.strictEqual(w.sights.door(s), null);
  await w.sights.prefetch([s]);
  assert.strictEqual(w.addresses, 2);
});

test('one name side by side is one place whatever its kinds; further away it is another', () => {
  const fort = { type: 'way', center: { lat: 10.004, lon: 20 }, tags: { historic: 'castle', name: 'Old Fort', wikidata: 'Q1' } };
  const sight = lat => ({ type: 'node', lat, lon: 20, tags: { tourism: 'attraction', name: 'Old Fort' } });
  for (const els of [[fort, sight(10.005)], [sight(10.005), fort]]) {
    assert.deepStrictEqual(sightsOf(els, { Q1: { n: 2 } }).map(s => [s.name, s.kind]), [['Old Fort', 'castle']]);
  }
  assert.strictEqual(sightsOf([fort, sight(10.02)]).length, 2);
});

test('Overpass away: the pass pauses, no place is marked failed, addresses are still looked up, the next pass goes on', async t => {
  const w = world(t), both = [stay(), stay({ place: 'Oakmere', lat: 40, lon: 50, address: '2 Oak Lane' })];
  w.photon = () => ({ features: [house(40, 50)] });
  w.overpass = at => { if (at === '10,20') throw new Error('overpass: overpass.example: HTTP 504'); return { elements: [museum] }; };
  await w.sights.prefetch(both);
  assert.deepStrictEqual([w.asked, w.kept().places], [['10,20'], {}]);
  assert.ok(w.sights.door(both[1]));
  // the next pass: the place it went away on last, so one Overpass cannot answer does not hold up the others
  w.now += HOUR;
  await w.sights.prefetch(both);
  assert.deepStrictEqual(w.asked, ['10,20', '40,50', '10,20']);
  assert.ok(w.sights.near([40, 50]));
  w.overpass = () => ({ elements: [museum] });
  w.now += HOUR;
  await w.sights.prefetch(both);
  assert.ok(w.sights.near([10, 20]));
});
