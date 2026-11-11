'use strict';

/*
 * End-to-end checks against a real running copy of the server, with a throwaway
 * data folder and canned AI answers (MOCK_AI=1), so no API key or internet needed.
 *   npm test
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wishlist-test-'));
process.env.DATA_DIR = DATA_DIR;
process.env.ADMIN_PASSCODE = 'sleighbells';
process.env.MOCK_AI = '1';
process.env.ALLOW_PRIVATE_FETCH = '1';
process.env.FAMILY_NAMES = 'Nana, Pop';
delete process.env.ANTHROPIC_API_KEY;

const { app, store } = require('../server');
const { Store } = require('../lib/store');
const { normalizeUrl, slugTitle, parsePage } = require('../lib/linkPreview');
const { extractJson } = require('../lib/ai');
const { isBlockedAddress } = require('../lib/safeFetch');

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const PRODUCT_PAGE = `<!doctype html><html><head>
<title>Stand Mixer 5qt | Shoply</title>
<meta property="og:site_name" content="Shoply">
<meta property="og:image" content="/img/mixer.jpg">
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Product","name":"Stand Mixer 5qt &amp; Bowl","image":["https://cdn.example.com/mixer.jpg"],"offers":{"@type":"Offer","price":"329.99","priceCurrency":"USD"}}]}</script>
</head><body>hi</body></html>`;

let base;
let shop;
let server;
let shopServer;
let admin;

async function call(pathname, { method = 'GET', body, token } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(base + pathname, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* csv etc. */ }
  return { status: res.status, json, text, headers: res.headers };
}

test.before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  shopServer = http.createServer((req, res) => {
    if (req.url === '/short') { res.writeHead(302, { location: '/stand-mixer-5qt/p/12345' }); return res.end(); }
    if (req.url.startsWith('/wall')) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<title>Robot Check</title>'); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PRODUCT_PAGE);
  }).listen(0);
  await new Promise((r) => shopServer.once('listening', r));
  shop = `http://127.0.0.1:${shopServer.address().port}`;
});

test.after(() => {
  server.close();
  shopServer.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

const ids = {};

test('names: seeded from FAMILY_NAMES, added once, trimmed', async () => {
  const state = (await call('/api/state')).json;
  assert.deepEqual(state.people.map((p) => p.name), ['Nana', 'Pop']);
  ids.nana = state.people[0].id;
  ids.pop = state.people[1].id;

  const added = await call('/api/people', { method: 'POST', body: { name: '  Aunt   Sue ' } });
  assert.equal(added.status, 201);
  assert.equal(added.json.person.name, 'Aunt Sue');
  ids.sue = added.json.person.id;

  const again = await call('/api/people', { method: 'POST', body: { name: 'aunt sue' } });
  assert.equal(again.json.person.id, ids.sue, 'same name returns the same person');
  assert.equal((await call('/api/people', { method: 'POST', body: { name: '   ' } })).status, 400);
});

test('wishes: idea, link and photo all save; bad input is refused', async () => {
  const idea = await call('/api/items', { method: 'POST', body: { personId: ids.nana, source: 'idea', title: 'Warm slippers', notes: 'Size 8\nBlue' } });
  assert.equal(idea.status, 201);
  ids.slippers = idea.json.item.id;
  assert.equal(idea.json.item.notes, 'Size 8\nBlue');

  const link = await call('/api/items', { method: 'POST', body: { personId: ids.nana, source: 'link', title: 'Stand mixer', url: 'look at this https://example.com/mixer!', price: '$329.99', imageUrl: 'https://cdn.example.com/m.jpg' } });
  assert.equal(link.json.item.url, 'https://example.com/mixer');
  assert.equal(link.json.item.image, 'https://cdn.example.com/m.jpg');
  ids.mixer = link.json.item.id;

  const photo = await call('/api/items', { method: 'POST', body: { personId: ids.pop, source: 'photo', title: 'Fishing reel', image: PNG } });
  assert.equal(photo.status, 201);
  assert.match(photo.json.item.image, /^\/uploads\/[a-f0-9]+\.png$/);
  ids.reel = photo.json.item.id;
  const served = await fetch(base + photo.json.item.image);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('content-type'), 'image/png');

  assert.equal((await call('/api/items', { method: 'POST', body: { personId: ids.nana, title: '' } })).status, 400);
  assert.equal((await call('/api/items', { method: 'POST', body: { personId: 'nobody', title: 'x' } })).status, 400);
  assert.equal((await call('/api/items', { method: 'POST', body: { personId: ids.nana, title: 'x', url: 'javascript:alert(1)' } })).status, 400);
  assert.equal((await call('/api/items', { method: 'POST', body: { personId: ids.nana, title: 'x', image: 'data:image/png;base64,AAAA' } })).status, 400, 'a fake image is refused');
  const sneaky = await call('/api/items', { method: 'POST', body: { personId: ids.pop, title: 'Socks', imageUrl: 'javascript:alert(1)' } });
  assert.equal(sneaky.json.item.image, '', 'non-https picture addresses are dropped');
  ids.socks = sneaky.json.item.id;
});

test('THE SURPRISE RULE: owners never receive claim info about their own wishes', async () => {
  const before = (await call(`/api/state?viewer=${ids.nana}`)).text;

  const claimed = await call(`/api/items/${ids.slippers}/claim`, { method: 'POST', body: { viewer: ids.sue } });
  assert.equal(claimed.status, 200);
  assert.deepEqual(claimed.json.item.claim, { by: 'Aunt Sue', mine: true });

  // Owner: byte-for-byte the same answer as before the claim.
  const after = (await call(`/api/state?viewer=${ids.nana}`)).text;
  assert.equal(after, before, "the owner's view must not change at all when a wish is claimed");
  const nanaOwn = JSON.parse(after).items.filter((i) => i.personId === ids.nana);
  assert.ok(nanaOwn.length >= 2);
  for (const item of nanaOwn) assert.ok(!('claim' in item), 'no claim field on own wishes');
  assert.ok(!after.includes('Aunt Sue":') && !/"claim":\s*\{[^}]*"mine":true/.test(after));

  // Someone else shopping sees who claimed it.
  const pop = (await call(`/api/state?viewer=${ids.pop}`)).json;
  assert.deepEqual(pop.items.find((i) => i.id === ids.slippers).claim, { by: 'Aunt Sue', mine: false });
  assert.equal(pop.items.find((i) => i.id === ids.mixer).claim, null);
  assert.ok(!('claim' in pop.items.find((i) => i.id === ids.reel)), 'Pop still cannot see claims on his own list');

  // No name picked, or a made-up one: no claim info at all.
  for (const who of ['', '?viewer=made-up']) {
    const anon = (await call(`/api/state${who}`)).json;
    for (const item of anon.items) assert.ok(!('claim' in item));
  }
});

test('claims: not your own, no double claims, only the claimer can undo', async () => {
  assert.equal((await call(`/api/items/${ids.slippers}/claim`, { method: 'POST', body: { viewer: ids.nana } })).status, 400);
  const clash = await call(`/api/items/${ids.slippers}/claim`, { method: 'POST', body: { viewer: ids.pop } });
  assert.equal(clash.status, 409);
  assert.match(clash.json.error, /Aunt Sue already claimed/);
  assert.equal((await call(`/api/items/${ids.slippers}/claim`, { method: 'DELETE', body: { viewer: ids.pop } })).status, 403);
  assert.equal((await call(`/api/items/${ids.slippers}/claim`, { method: 'DELETE', body: { viewer: ids.nana } })).status, 400);
  assert.equal((await call(`/api/items/${ids.slippers}/claim`, { method: 'POST', body: { viewer: 'nobody' } })).status, 400);
});

test('editing: only the owner; removing a claimed wish looks the same to the owner', async () => {
  assert.equal((await call(`/api/items/${ids.mixer}`, { method: 'PATCH', body: { viewer: ids.pop, title: 'Hacked' } })).status, 403);
  const edit = await call(`/api/items/${ids.mixer}`, { method: 'PATCH', body: { viewer: ids.nana, title: 'Red stand mixer', notes: 'Red please' } });
  assert.equal(edit.json.item.title, 'Red stand mixer');
  assert.ok(!('claim' in edit.json.item));

  // Unclaimed wish removed: gone for everyone.
  const gone = await call(`/api/items/${ids.mixer}`, { method: 'DELETE', body: { viewer: ids.nana } });
  assert.deepEqual(gone.json, { ok: true });
  // Claimed wish removed: same answer to the owner...
  const hidden = await call(`/api/items/${ids.slippers}`, { method: 'DELETE', body: { viewer: ids.nana } });
  assert.deepEqual(hidden.json, { ok: true });
  const nana = (await call(`/api/state?viewer=${ids.nana}`)).json;
  assert.equal(nana.items.filter((i) => i.personId === ids.nana).length, 0, 'owner no longer sees either wish');
  // ...but the shopper who claimed it is told.
  const sue = (await call(`/api/state?viewer=${ids.sue}`)).json;
  const kept = sue.items.find((i) => i.id === ids.slippers);
  assert.equal(kept.removed, true);
  assert.equal(kept.claim.mine, true);
  assert.equal(sue.items.find((i) => i.id === ids.mixer), undefined);
  // Undoing the claim on a removed wish clears it out completely.
  await call(`/api/items/${ids.slippers}/claim`, { method: 'DELETE', body: { viewer: ids.sue } });
  assert.equal(store.item(ids.slippers), null);
});

test('link preview: reads product data, follows redirects, copes with bot walls', async () => {
  const good = await call('/api/preview-link', { method: 'POST', body: { url: `${shop}/stand-mixer-5qt/p/12345` } });
  assert.equal(good.status, 200);
  assert.equal(good.json.title, 'Stand Mixer 5qt & Bowl');
  assert.equal(good.json.price, '$329.99');
  assert.equal(good.json.image, 'https://cdn.example.com/mixer.jpg');
  assert.equal(good.json.site, 'Shoply');
  assert.equal(good.json.complete, true);

  const short = await call('/api/preview-link', { method: 'POST', body: { url: `${shop}/short` } });
  assert.equal(short.json.title, 'Stand Mixer 5qt & Bowl');
  assert.match(short.json.url, /stand-mixer-5qt/);

  // A shop that blocks us: mock "search" fallback supplies the name.
  const wall = await call('/api/preview-link', { method: 'POST', body: { url: `${shop}/wall/cool-blue-kettle` } });
  assert.equal(wall.json.complete, false);
  assert.equal(wall.json.title, 'Mock Product From Search');

  assert.equal((await call('/api/preview-link', { method: 'POST', body: { url: 'not a link' } })).status, 400);
});

test('photo reading: returns editable fields; rejects non-images', async () => {
  const read = await call('/api/read-photo', { method: 'POST', body: { image: PNG } });
  assert.equal(read.json.title, 'Mock Cozy Slippers');
  assert.equal(read.json.price, '$29.99');
  assert.equal(read.json.read, true);
  assert.equal((await call('/api/read-photo', { method: 'POST', body: { image: 'data:text/html;base64,PGI+' } })).status, 400);
});

test('organizer: passcode, masked own list, price checks, CSV, delete', async () => {
  assert.equal((await call('/api/admin/items')).status, 401);
  assert.equal((await call('/api/admin/login', { method: 'POST', body: { passcode: 'nope' } })).status, 401);
  const login = await call('/api/admin/login', { method: 'POST', body: { passcode: 'sleighbells' } });
  assert.equal(login.status, 200);
  admin = login.json.token;
  assert.equal((await call('/api/admin/items', { token: `${admin}x` })).status, 401);

  // Sue claims Pop's reel. The organizer sees it, unless the organizer *is* Pop.
  await call(`/api/items/${ids.reel}/claim`, { method: 'POST', body: { viewer: ids.sue } });
  const all = (await call('/api/admin/items', { token: admin })).json;
  assert.equal(all.rows.find((r) => r.id === ids.reel).claimedBy, 'Aunt Sue');
  const asPop = await call(`/api/admin/items?viewer=${ids.pop}`, { token: admin });
  const reel = asPop.json.rows.find((r) => r.id === ids.reel);
  assert.equal(reel.claimHidden, true);
  assert.ok(!('claimedBy' in reel) && !JSON.stringify(reel).includes('Aunt Sue'), 'organizer never sees claims on their own list');

  // A wish with no link: search shops + alternatives.
  const job = await call(`/api/admin/items/${ids.reel}/price-check`, { method: 'POST', token: admin, body: { mode: 'auto' } });
  assert.equal(job.status, 202);
  assert.equal(job.json.mode, 'compare');
  let result;
  for (let i = 0; i < 40 && !result; i += 1) {
    const poll = (await call(`/api/admin/jobs/${job.json.jobId}`, { token: admin })).json;
    if (poll.status === 'done') result = poll.result; else await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(result.kind, 'compare');
  assert.deepEqual(result.offers.map((o) => o.price), [27.5, 31], 'cheapest first');
  assert.equal(result.alternatives.length, 2);

  // A wish with a link: read the price straight off the page.
  const linked = await call('/api/items', { method: 'POST', body: { personId: ids.sue, source: 'link', title: 'Mixer', url: `${shop}/stand-mixer-5qt/p/12345` } });
  const job2 = await call(`/api/admin/items/${linked.json.item.id}/price-check`, { method: 'POST', token: admin, body: {} });
  assert.equal(job2.json.mode, 'link');
  let result2;
  for (let i = 0; i < 40 && !result2; i += 1) {
    const poll = (await call(`/api/admin/jobs/${job2.json.jobId}`, { token: admin })).json;
    if (poll.status === 'done') result2 = poll.result; else await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(result2.found, true);
  assert.equal(result2.method, 'page');
  assert.equal(result2.priceText, '$329.99');

  // CSV: every wish, safe against spreadsheet formulas, own claims masked.
  await call('/api/items', { method: 'POST', body: { personId: ids.sue, source: 'idea', title: '=HYPERLINK("http://evil","x")', notes: 'has, comma and "quotes"' } });
  assert.equal((await call('/api/admin/export.csv')).status, 401);
  const csv = await call('/api/admin/export.csv', { token: admin });
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  const lines = csv.text.replace(/^﻿/, '').trim().split('\r\n');
  assert.equal(lines[0].split(',')[0], 'Person');
  assert.equal(lines.length, 1 + store.data.items.length);
  assert.ok(csv.text.includes(`"'=HYPERLINK(""http://evil"",""x"")"`), 'formula is defused and quoted');
  assert.ok(csv.text.includes('"has, comma and ""quotes"""'));
  assert.ok(/Pop,Fishing reel,.*Aunt Sue/.test(csv.text));
  assert.ok(/\$27\.50,Shop A/.test(csv.text), 'latest price found is exported');
  const csvPop = await call(`/api/admin/export.csv?viewer=${ids.pop}`, { token: admin });
  assert.ok(/Pop,Fishing reel,.*\(hidden: your own list\)/.test(csvPop.text) && !/Fishing reel,.*Aunt Sue/.test(csvPop.text));

  const del = await call(`/api/admin/items/${ids.socks}`, { method: 'DELETE', token: admin });
  assert.equal(del.status, 200);
  assert.equal(store.item(ids.socks), null);

  // Removing a person takes their wishes and releases their claims.
  await call(`/api/admin/people/${ids.sue}`, { method: 'DELETE', token: admin });
  assert.equal(store.person(ids.sue), null);
  assert.equal(store.item(ids.reel).claim, null);
});

test('persistence: everything is on disk and survives a restart', async () => {
  await store.save();
  const reopened = new Store(DATA_DIR);
  assert.deepEqual(reopened.data, JSON.parse(JSON.stringify(store.data)));
  assert.ok(reopened.data.items.some((i) => i.id === ids.reel));
  assert.ok(fs.existsSync(path.join(DATA_DIR, 'uploads', reopened.item(ids.reel).imageFile)));
  // A damaged file is set aside and the backup is used.
  fs.writeFileSync(path.join(DATA_DIR, 'wishlist.json'), '{ broken');
  const rescued = new Store(DATA_DIR);
  assert.ok(rescued.data.people.length >= 2);
  assert.ok(fs.readdirSync(DATA_DIR).some((f) => f.includes('.damaged-')));
});

test('safety: private addresses are refused for link fetching', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.10', '172.20.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::ffff:127.0.0.1', 'fe80::1', 'fd00::1']) {
    assert.equal(isBlockedAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '93.184.216.34', '2606:4700:4700::1111']) assert.equal(isBlockedAddress(ip), false, ip);

  // With the test override off, the fetcher itself refuses these targets.
  const script = `
    const { checkTarget, fetchPage } = require('./lib/safeFetch');
    const bad = ['http://localhost/', 'http://127.0.0.1/', 'http://[::1]/', 'http://169.254.169.254/latest/meta-data', 'http://example.com:8080/', 'ftp://example.com/', 'http://user:pw@example.com/', 'http://printer.local/'];
    for (const u of bad) { let threw = false; try { checkTarget(new URL(u)); } catch { threw = true; } if (!threw) { console.log('ALLOWED ' + u); process.exit(1); } }
    checkTarget(new URL('https://www.example.com/p/1'));
    fetchPage('http://localtest.me/').then(() => { console.log('ALLOWED dns'); process.exit(1); }, (e) => { console.log(e.code === 'EBLOCKED' ? 'ok' : 'ok-offline'); });
  `;
  const env = { ...process.env };
  delete env.ALLOW_PRIVATE_FETCH;
  const out = execFileSync(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..'), env, encoding: 'utf8' });
  assert.match(out.trim(), /^ok/);
});

test('small parsers', () => {
  assert.equal(normalizeUrl('Check this out: https://a.co/d/abc123.'), 'https://a.co/d/abc123');
  assert.equal(normalizeUrl('target.com/p/thing'), 'https://target.com/p/thing');
  assert.equal(normalizeUrl('javascript:alert(1)'), '');
  assert.equal(normalizeUrl('just some words'), '');
  assert.equal(slugTitle('https://www.amazon.com/LEGO-Star-Wars-Millennium-Falcon/dp/B0CGY2VZWC?th=1'), 'LEGO Star Wars Millennium Falcon');
  assert.equal(slugTitle('https://example.com/p/12345'), '');
  assert.deepEqual(extractJson('Sure!\n```json\n{"title":"A {b}","price":"$5"}\n```'), { title: 'A {b}', price: '$5' });
  assert.deepEqual(extractJson('I found it. {"price": 12.5, "note": "has } brace"} Hope that helps'), { price: 12.5, note: 'has } brace' });
  assert.equal(extractJson('no json here'), null);
  const og = parsePage('<title>Robot Check</title>', 'https://shop.example/x');
  assert.equal(og.title, '');
  const meta = parsePage('<meta property="og:title" content="Wool Socks - Shop Example"><meta property="product:price:amount" content="1.299,00"><meta property="product:price:currency" content="EUR"><meta property="og:image" content="http://shop.example/s.jpg">', 'https://shop.example/x');
  assert.equal(meta.title, 'Wool Socks - Shop Example');
  assert.equal(meta.price, '€1,299.00');
  assert.equal(meta.image, 'https://shop.example/s.jpg');
});
