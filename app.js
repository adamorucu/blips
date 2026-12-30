// @ts-check

import { hostOf, isUrl, normaliseUrl } from './links.js';

/**
 * A note added to a blip later. Used from step 1.
 * @typedef {Object} Entry
 * @property {string} text
 * @property {number} at  ms since epoch
 * @property {number | null} [deletedAt]  hidden everywhere, but kept so sync can't bring the entry back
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
 * @property {number | null} deletedAt  hidden everywhere, but kept so a backup or sync can carry the delete
 * @property {Link | null} link  set for a link blip
 * @property {number | null} justInCaseAt  out of the random feed; still in All
 */

/**
 * The URL of a link blip (step 6b). Not the same as a BlipLink.
 * @typedef {Object} Link
 * @property {string} url  as saved, with any tracking parameters
 * @property {string | null} title  when the share passed one
 */

/**
 * A link from a blip to a related blip or vault note (step 7), made by tapping a box in Related.
 * Its own record, kept out of the blip and synced like blips. Never hard-deleted: unlinking sets
 * `deletedAt`, and linking the same item again makes a new record. Same shape as in server/blips.js.
 * @typedef {Object} BlipLink
 * @property {string} id  crypto.randomUUID()
 * @property {string} from  the blip it was linked from
 * @property {'blip' | 'note'} toKind
 * @property {string} to  a blip id, or a note path relative to the vault (`notes/X.md`)
 * @property {string} title  the title shown when it was linked
 * @property {string | null} why  from "Add why"
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {number | null} deletedAt
 */

/**
 * One message in a chat. `at` orders the messages and, with role and text, tells them apart in a merge.
 * @typedef {Object} ChatMessage
 * @property {'user' | 'assistant'} role
 * @property {string} text
 * @property {number} at
 */

/**
 * A chat with Claude about a blip (step 9a). Its own record, synced like links. Never hard-deleted.
 * Start over sets `clearedAt` instead of only emptying `messages`: a merge drops every message at or
 * before it, so a device that still has the old messages can't bring them back. Same shape as in server/blips.js.
 * @typedef {Object} BlipChat
 * @property {string} id  crypto.randomUUID()
 * @property {string} blipId
 * @property {string} title  the first message, shortened, until renamed
 * @property {ChatMessage[]} messages  oldest first
 * @property {string | null} appId  the app made in this chat (step 9b)
 * @property {number | null} clearedAt  the last Start over
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {number | null} deletedAt
 */

/**
 * One box in the Related row, from GET /api/related/:id.
 * @typedef {{ kind: 'blip' | 'note', key: string, title: string }} RelatedItem
 */

/**
 * The server's readable copy of a link blip. Comes with each sync reply and is kept out of the blip,
 * so the server never writes into a blip (see server/copies.js).
 * @typedef {Object} CopyInfo
 * @property {'pending' | 'saved' | 'failed'} status
 * @property {string} [reason]  why it failed
 * @property {string} [title]  the page's title
 * @property {string} [finalUrl]  after redirects
 */

/** @typedef {'feed' | 'all'} Tab */
/** @typedef {'day' | 'week' | 'month'} SnoozeLength */

// ---------- IndexedDB ----------

const DB_NAME = 'blips';
const STORE = 'blips';
/** Blips changed here and not yet confirmed by the server: `{ id, updatedAt }`. */
const PENDING = 'pending';
/** Records `sync` (the server id and the last change number seen) and `copies` (the copy statuses). */
const META = 'meta';
/** BlipLink records, by id. */
const LINKS = 'links';
/** Links changed here and not yet confirmed by the server: `{ id, updatedAt }`, like PENDING for blips. */
const LINK_PENDING = 'linkPending';
/** BlipChat records, by id. */
const CHATS = 'chats';
/** Chats changed here and not yet confirmed by the server, like PENDING for blips. */
const CHAT_PENDING = 'chatPending';

/** @type {Promise<IDBDatabase>} */
const dbPromise = new Promise((resolve, reject) => {
  const req = indexedDB.open(DB_NAME, 4);
  req.onupgradeneeded = (event) => {
    const db = req.result;
    if (event.oldVersion < 1) db.createObjectStore(STORE, { keyPath: 'id' });
    if (event.oldVersion < 2) {
      db.createObjectStore(PENDING, { keyPath: 'id' });
      db.createObjectStore(META);
    }
    if (event.oldVersion < 3) {
      db.createObjectStore(LINKS, { keyPath: 'id' });
      db.createObjectStore(LINK_PENDING, { keyPath: 'id' });
    }
    if (event.oldVersion < 4) {
      db.createObjectStore(CHATS, { keyPath: 'id' });
      db.createObjectStore(CHAT_PENDING, { keyPath: 'id' });
    }
  };
  // Another tab still has the old version open. The upgrade finishes once that tab closes.
  req.onblocked = () => {
    const card = document.getElementById('card-text');
    if (card) card.textContent = 'Blips was updated. Close its other tabs or windows to finish.';
  };
  req.onsuccess = () => {
    const db = req.result;
    // A newer version in another tab wants to upgrade: let it, and load that version here too.
    db.onversionchange = () => {
      db.close();
      location.reload();
    };
    resolve(db);
  };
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
function saveBlip(blip) {
  return saveBlips([blip]);
}

/**
 * Writes many blips in one transaction, so a failed import writes nothing.
 * Each is marked pending in the same transaction, so a change made offline is sent later.
 * @param {Blip[]} list
 * @returns {Promise<void>}
 */
async function saveBlips(list) {
  const db = await dbPromise;
  await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE, PENDING], 'readwrite');
    const store = tx.objectStore(STORE);
    const pending = tx.objectStore(PENDING);
    for (const b of list) {
      store.put(b);
      pending.put({ id: b.id, updatedAt: b.updatedAt });
    }
    tx.oncomplete = () => resolve(undefined);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  requestSync();
}

/** @returns {Promise<BlipLink[]>} */
async function loadLinks() {
  const db = await dbPromise;
  return new Promise((resolve, reject) => {
    const req = db.transaction(LINKS).objectStore(LINKS).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Every local change to a link goes through here, so it is marked pending and sync sends it.
 * @param {BlipLink[]} list
 * @returns {Promise<void>}
 */
async function saveLinks(list) {
  const db = await dbPromise;
  await new Promise((resolve, reject) => {
    const tx = db.transaction([LINKS, LINK_PENDING], 'readwrite');
    const store = tx.objectStore(LINKS);
    const pending = tx.objectStore(LINK_PENDING);
    for (const l of list) {
      store.put(l);
      pending.put({ id: l.id, updatedAt: l.updatedAt });
    }
    tx.oncomplete = () => resolve(undefined);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  requestSync();
}

/** @returns {Promise<BlipChat[]>} */
async function loadChats() {
  const db = await dbPromise;
  return new Promise((resolve, reject) => {
    const req = db.transaction(CHATS).objectStore(CHATS).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Every local change to a chat goes through here, so it is marked pending and sync sends it.
 * @param {BlipChat[]} list
 * @returns {Promise<void>}
 */
async function saveChats(list) {
  const db = await dbPromise;
  await new Promise((resolve, reject) => {
    const tx = db.transaction([CHATS, CHAT_PENDING], 'readwrite');
    const store = tx.objectStore(CHATS);
    const pending = tx.objectStore(CHAT_PENDING);
    for (const c of list) {
      store.put(c);
      pending.put({ id: c.id, updatedAt: c.updatedAt });
    }
    tx.oncomplete = () => resolve(undefined);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  requestSync();
}

// ---------- State ----------

/** @type {Blip[]} */
let blips = [];
/** @type {string | null} */
let currentId = null;
/** @type {Tab} */
let tab = 'feed';
/** The blip opened from All, or null when the feed is showing. @type {string | null} */
let detailId = null;
/** Ids ticked in All while choosing blips to delete, or null when not choosing. @type {Set<string> | null} */
let selected = null;
/** The entry row swiped open to show Delete. @type {HTMLElement | null} */
let openRow = null;
/** The entry the delete dialog asks about: a text entry by `at`, or a link entry by `linkId`. @type {{ id: string, at: number, text: string, linkId?: string } | null} */
let pendingDelete = null;
/** Copy statuses by blip id, from the last sync. Empty without a server. @type {Map<string, CopyInfo>} */
let copies = new Map();
/** Every link record, deleted ones included, so sync can carry the unlink. @type {BlipLink[]} */
let blipLinks = [];
/** Every chat record, deleted ones included, so sync can carry the delete. @type {BlipChat[]} */
let blipChats = [];
/**
 * Related boxes by blip id, for this session. A failed or not-ready fetch is kept as empty with a time,
 * so it is tried again later rather than on every redraw.
 * @type {Map<string, { items: RelatedItem[], ok: boolean, at: number }>}
 */
const related = new Map();
/** Blip ids whose related fetch is out. @type {Set<string>} */
const relatedLoading = new Set();
/** The link whose "Add why" the composer is editing, or null for a normal entry. @type {string | null} */
let whyFor = null;
/**
 * The screens Back returns to when a blip was opened from another blip's Related arrow.
 * Each is a detail blip id, or null for the tab underneath. `linkFrom` is the blip the arrow was on.
 * @type {{ detailId: string | null, linkFrom: string | null }[]}
 */
let detailStack = [];
/** While a blip opened from a Related arrow shows, the blip it came from, for "Link to this blip". @type {string | null} */
let linkFrom = null;

/**
 * @param {Blip} b
 * @param {number} now
 */
function inFeed(b, now) {
  return (
    !b.deletedAt && !b.archivedAt && !b.sentToObsidianAt && !b.justInCaseAt && !(b.snoozedUntil && b.snoozedUntil > now)
  );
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

/**
 * The entries to show. Deleted ones stay in `entries` so the delete can travel with sync.
 * @param {Blip} blip
 */
function visibleEntries(blip) {
  return blip.entries.filter((e) => !e.deletedAt);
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
    deletedAt: null,
    link: null,
    justInCaseAt: null,
  };
  return blip;
}

/**
 * The links made from a blip that aren't unlinked, oldest first.
 * @param {string} blipId
 */
function liveLinks(blipId) {
  return blipLinks.filter((l) => l.from === blipId && !l.deletedAt).sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * The live link from a blip to an item, if there is one.
 * @param {string} from
 * @param {'blip' | 'note'} toKind
 * @param {string} to
 */
function findLink(from, toKind, to) {
  return blipLinks.find((l) => l.from === from && l.toKind === toKind && l.to === to && !l.deletedAt);
}

/** The note's name, as Obsidian shows it: the file name without `.md`. @param {string} path */
function noteName(path) {
  return (path.split('/').pop() ?? path).replace(/\.md$/, '');
}

/** What a link is called on screen: a linked blip's current title, or the title stored when linked. @param {BlipLink} l */
function linkTitle(l) {
  if (l.toKind === 'note') return l.title || noteName(l.to);
  const b = blips.find((x) => x.id === l.to);
  return b ? blipTitle(b) : l.title;
}

/**
 * What a blip is called on screen. A link saved without a title shows the page's title once the
 * server has read it. Display only: the blip itself keeps the URL as its text.
 * @param {Blip} b
 */
function blipTitle(b) {
  if (b.link && b.text === b.link.url) return copies.get(b.id)?.title ?? b.link.title ?? b.text;
  return b.text;
}

/**
 * Lower case without accents, so "Cafe" finds "café". NFD splits é into e and a combining mark.
 * @param {string} s
 */
function foldText(s) {
  return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/**
 * Whether every word of the search appears somewhere in the blip: its text, the title shown for it,
 * the link URL or a visible entry. Deleted entries don't count.
 * @param {Blip} b
 * @param {string[]} words  already folded
 */
function matchesSearch(b, words) {
  const parts = [b.text, blipTitle(b), b.link?.url ?? '', ...visibleEntries(b).map((e) => e.text)];
  const hay = foldText(parts.join('\n'));
  return words.every((w) => hay.includes(w));
}

/** The folded words typed in All's search field, empty when there is no search. */
function searchWords() {
  return foldText(ui.search.value).split(/\s+/).filter(Boolean);
}

/**
 * The saved blip with the same link, oldest first, compared after removing tracking parameters.
 * Also matches the URL a redirect ended at, once the server has followed it.
 * @param {string} url
 * @returns {Blip | undefined}
 */
function findSameLink(url) {
  const key = normaliseUrl(url);
  if (!key) return undefined;
  return blips
    .filter((b) => {
      if (b.deletedAt || !b.link) return false;
      const final = copies.get(b.id)?.finalUrl;
      return normaliseUrl(b.link.url) === key || (!!final && normaliseUrl(final) === key);
    })
    .sort((a, b) => a.createdAt - b.createdAt)[0];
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

/**
 * Start of the local day a snoozed blip comes back on.
 * @param {SnoozeLength} length
 * @param {number} now
 */
function snoozeUntil(length, now) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  if (length === 'day') d.setDate(d.getDate() + 1);
  else if (length === 'week') d.setDate(d.getDate() + 7);
  else {
    const day = d.getDate();
    d.setMonth(d.getMonth() + 1);
    // 31 Jan + 1 month should be 28 Feb, not 3 Mar.
    if (d.getDate() !== day) d.setDate(0);
  }
  return d.getTime();
}

/** @param {number} ms  e.g. "Wed 30 Dec" */
function weekdayDate(ms) {
  return new Date(ms).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }).replace(',', '');
}

// ---------- Obsidian ----------

const VAULT = 'vault';

/**
 * A file name Obsidian accepts: no forbidden characters, one line, at most 100 characters.
 * @param {string} text
 */
function noteTitle(text) {
  const clean = text
    .replace(/[\\/:*?"<>|#^[\]]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+/, '')
    .trim();
  const short = clean.length > 100 ? clean.slice(0, 100).trim() : clean;
  return short || 'Blip';
}

/**
 * The note: the full blip text when the title had to change, then the entries as a dated list.
 * @param {Blip} blip
 */
function noteContent(blip) {
  const lines = [];
  const title = blipTitle(blip).trim();
  if (noteTitle(title) !== title && title !== blip.link?.url) lines.push(title, '');
  if (blip.link) lines.push(blip.link.url, '');
  for (const entry of visibleEntries(blip)) {
    const date = new Date(entry.at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
    // Indent later lines so a multi-line entry stays one list item.
    lines.push(`- ${date}: ${entry.text.replace(/\n/g, '\n  ')}`);
  }
  // Links last, one line each, then the why. A note links to its file name. A blip links to the
  // name its own note gets when sent (see obsidianUrl), so the link resolves once that blip is sent.
  for (const l of liveLinks(blip.id)) {
    const target = l.toKind === 'note' ? `[[${noteName(l.to)}]]` : `[[${noteTitle(linkTitle(l))}]]`;
    const why = l.why ? `: ${l.why.replace(/\n/g, '\n  ')}` : '';
    lines.push(`- Linked ${target}${why}`);
  }
  return lines.join('\n');
}

/** Opens a vault note in Obsidian. @param {string} path  relative to the vault, with `.md` */
function obsidianOpenUrl(path) {
  return `obsidian://open?vault=${encodeURIComponent(VAULT)}&file=${encodeURIComponent(path.replace(/\.md$/, ''))}`;
}

/** @param {Blip} blip */
function obsidianUrl(blip) {
  const file = `+inbox/${noteTitle(blipTitle(blip))}`;
  return `obsidian://new?vault=${encodeURIComponent(VAULT)}&file=${encodeURIComponent(file)}&content=${encodeURIComponent(noteContent(blip))}`;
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
  topDetail: el('top-detail', HTMLElement),
  topSelect: el('top-select', HTMLElement),
  select: el('select', HTMLButtonElement),
  selectCancel: el('select-cancel', HTMLButtonElement),
  selectCount: el('select-count', HTMLDivElement),
  deleteBtn: el('delete', HTMLButtonElement),
  toastFeed: el('toast-feed', HTMLDivElement),
  toastAll: el('toast-all', HTMLDivElement),
  back: el('back', HTMLButtonElement),
  backLabel: el('back-label', HTMLSpanElement),
  cardRelated: el('card-related', HTMLDivElement),
  relatedBoxes: el('related-boxes', HTMLDivElement),
  linkHere: el('link-here', HTMLButtonElement),
  whyCtx: el('why-ctx', HTMLDivElement),
  sheetTitle: el('sheet-title', HTMLDivElement),
  restore: el('restore', HTMLButtonElement),
  plus: el('plus', HTMLButtonElement),
  cancel: el('cancel', HTMLButtonElement),
  save: el('save', HTMLButtonElement),
  viewFeed: el('view-feed', HTMLElement),
  viewAll: el('view-all', HTMLElement),
  viewNew: el('view-new', HTMLElement),
  card: el('card', HTMLDivElement),
  cardText: el('card-text', HTMLDivElement),
  cardEntries: el('card-entries', HTMLDivElement),
  cardLink: el('card-link', HTMLDivElement),
  cardHost: el('card-host', HTMLElement),
  readCopy: el('read-copy', HTMLAnchorElement),
  original: el('original', HTMLAnchorElement),
  cardMeta: el('card-meta', HTMLDivElement),
  metaMain: el('meta-main', HTMLDivElement),
  backup: el('backup', HTMLButtonElement),
  backupSheet: el('backup-sheet', HTMLDivElement),
  exportBtn: el('export', HTMLButtonElement),
  exportSub: el('export-sub', HTMLSpanElement),
  importBtn: el('import', HTMLButtonElement),
  importFile: el('import-file', HTMLInputElement),
  backupStatus: el('backup-status', HTMLDivElement),
  metaDetail: el('meta-detail', HTMLDivElement),
  controls: el('controls', HTMLDivElement),
  addEntry: el('add-entry', HTMLButtonElement),
  composer: el('composer', HTMLDivElement),
  entryText: el('entry-text', HTMLTextAreaElement),
  entryChat: el('entry-chat', HTMLButtonElement),
  chat: el('chat', HTMLDivElement),
  chatDim: el('chat-dim', HTMLDivElement),
  chatHead: el('chat-head', HTMLDivElement),
  chatClose: el('chat-close', HTMLButtonElement),
  chatChips: el('chat-chips', HTMLDivElement),
  chatMore: el('chat-more', HTMLButtonElement),
  chatMenu: el('chat-menu', HTMLDivElement),
  chatPane: el('chat-pane', HTMLDivElement),
  chatMsgs: el('chat-msgs', HTMLDivElement),
  chatText: el('chat-text', HTMLTextAreaElement),
  chatSend: el('chat-send', HTMLButtonElement),
  entrySave: el('entry-save', HTMLButtonElement),
  next: el('next', HTMLButtonElement),
  snooze: el('snooze', HTMLButtonElement),
  dim: el('dim', HTMLDivElement),
  sheet: el('sheet', HTMLDivElement),
  snoozeOpts: /** @type {HTMLButtonElement[]} */ ([...document.querySelectorAll('[data-snooze]')]),
  archive: el('archive', HTMLButtonElement),
  jic: el('jic', HTMLButtonElement),
  jicLabel: el('jic-label', HTMLSpanElement),
  jicSub: el('jic-sub', HTMLSpanElement),
  toast: el('toast', HTMLDivElement),
  toastText: el('toast-text', HTMLSpanElement),
  obsidian: el('obsidian', HTMLAnchorElement),
  undo: el('undo', HTMLButtonElement),
  list: el('list', HTMLDivElement),
  searchBox: el('search-box', HTMLDivElement),
  search: el('search', HTMLInputElement),
  searchClear: el('search-clear', HTMLButtonElement),
  dlg: el('dlg', HTMLDivElement),
  dlgTitle: el('dlg-title', HTMLDivElement),
  dlgText: el('dlg-text', HTMLParagraphElement),
  dlgInput: el('dlg-input', HTMLInputElement),
  dlgDelete: el('dlg-delete', HTMLButtonElement),
  dlgCancel: el('dlg-cancel', HTMLButtonElement),
  newText: el('new-text', HTMLTextAreaElement),
  newTitle: el('new-title', HTMLDivElement),
  newPlain: el('new-plain', HTMLDivElement),
  newLink: el('new-link', HTMLDivElement),
  linkTitle: el('link-title', HTMLElement),
  linkUrl: el('link-url', HTMLElement),
  linkWhy: el('link-why', HTMLTextAreaElement),
  modes: /** @type {HTMLButtonElement[]} */ ([...document.querySelectorAll('[data-mode]')]),
  newDup: el('new-dup', HTMLDivElement),
  dupTitle: el('dup-title', HTMLElement),
  dupSub: el('dup-sub', HTMLElement),
  dupEntry: el('dup-entry', HTMLDivElement),
  dupWhy: el('dup-why', HTMLTextAreaElement),
  dupBtns: el('dup-btns', HTMLDivElement),
  dupAdd: el('dup-add', HTMLButtonElement),
  dupSeparate: el('dup-separate', HTMLButtonElement),
  tabs: /** @type {HTMLButtonElement[]} */ ([...document.querySelectorAll('[data-tab]')]),
};

/** @returns {Blip | undefined} */
function currentBlip() {
  const id = detailId ?? currentId;
  return blips.find((b) => b.id === id);
}

/** @param {Blip} updated */
function replaceBlip(updated) {
  blips = blips.map((b) => (b.id === updated.id ? updated : b));
}

/** Entries show oldest first, so the card reads as a dated log. */
function renderFeed() {
  const blip = currentBlip();
  ui.card.classList.toggle('empty', !blip);
  openRow = null;
  if (blip) {
    ui.cardText.textContent = blipTitle(blip);
    renderCardLink(blip);
    // Text, link and chat entries in one dated list. Link and chat entries come from their records.
    /** @type {({ at: number, entry: Entry } | { at: number, link: BlipLink } | { at: number, chat: BlipChat })[]} */
    const rows = [
      ...visibleEntries(blip).map((entry) => ({ at: entry.at, entry })),
      ...liveLinks(blip.id).map((link) => ({ at: link.createdAt, link })),
      ...liveChats(blip.id).map((chat) => ({ at: chat.createdAt, chat })),
    ].sort((a, b) => a.at - b.at);
    ui.cardEntries.replaceChildren(
      ...rows.map((r) => {
        // Each entry sits in a row that can be swiped left to show Delete.
        const row = document.createElement('div');
        row.className = 'sw';
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'del';
        del.textContent = 'Delete';
        const e = document.createElement('div');
        e.className = 'e';
        const date = document.createElement('i');
        if ('entry' in r) {
          row.dataset.at = String(r.at);
          date.textContent = shortDate(r.at);
          e.append(date, r.entry.text);
        } else if ('chat' in r) {
          // A tap opens the sheet on this chat.
          row.dataset.chat = r.chat.id;
          e.classList.add('tap');
          date.textContent = `${shortDate(r.at)} \u00b7 chat`;
          const line = document.createElement('span');
          line.className = 'lline';
          line.innerHTML = CHAT_ICON;
          line.append(r.chat.title);
          const count = document.createElement('span');
          count.className = 'csub';
          const n = r.chat.messages.length;
          count.textContent = n === 0 ? 'No messages' : n === 1 ? '1 message' : `${n} messages`;
          e.append(date, line, count);
        } else {
          row.dataset.link = r.link.id;
          date.textContent = `${shortDate(r.at)} \u00b7 linked`;
          const line = document.createElement('span');
          line.className = 'lline';
          line.innerHTML = LINK_ICON;
          line.append(linkTitle(r.link));
          const why = document.createElement('button');
          why.type = 'button';
          why.className = r.link.why ? 'why set' : 'why';
          why.dataset.why = r.link.id;
          why.textContent = r.link.why ?? 'Add why';
          e.append(date, line, why);
        }
        row.append(del, e);
        return row;
      }),
    );
    let meta = `captured ${shortDate(blip.createdAt)}\nseen ${blip.seenCount}\u00d7`;
    if (blip.sentToObsidianAt) meta += ' \u00b7 in Obsidian';
    else if (blip.archivedAt) meta += ' \u00b7 archived';
    else if (blip.justInCaseAt) meta += ' \u00b7 just in case';
    else if (blip.snoozedUntil && blip.snoozedUntil > Date.now()) meta += ` \u00b7 \u263e ${shortDate(blip.snoozedUntil)}`;
    ui.cardMeta.textContent = meta;
  } else {
    ui.cardText.textContent = blips.length ? 'Nothing in the feed right now.' : 'No blips yet. Tap + to add one.';
    ui.cardLink.hidden = true;
    ui.cardEntries.replaceChildren();
    ui.cardMeta.textContent = '';
  }
  renderRelated(blip);
  renderLinkHere(blip);
  ui.next.disabled = !blip;
  ui.next.hidden = !!detailId;
  ui.addEntry.disabled = !blip;
  ui.snooze.disabled = !blip;
  // Kept up to date on every render, so the tap itself follows the link.
  if (blip) ui.obsidian.href = obsidianUrl(blip);
  else ui.obsidian.removeAttribute('href');
}

/**
 * The link box under the title: the host, Original always, and Read copy once the server has a copy.
 * Without a server there are no copy statuses, so Read copy never shows.
 * @param {Blip} blip
 */
function renderCardLink(blip) {
  const link = blip.link;
  ui.cardLink.hidden = !link;
  if (!link) return;
  const safe = isUrl(link.url);
  ui.cardHost.textContent = hostOf(link.url);
  if (safe) ui.original.href = safe;
  else ui.original.removeAttribute('href');
  const saved = copies.get(blip.id)?.status === 'saved';
  ui.readCopy.hidden = !saved;
  if (saved) ui.readCopy.href = `./api/copy/${encodeURIComponent(blip.id)}`;
}

// ---------- Related and links ----------

const LINK_ICON =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/></svg>';
const CHAT_ICON =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';
const ARROW_ICON =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M7 17L17 7M9 7h8v8"/></svg>';
const CHECK_ICON =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5L20 7"/></svg>';

/** How long a failed or not-ready related fetch waits before the next redraw tries again. */
const RELATED_RETRY_MS = 30000;
/** The server answers from memory, so this only trips when it can't be reached. */
const RELATED_TIMEOUT_MS = 6000;

/**
 * GETs JSON from the server, giving up after `ms` or when `outer` aborts.
 * @param {string} url
 * @param {number} ms
 * @param {AbortSignal} [outer]
 * @returns {Promise<unknown>}
 */
async function fetchJson(url, ms, outer) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  const stop = () => ctrl.abort();
  outer?.addEventListener('abort', stop);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', stop);
  }
}

/**
 * The matches in a related or search reply. Anything malformed is left out.
 * @param {unknown} raw
 * @returns {RelatedItem[]}
 */
function parseMatches(raw) {
  if (!Array.isArray(raw)) return [];
  /** @type {RelatedItem[]} */
  const out = [];
  for (const v of raw) {
    const m = /** @type {Record<string, unknown> | null} */ (v && typeof v === 'object' ? v : null);
    if (!m || (m.kind !== 'blip' && m.kind !== 'note') || typeof m.key !== 'string' || !m.key) continue;
    out.push({ kind: m.kind, key: m.key, title: typeof m.title === 'string' ? m.title : '' });
  }
  return out;
}

/** Fetches the related boxes for a blip and redraws the row if the blip is still showing. @param {string} id */
async function loadRelated(id) {
  relatedLoading.add(id);
  let result = { items: /** @type {RelatedItem[]} */ ([]), ok: false, at: Date.now() };
  try {
    const data = /** @type {{ ready?: unknown, items?: unknown } | null} */ (
      await fetchJson(`./api/related/${encodeURIComponent(id)}?limit=5`, RELATED_TIMEOUT_MS)
    );
    // `ready: false` means the server hasn't embedded this blip yet (a new one), so try again later.
    result = { items: parseMatches(data?.items), ok: data?.ready === true, at: Date.now() };
  } catch {
    // Offline, no server (GitHub Pages) or server down: no row, and no error on screen.
  } finally {
    relatedLoading.delete(id);
  }
  related.set(id, result);
  const shown = currentBlip();
  if (shown?.id === id) renderRelated(shown);
}

/** Which blip the row was last drawn for, so a redraw of the same blip keeps its sideways scroll. @type {string | null} */
let relatedShownFor = null;

/**
 * The Related row at the end of the card: the server's top matches, then any linked item that is no
 * longer one. Hidden when there is nothing to show, including offline with no links.
 * @param {Blip | undefined} blip
 */
function renderRelated(blip) {
  const left = ui.relatedBoxes.scrollLeft;
  const same = !!blip && relatedShownFor === blip.id;
  relatedShownFor = blip?.id ?? null;
  if (!blip) {
    ui.cardRelated.hidden = true;
    ui.relatedBoxes.replaceChildren();
    return;
  }
  const cached = related.get(blip.id);
  if (!relatedLoading.has(blip.id) && (!cached || (!cached.ok && Date.now() - cached.at > RELATED_RETRY_MS))) {
    loadRelated(blip.id);
  }
  /** @type {RelatedItem[]} */
  const items = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const it of cached?.items ?? []) {
    if (it.kind === 'blip') {
      const b = blips.find((x) => x.id === it.key);
      // Deleted here, or not synced to this device yet, so it couldn't be opened.
      if (!b || b.deletedAt || b.id === blip.id) continue;
    }
    items.push(it);
    seen.add(`${it.kind}\n${it.key}`);
  }
  for (const l of liveLinks(blip.id)) {
    if (!seen.has(`${l.toKind}\n${l.to}`)) items.push({ kind: l.toKind, key: l.to, title: l.title });
  }
  ui.cardRelated.hidden = items.length === 0;
  ui.relatedBoxes.replaceChildren(...items.map((it) => relatedBox(blip, it)));
  ui.relatedBoxes.scrollLeft = same ? left : 0;
}

/**
 * One box: kind (or Linked), title, second line and the arrow that opens the item.
 * @param {Blip} from
 * @param {RelatedItem} it
 */
function relatedBox(from, it) {
  const box = document.createElement('div');
  const linked = !!findLink(from.id, it.kind, it.key);
  box.className = linked ? 'rbox on' : 'rbox';
  box.setAttribute('role', 'button');
  box.tabIndex = 0;
  box.setAttribute('aria-pressed', String(linked));
  box.dataset.kind = it.kind;
  box.dataset.key = it.key;
  const b = it.kind === 'blip' ? blips.find((x) => x.id === it.key) : undefined;
  const title = b ? blipTitle(b) : it.title || noteName(it.key);
  box.dataset.title = title;

  const top = document.createElement('div');
  top.className = 'rtop';
  const label = document.createElement('span');
  if (linked) {
    label.className = 'lk';
    label.innerHTML = CHECK_ICON;
    label.append(' Linked');
  } else {
    label.className = 'kind';
    label.textContent = it.kind === 'note' ? 'Note' : b?.justInCaseAt ? 'Just in case' : 'Blip';
  }
  // A note opens in Obsidian through a real link: iOS home-screen apps only open other apps from a tapped link.
  const open = document.createElement(it.kind === 'note' ? 'a' : 'button');
  open.className = 'ob';
  open.innerHTML = ARROW_ICON;
  open.setAttribute('aria-label', it.kind === 'note' ? 'Open in Obsidian' : 'Open blip');
  if (open instanceof HTMLAnchorElement) open.href = obsidianOpenUrl(it.key);
  else if (open instanceof HTMLButtonElement) open.type = 'button';
  top.append(label, open);

  const t = document.createElement('b');
  t.textContent = title;
  const sub = document.createElement('small');
  sub.textContent = it.kind === 'note' ? 'opens in Obsidian' : b ? shortDate(b.createdAt) : '';
  box.append(top, t, sub);
  return box;
}

/**
 * Saves a changed or new link and updates the in-memory list.
 * @param {BlipLink} link
 * @returns {Promise<boolean>}  false when the save failed
 */
async function putLink(link) {
  try {
    await saveLinks([link]);
  } catch (err) {
    alert(`Could not save: ${err}`);
    return false;
  }
  blipLinks = blipLinks.some((l) => l.id === link.id) ? blipLinks.map((l) => (l.id === link.id ? link : l)) : [...blipLinks, link];
  return true;
}

/** Unlinking keeps the record with `deletedAt`, so sync carries it. @param {BlipLink} link */
function unlinked(link) {
  const now = Date.now();
  return { ...link, deletedAt: now, updatedAt: now };
}

/**
 * Links the item from the blip, or unlinks it if it is linked already. No toast and no Undo.
 * @param {string} fromId
 * @param {'blip' | 'note'} toKind
 * @param {string} to
 * @param {string} title
 */
async function toggleLink(fromId, toKind, to, title) {
  const existing = findLink(fromId, toKind, to);
  const now = Date.now();
  /** @type {BlipLink} */
  const link = existing
    ? unlinked(existing)
    : { id: crypto.randomUUID(), from: fromId, toKind, to, title, why: null, createdAt: now, updatedAt: now, deletedAt: null };
  if (await putLink(link)) renderFeed();
}

/**
 * "Link to this blip" at the bottom of a blip opened from another blip's Related arrow.
 * @param {Blip | undefined} blip
 */
function renderLinkHere(blip) {
  const from = linkFrom ? blips.find((b) => b.id === linkFrom) : undefined;
  const show = !!detailId && !!blip && !!from && from.id !== blip.id;
  ui.linkHere.hidden = !show;
  if (!show || !blip || !from) return;
  const on = !!findLink(from.id, 'blip', blip.id);
  ui.linkHere.classList.toggle('on', on);
  ui.linkHere.innerHTML = on ? CHECK_ICON : LINK_ICON;
  ui.linkHere.append(on ? 'Linked' : 'Link to this blip');
  ui.linkHere.setAttribute('aria-label', on ? `Unlink from ${blipTitle(from)}` : `Link from ${blipTitle(from)}`);
}

/** Opens a blip from a Related arrow, remembering where Back goes and which blip to link from. @param {string} id */
function openRelatedBlip(id) {
  const source = currentBlip();
  if (!source || !blips.some((b) => b.id === id && !b.deletedAt)) return;
  detailStack.push({ detailId, linkFrom });
  openDetail(id, { linkFrom: source.id, keepStack: true });
}

ui.relatedBoxes.addEventListener('click', (e) => {
  const target = e.target instanceof Element ? e.target : null;
  const box = target?.closest('.rbox');
  const blip = currentBlip();
  if (!(box instanceof HTMLElement) || !blip) return;
  const kind = box.dataset.kind === 'note' ? 'note' : 'blip';
  const key = box.dataset.key ?? '';
  if (target?.closest('.ob')) {
    // A note's arrow is a link that opens Obsidian by itself.
    if (kind === 'blip') openRelatedBlip(key);
    return;
  }
  toggleLink(blip.id, kind, key, box.dataset.title ?? '');
});
ui.relatedBoxes.addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target instanceof HTMLElement && e.target.classList.contains('rbox')) {
    e.preventDefault();
    e.target.click();
  }
});
ui.linkHere.addEventListener('click', () => {
  const blip = currentBlip();
  if (blip && linkFrom) toggleLink(linkFrom, 'blip', blip.id, blipTitle(blip));
});

// ---------- Entry composer ----------

/** Unsaved entry text, kept while the keyboard is closed and dropped when the blip changes. */
let draft = { id: /** @type {string | null} */ (null), text: '' };

function sizeEntryText() {
  ui.entryText.style.height = 'auto';
  ui.entryText.style.height = `${ui.entryText.scrollHeight}px`;
  ui.entrySave.disabled = ui.entryText.value.trim() === '';
}

function openComposer() {
  const blip = currentBlip();
  if (!blip) return;
  if (draft.id !== blip.id) draft = { id: blip.id, text: '' };
  whyFor = null;
  ui.whyCtx.hidden = true;
  ui.entryChat.hidden = false;
  ui.controls.hidden = true;
  ui.composer.hidden = false;
  document.body.classList.add('typing');
  ui.entryText.value = draft.text;
  sizeEntryText();
  // Focus inside the tap handler, or iOS won't raise the keyboard.
  ui.entryText.focus();
}

/** The same composer, editing a link's why instead of adding an entry. @param {string} linkId */
function openWhy(linkId) {
  const blip = currentBlip();
  const link = blip && liveLinks(blip.id).find((l) => l.id === linkId);
  if (!link) return;
  whyFor = link.id;
  const title = document.createElement('b');
  title.textContent = linkTitle(link);
  ui.whyCtx.replaceChildren('Why link ', title, '?');
  ui.whyCtx.hidden = false;
  ui.entryChat.hidden = true;
  ui.controls.hidden = true;
  ui.composer.hidden = false;
  document.body.classList.add('typing');
  ui.entryText.value = link.why ?? '';
  sizeEntryText();
  ui.entryText.focus();
}

function closeComposer() {
  if (ui.composer.hidden) return;
  // A why being written is dropped; the entry draft is kept for the blip.
  if (!whyFor) draft.text = ui.entryText.value;
  whyFor = null;
  ui.whyCtx.hidden = true;
  ui.composer.hidden = true;
  ui.controls.hidden = false;
  document.body.classList.remove('typing');
  ui.entryText.blur();
}

async function saveEntry() {
  const text = ui.entryText.value.trim();
  const blip = currentBlip();
  if (!text || !blip) return;
  if (whyFor) {
    const id = whyFor;
    const link = blipLinks.find((l) => l.id === id && !l.deletedAt);
    if (!link) return;
    ui.entrySave.disabled = true;
    if (!(await putLink({ ...link, why: text, updatedAt: Date.now() }))) {
      ui.entrySave.disabled = false;
      return;
    }
    ui.entryText.value = '';
    closeComposer();
    renderFeed();
    return;
  }
  const now = Date.now();
  const updated = { ...blip, entries: [...blip.entries, { text, at: now }], updatedAt: now };
  ui.entrySave.disabled = true;
  try {
    await saveBlip(updated);
  } catch (err) {
    alert(`Could not save: ${err}`);
    ui.entrySave.disabled = false;
    return;
  }
  replaceBlip(updated);
  ui.entryText.value = '';
  closeComposer();
  // The blur handler may have closed the composer during the save and kept the text as a draft.
  draft = { id: updated.id, text: '' };
  renderFeed();
  ui.card.scrollTop = ui.card.scrollHeight;
}

// ---------- Chat with Claude (step 9a) ----------
// The app owns the chat records: it saves the user's message, streams the reply from the server into
// the sheet, then saves the reply as a message. The server stores nothing but what sync brings it.

/** The server stops at 3 minutes; this covers a server that can't be reached or stops answering. */
const CHAT_TIMEOUT_MS = 200000;
const CHAT_TITLE_CHARS = 40;

/**
 * The open sheet: the blip, and the chat showing, or null for a new chat that isn't saved yet.
 * @type {{ blipId: string, chatId: string | null } | null}
 */
let chatOpen = null;
/**
 * Replies being written, or that failed, by chat id. Kept for this session only: after a reload a
 * chat whose last message is the user's shows Retry without the reason.
 * @type {Map<string, { text: string, error: string | null, ctrl: AbortController | null }>}
 */
const replies = new Map();

/** A blip's chats that aren't deleted, newest first. @param {string} blipId */
function liveChats(blipId) {
  return blipChats.filter((c) => c.blipId === blipId && !c.deletedAt).sort((a, b) => b.createdAt - a.createdAt);
}

/** The chat last written to, which the chat button continues. @param {string} blipId */
function lastChat(blipId) {
  return liveChats(blipId).sort((a, b) => b.updatedAt - a.updatedAt)[0];
}

/** A new chat is named after its first message: one line, cut at a word. @param {string} text */
function chatTitleFrom(text) {
  const line = text.replace(/\s+/g, ' ').trim();
  if (line.length <= CHAT_TITLE_CHARS) return line;
  const cut = line.slice(0, CHAT_TITLE_CHARS);
  const space = cut.lastIndexOf(' ');
  return `${(space > 15 ? cut.slice(0, space) : cut).replace(/[\s,.;:]+$/, '')}\u2026`;
}

/**
 * A time for the next message: after the last one and after Start over, even if the clock went back
 * or the same millisecond repeats, so the merge keeps it and keeps the order.
 * @param {BlipChat} chat
 */
function nextAt(chat) {
  const last = chat.messages[chat.messages.length - 1]?.at ?? 0;
  return Math.max(Date.now(), last + 1, (chat.clearedAt ?? 0) + 1);
}

/**
 * Saves a changed or new chat and updates the in-memory list.
 * @param {BlipChat} chat
 * @returns {Promise<boolean>}  false when the save failed
 */
async function putChat(chat) {
  try {
    await saveChats([chat]);
  } catch (err) {
    alert(`Could not save: ${err}`);
    return false;
  }
  blipChats = blipChats.some((c) => c.id === chat.id) ? blipChats.map((c) => (c.id === chat.id ? chat : c)) : [...blipChats, chat];
  // The card behind the sheet lists the blip's chats.
  if (chat.blipId === currentBlip()?.id) renderFeed();
  return true;
}

/** The chat showing in the sheet, if it is saved and not deleted. */
function shownChat() {
  const id = chatOpen?.chatId;
  return id ? blipChats.find((c) => c.id === id && !c.deletedAt) : undefined;
}

/**
 * Opens the sheet over the card.
 * @param {string} blipId
 * @param {string | null} chatId  null for a new chat
 * @param {{ focus?: boolean }} [opts]  focus: put the cursor in the message field (inside a tap, for iOS)
 */
function openChat(blipId, chatId, { focus = false } = {}) {
  chatOpen = { blipId, chatId };
  hideUndo();
  closeChatMenu();
  ui.card.scrollTop = 0;
  ui.chat.style.transform = '';
  ui.chatDim.hidden = false;
  ui.chat.hidden = false;
  placeChat();
  renderChat();
  if (focus) ui.chatText.focus();
}

function closeChat() {
  if (ui.chat.hidden) return;
  closeChatMenu();
  ui.chatText.blur();
  ui.chat.hidden = true;
  ui.chatDim.hidden = true;
  chatOpen = null;
}

/** The sheet starts just under the blip's title, and always leaves itself most of the height. */
function placeChat() {
  if (ui.chat.hidden) return;
  const app = ui.chat.offsetParent?.getBoundingClientRect();
  if (!app) return;
  const title = ui.cardText.getBoundingClientRect().bottom - app.top + 14;
  ui.chat.style.top = `${Math.round(Math.min(Math.max(title, 96), app.height * 0.4))}px`;
}

function sizeChatText() {
  ui.chatText.style.height = 'auto';
  ui.chatText.style.height = `${Math.min(ui.chatText.scrollHeight, 132)}px`;
  const busy = !!chatOpen?.chatId && !!replies.get(chatOpen.chatId)?.ctrl;
  ui.chatSend.disabled = ui.chatText.value.trim() === '' || busy;
}

function renderChat() {
  if (!chatOpen) return;
  // Deleted on another device while open: show a new chat instead.
  if (chatOpen.chatId && !shownChat()) chatOpen.chatId = null;
  renderChatChips();
  renderChatMessages();
  sizeChatText();
}

/** A chip per chat, newest first, then "+ New". The "…" chip works on the chat showing. */
function renderChatChips() {
  if (!chatOpen) return;
  const left = ui.chatChips.scrollLeft;
  const open = chatOpen;
  /** @param {string} label @param {string} id  a chat id, or '' for New @param {boolean} on */
  const chip = (label, id, on) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = id ? (on ? 'chip on' : 'chip') : on ? 'chip dash on' : 'chip dash';
    b.dataset.chat = id;
    b.textContent = label;
    b.setAttribute('aria-pressed', String(on));
    return b;
  };
  ui.chatChips.replaceChildren(
    ...liveChats(open.blipId).map((c) => chip(c.title || 'Chat', c.id, c.id === open.chatId)),
    chip('+ New', '', open.chatId === null),
  );
  ui.chatChips.scrollLeft = left;
  ui.chatMore.disabled = !open.chatId;
}

/** Whether the messages are scrolled to (or close to) the bottom, so new text should keep them there. */
function chatAtBottom() {
  const p = ui.chatPane;
  return p.scrollHeight - p.scrollTop - p.clientHeight < 40;
}

function renderChatMessages() {
  if (!chatOpen) return;
  const stick = chatAtBottom();
  const chat = shownChat();
  /** @type {HTMLElement[]} */
  const nodes = [];
  for (const m of chat?.messages ?? []) {
    if (m.role === 'user') {
      const b = document.createElement('div');
      b.className = 'bub';
      b.textContent = m.text;
      nodes.push(b);
    } else nodes.push(claudeMessage(m.text));
  }
  const reply = chat ? replies.get(chat.id) : undefined;
  const lastIsUser = chat?.messages[chat.messages.length - 1]?.role === 'user';
  if (reply?.ctrl) {
    // Waiting for the first text, then the text so far.
    if (reply.text) nodes.push(claudeMessage(reply.text));
    else {
      const wait = claudeMessage('');
      const dots = document.createElement('div');
      dots.className = 'wait';
      dots.setAttribute('aria-label', 'Claude is writing');
      dots.append(document.createElement('span'), document.createElement('span'), document.createElement('span'));
      wait.append(dots);
      nodes.push(wait);
    }
  } else if (chat && lastIsUser) {
    // The reply failed, or never came (the app was closed while it was being written).
    const err = document.createElement('div');
    err.className = 'cerr';
    err.setAttribute('role', 'status');
    err.append(reply?.error ?? 'No reply.');
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.dataset.retry = chat.id;
    retry.textContent = 'Retry';
    err.append(retry);
    nodes.push(err);
  }
  if (nodes.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'cempty';
    empty.textContent = 'Ask Claude about this blip.';
    nodes.push(empty);
  }
  ui.chatMsgs.replaceChildren(...nodes);
  if (stick) ui.chatPane.scrollTop = ui.chatPane.scrollHeight;
}

/** "Claude" and the reply, with light Markdown. @param {string} text */
function claudeMessage(text) {
  const box = document.createElement('div');
  box.className = 'cl';
  const label = document.createElement('i');
  label.textContent = 'Claude';
  box.append(label, ...markdown(text));
  return box;
}

/**
 * Light Markdown as DOM nodes: paragraphs, bullet and numbered lists, code blocks, and inline bold,
 * italics and code. Headings show as bold paragraphs. Text only ever goes in through text nodes,
 * so nothing the model writes can become HTML.
 * @param {string} text
 * @returns {HTMLElement[]}
 */
function markdown(text) {
  const lines = text.replace(/\r/g, '').split('\n');
  const bullet = /^\s*[-*\u2022]\s+/;
  const numbered = /^\s*\d+[.)]\s+/;
  const fence = /^\s*```/;
  const heading = /^\s*#{1,6}\s+/;
  /** @type {HTMLElement[]} */
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
    } else if (fence.test(line)) {
      const code = [];
      i++;
      while (i < lines.length && !fence.test(lines[i])) code.push(lines[i++]);
      i++;
      const pre = document.createElement('pre');
      const c = document.createElement('code');
      c.textContent = code.join('\n');
      pre.append(c);
      out.push(pre);
    } else if (bullet.test(line) || numbered.test(line)) {
      const list = document.createElement(numbered.test(line) ? 'ol' : 'ul');
      while (i < lines.length && lines[i].trim()) {
        const l = lines[i];
        const mark = bullet.exec(l) ?? numbered.exec(l);
        if (mark) {
          const li = document.createElement('li');
          li.append(...inline(l.slice(mark[0].length)));
          list.append(li);
        } else if (/^\s/.test(l) && list.lastElementChild) {
          // An indented line carries on the item above.
          list.lastElementChild.append(document.createElement('br'), ...inline(l.trim()));
        } else break;
        i++;
      }
      out.push(list);
    } else if (heading.test(line)) {
      const p = document.createElement('p');
      const b = document.createElement('b');
      b.append(...inline(line.replace(heading, '')));
      p.append(b);
      out.push(p);
      i++;
    } else {
      const p = document.createElement('p');
      let first = true;
      while (i < lines.length && lines[i].trim() && !fence.test(lines[i]) && !bullet.test(lines[i]) && !numbered.test(lines[i]) && !heading.test(lines[i])) {
        if (!first) p.append(document.createElement('br'));
        p.append(...inline(lines[i]));
        first = false;
        i++;
      }
      out.push(p);
    }
  }
  return out;
}

/** `code`, **bold** and *italics* within a line. @param {string} text @returns {(Node | string)[]} */
function inline(text) {
  /** @type {(Node | string)[]} */
  const out = [];
  const re = /`([^`]+)`|\*\*(.+?)\*\*|__(.+?)__|\*([^*\s](?:[^*]*[^*\s])?)\*/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    const at = m.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    const node = document.createElement(m[1] !== undefined ? 'code' : m[4] !== undefined ? 'em' : 'b');
    node.textContent = m[1] ?? m[2] ?? m[3] ?? m[4] ?? '';
    out.push(node);
    last = at + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Redraws the messages at most once a frame while a reply streams in. */
let chatFrame = 0;
function scheduleChatRender() {
  if (chatFrame) return;
  chatFrame = requestAnimationFrame(() => {
    chatFrame = 0;
    renderChatMessages();
  });
}

/**
 * Adds the user's message to the chat showing (a new chat if none), saves it, and asks Claude.
 * @param {string} text
 * @returns {Promise<boolean>}  false when the message couldn't be saved
 */
async function sendChat(text) {
  const open = chatOpen;
  const msg = text.trim();
  if (!open || !msg) return false;
  const now = Date.now();
  const chat = shownChat() ?? {
    id: crypto.randomUUID(),
    blipId: open.blipId,
    title: chatTitleFrom(msg),
    messages: [],
    appId: null,
    clearedAt: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };
  if (replies.get(chat.id)?.ctrl) return false;
  const at = nextAt(chat);
  /** @type {BlipChat} */
  const updated = { ...chat, messages: [...chat.messages, { role: 'user', text: msg, at }], updatedAt: at };
  if (!(await putChat(updated))) return false;
  if (chatOpen === open) open.chatId = updated.id;
  askClaude(updated.id);
  return true;
}

/**
 * The server's error text, or a short reason for a failure without one.
 * @param {Response} res
 */
async function chatErrorOf(res) {
  // GitHub Pages and old servers have no /api/chat.
  if (res.status === 404 || res.status === 405) return 'Chat needs the Blips server.';
  try {
    const body = /** @type {{ error?: unknown }} */ (await res.json());
    if (typeof body.error === 'string' && body.error) return body.error;
  } catch {}
  return `The server answered HTTP ${res.status}.`;
}

/**
 * Streams Claude's reply to the chat's messages into the sheet, then saves it as a message.
 * On failure the user's message stays, and the sheet shows the reason with Retry.
 * @param {string} chatId
 */
async function askClaude(chatId) {
  const chat = blipChats.find((c) => c.id === chatId && !c.deletedAt);
  const blip = chat && blips.find((b) => b.id === chat.blipId);
  if (!chat || !blip || replies.get(chatId)?.ctrl) return;
  const ctrl = new AbortController();
  const reply = { text: '', error: /** @type {string | null} */ (null), ctrl: /** @type {AbortController | null} */ (ctrl) };
  replies.set(chatId, reply);
  renderChat();
  const timer = setTimeout(() => ctrl.abort(), CHAT_TIMEOUT_MS);
  try {
    let res;
    try {
      res = await fetch('./api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          blip,
          links: liveLinks(blip.id).map((l) => ({ title: linkTitle(l), toKind: l.toKind, why: l.why })),
          messages: chat.messages.map((m) => ({ role: m.role, text: m.text })),
        }),
        signal: ctrl.signal,
      });
    } catch {
      throw new Error(ctrl.signal.aborted ? 'Stopped.' : 'Could not reach the Blips server.');
    }
    if (!res.ok || !res.body) throw new Error(await chatErrorOf(res));
    // One JSON object per line: { text } pieces, then { done } or { error }. See server/index.js.
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';
    let done = false;
    try {
      while (!done) {
        const r = await reader.read();
        if (r.done) break;
        buf += r.value;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const ev = /** @type {{ text?: unknown, error?: unknown, done?: unknown }} */ (JSON.parse(line));
          if (typeof ev.text === 'string') {
            reply.text += ev.text;
            if (chatOpen?.chatId === chatId) scheduleChatRender();
          } else if (typeof ev.error === 'string') throw new Error(ev.error);
          else if (ev.done === true) done = true;
        }
      }
    } catch (err) {
      if (ctrl.signal.aborted) throw new Error('Stopped.');
      if (err instanceof SyntaxError) throw new Error('The reply was garbled.');
      throw err;
    }
    if (!done) throw new Error('The reply was cut off.');
    if (!reply.text.trim()) throw new Error('Claude sent an empty reply.');
    // The newest copy: a sync may have changed the chat while the reply was written.
    const latest = blipChats.find((c) => c.id === chatId && !c.deletedAt);
    if (latest && replies.get(chatId) === reply) {
      const at = nextAt(latest);
      if (!(await putChat({ ...latest, messages: [...latest.messages, { role: 'assistant', text: reply.text, at }], updatedAt: at }))) {
        throw new Error('Could not save the reply.');
      }
    }
    if (replies.get(chatId) === reply) replies.delete(chatId);
  } catch (err) {
    // Start over or Delete dropped this reply on purpose: nothing to show.
    if (replies.get(chatId) !== reply) return;
    reply.error = err instanceof Error ? err.message : String(err);
    reply.ctrl = null;
  } finally {
    clearTimeout(timer);
  }
  if (chatOpen?.chatId === chatId) renderChat();
}

/** Stops a reply being written for the chat and forgets it. @param {string} chatId */
function dropReply(chatId) {
  const r = replies.get(chatId);
  replies.delete(chatId);
  r?.ctrl?.abort();
}

function closeChatMenu() {
  ui.chatMenu.hidden = true;
  ui.chatMore.setAttribute('aria-expanded', 'false');
}

function renameChat() {
  const chat = shownChat();
  if (!chat) return;
  showDialog('Rename chat', '', 'Save', {
    red: false,
    input: chat.title,
    action: async () => {
      const title = ui.dlgInput.value.replace(/\s+/g, ' ').trim();
      const latest = blipChats.find((c) => c.id === chat.id);
      if (!title || !latest || title === latest.title) return;
      if (await putChat({ ...latest, title, updatedAt: Date.now() })) renderChat();
    },
  });
}

/** Start over: the messages go on every device, the chat and its name stay. */
function clearChat() {
  const chat = shownChat();
  if (!chat) return;
  showDialog('Start over?', `The messages in \u201c${chat.title}\u201d are removed. The chat stays.`, 'Start over', {
    action: async () => {
      const latest = blipChats.find((c) => c.id === chat.id && !c.deletedAt);
      if (!latest) return;
      dropReply(latest.id);
      // At or after every message it has, so the merge drops them all, here and on other devices.
      const clearedAt = Math.max(Date.now(), ...latest.messages.map((m) => m.at));
      if (await putChat({ ...latest, messages: [], clearedAt, updatedAt: clearedAt })) renderChat();
    },
  });
}

/** @param {BlipChat | undefined} [chat]  the one in the sheet when not given */
function deleteChat(chat = shownChat()) {
  if (!chat) return;
  showDialog('Delete this chat?', `\u201c${chat.title}\u201d`, 'Delete', {
    action: async () => {
      const latest = blipChats.find((c) => c.id === chat.id && !c.deletedAt);
      if (!latest) return;
      dropReply(latest.id);
      const now = Date.now();
      if (!(await putChat({ ...latest, deletedAt: now, updatedAt: now }))) return;
      if (chatOpen && chatOpen.chatId === latest.id) chatOpen.chatId = lastChat(chatOpen.blipId)?.id ?? null;
      renderChat();
    },
  });
}

// The chat button in the entry composer. With text: that text goes to Claude, in the blip's latest chat,
// and is not saved as an entry. Empty: opens the latest chat, or a new one.
ui.entryChat.addEventListener('click', () => {
  const blip = currentBlip();
  if (!blip || whyFor) return;
  const text = ui.entryText.value.trim();
  const last = lastChat(blip.id);
  ui.entryText.value = '';
  draft = { id: blip.id, text: '' };
  closeComposer();
  // Focus inside the tap handler, or iOS won't raise the keyboard. Only for an empty new chat:
  // after sending, or on a past chat, the keyboard would hide the reply.
  openChat(blip.id, last?.id ?? null, { focus: !text && !last });
  if (text) sendChat(text);
});
ui.chatSend.addEventListener('click', async () => {
  const text = ui.chatText.value;
  if (!text.trim()) return;
  ui.chatSend.disabled = true;
  if (await sendChat(text)) {
    ui.chatText.value = '';
  }
  sizeChatText();
});
ui.chatText.addEventListener('input', sizeChatText);
ui.chatText.addEventListener('keydown', (e) => {
  // Enter is a new line, as in the entry composer. Cmd or Ctrl+Enter sends, for the Mac.
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.isComposing) {
    e.preventDefault();
    ui.chatSend.click();
  }
});
ui.chatText.addEventListener('focus', () => document.body.classList.add('typing'));
ui.chatText.addEventListener('blur', () => {
  if (ui.composer.hidden) document.body.classList.remove('typing');
});
ui.chatChips.addEventListener('click', (e) => {
  const chip = e.target instanceof Element ? e.target.closest('.chip') : null;
  if (!(chip instanceof HTMLElement) || !chatOpen) return;
  closeChatMenu();
  chatOpen.chatId = chip.dataset.chat || null;
  renderChat();
  ui.chatPane.scrollTop = ui.chatPane.scrollHeight;
  if (!chatOpen.chatId) ui.chatText.focus();
});
ui.chatMore.addEventListener('click', () => {
  const open = ui.chatMenu.hidden && !!shownChat();
  ui.chatMenu.hidden = !open;
  ui.chatMore.setAttribute('aria-expanded', String(open));
});
ui.chatMenu.addEventListener('click', (e) => {
  const item = e.target instanceof Element ? e.target.closest('[data-chat-act]') : null;
  if (!(item instanceof HTMLElement)) return;
  closeChatMenu();
  const act = item.dataset.chatAct;
  if (act === 'rename') renameChat();
  else if (act === 'clear') clearChat();
  else if (act === 'delete') deleteChat();
});
ui.chatMsgs.addEventListener('click', (e) => {
  const retry = e.target instanceof Element ? e.target.closest('[data-retry]') : null;
  if (retry instanceof HTMLElement && retry.dataset.retry) askClaude(retry.dataset.retry);
});
// A tap anywhere else in the sheet closes the menu.
ui.chat.addEventListener('pointerdown', (e) => {
  if (ui.chatMenu.hidden || !(e.target instanceof Node)) return;
  if (!ui.chatMenu.contains(e.target) && !ui.chatMore.contains(e.target)) closeChatMenu();
});
// Back to the card: a tap on the card above the sheet, on the grab bar, or Escape.
ui.chatDim.addEventListener('click', closeChat);
ui.chatClose.addEventListener('click', closeChat);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !ui.chat.hidden && ui.dlg.hidden) closeChat();
});

// Swipe the head of the sheet down to close it. A short pull springs back.
/** @type {{ pointer: number, y: number, x: number, dy: number, moving: boolean } | null} */
let chatDrag = null;
ui.chatHead.addEventListener('pointerdown', (e) => {
  chatDrag = { pointer: e.pointerId, x: e.clientX, y: e.clientY, dy: 0, moving: false };
});
ui.chatHead.addEventListener('pointermove', (e) => {
  if (!chatDrag || e.pointerId !== chatDrag.pointer) return;
  const dx = e.clientX - chatDrag.x;
  const dy = e.clientY - chatDrag.y;
  if (!chatDrag.moving) {
    if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
    // A sideways move scrolls the chips.
    if (dy <= 0 || Math.abs(dy) < Math.abs(dx)) {
      chatDrag = null;
      return;
    }
    chatDrag.moving = true;
    ui.chat.classList.add('dragging');
    try {
      ui.chatHead.setPointerCapture(e.pointerId);
    } catch {}
  }
  chatDrag.dy = Math.max(0, dy);
  ui.chat.style.transform = `translateY(${chatDrag.dy}px)`;
});
/** @param {PointerEvent} e */
function endChatDrag(e) {
  if (!chatDrag || e.pointerId !== chatDrag.pointer) return;
  const { moving, dy } = chatDrag;
  chatDrag = null;
  if (!moving) return;
  ui.chat.classList.remove('dragging');
  // The click that follows a drag must not count as a tap on a chip or the grab bar.
  const stop = (/** @type {Event} */ ev) => ev.stopPropagation();
  ui.chatHead.addEventListener('click', stop, { capture: true, once: true });
  setTimeout(() => ui.chatHead.removeEventListener('click', stop, { capture: true }), 0);
  if (e.type !== 'pointercancel' && dy > 80) closeChat();
  ui.chat.style.transform = '';
}
ui.chatHead.addEventListener('pointerup', endChatDrag);
ui.chatHead.addEventListener('pointercancel', endChatDrag);

// ---------- Snooze and archive ----------

/**
 * Saves changes to a blip and updates the in-memory list.
 * @param {Blip} blip
 * @param {Partial<Blip>} changes
 * @returns {Promise<Blip | null>}  null when the save failed
 */
async function updateBlip(blip, changes) {
  /** @type {Blip} */
  const updated = { ...blip, ...changes, updatedAt: Date.now() };
  try {
    await saveBlip(updated);
  } catch (err) {
    alert(`Could not save: ${err}`);
    return null;
  }
  replaceBlip(updated);
  return updated;
}

/** @param {string} leavingId */
function showNext(leavingId) {
  currentId = pickRandom(leavingId);
  renderFeed();
  ui.card.scrollTop = 0;
}

function openSheet() {
  const blip = currentBlip();
  if (!blip) return;
  const now = Date.now();
  const snoozed = !!blip.snoozedUntil && blip.snoozedUntil > now;
  const sent = !!blip.sentToObsidianAt;
  // An archived or sent blip can only be brought back. A snoozed one can also be snoozed again or archived.
  const archived = !!blip.archivedAt || sent;
  ui.restore.hidden = !archived && !snoozed;
  ui.restore.firstChild &&
    (ui.restore.firstChild.textContent = sent ? 'Back to feed' : archived ? 'Unarchive' : 'Unsnooze');
  ui.sheetTitle.textContent = sent ? 'In Obsidian' : archived ? 'Archived' : 'Snooze until…';
  for (const opt of ui.snoozeOpts) opt.hidden = archived;
  ui.archive.hidden = archived;
  // Just in case sits above Archive. On a Just in case blip it takes the blip back to the feed.
  ui.jic.hidden = archived;
  ui.jicLabel.textContent = blip.justInCaseAt ? 'Back to feed' : 'Just in case';
  ui.jicSub.textContent = blip.justInCaseAt ? 'leave Just in case' : 'when relevant';
  const sep = ui.sheet.querySelector('.sep');
  if (sep instanceof HTMLElement) sep.hidden = archived;
  for (const opt of ui.snoozeOpts) {
    const span = opt.querySelector('span');
    if (span) span.textContent = weekdayDate(snoozeUntil(/** @type {SnoozeLength} */ (opt.dataset.snooze), now));
  }
  ui.dim.hidden = false;
  ui.sheet.hidden = false;
}

function closeSheet() {
  ui.dim.hidden = true;
  ui.sheet.hidden = true;
  ui.backupSheet.hidden = true;
  ui.dlg.hidden = true;
  ui.dlgInput.hidden = true;
  ui.dlgInput.blur();
  pendingDelete = null;
  dlgAction = null;
  closeRow();
}

/**
 * What the dialog's main button does when it isn't deleting an entry (the chat's Rename, Start over
 * and Delete). Null for "Delete this entry?", which uses `pendingDelete`.
 * @type {(() => void) | null}
 */
let dlgAction = null;

/**
 * Opens the centred dialog.
 * @param {string} title
 * @param {string} text
 * @param {string} button  the main button
 * @param {{ red?: boolean, input?: string | null, action?: (() => void) | null }} [opts]
 *   input: show a text field with this value. action: what the main button does.
 */
function showDialog(title, text, button, { red = true, input = null, action = null } = {}) {
  ui.dlgTitle.textContent = title;
  ui.dlgText.textContent = text;
  ui.dlgText.hidden = text === '';
  ui.dlgDelete.textContent = button;
  ui.dlgDelete.classList.toggle('red', red);
  ui.dlgInput.hidden = input === null;
  ui.dlgInput.value = input ?? '';
  dlgAction = action;
  ui.dim.hidden = false;
  ui.dlg.hidden = false;
  // Inside the tap handler, so iOS raises the keyboard.
  if (input !== null) {
    ui.dlgInput.focus();
    ui.dlgInput.select();
  }
}

// ---------- Swipe to delete an entry ----------

/** Width of the Delete button a short swipe leaves showing. */
const DELETE_W = 88;

/** @type {{ row: HTMLElement, pointer: number, x: number, y: number, base: number, dx: number, moving: boolean } | null} */
let drag = null;
/** Set for the click that follows a swipe, so it doesn't count as a tap. */
let swiped = false;

/** @param {HTMLElement} row @param {number} px  how far left the entry is moved, 0 or less */
function setOffset(row, px) {
  const inner = row.querySelector('.e');
  if (inner instanceof HTMLElement) inner.style.transform = px ? `translateX(${px}px)` : '';
  row.classList.toggle('on', px !== 0);
}

function closeRow() {
  if (openRow) setOffset(openRow, 0);
  openRow = null;
}

/** Opens "Delete this entry?" for the entry in `row`. @param {HTMLElement} row */
function askDelete(row) {
  const blip = currentBlip();
  const linkId = row.dataset.link;
  const chatId = row.dataset.chat;
  if (chatId) {
    // A chat entry is the chat record: deleting it deletes the chat, as Delete in the sheet does.
    const chat = blip && liveChats(blip.id).find((c) => c.id === chatId);
    if (!chat) {
      closeRow();
      return;
    }
    openRow = row;
    deleteChat(chat);
    return;
  }
  if (linkId) {
    const link = blip && liveLinks(blip.id).find((l) => l.id === linkId);
    if (!blip || !link) {
      closeRow();
      return;
    }
    openRow = row;
    showDialog('Delete this entry?', `Linked \u201c${linkTitle(link)}\u201d`, 'Delete');
    pendingDelete = { id: blip.id, at: link.createdAt, text: linkTitle(link), linkId };
    return;
  }
  const at = Number(row.dataset.at);
  const entry = blip && visibleEntries(blip).find((e) => e.at === at);
  if (!blip || !entry) {
    closeRow();
    return;
  }
  openRow = row;
  showDialog('Delete this entry?', `\u201c${entry.text}\u201d`, 'Delete');
  pendingDelete = { id: blip.id, at, text: entry.text };
}

/** Marks the entry deleted rather than removing it, so sync carries the delete to other devices. */
async function confirmDelete() {
  const target = pendingDelete;
  const blip = target && blips.find((b) => b.id === target.id);
  closeSheet();
  if (!target || !blip) return;
  if (target.linkId) {
    // A link entry is the link record: deleting it unlinks.
    const link = blipLinks.find((l) => l.id === target.linkId && !l.deletedAt);
    if (link && (await putLink(unlinked(link)))) renderFeed();
    return;
  }
  const now = Date.now();
  let done = false;
  const entries = blip.entries.map((e) => {
    if (done || e.deletedAt || e.at !== target.at || e.text !== target.text) return e;
    done = true;
    return { ...e, deletedAt: now };
  });
  if (!done) return;
  if (await updateBlip(blip, { entries })) renderFeed();
}

ui.cardEntries.addEventListener('pointerdown', (e) => {
  const target = e.target instanceof Element ? e.target : null;
  const row = target?.closest('.sw');
  if (!(row instanceof HTMLElement) || target?.closest('.del')) return;
  if (openRow && openRow !== row) closeRow();
  drag = { row, pointer: e.pointerId, x: e.clientX, y: e.clientY, base: row === openRow ? -DELETE_W : 0, dx: 0, moving: false };
});

ui.cardEntries.addEventListener('pointermove', (e) => {
  if (!drag || e.pointerId !== drag.pointer) return;
  const dx = e.clientX - drag.x;
  const dy = e.clientY - drag.y;
  if (!drag.moving) {
    if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
    // Only a mostly sideways move swipes. Anything else is left to scroll the card.
    if (Math.abs(dx) < Math.abs(dy) * 1.5 || (dx > 0 && drag.base === 0)) {
      drag = null;
      return;
    }
    drag.moving = true;
    drag.row.classList.add('dragging');
    try {
      drag.row.setPointerCapture(e.pointerId);
    } catch {
      // A synthetic pointer can't be captured; the swipe still works while it stays on the row.
    }
  }
  drag.dx = dx;
  setOffset(drag.row, Math.min(0, drag.base + dx));
});

/** @param {PointerEvent} e */
function endDrag(e) {
  if (!drag || e.pointerId !== drag.pointer) return;
  const { row, moving, base, dx } = drag;
  drag = null;
  if (!moving) return;
  row.classList.remove('dragging');
  if (e.type === 'pointercancel') {
    setOffset(row, base);
    return;
  }
  swiped = true;
  setTimeout(() => (swiped = false), 0);
  const off = -Math.min(0, base + dx);
  if (off > ui.card.clientWidth / 2) {
    // A long swipe goes straight to the question, as in iOS Mail.
    setOffset(row, -row.offsetWidth);
    askDelete(row);
  } else if (off > DELETE_W / 2) {
    setOffset(row, -DELETE_W);
    openRow = row;
  } else {
    setOffset(row, 0);
    if (openRow === row) openRow = null;
  }
}
ui.cardEntries.addEventListener('pointerup', endDrag);
ui.cardEntries.addEventListener('pointercancel', endDrag);

ui.cardEntries.addEventListener('click', (e) => {
  if (swiped) return;
  const target = e.target instanceof Element ? e.target : null;
  const row = target?.closest('.sw');
  const why = target?.closest('.why');
  if (target?.closest('.del') && row instanceof HTMLElement) askDelete(row);
  else if (openRow) closeRow();
  else if (row instanceof HTMLElement && row.dataset.chat) {
    const blip = currentBlip();
    e.stopPropagation();
    if (blip) openChat(blip.id, row.dataset.chat);
  } else if (why instanceof HTMLElement && why.dataset.why) {
    // Kept from the card's handler, which would close the composer it is opening.
    e.stopPropagation();
    openWhy(why.dataset.why);
  }
});

// A tap anywhere outside the open row puts it back.
document.addEventListener(
  'pointerdown',
  (e) => {
    if (!openRow || !ui.dlg.hidden) return;
    if (!(e.target instanceof Node) || !openRow.contains(e.target)) closeRow();
  },
  true,
);

ui.dlgDelete.addEventListener('click', () => {
  const action = dlgAction;
  if (!action) {
    confirmDelete();
    return;
  }
  closeSheet();
  action();
});
ui.dlgInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing) {
    e.preventDefault();
    ui.dlgDelete.click();
  }
});
ui.dlgCancel.addEventListener('click', closeSheet);

/** Snoozing counts as seen. @param {SnoozeLength} length */
async function snooze(length) {
  const blip = currentBlip();
  closeSheet();
  if (!blip) return;
  const now = Date.now();
  if (detailId) {
    // Opened from All: stay on the blip, and don't count it as seen.
    if (await updateBlip(blip, { snoozedUntil: snoozeUntil(length, now) })) renderFeed();
    return;
  }
  const updated = await updateBlip(blip, {
    snoozedUntil: snoozeUntil(length, now),
    seenCount: blip.seenCount + 1,
    lastSeenAt: now,
  });
  if (updated) showNext(updated.id);
}

/** Clears the snooze, the archive or the send, so the blip is back in the feed. */
async function restore() {
  const blip = currentBlip();
  closeSheet();
  if (!blip) return;
  const changes =
    blip.archivedAt || blip.sentToObsidianAt ? { archivedAt: null, sentToObsidianAt: null } : { snoozedUntil: null };
  if (await updateBlip(blip, changes)) renderFeed();
}

/**
 * The last archive, Just in case or send from the feed, or delete from All, which Undo reverts.
 * @typedef {'archivedAt' | 'sentToObsidianAt' | 'deletedAt' | 'justInCaseAt'} UndoField
 * @type {{ ids: string[], field: UndoField } | null}
 */
let undoChange = null;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let undoTimer;

function hideUndo() {
  clearTimeout(undoTimer);
  undoChange = null;
  ui.toast.hidden = true;
}

/**
 * @param {string[]} ids
 * @param {UndoField} field
 */
function showUndo(ids, field) {
  clearTimeout(undoTimer);
  undoChange = { ids, field };
  ui.toastText.textContent =
    field === 'archivedAt'
      ? 'Archived'
      : field === 'justInCaseAt'
        ? 'Just in case'
        : field === 'sentToObsidianAt'
          ? 'Sent to Obsidian'
          : `Deleted ${ids.length}`;
  // The message floats over the card in the feed and over the list in All.
  (field === 'deletedAt' ? ui.toastAll : ui.toastFeed).append(ui.toast);
  ui.toast.hidden = false;
  undoTimer = setTimeout(hideUndo, 5000);
}

async function archive() {
  const blip = currentBlip();
  closeSheet();
  if (!blip) return;
  const updated = await updateBlip(blip, { archivedAt: Date.now() });
  if (!updated) return;
  if (detailId) {
    // Opened from All: stay on the blip. Unarchive is in the sheet, so no Undo message.
    renderFeed();
    return;
  }
  showNext(updated.id);
  showUndo([updated.id], 'archivedAt');
}

/** Takes the blip out of the feed into Just in case, or back to the feed if it is there already. */
async function toggleJustInCase() {
  const blip = currentBlip();
  closeSheet();
  if (!blip) return;
  if (blip.justInCaseAt) {
    if (await updateBlip(blip, { justInCaseAt: null })) renderFeed();
    return;
  }
  const updated = await updateBlip(blip, { justInCaseAt: Date.now() });
  if (!updated) return;
  if (detailId) {
    // Opened from All: stay on the blip, as Archive does.
    renderFeed();
    return;
  }
  showNext(updated.id);
  showUndo([updated.id], 'justInCaseAt');
}

/** Opens a new note in +inbox, then takes the blip out of the feed. */
async function sendToObsidian() {
  const blip = currentBlip();
  if (!blip) return;
  // The link itself opens Obsidian. This only records the send; it starts before the page is suspended.
  const updated = await updateBlip(blip, { sentToObsidianAt: Date.now() });
  if (!updated) return;
  if (detailId) {
    renderFeed();
    return;
  }
  showNext(updated.id);
  showUndo([updated.id], 'sentToObsidianAt');
}

/** Reverts the last archive, send or delete. A sent note stays in Obsidian. */
async function undoLast() {
  const change = undoChange;
  hideUndo();
  if (!change) return;
  const field = change.field;
  const now = Date.now();
  const back = blips.filter((b) => change.ids.includes(b.id) && b[field]).map((b) => ({ ...b, [field]: null, updatedAt: now }));
  if (back.length === 0) return;
  try {
    await saveBlips(back);
  } catch (err) {
    alert(`Could not save: ${err}`);
    return;
  }
  for (const b of back) replaceBlip(b);
  if (field === 'deletedAt') {
    if (tab === 'all' && !detailId) renderAll();
    return;
  }
  currentId = back[0].id;
  renderFeed();
  ui.card.scrollTop = 0;
}

// ---------- Delete ----------

/** Shows the select header and the tick circles in All. */
function renderSelect() {
  const on = !!selected;
  ui.topSelect.hidden = !on;
  ui.topMain.hidden = on;
  ui.list.classList.toggle('selecting', on);
  // The search stays as it is while choosing, so the ticks apply to the blips on screen.
  ui.search.disabled = on;
  ui.searchClear.disabled = on;
  ui.searchBox.classList.toggle('off', on);
  const n = selected?.size ?? 0;
  ui.selectCount.textContent = n === 0 ? 'Select blips' : `${n} selected`;
  ui.deleteBtn.disabled = n === 0;
  for (const item of ui.list.querySelectorAll('.item')) {
    if (item instanceof HTMLElement) item.classList.toggle('sel', !!item.dataset.id && !!selected?.has(item.dataset.id));
  }
}

function startSelect() {
  hideUndo();
  selected = new Set();
  renderSelect();
}

function endSelect() {
  selected = null;
  renderSelect();
}

/** @param {string} id */
function toggleSelected(id) {
  if (!selected) return;
  if (selected.has(id)) selected.delete(id);
  else selected.add(id);
  renderSelect();
}

/** Marks the ticked blips deleted. They stay in the database, so Undo and backups still have them. */
async function deleteSelected() {
  if (!selected || selected.size === 0) return;
  const ids = [...selected];
  const now = Date.now();
  const gone = blips.filter((b) => ids.includes(b.id)).map((b) => ({ ...b, deletedAt: now, updatedAt: now }));
  try {
    await saveBlips(gone);
  } catch (err) {
    alert(`Could not delete: ${err}`);
    return;
  }
  for (const b of gone) replaceBlip(b);
  endSelect();
  renderAll();
  showUndo(ids, 'deletedAt');
}

/**
 * One row in All.
 * @param {Blip} b
 * @param {number} now
 */
function listItem(b, now) {
  const item = document.createElement('div');
  item.className = 'item';
  item.dataset.id = b.id;
  const t = document.createElement('div');
  t.className = 't';
  t.textContent = blipTitle(b);
  const m = document.createElement('div');
  m.className = 'm';
  const date = document.createElement('span');
  date.textContent = relativeDay(b.createdAt);
  m.append(date);
  let label = '';
  if (b.sentToObsidianAt) label = '\u25c6 in Obsidian';
  else if (b.archivedAt) label = 'Archived';
  else if (b.justInCaseAt) label = 'Just in case';
  else if (b.snoozedUntil && b.snoozedUntil > now) label = `\u263e ${shortDate(b.snoozedUntil)}`;
  if (label) {
    const pill = document.createElement('span');
    pill.className = 'pill';
    pill.textContent = label;
    m.append(pill);
  }
  item.classList.toggle('archived', !!b.archivedAt || !!b.sentToObsidianAt);
  item.append(t, m);
  return item;
}

function renderAll() {
  const now = Date.now();
  const words = searchWords();
  ui.searchClear.hidden = ui.search.value === '';
  const sorted = blips
    .filter((b) => !b.deletedAt && (words.length === 0 || matchesSearch(b, words)))
    .sort((a, b) => b.createdAt - a.createdAt);
  /** @type {HTMLElement[]} */
  const nodes = sorted.map((b) => listItem(b, now));
  // Matches by meaning from the server, after the text matches and without repeating them.
  const shown = new Set(sorted.map((b) => b.id));
  const byMeaning =
    words.length > 0 && meaning && meaning.q === ui.search.value.trim()
      ? meaning.ids.map((id) => blips.find((b) => b.id === id)).filter((b) => !!b && !b.deletedAt && !shown.has(b.id)).slice(0, MEANING_SHOWN)
      : [];
  if (byMeaning.length > 0) {
    const label = document.createElement('div');
    label.className = 'list-label';
    label.textContent = 'By meaning';
    nodes.push(label, ...byMeaning.map((b) => listItem(/** @type {Blip} */ (b), now)));
  }
  if (nodes.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'list-empty';
    empty.textContent = words.length > 0 ? 'No blips match' : 'No blips yet.';
    nodes.push(empty);
  }
  ui.list.replaceChildren(...nodes);
  if (selected) renderSelect();
}

// ---------- Search by meaning (step 7b) ----------

/** Matches by meaning shown under the text matches. Scores sit close together, so there is no cut-off by score. */
const MEANING_SHOWN = 3;
const MEANING_MIN_CHARS = 3;
/** Waits for a pause in typing, so each word typed is not its own request. */
const MEANING_WAIT_MS = 400;
/** The server gives up on the gateway after 5 s; this covers a server that can't be reached. */
const MEANING_TIMEOUT_MS = 6000;

/** The last search by meaning: the query and the blip ids, best first. @type {{ q: string, ids: string[] } | null} */
let meaning = null;
/** @type {AbortController | null} */
let meaningCtrl = null;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let meaningTimer;

/** Called on every change to the search field: drops the request for the old text and plans one for the new. */
function scheduleMeaning() {
  clearTimeout(meaningTimer);
  meaningCtrl?.abort();
  meaningCtrl = null;
  const q = ui.search.value.trim();
  if (meaning && meaning.q !== q) meaning = null;
  if (q.length < MEANING_MIN_CHARS || meaning?.q === q) return;
  meaningTimer = setTimeout(() => searchMeaning(q), MEANING_WAIT_MS);
}

/** Asks the server; offline or on any failure, All keeps showing the text matches only. @param {string} q */
async function searchMeaning(q) {
  const ctrl = new AbortController();
  meaningCtrl = ctrl;
  try {
    const data = /** @type {{ items?: unknown } | null} */ (
      await fetchJson(`./api/search?q=${encodeURIComponent(q)}&limit=10`, MEANING_TIMEOUT_MS, ctrl.signal)
    );
    if (ctrl.signal.aborted || ui.search.value.trim() !== q) return;
    meaning = { q, ids: parseMatches(data?.items).filter((m) => m.kind === 'blip').map((m) => m.key) };
    if (tab === 'all' && !detailId && ui.viewNew.hidden) {
      const scroll = ui.list.scrollTop;
      renderAll();
      ui.list.scrollTop = scroll;
    }
  } catch {
    // Text matches are already on screen.
  } finally {
    if (meaningCtrl === ctrl) meaningCtrl = null;
  }
}

/**
 * @param {Tab} next
 * @param {{ keepSheet?: boolean }} [opts]  keepSheet leaves an open sheet open, so the import result stays visible.
 */
function showTab(next, { keepSheet = false } = {}) {
  closeComposer();
  closeChat();
  if (!keepSheet) closeSheet();
  selected = null;
  ui.topSelect.hidden = true;
  ui.list.classList.remove('selecting');
  ui.search.disabled = false;
  ui.searchClear.disabled = false;
  ui.searchBox.classList.remove('off');
  detailId = null;
  detailStack = [];
  linkFrom = null;
  ui.topDetail.hidden = true;
  ui.metaMain.append(ui.cardMeta);
  ui.cardMeta.hidden = next !== 'feed';
  ui.backup.hidden = next !== 'all';
  ui.select.hidden = next !== 'all';
  tab = next;
  // The feed blip may have been snoozed or archived from All.
  const shown = blips.find((b) => b.id === currentId);
  if (!shown || !inFeed(shown, Date.now())) currentId = pickRandom(currentId);
  for (const b of ui.tabs) b.classList.toggle('on', b.dataset.tab === tab);
  ui.topMain.hidden = false;
  ui.topNew.hidden = true;
  ui.viewNew.hidden = true;
  ui.viewFeed.hidden = tab !== 'feed';
  ui.viewAll.hidden = tab !== 'all';
  if (tab === 'feed') {
    renderFeed();
    ui.card.scrollTop = 0;
  } else {
    const scroll = ui.list.scrollTop;
    renderAll();
    ui.list.scrollTop = scroll;
  }
}

/**
 * Opens a blip in the feed card, with Back instead of the tabs: from All, or from a Related arrow.
 * @param {string} id
 * @param {{ linkFrom?: string | null, keepStack?: boolean }} [opts]  keepStack: opened on top of another
 *   screen whose place is already on `detailStack`. linkFrom: the blip to offer "Link to this blip" from.
 */
function openDetail(id, { linkFrom: from = null, keepStack = false } = {}) {
  if (!blips.some((b) => b.id === id)) return;
  closeComposer();
  closeChat();
  hideUndo();
  if (!keepStack) detailStack = [];
  detailId = id;
  linkFrom = from;
  const under = detailStack[detailStack.length - 1];
  ui.backLabel.textContent = under?.detailId ? 'Back' : tab === 'all' ? 'All' : 'Feed';
  ui.metaDetail.append(ui.cardMeta);
  ui.cardMeta.hidden = false;
  ui.topMain.hidden = true;
  ui.topDetail.hidden = false;
  ui.viewAll.hidden = true;
  ui.viewFeed.hidden = false;
  renderFeed();
  ui.card.scrollTop = 0;
}

/**
 * The link being saved from New blip, or null while it is plain text.
 * @type {{ url: string, title: string | null, mode: 'soon' | 'jic' } | null}
 */
let newLink = null;
/** The saved blip with the same link, while "Already saved" is showing. @type {Blip | null} */
let dupOf = null;

/**
 * New blip has three faces: plain text, the link version, and "Already saved".
 * @param {'plain' | 'link' | 'dup'} mode
 */
function setNewMode(mode) {
  ui.newPlain.hidden = mode !== 'plain';
  ui.newLink.hidden = mode !== 'link';
  ui.newDup.hidden = mode !== 'dup';
  ui.save.hidden = mode === 'dup';
  ui.dupBtns.hidden = mode !== 'dup';
  ui.newTitle.textContent = mode === 'plain' ? 'New blip' : mode === 'link' ? 'Save link' : 'Already saved';
  ui.save.disabled = mode === 'plain' && ui.newText.value.trim() === '';
}

/** @param {'soon' | 'jic'} mode */
function setLinkMode(mode) {
  if (newLink) newLink.mode = mode;
  for (const b of ui.modes) {
    const on = b.dataset.mode === mode;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
  }
}

/** Turns New blip into the link version. @param {string} url */
function showLinkScreen(url) {
  newLink = { url, title: null, mode: 'soon' };
  ui.linkTitle.textContent = hostOf(url);
  ui.linkUrl.textContent = url;
  ui.linkWhy.value = '';
  setLinkMode('soon');
  setNewMode('link');
  // Keeps the keyboard up when it already is, now for the reason.
  ui.linkWhy.focus();
}

/** "Already saved": the first blip with this link, and a field for the new reason. @param {Blip} blip */
function showDuplicate(blip) {
  dupOf = blip;
  ui.dupTitle.textContent = blipTitle(blip);
  const state = blip.sentToObsidianAt
    ? 'in Obsidian'
    : blip.archivedAt
      ? 'archived'
      : blip.justInCaseAt
        ? 'just in case'
        : 'read soon';
  ui.dupSub.textContent = `${state} \u00b7 saved ${shortDate(blip.createdAt)}`;
  const first = visibleEntries(blip)[0];
  ui.dupEntry.textContent = first ? `\u201c${first.text}\u201d` : '';
  ui.dupWhy.value = ui.linkWhy.value;
  setNewMode('dup');
}

function openNew() {
  closeComposer();
  closeChat();
  closeSheet();
  ui.newText.value = '';
  newLink = null;
  dupOf = null;
  setNewMode('plain');
  ui.topMain.hidden = true;
  ui.viewFeed.hidden = true;
  ui.viewAll.hidden = true;
  ui.topNew.hidden = false;
  ui.viewNew.hidden = false;
  // Focus inside the tap handler, or iOS won't raise the keyboard.
  ui.newText.focus();
}

async function saveNew() {
  if (newLink) {
    // Checked here against the blips on this device, so it works offline.
    const same = findSameLink(newLink.url);
    if (same) showDuplicate(same);
    else await saveLink(ui.linkWhy.value);
    return;
  }
  const text = ui.newText.value.trim();
  if (!text) return;
  // A typed URL gets the link version first, so Read soon or Just in case can be chosen.
  const url = isUrl(text);
  if (url) {
    showLinkScreen(url);
    return;
  }
  await addNew(newBlip(text));
}

/** @param {Blip} blip */
async function addNew(blip) {
  try {
    await saveBlip(blip);
  } catch (err) {
    alert(`Could not save: ${err}`);
    return;
  }
  blips.push(blip);
  if (!currentId) currentId = blip.id;
  closeNew();
}

function closeNew() {
  for (const field of [ui.newText, ui.linkWhy, ui.dupWhy]) field.blur();
  showTab(tab);
}

/** Saves the link as a new blip. The reason, when given, is its first entry. @param {string} why */
async function saveLink(why) {
  if (!newLink) return;
  const now = Date.now();
  const reason = why.trim();
  /** @type {Blip} */
  const blip = {
    ...newBlip(newLink.title ?? newLink.url),
    link: { url: newLink.url, title: newLink.title },
    justInCaseAt: newLink.mode === 'jic' ? now : null,
    entries: reason ? [{ text: reason, at: now }] : [],
  };
  await addNew(blip);
}

/** Adds the new reason to the blip that already has this link, then opens that blip. */
async function addToDuplicate() {
  const blip = dupOf && blips.find((b) => b.id === dupOf?.id);
  if (!blip) return;
  const reason = ui.dupWhy.value.trim();
  if (reason) {
    const now = Date.now();
    if (!(await updateBlip(blip, { entries: [...blip.entries, { text: reason, at: now }] }))) return;
  }
  closeNew();
  openDetail(blip.id);
}

async function next() {
  const blip = currentBlip();
  if (!blip) return;
  const now = Date.now();
  const updated = { ...blip, seenCount: blip.seenCount + 1, lastSeenAt: now, updatedAt: now };
  try {
    await saveBlip(updated);
  } catch (err) {
    alert(`Could not save: ${err}`);
    return;
  }
  replaceBlip(updated);
  currentId = pickRandom(updated.id);
  renderFeed();
  ui.card.scrollTop = 0;
}

// ---------- Export and import ----------

const EXPORT_FORMAT = 'blips-export';
const LAST_EXPORT_KEY = 'blips.lastExportAt';

/** @returns {number | null} */
function lastExportAt() {
  try {
    const v = Number(localStorage.getItem(LAST_EXPORT_KEY));
    return v > 0 ? v : null;
  } catch {
    return null;
  }
}

function renderBackupSheet() {
  const last = lastExportAt();
  if (!last) ui.exportSub.textContent = 'never exported';
  else {
    const days = Math.floor((Date.now() - last) / 86400000);
    ui.exportSub.textContent = `last: ${days === 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`}`;
  }
}

function openBackup() {
  renderBackupSheet();
  ui.backupStatus.textContent = '';
  ui.dim.hidden = false;
  ui.backupSheet.hidden = false;
}

/** Every blip with every field, including archived and sent ones, and every link and chat record. */
async function exportBlips() {
  const now = Date.now();
  const json = JSON.stringify({ format: EXPORT_FORMAT, version: 1, exportedAt: now, blips, links: blipLinks, chats: blipChats }, null, 2);
  const d = new Date(now);
  const name = `blips-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.json`;
  const file = new File([json], name, { type: 'application/json' });
  try {
    if (navigator.canShare?.({ files: [file] })) {
      // iOS: the share sheet, where "Save to Files" stores it.
      await navigator.share({ files: [file] });
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(file);
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    }
  } catch (err) {
    // Closing the share sheet is not an export.
    if (err instanceof DOMException && err.name === 'AbortError') return;
    ui.backupStatus.textContent = `Export failed: ${err}`;
    return;
  }
  try {
    localStorage.setItem(LAST_EXPORT_KEY, String(now));
  } catch {}
  renderBackupSheet();
  ui.backupStatus.textContent = `Exported ${blips.length} blips.`;
}

/**
 * Checks one blip from a file and fills fields that older exports may lack.
 * @param {unknown} raw
 * @returns {Blip | null}
 */
function parseBlip(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const b = /** @type {Record<string, unknown>} */ (raw);
  const num = (/** @type {unknown} */ v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const createdAt = num(b.createdAt);
  const updatedAt = num(b.updatedAt);
  if (typeof b.id !== 'string' || !b.id || typeof b.text !== 'string' || createdAt === null || updatedAt === null) return null;
  if (b.entries !== undefined && !Array.isArray(b.entries)) return null;
  /** @type {Entry[]} */
  const entries = [];
  for (const e of /** @type {unknown[]} */ (b.entries ?? [])) {
    const entry = /** @type {Record<string, unknown> | null} */ (e && typeof e === 'object' ? e : null);
    const at = num(entry?.at);
    if (!entry || typeof entry.text !== 'string' || at === null) return null;
    const deletedAt = num(entry.deletedAt);
    // deletedAt only when set, so entries without it compare equal to the server's copy.
    entries.push(deletedAt === null ? { text: entry.text, at } : { text: entry.text, at, deletedAt });
  }
  /** @type {Link | null} */
  let link = null;
  if (b.link !== undefined && b.link !== null) {
    const l = /** @type {Record<string, unknown> | null} */ (typeof b.link === 'object' ? b.link : null);
    if (!l || typeof l.url !== 'string' || !l.url) return null;
    link = { url: l.url, title: typeof l.title === 'string' && l.title ? l.title : null };
  }
  return {
    id: b.id,
    text: b.text,
    entries,
    createdAt,
    updatedAt,
    seenCount: num(b.seenCount) ?? 0,
    lastSeenAt: num(b.lastSeenAt),
    snoozedUntil: num(b.snoozedUntil),
    archivedAt: num(b.archivedAt),
    sentToObsidianAt: num(b.sentToObsidianAt),
    deletedAt: num(b.deletedAt),
    link,
    justInCaseAt: num(b.justInCaseAt),
  };
}

/**
 * Checks one link record from a sync reply or a file. Mirrors parseLink in server/blips.js.
 * @param {unknown} raw
 * @returns {BlipLink | null}
 */
function parseLink(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const l = /** @type {Record<string, unknown>} */ (raw);
  const num = (/** @type {unknown} */ v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const createdAt = num(l.createdAt);
  const updatedAt = num(l.updatedAt);
  if (typeof l.id !== 'string' || !l.id || typeof l.from !== 'string' || !l.from) return null;
  if ((l.toKind !== 'blip' && l.toKind !== 'note') || typeof l.to !== 'string' || !l.to) return null;
  if (createdAt === null || updatedAt === null) return null;
  return {
    id: l.id,
    from: l.from,
    toKind: l.toKind,
    to: l.to,
    title: typeof l.title === 'string' ? l.title : '',
    why: typeof l.why === 'string' && l.why ? l.why : null,
    createdAt,
    updatedAt,
    deletedAt: num(l.deletedAt),
  };
}

/**
 * Checks one chat record from a sync reply or a file. Mirrors parseChat in server/blips.js, including
 * dropping messages at or before `clearedAt`.
 * @param {unknown} raw
 * @returns {BlipChat | null}
 */
function parseChat(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const c = /** @type {Record<string, unknown>} */ (raw);
  const num = (/** @type {unknown} */ v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const createdAt = num(c.createdAt);
  const updatedAt = num(c.updatedAt);
  if (typeof c.id !== 'string' || !c.id || typeof c.blipId !== 'string' || !c.blipId) return null;
  if (createdAt === null || updatedAt === null) return null;
  if (c.messages !== undefined && !Array.isArray(c.messages)) return null;
  const clearedAt = num(c.clearedAt);
  /** @type {ChatMessage[]} */
  const messages = [];
  for (const v of /** @type {unknown[]} */ (c.messages ?? [])) {
    const m = /** @type {Record<string, unknown> | null} */ (v && typeof v === 'object' ? v : null);
    const at = num(m?.at);
    if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.text !== 'string' || at === null) return null;
    if (clearedAt === null || at > clearedAt) messages.push({ role: m.role, text: m.text, at });
  }
  return {
    id: c.id,
    blipId: c.blipId,
    title: typeof c.title === 'string' ? c.title : '',
    messages: sortMessages(messages),
    appId: typeof c.appId === 'string' && c.appId ? c.appId : null,
    clearedAt,
    createdAt,
    updatedAt,
    deletedAt: num(c.deletedAt),
  };
}

/** By time, with a fixed order for equal times, as in server/blips.js. @param {ChatMessage[]} list */
function sortMessages(list) {
  const key = (/** @type {ChatMessage} */ m) => `${m.role}\n${m.text}`;
  return list.sort((x, y) => x.at - y.at || (key(x) < key(y) ? -1 : key(x) > key(y) ? 1 : 0));
}

/**
 * The merge the server does (mergeChat in server/blips.js), for import: newer wins the title, messages
 * are joined, the later Start over and the earlier delete win.
 * @param {BlipChat} a
 * @param {BlipChat} b
 * @returns {BlipChat}
 */
function mergeChat(a, b) {
  const newer =
    a.updatedAt !== b.updatedAt ? (a.updatedAt > b.updatedAt ? a : b) : JSON.stringify(a) > JSON.stringify(b) ? a : b;
  const cleared = [a.clearedAt, b.clearedAt].filter((t) => typeof t === 'number');
  const clearedAt = cleared.length ? Math.max(...cleared) : null;
  /** @type {Map<string, ChatMessage>} */
  const messages = new Map();
  for (const m of [...a.messages, ...b.messages]) {
    if (clearedAt === null || m.at > clearedAt) messages.set(`${m.at}\n${m.role}\n${m.text}`, m);
  }
  const deleted = [a.deletedAt, b.deletedAt].filter((t) => typeof t === 'number');
  return {
    ...newer,
    messages: sortMessages([...messages.values()]),
    clearedAt,
    deletedAt: deleted.length ? Math.min(...deleted) : null,
  };
}

/**
 * Merges a backup by id: new blips are added, and for a blip on both sides the newer updatedAt wins.
 * Nothing on the phone is removed.
 * @param {File} file
 */
async function importFile(file) {
  /** @type {unknown} */
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    ui.backupStatus.textContent = 'Not a JSON file. Nothing imported.';
    return;
  }
  const d = /** @type {Record<string, unknown> | null} */ (data && typeof data === 'object' ? data : null);
  if (!d || d.format !== EXPORT_FORMAT || !Array.isArray(d.blips)) {
    ui.backupStatus.textContent = 'Not a Blips export. Nothing imported.';
    return;
  }
  /** @type {Blip[]} */
  const incoming = [];
  for (const raw of d.blips) {
    const b = parseBlip(raw);
    if (!b) {
      ui.backupStatus.textContent = 'The file has a broken blip. Nothing imported.';
      return;
    }
    incoming.push(b);
  }
  // Files from before step 7 have no links.
  /** @type {BlipLink[]} */
  const incomingLinks = [];
  for (const raw of Array.isArray(d.links) ? d.links : []) {
    const l = parseLink(raw);
    if (!l) {
      ui.backupStatus.textContent = 'The file has a broken link. Nothing imported.';
      return;
    }
    incomingLinks.push(l);
  }
  // Files from before step 9 have no chats.
  /** @type {BlipChat[]} */
  const incomingChats = [];
  for (const raw of Array.isArray(d.chats) ? d.chats : []) {
    const c = parseChat(raw);
    if (!c) {
      ui.backupStatus.textContent = 'The file has a broken chat. Nothing imported.';
      return;
    }
    incomingChats.push(c);
  }
  const byId = new Map(blips.map((b) => [b.id, b]));
  /** @type {Blip[]} */
  const toWrite = [];
  let added = 0;
  let updated = 0;
  for (const b of incoming) {
    const mine = byId.get(b.id);
    if (!mine) added++;
    else if (b.updatedAt > mine.updatedAt) updated++;
    else continue;
    toWrite.push(b);
    byId.set(b.id, b);
  }
  // Links as sync merges them: the newer wins, and an unlinked link stays unlinked.
  const linksById = new Map(blipLinks.map((l) => [l.id, l]));
  /** @type {BlipLink[]} */
  const linksToWrite = [];
  for (const l of incomingLinks) {
    const mine = linksById.get(l.id);
    const merged = !mine
      ? l
      : {
          ...(l.updatedAt > mine.updatedAt ? l : mine),
          deletedAt: mine.deletedAt && l.deletedAt ? Math.min(mine.deletedAt, l.deletedAt) : (mine.deletedAt ?? l.deletedAt),
        };
    if (mine && JSON.stringify(merged) === JSON.stringify(mine)) continue;
    linksToWrite.push(merged);
    linksById.set(l.id, merged);
  }
  const chatsById = new Map(blipChats.map((c) => [c.id, c]));
  /** @type {BlipChat[]} */
  const chatsToWrite = [];
  for (const c of incomingChats) {
    const mine = chatsById.get(c.id);
    const merged = mine ? mergeChat(mine, c) : c;
    if (mine && JSON.stringify(merged) === JSON.stringify(mine)) continue;
    chatsToWrite.push(merged);
    chatsById.set(c.id, merged);
  }
  try {
    await saveBlips(toWrite);
    if (linksToWrite.length) await saveLinks(linksToWrite);
    if (chatsToWrite.length) await saveChats(chatsToWrite);
  } catch (err) {
    ui.backupStatus.textContent = `Import failed: ${err}.`;
    return;
  }
  blipLinks = [...linksById.values()];
  blipChats = [...chatsById.values()];
  blips = [...byId.values()];
  ui.backupStatus.textContent = `Added ${added}, updated ${updated}, unchanged ${incoming.length - added - updated}.`;
  showTab(tab, { keepSheet: true });
}

// ---------- Sync ----------
// The app sends its pending blips to the server and gets back every blip changed after the last
// change number it saw. The server merges (see server/blips.js), so the app takes the server's copy,
// except for a blip changed here while the request was out: that one stays pending and goes next time.
// Without a server (GitHub Pages, offline) the request fails quietly and the blips wait in `pending`.

/** @typedef {{ serverId: string | null, seq: number }} SyncState */

let syncing = false;
let syncAgain = false;

/** Starts a sync, or queues one if a sync is running. */
function requestSync() {
  if (syncing) {
    syncAgain = true;
    return;
  }
  syncing = true;
  runSync()
    .catch((err) => console.info('Sync skipped:', err))
    .finally(() => {
      syncing = false;
      if (syncAgain) {
        syncAgain = false;
        requestSync();
      }
    });
}

/**
 * The pending blips, links and chats and the sync state, read in one transaction.
 * @returns {Promise<{ state: SyncState, send: Blip[], sendLinks: BlipLink[], sendChats: BlipChat[] }>}
 */
async function readOutbox() {
  const db = await dbPromise;
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE, PENDING, META, LINKS, LINK_PENDING, CHATS, CHAT_PENDING]);
    /** @type {SyncState} */
    let state = { serverId: null, seq: 0 };
    /** @type {Blip[]} */
    const send = [];
    /** @type {BlipLink[]} */
    const sendLinks = [];
    /** @type {BlipChat[]} */
    const sendChats = [];
    const meta = tx.objectStore(META).get('sync');
    meta.onsuccess = () => {
      if (meta.result) state = meta.result;
    };
    /** @param {string} pendingName @param {string} storeName @param {unknown[]} out */
    const collect = (pendingName, storeName, out) => {
      const pending = tx.objectStore(pendingName).getAll();
      pending.onsuccess = () => {
        for (const p of pending.result) {
          const r = tx.objectStore(storeName).get(p.id);
          r.onsuccess = () => {
            if (r.result) out.push(r.result);
          };
        }
      };
    };
    collect(PENDING, STORE, send);
    collect(LINK_PENDING, LINKS, sendLinks);
    collect(CHAT_PENDING, CHATS, sendChats);
    tx.oncomplete = () => resolve({ state, send, sendLinks, sendChats });
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/**
 * Blips, links and chats each: the records sent, the server's records, and where they are kept.
 * @typedef {{ storeName: string, pendingName: string, sent: { id: string, updatedAt: number }[], incoming: { id: string, updatedAt: number }[] }} SyncSide
 */

/**
 * Clears the sent blips and links from their pending stores unless they changed meanwhile, and stores
 * the server's copies. After a reset (first sync, or a new server database) every local blip and link
 * is pending again, so it is sent next time and the server's copy can't replace it unmerged.
 * @param {SyncSide[]} sides
 * @param {SyncState} state
 * @param {boolean} reset
 * @param {Record<string, CopyInfo>} copyInfo  stored whole, replacing the last
 * @returns {Promise<void>}
 */
async function applySync(sides, state, reset, copyInfo) {
  const db = await dbPromise;
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE, PENDING, META, LINKS, LINK_PENDING, CHATS, CHAT_PENDING], 'readwrite');
    tx.objectStore(META).put(state, 'sync');
    tx.objectStore(META).put(copyInfo, 'copies');
    for (const { storeName, pendingName, sent, incoming } of sides) {
      const store = tx.objectStore(storeName);
      const pending = tx.objectStore(pendingName);
      /** @param {Map<string, number>} waiting  id to the updatedAt that is pending */
      const finish = (waiting) => {
        if (!reset) {
          for (const s of sent) {
            if (waiting.get(s.id) !== s.updatedAt) continue;
            pending.delete(s.id);
            waiting.delete(s.id);
          }
        }
        for (const r of incoming) {
          if (!waiting.has(r.id)) store.put(r);
        }
      };
      const req = pending.getAll();
      req.onsuccess = () => {
        /** @type {Map<string, number>} */
        const waiting = new Map(req.result.map((p) => [p.id, p.updatedAt]));
        if (!reset) return finish(waiting);
        const all = store.getAll();
        all.onsuccess = () => {
          for (const r of /** @type {{ id: string, updatedAt: number }[]} */ (all.result)) {
            pending.put({ id: r.id, updatedAt: r.updatedAt });
            waiting.set(r.id, r.updatedAt);
          }
          finish(waiting);
        };
      };
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function runSync() {
  const { state, send, sendLinks, sendChats } = await readOutbox();
  const res = await fetch('./api/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ serverId: state.serverId, since: state.seq, blips: send, links: sendLinks, chats: sendChats }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = /** @type {{ serverId?: unknown, seq?: unknown, blips?: unknown, links?: unknown, chats?: unknown, copies?: unknown }} */ (
    await res.json()
  );
  if (typeof data.serverId !== 'string' || typeof data.seq !== 'number' || !Array.isArray(data.blips)) {
    throw new Error('unexpected reply');
  }
  /** @type {Blip[]} */
  const incoming = [];
  for (const raw of data.blips) {
    const b = parseBlip(raw);
    if (!b) throw new Error('broken blip in reply');
    incoming.push(b);
  }
  // A server from before step 7 has no `links`: the links stay pending until one that does.
  const serverHasLinks = Array.isArray(data.links);
  /** @type {BlipLink[]} */
  const incomingLinks = [];
  for (const raw of serverHasLinks ? /** @type {unknown[]} */ (data.links) : []) {
    const l = parseLink(raw);
    if (!l) throw new Error('broken link in reply');
    incomingLinks.push(l);
  }
  // Likewise a server from before step 9 has no `chats`.
  const serverHasChats = Array.isArray(data.chats);
  /** @type {BlipChat[]} */
  const incomingChats = [];
  for (const raw of serverHasChats ? /** @type {unknown[]} */ (data.chats) : []) {
    const c = parseChat(raw);
    if (!c) throw new Error('broken chat in reply');
    incomingChats.push(c);
  }
  const copyInfo = parseCopies(data.copies);
  const reset = data.serverId !== state.serverId;
  /** @type {SyncSide[]} */
  const sides = [{ storeName: STORE, pendingName: PENDING, sent: send, incoming }];
  if (serverHasLinks) sides.push({ storeName: LINKS, pendingName: LINK_PENDING, sent: sendLinks, incoming: incomingLinks });
  if (serverHasChats) sides.push({ storeName: CHATS, pendingName: CHAT_PENDING, sent: sendChats, incoming: incomingChats });
  await applySync(sides, { serverId: data.serverId, seq: data.seq }, reset, copyInfo);
  const copiesChanged = JSON.stringify(Object.fromEntries(copies)) !== JSON.stringify(copyInfo);
  copies = new Map(Object.entries(copyInfo));
  pollCopies();
  // After a reset every local blip is pending, so send them now.
  if (reset) syncAgain = true;
  // Read back from IndexedDB, not only the records just written: another tab in the same browser
  // shares this database and may already have stored them, so this sync got nothing new.
  const stored = await loadBlips();
  const storedLinks = await loadLinks();
  /** @param {{ id: string }[]} mine @param {{ id: string }[]} theirs */
  const differs = (mine, theirs) => {
    const known = new Map(mine.map((x) => [x.id, JSON.stringify(x)]));
    return theirs.length !== known.size || theirs.some((x) => known.get(x.id) !== JSON.stringify(x));
  };
  const linksChanged = differs(blipLinks, storedLinks);
  const storedChats = await loadChats();
  if (differs(blipChats, storedChats)) {
    blipChats = storedChats;
    renderChat();
  }
  if (copiesChanged || linksChanged || differs(blips, stored)) {
    blipLinks = storedLinks;
    showSynced(stored);
  }
}

/**
 * Checks the copy statuses from a sync reply. Anything malformed is left out.
 * @param {unknown} raw
 * @returns {Record<string, CopyInfo>}
 */
function parseCopies(raw) {
  /** @type {Record<string, CopyInfo>} */
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [id, v] of Object.entries(raw)) {
    const c = /** @type {Record<string, unknown> | null} */ (v && typeof v === 'object' ? v : null);
    if (!c || (c.status !== 'pending' && c.status !== 'saved' && c.status !== 'failed')) continue;
    /** @type {CopyInfo} */
    const info = { status: c.status };
    if (typeof c.reason === 'string') info.reason = c.reason;
    if (typeof c.title === 'string') info.title = c.title;
    if (typeof c.finalUrl === 'string') info.finalUrl = c.finalUrl;
    out[id] = info;
  }
  return out;
}

/** @type {ReturnType<typeof setTimeout> | undefined} */
let copyTimer;
/** While the server is still downloading a copy, sync again shortly, so Read copy appears without a reload. */
function pollCopies() {
  clearTimeout(copyTimer);
  if (![...copies.values()].some((c) => c.status === 'pending')) return;
  copyTimer = setTimeout(() => {
    if (document.visibilityState === 'visible') requestSync();
  }, 10000);
}

/** The copy statuses from the last sync, so Read copy and the redirect check work after a reload. */
async function loadCopies() {
  const db = await dbPromise;
  /** @type {Record<string, CopyInfo> | undefined} */
  const stored = await new Promise((resolve, reject) => {
    const req = db.transaction(META).objectStore(META).get('copies');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  copies = new Map(Object.entries(parseCopies(stored)));
}

/**
 * Replaces the in-memory list with the stored blips and redraws without pulling the screen away:
 * the feed only moves to another blip when its blip left the feed and nothing is open on it.
 * @param {Blip[]} stored
 */
function showSynced(stored) {
  blips = stored;
  if (!ui.viewNew.hidden) return;
  if (detailId) {
    renderFeed();
    return;
  }
  if (tab === 'all') {
    const scroll = ui.list.scrollTop;
    renderAll();
    ui.list.scrollTop = scroll;
    return;
  }
  const shown = blips.find((b) => b.id === currentId);
  const busy = !ui.composer.hidden || !ui.sheet.hidden || !ui.dlg.hidden || !ui.chat.hidden;
  if (!busy && (!shown || !inFeed(shown, Date.now()))) {
    currentId = pickRandom(currentId);
    renderFeed();
    ui.card.scrollTop = 0;
  } else {
    renderFeed();
  }
}

// ---------- Wiring ----------

for (const b of ui.tabs) {
  b.addEventListener('click', () => {
    const next = b.dataset.tab === 'all' ? 'all' : 'feed';
    // A search lasts while All is open, and through opening a blip and coming Back, but not past leaving the tab.
    if (next !== tab) {
      ui.search.value = '';
      scheduleMeaning();
    }
    showTab(next);
  });
}
ui.search.addEventListener('input', () => {
  scheduleMeaning();
  renderAll();
  ui.list.scrollTop = 0;
});
ui.search.addEventListener('keydown', (e) => {
  // The results are already on screen, so Search on the keyboard only closes it.
  if (e.key === 'Enter' && !e.isComposing) {
    e.preventDefault();
    ui.search.blur();
  }
});
ui.searchClear.addEventListener('click', () => {
  ui.search.value = '';
  scheduleMeaning();
  renderAll();
  ui.list.scrollTop = 0;
});
ui.plus.addEventListener('click', openNew);
ui.cancel.addEventListener('click', closeNew);
ui.save.addEventListener('click', saveNew);
ui.newText.addEventListener('input', (e) => {
  ui.save.disabled = ui.newText.value.trim() === '';
  // Pasting a URL on its own turns the screen into the link version. Typing one waits for Save.
  const kind = e instanceof InputEvent ? e.inputType : '';
  if (kind !== 'insertFromPaste' && kind !== 'insertFromDrop') return;
  const url = isUrl(ui.newText.value);
  if (url) showLinkScreen(url);
});
// The keyboard covers the home-indicator gap, so the Save pill can sit closer to it, as the composer does.
for (const field of [ui.newText, ui.linkWhy, ui.dupWhy]) {
  field.addEventListener('focus', () => document.body.classList.add('typing'));
  field.addEventListener('blur', () => {
    if (ui.composer.hidden) document.body.classList.remove('typing');
  });
}
for (const b of ui.modes) b.addEventListener('click', () => setLinkMode(b.dataset.mode === 'jic' ? 'jic' : 'soon'));
ui.dupAdd.addEventListener('click', addToDuplicate);
ui.dupSeparate.addEventListener('click', () => saveLink(ui.dupWhy.value));
ui.newText.addEventListener('keydown', (e) => {
  // A blip is one line of text (it becomes a note title in step 3), so Enter saves.
  if (e.key === 'Enter' && !e.isComposing) {
    e.preventDefault();
    saveNew();
  }
});
ui.next.addEventListener('click', next);

ui.snooze.addEventListener('click', openSheet);
ui.restore.addEventListener('click', restore);
// Back goes to the blip a Related arrow was tapped on, or else to the tab underneath.
ui.back.addEventListener('click', () => {
  const under = detailStack.pop();
  if (under?.detailId && blips.some((b) => b.id === under.detailId)) {
    openDetail(under.detailId, { linkFrom: under.linkFrom, keepStack: true });
  } else showTab(tab);
});
ui.list.addEventListener('click', (e) => {
  const item = e.target instanceof Element ? e.target.closest('.item') : null;
  if (!(item instanceof HTMLElement) || !item.dataset.id) return;
  if (selected) toggleSelected(item.dataset.id);
  else openDetail(item.dataset.id);
});
ui.dim.addEventListener('click', closeSheet);
ui.backup.addEventListener('click', openBackup);
ui.select.addEventListener('click', startSelect);
ui.selectCancel.addEventListener('click', endSelect);
ui.deleteBtn.addEventListener('click', deleteSelected);
ui.exportBtn.addEventListener('click', exportBlips);
ui.importBtn.addEventListener('click', () => ui.importFile.click());
ui.importFile.addEventListener('change', () => {
  const file = ui.importFile.files?.[0];
  ui.importFile.value = '';
  if (file) importFile(file);
});
for (const opt of ui.snoozeOpts) {
  opt.addEventListener('click', () => snooze(/** @type {SnoozeLength} */ (opt.dataset.snooze)));
}
ui.archive.addEventListener('click', archive);
ui.jic.addEventListener('click', toggleJustInCase);
ui.undo.addEventListener('click', undoLast);
ui.obsidian.addEventListener('click', sendToObsidian);

ui.addEntry.addEventListener('click', openComposer);
ui.entrySave.addEventListener('click', saveEntry);
ui.entryText.addEventListener('input', sizeEntryText);
// Closing the keyboard closes the composer and keeps the draft. The delay lets a tap on Save land first.
ui.entryText.addEventListener('blur', () => {
  setTimeout(() => {
    if (document.activeElement !== ui.entryText) closeComposer();
  }, 150);
});
// iOS keeps the keyboard up when a non-input is tapped, so tapping the card closes it.
ui.card.addEventListener('click', () => {
  if (!ui.composer.hidden) ui.entryText.blur();
});

// Stop iOS from dragging the whole page when a drag starts outside a scrollable area.
document.addEventListener(
  'touchmove',
  (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target?.closest('.card, .list, textarea, .cpane, .cscroll')) e.preventDefault();
  },
  { passive: false },
);

// Size the app to the visible area, so the composer sits on top of the iOS keyboard.
const vv = window.visualViewport;
function fitViewport() {
  if (!vv) return;
  const root = document.documentElement.style;
  root.setProperty('--app-h', `${vv.height}px`);
  root.setProperty('--app-top', `${vv.offsetTop}px`);
  placeChat();
}
vv?.addEventListener('resize', fitViewport);
vv?.addEventListener('scroll', fitViewport);

async function start() {
  try {
    blips = await loadBlips();
    blipLinks = await loadLinks();
    blipChats = await loadChats();
    await loadCopies();
  } catch (err) {
    alert(`Could not open the database: ${err}`);
  }
  currentId = pickRandom(null);
  showTab('feed');
  requestSync();
}

window.addEventListener('online', requestSync);
// On the phone, opening the app usually brings it back from the background rather than loading it.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') requestSync();
});
// On the Mac, switching between two windows that are both on screen changes focus, not visibility.
window.addEventListener('focus', requestSync);

start();

// Ask the browser not to evict the data under storage pressure.
navigator.storage?.persist?.();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch((err) => console.warn('Service worker failed', err));
}
