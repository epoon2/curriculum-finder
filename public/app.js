/*
  The Curriculum Finder page: asks /api/session whether this browser is signed in
  (showing the staff password form if not), then loads the library from /api/library
  (private, staff sign-in only), searches it as you type, and turns pictures (chosen,
  pasted or dropped) into a search through /api/read-image. After the library, it loads the
  PDFs' text from /api/text (if it has been uploaded) to search inside the PDFs too;
  a card found that way shows the page and the line that matched, and Open PDF
  opens at that page. Everything is built with textContent, never innerHTML, so
  nothing in the library, the PDFs' text or the reader's reply can run as code here.
*/
import { buildIndex, search, terms, queryFromReadings, docLink, addTextDocs, finishText, findInside } from './search.js';

const PAGE = 25;
const MAX_EDGE = 2000;           // images are shrunk to this long edge before upload
const TYPE_LABELS = {
  'PK': 'PK', 'FO': 'FO', 'GF': 'GF', 'WOB - Chapters': 'WOB chapters', 'WOB - Complete': 'Whole WOBs',
};
const EXAMPLES = ['adding fractions with unlike denominators', 'long division', 'slope of a line',
  'percent of change', 'telling time', 'counting coins', 'PK-0186'];

const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children) if (c != null) node.append(c);
  return node;
};

const state = { index: null, results: [], shown: 0, boostTags: [], pdfs: new Set(),
  platform: 'the curriculum system', docUrl: '', textDocs: 0,
  open: false,             // the finder is showing (signed in)
  password: false };       // the finder's own password sign-in is switched on
const TEXT_BATCH = 40;           // documents' text indexed per step, so typing stays smooth

async function loadLibrary() {
  const res = await fetch('api/library', { credentials: 'same-origin' });
  const isJson = (res.headers.get('content-type') || '').includes('json');
  if (!res.ok || !isJson) {
    const said = isJson ? (await res.json().catch(() => ({}))).error : '';
    throw new Error(said || 'The library could not be loaded. Reload the page (your sign-in may have expired).');
  }
  const lib = await res.json();
  state.index = buildIndex(lib.documents);
  // The center's own names travel in the (private) library, not in this code.
  if (typeof lib.platform === 'string' && lib.platform.trim()) state.platform = lib.platform.trim();
  if (typeof lib.docUrl === 'string') state.docUrl = lib.docUrl;
  if (typeof lib.center === 'string' && lib.center.trim()) $('center').textContent = lib.center.trim() + ' · ';
  const when = /(\d+_\d+_\d{4})/.exec(lib.source || '');
  $('libinfo').textContent = `${lib.documents.length.toLocaleString()} documents` +
    (when ? `, exported from ${state.platform} on ${when[1].replace(/_/g, '/')}` : '');
  setUpFilters();
}

// The codes with a PDF in the finder's private storage. If that isn't set up, or the list
// can't be fetched, the cards simply have no "Open PDF" link.
async function loadPdfCodes() {
  try {
    const res = await fetch('api/pdfs', { credentials: 'same-origin' });
    if (!res.ok || !(res.headers.get('content-type') || '').includes('json')) return;
    const { codes } = await res.json();
    state.pdfs = new Set(Array.isArray(codes) ? codes : []);
  } catch { return; }
  if (!state.pdfs.size || !state.results.length) return;
  const had = state.shown;              // redraw the cards already showing, now with the links
  state.shown = 0;
  do render(); while (state.shown < had && state.shown < state.results.length);
}

// The PDFs' text, gzipped (/api/text), unzipped here and added to the index a batch at
// a time. Without it (not uploaded yet, an old browser, a dropped sign-in) the page
// simply searches the library as before.
async function loadText() {
  if (typeof DecompressionStream !== 'function' || !state.index) return;
  try {
    const res = await fetch('api/text', { credentials: 'same-origin' });
    if (!res.ok || !res.body || (res.headers.get('content-type') || '').includes('html')) return;
    const unzipped = new Response(res.body.pipeThrough(new DecompressionStream('gzip')));
    const pages = (await unzipped.json()).documents;
    if (!pages || typeof pages !== 'object') return;
    const codes = Object.keys(pages);
    for (let i = 0; i < codes.length; i += TEXT_BATCH) {
      addTextDocs(state.index, pages, codes.slice(i, i + TEXT_BATCH));
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    state.textDocs = finishText(state.index);
  } catch { return; }
  if (!state.textDocs) return;
  $('libinfo').append(` · searching inside ${state.textDocs.toLocaleString()} PDF${state.textDocs === 1 ? '' : 's'}`);
  if ($('q').value.trim()) run();       // the search showing now, with the text too
}

function setUpFilters() {
  const boxes = $('typeBoxes');
  const order = Object.keys(TYPE_LABELS);
  const types = [...state.index.types].sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99));
  for (const t of types) {
    const id = 'type-' + t.replace(/\W+/g, '-');
    boxes.append(el('label', { for: id, class: 'check' },
      el('input', { type: 'checkbox', id, value: t, onchange: run }), TYPE_LABELS[t] || t));
  }
  for (const t of state.index.tags) $('tag').append(el('option', { value: t }, t));
  for (const l of state.index.levels) $('level').append(el('option', { value: l }, l));
  $('tag').addEventListener('change', run);
  $('level').addEventListener('change', run);
  for (const ex of EXAMPLES) {
    $('examples').append(el('button', { type: 'button', class: 'chip', onclick: () => { $('q').value = ex; run(); } }, ex));
  }
}

function filters() {
  return {
    types: [...document.querySelectorAll('#typeBoxes input:checked')].map((i) => i.value),
    tag: $('tag').value,
    level: $('level').value,
  };
}

function run() {
  if (!state.index) return;
  const q = $('q').value.trim();
  const f = filters();
  const active = q || f.types.length || f.tag || f.level;
  $('welcome').hidden = Boolean(active || state.boostTags.length);
  if (!active && !state.boostTags.length) {
    state.results = [];
    render();
    $('status').textContent = '';
    return;
  }
  state.results = search(state.index, q, { ...f, boostTags: state.boostTags, limit: 500 });
  state.shown = 0;
  render();
  const n = state.results.length;
  $('status').textContent = n ? `${n === 500 ? '500+' : n} match${n === 1 ? '' : 'es'}` +
    (q ? '' : ' (no words: filters only, in code order)') :
    'No matches. Try fewer or simpler words, or clear the filters.';
}

function render() {
  const list = $('results');
  if (state.shown === 0) list.replaceChildren();
  const next = state.results.slice(state.shown, state.shown + PAGE);
  for (const r of next) list.append(card(r));
  state.shown += next.length;
  $('more').hidden = state.shown >= state.results.length;
}

// Title or skills text with the searched words marked.
function marked(text, matched) {
  const frag = document.createDocumentFragment();
  for (const part of String(text).split(/(\s+)/)) {
    const hit = part.trim() && terms(part).some((t) => matched.has(t));
    frag.append(hit ? el('mark', {}, part) : part);
  }
  return frag;
}

function card(result) {
  const doc = result.doc;
  const matched = new Set(result.matched);
  // Found (partly) in the PDF's own words: which page, and the line that shows it.
  const found = (result.inside || []).length ? findInside(state.index, doc, result.matched) : null;
  const link = docLink(doc, state.docUrl);
  const testPrep = /-TP$/.test(doc.code);
  const meta = [TYPE_LABELS[doc.type] || doc.type, doc.level, doc.pages ? `${doc.pages} page${doc.pages === 1 ? '' : 's'}` : '',
    testPrep ? 'Test Prep version' : ''].filter(Boolean).join(' · ');
  const copy = el('button', { type: 'button', class: 'link', title: 'Copy the code' }, 'Copy code');
  copy.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(doc.code); copy.textContent = 'Copied'; }
    catch { copy.textContent = doc.code; }
    setTimeout(() => { copy.textContent = 'Copy code'; }, 1500);
  });
  return el('li', { class: 'card' },
    el('div', { class: 'head' },
      el('span', { class: 'code' }, doc.code),
      el('h3', {}, marked(doc.title, matched))),
    el('p', { class: 'meta' }, meta),
    doc.skills ? el('p', { class: 'skills' }, marked(doc.skills, matched)) : null,
    (doc.tags || []).length ? el('p', { class: 'tags' }, ...doc.tags.map((t) => el('span', { class: 'tag' }, t))) : null,
    found ? el('p', { class: 'inside' }, el('span', { class: 'page' }, `Page ${found.page}:`), ' ',
      marked(found.snippet, matched)) : null,
    el('p', { class: 'actions' },
      // The PDF from the finder's private storage (/api/pdf/<code>, staff sign-in only),
      // at the page that matched when the search found it inside (#page= is the
      // browser's own PDF viewer's way to open at a page).
      state.pdfs.has(String(doc.code).toUpperCase())     // the bucket's keys are upper case
        ? el('a', { href: '/api/pdf/' + encodeURIComponent(doc.code) + (found ? `#page=${found.page}` : ''),
          target: '_blank', rel: 'noopener' }, found ? `Open PDF at page ${found.page}` : 'Open PDF') : null,
      link ? el('a', { href: link, target: '_blank', rel: 'noopener noreferrer' }, `Open in ${state.platform}`)
        : el('span', { class: 'muted' }, `Look up ${doc.code} in ${state.platform}`),
      copy));
}

/* --- image search --------------------------------------------------------------- */
/*
  Up to MAX_IMAGES pictures at once, from the file picker, Ctrl+V, the Paste image
  button or a drop. Each is shrunk here and read on its own (two at a time), so one
  bad photo doesn't spoil the rest. One new picture searches for itself; several
  added together search all together. Clicking a picture searches just that one.
*/
const MAX_IMAGES = 6;
const READERS_AT_ONCE = 2;
let nextShot = 1;
state.shots = [];       // { id, url, file, status: reading|done|error, reading, error }
state.active = null;    // the picture the search is for: an id, 'all', or null

const imageFiles = (list) => [...(list || [])].filter((f) => f && /^image\//.test(f.type || ''));

async function shrink(file) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';              // transparent PNGs read better on white
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('The image could not be read.'));
    reader.readAsDataURL(blob);
  });
  return String(dataUrl).split(',')[1];
}

// At most READERS_AT_ONCE readings run at the same time; the rest wait their turn.
let running = 0;
const waiting = [];
function schedule(task) {
  return new Promise((resolve) => {
    const start = () => {
      running++;
      task().finally(() => { running--; resolve(); const next = waiting.shift(); if (next) next(); });
    };
    if (running < READERS_AT_ONCE) start(); else waiting.push(start);
  });
}

async function readShot(shot) {
  if (!state.shots.includes(shot)) return;           // removed while waiting
  try {
    const data = await shrink(shot.file);
    const res = await fetch('api/read-image', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mediaType: 'image/jpeg', data }),
    });
    const type = res.headers.get('content-type') || '';
    if (!type.includes('json')) throw new Error('Your sign-in may have expired. Reload the page and try again.');
    const reply = await res.json();
    if (res.status === 401 && state.password) {      // the 30 days ran out, or the password was changed
      showSignIn('Your sign-in has ended. Sign in again, then add the picture again.');
      throw new Error('Sign in again, then add this picture again.');
    }
    if (!res.ok) throw new Error(reply.error || 'The image could not be read.');
    shot.reading = reply.reading;
    shot.status = 'done';
  } catch (err) {
    shot.status = 'error';
    shot.error = err.message || 'The image could not be read.';
  }
  shot.file = null;
  renderShots();
}

function addImages(list) {
  if (!state.open) return;             // the sign-in form is showing
  const files = imageFiles(list);
  if (!files.length) { $('status').textContent = 'That is not an image.'; return; }
  const room = MAX_IMAGES - state.shots.length;
  if (room <= 0) {
    $('status').textContent = `Up to ${MAX_IMAGES} images at a time. Remove one, or clear them, first.`;
    return;
  }
  const added = files.slice(0, room).map((file) => ({
    id: nextShot++, file, url: URL.createObjectURL(file), status: 'reading', reading: null, error: '' }));
  state.shots.push(...added);
  $('status').textContent = files.length > room ? `Only the first ${room} were added (up to ${MAX_IMAGES} at a time).` : '';
  renderShots();
  Promise.all(added.map((shot) => schedule(() => readShot(shot)))).then(() => {
    const ok = added.filter((s) => state.shots.includes(s) && s.reading && s.reading.readable);
    if (ok.length === 1) choose(ok[0].id);
    else if (ok.length > 1) choose('all');
  });
}

async function pasteFromClipboard() {
  if (!navigator.clipboard || !navigator.clipboard.read) {
    $('status').textContent = 'Press Ctrl+V (⌘V on a Mac) to paste an image.';
    return;
  }
  try {
    const files = [];
    for (const item of await navigator.clipboard.read()) {
      const type = item.types.find((t) => t.startsWith('image/'));
      if (type) files.push(new File([await item.getType(type)], 'pasted image', { type }));
    }
    if (files.length) addImages(files);
    else $('status').textContent = 'There is no image on the clipboard. Copy one first.';
  } catch {
    $('status').textContent = 'The browser did not allow reading the clipboard. Press Ctrl+V (⌘V on a Mac) instead.';
  }
}

function clipboardImages(data) {
  if (!data) return [];
  const files = imageFiles(data.files);
  if (files.length) return files;
  return [...(data.items || [])].filter((i) => i.kind === 'file' && /^image\//.test(i.type))
    .map((i) => i.getAsFile()).filter(Boolean);
}

/** Search for one picture (its id), all of them ('all'), or none (null). */
function choose(which) {
  const readable = state.shots.filter((s) => s.reading && s.reading.readable);
  const picked = which === 'all' ? readable : readable.filter((s) => s.id === which);
  if (!picked.length) { state.active = null; state.boostTags = []; renderShots(); return; }
  state.active = picked.length === 1 ? picked[0].id : 'all';
  const readings = picked.map((s) => s.reading);
  state.boostTags = [...new Set(readings.flatMap((r) => r.topics || []))];
  $('q').value = queryFromReadings(readings);
  renderShots();
  run();
}

function removeShot(id) {
  const shot = state.shots.find((s) => s.id === id);
  if (!shot) return;
  URL.revokeObjectURL(shot.url);
  state.shots = state.shots.filter((s) => s !== shot);
  if (!state.shots.length) { clearImages(); return; }
  if (state.active === id || state.active === 'all') choose('all');   // whatever is left
  else renderShots();
}

function clearImages() {
  for (const s of state.shots) URL.revokeObjectURL(s.url);
  state.shots = [];
  state.active = null;
  state.boostTags = [];
  renderShots();
  run();
}

function shotCard(shot, n) {
  const r = shot.reading;
  const readable = Boolean(r && r.readable);
  const active = state.active === shot.id || (state.active === 'all' && readable);
  const text = shot.status === 'reading' ? 'Reading…'
    : shot.status === 'error' ? shot.error
    : readable ? (r.summary || 'Read the image.')
    : 'No math found in this picture. Try a clearer or closer photo.';
  const pick = () => choose(shot.id);
  const img = el('img', { src: shot.url, alt: `Picture ${n}` });
  const chips = readable ? el('div', { class: 'chips' },
    ...(r.topics || []).map((t) => el('span', { class: 'chip tag' }, t)),
    ...(r.skills || []).map((skill) => el('button', { type: 'button', class: 'chip', title: 'Search just this skill',
      onclick: () => { state.active = null; state.boostTags = r.topics || []; $('q').value = skill; renderShots(); run(); } },
    skill))) : null;
  return el('li', { class: 'shot' + (active ? ' active' : '') + (shot.status === 'error' ? ' failed' : '') },
    readable ? el('button', { type: 'button', class: 'shot-pick', title: 'Search for this picture', onclick: pick }, img) : img,
    el('div', { class: 'shot-body' },
      readable ? el('button', { type: 'button', class: 'link shot-text', title: 'Search for this picture', onclick: pick }, text)
        : el('p', { class: 'shot-text' }, text),
      chips),
    el('button', { type: 'button', class: 'shot-remove', title: 'Remove this picture', 'aria-label': `Remove picture ${n}`,
      onclick: () => removeShot(shot.id) }, '×'));
}

function renderShots() {
  $('reading').hidden = !state.shots.length;
  $('readings').replaceChildren(...state.shots.map((s, i) => shotCard(s, i + 1)));
  const readable = state.shots.filter((s) => s.reading && s.reading.readable).length;
  const reading = state.shots.filter((s) => s.status === 'reading').length;
  $('searchAll').hidden = readable < 2;
  $('searchAll').setAttribute('aria-pressed', String(state.active === 'all'));
  $('readingNote').textContent = reading ? `Reading ${reading} picture${reading === 1 ? '' : 's'}…`
    : readable > 1 ? 'Click a picture to search for just that one.' : '';
}

/* --- wiring ------------------------------------------------------------------- */

let timer = 0;
function wire() {
  $('searchForm').addEventListener('submit', (e) => { e.preventDefault(); run(); });
  $('q').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 150); });
  $('more').addEventListener('click', render);
  $('clearFilters').addEventListener('click', () => {
    for (const box of document.querySelectorAll('#typeBoxes input')) box.checked = false;
    $('tag').value = ''; $('level').value = '';
    run();
  });
  $('clearImage').addEventListener('click', clearImages);
  $('searchAll').addEventListener('click', () => choose('all'));
  $('pasteImage').addEventListener('click', pasteFromClipboard);
  $('img').addEventListener('change', (e) => { addImages(e.target.files); e.target.value = ''; });
  document.addEventListener('paste', (e) => {
    const files = clipboardImages(e.clipboardData);
    if (files.length) { e.preventDefault(); addImages(files); }
  });
  const main = $('main');
  main.addEventListener('dragover', (e) => { e.preventDefault(); main.classList.add('dropping'); });
  main.addEventListener('dragleave', () => main.classList.remove('dropping'));
  main.addEventListener('drop', (e) => {
    e.preventDefault();
    main.classList.remove('dropping');
    const files = imageFiles(e.dataTransfer?.files);
    if (files.length) addImages(files);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && state.open && document.activeElement !== $('q')) { e.preventDefault(); $('q').focus(); }
  });
  $('signInForm').addEventListener('submit', signIn);
  $('signOut').addEventListener('click', signOut);
}

/* --- sign-in -------------------------------------------------------------------- */
/*
  Staff get in one of two ways (lib/signin.js): through Cloudflare Access, which
  signs them in before this page ever loads, or with the finder's own password, typed
  here once and remembered by a cookie this script cannot read. /api/session says
  which applies to this browser.
*/
function showSignIn(note = '') {
  state.open = false;
  $('finder').hidden = true;
  $('signOut').hidden = true;
  $('signIn').hidden = false;
  $('signInNote').textContent = note;
  if (!state.index) $('libinfo').textContent = 'Staff only';
  $('password').focus();
}

function openFinder(session) {
  state.open = true;
  $('signIn').hidden = true;
  $('finder').hidden = false;
  $('signOut').hidden = session.via !== 'password';
  if (state.index) { $('q').focus(); return; }      // signed in again on a page that was already loaded
  $('libinfo').textContent = 'Loading the library…';
  loadPdfCodes();
  loadLibrary().then(() => { $('q').focus(); run(); loadText(); }).catch((err) => {
    $('libinfo').textContent = 'library not loaded';
    $('status').textContent = [session.problem, err.message].filter(Boolean).join(' ');
  });
}

async function signIn(e) {
  e.preventDefault();
  const box = $('password'), button = $('signInButton'), note = $('signInNote');
  if (button.disabled) return;
  button.disabled = true;
  note.textContent = 'Signing in…';
  try {
    let res;
    try {
      res = await fetch('api/session', { method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: box.value }) });
    } catch { throw new Error('The finder could not be reached. Check the connection and try again.'); }
    const reply = (res.headers.get('content-type') || '').includes('json') ? await res.json().catch(() => ({})) : {};
    if (!res.ok || !reply.signedIn) throw new Error(reply.error || 'Sign-in did not work. Try again.');
    box.value = '';
    note.textContent = '';
    openFinder(reply);
  } catch (err) {
    note.textContent = err.message;
    box.select();
  } finally {
    button.disabled = false;
  }
}

async function signOut() {
  try { await fetch('api/session', { method: 'DELETE', credentials: 'same-origin' }); } catch { /* reload shows where things stand */ }
  location.reload();
}

async function start() {
  let session = {};
  try {
    const res = await fetch('api/session', { credentials: 'same-origin' });
    if ((res.headers.get('content-type') || '').includes('json')) session = await res.json();
  } catch { /* not reachable: loading the library below says so */ }
  state.password = Boolean(session.password);
  if (!session.signedIn && session.password) showSignIn();
  else openFinder(session);
}

wire();
start();
