'use strict';

/*
 * Fetches a web page that a family member pasted a link to.
 *
 * Because the address comes from a stranger's keyboard, this refuses anything that
 * is not a normal public website: no private or loopback addresses (checked at
 * connection time, so a hostname cannot resolve to one behind our back), no odd
 * ports, a size cap, a time cap, and a limited number of redirects.
 */

const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');
const zlib = require('zlib');

const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE_FETCH === '1'; // tests only

const blocked = new net.BlockList();
[
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
].forEach(([addr, prefix]) => blocked.addSubnet(addr, prefix, 'ipv4'));
[
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
  ['64:ff9b::', 96], ['2001:db8::', 32],
].forEach(([addr, prefix]) => blocked.addSubnet(addr, prefix, 'ipv6'));

function isBlockedAddress(address) {
  const family = net.isIP(address);
  if (!family) return true;
  if (family === 4) return blocked.check(address, 'ipv4');
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return blocked.check(mapped[1], 'ipv4');
  return blocked.check(address, 'ipv6');
}

function guardedLookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const safe = ALLOW_PRIVATE ? addresses : addresses.filter((a) => !isBlockedAddress(a.address));
    if (!safe.length) {
      return callback(Object.assign(new Error('That address is not a public website.'), { code: 'EBLOCKED' }));
    }
    if (options.all) return callback(null, safe);
    callback(null, safe[0].address, safe[0].family);
  });
}

function checkTarget(urlObj) {
  if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') throw blockedError();
  if (urlObj.username || urlObj.password) throw blockedError();
  if (ALLOW_PRIVATE) return;
  if (urlObj.port && urlObj.port !== '80' && urlObj.port !== '443') throw blockedError();
  const host = urlObj.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || /\.(localhost|local|internal|lan|home|corp)$/.test(host)) throw blockedError();
  if (net.isIP(host) && isBlockedAddress(host)) throw blockedError();
}

function blockedError() {
  return Object.assign(new Error('That address is not a public website.'), { code: 'EBLOCKED' });
}

const REQUEST_HEADERS = {
  'user-agent': 'Mozilla/5.0 (compatible; FamilyWishlist/1.0; link preview)',
  accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
  'accept-language': 'en-US,en;q=0.9',
  'accept-encoding': 'gzip, deflate, br',
};

function requestOnce(urlObj, { deadline, maxBytes, want = 'page' }) {
  return new Promise((resolve, reject) => {
    const mod = urlObj.protocol === 'https:' ? https : http;
    const remaining = Math.max(1, deadline - Date.now());
    const req = mod.request(urlObj, { method: 'GET', headers: REQUEST_HEADERS, lookup: guardedLookup }, (res) => {
      const status = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        res.resume();
        clearTimeout(timer);
        return resolve({ status, redirect: res.headers.location });
      }
      const type = String(res.headers['content-type'] || '');
      const wrongKind = want === 'image' ? !/^image\//i.test(type) : type && !/text\/html|application\/xhtml|text\/plain/i.test(type);
      if (wrongKind) {
        clearTimeout(timer);
        req.destroy();
        return resolve({ status, body: '', contentType: type });
      }
      const encoding = String(res.headers['content-encoding'] || '').toLowerCase();
      let stream = res;
      if (encoding === 'gzip' || encoding === 'x-gzip') stream = res.pipe(zlib.createGunzip());
      else if (encoding === 'deflate') stream = res.pipe(zlib.createInflate());
      else if (encoding === 'br') stream = res.pipe(zlib.createBrotliDecompress());

      const chunks = [];
      let size = 0;
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const bytes = Buffer.concat(chunks);
        resolve({ status, body: want === 'image' ? bytes : bytes.toString('utf8'), contentType: type, cut: size >= maxBytes });
      };
      stream.on('data', (chunk) => {
        if (settled) return;
        size += chunk.length;
        chunks.push(chunk);
        // The useful tags live near the top, so a long page is cut off, not rejected.
        if (size >= maxBytes) { finish(); req.destroy(); }
      });
      stream.on('end', finish);
      stream.on('error', (err) => (chunks.length ? finish() : reject(err)));
      res.on('error', (err) => (chunks.length ? finish() : reject(err)));
    });
    const timer = setTimeout(() => req.destroy(Object.assign(new Error('The site took too long to answer.'), { code: 'ETIMEDOUT' })), remaining);
    req.on('error', (err) => { clearTimeout(timer); reject(err); });
    req.end();
  });
}

/** Fetch a public page, following a few redirects. Returns { finalUrl, status, body }. */
async function fetchPage(url, { timeoutMs = 10000, maxBytes = 3 * 1024 * 1024, maxRedirects = 5, want = 'page' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let current = new URL(url);
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    checkTarget(current);
    const res = await requestOnce(current, { deadline, maxBytes, want });
    if (res.redirect) {
      current = new URL(res.redirect, current);
      continue;
    }
    return { finalUrl: current.href, status: res.status, body: res.body || '', contentType: res.contentType || '' };
  }
  throw new Error('That link redirected too many times.');
}

/**
 * Download a product picture from a public website, with the same safety rules as
 * pages. Returns { buffer, ext } for a whole JPEG, PNG or WebP of at most 6 MB,
 * or null for anything else (a page, a cut-off file, an unknown format).
 */
async function fetchImage(url, { timeoutMs = 12000, maxBytes = 6 * 1024 * 1024 } = {}) {
  const res = await fetchPage(url, { timeoutMs, maxBytes, want: 'image' });
  const buffer = res.body;
  if (res.status >= 400 || !Buffer.isBuffer(buffer) || buffer.length < 64 || res.cut) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return { buffer, ext: 'jpg' };
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { buffer, ext: 'png' };
  if (buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') return { buffer, ext: 'webp' };
  return null;
}

module.exports = { fetchPage, fetchImage, isBlockedAddress, checkTarget };
