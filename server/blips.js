// @ts-check
// Blip storage and sync. Each blip is stored whole as JSON, with a change number (`seq`)
// that goes up by one on every write. A device asks for everything after the last `seq` it saw,
// so sync doesn't depend on device clocks agreeing. Clocks only decide which version of a blip wins.

import { randomUUID } from 'node:crypto';

/** @typedef {import('node:sqlite').DatabaseSync} DatabaseSync */

/**
 * Same shape as the `Blip` typedef in app.js.
 * @typedef {Object} Entry
 * @property {string} text
 * @property {number} at
 * @property {number | null} [deletedAt]
 *
 * @typedef {Object} Blip
 * @property {string} id
 * @property {string} text
 * @property {Entry[]} entries
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {number} seenCount
 * @property {number | null} lastSeenAt
 * @property {number | null} snoozedUntil
 * @property {number | null} archivedAt
 * @property {number | null} sentToObsidianAt
 * @property {number | null} deletedAt
 * @property {Link | null} link
 * @property {number | null} justInCaseAt
 *
 * @typedef {Object} Link
 * @property {string} url
 * @property {string | null} title
 */

/**
 * A link from a blip to another blip or a vault note (step 7). Its own record, not part of the blip,
 * synced like blips. Same shape as the `BlipLink` typedef in app.js. Unlinking sets `deletedAt`, and a
 * deleted link stays deleted; linking the same item again makes a new record.
 * @typedef {Object} BlipLink
 * @property {string} id
 * @property {string} from  blip id
 * @property {'blip' | 'note'} toKind
 * @property {string} to  blip id, or note path relative to the vault (`notes/X.md`)
 * @property {string} title  display title when linked
 * @property {string | null} why
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {number | null} deletedAt
 */

/**
 * A chat with Claude about a blip (step 9). Its own record, synced like links. Only the devices write
 * chats; the server merges them. Same shape as the `BlipChat` typedef in app.js.
 * @typedef {Object} ChatMessage
 * @property {'user' | 'assistant'} role
 * @property {string} text
 * @property {number} at
 *
 * @typedef {Object} BlipChat
 * @property {string} id
 * @property {string} blipId
 * @property {string} title
 * @property {ChatMessage[]} messages
 * @property {string | null} appId  the app made in this chat (step 9b)
 * @property {number | null} clearedAt  Start over: messages at or before it are gone on every device
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {number | null} deletedAt
 */

/** @param {DatabaseSync} db */
export function setup(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS blips (
      id TEXT PRIMARY KEY,
      updatedAt INTEGER NOT NULL,
      seq INTEGER NOT NULL UNIQUE,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS links (
      id TEXT PRIMARY KEY,
      updatedAt INTEGER NOT NULL,
      seq INTEGER NOT NULL UNIQUE,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chats (
      id TEXT PRIMARY KEY,
      updatedAt INTEGER NOT NULL,
      seq INTEGER NOT NULL UNIQUE,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  // A new database gets a new id, so devices notice a reset and send all their blips again.
  db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run('serverId', randomUUID());
}

/**
 * Checks one blip from a request and puts its fields in a fixed order, so stored JSON compares equal.
 * Mirrors parseBlip in app.js.
 * @param {unknown} raw
 * @returns {Blip | null}
 */
export function parseBlip(raw) {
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
    // deletedAt only when set, so entries without it compare equal to the app's copy.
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
 * The newer `updatedAt` wins every field except `entries`, which are merged by `at` and text,
 * so an entry added on two devices is never lost. An entry deleted on either side stays deleted,
 * with the earlier `deletedAt`, so every device ends with the same result.
 * Equal `updatedAt` picks the same side on every device.
 * @param {Blip} a
 * @param {Blip} b
 * @returns {Blip}
 */
export function mergeBlip(a, b) {
  const newer =
    a.updatedAt !== b.updatedAt ? (a.updatedAt > b.updatedAt ? a : b) : JSON.stringify(a) > JSON.stringify(b) ? a : b;
  /** @type {Map<string, Entry>} */
  const entries = new Map();
  for (const e of [...a.entries, ...b.entries]) {
    const key = `${e.at}\n${e.text}`;
    const times = [entries.get(key)?.deletedAt, e.deletedAt].filter((t) => typeof t === 'number');
    entries.set(key, times.length ? { text: e.text, at: e.at, deletedAt: Math.min(...times) } : { text: e.text, at: e.at });
  }
  return { ...newer, entries: [...entries.values()].sort((x, y) => x.at - y.at) };
}

/**
 * Checks one link record from a request and puts its fields in a fixed order. Mirrors parseLink in app.js.
 * @param {unknown} raw
 * @returns {BlipLink | null}
 */
export function parseLink(raw) {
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
 * The newer `updatedAt` wins, except that a link deleted on either side stays deleted, with the
 * earlier `deletedAt`, so a device that still has it live can't bring it back.
 * @param {BlipLink} a
 * @param {BlipLink} b
 * @returns {BlipLink}
 */
export function mergeLink(a, b) {
  const newer =
    a.updatedAt !== b.updatedAt ? (a.updatedAt > b.updatedAt ? a : b) : JSON.stringify(a) > JSON.stringify(b) ? a : b;
  const times = [a.deletedAt, b.deletedAt].filter((t) => typeof t === 'number');
  return { ...newer, deletedAt: times.length ? Math.min(...times) : null };
}

/**
 * Checks one chat record from a request and puts its fields in a fixed order. Mirrors parseChat in app.js.
 * Messages at or before `clearedAt` are dropped here too, so a stale copy can't carry them.
 * @param {unknown} raw
 * @returns {BlipChat | null}
 */
export function parseChat(raw) {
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

/** By time, with a fixed order for equal times, so every device lists them the same. @param {ChatMessage[]} list */
function sortMessages(list) {
  const key = (/** @type {ChatMessage} */ m) => `${m.role}\n${m.text}`;
  return list.sort((x, y) => x.at - y.at || (key(x) < key(y) ? -1 : key(x) > key(y) ? 1 : 0));
}

/**
 * The newer `updatedAt` wins the title and app. Messages are merged by time, role and text, so a
 * message added on two devices is never lost. Start over keeps the later `clearedAt` and drops every
 * message at or before it, so a device that still has the old messages can't bring them back.
 * A chat deleted on either side stays deleted, with the earlier `deletedAt`.
 * @param {BlipChat} a
 * @param {BlipChat} b
 * @returns {BlipChat}
 */
export function mergeChat(a, b) {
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
 * Stores the device's blips, links and chats, then returns every record changed after `since`,
 * including the merged versions of the ones just sent. A device that knows a different server id
 * gets everything. All three share one change number, so one `seq` covers them.
 * A request without `links` (an app from before step 7) or `chats` (before step 9) syncs the rest as before.
 * @param {DatabaseSync} db
 * @param {{ serverId: string | null, since: number, blips: Blip[], links?: BlipLink[], chats?: BlipChat[] }} req
 * @returns {{ serverId: string, seq: number, blips: Blip[], links: BlipLink[], chats: BlipChat[] }}
 */
export function sync(db, req) {
  const serverId = /** @type {{ value: string }} */ (db.prepare("SELECT value FROM meta WHERE key = 'serverId'").get()).value;
  const maxSeq = () =>
    /** @type {{ s: number }} */ (
      db
        .prepare(
          'SELECT MAX(COALESCE((SELECT MAX(seq) FROM blips), 0), COALESCE((SELECT MAX(seq) FROM links), 0), ' +
            'COALESCE((SELECT MAX(seq) FROM chats), 0)) AS s',
        )
        .get()
    ).s;

  let seq = 0;
  /**
   * Writes the sent records whose merge changed the stored row. Returns the sent records whose
   * stored copy differs from what the device has. They go back even when their `seq` is not after
   * `since` (the server's copy was already newer, so nothing was written), or the device would keep
   * its older copy once it clears them from pending.
   * @template {{ id: string, updatedAt: number }} T
   * @param {'blips' | 'links' | 'chats'} table
   * @param {T[]} sent
   * @param {(raw: unknown) => T | null} parse
   * @param {(a: T, b: T) => T} merge
   * @returns {Map<string, T>}
   */
  const store = (table, sent, parse, merge) => {
    const getOne = db.prepare(`SELECT data FROM ${table} WHERE id = ?`);
    const put = db.prepare(
      `INSERT INTO ${table} (id, updatedAt, seq, data) VALUES (?, ?, ?, ?) ` +
        'ON CONFLICT (id) DO UPDATE SET updatedAt = excluded.updatedAt, seq = excluded.seq, data = excluded.data',
    );
    /** @type {Map<string, T>} */
    const differ = new Map();
    for (const incoming of sent) {
      const row = /** @type {{ data: string } | undefined} */ (getOne.get(incoming.id));
      const stored = row ? parse(JSON.parse(row.data)) : null;
      const merged = stored ? merge(stored, incoming) : incoming;
      const data = JSON.stringify(merged);
      if (data !== JSON.stringify(incoming)) differ.set(merged.id, merged);
      if (row && row.data === data) continue;
      put.run(merged.id, merged.updatedAt, ++seq, data);
    }
    return differ;
  };

  /** @type {Map<string, Blip>} */
  let blipsDiffer;
  /** @type {Map<string, BlipLink>} */
  let linksDiffer;
  /** @type {Map<string, BlipChat>} */
  let chatsDiffer;
  db.exec('BEGIN');
  try {
    seq = maxSeq();
    blipsDiffer = store('blips', req.blips, parseBlip, mergeBlip);
    linksDiffer = store('links', req.links ?? [], parseLink, mergeLink);
    chatsDiffer = store('chats', req.chats ?? [], parseChat, mergeChat);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const since = req.serverId === serverId ? req.since : 0;
  /**
   * @template T
   * @param {'blips' | 'links' | 'chats'} table
   * @param {(raw: unknown) => T | null} parse
   * @param {Map<string, T & { id: string }>} differ
   */
  const changed = (table, parse, differ) => {
    const rows = /** @type {{ data: string }[]} */ (db.prepare(`SELECT data FROM ${table} WHERE seq > ? ORDER BY seq`).all(since));
    // parse fills fields added after a row was written, as the app does.
    const out = rows.map((r) => /** @type {T & { id: string }} */ (parse(JSON.parse(r.data))));
    for (const x of out) differ.delete(x.id);
    return [...out, ...differ.values()];
  };
  return {
    serverId,
    seq: maxSeq(),
    blips: changed('blips', parseBlip, blipsDiffer),
    links: changed('links', parseLink, linksDiffer),
    chats: changed('chats', parseChat, chatsDiffer),
  };
}
