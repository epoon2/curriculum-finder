/*
  The staff sign-in every server route checks (the library, the PDFs' text, the PDFs
  and the image reader). A request gets in one of two ways:

  1. The finder's own password. Staff type one shared password on the page
     (POST /api/session) and the browser keeps a signed cookie for SESSION_DAYS, so
     the next visits need nothing. This is used when Cloudflare Access is not in
     front of the site's main address.
  2. Cloudflare Access (lib/access.js): the signed token Access adds to every request
     it lets through. Still accepted, so the site works unchanged for as long as
     Access is in front of it, and on any address that is left behind Access.

  If neither is set up, every route refuses: the site is never open by mistake.

  The password sign-in:
  - FINDER_PASSWORD (a Secret in the Pages settings) is the password, at least
    MIN_PASSWORD characters. Shorter, and password sign-in stays off. Changing it
    signs everyone out.
  - The cookie is `v1.<expiry>.<signature>`: an HMAC-SHA256 made with a key that mixes
    the password with 32 random bytes kept in the private bucket (signin/key, made by
    the first sign-in). So a cookie cannot be forged from the password alone, and a
    stolen cookie cannot be used to work the password out. Deleting signin/key from
    the bucket also signs everyone out (within 10 minutes: servers keep it in memory
    that long). The cookie is HttpOnly (the page's own
    scripts cannot read it), Secure and SameSite=Lax.
  - Wrong tries are counted in the bucket (signin/attempts.json), in 10-minute
    windows: IP_MAX from one network, GLOBAL_MAX from everywhere, then sign-in waits
    for the window to end. A try is counted before the password is looked at (and
    given back when it was right), with a conditional write, so many guesses sent at
    once cannot slip past the count. Addresses are stored as keyed hashes, not as
    typed.
  - Nothing here can be reached through the other routes: /api/pdf/<code> only reads
    pdf/<code>.pdf, and the library and text routes only their two files.

  Settings (Settings -> Variables and Secrets, for Production):
    FINDER_PASSWORD   Secret; the staff password (password sign-in)
    CURRICULUM        the R2 bucket binding (already there for the library)
    ACCESS_TEAM_DOMAIN, ACCESS_AUD   only for Cloudflare Access, see lib/access.js
*/
import { checkAccess, AccessError } from './access.js';

export { AccessError };

export const COOKIE = '__Host-finder';
export const SESSION_DAYS = 30;
export const MIN_PASSWORD = 12;
export const MAX_TYPED = 200;
export const WINDOW_MS = 10 * 60 * 1000;
export const IP_MAX = 5;          // wrong passwords from one network in a window
export const GLOBAL_MAX = 60;     // wrong passwords from everywhere in a window
export const KEY_OBJECT = 'signin/key';
export const ATTEMPTS_OBJECT = 'signin/attempts.json';
export const SIGN_IN_FIRST = 'Sign in at the finder first.';

const SESSION_S = SESSION_DAYS * 24 * 60 * 60;
const KEY_TTL_MS = 10 * 60 * 1000;      // how long a server keeps the bucket's key in memory
const MAX_BODY = 2000;                  // a sign-in is a few dozen bytes
const TOKEN = /^v1\.(\d{9,11})\.([A-Za-z0-9_-]{43})$/;
const WRITE_TURNS = 5;

const encoder = new TextEncoder();

function toBase64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromBase64url(text) {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function hmac(keyBytes, message) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(message)));
}
// Compares every byte whatever the result, so timing says nothing about where they differ.
function same(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** Is password sign-in usable? { on, password } or { on: false, problem } (problem '' = simply not switched on). */
export function passwordSetup(env) {
  const password = String(env.FINDER_PASSWORD ?? '').trim();
  if (!password) return { on: false, problem: '' };
  if (password.length < MIN_PASSWORD) {
    return { on: false, problem: `Password sign-in is off: FINDER_PASSWORD needs at least ${MIN_PASSWORD} characters.` };
  }
  if (!env.CURRICULUM) {
    return { on: false, problem: 'Password sign-in is off: the CURRICULUM bucket binding is missing.' };
  }
  return { on: true, problem: '', password };
}

const accessSetUp = (env) => Boolean(String(env.ACCESS_TEAM_DOMAIN || '').trim() && String(env.ACCESS_AUD || '').trim());

/* --- the random half of the signing key, kept in the bucket --------------------- */

let kept = { bucket: null, at: 0, raw: null };
/** For tests: forget the key held in memory. */
export function forgetSignIn() { kept = { bucket: null, at: 0, raw: null }; }

async function readKey(env) {
  const object = await env.CURRICULUM.get(KEY_OBJECT);
  if (!object) return null;
  try {
    const raw = fromBase64url((await object.text()).trim());
    return raw.length === 32 ? raw : null;
  } catch { return null; }
}

// The bucket's key; `create` makes one when there is none (only a sign-in does that).
async function bucketKey(env, create, now) {
  const age = now - kept.at;
  // In memory, and this bucket's? Then no need to read it again for a while.
  if (kept.raw && kept.bucket === env.CURRICULUM && age >= 0 && age < KEY_TTL_MS) return kept.raw;
  let raw = await readKey(env);
  if (!raw && create) {
    const fresh = crypto.getRandomValues(new Uint8Array(32));
    await env.CURRICULUM.put(KEY_OBJECT, toBase64url(fresh), { httpMetadata: { contentType: 'text/plain' } });
    raw = await readKey(env);       // whatever the bucket holds now, if two sign-ins made one at once
  }
  kept = { bucket: env.CURRICULUM, at: now, raw };
  return raw;
}

/* --- the cookie ----------------------------------------------------------------- */

const sessionKey = (raw, password) => hmac(raw, 'session v1\n' + password);

async function makeToken(raw, password, now) {
  const body = `v1.${Math.floor(now / 1000) + SESSION_S}`;
  return `${body}.${toBase64url(await hmac(await sessionKey(raw, password), body))}`;
}

async function tokenGood(token, raw, password, now) {
  const m = TOKEN.exec(token);
  if (!m) return false;
  const expires = Number(m[1]), seconds = Math.floor(now / 1000);
  if (expires <= seconds || expires > seconds + SESSION_S + 300) return false;
  return same(await hmac(await sessionKey(raw, password), `v1.${m[1]}`), fromBase64url(m[2]));
}

function cookieValue(request) {
  for (const part of (request.headers.get('cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
  }
  return '';
}
const cookieHeader = (value, maxAge) => `${COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;

/**
  Throws AccessError unless the request is signed in, by the finder's password cookie
  or a Cloudflare Access token. Returns { via: 'password' } or { via: 'access', email }.
*/
export async function checkSignIn(request, env, fetchImpl, now = Date.now()) {
  const setup = passwordSetup(env);
  const access = accessSetUp(env);
  if (!setup.on && !access) throw new AccessError(503, 'The sign-in check is not set up yet.');
  if (setup.on) {
    const token = cookieValue(request);
    if (TOKEN.test(token)) {            // only a cookie shaped like ours is worth a look in the bucket
      const raw = await bucketKey(env, false, now);
      if (raw && await tokenGood(token, raw, setup.password, now)) return { via: 'password' };
    }
  }
  if (access && (!setup.on || request.headers.get('cf-access-jwt-assertion'))) {
    const claims = await checkAccess(request, env, fetchImpl);    // its own AccessError says why not
    return { via: 'access', email: claims.email };
  }
  throw new AccessError(401, SIGN_IN_FIRST);
}

/* --- counting wrong tries ------------------------------------------------------- */

// One network: an IPv4 address, or the first half of an IPv6 one (a home or phone gets a whole /64).
function network(request) {
  const ip = String(request.headers.get('cf-connecting-ip') || 'unknown').trim().toLowerCase();
  return ip.includes(':') ? ip.split(':').slice(0, 4).join(':') : ip;
}

function countsFrom(text, window) {
  let stored = null;
  try { stored = JSON.parse(text); } catch { stored = null; }
  const ok = stored && stored.window === window && Number.isInteger(stored.total) && stored.total >= 0
    && stored.by && typeof stored.by === 'object' && !Array.isArray(stored.by);
  if (!ok) return { window, total: 0, by: {} };
  const by = {};
  for (const [tag, n] of Object.entries(stored.by)) if (Number.isInteger(n) && n > 0) by[tag] = n;
  return { window, total: stored.total, by };
}

const saveCounts = (env, counts, onlyIf) => env.CURRICULUM.put(ATTEMPTS_OBJECT, JSON.stringify(counts),
  { httpMetadata: { contentType: 'application/json' }, ...(onlyIf ? { onlyIf } : {}) });

// Count one try for this network before the password is looked at. The write only
// lands if nobody else changed the counts in between; otherwise read and try again.
async function countTry(env, tag, window) {
  for (let turn = 0; turn < WRITE_TURNS; turn++) {
    const object = await env.CURRICULUM.get(ATTEMPTS_OBJECT);
    if (!object) { await saveCounts(env, { window, total: 0, by: {} }); continue; }
    const counts = countsFrom(await object.text(), window);
    if (counts.total >= GLOBAL_MAX) return { refused: 'everyone' };
    if ((counts.by[tag] || 0) >= IP_MAX) return { refused: 'here' };
    counts.total += 1;
    counts.by[tag] = (counts.by[tag] || 0) + 1;
    if (await saveCounts(env, counts, { etagMatches: object.etag })) return { counts };
  }
  return { refused: 'busy' };
}

// The password was right: give the try back, so a center signing in together is never held up.
async function uncountTry(env, tag, window) {
  try {
    for (let turn = 0; turn < WRITE_TURNS; turn++) {
      const object = await env.CURRICULUM.get(ATTEMPTS_OBJECT);
      if (!object) return;
      const counts = countsFrom(await object.text(), window);
      if (!counts.by[tag]) return;
      counts.total = Math.max(0, counts.total - 1);
      counts.by[tag] -= 1;
      if (!counts.by[tag]) delete counts.by[tag];
      if (await saveCounts(env, counts, { etagMatches: object.etag })) return;
    }
  } catch { /* the sign-in itself is fine; the count ends with the window anyway */ }
}

/* --- GET, POST and DELETE /api/session ------------------------------------------ */

const json = (status, body, extra = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff', ...extra },
});

// A browser says which page a POST or DELETE came from; it must be the finder's own.
function fromThisSite(request) {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  try { return new URL(origin).host === new URL(request.url).host; } catch { return false; }
}

const minutes = (seconds) => { const n = Math.max(1, Math.ceil(seconds / 60)); return `${n} minute${n === 1 ? '' : 's'}`; };

async function signIn(request, env, now) {
  if (!fromThisSite(request)) return json(403, { error: 'Sign in on the finder page itself.' });
  const setup = passwordSetup(env);
  if (!setup.on) return json(503, { error: setup.problem || 'Password sign-in is not switched on for the finder.' });
  const length = Number(request.headers.get('content-length'));
  if (length > MAX_BODY) return json(413, { error: 'That is too long to be the password.' });
  let body;
  try {
    const text = await request.text();
    if (text.length > MAX_BODY) return json(413, { error: 'That is too long to be the password.' });
    body = JSON.parse(text);
  } catch { return json(400, { error: 'That was not readable. Reload the page and try again.' }); }
  const typed = body && typeof body.password === 'string' ? body.password.trim() : '';
  if (!typed) return json(400, { error: 'Type the password.' });
  if (typed.length > MAX_TYPED) return json(400, { error: 'That is too long to be the password.' });

  const raw = await bucketKey(env, true, now);
  if (!raw) return json(503, { error: 'Sign-in could not be started. Try again in a minute.' });
  const window = Math.floor(now / WINDOW_MS);
  const wait = Math.max(1, Math.ceil(((window + 1) * WINDOW_MS - now) / 1000));
  const tag = toBase64url(await hmac(raw, 'network\n' + network(request))).slice(0, 16);

  const counted = await countTry(env, tag, window);
  if (counted.refused === 'busy') {
    return json(429, { error: 'Sign-in is busy. Try again in a moment.' }, { 'retry-after': '2' });
  }
  if (counted.refused) {
    return json(429, { error: counted.refused === 'here'
      ? `Too many wrong passwords from this network. Try again in ${minutes(wait)}.`
      : `Too many wrong passwords were just tried, so sign-in is paused for everyone. Try again in ${minutes(wait)}.` },
    { 'retry-after': String(wait) });
  }

  const right = same(await hmac(raw, 'password\n' + typed), await hmac(raw, 'password\n' + setup.password));
  if (!right) {
    const left = Math.max(0, Math.min(IP_MAX - counted.counts.by[tag], GLOBAL_MAX - counted.counts.total));
    return json(401, { error: 'That password is not right.' + (left === 0 ? ` Try again in ${minutes(wait)}.`
      : left <= 2 ? ` ${left} more ${left === 1 ? 'try' : 'tries'} before a wait of ${minutes(wait)}.` : '') });
  }
  await uncountTry(env, tag, window);
  return json(200, { signedIn: true, via: 'password' },
    { 'set-cookie': cookieHeader(await makeToken(raw, setup.password, now), SESSION_S) });
}

async function whoIsHere(request, env, fetchImpl, now) {
  const setup = passwordSetup(env);
  let who = null;
  try { who = await checkSignIn(request, env, fetchImpl, now); } catch (err) {
    if (!(err instanceof AccessError)) throw err;
  }
  return json(200, { signedIn: Boolean(who), via: who ? who.via : null, password: setup.on,
    ...(setup.problem ? { problem: setup.problem } : {}) });
}

/**
  GET /api/session     is this browser signed in, and is password sign-in on?
  POST /api/session    { password } -> the cookie
  DELETE /api/session  sign out (this browser's cookie)
*/
export async function sessionRoute(request, env, fetchImpl, now = Date.now()) {
  if (request.method === 'GET') return whoIsHere(request, env, fetchImpl, now);
  if (request.method === 'POST') {
    try { return await signIn(request, env, now); } catch {
      // The bucket did not answer. Nothing was let in.
      return json(502, { error: 'Sign-in could not be checked just now. Try again in a minute.' });
    }
  }
  if (request.method === 'DELETE') {
    if (!fromThisSite(request)) return json(403, { error: 'Sign out on the finder page itself.' });
    // Also empty this browser's saved copies of the site (PDFs it opened stay in its
    // cache for up to an hour otherwise), which matters on a shared computer.
    return json(200, { signedIn: false }, { 'set-cookie': cookieHeader('', 0), 'clear-site-data': '"cache"' });
  }
  return json(405, { error: 'Only GET, POST or DELETE.' });
}
