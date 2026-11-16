'use strict';

/*
 * One wishlist app, many family trees.
 *
 * Each family gets its own folder under DATA_DIR/trees/<name>/ holding its own
 * wishlist.json and uploads/. Nothing is shared between folders: a family's
 * names, PINs, wishes, claims and photos live only in its own folder, and
 * deleting a tree is deleting that folder.
 *
 * A tree's name is also its link: the "Witkowski" tree lives at /Witkowski.
 * Names are matched without regard to capitals, so /witkowski works too.
 */

const fs = require('fs');
const path = require('path');
const { Store } = require('./store');

// Words the site itself needs as addresses.
const RESERVED = new Set(['api', 'uploads', 'host', 'fonts', 'healthz', 'admin', 't', 'static', 'public', 'assets', 'index', 'favicon', 'robots', 'manifest', 'login', 'new', 'trees', 'www']);
const NAME_RULE = /^[A-Za-z0-9][A-Za-z0-9-]{0,28}[A-Za-z0-9]$/;

/** Returns '' when a tree name is usable as a link, or a sentence saying what is wrong. */
function checkTreeName(name) {
  if (typeof name !== 'string' || !NAME_RULE.test(name)) return 'Use 2 to 30 letters or numbers, with no spaces. Hyphens are fine in the middle.';
  if (RESERVED.has(name.toLowerCase())) return 'That word is used by the site itself. Pick another name.';
  return '';
}

class Trees {
  constructor(dataDir) {
    this.root = path.join(dataDir, 'trees');
    fs.mkdirSync(this.root, { recursive: true });
    this.open = new Map(); // key -> Store, loaded the first time someone visits
  }

  _dir(key) {
    return path.join(this.root, key);
  }

  /** The tree with this name, or null. Each tree's data is read from disk once and then kept in memory. */
  get(name) {
    if (checkTreeName(name)) return null;
    const key = name.toLowerCase();
    if (this.open.has(key)) return this.open.get(key);
    if (!fs.existsSync(path.join(this._dir(key), 'wishlist.json'))) return null;
    const store = new Store(this._dir(key));
    store.key = key;
    if (!store.data.tree) {
      // A wishlist from before trees has no label yet. Date it from its oldest name.
      const oldest = store.data.people.map((p) => p.createdAt).filter(Boolean).sort()[0];
      store.data.tree = { name, title: 'Family Christmas Wishlist', createdAt: oldest || new Date().toISOString() };
      store.unlabelled = true;
    }
    this.open.set(key, store);
    return store;
  }

  /** Every tree, oldest first. A tree whose file can't be read is skipped and logged, not fatal. */
  all() {
    const found = [];
    for (const entry of fs.readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        const store = this.get(entry.name);
        if (store) found.push(store);
      } catch (err) {
        console.error(`Tree "${entry.name}" could not be opened: ${err.message}`);
      }
    }
    return found.sort((a, b) => String(a.data.tree.createdAt).localeCompare(String(b.data.tree.createdAt)));
  }

  /** Makes a new, empty tree. The caller saves it. Throws if the name is unusable or taken. */
  create(meta) {
    const problem = checkTreeName(meta.name);
    if (problem) throw Object.assign(new Error(problem), { status: 400 });
    const key = meta.name.toLowerCase();
    if (this.open.has(key) || fs.existsSync(path.join(this._dir(key), 'wishlist.json'))) {
      throw Object.assign(new Error('There is already a tree with that name.'), { status: 409 });
    }
    const store = new Store(this._dir(key));
    store.key = key;
    store.data.tree = { createdAt: new Date().toISOString(), ...meta };
    this.open.set(key, store);
    return store;
  }

  /** Deletes a tree and everything in it. There is no undo. */
  async remove(name) {
    const key = String(name).toLowerCase();
    if (checkTreeName(key)) return;
    this.open.delete(key);
    await fs.promises.rm(this._dir(key), { recursive: true, force: true });
  }

  /*
   * Before trees, the whole app was one family: DATA_DIR/wishlist.json plus
   * DATA_DIR/uploads/. This moves that family into its own tree folder the first
   * time the new version starts, so nothing is lost and nobody has to re-enter
   * anything. A copy of the old file is left behind as wishlist.before-trees.json.
   * Photos move first and the data file last, so if the move is interrupted the
   * next start simply finishes it.
   */
  adoptLegacy(dataDir, name) {
    const legacy = path.join(dataDir, 'wishlist.json');
    if (!fs.existsSync(legacy)) return false;
    const key = name.toLowerCase();
    const dir = this._dir(key);
    if (fs.existsSync(path.join(dir, 'wishlist.json'))) {
      console.warn(`Found an old wishlist.json but the "${name}" tree already exists, so the old file was left alone.`);
      return false;
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(legacy, path.join(dataDir, 'wishlist.before-trees.json'));

    const oldUploads = path.join(dataDir, 'uploads');
    const newUploads = path.join(dir, 'uploads');
    if (fs.existsSync(oldUploads)) {
      if (!fs.existsSync(newUploads)) {
        fs.renameSync(oldUploads, newUploads);
      } else {
        for (const file of fs.readdirSync(oldUploads)) fs.renameSync(path.join(oldUploads, file), path.join(newUploads, file));
        fs.rmdirSync(oldUploads);
      }
    }
    if (fs.existsSync(`${legacy}.bak`)) fs.renameSync(`${legacy}.bak`, path.join(dir, 'wishlist.json.bak'));
    fs.renameSync(legacy, path.join(dir, 'wishlist.json'));
    return true;
  }
}

module.exports = { Trees, checkTreeName };
