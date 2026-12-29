# Blips server plan

The phone-only app (`PLAN.md`, steps 0 to 4) is done. This plan adds a server so blips are backed up, can be captured from other apps, and can be connected to vault notes and lessons.

## Setup

```
Phone (PWA, IndexedDB copy, works offline)
   │  HTTPS over Tailscale: https://<pi>.<tailnet>.ts.net
   ▼
Pi: Node server (systemd keeps it running)
   ├─ serves the PWA, so the app and its API share one address
   ├─ SQLite: blips, entries, embeddings, generated content
   ├─ API: sync, capture, related, notes, lessons
   ├─ ~/vault: read-only git clone of adamorucu/vault, pulled on a timer
   └─ lessons: a copy of ~/Documents/Learning Telecoms/published/
```

- The Mac is the development machine. The server runs there at `http://localhost`, where service workers work without HTTPS. The Mac can't run Tailscale (work laptop), so the phone only ever talks to the Pi.
- The Mac reaches the Pi over the home network. That's enough for deploying, copying lessons, and pulling backups.
- Stack: Node, built-in `node:sqlite`, Hono. Plain JS with `// @ts-check`, like the app. Code lives in `server/`.
- Access: Tailscale decides who can reach the Pi. A token in a header is checked as well, which the Shortcut also uses.
- Not planned: bump to Mac (send to Obsidian covers it) and reading Things.

## Stage A: build on the Mac

### Step 5: server skeleton
- `server/` serves the existing app files and has a `/api/health` endpoint. The database file sits outside the repo.
- Done when: `http://localhost:<port>` opens the app in the Mac's browser, and it still opens with the server stopped.

### Step 6: sync
- The app sends its changed blips to the server and gets back blips changed since its last sync. Whole blips are matched by `id`, newest `updatedAt` wins, and `entries` are merged by their `at` timestamp so an entry added on two devices is never lost. `deletedAt`, `archivedAt` and the others travel like any other field.
- The app syncs on open, after each change, and when it comes back online. It keeps working offline, as now.
- Done when: two browser profiles on the Mac, standing in for two devices, see each other's blips and entries, including changes made while the server was stopped.

## Stage B: features, built on the Mac (any order)

These run only in the Mac's browser until stage C, because the phone can't reach the Mac. The phone keeps using the GitHub Pages app meanwhile.

- Paths to the vault and the lessons come from config (`BLIPS_VAULT`, `BLIPS_LESSONS`). On the Mac they point straight at `~/Documents/vault` and `~/Documents/Learning Telecoms/published`. On the Pi they point at the git clone and the rsync copy. No other code should know which machine it runs on.
- Anything that calls an outside API (embeddings, Claude) goes through one module, so the provider can change when the server moves.

### Step 7: related items
- The server indexes `notes/` and blips. The blip card shows a row of 3 to 5 related blips and notes. Tapping a note opens it in Obsidian.
- Embeddings: AIGW works on the Mac, so use it here. The same model must embed both blips and notes. See the open question on what happens on the Pi.

### Step 8: reading notes and lessons
- Notes render as read-only pages. Editing happens in Obsidian through `obsidian://open`.
- Lessons are served as they are.

### Step 9: Claude moves
- Writing prompts, content suggestions, breaking down quests, then one-off apps (in a sandboxed iframe on a separate origin).
- The API key stays on the server, never in the app.

## Stage C: move to the Pi

### Step 10: deploy to the Pi
- Install Node and Tailscale on the Pi, run the server with systemd, and expose it with `tailscale serve`. Install Tailscale on the phone.
- Vault: a read-only git clone of `adamorucu/vault`, pulled on a timer. Lessons: `Learning Telecoms` is not a git repo, so the Mac copies `published/` to the Pi with rsync.
- Embeddings and Claude: settle the open questions below first. If the Pi uses a different embedding model from the Mac, re-embed everything on the Pi.
- Move the data: export from the GitHub Pages app, install the app from the Pi address, import. Import writes to IndexedDB, and sync uploads it.
- Nightly backup: copy the SQLite file with `sqlite3 .backup` on the Pi, and the Mac pulls the copy over the home network when it's on.
- Done when: the phone uses the Pi app, the blips are in the Pi's database, related items and lessons work on the phone, the app opens in airplane mode, and a backup file exists on the Mac.
- Needs Adam: Pi access, the Tailscale account, approving installs on the Pi.

### Step 11: capture Shortcut
- `POST /api/capture` with the token creates a blip. An iOS Shortcut, also in the share sheet, asks for text (or takes the shared text or URL) and sends it.
- Done when: sharing from Safari creates a blip that appears in the feed.

## Later
- Import all Things to-dos as blips once, if Blips becomes the to-do app.

## Open questions
- Claude moves on the Pi: which API and key. AIGW may have the same network limit as embeddings.
- Which Pi model and how much RAM. A local embedding model needs about 4 GB or more.
- Embeddings on the Pi: a local model, or Adam's AIGW embedding API. Check whether AIGW is reachable from the Pi (it may need the Ericsson network) and whether vault text, including Ericsson notes, may be sent to it. If it only works from the Mac, the Mac could embed notes and push the vectors to the Pi, but then new blips can't be embedded while the Mac is away.
- Is `adamorucu/vault` private? The Pi will clone it with a read-only deploy key.
