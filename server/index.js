// @ts-check
// Blips server: serves the app files and the API from one address.
// Config comes from the environment, so no other code needs to know which machine it runs on:
//   BLIPS_PORT  port to listen on (default 8787)
//   BLIPS_HOST  address to listen on (default all). The Pi uses 127.0.0.1, so only `tailscale serve` reaches it.
//   BLIPS_DB    SQLite file, kept outside the repo (default ~/.blips/blips.db)
//   BLIPS_VAULT Obsidian vault whose notes/ are indexed for related items, read only (default ~/Documents/vault)
//   BLIPS_SCAN_MS  how often the vault is scanned again, in ms (default 600000, 10 minutes)
// Embedding settings are in embeddings.js (BLIPS_EMBED_MODEL, BLIPS_EMBED_KEY_FILE, BLIPS_EMBED_URL_FILE,
// BLIPS_EMBED_BATCH texts per request, default 32, and BLIPS_EMBED_TIMEOUT_MS per background request,
// default 60000), Claude settings in chat.js.

import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { parseBlip, parseChat, parseLink, setup, sync } from './blips.js';
import { ChatError, createChat, parseChatRequest } from './chat.js';
import { createCopies } from './copies.js';
import { createEmbedder } from './embeddings.js';
import { createIndex } from './related.js';

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.BLIPS_PORT ?? 8787);
const DB_PATH = process.env.BLIPS_DB ?? join(homedir(), '.blips', 'blips.db');
const VAULT = process.env.BLIPS_VAULT ?? join(homedir(), 'Documents', 'vault');
const SCAN_MS = Number(process.env.BLIPS_SCAN_MS ?? 10 * 60 * 1000);

mkdirSync(dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');
setup(db);
const copies = createCopies(db);
copies.resume();
const index = createIndex(db, copies, createEmbedder(), { vault: VAULT, scanMs: SCAN_MS });
index.start();
const chat = createChat();

// Only these files are served, so the repo's other files (.git, plans, server/) stay private.
/** @type {Record<string, string>} */
const APP_FILES = {
  'index.html': 'text/html; charset=utf-8',
  'app.js': 'text/javascript; charset=utf-8',
  'style.css': 'text/css; charset=utf-8',
  'sw.js': 'text/javascript; charset=utf-8',
  'manifest.json': 'application/manifest+json',
  'icon.png': 'image/png',
  'links.js': 'text/javascript; charset=utf-8',
};

const app = new Hono();

app.get('/api/health', (c) => {
  const row = /** @type {{ ok: number }} */ (db.prepare('SELECT 1 AS ok').get());
  return c.json({ ok: row.ok === 1 });
});

// The app sends its pending blips, links and chats and gets back everything changed after `since`. See blips.js.
// `links` and `chats` are optional, so an app from before step 7 or step 9 still syncs.
app.post('/api/sync', async (c) => {
  /** @type {unknown} */
  let body;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'not JSON' }, 400);
  }
  const b = /** @type {Record<string, unknown> | null} */ (body && typeof body === 'object' ? body : null);
  const since = b?.since;
  if (!b || !Array.isArray(b.blips) || typeof since !== 'number' || !Number.isInteger(since) || since < 0) {
    return c.json({ error: 'expected { serverId, since, blips }' }, 400);
  }
  const blips = [];
  for (const raw of b.blips) {
    const blip = parseBlip(raw);
    if (!blip) return c.json({ error: 'broken blip', blip: raw }, 400);
    blips.push(blip);
  }
  if (b.links !== undefined && !Array.isArray(b.links)) return c.json({ error: 'expected links to be a list' }, 400);
  const links = [];
  for (const raw of /** @type {unknown[]} */ (b.links ?? [])) {
    const link = parseLink(raw);
    if (!link) return c.json({ error: 'broken link', link: raw }, 400);
    links.push(link);
  }
  if (b.chats !== undefined && !Array.isArray(b.chats)) return c.json({ error: 'expected chats to be a list' }, 400);
  const chats = [];
  for (const raw of /** @type {unknown[]} */ (b.chats ?? [])) {
    const one = parseChat(raw);
    if (!one) return c.json({ error: 'broken chat', chat: raw }, 400);
    chats.push(one);
  }
  const serverId = typeof b.serverId === 'string' ? b.serverId : null;
  const result = sync(db, { serverId, since, blips, links, chats });
  copies.noteLinks(blips);
  // Embedding happens later in the background, so it can't slow or fail the sync.
  try {
    index.noteBlips(blips);
  } catch (err) {
    console.error('index: could not queue blips', err);
  }
  // Every copy's status, not only those of the blips returned: the list is small and the app
  // replaces its copy of it whole. Kept out of the blips, see copies.js.
  return c.json({ ...result, copies: copies.statuses() });
});

// The readable copy of a link blip. No scripts can run in it, and it can't reach the app's storage.
const COPY_CSP =
  "default-src 'none'; img-src * data:; media-src *; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; " +
  "frame-ancestors 'none'; sandbox allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation";
app.get('/api/copy/:id', (c) => {
  const html = copies.page(c.req.param('id'));
  if (html === null) return c.text('No copy saved for this blip.', 404);
  return c.body(html, 200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': COPY_CSP,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-cache',
  });
});

// Downloads a copy again, for one that failed. No button in the app yet.
app.post('/api/copy/:id/retry', (c) => {
  const info = copies.retry(c.req.param('id'));
  if (!info) return c.json({ error: 'no link blip with this id' }, 404);
  return c.json(info);
});

/** @param {string | undefined} raw @param {number} fallback */
function limitOf(raw, fallback) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? Math.min(n, 50) : fallback;
}

// Notes and blips closest in meaning to a blip (step 7). `ready: false` while it has no vector yet.
app.get('/api/related/:id', (c) => c.json(index.related(c.req.param('id'), limitOf(c.req.query('limit'), 5))));

// Blips closest in meaning to the query (step 7b). Notes are left to Obsidian's search.
app.get('/api/search', async (c) => {
  const q = (c.req.query('q') ?? '').trim();
  if (!q) return c.json({ error: 'expected ?q=' }, 400);
  try {
    return c.json(await index.search(q.slice(0, 2000), limitOf(c.req.query('limit'), 10)));
  } catch (err) {
    return c.json({ ready: false, items: [], error: err instanceof Error ? err.message : String(err) }, 502);
  }
});

// Claude's reply to a chat about a blip (step 9). The app sends the blip, its links and the messages;
// nothing is stored here. The reply is newline-separated JSON: `{"text": "..."}` pieces, then
// `{"done": true}`, or `{"error": "..."}` if it fails partway. A failure before the first piece is a
// plain JSON error with a status instead. Closing the request stops the request to Claude.
app.post('/api/chat', async (c) => {
  if (!chat.ready) return c.json({ error: 'Chat is not set up on the server.' }, 503);
  /** @type {unknown} */
  let body;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'not JSON' }, 400);
  }
  const req = parseChatRequest(body);
  if (typeof req === 'string') return c.json({ error: req }, 400);
  const copyTitle = copies.statuses()[req.blip.id]?.title ?? null;
  const ctrl = new AbortController();
  const signal = c.req.raw.signal;
  if (signal.aborted) ctrl.abort();
  signal.addEventListener('abort', () => ctrl.abort(), { once: true });
  const pieces = chat.reply(req, copyTitle, ctrl.signal);
  /** @param {unknown} err */
  const message = (err) => (err instanceof ChatError ? err.message : 'Chat failed on the server.');
  // Waits for the first piece, so a failure before it is a status the app can read before streaming.
  let first;
  try {
    first = await pieces.next();
  } catch (err) {
    if (!(err instanceof ChatError)) console.error('chat: failed', err instanceof Error ? err.name : 'error');
    return c.json({ error: message(err) }, 502);
  }
  const enc = new TextEncoder();
  /** @param {unknown} v */
  const line = (v) => enc.encode(`${JSON.stringify(v)}\n`);
  const stream = new ReadableStream({
    async start(out) {
      try {
        if (!first.done) {
          out.enqueue(line({ text: first.value }));
          for await (const text of pieces) out.enqueue(line({ text }));
        }
        out.enqueue(line({ done: true }));
        out.close();
      } catch (err) {
        // After a cancel the stream takes nothing more, so these fail quietly.
        try {
          out.enqueue(line({ error: message(err) }));
          out.close();
        } catch {}
      }
    },
    // The app went away: stop asking Claude.
    cancel() {
      ctrl.abort();
    },
  });
  return c.body(stream, 200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
});

// Counts, model and the last scan and error, for checking the index.
app.get('/api/embeddings/status', (c) => c.json(index.status()));

app.get('/:file?', async (c) => {
  const file = c.req.param('file') ?? 'index.html';
  const type = APP_FILES[file];
  if (!type) return c.notFound();
  const body = await readFile(join(APP_DIR, file));
  // no-cache: the browser revalidates, and the service worker decides what runs offline.
  return c.body(body, 200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
});

const HOST = process.env.BLIPS_HOST || undefined;
serve({ fetch: app.fetch, port: PORT, hostname: HOST }, (info) => {
  console.log(`Blips server on http://localhost:${info.port}, database ${DB_PATH}`);
});
