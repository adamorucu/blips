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
 * @property {number | null} deletedAt  hidden everywhere, but kept so a backup or sync can carry the delete
 */

/** @typedef {'feed' | 'all'} Tab */
/** @typedef {'day' | 'week' | 'month'} SnoozeLength */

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
/** The blip opened from All, or null when the feed is showing. @type {string | null} */
let detailId = null;
/** Ids ticked in All while choosing blips to delete, or null when not choosing. @type {Set<string> | null} */
let selected = null;

/**
 * @param {Blip} b
 * @param {number} now
 */
function inFeed(b, now) {
  return !b.deletedAt && !b.archivedAt && !b.sentToObsidianAt && !(b.snoozedUntil && b.snoozedUntil > now);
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
    deletedAt: null,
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
  if (noteTitle(blip.text) !== blip.text.trim()) lines.push(blip.text.trim(), '');
  for (const entry of blip.entries) {
    const date = new Date(entry.at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
    // Indent later lines so a multi-line entry stays one list item.
    lines.push(`- ${date}: ${entry.text.replace(/\n/g, '\n  ')}`);
  }
  return lines.join('\n');
}

/** @param {Blip} blip */
function obsidianUrl(blip) {
  const file = `+inbox/${noteTitle(blip.text)}`;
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
  entrySave: el('entry-save', HTMLButtonElement),
  next: el('next', HTMLButtonElement),
  snooze: el('snooze', HTMLButtonElement),
  dim: el('dim', HTMLDivElement),
  sheet: el('sheet', HTMLDivElement),
  snoozeOpts: /** @type {HTMLButtonElement[]} */ ([...document.querySelectorAll('[data-snooze]')]),
  archive: el('archive', HTMLButtonElement),
  toast: el('toast', HTMLDivElement),
  toastText: el('toast-text', HTMLSpanElement),
  obsidian: el('obsidian', HTMLAnchorElement),
  undo: el('undo', HTMLButtonElement),
  list: el('list', HTMLDivElement),
  newText: el('new-text', HTMLTextAreaElement),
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
  if (blip) {
    ui.cardText.textContent = blip.text;
    ui.cardEntries.replaceChildren(
      ...blip.entries.map((entry) => {
        const e = document.createElement('div');
        e.className = 'e';
        const date = document.createElement('i');
        date.textContent = shortDate(entry.at);
        e.append(date, entry.text);
        return e;
      }),
    );
    let meta = `captured ${shortDate(blip.createdAt)}\nseen ${blip.seenCount}\u00d7`;
    if (blip.sentToObsidianAt) meta += ' \u00b7 in Obsidian';
    else if (blip.archivedAt) meta += ' \u00b7 archived';
    else if (blip.snoozedUntil && blip.snoozedUntil > Date.now()) meta += ` \u00b7 \u263e ${shortDate(blip.snoozedUntil)}`;
    ui.cardMeta.textContent = meta;
  } else {
    ui.cardText.textContent = blips.length ? 'Nothing in the feed right now.' : 'No blips yet. Tap + to add one.';
    ui.cardEntries.replaceChildren();
    ui.cardMeta.textContent = '';
  }
  ui.next.disabled = !blip;
  ui.next.hidden = !!detailId;
  ui.addEntry.disabled = !blip;
  ui.snooze.disabled = !blip;
  // Kept up to date on every render, so the tap itself follows the link.
  if (blip) ui.obsidian.href = obsidianUrl(blip);
  else ui.obsidian.removeAttribute('href');
}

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
  ui.controls.hidden = true;
  ui.composer.hidden = false;
  document.body.classList.add('typing');
  ui.entryText.value = draft.text;
  sizeEntryText();
  // Focus inside the tap handler, or iOS won't raise the keyboard.
  ui.entryText.focus();
}

function closeComposer() {
  if (ui.composer.hidden) return;
  draft.text = ui.entryText.value;
  ui.composer.hidden = true;
  ui.controls.hidden = false;
  document.body.classList.remove('typing');
  ui.entryText.blur();
}

async function saveEntry() {
  const text = ui.entryText.value.trim();
  const blip = currentBlip();
  if (!text || !blip) return;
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
}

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
 * The last archive or send from the feed, or delete from All, which Undo reverts.
 * @typedef {'archivedAt' | 'sentToObsidianAt' | 'deletedAt'} UndoField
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
    field === 'archivedAt' ? 'Archived' : field === 'sentToObsidianAt' ? 'Sent to Obsidian' : `Deleted ${ids.length}`;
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

function renderAll() {
  const now = Date.now();
  const sorted = blips.filter((b) => !b.deletedAt).sort((a, b) => b.createdAt - a.createdAt);
  const nodes = sorted.map((b) => {
    const item = document.createElement('div');
    item.className = 'item';
    item.dataset.id = b.id;
    const t = document.createElement('div');
    t.className = 't';
    t.textContent = b.text;
    const m = document.createElement('div');
    m.className = 'm';
    const date = document.createElement('span');
    date.textContent = relativeDay(b.createdAt);
    m.append(date);
    let label = '';
    if (b.sentToObsidianAt) label = '\u25c6 in Obsidian';
    else if (b.archivedAt) label = 'Archived';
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
  });
  if (nodes.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'list-empty';
    empty.textContent = 'No blips yet.';
    nodes.push(empty);
  }
  ui.list.replaceChildren(...nodes);
  if (selected) renderSelect();
}

/**
 * @param {Tab} next
 * @param {{ keepSheet?: boolean }} [opts]  keepSheet leaves an open sheet open, so the import result stays visible.
 */
function showTab(next, { keepSheet = false } = {}) {
  closeComposer();
  if (!keepSheet) closeSheet();
  selected = null;
  ui.topSelect.hidden = true;
  ui.list.classList.remove('selecting');
  detailId = null;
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

/** Opens a blip from All in the feed card, with Back instead of the tabs. @param {string} id */
function openDetail(id) {
  if (!blips.some((b) => b.id === id)) return;
  hideUndo();
  detailId = id;
  ui.metaDetail.append(ui.cardMeta);
  ui.cardMeta.hidden = false;
  ui.topMain.hidden = true;
  ui.topDetail.hidden = false;
  ui.viewAll.hidden = true;
  ui.viewFeed.hidden = false;
  renderFeed();
  ui.card.scrollTop = 0;
}

function openNew() {
  closeComposer();
  closeSheet();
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

/** Every blip with every field, including archived and sent ones. */
async function exportBlips() {
  const now = Date.now();
  const json = JSON.stringify({ format: EXPORT_FORMAT, version: 1, exportedAt: now, blips }, null, 2);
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
    entries.push({ text: entry.text, at });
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
  };
}

/**
 * Writes many blips in one transaction, so a failed import writes nothing.
 * @param {Blip[]} list
 * @returns {Promise<void>}
 */
async function saveBlips(list) {
  const db = await dbPromise;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    for (const b of list) store.put(b);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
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
  try {
    await saveBlips(toWrite);
  } catch (err) {
    ui.backupStatus.textContent = `Import failed: ${err}. Nothing imported.`;
    return;
  }
  blips = [...byId.values()];
  ui.backupStatus.textContent = `Added ${added}, updated ${updated}, unchanged ${incoming.length - added - updated}.`;
  showTab(tab, { keepSheet: true });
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

ui.snooze.addEventListener('click', openSheet);
ui.restore.addEventListener('click', restore);
ui.back.addEventListener('click', () => showTab('all'));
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
    if (!target?.closest('.card, .list, textarea')) e.preventDefault();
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
}
vv?.addEventListener('resize', fitViewport);
vv?.addEventListener('scroll', fitViewport);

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
