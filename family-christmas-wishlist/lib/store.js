'use strict';

/*
 * Storage for one family's tree: one JSON file plus a folder of uploaded photos,
 * both inside that tree's own folder (see trees.js).
 * A family wishlist is a few hundred records at most, so a file is plenty, and it
 * is easy to read, back up (copy the folder) and move between hosts.
 *
 * Writes are atomic (write a temp file, then rename over the real one) and queued
 * so two saves can never interleave. The previous good copy is kept as .bak.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const newId = () => crypto.randomBytes(8).toString('hex');

class Store {
  constructor(dataDir) {
    this.dir = dataDir;
    this.file = path.join(dataDir, 'wishlist.json');
    this.uploads = path.join(dataDir, 'uploads');
    fs.mkdirSync(this.uploads, { recursive: true });
    this.data = { people: [], items: [], sessions: [], tree: null };
    this._queue = Promise.resolve();
    this._load();
  }

  _load() {
    if (!fs.existsSync(this.file)) return;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (err) {
      // Never silently start empty over a damaged file: set it aside and fall back
      // to the last good copy.
      const rescue = `${this.file}.damaged-${Date.now()}`;
      fs.copyFileSync(this.file, rescue);
      const bak = `${this.file}.bak`;
      if (!fs.existsSync(bak)) {
        throw new Error(`wishlist.json could not be read and there is no backup. The damaged file was copied to ${rescue}.`);
      }
      parsed = JSON.parse(fs.readFileSync(bak, 'utf8'));
      console.warn(`wishlist.json was damaged; restored from backup. Damaged copy kept at ${rescue}`);
    }
    this.data = {
      people: Array.isArray(parsed.people) ? parsed.people : [],
      items: Array.isArray(parsed.items) ? parsed.items : [],
      sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
      // Details of the tree this folder belongs to: its name, title, organizer passcode and usage.
      tree: parsed.tree && typeof parsed.tree === 'object' ? parsed.tree : null,
    };
  }

  /** Resolves once the current state is safely on disk. */
  save() {
    const snapshot = JSON.stringify(this.data, null, 2);
    const run = this._queue.then(() => this._write(snapshot));
    this._queue = run.catch(() => {});
    return run;
  }

  async _write(snapshot) {
    const tmp = `${this.file}.tmp`;
    await fs.promises.writeFile(tmp, snapshot);
    if (fs.existsSync(this.file)) await fs.promises.copyFile(this.file, `${this.file}.bak`);
    await fs.promises.rename(tmp, this.file);
  }

  person(id) {
    return this.data.people.find((p) => p.id === id) || null;
  }

  item(id) {
    return this.data.items.find((i) => i.id === id) || null;
  }

  async saveImage(buffer, ext) {
    const name = `${newId()}${newId()}.${ext}`;
    await fs.promises.writeFile(path.join(this.uploads, name), buffer);
    return name;
  }

  async removeImage(name) {
    if (!name || !/^[a-f0-9]+\.(jpg|png|webp)$/.test(name)) return;
    await fs.promises.unlink(path.join(this.uploads, name)).catch(() => {});
  }
}

module.exports = { Store, newId };
