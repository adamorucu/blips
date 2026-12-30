// @ts-check
// Readable copies of link blips. The server downloads each link once, in the background, after it
// first sees the blip in sync (and on start for any still pending). Results live in their own table,
// keyed by blip id, and never in the blip itself: the blip merge lets the newest `updatedAt` win
// every field, so a server write there would overwrite edits a device made offline.
// The app gets the statuses alongside each sync reply (see `statuses`).

import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { hostOf } from '../links.js';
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
          const article = readable(page.html, page.finalUrl);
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

/**
 * Downloads one page with a time limit and a size cap. Only http and https, and only HTML.
 * @param {string} url
 * @returns {Promise<{ html: string, finalUrl: string }>}
 */
async function download(url) {
  /** @type {URL} */
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new CopyError('not a valid URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new CopyError('only http and https links are saved');
  /** @type {Response} */
  let res;
  try {
    res = await fetch(u, {
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5' },
    });
  } catch (err) {
    throw new CopyError(fetchFailure(err));
  }
  const finalUrl = res.url || u.href;
  if (!res.ok) {
    res.body?.cancel().catch(() => {});
    throw new CopyError(`the page answered HTTP ${res.status}`, finalUrl);
  }
  const type = res.headers.get('content-type') ?? '';
  if (!/text\/html|application\/xhtml\+xml/i.test(type)) {
    res.body?.cancel().catch(() => {});
    throw new CopyError(`not a web page (${type.split(';')[0].trim() || 'no type'})`, finalUrl);
  }
  if (Number(res.headers.get('content-length')) > MAX_BYTES) {
    res.body?.cancel().catch(() => {});
    throw new CopyError('the page is larger than 5 MB', finalUrl);
  }
  /** @type {Uint8Array[]} */
  const chunks = [];
  let size = 0;
  try {
    if (res.body) {
      for await (const chunk of res.body) {
        size += chunk.byteLength;
        if (size > MAX_BYTES) {
          res.body.cancel().catch(() => {});
          throw new CopyError('the page is larger than 5 MB', finalUrl);
        }
        chunks.push(chunk);
      }
    }
  } catch (err) {
    if (err instanceof CopyError) throw err;
    throw new CopyError(fetchFailure(err), finalUrl);
  }
  const bytes = Buffer.concat(chunks);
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

/** @param {unknown} err */
function fetchFailure(err) {
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    return `no answer within ${TIMEOUT_MS / 1000} s`;
  }
  const cause = err instanceof Error && err.cause instanceof Error ? err.cause : null;
  const code = cause && 'code' in cause ? String(cause.code) : null;
  return `could not reach the page${code ? ` (${code})` : cause ? ` (${cause.message})` : ''}`;
}

/** Elements that never belong in a copy. The page's CSP blocks scripts anyway; this is a second line. */
const DROP = 'script, style, link, meta, base, iframe, frame, frameset, object, embed, applet, form, input, button, textarea, select, noscript, template';

/**
 * The readable part of a page, with relative links made absolute and anything active removed.
 * @param {string} html
 * @param {string} finalUrl
 * @returns {{ title: string, html: string }}
 */
function readable(html, finalUrl) {
  const { document } = parseHTML(html);
  // Readability makes links absolute from the document's base, which linkedom reads from <base>.
  let base = document.querySelector('base');
  /** @type {string} */
  let href = finalUrl;
  try {
    if (base?.getAttribute('href')) href = new URL(/** @type {string} */ (base.getAttribute('href')), finalUrl).href;
  } catch {}
  if (!base) {
    base = document.createElement('base');
    (document.head ?? document.documentElement).prepend(base);
  }
  base.setAttribute('href', href);
  const pageTitle = (document.title ?? '').trim();
  const article = new Readability(/** @type {any} */ (document)).parse();
  if (!article || !article.content || !(article.textContent ?? '').trim()) {
    throw new CopyError('no readable text found on the page', finalUrl);
  }
  return { title: (article.title ?? '').trim() || pageTitle || hostOf(finalUrl), html: clean(article.content) };
}

/**
 * Removes elements and attributes that could run code or submit anything.
 * @param {string} content
 */
function clean(content) {
  const { document } = parseHTML(`<!doctype html><html><head></head><body>${content}</body></html>`);
  for (const node of [...document.querySelectorAll(DROP)]) node.remove();
  for (const node of [...document.querySelectorAll('*')]) {
    for (const attr of [...node.attributes]) {
      const name = attr.name.toLowerCase();
      const value = attr.value.trim().toLowerCase();
      if (name.startsWith('on') || name === 'style' || name === 'srcdoc' || name === 'formaction') node.removeAttribute(attr.name);
      else if ((name === 'href' || name === 'src' || name === 'xlink:href') && /^(javascript|vbscript|data):/.test(value)) {
        // data: images are fine; data: anywhere else could be a page.
        if (!(name === 'src' && node.tagName.toLowerCase() === 'img' && value.startsWith('data:image/'))) node.removeAttribute(attr.name);
      }
    }
  }
  return document.body.innerHTML;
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
