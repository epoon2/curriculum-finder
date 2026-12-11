// The staff sign-in (lib/signin.js): the password, its cookie, the wrong-try limits, and
// the two ways in (password cookie or Cloudflare Access) on a real route.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { sessionRoute, checkSignIn, passwordSetup, forgetSignIn, COOKIE, SESSION_DAYS, MIN_PASSWORD,
  IP_MAX, GLOBAL_MAX, WINDOW_MS, KEY_OBJECT, ATTEMPTS_OBJECT } from '../lib/signin.js';
import { serveLibrary, LIBRARY_KEY } from '../lib/library.js';
import { forgetKeys } from '../lib/access.js';
import { makeAccess, ACCESS_ENV } from './access_helper.mjs';

const PASSWORD = 'maple-river-chalk-seven';
const SITE = 'https://finder.example';
const DAY = 24 * 60 * 60 * 1000;
// A fixed clock at the start of a 10-minute window, so the tests never straddle one.
const T0 = Math.ceil(Date.UTC(2026, 11, 9, 20, 0, 0) / WINDOW_MS) * WINDOW_MS;

/*
  A stand-in R2 bucket: etags, conditional writes (onlyIf.etagMatches, as R2 does them:
  put() answers null and stores nothing when the object changed) and a log of calls.
  `slow` makes every call take a random moment, so sign-ins sent together overlap.
*/
function bucket(initial = {}, { slow = 0 } = {}) {
  const store = new Map(Object.entries(initial).map(([key, value]) => [key, { value, etag: 'first' }]));
  const calls = [];
  let writes = 0;
  const pause = () => (slow ? new Promise((r) => setTimeout(r, Math.random() * slow)) : Promise.resolve());
  return {
    store, calls,
    async get(key) {
      calls.push(['get', key]);
      await pause();
      const held = store.get(key);
      if (!held) return null;
      const value = held.value;
      return { etag: held.etag, httpEtag: `"${held.etag}"`, size: value.length, text: async () => value, body: new Blob([value]).stream() };
    },
    async put(key, value, options = {}) {
      calls.push(['put', key]);
      await pause();
      const held = store.get(key);
      const only = options.onlyIf;
      if (only && only.etagMatches !== undefined && (!held || held.etag !== only.etagMatches)) return null;
      const etag = 'w' + (++writes);
      store.set(key, { value: String(value), etag });
      return { key, etag };
    },
  };
}

const env = (extra = {}) => ({ FINDER_PASSWORD: PASSWORD, CURRICULUM: bucket({ [LIBRARY_KEY]: '{"documents":[]}' }), ...extra });
const post = (password, { ip = '203.0.113.7', origin } = {}) => new Request(SITE + '/api/session', {
  method: 'POST', body: JSON.stringify({ password }),
  headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip, ...(origin ? { origin } : {}) } });
const cookieOf = (res) => (res.headers.get('set-cookie') || '').split(';')[0];
const withCookie = (cookie, path = '/api/library', extra = {}) => new Request(SITE + path, { headers: { ...(cookie ? { cookie } : {}), ...extra } });
const signIn = async (e, now = T0, options) => sessionRoute(post(PASSWORD, options), e, undefined, now);
const counts = (e) => JSON.parse(e.CURRICULUM.store.get(ATTEMPTS_OBJECT).value);

beforeEach(() => { forgetSignIn(); forgetKeys(); });

test('password sign-in is on only with a long enough password and the bucket', () => {
  assert.deepEqual(passwordSetup({}), { on: false, problem: '' });
  assert.deepEqual(passwordSetup({ FINDER_PASSWORD: '   ' }), { on: false, problem: '' });
  const short = passwordSetup({ FINDER_PASSWORD: 'x'.repeat(MIN_PASSWORD - 1), CURRICULUM: bucket() });
  assert.equal(short.on, false);
  assert.match(short.problem, /at least 12 characters/);
  assert.match(passwordSetup({ FINDER_PASSWORD: PASSWORD }).problem, /CURRICULUM/);
  assert.equal(passwordSetup(env()).on, true);
});

test('the right password gives a cookie that opens the routes; no cookie, no library', async () => {
  const e = env();
  const anon = await serveLibrary(withCookie(''), e);
  assert.equal(anon.status, 401);
  assert.deepEqual(e.CURRICULUM.calls, [], 'nothing is read from the bucket for a request with no cookie');

  const res = await signIn(e);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { signedIn: true, via: 'password' });
  const set = res.headers.get('set-cookie');
  assert.match(set, new RegExp(`^${COOKIE}=v1\\.\\d+\\.[A-Za-z0-9_-]{43}; Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; Secure; SameSite=Lax$`));
  assert.equal(res.headers.get('cache-control'), 'no-store');

  const cookie = cookieOf(res);
  assert.deepEqual(await checkSignIn(withCookie(cookie), e, undefined, T0), { via: 'password' });
  const lib = await serveLibrary(withCookie(cookie), e);
  assert.equal(lib.status, 200);
  assert.equal(await lib.text(), '{"documents":[]}');
  // Other cookies on the same request don't matter.
  assert.equal((await serveLibrary(withCookie(`theme=dark; ${cookie}; other=1`), e)).status, 200);
});

test('the typed password is trimmed, and case matters', async () => {
  const e = env();
  assert.equal((await sessionRoute(post(`  ${PASSWORD} \n`), e, undefined, T0)).status, 200);
  assert.equal((await sessionRoute(post(PASSWORD.toUpperCase()), e, undefined, T0)).status, 401);
  assert.equal((await sessionRoute(post(''), e, undefined, T0)).status, 400);
  assert.equal((await sessionRoute(post('x'.repeat(201)), e, undefined, T0)).status, 400);
  assert.equal((await sessionRoute(post('x'.repeat(5000)), e, undefined, T0)).status, 413, 'a huge body is not even parsed');
  const notJson = new Request(SITE + '/api/session', { method: 'POST', body: 'password=' + PASSWORD });
  assert.equal((await sessionRoute(notJson, e, undefined, T0)).status, 400);
});

test('a cookie lasts 30 days, and a changed, made-up or older-key cookie is refused', async () => {
  const e = env();
  const cookie = cookieOf(await signIn(e));
  const [name, token] = [cookie.slice(0, cookie.indexOf('=')), cookie.slice(cookie.indexOf('=') + 1)];
  const [, expires, signature] = token.split('.');
  const check = (value, now = T0) => checkSignIn(withCookie(`${name}=${value}`), e, undefined, now).then(() => true, (err) => err.status);

  assert.equal(await check(token, T0 + (SESSION_DAYS - 1) * DAY), true, 'still good on day 29');
  assert.equal(await check(token, T0 + SESSION_DAYS * DAY + 1000), 401, 'over on day 30');
  assert.equal(await check(`v1.${Number(expires) + 86400}.${signature}`), 401, 'a later expiry typed in');
  assert.equal(await check(`v1.${expires}.${'A'.repeat(43)}`), 401, 'a made-up signature');
  assert.equal(await check(`v2.${expires}.${signature}`), 401);
  assert.equal(await check('signed-in'), 401);

  // Another site's key (or this bucket's key replaced) makes every old cookie worthless.
  const other = env();
  const foreign = cookieOf(await signIn(other));
  assert.equal(await checkSignIn(withCookie(foreign), other, undefined, T0).then(() => true), true);
  assert.equal(await check(foreign.slice(foreign.indexOf('=') + 1)), 401, "another bucket's cookie");
});

test('changing the password, or deleting the key from the bucket, signs everyone out', async () => {
  const e = env();
  const cookie = cookieOf(await signIn(e));
  const changed = { ...e, FINDER_PASSWORD: 'a-different-staff-password' };
  await assert.rejects(checkSignIn(withCookie(cookie), changed, undefined, T0), (err) => err.status === 401);
  assert.equal((await serveLibrary(withCookie(cookie), changed)).status, 401);

  e.CURRICULUM.store.delete(KEY_OBJECT);
  forgetSignIn();                                   // a server that has not seen the key yet
  await assert.rejects(checkSignIn(withCookie(cookie), e, undefined, T0), (err) => err.status === 401);
  const again = cookieOf(await signIn(e));           // the next sign-in makes a new key
  assert.notEqual(again, cookie);
  assert.deepEqual(await checkSignIn(withCookie(again), e, undefined, T0), { via: 'password' });
});

test('only a cookie shaped like ours is looked up, and the key is read once, then kept in memory', async () => {
  const e = env();
  for (const value of ['', 'x', 'v1.123.abc', 'a'.repeat(500)]) {
    await assert.rejects(checkSignIn(withCookie(`${COOKIE}=${value}`), e, undefined, T0), (err) => err.status === 401);
  }
  assert.deepEqual(e.CURRICULUM.calls, [], 'junk cookies never reach the bucket');
  const shaped = `${COOKIE}=v1.${Math.floor(T0 / 1000) + 600}.${'A'.repeat(43)}`;
  await assert.rejects(checkSignIn(withCookie(shaped), e, undefined, T0), (err) => err.status === 401);
  assert.deepEqual(e.CURRICULUM.calls, [['get', KEY_OBJECT]], 'a cookie of the right shape is checked against the key');

  const cookie = cookieOf(await signIn(e));
  e.CURRICULUM.calls.length = 0;
  for (let i = 0; i < 5; i++) await checkSignIn(withCookie(cookie), e, undefined, T0 + i * 1000);
  for (let i = 0; i < 5; i++) await assert.rejects(checkSignIn(withCookie(shaped), e, undefined, T0 + i), (err) => err.status === 401);
  assert.deepEqual(e.CURRICULUM.calls, [], 'with the key in memory, checking a cookie reads nothing');
  await checkSignIn(withCookie(cookie), e, undefined, T0 + 11 * 60 * 1000);
  assert.deepEqual(e.CURRICULUM.calls, [['get', KEY_OBJECT]], 'read again after 10 minutes');
});

test(`${IP_MAX} wrong passwords from one network, then a wait until the window ends`, async () => {
  const e = env();
  for (let i = 1; i <= IP_MAX; i++) {
    const res = await sessionRoute(post('wrong guess number ' + i), e, undefined, T0 + i);
    assert.equal(res.status, 401);
    const said = (await res.json()).error;
    assert.match(said, /^That password is not right\./);
    if (i === IP_MAX - 1) assert.match(said, /1 more try before a wait of 10 minutes\./);
    if (i === IP_MAX) assert.match(said, /Try again in 10 minutes/);
  }
  const locked = await sessionRoute(post(PASSWORD), e, undefined, T0 + 60_000);
  assert.equal(locked.status, 429, 'even the right password waits');
  assert.equal(locked.headers.get('retry-after'), '540');
  assert.match((await locked.json()).error, /Too many wrong passwords from this network\. Try again in 9 minutes\./);
  assert.equal(locked.headers.get('set-cookie'), null);

  assert.equal((await signIn(e, T0 + 60_000, { ip: '198.51.100.20' })).status, 200, 'another network is not held up');
  assert.equal((await signIn(e, T0 + WINDOW_MS + 1)).status, 200, 'the next window starts clean');
  assert.equal(counts(e).total, 0);
  // IPv6: one home or phone network (a /64) counts as one, whatever the last half is.
  const v6 = env();
  for (let i = 0; i < IP_MAX; i++) await sessionRoute(post('nope', { ip: `2001:db8:12:34:${i}:a:b:c` }), v6, undefined, T0);
  assert.equal((await signIn(v6, T0, { ip: '2001:db8:12:34:ffff::1' })).status, 429);
  assert.equal((await signIn(v6, T0, { ip: '2001:db8:12:35::1' })).status, 200);
});

test('right passwords are not counted, so a whole center can sign in at once', async () => {
  const e = env();
  for (let i = 0; i < IP_MAX * 3; i++) assert.equal((await signIn(e, T0 + i)).status, 200);
  assert.deepEqual(counts(e), { window: T0 / WINDOW_MS, total: 0, by: {} });
  await sessionRoute(post('one slip'), e, undefined, T0);
  assert.equal((await signIn(e)).status, 200);
  assert.equal(counts(e).total, 1, 'the slip stays counted; the sign-in after it does not add to it');
});

test(`${GLOBAL_MAX} wrong passwords from everywhere pause sign-in for everyone`, async () => {
  const e = env();
  for (let i = 0; i < GLOBAL_MAX; i++) {
    assert.equal((await sessionRoute(post('guess', { ip: `198.51.100.${i}` }), e, undefined, T0)).status, 401);
  }
  const paused = await signIn(e, T0, { ip: '192.0.2.99' });
  assert.equal(paused.status, 429);
  assert.match((await paused.json()).error, /paused for everyone/);
  assert.equal(counts(e).total, GLOBAL_MAX);
  assert.equal((await signIn(e, T0 + WINDOW_MS, { ip: '192.0.2.99' })).status, 200);
});

test('guesses sent all at once cannot slip past the count', async () => {
  const e = { FINDER_PASSWORD: PASSWORD, CURRICULUM: bucket({}, { slow: 5 }) };
  await signIn(e);                                    // the key and the counts exist, as on a site in use
  const guesses = Array.from({ length: 40 }, (_, i) => sessionRoute(post('guess ' + i), e, undefined, T0));
  const statuses = (await Promise.all(guesses)).map((r) => r.status);
  const tried = statuses.filter((s) => s === 401).length;
  assert.ok(tried <= IP_MAX, `${tried} guesses were checked; at most ${IP_MAX} may be`);
  assert.ok(statuses.every((s) => s === 401 || s === 429));
  assert.equal(counts(e).by[Object.keys(counts(e).by)[0]], tried, 'every checked guess is on the count');
  assert.equal((await signIn(e)).status, tried === IP_MAX ? 429 : 200);
});

test('the counts hold no addresses, and the bucket holds no password', async () => {
  const e = env();
  await sessionRoute(post('wrong'), e, undefined, T0);
  await signIn(e);
  const everything = [...e.CURRICULUM.store.entries()].filter(([key]) => key.startsWith('signin/'));
  assert.deepEqual(everything.map(([key]) => key).sort(), [ATTEMPTS_OBJECT, KEY_OBJECT]);
  const text = everything.map(([, held]) => held.value).join('\n');
  assert.ok(!text.includes('203.0.113.7') && !text.includes(PASSWORD) && !text.includes('wrong'));
});

test('sign-in only from the finder page itself', async () => {
  const e = env();
  assert.equal((await signIn(e, T0, { origin: 'https://elsewhere.example' })).status, 403);
  assert.equal((await signIn(e, T0, { origin: SITE })).status, 200);
  const out = await sessionRoute(new Request(SITE + '/api/session', { method: 'DELETE', headers: { origin: 'https://elsewhere.example' } }), e);
  assert.equal(out.status, 403);
});

test('GET says where this browser stands; DELETE signs it out', async () => {
  const e = env();
  const get = async (cookie, environment = e) => (await sessionRoute(withCookie(cookie, '/api/session'), environment, undefined, T0)).json();
  assert.deepEqual(await get(''), { signedIn: false, via: null, password: true });
  const cookie = cookieOf(await signIn(e));
  assert.deepEqual(await get(cookie), { signedIn: true, via: 'password', password: true });
  assert.deepEqual(await get('', {}), { signedIn: false, via: null, password: false });
  const short = await get('', { FINDER_PASSWORD: 'short', CURRICULUM: bucket() });
  assert.equal(short.password, false);
  assert.match(short.problem, /at least 12 characters/);

  const out = await sessionRoute(new Request(SITE + '/api/session', { method: 'DELETE', headers: { cookie, origin: SITE } }), e);
  assert.equal(out.status, 200);
  assert.equal(out.headers.get('set-cookie'), `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
  assert.equal(out.headers.get('clear-site-data'), '"cache"', "PDFs already opened leave this browser's cache too");
  assert.equal((await sessionRoute(new Request(SITE + '/api/session', { method: 'PUT' }), e)).status, 405);
});

test('not switched on, or the bucket not answering: refused, never let in', async () => {
  const off = await sessionRoute(post(PASSWORD), { CURRICULUM: bucket() }, undefined, T0);
  assert.equal(off.status, 503);
  const short = await sessionRoute(post('short'), { FINDER_PASSWORD: 'short', CURRICULUM: bucket() }, undefined, T0);
  assert.equal(short.status, 503);
  const broken = { get: async () => { throw new Error('storage down'); }, put: async () => { throw new Error('storage down'); } };
  const res = await sessionRoute(post(PASSWORD), { FINDER_PASSWORD: PASSWORD, CURRICULUM: broken }, undefined, T0);
  assert.equal(res.status, 502);
  assert.equal(res.headers.get('set-cookie'), null);
  await assert.rejects(checkSignIn(withCookie(''), {}), (err) => err.status === 503);
  await assert.rejects(checkSignIn(withCookie(''), { FINDER_PASSWORD: 'short', CURRICULUM: bucket() }), (err) => err.status === 503);
});

test('with Cloudflare Access set up as well, either way in works, and neither is needed for the other', async () => {
  const access = await makeAccess();
  const certs = access.fetchWith(async () => { throw new Error('only the certs address should be fetched'); });
  const both = env(ACCESS_ENV);
  const token = await access.sign();

  const viaAccess = await checkSignIn(withCookie('', '/api/library', { 'cf-access-jwt-assertion': token }), both, certs, Date.now());
  assert.deepEqual(viaAccess, { via: 'access', email: 'staff@example.com' });
  const cookie = cookieOf(await signIn(both));
  assert.deepEqual(await checkSignIn(withCookie(cookie), both, certs, T0), { via: 'password' });
  assert.equal(access.certFetches(), 1, 'a password cookie needs nothing from Access');

  await assert.rejects(checkSignIn(withCookie(''), both, certs), (err) => err.status === 401 && /Sign in at the finder first/.test(err.message));
  await assert.rejects(checkSignIn(withCookie('', '/api/library', { 'cf-access-jwt-assertion': 'a.b.c' }), both, certs), (err) => err.status === 401);
  const expired = await access.sign({ exp: Math.floor(Date.now() / 1000) - 600 });
  await assert.rejects(checkSignIn(withCookie('', '/api/library', { 'cf-access-jwt-assertion': expired }), both, certs),
    (err) => err.status === 401 && /expired/.test(err.message));

  // Access alone, as the site ran before: unchanged.
  const accessOnly = { ...ACCESS_ENV, CURRICULUM: bucket() };
  assert.equal((await checkSignIn(withCookie('', '/api/library', { 'cf-access-jwt-assertion': token }), accessOnly, certs)).via, 'access');
  await assert.rejects(checkSignIn(withCookie(cookie), accessOnly, certs), (err) => err.status === 401, 'a password cookie means nothing there');
  assert.deepEqual(await (await sessionRoute(withCookie('', '/api/session', { 'cf-access-jwt-assertion': token }), accessOnly, certs)).json(),
    { signedIn: true, via: 'access', password: false });
});
