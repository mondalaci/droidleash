# smsbridge

A desktop SMS notifier that puts the code where you need it — in your clipboard — and gets
out of the way.

The desktop half is complete and working. The Android half (the part that actually talks to
the phone) is not written yet; messages are currently fed in by hand through a CLI, which is
deliberate: the desktop app is finished and testable before the bridge exists.

## What it does

- **A card for every arriving SMS**, bottom-right, stacking upward, following workspace
  switches. `Ctrl+C` copies the extracted one-time code; the code is printed on the chip so
  you see what will be copied before you copy it.
- **Hold to send.** Replying requires holding `Ctrl+Enter` or the Send button for a full
  second, with the button filling as a progress bar. A burst of typing cannot send anything.
- **Token extraction** that refuses the near-misses: forint amounts, phone numbers, postal
  codes, and bank names like "OTP".
- **An inbox window** — unread by default, toggle to all, `Ctrl+Shift+A` or the global
  `Ctrl+Alt+R` to mark everything read, per-row copy and call.
- **A tray icon** that is always an SMS/phone glyph, with a red count badge, and a dimmed,
  slashed variant while muted.
- **Missed calls** appear in the inbox and count toward the badge, but never pop a card.
- **SQLite persistence** via Node's built-in `node:sqlite` — no native module to rebuild.

## Running it

```sh
npm install
npm start            # or ./run.sh
```

`run.sh` exists because an environment with `ELECTRON_RUN_AS_NODE=1` silently makes Electron
run as plain Node.

Drive it from a terminal:

```sh
node cli.js send "Anna" "A kódod: 483920"
node cli.js call "Édesanyám"
node cli.js open | toggle | mark-all-read | mute | unmute | status
node cli.js call-out "Anna"        # needs the phone bridge; reports "no phone connected"
```

## Tests

```sh
npm test        # 13 tests: token extraction, SQLite persistence, settings
```

## How it fits together

`main.js` owns the store, tray, windows and the socket. Renderers under `renderer/` are plain
HTML/CSS/JS — the window and the cards share one design language — and talk to the main
process through two small preloads. `lib/tokens.js` holds the code-extraction heuristics,
`lib/store.js` the SQLite-backed store, `lib/db.js` the schema.

Commands arrive on a unix socket (`$XDG_RUNTIME_DIR/smsbridge.sock`, otherwise `$TMPDIR`),
one JSON object per line, and are answered on the same connection:

```json
{"cmd":"send","sender":"Anna","text":"A kódod: 483920"}
{"cmd":"call","sender":"Édesanyám"}
{"cmd":"call-out","number":"+36301234567"}
```

## Roadmap

- Android bridge: SMS in, SMS out, missed calls, call initiation — **LAN only** by design, no
  cloud relay, no third-party account.
- Autostart entry.

## Why the app looks like it does

The first version was GTK3 with hand-written CSS against the system theme. It was rebuilt on
Electron because GTK's CSS subset has no flexbox and no real transitions, and iterating meant
restarting a daemon to look at a window. A web renderer inside a native window gives the same
result with a feedback loop measured in seconds.
