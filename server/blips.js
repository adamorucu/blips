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

/** @param {DatabaseSync} db */
export function setup(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS blips (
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
 * Stores the device's blips, then returns every blip changed after `since`, including the merged
 * versions of the ones just sent. A device that knows a different server id gets everything.
 * @param {DatabaseSync} db
 * @param {{ serverId: string | null, since: number, blips: Blip[] }} req
 * @returns {{ serverId: string, seq: number, blips: Blip[] }}
 */
export function sync(db, req) {
  const serverId = /** @type {{ value: string }} */ (db.prepare("SELECT value FROM meta WHERE key = 'serverId'").get()).value;
  const getOne = db.prepare('SELECT data FROM blips WHERE id = ?');
  const put = db.prepare(
    'INSERT INTO blips (id, updatedAt, seq, data) VALUES (?, ?, ?, ?) ' +
      'ON CONFLICT (id) DO UPDATE SET updatedAt = excluded.updatedAt, seq = excluded.seq, data = excluded.data',
  );
  const maxSeq = () => /** @type {{ s: number }} */ (db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM blips').get()).s;

  // Sent blips whose stored copy differs from what the device has. They go back even when their
  // `seq` is not after `since` (the server's copy was already newer, so nothing was written),
  // or the device would keep its older copy once it clears them from pending.
  /** @type {Map<string, Blip>} */
  const differ = new Map();
  db.exec('BEGIN');
  try {
    let seq = maxSeq();
    for (const incoming of req.blips) {
      const row = /** @type {{ data: string } | undefined} */ (getOne.get(incoming.id));
      const stored = row ? parseBlip(JSON.parse(row.data)) : null;
      const merged = stored ? mergeBlip(stored, incoming) : incoming;
      const data = JSON.stringify(merged);
      if (data !== JSON.stringify(incoming)) differ.set(merged.id, merged);
      if (row && row.data === data) continue;
      put.run(merged.id, merged.updatedAt, ++seq, data);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const since = req.serverId === serverId ? req.since : 0;
  const rows = /** @type {{ data: string }[]} */ (db.prepare('SELECT data FROM blips WHERE seq > ? ORDER BY seq').all(since));
  // parseBlip fills fields added after a row was written, as the app does.
  const blips = rows.map((r) => /** @type {Blip} */ (parseBlip(JSON.parse(r.data))));
  for (const b of blips) differ.delete(b.id);
  return { serverId, seq: maxSeq(), blips: [...blips, ...differ.values()] };
}
