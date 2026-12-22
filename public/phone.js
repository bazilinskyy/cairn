'use strict';
// Cairn on a phone without a browser around it: photos open over the page (a new window has no way back), a file goes to
// the phone's share sheet (Save to Files, AirDrop, ...), and the bar at the top names the page once its title has
// scrolled away. On a computer all of it stays as it was: new tabs and downloads.

const installed = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
const onPhone = () => installed() || matchMedia('(max-width: 700px)').matches;

// --- Photos ---

const PHOTO_URL = /^\/api\/photos\/(?:unplaced\/)?[^/]+\/full$/;
let viewer = null, viewed = [], viewedAt = 0;

function openPhoto(url, all = [url]) {
  if (!onPhone()) return window.open(url, '_blank', 'noopener');
  if (!viewer) {
    viewer = document.createElement('div');
    viewer.className = 'viewer';
    viewer.hidden = true;
    viewer.setAttribute('role', 'dialog');
    viewer.setAttribute('aria-label', 'Photo');
    viewer.innerHTML = '<div data-stage></div><p></p><button type="button" data-close aria-label="Close">✕</button><button type="button" data-share>Share</button>' +
      '<button type="button" data-step="-1" aria-label="Previous photo">‹</button><button type="button" data-step="1" aria-label="Next photo">›</button>';
    document.body.append(viewer);
    viewer.addEventListener('click', e => {
      const b = e.target.closest('button');
      if (b?.dataset.step) stepPhoto(+b.dataset.step);
      else if (b && 'share' in b.dataset) sharePhoto();
      else if (b || e.target === viewer) history.back();  // closes it (closePhoto), as swiping back does
    });
    let from = null;  // a swipe to the side: the next photo; not while zoomed in, nor from the edge (the phone's own Back)
    viewer.addEventListener('touchstart', e => {
      const t = e.touches[0];
      from = e.touches.length === 1 && (window.visualViewport?.scale || 1) < 1.05 && t.clientX > 24 ? [t.clientX, t.clientY] : null;
    }, { passive: true });
    viewer.addEventListener('touchend', e => {
      const t = e.changedTouches[0], dx = from ? t.clientX - from[0] : 0;
      if (Math.abs(dx) > 50 && Math.abs(dx) > 2 * Math.abs(t.clientY - from[1])) stepPhoto(dx < 0 ? 1 : -1);
      from = null;
    });
    document.addEventListener('keydown', e => {
      if (viewer.hidden) return;
      if (e.key === 'Escape') history.back();
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') stepPhoto(e.key === 'ArrowLeft' ? -1 : 1);
    });
  }
  viewed = all;
  viewedAt = Math.max(0, all.indexOf(url));
  if (viewer.hidden) history.pushState({ ...history.state, viewer: true }, '');
  viewer.hidden = false;
  showPhoto();
  viewer.querySelector('[data-close]').focus({ preventScroll: true });
}

function showPhoto() {
  const url = viewed[viewedAt], stage = viewer.querySelector('[data-stage]'), note = viewer.querySelector('p');
  const count = () => { note.textContent = viewed.length > 1 ? `${viewedAt + 1} of ${viewed.length}` : ''; };
  const img = new Image(), mine = () => img.isConnected || stage.contains(img);
  note.textContent = 'Loading…';
  img.alt = '';
  img.onload = () => mine() && count();
  img.onerror = () => {  // no picture: a video, which comes as itself
    if (!mine()) return;
    const v = document.createElement('video');
    Object.assign(v, { src: url, controls: true, playsInline: true, autoplay: true });
    v.onloadedmetadata = count;
    v.onerror = () => { if (v.isConnected) note.textContent = 'This one could not be shown'; };
    stage.replaceChildren(v);
  };
  stage.replaceChildren(img);
  img.src = url;
  viewer.querySelector('[data-step="-1"]').hidden = viewedAt === 0;
  viewer.querySelector('[data-step="1"]').hidden = viewedAt >= viewed.length - 1;
}

function stepPhoto(by) {
  if (!viewed[viewedAt + by]) return;
  viewedAt += by;
  showPhoto();
}

// Back closed it: true when there was one to close
function closePhoto() {
  if (!viewer || viewer.hidden) return false;
  viewer.hidden = true;
  viewer.querySelector('[data-stage]').replaceChildren();
  return true;
}

async function sharePhoto() {
  const url = viewed[viewedAt];
  const blob = await fetch(url).then(r => (r.ok ? r.blob() : null)).catch(() => null);
  if (!blob) return toast('Could not get this photo', 'error');
  saveFile(blob, `cairn-photo.${{ 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'image/png': 'png' }[blob.type] || 'jpg'}`);
}

// --- Files ---

// A file made or fetched: to the share sheet from the home screen's Cairn, else a download. The sheet opens only just
// after a tap; when making the file took longer, a button asks for one.
async function saveFile(blob, name) {
  const file = new File([blob], name, { type: blob.type || 'application/octet-stream' });
  if (installed() && navigator.canShare?.({ files: [file] })) {
    const share = () => navigator.share({ files: [file] });
    try { return await share(); } catch (e) {
      if (e.name === 'AbortError') return;  // closed without choosing
      if (e.name === 'NotAllowedError') return offerFile(name, share);
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60e3);
}

function offerFile(name, share) {
  const box = document.createElement('div');
  box.className = 'modal-backdrop open';
  box.innerHTML = `<div class="modal" role="dialog" aria-label="File ready"><h3>Ready</h3><p>${escapeHTML(name)}</p><div class="modal-actions">` +
    '<button class="btn btn-ghost" type="button">Cancel</button><button class="btn btn-primary" type="button" data-share>Save or share</button></div></div>';
  box.addEventListener('click', e => {
    if (e.target.closest('[data-share]')) share().catch(err => { if (err.name !== 'AbortError') toast(`Could not share it: ${err.message}`, 'error'); });
    if (e.target === box || e.target.closest('button')) box.remove();
  });
  document.body.append(box);
}

async function fetchFile(url) {
  toast('Getting the file…');
  const r = await fetch(url).catch(() => null);
  if (!r?.ok) return toast('Could not get the file', 'error');
  const name = (r.headers.get('Content-Disposition') || '').match(/filename="?([^";]+)/)?.[1] || new URL(url, location.href).pathname.split('/').pop() || 'cairn';
  saveFile(await r.blob(), name);
}

// every link to a photo, a file or a page of Cairn's own that would leave this window (before Leaflet, which keeps the
// clicks in its popups to itself)
document.addEventListener('click', e => {
  const a = e.target.closest?.('a[href]');
  if (!a || e.defaultPrevented || e.metaKey || e.ctrlKey || a.origin !== location.origin || !onPhone()) return;
  if (PHOTO_URL.test(a.pathname)) {
    e.preventDefault();
    const strip = a.closest('.story-strip, .climb-photos') || a.parentElement;
    openPhoto(a.pathname, [...new Set([...strip.querySelectorAll('a[href]')].map(x => x.pathname).filter(p => PHOTO_URL.test(p)))]);
  } else if (installed() && a.hasAttribute('download')) {
    e.preventDefault();
    fetchFile(a.href);
  } else if (installed() && a.target === '_blank') {
    e.preventDefault();
    location.href = a.href;
  }
}, true);

// --- The bar at the top ---

// the page's title, in the bar once the one on the page has scrolled out of sight
function barTitle() {
  const page = document.querySelector('.tab-content.active'), bar = document.getElementById('app-title');
  if (!page || !bar) return;
  const tab = page.id.slice(4), own = document.querySelector(`.tab[data-tab="${tab}"]`);
  if (own) { bar.textContent = own.textContent.replace(/^\+\s*/, '').trim(); return; }
  const h = page.querySelector('.sp-head h2'), hidden = h && !h.offsetParent;  // a trip with a cover has its name on that
  const seen = hidden ? page.querySelector('.th-text h1') : h;
  bar.textContent = seen && seen.getBoundingClientRect().bottom < document.querySelector('body > nav').getBoundingClientRect().bottom ? h.textContent.trim() : '';
}
