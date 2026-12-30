// @ts-check
// Blips server: serves the app files and the API from one address.
// Config comes from the environment, so no other code needs to know which machine it runs on:
//   BLIPS_PORT  port to listen on (default 8787)
//   BLIPS_DB    SQLite file, kept outside the repo (default ~/.blips/blips.db)

import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { parseBlip, setup, sync } from './blips.js';
import { createCopies } from './copies.js';

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.BLIPS_PORT ?? 8787);
const DB_PATH = process.env.BLIPS_DB ?? join(homedir(), '.blips', 'blips.db');

mkdirSync(dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');
setup(db);
const copies = createCopies(db);
copies.resume();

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

// The app sends its pending blips and gets back everything changed after `since`. See blips.js.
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
  const serverId = typeof b.serverId === 'string' ? b.serverId : null;
  const result = sync(db, { serverId, since, blips });
  copies.noteLinks(blips);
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

app.get('/:file?', async (c) => {
  const file = c.req.param('file') ?? 'index.html';
  const type = APP_FILES[file];
  if (!type) return c.notFound();
  const body = await readFile(join(APP_DIR, file));
  // no-cache: the browser revalidates, and the service worker decides what runs offline.
  return c.body(body, 200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
});

serve({ fetch: app.fetch, port: PORT }, (info) => {
  console.log(`Blips server on http://localhost:${info.port}, database ${DB_PATH}`);
});
