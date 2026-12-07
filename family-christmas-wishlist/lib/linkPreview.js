'use strict';

/*
 * Turns a pasted product link into { title, image, price, site }.
 *
 * Reads the tags that shops publish for exactly this purpose: schema.org Product
 * data (JSON-LD), Open Graph tags, and the page <title> as a last resort. Some big
 * shops refuse automated visitors; in that case we return what we can and the
 * person fills in the rest on the confirmation card.
 */

const { fetchPage } = require('./safeFetch');

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', reg: '®', trade: '™', copy: '©', hellip: '…' };

function decodeEntities(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code) => {
    const lower = code.toLowerCase();
    try {
      if (lower.startsWith('#x')) return String.fromCodePoint(parseInt(lower.slice(2), 16));
      if (lower.startsWith('#')) return String.fromCodePoint(parseInt(lower.slice(1), 10));
    } catch { return whole; }
    return lower in ENTITIES ? ENTITIES[lower] : whole;
  });
}

function parseAttrs(tag) {
  const attrs = {};
  const re = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  let m;
  while ((m = re.exec(tag))) attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  return attrs;
}

function metaTags(html) {
  const out = {};
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = parseAttrs(m[0]);
    const key = (attrs.property || attrs.name || attrs.itemprop || '').toLowerCase();
    if (key && attrs.content != null && !(key in out)) out[key] = decodeEntities(attrs.content).trim();
  }
  return out;
}

function jsonLdProducts(html) {
  const found = [];
  const re = /<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi;
  const visit = (node, depth) => {
    if (!node || depth > 6) return;
    if (Array.isArray(node)) return node.forEach((n) => visit(n, depth + 1));
    if (typeof node !== 'object') return;
    const types = [].concat(node['@type'] || []).map((t) => String(t).toLowerCase());
    if (types.some((t) => t === 'product' || t === 'productgroup' || t === 'book' || t === 'individualproduct')) found.push(node);
    if (node['@graph']) visit(node['@graph'], depth + 1);
    if (node.mainEntity) visit(node.mainEntity, depth + 1);
    if (node.hasVariant) visit(node.hasVariant, depth + 1);
  };
  for (const m of html.matchAll(re)) {
    try { visit(JSON.parse(m[1].trim()), 0); } catch { /* shops publish broken JSON often; skip it */ }
  }
  return found;
}

function offerPrice(offers) {
  for (const offer of [].concat(offers || [])) {
    if (!offer || typeof offer !== 'object') continue;
    const spec = [].concat(offer.priceSpecification || [])[0] || {};
    const amount = offer.price ?? offer.lowPrice ?? spec.price;
    const number = toNumber(amount);
    if (number != null) return { amount: number, currency: offer.priceCurrency || spec.priceCurrency || '' };
    if (offer.offers) {
      const nested = offerPrice(offer.offers);
      if (nested) return nested;
    }
  }
  return null;
}

function toNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value !== 'string') return null;
  let text = value.replace(/[^\d.,]/g, '');
  if (!text) return null;
  if (/,\d{2}$/.test(text) && !/\.\d{2}$/.test(text)) text = text.replace(/\./g, '').replace(',', '.'); // 1.299,00
  else text = text.replace(/,/g, '');
  const number = parseFloat(text);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function formatPrice(amount, currency) {
  const number = toNumber(amount);
  if (number == null) return '';
  const code = String(currency || 'USD').toUpperCase();
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: code }).format(number);
  } catch {
    return `$${number.toFixed(2)}`;
  }
}

function firstImage(value) {
  for (const entry of [].concat(value || [])) {
    if (typeof entry === 'string' && entry) return entry;
    if (entry && typeof entry === 'object') {
      const inner = entry.url || entry.contentUrl;
      if (typeof inner === 'string' && inner) return inner;
    }
  }
  return '';
}

const testShop = (u) => process.env.ALLOW_PRIVATE_FETCH === '1' && u.hostname === '127.0.0.1';

function absoluteImage(src, base) {
  if (!src) return '';
  try {
    const u = new URL(decodeEntities(src), base);
    // A plain-http picture would be blocked on our https page. (The tests' local shop is the exception.)
    if (u.protocol === 'http:' && !testShop(u)) u.protocol = 'https:';
    const ok = u.protocol === 'https:' || testShop(u);
    return ok && u.href.length <= 2000 ? u.href : '';
  } catch { return ''; }
}

/**
 * The main product photo on shops that don't publish it in the usual tags.
 * Amazon puts it on the main image as data-old-hires, or in its gallery data as "hiRes".
 */
function shopPhoto(html) {
  const hires = /data-old-hires\s*=\s*["'](https:[^"']+)["']/i.exec(html)
    || /"hiRes"\s*:\s*"(https:[^"]+)"/.exec(html)
    || /"large"\s*:\s*"(https:[^"]+\.(?:jpg|jpeg|png|webp))"/i.exec(html);
  if (hires) return hires[1];
  const main = /<img\b[^>]*\bid\s*=\s*["']landingImage["'][^>]*>/i.exec(html);
  if (main) {
    const attrs = parseAttrs(main[0]);
    return attrs['data-old-hires'] || attrs.src || '';
  }
  const rel = /<link\b[^>]*rel\s*=\s*["']image_src["'][^>]*>/i.exec(html);
  return rel ? parseAttrs(rel[0]).href || '' : '';
}

const WALL = /robot check|access denied|just a moment|attention required|are you a (human|robot)|captcha|pardon our interruption|verify (you are|you're) (a )?human|forbidden|page not found|error 40\d|security check|unusual traffic|sorry! something went wrong|bot or not/i;

function siteName(urlString, meta) {
  if (meta && meta['og:site_name']) return meta['og:site_name'].slice(0, 60);
  try { return new URL(urlString).hostname.replace(/^www\./, ''); } catch { return ''; }
}

function tidyTitle(title, site) {
  let text = decodeEntities(title).replace(/\s+/g, ' ').trim();
  // Trim "Product name | Shop" / "Shop: Product name" style decorations.
  const shop = (site || '').replace(/\.(com|net|org|co\.uk|ca)$/i, '');
  if (shop.length >= 3) {
    const esc = shop.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(`\\s*[|\\-–—:]\\s*${esc}(\\.com)?\\s*$`, 'i'), '');
    text = text.replace(new RegExp(`^${esc}(\\.com)?\\s*[|\\-–—:]\\s*`, 'i'), '');
  }
  return text.slice(0, 140);
}

function parsePage(html, pageUrl) {
  const meta = metaTags(html);
  const products = jsonLdProducts(html);
  const product = products.find((p) => p.name) || products[0] || {};
  const site = siteName(pageUrl, meta);

  const rawTitle = (typeof product.name === 'string' && product.name)
    || meta['og:title'] || meta['twitter:title']
    || (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html) || [])[1] || '';
  let title = tidyTitle(rawTitle, site);
  if (WALL.test(title)) title = '';

  let price = offerPrice(product.offers);
  if (!price) {
    const amount = meta['product:price:amount'] || meta['og:price:amount'] || meta['product:sale_price:amount'] || meta['price'] || meta['twitter:data1'];
    const number = toNumber(amount);
    // twitter:data1 is only a price when it looks like one.
    if (number != null && (amount !== meta['twitter:data1'] || /^\s*[$£€]?\s*\d/.test(amount))) {
      price = { amount: number, currency: meta['product:price:currency'] || meta['og:price:currency'] || meta['pricecurrency'] || '' };
    }
  }

  const tagged = firstImage(product.image) || meta['og:image:secure_url'] || meta['og:image'] || meta['twitter:image'] || meta['twitter:image:src'] || meta.image;
  const fromShop = tagged ? '' : shopPhoto(html);
  const image = absoluteImage(tagged || fromShop, pageUrl);

  return {
    title,
    // A page that won't tell us what it is usually shows a logo, not the product,
    // so its picture is only trusted alongside a title (or from the shop's own photo slot).
    image: title || fromShop ? image : '',
    price: title && price ? formatPrice(price.amount, price.currency) : '',
    priceNumber: title && price ? price.amount : null,
    site,
  };
}

/** A readable guess from the address itself, e.g. /LEGO-Star-Wars-Set/dp/B0... -> "LEGO Star Wars Set". */
function slugTitle(urlString) {
  try {
    const u = new URL(urlString);
    const parts = u.pathname.split('/').map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
    const candidates = parts
      .map((p) => p.replace(/\.(html?|php|aspx?)$/i, ''))
      .filter((p) => /[a-zA-Z]{3,}[-_+][a-zA-Z]{2,}/.test(p))
      .sort((a, b) => b.length - a.length);
    if (!candidates.length) return '';
    const words = candidates[0].split(/[-_+]+/).filter((w) => w && !/^[A-Z0-9]{8,}$/.test(w) && !/^\d{5,}$/.test(w));
    if (words.length < 2) return '';
    const text = words.join(' ').replace(/\s+/g, ' ').trim();
    return (text.charAt(0).toUpperCase() + text.slice(1)).slice(0, 120);
  } catch { return ''; }
}

/** Pulls the first web address out of whatever was pasted ("Look at this! https://...") */
function normalizeUrl(input) {
  const text = String(input || '').trim();
  if (!text || text.length > 4000) return '';
  let candidate = (/https?:\/\/[^\s<>"']+/i.exec(text) || [])[0];
  if (!candidate) {
    const bare = /(?:^|\s)((?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s<>"']*)?)/i.exec(text);
    if (bare) candidate = `https://${bare[1]}`;
  }
  if (!candidate) return '';
  candidate = candidate.replace(/[)\].,!?;:'"]+$/, '');
  try {
    const u = new URL(candidate);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (!u.hostname.includes('.')) return '';
    return u.href.length <= 2000 ? u.href : '';
  } catch { return ''; }
}

/** Fetch and read a product page. Never throws for an unreadable page; `title` is '' instead. */
async function previewLink(url) {
  const base = { url, title: '', image: '', price: '', priceNumber: null, site: siteName(url), blocked: false };
  let page;
  try {
    page = await fetchPage(url);
  } catch (err) {
    if (err && err.code === 'EBLOCKED') throw err;
    return { ...base, blocked: true };
  }
  const finalUrl = page.finalUrl || url;
  if (page.status >= 400 || !page.body) return { ...base, url: finalUrl, site: siteName(finalUrl), blocked: true };
  const parsed = parsePage(page.body, finalUrl);
  return { ...base, ...parsed, url: finalUrl, blocked: !parsed.title };
}

module.exports = { previewLink, parsePage, normalizeUrl, slugTitle, formatPrice, toNumber };
