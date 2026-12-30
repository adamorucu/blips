// @ts-check
// The embedding index behind related items and search by meaning (steps 7 and 7b).
// Vault notes (`<BLIPS_VAULT>/notes/**/*.md`) and blips that aren't deleted each get one vector,
// stored in the `embeddings` table and held in memory for lookups. Only this module reads the vault,
// and it never writes there.
// A row is embedded again only when the hash of its text or the model changes. Notes are scanned on
// start and every `scanMs`; blips are queued after each sync and embedded a few seconds later, so a
// burst of edits is one request. The same scan also re-checks every blip, which picks up copy titles
// that arrive after the sync. A failed request leaves the rows as they are; the next scan or sync tries again.

import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { parseBlip } from './blips.js';

/** @typedef {import('node:sqlite').DatabaseSync} DatabaseSync */
/** @typedef {import('./blips.js').Blip} Blip */
/** @typedef {ReturnType<typeof import('./embeddings.js').createEmbedder>} Embedder */
/** @typedef {ReturnType<typeof import('./copies.js').createCopies>} Copies */
/** @typedef {'note' | 'blip'} Kind */

/**
 * One row, as held in memory. `vec` is scaled to length 1, so cosine is a dot product.
 * @typedef {{ kind: Kind, key: string, model: string, hash: string, vec: Float32Array }} Item
 */

/** What the API returns per match. @typedef {{ kind: Kind, key: string, title: string, score: number }} Match */

// Texts per embed call, so a long first scan saves its progress as it goes (embeddings.js splits
// each call into requests of BLIPS_EMBED_BATCH texts).
const CHUNK = 32;
const BLIP_DELAY_MS = 3000;
const TITLE_CHARS = 80;

/**
 * @param {DatabaseSync} db
 * @param {Copies} copies
 * @param {Embedder} embedder
 * @param {{ vault: string, scanMs: number }} opts
 */
export function createIndex(db, copies, embedder, { vault, scanMs }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS embeddings (
      kind TEXT NOT NULL,
      key TEXT NOT NULL,
      model TEXT NOT NULL,
      hash TEXT NOT NULL,
      vector BLOB NOT NULL,
      updatedAt INTEGER NOT NULL,
      PRIMARY KEY (kind, key)
    );
  `);
  const putRow = db.prepare(
    'INSERT INTO embeddings (kind, key, model, hash, vector, updatedAt) VALUES (?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT (kind, key) DO UPDATE SET model = excluded.model, hash = excluded.hash, vector = excluded.vector, updatedAt = excluded.updatedAt',
  );
  const delRow = db.prepare('DELETE FROM embeddings WHERE kind = ? AND key = ?');
  const notesDir = join(vault, 'notes');

  /** @type {Map<string, Item>} keyed by `${kind}\n${key}` */
  const items = new Map();
  const id = (/** @type {Kind} */ kind, /** @type {string} */ key) => `${kind}\n${key}`;
  for (const r of /** @type {{ kind: Kind, key: string, model: string, hash: string, vector: Uint8Array }[]} */ (
    db.prepare('SELECT kind, key, model, hash, vector FROM embeddings').all()
  )) {
    const bytes = r.vector.slice();
    items.set(id(r.kind, r.key), { kind: r.kind, key: r.key, model: r.model, hash: r.hash, vec: unit(new Float32Array(bytes.buffer)) });
  }

  /** Note titles by key, from the last scan. @type {Map<string, string>} */
  const noteTitles = new Map();
  let pendingNotes = 0;
  /** @type {Set<string>} */
  const queued = new Set();
  let pendingBlips = 0;
  /** @type {number | null} */
  let lastScanAt = null;
  /** @type {number | null} */
  let lastScanMs = null;
  /** @type {string | null} */
  let lastError = null;
  /** @type {number | null} */
  let lastErrorAt = null;
  // True from the first failure until a request works again, so a burst is logged once.
  let failing = false;
  /** @type {NodeJS.Timeout | null} */
  let blipTimer = null;

  // One job at a time, so a scan and a blip batch never embed the same row twice at once.
  /** @type {Promise<void>} */
  let chain = Promise.resolve();
  /** @param {() => Promise<void>} job */
  function run(job) {
    chain = chain.then(job).catch((err) => console.error('index: unexpected error', err));
    return chain;
  }

  /** @param {unknown} err */
  function failed(err) {
    lastError = err instanceof Error ? err.message : String(err);
    lastErrorAt = Date.now();
    if (!failing) console.error(`index: embedding failed, will try again on the next scan or sync: ${lastError}`);
    failing = true;
  }

  /**
   * Embeds the texts and stores a row for each, in chunks, so earlier chunks stay saved if a later one fails.
   * @param {Kind} kind
   * @param {{ key: string, text: string, hash: string }[]} todo
   * @param {(n: number) => void} [onChunk] called with the size of each saved chunk
   * @returns {Promise<boolean>} false when a request failed
   */
  async function embedAndStore(kind, todo, onChunk) {
    for (let i = 0; i < todo.length; i += CHUNK) {
      const part = todo.slice(i, i + CHUNK);
      /** @type {number[][]} */
      let vecs;
      try {
        vecs = await embedder.embed(part.map((t) => t.text));
      } catch (err) {
        failed(err);
        return false;
      }
      failing = false;
      const now = Date.now();
      part.forEach((t, j) => {
        const f32 = Float32Array.from(vecs[j]);
        putRow.run(kind, t.key, embedder.model, t.hash, new Uint8Array(f32.buffer), now);
        items.set(id(kind, t.key), { kind, key: t.key, model: embedder.model, hash: t.hash, vec: unit(f32) });
      });
      onChunk?.(part.length);
    }
    return true;
  }

  /** @param {Kind} kind @param {string} key */
  function remove(kind, key) {
    if (!items.delete(id(kind, key))) return;
    delRow.run(kind, key);
  }

  /** @param {Kind} kind @param {string} key @param {string} hash */
  const stale = (kind, key, hash) => {
    const it = items.get(id(kind, key));
    return !it || it.hash !== hash || it.model !== embedder.model;
  };

  async function scanNotes() {
    const started = Date.now();
    /** @type {string[]} */
    let files;
    try {
      const entries = await readdir(notesDir, { recursive: true, withFileTypes: true });
      files = entries.filter((d) => d.isFile() && d.name.endsWith('.md')).map((d) => join(d.parentPath, d.name));
    } catch (err) {
      // A missing vault keeps the rows: it is more likely unmounted than emptied.
      lastError = `could not read ${notesDir}: ${err instanceof Error ? err.message : err}`;
      lastErrorAt = Date.now();
      console.error(`index: ${lastError}`);
      return;
    }
    /** @type {{ key: string, text: string, hash: string }[]} */
    const todo = [];
    /** @type {Set<string>} */
    const seen = new Set();
    for (const file of files) {
      const key = relative(vault, file).split(sep).join('/');
      /** @type {string} */
      let raw;
      try {
        raw = await readFile(file, 'utf8');
      } catch {
        continue; // removed between readdir and here; the next scan cleans up
      }
      seen.add(key);
      const title = basename(file, '.md');
      noteTitles.set(key, title);
      const text = `${title}\n\n${stripFrontmatter(raw)}`.trim();
      const hash = sha(text);
      if (stale('note', key, hash)) todo.push({ key, text, hash });
    }
    for (const it of [...items.values()]) {
      if (it.kind === 'note' && !seen.has(it.key)) {
        remove('note', it.key);
        noteTitles.delete(it.key);
      }
    }
    pendingNotes = todo.length;
    if (todo.length && embedder.ready) {
      await embedAndStore('note', todo, (n) => (pendingNotes -= n));
    }
    lastScanAt = Date.now();
    lastScanMs = lastScanAt - started;
  }

  /** @returns {Map<string, Blip>} every stored blip, deleted ones included */
  function allBlips() {
    /** @type {Map<string, Blip>} */
    const out = new Map();
    for (const r of /** @type {{ data: string }[]} */ (db.prepare('SELECT data FROM blips').all())) {
      const b = parseBlip(JSON.parse(r.data));
      if (b) out.set(b.id, b);
    }
    return out;
  }

  /** @returns {Map<string, string>} copy titles by blip id */
  function copyTitles() {
    /** @type {Map<string, string>} */
    const out = new Map();
    for (const [blipId, info] of Object.entries(copies.statuses())) if (info.title) out.set(blipId, info.title);
    return out;
  }

  /**
   * Brings the given blips' rows up to date (all blips when `ids` is null).
   * @param {string[] | null} ids
   */
  async function updateBlips(ids) {
    const blips = allBlips();
    const titles = copyTitles();
    const check = ids ?? [...blips.keys()];
    if (!ids) {
      for (const it of [...items.values()]) if (it.kind === 'blip' && !blips.has(it.key)) remove('blip', it.key);
    }
    /** @type {{ key: string, text: string, hash: string }[]} */
    const todo = [];
    for (const blipId of check) {
      const b = blips.get(blipId);
      if (!b || b.deletedAt) {
        remove('blip', blipId);
        continue;
      }
      const text = blipText(b, titles.get(b.id) ?? null);
      const hash = sha(text);
      if (stale('blip', b.id, hash)) todo.push({ key: b.id, text, hash });
    }
    pendingBlips = todo.length;
    if (todo.length && embedder.ready) await embedAndStore('blip', todo, (n) => (pendingBlips -= n));
  }

  // True while a scan waits or runs, so a slow first scan doesn't pile up more behind it.
  let scanning = false;
  /** Notes, then every blip. Runs on start and every `scanMs`. */
  function scan() {
    if (scanning) return;
    scanning = true;
    run(async () => {
      try {
        await scanNotes();
        await updateBlips(null);
      } finally {
        scanning = false;
      }
    });
  }

  function start() {
    if (!embedder.ready) console.error('index: embeddings are off (no key or URL); related items and search by meaning stay empty');
    scan();
    setInterval(scan, scanMs).unref();
  }

  /**
   * Called after each sync with the blips the device sent. Never throws, never waits.
   * @param {Blip[]} blips
   */
  function noteBlips(blips) {
    if (!blips.length) return;
    for (const b of blips) queued.add(b.id);
    if (blipTimer) clearTimeout(blipTimer);
    blipTimer = setTimeout(() => {
      blipTimer = null;
      const ids = [...queued];
      queued.clear();
      run(() => updateBlips(ids));
    }, BLIP_DELAY_MS);
  }

  /**
   * Scores every current-model item of the given kinds against `vec`, best first.
   * @param {Float32Array} vec
   * @param {(it: Item) => boolean} keep
   * @param {number} limit
   * @returns {Match[]}
   */
  function top(vec, keep, limit) {
    const blips = allBlips();
    const titles = copyTitles();
    /** @type {Match[]} */
    const out = [];
    for (const it of items.values()) {
      if (it.model !== embedder.model || it.vec.length !== vec.length || !keep(it)) continue;
      /** @type {string} */
      let title;
      if (it.kind === 'blip') {
        const b = blips.get(it.key);
        if (!b || b.deletedAt) continue; // deleted since its row was written
        title = blipTitle(b, titles.get(b.id) ?? null);
      } else {
        title = noteTitles.get(it.key) ?? basename(it.key, '.md');
      }
      out.push({ kind: it.kind, key: it.key, title, score: dot(vec, it.vec) });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  /**
   * Notes and blips closest to the blip, without itself. `ready` is false while the blip has no vector.
   * @param {string} blipId
   * @param {number} limit
   * @returns {{ ready: boolean, items: Match[] }}
   */
  function related(blipId, limit) {
    const it = items.get(id('blip', blipId));
    if (!it || it.model !== embedder.model) return { ready: false, items: [] };
    return { ready: true, items: top(it.vec, (x) => !(x.kind === 'blip' && x.key === blipId), limit) };
  }

  /**
   * Blips closest in meaning to the query. Vault notes are left to Obsidian (step 7b).
   * Throws when the request fails.
   * @param {string} q
   * @param {number} limit
   * @returns {Promise<{ ready: boolean, items: Match[] }>}
   */
  async function search(q, limit) {
    if (!embedder.ready) return { ready: false, items: [] };
    const [v] = await embedder.embed([q], { fast: true });
    return { ready: true, items: top(unit(Float32Array.from(v)), (x) => x.kind === 'blip', limit) };
  }

  function status() {
    let notes = 0;
    let blips = 0;
    for (const it of items.values()) {
      if (it.model !== embedder.model) continue;
      if (it.kind === 'note') notes++;
      else blips++;
    }
    return {
      ready: embedder.ready,
      model: embedder.model,
      vault: notesDir,
      notes: { embedded: notes, pending: pendingNotes },
      blips: { embedded: blips, pending: pendingBlips + queued.size },
      lastScanAt,
      lastScanMs,
      scanEveryMs: scanMs,
      lastError,
      lastErrorAt,
    };
  }

  return { start, noteBlips, related, search, status };
}

/** The note's text without a leading YAML block. @param {string} raw */
export function stripFrontmatter(raw) {
  return raw.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/, '');
}

/**
 * What a blip is embedded as: its text, the copy title for links (or the link's own title until the
 * copy is saved), and its visible entries.
 * @param {Blip} b
 * @param {string | null} copyTitle
 */
export function blipText(b, copyTitle) {
  const title = copyTitle ?? b.link?.title ?? null;
  const parts = [b.text, title ?? '', ...b.entries.filter((e) => !e.deletedAt).map((e) => e.text)];
  return parts.map((p) => p.trim()).filter(Boolean).join('\n\n');
}

/** @param {Blip} b @param {string | null} copyTitle */
function blipTitle(b, copyTitle) {
  const t = copyTitle ?? (b.text.trim().split('\n')[0] || b.link?.title || b.link?.url || '');
  return t.length > TITLE_CHARS ? `${t.slice(0, TITLE_CHARS - 1).trimEnd()}…` : t;
}

/** @param {string} s */
const sha = (s) => createHash('sha256').update(s).digest('hex');

/** Scales a vector to length 1, in place. @param {Float32Array} v */
function unit(v) {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  n = Math.sqrt(n);
  if (n) for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}

/** Cosine of two unit vectors. @param {Float32Array} a @param {Float32Array} b */
function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}
