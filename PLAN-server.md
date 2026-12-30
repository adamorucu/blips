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
- Access: Tailscale decides who can reach the Pi. No token for now (see step 10).
- Not planned: bump to Mac (send to Obsidian covers it) and reading Things.

## Stage A: build on the Mac

### Step 5: server skeleton
- `server/` serves the existing app files and has a `/api/health` endpoint. The database file sits outside the repo.
- Done when: `http://localhost:<port>` opens the app in the Mac's browser, and it still opens with the server stopped.

### Step 6: sync
- The app sends its changed blips to the server and gets back blips changed since its last sync. Whole blips are matched by `id`, newest `updatedAt` wins, and `entries` are merged by their `at` timestamp so an entry added on two devices is never lost. `deletedAt`, `archivedAt` and the others travel like any other field.
- The app syncs on open, after each change, and when it comes back online. It keeps working offline, as now.
- Done when: two browser profiles on the Mac, standing in for two devices, see each other's blips and entries, including changes made while the server was stopped.
- How it's built: the server stores each blip whole as JSON with a change number that goes up by one on every write, and the app asks for everything after the last number it saw. The app keeps a `pending` list of changed blip ids in IndexedDB, cleared once the server confirms.
- Deleted entries (step 6c): each entry gets an optional `deletedAt`. A deleted entry stays in `entries` and is hidden everywhere (card, All, Obsidian export). When merging, an entry deleted on either side stays deleted. Without this, a device that still has the entry would add it back on the next sync. Build this as part of step 6, because the merge (`server/blips.js`, by `at` and text) is being written now.

## Stage B: features, built on the Mac (any order)

These run only in the Mac's browser until stage C, because the phone can't reach the Mac. The phone keeps using the GitHub Pages app meanwhile.

- Paths to the vault and the lessons come from config (`BLIPS_VAULT`, `BLIPS_LESSONS`). On the Mac they point straight at `~/Documents/vault` and `~/Documents/Learning Telecoms/published`. On the Pi they point at the git clone and the rsync copy. No other code should know which machine it runs on.
- Anything that calls an outside API (embeddings, Claude) goes through one module, so the provider can change when the server moves.

Screens for steps 6b and 7 are drawn at the app's real sizes in `mockup/v10-decisions.html`. The chat sheet and swipe to delete are in `mockup/v13-chat-sheet.html` (section 1 option A, section 2, and section 3 without the last screen). `mockup/v12-chat.html` was for choosing and is out of date. Capture is in `mockup/v11-capture.html`, but its type pills and its Save button at the top right are out of date (see step 6a). Earlier mockups (v4 to v9) were for exploring and are out of date where they differ.

### Step 6a: capture screen and the Save button
No server needed, so this can be built at any time.
- Save moves from the top right to a full-width pill just above the keyboard, the same size as Next (52px tall, 16px text). Cancel stays at the top left. The title "New blip" stays.
- This applies to every screen that saves text: New blip and the link version of it (step 6b), where the pill sits under the Read soon / Just in case choice. The entry composer already has its Save button next to the field above the keyboard, so it stays as it is, and so does "Add why" (step 7), which uses the composer.
- The pill stays above the keyboard through the existing `visualViewport` sizing in `app.js`.
- Pasting a URL into New blip turns the screen into the link sheet from step 6b. There is no separate "new link" button.
- No types (idea, question, yearning) for now. Nothing uses them yet. Add them when a move in step 9 needs one, set from the blip view, not at capture. Old blips simply have no type.
- Done when: a blip can be typed and saved with the thumb without reaching for the top of the screen, and the pill stays visible above the keyboard.

### Step 6c: swipe to delete an entry
No server needed beyond the `deletedAt` on entries from step 6.
- Swiping an entry left shows a red Delete button at its right. Tap it, or swipe back to cancel.
- Swiping past about half the card's width goes straight to the question, as in iOS Mail. Either way a dialog asks "Delete this entry?" with the entry's text, Delete and Cancel. Nothing is deleted without it.
- The same works for every kind of entry: text, link entries from step 7 and app entries from step 9. For an app entry, see step 9.
- Done when: an entry deleted on one browser profile is gone on the other after sync and doesn't come back.

### Step 6b: links and Just in case
- A blip can hold a link. Saving a link opens a sheet with the URL (and the title, when iOS passes one), an optional "Why are you saving it?" field, a choice of Read soon or Just in case (Read soon by default), and Save. Nothing is downloaded while saving.
- Duplicates: links are compared after removing tracking parameters (`utm_…` and similar) and following redirects. If the link is already saved, the sheet shows "Already saved" with the first blip's title and first note, a field for the new reason, "Add to that blip" (default, adds the reason as an entry) and "Save as a separate blip". Pages that are related but different (a paper and a blog post about it) are left to step 7.
- Saved copy: after saving, the server downloads a readable copy in the background. The blip stores the original URL and a copy status (`pending`, `saved`, `failed` with a reason). The card always shows Original. Read copy appears only when the status is `saved`. Failed copies can be retried later without touching the blip.
- Just in case is a feed mode, not a type: one field on the blip. Just in case blips never show in the random feed. They come back through Related (step 7) and All. Read soon blips show in the feed like any other.
- The snooze sheet gets "Just in case · when relevant" between the divider and Archive. The card and its buttons stay the same for every blip.
- No inbox. Sorting happens when a blip comes up in the feed: read it, Next to keep it coming back, or Just in case.
- After reading a Read soon link: go back to the blip, add an entry with what you took from it, and send it to Obsidian. This uses the existing buttons, so nothing new is built. Reading, highlights and notes inside Blips are put off. Opening the copy or the original is enough for now.
- Done when: sharing or pasting a URL creates a link blip, a second save of the same URL (with `utm_` added) shows "Already saved", Read copy appears once the copy is downloaded, and a Just in case blip never shows in the feed but is listed in All.

### Step 7: related items
- The server indexes `notes/` and blips, including Just in case blips. Embeddings: AIGW works on the Mac, so use it here. Set up on 30 Dec: an AIGW policy "Blips embeddings" (embedding models only, $1/day cap). The key is in `~/.blips/aigw-key` and the endpoint URL (OpenAI embeddings format) in `~/.blips/aigw-url`, both outside the repo because the repo is public. Model: `baai-bge-m3-interactive` (1024 dimensions, about 8k tokens per input, so long notes are cut or split). It beat `qwen3-embedding-8b-ericai` on a small test (13/14 vs 9/14 top-1), see `~/.blips/setup/embtest.mjs`. The endpoint is on the Ericsson network, so the Pi probably can't reach it. The same model must embed both blips and notes. On the Pi, Ollama runs the same model (step 10).
- What gets embedded: every `.md` file in `notes/` (personal notes included, Adam agreed on 30 Dec) and every blip that isn't deleted. A note is embedded as its file name plus its text without frontmatter. A blip is embedded as its text, the copy title for links, and its visible entries.
- Where: a table `embeddings` in `blips.db` (kind `note` or `blip`, the note path or blip id, model, a hash of the embedded text, the vector as float32 bytes). About 4 KB per item. Nothing goes into the repo, the vault or the phone. The phone gets only titles and ids back.
- Keeping it up to date: an item is embedded again only when its text hash or the model changes. Notes: the server scans `BLIPS_VAULT/notes` on start and every 10 minutes, embeds new and changed notes, and removes rows for notes that are gone. Blips: after each sync, the server queues the blips that changed and embeds them in the background a few seconds later, so a burst of edits is one request. Deleted blips lose their row. If embeddings aren't ready (no key) or the gateway fails, related items are empty and the next scan or sync tries again.
- The row: at the end of the card, after the last entry, a "Related" heading and boxes that scroll sideways (3 to 5). It scrolls with the card, so on a long blip you only see it at the end. Each box shows its kind (Just in case, Blip or Note), a title up to two lines, a second line (for a blip its date, for a note "opens in Obsidian"), and a small arrow button in the corner.
- Tapping the box links it to the current blip: the box turns orange with "Linked", and a link entry appears in the blip with an optional "Add why" under it. Tapping the box again unlinks it and removes the entry. No toast and no Undo.
- "Add why" opens the normal entry field with "Why link <title>?" above it. The text is stored on the link entry.
- The arrow opens the item. A blip or Just in case page opens like any blip, with Read copy and Original and a "Link to this blip" button at the bottom. A vault note opens in Obsidian with `obsidian://open`, with no preview in Blips.
- There is no dismiss. A box you don't tap stores nothing and may come back next time if it's still a top match. A linked item stays in the row (orange) so it can be unlinked.
- Data: a link is its own record (from blip, to blip or note path, `why`, `createdAt`, `updatedAt`, `deletedAt`), soft-deleted when unlinked so sync works. Related items are not stored, so they can be recomputed after re-embedding.
- One-way for now: only the blip you linked from shows the link. The record holds both ends, so "Linked from …" on the other side can be added later without changing the data.

### Step 7b: search in All
- A search field at the top of the All tab. The feed has no search.
- Results include blips and Just in case blips only. Vault notes are left to Obsidian's own search.
- Two kinds of match share the one field. Text matching runs in the app against IndexedDB, so it works offline and can be built before step 7. Matching by meaning ("that article on spacing practice") uses the step 7 embeddings, embedding the query in place of a blip's text, and is added when the server can be reached.
- Done when: typing a word finds blips that contain it while offline, and a description with none of the blip's words finds it when the server is up.

### Step 8: reading notes and lessons
- Put off (Adam, 30 Dec). A note's arrow opens Obsidian, on the Mac and on the phone (the Obsidian app), and that is enough for now. The phone's vault has the same name, so the same link works there. Read-only note pages in Blips and lessons from `Learning Telecoms/published/` wait until there is a need.

### Step 9: Claude moves
- Writing prompts, content suggestions, breaking down quests, then one-off apps (in a sandboxed iframe on a separate origin). An app is a single HTML page or a Markdown page. The existing lessons in `Learning Telecoms/published/` are not ported.
- Built in two parts, with a pause for Adam to test between them: 9a the chat (sheet, chat records, sync, streaming replies), then 9b apps.
- The API key stays on the server, never in the app. Model: `claude-opus-5-5-kiro` through AIGW, with no fallback (Adam, 30 Dec), so a Kiro failure shows as an error and costs nothing. Set up on 30 Dec like the embeddings: its own policy "Blips chat" ($1/day cap), the key in `~/.blips/chat-key` and the endpoint in `~/.blips/chat-url`, never in the repo. The endpoint takes Anthropic's Messages format (`x-api-key`, `anthropic-version`) and streams. Like the embeddings, the Pi probably can't reach it.
- Chat: a tall sheet over the card, so the blip's title stays visible behind it. Swipe down returns to the card. Past chats for this blip are chips across the top, with "+ New" and a "…" chip (Rename, Start over, Delete). Messages, then the composer at the bottom.
- Opening the chat: the entry composer gets a small chat button left of the field. With text typed, it sends the text to Claude and opens the sheet. With the field empty, it opens the sheet on the last chat. The card gets no new button.
- No starting-point buttons (Make an app, Find resources…). You say what you want in the chat.
- An app made in a chat appears in the blip as an app entry: a box with the app's name that opens it. The same box shows in the conversation. A chat has one app, and it is updated as the chat goes on. Apps are also listed in the Apps tab. In the Obsidian note, an app entry is one line ("Made the app Paper sprint timer").
- Deleting an app entry (swipe, step 6c) deletes the entry and the app. The chat stays, so you can ask for the app again. Start over and Delete in the "…" menu remove the chat and its app together.
- Data: a chat is its own record (blip id, messages, app id, `createdAt`, `updatedAt`, `deletedAt`), like links in step 7. An app entry is an entry with an `appId`. Deleting is a soft delete, so sync works.

## Stage C: move to the Pi

### Step 10: deploy to the Pi
Tested from the phone over SSH on 30 Dec (`~/blips-test`, since removed): the server runs on the Pi, the phone loads it over HTTPS, and bge-m3 embeds on the Pi's CPU.

The Pi: 64-bit ARM (aarch64), Debian 13, 7.6 GB RAM (5 GB available), 37 GB disk free. It already has git 2.47 and Tailscale 1.106, logged in as `pi`, and the phone is on the tailnet. Its address is `https://pi.<tailnet>.ts.net`.

Setup, in order:
- Node: the server needs Node 22.13 or newer (`node:sqlite`). Debian only has 20.19. Use NodeSource's Node 24 apt repo, which installs `/usr/bin/node` for systemd. Don't use nvm, because it installs under the home folder. The test used the portable `node-v24.24.0-linux-arm64` tarball from nodejs.org, and the server ran on it.
- Code: clone the public repo (`https://github.com/adamorucu/blips.git`) and run `npm install` in `server/`. npm reports 3 high vulnerabilities, all from `domutils` under `linkedom` (CPU use or a crash on very deeply nested pages, no code execution). Don't run `npm audit fix --force`, because it downgrades `linkedom` to 0.0.2 and breaks readable copies. Give the copy job a time limit, so a bad page only fails its own copy.
- systemd: a unit that runs `node index.js` in the clone's `server/` as `adam`, with `BLIPS_VAULT`, `BLIPS_LESSONS` and the embedding settings below, and restarts turned on.
- HTTPS: `tailscale serve --bg 8787`. Serve is now turned on for the tailnet.
- Access: no token for now. The server listens only on 127.0.0.1 (`BLIPS_HOST`), so the only way in is `tailscale serve`, which only devices on the tailnet can reach. Add a token if something outside the tailnet ever needs access.
- Vault: a read-only git clone of `adamorucu/vault` (private) with a deploy key that has no write access, `--depth 1` (the full `.git` is 376 MB), pulled on a timer. The Mac's obsidian-git now pushes automatically. The Pi doesn't need Obsidian or Obsidian Sync. Lessons: `Learning Telecoms` is not a git repo, so the Mac copies `published/` to the Pi with rsync.
- Embeddings: Ollama with `bge-m3`, the same model as AIGW on the Mac. Ollama's install script adds a systemd service. `server/embeddings.js` works with it unchanged: the URL file holds `http://localhost:11434/v1/embeddings`, the key file holds any word, and `BLIPS_EMBED_MODEL=bge-m3`. Ollama's build may give different vectors from AIGW's, so the Pi embeds everything again.
- Embedding speed on the Pi (CPU only): a short query takes 0.4 s once the model is loaded. Loading takes 25 to 45 s, and Ollama unloads the model after 5 idle minutes. We keep that default (no `OLLAMA_KEEP_ALIVE`), because the wait doesn't matter much. So the first search by meaning after an idle spell hits the 5 s timeout and shows only text matches, and a search half a minute later works. A 20,000-character text took 94 s. At that rate the first scan of the 279 notes (332,000 characters) takes about 25 minutes.
- Code change for the Pi: the embedding batch size (32) and timeout (60 s) come from config, because a batch of long notes takes longer than 60 s on the Pi. Ollama runs bge-m3 with a 4096-token context, against about 8k on AIGW, so set the context to 8192 or the ends of the longest notes are left out. Only a few notes are that long (90% are under 2,000 characters).
- Claude: off on the Pi for now (Adam, 30 Dec). With no key, `/api/chat` answers 503 and the chat sheet shows the error. Step 9b (apps) comes after the move.
- sqlite3: `sudo apt install sqlite3`, for the backup only. The server uses Node's built-in SQLite.

Then:
- Data: the Pi starts empty. The blips so far were tests and are not moved (Adam, 30 Dec). Install the app from the Pi address and import the Things export (`~/.blips/things/`: `node dump.mjs && node build.mjs`). Import writes to IndexedDB, and sync uploads it.
- Readable copies: before the Pi fetches pages, block links to private and local addresses (192.168.x, 10.x, 127.x, the Pi itself), checked after each redirect. On the Mac this doesn't matter, but on the Pi a saved link could otherwise read pages from the home network.
- Nightly backup: copy the SQLite file with `sqlite3 .backup` on the Pi, and the Mac pulls the copy over the home network when it's on.
- Done when: the phone uses the Pi app, the blips are in the Pi's database, related items work on the phone, the app opens in airplane mode, and a backup file exists on the Mac.
- Needs Adam: approving installs on the Pi (sudo), and the vault deploy key on GitHub. Adam can reach the Pi from the phone over Tailscale and SSH, also away from home. T3 Connect couldn't link the Pi, because "Linked environments" is off in its T3 and doesn't appear in its settings.

### Step 11: capture Shortcut
- `POST /api/capture` creates a blip. The phone reaches it over Tailscale, so no token (step 10). An iOS Shortcut, also in the share sheet, asks for text (or takes the shared text or URL) and sends it. For a thought it asks only for the text: no type menu.
- If the Pi can't be reached, the text goes to Apple Reminders, which Things picks up anyway, and the notification says so. Check first whether a Shortcut can carry on after "Get Contents of URL" fails. If it can't, flip the order: add the reminder first, send to the Pi, and delete the reminder when the send succeeds.
- For a URL, the Shortcut asks the same things as the save sheet in step 6b (optional reason, Read soon or Just in case), and the server runs the same duplicate check. On a duplicate it adds the reason as an entry to the first blip and says so in its reply.
- Done when: sharing from Safari creates a blip that appears in the feed.

## Later
- Store blips with a column per field and entries in their own table, if steps 7 to 9 need queries over fields. Step 6 stores each blip as JSON, so this needs a migration.
- Import all Things to-dos as blips once, if Blips becomes the to-do app.

## Open questions
- Claude moves on the Pi: which API and key. AIGW is probably only reachable from the Ericsson network, and no model that runs on the Pi is good enough, so this likely means a paid Anthropic API key on the Pi.
- Does Ollama's bge-m3 on the Pi find the same notes as AIGW's? Check by running `~/.blips/setup/embtest.mjs` against the Pi.
