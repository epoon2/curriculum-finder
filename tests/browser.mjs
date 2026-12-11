/*
  The page in a real browser, against a stand-in of the Cloudflare site:
    node tests/browser.mjs
  Serves public/ with the headers from public/_headers, answers /api/read-image with
  the real reader and a fake Anthropic reply, and /api/library, /api/pdfs, /api/text
  and /api/pdf/<code> from a stand-in bucket holding the made-up
  tests/sample_library.json, one PDF and some made-up text for it. Needs Playwright
  (preinstalled in the Claude sandbox).

  Twice over, for the two ways staff sign in: first behind a stand-in Cloudflare
  Access, which adds its signed header to every request (tests/access_helper.mjs);
  then with no Access at all, where the page shows the staff password form and
  /api/session (lib/signin.js) hands out the cookie.
*/
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { gzipSync } from 'node:zlib';
import { readImage } from '../lib/reader.js';
import { servePdf, servePdfCodes, pdfKey } from '../lib/pdf.js';
import { serveLibrary, serveText, LIBRARY_KEY, TEXT_KEY } from '../lib/library.js';
import { sessionRoute, COOKIE } from '../lib/signin.js';
import { makeAccess, ACCESS_ENV } from './access_helper.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = join(ROOT, 'public');
const { chromium } = createRequire(import.meta.url)('playwright');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };

function headersFor(path) {
  const out = {};
  let current = null;
  for (const line of readFileSync(join(PUBLIC, '_headers'), 'utf8').split('\n')) {
    if (!line.trim()) continue;
    if (!/^\s/.test(line)) { current = line.trim(); continue; }
    const pattern = current === '/*' ? /.*/ : new RegExp('^' + current.replace(/\*/g, '.*') + '$');
    if (pattern.test(path)) { const i = line.indexOf(':'); out[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
  }
  return out;
}

// The stand-in reader answers these in turn, one per picture.
const READINGS = [
  { readable: true, summary: 'Adding two fractions with different denominators.',
    topics: ['Fractions'], skills: ['adding fractions with unlike denominators'], keywords: ['denominator'] },
  { readable: true, summary: 'Finding the slope of a line from two points.',
    topics: ['Graphing'], skills: ['slope of a line'], keywords: ['slope'] },
].map((r) => JSON.stringify(r));
let readerCalls = 0;
const access = await makeAccess();

// A bucket with the sample library and one PDF in it, PK-0186-00.
const PDF_BYTES = new TextEncoder().encode('%PDF-1.7 stand-in');
const LIBRARY_BYTES = readFileSync(join(ROOT, 'tests', 'sample_library.json'));
const SAMPLE = JSON.parse(LIBRARY_BYTES);
const TEXT_BYTES = gzipSync(JSON.stringify({ documents: { 'PK-0186-00': ['Adding Fractions',
  'Example 1: A bag holds 3 red marbles and 4 blue marbles.\nHow many marbles are in the bag?'] } }));
const written = new Map();       // what the sign-in keeps in the bucket (its key and the wrong-try counts)
let writes = 0;
const pdfBucket = {
  async list() { return { objects: [{ key: pdfKey('PK-0186-00') }], truncated: false }; },
  async head(key) { return key === pdfKey('PK-0186-00') ? { size: PDF_BYTES.length } : null; },
  async put(key, value, options = {}) {
    const held = written.get(key), only = options.onlyIf;
    if (only && only.etagMatches !== undefined && (!held || held.etag !== only.etagMatches)) return null;
    written.set(key, { value: String(value), etag: 'w' + (++writes) });
    return { key };
  },
  async get(key) {
    if (written.has(key)) { const held = written.get(key); return { etag: held.etag, text: async () => held.value }; }
    if (key === LIBRARY_KEY) return { size: LIBRARY_BYTES.length, httpEtag: '"v1"', body: new Blob([LIBRARY_BYTES]).stream() };
    if (key === TEXT_KEY) return { size: TEXT_BYTES.length, httpEtag: '"t1"', body: new Blob([TEXT_BYTES]).stream() };
    return key === pdfKey('PK-0186-00') ? { size: PDF_BYTES.length, body: new Blob([PDF_BYTES]).stream() } : null;
  },
};

// 'access': every request arrives with Access's signed header, as behind Cloudflare Access.
// 'password': no Access anywhere; the finder's own password sign-in is switched on.
let mode = 'access';
const PASSWORD = 'maple-river-chalk-seven';
const siteEnv = () => (mode === 'access' ? { ...ACCESS_ENV, CURRICULUM: pdfBucket } : { FINDER_PASSWORD: PASSWORD, CURRICULUM: pdfBucket });
const arriving = async (req) => (mode === 'access' ? { ...req.headers, 'cf-access-jwt-assertion': await access.sign() } : { ...req.headers });

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://' + req.headers.host);
  const certsOnly = access.fetchWith(async () => { throw new Error('no other fetches'); });
  if (url.pathname === '/api/session') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const request = new Request(url, { method: req.method, headers: await arriving(req),
      body: req.method === 'POST' ? Buffer.concat(chunks) : undefined });
    const answer = await sessionRoute(request, siteEnv(), certsOnly);
    res.writeHead(answer.status, { ...headersFor(url.pathname), ...Object.fromEntries(answer.headers) });
    res.end(Buffer.from(await answer.arrayBuffer()));
    return;
  }
  if (['/api/library', '/api/pdfs', '/api/text'].includes(url.pathname) || url.pathname.startsWith('/api/pdf/')) {
    const request = new Request(url, { method: req.method, headers: await arriving(req) });
    const env = siteEnv();
    const answer = url.pathname === '/api/library' ? await serveLibrary(request, env, certsOnly)
      : url.pathname === '/api/text' ? await serveText(request, env, certsOnly)
      : url.pathname === '/api/pdfs' ? await servePdfCodes(request, env, certsOnly)
      : await servePdf(request, env, decodeURIComponent(url.pathname.slice('/api/pdf/'.length)), certsOnly);
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    res.end(Buffer.from(await answer.arrayBuffer()));
    return;
  }
  if (url.pathname === '/api/read-image') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const request = new Request(url, { method: req.method, headers: await arriving(req),
      body: req.method === 'POST' ? Buffer.concat(chunks) : undefined });
    const answer = await readImage(request, { ANTHROPIC_API_KEY: 'stand-in', ...siteEnv() }, access.fetchWith(async (u, init) => {
      readerCalls++;
      const body = JSON.parse(init.body);
      if (!body.messages[0].content[0].source.data) throw new Error('no image');
      const text = READINGS[(readerCalls - 1) % READINGS.length];
      return new Response(JSON.stringify({ content: [{ type: 'text', text }] }), { status: 200 });
    }));
    res.writeHead(answer.status, { ...headersFor(url.pathname), 'content-type': answer.headers.get('content-type') });
    res.end(Buffer.from(await answer.arrayBuffer()));
    return;
  }
  const path = url.pathname === '/' ? '/index.html' : url.pathname;
  const file = join(PUBLIC, path);
  if (!file.startsWith(PUBLIC) || !existsSync(file) || path.endsWith('_headers')) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { ...headersFor(path), 'content-type': TYPES[extname(file)] || 'application/octet-stream' });
  res.end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  -> ' + detail : ''}`); };

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
const problems = [];
page.on('pageerror', (e) => problems.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
await page.goto(base + '/');
await page.waitForFunction(() => /documents/.test(document.getElementById('libinfo').textContent), null, { timeout: 8000 })
  .catch(async () => { console.log('status:', await page.textContent('#status'), 'problems:', JSON.stringify(problems)); process.exit(1); });
await page.waitForFunction(() => /searching inside/.test(document.getElementById('libinfo').textContent), null, { timeout: 8000 })
  .catch(() => {});
const header = await page.textContent('.sub');
check('library loads, with the center and system names from it, then the PDF text',
  header === `${SAMPLE.center} · ${SAMPLE.documents.length} documents, exported from ${SAMPLE.platform} on 01/15/2026` +
    ' · searching inside 1 PDF', header);
const direct = (await fetch(base + '/library.json')).status;
check('the library is not a public file', direct === 404, String(direct));
check('examples shown before searching', await page.isVisible('#welcome'));
check('behind Access there is no password form and no Sign out', await page.isHidden('#signIn') && await page.isHidden('#signOut'));

await page.fill('#q', 'adding fractions with unlike denominators');
await page.waitForFunction(() => document.querySelectorAll('#results li').length > 0);
const first = await page.textContent('#results li:first-child h3');
check('typing searches', /Unlike Denominators/i.test(first), first);
check('searched words are marked', (await page.$$('#results li:first-child mark')).length >= 2);
const narrow = (await page.$$('#results li')).length;
check('a precise search stays short', narrow > 0 && narrow <= 25 && !(await page.isVisible('#more')), `${narrow} results`);

await page.fill('#q', 'fractions');
await page.waitForTimeout(250);
check('25 shown, more available', (await page.$$('#results li')).length === 25 && await page.isVisible('#more'),
  await page.textContent('#status'));
await page.click('#more');
check('Show more adds 25', (await page.$$('#results li')).length === 50);

await page.check('#typeBoxes input[value="FO"]');
await page.waitForTimeout(100);
const types = await page.$$eval('#results .meta', (els) => els.map((e) => e.textContent.split(' · ')[0]));
check('type filter', types.length > 0 && types.every((t) => t === 'FO'), `${types.length} FO results`);
await page.click('#clearFilters');

await page.fill('#q', 'pk 186');
await page.waitForTimeout(250);
check('code search', (await page.textContent('#results li:first-child .code')) === 'PK-0186-00');
check('cards name the curriculum system from the library',
  (await page.textContent('#results li:first-child .actions')).includes(`Look up PK-0186-00 in ${SAMPLE.platform}`));
const pdfLinks = await page.$$eval('#results a', (as) => as.filter((a) => a.textContent === 'Open PDF').map((a) => a.getAttribute('href')));
check('"Open PDF" only on the card whose PDF is uploaded', JSON.stringify(pdfLinks) === JSON.stringify(['/api/pdf/PK-0186-00']), JSON.stringify(pdfLinks));
const served = await page.evaluate(async () => { const r = await fetch('/api/pdf/PK-0186-00'); return [r.status, r.headers.get('content-type'), (await r.text()).slice(0, 5)]; });
check('the link serves the PDF', JSON.stringify(served) === JSON.stringify([200, 'application/pdf', '%PDF-']), JSON.stringify(served));

await page.fill('#q', 'marbles in a bag');
await page.waitForFunction(() => document.querySelector('#results li .inside'), null, { timeout: 5000 }).catch(() => {});
const inside = await page.$$eval('#results li', (lis) => lis.map((li) => [li.querySelector('.code').textContent,
  (li.querySelector('.inside') || {}).textContent || '',
  [...li.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href')])]));
check('words only in a PDF find it, with the page and line that matched',
  inside.length === 1 && inside[0][0] === 'PK-0186-00' && inside[0][1].startsWith('Page 2: Example 1: A bag holds 3 red marbles'),
  JSON.stringify(inside));
check('...and Open PDF opens at that page', JSON.stringify(inside[0] && inside[0][2][0]) ===
  JSON.stringify(['Open PDF at page 2', '/api/pdf/PK-0186-00#page=2']), JSON.stringify(inside[0] && inside[0][2]));
check('the matched words are marked in that line', (await page.$$('#results li .inside mark')).length >= 3);

// Image search: small PNGs through the file picker, a paste, and several at once.
const PNG64 = 'iVBORw0KGgoAAAANSUhEUgAAACgAAAAUCAIAAABwJOjsAAAAIklEQVR4nGP4P0CAYdTiUYtHLR61eNTiUYtHLR61eORYDAAP7lcogpD+ZgAAAABJRU5ErkJggg==';
const png = Buffer.from(PNG64, 'base64');
const readingDone = async (n) => {
  try {
    await page.waitForFunction((count) => {
      const cards = document.querySelectorAll('#readings .shot');
      return cards.length === count && ![...cards].some((c) => c.textContent.includes('Reading…'));
    }, n, { timeout: 15000 });
    await page.waitForTimeout(150);
  } catch {
    console.log('status:', await page.textContent('#status'), 'problems:', JSON.stringify(problems));
    throw new Error('image search did not finish');
  }
};
const query = () => page.inputValue('#q');

await page.setInputFiles('#img', { name: 'notes.png', mimeType: 'image/png', buffer: png });
await readingDone(1);
check('a picture is read and summarized', /different denominators/.test(await page.textContent('#readings .shot-text')));
check('its reading becomes the search', (await query()).startsWith('adding fractions with unlike denominators'));
await page.waitForFunction(() => document.querySelectorAll('#results li').length > 0);
check('image search finds fraction pages', /Fraction/i.test(await page.textContent('#results li:first-child h3')));
check('the reader was called once', readerCalls === 1);

await page.evaluate((b64) => {      // Ctrl+V with a picture on the clipboard
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const dt = new DataTransfer();
  dt.items.add(new File([bytes], 'screenshot.png', { type: 'image/png' }));
  document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true }));
}, PNG64);
await readingDone(2);
check('a pasted picture is added and searches for itself', (await query()) === 'slope of a line, slope', await query());
check('"Search all together" appears with two pictures', await page.isVisible('#searchAll'));
await page.click('#searchAll');
const together = await query();
check('all together searches both', together.includes('adding fractions') && together.includes('slope of a line'), together);
check('both pictures are highlighted', (await page.$$('#readings .shot.active')).length === 2);
await page.click('#readings .shot:first-child .shot-text');
check('clicking a picture searches just that one', (await query()).startsWith('adding fractions') && !(await query()).includes('slope'));
check('...and only it is highlighted', (await page.$$('#readings .shot.active')).length === 1);
await page.click('#readings .shot:nth-child(2) .shot-remove');
check('a picture can be removed', (await page.$$('#readings .shot')).length === 1 && await page.isHidden('#searchAll'));

await page.setInputFiles('#img', [{ name: 'a.png', mimeType: 'image/png', buffer: png }, { name: 'b.png', mimeType: 'image/png', buffer: png }]);
await readingDone(3);
check('several chosen at once are all read', readerCalls === 4, String(readerCalls));
check('several added together search all together', await page.getAttribute('#searchAll', 'aria-pressed') === 'true');
await page.screenshot({ path: process.env.SHOT || '/tmp/finder.png', fullPage: false });
await page.click('#clearImage');
check('clearing the pictures hides them', await page.isHidden('#reading'));

const blocked = await page.evaluate(async () => { try { await fetch('https://example.com/'); return 'reached'; } catch { return 'blocked'; } });
check('the page cannot reach other sites', blocked === 'blocked');
check('no page errors', problems.filter((p) => !/example\.com|Content Security Policy/.test(p)).length === 0, JSON.stringify(problems.slice(0, 3)));

// Phone width.
await page.setViewportSize({ width: 390, height: 800 });
const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
check('no sideways scrolling at phone width', !overflow);

/* --- the same site with no Access in front: the staff password ------------------- */
mode = 'password';
const context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
const staff = await context.newPage();
const staffProblems = [];
staff.on('pageerror', (e) => staffProblems.push(e.message));
const signedOut = async (p) => p.evaluate(async () => {
  const get = async (path, init) => { const r = await fetch(path, init); return r.status; };
  return [await get('/api/library'), await get('/api/text'), await get('/api/pdfs'), await get('/api/pdf/PK-0186-00'),
    await get('/api/read-image', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })];
});
await staff.goto(base + '/');
await staff.waitForSelector('#signIn:not([hidden])', { timeout: 8000 });
check('signed out: the password form, and nothing of the finder', await staff.isHidden('#finder') && await staff.isHidden('#signOut')
  && (await staff.textContent('.sub')) === 'Staff only', await staff.textContent('.sub'));
check('signed out: every route refuses', JSON.stringify(await signedOut(staff)) === '[401,401,401,401,401]', JSON.stringify(await signedOut(staff)));
const refusedPdf = await (await context.request.get(base + '/api/pdf/PK-0186-00')).text();
check('a PDF link opened signed out points back to the finder', refusedPdf.includes('Sign in at <a href="/">the finder</a> first'));
check('the password box is ready to type in', await staff.evaluate(() => document.activeElement.id) === 'password');
await staff.screenshot({ path: (process.env.SHOT || '/tmp/finder.png').replace(/\.png$/, '_signin.png') });

await staff.fill('#password', 'not the password');
await staff.click('#signInButton');
await staff.waitForFunction(() => /not right/.test(document.getElementById('signInNote').textContent));
check('a wrong password says so and stays on the form', await staff.isVisible('#signIn') && await staff.isHidden('#finder'),
  await staff.textContent('#signInNote'));

await staff.fill('#password', PASSWORD);
await staff.press('#password', 'Enter');
await staff.waitForFunction(() => /documents/.test(document.getElementById('libinfo').textContent), null, { timeout: 8000 })
  .catch(async () => { console.log('note:', await staff.textContent('#signInNote'), 'status:', await staff.textContent('#status')); });
check('the right password opens the finder', await staff.isVisible('#finder') && await staff.isHidden('#signIn')
  && /documents/.test(await staff.textContent('.sub')), await staff.textContent('.sub'));
check('...with Sign out, and the password gone from the box', await staff.isVisible('#signOut') && (await staff.inputValue('#password')) === '');
const cookies = await context.cookies();
const session = cookies.find((c) => c.name === COOKIE);
check('the sign-in is a cookie the page cannot read, kept 30 days', Boolean(session) && session.httpOnly && session.secure
  && session.sameSite === 'Lax' && Math.round((session.expires - Date.now() / 1000) / 86400) === 30
  && !(await staff.evaluate(() => document.cookie)).includes(COOKIE), JSON.stringify(session && { ...session, value: '...' }));

await staff.fill('#q', 'pk 186');
await staff.waitForFunction(() => [...document.querySelectorAll('#results a')].some((a) => a.textContent === 'Open PDF'), null, { timeout: 5000 }).catch(() => {});
const staffPdf = await staff.evaluate(async () => { const r = await fetch('/api/pdf/PK-0186-00'); return [r.status, r.headers.get('content-type')]; });
check('signed in: search, the PDF link and the PDF all work',
  (await staff.textContent('#results li:first-child .code')) === 'PK-0186-00' && JSON.stringify(staffPdf) === '[200,"application/pdf"]', JSON.stringify(staffPdf));

await staff.reload();
await staff.waitForFunction(() => /documents/.test(document.getElementById('libinfo').textContent), null, { timeout: 8000 }).catch(() => {});
check('reloading stays signed in, with no form', await staff.isVisible('#finder') && await staff.isHidden('#signIn') && await staff.isVisible('#signOut'));

// The sign-in ends (30 days up, or the password changed) while the page is open.
await context.clearCookies();
await staff.setInputFiles('#img', { name: 'notes.png', mimeType: 'image/png', buffer: png });
await staff.waitForSelector('#signIn:not([hidden])', { timeout: 8000 }).catch(() => {});
check('a sign-in that ended mid-visit brings the form back', await staff.isVisible('#signIn') && await staff.isHidden('#finder')
  && /Sign in again/.test(await staff.textContent('#signInNote')), await staff.textContent('#signInNote'));
await staff.fill('#password', PASSWORD);
await staff.click('#signInButton');
await staff.waitForSelector('#finder:not([hidden])', { timeout: 8000 }).catch(() => {});
check('...and signing in again returns to the same page, filters not doubled',
  await staff.isVisible('#finder') && (await staff.$$('#typeBoxes input')).length === new Set(SAMPLE.documents.map((d) => d.type)).size,
  String((await staff.$$('#typeBoxes input')).length));

await staff.click('#signOut');
await staff.waitForSelector('#signIn:not([hidden])', { timeout: 8000 });
const afterSignOut = JSON.stringify(await signedOut(staff));
check('Sign out returns to the form and closes every route', await staff.isHidden('#finder')
  && afterSignOut === '[401,401,401,401,401]' && !(await context.cookies()).some((c) => c.name === COOKIE), afterSignOut);
await staff.setViewportSize({ width: 390, height: 800 });
check('the form fits a phone', !(await staff.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)));
check('no page errors with the password sign-in', staffProblems.length === 0, JSON.stringify(staffProblems.slice(0, 3)));
await context.close();

await browser.close();
server.close();
const failed = results.filter((r) => !r).length;
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
