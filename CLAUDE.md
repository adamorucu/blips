# Blips

A phone-only PWA for capturing small moments of interest ("blips") and browsing them in a feed that brings them back later. Based on Taylor Rogalski and Andy Matuschak's "Working with blips" (August 2025). Data lives in IndexedDB on the phone. The app is hosted as static files on GitHub Pages from a public repo.

Vault note: `~/Documents/vault/projects/active/Blips.md`

## How we work
- Build in the steps in `PLAN.md`, one at a time. Each step must work on the phone before the next starts.
- Never push or create the GitHub repo without Adam asking in that session.

## Code
- Plain JavaScript, no build step, no npm dependencies in the app. Every `.js` file starts with `// @ts-check` and uses JSDoc types. The `Blip` typedef lives in `app.js`.
- Type check after edits: `npx -y -p typescript tsc -p jsconfig.json`. It catches typos and wrong types, not wrong behaviour, so also run the app.
- Run locally: `python3 -m http.server 8000` in the repo, then open `http://localhost:8000`. The service worker only works on `localhost` or HTTPS, so the phone has to use the GitHub Pages URL, not the Mac's LAN address.
- When any cached file changes, bump the cache version in `sw.js`. Otherwise the phone keeps serving the old files.

## Data rules
- Every blip has a stable UUID (`crypto.randomUUID()`), an `updatedAt` timestamp, and is never hard-deleted. Use `archivedAt` and `sentToObsidianAt` instead. This keeps sync to the Pi possible later without migrating data.

## Folders
- `mockup/` holds static design mockups. They are not the app. `mockup/v3-feed.html` is the chosen look.
- `results/` came from the project script and is unused.
