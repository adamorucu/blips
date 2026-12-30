// @ts-check
// Readable copies of link blips. The server downloads each link once, in the background, after it
// first sees the blip in sync (and on start for any still pending). Results live in their own table,
// keyed by blip id, and never in the blip itself: the blip merge lets the newest `updatedAt` win
// every field, so a server write there would overwrite edits a device made offline.
// The app gets the statuses alongside each sync reply (see `statuses`).
// Safety on a home network: only public addresses are fetched (address.js), checked before every
// request and every redirect, and again by the socket's own lookup. The parse runs in a worker
// thread (readable.js) with a time limit, so a page that takes too long fails only its own copy.

import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Worker } from 'node:worker_threads';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { hostOf } from '../links.js';
import { checkHost, guardedLookup } from './address.js';
import { parseBlip } from './blips.js';

/** @typedef {import('node:sqlite').DatabaseSync} DatabaseSync */
/** @typedef {import('./blips.js').Blip} Blip */
/** @typedef {'pending' | 'saved' | 'failed'} CopyStatus */

/**
 * @typedef {Object} CopyRow
 * @property {string} id  the blip's id
 * @property {string} url  the link this copy is of; a changed link gets a new copy
 * @property {CopyStatus} status
 * @property {string | null} reason  why it failed
 * @property {string | null} finalUrl  after redirects
 * @property {string | null} title
 * @property {string | null} html  the readable content, already cleaned
 * @property {number | null} fetchedAt
 */

/** What the app gets for each copy. @typedef {{ status: CopyStatus, reason?: string, title?: string, finalUrl?: string }} CopyInfo */

const TIMEOUT_MS = 15000;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;
// A deeply nested page took 3 s to parse at 1,000 levels and 22 s at 2,000 on the Mac (30 Dec).
const PARSE_MS = 10000;
// A worker that runs out of this much heap ends with an error instead of taking the server down.
const PARSE_HEAP_MB = 512;
// Generic on purpose: nothing about who runs this.
const USER_AGENT = 'Mozilla/5.0 (compatible; BlipsReader/1.0)';

/** A download that failed for a reason worth showing, with the URL it ended at when known. */
class CopyError extends Error {
  /** @param {string} message @param {string | null} [finalUrl] */
  constructor(message, finalUrl = null) {
    super(message);
    this.finalUrl = finalUrl;
  }
}

/** @param {DatabaseSync} db */
export function createCopies(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS copies (
      id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      status TEXT NOT NULL,
      reason TEXT,
      finalUrl TEXT,
      title TEXT,
      html TEXT,
      fetchedAt INTEGER
    );
  `);
  const getRow = db.prepare('SELECT * FROM copies WHERE id = ?');
  const putPending = db.prepare(
    "INSERT INTO copies (id, url, status) VALUES (?, ?, 'pending') " +
      "ON CONFLICT (id) DO UPDATE SET url = excluded.url, status = 'pending', reason = NULL, finalUrl = NULL, " +
      'title = NULL, html = NULL, fetchedAt = NULL',
  );
  const putResult = db.prepare(
    'UPDATE copies SET status = ?, reason = ?, finalUrl = ?, title = ?, html = ?, fetchedAt = ? WHERE id = ? AND url = ?',
  );

  /** Blip ids waiting for the worker, in order. @type {string[]} */
  const queue = [];
  let running = false;

  /** @param {string} id @returns {CopyRow | undefined} */
  const row = (id) => /** @type {CopyRow | undefined} */ (getRow.get(id));

  /** @param {string} id */
  function enqueue(id) {
    if (!queue.includes(id)) queue.push(id);
    if (!running) work();
  }

  async function work() {
    running = true;
    try {
      while (queue.length) {
        const id = /** @type {string} */ (queue.shift());
        const r = row(id);
        if (!r || r.status !== 'pending') continue;
        try {
          const page = await download(r.url);
          const article = await parse(page.html, page.finalUrl);
          putResult.run('saved', null, page.finalUrl, article.title, article.html, Date.now(), id, r.url);
        } catch (err) {
          const reason = err instanceof CopyError ? err.message : `could not read the page (${err})`;
          const finalUrl = err instanceof CopyError ? err.finalUrl : null;
          putResult.run('failed', reason, finalUrl, null, null, Date.now(), id, r.url);
        }
      }
    } finally {
      running = false;
    }
  }

  /**
   * Starts a copy for every link blip that has none yet, or whose link changed. Deleted blips are skipped.
   * @param {Blip[]} blips
   */
  function noteLinks(blips) {
    for (const b of blips) {
      if (!b.link || b.deletedAt) continue;
      const r = row(b.id);
      if (r && r.url === b.link.url) continue;
      putPending.run(b.id, b.link.url);
      enqueue(b.id);
    }
  }

  /** On start: copies for link blips the server never got to, then everything still pending. */
  function resume() {
    const rows = /** @type {{ data: string }[]} */ (db.prepare('SELECT data FROM blips').all());
    /** @type {Blip[]} */
    const list = [];
    for (const r of rows) {
      const b = parseBlip(JSON.parse(r.data));
      if (b) list.push(b);
    }
    noteLinks(list);
    for (const r of /** @type {{ id: string }[]} */ (db.prepare("SELECT id FROM copies WHERE status = 'pending'").all())) {
      enqueue(r.id);
    }
  }

  /**
   * Every copy's status, for the sync reply. Small: no content.
   * @returns {Record<string, CopyInfo>}
   */
  function statuses() {
    /** @type {Record<string, CopyInfo>} */
    const out = {};
    const rows = /** @type {CopyRow[]} */ (db.prepare('SELECT id, status, reason, title, finalUrl FROM copies').all());
    for (const r of rows) {
      /** @type {CopyInfo} */
      const info = { status: r.status };
      if (r.reason) info.reason = r.reason;
      if (r.title) info.title = r.title;
      if (r.finalUrl) info.finalUrl = r.finalUrl;
      out[r.id] = info;
    }
    return out;
  }

  /**
   * Downloads the copy again, whatever its status. Null when the blip has no link.
   * @param {string} id
   * @returns {CopyInfo | null}
   */
  function retry(id) {
    const r = row(id);
    if (r) {
      putPending.run(id, r.url);
      enqueue(id);
      return { status: 'pending' };
    }
    const stored = /** @type {{ data: string } | undefined} */ (db.prepare('SELECT data FROM blips WHERE id = ?').get(id));
    const blip = stored ? parseBlip(JSON.parse(stored.data)) : null;
    if (!blip?.link) return null;
    putPending.run(id, blip.link.url);
    enqueue(id);
    return { status: 'pending' };
  }

  /**
   * The saved copy as a whole page, or null when there is none.
   * @param {string} id
   */
  function page(id) {
    const r = row(id);
    if (!r || r.status !== 'saved' || r.html === null) return null;
    return copyPage(r);
  }

  return { noteLinks, resume, statuses, retry, page };
}

/** @typedef {{ isBlocked?: import('./address.js').IsBlocked, lookup?: import('./address.js').LookupAll }} AddressCheck */

/**
 * Downloads one page with a time limit and a size cap. Only http and https, only HTML, and only from
 * public addresses. Redirects are followed by hand, up to MAX_REDIRECTS, so each hop is checked.
 * The time limit covers the whole download, redirects included.
 * `check` replaces the address rules, for tests only; the server always uses the defaults.
 * @param {string} url
 * @param {AddressCheck} [check]
 * @returns {Promise<{ html: string, finalUrl: string }>}
 */
export async function download(url, check = {}) {
  /** @type {URL} */
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new CopyError('not a valid URL');
  }
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const lookup = guardedLookup(check);
  for (let hop = 0; ; hop++) {
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      throw new CopyError(hop ? 'a redirect went to a link that is not http or https' : 'only http and https links are saved', hop ? u.href : null);
    }
    const finalUrl = u.href;
    /** @type {import('node:http').IncomingMessage} */
    let res;
    try {
      await checkHost(u.hostname, check);
      res = await get(u, lookup, signal);
    } catch (err) {
      throw new CopyError(fetchFailure(err), hop ? finalUrl : null);
    }
    const status = res.statusCode ?? 0;
    const location = res.headers.location;
    if ([301, 302, 303, 307, 308].includes(status) && location) {
      res.destroy();
      if (hop >= MAX_REDIRECTS) throw new CopyError(`more than ${MAX_REDIRECTS} redirects`, finalUrl);
      try {
        u = new URL(location, u);
      } catch {
        throw new CopyError('a redirect went to a link that is not valid', finalUrl);
      }
      continue;
    }
    if (status < 200 || status > 299) {
      res.destroy();
      throw new CopyError(`the page answered HTTP ${status}`, finalUrl);
    }
    const type = res.headers['content-type'] ?? '';
    if (!/text\/html|application\/xhtml\+xml/i.test(type)) {
      res.destroy();
      throw new CopyError(`not a web page (${type.split(';')[0].trim() || 'no type'})`, finalUrl);
    }
    if (Number(res.headers['content-length']) > MAX_BYTES) {
      res.destroy();
      throw new CopyError('the page is larger than 5 MB', finalUrl);
    }
    const bytes = await readBody(res, finalUrl);
    const charset = /charset=["']?([\w-]+)/i.exec(type)?.[1] ?? 'utf-8';
    /** @type {string} */
    let html;
    try {
      html = new TextDecoder(charset).decode(bytes);
    } catch {
      html = new TextDecoder('utf-8').decode(bytes);
    }
    return { html, finalUrl };
  }
}

/**
 * One GET, resolving when the headers arrive. `lookup` checks the addresses the socket connects to.
 * No connection pool, so every request goes through `lookup`.
 * @param {URL} u
 * @param {import('node:net').LookupFunction} lookup
 * @param {AbortSignal} signal
 * @returns {Promise<import('node:http').IncomingMessage>}
 */
function get(u, lookup, signal) {
  const request = u.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request(u, {
      method: 'GET',
      agent: false,
      lookup,
      signal,
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
        'Accept-Encoding': 'gzip, deflate, br',
      },
    });
    req.on('response', resolve);
    req.on('error', reject);
    req.end();
  });
}

/**
 * The body, decompressed, with the size cap applied to what comes out.
 * @param {import('node:http').IncomingMessage} res
 * @param {string} finalUrl
 */
async function readBody(res, finalUrl) {
  const encoding = String(res.headers['content-encoding'] ?? '').trim().toLowerCase();
  /** @type {NodeJS.ReadableStream} */
  let stream = res;
  if (encoding === 'gzip' || encoding === 'x-gzip') stream = res.pipe(createGunzip());
  else if (encoding === 'deflate') stream = res.pipe(createInflate());
  else if (encoding === 'br') stream = res.pipe(createBrotliDecompress());
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.byteLength;
      if (size > MAX_BYTES) throw new CopyError('the page is larger than 5 MB', finalUrl);
      chunks.push(buf);
    }
  } catch (err) {
    if (err instanceof CopyError) throw err;
    throw new CopyError(fetchFailure(err), finalUrl);
  } finally {
    res.destroy();
  }
  return Buffer.concat(chunks);
}

/** @param {unknown} err */
function fetchFailure(err) {
  const e = /** @type {(Error & { code?: unknown, cause?: unknown }) | null} */ (err instanceof Error ? err : null);
  if (e?.code === 'EPRIVATE') return `refused: ${e.message}`;
  if (e && (e.name === 'TimeoutError' || e.name === 'AbortError' || e.code === 'ABORT_ERR')) {
    return `no answer within ${TIMEOUT_MS / 1000} s`;
  }
  if (e?.code) return `could not reach the page (${String(e.code)})`;
  const cause = e?.cause instanceof Error ? e.cause : null;
  const code = cause && 'code' in cause ? String(cause.code) : null;
  return `could not reach the page${code ? ` (${code})` : cause ? ` (${cause.message})` : e ? ` (${e.message})` : ''}`;
}

/**
 * Runs readable.js in its own worker with a time limit. A worker that takes too long is stopped, so
 * only this copy fails and the server keeps answering. One worker per copy: copies are rare.
 * @param {string} html
 * @param {string} finalUrl
 * @param {{ timeoutMs?: number }} [opts]  `timeoutMs` for tests
 * @returns {Promise<{ title: string, html: string }>}
 */
export function parse(html, finalUrl, { timeoutMs = PARSE_MS } = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./readable.js', import.meta.url), {
      workerData: { html, finalUrl },
      resourceLimits: { maxOldGenerationSizeMb: PARSE_HEAP_MB },
    });
    let done = false;
    /** @param {() => void} settle */
    const finish = (settle) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {});
      settle();
    };
    const timer = setTimeout(
      () => finish(() => reject(new CopyError(`page too complex (not read within ${timeoutMs / 1000} s)`, finalUrl))),
      timeoutMs,
    );
    worker.on('message', (/** @type {import('./readable.js').ParseResult} */ m) =>
      finish(() => (m.ok ? resolve({ title: m.title, html: m.html }) : reject(new CopyError(m.reason, finalUrl)))),
    );
    worker.on('error', (/** @type {Error} */ err) => finish(() => reject(new CopyError(`could not read the page (${err.message})`, finalUrl))));
    worker.on('exit', (code) => finish(() => reject(new CopyError(`could not read the page (parser stopped, code ${code})`, finalUrl))));
  });
}

/** @param {string} s */
function esc(s) {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/**
 * A plain, phone-sized reading page. Served with a CSP that allows no scripts (see index.js).
 * @param {CopyRow} r
 */
function copyPage(r) {
  const source = r.finalUrl ?? r.url;
  const title = r.title ?? hostOf(source);
  const saved = r.fetchedAt ? new Date(r.fetchedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${esc(title)}</title>
<style>
:root { color-scheme: light dark; --fg: #18181b; --muted: #71717a; --bg: #ffffff; --border: #e4e4e7; --link: #ef5b3c; }
@media (prefers-color-scheme: dark) { :root { --fg: #fafafa; --muted: #a1a1aa; --bg: #09090b; --border: #2e2e33; } }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 18px/1.6 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; }
.wrap { max-width: 680px; margin: 0 auto; padding: 24px 18px 64px; overflow-wrap: anywhere; }
h1.title { font-size: 28px; line-height: 1.25; margin: 0 0 6px; letter-spacing: -.01em; }
.src { font-size: 14px; color: var(--muted); margin: 0 0 24px; padding-bottom: 16px; border-bottom: 1px solid var(--border); }
a { color: var(--link); }
img, video, svg, picture { max-width: 100%; height: auto; }
pre { overflow-x: auto; font-size: 14px; }
blockquote { margin: 1em 0; padding-left: 14px; border-left: 3px solid var(--border); color: var(--muted); }
table { display: block; overflow-x: auto; border-collapse: collapse; }
td, th { border: 1px solid var(--border); padding: 4px 8px; }
</style>
</head>
<body>
<div class="wrap">
<h1 class="title">${esc(title)}</h1>
<p class="src"><a href="${esc(source)}">${esc(hostOf(source))}</a>${saved ? ` · saved ${esc(saved)}` : ''}</p>
<main>${r.html ?? ''}</main>
</div>
</body>
</html>
`;
}
