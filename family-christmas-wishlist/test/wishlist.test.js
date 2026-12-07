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
process.env.DEFAULT_TREE = 'Testfam';
process.env.HOST_PASSCODE = 'northpole';
delete process.env.TREE_MONTHLY_LOOKUP_LIMIT;
delete process.env.TREE_MONTHLY_SEARCH_LIMIT;
delete process.env.ANTHROPIC_API_KEY;

const { app, trees, picturesIdle } = require('../server');
const store = trees.get('Testfam'); // the first family's tree; most tests run against it
const TREE_DIR = path.join(DATA_DIR, 'trees', 'testfam');
const { Store } = require('../lib/store');
const { normalizeUrl, slugTitle, parsePage } = require('../lib/linkPreview');
const { extractJson } = require('../lib/ai');
const { isBlockedAddress } = require('../lib/safeFetch');

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

// A real (if tiny) PNG, padded past the 64-byte minimum a downloaded picture must have.
const BIG_PNG = Buffer.concat([Buffer.from(PNG.split(',')[1], 'base64'), Buffer.alloc(80)]);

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

/**
 * `as` is a person's session token (from signing in with their PIN); `token` is an
 * organizer's or the host's pass. Family routes are sent to the `tree` named
 * (Testfam unless told otherwise); `raw` sends the path exactly as written.
 */
async function call(pathname, { method = 'GET', body, token, as, tree = 'Testfam', raw = false } = {}) {
  if (!raw && pathname.startsWith('/api/') && !pathname.startsWith('/api/host')) pathname = `/api/t/${tree}${pathname.slice(4)}`;
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  if (as) headers['X-Wishlist-Session'] = as;
  const res = await fetch(base + pathname, { method, headers, redirect: 'manual', body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* csv etc. */ }
  return { status: res.status, json, text, headers: res.headers };
}

const signIn = (personId, pin, create = false) => call('/api/login', { method: 'POST', body: { personId, pin, create } });

async function finished(jobPath, opts) {
  for (let i = 0; i < 60; i += 1) {
    const poll = await call(jobPath, opts);
    assert.equal(poll.status, 200);
    if (poll.json.status === 'done') return poll.json.result;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('price check never finished');
}

test.before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  shopServer = http.createServer((req, res) => {
    if (req.url === '/short') { res.writeHead(302, { location: '/stand-mixer-5qt/p/12345' }); return res.end(); }
    if (req.url === '/img/gift.png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(BIG_PNG); }
    if (req.url === '/img/fake.png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end('<html>not a picture</html>'.repeat(10)); }
    if (req.url === '/picture-page') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(`<title>Cozy Socks | Sockshop</title><meta property="og:image" content="http://${req.headers.host}/img/gift.png">`);
    }
    if (req.url === '/amazon-style') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(`<title>Amazon.com : Robot Check</title><img id="landingImage" data-old-hires="https://m.media-amazon.example/I/abc.jpg" src="x.jpg">`);
    }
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
const sess = {}; // session tokens, one per signed-in person

test('names and PINs: first tap chooses a PIN, "Add my name" sets one too', async () => {
  const state = (await call('/api/state')).json;
  assert.deepEqual(state.people.map((p) => [p.name, p.hasPin]), [['Nana', false], ['Pop', false]]);
  assert.equal(state.me, null);
  ids.nana = state.people[0].id;
  ids.pop = state.people[1].id;

  // A seeded name has no PIN: entering one does nothing until you explicitly choose it.
  const early = await signIn(ids.nana, '1111');
  assert.equal(early.status, 409);
  assert.equal(early.json.code, 'choose-pin');
  for (const bad of ['', '12', '12345', 'abcd', '12 4']) assert.equal((await signIn(ids.nana, bad, true)).status, 400, `PIN "${bad}"`);

  const nana = await signIn(ids.nana, '1111', true);
  assert.equal(nana.status, 200);
  assert.match(nana.json.token, /^[a-f0-9]{64}$/);
  sess.nana = nana.json.token;
  sess.pop = (await signIn(ids.pop, '2222', true)).json.token;

  // Once set, nobody can "choose" it again.
  const again = await signIn(ids.nana, '9999', true);
  assert.equal(again.status, 409);
  assert.equal(again.json.code, 'has-pin');

  const added = await call('/api/people', { method: 'POST', body: { name: '  Aunt   Sue ', pin: '3333' } });
  assert.equal(added.status, 201);
  assert.equal(added.json.person.name, 'Aunt Sue');
  ids.sue = added.json.person.id;
  sess.sue = added.json.token;

  // Adding a name that exists is refused; it must never hand out a way in.
  const dupe = await call('/api/people', { method: 'POST', body: { name: 'aunt sue', pin: '4444' } });
  assert.equal(dupe.status, 409);
  assert.ok(!dupe.json.token);
  assert.equal((await call('/api/people', { method: 'POST', body: { name: '   ', pin: '4444' } })).status, 400);
  assert.equal((await call('/api/people', { method: 'POST', body: { name: 'No Pin' } })).status, 400);

  const mine = (await call('/api/state', { as: sess.sue })).json;
  assert.deepEqual(mine.me, { id: ids.sue, name: 'Aunt Sue' });
  assert.ok(mine.people.every((p) => p.hasPin));
  // PINs are stored hashed, and tokens too.
  const disk = JSON.stringify(store.data);
  assert.ok(!disk.includes(sess.sue) && !/"pin":\s*"\d{4}"/.test(disk) && !disk.includes('"3333"'));
});

test('no peeking: you are who your PIN says you are, not who you claim to be', async () => {
  // Without signing in: names only, and nothing can be changed.
  const anon = (await call('/api/state')).json;
  assert.deepEqual(anon.items, []);
  for (const [pathname, method] of [['/api/items', 'POST'], ['/api/preview-link', 'POST'], ['/api/read-photo', 'POST'], ['/api/items/x/claim', 'POST'], ['/api/items/x/price-check', 'POST'], ['/api/jobs/x', 'GET']]) {
    const res = await call(pathname, { method, body: method === 'POST' ? { personId: ids.nana, viewer: ids.nana, title: 'x' } : undefined });
    assert.equal(res.status, 401, pathname);
    assert.equal(res.json.code, 'signin');
  }
  // The old trick of just naming someone no longer works.
  const spoofed = (await call(`/api/state?viewer=${ids.nana}`)).json;
  assert.equal(spoofed.me, null);
  assert.equal((await call('/api/state', { as: 'made-up-token' })).json.me, null);

  // Wrong PINs: counted, then the name locks. The right PIN doesn't help while locked.
  const locky = await call('/api/people', { method: 'POST', body: { name: 'Locky', pin: '5555' } });
  const wrong1 = await signIn(locky.json.person.id, '0000');
  assert.equal(wrong1.status, 403);
  assert.match(wrong1.json.error, /4 tries left/);
  assert.equal((await signIn(locky.json.person.id, '5555')).status, 200, 'the right PIN works and clears the count');
  for (let i = 0; i < 4; i += 1) assert.equal((await signIn(locky.json.person.id, '0000')).status, 403);
  assert.equal((await signIn(locky.json.person.id, '0000')).status, 429, 'fifth wrong try locks the name');
  const locked = await signIn(locky.json.person.id, '5555');
  assert.equal(locked.status, 429);
  assert.match(locked.json.error, /locked for 15 more minutes/);
  // A device that was already signed in keeps working.
  assert.equal((await call('/api/state', { as: locky.json.token })).json.me.name, 'Locky');

  // Organizer reset: PIN gone, lock lifted, every device signed out, new PIN chosen on the next visit.
  admin = (await call('/api/admin/login', { method: 'POST', body: { passcode: 'sleighbells' } })).json.token;
  assert.equal((await call(`/api/admin/people/${locky.json.person.id}/reset-pin`, { method: 'POST' })).status, 401);
  const reset = await call(`/api/admin/people/${locky.json.person.id}/reset-pin`, { method: 'POST', token: admin });
  assert.equal(reset.status, 200);
  assert.equal(reset.json.person.hasPin, false);
  assert.equal((await call('/api/state', { as: locky.json.token })).json.me, null, 'old devices are signed out');
  assert.equal((await signIn(locky.json.person.id, '5555')).json.code, 'choose-pin', 'the old PIN no longer opens anything');
  const fresh = await signIn(locky.json.person.id, '6666', true);
  assert.equal(fresh.status, 200);
  assert.equal((await signIn(locky.json.person.id, '6666')).status, 200);

  // Signing out ends just that device.
  assert.equal((await call('/api/logout', { method: 'POST', as: fresh.json.token })).status, 200);
  assert.equal((await call('/api/state', { as: fresh.json.token })).json.me, null);

  // The organizer can add a name ahead of time; it has no PIN until its owner picks one.
  const pre = await call('/api/admin/people', { method: 'POST', token: admin, body: { name: 'Uncle Bo' } });
  assert.equal(pre.status, 201);
  assert.equal(pre.json.person.hasPin, false);
  assert.equal((await call('/api/admin/people', { method: 'POST', body: { name: 'Sneaky' } })).status, 401);
  for (const id of [locky.json.person.id, pre.json.person.id]) await call(`/api/admin/people/${id}`, { method: 'DELETE', token: admin });
  assert.equal(store.data.sessions.filter((s) => s.personId === locky.json.person.id).length, 0);
});

test('wishes: idea, link and photo all save; bad input is refused', async () => {
  const idea = await call('/api/items', { method: 'POST', as: sess.nana, body: { source: 'idea', title: 'Warm slippers', notes: 'Size 8\nBlue' } });
  assert.equal(idea.status, 201);
  ids.slippers = idea.json.item.id;
  assert.equal(idea.json.item.notes, 'Size 8\nBlue');

  const link = await call('/api/items', { method: 'POST', as: sess.nana, body: { source: 'link', title: 'Stand mixer', url: 'look at this https://example.com/mixer!', price: '$329.99', imageUrl: 'https://cdn.example.com/m.jpg' } });
  assert.equal(link.json.item.url, 'https://example.com/mixer');
  assert.equal(link.json.item.image, 'https://cdn.example.com/m.jpg');
  ids.mixer = link.json.item.id;

  // Naming someone else in the request changes nothing: the wish goes on your own list.
  const photo = await call('/api/items', { method: 'POST', as: sess.pop, body: { personId: ids.nana, source: 'photo', title: 'Fishing reel', image: PNG } });
  assert.equal(photo.status, 201);
  assert.equal(photo.json.item.personId, ids.pop);
  assert.match(photo.json.item.image, /^\/uploads\/testfam\/[a-f0-9]+\.png$/);
  ids.reel = photo.json.item.id;
  const served = await fetch(base + photo.json.item.image);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('content-type'), 'image/png');

  assert.equal((await call('/api/items', { method: 'POST', as: sess.nana, body: { title: '' } })).status, 400);
  assert.equal((await call('/api/items', { method: 'POST', as: sess.nana, body: { title: 'x', url: 'javascript:alert(1)' } })).status, 400);
  assert.equal((await call('/api/items', { method: 'POST', as: sess.nana, body: { title: 'x', image: 'data:image/png;base64,AAAA' } })).status, 400, 'a fake image is refused');
  const sneaky = await call('/api/items', { method: 'POST', as: sess.pop, body: { title: 'Socks', imageUrl: 'javascript:alert(1)' } });
  assert.equal(sneaky.json.item.image, '', 'non-https picture addresses are dropped');
  ids.socks = sneaky.json.item.id;
});

test('THE SURPRISE RULE: owners never receive claim info about their own wishes', async () => {
  await picturesIdle(); // let background picture checks settle so the before/after views compare fairly
  const before = (await call('/api/state', { as: sess.nana })).text;

  const claimed = await call(`/api/items/${ids.slippers}/claim`, { method: 'POST', as: sess.sue });
  assert.equal(claimed.status, 200);
  assert.deepEqual(claimed.json.item.claim, { mine: true });

  // Owner: byte-for-byte the same answer as before the claim.
  const after = (await call('/api/state', { as: sess.nana })).text;
  assert.equal(after, before, "the owner's view must not change at all when a wish is claimed");
  const nanaOwn = JSON.parse(after).items.filter((i) => i.personId === ids.nana);
  assert.ok(nanaOwn.length >= 2);
  for (const item of nanaOwn) assert.ok(!('claim' in item), 'no claim field on own wishes');
  assert.ok(!after.includes('"mine":true'));

  // Someone else shopping sees that it is claimed, but not by whom.
  const pop = (await call('/api/state', { as: sess.pop })).json;
  assert.deepEqual(pop.items.find((i) => i.id === ids.slippers).claim, { mine: false });
  assert.equal(pop.items.find((i) => i.id === ids.mixer).claim, null);
  assert.ok(!('claim' in pop.items.find((i) => i.id === ids.reel)), 'Pop still cannot see claims on his own list');
});

test('claims: not your own, no double claims, only the claimer can undo', async () => {
  assert.equal((await call(`/api/items/${ids.slippers}/claim`, { method: 'POST', as: sess.nana })).status, 400);
  const clash = await call(`/api/items/${ids.slippers}/claim`, { method: 'POST', as: sess.pop });
  assert.equal(clash.status, 409);
  assert.equal(clash.json.error, 'Someone already claimed this one.');
  assert.equal((await call(`/api/items/${ids.slippers}/claim`, { method: 'DELETE', as: sess.pop })).status, 403);
  assert.equal((await call(`/api/items/${ids.slippers}/claim`, { method: 'DELETE', as: sess.nana })).status, 400);
  // Pop's session with Sue's id in the body is still Pop.
  assert.equal((await call(`/api/items/${ids.slippers}/claim`, { method: 'DELETE', as: sess.pop, body: { viewer: ids.sue } })).status, 403);
});

test('gift buyers: price search only for gifts you claimed, never shown to the owner', async () => {
  await picturesIdle(); // let background picture checks settle so the before/after views compare fairly
  const ownerBefore = (await call('/api/state', { as: sess.nana })).text;
  const ask = (as, mode) => call(`/api/items/${ids.slippers}/price-check`, { method: 'POST', as, body: { mode } });

  // Sue claimed the slippers. Pop (didn't claim) and Nana (owner) get the same refusal.
  assert.equal((await ask(sess.pop)).status, 403);
  const owner = await ask(sess.nana);
  assert.equal(owner.status, 403);
  assert.equal(owner.text, (await call(`/api/items/${ids.mixer}/price-check`, { method: 'POST', as: sess.nana, body: {} })).text,
    'the owner gets the same answer for a claimed and an unclaimed wish');
  assert.equal((await call(`/api/items/${ids.mixer}/price-check`, { method: 'POST', as: sess.sue, body: {} })).status, 403, 'unclaimed wish');

  const start = await ask(sess.sue);
  assert.equal(start.status, 202);
  assert.equal(start.json.mode, 'compare');
  // Nobody but the buyer can read the running search.
  assert.equal((await call(`/api/jobs/${start.json.jobId}`, { as: sess.pop })).status, 404);
  assert.equal((await call(`/api/jobs/${start.json.jobId}`, { as: sess.nana })).status, 404);
  assert.equal((await call(`/api/jobs/${start.json.jobId}`)).status, 401);
  const result = await finished(`/api/jobs/${start.json.jobId}`, { as: sess.sue });
  assert.deepEqual(result.offers.map((o) => o.price), [27.5, 31]);
  assert.equal(result.alternatives.length, 2);
  for (let i = 0; i < 40 && !store.item(ids.slippers).lastCheck; i += 1) await new Promise((r) => setTimeout(r, 25));

  // The saved result rides along for the buyer only.
  const sue = (await call('/api/state', { as: sess.sue })).json;
  assert.equal(sue.items.find((i) => i.id === ids.slippers).priceCheck.best.priceText, '$27.50');
  assert.ok(!(await call('/api/state', { as: sess.pop })).text.includes('priceCheck'), 'other shoppers do not get the results');
  assert.equal((await call('/api/state', { as: sess.nana })).text, ownerBefore, "the owner's view is untouched by a price search");

  // Asking again soon reuses the saved answer instead of paying for a new search.
  const again = await ask(sess.sue);
  assert.equal(again.status, 200);
  assert.equal(again.json.reused, true);
  assert.equal(again.json.result.at, result.at);
});

test('editing: only the owner; removing a claimed wish looks the same to the owner', async () => {
  await picturesIdle(); // let background picture checks settle so the before/after views compare fairly
  assert.equal((await call(`/api/items/${ids.mixer}`, { method: 'PATCH', as: sess.pop, body: { viewer: ids.nana, title: 'Hacked' } })).status, 403);
  const edit = await call(`/api/items/${ids.mixer}`, { method: 'PATCH', as: sess.nana, body: { title: 'Red stand mixer', notes: 'Red please' } });
  assert.equal(edit.json.item.title, 'Red stand mixer');
  assert.ok(!('claim' in edit.json.item));

  // Unclaimed wish removed: gone for everyone.
  const gone = await call(`/api/items/${ids.mixer}`, { method: 'DELETE', as: sess.nana });
  assert.deepEqual(gone.json, { ok: true });
  // Claimed wish removed: same answer to the owner...
  const hidden = await call(`/api/items/${ids.slippers}`, { method: 'DELETE', as: sess.nana });
  assert.deepEqual(hidden.json, { ok: true });
  const nana = (await call('/api/state', { as: sess.nana })).json;
  assert.equal(nana.items.filter((i) => i.personId === ids.nana).length, 0, 'owner no longer sees either wish');
  // ...but the shopper who claimed it is told.
  const sue = (await call('/api/state', { as: sess.sue })).json;
  const kept = sue.items.find((i) => i.id === ids.slippers);
  assert.equal(kept.removed, true);
  assert.equal(kept.claim.mine, true);
  assert.equal(sue.items.find((i) => i.id === ids.mixer), undefined);
  // Undoing the claim on a removed wish clears it out completely.
  await call(`/api/items/${ids.slippers}/claim`, { method: 'DELETE', as: sess.sue });
  assert.equal(store.item(ids.slippers), null);
});

test('link preview: reads product data, follows redirects, copes with bot walls', async () => {
  const preview = (url) => call('/api/preview-link', { method: 'POST', as: sess.nana, body: { url } });
  const good = await preview(`${shop}/stand-mixer-5qt/p/12345`);
  assert.equal(good.status, 200);
  assert.equal(good.json.title, 'Stand Mixer 5qt & Bowl');
  assert.equal(good.json.price, '$329.99');
  assert.equal(good.json.image, 'https://cdn.example.com/mixer.jpg');
  assert.equal(good.json.site, 'Shoply');
  assert.equal(good.json.complete, true);

  const short = await preview(`${shop}/short`);
  assert.equal(short.json.title, 'Stand Mixer 5qt & Bowl');
  assert.match(short.json.url, /stand-mixer-5qt/);

  // A shop that blocks us: mock "search" fallback supplies the name.
  const wall = await preview(`${shop}/wall/cool-blue-kettle`);
  assert.equal(wall.json.complete, false);
  assert.equal(wall.json.title, 'Mock Product From Search');

  assert.equal((await preview('not a link')).status, 400);
});

test('photo reading: returns editable fields; rejects non-images', async () => {
  const read = await call('/api/read-photo', { method: 'POST', as: sess.nana, body: { image: PNG } });
  assert.equal(read.json.title, 'Mock Cozy Slippers');
  assert.equal(read.json.price, '$29.99');
  assert.equal(read.json.read, true);
  assert.equal((await call('/api/read-photo', { method: 'POST', as: sess.nana, body: { image: 'data:text/html;base64,PGI+' } })).status, 400);
});

test('organizer: passcode, masked own list, price checks, CSV, delete', async () => {
  assert.equal((await call('/api/admin/items')).status, 401);
  assert.equal((await call('/api/admin/items', { as: sess.nana })).status, 401, 'a family PIN is not the organizer passcode');
  assert.equal((await call('/api/admin/login', { method: 'POST', body: { passcode: 'nope' } })).status, 401);
  const login = await call('/api/admin/login', { method: 'POST', body: { passcode: 'sleighbells' } });
  assert.equal(login.status, 200);
  admin = login.json.token;
  assert.equal((await call('/api/admin/items', { token: `${admin}x` })).status, 401);

  // Sue claims Pop's reel. The organizer sees it, unless the organizer *is* Pop.
  await call(`/api/items/${ids.reel}/claim`, { method: 'POST', as: sess.sue });
  const all = (await call('/api/admin/items', { token: admin })).json;
  const reelRow = all.rows.find((r) => r.id === ids.reel);
  assert.equal(reelRow.claimed, true);
  assert.ok(!JSON.stringify(reelRow).includes('Aunt Sue'), 'the organizer is not told who claimed it');
  assert.ok(all.people.every((p) => 'hasPin' in p) && !JSON.stringify(all).includes('salt'));
  const asPop = await call('/api/admin/items', { token: admin, as: sess.pop });
  const reel = asPop.json.rows.find((r) => r.id === ids.reel);
  assert.equal(reel.claimHidden, true);
  assert.ok(!('claimed' in reel) && !JSON.stringify(reel).includes('Aunt Sue'), 'organizer never sees claims on their own list');

  // A wish with no link: search shops + alternatives.
  const job = await call(`/api/admin/items/${ids.reel}/price-check`, { method: 'POST', token: admin, body: { mode: 'auto' } });
  assert.equal(job.status, 202);
  assert.equal(job.json.mode, 'compare');
  const result = await finished(`/api/admin/jobs/${job.json.jobId}`, { token: admin });
  assert.equal(result.kind, 'compare');
  assert.deepEqual(result.offers.map((o) => o.price), [27.5, 31], 'cheapest first');
  assert.equal(result.alternatives.length, 2);

  // A wish with a link: read the price straight off the page.
  const linked = await call('/api/items', { method: 'POST', as: sess.sue, body: { source: 'link', title: 'Mixer', url: `${shop}/stand-mixer-5qt/p/12345` } });
  const job2 = await call(`/api/admin/items/${linked.json.item.id}/price-check`, { method: 'POST', token: admin, body: {} });
  assert.equal(job2.json.mode, 'link');
  const result2 = await finished(`/api/admin/jobs/${job2.json.jobId}`, { token: admin });
  assert.equal(result2.found, true);
  assert.equal(result2.method, 'page');
  assert.equal(result2.priceText, '$329.99');

  // CSV: every wish, safe against spreadsheet formulas, own claims masked.
  await call('/api/items', { method: 'POST', as: sess.sue, body: { source: 'idea', title: '=HYPERLINK("http://evil","x")', notes: 'has, comma and "quotes"' } });
  assert.equal((await call('/api/admin/export.csv')).status, 401);
  for (let i = 0; i < 40 && !store.item(ids.reel).lastCheck; i += 1) await new Promise((r) => setTimeout(r, 25));
  const csv = await call('/api/admin/export.csv', { token: admin });
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  const lines = csv.text.replace(/^﻿/, '').trim().split('\r\n');
  assert.equal(lines[0].split(',')[0], 'Person');
  assert.equal(lines.length, 1 + store.data.items.length);
  assert.ok(csv.text.includes(`"'=HYPERLINK(""http://evil"",""x"")"`), 'formula is defused and quoted');
  assert.ok(csv.text.includes('"has, comma and ""quotes"""'));
  assert.ok(/Pop,Fishing reel,,,,Yes,\d{4}-/.test(csv.text) && !/Fishing reel,.*Aunt Sue/.test(csv.text), 'CSV says claimed, without a name');
  assert.ok(/\$27\.50,Shop A/.test(csv.text), 'latest price found is exported');
  const csvPop = await call('/api/admin/export.csv', { token: admin, as: sess.pop });
  assert.ok(/Pop,Fishing reel,.*\(hidden: your own list\)/.test(csvPop.text) && !/Fishing reel,.*Aunt Sue/.test(csvPop.text));

  const del = await call(`/api/admin/items/${ids.socks}`, { method: 'DELETE', token: admin });
  assert.equal(del.status, 200);
  assert.equal(store.item(ids.socks), null);

  // Removing a person takes their wishes, releases their claims and signs them out.
  await call(`/api/admin/people/${ids.sue}`, { method: 'DELETE', token: admin });
  assert.equal(store.person(ids.sue), null);
  assert.equal(store.item(ids.reel).claim, null);
  assert.equal((await call('/api/state', { as: sess.sue })).json.me, null);
});

// ---------------------------------------------------------------- many trees ----

let host;
const smith = {};

test('trees: only the host creates them, and each gets its own link', async () => {
  assert.equal((await call('/api/host/trees')).status, 401);
  assert.equal((await call('/api/host/trees', { token: admin })).status, 401, "a family's organizer pass is not the host pass");
  assert.equal((await call('/api/host/login', { method: 'POST', body: { passcode: 'sleighbells' } })).status, 401);
  host = (await call('/api/host/login', { method: 'POST', body: { passcode: 'northpole' } })).json.token;
  assert.ok(host);

  const before = (await call('/api/host/trees', { token: host })).json;
  assert.deepEqual(before.trees.map((t) => [t.name, t.isFirst]), [['Testfam', true]]);
  assert.deepEqual(before.trees[0].limits, { lookups: null, searches: null }, 'the first tree has no monthly cap');
  assert.deepEqual(before.defaults, { lookups: 150, searches: 40 });

  const create = (body) => call('/api/host/trees', { method: 'POST', token: host, body });
  assert.equal((await call('/api/host/trees', { method: 'POST', body: { name: 'Smith', passcode: 'candycane' } })).status, 401);
  for (const bad of ['', 'a', 'Has Space', 'host', 'API', '../etc', 'x.y', '-dash']) assert.equal((await create({ name: bad, passcode: 'candycane' })).status, 400, `name "${bad}"`);
  assert.equal((await create({ name: 'Smith', passcode: 'abc' })).status, 400, 'passcode too short');
  const made = await create({ name: 'Smith', passcode: 'candycane' });
  assert.equal(made.status, 201);
  assert.equal(made.json.tree.title, 'Smith Christmas Wishlist');
  assert.deepEqual(made.json.tree.limits, { lookups: 150, searches: 40 });
  assert.equal((await create({ name: 'smith', passcode: 'candycane' })).status, 409, 'names differ by more than capitals');
  assert.equal((await create({ name: 'Testfam', passcode: 'candycane' })).status, 409);
  assert.ok(!JSON.stringify(trees.get('Smith').data).includes('candycane'), 'organizer passcodes are stored hashed');

  // Addresses: each tree is the same page at its own link.
  const page = async (pathname) => { const r = await fetch(base + pathname, { redirect: 'manual' }); return { status: r.status, location: r.headers.get('location'), type: r.headers.get('content-type') || '' }; };
  assert.deepEqual([(await page('/')).status, (await page('/')).location], [302, '/Testfam']);
  for (const ok of ['/Testfam', '/Smith', '/smith', '/SMITH', '/host']) {
    const r = await page(ok);
    assert.equal(r.status, 200, ok);
    assert.match(r.type, /text\/html/);
  }
  assert.equal((await page('/Jones')).status, 404);
  assert.equal((await page('/app.js')).status, 200);
  const none = await call('/api/state', { tree: 'Jones' });
  assert.equal(none.status, 404);
  assert.equal(none.json.code, 'no-tree');

  // Pages left open from before trees still reach the first tree.
  assert.equal((await call('/api/state', { raw: true })).json.tree.name, 'Testfam');
});

test('trees: one family can never see or touch another', async () => {
  const fresh = (await call('/api/state', { tree: 'Smith' })).json;
  assert.deepEqual(fresh.tree, { name: 'Smith', title: 'Smith Christmas Wishlist' });
  assert.deepEqual(fresh.people, [], "another family's names are not shown");

  // Being signed in to Testfam means nothing on Smith.
  assert.equal((await call('/api/state', { tree: 'Smith', as: sess.nana })).json.me, null);
  assert.equal((await call('/api/items', { tree: 'Smith', method: 'POST', as: sess.nana, body: { title: 'Sneaky' } })).status, 401);
  assert.equal((await signIn(ids.nana, '1111')).status, 200);
  assert.equal((await call('/api/login', { tree: 'Smith', method: 'POST', body: { personId: ids.nana, pin: '1111' } })).status, 404, 'Nana does not exist on the Smith tree');

  // Organizer passes are per tree, and so are the passcodes.
  assert.equal((await call('/api/admin/items', { tree: 'Smith', token: admin })).status, 401, "Testfam's organizer cannot open Smith's view");
  assert.equal((await call('/api/admin/items', { tree: 'Smith', token: host })).status, 401);
  assert.equal((await call('/api/admin/login', { tree: 'Smith', method: 'POST', body: { passcode: 'sleighbells' } })).status, 401);
  smith.admin = (await call('/api/admin/login', { tree: 'Smith', method: 'POST', body: { passcode: 'candycane' } })).json.token;
  assert.equal((await call('/api/admin/items', { tree: 'Smith', token: smith.admin })).status, 200);
  assert.equal((await call('/api/admin/items', { token: smith.admin })).status, 401, "Smith's organizer cannot open Testfam's view");

  // The same first name on both trees is two different people.
  const nana2 = await call('/api/people', { tree: 'Smith', method: 'POST', body: { name: 'Nana', pin: '9999' } });
  assert.equal(nana2.status, 201);
  smith.nana = nana2.json.token;
  smith.bo = (await call('/api/people', { tree: 'Smith', method: 'POST', body: { name: 'Bo', pin: '8888' } })).json.token;
  assert.equal((await call('/api/state', { as: smith.nana })).json.me, null, "Smith's Nana is not signed in on Testfam");

  const wish = await call('/api/items', { tree: 'Smith', method: 'POST', as: smith.nana, body: { source: 'photo', title: 'Smith family secret', image: PNG } });
  assert.match(wish.json.item.image, /^\/uploads\/smith\/[a-f0-9]+\.png$/);
  smith.wish = wish.json.item.id;
  smith.wish2 = (await call('/api/items', { tree: 'Smith', method: 'POST', as: smith.nana, body: { title: 'Second wish' } })).json.item.id;
  const file = path.basename(wish.json.item.image);
  assert.ok(fs.existsSync(path.join(DATA_DIR, 'trees', 'smith', 'uploads', file)));
  assert.ok(!fs.existsSync(path.join(TREE_DIR, 'uploads', file)));
  assert.equal((await fetch(`${base}/uploads/smith/${file}`)).status, 200);
  assert.equal((await fetch(`${base}/uploads/testfam/${file}`)).status, 404);
  assert.equal((await fetch(`${base}/uploads/smith/..%2F..%2Ftestfam%2Fwishlist.json`)).status, 404);

  // Nothing of Smith's shows up anywhere on Testfam, or the other way round.
  for (const who of [sess.nana, sess.pop]) assert.ok(!(await call('/api/state', { as: who })).text.includes('Smith family secret'));
  assert.ok(!(await call('/api/admin/items', { token: admin })).text.includes('Smith family secret'));
  assert.ok(!(await call('/api/admin/export.csv', { token: admin })).text.includes('Smith family secret'));
  assert.ok(!(await call('/api/state', { tree: 'Smith', as: smith.bo })).text.includes('Fishing reel'));
  assert.equal((await call(`/api/items/${smith.wish}/claim`, { method: 'POST', as: sess.pop })).status, 404, 'a Smith wish cannot be claimed from Testfam');
  assert.equal((await call(`/api/admin/items/${smith.wish}`, { method: 'DELETE', token: admin })).status, 404);
  assert.equal((await call(`/api/admin/people/${ids.pop}/reset-pin`, { tree: 'Smith', method: 'POST', token: smith.admin })).status, 404);
  assert.ok(!fs.readFileSync(path.join(TREE_DIR, 'wishlist.json'), 'utf8').includes('Smith family secret'));
});

test('trees: each has its own monthly allowance, set by the host', async () => {
  const edit = (body, key = 'smith') => call(`/api/host/trees/${key}`, { method: 'PATCH', token: host, body });
  assert.equal((await call('/api/host/trees/smith', { method: 'PATCH', body: { title: 'x' } })).status, 401);
  assert.equal((await edit({ limits: { lookups: -1, searches: 1 } })).status, 400);
  assert.equal((await edit({ limits: { lookups: 1.5, searches: 1 } })).status, 400);
  const capped = await edit({ limits: { lookups: 1, searches: 1 }, title: 'The Smiths' });
  assert.deepEqual(capped.json.tree.limits, { lookups: 1, searches: 1 });
  assert.equal((await call('/api/state', { tree: 'Smith' })).json.tree.title, 'The Smiths');

  // One photo read allowed, then the tree is told to type it in instead.
  const read = () => call('/api/read-photo', { tree: 'Smith', method: 'POST', as: smith.nana, body: { image: PNG } });
  assert.equal((await read()).json.read, true);
  const over = await read();
  assert.equal(over.json.read, false);
  assert.equal(over.json.busy, true);

  // One price search allowed, for organizer and buyers alike.
  const first = await call(`/api/admin/items/${smith.wish}/price-check`, { tree: 'Smith', method: 'POST', token: smith.admin, body: {} });
  assert.equal(first.status, 202);
  await finished(`/api/admin/jobs/${first.json.jobId}`, { tree: 'Smith', token: smith.admin });
  assert.equal((await call(`/api/admin/jobs/${first.json.jobId}`, { token: admin })).status, 404, "another tree's organizer cannot read the job");
  const second = await call(`/api/admin/items/${smith.wish2}/price-check`, { tree: 'Smith', method: 'POST', token: smith.admin, body: {} });
  assert.equal(second.status, 429);
  assert.match(second.json.error, /used up for the month/);
  await call(`/api/items/${smith.wish2}/claim`, { tree: 'Smith', method: 'POST', as: smith.bo });
  assert.equal((await call(`/api/items/${smith.wish2}/price-check`, { tree: 'Smith', method: 'POST', as: smith.bo, body: {} })).status, 429);

  // The host sees counts, never content. Testfam is unaffected by Smith's cap.
  const list = await call('/api/host/trees', { token: host });
  const row = list.json.trees.find((t) => t.key === 'smith');
  assert.deepEqual([row.people, row.wishes, row.usage.lookups, row.usage.searches], [2, 2, 1, 1]);
  assert.ok(!list.text.includes('Smith family secret') && !list.text.includes('Nana'));
  assert.equal((await call('/api/read-photo', { method: 'POST', as: sess.nana, body: { image: PNG } })).json.read, true);

  // Lifting the cap (blank = no cap) lets searches run again; a new passcode replaces the old one.
  assert.deepEqual((await edit({ limits: { lookups: '', searches: null }, passcode: 'gingerbread' })).json.tree.limits, { lookups: null, searches: null });
  assert.equal((await call(`/api/admin/items/${smith.wish2}/price-check`, { tree: 'Smith', method: 'POST', token: smith.admin, body: {} })).status, 202);
  assert.equal((await call('/api/admin/login', { tree: 'Smith', method: 'POST', body: { passcode: 'candycane' } })).status, 401);
  assert.equal((await call('/api/admin/login', { tree: 'Smith', method: 'POST', body: { passcode: 'gingerbread' } })).status, 200);
});

test('trees: deleting one removes its folder and nothing else', async () => {
  const del = (key, confirm, token = host) => call(`/api/host/trees/${key}`, { method: 'DELETE', token, body: { confirm } });
  assert.equal((await del('smith', 'Smith', smith.admin)).status, 401);
  assert.equal((await del('smith', 'Smyth')).status, 400, 'the name must be typed to confirm');
  assert.equal((await del('testfam', 'Testfam')).status, 400, 'the first tree cannot be deleted from the host page');
  const itemsBefore = store.data.items.length;
  assert.equal((await del('smith', 'Smith')).status, 200);
  assert.ok(!fs.existsSync(path.join(DATA_DIR, 'trees', 'smith')));
  assert.equal((await fetch(`${base}/Smith`)).status, 404);
  assert.equal((await call('/api/state', { tree: 'Smith', as: smith.nana })).status, 404);
  assert.equal(store.data.items.length, itemsBefore);
  assert.ok(fs.existsSync(path.join(TREE_DIR, 'wishlist.json')));
  assert.deepEqual((await call('/api/host/trees', { token: host })).json.trees.map((t) => t.name), ['Testfam']);
});

test('upgrade: a wishlist from before trees moves into its own tree, intact', () => {
  const old = fs.mkdtempSync(path.join(os.tmpdir(), 'wishlist-old-'));
  const before = {
    people: [{ id: 'p1', name: 'Wyatt', createdAt: '2026-11-11T00:00:00.000Z', pin: { salt: 'aa', hash: 'bb' } }, { id: 'p2', name: 'Samantha', createdAt: '2026-11-11T00:00:00.000Z' }],
    items: [{ id: 'i1', personId: 'p1', title: 'Keyboard', url: '', price: '$90', notes: '', imageUrl: '', imageFile: 'abc123.png', source: 'photo', createdAt: '2026-11-11T00:00:00.000Z', claim: { by: 'p2', at: '2026-11-12T00:00:00.000Z' } }],
    sessions: [{ hash: 'feed', personId: 'p1', createdAt: '2026-11-11T00:00:00.000Z' }],
  };
  fs.writeFileSync(path.join(old, 'wishlist.json'), JSON.stringify(before));
  fs.writeFileSync(path.join(old, 'wishlist.json.bak'), JSON.stringify(before));
  fs.mkdirSync(path.join(old, 'uploads'));
  fs.writeFileSync(path.join(old, 'uploads', 'abc123.png'), 'png-bytes');

  const script = `
    const { trees } = require('./server');
    const s = trees.get('Witkowski');
    setTimeout(() => console.log(JSON.stringify({ tree: s.data.tree.name, title: s.data.tree.title, people: s.data.people, items: s.data.items, sessions: s.data.sessions, limits: s.data.tree.limits || null, createdAt: s.data.tree.createdAt, all: trees.all().map((t) => t.key) })), 150);
  `;
  const env = { ...process.env, DATA_DIR: old, FAMILY_NAMES: '' };
  delete env.DEFAULT_TREE; // the built-in name for the first tree
  const start = () => JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..'), env, encoding: 'utf8' }).trim().split('\n').pop());

  for (const run of ['first start', 'second start']) {
    const after = start();
    assert.equal(after.tree, 'Witkowski', run);
    assert.equal(after.title, 'Family Christmas Wishlist', run);
    assert.deepEqual(after.people, before.people, `${run}: names and PINs kept`);
    assert.deepEqual(after.items, before.items, `${run}: wishes and claims kept`);
    assert.deepEqual(after.sessions, before.sessions, `${run}: signed-in devices kept`);
    assert.equal(after.limits, null, `${run}: no monthly cap on the first tree`);
    assert.deepEqual(after.all, ['witkowski'], run);
    assert.equal(after.createdAt, '2026-11-11T00:00:00.000Z', `${run}: the tree is dated from its oldest name, and the date sticks`);
  }
  const dir = path.join(old, 'trees', 'witkowski');
  assert.equal(fs.readFileSync(path.join(dir, 'uploads', 'abc123.png'), 'utf8'), 'png-bytes', 'photos moved with the list');
  assert.ok(fs.existsSync(path.join(dir, 'wishlist.json.bak')));
  assert.ok(!fs.existsSync(path.join(old, 'wishlist.json')) && !fs.existsSync(path.join(old, 'uploads')), 'nothing left in the old place');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(old, 'wishlist.before-trees.json'), 'utf8')), before, 'a safety copy of the old file is kept');
  fs.rmSync(old, { recursive: true, force: true });
});

test('pictures: every wish gets one, however it was added', async () => {
  const waitForPicture = async (id) => { await picturesIdle(); return store.item(id); };

  // A typed idea: Claude's search finds a product page, and its picture is copied here.
  process.env.MOCK_PICTURE_PAGES = `${shop}/wall/nothing-here,${shop}/picture-page`;
  const idea = await call('/api/items', { method: 'POST', as: sess.nana, body: { source: 'idea', title: 'Cozy socks' } });
  assert.equal(idea.json.item.findingPicture, true, 'the page is told a picture is on its way');
  const found = await waitForPicture(idea.json.item.id);
  assert.match(found.imageFile, /^[a-f0-9]+\.png$/);
  assert.equal(found.pictureFrom, `${shop}/picture-page`, 'the first page without a picture is skipped');
  const served = await fetch(`${base}/uploads/testfam/${found.imageFile}`);
  assert.equal(served.status, 200);
  assert.ok(!(await call('/api/state', { as: sess.nana })).json.items.find((i) => i.id === idea.json.item.id).findingPicture);
  delete process.env.MOCK_PICTURE_PAGES;

  // A link: the picture comes from the shop's own page, with no search needed.
  const link = await call('/api/items', { method: 'POST', as: sess.nana, body: { source: 'link', title: 'Socks', url: `${shop}/picture-page` } });
  const fromLink = await waitForPicture(link.json.item.id);
  assert.match(fromLink.imageFile, /\.png$/);
  assert.equal(fromLink.pictureFrom, 'link');

  // Something that isn't really a picture is never saved; with no search available the wish keeps its gift icon.
  const fake = await call('/api/items', { method: 'POST', as: sess.nana, body: { source: 'link', title: 'Odd', url: `${shop.replace('127.0.0.1', '127.0.0.2')}/wall/x`, imageUrl: `${shop}/img/fake.png` } });
  const noPicture = await waitForPicture(fake.json.item.id);
  assert.equal(noPicture.imageFile, '');

  // The owner can remove a picture, add their own, or ask for one to be found.
  const id = link.json.item.id;
  const oldFile = fromLink.imageFile;
  assert.equal((await call(`/api/items/${id}`, { method: 'PATCH', as: sess.pop, body: { removeImage: true } })).status, 403);
  await call(`/api/items/${id}`, { method: 'PATCH', as: sess.nana, body: { removeImage: true } });
  assert.equal(store.item(id).imageFile, '');
  assert.ok(!fs.existsSync(path.join(TREE_DIR, 'uploads', oldFile)), 'the old picture file is deleted');
  const own = await call(`/api/items/${id}`, { method: 'PATCH', as: sess.nana, body: { image: PNG } });
  assert.match(own.json.item.image, /^\/uploads\/testfam\/[a-f0-9]+\.png$/);
  assert.equal(store.item(id).pictureFrom, 'owner');
  await call(`/api/items/${id}`, { method: 'PATCH', as: sess.nana, body: { removeImage: true, findPicture: true } });
  assert.match((await waitForPicture(id)).imageFile, /\.png$/, '"Find one for me" looks again');
  assert.equal((await call(`/api/items/${id}`, { method: 'PATCH', as: sess.nana, body: { image: 'data:image/png;base64,AAAA' } })).status, 400);

  // Amazon-style pages: the main product photo is read even when the page hides its title.
  const { parsePage: parse } = require('../lib/linkPreview');
  assert.equal(parse('<title>Robot Check</title><img id="landingImage" data-old-hires="https://m.media-amazon.example/I/abc.jpg">', 'https://www.amazon.com/x').image, 'https://m.media-amazon.example/I/abc.jpg');

  // The organizer can look for every missing picture at once.
  process.env.MOCK_PICTURE_PAGES = `${shop}/picture-page`;
  const bulk = await call('/api/admin/find-pictures', { method: 'POST', token: admin });
  assert.ok(bulk.json.queued >= 1);
  await picturesIdle();
  assert.match(store.item(fake.json.item.id).imageFile, /\.png$/);
  assert.equal((await call('/api/admin/find-pictures', { method: 'POST' })).status, 401);
  delete process.env.MOCK_PICTURE_PAGES;

  // The search never suggests a site that refuses us: Amazon, or the wish's own blocked shop.
  process.env.MOCK_PICTURE_PAGES = `https://www.amazon.com/dp/X,${shop.replace('127.0.0.1', '127.0.0.2')}/p,${shop}/picture-page`;
  assert.deepEqual(await require('../lib/ai').findProductPages({ title: 'x' }, ['127.0.0.2']), [`${shop}/picture-page`]);
  delete process.env.MOCK_PICTURE_PAGES;
  for (const wish of [idea, link, fake]) await call(`/api/items/${wish.json.item.id}`, { method: 'DELETE', as: sess.nana });

  // Wishes from before this feature: on start-up, linked ones get their picture free, without a search.
  const { catchUpOldPictures } = require('../server');
  const before = store.data.tree.usage ? store.data.tree.usage.lookups : 0;
  const old = { id: 'oldlink0000000a', personId: ids.pop, title: 'Old socks', url: `${shop}/picture-page`, price: '', notes: '', imageUrl: '', imageFile: '', source: 'link', createdAt: '2026-11-20T00:00:00.000Z', claim: null };
  const oldIdea = { ...old, id: 'oldidea0000000b', title: 'Old idea', url: '', source: 'idea' };
  store.data.items.push(old, oldIdea);
  process.env.MOCK_PICTURE_PAGES = `${shop}/picture-page`; // would be used if it searched; it must not
  catchUpOldPictures();
  await picturesIdle();
  delete process.env.MOCK_PICTURE_PAGES;
  assert.match(store.item(old.id).imageFile, /\.png$/, 'an old linked wish gets its picture');
  assert.equal(store.item(oldIdea.id).imageFile, '', 'an old typed idea waits for the organizer button');
  assert.equal(store.data.tree.usage ? store.data.tree.usage.lookups : 0, before, 'start-up never uses Claude');
  catchUpOldPictures();
  assert.equal((await call('/api/state', { as: sess.pop })).json.items.filter((i) => i.findingPicture).length, 0, 'checked wishes are not checked again');
  store.data.items = store.data.items.filter((i) => i.id !== old.id && i.id !== oldIdea.id);
  await store.save();
});

test('persistence: lists, PINs and signed-in devices survive a restart', async () => {
  await picturesIdle();
  await store.save();
  const reopened = new Store(TREE_DIR);
  assert.deepEqual(reopened.data, JSON.parse(JSON.stringify(store.data)));
  assert.equal(reopened.data.tree.name, 'Testfam');
  assert.ok(reopened.data.items.some((i) => i.id === ids.reel));
  assert.ok(reopened.data.sessions.some((s) => s.personId === ids.nana), 'Nana stays signed in after a redeploy');
  assert.ok(reopened.data.people.find((p) => p.id === ids.nana).pin.hash);
  assert.ok(fs.existsSync(path.join(TREE_DIR, 'uploads', reopened.item(ids.reel).imageFile)));
  // A damaged file is set aside and the backup is used.
  fs.writeFileSync(path.join(TREE_DIR, 'wishlist.json'), '{ broken');
  const rescued = new Store(TREE_DIR);
  assert.ok(rescued.data.people.length >= 2);
  assert.ok(fs.readdirSync(TREE_DIR).some((f) => f.includes('.damaged-')));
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
