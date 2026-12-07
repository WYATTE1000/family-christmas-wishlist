/* Family Christmas Wishlist - browser side. Plain JavaScript, no build step. */
(() => {
  'use strict';

  // ----------------------------------------------------------- helpers -----

  const $ = (selector, root = document) => root.querySelector(selector);
  const app = $('#app');
  const tabs = $('#tabs');
  const sheet = $('#sheet');
  const toastBox = $('#toast');
  const photoInput = $('#photo-input');

  /** Build a DOM node. User text always goes in as text, never as HTML. */
  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value == null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else if (key === 'value') node.value = value;
      else if (value === true) node.setAttribute(key, '');
      else node.setAttribute(key, value);
    }
    for (const child of children.flat()) {
      if (child == null || child === false) continue;
      node.append(child.nodeType ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  const storage = {
    get(key) { try { return localStorage.getItem(key); } catch { return null; } },
    set(key, value) { try { value == null ? localStorage.removeItem(key) : localStorage.setItem(key, value); } catch { /* private mode */ } },
  };
  const session = {
    get(key) { try { return sessionStorage.getItem(key); } catch { return null; } },
    set(key, value) { try { value == null ? sessionStorage.removeItem(key) : sessionStorage.setItem(key, value); } catch { /* private mode */ } },
  };

  /*
   * Which family's tree is this? The name at the end of the address says:
   * /Witkowski is the Witkowski tree, /Smith is the Smith tree. Each tree keeps
   * its own sign-in on this device, so the two never mix. /host is the page
   * where trees are created.
   */
  let firstPart = '';
  try { firstPart = decodeURIComponent(location.pathname.split('/')[1] || ''); } catch { /* odd address: treated as no tree */ }
  const HOST = firstPart.toLowerCase() === 'host';
  const TREE = HOST ? '' : firstPart;
  const TREE_KEY = TREE.toLowerCase();
  const SESSION_KEY = `wishlist.session.${TREE_KEY}`;
  const ADMIN_KEY = `wishlist.admin.${TREE_KEY}`;
  /** Family requests go to this tree's own corner of the server; host requests go to the host's. */
  const treeApi = (path) => (path.startsWith('/api/host') ? path : `/api/t/${encodeURIComponent(TREE)}${path.slice(4)}`);

  let adminToken = session.get(ADMIN_KEY);
  let hostToken = session.get('wishlist.host');

  async function api(path, { method = 'GET', body, admin = false, host = false } = {}) {
    const headers = {};
    if (body) headers['Content-Type'] = 'application/json';
    if (host) headers.Authorization = `Bearer ${hostToken}`;
    else if (admin) headers.Authorization = `Bearer ${adminToken}`;
    if (sessionToken && !host) headers['X-Wishlist-Session'] = sessionToken;
    let res;
    try {
      res = await fetch(treeApi(path), { method, headers, body: body ? JSON.stringify(body) : undefined });
    } catch {
      throw new Error("Can't reach the wishlist. Check your connection and try again.");
    }
    let data = null;
    try { data = await res.json(); } catch { /* not JSON */ }
    if (!res.ok) {
      const err = new Error((data && data.error) || 'Something went wrong. Try again.');
      err.status = res.status;
      err.code = data && data.code;
      // The server no longer knows this device (PIN reset, or the name was removed).
      if (err.code === 'signin' && sessionToken) { setSession(null); lastJson = ''; setTimeout(() => refresh(true).catch(() => render()), 0); }
      throw err;
    }
    return data;
  }

  let toastTimer;
  function toast(message, bad = false) {
    toastBox.textContent = message;
    toastBox.className = `toast show${bad ? ' bad' : ''}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastBox.className = 'toast'; }, bad ? 5000 : 2600);
  }

  const possessive = (name) => (/s$/i.test(name) ? `${name}'` : `${name}'s`);
  const plural = (n, word, many) => `${n} ${n === 1 ? word : many || `${word}s`}`;

  function hostOf(url) {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
  }

  function safeHref(url) {
    try {
      const u = new URL(url);
      return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
    } catch { return null; }
  }

  function shortDate(iso) {
    if (!iso) return '';
    return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  // ------------------------------------------------------------- state -----

  let state = { people: [], items: [], features: {} };
  let lastJson = '';
  // Who is signed in comes from the server, looked up from this device's session token.
  // A device signed in before trees existed kept its token under the old name; it is
  // tried once here and, if this tree accepts it, filed under the tree's own name.
  let sessionToken = storage.get(SESSION_KEY) || storage.get('wishlist.session');
  let oldStyleToken = !storage.get(SESSION_KEY) && Boolean(sessionToken);
  let me = null;
  let view = 'mine';
  let loaded = false;

  async function refresh(force = false) {
    const data = await api('/api/state');
    const json = JSON.stringify(data);
    if (!force && json === lastJson) return;
    lastJson = json;
    state = data;
    loaded = true;
    me = state.me ? state.me.id : null;
    if (me && oldStyleToken) { storage.set(SESSION_KEY, sessionToken); storage.set('wishlist.session', null); }
    oldStyleToken = false;
    if (!me && sessionToken) setSession(null);
    showTreeTitle(state.tree && state.tree.title);
    if (!isAdminRoute()) render();
    watchForPictures();
  }

  /** While any picture is being looked for, check back every few seconds so it appears on its own. */
  let pictureTimer = 0;
  function watchForPictures() {
    clearTimeout(pictureTimer);
    if (!state.items.some((item) => item.findingPicture)) return;
    pictureTimer = setTimeout(() => { if (!document.hidden) refresh().catch(() => {}); else watchForPictures(); }, 4000);
  }

  function showTreeTitle(title) {
    if (!title) return;
    $('.title').textContent = title;
    document.title = title;
  }

  function setSession(token) {
    sessionToken = token || null;
    storage.set(SESSION_KEY, sessionToken);
    storage.set('wishlist.me', null); // left over from before PINs
    if (!sessionToken) me = null;
  }

  async function signOut() {
    try { await api('/api/logout', { method: 'POST' }); } catch { /* signing out locally is enough */ }
    setSession(null);
    lastJson = '';
    window.scrollTo(0, 0);
    refresh(true).catch(() => render());
  }

  const isAdminRoute = () => location.hash === '#admin';

  function render() {
    if (HOST) return renderHost();
    if (isAdminRoute()) return renderAdmin();
    if (!loaded) return;
    if (!me) return renderPicker();
    renderMain();
  }

  function footer() {
    return el('p', { class: 'page-foot' },
      el('button', { class: 'link-button', type: 'button', onclick: () => { location.hash = '#admin'; }, text: 'Organizer' }));
  }

  // ------------------------------------------------------- name picker -----

  function ornament(index, letter, extra = '') {
    return el('span', { class: `ornament b${index % 4} ${extra}`.trim(), 'aria-hidden': 'true', text: letter });
  }
  const initial = (name) => (Array.from(name.trim())[0] || '?').toUpperCase();

  /*
   * The first screen is a Christmas tree. Each name is an ornament hanging on it:
   * one on the top tier, two on the next, then three per tier, so the tree grows
   * taller as the family adds names. "Add my name" is the present underneath.
   */
  function renderPicker() {
    document.body.dataset.screen = 'pick';
    tabs.hidden = true;

    const tiers = [];
    let at = 0;
    for (let row = 0; at < state.people.length || row === 0; row += 1) {
      const room = Math.min(3, row + 1);
      const tier = el('div', { class: `tier tier-${Math.min(row, 3)}` });
      tier.style.zIndex = String(60 - row); // upper tiers sit on top of the ones below
      for (const [offset, person] of state.people.slice(at, at + room).entries()) {
        tier.append(el('button', { class: 'ornament-tile', type: 'button', onclick: () => openPin(person) },
          ornament(at + offset, initial(person.name)),
          el('span', { class: 'ornament-name', text: person.name })));
      }
      tiers.push(tier);
      at += room;
    }

    const tree = el('div', { class: 'tree' },
      el('div', { class: 'tree-star', 'aria-hidden': 'true' }),
      el('div', { class: 'tree-tip', 'aria-hidden': 'true' }),
      tiers,
      el('div', { class: 'tree-trunk', 'aria-hidden': 'true' }));

    const present = el('button', { class: 'present-tile', type: 'button', onclick: openAddName },
      el('span', { class: 'present', 'aria-hidden': 'true' }, el('span', { class: 'present-bow' })),
      el('span', { class: 'present-name', text: 'Add my name' }));

    app.replaceChildren(
      el('section', { class: 'picker' },
        el('h2', { class: 'picker-title', text: "Who's making a list?" }),
        el('p', { class: 'picker-help', text: state.people.length ? "Tap your name and enter your PIN. If your name's not here, add it." : 'Be the first. Add your name to start.' }),
        tree),
      el('div', { class: 'ground' }, present, footer()));
  }

  /** A device that just proved who it is: remember it and open the lists. */
  async function enter(token) {
    setSession(token);
    view = 'mine';
    lastJson = '';
    window.scrollTo(0, 0);
    try { await refresh(true); } catch (err) { toast(err.message, true); render(); }
  }

  function pinField(id, visible) {
    const input = el('input', { id, class: 'pin-input', type: visible ? 'text' : 'password', inputmode: 'numeric', pattern: '[0-9]*', maxlength: '4', autocomplete: 'off', enterkeyhint: 'go' });
    input.addEventListener('input', () => { input.value = input.value.replace(/\D/g, '').slice(0, 4); });
    return input;
  }

  /**
   * Tapping a name. First visit (or after the organizer reset it): choose a PIN,
   * shown as you type so you know what you picked. After that: enter it.
   */
  function openPin(person, creating = !person.hasPin, note = '') {
    const input = pinField('pin', creating);
    const error = el('p', { class: 'form-error', role: 'alert', text: note });
    const submit = el('button', { class: 'btn block', type: 'submit', text: creating ? 'Save my PIN' : 'Open my list' });
    const form = el('form', { class: 'form', novalidate: true },
      el('div', { class: 'field' }, el('label', { for: 'pin', text: creating ? 'Choose a PIN (4 numbers)' : 'Your PIN (4 numbers)' }), input),
      error,
      el('div', { class: 'form-buttons' }, submit,
        el('button', { class: 'btn quiet block', type: 'button', onclick: closeSheet, text: creating ? 'Cancel' : "I'm not " + person.name })),
      creating ? null : el('p', { class: 'sheet-hint', text: 'Forgot it? Ask the organizer to reset it.' }));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const pin = input.value;
      if (!/^\d{4}$/.test(pin)) { error.textContent = 'A PIN is 4 numbers.'; input.focus(); return; }
      submit.disabled = true;
      error.textContent = '';
      try {
        const { token } = await api('/api/login', { method: 'POST', body: { personId: person.id, pin, create: creating } });
        closeSheet();
        await enter(token);
        toast(creating ? `PIN saved. Welcome, ${person.name}` : `Welcome back, ${person.name}`);
      } catch (err) {
        // The page's idea of this name was out of date: switch to the right form.
        if (err.code === 'choose-pin') { openPin(person, true, err.message); return; }
        if (err.code === 'has-pin') { openPin(person, false, err.message); refresh(true).catch(() => {}); return; }
        error.textContent = err.message;
        submit.disabled = false;
        input.value = '';
        input.focus();
      }
    });
    openSheet(`Hi, ${person.name}`, form, creating
      ? "Pick a PIN only you know. It keeps your list and your gift plans private, and you'll need it on any other phone or computer."
      : 'Enter your PIN to open your list.');
    input.focus();
  }

  function openAddName() {
    const input = el('input', { id: 'new-name', type: 'text', maxlength: '40', autocomplete: 'off', autocapitalize: 'words', enterkeyhint: 'next', placeholder: 'Grandma Linda' });
    const pin = pinField('new-pin', true);
    const error = el('p', { class: 'form-error', role: 'alert' });
    const submit = el('button', { class: 'btn block', type: 'submit', text: 'Add my name' });
    const form = el('form', { class: 'form', novalidate: true },
      el('div', { class: 'field' }, el('label', { for: 'new-name', text: 'Your name, the way the family says it' }), input),
      el('div', { class: 'field' }, el('label', { for: 'new-pin', text: 'Choose a PIN (4 numbers)' }), pin),
      error,
      el('div', { class: 'form-buttons' }, submit,
        el('button', { class: 'btn quiet block', type: 'button', onclick: closeSheet, text: 'Cancel' })));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const name = input.value.trim();
      if (!name) { error.textContent = 'Type a name first.'; input.focus(); return; }
      if (!/^\d{4}$/.test(pin.value)) { error.textContent = 'Choose a PIN of 4 numbers.'; pin.focus(); return; }
      submit.disabled = true;
      error.textContent = '';
      try {
        const { person, token } = await api('/api/people', { method: 'POST', body: { name, pin: pin.value } });
        closeSheet();
        await enter(token);
        toast(`Welcome, ${person.name}`);
      } catch (err) {
        error.textContent = err.message;
        submit.disabled = false;
      }
    });
    openSheet('Add your name', form, "Your PIN keeps your list and your gift plans private. You'll need it on any other phone or computer.");
    input.focus();
  }

  // --------------------------------------------------------- main view -----

  function renderMain() {
    document.body.dataset.screen = 'main';
    const index = state.people.findIndex((p) => p.id === me);
    const person = state.people[index];
    tabs.hidden = false;
    for (const tab of tabs.querySelectorAll('.tab')) {
      if (tab.dataset.view === view) tab.setAttribute('aria-current', 'page'); else tab.removeAttribute('aria-current');
      if (tab.dataset.view === 'buying') {
        const count = state.items.filter((item) => item.claim && item.claim.mine).length;
        tab.textContent = count ? `I'm buying (${count})` : "I'm buying";
      }
    }
    const who = el('div', { class: 'who' },
      ornament(index, initial(person.name), 'mini'),
      el('div', { class: 'who-text' }, el('p', { class: 'who-name', text: `Hi, ${person.name}` })),
      el('button', { class: 'link-button', type: 'button', onclick: signOut, text: 'Sign out' }));
    const views = { mine: mineView, everyone: everyoneView, buying: buyingView };
    app.replaceChildren(who, (views[view] || mineView)(person), footer());
  }

  tabs.addEventListener('click', (event) => {
    const tab = event.target.closest('.tab');
    if (!tab || tab.dataset.view === view) return;
    view = tab.dataset.view;
    window.scrollTo(0, 0);
    render();
  });

  function way(icon, label, sub, onclick) {
    return el('button', { class: 'way', type: 'button', onclick },
      el('span', { class: 'way-icon', 'aria-hidden': 'true', text: icon }),
      el('span', null, el('span', { class: 'way-label', text: label }), el('span', { class: 'way-sub', text: sub })));
  }

  function mineView(person) {
    const mine = state.items.filter((item) => item.personId === person.id);
    const list = mine.length
      ? el('ul', { class: 'wishes' }, mine.map((item) => wishCard(item, 'mine')))
      : el('p', { class: 'empty', text: 'Your list is empty. Add your first wish above.' });
    return el('div', null,
      el('h2', { class: 'section-title', text: 'Add a wish' }),
      el('div', { class: 'add-ways' },
        way('🔗', 'Paste a link', 'From Amazon, Target, anywhere', startLink),
        way('📷', 'Add a photo or screenshot', "We'll read it for you", () => photoInput.click()),
        way('✏️', 'Type an idea', 'A few words is plenty', () => openWishForm({ source: 'idea' }))),
      el('h2', { class: 'section-title' }, 'Your list', mine.length ? el('span', { class: 'count', text: plural(mine.length, 'wish', 'wishes') }) : null),
      list);
  }

  function everyoneView(person) {
    // Lists with wishes first, then alphabetical, so shoppers don't scroll past empty ones.
    const hasWishes = (p) => (state.items.some((item) => item.personId === p.id) ? 0 : 1);
    const others = state.people.filter((p) => p.id !== person.id).sort((a, b) => hasWishes(a) - hasWishes(b) || a.name.localeCompare(b.name));
    const sections = others.map((p) => personSection(p, false));
    sections.push(personSection(person, true));
    return el('div', null,
      el('h2', { class: 'section-title', text: "Everyone's lists" }),
      el('p', { class: 'how-claims', text: "Buying something? Tap “Claim this gift” so nobody doubles up. Others only see that it's claimed, not by whom, and the person it's for sees nothing." }),
      others.length ? null : el('p', { class: 'empty', text: 'Nobody else has joined yet. Send them the link.' }),
      sections);
  }

  /*
   * Folding lists away. Tapping a person's gift-tag ribbon hides the wishes under
   * it; tapping again brings them back. This phone remembers which ribbons are
   * folded (per family tree, and separately for each tab), so the lists stay the
   * way you left them when the page refreshes or you come back later.
   */
  const FOLDED_KEY = `wishlist.folded.${TREE_KEY}`;
  const folded = new Set((() => {
    try { const saved = JSON.parse(storage.get(FOLDED_KEY) || '[]'); return Array.isArray(saved) ? saved : []; } catch { return []; }
  })());

  /**
   * A person's section. With wishes, the ribbon is a button that folds them away,
   * and a folded list is never mistaken for an empty one: the ribbon still shows
   * the count and says "Show", and a strip under it says how many are hidden.
   * With no wishes there is nothing to fold, so the ribbon is a plain heading.
   */
  function foldingSection(key, className, name, count, words, body, extra = '') {
    const countText = count ? plural(count, words[0], words[1]) + (extra ? `, ${extra}` : '') : '';
    if (!count) {
      return el('section', { class: className },
        el('h3', { class: 'gift-tag-heading' }, el('span', { class: 'gift-tag' }, el('span', { class: 'gift-tag-name', text: name }))),
        body);
    }
    const bodyId = `fold-${key.replace(/[^a-z0-9-]/gi, '-')}`;
    const wrap = el('div', { class: 'fold-body', id: bodyId }, body);
    const action = el('span', { class: 'gift-tag-action' });
    const tag = el('button', { class: 'gift-tag', type: 'button', 'aria-controls': bodyId },
      el('span', { class: 'gift-tag-label' },
        el('span', { class: 'gift-tag-name', text: name }),
        el('span', { class: 'gift-tag-count', text: countText })),
      action);
    const stub = el('button', { class: 'fold-stub', type: 'button', 'aria-controls': bodyId },
      el('span', { class: 'fold-stub-stack', 'aria-hidden': 'true' }),
      el('span', { text: `${countText} hidden. Tap to show ${count === 1 ? 'it' : 'them'}.` }));

    const show = (open) => {
      wrap.hidden = !open;
      stub.hidden = open;
      tag.setAttribute('aria-expanded', String(open));
      stub.setAttribute('aria-expanded', String(open));
      action.replaceChildren(el('span', { text: open ? 'Hide' : 'Show' }), el('span', { class: 'gift-tag-fold', 'aria-hidden': 'true' }));
    };
    const toggle = () => {
      const open = wrap.hidden;
      show(open);
      if (open) folded.delete(key); else folded.add(key);
      storage.set(FOLDED_KEY, JSON.stringify([...folded]));
    };
    tag.addEventListener('click', toggle);
    stub.addEventListener('click', toggle);
    show(!folded.has(key));
    return el('section', { class: className }, el('h3', { class: 'gift-tag-heading' }, tag), stub, wrap);
  }

  function personSection(person, own) {
    const items = state.items.filter((item) => item.personId === person.id);
    return foldingSection(`everyone:${person.id}`, `person${own ? ' own' : ''}`,
      own ? 'Your list' : `For ${person.name}`, items.length, ['wish', 'wishes'],
      items.length
        ? el('ul', { class: 'wishes' }, items.map((item) => wishCard(item, own ? 'own-preview' : 'shop', person)))
        : el('p', { class: 'empty', text: own ? "You haven't added anything yet." : `${person.name} hasn't added anything yet.` }));
  }

  function thumbFor(item) {
    const href = item.image ? safeHref(new URL(item.image, location.href).href) : null;
    const box = el(href ? 'a' : 'div', { class: 'thumb', href, target: href ? '_blank' : null, rel: href ? 'noopener noreferrer' : null, 'aria-label': href ? 'Open the picture' : null });
    if (href) {
      const img = el('img', { src: item.image, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
      img.addEventListener('error', () => { box.replaceChildren('🎁'); box.removeAttribute('href'); });
      box.append(img);
    } else if (item.findingPicture) {
      box.classList.add('finding');
      box.append(el('span', { class: 'thumb-gift', 'aria-hidden': 'true', text: '🎁' }), el('span', { class: 'thumb-note', text: 'Finding a picture…' }));
    } else {
      box.append('🎁');
    }
    return box;
  }

  function wishCard(item, mode, owner) {
    const href = item.url ? safeHref(item.url) : null;
    const text = el('div', { class: 'wish-text' },
      el('h4', { class: 'wish-title', text: item.title }),
      item.price ? el('p', { class: 'wish-price', text: item.price }) : null,
      item.notes ? el('p', { class: 'wish-notes', text: item.notes }) : null,
      href ? el('a', { class: 'shop-link', href, target: '_blank', rel: 'noopener noreferrer', text: `See it on ${hostOf(href)}` }) : null);
    const card = el('li', { class: 'wish' }, el('div', { class: 'wish-main' }, thumbFor(item), text));

    if (mode === 'mine') {
      card.append(el('div', { class: 'wish-actions' },
        el('button', { class: 'btn quiet small', type: 'button', onclick: () => openWishForm({ source: item.source }, item), text: 'Edit' })));
    } else if (mode === 'shop') {
      // `item.claim` only exists on other people's wishes; the server never sends it for your own.
      if (item.removed) card.append(el('p', { class: 'removed-note', text: `${owner.name} took this off their list.` }));
      if (item.claim) {
        card.classList.add('claimed');
        card.append(item.claim.mine
          ? el('div', { class: 'claim-band mine' }, el('span', { text: "You're buying this" }),
            el('span', { class: 'band-actions' },
              el('button', { class: 'link-button', type: 'button', onclick: () => showView('buying'), text: 'Find prices' }),
              el('button', { class: 'link-button', type: 'button', onclick: (e) => claim(item, false, e.currentTarget), text: 'Undo' })))
          : el('div', { class: 'claim-band' }, el('span', { text: 'Already claimed' })));
      } else if (!item.removed) {
        card.append(el('div', { class: 'wish-actions' },
          el('button', { class: 'btn green block', type: 'button', onclick: (e) => claim(item, true, e.currentTarget), text: 'Claim this gift' })));
      }
    }
    return card;
  }

  function showView(name) {
    view = name;
    window.scrollTo(0, 0);
    render();
  }

  // ------------------------------------------------- gifts I'm buying -----

  /*
   * The buyer's version of the organizer's price search: the same buttons and the
   * same side-by-side results, but only for gifts this person has claimed. The
   * server only sends `claim.mine` and `priceCheck` to the buyer, so the person a
   * gift is for never receives any of this.
   */
  const bestOf = (result) => (!result ? null : result.kind === 'link' ? (result.found ? result : null) : (result.offers || [])[0] || null);

  function buyingView() {
    const mine = state.items.filter((item) => item.claim && item.claim.mine);
    const title = el('h2', { class: 'section-title' }, "Gifts I'm buying", mine.length ? el('span', { class: 'count', text: plural(mine.length, 'gift') }) : null);
    if (!mine.length) {
      return el('div', null, title,
        el('p', { class: 'empty', text: "Nothing here yet. When you claim a gift, it shows up here with buttons to find the best price." }),
        el('p', { class: 'buy-empty-action' }, el('button', { class: 'btn green block', type: 'button', onclick: () => showView('everyone'), text: "See everyone's lists" })));
    }
    const people = state.people.filter((p) => mine.some((item) => item.personId === p.id)).sort((a, b) => a.name.localeCompare(b.name));
    return el('div', null, title,
      budgetCard(mine),
      el('p', { class: 'how-claims', text: "These are the gifts you've claimed. Tap a button to look up current prices. The people they're for can't see any of this." }),
      state.features && state.features.priceSearch ? null : el('p', { class: 'note buy-note', text: "Searching across shops isn't set up yet, so only “Check price” on linked gifts works for now." }),
      people.map((p) => {
        const gifts = mine.filter((item) => item.personId === p.id);
        const sub = gifts.reduce((sum, item) => sum + (giftCost(item).amount || 0), 0);
        return foldingSection(`buying:${p.id}`, 'person', `For ${p.name}`, gifts.length, ['gift', 'gifts'],
          el('ul', { class: 'wishes' }, gifts.map((item) => buyCard(item, p))), sub ? money(sub) : '');
      }));
  }

  /*
   * The budget. Each claimed gift is counted at the lowest price found for it
   * (from "Check price" or "Compare shops"), or else the price on the wish. The
   * budget you set is kept on this device only; nobody else sees it.
   */
  const BUDGET_KEY = () => `wishlist.budget.${TREE_KEY}.${me}`;

  function priceNumber(text) {
    const m = /\d[\d,]*(?:\.\d{1,2})?/.exec(String(text || ''));
    if (!m) return null;
    const n = parseFloat(m[0].replace(/,/g, ''));
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  function money(n) {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n);
  }

  /** What a claimed gift is expected to cost, and where that number came from. */
  function giftCost(item) {
    const best = item.priceCheck && item.priceCheck.best;
    const found = best ? priceNumber(best.priceText) : null;
    if (found) return { amount: found, from: 'found' };
    const listed = priceNumber(item.price);
    return listed ? { amount: listed, from: 'listed' } : { amount: null, from: '' };
  }

  function budgetCard(mine) {
    const costs = mine.map((item) => ({ item, ...giftCost(item) }));
    const total = costs.reduce((sum, c) => sum + (c.amount || 0), 0);
    const priced = costs.filter((c) => c.amount);
    const unpriced = costs.filter((c) => !c.amount);
    const usedFound = priced.some((c) => c.from === 'found');
    let saved = '';
    try { saved = localStorage.getItem(BUDGET_KEY()) || ''; } catch { /* private mode */ }

    const input = el('input', { id: 'budget', type: 'text', inputmode: 'decimal', maxlength: '9', autocomplete: 'off', placeholder: 'Set one', value: saved ? money(Number(saved)).replace('.00', '') : '' });
    const status = el('p', { class: 'budget-status' });
    const bar = el('div', { class: 'budget-bar', 'aria-hidden': 'true' }, el('span'));

    function update() {
      const budget = priceNumber(input.value);
      bar.hidden = !budget;
      if (!budget) { status.textContent = 'Set a budget to see how much is left.'; status.className = 'budget-status'; return; }
      const left = budget - total;
      status.textContent = left >= 0 ? `${money(left)} left of ${money(budget)}` : `${money(-left)} over your ${money(budget)} budget`;
      status.className = `budget-status ${left >= 0 ? 'under' : 'over'}`;
      bar.firstChild.style.width = `${Math.min(100, (total / budget) * 100)}%`;
      bar.classList.toggle('over', left < 0);
    }
    input.addEventListener('input', update);
    input.addEventListener('change', () => {
      const budget = priceNumber(input.value);
      try { if (budget) localStorage.setItem(BUDGET_KEY(), String(budget)); else localStorage.removeItem(BUDGET_KEY()); } catch { /* private mode */ }
      if (budget) input.value = money(budget).replace('.00', '');
    });
    update();

    return el('section', { class: 'budget-card', 'aria-label': 'Your gift budget' },
      el('div', { class: 'budget-top' },
        el('div', null,
          el('p', { class: 'budget-label', text: 'Expected total' }),
          el('p', { class: 'budget-total', text: money(total) })),
        el('div', { class: 'budget-field' },
          el('label', { for: 'budget', text: 'My budget' }), input)),
      bar, status,
      el('p', { class: 'budget-note', text:
        `${plural(priced.length, 'gift')} counted` +
        (usedFound ? ', at the lowest price found where you searched' : ', at their listed prices') + '.' +
        (unpriced.length ? ` No price yet for ${unpriced.map((c) => c.item.title.length > 32 ? `${c.item.title.slice(0, 30)}…` : c.item.title).join(', ')}. Try “Find best price” on ${unpriced.length === 1 ? 'it' : 'them'}.` : '') }));
  }

  function buyCard(item, owner) {
    const href = item.url ? safeHref(item.url) : null;
    const saved = item.priceCheck || null;
    const live = checks.get(item.id) || null;
    const check = live || (saved ? { status: 'done', result: saved.result, open: false } : null);
    const running = Boolean(check && check.status === 'running');
    const canSearch = Boolean(state.features && state.features.priceSearch);

    const text = el('div', { class: 'wish-text' },
      el('h4', { class: 'wish-title', text: item.title }),
      item.price ? el('p', { class: 'wish-price', text: item.price }) : null,
      item.notes ? el('p', { class: 'wish-notes', text: item.notes }) : null,
      href ? el('a', { class: 'shop-link', href, target: '_blank', rel: 'noopener noreferrer', text: `See it on ${hostOf(href)}` }) : null);
    const card = el('li', { class: 'wish buying' }, el('div', { class: 'wish-main' }, thumbFor(item), text));
    if (item.removed) card.append(el('p', { class: 'removed-note', text: `${owner.name} took this off their list.` }));

    const actions = el('div', { class: 'wish-actions' });
    if (href) actions.append(el('button', { class: 'btn small', type: 'button', disabled: running, onclick: () => buyerCheck(item, 'link'), text: 'Check price' }));
    actions.append(el('button', { class: `btn small${href ? ' green' : ''}`, type: 'button', disabled: running || !canSearch, onclick: () => buyerCheck(item, 'compare'), text: href ? 'Compare shops' : 'Find best price' }));
    card.append(actions);

    if (check) {
      const toggle = (open) => { checks.set(item.id, { ...check, open }); render(); };
      if (check.status !== 'done' || check.open) {
        card.append(el('div', { class: 'wish-results' }, resultsPanel(item, check),
          check.status === 'done' ? el('button', { class: 'link-button', type: 'button', onclick: () => toggle(false), text: 'Hide prices' }) : null));
      } else {
        const best = bestOf(check.result);
        card.append(el('div', { class: 'best-line' },
          best ? el('span', null, el('strong', { text: best.priceText }), ` at ${best.retailer}`) : el('span', { text: 'No price found last time' }),
          el('button', { class: 'link-button', type: 'button', onclick: () => toggle(true), text: 'Show prices' })));
      }
    }
    card.append(el('div', { class: 'buy-foot' },
      el('button', { class: 'link-button', type: 'button', onclick: (e) => claim(item, false, e.currentTarget), text: "I'm not buying this after all" })));
    return card;
  }

  async function buyerCheck(item, mode) {
    const check = { status: 'running', mode: mode === 'link' && item.url ? 'link' : 'compare', open: true };
    checks.set(item.id, check);
    render();
    try {
      const started = await api(`/api/items/${item.id}/price-check`, { method: 'POST', body: { mode } });
      if (started.result) {
        check.result = started.result; // looked up recently: the saved answer comes straight back
      } else {
        const begun = Date.now();
        for (;;) {
          await new Promise((resolve) => setTimeout(resolve, 2500));
          const job = await api(`/api/jobs/${started.jobId}`);
          if (job.status === 'done') { check.result = job.result; break; }
          if (job.status === 'error') throw new Error(job.error);
          if (Date.now() - begun > 4 * 60 * 1000) throw new Error('The search is taking too long. Try again.');
        }
      }
      check.status = 'done';
    } catch (err) {
      check.status = 'error';
      check.error = err.message;
    }
    if (isAdminRoute()) return;
    render();
    refresh(true).catch(() => {});
  }

  async function claim(item, on, button) {
    button.disabled = true;
    try {
      await api(`/api/items/${item.id}/claim`, { method: on ? 'POST' : 'DELETE' });
      toast(on ? 'Claimed. Find prices under “I’m buying”.' : 'Claim undone');
    } catch (err) {
      toast(err.message, true);
    }
    if (!on) checks.delete(item.id);
    refresh(true).catch(() => {});
  }

  // -------------------------------------------------------------- sheet -----

  let flow = 0; // bumps whenever the sheet changes hands, so slow lookups can't pop up late

  function openSheet(title, body, hint) {
    sheet.replaceChildren(el('div', { class: 'sheet-inner' },
      el('div', { class: 'sheet-head' },
        el('h2', { class: 'sheet-title', id: 'sheet-title', text: title }),
        el('button', { class: 'sheet-close', type: 'button', 'aria-label': 'Close', onclick: closeSheet, text: '✕' })),
      hint ? el('p', { class: 'sheet-hint', text: hint }) : null,
      body));
    if (!sheet.open) sheet.showModal();
    sheet.scrollTop = 0;
  }

  function closeSheet() {
    flow += 1;
    if (sheet.open) sheet.close();
    sheet.replaceChildren();
  }
  sheet.addEventListener('close', () => { flow += 1; });

  function working(title, message, sub, previewSrc) {
    openSheet(title, el('div', null,
      previewSrc ? el('div', { class: 'preview-photo' }, el('img', { src: previewSrc, alt: 'Your photo' })) : null,
      el('div', { class: 'working', role: 'status' },
        el('p', { class: 'working-text', text: message }),
        sub ? el('p', { class: 'working-sub', text: sub }) : null,
        el('div', { class: 'cane-progress', 'aria-hidden': 'true' }))));
  }

  // ------------------------------------------------------- add: a link -----

  function startLink() {
    const input = el('input', { id: 'link-input', type: 'url', inputmode: 'url', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', enterkeyhint: 'go', placeholder: 'https://' });
    const error = el('p', { class: 'form-error', role: 'alert' });
    const canPaste = Boolean(navigator.clipboard && navigator.clipboard.readText);
    const pasteButton = canPaste ? el('button', { class: 'btn green small', type: 'button', text: 'Paste', onclick: async () => {
      try { const text = await navigator.clipboard.readText(); if (text) input.value = text.trim(); } catch { input.focus(); }
    } }) : null;
    const form = el('form', { class: 'form', novalidate: true },
      el('div', { class: 'field' },
        el('label', { for: 'link-input', text: 'Paste the link here' }),
        el('div', { class: 'field-row' }, input, pasteButton)),
      error,
      el('div', { class: 'form-buttons' },
        el('button', { class: 'btn block', type: 'submit', text: 'Look it up' }),
        el('button', { class: 'btn quiet block', type: 'button', onclick: closeSheet, text: 'Cancel' })));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const url = input.value.trim();
      if (!url) { error.textContent = 'Paste a link first.'; input.focus(); return; }
      lookUpLink(url);
    });
    openSheet('Paste a link', form, 'In the store app or website, tap Share, then Copy. Then paste it here.');
    input.focus();
  }

  async function lookUpLink(url) {
    working('Paste a link', 'Looking it up…', 'This takes a few seconds.');
    const mine = flow;
    let found;
    try {
      found = await api('/api/preview-link', { method: 'POST', body: { url } });
    } catch (err) {
      if (mine !== flow) return;
      if (err.status === 400) { startLink(); $('#link-input').value = url; $('.form-error', sheet).textContent = err.message; return; }
      found = { url, title: '', image: '', price: '', site: hostOf(url), complete: false };
    }
    if (mine !== flow) return;
    const site = found.site || hostOf(found.url) || 'That site';
    openWishForm({
      source: 'link',
      title: found.title,
      price: found.price,
      url: found.url,
      imageUrl: found.image,
      hint: found.complete
        ? `Here's what we found on ${site}. Fix anything that's off.`
        : found.title
          ? `${site} wouldn't share the details, so this name is our best guess. Fix it if it's off.`
          : `${site} wouldn't share the details. Type what it is and the link stays attached.`,
    });
  }

  // ------------------------------------------------------ add: a photo -----

  /** Shrinks a phone photo before upload: faster on cell data, and plenty for reading. */
  function shrinkPhoto(file, maxSide = 1568) {
    return new Promise((resolve, reject) => {
      const objectUrl = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        URL.revokeObjectURL(objectUrl);
        resolve(canvas.toDataURL('image/jpeg', 0.84));
      };
      img.onerror = () => { URL.revokeObjectURL(objectUrl); reject(new Error("That file isn't a picture we can open. Try a screenshot instead.")); };
      img.src = objectUrl;
    });
  }

  photoInput.addEventListener('change', async () => {
    const file = photoInput.files && photoInput.files[0];
    photoInput.value = '';
    if (!file) return;
    let image;
    try {
      image = await shrinkPhoto(file);
    } catch (err) {
      toast(err.message, true);
      return;
    }
    working('Add a photo', 'Reading your photo…', 'Looking for the name and price.', image);
    const mine = flow;
    let read = { title: '', price: '', url: '', notes: '', read: false };
    try {
      read = await api('/api/read-photo', { method: 'POST', body: { image } });
    } catch (err) {
      if (mine !== flow) return;
      if (err.status === 413 || err.status === 400) { closeSheet(); toast(err.message, true); return; }
    }
    if (mine !== flow) return;
    openWishForm({
      source: 'photo',
      image,
      title: read.title,
      price: read.price,
      url: read.url,
      notes: read.notes,
      hint: read.read
        ? (read.confident === false ? "We're not sure about this one. Check the name before saving." : "Here's what we read from your photo. Fix anything that's off.")
        : "We couldn't read this one. Type what it is and your photo stays attached.",
    });
  });

  // ------------------------------------------- confirm / edit one wish -----

  function tidyPrice(text) {
    const value = text.trim();
    return /^\d+([.,]\d{1,2})?$/.test(value) ? `$${value.replace(',', '.')}` : value;
  }

  function openWishForm(draft, existing) {
    const editing = Boolean(existing);
    const source = draft.source || 'idea';
    const start = existing || draft;
    const title = el('textarea', { id: 'wish-title', rows: '2', maxlength: '140', enterkeyhint: 'next', placeholder: 'Cozy slippers', value: start.title || '' });
    const price = el('input', { id: 'wish-price', type: 'text', inputmode: 'decimal', maxlength: '40', autocomplete: 'off', placeholder: '$25', value: start.price || '' });
    const link = el('input', { id: 'wish-link', type: 'url', inputmode: 'url', maxlength: '2000', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', placeholder: 'https://', value: start.url || '' });
    const notes = el('textarea', { id: 'wish-notes', rows: '3', maxlength: '500', placeholder: 'Size, color, anything helpful', value: start.notes || '' });
    const error = el('p', { class: 'form-error', role: 'alert' });
    const save = el('button', { class: 'btn block', type: 'submit', text: editing ? 'Save changes' : 'Save to my list' });
    const optional = () => el('span', { class: 'optional', text: ' (optional)' });

    /*
     * The picture. Whatever is shown can be swapped for your own photo or removed.
     * A wish saved without one gets a picture found for it automatically.
     */
    let picture = editing ? existing.image : draft.image || draft.imageUrl || '';
    let ownPhoto = null;     // a photo picked here, as a data URL
    let dropPicture = false; // "Remove picture"
    let askToFind = false;   // "Find one for me" on an existing wish
    const pictureInput = el('input', { type: 'file', accept: 'image/*', hidden: true });
    const pictureBox = el('div', { class: 'picture-field' });

    function drawPicture() {
      const showing = ownPhoto || (dropPicture ? '' : picture);
      const parts = [];
      if (showing) {
        const img = el('img', { src: showing, alt: 'Picture for this wish', referrerpolicy: 'no-referrer' });
        img.addEventListener('error', () => { picture = ''; drawPicture(); });
        parts.push(el('div', { class: 'preview-photo' }, img));
      } else if (askToFind || (!editing && !existing)) {
        parts.push(el('p', { class: 'picture-note', text: askToFind ? "We'll look for a picture when you save." : "No picture yet. We'll find one when you save, or add your own." }));
      } else {
        parts.push(el('p', { class: 'picture-note', text: 'This wish has no picture yet.' }));
      }
      const buttons = el('div', { class: 'picture-buttons' },
        el('button', { class: 'btn quiet small', type: 'button', onclick: () => pictureInput.click(), text: showing ? 'Change picture' : 'Add a picture' }));
      if (showing) {
        buttons.append(el('button', { class: 'btn quiet small', type: 'button', text: 'Remove picture', onclick: () => {
          ownPhoto = null; dropPicture = true; askToFind = false; drawPicture();
        } }));
      } else if (editing && !askToFind && state.features && state.features.photoReading) {
        buttons.append(el('button', { class: 'btn quiet small', type: 'button', text: 'Find one for me', onclick: () => { askToFind = true; drawPicture(); } }));
      }
      pictureBox.replaceChildren(...parts, buttons, pictureInput);
    }
    pictureInput.addEventListener('change', async () => {
      const file = pictureInput.files && pictureInput.files[0];
      pictureInput.value = '';
      if (!file) return;
      try {
        ownPhoto = await shrinkPhoto(file);
        dropPicture = false;
        askToFind = false;
        drawPicture();
      } catch (err) { error.textContent = err.message; }
    });

    let removeButton = null;
    if (editing) {
      let armed = false;
      removeButton = el('button', { class: 'btn quiet block', type: 'button', text: 'Remove from my list', onclick: async () => {
        if (!armed) { armed = true; removeButton.textContent = 'Tap again to remove'; return; }
        removeButton.disabled = true;
        try {
          await api(`/api/items/${existing.id}`, { method: 'DELETE' });
          closeSheet();
          toast('Removed from your list');
          refresh(true).catch(() => {});
        } catch (err) { error.textContent = err.message; removeButton.disabled = false; }
      } });
    }

    const form = el('form', { class: 'form', novalidate: true },
      el('div', { class: 'field' }, el('label', { for: 'wish-title', text: 'What is it?' }), title),
      el('div', { class: 'field' }, el('span', { class: 'field-label', text: 'Picture' }), pictureBox),
      el('div', { class: 'field' }, el('label', { for: 'wish-price' }, 'Price', optional()), price),
      el('div', { class: 'field' }, el('label', { for: 'wish-link' }, 'Link', optional()), link),
      el('div', { class: 'field' }, el('label', { for: 'wish-notes' }, 'Notes', optional()), notes),
      error,
      el('div', { class: 'form-buttons' }, save,
        el('button', { class: 'btn quiet block', type: 'button', onclick: closeSheet, text: 'Cancel' }),
        removeButton));

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const fields = { title: title.value.trim(), price: tidyPrice(price.value), url: link.value.trim(), notes: notes.value.trim() };
      if (!fields.title) { error.textContent = 'Give this wish a name so everyone knows what it is.'; title.focus(); return; }
      save.disabled = true;
      error.textContent = '';
      try {
        if (editing) {
          const body = { ...fields };
          if (ownPhoto) body.image = ownPhoto;
          else if (dropPicture && existing.image) body.removeImage = true;
          if (askToFind) body.findPicture = true;
          await api(`/api/items/${existing.id}`, { method: 'PATCH', body });
        } else {
          const keep = !dropPicture;
          await api('/api/items', { method: 'POST', body: { source, ...fields,
            image: ownPhoto || (keep && draft.image) || undefined,
            imageUrl: ownPhoto || !keep ? undefined : draft.imageUrl || undefined } });
        }
        closeSheet();
        toast(editing ? 'Changes saved' : 'Saved to your list');
        view = 'mine';
        refresh(true).catch(() => {});
      } catch (err) {
        error.textContent = err.message;
        save.disabled = false;
      }
    });

    const heading = editing ? 'Edit this wish' : source === 'idea' ? 'Type an idea' : 'Does this look right?';
    drawPicture();
    openSheet(heading, form, editing ? null : draft.hint);
    if (!editing && !title.value) title.focus();
  }

  // -------------------------------------------------------------- admin -----

  let adminData = null;
  const checks = new Map(); // itemId -> { status, mode, result, error, open }

  function setAdminToken(token) {
    adminToken = token;
    session.set(ADMIN_KEY, token);
  }

  function leaveAdmin() {
    history.replaceState(null, '', location.pathname + location.search);
    adminData = null;
    render();
    if (!loaded) refresh(true).catch(() => {});
  }

  function renderAdminLogin(message) {
    const input = el('input', { id: 'passcode', type: 'password', autocomplete: 'off', enterkeyhint: 'go' });
    const error = el('p', { class: 'form-error', role: 'alert', text: message || '' });
    const submit = el('button', { class: 'btn block', type: 'submit', text: 'Open organizer view' });
    const form = el('form', { class: 'form', novalidate: true },
      el('div', { class: 'field' }, el('label', { for: 'passcode', text: 'Organizer passcode' }), input),
      error,
      el('div', { class: 'form-buttons' }, submit,
        el('button', { class: 'btn quiet block', type: 'button', onclick: leaveAdmin, text: 'Back to the wishlist' })));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      submit.disabled = true;
      try {
        const { token } = await api('/api/admin/login', { method: 'POST', body: { passcode: input.value } });
        setAdminToken(token);
        renderAdmin();
      } catch (err) {
        error.textContent = err.message;
        submit.disabled = false;
        input.select();
      }
    });
    app.replaceChildren(el('section', { class: 'admin-login' }, el('h2', { text: 'Organizer view' }), form));
    input.focus();
  }

  async function renderAdmin() {
    document.body.dataset.screen = 'admin';
    tabs.hidden = true;
    if (!adminToken) return renderAdminLogin();
    try {
      adminData = await api('/api/admin/items', { admin: true });
    } catch (err) {
      if (err.status === 401) { setAdminToken(null); return renderAdminLogin(); }
      if (!adminData) { app.replaceChildren(el('p', { class: 'empty', text: err.message })); return; }
      toast(err.message, true);
    }
    if (!isAdminRoute()) return;
    drawAdmin();
  }

  function drawAdmin() {
    const { rows, people, priceSearch, pictureSearch } = adminData;
    const noPicture = rows.filter((r) => !r.image && !r.removed && !r.findingPicture).length;
    const claimed = rows.filter((r) => r.claimed).length;
    const meName = me && (people.find((p) => p.id === me) || {}).name;

    const bar = el('div', { class: 'admin-bar' },
      el('h2', { class: 'section-title', text: 'Organizer view' }),
      el('span', { class: 'spacer' }),
      el('button', { class: 'btn small', type: 'button', onclick: downloadCsv, text: 'Download CSV' }),
      noPicture && pictureSearch ? el('button', { class: 'btn small green', type: 'button', text: `Find missing pictures (${noPicture})`, onclick: async (event) => {
        event.currentTarget.disabled = true;
        try {
          const { queued } = await api('/api/admin/find-pictures', { method: 'POST', admin: true });
          toast(`Looking for ${plural(queued, 'picture')}. They'll appear as they're found.`);
          setTimeout(renderAdmin, 6000);
        } catch (err) { toast(err.message, true); }
        renderAdmin();
      } }) : null,
      el('button', { class: 'btn small green', type: 'button', onclick: renderAdmin, text: 'Refresh' }),
      el('button', { class: 'btn small green', type: 'button', onclick: leaveAdmin, text: 'Back to the wishlist' }),
      el('button', { class: 'btn small green', type: 'button', onclick: () => { setAdminToken(null); leaveAdmin(); }, text: 'Lock' }));

    const summary = el('p', { class: 'admin-summary note' },
      `${plural(rows.length, 'wish', 'wishes')} from ${plural(people.length, 'person', 'people')}, ${claimed} claimed.`,
      meName ? ` Claims on your own list (${meName}) are hidden here too.` : '',
      priceSearch ? '' : ' Price search across shops is off until ANTHROPIC_API_KEY is set on the server.');

    const head = el('tr', null, ['Person', 'Item', 'Listed price', 'Link', 'Notes', 'Claimed', 'Added', 'Latest price found', 'Price search'].map((h) => el('th', { scope: 'col', text: h })));
    const body = el('tbody');
    const sorted = rows.slice().sort((a, b) => a.person.localeCompare(b.person) || a.createdAt.localeCompare(b.createdAt));
    for (const row of sorted) {
      body.append(adminRow(row, priceSearch));
      const check = checks.get(row.id);
      if (check && check.open) body.append(el('tr', { class: 'results' }, el('td', { colspan: '9' }, resultsPanel(row, check))));
    }
    const table = rows.length
      ? el('div', { class: 'panel table-scroll' }, el('table', { class: 'items' }, el('thead', null, head), body))
      : el('p', { class: 'empty', text: 'No wishes yet. They show up here as the family adds them.' });

    app.replaceChildren(bar, summary, table, peoplePanel(people, rows));
  }

  function adminRow(row, priceSearch) {
    const href = row.url ? safeHref(row.url) : null;
    const check = checks.get(row.id);
    const running = check && check.status === 'running';
    const last = row.lastCheck;

    const actions = el('div', { class: 'row-actions' });
    if (href) actions.append(el('button', { class: 'btn', type: 'button', disabled: running, onclick: () => runCheck(row, 'link'), text: 'Check price' }));
    actions.append(el('button', { class: `btn${href ? ' green' : ''}`, type: 'button', disabled: running || !priceSearch, onclick: () => runCheck(row, 'compare'), text: href ? 'Compare shops' : 'Find best price' }));
    actions.append(el('button', { class: 'btn quiet', type: 'button', onclick: () => deleteItem(row), text: 'Delete' }));

    let latest = el('span', { class: 'muted', text: 'Not checked' });
    if (running) latest = el('span', { class: 'muted', text: check.mode === 'compare' ? 'Searching shops…' : 'Checking the page…' });
    else if (last || check) {
      const best = last && last.best;
      latest = el('div', null,
        best ? el('div', null, el('strong', { text: best.priceText }), ` at ${best.retailer}`) : el('span', { class: 'muted', text: check && check.status === 'error' ? 'Check failed' : 'No price found' }),
        last ? el('div', { class: 'muted', text: `Checked ${shortDate(last.at)}` }) : null,
        el('button', { class: 'link-button', type: 'button', text: check && check.open ? 'Hide results' : 'Show results', onclick: () => {
          const current = checks.get(row.id) || { status: 'done', result: last.result };
          current.open = !current.open;
          checks.set(row.id, current);
          drawAdmin();
        } }));
    }

    const image = row.image ? el('img', { class: 'mini-thumb', src: row.image, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' }) : null;
    if (image) image.addEventListener('error', () => image.remove());

    let claimCell;
    if (row.claimHidden) claimCell = el('span', { class: 'badge plain', text: 'Hidden: your list' });
    else if (row.claimed) claimCell = el('div', null, el('span', { class: 'badge', text: 'Claimed' }), el('div', { class: 'muted', text: shortDate(row.claimedAt) }));
    else claimCell = el('span', { class: 'muted', text: 'Not yet' });

    return el('tr', null,
      el('td', null, el('strong', { text: row.person })),
      el('td', { class: 'wrap' }, el('div', { class: 'item-cell' }, image, el('div', null, row.title, row.removed ? el('div', null, el('span', { class: 'badge red', text: 'Removed by owner' })) : null))),
      el('td', null, row.price || el('span', { class: 'muted', text: 'None' })),
      el('td', null, href ? el('a', { href, target: '_blank', rel: 'noopener noreferrer', text: hostOf(href) }) : el('span', { class: 'muted', text: 'None' })),
      el('td', { class: 'wrap' }, row.notes || ''),
      el('td', null, claimCell),
      el('td', null, shortDate(row.createdAt)),
      el('td', null, latest),
      el('td', null, actions));
  }

  function offerCard(offer, label, best) {
    const href = safeHref(offer.url);
    return el('div', { class: `offer${best ? ' best' : ''}` },
      label ? el('span', { class: `badge${best ? '' : ' plain'}`, text: label }) : null,
      el('div', { class: 'offer-shop', text: offer.retailer }),
      el('div', { class: 'offer-price', text: offer.priceText }),
      el('div', { class: 'offer-title', text: offer.title }),
      offer.note ? el('div', { class: 'offer-note', text: offer.note }) : null,
      offer.link === 'unconfirmed' ? el('div', { class: 'offer-note', text: "Link not confirmed by the search. Double-check it." }) : null,
      href ? el('a', { href, target: '_blank', rel: 'noopener noreferrer', text: `Open at ${hostOf(href)}` }) : null);
  }

  function resultsPanel(row, check) {
    if (check.status === 'running') {
      return el('div', { role: 'status' },
        el('p', { class: 'results-title', text: check.mode === 'compare' ? `Searching shops for “${row.title}”…` : `Checking the price for “${row.title}”…` }),
        el('p', { class: 'results-foot', text: check.mode === 'compare' ? 'This usually takes 30 to 90 seconds. You can keep working.' : 'This takes a few seconds.' }));
    }
    if (check.status === 'error') return el('p', { class: 'form-error', text: check.error });
    const result = check.result;
    if (!result) return el('p', { class: 'muted', text: 'No results yet.' });
    const tiers = { budget: 'Costs less', similar: 'Similar', splurge: 'Nicer' };
    const foot = el('p', { class: 'results-foot', text: `Found ${new Date(result.at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}. Shops change prices often, so confirm on the site before you buy.` });

    if (result.kind === 'link') {
      if (!result.found) return el('div', null, el('p', { class: 'results-title', text: 'No price found on that page' }), el('p', { class: 'results-summary', text: result.note || '' }), el('p', { class: 'results-foot', text: 'Try “Compare shops” to search other stores.' }));
      return el('div', null,
        el('p', { class: 'results-title', text: result.method === 'page' ? 'Current price on the linked page' : 'Current price, found by web search' }),
        el('div', { class: 'offers' }, offerCard(result, row.price ? `Listed as ${row.price}` : '', true)),
        foot);
    }
    const parts = [];
    if (result.summary) parts.push(el('p', { class: 'results-summary', text: result.summary }));
    parts.push(el('p', { class: 'results-title', text: 'Best prices' }));
    parts.push(result.offers.length
      ? el('div', { class: 'offers' }, result.offers.map((o, i) => offerCard(o, i === 0 ? 'Lowest' : '', i === 0)))
      : el('p', { class: 'muted', text: "The search didn't find this exact item at a known shop." }));
    if (result.alternatives.length) {
      parts.push(el('p', { class: 'results-title', text: 'Similar ideas at other prices' }));
      parts.push(el('div', { class: 'offers' }, result.alternatives.map((o) => offerCard(o, tiers[o.tier] || 'Similar', false))));
    }
    parts.push(foot);
    return el('div', null, parts);
  }

  async function runCheck(row, mode) {
    const check = { status: 'running', mode: mode === 'link' && row.url ? 'link' : 'compare', open: true };
    checks.set(row.id, check);
    drawAdmin();
    try {
      const { jobId } = await api(`/api/admin/items/${row.id}/price-check`, { method: 'POST', admin: true, body: { mode } });
      const started = Date.now();
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 2500));
        const job = await api(`/api/admin/jobs/${jobId}`, { admin: true });
        if (job.status === 'done') { check.status = 'done'; check.result = job.result; break; }
        if (job.status === 'error') throw new Error(job.error);
        if (Date.now() - started > 4 * 60 * 1000) throw new Error('The search is taking too long. Try again.');
      }
    } catch (err) {
      check.status = 'error';
      check.error = err.message;
      if (err.status === 401) { setAdminToken(null); return renderAdmin(); }
    }
    if (isAdminRoute()) renderAdmin();
  }

  async function deleteItem(row) {
    if (!window.confirm(`Delete “${row.title}” from ${possessive(row.person)} list for everyone?`)) return;
    try {
      await api(`/api/admin/items/${row.id}`, { method: 'DELETE', admin: true });
      checks.delete(row.id);
      lastJson = '';
      renderAdmin();
    } catch (err) { toast(err.message, true); }
  }

  function peoplePanel(people, rows) {
    const input = el('input', { id: 'admin-name', type: 'text', maxlength: '40', autocomplete: 'off', placeholder: 'Add a name' });
    const form = el('form', { class: 'field field-row', novalidate: true }, input, el('button', { class: 'btn small', type: 'submit', text: 'Add' }));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!input.value.trim()) return;
      try { await api('/api/admin/people', { method: 'POST', admin: true, body: { name: input.value } }); lastJson = ''; renderAdmin(); } catch (err) { toast(err.message, true); }
    });

    const list = people.slice().sort((a, b) => a.name.localeCompare(b.name)).map((person) => {
      const count = rows.filter((r) => r.personId === person.id).length;
      const reset = el('button', { class: 'btn small quiet', type: 'button', disabled: !person.hasPin, text: 'Reset PIN', onclick: async () => {
        if (!window.confirm(`Reset the PIN for ${person.name}? They'll be signed out on every device and choose a new PIN the next time they tap their name.`)) return;
        try {
          await api(`/api/admin/people/${person.id}/reset-pin`, { method: 'POST', admin: true });
          toast(`PIN reset. ${person.name} chooses a new one next time.`);
          lastJson = '';
          renderAdmin();
        } catch (err) { toast(err.message, true); }
      } });
      const remove = el('button', { class: 'btn small quiet', type: 'button', text: 'Remove', onclick: async () => {
        if (!window.confirm(`Remove ${person.name}, their ${plural(count, 'wish', 'wishes')}, and any claims they made?`)) return;
        try {
          await api(`/api/admin/people/${person.id}`, { method: 'DELETE', admin: true });
          lastJson = '';
          renderAdmin();
        } catch (err) { toast(err.message, true); }
      } });
      return el('li', { class: 'person-row' },
        el('div', { class: 'person-row-text' },
          el('strong', { text: person.name }),
          el('span', { class: 'muted', text: `${plural(count, 'wish', 'wishes')}, ${person.hasPin ? 'PIN set' : 'no PIN yet'}` })),
        el('div', { class: 'person-row-actions' }, reset, remove));
    });

    return el('section', { class: 'panel people-admin' },
      el('h3', { text: 'Names and PINs' }),
      el('p', { class: 'muted people-help', text: "Each person chooses their own PIN the first time they tap their name. If someone forgets theirs, reset it here. You never see anyone's PIN." }),
      list.length ? el('ul', { class: 'people-list' }, list) : el('p', { class: 'muted', text: 'No names yet.' }),
      el('div', { class: 'form' }, form));
  }

  async function downloadCsv() {
    try {
      const res = await fetch(treeApi('/api/admin/export.csv'), { headers: { Authorization: `Bearer ${adminToken}`, ...(sessionToken ? { 'X-Wishlist-Session': sessionToken } : {}) } });
      if (res.status === 401) { setAdminToken(null); return renderAdmin(); }
      if (!res.ok) throw new Error("The CSV couldn't be made. Try again.");
      const blob = await res.blob();
      const link = el('a', { href: URL.createObjectURL(blob), download: `${TREE_KEY}-christmas-wishlist-${new Date().toISOString().slice(0, 10)}.csv` });
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 10000);
    } catch (err) { toast(err.message, true); }
  }

  // --------------------------------------------------------------- host -----

  /*
   * The host page (/host): the one place trees are created, capped and deleted.
   * It shows how many people and wishes each tree has and how much of its monthly
   * Claude allowance it has used, but never what anyone wished for.
   */
  let hostData = null;

  function setHostToken(token) {
    hostToken = token;
    session.set('wishlist.host', token);
  }

  function renderHostLogin() {
    const input = el('input', { id: 'host-passcode', type: 'password', autocomplete: 'off', enterkeyhint: 'go' });
    const error = el('p', { class: 'form-error', role: 'alert' });
    const submit = el('button', { class: 'btn block', type: 'submit', text: 'Open host page' });
    const form = el('form', { class: 'form', novalidate: true },
      el('div', { class: 'field' }, el('label', { for: 'host-passcode', text: 'Host passcode' }), input),
      error,
      el('div', { class: 'form-buttons' }, submit));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      submit.disabled = true;
      try {
        const { token } = await api('/api/host/login', { method: 'POST', body: { passcode: input.value } });
        setHostToken(token);
        renderHost();
      } catch (err) {
        error.textContent = err.message;
        submit.disabled = false;
        input.select();
      }
    });
    app.replaceChildren(el('section', { class: 'admin-login' }, el('h2', { text: 'Host page' }), form));
    input.focus();
  }

  async function renderHost() {
    document.body.dataset.screen = 'admin';
    tabs.hidden = true;
    document.title = 'Wishlist host';
    if (!hostToken) return renderHostLogin();
    try {
      hostData = await api('/api/host/trees', { host: true });
    } catch (err) {
      if (err.status === 401) { setHostToken(null); return renderHostLogin(); }
      if (!hostData) { app.replaceChildren(el('p', { class: 'empty', text: err.message })); return; }
      toast(err.message, true);
    }
    drawHost();
  }

  const linkFor = (tree) => `${location.origin}/${tree.name}`;
  const capText = (used, cap) => (cap == null ? `${used} used, no cap` : `${used} of ${cap}`);

  function limitField(id, label, value) {
    return el('div', { class: 'field' },
      el('label', { for: id }, label, el('span', { class: 'optional', text: ' (blank = no cap)' })),
      el('input', { id, type: 'text', inputmode: 'numeric', maxlength: '6', autocomplete: 'off', value: value == null ? '' : String(value) }));
  }

  function drawHost() {
    const { trees, defaults, claude } = hostData;

    const bar = el('div', { class: 'admin-bar' },
      el('h2', { class: 'section-title', text: 'Family trees' }),
      el('span', { class: 'spacer' }),
      el('button', { class: 'btn small green', type: 'button', onclick: renderHost, text: 'Refresh' }),
      el('button', { class: 'btn small green', type: 'button', onclick: () => { setHostToken(null); renderHost(); }, text: 'Lock' }));

    const summary = el('p', { class: 'admin-summary note' },
      `${plural(trees.length, 'tree')}. Each family has its own link, names, PINs and organizer passcode, and can't see any other tree. `,
      claude
        ? "Photo reading and price searches are billed to your Anthropic account, so each tree has a monthly allowance."
        : 'Photo reading and price search are off until ANTHROPIC_API_KEY is set on the server.');

    const head = el('tr', null, ['Family', 'Link', 'People', 'Wishes', 'Photo and link lookups this month', 'Price searches this month', 'Created', ''].map((h) => el('th', { scope: 'col', text: h })));
    const body = el('tbody');
    for (const tree of trees) {
      const link = linkFor(tree);
      const usedUp = (kind) => tree.limits[kind] != null && tree.usage[kind] >= tree.limits[kind];
      const usageCell = (kind) => el('td', null, capText(tree.usage[kind], tree.limits[kind]), usedUp(kind) ? el('div', null, el('span', { class: 'badge red', text: 'Used up' })) : null);
      const copy = el('button', { class: 'link-button', type: 'button', text: 'Copy link', onclick: async () => {
        try { await navigator.clipboard.writeText(link); toast('Link copied'); } catch { toast(link); }
      } });
      const actions = el('div', { class: 'row-actions' },
        el('button', { class: 'btn', type: 'button', onclick: () => openTreeEdit(tree), text: 'Edit' }),
        tree.isFirst ? null : el('button', { class: 'btn quiet', type: 'button', onclick: () => openTreeDelete(tree), text: 'Delete' }));
      body.append(el('tr', null,
        el('td', { class: 'wrap' }, el('strong', { text: tree.name }), el('div', { class: 'muted', text: tree.title }),
          tree.isFirst ? el('div', null, el('span', { class: 'badge plain', text: 'Your first tree' })) : null,
          tree.hasPasscode ? null : el('div', null, el('span', { class: 'badge red', text: 'No organizer passcode' }))),
        el('td', null, el('a', { href: link, target: '_blank', rel: 'noopener', text: `/${tree.name}` }), el('div', null, copy)),
        el('td', null, String(tree.people)),
        el('td', null, String(tree.wishes)),
        usageCell('lookups'),
        usageCell('searches'),
        el('td', null, shortDate(tree.createdAt)),
        el('td', null, actions)));
    }
    const table = el('div', { class: 'panel table-scroll' }, el('table', { class: 'items' }, el('thead', null, head), body));

    // ---- new tree
    const name = el('input', { id: 'tree-name', type: 'text', maxlength: '30', autocomplete: 'off', autocapitalize: 'words', spellcheck: 'false', placeholder: 'Smith' });
    const title = el('input', { id: 'tree-title', type: 'text', maxlength: '60', autocomplete: 'off', placeholder: 'Smith Christmas Wishlist' });
    const passcode = el('input', { id: 'tree-passcode', type: 'text', maxlength: '60', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' });
    const preview = el('p', { class: 'muted host-preview', text: `Their link will be ${location.origin}/…` });
    name.addEventListener('input', () => {
      const typed = name.value.trim();
      preview.textContent = `Their link will be ${location.origin}/${typed || '…'}`;
      title.placeholder = `${typed || 'Smith'} Christmas Wishlist`;
    });
    const lookups = limitField('tree-lookups', 'Photo and link lookups per month', defaults.lookups);
    const searches = limitField('tree-searches', 'Price searches per month', defaults.searches);
    const error = el('p', { class: 'form-error', role: 'alert' });
    const submit = el('button', { class: 'btn', type: 'submit', text: 'Create tree' });
    const form = el('form', { class: 'form host-form', novalidate: true },
      el('div', { class: 'field' }, el('label', { for: 'tree-name', text: 'Family name (this becomes their link)' }), name, preview),
      el('div', { class: 'field' }, el('label', { for: 'tree-title' }, 'Title on their page', el('span', { class: 'optional', text: ' (optional)' })), title),
      el('div', { class: 'field' }, el('label', { for: 'tree-passcode', text: 'Organizer passcode for this family' }), passcode),
      lookups, searches,
      el('div', { class: 'host-form-end' }, error, submit));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      submit.disabled = true;
      error.textContent = '';
      try {
        const made = await api('/api/host/trees', { method: 'POST', host: true, body: {
          name: name.value.trim(), title: title.value.trim(), passcode: passcode.value,
          limits: { lookups: $('#tree-lookups').value.trim(), searches: $('#tree-searches').value.trim() },
        } });
        toast(`Created. Send them ${linkFor(made.tree)}`);
        renderHost();
      } catch (err) {
        if (err.status === 401) { setHostToken(null); return renderHost(); }
        error.textContent = err.message;
        submit.disabled = false;
      }
    });
    const create = el('section', { class: 'panel people-admin' },
      el('h3', { text: 'Start a tree for another family' }),
      el('p', { class: 'muted people-help', text: 'Give the family their link and their organizer passcode. Whoever runs their gift exchange opens the link, taps Organizer at the bottom, and enters the passcode. Everyone else just taps their name and picks a PIN.' }),
      form);

    app.replaceChildren(bar, summary, table, create);
  }

  function openTreeEdit(tree) {
    const title = el('input', { id: 'edit-title', type: 'text', maxlength: '60', autocomplete: 'off', value: tree.title });
    const passcode = el('input', { id: 'edit-passcode', type: 'text', maxlength: '60', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', placeholder: 'Leave blank to keep the current one' });
    const lookups = limitField('edit-lookups', 'Photo and link lookups per month', tree.limits.lookups);
    const searches = limitField('edit-searches', 'Price searches per month', tree.limits.searches);
    const error = el('p', { class: 'form-error', role: 'alert' });
    const submit = el('button', { class: 'btn block', type: 'submit', text: 'Save changes' });
    const form = el('form', { class: 'form', novalidate: true },
      el('div', { class: 'field' }, el('label', { for: 'edit-title', text: 'Title on their page' }), title),
      el('div', { class: 'field' }, el('label', { for: 'edit-passcode', text: 'New organizer passcode' }), passcode),
      lookups, searches, error,
      el('div', { class: 'form-buttons' }, submit, el('button', { class: 'btn quiet block', type: 'button', onclick: closeSheet, text: 'Cancel' })));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      submit.disabled = true;
      error.textContent = '';
      const body = { title: title.value.trim(), limits: { lookups: $('#edit-lookups').value.trim(), searches: $('#edit-searches').value.trim() } };
      if (passcode.value.trim()) body.passcode = passcode.value;
      try {
        await api(`/api/host/trees/${tree.key}`, { method: 'PATCH', host: true, body });
        closeSheet();
        toast('Changes saved');
        renderHost();
      } catch (err) {
        error.textContent = err.message;
        submit.disabled = false;
      }
    });
    openSheet(`Edit the ${tree.name} tree`, form, `This month so far: ${tree.usage.lookups} photo and link lookups, ${tree.usage.searches} price searches. The link /${tree.name} can't be changed.`);
  }

  function openTreeDelete(tree) {
    const input = el('input', { id: 'delete-confirm', type: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' });
    const error = el('p', { class: 'form-error', role: 'alert' });
    const submit = el('button', { class: 'btn block', type: 'submit', text: `Delete the ${tree.name} tree for good` });
    const form = el('form', { class: 'form', novalidate: true },
      el('div', { class: 'field' }, el('label', { for: 'delete-confirm', text: `Type ${tree.name} to confirm` }), input),
      error,
      el('div', { class: 'form-buttons' }, submit, el('button', { class: 'btn quiet block', type: 'button', onclick: closeSheet, text: 'Keep it' })));
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      submit.disabled = true;
      error.textContent = '';
      try {
        await api(`/api/host/trees/${tree.key}`, { method: 'DELETE', host: true, body: { confirm: input.value.trim() } });
        closeSheet();
        toast(`The ${tree.name} tree is deleted`);
        renderHost();
      } catch (err) {
        error.textContent = err.message;
        submit.disabled = false;
      }
    });
    openSheet(`Delete the ${tree.name} tree?`, form, `This erases ${plural(tree.people, 'person', 'people')}, ${plural(tree.wishes, 'wish', 'wishes')} and their photos, and the link /${tree.name} stops working. It can't be undone.`);
    input.focus();
  }

  // --------------------------------------------------------------- snow -----

  function startSnow() {
    const canvas = $('#snow');
    const ctx = canvas.getContext('2d');
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let width = 0; let height = 0; let flakes = []; let frame = 0; let last = 0;

    // Close-up flakes are real six-armed snowflakes that turn as they fall;
    // the small dots are the same snow further away.
    const makeFlake = (anywhere) => {
      const near = Math.random() < 0.4;
      return {
        near,
        x: Math.random() * width,
        y: anywhere ? Math.random() * height : -20,
        r: near ? 5 + Math.random() * 8 : 1 + Math.random() * 1.8,
        speed: near ? 22 + Math.random() * 28 : 14 + Math.random() * 22,
        sway: 8 + Math.random() * 18,
        phase: Math.random() * Math.PI * 2,
        angle: Math.random() * Math.PI,
        spin: (Math.random() - 0.5) * 0.9,
        alpha: near ? 0.55 + Math.random() * 0.4 : 0.35 + Math.random() * 0.45,
      };
    };

    function drawSnowflake(f, x) {
      ctx.save();
      ctx.translate(x, f.y);
      ctx.rotate(f.angle);
      ctx.lineWidth = Math.max(1, f.r * 0.15);
      ctx.beginPath();
      for (let arm = 0; arm < 6; arm += 1) {
        ctx.rotate(Math.PI / 3);
        ctx.moveTo(0, 0);
        ctx.lineTo(0, -f.r);
        ctx.moveTo(0, -f.r * 0.5);
        ctx.lineTo(f.r * 0.3, -f.r * 0.78);
        ctx.moveTo(0, -f.r * 0.5);
        ctx.lineTo(-f.r * 0.3, -f.r * 0.78);
      }
      ctx.stroke();
      ctx.restore();
    }

    function resize() {
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      const newWidth = window.innerWidth;
      const newHeight = window.innerHeight;
      // iPhone toolbars resize the window while scrolling; only rebuild for real changes.
      const rebuild = newWidth !== width || Math.abs(newHeight - height) > 160 || !flakes.length;
      width = newWidth; height = newHeight;
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      if (rebuild) flakes = Array.from({ length: Math.round(Math.min(70, (width * height) / 10000)) }, () => makeFlake(true));
      if (still) draw(0);
    }

    function draw(dt) {
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = '#ffffff';
      ctx.lineCap = 'round';
      for (const f of flakes) {
        f.y += f.speed * dt;
        f.phase += dt * 0.9;
        f.angle += f.spin * dt;
        if (f.y > height + 20) Object.assign(f, makeFlake(false));
        const x = f.x + Math.sin(f.phase) * f.sway;
        ctx.globalAlpha = f.alpha;
        if (f.near) {
          drawSnowflake(f, x);
        } else {
          ctx.beginPath();
          ctx.arc(x, f.y, f.r, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.globalAlpha = 1;
    }

    function tick(now) {
      const dt = Math.min(0.05, (now - last) / 1000 || 0);
      last = now;
      draw(dt);
      frame = requestAnimationFrame(tick);
    }

    window.addEventListener('resize', resize);
    resize();
    if (still) return;
    document.addEventListener('visibilitychange', () => {
      cancelAnimationFrame(frame);
      if (!document.hidden) { last = performance.now(); frame = requestAnimationFrame(tick); }
    });
    last = performance.now();
    frame = requestAnimationFrame(tick);
  }

  // -------------------------------------------------------------- start -----

  window.addEventListener('hashchange', () => {
    if (HOST) return;
    window.scrollTo(0, 0);
    if (!isAdminRoute() && !loaded) refresh(true).catch(() => {});
    render();
  });

  startSnow();
  if (HOST) { renderHost(); return; }

  // Keep claims fresh while the page is open.
  setInterval(() => { if (!document.hidden && !isAdminRoute()) refresh().catch(() => {}); }, 20000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !isAdminRoute()) refresh().catch(() => {}); });

  refresh(true).catch((err) => {
    if (!isAdminRoute()) app.replaceChildren(el('p', { class: 'empty', text: err.message }), el('p', { class: 'page-foot' }, el('button', { class: 'link-button', type: 'button', onclick: () => location.reload(), text: 'Try again' })));
  });
  if (isAdminRoute()) render();
})();
