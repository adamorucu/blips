# Blips plan

Build in steps. Each step ends with something Adam can use on his phone. Start the next step only after the current one works.

Design reference: `mockup/v3-feed.html` (feed and snooze sheet) and `mockup/v1.html` screens 4 and 5 (new blip, All tab).

## Step 0: first vertical (the smallest working app)
- Files: `index.html`, `app.js`, `style.css`, `sw.js`, `manifest.json`, `icon.png`, `jsconfig.json`.
- Data: IndexedDB, one store `blips`. A blip is `{ id, text, entries: [], createdAt, updatedAt, seenCount, lastSeenAt, snoozedUntil, archivedAt, sentToObsidianAt }`. Only `id`, `text`, the timestamps and `seenCount` are used in this step.
- Top: Feed / All tabs and a **+** button that opens the new-blip screen.
- Feed: a random blip that isn't snoozed, archived or sent. **Next** picks another random blip and adds one to `seenCount`. The three round buttons are drawn but do nothing yet.
- All: every blip, newest first.
- Offline: the service worker caches the app's files. The manifest makes the app installable.
- Look: the v3 style from the start.
- Done when: it runs locally on the Mac, it's deployed to GitHub Pages, it's added to the phone's home screen, and it opens in airplane mode with the blips still there.
- Needs Adam: create the public GitHub repo, approve the push, and turn on Pages.

## Step 1: add entry
- The large middle button opens a text field above the keyboard. Saving adds `{ text, at }` to `entries`.
- The card shows the entries as a dated list and scrolls when it's long.

## Step 2: snooze and archive
- The snooze sheet offers 1 day, 1 week, 1 month and Archive.
- Snoozing sets `snoozedUntil` and counts as seen. Archiving sets `archivedAt`. Either one moves to the next blip.
- After Archive, show "Archived · Undo" for a few seconds.
- All shows labels for snoozed and archived blips.

## Step 3: send to Obsidian
- Opens `obsidian://new?vault=…&file=+inbox/<title>&content=…`. The note has the blip text as its title and the entries as a dated list. No `[!llm]` callout.
- Sets `sentToObsidianAt`, and the blip leaves the feed.
- Test first: the exact vault name, and what happens with long content, since URLs have a length limit.

## Step 4: export and import
- Export all blips as a JSON file and import them back. This is the only backup while the phone holds the data.

## Later (not planned yet)
- Capture from other apps with an iOS Shortcut that opens `?capture=…`.
- Editing and deleting blips and entries.
- Related blips.
- A feed algorithm better than random.
- Sync and backup through the Pi, and LLM moves.
