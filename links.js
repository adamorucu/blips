// @ts-check
// Link helpers shared by the app and the server (server/copies.js imports this file),
// so both decide the same way whether two links are the same page.

/** Query parameters that only track where a click came from. Any `utm_…` is dropped too. */
const TRACKING = new Set([
  'fbclid', 'gclid', 'dclid', 'gbraid', 'wbraid', 'msclkid', 'yclid', 'twclid', 'igshid', 'mc_cid', 'mc_eid',
  '_hsenc', '_hsmi', 'mkt_tok', 'ref', 'ref_src', 'ref_url', 'si',
]);

/**
 * The URL, when the text is one http(s) URL and nothing else. Otherwise null.
 * @param {string} text
 * @returns {string | null}
 */
export function isUrl(text) {
  const t = text.trim();
  if (!/^https?:\/\/\S+$/i.test(t)) return null;
  try {
    return new URL(t).href;
  } catch {
    return null;
  }
}

/**
 * A key that is equal for two links to the same page: host in lower case without `www.`,
 * no scheme, no fragment, no tracking parameters, no trailing slash, remaining parameters sorted.
 * Not a URL itself. Null when the text isn't an http(s) URL.
 * @param {string} raw
 * @returns {string | null}
 */
export function normaliseUrl(raw) {
  /** @type {URL} */
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const host = u.host.toLowerCase().replace(/^www\./, '');
  const params = [...u.searchParams].filter(([k]) => !k.toLowerCase().startsWith('utm_') && !TRACKING.has(k.toLowerCase()));
  params.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const query = params.length ? `?${new URLSearchParams(params)}` : '';
  const path = u.pathname.replace(/\/+$/, '');
  return `${host}${path}${query}`;
}

/**
 * Host without `www.`, for showing under a title.
 * @param {string} url
 */
export function hostOf(url) {
  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return url;
  }
}
