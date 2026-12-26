'use strict';
// What there is to see around where you sleep on a coming trip, for the Today page's suggested days (itinerary.js):
// museums, viewpoints, temples and churches, castles, parks, markets, waterfalls near a stay, from OpenStreetMap
// (Overpass), ranked by how widely known each is (the number of Wikipedia languages that have it, from Wikidata).
// The streets of each suggested walk (FOSSGIS's walking router), for its little map on the page: prefetchWalks.
// And where the stay itself is (its door), for a walk that starts there: the hotel's own spot when Cairn has it, else its
// street address looked up on the map (Photon), kept only here, never moved into the stay on the map.
//
// All of it looked up in the background (prefetch), once per place, and kept in one file; the Today page reads only
// what is kept, so it never waits for a service. Overpass is asked about a point rounded to about a kilometre, never
// the hotel's own; the address goes to Photon, as the stays' towns and hotels do (ground.js).

const fs = require('fs');

const RADIUS_M = 3500;           // what is around: walking distance from the middle of where you stay
const KEEP_MS = 120 * 864e5;     // a place's sights are looked up again after this long
const EMPTY_MS = 864e5;          // and after this long where none were found: that may have been an answer cut off
const RETRY_MS = 6 * 3600e3;     // a lookup that failed: again after this long
const DOOR_KM = 10;              // an address found further than this from the stay's town is someone else's street
const DAYS_KEPT = 200;           // what was suggested on a day is kept this many days
const AHEAD_DAYS = 60;           // stays starting within this many days are looked up ahead
const WIKIDATA = 'https://www.wikidata.org/w/api.php';
const PHOTON = 'https://photon.komoot.io/api/';
const FOOT = 'https://routing.openstreetmap.de/routed-foot/route/v1/driving/';  // FOSSGIS's OSRM for walking

// how much each kind of place is worth a visit before Wikipedia says more, its word on the page, and whether it is
// indoors (first on a rainy day)
const KINDS = [
  [t => t.tourism === 'museum', 'museum', 4, true],
  [t => t.tourism === 'gallery', 'gallery', 3, true],
  [t => t.tourism === 'aquarium', 'aquarium', 3, true],
  [t => t.tourism === 'zoo', 'zoo', 3, false],
  [t => t.tourism === 'theme_park', 'theme park', 2, false],
  [t => t.tourism === 'viewpoint', 'viewpoint', 3, false],
  [t => ['castle', 'palace', 'fort', 'manor'].includes(t.historic), t => t.historic, 4, false],
  [t => ['ruins', 'archaeological_site'].includes(t.historic), t => (t.historic === 'ruins' ? 'ruins' : 'ancient site'), 3, false],
  [t => ['monastery', 'city_gate', 'tower'].includes(t.historic), t => t.historic.replace('_', ' '), 3, false],
  [t => t.amenity === 'place_of_worship', t => ({ buddhist: 'temple', hindu: 'temple', christian: 'church', muslim: 'mosque', jewish: 'synagogue', shinto: 'shrine', taoist: 'temple', sikh: 'gurdwara' })[t.religion] || 'place of worship', 2, true],
  [t => t.amenity === 'marketplace', 'market', 3, true],
  [t => ['waterfall', 'beach', 'peak', 'cave_entrance', 'hot_spring'].includes(t.natural), t => ({ cave_entrance: 'cave', hot_spring: 'hot spring' })[t.natural] || t.natural, 3, false],
  [t => ['park', 'garden', 'nature_reserve'].includes(t.leisure), t => t.leisure.replace('_', ' '), 2, false],
  [t => ['monument', 'memorial'].includes(t.historic), t => t.historic, 1, false],
  [t => t.tourism === 'attraction', 'sight', 2, false]
];
const kindOf = tags => {
  const k = KINDS.find(([is]) => is(tags));
  return k ? { kind: typeof k[1] === 'function' ? k[1](tags) : k[1], base: k[2], indoor: k[3] } : null;
};

// the Overpass question: named places of those kinds around a point; the ones that are everywhere (memorials, parks,
// churches) only when Wikidata knows them
function question([lat, lon], r = RADIUS_M) {
  const around = `(around:${r},${lat},${lon})`;
  return `[out:json][timeout:90];(` +
    `nwr["tourism"~"^(attraction|museum|viewpoint|gallery|zoo|aquarium|theme_park)$"]["name"]${around};` +
    `nwr["historic"~"^(castle|palace|fort|manor|ruins|archaeological_site|monastery|city_gate|tower)$"]["name"]${around};` +
    `nwr["historic"~"^(monument|memorial)$"]["name"]["wikidata"]${around};` +
    `nwr["amenity"="place_of_worship"]["name"]["wikidata"]${around};` +
    `nwr["amenity"="marketplace"]["name"]${around};` +
    `nwr["leisure"~"^(park|garden|nature_reserve)$"]["name"]["wikidata"]${around};` +
    `nwr["natural"~"^(waterfall|beach|peak|cave_entrance|hot_spring)$"]["name"]["wikidata"]${around};` +
    `);out center tags qt 400;`;
}

const norm = s => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9\p{L}]+/gu, ' ').trim();
const round = x => +(+x).toFixed(5);
const SAME_M = 300;  // two of one name this close are one place, whatever their kinds (a castle, and the sight of that name)
const metres = (a, b) => {  // good enough for places side by side
  const east = (((b[1] - a[1] + 540) % 360) - 180) * Math.cos(a[0] * Math.PI / 180);
  return Math.hypot(b[0] - a[0], east) * 111195;
};

// Overpass' elements as places to see: one per name (a temple drawn as a building and as its grounds), the English
// name when it has one. links: Wikidata id -> { n: the languages Wikipedia has it in, d: its English description }
function sightsOf(elements, links = {}) {
  const out = [], seen = new Map();
  for (const e of elements || []) {
    const t = e.tags || {}, at = e.type === 'node' ? [e.lat, e.lon] : e.center ? [e.center.lat, e.center.lon] : null;
    const k = kindOf(t), name = t['name:en'] || t.name;
    if (!at || !k || !name) continue;
    const q = /^Q\d+$/.test(t.wikidata || '') ? t.wikidata : '', w = links[q] || {};
    if (!q && k.base < 2) continue;
    const s = { name, kind: k.kind, at: at.map(round), score: k.base + (q ? 2 : 0) + 3 * Math.log2(1 + (w.n || 0)), indoor: k.indoor, ...(w.d ? { about: w.d } : {}) };
    const key = q || norm(name) || name;
    const had = seen.get(key) || out.find(o => norm(o.name) && norm(o.name) === norm(name) && metres(o.at, s.at) <= SAME_M);
    if (had) { seen.set(key, had); if (s.score > had.score) Object.assign(had, s); continue; }
    seen.set(key, s);
    out.push(s);
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 60).map(s => ({ ...s, score: Math.round(s.score * 10) / 10 }));
}

const centreOf = at => [+(+at[0]).toFixed(2), +(+at[1]).toFixed(2)];  // about a kilometre: the question never says where the bed is
const keyOf = at => centreOf(at).join(',');

// an address on the map: a house, a street or a building, not the town or district Photon gives when it does not know the street
const isDoor = p => ['house', 'street'].includes(p?.type) || p?.osm_key === 'building';

const walkKey = pts => pts.map(p => p.map(x => (+x).toFixed(4)).join(',')).join(';');

// file: where it is all kept; getJSON(url): a JSON answer, paced per service (ground.js); overpass(q): Overpass' answer;
// simplify(points): fewer points on the same line
function create({ file, getJSON, overpass, km, simplify = p => p, log = console.log, now = () => Date.now() }) {
  let kept = { places: {}, doors: {}, walks: {}, days: {} };
  try { kept = { places: {}, doors: {}, walks: {}, days: {}, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch (_) {}
  const save = () => { const tmp = `${file}.tmp`; fs.writeFileSync(tmp, JSON.stringify(kept)); fs.renameSync(tmp, file); };

  // what is kept around a stay: the sights (null while not looked up), and where to start from
  const near = at => (at && kept.places[keyOf(at)]?.list) || null;
  const doorKey = s => `${norm(s.address)}|${keyOf([s.lat, s.lon])}`;
  function door(stay) {
    if (stay.lat == null) return null;
    if (stay.spot === 'hotel') return { at: [round(stay.lat), round(stay.lon)], hotel: true };
    const d = stay.address && kept.doors[doorKey(stay)];
    return d?.at ? { at: d.at, hotel: true } : null;
  }

  async function lookUpPlace(at) {
    const { elements, remark } = await overpass(question(centreOf(at)));
    if (remark || !Array.isArray(elements)) throw new Error(`the sights came cut off: ${remark || 'no list in the answer'}`);
    const ids = [...new Set(elements.map(e => e.tags?.wikidata).filter(q => /^Q\d+$/.test(q || '')))];
    const links = {};
    for (let i = 0; i < ids.length; i += 50) {
      const p = new URLSearchParams({ action: 'wbgetentities', ids: ids.slice(i, i + 50).join('|'), props: 'sitelinks|descriptions', languages: 'en', format: 'json' });
      const d = await getJSON(`${WIKIDATA}?${p}`);
      for (const [q, x] of Object.entries(d.entities || {})) {
        links[q] = { n: Object.keys(x.sitelinks || {}).filter(s => /wiki$/.test(s) && !/^(commons|species|meta)wiki$/.test(s)).length, d: x.descriptions?.en?.value || '' };
      }
    }
    return sightsOf(elements, links);
  }
  async function lookUpDoor(stay) {
    const near = [stay.lat, stay.lon];
    const p = new URLSearchParams({ q: stay.address, limit: '5', lat: near[0], lon: near[1], zoom: '14', location_bias_scale: '0.3' });
    const d = await getJSON(`${PHOTON}?${p}`);
    const hit = (d.features || []).filter(f => isDoor(f.properties)).map(f => ({ at: [f.geometry.coordinates[1], f.geometry.coordinates[0]].map(round), type: f.properties.type || 'building' }))
      .find(h => km(h.at, near) <= DOOR_KM);
    return hit || { at: null, type: '' };
  }

  // when to look again: a place never looked up, or whose list is old; after a failure not before RETRY_MS. A failed one
  // keeps the list it had (tried: when it failed; without a list, the older entries have that in at)
  const placeDue = p => !p || (now() - (p.tried ?? (p.list ? 0 : p.at)) >= RETRY_MS &&
    (!p.list || now() - p.at >= (p.list.length ? KEEP_MS : EMPTY_MS)));
  // a door kept without its type is from before towns and districts were turned away: looked up once more
  const doorDue = d => !d || (!(d.found && d.type != null) && !(now() - d.tried < RETRY_MS));

  // every stay starting within AHEAD_DAYS that is not over: its door, then the sights around that, the ones not kept
  // yet; one at a time, a failed one again after RETRY_MS; while Overpass is down, only the doors, and the next pass
  // goes on with the sights
  let running = null;
  const stuck = new Set();  // places Overpass went away on: last in the next pass, so one it cannot answer never holds up the rest
  function prefetch(stays, today = new Date(now()).toISOString().slice(0, 10)) {
    if (running) return running;
    const until = new Date(Date.parse(today) + AHEAD_DAYS * 864e5).toISOString().slice(0, 10);
    const coming = (stays || []).filter(s => s.lat != null && s.what !== 'car' && (s.end || s.start) >= today && s.start <= until);
    running = (async () => {
      let places = 0, doors = 0;
      for (const s of coming) {
        if (s.spot === 'hotel' || !s.address) continue;
        const dk = doorKey(s), had = kept.doors[dk];
        if (!doorDue(had)) continue;
        try { kept.doors[dk] = { ...await lookUpDoor(s), found: true, when: now() }; doors++; }
        catch (e) { kept.doors[dk] = { at: null, when: now(), ...had, tried: now() }; log(`[sights] address of a stay in ${s.place || '?'}: ${e.message}`); }
        save();
      }
      const around = coming.map(s => { const at = door(s)?.at || [s.lat, s.lon]; return { s, at, k: keyOf(at) }; });
      for (const { s, at, k } of [...around.filter(x => !stuck.has(x.k)), ...around.filter(x => stuck.has(x.k))]) {
        const had = kept.places[k];
        if (!placeDue(had)) continue;
        try { kept.places[k] = { at: now(), list: await lookUpPlace(at) }; places++; stuck.delete(k); }
        catch (e) {
          if (/^overpass:|down until|resting/.test(e.message)) {  // a service away, not this place's fault: the next pass goes on
            if (/^overpass:/.test(e.message) && !/down until/.test(e.message)) stuck.add(k);
            log(`[sights] paused: ${e.message}`);
            break;
          }
          kept.places[k] = { ...had, tried: now(), failed: e.message };
          if (!had) kept.places[k].at = now();
          log(`[sights] ${s.place || k}: ${e.message}`);
        }
        save();
      }
      if (places || doors) log(`[sights] looked up ${places} place${places !== 1 ? 's' : ''} and ${doors} address${doors !== 1 ? 'es' : ''} of coming stays`);
    })().finally(() => { running = null; });
    return running;
  }

  // a walk through these points (door, stops, door) along the streets: { line: [[lat, lon], ...], km, legs: km of each
  // step }, or null
  const walk = pts => kept.walks[walkKey(pts)]?.line ? kept.walks[walkKey(pts)] : null;
  let walking = null;
  function prefetchWalks(list) {
    if (walking) return walking;
    walking = (async () => {
      let n = 0;
      for (const pts of list) {
        const k = walkKey(pts), had = kept.walks[k];
        if (had && (had.line || now() - had.at < RETRY_MS)) continue;
        try {
          const d = await getJSON(`${FOOT}${pts.map(p => `${(+p[1]).toFixed(5)},${(+p[0]).toFixed(5)}`).join(';')}?overview=full&geometries=geojson`);
          const r = d.routes?.[0];
          kept.walks[k] = r ? { at: now(), line: simplify(r.geometry.coordinates.map(([lon, lat]) => [lat, lon]), 0.00004).map(p => p.map(round)), km: Math.round(r.distance / 100) / 10,
              legs: (r.legs || []).map(l => Math.round(l.distance / 100) / 10) }
            : { at: now(), failed: d.code || 'no route' };
          n++;
        } catch (e) {
          kept.walks[k] = { at: now(), failed: e.message };
          log(`[sights] walking route: ${e.message}`);
          if (/resting/.test(e.message)) break;
        }
        save();
      }
      if (n) log(`[sights] looked up ${n} walk${n !== 1 ? 's' : ''}`);
    })().finally(() => { walking = null; });
    return walking;
  }

  // what was suggested on each day of a stay, for itinerary.js: the forecast has no days gone by, so a rainy one planned
  // again would come out as a dry one, and the days after it with it. { stops, wet, part, on: the day it was planned }
  const dayKey = (d, stay) => `${d}|${keyOf([stay.lat, stay.lon])}`;
  const days = {
    today: () => new Date(now()).toISOString().slice(0, 10),  // as the forecast's first day (prep.js)
    get: (d, stay) => kept.days[dayKey(d, stay)] || null,
    put(d, stay, day) {
      const k = dayKey(d, stay);
      if (JSON.stringify(kept.days[k]) === JSON.stringify(day)) return;
      kept.days[k] = day;
      const old = new Date(now() - DAYS_KEPT * 864e5).toISOString().slice(0, 10);
      for (const x of Object.keys(kept.days)) if (x.slice(0, 10) < old) delete kept.days[x];
      try { save(); } catch (e) { log(`[sights] ${e.message}`); }  // the page does without
    }
  };

  return { near, door, days, prefetch, walk, prefetchWalks };
}

module.exports = { create, sightsOf, kindOf, question, centreOf, walkKey, norm };
