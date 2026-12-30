// @ts-check
// The one place that calls Claude (step 9), so the provider can change when the server moves.
// Speaks Anthropic's Messages format with streaming. The server keeps no chats itself: the app sends
// the blip and the messages, and saves the reply into its chat record, which travels by sync.
// Config, all optional:
//   BLIPS_CHAT_MODEL     model name (default claude-opus-5-5-kiro)
//   BLIPS_CHAT_KEY_FILE  file holding the key (default ~/.blips/chat-key)
//   BLIPS_CHAT_URL_FILE  file holding the endpoint URL (default ~/.blips/chat-url)
// The key and URL live in files outside the repo, because the repo is public. Neither is ever logged
// or put into an error, so nothing the app sees can leak them.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseBlip } from './blips.js';

const MODEL = process.env.BLIPS_CHAT_MODEL ?? 'claude-opus-5-5-kiro';
const KEY_FILE = process.env.BLIPS_CHAT_KEY_FILE ?? join(homedir(), '.blips', 'chat-key');
const URL_FILE = process.env.BLIPS_CHAT_URL_FILE ?? join(homedir(), '.blips', 'chat-url');

// The first text took about 2.7 s on 30 Dec. Keepalive lines don't count as text.
const FIRST_TEXT_MS = 30000;
const TOTAL_MS = 3 * 60 * 1000;
// "Answer briefly", so a long reply is a sign of something wrong rather than a need.
const MAX_TOKENS = 2000;
const MAX_MESSAGES = 200;
const MAX_CHARS = 20000;

/** @param {string} path */
function readConfig(path) {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * @typedef {{ role: 'user' | 'assistant', text: string }} ChatMessage
 * @typedef {{ title: string, toKind: 'blip' | 'note', why: string | null }} ChatLink
 * @typedef {{ blip: import('./blips.js').Blip, links: ChatLink[], messages: ChatMessage[] }} ChatRequest
 */

/**
 * Checks a POST /api/chat body. Returns an error message instead when it is broken.
 * The last message must be the user's, because that is what Claude answers.
 * @param {unknown} raw
 * @returns {ChatRequest | string}
 */
export function parseChatRequest(raw) {
  const b = /** @type {Record<string, unknown> | null} */ (raw && typeof raw === 'object' ? raw : null);
  if (!b) return 'expected { blip, links, messages }';
  const blip = parseBlip(b.blip);
  if (!blip) return 'broken blip';
  if (b.links !== undefined && !Array.isArray(b.links)) return 'expected links to be a list';
  /** @type {ChatLink[]} */
  const links = [];
  for (const v of /** @type {unknown[]} */ (b.links ?? [])) {
    const l = /** @type {Record<string, unknown> | null} */ (v && typeof v === 'object' ? v : null);
    if (!l || typeof l.title !== 'string') return 'broken link';
    links.push({
      title: l.title.slice(0, 500),
      toKind: l.toKind === 'note' ? 'note' : 'blip',
      why: typeof l.why === 'string' && l.why ? l.why.slice(0, 2000) : null,
    });
  }
  if (!Array.isArray(b.messages) || b.messages.length === 0) return 'expected messages';
  if (b.messages.length > MAX_MESSAGES) return 'too many messages';
  /** @type {ChatMessage[]} */
  const messages = [];
  for (const v of b.messages) {
    const m = /** @type {Record<string, unknown> | null} */ (v && typeof v === 'object' ? v : null);
    if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.text !== 'string') return 'broken message';
    if (m.text.length > MAX_CHARS) return 'message too long';
    if (m.text.trim()) messages.push({ role: m.role, text: m.text });
  }
  if (messages[messages.length - 1]?.role !== 'user') return 'the last message must be from the user';
  return { blip, links: links.slice(0, 50), messages };
}

/** @param {number} ms */
function day(ms) {
  return new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

/**
 * Short and plain. Everything about the blip goes here, so the messages stay what was said.
 * @param {ChatRequest} req
 * @param {string | null} copyTitle  the page title of a link blip's saved copy, if any
 */
export function systemPrompt(req, copyTitle) {
  const { blip, links } = req;
  const lines = [
    "You are helping Adam think about one of his blips: a short note of something that caught his interest, saved in his Blips app and brought back later.",
    'Answer briefly and plainly, like a thoughtful friend. Use plain text or light Markdown (bold, lists, code). No headings unless asked.',
    `Today is ${day(Date.now())}.`,
    '',
    `The blip, captured ${day(blip.createdAt)}:`,
    blip.text,
  ];
  if (blip.link) {
    lines.push('', `Link: ${blip.link.url}`);
    const title = copyTitle ?? blip.link.title;
    if (title && title !== blip.text) lines.push(`Page title: ${title}`);
  }
  const entries = blip.entries.filter((e) => !e.deletedAt);
  if (entries.length) {
    lines.push('', 'His entries on it since:');
    for (const e of entries) lines.push(`- ${day(e.at)}: ${e.text.replace(/\n/g, '\n  ')}`);
  }
  if (links.length) {
    lines.push('', 'Items he linked to it:');
    for (const l of links) lines.push(`- ${l.toKind === 'note' ? 'Note' : 'Blip'} "${l.title}"${l.why ? `: ${l.why}` : ''}`);
  }
  return lines.join('\n');
}

/**
 * Two messages in a row from the same side are joined: a failed reply leaves the user's message
 * without an answer, and the next one follows it.
 * @param {ChatMessage[]} messages
 */
function alternate(messages) {
  /** @type {{ role: 'user' | 'assistant', content: string }[]} */
  const out = [];
  for (const m of messages) {
    const last = out[out.length - 1];
    if (last && last.role === m.role) last.content += `\n\n${m.text}`;
    else if (out.length || m.role === 'user') out.push({ role: m.role, content: m.text });
  }
  return out;
}

/** A failure the app can show. Its message never holds the key, the URL or the host. */
export class ChatError extends Error {}

export function createChat() {
  const key = readConfig(KEY_FILE);
  const url = readConfig(URL_FILE);
  const ready = Boolean(key && url);

  return {
    model: MODEL,
    /** False when the key or URL file is missing; then POST /api/chat answers 503. */
    ready,
    /**
     * Streams Claude's reply as pieces of text. Throws ChatError on any failure, before or during
     * the reply. `signal` aborts the request to the gateway, for an app that went away.
     * @param {ChatRequest} req
     * @param {string | null} copyTitle
     * @param {AbortSignal} signal
     * @returns {AsyncGenerator<string>}
     */
    async *reply(req, copyTitle, signal) {
      if (!ready) throw new ChatError('Chat is not set up on the server.');
      const ctrl = new AbortController();
      /** @type {'first' | 'total' | null} */
      let timedOut = null;
      const firstTimer = setTimeout(() => {
        timedOut = 'first';
        ctrl.abort();
      }, FIRST_TEXT_MS);
      const totalTimer = setTimeout(() => {
        timedOut = 'total';
        ctrl.abort();
      }, TOTAL_MS);
      const stop = () => ctrl.abort();
      signal.addEventListener('abort', stop);
      /** @param {unknown} err */
      const failure = (err) => {
        if (err instanceof ChatError) return err;
        if (timedOut === 'first') return new ChatError('Claude did not start answering within 30 s.');
        if (timedOut === 'total') return new ChatError('The reply took longer than 3 minutes and was stopped.');
        if (signal.aborted) return new ChatError('Stopped.');
        // fetch's own errors can name the host, so they are replaced.
        return new ChatError('Could not reach Claude.');
      };
      try {
        let res;
        try {
          res = await fetch(url, {
            method: 'POST',
            headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
            body: JSON.stringify({
              model: MODEL,
              max_tokens: MAX_TOKENS,
              system: systemPrompt(req, copyTitle),
              messages: alternate(req.messages),
              stream: true,
            }),
            signal: ctrl.signal,
          });
        } catch (err) {
          throw failure(err);
        }
        if (!res.ok || !res.body) {
          // Only the status and Anthropic's error type, never the body as is: it could echo the request.
          let type = '';
          try {
            const body = /** @type {{ error?: { type?: unknown } }} */ (await res.json());
            if (typeof body.error?.type === 'string' && /^[a-z_]{1,40}$/.test(body.error.type)) type = ` (${body.error.type})`;
          } catch {}
          console.error(`chat: gateway answered HTTP ${res.status}${type}`);
          throw new ChatError(`Claude answered with an error: HTTP ${res.status}${type}.`);
        }
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buf = '';
        let gotText = false;
        let stopped = false;
        try {
          while (!stopped) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += value;
            // Server-sent events: one `data:` line carries the JSON. `event:` lines repeat its type and
            // `:` lines are keepalive comments, so both are skipped.
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, nl).replace(/\r$/, '');
              buf = buf.slice(nl + 1);
              if (!line.startsWith('data:')) continue;
              /** @type {{ type?: string, delta?: { type?: string, text?: unknown }, error?: { type?: unknown } }} */
              let ev;
              try {
                ev = JSON.parse(line.slice(5));
              } catch {
                continue;
              }
              if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') {
                if (!gotText) {
                  gotText = true;
                  clearTimeout(firstTimer);
                }
                yield ev.delta.text;
              } else if (ev.type === 'error') {
                const t = typeof ev.error?.type === 'string' && /^[a-z_]{1,40}$/.test(ev.error.type) ? ev.error.type : 'error';
                console.error(`chat: error event in the reply (${t})`);
                throw new ChatError(`Claude stopped with an error (${t}).`);
              } else if (ev.type === 'message_stop') {
                stopped = true;
                break;
              }
            }
          }
        } catch (err) {
          throw failure(err);
        } finally {
          reader.cancel().catch(() => {});
        }
        if (!stopped) throw failure(new ChatError(gotText ? 'The reply was cut off.' : 'Claude sent no reply.'));
      } finally {
        clearTimeout(firstTimer);
        clearTimeout(totalTimer);
        signal.removeEventListener('abort', stop);
        // Ends the request to the gateway if it is still open, such as after an error event.
        ctrl.abort();
      }
    },
  };
}
