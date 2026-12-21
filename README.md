# droidleash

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
- **An inbox window** — unread by default, toggle to all, `Ctrl+A` or the global
  `Ctrl+Alt+R` to mark everything read, per-row copy, call and SMS.
- **A phone book** of its own, the third tab next to Unread and All: every contact from the
  phone, searchable as you type and ignoring accents (`meszaros` finds `Mészáros`, a few digits
  find the number). Every row has call and SMS icons; clicking the row calls, `Ctrl+click` texts, and dragging a row into the quick-call strip
  pins them — the strip is a drop target in every view, whether or not a phone is connected,
  and dropping a pinned person on the bin removes them again.
- **A quick-call strip** under the titlebar: contacts are dragged in from the phone book, dragged
  to reorder, and dropped on the bin that opens at the end of the strip while dragging to remove
  them. There is no `+` tile — the **Book** tab is the way in, and an empty strip says so.
  Avatars are the real contact photos, cached beside the database so they survive the phone
  going away.
- **Every strip entry calls and texts.** Avatars always carry their digit pill from the
  left, 1 through 9 and 0 for the tenth. Hovering one reveals the call icon on the left and
  the SMS icon on the right; clicking an icon places the call or opens a new-SMS card, while
  clicking the avatar itself does nothing. Holding `Ctrl` shows the call icon on every avatar
  and `Ctrl` with a digit dials the person under it; holding `Alt` shows the SMS icon and
  `Alt` with a digit texts them. Nothing is registered globally, so the shortcuts only exist
  while the inbox has the keyboard.
- **Message rows borrow those photos too**, matched by contact name or by the last nine digits
  of the number — and show the phone-book name instead of a bare number. Avatars across the
  strip, phone book and list show the contact's number in their tooltip.
- **The bridge says what it is doing** where the strip ends: a pulsing dot and *Waiting for
  phone* while nothing is connected, an indeterminate bar while a phone-book sync is in flight,
  then *Synced 42 contacts* or *No answer from the phone*. Nothing is dimmed to mean "no phone" —
  the strip keeps its full colour, and only a call's own affordance is greyed.
- **A dark mode setting** in the gear menu (and the tray menu), remembered across restarts.
  It recolours the inbox window; cards stay dark either way.
- **A rebindable show/hide shortcut** — the gear in the titlebar, click the keycap, press the
  combination. It is registered globally and remembered across restarts; Backspace clears it.
- **A tray icon** that is always an SMS/phone glyph, with a red count badge, and a dimmed,
  slashed variant while muted.
- **It comes up with the session, in the tray.** The entry in `~/.config/autostart` launches
  the app with `--hidden`, so a login never raises the inbox — and a launch that finds an
  instance already running leaves its window exactly where it is. Toggle it from the tray
  menu, or from the CLI; the `.desktop` file is the state, so Cinnamon's own Startup
  Applications panel and the checkbox cannot disagree.
- **Missed calls** appear in the inbox and count toward the badge, but never pop a card. The
  phone syncs them from its call log on connect, after the desktop resumes and every few
  minutes, so calls that arrive while the PC is asleep still show up — and one stops counting
  as soon as the phone's own call log has seen it. Marking one read in the inbox (or marking
  everything read) clears its `new` flag on the phone and dismisses the missed-call
  notification there, so the two sides do not drift apart.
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
node cli.js missed-read 384 383    # the phone acknowledged these call-log entries
node cli.js open | toggle | mark-all-read | mute | unmute | dark | light | status
node cli.js call-out "Anna"        # needs the phone bridge; reports "no phone connected"
node cli.js shortcut "Control+Alt+S"   # rebind show/hide; "" turns it off
node cli.js autostart on           # start with the session, hidden; "off" removes the entry
```

## Tests

```sh
npm test        # 26 tests: token extraction, SQLite persistence, phone book, missed-call sync
```

## How it fits together

`main.js` owns the store, tray, windows and the socket. Renderers under `renderer/` are plain
HTML/CSS/JS — the window and the cards share one design language — and talk to the main
process through two small preloads. `lib/tokens.js` holds the code-extraction heuristics,
`lib/store.js` the SQLite-backed store, `lib/db.js` the schema.

Commands arrive on a unix socket (`$XDG_RUNTIME_DIR/droidleash.sock`, otherwise `$TMPDIR`),
one JSON object per line, and are answered on the same connection:

```json
{"cmd":"send","sender":"Anna","text":"A kódod: 483920"}
{"cmd":"call","sender":"Édesanyám"}
{"cmd":"call-out","number":"+36301234567"}
```

The phone book comes the other way, one frame per sync, photos as base64 JPEG thumbnails
(the desktop cannot read the phone's storage):

```json
{"t":"contacts","list":[{"key":"36301112233","name":"Anna","number":"+36 30 111 2233","photo":"/9j/4AAQ…"}]}
```

`{"t":"sync-contacts"}` asks for a fresh one — sent on every connect, and by the *Sync* button
in the phone-book view. `{"cmd":"contacts","list":[…]}` feeds the same list into the desktop
over the socket, so the strip and the panel are testable without a phone.

Missed calls go the other way with a CallLog id and timestamp, and the desktop acknowledges
each one:

```json
{"t":"missed-call","sender":"+36301234567","ts":1797360000000,"call_id":384}
{"t":"missed-ack","call_id":384}
```

`{"t":"sync-missed"}` asks the phone to re-check its call log — sent on every connect, when
the desktop resumes from sleep, and every three minutes, so a call seen on the phone stops
counting here without waiting for a reconnect.

A call seen on the phone is not missed any more, and the phone's call log says so: the dialer
clears its `new` flag. Every sync follows the `missed-call` frames with the ids it has cleared,
and the desktop drops their unread flag — the app mirrors the phone instead of remembering
calls the phone has forgotten. Ids the desktop never stored are ignored, and a call deleted
from the phone's log is left alone: mirroring that would need the whole log every time, and it
is not what the unread count is for.

```json
{"t":"missed-read","call_ids":[383,381,378]}
```

`{"cmd":"missed-read","call_ids":[…]}` does the same on the desktop over the socket
(`node cli.js missed-read 383 381`), so the clearing is testable without a phone.

The other direction runs when a missed call is read on the desktop: the phone clears the
matching CallLog `new` flag and closes the dialer's missed-call notifications. The sender is
sent along so only that caller's notification is dismissed when several are stacked.

```json
{"t":"missed-dismiss","calls":[{"call_id":384,"sender":"+36301234567"}]}
```

## The Android app

A sideloaded Kotlin app (`android/`) that keeps one WebSocket to the desktop and forwards
SMS as they arrive. It is not on Google Play and cannot be: Play restricts the SMS permission
group to apps that are the device's default SMS handler, which a mirroring companion has no
business becoming. `adb install` is the distribution channel.

```sh
cd android
ANDROID_HOME=~/Android/Sdk ~/Android/gradle-8.10.2/bin/gradle :app:assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

In the app: paste the host, port and token that the desktop prints at startup (or ask it with
`node cli.js bridge-info`), then grant permissions and allow background operation. Opening the
app connects it.

What it needs and why:

| Permission | Why |
|---|---|
| `RECEIVE_SMS` | `SMS_RECEIVED` still reaches sideloaded apps; only `SMS_DELIVER` is the default handler's |
| `READ_SMS`, `SEND_SMS` | history and replies |
| `READ_PHONE_STATE`, `READ_CALL_LOG` | missed calls (the state listener no longer reports numbers) |
| `WRITE_CALL_LOG` | clear a missed call's `new` flag once it was read on the desktop |
| `CALL_PHONE` | placing a call when the desktop asks |
| `READ_CONTACTS` | the phone book behind the quick-call strip, photos included |
| `ACCESS_LOCAL_NETWORK` | Android 16+; open at target 36, gated from 37 |
| Notification access | not a runtime permission: allow Droidleash in Notification access settings (button in the app) so it can tell SMS the phone's SMS app shows from messages filed into the Spam & blocked folder, and dismiss missed-call notifications read on the desktop |

`SMS_RECEIVED` reaches non-default SMS apps even for messages the default SMS app blocks as
spam; the Telephony provider row carries no spam flag either. Droidleash therefore holds each
incoming SMS briefly and forwards it only once the default SMS app posts its notification. A
message the SMS app never notifies for (its spam folder) is dropped on the phone. Without
notification access the app falls back to forwarding every SMS.

Four things worth knowing, all learned the hard way:

- **`ACTION_CALL` from a service is silently dropped.** `startActivity` on a `tel:` intent out of
  the foreground service is refused by the background-activity-launch rules — the call never
  happens, and nothing surfaces to the desktop. `TelecomManager.placeCall` is the way in: Telecom
  raises the in-call UI itself, and the service needs no activity of its own.
- **`ACCESS_LOCAL_NETWORK` is a runtime permission from Android 16.** Declaring it is not enough:
  without the grant, LAN sockets time out while loopback and the internet keep working — and a
  system app that holds the grant reaches the same host, which makes it look like anything but a
  permission problem. The app requests it alongside SMS and phone permissions.
- **Android picks a default network per app**, and it is not always Wi-Fi. With mobile data up, a
  private address is unroutable; the app therefore binds its socket to the Wi-Fi/Ethernet network
  explicitly instead of trusting the default route.
- **A call placed from the desktop has to light the phone's display itself.** The dialer's
  in-call activity carries `turnScreenOn`, but that only applies when the activity resumes —
  and an activity that resumes into a dark screen is paused (`sleep`) and recreated before it
  draws. A call placed at a locked, sleeping phone therefore reached the contact with a black
  display for several seconds, or for its whole length if it was short. `placeCall` now takes
  a short `SCREEN_BRIGHT_WAKE_LOCK | ACQUIRE_CAUSES_WAKEUP` before handing the number to
  Telecom, so the display is already on when the dialer's screen comes up over the keyguard,
  photo and all. Android 15+ documents `TURN_SCREEN_ON` as required for that flag, but the
  permission is `signature|privileged`; the flag still wakes the display on the phone, and the
  user-grantable alternatives do not exist either (`USE_FULL_SCREEN_INTENT` is privileged
  here, and a background activity launch needs `SYSTEM_ALERT_WINDOW`).
- **Cleartext `ws://` is blocked by default** for targetSdk 28+; `usesCleartextTraffic` is set
  deliberately, since the bridge never leaves the LAN.

## Roadmap

- Android bridge: SMS in, SMS out, missed calls, call initiation — **LAN only** by design, no
  cloud relay, no third-party account.

## Why the app looks like it does

The first version was GTK3 with hand-written CSS against the system theme. It was rebuilt on
Electron because GTK's CSS subset has no flexbox and no real transitions, and iterating meant
restarting a daemon to look at a window. A web renderer inside a native window gives the same
result with a feedback loop measured in seconds.
