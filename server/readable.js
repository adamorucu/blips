// @ts-check
// The readable part of a downloaded page, for copies.js. Parsing (Readability on linkedom) is
// synchronous and can take very long on some pages, such as deeply nested ones (the domutils
// advisory under linkedom), so copies.js runs this file in a worker thread with a time limit and
// stops the worker when the limit passes. Only this file parses pages.

import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { parentPort, workerData } from 'node:worker_threads';
import { hostOf } from '../links.js';

/** What the worker posts back. @typedef {{ ok: true, title: string, html: string } | { ok: false, reason: string }} ParseResult */

/** A failure worth showing as it is. */
class ParseError extends Error {}

/** Elements that never belong in a copy. The page's CSP blocks scripts anyway; this is a second line. */
const DROP = 'script, style, link, meta, base, iframe, frame, frameset, object, embed, applet, form, input, button, textarea, select, noscript, template';

/**
 * The readable part of a page, with relative links made absolute and anything active removed.
 * @param {string} html
 * @param {string} finalUrl
 * @returns {{ title: string, html: string }}
 */
export function readable(html, finalUrl) {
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
    throw new ParseError('no readable text found on the page');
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

// Run as a worker: parse `workerData` once, post the result, and end.
if (parentPort) {
  const { html, finalUrl } = /** @type {{ html: string, finalUrl: string }} */ (workerData);
  /** @type {ParseResult} */
  let result;
  try {
    result = { ok: true, ...readable(html, finalUrl) };
  } catch (err) {
    result = { ok: false, reason: err instanceof ParseError ? err.message : `could not read the page (${err})` };
  }
  parentPort.postMessage(result);
}
