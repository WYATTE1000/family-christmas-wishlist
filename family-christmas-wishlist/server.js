'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const util = require('util');

loadDotEnv(path.join(__dirname, '.env'));

const express = require('express');
const { Store, newId } = require('./lib/store');
const { previewLink, normalizeUrl, slugTitle } = require('./lib/linkPreview');
const ai = require('./lib/ai');

// ------------------------------------------------------------ settings --------

const PORT = Number(process.env.PORT) || 3000;
// Where wishes and photos live. On a host, point this at a persistent disk or volume.
const DATA_DIR = path.resolve(process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, 'data'));
const ADMIN_PASSCODE = (process.env.ADMIN_PASSCODE || '').trim();
const AI_DAILY_LIMIT = Number(process.env.AI_DAILY_LIMIT) || 300;
const AI_LINK_FALLBACK = process.env.AI_LINK_FALLBACK !== '0';
const MAX_PEOPLE = 200;
const MAX_ITEMS_PER_PERSON = 150;
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;

let store;
try {
  store = new Store(DATA_DIR);
  fs.writeFileSync(path.join(DATA_DIR, '.write-test'), 'ok');
  fs.unlinkSync(path.join(DATA_DIR, '.write-test'));
} catch (err) {
  console.error(`Cannot use the data folder ${DATA_DIR}: ${err.message}`);
  console.error('Set DATA_DIR to a folder this app can write to (on a host: the mount path of your persistent disk).');
  process.exit(1);
}
seedNames(process.env.FAMILY_NAMES);

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', process.env.TRUST_PROXY === undefined ? 1 : Number(process.env.TRUST_PROXY) || false);

const smallJson = express.json({ limit: '64kb' });
const photoJson = express.json({ limit: '12mb' });

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "font-src 'self'",
    "img-src 'self' https: data: blob:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; '));
  next();
});

// ------------------------------------------------------------- helpers --------

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trim().startsWith('#')) continue;
    if (process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

function seedNames(list) {
  const names = String(list || '').split(',').map((n) => clean(n, 40)).filter(Boolean);
  let added = false;
  for (const name of names) {
    if (store.data.people.some((p) => p.name.toLowerCase() === name.toLowerCase())) continue;
    store.data.people.push({ id: newId(), name, createdAt: new Date().toISOString() });
    added = true;
  }
  if (added) store.save().catch((err) => console.error('Could not save seeded names:', err));
}

/** Trim, collapse whitespace, drop control characters, cap the length. */
function clean(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function cleanNotes(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, 500);
}

function fail(res, status, message, code) {
  return res.status(status).json(code ? { error: message, code } : { error: message });
}

const wrap = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

/** Simple in-memory rate limiter: `max` hits per `windowMs` for each key. */
function limiter(windowMs, max) {
  const hits = new Map();
  setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [key, times] of hits) {
      const kept = times.filter((t) => t > cutoff);
      if (kept.length) hits.set(key, kept); else hits.delete(key);
    }
  }, windowMs).unref();
  return (key) => {
    const now = Date.now();
    const times = (hits.get(key) || []).filter((t) => t > now - windowMs);
    if (times.length >= max) { hits.set(key, times); return false; }
    times.push(now);
    hits.set(key, times);
    return true;
  };
}

const writeLimit = limiter(10 * 60 * 1000, 150);
const aiLimit = limiter(10 * 60 * 1000, 25);
const loginLimit = limiter(15 * 60 * 1000, 8);
const signInLimit = limiter(15 * 60 * 1000, 60);

const aiDay = { date: '', count: 0 };
/** Protects the Anthropic bill: per-visitor and whole-site daily caps on public AI calls. */
function aiAllowed(req) {
  const today = new Date().toISOString().slice(0, 10);
  if (aiDay.date !== today) { aiDay.date = today; aiDay.count = 0; }
  if (aiDay.count >= AI_DAILY_LIMIT) return false;
  if (!aiLimit(req.ip)) return false;
  aiDay.count += 1;
  return true;
}

function limitWrites(req, res, next) {
  if (writeLimit(req.ip)) return next();
  fail(res, 429, 'That was a lot of changes in a short time. Wait a few minutes and try again.');
}

function decodeImage(dataUrl) {
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl || ''));
  if (!m) return null;
  const buffer = Buffer.from(m[2], 'base64');
  if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) return null;
  const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isPng = buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const isWebp = buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP';
  if (m[1] === 'jpeg' && isJpeg) return { buffer, ext: 'jpg', mediaType: 'image/jpeg' };
  if (m[1] === 'png' && isPng) return { buffer, ext: 'png', mediaType: 'image/png' };
  if (m[1] === 'webp' && isWebp) return { buffer, ext: 'webp', mediaType: 'image/webp' };
  return null;
}

function remoteImage(value) {
  if (typeof value !== 'string' || !value) return '';
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && u.href.length <= 2000 ? u.href : '';
  } catch { return ''; }
}

// ------------------------------------------------- what each viewer sees -------

/*
 * THE SURPRISE RULE. Claim information for an item is only ever sent to someone
 * who is not the item's owner. For the owner the `claim` field is simply absent,
 * so their browser never holds it. Who the viewer is comes from their signed-in
 * session (name + PIN), never from anything the browser merely claims.
 * Nothing else about an item changes when it is claimed: no timestamp, no order.
 */
function itemFor(item, viewerId) {
  const out = {
    id: item.id,
    personId: item.personId,
    title: item.title,
    url: item.url || '',
    price: item.price || '',
    notes: item.notes || '',
    image: item.imageFile ? `/uploads/${item.imageFile}` : item.imageUrl || '',
    source: item.source,
    createdAt: item.createdAt,
  };
  if (viewerId && viewerId !== item.personId) {
    // Shoppers learn that a gift is taken, and whether it is theirs, but not who took it.
    // Only the organizer view shows names.
    out.claim = item.claim ? { mine: item.claim.by === viewerId } : null;
    if (item.removedAt) out.removed = true;
    // Price help goes to whoever is buying the gift, and to nobody else.
    if (item.claim && item.claim.by === viewerId && item.lastCheck) out.priceCheck = item.lastCheck;
  }
  return out;
}

const publicPerson = (p) => ({ id: p.id, name: p.name, hasPin: Boolean(p.pin) });

function stateFor(viewer) {
  const people = store.data.people.map(publicPerson);
  const features = { photoReading: ai.available(), priceSearch: ai.available() };
  // Until someone signs in they get the names for the first screen and nothing else.
  if (!viewer) return { me: null, people, items: [], features };
  const id = viewer.id;
  const items = store.data.items
    // A wish its owner removed disappears for everyone, except that whoever already
    // claimed it (and the other shoppers) still see it, marked as removed.
    .filter((item) => !item.removedAt || (id !== item.personId && item.claim))
    .map((item) => itemFor(item, id));
  return { me: { id, name: viewer.name }, people, items, features };
}

// ---------------------------------------------------- signing in with a PIN ----

/*
 * Each name is protected by a 4-digit PIN its owner chooses the first time they
 * tap it. A correct PIN earns the device a long random session token, which it
 * keeps and sends with every request. The server stores only a salted hash of
 * the PIN and a hash of each token, so the data file gives neither away.
 *
 * Four digits is only 10,000 combinations, so a name locks for a while after a
 * few wrong tries. A forgotten PIN is cleared from the organizer view.
 */
const scrypt = util.promisify(crypto.scrypt);
const PIN_RULE = /^\d{4}$/;
const PIN_TRIES = 5;
const PIN_LOCK_MS = 15 * 60 * 1000;
const MAX_SESSIONS_PER_PERSON = 12;
const pinFails = new Map(); // personId -> { count, until }

async function hashPin(pin, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = (await scrypt(String(pin), salt, 32)).toString('hex');
  return { salt, hash };
}

async function pinMatches(person, pin) {
  const given = Buffer.from((await hashPin(pin, person.pin.salt)).hash, 'hex');
  const saved = Buffer.from(person.pin.hash, 'hex');
  return given.length === saved.length && crypto.timingSafeEqual(given, saved);
}

const tokenHash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

function sessionPerson(req) {
  const token = req.get('x-wishlist-session');
  if (!token || token.length > 200) return null;
  const hash = tokenHash(token);
  const session = store.data.sessions.find((s) => s.hash === hash);
  return session ? store.person(session.personId) : null;
}

/** Signs a device in. The caller saves the store. */
function openSession(person) {
  const token = crypto.randomBytes(32).toString('hex');
  const theirs = store.data.sessions.filter((s) => s.personId === person.id);
  if (theirs.length >= MAX_SESSIONS_PER_PERSON) store.data.sessions = store.data.sessions.filter((s) => s !== theirs[0]);
  store.data.sessions.push({ hash: tokenHash(token), personId: person.id, createdAt: new Date().toISOString() });
  return token;
}

function endSessions(personId) {
  store.data.sessions = store.data.sessions.filter((s) => s.personId !== personId);
  pinFails.delete(personId);
}

function requirePerson(req, res, next) {
  const person = sessionPerson(req);
  if (!person) return fail(res, 401, 'Tap your name and enter your PIN to carry on.', 'signin');
  req.person = person;
  next();
}

const nameTaken = (name) => store.data.people.some((p) => p.name.toLowerCase() === name.toLowerCase());

// --------------------------------------------------------------- routes --------

app.get('/healthz', (req, res) => res.json({ ok: true }));

app.get('/api/state', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(stateFor(sessionPerson(req)));
});

/** "Add my name": a new name and its PIN in one step. */
app.post('/api/people', smallJson, limitWrites, wrap(async (req, res) => {
  const name = clean(req.body.name, 40);
  const pin = String(req.body.pin || '');
  if (!name) return fail(res, 400, 'Type a name first.');
  if (!PIN_RULE.test(pin)) return fail(res, 400, 'Choose a PIN of 4 numbers.');
  if (nameTaken(name)) return fail(res, 409, 'That name is already on the list. Close this and tap it instead.');
  if (store.data.people.length >= MAX_PEOPLE) return fail(res, 400, 'The name list is full. Ask the organizer to tidy it up.');
  const hashed = await hashPin(pin);
  if (nameTaken(name)) return fail(res, 409, 'That name is already on the list. Close this and tap it instead.');
  const person = { id: newId(), name, createdAt: new Date().toISOString(), pin: hashed };
  store.data.people.push(person);
  const token = openSession(person);
  await store.save();
  res.status(201).json({ person: { id: person.id, name: person.name }, token });
}));

/** Tap a name, then either choose its PIN (first visit, `create`) or enter it. */
app.post('/api/login', smallJson, wrap(async (req, res) => {
  if (!signInLimit(req.ip)) return fail(res, 429, 'Too many tries from this device. Wait 15 minutes and try again.');
  const person = store.person(req.body.personId);
  const pin = String(req.body.pin || '');
  const create = req.body.create === true;
  if (!person) return fail(res, 404, "That name isn't on the list any more.");
  if (!PIN_RULE.test(pin)) return fail(res, 400, 'A PIN is 4 numbers.');

  if (!person.pin) {
    // No PIN yet (new name, or the organizer reset it). Only an explicit "choose"
    // sets one, so an old PIN typed after a reset can't quietly become the new PIN.
    if (!create) return fail(res, 409, 'This name needs a new PIN. Choose one now.', 'choose-pin');
    const hashed = await hashPin(pin);
    if (person.pin) return fail(res, 409, 'This name already has a PIN. Enter it, or ask the organizer to reset it.', 'has-pin');
    person.pin = hashed;
  } else {
    if (create) return fail(res, 409, 'This name already has a PIN. Enter it, or ask the organizer to reset it.', 'has-pin');
    const now = Date.now();
    let lock = pinFails.get(person.id);
    if (lock && lock.until && lock.until <= now) { pinFails.delete(person.id); lock = null; }
    if (lock && lock.until) {
      const minutes = Math.max(1, Math.ceil((lock.until - now) / 60000));
      return fail(res, 429, `Too many wrong tries. This name is locked for ${minutes} more ${minutes === 1 ? 'minute' : 'minutes'}. The organizer can reset the PIN.`);
    }
    if (!(await pinMatches(person, pin))) {
      const count = (lock ? lock.count : 0) + 1;
      if (count >= PIN_TRIES) {
        pinFails.set(person.id, { count: 0, until: now + PIN_LOCK_MS });
        return fail(res, 429, 'Too many wrong tries. This name is locked for 15 minutes. The organizer can reset the PIN.');
      }
      pinFails.set(person.id, { count, until: 0 });
      const left = PIN_TRIES - count;
      return fail(res, 403, `That PIN isn't right. ${left} ${left === 1 ? 'try' : 'tries'} left.`);
    }
    pinFails.delete(person.id);
  }
  const token = openSession(person);
  await store.save();
  res.json({ person: { id: person.id, name: person.name }, token });
}));

app.post('/api/logout', wrap(async (req, res) => {
  const token = req.get('x-wishlist-session');
  if (token) {
    const hash = tokenHash(token);
    const before = store.data.sessions.length;
    store.data.sessions = store.data.sessions.filter((s) => s.hash !== hash);
    if (store.data.sessions.length !== before) await store.save();
  }
  res.json({ ok: true });
}));

function readItemFields(body) {
  const fields = {};
  if ('title' in body) fields.title = clean(body.title, 140);
  if ('price' in body) fields.price = clean(body.price, 40);
  if ('notes' in body) fields.notes = cleanNotes(body.notes);
  if ('url' in body) {
    const raw = clean(body.url, 2000);
    fields.url = raw ? normalizeUrl(raw) : '';
    if (raw && !fields.url) fields.urlInvalid = true;
  }
  return fields;
}

app.post('/api/items', photoJson, limitWrites, requirePerson, wrap(async (req, res) => {
  const person = req.person;
  const fields = readItemFields(req.body);
  if (!fields.title) return fail(res, 400, 'Give this wish a name so everyone knows what it is.');
  if (fields.urlInvalid) return fail(res, 400, "That link doesn't look like a web address. Fix it or clear it.");
  const mine = store.data.items.filter((i) => i.personId === person.id && !i.removedAt);
  if (mine.length >= MAX_ITEMS_PER_PERSON) return fail(res, 400, 'This list is full. Remove a wish to add another.');

  const item = {
    id: newId(),
    personId: person.id,
    title: fields.title,
    url: fields.url || '',
    price: fields.price || '',
    notes: fields.notes || '',
    imageUrl: '',
    imageFile: '',
    source: ['link', 'photo', 'idea'].includes(req.body.source) ? req.body.source : 'idea',
    createdAt: new Date().toISOString(),
    claim: null,
  };
  if (req.body.image) {
    const image = decodeImage(req.body.image);
    if (!image) return fail(res, 400, "That photo couldn't be saved. Try a different photo or a screenshot.");
    item.imageFile = await store.saveImage(image.buffer, image.ext);
  } else {
    item.imageUrl = remoteImage(req.body.imageUrl);
  }
  store.data.items.push(item);
  await store.save();
  res.status(201).json({ item: itemFor(item, person.id) });
}));

/** Owners edit their own wishes; the owner is whoever is signed in. */
function ownedItem(req, res) {
  const item = store.item(req.params.id);
  if (!item || item.removedAt) { fail(res, 404, 'That wish is no longer on the list.'); return null; }
  if (req.person.id !== item.personId) { fail(res, 403, 'Only the person whose list this is can change it.'); return null; }
  return item;
}

app.patch('/api/items/:id', smallJson, limitWrites, requirePerson, wrap(async (req, res) => {
  const item = ownedItem(req, res);
  if (!item) return;
  const fields = readItemFields(req.body);
  if ('title' in fields && !fields.title) return fail(res, 400, 'Give this wish a name so everyone knows what it is.');
  if (fields.urlInvalid) return fail(res, 400, "That link doesn't look like a web address. Fix it or clear it.");
  for (const key of ['title', 'price', 'notes', 'url']) if (key in fields) item[key] = fields[key];
  await store.save();
  res.json({ item: itemFor(item, item.personId) });
}));

app.delete('/api/items/:id', smallJson, limitWrites, requirePerson, wrap(async (req, res) => {
  const item = ownedItem(req, res);
  if (!item) return;
  if (item.claim) {
    // Someone may already have bought it. Keep it for the shoppers, hide it from the
    // owner, and answer exactly as we would for an unclaimed wish.
    item.removedAt = new Date().toISOString();
  } else {
    store.data.items = store.data.items.filter((i) => i.id !== item.id);
    await store.removeImage(item.imageFile);
  }
  await store.save();
  res.json({ ok: true });
}));

app.post('/api/items/:id/claim', smallJson, limitWrites, requirePerson, wrap(async (req, res) => {
  const item = store.item(req.params.id);
  const viewer = req.person;
  if (!item || item.removedAt) return fail(res, 404, 'That wish is no longer on the list.');
  if (item.personId === viewer.id) return fail(res, 400, "You can't claim something on your own list.");
  if (item.claim && item.claim.by !== viewer.id) return fail(res, 409, 'Someone already claimed this one.');
  if (!item.claim) {
    item.claim = { by: viewer.id, at: new Date().toISOString() };
    await store.save();
  }
  res.json({ item: itemFor(item, viewer.id) });
}));

app.delete('/api/items/:id/claim', smallJson, limitWrites, requirePerson, wrap(async (req, res) => {
  const item = store.item(req.params.id);
  const viewer = req.person;
  if (!item) return fail(res, 404, 'That wish is no longer on the list.');
  if (item.personId === viewer.id) return fail(res, 400, "You can't change claims on your own list.");
  if (item.claim && item.claim.by !== viewer.id) return fail(res, 403, 'Only the person who claimed it can undo that.');
  if (item.claim) {
    item.claim = null;
    if (item.removedAt) {
      // Removed by its owner and now unclaimed: nobody needs it any more.
      store.data.items = store.data.items.filter((i) => i.id !== item.id);
      await store.removeImage(item.imageFile);
      await store.save();
      return res.json({ item: null });
    }
    await store.save();
  }
  res.json({ item: itemFor(item, viewer.id) });
}));

// ------------------------------------------------ link and photo helpers -------

app.post('/api/preview-link', smallJson, limitWrites, requirePerson, wrap(async (req, res) => {
  const url = normalizeUrl(clean(req.body.url, 4000));
  if (!url) return fail(res, 400, "That doesn't look like a link. It should start with https://");
  let page;
  try {
    page = await previewLink(url);
  } catch (err) {
    if (err && err.code === 'EBLOCKED') return fail(res, 400, "That link isn't a public web page.");
    throw err;
  }
  const out = { url, title: page.title, image: page.image, price: page.price, site: page.site, complete: Boolean(page.title) };
  // Keep the address the person pasted unless the shop redirected a short link (a.co, amzn.to...).
  if (page.title && page.url && page.url !== url && new URL(url).pathname.length <= 16) out.url = page.url;
  if (!out.title && AI_LINK_FALLBACK && ai.available() && aiAllowed(req)) {
    try {
      const found = await ai.lookupLink(out.url);
      if (found.title) { out.title = found.title; out.price = out.price || found.price; }
    } catch (err) { console.warn('Link lookup by search failed:', err.message); }
  }
  if (!out.title) out.title = slugTitle(out.url);
  res.json(out);
}));

app.post('/api/read-photo', photoJson, limitWrites, requirePerson, wrap(async (req, res) => {
  const image = decodeImage(req.body.image);
  if (!image) return fail(res, 400, "That photo couldn't be read. Try a different photo or a screenshot.");
  const empty = { title: '', price: '', url: '', notes: '', confident: false, read: false };
  if (!ai.available()) return res.json(empty);
  if (!aiAllowed(req)) return res.json({ ...empty, busy: true });
  try {
    const result = await ai.readPhoto(image.buffer.toString('base64'), image.mediaType);
    res.json({ ...result, url: result.url ? normalizeUrl(result.url) : '', read: Boolean(result.title) });
  } catch (err) {
    console.warn('Photo reading failed:', err.message);
    res.json(empty); // the person can still type the name and keep the photo
  }
}));

// ---------------------------------------------------------------- admin --------

const tokenSecret = crypto.randomBytes(32);
const TOKEN_HOURS = 12;

function signToken() {
  const expires = String(Date.now() + TOKEN_HOURS * 3600 * 1000);
  const mac = crypto.createHmac('sha256', tokenSecret).update(expires).digest('base64url');
  return `${expires}.${mac}`;
}

function validToken(token) {
  const [expires, mac] = String(token || '').split('.');
  if (!expires || !mac || Number(expires) < Date.now()) return false;
  const expected = crypto.createHmac('sha256', tokenSecret).update(expires).digest();
  const given = Buffer.from(mac, 'base64url');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function requireAdmin(req, res, next) {
  const header = String(req.headers.authorization || '');
  if (header.startsWith('Bearer ') && validToken(header.slice(7))) return next();
  fail(res, 401, 'Enter the organizer passcode again.');
}

app.post('/api/admin/login', smallJson, (req, res) => {
  if (!ADMIN_PASSCODE) return fail(res, 503, 'No organizer passcode is set on the server yet. Set ADMIN_PASSCODE and restart.');
  if (!loginLimit(req.ip)) return fail(res, 429, 'Too many tries. Wait 15 minutes and try again.');
  const digest = (text) => crypto.createHash('sha256').update(String(text)).digest();
  if (!crypto.timingSafeEqual(digest(req.body.passcode || ''), digest(ADMIN_PASSCODE))) return fail(res, 401, "That passcode isn't right.");
  res.json({ token: signToken(), hours: TOKEN_HOURS });
});

/** Rows for the organizer. The organizer is family too, so claims on their own list stay hidden. */
function adminRows(viewerId) {
  const names = new Map(store.data.people.map((p) => [p.id, p.name]));
  // A wish the organizer removed from their own list stays out of their sight too.
  const visible = store.data.items.filter((item) => !(viewerId && viewerId === item.personId && item.removedAt));
  return visible.map((item) => {
    const own = Boolean(viewerId) && viewerId === item.personId;
    return {
      id: item.id,
      personId: item.personId,
      person: names.get(item.personId) || '(removed)',
      title: item.title,
      url: item.url || '',
      price: item.price || '',
      notes: item.notes || '',
      image: item.imageFile ? `/uploads/${item.imageFile}` : item.imageUrl || '',
      source: item.source,
      createdAt: item.createdAt,
      removed: own ? undefined : Boolean(item.removedAt) || undefined,
      claimHidden: own || undefined,
      claimedBy: own ? undefined : item.claim ? names.get(item.claim.by) || 'Someone' : '',
      claimedAt: own ? undefined : item.claim ? item.claim.at : '',
      lastCheck: item.lastCheck || null,
    };
  });
}

app.get('/api/admin/items', requireAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const viewer = sessionPerson(req);
  res.json({
    rows: adminRows(viewer ? viewer.id : ''),
    people: store.data.people.map(publicPerson),
    priceSearch: ai.available(),
  });
});

function csvCell(value) {
  let text = value == null ? '' : String(value);
  // Stop spreadsheet programs from running a wish that starts like a formula.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

app.get('/api/admin/export.csv', requireAdmin, (req, res) => {
  const viewer = sessionPerson(req);
  const date = (iso) => (iso ? iso.slice(0, 10) : '');
  const header = ['Person', 'Item', 'Listed price', 'Link', 'Notes', 'Claimed by', 'Claimed on', 'Added on', 'Added as', 'Latest price found', 'Found at', 'Found link', 'Price checked on'];
  const lines = [header.map(csvCell).join(',')];
  for (const row of adminRows(viewer ? viewer.id : '')) {
    const best = row.lastCheck && row.lastCheck.best;
    lines.push([
      row.person, row.title + (row.removed ? ' (removed by owner)' : ''), row.price, row.url, row.notes,
      row.claimHidden ? '(hidden: your own list)' : row.claimedBy,
      row.claimHidden ? '' : date(row.claimedAt),
      date(row.createdAt), row.source,
      best ? best.priceText : '', best ? best.retailer : '', best ? best.url : '',
      row.lastCheck ? date(row.lastCheck.at) : '',
    ].map(csvCell).join(','));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="christmas-wishlist-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(`﻿${lines.join('\r\n')}\r\n`);
});

app.delete('/api/admin/items/:id', requireAdmin, wrap(async (req, res) => {
  const item = store.item(req.params.id);
  if (!item) return fail(res, 404, 'That wish is already gone.');
  store.data.items = store.data.items.filter((i) => i.id !== item.id);
  await store.removeImage(item.imageFile);
  await store.save();
  res.json({ ok: true });
}));

/** The organizer adds a name ahead of time; its owner picks the PIN on their first visit. */
app.post('/api/admin/people', smallJson, requireAdmin, wrap(async (req, res) => {
  const name = clean(req.body.name, 40);
  if (!name) return fail(res, 400, 'Type a name first.');
  if (nameTaken(name)) return fail(res, 409, 'That name is already on the list.');
  if (store.data.people.length >= MAX_PEOPLE) return fail(res, 400, 'The name list is full. Remove a name first.');
  const person = { id: newId(), name, createdAt: new Date().toISOString() };
  store.data.people.push(person);
  await store.save();
  res.status(201).json({ person: publicPerson(person) });
}));

/** Forgotten PIN: clear it, sign that person out everywhere, and lift any lock. They choose a new PIN next visit. */
app.post('/api/admin/people/:id/reset-pin', requireAdmin, wrap(async (req, res) => {
  const person = store.person(req.params.id);
  if (!person) return fail(res, 404, 'That name is already gone.');
  delete person.pin;
  endSessions(person.id);
  await store.save();
  res.json({ person: publicPerson(person) });
}));

app.delete('/api/admin/people/:id', requireAdmin, wrap(async (req, res) => {
  const person = store.person(req.params.id);
  if (!person) return fail(res, 404, 'That name is already gone.');
  const theirs = store.data.items.filter((i) => i.personId === person.id);
  store.data.items = store.data.items.filter((i) => i.personId !== person.id);
  for (const item of store.data.items) if (item.claim && item.claim.by === person.id) item.claim = null;
  store.data.people = store.data.people.filter((p) => p.id !== person.id);
  endSessions(person.id);
  await Promise.all(theirs.map((i) => store.removeImage(i.imageFile)));
  await store.save();
  res.json({ ok: true, removedItems: theirs.length });
}));

// Price checks can take a minute, longer than some hosts allow one request to stay
// open, so they run as background jobs that the page polls.
const jobs = new Map();
setInterval(() => {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [id, job] of jobs) if (job.startedAt < cutoff) jobs.delete(id);
}, 5 * 60 * 1000).unref();

async function runPriceCheck(item, mode) {
  if (mode === 'link') {
    let page = null;
    try { page = await previewLink(item.url); } catch { /* fall through to search */ }
    if (page && page.priceNumber != null) {
      return { kind: 'link', found: true, method: 'page', price: page.priceNumber, priceText: page.price, retailer: page.site, title: page.title || item.title, url: page.url || item.url, note: '', link: 'confirmed' };
    }
    if (ai.available()) {
      const found = await ai.priceAtLink(item);
      if (found.found) return { kind: 'link', method: 'search', ...found };
      return { kind: 'link', found: false, note: found.note || "The shop's page didn't show a price to us, and a web search didn't turn one up either." };
    }
    return { kind: 'link', found: false, note: "The shop's page didn't show a price to us. Add an Anthropic API key to search for it instead." };
  }
  const result = await ai.priceSearch(item);
  return { kind: 'compare', ...result };
}

const modeFor = (item, asked) => (item.url && asked !== 'compare' ? 'link' : 'compare');
const runningJob = (itemId, mode) => [...jobs.values()].find((j) => j.status === 'running' && j.itemId === itemId && j.mode === mode) || null;
const jobView = (job) => ({ status: job.status, mode: job.mode, result: job.result || null, error: job.error || null });

/** Starts a price check in the background. A second request for the same wish joins the one already running. */
function startPriceCheck(item, mode) {
  const existing = runningJob(item.id, mode);
  if (existing) return existing;
  const job = { id: newId(), status: 'running', mode, itemId: item.id, startedAt: Date.now() };
  jobs.set(job.id, job);
  runPriceCheck({ ...item }, mode).then(async (result) => {
    job.status = 'done';
    job.result = { ...result, at: new Date().toISOString() };
    const live = store.item(item.id);
    if (!live) return;
    const best = result.kind === 'link' ? (result.found ? result : null) : result.offers[0] || null;
    live.lastCheck = {
      at: job.result.at,
      best: best ? { priceText: best.priceText, retailer: best.retailer, url: best.url } : null,
      result: job.result,
    };
    await store.save();
  }).catch((err) => {
    console.error('Price check failed:', err);
    job.status = 'error';
    const explained = err && (err.status !== undefined || /Claude|Anthropic|Web search/.test(String(err.message)));
    job.error = explained ? err.message : 'The price check hit a snag. Try again.';
  });
  return job;
}

app.post('/api/admin/items/:id/price-check', smallJson, requireAdmin, (req, res) => {
  const item = store.item(req.params.id);
  if (!item) return fail(res, 404, 'That wish is no longer on the list.');
  const mode = modeFor(item, req.body.mode);
  if (mode === 'compare' && !ai.available()) return fail(res, 503, 'Searching shops needs an Anthropic API key. Set ANTHROPIC_API_KEY on the server.');
  const job = startPriceCheck(item, mode);
  res.status(202).json({ jobId: job.id, mode });
});

app.get('/api/admin/jobs/:id', requireAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const job = jobs.get(req.params.id);
  if (!job) return fail(res, 404, 'That price check expired. Run it again.');
  res.json(jobView(job));
});

// ------------------------------------------ price help for gift buyers --------

/*
 * Anyone who has claimed a gift can run the same price search the organizer has,
 * but only for the gifts they claimed. Results are shown to that buyer (and the
 * organizer), never to the person the gift is for.
 *
 * Searches cost money, so buyers get guard rails the organizer doesn't have: a
 * result is reused for a few hours instead of searching again, each visitor can
 * only start a handful in a row, and the whole family shares a daily cap.
 */
const searchLimitSetting = Number(process.env.PRICE_SEARCH_DAILY_LIMIT);
const PRICE_SEARCH_DAILY_LIMIT = process.env.PRICE_SEARCH_DAILY_LIMIT && Number.isFinite(searchLimitSetting) ? searchLimitSetting : 40;
const PRICE_REUSE_MS = 6 * 60 * 60 * 1000;
const buyerSearchLimit = limiter(10 * 60 * 1000, 6);
const searchDay = { date: '', count: 0 };

function buyerSearchAllowed(req) {
  const today = new Date().toISOString().slice(0, 10);
  if (searchDay.date !== today) { searchDay.date = today; searchDay.count = 0; }
  if (searchDay.count >= PRICE_SEARCH_DAILY_LIMIT) return false;
  if (!buyerSearchLimit(req.ip)) return false;
  searchDay.count += 1;
  return true;
}

const NOT_YOUR_GIFT = 'You can look up prices for gifts you have claimed.';

app.post('/api/items/:id/price-check', smallJson, limitWrites, requirePerson, (req, res) => {
  const viewer = req.person;
  const item = store.item(req.params.id);
  // Same answer whether the wish is unclaimed, claimed by someone else, or the
  // viewer's own, so this can't be used to find out if a wish has been claimed.
  if (!item || !item.claim || item.claim.by !== viewer.id) return fail(res, 403, NOT_YOUR_GIFT);
  const mode = modeFor(item, req.body.mode);
  if (mode === 'compare' && !ai.available()) return fail(res, 503, "Searching shops isn't set up yet. Ask the organizer.");

  const last = item.lastCheck;
  if (last && last.result && last.result.kind === mode && Date.now() - Date.parse(last.at) < PRICE_REUSE_MS) {
    return res.json({ result: last.result, reused: true });
  }
  const job = runningJob(item.id, mode) || (buyerSearchAllowed(req) ? startPriceCheck(item, mode) : null);
  if (!job) return fail(res, 429, 'Price search has been used a lot today. Try again later, or ask the organizer to run it.');
  res.status(202).json({ jobId: job.id, mode });
});

app.get('/api/jobs/:id', requirePerson, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const job = jobs.get(req.params.id);
  const item = job ? store.item(job.itemId) : null;
  if (!job || !item || !item.claim || item.claim.by !== req.person.id) return fail(res, 404, 'That price check expired. Run it again.');
  res.json(jobView(job));
});

// --------------------------------------------------------------- static --------

app.use('/uploads', express.static(store.uploads, { maxAge: '30d', immutable: true, index: false, dotfiles: 'deny' }));
app.use(express.static(path.join(__dirname, 'public'), { setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') }));
app.use('/api', (req, res) => fail(res, 404, 'Not found.'));

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err && err.type === 'entity.too.large') return fail(res, 413, 'That photo is too big to send. Try a screenshot instead.');
  if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) return fail(res, 400, "That request couldn't be read.");
  console.error(err);
  fail(res, 500, "Something went wrong on our end. Your list is safe. Try again.");
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Family Christmas Wishlist is running on port ${PORT}`);
    console.log(`  Data folder:      ${DATA_DIR}`);
    console.log(`  Photo reading:    ${ai.available() ? `on (${ai.MODEL})` : 'OFF - set ANTHROPIC_API_KEY'}`);
    console.log(`  Organizer view:   ${ADMIN_PASSCODE ? 'on' : 'OFF - set ADMIN_PASSCODE'}`);
  });
}

module.exports = { app, store };
