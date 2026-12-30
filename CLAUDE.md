# Blips

A phone-only PWA for capturing small moments of interest ("blips") and browsing them in a feed that brings them back later. Based on Taylor Rogalski and Andy Matuschak's "Working with blips" (August 2025). Today data lives in IndexedDB on the phone and the app is hosted as static files on GitHub Pages from a public repo. `PLAN-server.md` moves it to a Node server on the Pi, with IndexedDB kept as an offline copy.

Vault note: `~/Documents/vault/projects/active/Blips.md`

## How we work
- Build in the steps in `PLAN.md` (done, steps 0 to 4) and then `PLAN-server.md` (steps 5 onwards), one at a time. Each step must work before the next starts.
- The Mac is a work laptop: no Tailscale, and the phone can't reach it. The server is developed on the Mac at `localhost` and runs on the Pi.
- Never push or create the GitHub repo without Adam asking in that session.

## Code
- Plain JavaScript, no build step, no npm dependencies in the app. Every `.js` file starts with `// @ts-check` and uses JSDoc types. The `Blip` typedef lives in `app.js`.
- Type check after edits: `npx -y -p typescript tsc -p jsconfig.json`. It catches typos and wrong types, not wrong behaviour, so also run the app.
- Run locally: `python3 -m http.server 8000` in the repo, then open `http://localhost:8000`. The service worker only works on `localhost` or HTTPS, so the phone has to use the GitHub Pages URL, not the Mac's LAN address.
- Run the server: `cd server && npm install && npm start`, then open `http://localhost:8787`. `BLIPS_PORT` and `BLIPS_DB` override the port and the database file (default `~/.blips/blips.db`, outside the repo). The server only serves the files listed in `APP_FILES` in `server/index.js`, so add new app files there too. Type check it with `npm run check` in `server/`. Embeddings go through `server/embeddings.js` only. It reads the key from `~/.blips/aigw-key` and the endpoint from `~/.blips/aigw-url` (override with `BLIPS_EMBED_KEY_FILE`, `BLIPS_EMBED_URL_FILE`, `BLIPS_EMBED_MODEL`). `BLIPS_EMBED_BATCH` (default 32) and `BLIPS_EMBED_TIMEOUT_MS` (default 60000) set the texts per request and the time limit for background indexing; the Pi uses smaller batches and a longer limit (see `server/deploy/`). Search queries always get one 5 s try. Never put the key or the internal URL in the repo: it is public. The embedding index for related items and search by meaning is `server/related.js` (table `embeddings` in the same database). It reads `BLIPS_VAULT/notes` (default `~/Documents/vault`) and never writes to the vault. Chat with Claude (step 9) goes through `server/chat.js` only. It reads the key from `~/.blips/chat-key` and the endpoint from `~/.blips/chat-url` (override with `BLIPS_CHAT_KEY_FILE`, `BLIPS_CHAT_URL_FILE`, `BLIPS_CHAT_MODEL`), and never logs either or puts them in an error the app sees. The server stores no chats itself: chat records sync like links. The server can use npm packages; the app can't.
- When any cached file changes, bump the cache version in `sw.js`. Otherwise the phone keeps serving the old files.

## Data rules
- Every blip has a stable UUID (`crypto.randomUUID()`), an `updatedAt` timestamp, and is never hard-deleted. Use `deletedAt`, `archivedAt` and `sentToObsidianAt` instead. Sync depends on this: a hard-deleted blip would come back from another device.
- Every local change goes through `saveBlip` or `saveBlips` in `app.js`, which marks the blip pending so sync sends it. A change written straight to IndexedDB never reaches the server.
- `parseBlip` exists in both `app.js` and `server/blips.js`. Adding a field means changing both, or the server drops it.

## Folders
- `mockup/` holds static design mockups. They are not the app. `mockup/v3-feed.html` is the chosen look.
- `results/` came from the project script and is unused.
