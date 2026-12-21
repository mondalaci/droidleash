// Droidleash — desktop side.
// Owns the message store, the tray badge, the inbox window and the cards.
// The Android bridge will talk to the unix socket below.

const { app, BrowserWindow, Tray, Menu, globalShortcut, ipcMain, nativeImage, clipboard, screen, powerMonitor } = require("electron");
const path = require("path");
const net = require("net");
const fs = require("fs");
const os = require("os");
const { Store } = require("./lib/store");
const { openDb } = require("./lib/db");
const { Bridge } = require("./lib/bridge");
const autostart = require("./lib/autostart");

const SOCK = path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), "droidleash.sock");
// --hidden is what the autostart entry passes: the app comes up in the tray only, and a
// launch that finds an instance already running leaves its window where it is.
const HIDDEN_START = process.argv.includes("--hidden");
const MARK_READ_ACCEL = "Control+Alt+R";
const DEFAULT_TOGGLE_ACCEL = "Control+Alt+S";
const INBOX_WIDTH = 560;
const LIST_MAX = 560;
const STRIP_SEED = 8;
// how often the desktop asks the phone what its call log still shows as missed
const MISSED_SYNC_MS = 3 * 60 * 1000;

let store = null;
let muted = false;
let darkMode = false;
let bridge = null;
let bridgeConnected = false;
let filter = "unread";
let phonebookError = null;
let phonebookAt = 0;      // when the last phone book arrived, so the UI can show the sync
let phonebookCount = 0;
let toggleAccel = DEFAULT_TOGGLE_ACCEL;
let startAtLogin = false;
let tray = null;
let inbox = null;
let iconWin = null;
const cards = [];

// ---------------------------------------------------------------- state

function snapshot() {
  return {
    ...store.snapshot(filter, muted),
    bridge: bridgeConnected,
    darkMode,
    phonebookError,
    phonebookAt,
    phonebookCount,
    shortcut: toggleAccel,
    shortcutProblem: toggleProblem,
  };
}

function pushState() {
  if (inbox && !inbox.isDestroyed()) {
    inbox.webContents.send("state", snapshot());
  }
}

async function refreshTray() {
  if (!tray) return;
  const count = store.unreadCount;
  tray.setToolTip(count ? `${count} unread${muted ? ", muted" : ""}` : `Droidleash${muted ? " (muted)" : ""}`);
  if (!iconWin) return;
  try {
    const url = await iconWin.webContents.executeJavaScript(`drawIcon(${count}, ${muted}, 48)`);
    tray.setImage(nativeImage.createFromDataURL(url));
  } catch (e) {
    console.error("tray icon failed:", e.message);
  }
  if (trayMenu) {
    const item = trayMenu.getMenuItemById("mute");
    if (item && item.checked !== muted) item.checked = muted;
    const read = trayMenu.getMenuItemById("read");
    if (read) read.enabled = count > 0;
    const dark = trayMenu.getMenuItemById("dark");
    if (dark && dark.checked !== darkMode) dark.checked = darkMode;
    const login = trayMenu.getMenuItemById("autostart");
    if (login && login.checked !== startAtLogin) login.checked = startAtLogin;
  }
}

function afterChange() {
  refreshTray();
  pushState();
}

// ---------------------------------------------------------------- phone book

// Contact photos arrive as base64 from the phone; they live beside the database
// so the strip still has faces when the phone is away.
function avatarFile(key) {
  const hash = require("crypto").createHash("sha1").update(String(key)).digest("hex");
  return path.join(app.getPath("userData"), "avatars", `${hash}.jpg`);
}

function saveAvatar(key, base64) {
  try {
    const file = avatarFile(key);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(base64, "base64"));
    return file;
  } catch (e) {
    console.error(`avatar for ${key} not saved: ${e.message}`);
    return null;
  }
}

function applyContacts(list, error = null) {
  if (error) {
    console.log(`phone book unavailable: ${error}`);
    // the phone answered, it just had nothing to give: the sync is over either way
    phonebookError = error;
    phonebookAt = Date.now();
    pushState();
    return;
  }
  phonebookError = null;
  const before = store.strip().length;
  const mapped = list
    .filter((c) => c && (c.name || c.number))
    .map((c) => {
      const key = String(c.key || c.number || c.name);
      return {
        key,
        name: c.name || c.number || "Unknown",
        number: c.number || "",
        photo: c.photo ? saveAvatar(key, c.photo) : null,
      };
    });
  const res = store.syncContacts(mapped);
  for (const key of res.removed) {
    try { fs.unlinkSync(avatarFile(key)); } catch {}
  }
  console.log(`phone book: ${res.count} contacts, ${res.removed.length} gone`);
  phonebookAt = Date.now();
  phonebookCount = res.count;
  // a strip emptied by the book itself (not by the user) may be filled again
  if (before > 0 && store.strip().length === 0) store.setSetting("strip_seeded", "0");
  seedStrip();
  afterChange();
}

/** First sync fills the strip with whoever has been texting, so it is never bare. */
function seedStrip() {
  if (store.setting("strip_seeded") === "1" || store.strip().length) {
    if (store.strip().length) store.setSetting("strip_seeded", "1");
    return;
  }
  let n = 0;
  for (const recent of store.contacts(STRIP_SEED)) {
    const hit = store.findContact(recent.sender);
    if (hit && store.pin(hit.key)) n++;
  }
  if (n) {
    store.setSetting("strip_seeded", "1");
    console.log(`strip seeded with ${n} contact(s)`);
  }
}

// ---------------------------------------------------------------- delivery

function deliver({ sender, text, avatar = null, kind = "sms", ts = null, callId = null }) {
  const msg = store.add({ sender: sender || "Unknown", text, avatar, kind, ts, callId });
  if (msg.duplicate) {
    console.log(`duplicate ${kind} from ${msg.sender} (call ${callId}) ignored`);
    return msg;
  }
  console.log(`stored ${kind} from ${msg.sender} (unread ${store.unreadCount})`);
  if (kind === "missed-call") {
    console.log("no card: missed calls never pop up");
  } else if (muted) {
    console.log("suppressed: muted");
  } else {
    showCard(msg);
  }
  afterChange();
  return msg;
}

// ---------------------------------------------------------------- inbox

function createInbox() {
  inbox = new BrowserWindow({
    width: INBOX_WIDTH,
    height: 480,
    minWidth: 460,
    minHeight: 240,
    frame: false,
    show: false,
    backgroundColor: darkMode ? "#17181c" : "#ffffff",
    skipTaskbar: false,
    webPreferences: { preload: path.join(__dirname, "preload-inbox.js") },
  });
  inbox.loadFile(path.join(__dirname, "renderer/inbox.html"));
  inbox.on("ready-to-show", () => inbox.show());
  inbox.on("close", (e) => {
    if (!app.isQuitting) { e.preventDefault(); inbox.hide(); }
  });
  inbox.on("closed", () => { inbox = null; });
  return inbox;
}

function showInbox() {
  if (!inbox || inbox.isDestroyed()) createInbox();
  inbox.show();
  inbox.focus();
  pushState();
}

function toggleInbox() {
  if (inbox && !inbox.isDestroyed() && inbox.isVisible()) inbox.hide();
  else showInbox();
}

// ---------------------------------------------------------------- cards

function cardLayout() {
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  return { display, area: display.workArea };
}

function placeCards() {
  const { area } = cardLayout();
  let bottom = area.y + area.height - 28;
  for (const w of cards) {
    if (w.isDestroyed()) continue;
    const [cw, ch] = w.getSize();
    w.setPosition(area.x + area.width - cw - 28, Math.round(bottom - ch));
    bottom -= ch + 8;
  }
}

function createCardWindow(additionalArguments) {
  const card = new BrowserWindow({
    width: 380,
    height: 300,
    frame: false,
    transparent: true,
    resizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, "preload-card.js"),
      additionalArguments,
    },
  });
  card.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  card.loadFile(path.join(__dirname, "renderer/card.html"));
  cards.push(card);
  card.on("closed", () => {
    const i = cards.indexOf(card);
    if (i >= 0) cards.splice(i, 1);
    placeCards();
  });
  card.once("show", () => { placeCards(); card.focus(); });
  return card;
}

function showCard(msg) {
  const card = createCardWindow([`--msg=${msg.id}`]);
  card.webContents.on("did-finish-load", () => {
    const row = store.snapshot("all", muted).messages.find((m) => m.id === msg.id);
    card.webContents.send("card-data", row);
  });
  return card;
}

/** A new-SMS card for a phone-book contact (or a raw number), reusing the reply card. */
function openCompose(key) {
  const raw = String(key || "").trim();
  const contact = store.getContact(raw) || store.findContact(raw);
  const number = (contact && contact.number)
    || (/^[+\d][\d\s().-]*$/.test(raw) ? raw : "");
  if (!number) {
    console.log(`sms compose skipped: no number for ${raw || "(empty)"}`);
    return null;
  }
  const card = createCardWindow([]);
  card.composeTo = number;
  card.composeName = (contact && contact.name) || number;
  card.webContents.on("did-finish-load", () => {
    card.webContents.send("card-data", {
      compose: true,
      sender: card.composeName,
      number,
      avatar: contact && contact.avatar ? contact.avatar : null,
    });
  });
  return card;
}

// ---------------------------------------------------------------- tray

let trayMenu = null;

function buildTray(icon) {
  tray = new Tray(icon);
  tray.setToolTip("Droidleash");
  tray.on("click", toggleInbox);

  trayMenu = Menu.buildFromTemplate([
    { label: "Inbox", click: showInbox },
    { id: "read", label: "Mark all as read", click: () => markAllRead("tray menu") },
    { type: "separator" },
    {
      id: "mute", label: "Mute notifications", type: "checkbox", checked: muted,
      click: (item) => setMuted(item.checked, "tray menu"),
    },
    {
      id: "dark", label: "Dark mode", type: "checkbox", checked: darkMode,
      click: (item) => setDarkMode(item.checked, "tray menu"),
    },
    {
      // the entry starts it with the desktop session, in the tray and never in the way
      id: "autostart", label: "Start at login", type: "checkbox", checked: startAtLogin,
      click: (item) => setStartAtLogin(item.checked, "tray menu"),
    },
    { type: "separator" },
    { label: "Quit", click: () => { app.isQuitting = true; app.quit(); } },
  ]);
  tray.setContextMenu(trayMenu);
}

async function createIconRenderer() {
  iconWin = new BrowserWindow({
    width: 96, height: 96, show: false, frame: false,
    webPreferences: { offscreen: false, backgroundThrottling: false },
  });
  await iconWin.loadFile(path.join(__dirname, "renderer/tray.html"));
  return iconWin;
}

// ---------------------------------------------------------------- actions

function dismissMissedOnPhone(calls, why) {
  if (!calls.length) return;
  if (!bridgeConnected) {
    console.log(`${calls.length} missed call(s) read (${why}); no phone connected to dismiss them`);
    return;
  }
  const sent = bridge.dismissMissedCalls(calls);
  if (sent) console.log(`${calls.length} missed call(s) dismissed on phone (${why})`);
}

function markAllRead(why = "command") {
  const calls = store.unreadCalls();
  const n = store.markAllRead();
  console.log(`marked ${n} as read (${why})`);
  dismissMissedOnPhone(calls, why);
  afterChange();
}

function markRead(id, why = "interaction") {
  const msg = store.get(Number(id));
  if (store.markRead(id)) {
    console.log(`message ${id} read (${why})`);
    if (msg && msg.kind === "missed-call" && msg.callId != null) {
      dismissMissedOnPhone([{ callId: msg.callId, sender: msg.sender }], why);
    }
    afterChange();
  }
}

function setMuted(value, why = "command") {
  muted = !!value;
  if (store) store.setSetting("muted", muted ? "1" : "0");
  console.log(`mute ${muted ? "on" : "off"} (${why})`);
  afterChange();
}

function setDarkMode(value, why = "command") {
  darkMode = !!value;
  if (store) store.setSetting("dark_mode", darkMode ? "1" : "0");
  if (inbox && !inbox.isDestroyed()) inbox.setBackgroundColor(darkMode ? "#17181c" : "#ffffff");
  console.log(`dark mode ${darkMode ? "on" : "off"} (${why})`);
  afterChange();
}

function setStartAtLogin(value, why = "command") {
  // the .desktop file is the state, so the answer comes back from it rather than from `value`:
  // a file that could not be written must not leave a checked box behind
  try {
    startAtLogin = autostart.setEnabled(!!value);
  } catch (e) {
    startAtLogin = autostart.isEnabled();
    console.error(`autostart entry not ${value ? "written" : "removed"}: ${e.message}`);
  }
  console.log(`start at login ${startAtLogin ? "on" : "off"} (${why}): ${autostart.entryPath()}`);
  refreshTray();
}

// ---------------------------------------------------------------- shortcuts
let toggleProblem = null;
let captureHeld = false;

/** While a combination is being captured the grabs are in the way, so they are let go. */
function holdShortcuts(on) {
  if (on === captureHeld) return;
  captureHeld = on;
  if (on) globalShortcut.unregisterAll();
  else registerShortcuts();
}

function registerShortcuts() {
  globalShortcut.unregisterAll();
  globalShortcut.register(MARK_READ_ACCEL, () => markAllRead(MARK_READ_ACCEL));
  toggleProblem = null;
  if (!toggleAccel) return true;
  try {
    const ok = globalShortcut.register(toggleAccel, () => toggleInbox());
    if (!ok) {
      toggleProblem = `${toggleAccel} is taken by another app`;
      console.log(`shortcut ${toggleAccel} is taken by something else`);
    }
    return ok;
  } catch (e) {
    toggleProblem = `${toggleAccel} is not a valid combination`;
    console.log(`shortcut ${toggleAccel} is not a valid accelerator: ${e.message}`);
    return false;
  }
}

/** "" disables the shortcut; a combination another app owns is refused. */
function setToggleAccel(value, why = "settings") {
  const next = String(value || "").trim();
  const previous = toggleAccel;
  toggleAccel = next;
  captureHeld = false;
  if (!registerShortcuts()) {
    const problem = toggleProblem;
    toggleAccel = previous;
    registerShortcuts();
    toggleProblem = problem;
    console.log(`shortcut ${next} refused (${why}), kept ${previous || "none"}`);
    pushState();
    return false;
  }
  if (store) store.setSetting("toggle_shortcut", toggleAccel);
  console.log(`show/hide shortcut: ${toggleAccel || "none"} (${why})`);
  pushState();
  return true;
}

function requestCall(idOrNumber) {
  const numeric = Number(idOrNumber);
  const msg = Number.isFinite(numeric) && String(numeric) === String(idOrNumber)
    ? store.get(numeric) : null;
  let target = msg ? msg.sender : String(idOrNumber);
  // a name or a contact key is not dialable: resolve it to the phone book's own number
  // (the key is digits only, so dialling it raw would lose the country-code "+")
  const contact = store.findContact(target);
  if (contact && contact.number) target = contact.number;
  if (!bridgeConnected) {
    console.log(`call-out to ${target} requested, but no phone is connected`);
    return { ok: false, error: "no phone connected", target };
  }
  bridge.send({ t: "call", number: target, id: msg ? msg.id : null });
  console.log(`call-out -> ${target}`);
  return { ok: true, target };
}

// ---------------------------------------------------------------- socket

function startSocket() {
  try { fs.unlinkSync(SOCK); } catch {}
  const server = net.createServer((sock) => {
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString();
      if (!buf.includes("\n")) return;
      const line = buf.slice(0, buf.indexOf("\n"));
      buf = "";
      let reply = { ok: true };
      try {
        reply = handleCommand(JSON.parse(line));
      } catch (e) {
        reply = { ok: false, error: e.message };
      }
      Promise.resolve(reply).then((r) => sock.end(JSON.stringify(r) + "\n"));
    });
    sock.on("error", () => {});
  });
  server.listen(SOCK, () => {
    fs.chmodSync(SOCK, 0o600);
    console.log("socket:", SOCK);
  });
  return server;
}

function handleCommand(cmd) {
  switch (cmd.cmd) {
    case "send":
      deliver({ sender: cmd.sender, text: cmd.text, avatar: cmd.avatar });
      return { ok: true, unread: store.unreadCount };
    case "call":
      deliver({ sender: cmd.sender, text: "", kind: "missed-call" });
      return { ok: true, unread: store.unreadCount };
    case "open":
      showInbox();
      return { ok: true };
    case "toggle":
      toggleInbox();
      return { ok: true };
    case "mark-all-read":
      markAllRead("command");
      return { ok: true, cleared: store.unreadCount };
    case "set-mute":
      setMuted(cmd.muted);
      return { ok: true, muted };
    case "set-dark":
      setDarkMode(cmd.dark, "command");
      return { ok: true, darkMode };
    case "shot": {
      // pixel-perfect capture through Chromium (no window shadow margins)
      const target = cmd.card ? cards[cards.length - 1] : inbox;
      if (!target) return { ok: false, error: "no window" };
      return target.webContents.capturePage().then((img) => {
        require("fs").writeFileSync(cmd.path, img.toPNG());
        return { ok: true, path: cmd.path, size: target.getContentSize() };
      });
    }
    case "clear": {
      const n = store.clear();
      for (const c of [...cards]) { try { c.close(); } catch {} }
      console.log(`cleared ${n} messages`);
      afterChange();
      return { ok: true, cleared: n };
    }
    case "reply": {
      const m = store.get(Number(cmd.id));
      if (!m) return { ok: false, error: "no such message" };
      if (!bridgeConnected) return { ok: false, error: "no phone connected" };
      bridge.send({ t: "send-sms", to: m.sender, text: cmd.text, id: m.id });
      markRead(m.id, "replied via cli");
      return { ok: true, to: m.sender };
    }
    case "bridge-info":
      return { ok: true, ...bridge.info() };
    case "call-out":
      return { ok: true, ...requestCall(cmd.id || cmd.number) };
    case "contacts":
      // desktop-side phone book injection, for testing without the phone
      applyContacts(cmd.list || [], cmd.error || null);
      return { ok: true, contacts: store.phonebook().length, strip: store.strip().length };
    case "missed-read": {
      // desktop-side call-log acknowledgement injection, for testing without the phone
      const n = store.markCallsRead(Array.isArray(cmd.call_ids) ? cmd.call_ids : []);
      if (n) afterChange();
      return { ok: true, cleared: n, unread: store.unreadCount };
    }
    case "eval":
      if (!inbox) return { ok: false, error: "no inbox" };
      return inbox.webContents.executeJavaScript(cmd.js)
        .then((v) => ({ ok: true, value: v }))
        .catch((e) => ({ ok: false, error: e.message }));
    case "resize":
      if (inbox) inbox.setContentSize(cmd.width || 560, cmd.height || 240);
      return { ok: true, content: inbox ? inbox.getContentSize() : null };
    case "size":
      return { ok: true, bounds: inbox ? inbox.getBounds() : null,
               content: inbox ? inbox.getContentSize() : null };
    case "status":
      return { ok: true, unread: store.unreadCount, muted, darkMode,
               messages: store.messages.length, shortcut: toggleAccel };
    case "shortcut":
      return { ok: setToggleAccel(cmd.value, "socket"), shortcut: toggleAccel };
    case "autostart":
      if (cmd.enabled === undefined || cmd.enabled === null) {
        startAtLogin = autostart.isEnabled();
        return { ok: true, enabled: startAtLogin, path: autostart.entryPath() };
      }
      setStartAtLogin(cmd.enabled, "socket");
      return { ok: true, enabled: startAtLogin, path: autostart.entryPath() };
    default:
      return { ok: false, error: `unknown command ${cmd.cmd}` };
  }
}

// ---------------------------------------------------------------- ipc

ipcMain.on("inbox-ready", (e) => e.sender.send("state", snapshot()));

ipcMain.on("action", (e, msg) => {
  switch (msg.action) {
    case "markAllRead": markAllRead("inbox"); break;
    case "markRead": markRead(msg.id, "inbox row"); break;
    case "filter": filter = msg.value === "all" ? "all" : "unread"; pushState(); break;
    case "mute": setMuted(msg.muted, "inbox"); break;
    case "darkMode": setDarkMode(msg.dark, "settings"); break;
    case "copy": {
      const m = store.messages.find((x) => x.id === msg.id);
      if (m && m.code) { clipboard.writeText(m.code.code); markRead(msg.id, "copy"); }
      break;
    }
    case "height": {
      if (inbox && !inbox.isDestroyed()) {
        const h = Math.max(240, Math.min(900, Math.round(msg.value)));
        const [, cur] = inbox.getContentSize();
        if (Math.abs(cur - h) > 2) inbox.setContentSize(INBOX_WIDTH, h);
      }
      break;
    }
    case "callOut": requestCall(msg.id); break;
    case "callSender": requestCall(msg.sender); break;
    case "composeSender": openCompose(msg.sender); break;
    case "shortcut": setToggleAccel(msg.value, "settings"); break;
    case "captureStart": holdShortcuts(true); break;
    case "captureEnd": holdShortcuts(false); break;
    case "pin": if (store.pin(msg.key)) afterChange(); break;
    case "unpin": if (store.unpin(msg.key)) afterChange(); break;
    case "stripOrder": store.reorderStrip(msg.keys || []); afterChange(); break;
    case "book": e.sender.send("phonebook", store.phonebook()); break;
    case "syncContacts":
      if (bridgeConnected) bridge.requestContacts();
      else console.log("phone book refresh skipped: no phone connected");
      break;
    case "hide": holdShortcuts(false); if (inbox) inbox.hide(); break;
    case "minimize": holdShortcuts(false); if (inbox) inbox.minimize(); break;
    case "quit": app.isQuitting = true; app.quit(); break;
    case "windowAction": {
      // from a card
      const card = BrowserWindow.fromWebContents(e.sender);
      if (!card) break;
      if (msg.action === "copy" && msg.code) {
        clipboard.writeText(msg.code);
        markRead(msg.id, "copy from card");
      } else if (msg.action === "read") {
        markRead(msg.id, "card");
      } else if (msg.action === "close") {
        markRead(msg.id, "card closed");
        card.close();
      } else if (msg.action === "resize") {
        const h = Math.max(120, Math.min(760, Math.round(msg.value)));
        card.setContentSize(380, h);
        placeCards();
      }
      break;
    }
    default: break;
  }
});

ipcMain.on("card-action", (e, msg) => {
  const card = BrowserWindow.fromWebContents(e.sender);
  if (!card) return;
  if (msg.action === "close") {
    markRead(msg.id, "card closed");
    card.close();
  } else if (msg.action === "copy" && msg.code) {
    clipboard.writeText(msg.code);
    markRead(msg.id, "copy from card");
  } else if (msg.action === "sent") {
    if (card.composeTo) {
      if (!bridgeConnected) {
        console.log(`sms to ${card.composeName} dropped: no phone connected`);
        return;
      }
      bridge.send({ t: "send-sms", to: card.composeTo, text: msg.text });
      console.log(`sms -> ${card.composeName} <${card.composeTo}>: ${JSON.stringify(msg.text)}`);
      card.close();
      return;
    }
    const m = store.get(msg.id);
    if (!m) return;
    if (!bridgeConnected) {
      console.log(`reply to ${m.sender} dropped: no phone connected`);
      return;
    }
    bridge.send({ t: "send-sms", to: m.sender, text: msg.text, id: m.id });
    console.log(`reply -> ${m.sender}: ${JSON.stringify(msg.text)}`);
    markRead(m.id, "replied");
    card.close();
  } else if (msg.action === "resize") {
    const h = Math.max(120, Math.min(760, Math.round(msg.value)));
    card.setContentSize(380, h);
    placeCards();
  }
});

// ---------------------------------------------------------------- boot

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", (e, argv) => {
    // an autostart launch is not a request to see the inbox: a session that starts the
    // entry while the app is already up changes nothing on screen
    if (argv.includes("--hidden")) return;
    showInbox();
  });
  app.whenReady().then(async () => {
    store = new Store(openDb(path.join(app.getPath("userData"), "droidleash.db")));
    muted = store.setting("muted", "0") === "1";
    darkMode = store.setting("dark_mode", "0") === "1";
    startAtLogin = autostart.isEnabled();
    if (startAtLogin && !autostart.pointsAt()) {
      // the checkout moved (this one was renamed): an entry naming the old path starts nothing
      startAtLogin = autostart.setEnabled(true);
      console.log(`autostart entry repointed at ${autostart.runScript()}`);
    }
    console.log(`start at login: ${startAtLogin ? "on" : "off"} (${autostart.entryPath()})`);
    if (HIDDEN_START) console.log("started hidden: the inbox stays in the tray");
    console.log(`db: ${store.messages.length} messages, ${store.unreadCount} unread, muted=${muted}, dark=${darkMode}`);
    let port = Number(store.setting("bridge_port", "8787"));
    let token = store.setting("bridge_token", null);
    if (!token) {
      token = require("crypto").randomBytes(16).toString("hex");
      store.setSetting("bridge_token", token);
    }
    bridge = new Bridge({
      port,
      token,
      onEvent: (ev) => {
        if (ev.type === "sms") deliver({ sender: ev.sender, text: ev.text, ts: ev.ts });
        else if (ev.type === "missed-call") {
          deliver({ sender: ev.sender, text: "", kind: "missed-call", ts: ev.ts, callId: ev.callId });
        } else if (ev.type === "missed-read") {
          // the phone's call log no longer calls these missed: they have been seen there
          const n = store.markCallsRead(ev.callIds);
          if (n) {
            console.log(`phone acknowledged ${n} missed call(s): no longer unread`);
            afterChange();
          }
        }
      },
      onContacts: (list, error) => applyContacts(list, error),
      onClientsChanged: (n) => {
        bridgeConnected = n > 0;
        console.log(`bridge: ${n} phone(s) connected`);
        if (n > 0) {
          bridge.requestContacts();
          bridge.requestMissedCalls();
        }
        pushState();
      },
    });
    const info = bridge.info();
    console.log(`bridge listening on ${info.port}, token ${token}`);
    info.addresses.forEach((a) => console.log(`  reachable at ${a.address}:${info.port} (${a.iface})`));

    await createIconRenderer();
    buildTray(nativeImage.createFromDataURL(await iconWin.webContents.executeJavaScript("drawIcon(0,false,48)")));
    await refreshTray();
    startSocket();
    toggleAccel = store.setting("toggle_shortcut", DEFAULT_TOGGLE_ACCEL) || "";
    registerShortcuts();
    console.log(`show/hide shortcut: ${toggleAccel || "none"}`);
    // a connection that survived sleep can be stale; ask the phone to re-check
    // its call log as soon as the machine is back, not only on a fresh socket
    powerMonitor.on("resume", () => {
      if (bridgeConnected) bridge.requestMissedCalls();
      console.log("resumed: phone asked for missed calls");
    });
    // a missed call is cleared in the phone's own call log once it has been seen there;
    // polling keeps the app in step without waiting for a reconnect
    setInterval(() => { if (bridgeConnected) bridge.requestMissedCalls(); }, MISSED_SYNC_MS);
    console.log("ready");
    // a launch from the application menu opens the inbox; only --hidden stays in the tray
    if (!HIDDEN_START) showInbox();
  });
  app.on("window-all-closed", (e) => e.preventDefault());
  app.on("before-quit", () => { app.isQuitting = true; });
  app.on("will-quit", () => {
    if (bridge) bridge.close();
    globalShortcut.unregisterAll();
    try { fs.unlinkSync(SOCK); } catch {}
  });
}
