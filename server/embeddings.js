// @ts-check
// The one place that calls an embedding API, so the provider can change when the server moves.
// Speaks the OpenAI embeddings format (POST { model, input: string[] }).
// Config, all optional:
//   BLIPS_EMBED_MODEL     model name (default baai-bge-m3-interactive)
//   BLIPS_EMBED_KEY_FILE  file holding the key (default ~/.blips/aigw-key)
//   BLIPS_EMBED_URL_FILE  file holding the endpoint URL (default ~/.blips/aigw-url)
//   BLIPS_EMBED_BATCH     texts per request for background indexing (default 32)
//   BLIPS_EMBED_TIMEOUT_MS  time limit per background request, in ms (default 60000)
// A value that isn't a positive whole number falls back to the default.
// The key and URL live in files outside the repo, because the repo is public.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MODEL = process.env.BLIPS_EMBED_MODEL ?? 'baai-bge-m3-interactive';
const KEY_FILE = process.env.BLIPS_EMBED_KEY_FILE ?? join(homedir(), '.blips', 'aigw-key');
const URL_FILE = process.env.BLIPS_EMBED_URL_FILE ?? join(homedir(), '.blips', 'aigw-url');

/**
 * A positive whole number from the environment, or the default.
 * @param {string} name @param {number} fallback
 */
function positiveInt(name, fallback) {
  const raw = process.env[name]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

// 64 texts per request got rate-limited on AIGW on 30 Dec; 32 took about 0.9 s. On the Pi (Ollama,
// CPU only) a batch of long notes takes minutes, so the Pi sets a smaller batch and a longer timeout.
const BATCH = positiveInt('BLIPS_EMBED_BATCH', 32);
const TIMEOUT_MS = positiveInt('BLIPS_EMBED_TIMEOUT_MS', 60000);
const RETRIES = 5;
// A search query waits on the reply, so it gets one short try instead of the retries above.
const FAST_TIMEOUT_MS = 5000;
// BGE M3 takes about 8k tokens. The longest note on 30 Dec was 18.7k characters (about 5k tokens),
// so cutting at this length only matters for unusually long texts.
const MAX_CHARS = 24000;

/** @param {string} path */
function readConfig(path) {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return '';
  }
}

/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Embeddings are only comparable within one model, so every stored vector should keep `model`
 * next to it; a vector with a different model is out of date and gets embedded again.
 */
export function createEmbedder() {
  const key = readConfig(KEY_FILE);
  const url = readConfig(URL_FILE);
  const ready = Boolean(key && url);

  /**
   * @param {string[]} input
   * @param {{ retries: number, timeoutMs: number }} opts
   * @returns {Promise<number[][]>}
   */
  async function request(input, { retries, timeoutMs }) {
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: MODEL, input }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        if (attempt >= retries) throw err;
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      // 429 is "rate-limited or overloaded"; 5xx is worth another try too.
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      if (!res.ok) throw new Error(`embeddings: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      const body = /** @type {{ data: { index: number, embedding: number[] }[] }} */ (await res.json());
      return [...body.data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
    }
  }

  return {
    model: MODEL,
    /** False when the key or URL file is missing; then related items and search by meaning stay off. */
    ready,
    /**
     * Embeds texts in batches, in order. Empty texts are sent as a single space.
     * `fast` is for a request someone waits on (search): no retries and a 5 s timeout, so it fails
     * quickly when the gateway can't be reached. Background indexing keeps the retries.
     * @param {string[]} texts
     * @param {{ fast?: boolean }} [opts]
     * @returns {Promise<number[][]>}
     */
    async embed(texts, { fast = false } = {}) {
      if (!ready) throw new Error(`embeddings: no key or URL (looked in ${KEY_FILE} and ${URL_FILE})`);
      /** @type {number[][]} */
      const out = [];
      for (let i = 0; i < texts.length; i += BATCH) {
        const batch = texts.slice(i, i + BATCH).map((t) => t.slice(0, MAX_CHARS) || ' ');
        out.push(...(await request(batch, fast ? { retries: 0, timeoutMs: FAST_TIMEOUT_MS } : { retries: RETRIES, timeoutMs: TIMEOUT_MS })));
      }
      return out;
    },
  };
}

/** Cosine similarity of two vectors of the same length. @param {number[]} a @param {number[]} b */
export function cosine(a, b) {
  let dot = 0;
  let x = 0;
  let y = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    x += a[i] * a[i];
    y += b[i] * b[i];
  }
  return x && y ? dot / Math.sqrt(x * y) : 0;
}
