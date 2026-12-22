'use strict';
// Placing photos by hand (#place-photos): the library's photos with no place (/api/photos/unplaced), by day, with the
// albums they are in. Select one or many (a click, shift-click for a run, a day's or an album's at once), then place them
// in a town (search, or the town Cairn has you in that day), drag them onto the map at the exact spot, or put each at the
// spot of a photo with a place taken within half an hour of it (📍 on the photo: a camera beside the phone), or take them
// out of Cairn instead (a screenshot, a scan: nothing to place; Apple Photos keeps them). Each can be undone.
// The days come under the trip they fall in (trips.js), and each day offers the places Cairn has you in that day (or the
// day before and after) as one-click buttons: a click places the day's selected photos there, or all of the day's when
// none of them is selected; the trip's towns place a selection within the trip, and the panel offers the places of the
// selected photos' days and trips. Uses the page's globals (escapeHTML, fmtDate, BASEMAPS, prefs, toneMap, toast).

const PP_DAYS = 40;  // days drawn at a time
const ppDayOf = p => (p.t ? new Date(p.t * 1000).toISOString().slice(0, 10) : '');
const ppTripOf = day => (day && (pp.trips || []).find(t => t.start <= day && day <= t.end)) || null;
// a day's places to click: those of /api/photos/unplaced's choices, else the one town Cairn has you in
const ppChoices = day => pp.choices?.[day] || (pp.days[day] ? [pp.days[day]] : []);
const ppChip = (c, onclick, extra = '') => `<button class="btn btn-ghost pp-here${c.side ? ' pp-side-day' : ''}" onclick="${onclick}"
  title="${c.side ? 'Where Cairn has you the day before or after' : 'Where Cairn has you that day'}${extra}">📍 ${flagOf(c.cc || '')}${escapeHTML(c.name)}</button>`;
const ppRange = t => (t.start === t.end ? fmtDate(t.start) : `${fmtDate(t.start)} – ${fmtDate(t.end)}`);
let pp = null;       // { photos, albums, days, shown (filtered list), selected: Set, last: index, map, markers, undo: [] }

async function openPlacePhotos() {
  document.querySelectorAll('.tab[data-tab]').forEach(b => b.classList.toggle('active', b.dataset.tab === 'trips'));
  document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
  document.getElementById('tab-place-photos').classList.add('active');
  // #place-photos=nothing / =unlikely / =found: the page with that Google filter chosen (the monthly reminder's link)
  const asked = (/^#place-photos=(nothing|unlikely|found)$/.exec(location.hash) || [])[1] || '';
  pageAddress(location.hash.startsWith('#place-photos') ? location.hash : '#place-photos');
  const box = document.getElementById('pp-body');
  box.innerHTML = '<p class="sp-note">Gathering your photos with no place…</p>';
  const d = await fetch('/api/photos/unplaced').then(r => (r.ok ? r.json() : null)).catch(() => null);
  if (!d) { box.innerHTML = '<p class="sp-note">Could not load the photos.</p>'; return; }
  pp = { ...d, selected: new Set(), last: -1, limit: PP_DAYS, undo: pp?.undo || [], markers: null, map: pp?.map || null };
  window.scrollTo(0, 0);
  const years = [...new Set(d.photos.filter(p => p.t).map(p => new Date(p.t * 1000).getUTCFullYear()))].sort();
  const albumCount = new Map();
  d.photos.forEach(p => p.albums.forEach(a => albumCount.set(a, (albumCount.get(a) || 0) + 1)));
  box.innerHTML = `
    <div id="pp-auto" class="sp-note"></div>
    <div class="pp-bar">
      <b id="pp-count"></b>
      <select id="pp-album" aria-label="Album"><option value="">All albums</option><option value="none">Not in an album</option>${
        d.albums.map((a, i) => [a, i]).filter(([, i]) => albumCount.get(i)).sort((x, y) => x[0].localeCompare(y[0]))
          .map(([a, i]) => `<option value="${i}">${escapeHTML(a)} (${albumCount.get(i)})</option>`).join('')}</select>
      <select id="pp-year" aria-label="Year"><option value="">All years</option>${years.map(y => `<option>${y}</option>`).join('')}<option value="0">No date</option></select>
      <select id="pp-google" aria-label="Google" title="What Google's landmark detection made of them (once a month, on the 2nd)">
        <option value="">Google: all</option>
        <option value="nothing">Google found nothing (${d.photos.filter(p => p.google === 'none').length.toLocaleString()})</option>
        <option value="unlikely">Unlikely landmarks, not asked yet (${d.photos.filter(p => p.unlikely).length.toLocaleString()})</option>
        <option value="found">Google found a landmark, not placed (${d.photos.filter(p => p.google === 'found').length.toLocaleString()})</option>
      </select>
      <label class="pp-nearonly" title="Taken within half an hour of a photo with a place"><input type="checkbox" id="pp-nearonly"> Only 📍 near a photo with a place (<span id="pp-nearcount"></span>)</label>
      <button class="btn btn-ghost" onclick="ppSelectShown()">Select all shown</button>
      <button class="btn btn-ghost" onclick="ppClear()">Clear</button>
    </div>
    <div class="pp-cols">
      <div id="pp-grid"></div>
      <button class="btn btn-primary" id="pp-go" type="button" hidden onclick="document.querySelector('.pp-panel').scrollIntoView({ behavior: 'smooth' })"></button>
      <div class="pp-side">
        <div class="chart-section pp-panel">
          <div id="pp-sel">Nothing selected</div>
          <div id="pp-nearsel"></div>
          <div id="pp-removesel"></div>
          <div id="pp-choices"></div>
          <input id="pp-town" type="search" placeholder="Place them in a town…" autocomplete="off" aria-label="Town">
          <div id="pp-towns"></div>
          <p class="sp-note">${matchMedia('(pointer: coarse)').matches ? 'Or tap the map to place them at that exact spot; double-tap a photo to see it whole.'
            : `Or drag photos onto the map to place them at that exact spot (or click the map). Dragging a selected photo moves
            all of the selection; double-click a photo to see it whole.`}</p>
          <div id="pp-map" class="mini-map"></div>
          <div id="pp-undo"></div>
          <p class="sp-note">Places are kept in Cairn at once and written into Apple Photos on this Mac in the background.
            ${d.placed ? `${d.placed.toLocaleString()} placed so far.` : ''}</p>
          ${d.removed ? `<p class="sp-note">${d.removed.toLocaleString()} taken out of Cairn so far (still in Apple Photos).
            <button class="btn btn-ghost" onclick="ppRemoveAllBack()">Bring them all back</button></p>` : ''}
        </div>
      </div>
    </div>`;
  document.getElementById('pp-google').value = asked;
  document.getElementById('pp-album').onchange = document.getElementById('pp-year').onchange = document.getElementById('pp-nearonly').onchange =
    document.getElementById('pp-google').onchange = () => { pp.limit = PP_DAYS; ppFilter(); };
  let timer = null;
  document.getElementById('pp-town').oninput = e => { clearTimeout(timer); timer = setTimeout(() => ppTowns(e.target.value), 250); };
  ppMap();
  ppFilter();
  ppUndoBar();
  ppAuto();
}

// the ones Cairn can place by itself (/api/photos/auto): near a photo with a place, on a day all else puts you in one
// town, or on a day with no trip near it (where you lived then); kept in Cairn only (a guess), all taken back at once
async function ppAuto() {
  const a = await fetch('/api/photos/auto').then(r => (r.ok ? r.json() : null)).catch(() => null), box = document.getElementById('pp-auto');
  if (!a || !box) return;
  const n = x => x.toLocaleString();
  box.innerHTML = (a.total ? `Cairn can place ${n(a.total)} of these by itself: ${n(a.near)} taken within half an hour of a photo with a place, ` +
      `${n(a.day + a.between)} on days when all else puts you in one town (at that town)` +
      (a.home ? `, ${n(a.home)} on days with no trip near them (where you lived then)` : '') + `. Not batches copied or posted at once (their times are not when they were taken), ` +
      `and kept in Cairn only, not written into Photos. <button class="btn btn-ghost" onclick="ppAutoGo()">Place them</button> ` : '') +
    (a.placed ? `${n(a.placed)} placed by Cairn so far. <button class="btn btn-ghost" onclick="ppAutoGo(true)">Take them back</button>` : '');
}
async function ppAutoGo(undo) {
  const r = await fetch('/api/photos/auto', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ undo: !!undo }) })
    .then(x => (x.ok ? x.json() : null)).catch(() => null);
  if (!r) return toast('Could not place them');
  toast(undo ? `Took back ${r.removed.toLocaleString()} places` : `Placed ${r.placed.toLocaleString()} photos`);
  openPlacePhotos();
}

// the photos the filters leave, and the grid of them by day
function ppFilter() {
  const album = document.getElementById('pp-album').value, year = document.getElementById('pp-year').value, nearOnly = document.getElementById('pp-nearonly').checked;
  const google = document.getElementById('pp-google').value;
  const byGoogle = p => !google || (google === 'nothing' ? p.google === 'none' : google === 'found' ? p.google === 'found' : !!p.unlikely);
  pp.shown = pp.photos.filter(p => (album === '' || (album === 'none' ? !p.albums.length : p.albums.includes(+album))) && (!nearOnly || p.near) && byGoogle(p)
    && (year === '' || (year === '0' ? !p.t : p.t && new Date(p.t * 1000).getUTCFullYear() === +year)));
  pp.last = -1;
  ppDraw();
}

function ppDraw() {
  const grid = document.getElementById('pp-grid'), byDay = new Map();
  pp.shown.forEach((p, i) => { const d = p.t ? new Date(p.t * 1000).toISOString().slice(0, 10) : ''; if (!byDay.has(d)) byDay.set(d, []); byDay.get(d).push([p, i]); });
  const days = [...byDay.entries()], tripCount = new Map();
  days.forEach(([day, list]) => { const t = ppTripOf(day); if (t) tripCount.set(t.id, (tripCount.get(t.id) || 0) + list.length); });
  let lastTrip;
  grid.innerHTML = days.slice(0, pp.limit).map(([day, list]) => {
    const albums = [...new Set(list.flatMap(([p]) => p.albums))].map(a => pp.albums[a]);
    const near = list.filter(([p]) => p.near).length, trip = ppTripOf(day);
    let head = '';
    if ((trip?.id || null) !== (lastTrip === undefined ? undefined : lastTrip?.id || null)) {
      head = trip ? `<div class="pp-trip"><label><input type="checkbox" onchange="ppSelectTrip('${trip.id}', this.checked)"> <b>${escapeHTML(trip.name)}</b>
        · ${ppRange(trip)} · ${tripCount.get(trip.id).toLocaleString()} photo${tripCount.get(trip.id) > 1 ? 's' : ''}</label>
        ${trip.towns.length ? `<span class="pp-trip-towns">${trip.towns.map((c, k) => ppChip(c, `ppPlaceTrip('${trip.id}', ${k})`, '; places the selected photos of this trip')).join('')}</span>` : ''}</div>`
        : (day ? '<div class="pp-trip pp-notrip">Not on a trip</div>' : '');
      lastTrip = trip;
    }
    return `${head}<div class="pp-day" data-day="${day}">
      <div class="pp-day-head">
        <label><input type="checkbox" onchange="ppSelectDay('${day}', this.checked)"> <b>${day ? fmtDate(day) : 'No date'}</b> · ${list.length}</label>
        ${albums.length ? `<small>in ${albums.slice(0, 3).map(escapeHTML).join(', ')}${albums.length > 3 ? ` +${albums.length - 3}` : ''}</small>` : ''}
        ${ppChoices(day).map((c, k) => ppChip(c, `ppPlaceDay('${day}', ${k})`)).join('')}
        ${near ? `<button class="btn btn-ghost pp-here" title="Each where a photo with a place was taken within half an hour of it" onclick="ppPlaceDayNear('${day}')">📍 ${near} at nearby photos' spots</button>` : ''}
      </div>
      <div class="pp-thumbs">${list.map(([p, i]) => `<div class="pp-ph${pp.selected.has(p.id) ? ' sel' : ''}" data-id="${p.id}" data-i="${i}" draggable="true"
        title="${escapeHTML(p.name || '')}${p.t ? ' · ' + new Date(p.t * 1000).toISOString().slice(11, 16) : ''}${p.albums.length ? ' · ' + escapeHTML(p.albums.map(a => pp.albums[a]).join(', ')) : ''}">
        <img loading="lazy" src="/api/photos/unplaced/${p.id}/thumb" alt="">${p.video ? '<span class="pp-video">▶</span>' : ''}${p.near ? `<span class="pp-near" title="${ppNearText(p.near)}">📍</span>` : ''}</div>`).join('')}</div>
    </div>`;
  }).join('') + (days.length > pp.limit ? `<button class="btn btn-ghost" onclick="pp.limit += ${PP_DAYS}; ppDraw()">Show more days (${days.length - pp.limit} left)</button>` : '')
    + (!days.length ? '<p class="sp-note">No photos without a place here.</p>' : '');
  grid.querySelectorAll('.pp-ph').forEach(el => {
    el.onclick = e => ppClick(el, e);
    el.ondblclick = () => openPhoto(`/api/photos/unplaced/${el.dataset.id}/full`);
    el.ondragstart = e => {
      const ids = pp.selected.has(el.dataset.id) ? [...pp.selected] : [el.dataset.id];
      e.dataTransfer.setData('text/plain', JSON.stringify(ids));
      e.dataTransfer.effectAllowed = 'move';
    };
  });
  ppCount();
}

function ppClick(el, e) {
  const i = +el.dataset.i, id = el.dataset.id;
  if (e.shiftKey && pp.last >= 0) {  // a run, from the last clicked
    const [a, b] = [Math.min(pp.last, i), Math.max(pp.last, i)];
    pp.shown.slice(a, b + 1).forEach(p => pp.selected.add(p.id));
  } else if (pp.selected.has(id)) pp.selected.delete(id);
  else pp.selected.add(id);
  pp.last = i;
  ppMarks();
}
function ppSelectDay(day, on) {
  pp.shown.forEach(p => { if ((p.t ? new Date(p.t * 1000).toISOString().slice(0, 10) : '') === day) on ? pp.selected.add(p.id) : pp.selected.delete(p.id); });
  ppMarks();
}
function ppSelectTrip(id, on) {
  const t = (pp.trips || []).find(x => x.id === id);
  if (!t) return;
  pp.shown.forEach(p => { const d = ppDayOf(p); if (d && t.start <= d && d <= t.end) on ? pp.selected.add(p.id) : pp.selected.delete(p.id); });
  ppMarks();
}
// one of a trip's towns: the selected photos of that trip placed there
function ppPlaceTrip(id, k) {
  const t = (pp.trips || []).find(x => x.id === id), at = t?.towns[k];
  if (!at) return;
  const ids = pp.shown.filter(p => { const d = ppDayOf(p); return pp.selected.has(p.id) && d && t.start <= d && d <= t.end; }).map(p => p.id);
  if (!ids.length) return toast(`Select photos of this trip first (tick the trip or a day, or click photos)`, 'error');
  ppPlace(ids, at.lat, at.lon, at.name);
}
// the panel's places: those of the selected photos' days and trips, most used first; a click places the whole selection
function ppPanelChoices() {
  const box = document.getElementById('pp-choices');
  if (!box) return;
  const sel = pp.photos.filter(p => pp.selected.has(p.id)), seen = new Map();
  const add = (c, w) => { const k = c.name + '|' + (c.cc || ''); const o = seen.get(k); if (o) o.w += w; else seen.set(k, { ...c, side: 0, w }); };
  new Set(sel.map(ppDayOf)).forEach(d => ppChoices(d).forEach((c, i) => add(c, c.side ? 1 : 10 - i)));
  new Set(sel.map(p => ppTripOf(ppDayOf(p))).filter(Boolean)).forEach(t => t.towns.forEach(c => add(c, 1)));
  pp.panel = [...seen.values()].sort((a, b) => b.w - a.w).slice(0, 10);
  box.innerHTML = pp.panel.length ? `<p class="sp-note">Place ${sel.length > 1 ? 'them' : 'it'} where Cairn has you on ${sel.length > 1 ? 'those days' : 'that day'}:</p>`
    + pp.panel.map((c, k) => ppChip(c, `ppPlacePanel(${k})`)).join('') : '';
}
function ppPlacePanel(k) {
  const c = pp.panel?.[k];
  if (c && pp.selected.size) ppPlace([...pp.selected], c.lat, c.lon, c.name);
}
function ppSelectShown() { pp.shown.forEach(p => pp.selected.add(p.id)); ppMarks(); }
function ppClear() { pp.selected.clear(); ppMarks(); }
function ppMarks() {
  document.querySelectorAll('#pp-grid .pp-ph').forEach(el => el.classList.toggle('sel', pp.selected.has(el.dataset.id)));
  ppCount();
}
function ppCount() {
  document.getElementById('pp-count').textContent = `${pp.photos.length.toLocaleString()} photos with no place` +
    (pp.shown.length !== pp.photos.length ? ` · ${pp.shown.length.toLocaleString()} shown` : '');
  document.getElementById('pp-nearcount').textContent = pp.photos.filter(p => p.near).length.toLocaleString();
  const n = pp.selected.size, near = pp.photos.filter(p => p.near && pp.selected.has(p.id)).length;
  document.getElementById('pp-sel').innerHTML = n ? `<b>${n.toLocaleString()} selected</b>` : (matchMedia('(pointer: coarse)').matches ? 'Nothing selected: tap photos, or tick a day' : 'Nothing selected: click photos, shift-click for a run, or tick a day');
  const go = document.getElementById('pp-go');  // on a phone the panel is above the photos: back to it
  go.hidden = !n;
  go.textContent = `${n.toLocaleString()} selected · place ${n > 1 ? 'them' : 'it'} ↑`;
  document.getElementById('pp-nearsel').innerHTML = near ? `<button class="btn btn-ghost" onclick="ppPlaceNear(pp.photos.filter(p => p.near && pp.selected.has(p.id)).map(p => p.id))"
    title="Each where a photo with a place was taken within half an hour of it">📍 Place ${near === n ? (n > 1 ? 'them' : 'it') : `${near.toLocaleString()} of them`} at nearby photos' spots</button>` : '';
  document.getElementById('pp-removesel').innerHTML = n ? `<button class="btn btn-ghost pp-remove" onclick="ppRemove([...pp.selected])"
    title="Not placed anywhere and no longer listed here; Apple Photos keeps ${n > 1 ? 'them' : 'it'} as ${n > 1 ? 'they are' : 'it is'}">🗑 Remove ${n > 1 ? 'them' : 'it'} from Cairn</button>` : '';
  ppPanelChoices();
}
function ppNearText([, , min]) {
  return min === 0 ? 'A photo with a place was taken the same minute' : `A photo with a place was taken ${Math.abs(min)} min ${min > 0 ? 'after' : 'before'}`;
}

// towns by name (/api/towns): a click places the selection there
async function ppTowns(q) {
  const box = document.getElementById('pp-towns');
  if (q.trim().length < 2) { box.innerHTML = ''; return; }
  const list = await fetch(`/api/towns?q=${encodeURIComponent(q.trim())}`).then(r => (r.ok ? r.json() : [])).catch(() => []);
  box.innerHTML = list.slice(0, 8).map((t, i) => `<button class="btn btn-ghost pp-town" data-i="${i}">${flagOf(t.cc)}${escapeHTML(t.name)} <small>${escapeHTML(t.cc)}</small></button>`).join('');
  box.querySelectorAll('.pp-town').forEach(b => { b.onclick = () => {
    const t = list[+b.dataset.i];
    if (!pp.selected.size) return toast('Select photos first', 'error');
    ppPlace([...pp.selected], t.lat, t.lon, t.name);
  }; });
}

function ppPlaceDay(day, k = 0) {
  const at = ppChoices(day)[k];
  if (!at) return;
  const inDay = pp.shown.filter(p => ppDayOf(p) === day);
  const chosen = inDay.filter(p => pp.selected.has(p.id));
  ppPlace((chosen.length ? chosen : inDay).map(p => p.id), at.lat, at.lon, at.name);
}

function ppPlaceDayNear(day) {
  const inDay = pp.shown.filter(p => p.near && ppDayOf(p) === day);
  const chosen = inDay.filter(p => pp.selected.has(p.id));
  ppPlaceNear((chosen.length ? chosen : inDay).map(p => p.id));
}

// placed: gone from the list, a dot on the map, and a line to undo it
async function ppPlace(ids, lat, lon, name) {
  if (!ids.length) return;
  const r = await fetch('/api/photos/place', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids, lat, lon, name }) })
    .then(x => (x.ok ? x.json() : null)).catch(() => null);
  if (!r) return toast('Could not place them', 'error');
  const marker = L.circleMarker([lat, lon], { radius: 7, color: '#fff', weight: 1.5, fillColor: mapVar('--photo'), fillOpacity: 0.9 })
    .bindTooltip(`${ids.length} photo${ids.length > 1 ? 's' : ''}${name ? ` · ${escapeHTML(name)}` : ''}`).addTo(pp.markers);
  ppPlaced(ids, name || `${lat.toFixed(4)}, ${lon.toFixed(4)}`, marker);
  toast(`Placed ${ids.length} photo${ids.length > 1 ? 's' : ''}${name ? ` in ${name}` : ' on the map'}`);
}
// each at the spot of the photo with a place taken nearest in time to it
async function ppPlaceNear(ids) {
  if (!ids.length) return;
  const r = await fetch('/api/photos/place', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids, near: true }) })
    .then(x => (x.ok ? x.json() : null)).catch(() => null);
  if (!r) return toast('Could not place them', 'error');
  const set = new Set(ids), marker = L.layerGroup().addTo(pp.markers), spots = new Map();
  pp.photos.filter(p => set.has(p.id) && p.near).forEach(p => { const k = p.near[0] + ',' + p.near[1]; spots.set(k, [p.near, (spots.get(k)?.[1] || 0) + 1]); });
  spots.forEach(([[lat, lon], n]) => L.circleMarker([lat, lon], { radius: 6, color: '#fff', weight: 1.5, fillColor: mapVar('--photo'), fillOpacity: 0.9 })
    .bindTooltip(`${n} photo${n > 1 ? 's' : ''} · near a photo with a place`).addTo(marker));
  if (spots.size) pp.map.fitBounds(L.latLngBounds([...spots.values()].map(([at]) => at)), { maxZoom: 12, padding: [20, 20] });
  ppPlaced(ids, "at nearby photos' spots", marker);
  toast(`Placed ${r.placed} photo${r.placed !== 1 ? 's' : ''} at nearby photos' spots`);
}
// out of Cairn, not placed: gone from the list, a line to undo it
async function ppRemove(ids) {
  if (!ids.length) return;
  const r = await fetch('/api/photos/remove', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) })
    .then(x => (x.ok ? x.json() : null)).catch(() => null);
  if (!r) return toast('Could not remove them', 'error');
  ppPlaced(ids, 'removed from Cairn', null, 'remove');
  toast(`Removed ${ids.length} photo${ids.length > 1 ? 's' : ''} from Cairn (still in Apple Photos)`);
}
async function ppRemoveAllBack() {
  const r = await fetch('/api/photos/remove', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ all: true, undo: true }) })
    .then(x => (x.ok ? x.json() : null)).catch(() => null);
  if (!r) return toast('Could not bring them back', 'error');
  toast(`Brought back ${r.back.toLocaleString()} photos`);
  pp.undo = pp.undo.filter(u => u.kind !== 'remove');
  openPlacePhotos();
}
function ppPlaced(ids, name, marker, kind = 'place') {
  const gone = new Set(ids), photos = pp.photos.filter(p => gone.has(p.id));
  pp.photos = pp.photos.filter(p => !gone.has(p.id));
  ids.forEach(id => pp.selected.delete(id));
  pp.undo.unshift({ ids, photos, name, marker, kind });
  pp.undo = pp.undo.slice(0, 10);
  const keep = new Set(pp.shown.map(p => p.id));
  pp.shown = pp.photos.filter(p => keep.has(p.id));
  ppDraw();
  ppUndoBar();
}

async function ppUndo(i) {
  const u = pp.undo[i];
  if (!u) return;
  const r = await fetch(u.kind === 'remove' ? '/api/photos/remove' : '/api/photos/place', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids: u.ids, undo: true }) }).then(x => (x.ok ? x.json() : null)).catch(() => null);
  if (!r) return toast('Could not undo', 'error');
  pp.photos = [...pp.photos, ...u.photos].sort((a, b) => (a.t || 0) - (b.t || 0));
  if (u.marker) pp.markers.removeLayer(u.marker);
  pp.undo.splice(i, 1);
  ppFilter();
  ppUndoBar();
}

function ppUndoBar() {
  const box = document.getElementById('pp-undo');
  if (box) box.innerHTML = pp.undo.length ? '<p><b>Just now</b></p>' + pp.undo.map((u, i) =>
    `<p><small>${u.ids.length} photo${u.ids.length > 1 ? 's' : ''} · ${escapeHTML(u.name)}</small> <button class="btn btn-ghost" onclick="ppUndo(${i})">Undo</button></p>`).join('') : '';
}

// the map: photos dropped on it are placed where they fall
function ppMap() {
  if (pp.map) { pp.map.remove(); pp.map = null; }
  const el = document.getElementById('pp-map');
  el.dataset.basemap = BASEMAPS[prefs.basemap] ? prefs.basemap : 'auto';
  pp.map = L.map(el, { zoomControl: true, worldCopyJump: true }).setView([48, 15], 4);
  toneMap(pp.map);
  addBasemap(pp.map);
  pp.markers = L.layerGroup().addTo(pp.map);
  pp.undo.forEach(u => u.marker && u.marker.addTo(pp.markers));
  pp.map.on('click', e => {  // where there is no dragging (a phone): the selection to the spot tapped, asked first
    const n = pp.selected.size, at = e.latlng.wrap();
    if (!n) return;
    const b = document.createElement('button');
    b.className = 'btn btn-primary';
    b.textContent = `Place ${n.toLocaleString()} photo${n > 1 ? 's' : ''} here`;
    b.onclick = () => { pp.map.closePopup(); ppPlace([...pp.selected], at.lat, at.lng, ''); };
    L.popup().setLatLng(e.latlng).setContent(b).openOn(pp.map);
  });
  el.addEventListener('dragover', e => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; el.classList.add('pp-drop'); });
  el.addEventListener('dragleave', () => el.classList.remove('pp-drop'));
  el.addEventListener('drop', e => {
    e.preventDefault();
    el.classList.remove('pp-drop');
    let ids = [];
    try { ids = JSON.parse(e.dataTransfer.getData('text/plain')); } catch (_) { return; }
    const at = pp.map.mouseEventToLatLng(e);
    ppPlace(ids, at.lat, at.lng, '');
  });
  setTimeout(() => pp.map && pp.map.invalidateSize(), 50);
}

window.addEventListener('load', () => {
  document.querySelectorAll('.tab[data-tab]').forEach(b => b.addEventListener('click', () => {
    if (location.hash.startsWith('#place-photos')) history.replaceState(null, '', location.pathname + location.search);
  }));
  if (location.hash.startsWith('#place-photos')) setTimeout(openPlacePhotos, 500);
});
