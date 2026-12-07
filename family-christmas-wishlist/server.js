'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const util = require('util');

loadDotEnv(path.join(__dirname, '.env'));

const express = require('express');
const { newId } = require('./lib/store');
const { Trees, checkTreeName } = require('./lib/trees');
const { previewLink, normalizeUrl, slugTitle } = require('./lib/linkPreview');
const { fetchImage } = require('./lib/safeFetch');
const ai = require('./lib/ai');

// ------------------------------------------------------------ settings --------

const PORT = Number(process.env.PORT) || 3000;
// Where every family's wishes and photos live. On a host, point this at a persistent disk or volume.
const DATA_DIR = path.resolve(process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, 'data'));
// The first tree: the family this site started with. The bare site address opens it.
const DEFAULT_TREE = checkTreeName(process.env.DEFAULT_TREE || '') ? 'Witkowski' : process.env.DEFAULT_TREE;
const DEFAULT_KEY = DEFAULT_TREE.toLowerCase();
// Organizer passcode for the first tree (other trees get theirs on the host page).
const ADMIN_PASSCODE = (process.env.ADMIN_PASSCODE || '').trim();
// Passcode for the host page, where trees are created. Falls back to ADMIN_PASSCODE.
const HOST_PASSCODE = (process.env.HOST_PASSCODE || '').trim() || ADMIN_PASSCODE;
const AI_DAILY_LIMIT = Number(process.env.AI_DAILY_LIMIT) || 300;
const AI_LINK_FALLBACK = process.env.AI_LINK_FALLBACK !== '0';
// Monthly Claude allowance given to each new tree. Editable per tree on the host page.
const TREE_LOOKUP_LIMIT = envNumber('TREE_MONTHLY_LOOKUP_LIMIT', 150);
const TREE_SEARCH_LIMIT = envNumber('TREE_MONTHLY_SEARCH_LIMIT', 40);
const DEFAULT_TITLE = 'Family Christmas Wishlist';
const MAX_TREES = 200;
const MAX_PEOPLE = 200;
const MAX_ITEMS_PER_PERSON = 150;
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;

let trees;
try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(path.join(DATA_DIR, '.write-test'), 'ok');
  fs.unlinkSync(path.join(DATA_DIR, '.write-test'));
  trees = new Trees(DATA_DIR);
  if (trees.adoptLegacy(DATA_DIR, DEFAULT_TREE)) console.log(`Moved the existing wishlist into its own tree: /${DEFAULT_TREE}`);
  openFirstTree();
} catch (err) {
  console.error(`Cannot use the data folder ${DATA_DIR}: ${err.message}`);
  console.error('Set DATA_DIR to a folder this app can write to (on a host: the mount path of your persistent disk).');
  process.exit(1);
}

/** Makes sure the first tree exists and is labelled, and adds any FAMILY_NAMES to it. */
function openFirstTree() {
  let store = trees.get(DEFAULT_TREE);
  let changed = false;
  if (!store) {
    store = trees.create({ name: DEFAULT_TREE, title: DEFAULT_TITLE });
    changed = true;
  }
  if (store.unlabelled) { store.unlabelled = false; changed = true; } // write the label down so it sticks
  if (store.data.tree.name !== DEFAULT_TREE) { store.data.tree.name = DEFAULT_TREE; changed = true; }
  if (seedNames(store, process.env.FAMILY_NAMES)) changed = true;
  if (changed) store.save().catch((err) => console.error('Could not save the first tree:', err));
}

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

function envNumber(name, fallback) {
  const value = Number(process.env[name]);
  return process.env[name] && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** Adds names to a tree's first screen. Returns true if anything was added (the caller saves). */
function seedNames(store, list) {
  const names = String(list || '').split(',').map((n) => clean(n, 40)).filter(Boolean);
  let added = false;
  for (const name of names) {
    if (nameTaken(store, name)) continue;
    store.data.people.push({ id: newId(), name, createdAt: new Date().toISOString() });
    added = true;
  }
  return added;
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
  if (!aiDayHasRoom()) return false;
  if (!aiLimit(req.ip)) return false;
  aiDay.count += 1;
  return true;
}

function aiDayHasRoom() {
  const today = new Date().toISOString().slice(0, 10);
  if (aiDay.date !== today) { aiDay.date = today; aiDay.count = 0; }
  return aiDay.count < AI_DAILY_LIMIT;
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

// ------------------------------------------------- each tree's Claude allowance --

/*
 * Photo reading and price searches are billed to the host's Anthropic account, so
 * each tree has a monthly allowance: `lookups` (photos read, and links identified
 * by web search) and `searches` (price checks). A limit of null means no cap.
 * The count starts again on the first of each month.
 */
function usageOf(store) {
  const month = new Date().toISOString().slice(0, 7);
  const tree = store.data.tree;
  if (!tree.usage || tree.usage.month !== month) tree.usage = { month, lookups: 0, searches: 0 };
  return tree.usage;
}

function withinAllowance(store, kind) {
  const cap = (store.data.tree.limits || {})[kind];
  return cap == null || usageOf(store)[kind] < cap;
}

function countUse(store, kind) {
  usageOf(store)[kind] += 1;
  store.save().catch((err) => console.error('Could not save usage:', err));
}

// ------------------------------------------------- what each viewer sees -------

const imagePath = (store, item) => (item.imageFile ? `/uploads/${store.key}/${item.imageFile}` : item.imageUrl || '');

/*
 * THE SURPRISE RULE. Claim information for an item is only ever sent to someone
 * who is not the item's owner. For the owner the `claim` field is simply absent,
 * so their browser never holds it. Who the viewer is comes from their signed-in
 * session (name + PIN), never from anything the browser merely claims.
 * Nothing else about an item changes when it is claimed: no timestamp, no order.
 */
function itemFor(store, item, viewerId) {
  const out = {
    id: item.id,
    personId: item.personId,
    title: item.title,
    url: item.url || '',
    price: item.price || '',
    notes: item.notes || '',
    image: imagePath(store, item),
    source: item.source,
    createdAt: item.createdAt,
  };
  if (pictureJobs.has(`${store.key}:${item.id}`)) out.findingPicture = true;
  if (viewerId && viewerId !== item.personId) {
    // Shoppers learn that a gift is taken, and whether it is theirs, but not who took it.
    // Nobody is shown the buyer's name, the organizer included.
    out.claim = item.claim ? { mine: item.claim.by === viewerId } : null;
    if (item.removedAt) out.removed = true;
    // Price help goes to whoever is buying the gift, and to nobody else.
    if (item.claim && item.claim.by === viewerId && item.lastCheck) out.priceCheck = item.lastCheck;
  }
  return out;
}

const publicPerson = (p) => ({ id: p.id, name: p.name, hasPin: Boolean(p.pin) });

function stateFor(store, viewer) {
  const tree = { name: store.data.tree.name, title: store.data.tree.title || DEFAULT_TITLE };
  const people = store.data.people.map(publicPerson);
  const features = { photoReading: ai.available(), priceSearch: ai.available() };
  // Until someone signs in they get the names for the first screen and nothing else.
  if (!viewer) return { tree, me: null, people, items: [], features };
  const id = viewer.id;
  const items = store.data.items
    // A wish its owner removed disappears for everyone, except that whoever already
    // claimed it (and the other shoppers) still see it, marked as removed.
    .filter((item) => !item.removedAt || (id !== item.personId && item.claim))
    .map((item) => itemFor(store, item, id));
  return { tree, me: { id, name: viewer.name }, people, items, features };
}

// ---------------------------------------------------- signing in with a PIN ----

/*
 * Each name is protected by a 4-digit PIN its owner chooses the first time they
 * tap it. A correct PIN earns the device a long random session token, which it
 * keeps and sends with every request. The server stores only a salted hash of
 * the PIN and a hash of each token, so the data file gives neither away.
 *
 * Sessions are kept per tree, so being signed in to one family's tree means
 * nothing on another's.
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

/** Salted, slow, one-way scramble. Used for PINs and for organizer passcodes. */
async function hashSecret(secret, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = (await scrypt(String(secret), salt, 32)).toString('hex');
  return { salt, hash };
}

async function secretMatches(saved, given) {
  const a = Buffer.from((await hashSecret(given, saved.salt)).hash, 'hex');
  const b = Buffer.from(saved.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sameText(a, b) {
  const digest = (text) => crypto.createHash('sha256').update(String(text)).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

const tokenHash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

function sessionPerson(req) {
  const { store } = req;
  const token = req.get('x-wishlist-session');
  if (!token || token.length > 200) return null;
  const hash = tokenHash(token);
  const session = store.data.sessions.find((s) => s.hash === hash);
  return session ? store.person(session.personId) : null;
}

/** Signs a device in. The caller saves the store. */
function openSession(store, person) {
  const token = crypto.randomBytes(32).toString('hex');
  const theirs = store.data.sessions.filter((s) => s.personId === person.id);
  if (theirs.length >= MAX_SESSIONS_PER_PERSON) store.data.sessions = store.data.sessions.filter((s) => s !== theirs[0]);
  store.data.sessions.push({ hash: tokenHash(token), personId: person.id, createdAt: new Date().toISOString() });
  return token;
}

function endSessions(store, personId) {
  store.data.sessions = store.data.sessions.filter((s) => s.personId !== personId);
  pinFails.delete(personId);
}

function requirePerson(req, res, next) {
  const person = sessionPerson(req);
  if (!person) return fail(res, 401, 'Tap your name and enter your PIN to carry on.', 'signin');
  req.person = person;
  next();
}

function nameTaken(store, name) {
  return store.data.people.some((p) => p.name.toLowerCase() === name.toLowerCase());
}

// ----------------------------------------------- organizer and host passes -----

/*
 * Entering an organizer passcode (or the host passcode) earns a pass that lasts
 * 12 hours. Each pass is stamped with what it opens ("tree:smith" or "host"), so
 * one family's organizer pass is refused on every other tree.
 */
const tokenSecret = crypto.randomBytes(32);
const TOKEN_HOURS = 12;

function signToken(scope) {
  const expires = String(Date.now() + TOKEN_HOURS * 3600 * 1000);
  const mac = crypto.createHmac('sha256', tokenSecret).update(`${expires}.${scope}`).digest('base64url');
  return `${expires}.${mac}`;
}

function validToken(token, scope) {
  const [expires, mac] = String(token || '').split('.');
  if (!expires || !mac || Number(expires) < Date.now()) return false;
  const expected = crypto.createHmac('sha256', tokenSecret).update(`${expires}.${scope}`).digest();
  const given = Buffer.from(mac, 'base64url');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

const bearer = (req) => {
  const header = String(req.headers.authorization || '');
  return header.startsWith('Bearer ') ? header.slice(7) : '';
};

function requireAdmin(req, res, next) {
  if (validToken(bearer(req), `tree:${req.store.key}`)) return next();
  fail(res, 401, 'Enter the organizer passcode again.');
}

function requireHost(req, res, next) {
  if (validToken(bearer(req), 'host')) return next();
  fail(res, 401, 'Enter the host passcode again.');
}

// ============================================================================
// One family's tree. Everything in this router works on `req.store`, the data
// of the tree named in the address, and can reach nothing else.
// ============================================================================

const tree = express.Router();

tree.get('/state', (req, res) => {
  const { store } = req;
  res.setHeader('Cache-Control', 'no-store');
  res.json(stateFor(store, sessionPerson(req)));
});

/** "Add my name": a new name and its PIN in one step. */
tree.post('/people', smallJson, limitWrites, wrap(async (req, res) => {
  const { store } = req;
  const name = clean(req.body.name, 40);
  const pin = String(req.body.pin || '');
  if (!name) return fail(res, 400, 'Type a name first.');
  if (!PIN_RULE.test(pin)) return fail(res, 400, 'Choose a PIN of 4 numbers.');
  if (nameTaken(store, name)) return fail(res, 409, 'That name is already on the list. Close this and tap it instead.');
  if (store.data.people.length >= MAX_PEOPLE) return fail(res, 400, 'The name list is full. Ask the organizer to tidy it up.');
  const hashed = await hashSecret(pin);
  if (nameTaken(store, name)) return fail(res, 409, 'That name is already on the list. Close this and tap it instead.');
  const person = { id: newId(), name, createdAt: new Date().toISOString(), pin: hashed };
  store.data.people.push(person);
  const token = openSession(store, person);
  await store.save();
  res.status(201).json({ person: { id: person.id, name: person.name }, token });
}));

/** Tap a name, then either choose its PIN (first visit, `create`) or enter it. */
tree.post('/login', smallJson, wrap(async (req, res) => {
  const { store } = req;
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
    const hashed = await hashSecret(pin);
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
    if (!(await secretMatches(person.pin, pin))) {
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
  const token = openSession(store, person);
  await store.save();
  res.json({ person: { id: person.id, name: person.name }, token });
}));

tree.post('/logout', wrap(async (req, res) => {
  const { store } = req;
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

tree.post('/items', photoJson, limitWrites, requirePerson, wrap(async (req, res) => {
  const { store } = req;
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
  if (!item.imageFile) findPicture(store, item);
  res.status(201).json({ item: itemFor(store, item, person.id) });
}));

/** Owners edit their own wishes; the owner is whoever is signed in. */
function ownedItem(req, res) {
  const item = req.store.item(req.params.id);
  if (!item || item.removedAt) { fail(res, 404, 'That wish is no longer on the list.'); return null; }
  if (req.person.id !== item.personId) { fail(res, 403, 'Only the person whose list this is can change it.'); return null; }
  return item;
}

tree.patch('/items/:id', photoJson, limitWrites, requirePerson, wrap(async (req, res) => {
  const { store } = req;
  const item = ownedItem(req, res);
  if (!item) return;
  const fields = readItemFields(req.body);
  if ('title' in fields && !fields.title) return fail(res, 400, 'Give this wish a name so everyone knows what it is.');
  if (fields.urlInvalid) return fail(res, 400, "That link doesn't look like a web address. Fix it or clear it.");
  let image = null;
  if (req.body.image) {
    image = decodeImage(req.body.image);
    if (!image) return fail(res, 400, "That photo couldn't be saved. Try a different photo or a screenshot.");
  }
  const linkChanged = 'url' in fields && fields.url !== item.url;
  for (const key of ['title', 'price', 'notes', 'url']) if (key in fields) item[key] = fields[key];
  if (image || req.body.removeImage === true) {
    // The owner's own picture replaces whatever was there, including one we found.
    await store.removeImage(item.imageFile);
    item.imageFile = image ? await store.saveImage(image.buffer, image.ext) : '';
    item.imageUrl = '';
    item.pictureFrom = image ? 'owner' : '';
  }
  await store.save();
  // "Find one for me", or a new link on a wish that has no picture yet.
  if (!item.imageFile && (req.body.findPicture === true || (linkChanged && item.url))) findPicture(store, item);
  res.json({ item: itemFor(store, item, item.personId) });
}));

tree.delete('/items/:id', smallJson, limitWrites, requirePerson, wrap(async (req, res) => {
  const { store } = req;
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

tree.post('/items/:id/claim', smallJson, limitWrites, requirePerson, wrap(async (req, res) => {
  const { store } = req;
  const item = store.item(req.params.id);
  const viewer = req.person;
  if (!item || item.removedAt) return fail(res, 404, 'That wish is no longer on the list.');
  if (item.personId === viewer.id) return fail(res, 400, "You can't claim something on your own list.");
  if (item.claim && item.claim.by !== viewer.id) return fail(res, 409, 'Someone already claimed this one.');
  if (!item.claim) {
    item.claim = { by: viewer.id, at: new Date().toISOString() };
    await store.save();
  }
  res.json({ item: itemFor(store, item, viewer.id) });
}));

tree.delete('/items/:id/claim', smallJson, limitWrites, requirePerson, wrap(async (req, res) => {
  const { store } = req;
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
  res.json({ item: itemFor(store, item, viewer.id) });
}));

// ------------------------------------------------ link and photo helpers -------

tree.post('/preview-link', smallJson, limitWrites, requirePerson, wrap(async (req, res) => {
  const { store } = req;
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
  if (!out.title && AI_LINK_FALLBACK && ai.available() && withinAllowance(store, 'lookups') && aiAllowed(req)) {
    countUse(store, 'lookups');
    try {
      const found = await ai.lookupLink(out.url);
      if (found.title) { out.title = found.title; out.price = out.price || found.price; }
    } catch (err) { console.warn('Link lookup by search failed:', err.message); }
  }
  if (!out.title) out.title = slugTitle(out.url);
  res.json(out);
}));

tree.post('/read-photo', photoJson, limitWrites, requirePerson, wrap(async (req, res) => {
  const { store } = req;
  const image = decodeImage(req.body.image);
  if (!image) return fail(res, 400, "That photo couldn't be read. Try a different photo or a screenshot.");
  const empty = { title: '', price: '', url: '', notes: '', confident: false, read: false };
  if (!ai.available()) return res.json(empty);
  if (!withinAllowance(store, 'lookups') || !aiAllowed(req)) return res.json({ ...empty, busy: true });
  countUse(store, 'lookups');
  try {
    const result = await ai.readPhoto(image.buffer.toString('base64'), image.mediaType);
    res.json({ ...result, url: result.url ? normalizeUrl(result.url) : '', read: Boolean(result.title) });
  } catch (err) {
    console.warn('Photo reading failed:', err.message);
    res.json(empty); // the person can still type the name and keep the photo
  }
}));

// ------------------------------------------------------- organizer view --------

tree.post('/admin/login', smallJson, wrap(async (req, res) => {
  const { store } = req;
  if (!loginLimit(`${req.ip} ${store.key}`)) return fail(res, 429, 'Too many tries. Wait 15 minutes and try again.');
  const given = String(req.body.passcode || '');
  const saved = store.data.tree.organizer;
  let ok;
  if (saved) {
    ok = await secretMatches(saved, given);
  } else if (store.key === DEFAULT_KEY && ADMIN_PASSCODE) {
    // The first tree keeps using ADMIN_PASSCODE until its own passcode is set on the host page.
    ok = sameText(given, ADMIN_PASSCODE);
  } else {
    return fail(res, 503, 'No organizer passcode has been set for this tree yet.');
  }
  if (!ok) return fail(res, 401, "That passcode isn't right.");
  res.json({ token: signToken(`tree:${store.key}`), hours: TOKEN_HOURS });
}));

/** Rows for the organizer. The organizer is family too, so claims on their own list stay hidden. */
function adminRows(store, viewerId) {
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
      image: imagePath(store, item),
      source: item.source,
      createdAt: item.createdAt,
      removed: own ? undefined : Boolean(item.removedAt) || undefined,
      claimHidden: own || undefined,
      claimed: own ? undefined : Boolean(item.claim),
      claimedAt: own ? undefined : item.claim ? item.claim.at : '',
      lastCheck: item.lastCheck || null,
      findingPicture: pictureJobs.has(`${store.key}:${item.id}`) || undefined,
    };
  });
}

tree.get('/admin/items', requireAdmin, (req, res) => {
  const { store } = req;
  res.setHeader('Cache-Control', 'no-store');
  const viewer = sessionPerson(req);
  res.json({
    rows: adminRows(store, viewer ? viewer.id : ''),
    people: store.data.people.map(publicPerson),
    priceSearch: ai.available(),
    pictureSearch: ai.canFindPictures(),
  });
});

function csvCell(value) {
  let text = value == null ? '' : String(value);
  // Stop spreadsheet programs from running a wish that starts like a formula.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

tree.get('/admin/export.csv', requireAdmin, (req, res) => {
  const { store } = req;
  const viewer = sessionPerson(req);
  const date = (iso) => (iso ? iso.slice(0, 10) : '');
  const header = ['Person', 'Item', 'Listed price', 'Link', 'Notes', 'Claimed', 'Claimed on', 'Added on', 'Added as', 'Latest price found', 'Found at', 'Found link', 'Price checked on'];
  const lines = [header.map(csvCell).join(',')];
  for (const row of adminRows(store, viewer ? viewer.id : '')) {
    const best = row.lastCheck && row.lastCheck.best;
    lines.push([
      row.person, row.title + (row.removed ? ' (removed by owner)' : ''), row.price, row.url, row.notes,
      row.claimHidden ? '(hidden: your own list)' : row.claimed ? 'Yes' : '',
      row.claimHidden ? '' : date(row.claimedAt),
      date(row.createdAt), row.source,
      best ? best.priceText : '', best ? best.retailer : '', best ? best.url : '',
      row.lastCheck ? date(row.lastCheck.at) : '',
    ].map(csvCell).join(','));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${store.key}-christmas-wishlist-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(`﻿${lines.join('\r\n')}\r\n`);
});

tree.delete('/admin/items/:id', requireAdmin, wrap(async (req, res) => {
  const { store } = req;
  const item = store.item(req.params.id);
  if (!item) return fail(res, 404, 'That wish is already gone.');
  store.data.items = store.data.items.filter((i) => i.id !== item.id);
  await store.removeImage(item.imageFile);
  await store.save();
  res.json({ ok: true });
}));

/** Looks for a picture for every wish that doesn't have one yet. */
tree.post('/admin/find-pictures', requireAdmin, (req, res) => {
  const { store } = req;
  const missing = store.data.items.filter((item) => !item.removedAt && !item.imageFile);
  for (const item of missing) findPicture(store, item);
  res.json({ queued: missing.length });
});

/** The organizer adds a name ahead of time; its owner picks the PIN on their first visit. */
tree.post('/admin/people', smallJson, requireAdmin, wrap(async (req, res) => {
  const { store } = req;
  const name = clean(req.body.name, 40);
  if (!name) return fail(res, 400, 'Type a name first.');
  if (nameTaken(store, name)) return fail(res, 409, 'That name is already on the list.');
  if (store.data.people.length >= MAX_PEOPLE) return fail(res, 400, 'The name list is full. Remove a name first.');
  const person = { id: newId(), name, createdAt: new Date().toISOString() };
  store.data.people.push(person);
  await store.save();
  res.status(201).json({ person: publicPerson(person) });
}));

/** Forgotten PIN: clear it, sign that person out everywhere, and lift any lock. They choose a new PIN next visit. */
tree.post('/admin/people/:id/reset-pin', requireAdmin, wrap(async (req, res) => {
  const { store } = req;
  const person = store.person(req.params.id);
  if (!person) return fail(res, 404, 'That name is already gone.');
  delete person.pin;
  endSessions(store, person.id);
  await store.save();
  res.json({ person: publicPerson(person) });
}));

tree.delete('/admin/people/:id', requireAdmin, wrap(async (req, res) => {
  const { store } = req;
  const person = store.person(req.params.id);
  if (!person) return fail(res, 404, 'That name is already gone.');
  const theirs = store.data.items.filter((i) => i.personId === person.id);
  store.data.items = store.data.items.filter((i) => i.personId !== person.id);
  for (const item of store.data.items) if (item.claim && item.claim.by === person.id) item.claim = null;
  store.data.people = store.data.people.filter((p) => p.id !== person.id);
  endSessions(store, person.id);
  await Promise.all(theirs.map((i) => store.removeImage(i.imageFile)));
  await store.save();
  res.json({ ok: true, removedItems: theirs.length });
}));

// ---------------------------------------------------------------- pictures -----

/*
 * Every wish should have a picture, however it was added. After a wish is saved
 * without a photo, this runs in the background, trying in order:
 *   1. a picture the shop's page gave us (from "Paste a link"): keep our own copy,
 *      so it still shows if the shop later moves or blocks it;
 *   2. the wish's own link: read the picture off that page;
 *   3. a Claude web search for the product, then the picture from the first real
 *      product page it finds. This counts as one lookup against the tree's
 *      monthly allowance.
 * The page polls while a picture is on its way and shows it when it arrives.
 */
const pictureJobs = new Set(); // "tree:item" while queued or running
const pictureQueue = [];
let picturesRunning = 0;
const PICTURES_AT_ONCE = 2;

/** Queues a picture search. `search: false` only uses the wish's own picture and link, never Claude. */
function findPicture(store, item, { search = true } = {}) {
  const key = `${store.key}:${item.id}`;
  if (pictureJobs.has(key)) return;
  pictureJobs.add(key);
  pictureQueue.push({ store, itemId: item.id, key, search });
  pumpPictures();
}

/*
 * Wishes added before pictures were found automatically: on start-up, each one
 * without a saved picture gets its shop picture copied, or one read from its
 * link. This never uses Claude, so it costs nothing; the organizer's "Find
 * missing pictures" button searches for the rest.
 */
function catchUpOldPictures() {
  let queued = 0;
  for (const store of trees.all()) {
    for (const item of store.data.items) {
      if (item.removedAt || item.imageFile || item.pictureCheckedAt || !(item.imageUrl || item.url)) continue;
      findPicture(store, item, { search: false });
      queued += 1;
    }
  }
  if (queued) console.log(`Checking ${queued} older ${queued === 1 ? 'wish' : 'wishes'} for a picture`);
}

function pumpPictures() {
  while (picturesRunning < PICTURES_AT_ONCE && pictureQueue.length) {
    const job = pictureQueue.shift();
    picturesRunning += 1;
    pictureFor(job.store, job.itemId, job.search)
      .catch((err) => console.warn('Picture search failed:', err.message))
      .finally(() => {
        pictureJobs.delete(job.key);
        picturesRunning -= 1;
        pumpPictures();
      });
  }
}

/** Resolves once no picture search is queued or running (used by the tests). */
async function picturesIdle() {
  while (pictureJobs.size) await new Promise((r) => setTimeout(r, 25));
}

async function downloadPicture(url) {
  if (!url) return null;
  try { return await fetchImage(url); } catch { return null; }
}

async function pictureFor(store, itemId, search = true) {
  const snapshot = store.item(itemId);
  if (!snapshot || snapshot.imageFile || snapshot.removedAt) return;
  let picture = null;
  let from = '';
  let remote = '';

  if (snapshot.imageUrl) {
    picture = await downloadPicture(snapshot.imageUrl);
    if (picture) from = 'link';
    // If the shop's picture won't download, it has probably stopped showing for
    // people too, so carry on and look for another.
  }
  const avoid = [];
  const log = [];
  if (snapshot.imageUrl && !picture) log.push('shop picture would not download');
  if (!picture && snapshot.url) {
    const page = await previewLink(snapshot.url).catch(() => null);
    if (!page || !page.image) {
      log.push(`no picture from ${new URL(snapshot.url).hostname}${page && page.blocked ? ' (it refused us)' : ''}`);
      try { avoid.push(new URL(snapshot.url).hostname.replace(/^www\./, '')); } catch { /* ignore */ }
    }
    if (page && page.image && page.image !== snapshot.imageUrl) {
      remote = page.image;
      picture = await downloadPicture(page.image);
      from = 'link';
    }
  }
  if (!picture && !remote && search && ai.canFindPictures() && withinAllowance(store, 'lookups') && aiDayHasRoom()) {
    aiDay.count += 1;
    countUse(store, 'lookups');
    const pages = await ai.findProductPages(snapshot, avoid);
    log.push(`search found ${pages.length} usable ${pages.length === 1 ? 'page' : 'pages'}`);
    for (const url of pages) {
      const page = await previewLink(url).catch(() => null);
      if (!page || !page.image) { log.push(`nothing on ${new URL(url).hostname}`); continue; }
      picture = await downloadPicture(page.image);
      if (picture) { from = url; break; }
      log.push(`picture on ${new URL(url).hostname} would not download`);
    }
  } else if (!picture && !remote && search) {
    log.push(!ai.canFindPictures() ? 'search is off (no API key)' : !withinAllowance(store, 'lookups') ? "this tree's monthly lookups are used up" : 'daily lookup limit reached');
  }
  // One line per wish in the server log, so a missing picture can be explained.
  const result = picture ? `saved a picture from ${from === 'link' ? 'its link' : new URL(from).hostname}` : remote ? 'showing the shop picture' : 'no picture found';
  console.log(`Picture for "${snapshot.title.slice(0, 50)}" (/${store.key}): ${[...log, result].join('; ')}`);

  // The wish may have changed or gone while we were looking.
  const live = store.item(itemId);
  if (!live || live.imageFile || live.removedAt) return;
  live.pictureCheckedAt = new Date().toISOString(); // so start-up doesn't check it again
  if (!picture && !remote) { await store.save(); return; }
  if (picture) live.imageFile = await store.saveImage(picture.buffer, picture.ext);
  if (remote) live.imageUrl = remote;
  live.pictureFrom = from;
  await store.save();
}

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
const runningJob = (store, itemId, mode) => [...jobs.values()].find((j) => j.status === 'running' && j.tree === store.key && j.itemId === itemId && j.mode === mode) || null;
const jobView = (job) => ({ status: job.status, mode: job.mode, result: job.result || null, error: job.error || null });
const SEARCHES_USED_UP = "This family's price searches are used up for the month. They start again on the 1st.";

/** Starts a price check in the background and counts it against the tree's monthly allowance. */
function startPriceCheck(store, item, mode) {
  const job = { id: newId(), status: 'running', mode, tree: store.key, itemId: item.id, startedAt: Date.now() };
  jobs.set(job.id, job);
  countUse(store, 'searches');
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

tree.post('/admin/items/:id/price-check', smallJson, requireAdmin, (req, res) => {
  const { store } = req;
  const item = store.item(req.params.id);
  if (!item) return fail(res, 404, 'That wish is no longer on the list.');
  const mode = modeFor(item, req.body.mode);
  if (mode === 'compare' && !ai.available()) return fail(res, 503, 'Searching shops needs an Anthropic API key. Set ANTHROPIC_API_KEY on the server.');
  // A second request for the same wish joins the search already running.
  let job = runningJob(store, item.id, mode);
  if (!job) {
    if (!withinAllowance(store, 'searches')) return fail(res, 429, SEARCHES_USED_UP);
    job = startPriceCheck(store, item, mode);
  }
  res.status(202).json({ jobId: job.id, mode });
});

tree.get('/admin/jobs/:id', requireAdmin, (req, res) => {
  const { store } = req;
  res.setHeader('Cache-Control', 'no-store');
  const job = jobs.get(req.params.id);
  if (!job || job.tree !== store.key) return fail(res, 404, 'That price check expired. Run it again.');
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
 * only start a handful in a row, and all buyers on the site share a daily cap.
 */
const PRICE_SEARCH_DAILY_LIMIT = envNumber('PRICE_SEARCH_DAILY_LIMIT', 40);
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

tree.post('/items/:id/price-check', smallJson, limitWrites, requirePerson, (req, res) => {
  const { store } = req;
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
  let job = runningJob(store, item.id, mode);
  if (!job) {
    if (!withinAllowance(store, 'searches')) return fail(res, 429, SEARCHES_USED_UP);
    if (!buyerSearchAllowed(req)) return fail(res, 429, 'Price search has been used a lot today. Try again later, or ask the organizer to run it.');
    job = startPriceCheck(store, item, mode);
  }
  res.status(202).json({ jobId: job.id, mode });
});

tree.get('/jobs/:id', requirePerson, (req, res) => {
  const { store } = req;
  res.setHeader('Cache-Control', 'no-store');
  const job = jobs.get(req.params.id);
  const item = job && job.tree === store.key ? store.item(job.itemId) : null;
  if (!job || !item || !item.claim || item.claim.by !== req.person.id) return fail(res, 404, 'That price check expired. Run it again.');
  res.json(jobView(job));
});

// ============================================================================
// The host page: where trees are created, capped and removed. One passcode,
// separate from every family's organizer passcode. It shows counts, not content.
// ============================================================================

app.post('/api/host/login', smallJson, (req, res) => {
  if (!HOST_PASSCODE) return fail(res, 503, 'No host passcode is set on the server yet. Set HOST_PASSCODE and restart.');
  if (!loginLimit(`${req.ip} host`)) return fail(res, 429, 'Too many tries. Wait 15 minutes and try again.');
  if (!sameText(req.body.passcode || '', HOST_PASSCODE)) return fail(res, 401, "That passcode isn't right.");
  res.json({ token: signToken('host'), hours: TOKEN_HOURS });
});

function treeSummary(store) {
  const meta = store.data.tree;
  const usage = usageOf(store);
  const limits = meta.limits || {};
  return {
    key: store.key,
    name: meta.name,
    title: meta.title || DEFAULT_TITLE,
    createdAt: meta.createdAt,
    isFirst: store.key === DEFAULT_KEY,
    people: store.data.people.length,
    wishes: store.data.items.filter((i) => !i.removedAt).length,
    hasPasscode: Boolean(meta.organizer) || (store.key === DEFAULT_KEY && Boolean(ADMIN_PASSCODE)),
    usage: { month: usage.month, lookups: usage.lookups, searches: usage.searches },
    limits: { lookups: limits.lookups == null ? null : limits.lookups, searches: limits.searches == null ? null : limits.searches },
  };
}

/** Reads a monthly limit from the host form: a whole number, or blank/null for "no cap". */
function readLimit(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 && number <= 100000 ? number : undefined;
}

function readLimits(body) {
  if (!body || typeof body !== 'object') return undefined;
  const lookups = readLimit(body.lookups);
  const searches = readLimit(body.searches);
  return lookups === undefined || searches === undefined ? undefined : { lookups, searches };
}

app.get('/api/host/trees', requireHost, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    trees: trees.all().map(treeSummary).sort((x, y) => Number(y.isFirst) - Number(x.isFirst)), // your own tree first, then oldest to newest
    defaults: { lookups: TREE_LOOKUP_LIMIT, searches: TREE_SEARCH_LIMIT },
    claude: ai.available(),
  });
});

app.post('/api/host/trees', smallJson, requireHost, wrap(async (req, res) => {
  const name = clean(req.body.name, 40);
  const problem = checkTreeName(name);
  if (problem) return fail(res, 400, problem);
  const passcode = String(req.body.passcode || '').trim();
  if (passcode.length < 4) return fail(res, 400, 'Give the organizer a passcode of at least 4 characters.');
  const limits = readLimits(req.body.limits || { lookups: TREE_LOOKUP_LIMIT, searches: TREE_SEARCH_LIMIT });
  if (!limits) return fail(res, 400, 'Monthly limits must be whole numbers, or blank for no cap.');
  if (trees.all().length >= MAX_TREES) return fail(res, 400, 'This site has as many trees as it can hold. Delete one first.');
  const organizer = await hashSecret(passcode);
  let store;
  try {
    store = trees.create({ name, title: clean(req.body.title, 60) || `${name} Christmas Wishlist`, organizer, limits });
  } catch (err) {
    if (err.status) return fail(res, err.status, err.message);
    throw err;
  }
  await store.save();
  res.status(201).json({ tree: treeSummary(store) });
}));

app.patch('/api/host/trees/:key', smallJson, requireHost, wrap(async (req, res) => {
  const store = trees.get(req.params.key);
  if (!store) return fail(res, 404, 'That tree is already gone.');
  const meta = store.data.tree;
  if ('title' in req.body) {
    const title = clean(req.body.title, 60);
    if (!title) return fail(res, 400, 'Give the tree a title.');
    meta.title = title;
  }
  if ('limits' in req.body) {
    const limits = readLimits(req.body.limits);
    if (!limits) return fail(res, 400, 'Monthly limits must be whole numbers, or blank for no cap.');
    meta.limits = limits;
  }
  if (req.body.passcode) {
    const passcode = String(req.body.passcode).trim();
    if (passcode.length < 4) return fail(res, 400, 'Give the organizer a passcode of at least 4 characters.');
    meta.organizer = await hashSecret(passcode);
  }
  await store.save();
  res.json({ tree: treeSummary(store) });
}));

app.delete('/api/host/trees/:key', smallJson, requireHost, wrap(async (req, res) => {
  const store = trees.get(req.params.key);
  if (!store) return fail(res, 404, 'That tree is already gone.');
  if (store.key === DEFAULT_KEY) return fail(res, 400, 'This is the tree the main site address opens, so it cannot be deleted here.');
  // Deleting wipes a family's lists and photos for good, so the name has to be typed out.
  if (String(req.body.confirm || '').toLowerCase() !== store.key) return fail(res, 400, "Type the tree's name exactly to delete it.");
  for (const person of store.data.people) pinFails.delete(person.id);
  for (const [id, job] of jobs) if (job.tree === store.key) jobs.delete(id);
  await trees.remove(store.key);
  res.json({ ok: true });
}));

// ------------------------------------------------- addresses and static files ---

/** Finds the tree a request is for, or answers 404. */
function useTree(pick) {
  return (req, res, next) => {
    let store;
    try { store = trees.get(pick(req)); } catch (err) { return next(err); }
    if (!store) return fail(res, 404, "There's no wishlist at this address. Check the link.", 'no-tree');
    req.store = store;
    next();
  };
}

app.get('/healthz', (req, res) => res.json({ ok: true }));

app.use('/api/t/:tree', useTree((req) => req.params.tree), tree);
// Pages left open from before trees existed still call /api/...; they belong to the first tree.
app.use('/api', useTree(() => DEFAULT_TREE), tree);
app.use('/api', (req, res) => fail(res, 404, 'Not found.'));

const UPLOAD_NAME = /^[a-f0-9]+\.(jpg|png|webp)$/;
function sendUpload(res, store, file) {
  if (!store || !UPLOAD_NAME.test(file)) return res.status(404).end();
  res.sendFile(file, { root: store.uploads, maxAge: '30d', immutable: true }, (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
}
app.get('/uploads/:tree/:file', (req, res) => sendUpload(res, trees.get(req.params.tree), req.params.file));
app.get('/uploads/:file', (req, res) => sendUpload(res, trees.get(DEFAULT_TREE), req.params.file)); // photo links from before trees

app.use(express.static(path.join(__dirname, 'public'), { index: false, setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') }));

const PAGE = path.join(__dirname, 'public', 'index.html');
const sendPage = (res) => { res.setHeader('Cache-Control', 'no-cache'); res.sendFile(PAGE); };

// The bare address opens the first tree, so links shared before trees existed keep working.
app.get('/', (req, res) => res.redirect(302, `/${DEFAULT_TREE}`));
app.get('/host', (req, res) => sendPage(res));
// Every tree is the same page at its own address: /Witkowski, /Smith, ...
app.get('/:tree', (req, res, next) => {
  let store;
  try { store = trees.get(req.params.tree); } catch (err) { return next(err); }
  if (store) return sendPage(res);
  res.status(404).type('html').send('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>No wishlist here</title><link rel="stylesheet" href="/styles.css"><main id="app"><p class="empty">There\'s no wishlist at this address. Check the link, including the spelling of the name at the end.</p></main></html>');
});

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err && err.type === 'entity.too.large') return fail(res, 413, 'That photo is too big to send. Try a screenshot instead.');
  if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) return fail(res, 400, "That request couldn't be read.");
  console.error(err);
  fail(res, 500, "Something went wrong on our end. Your list is safe. Try again.");
});

if (require.main === module) {
  catchUpOldPictures();
  app.listen(PORT, () => {
    const all = trees.all();
    console.log(`Family Christmas Wishlist is running on port ${PORT}`);
    console.log(`  Data folder:      ${DATA_DIR}`);
    console.log(`  Trees:            ${all.length} (${all.map((s) => `/${s.data.tree.name}`).join(', ')})`);
    console.log(`  Photo reading:    ${ai.available() ? `on (${ai.MODEL})` : 'OFF - set ANTHROPIC_API_KEY'}`);
    console.log(`  Organizer view:   ${ADMIN_PASSCODE ? 'on' : `OFF for /${DEFAULT_TREE} - set ADMIN_PASSCODE`}`);
    console.log(`  Host page:        ${HOST_PASSCODE ? 'on at /host' : 'OFF - set HOST_PASSCODE'}`);
  });
}

module.exports = { app, trees, DEFAULT_TREE, picturesIdle, catchUpOldPictures };
