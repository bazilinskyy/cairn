'use strict';
// The Today page's data (public/today.html, on your phone while you travel): the trip you are on, or the next one, and
// the one after it, whole, so the page can keep it and show any day of it without a connection. Which day it is, the
// phone decides: this computer may be time zones away. All times are local, where they happen.

const { landsAt } = require('./prep');
const itinerary = require('./itinerary');

const TRIPS = 2;
const minute = s => (/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d/.test(s || '') ? s.slice(0, 16).replace('T', ' ') : (s || '').slice(0, 10));  // a day alone when the time is not known

// coming: prep.js coming(); flights, groundTrips, airports: Cairn's lists; sights: sights.js (what is around a stay and
// where its door is), saved: your saved places, km: for the suggested days (none without sights); euros(price): a
// price in euros (spending.js)
function bundle(coming, { flights, groundTrips, airports, sights = null, saved = [], km = null, euros = () => null, now = new Date() }) {
  const byId = list => new Map(list.map(x => [x.id, x])), fl = byId(flights), gr = byId(groundTrips);
  const port = code => ({ code, name: airports[code]?.name || '', city: airports[code]?.city || code });
  const spot = (lat, lon) => (lat != null && lon != null ? [+(+lat).toFixed(5), +(+lon).toFixed(5)] : null);
  return {
    made: now.toISOString(),
    trips: coming.slice(0, TRIPS).map(t => withPlans(t, {
      id: t.id, name: t.name, start: t.start, end: t.end, countries: t.countries.map(c => c.cc),
      rides: [
        ...t.flights.map(f => {
          const x = fl.get(f.id) || {};
          return { mode: 'flight', at: minute(f.date), arrival: landsAt(x, airports) || '', number: f.flight_number || '', airline: f.airline || '',
            from: { ...port(f.from), city: f.from_city || port(f.from).city }, to: { ...port(f.to), city: f.to_city || port(f.to).city },
            booking: x.booking || '', seat: x.seat || '', checkin: f.checkin ? f.checkin.status : '',
            was: x.rescheduled_from && minute(x.rescheduled_from) !== minute(f.date) ? minute(x.rescheduled_from) : '' };  // tripmail: departure as first booked
        }),
        ...t.ground.map(g => {
          const x = gr.get(g.id) || {};
          return { mode: g.mode, at: minute(g.date), arrival: minute(x.arrival), number: x.service || '', booking: x.booking || '',
            // a stop put at your bed that night (ground.js bed_ends) is no place to send you to
            from: { name: g.from, at: (x.bed_ends || []).includes('from') ? null : spot(x.from_lat, x.from_lon) }, to: { name: g.to } };
        })].sort((a, b) => a.at.localeCompare(b.at)),
      beds: t.stays.map(s => ({ start: s.start, end: s.end || s.start, name: s.hotel || '', type: s.type || '', place: airportNight(s) ? `${port(s.place).city} airport` : s.place || '', country: s.country || '',
        address: s.address || '', provider: s.provider || '', code: bookingCode(s), at: s.spot === 'hotel' ? spot(s.lat, s.lon) : null,
        // whether you still pay there (tripmail, or you in the trip's table), how much, and that in euros for the sum
        paid: s.paid || '', price: s.price == null ? '' : String(s.price), eur: s.paid && s.paid !== 'paid' ? euros(s.price) : null,
        cancel: /^\d{4}/.test(s.cancel_by || '') ? s.cancel_by : '',  // until when cancelling is free, where the stay is
        ...(airportNight(s) && { airport: true, tip: s.tip || '' }) })),  // a night at the airport, and where to sleep there (tripmail)
      cars: t.cars.map(c => ({ start: c.start, end: c.end || c.start, name: c.type || 'Rental car', place: c.place || '', provider: c.provider || '', code: bookingCode(c),
        pickup: c.pickup || '', dropoff: c.dropoff || '', pickup_at: c.pickup_at || '', dropoff_at: c.dropoff_at || '',
        pickup_address: c.pickup_address || '', dropoff_address: c.dropoff_address || '' })),  // tripmail: when and where
      missing: t.missing.map(m => ({ kind: m.kind, text: m.text, when: m.when, from: m.from || '', to: m.to || '', todo: !!m.todo })),
      todos: t.todos.filter(d => d.start || d.deadline).map(d => ({ title: d.title, start: d.start, deadline: d.deadline })),
      weather: t.weather.map(w => ({ day: w.day, place: w.place, tmin: w.tmin, tmax: w.tmax, rain: w.rain, code: w.code }))
    }))
  };
  // each day's suggestion: what to see near that night's bed, as a walk from it (itinerary.js)
  function withPlans(t, out) {
    if (!sights || !km) return out;
    out.plans = itinerary.plan({ start: out.start, end: out.end, rides: out.rides, stays: t.stays, weather: t.weather }, { near: sights.near, door: sights.door, days: sights.days, km, saved });
    for (const p of Object.values(out.plans)) {  // the streets of the walk, once looked up: for its map, and how far it really is
      const w = sights.walk && sights.walk(itinerary.walkPoints(p));
      if (!w) continue;
      p.path = w.line, p.walk = w.km;
      if (w.legs?.length === p.stops.length + 1) { p.stops.forEach((s, i) => { s.km = w.legs[i]; }); p.back = w.legs[p.stops.length]; }
    }
    return out;
  }
}

// a stay's code as its site gave it; not the ones Cairn or tripmail made up for a stay without one (cs-…, manual-…, a
// trip doc's or a calendar's)
// a night your trip doc says you spend at an airport (tripmail, mail/airportnight.py): a bed of its own, no hotel
const airportNight = s => /^airport-[A-Z]{3}-/.test(s.code || '');
const bookingCode = s => (/^(?:[a-z]+-|\d{4}-\d\d-\d\d)/.test(s.code || '') ? '' : s.code || '');

module.exports = { bundle, bookingCode, airportNight };
