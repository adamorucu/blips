// @ts-check

/**
 * A note added to a blip later. Used from step 1.
 * @typedef {Object} Entry
 * @property {string} text
 * @property {number} at  ms since epoch
 */

/**
 * All timestamps are ms since epoch. Blips are never hard-deleted.
 * @typedef {Object} Blip
 * @property {string} id  crypto.randomUUID()
 * @property {string} text
 * @property {Entry[]} entries
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {number} seenCount
 * @property {number | null} lastSeenAt
 * @property {number | null} snoozedUntil
 * @property {number | null} archivedAt
 * @property {number | null} sentToObsidianAt
 */

/** @typedef {'feed' | 'all'} Tab */

// ---------- IndexedDB ----------

const DB_NAME = 'blips';
const STORE = 'blips';

/** @type {Promise<IDBDatabase>} */
const dbPromise = new Promise((resolve, reject) => {
  const req = indexedDB.open(DB_NAME, 1);
  req.onupgradeneeded = () => {
    req.result.createObjectStore(STORE, { keyPath: 'id' });
  };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

/** @returns {Promise<Blip[]>} */
async function loadBlips() {
  const db = await dbPromise;
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE).objectStore(STORE).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * @param {Blip} blip
 * @returns {Promise<void>}
 */
async function saveBlip(blip) {
  const db = await dbPromise;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(blip);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

// ---------- State ----------

/** @type {Blip[]} */
let blips = [];
/** @type {string | null} */
let currentId = null;
/** @type {Tab} */
let tab = 'feed';

/**
 * @param {Blip} b
 * @param {number} now
 */
function inFeed(b, now) {
  return !b.archivedAt && !b.sentToObsidianAt && !(b.snoozedUntil && b.snoozedUntil > now);
}

/**
 * A random feed blip, other than `excludeId` when there is another choice.
 * @param {string | null} excludeId
 * @returns {string | null}
 */
function pickRandom(excludeId) {
  const now = Date.now();
  let pool = blips.filter((b) => inFeed(b, now));
  if (pool.length > 1) pool = pool.filter((b) => b.id !== excludeId);
  if (pool.length === 0) return null;
  return pool[Math.floor(Math.random() * pool.length)].id;
}

/** @param {string} text */
function newBlip(text) {
  const now = Date.now();
  /** @type {Blip} */
  const blip = {
    id: crypto.randomUUID(),
    text,
    entries: [],
    createdAt: now,
    updatedAt: now,
    seenCount: 0,
    lastSeenAt: null,
    snoozedUntil: null,
    archivedAt: null,
    sentToObsidianAt: null,
  };
  return blip;
}

// ---------- Dates ----------

/** @param {number} ms */
function shortDate(ms) {
  const d = new Date(ms);
  /** @type {Intl.DateTimeFormatOptions} */
  const opts = { day: 'numeric', month: 'short' };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString('en-GB', opts);
}

/** @param {number} ms */
function relativeDay(ms) {
  const startOfDay = (/** @type {Date} */ d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startOfDay(new Date()) - startOfDay(new Date(ms))) / 86400000);
  if (days === 0) return 'today';
  if (days === 1) return 'yesterday';
  return shortDate(ms);
}

// ---------- DOM ----------

/**
 * @template {HTMLElement} T
 * @param {string} id
 * @param {new () => T} type
 * @returns {T}
 */
function el(id, type) {
  const node = document.getElementById(id);
  if (!(node instanceof type)) throw new Error(`#${id} missing`);
  return node;
}

const ui = {
  topMain: el('top-main', HTMLElement),
  topNew: el('top-new', HTMLElement),
  plus: el('plus', HTMLButtonElement),
  cancel: el('cancel', HTMLButtonElement),
  save: el('save', HTMLButtonElement),
  viewFeed: el('view-feed', HTMLElement),
  viewAll: el('view-all', HTMLElement),
  viewNew: el('view-new', HTMLElement),
  card: el('card', HTMLDivElement),
  cardText: el('card-text', HTMLDivElement),
  cardMeta: el('card-meta', HTMLDivElement),
  next: el('next', HTMLButtonElement),
  list: el('list', HTMLDivElement),
  newText: el('new-text', HTMLTextAreaElement),
  tabs: /** @type {HTMLButtonElement[]} */ ([...document.querySelectorAll('[data-tab]')]),
};

function renderFeed() {
  const blip = blips.find((b) => b.id === currentId);
  ui.card.classList.toggle('empty', !blip);
  ui.card.scrollTop = 0;
  if (blip) {
    ui.cardText.textContent = blip.text;
    ui.cardMeta.textContent = `captured ${shortDate(blip.createdAt)} · seen ${blip.seenCount}×`;
  } else {
    ui.cardText.textContent = blips.length ? 'Nothing in the feed right now.' : 'No blips yet. Tap + to add one.';
    ui.cardMeta.textContent = '';
  }
  ui.next.disabled = !blip;
}

function renderAll() {
  const sorted = [...blips].sort((a, b) => b.createdAt - a.createdAt);
  const nodes = sorted.map((b) => {
    const item = document.createElement('div');
    item.className = 'item';
    const t = document.createElement('div');
    t.className = 't';
    t.textContent = b.text;
    const m = document.createElement('div');
    m.className = 'm';
    m.textContent = relativeDay(b.createdAt);
    item.append(t, m);
    return item;
  });
  if (nodes.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'list-empty';
    empty.textContent = 'No blips yet.';
    nodes.push(empty);
  }
  ui.list.replaceChildren(...nodes);
}

/** @param {Tab} next */
function showTab(next) {
  tab = next;
  for (const b of ui.tabs) b.classList.toggle('on', b.dataset.tab === tab);
  ui.topMain.hidden = false;
  ui.topNew.hidden = true;
  ui.viewNew.hidden = true;
  ui.viewFeed.hidden = tab !== 'feed';
  ui.viewAll.hidden = tab !== 'all';
  if (tab === 'feed') renderFeed();
  else renderAll();
}

function openNew() {
  ui.newText.value = '';
  ui.save.disabled = true;
  ui.topMain.hidden = true;
  ui.viewFeed.hidden = true;
  ui.viewAll.hidden = true;
  ui.topNew.hidden = false;
  ui.viewNew.hidden = false;
  // Focus inside the tap handler, or iOS won't raise the keyboard.
  ui.newText.focus();
}

async function saveNew() {
  const text = ui.newText.value.trim();
  if (!text) return;
  const blip = newBlip(text);
  try {
    await saveBlip(blip);
  } catch (err) {
    alert(`Could not save: ${err}`);
    return;
  }
  blips.push(blip);
  if (!currentId) currentId = blip.id;
  ui.newText.blur();
  showTab(tab);
}

async function next() {
  const blip = blips.find((b) => b.id === currentId);
  if (!blip) return;
  const now = Date.now();
  const updated = { ...blip, seenCount: blip.seenCount + 1, lastSeenAt: now, updatedAt: now };
  try {
    await saveBlip(updated);
  } catch (err) {
    alert(`Could not save: ${err}`);
    return;
  }
  blips = blips.map((b) => (b.id === updated.id ? updated : b));
  currentId = pickRandom(updated.id);
  renderFeed();
}

// ---------- Wiring ----------

for (const b of ui.tabs) {
  b.addEventListener('click', () => showTab(b.dataset.tab === 'all' ? 'all' : 'feed'));
}
ui.plus.addEventListener('click', openNew);
ui.cancel.addEventListener('click', () => {
  ui.newText.blur();
  showTab(tab);
});
ui.save.addEventListener('click', saveNew);
ui.newText.addEventListener('input', () => {
  ui.save.disabled = ui.newText.value.trim() === '';
});
ui.newText.addEventListener('keydown', (e) => {
  // A blip is one line of text (it becomes a note title in step 3), so Enter saves.
  if (e.key === 'Enter' && !e.isComposing) {
    e.preventDefault();
    saveNew();
  }
});
ui.next.addEventListener('click', next);

async function start() {
  try {
    blips = await loadBlips();
  } catch (err) {
    alert(`Could not open the database: ${err}`);
  }
  currentId = pickRandom(null);
  showTab('feed');
}

start();

// Ask the browser not to evict the data under storage pressure.
navigator.storage?.persist?.();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch((err) => console.warn('Service worker failed', err));
}
